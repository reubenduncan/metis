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
  let open = 0, pending = 0;
  const libraries = new Map();
  const rejected = {gateway: 0, pending: 0, library: 0};

  function reserve(stream) {
    const exhausted = open >= limits.gateway ? "gateway" : pending >= limits.pending ? "pending" : null;
    if (exhausted) {
      rejected[exhausted]++;
      stream.once("error", () => stream.destroy());
      stream.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nRetry-After: 1\r\nContent-Length: 0\r\n\r\n",
        () => stream.destroy());
      return null;
    }
    open++;
    pending++;
    let closed = false, authenticating = false, library;
    stream.once("close", () => {
      closed = true;
      open--;
      if (library) {
        const count = libraries.get(library) - 1;
        if (count) libraries.set(library, count);
        else libraries.delete(library);
      } else if (!authenticating) pending--;
    });
    return {
      begin() {
        authenticating = true;
        return () => {
          authenticating = false;
          // A disconnect cannot free an authentication slot while its SQL work is still running.
          if (closed && !library) pending--;
        };
      },
      accept(libraryId) {
        if (closed) return false;
        const count = libraries.get(libraryId) ?? 0;
        if (count >= limits.library) {
          rejected.library++;
          return false;
        }
        pending--;
        library = libraryId;
        libraries.set(library, count + 1);
        return true;
      }
    };
  }

  return {reserve, snapshot: () => ({open, pending, capacity: limits, rejected: {...rejected}})};
}
