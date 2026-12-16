import {randomUUID} from "node:crypto";
import net from "node:net";
import {once} from "node:events";
import {cpus, platform, arch} from "node:os";
import {setTimeout as sleep} from "node:timers/promises";
import {performance} from "node:perf_hooks";
import * as Y from "yjs";
import {WebSocket} from "ws";
import {api} from "../service/server.mjs";
import {database} from "../service/database.mjs";
import {openLibrary} from "../service/library.mjs";
import {insertReferenceTerms, referenceTermRows} from "../service/reference-search.mjs";

const connection = process.env.DATABASE_URL;
if (!connection) throw new Error("Set DATABASE_URL to a disposable benchmark database");
const scope = randomUUID(), token = randomUUID();
const library = await openLibrary(connection, scope);
const db = database(connection);
const sockets = [], proxies = [], links = [];
const itemCount = 100000, peers = 20, samples = 80, rtt = 50;
const searchClients = 20, thinkMs = 150;
const filmTitle = "Coastal ecology film ", rulingTitle = "Coastal ecology ruling ";
const queries = {
  common: ["ecology", 50], rare: ["glaciology", 25], noMatch: ["seismology", 0],
  metadataCommon: ["garcia", 50, "metadata"], metadataRare: ["press petro", 25, "metadata"],
  metadataManyWords: ["press glaciology field notes article journal 2024 petro", 25, "metadata"],
  metadataNoMatch: ["seismology", 0, "metadata"],
  directorPrefix: ["mori", 50, "metadata"],
  directorAndMedium: ["mori digital vid", 50, "metadata"],
  courtDocket: ["regional court 42-r", 25, "metadata"]
};

function referenceData(id, index) {
  const data = {id, publisher: "Field Research Press", issued: {"date-parts": [[2024]]}};
  if (index < 25) return {...data, title: "Glaciology field notes " + index, type: "article-journal", author: [{family: "Petrová"}]};
  const position = index % 20;
  if (position < 4) return {...data, title: filmTitle + index, type: "motion_picture",
    director: [{given: "Akira", family: "Mori"}], "script-writer": [{given: "Eva", family: "Voss"}],
    medium: position < 2 ? "16 mm film" : "Digital video"};
  if (position < 6) return {...data, title: rulingTitle + index, type: "legal_case", authority: "Regional Court",
    jurisdiction: "North District", number: index % 4000 === 64 ? "42-R" : "R-" + (itemCount + index)};
  return {...data, title: "Coastal ecology reference " + index, type: "article-journal", author: [{family: "García"}]};
}
const server = api(library, scope, token, undefined, null);
let replicaLibrary, replica;
async function listen(instance) {
  instance.listen(0, "127.0.0.1");
  await once(instance, "listening");
  return instance.address().port;
}
async function delayedProxy(port) {
  const proxy = net.createServer(client => {
    const upstream = net.connect(port, "127.0.0.1");
    links.push(client, upstream);
    const close = () => { client.destroy(); upstream.destroy(); };
    for (const [source, target] of [[client, upstream], [upstream, client]]) {
      source.on("data", bytes => {
        setTimeout(() => { if (!target.destroyed) target.write(bytes); }, rtt / 2);
      });
      source.on("error", close);
      source.on("close", close);
    }
  });
  proxies.push(proxy);
  return listen(proxy);
}
function latency(ms) {
  const sorted = [...ms].sort((a, b) => a - b);
  return Object.fromEntries([50, 95, 99].map(p => ["p" + p, Number(sorted[Math.ceil(p / 100 * sorted.length) - 1].toFixed(2))]));
}

try {
  const seedStart = performance.now();
  const corpus = Array.from({length: itemCount}, (_, index) => ({id: randomUUID(), index}))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (let index = 0; index < itemCount; index += 500) {
    const batch = corpus.slice(index, index + 500).map(({id, index: i}) => referenceData(id, i));
    // Seed the benchmark corpus directly, outside the interactive write path.
    await db.transaction(async tx => {
      await tx("metis_items").insert(batch.map(data => ({
        library: scope, id: data.id, title: data.title, revision: 1, payload: JSON.stringify(data)
      })));
      const terms = batch.flatMap(data => referenceTermRows(scope, data.id, data));
      terms.sort((a, b) => Buffer.compare(a.term, b.term));
      await insertReferenceTerms(tx, terms);
    });
  }
  const seedSeconds = ((performance.now() - seedStart) / 1000).toFixed(2);
  const port = await listen(server);
  const path = "/v1/libraries/" + scope;
  const uiOrigin = "http://127.0.0.1:" + port;
  const origin = uiOrigin + path;
  const auth = {authorization: "Bearer " + token};
  async function search(q, expected, mode = "title", endpoint = origin) {
    const start = performance.now();
    const response = await fetch(endpoint + "/items?" + new URLSearchParams({q, mode}), {headers: auth, signal: AbortSignal.timeout(5000)});
    if (!response.ok) throw new Error("Search returned HTTP " + response.status);
    const result = await response.json();
    if (result.items.length !== expected) throw new Error("Unexpected search count for " + q);
    return performance.now() - start;
  }
  async function sampleSearch(q, expected, mode = "title") {
    for (let i = 0; i < 10; i++) await search(q, expected, mode);
    const times = [];
    for (let i = 0; i < samples; i++) times.push(await search(q, expected, mode));
    return latency(times);
  }
  const searchMs = {};
  for (const [name, input] of Object.entries(queries)) searchMs[name] = await sampleSearch(...input);
  replicaLibrary = await openLibrary(connection, scope);
  replica = api(replicaLibrary, scope, token, undefined, null);
  const replicaPort = await listen(replica);
  const latencyPorts = await Promise.all([delayedProxy(port), delayedProxy(replicaPort)]);
  const {id: noteId, index: noteIndex} = corpus[0];
  const noteText = "Record the location, weather, and measurements from the field log.\n".repeat(2000);
  const initialNote = new Y.Doc();
  initialNote.getText("body").insert(0, noteText);
  await library.mergeNote(noteId, Buffer.from(Y.encodeStateAsUpdate(initialNote)));
  initialNote.destroy();
  const initialNoteFrameBytes = Buffer.byteLength(JSON.stringify({type: "snapshot", ...await library.note(noteId)}));
  const observer = [];
  async function client(index) {
    const {token} = await library.members.issue({name: "Benchmark editor " + index, role: "editor"});
    const socket = new WebSocket("ws://127.0.0.1:" + latencyPorts[index % 2] + path + "/notes/" + noteId);
    sockets.push(socket);
    const doc = new Y.Doc();
    const initial = new Promise((resolve, reject) => {
      socket.on("error", reject);
      socket.on("close", code => reject(new Error("Socket closed before first snapshot (" + code + ")")));
      socket.on("open", () => socket.send(JSON.stringify({type: "auth", token, deltas: true})));
      socket.on("message", raw => {
        const message = JSON.parse(raw);
        if (message.type !== "snapshot" && message.type !== "delta") return;
        const received = performance.now();
        Y.applyUpdate(doc, Buffer.from(message.snapshot ?? message.update, "base64"));
        resolve(doc);
        if (observer[index]) observer[index](received, raw.length);
      });
    });
    const ready = await Promise.race([initial, sleep(5000, null, {ref: false})]);
    if (!ready) throw new Error("Socket did not receive its first snapshot");
    return {socket, doc: ready};
  }
  const clients = await Promise.all(Array.from({length: peers}, (_, i) => client(i)));
  async function sampleNotes(phase, edits) {
    const times = [];
    let frameBytes = 0;
    for (let sample = 0; sample < edits; sample++) {
      const writer = clients[sample % peers], marker = "[" + phase + sample + "]";
      const seen = Promise.all(clients.map((entry, i) => {
        if (entry === writer) return Promise.resolve(0);
        return new Promise(resolve => {
          observer[i] = (received, bytes) => {
            frameBytes += bytes;
            if (!entry.doc.getText("body").toString().includes(marker)) return;
            observer[i] = null;
            resolve(received);
          };
        });
      }));
      const start = performance.now();
      const vector = Y.encodeStateVector(writer.doc);
      const text = writer.doc.getText("body");
      text.insert(text.length, marker);
      const update = Y.encodeStateAsUpdate(writer.doc, vector);
      writer.socket.send(JSON.stringify({type: "update", update: Buffer.from(update).toString("base64")}));
      const visibleAt = await Promise.race([
        seen.then(arrivals => Math.max(...arrivals)),
        sleep(5000, "TIMEOUT", {ref: false})
      ]);
      if (visibleAt === "TIMEOUT") throw new Error("Peers did not converge");
      times.push(visibleAt - start);
    }
    return {samples: times.length, peerVisibleMs: latency(times),
      meanNoteFrameBytes: Math.round(frameBytes / (times.length * (peers - 1)))};
  }

  const baseline = await sampleNotes("baseline", 30);
  const workloads = Object.entries(queries);
  const loadedSearchTimes = Object.fromEntries(workloads.map(([name]) => [name, []]));
  const gateways = [origin, "http://127.0.0.1:" + replicaPort + path];
  let loading = true;
  async function searchWhileEditing(index) {
    const endpoint = gateways[index % gateways.length];
    await sleep(Math.floor(index * thinkMs / searchClients));
    for (let read = 0; loading; read++) {
      const [name, [q, expected, mode]] = workloads[(index + read) % workloads.length];
      loadedSearchTimes[name].push(await search(q, expected, mode, endpoint));
      await sleep(thinkMs);
    }
  }
  const [concurrentNotes, ...reads] = await Promise.allSettled([
    sampleNotes("loaded", 40).finally(() => { loading = false; }),
    ...Array.from({length: searchClients}, (_, i) => searchWhileEditing(i))
  ]);
  for (const result of [concurrentNotes, ...reads]) if (result.status === "rejected") throw result.reason;
  const concurrentSearch = Object.fromEntries(Object.entries(loadedSearchTimes).map(([name, times]) => {
    if (times.length < 20) throw new Error("Too few concurrent search samples for " + name);
    return [name, {samples: times.length, ...latency(times)}];
  }));
  for (const {socket, doc} of clients) { socket.terminate(); doc.destroy(); }
  let browserMs;
  if (process.env.METIS_BENCH_BROWSER === "1") {
    const {sampleBrowser} = await import("./browser.mjs");
    const times = await sampleBrowser({origin: uiOrigin, scope, token, title: referenceData(noteId, noteIndex).title,
      noteLength: noteText.length, titleQueries: [[queries.rare[0], "Glaciology field notes "], [queries.common[0], "Coastal ecology "]],
      specialistQueries: [[queries.courtDocket[0], rulingTitle], [queries.directorAndMedium[0], filmTitle]]});
    browserMs = Object.fromEntries(Object.entries(times).map(([name, values]) => [name, {samples: values.length, ...latency(values)}]));
  }
  const report = {engine: new URL(connection).protocol, node: process.version, host: [platform(), arch(), cpus()[0].model],
    itemCount, peers, searchSamples: samples, peerSamples: baseline.samples, seedSeconds: Number(seedSeconds),
    searchMs, peerVisibleMs: baseline.peerVisibleMs, simulatedRttMs: rtt,
    initialNoteTextBytes: Buffer.byteLength(noteText), initialNoteFrameBytes, meanNoteFrameBytes: baseline.meanNoteFrameBytes,
    concurrent: {searchClients, thinkMs, searchMs: concurrentSearch, ...concurrentNotes.value}, browserMs};
  console.log(JSON.stringify(report, null, 2));
  if (Object.values(searchMs).some(metric => metric.p95 > 250) || report.peerVisibleMs.p95 > 300 ||
      baseline.meanNoteFrameBytes > report.initialNoteTextBytes / 100 || report.concurrent.peerVisibleMs.p95 > 300 ||
      report.concurrent.meanNoteFrameBytes > report.initialNoteTextBytes / 100 ||
      Object.values(concurrentSearch).some(metric => metric.p95 > 250) ||
      (browserMs && (browserMs.search.p95 > 250 || browserMs.specialistSearch.p95 > 250 ||
        browserMs.note.p95 > 50 || browserMs.metadata.p95 > 50))) {
    process.exitCode = 1;
  }
} finally {
  for (const socket of sockets) socket.terminate();
  for (const link of links) link.destroy();
  for (const proxy of proxies) if (proxy.listening) await new Promise(resolve => proxy.close(resolve));
  if (replica?.listening) await replica.shutdown();
  if (replicaLibrary) await replicaLibrary.close();
  if (server.listening) await server.shutdown();
  await library.close();
  try {
    await db.transaction(async tx => {
      for (const table of ["notes", "members", "items"]) await tx("metis_" + table).where({library: scope}).delete();
      await tx("metis_libraries").where({id: scope}).delete();
    });
  } finally { await db.destroy(); }
}
