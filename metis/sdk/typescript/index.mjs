import createClient from "openapi-fetch";
import {libraryConnection} from "../../agents/connection.mjs";

export function createMetisClient(options) {
  const {base, origin, path, authorization} = libraryConnection(options);
  const client = createClient({baseUrl: base, fetch: options.fetch, redirect: "error",
    bodySerializer: body => body instanceof Blob ? body : JSON.stringify(body)});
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
