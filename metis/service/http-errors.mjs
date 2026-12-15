import {randomUUID} from "node:crypto";
import {routeGroup} from "./metrics.mjs";

export const httpErrorIdHeader = "x-metis-error-id";
const moduleRoot = new URL("../", import.meta.url).href;
const safeCode = /^(?:[0-9][0-9A-Z]{4}|E[A-Z0-9_]{2,31}|PROTOCOL_[A-Z_]{1,25})$/;

function sourceFrame(error) {
  if (!(error instanceof Error) || typeof error.stack !== "string") return;
  // Error messages can contain SQL, credentials, or library content.
  const top = error.message ? `${error.name}: ${error.message}` : error.name;
  if (!error.stack.startsWith(top + "\n")) return;
  for (const line of error.stack.slice(top.length + 1).split("\n")) {
    const offset = line.indexOf(moduleRoot);
    if (offset < 0) continue;
    const frame = line.slice(offset + moduleRoot.length);
    const match = /^((?:agents|citations|desktop|service)\/[a-z0-9_./-]+\.(?:mjs|cjs):\d+:\d+)\)?$/i.exec(frame);
    if (match) return match[1];
  }
}

export function reportHttpError(req, error, region) {
  const id = randomUUID();
  const code = error?.sqlState ?? error?.code;
  console.error(JSON.stringify({event: "metis_http_error", id, region, method: req.method, route: routeGroup(req.url ?? ""),
    code: typeof code === "string" && safeCode.test(code) ? code : undefined, source: sourceFrame(error)}));
  return id;
}
