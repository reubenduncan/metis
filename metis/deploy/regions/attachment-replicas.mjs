import assert from "node:assert/strict";
import {verifyAttachment} from "../../service/blobs.mjs";
import {ApiError} from "../../service/errors.mjs";
import {objectStorage, objectStorageConfig} from "../../service/object-storage.mjs";

async function checkCopy(storage, library, {digest, size}) {
  const signal = AbortSignal.timeout(3500);
  try {
    const object = await storage.forLibrary(library).open(digest, {signal});
    if (object.size !== size) {
      object.stream.destroy();
      return "corrupt";
    }
    await verifyAttachment(object.stream, digest);
    return "verified";
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return "missing";
    if (error instanceof ApiError && error.status === 409) return "corrupt";
    return "unavailable";
  }
}

export function regionalAttachmentProbe({objectStores, attachmentWriteQuorum}, env = process.env) {
  if (!objectStores.some(store => store.storage !== undefined)) return;
  const settings = objectStores.map(({storage}) => storage);
  assert.ok(settings.every(storage => storage && storage.replicas === undefined && storage.writeQuorum === undefined),
    "Configure one direct object storage location for each member");
  const [primary, ...secondary] = settings;
  const {replicas, writeQuorum, ...first} = objectStorageConfig({...primary, replicas: secondary, writeQuorum: attachmentWriteQuorum}, env);
  const copies = [first, ...replicas].map((config, index) => ({...objectStores[index], storage: objectStorage(config)}));
  const evidence = {};
  return {
    evidence,
    async verify(stage, library, files, primaryRegion) {
      const targets = stage === "outage" ? copies.filter(({region}) => region !== primaryRegion) : copies;
      const required = stage === "outage" ? writeQuorum : copies.length;
      const checked = await Promise.all(files.map(async file => ({digest: file.digest,
        copies: await Promise.all(targets.map(async ({id, storage}) => ({id, state: await checkCopy(storage, library, file)})))})));
      evidence[stage] = {required, files: checked};
      for (const {copies} of checked) {
        const corrupt = copies.find(({state}) => state === "corrupt");
        assert.ok(!corrupt, `Attachment checksum or length mismatch on ${corrupt?.id}`);
      }
      return checked.every(file => file.copies.filter(({state}) => state === "verified").length >= required);
    },
    close() { for (const {storage} of copies) storage.close(); }
  };
}
