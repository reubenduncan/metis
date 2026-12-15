import {ApiError} from "./errors.mjs";

const defaults = {
  METIS_LIVE_CONNECTIONS: 4000,
  METIS_LIVE_PENDING_CONNECTIONS: 128,
  METIS_LIBRARY_LIVE_CONNECTIONS: 256
};

export function liveAdmissionSettings(env = process.env, hosted = false) {
  if (!hosted && Object.keys(defaults).every(name => !env[name])) return null;
  function limit(name) {
    const value = Number(env[name] || defaults[name]);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(name + " must be a positive integer");
    return value;
  }
  return {
    gateway: limit("METIS_LIVE_CONNECTIONS"),
    pending: limit("METIS_LIVE_PENDING_CONNECTIONS"),
    library: limit("METIS_LIBRARY_LIVE_CONNECTIONS")
  };
}

export function liveAdmission(limits) {
  if (!limits) return null;
  const libraries = new Map();
  const counts = () => ({open: 0, pending: 0, rejected: {gateway: 0, pending: 0, library: 0}});
  const total = counts(), websocket = counts(), mcp = counts(), changes = counts(), noteWaits = counts();

  function reserve(connection, transport, refuse) {
    const tally = (key, step) => { total[key] += step; transport[key] += step; };
    const reject = scope => { total.rejected[scope]++; transport.rejected[scope]++; };
    const exhausted = total.open >= limits.gateway ? "gateway" : total.pending >= limits.pending ? "pending" : null;
    if (exhausted) {
      reject(exhausted);
      refuse(exhausted);
      return null;
    }
    tally("open", 1);
    tally("pending", 1);
    let closed = false, authenticating = false, library;
    connection.once("close", () => {
      closed = true;
      tally("open", -1);
      if (library) {
        const count = libraries.get(library) - 1;
        if (count) libraries.set(library, count);
        else libraries.delete(library);
      } else if (!authenticating) tally("pending", -1);
    });
    return {
      begin() {
        authenticating = true;
        return () => {
          authenticating = false;
          // A disconnect cannot free an authentication slot while its SQL work is still running.
          if (closed && !library) tally("pending", -1);
        };
      },
      accept(libraryId) {
        if (closed) return false;
        const count = libraries.get(libraryId) ?? 0;
        if (count >= limits.library) {
          reject("library");
          return false;
        }
        tally("pending", -1);
        library = libraryId;
        libraries.set(library, count + 1);
        return true;
      }
    };
  }

  function reserveResponse(response, transport) {
    return reserve(response, transport, capacity => {
      throw new ApiError(429, "Live connections are busy", {retryAfter: 1, capacity});
    });
  }

  return {
    reserve(stream) {
      return reserve(stream, websocket, () => {
        stream.once("error", () => stream.destroy());
        stream.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nRetry-After: 1\r\nContent-Length: 0\r\n\r\n",
          () => stream.destroy());
      });
    },
    reserveHttp: response => reserveResponse(response, mcp),
    reserveChangeWait: response => reserveResponse(response, changes),
    reserveNoteWait: response => reserveResponse(response, noteWaits),
    snapshot: () => ({...total, rejected: {...total.rejected}, capacity: limits,
      websocket: {...websocket, rejected: {...websocket.rejected}}, mcp: {...mcp, rejected: {...mcp.rejected}},
      changes: {...changes, rejected: {...changes.rejected}}, noteWaits: {...noteWaits, rejected: {...noteWaits.rejected}}})
  };
}
