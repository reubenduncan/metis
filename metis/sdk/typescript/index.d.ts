import type {Client} from "openapi-fetch";
import type {paths} from "./schema.js";

export type {components, operations, paths} from "./schema.js";

export interface MetisConnection {
  origin: string;
  library: string;
  token: string;
  fetch?: typeof globalThis.fetch;
}

export function createMetisClient(options: MetisConnection): Client<paths>;
