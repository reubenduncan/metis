import {isUuid} from "../service/errors.mjs";

/** @param {{origin: string | undefined, library: string | undefined, token: string | undefined}} options */
export function libraryConnection({origin: address, library, token}) {
  let origin;
  try { origin = new URL(address ?? ""); }
  catch { throw new Error("Set METIS_API_ORIGIN to the Metis service origin."); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if ((origin.protocol !== "https:" && !(loopback && origin.protocol === "http:")) ||
      origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("Use an HTTPS Metis origin or a loopback HTTP origin, with only its hostname and port.");
  }
  if (!isUuid(library)) throw new Error("Set METIS_LIBRARY_ID to a lowercase library UUID.");
  if (typeof token !== "string" || token.length < 32 || /[^!-~]/.test(token)) {
    throw new Error("Set METIS_TOKEN to the library credential.");
  }
  const path = "/v1/libraries/" + library;
  return {origin: origin.origin, path, base: origin.origin + path, authorization: "Bearer " + token};
}
