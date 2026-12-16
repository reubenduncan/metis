import {metisApi} from "./api.mjs";
import {libraryConnection} from "./connection.mjs";
import {serveLibraryStdio} from "./stdio-live.mjs";

try {
  const request = metisApi();
  const actor = await request("/session");
  if (!["owner", "editor", "reader", "capture"].includes(actor.role)) throw new Error("Metis returned an unknown library role.");
  const {METIS_API_ORIGIN, METIS_LIBRARY_ID: library, METIS_TOKEN: token} = process.env;
  const {origin} = libraryConnection({origin: METIS_API_ORIGIN, library, token});
  serveLibraryStdio(request, actor, {origin, library, token});
} catch (error) {
  console.error("Metis MCP could not start. " + error.message);
  process.exitCode = 1;
}
