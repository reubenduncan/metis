// Electron 45 uses Chromium's v10 fallback on Linux without a system key.
// Its Secret Service and portal providers produce v11 and v12 respectively.
function systemProtected(platform, bytes) {
  const tag = bytes.subarray(0, 3).toString("ascii");
  return platform === "linux" ? tag === "v11" || tag === "v12" : tag === "v10";
}

export function systemCredentials(safeStorage, platform = process.platform) {
  const unavailable = () => new Error("Unlock the system credential store and reopen Metis");
  return {
    async seal(value) {
      let encrypted;
      try { encrypted = await safeStorage.encryptStringAsync(value); }
      catch { throw unavailable(); }
      if (systemProtected(platform, encrypted)) return encrypted;
      if (platform === "linux" && encrypted.subarray(0, 3).toString("ascii") === "v10") return null;
      throw unavailable();
    },
    async open(encrypted) {
      if (!systemProtected(platform, encrypted)) throw unavailable();
      try { return await safeStorage.decryptStringAsync(encrypted); }
      catch { throw unavailable(); }
    }
  };
}
