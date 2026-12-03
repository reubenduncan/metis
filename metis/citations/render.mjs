import CSL from "citeproc";
import {readFileSync, readdirSync} from "node:fs";
import {portableManifest} from "./manifest.mjs";
import {dateFields, dateText} from "./dates.mjs";

// These are the gitlinks in the pinned Zotero release. Include both directories
// in desktop and server distributions so an exported snapshot also works offline.
const styles = new URL("../../styles/", import.meta.url);
const locales = new URL("../../chrome/content/zotero/locale/csl/", import.meta.url);
export const styleVersion = "dff7452b247935809c93c993f92ad135ffb1dd91";
export const localeVersion = "bc0a222b4ca526126faf892c35b2b7b1215c10eb";
const files = new Map();
function xml(dir, filename) {
  const url = new URL(filename, dir);
  if (!files.has(url.href)) files.set(url.href, readFileSync(url, "utf8"));
  return files.get(url.href);
}

export function catalog() {
  return {styleVersion, localeVersion,
    styles: readdirSync(styles).filter(name => name.endsWith(".csl")).map(name => name.slice(0, -4)).sort(),
    locales: readdirSync(locales).filter(name => /^locales-[\w-]+\.xml$/.test(name)).map(name => name.slice(8, -4)).sort()};
}

export function render(manifest) {
  const data = portableManifest(manifest);
  if (data.styleVersion !== styleVersion || data.localeVersion !== localeVersion) {
    throw new TypeError("Requested style or locale bundle version is unavailable");
  }
  const available = catalog();
  if (!available.styles.includes(data.style) || !available.locales.includes(data.locale)) {
    throw new TypeError("Unknown style or locale");
  }
  for (const item of data.items) {
    for (const field of dateFields) {
      const parts = item[field]?.["date-parts"];
      // Citeproc requires equal precision at both ends of a structured range.
      if (parts?.length === 2 && parts[0].length !== parts[1].length) {
        item[field] = {literal: dateText(item[field], "–")};
      }
    }
  }
  const items = new Map(data.items.map(item => [item.id, item]));
  const engine = new CSL.Engine({
    retrieveItem: id => items.get(id),
    retrieveLocale: lang => available.locales.includes(lang) ? xml(locales, "locales-" + lang + ".xml") : false
  }, xml(styles, data.style + ".csl"), data.locale, true);
  engine.setOutputFormat("text");
  const preceding = [];
  const citations = data.clusters.map(cluster => ({id: cluster.id, text: ""}));
  for (const cluster of data.clusters) {
    const noteIndex = cluster.noteIndex ?? 0;
    const citation = {citationID: cluster.id, citationItems: cluster.references, properties: {noteIndex}};
    const [, updates] = engine.processCitationCluster(citation, preceding, []);
    for (const [index, value] of updates) citations[index].text = value;
    preceding.push([cluster.id, noteIndex]);
  }
  const bibliography = engine.makeBibliography();
  return {citations, bibliography: bibliography ? bibliography[1].map(entry => entry.trim()) : []};
}
