import createClient from "openapi-fetch";
import {libraryConnection} from "../../agents/connection.mjs";

export {watchChanges} from "../../agents/change-watch.mjs";

export function createMetisClient(options) {
  const {base, origin, path, authorization} = libraryConnection(options);
  const client = createClient({baseUrl: base, fetch: options.fetch, redirect: "error",
    bodySerializer(body, headers) {
      const plainText = headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "text/plain";
      return body instanceof Blob || (plainText && typeof body === "string") ? body : JSON.stringify(body);
    }});
  client.use({onRequest({request}) {
    const url = new URL(request.url);
    if (url.origin !== origin || !url.pathname.startsWith(path + "/")) {
      throw new Error("The request must stay within the configured Metis library.");
    }
    request.headers.set("Authorization", authorization);
    return request.redirect === "error" ? request : new Request(request, {redirect: "error"});
  }});
  return client;
}
