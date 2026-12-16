import {parentPort, workerData} from "node:worker_threads";
import {parseInterchange} from "./interchange.mjs";

try { parentPort.postMessage(parseInterchange(workerData.format, workerData.text)); }
catch { parentPort.postMessage(null); }
