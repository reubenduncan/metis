import {randomUUID} from "node:crypto";
import {createReadStream} from "node:fs";
import {mkdtemp, rmdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {addAbortSignal} from "node:stream";
import {
  CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand,
  ListObjectsV2Command, PutObjectCommand, S3Client
} from "@aws-sdk/client-s3";
import {attachmentDigest, verifyAttachment, withCheckedUpload} from "./blobs.mjs";
import {resolveByteRange} from "./blob-range.mjs";
import {ApiError, uuid} from "./errors.mjs";

const unavailableRead = Symbol("unavailableRead");
const replicaReadRetryMs = 5000;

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
  const {replicas: configured, writeQuorum} = definition;
  if (configured !== undefined && (!Array.isArray(configured) ||
      configured.some(copy => copy?.replicas !== undefined || copy?.writeQuorum !== undefined))) {
    throw new Error("Configure object storage replicas as a flat array");
  }
  const replicas = (configured ?? []).map(copy => destinationConfig(copy, env));
  const locations = [primary, ...replicas].map(copy => JSON.stringify([copy.endpoint ?? "aws", copy.bucket]));
  if (new Set(locations).size !== locations.length) throw new Error("Object storage replicas must use distinct buckets or endpoints");
  if (writeQuorum !== undefined) validateWriteQuorum(writeQuorum, locations.length);
  return {...primary, ...(configured !== undefined && {replicas}), ...(writeQuorum !== undefined && {writeQuorum})};
}

function validateWriteQuorum(quorum, destinations) {
  if (!Number.isSafeInteger(quorum) || quorum <= destinations / 2 || quorum > destinations) {
    throw new Error("Object storage writeQuorum must be a strict majority of the configured destinations");
  }
}

async function quorumWrites(destinations, quorum, write, parentSignal) {
  const pending = new Set();
  let successes = 0, grace;
  try {
    const results = await Promise.allSettled(destinations.map(async destination => {
      const controller = new AbortController();
      pending.add(controller);
      try {
        const signal = parentSignal ? AbortSignal.any([controller.signal, parentSignal]) : controller.signal;
        const result = await write(destination, signal);
        successes++;
        return result;
      } finally {
        pending.delete(controller);
        if (!grace && pending.size && (successes >= quorum || successes + pending.size < quorum)) {
          // Once pending results cannot decide the quorum, let healthy
          // operations finish briefly and cancel stalled ones.
          grace = setTimeout(() => {
            for (const remaining of pending) remaining.abort();
          }, 2000);
        }
      }
    }));
    const failures = results.filter(result => result.status === "rejected");
    const fatal = failures.find(({reason}) => !(reason instanceof ApiError) || reason.status !== 503);
    if (fatal) throw fatal.reason;
    if (successes < quorum) throw new ApiError(503, "Attachment storage write quorum is temporarily unavailable");
    return results.filter(result => result.status === "fulfilled").map(result => result.value);
  } finally { clearTimeout(grace); }
}

function objectDestination({bucket, prefix, ...options}, redundant) {
  const client = new S3Client({...options, maxAttempts: 2,
    requestHandler: {connectionTimeout: 3000, requestTimeout: 60000}});
  const root = prefix ? prefix + "/" : "";

  async function send(command, {missing = false, reportRangeError = false, readHeaders = false, signal} = {}) {
    const controller = redundant && readHeaders ? new AbortController() : null;
    const timeout = controller && setTimeout(() => controller.abort(), 2000);
    const abortSignal = controller && signal ? AbortSignal.any([controller.signal, signal]) : (controller?.signal ?? signal);
    try { return await client.send(command, abortSignal ? {abortSignal} : undefined); }
    catch (error) {
      const status = error.$metadata?.httpStatusCode;
      if (missing && status === 404 && error.name !== "NoSuchBucket") {
        throw new ApiError(404, "Attachment not found");
      }
      if (reportRangeError && status === 416) throw new ApiError(416, "Requested byte range is unavailable");
      const failure = new ApiError(503, "Attachment storage is temporarily unavailable");
      if (redundant && readHeaders && !signal?.aborted && (status === undefined || status === 408 || status === 429 || status >= 500)) {
        failure[unavailableRead] = command instanceof GetObjectCommand ? "bytes" : "metadata";
      }
      throw failure;
    } finally { clearTimeout(timeout); }
  }

  return {
    close: () => client.destroy(),
    forLibrary(scope) {
      const base = root + "libraries/" + uuid(scope) + "/";
      const key = digest => base + attachmentDigest(digest);
      async function get(digest, {range, size: expectedSize, readHeaders = true, signal} = {}) {
        const Range = range ? "bytes=" + (range.start ?? "") + "-" + (range.end ?? "") : undefined;
        const result = await send(new GetObjectCommand({Bucket: bucket, Key: key(digest), Range}),
          {missing: true, reportRangeError: Boolean(range) && expectedSize === undefined, readHeaders, signal});
        const size = range ? Number(/^bytes \d+-\d+\/(\d+)$/.exec(result.ContentRange)?.[1]) : result.ContentLength;
        const resolved = range && Number.isSafeInteger(size) && resolveByteRange(range, size);
        const contentRange = resolved ? "bytes " + resolved.start + "-" + resolved.end + "/" + size : undefined;
        const length = resolved ? resolved.end - resolved.start + 1 : size;
        if (!result.Body || !Number.isSafeInteger(size) || size < 0 || (range && !resolved) ||
            (expectedSize !== undefined && size !== expectedSize) || result.$metadata.httpStatusCode !== (range ? 206 : 200) ||
            result.ContentLength !== length || result.ContentRange !== contentRange) {
          result.Body?.destroy();
          throw new ApiError(503, "Attachment storage returned an invalid response");
        }
        return {size, stream: signal ? addAbortSignal(signal, result.Body) : result.Body, ...(resolved && {range: resolved})};
      }

      async function verifyExisting(digest, signal, readHeaders = false, size) {
        const checksum = Buffer.from(digest, "hex").toString("base64");
        const result = await send(new HeadObjectCommand({Bucket: bucket, Key: key(digest), ChecksumMode: "ENABLED"}),
          {missing: true, signal, readHeaders});
        if (size !== undefined && result.ContentLength !== size) throw new ApiError(409, "Stored attachment length mismatch");
        if (result.ChecksumSHA256) {
          if (result.ChecksumSHA256 !== checksum) throw new ApiError(409, "Stored attachment checksum mismatch");
        } else {
          const {stream} = await get(digest, {readHeaders: false, signal, size});
          try { await verifyAttachment(stream, digest); }
          catch (error) {
            if (error instanceof ApiError) throw error;
            throw new ApiError(503, "Attachment storage is temporarily unavailable");
          }
        }
      }

      async function verifyPublished(digest, signal) {
        try { await verifyExisting(digest, signal); }
        catch (error) {
          if (!(error instanceof ApiError) || error.status !== 404) throw error;
          throw new ApiError(503, "Attachment publication should be retried");
        }
      }

      return {
        async *list() {
          let token;
          do {
            const page = await send(new ListObjectsV2Command({Bucket: bucket, Prefix: base, ContinuationToken: token}),
              {readHeaders: true});
            for (const entry of page.Contents ?? []) {
              yield attachmentDigest(entry.Key.slice(base.length));
            }
            const next = page.NextContinuationToken;
            if (page.IsTruncated && (!next || next === token)) throw new Error("Invalid attachment listing continuation");
            token = page.IsTruncated ? next : undefined;
          } while (token);
        },
        async size(digest, signal) {
          const {ContentLength: size} = await send(new HeadObjectCommand({Bucket: bucket, Key: key(digest)}),
            {missing: true, readHeaders: true, signal});
          if (!Number.isSafeInteger(size) || size < 0) throw new ApiError(503, "Attachment storage returned an invalid response");
          return size;
        },
        get,
        verifyExisting,
        async stage(digest, file, size, signal) {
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
              ContentLength: size, ChecksumSHA256: checksum}), {signal});
          } catch (error) {
            await cleanup();
            throw error;
          } finally { Body.destroy(); }
          return {cleanup, async commit(signal) {
            // Some endpoints ignore destination preconditions on CopyObject.
            try {
              await verifyExisting(digest, signal);
              return false;
            } catch (error) {
              if (!(error instanceof ApiError) || error.status !== 404) throw error;
            }
            const CopySource = bucket + "/" + staging.split("/").map(encodeURIComponent).join("/");
            try {
              const copied = await client.send(new CopyObjectCommand({Bucket: bucket, Key, CopySource,
                CopySourceIfMatch: staged.ETag, IfNoneMatch: "*", ChecksumAlgorithm: "SHA256"}), {abortSignal: signal});
              const received = copied.CopyObjectResult?.ChecksumSHA256;
              if (received && received !== checksum) throw new ApiError(409, "Stored attachment checksum mismatch");
              if (!received && redundant) await verifyPublished(digest, signal);
              return true;
            } catch (error) {
              if (error instanceof ApiError) throw error;
              if (![409, 412].includes(error.$metadata?.httpStatusCode)) {
                throw new ApiError(503, "Attachment storage is temporarily unavailable");
              }
              await verifyPublished(digest, signal);
              return false;
            }
          }};
        }
      };
    }
  };
}

export function objectStorage({replicas = [], writeQuorum = replicas.length + 1, ...primary}) {
  validateWriteQuorum(writeQuorum, replicas.length + 1);
  const destinations = [primary, ...replicas].map(copy => ({
    storage: objectDestination(copy, replicas.length > 0),
    // Library handles are recreated as requests resolve their shard placement.
    readAvailability: {bytes: {retryAt: 0, probing: false}, metadata: {retryAt: 0, probing: false}}
  }));
  return {
    close: () => { for (const {storage} of destinations) storage.close(); },
    forLibrary(scope) {
      const copies = destinations.map(({storage, readAvailability}) => ({...storage.forLibrary(scope), readAvailability}));
      async function available(read, {kind, preferred = copies[0], signal}) {
        signal?.throwIfAborted();
        if (copies.length === 1) return read(preferred);
        const remaining = [preferred, ...copies.filter(candidate => candidate !== preferred)];
        let failure;
        while (remaining.length) {
          const now = performance.now();
          const ready = remaining.findIndex(({readAvailability}) => {
            const {retryAt, probing} = readAvailability[kind];
            return retryAt <= now && !probing;
          });
          // A deferred replica can still hold the only copy of an older attachment.
          const [copy] = remaining.splice(ready === -1 ? 0 : ready, 1);
          const state = copy.readAvailability[kind];
          const probe = state.retryAt !== 0 && !state.probing;
          if (probe) state.probing = true;
          try {
            const result = await read(copy);
            if (probe) state.retryAt = 0;
            return result;
          }
          catch (error) {
            signal?.throwIfAborted();
            if (!(error instanceof ApiError) || ![404, 503].includes(error.status)) throw error;
            const unavailable = error[unavailableRead];
            if (unavailable) copy.readAvailability[unavailable].retryAt = performance.now() + replicaReadRetryMs;
            if (probe && unavailable !== kind) state.retryAt = 0;
            if (!failure || error.status === 503) failure = error;
          } finally { if (probe) state.probing = false; }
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
      async function write(digest, input, publish, targets, quorum, maxBytes, signal) {
        if (digest !== undefined) attachmentDigest(digest);
        const work = await mkdtemp(join(tmpdir(), "metis-object-upload-"));
        try {
          return await withCheckedUpload(work, digest, input, async (file, size, actual) => {
            // Stage in parallel before entering the SQL write fence. Wait for
            // each operation to settle before deleting its staging object.
            const staged = [];
            try {
              await quorumWrites(targets, quorum, async (copy, signal) => {
                const entry = await copy.stage(actual, file, size, signal);
                staged.push(entry);
              }, signal);
              await publish(async () => {
                const commits = await quorumWrites(staged, quorum, (copy, signal) => copy.commit(signal), signal);
                return {added: commits.includes(true), degraded: commits.length < targets.length};
              }, size, actual);
            } finally { await Promise.all(staged.map(copy => copy.cleanup())); }
          }, maxBytes);
        } finally { await rmdir(work); }
      }
      async function copyStates(check, signal) {
        return Promise.all(copies.map(async copy => {
          try { await check(copy); return "present"; }
          catch (error) {
            signal?.throwIfAborted();
            if (error instanceof ApiError && error.status === 404) return "missing";
            if (error instanceof ApiError && error.status === 503) return "unavailable";
            throw error;
          }
        }));
      }
      async function repair(digest, publish = commit => commit(), signal) {
        const states = await copyStates(copy => copy.verifyExisting(digest, signal, true), signal);
        if (states.every(state => state === "present")) return false;
        const targets = copies.filter((_, index) => states[index] === "missing");
        const source = copies[states.indexOf("present")];
        if (!source || !targets.length) throw new ApiError(503, "Attachment replicas are temporarily unavailable");
        const {stream} = await source.get(digest, {signal});
        await write(digest, stream, commit => publish(async () => {
          await commit();
          // Keep the intent for stores that have not come back, even after filling reachable copies.
          if (states.includes("unavailable")) throw new ApiError(503, "Attachment replicas are temporarily unavailable");
          return {added: true, degraded: false};
        }), targets, targets.length, undefined, signal);
        return true;
      }
      return {list, repair,
        async replicationStatus(digest, {size, signal} = {}) {
          const states = await copyStates(copy => copy.verifyExisting(digest, signal, true, size), signal);
          const verified = states.filter(state => state === "present").length;
          return {hasQuorum: verified >= writeQuorum, degraded: verified < copies.length};
        },
        put: (digest, input, publish = commit => commit(), maxBytes) => write(digest, input, publish, copies, writeQuorum, maxBytes),
        async describe(digest) {
          const {copy, size} = await available(async copy => ({copy, size: await copy.size(digest)}), {kind: "metadata"});
          return {size, stream: async range => (await available(candidate => candidate.get(digest, {range, size}),
            {kind: "bytes", preferred: copy})).stream};
        },
        open: (digest, {range, signal} = {}) => available(async copy => {
          try { return await copy.get(digest, {range, signal}); }
          catch (error) {
            if (!(error instanceof ApiError) || error.status !== 416) throw error;
            const size = await copy.size(digest, signal);
            if (resolveByteRange(range, size)) throw new ApiError(503, "Attachment storage returned an invalid response");
            return {size};
          }
        }, {kind: "bytes", signal}),
        async reconcile(publish) {
          if (copies.length < 2) throw new Error("Configure at least one secondary attachment store");
          let checked = 0, repaired = 0;
          for await (const digest of list(true)) {
            checked++;
            if (await repair(digest, commit => publish(digest, commit))) repaired++;
          }
          return {checked, repaired};
        }
      };
    }
  };
}
