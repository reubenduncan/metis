import {readFileSync} from "node:fs";

export const buildRevisionHeader = "x-metis-build-revision";

export function isBuildRevision(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

export function installedBuildRevision() {
  let revision;
  try {
    revision = readFileSync(new URL("../build-revision", import.meta.url), "utf8").trim();
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  if (!isBuildRevision(revision)) throw new Error("Invalid build revision in the server image");
  return revision;
}
