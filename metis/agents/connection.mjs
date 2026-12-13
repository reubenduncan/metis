import {isUuid} from "../service/errors.mjs";

export function libraryAddress({origin: address, library}) {
  let origin;
  try { origin = new URL(address ?? ""); }
  catch { throw new Error("Set METIS_API_ORIGIN to the Metis service origin."); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if ((origin.protocol !== "https:" && !(loopback && origin.protocol === "http:")) ||
      origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("Use an HTTPS Metis origin or a loopback HTTP origin, with only its hostname and port.");
  }
  if (!isUuid(library)) throw new Error("Set METIS_LIBRARY_ID to a lowercase library UUID.");
  const path = "/v1/libraries/" + library;
  return {origin: origin.origin, path, base: origin.origin + path};
}

/** @param {{origin: string | undefined, library: string | undefined, token: string | undefined}} options */
export function libraryConnection({origin, library, token}) {
  const address = libraryAddress({origin, library});
  if (typeof token !== "string" || token.length < 32 || /[^!-~]/.test(token)) {
    throw new Error("Set METIS_TOKEN to the library credential.");
  }
  return {...address, authorization: "Bearer " + token};
}
