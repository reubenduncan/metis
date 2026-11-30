import {randomUUID} from "node:crypto";
import {createReadStream} from "node:fs";
import {mkdtemp, rmdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {
  CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand,
  ListObjectsV2Command, PutObjectCommand, S3Client
} from "@aws-sdk/client-s3";
import {attachmentDigest, verifyAttachment, withCheckedUpload} from "./blobs.mjs";
import {ApiError, uuid} from "./errors.mjs";

function setting(env, name) {
  if (typeof name !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(name) || !Object.hasOwn(env, name) || !env[name]) {
    throw new Error("Configure the object storage environment variable named by the topology");
  }
  return env[name];
}

export function objectStorageConfig(definition, env) {
  if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
    throw new Error("Expected object storage settings");
  }
  const {bucket, region, prefix = "", endpointEnv, accessKeyEnv, secretKeyEnv,
    sessionTokenEnv, forcePathStyle = endpointEnv !== undefined} = definition;
  if (typeof bucket !== "string" || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
      typeof region !== "string" || !/^[a-z0-9-]{1,80}$/.test(region) ||
      typeof prefix !== "string" || prefix.length > 200 || (prefix && !/^[\w-]+(?:\/[\w-]+)*$/.test(prefix)) ||
      typeof forcePathStyle !== "boolean") throw new Error("Invalid bucket, region, prefix or path style");
  let endpoint, credentials;
  if (endpointEnv !== undefined) {
    endpoint = URL.parse(setting(env, endpointEnv));
    if (!endpoint || !["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
        endpoint.search || endpoint.hash) throw new Error("Invalid object storage endpoint");
  }
  if ([accessKeyEnv, secretKeyEnv, sessionTokenEnv].some(value => value !== undefined)) {
    credentials = {accessKeyId: setting(env, accessKeyEnv), secretAccessKey: setting(env, secretKeyEnv)};
    if (sessionTokenEnv !== undefined) credentials.sessionToken = setting(env, sessionTokenEnv);
  }
  return {bucket, region, prefix, endpoint: endpoint?.href, forcePathStyle, credentials};
}

export function objectStorage({bucket, prefix, ...options}) {
  const client = new S3Client({...options, maxAttempts: 2,
    requestHandler: {connectionTimeout: 3000, requestTimeout: 60000}});
  const root = prefix ? prefix + "/" : "";

  async function send(command, missing = false) {
    try { return await client.send(command); }
    catch (error) {
      const status = error.$metadata?.httpStatusCode;
      if (missing && status === 404 && error.name !== "NoSuchBucket") {
        throw new ApiError(404, "Attachment not found");
      }
      throw new ApiError(503, "Attachment storage is temporarily unavailable");
    }
  }

  return {
    close: () => client.destroy(),
    forLibrary(scope) {
      const base = root + "libraries/" + uuid(scope) + "/";
      const key = digest => base + attachmentDigest(digest);
      const head = digest => send(new HeadObjectCommand({Bucket: bucket, Key: key(digest)}), true);

      async function get(digest, range, size) {
        const Range = range ? "bytes=" + range.start + "-" + range.end : undefined;
        const result = await send(new GetObjectCommand({Bucket: bucket, Key: key(digest), Range}), true);
        const length = range ? range.end - range.start + 1 : (size ?? result.ContentLength);
        const matchesRange = !range || result.ContentRange === "bytes " + range.start + "-" + range.end + "/" + size;
        if (!result.Body || !Number.isSafeInteger(length) || length < 0 || result.ContentLength !== length || !matchesRange) {
          result.Body?.destroy();
          throw new ApiError(503, "Attachment storage returned an invalid response");
        }
        return {size: result.ContentLength, stream: result.Body};
      }

      async function verifyExisting(digest) {
        const checksum = Buffer.from(digest, "hex").toString("base64");
        const result = await send(new HeadObjectCommand({Bucket: bucket, Key: key(digest), ChecksumMode: "ENABLED"}), true);
        if (result.ChecksumSHA256) {
          if (result.ChecksumSHA256 !== checksum) throw new ApiError(409, "Stored attachment checksum mismatch");
        } else await verifyAttachment((await get(digest)).stream, digest);
      }

      return {
        async *list() {
          let token;
          do {
            const page = await send(new ListObjectsV2Command({Bucket: bucket, Prefix: base, ContinuationToken: token}));
            for (const entry of page.Contents ?? []) {
              yield attachmentDigest(entry.Key.slice(base.length));
            }
            const next = page.NextContinuationToken;
            if (page.IsTruncated && (!next || next === token)) throw new Error("Invalid attachment listing continuation");
            token = page.IsTruncated ? next : undefined;
          } while (token);
        },
        async describe(digest) {
          const {ContentLength: size} = await head(digest);
          if (!Number.isSafeInteger(size) || size < 0) throw new ApiError(503, "Attachment storage returned an invalid response");
          return {size, stream: async range => (await get(digest, range, size)).stream};
        },
        open: digest => get(digest),
        async put(digest, input, publish = commit => commit()) {
          const Key = key(digest);
          const staging = root + "staging/" + scope + "/" + randomUUID();
          const checksum = Buffer.from(digest, "hex").toString("base64");
          const work = await mkdtemp(join(tmpdir(), "metis-object-upload-"));
          async function upload(file, size) {
            // Transfer the bytes before taking the library write fence. Only
            // the server-side publication runs under the caller's SQL lock.
            const Body = createReadStream(file);
            try {
              const staged = await send(new PutObjectCommand({Bucket: bucket, Key: staging, Body,
                ContentLength: size, ChecksumSHA256: checksum}));
              await publish(async () => {
                // Some S3-compatible endpoints ignore destination
                // preconditions on CopyObject. Check under the write fence.
                try {
                  await verifyExisting(digest);
                  return false;
                } catch (error) {
                  if (!(error instanceof ApiError) || error.status !== 404) throw error;
                }
                const CopySource = bucket + "/" + staging.split("/").map(encodeURIComponent).join("/");
                try {
                  const copied = await client.send(new CopyObjectCommand({Bucket: bucket, Key, CopySource,
                    CopySourceIfMatch: staged.ETag, IfNoneMatch: "*", ChecksumAlgorithm: "SHA256"}));
                  const received = copied.CopyObjectResult?.ChecksumSHA256;
                  if (received && received !== checksum) throw new ApiError(503, "Attachment storage returned the wrong checksum");
                  return true;
                } catch (error) {
                  if (error instanceof ApiError) throw error;
                  if (![409, 412].includes(error.$metadata?.httpStatusCode)) {
                    throw new ApiError(503, "Attachment storage is temporarily unavailable");
                  }
                  try { await verifyExisting(digest); }
                  catch (verification) {
                    if (!(verification instanceof ApiError) || verification.status !== 404) throw verification;
                    throw new ApiError(503, "Attachment publication should be retried");
                  }
                  return false;
                }
              }, size);
            } finally {
              Body.destroy();
              // Configure a lifecycle expiration for staging objects to
              // cover process exits and cleanup failures.
              await client.send(new DeleteObjectCommand({Bucket: bucket, Key: staging})).catch(() => {});
            }
          }
          try { return await withCheckedUpload(work, digest, input, upload); }
          finally { await rmdir(work); }
        }
      };
    }
  };
}
