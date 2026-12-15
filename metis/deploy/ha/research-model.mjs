import {createServer} from "node:http";
import {once} from "node:events";

const {METIS_AI_URL, METIS_AI_MODEL, METIS_HA_RESEARCH_BEHAVIOUR} = process.env;
const endpoint = new URL(METIS_AI_URL);
const server = createServer(async (req, res) => {
  try {
    if (req.method !== "POST" || req.url !== endpoint.pathname) {
      res.writeHead(404).end();
      return;
    }
    const {model, messages} = JSON.parse(Buffer.concat(await req.toArray()));
    const quote = "your research sources.";
    const {passages} = JSON.parse(messages.at(-1).content);
    const passage = passages.find(entry => entry.text.includes(quote));
    if (model !== METIS_AI_MODEL || !passage) throw new Error("Missing pinned PDF evidence");
    console.log("Research fixture received the PDF passage");
    if (METIS_HA_RESEARCH_BEHAVIOUR === "hold") return;
    const findings = [{claim: "Zotero helps organize and cite research sources.", evidence: [{passage: passage.id, quote}]}];
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({model, choices: [{message: {content: JSON.stringify({findings})}}]}));
  } catch {
    res.writeHead(422).end();
  }
});
server.listen(Number(endpoint.port), endpoint.hostname);
await once(server, "listening");
server.unref();
