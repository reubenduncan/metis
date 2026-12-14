import {timingSafeEqual} from "node:crypto";
import {parse} from "parse5";
import {arxivIdentifier, arxivOrigin, arxivProvenance} from "../citations/arxiv-identifier.mjs";
import {checkedPdfBody} from "./capture-pdf.mjs";
import {ApiError} from "./errors.mjs";

const offerMs = 10 * 60_000;

function* descendants(node) {
  const stack = [...(node.childNodes ?? [])].reverse();
  while (stack.length) {
    const child = stack.pop();
    yield child;
    for (let i = (child.childNodes?.length ?? 0) - 1; i >= 0; i--) stack.push(child.childNodes[i]);
  }
}

const attribute = (node, name) => node.attrs?.find(item => item.name === name)?.value;
const hasClass = (node, name) => attribute(node, "class")?.split(/\s+/).includes(name);

function edition(html, id, requested) {
  const nodes = [...descendants(parse(html))];
  const head = nodes.find(node => node.tagName === "head");
  const meta = head && [...descendants(head)].find(node => node.tagName === "meta" && attribute(node, "name") === "citation_arxiv_id");
  if (arxivIdentifier(meta && attribute(meta, "content"))?.id !== id) return null;
  const history = nodes.find(node => hasClass(node, "submission-history"));
  if (!history) return null;
  // The selected version has a plain version label. Other versions link
  // to their own abstract pages. citation_pdf_url can point to the latest.
  const versions = [...descendants(history)].flatMap(node => {
    if (node.tagName !== "strong") return [];
    const children = [...descendants(node)];
    if (children.some(child => child.tagName === "a")) return [];
    const text = children.filter(child => child.nodeName === "#text").map(child => child.value).join("");
    const match = /^\[v([1-9][0-9]{0,5})\]$/.exec(text.trim());
    return match ? [Number(match[1])] : [];
  });
  if (versions.length !== 1 || (requested !== null && versions[0] !== requested)) return null;
  const versionedId = id + "v" + versions[0];
  const licenseBox = nodes.find(node => hasClass(node, "abs-license"));
  const links = licenseBox ? [...descendants(licenseBox)].filter(node => node.tagName === "a" && hasClass(node, "has_license")) : [];
  const source = links.length === 1 && arxivProvenance(versionedId, attribute(links[0], "href"));
  return source || {versionedId, articleUrl: arxivOrigin + "/abs/" + versionedId};
}

export function arxivVersion(value) {
  if (value === null) return null;
  if (!/^[1-9][0-9]{0,5}$/.test(value)) throw new ApiError(400, "Enter an arXiv version number between 1 and 999999");
  return Number(value);
}

export function arxivOffer(library, item, source, sign) {
  const encoded = Buffer.from(JSON.stringify({library, item, versionedId: source.versionedId, licenseUrl: source.licenseUrl,
    expires: Date.now() + offerMs})).toString("base64url");
  return encoded + "." + sign(encoded);
}

export function arxivSelection(library, item, offer, sign) {
  const parts = typeof offer === "string" && /^([\w-]{1,1500})\.([\w-]{43})$/.exec(offer);
  if (parts && timingSafeEqual(Buffer.from(parts[2]), Buffer.from(sign(parts[1])))) {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url"));
    const source = arxivProvenance(parsed.versionedId, parsed.licenseUrl);
    if (parsed.library === library && parsed.item === item && source && Number.isSafeInteger(parsed.expires)) {
      return {...source, id: arxivIdentifier(source.versionedId).id, expires: parsed.expires};
    }
  }
  throw new ApiError(400, "Choose an arXiv PDF from the lookup for this reference");
}

function upstreamRate(response) {
  const header = response.headers.get("retry-after");
  const seconds = /^\d+$/.test(header ?? "") ? Number(header) : Math.ceil((Date.parse(header) - Date.now()) / 1000);
  return Number.isSafeInteger(seconds) ? Math.max(15, seconds) : 30;
}

export function arxivProvider(withSlot, {email = process.env.METIS_ARXIV_EMAIL, fetcher = fetch} = {}) {
  const contact = email?.trim();
  if (!contact) return null;
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(contact) || contact.length > 254) {
    throw new Error("Invalid METIS_ARXIV_EMAIL");
  }

  function request(path, signal, type, consume) {
    signal.throwIfAborted();
    return withSlot(async defer => {
      signal.throwIfAborted();
      let response;
      try { response = await fetcher(arxivOrigin + path, {signal, redirect: "error", headers: {"user-agent": "Metis (" + contact + ")"}}); }
      catch { throw new ApiError(502, "arXiv is temporarily unavailable"); }
      try {
        if (response.status === 429 || (response.status === 503 && response.headers.has("retry-after"))) {
          const retryAfter = upstreamRate(response);
          defer(retryAfter);
          throw new ApiError(429, "arXiv is temporarily limiting requests", {retryAfter});
        }
        if (response.status === 404) throw new ApiError(404, "This arXiv version is unavailable");
        const media = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
        if (!response.ok || !response.body || (media !== type && !(type === "application/pdf" && media === "application/octet-stream"))) {
          throw new ApiError(502, "arXiv returned an unexpected response");
        }
        return await consume(response);
      } finally { await response.body?.cancel().catch(() => {}); }
    });
  }

  return {
    lookup(id, version, cancel) {
      const signal = AbortSignal.any([cancel, AbortSignal.timeout(12_000)]);
      return request("/abs/" + id + (version ? "v" + version : ""), signal, "text/html", async response => {
        const chunks = [];
        let size = 0;
        try {
          for await (const chunk of response.body) {
            size += chunk.byteLength;
            if (size > 512_000) throw new Error("Oversized abstract page");
            chunks.push(chunk);
          }
        } catch { throw new ApiError(502, "arXiv returned an unreadable abstract page"); }
        const result = edition(Buffer.concat(chunks).toString("utf8"), id, version);
        if (!result) throw new ApiError(409, "arXiv did not confirm the requested version");
        return result;
      });
    },
    download(source, cancel, maxBytes, consume) {
      const signal = AbortSignal.any([cancel, AbortSignal.timeout(30_000)]);
      return request("/pdf/" + source.versionedId, signal, "application/pdf", response => {
        const body = checkedPdfBody(response.body, maxBytes, Number(response.headers.get("content-length")));
        return consume("arXiv " + source.versionedId.replace("/", "-") + ".pdf", body);
      });
    }
  };
}
