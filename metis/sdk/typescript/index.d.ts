import type {Client} from "openapi-fetch";
import type {components, paths} from "./schema.js";

export type {components, operations, paths} from "./schema.js";

export interface MetisConnection {
  origin: string;
  library: string;
  token: string;
  fetch?: typeof globalThis.fetch;
}

export function createMetisClient(options: MetisConnection): Client<paths>;

export interface WatchChangesOptions {
  after: string;
  wait?: number;
  signal?: AbortSignal;
}

export function watchChanges(connection: MetisConnection, options: WatchChangesOptions): AsyncGenerator<components["schemas"]["ChangeReceipt"], void, unknown>;
