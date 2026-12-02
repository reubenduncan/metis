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

function destinationConfig(definition, env) {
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

export function objectStorageConfig(definition, env) {
  const primary = destinationConfig(definition, env);
  if (definition.replicas === undefined) return primary;
  if (!Array.isArray(definition.replicas) || definition.replicas.some(copy => copy?.replicas !== undefined)) {
    throw new Error("Configure object storage replicas as a flat array");
  }
  const replicas = definition.replicas.map(copy => destinationConfig(copy, env));
  const locations = [primary, ...replicas].map(copy => JSON.stringify([copy.endpoint ?? "aws", copy.bucket]));
  if (new Set(locations).size !== locations.length) throw new Error("Object storage replicas must use distinct buckets or endpoints");
  return {...primary, replicas};
}

function objectDestination({bucket, prefix, ...options}, redundant) {
  const client = new S3Client({...options, maxAttempts: 2,
    requestHandler: {connectionTimeout: 3000, requestTimeout: 60000}});
  const root = prefix ? prefix + "/" : "";

  async function send(command, missing = false, readHeaders = false) {
    const controller = redundant && readHeaders ? new AbortController() : null;
    const timeout = controller && setTimeout(() => controller.abort(), 2000);
    try { return await client.send(command, controller ? {abortSignal: controller.signal} : undefined); }
    catch (error) {
      const status = error.$metadata?.httpStatusCode;
      if (missing && status === 404 && error.name !== "NoSuchBucket") {
        throw new ApiError(404, "Attachment not found");
      }
      throw new ApiError(503, "Attachment storage is temporarily unavailable");
    } finally { clearTimeout(timeout); }
  }

  return {
    close: () => client.destroy(),
    forLibrary(scope) {
      const base = root + "libraries/" + uuid(scope) + "/";
      const key = digest => base + attachmentDigest(digest);
      async function get(digest, range, size, readHeaders = true) {
        const Range = range ? "bytes=" + range.start + "-" + range.end : undefined;
        const result = await send(new GetObjectCommand({Bucket: bucket, Key: key(digest), Range}), true, readHeaders);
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
        } else await verifyAttachment((await get(digest, undefined, undefined, false)).stream, digest);
      }

      return {
        async *list() {
          let token;
          do {
            const page = await send(new ListObjectsV2Command({Bucket: bucket, Prefix: base, ContinuationToken: token}), false, true);
            for (const entry of page.Contents ?? []) {
              yield attachmentDigest(entry.Key.slice(base.length));
            }
            const next = page.NextContinuationToken;
            if (page.IsTruncated && (!next || next === token)) throw new Error("Invalid attachment listing continuation");
            token = page.IsTruncated ? next : undefined;
          } while (token);
        },
        async size(digest) {
          const {ContentLength: size} = await send(new HeadObjectCommand({Bucket: bucket, Key: key(digest)}), true, true);
          if (!Number.isSafeInteger(size) || size < 0) throw new ApiError(503, "Attachment storage returned an invalid response");
          return size;
        },
        get,
        verifyExisting,
        async stage(digest, file, size) {
          const Key = key(digest);
          const staging = root + "staging/" + scope + "/" + randomUUID();
          const checksum = Buffer.from(digest, "hex").toString("base64");
          // Lifecycle expiration also covers process exits and cleanup failures.
          const cleanup = () => client.send(new DeleteObjectCommand({Bucket: bucket, Key: staging}),
            {abortSignal: AbortSignal.timeout(2000)}).catch(() => {});
          const Body = createReadStream(file);
          let staged;
          try {
            staged = await send(new PutObjectCommand({Bucket: bucket, Key: staging, Body,
              ContentLength: size, ChecksumSHA256: checksum}));
          } catch (error) {
            await cleanup();
            throw error;
          } finally { Body.destroy(); }
          return {cleanup, async commit() {
            // Some endpoints ignore destination preconditions on CopyObject.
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
              if (!received && redundant) await verifyExisting(digest);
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
          }};
        }
      };
    }
  };
}

export function objectStorage({replicas = [], ...primary}) {
  const destinations = [primary, ...replicas].map(copy => objectDestination(copy, replicas.length > 0));
  return {
    close: () => { for (const destination of destinations) destination.close(); },
    forLibrary(scope) {
      const copies = destinations.map(destination => destination.forLibrary(scope));
      async function available(read, preferred = copies[0]) {
        let failure;
        for (const copy of [preferred, ...copies.filter(candidate => candidate !== preferred)]) {
          try { return await read(copy); }
          catch (error) {
            if (!(error instanceof ApiError) || ![404, 503].includes(error.status)) throw error;
            if (!failure || error.status === 503) failure = error;
          }
        }
        throw failure;
      }
      async function* list(requireAll = false) {
        if (copies.length === 1) return yield* copies[0].list();
        const seen = new Set();
        let complete = false, failure;
        for (const copy of copies) {
          try {
            for await (const digest of copy.list()) {
              if (seen.has(digest)) continue;
              seen.add(digest);
              yield digest;
            }
            complete = true;
          } catch (error) {
            if (requireAll || !(error instanceof ApiError) || error.status !== 503) throw error;
            failure = error;
          }
        }
        if (!complete) throw failure;
      }
      async function put(digest, input, publish = commit => commit()) {
        attachmentDigest(digest);
        const work = await mkdtemp(join(tmpdir(), "metis-object-upload-"));
        try {
          return await withCheckedUpload(work, digest, input, async (file, size) => {
            // Stage in parallel before entering the SQL write fence. Wait for
            // each operation to settle before deleting its staging object.
            const results = await Promise.allSettled(copies.map(copy => copy.stage(digest, file, size)));
            const staged = results.filter(result => result.status === "fulfilled").map(result => result.value);
            try {
              const failed = results.find(result => result.status === "rejected");
              if (failed) throw failed.reason;
              await publish(async () => {
                const commits = await Promise.allSettled(staged.map(copy => copy.commit()));
                const failure = commits.find(result => result.status === "rejected");
                if (failure) throw failure.reason;
                return commits.some(result => result.value === true);
              }, size);
            } finally { await Promise.all(staged.map(copy => copy.cleanup())); }
          });
        } finally { await rmdir(work); }
      }
      return {list, put,
        async describe(digest) {
          const {copy, size} = await available(async copy => ({copy, size: await copy.size(digest)}));
          return {size, stream: async range => (await available(candidate => candidate.get(digest, range, size), copy)).stream};
        },
        open: digest => available(copy => copy.get(digest)),
        async reconcile(publish) {
          if (copies.length < 2) throw new Error("Configure at least one secondary attachment store");
          let checked = 0, repaired = 0;
          for await (const digest of list(true)) {
            const present = await Promise.all(copies.map(copy => copy.verifyExisting(digest).then(() => true, error => {
              if (error instanceof ApiError && error.status === 404) return false;
              throw error;
            })));
            checked++;
            if (present.every(Boolean)) continue;
            const source = copies[present.indexOf(true)];
            if (!source) throw new ApiError(503, "Listed attachment is unavailable");
            const {stream} = await source.get(digest, undefined, undefined, false);
            await put(digest, stream, commit => publish(digest, commit));
            repaired++;
          }
          return {checked, repaired};
        }
      };
    }
  };
}
