import {serveStdio} from "@modelcontextprotocol/server/stdio";
import {metisApi} from "./api.mjs";
import {libraryTools} from "./tools.mjs";

try {
  const request = metisApi();
  const actor = await request("/session");
  if (!["owner", "editor", "reader", "capture"].includes(actor.role)) throw new Error("Metis returned an unknown library role.");
  serveStdio(() => libraryTools(request, actor));
} catch (error) {
  console.error("Metis MCP could not start. " + error.message);
  process.exitCode = 1;
}
