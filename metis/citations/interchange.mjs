import {isDeepStrictEqual} from "node:util";
import {plugins} from "@citation-js/core";
import "@citation-js/plugin-bibtex";
import "@citation-js/plugin-ris";
import {bibliographyBatchBytes, bibliographyRecord} from "./bibliography.mjs";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const safeKey = /^[A-Za-z0-9_][A-Za-z0-9_.:+/-]{0,199}$/;
const reservedKey = new RegExp("^metis-" + uuid.source.slice(1), "i");
const issueLimit = 200;
const maxRecords = 50000;

export function conversionReport() {
  return {processed: 0, converted: 0, skipped: 0, issueCount: 0, issues: []};
}

function issue(report, record, kind, fields) {
  report.issueCount++;
  if (report.issues.length < issueLimit) report.issues.push({record, kind, ...(fields?.length && {fields})});
}

function risRecords(text) {
  let entry, current;
  const records = [];
  for (const line of text.split(/\r\n?|\n/)) {
    const field = /^([A-Z][A-Z0-9])[ \t]{1,3}-[ \t]*(.*)$/.exec(line);
    if (!field) {
      if (entry && current && line.trim()) entry[current][entry[current].length - 1] += " " + line.trim();
      continue;
    }
    const [, tag, value] = field;
    if (tag === "TY") {
      if (entry) records.push({entry, incomplete: true});
      entry = {TY: [value.trim().toUpperCase().replace(/^JOURN$/, "JOUR")]};
      current = null;
    } else if (tag === "ER" && entry) {
      records.push({entry});
      entry = current = null;
    } else if (entry && value.trim()) {
      (entry[tag] ??= []).push(value.trim());
      current = tag;
    }
  }
  if (entry) records.push({entry, incomplete: true});
  return records.map(({entry, incomplete}) => ({incomplete,
    entry: Object.fromEntries(Object.entries(entry).map(([key, values]) => [key, values.length === 1 ? values[0] : values]))}));
}

function inputBibtex(entries) {
  return plugins.input.data(entries, "@biblatex/entries+list");
}

const bibAliases = {journal: "journaltitle", year: "date", month: "date", day: "date", address: "location",
  school: "institution", organization: "institution", howpublished: "type", language: "langid"};
const risAliases = {A1: "AU", T1: "TI", CT: "TI", JF: "T2", JO: "T2", JA: "T2", J1: "T2", BT: "T2",
  N2: "AB", D1: "DO", Y1: "DA", EP: "SP"};

function droppedFields(source, rendered, aliases, except) {
  return Object.keys(source).filter(key => !except.includes(key) && !Object.hasOwn(rendered, key) &&
    !Object.hasOwn(rendered, Object.hasOwn(aliases, key) ? aliases[key] : key)).sort().slice(0, 64);
}

function preserveOrganizations(field, names) {
  if (typeof field !== "string" || !Array.isArray(names) || !field.includes("{")) return names;
  const literals = [];
  let start = 0, depth = 0, ends = -1;
  function mark(end) {
    const name = field.slice(start, end).trim();
    literals.push(name.startsWith("{") && ends === start + field.slice(start, end).trimEnd().length - 1);
  }
  for (const token of field.matchAll(/\\[{}\\]|[{}]|\s+and\s+/gi)) {
    if (token[0] === "{") depth++;
    else if (token[0] === "}" && --depth === 0 && ends < start) ends = token.index;
    else if (/^\s/.test(token[0]) && depth === 0) {
      mark(token.index);
      start = token.index + token[0].length;
    }
  }
  mark(field.length);
  return literals.length === names.length ? names.map((name, index) => literals[index] && name.family ? {literal: name.family} : name) : names;
}

function bibRecord(raw, value) {
  const hint = raw.properties.metisid;
  const generated = reservedKey.test(raw.label) ? raw.label.slice(6).toLowerCase() : undefined;
  const id = typeof hint === "string" && uuid.test(hint) ? hint.toLowerCase() : generated ?? raw.label;
  const previousKey = raw.properties.metiskey;
  const original = typeof previousKey === "string" && safeKey.test(previousKey) ? previousKey
    : raw.label.toLowerCase() === "metis-" + id ? undefined : raw.label;
  const data = {...value, id, "citation-key": original};
  for (const role of ["author", "editor", "translator"]) data[role] = preserveOrganizations(raw.properties[role], data[role]);
  return data;
}

export function parseInterchange(format, source) {
  const text = source.replace(/^\uFEFF/, "");
  const report = conversionReport();
  const bibtex = format === "bibtex";
  const parsed = bibtex ? plugins.input.data(text, "@bibtex/text").map(entry => ({entry})) : risRecords(text);
  if (!parsed.length || parsed.length > maxRecords) throw new Error("Expected 1 to " + maxRecords + " bibliography entries");
  const labels = new Map();
  if (bibtex) parsed.forEach(({entry}, index) => labels.set(entry.label, labels.has(entry.label) ? null : "record" + index));
  const entries = parsed.map(({entry}, index) => {
    if (!bibtex) return entry;
    const properties = {...entry.properties};
    const parent = properties.crossref;
    if (parent && !labels.get(parent)) {
      issue(report, index + 1, "unresolved-cross-reference", ["crossref"]);
      delete properties.crossref;
    } else if (parent) properties.crossref = labels.get(parent);
    return {...entry, label: "record" + index, properties};
  });
  const converted = bibtex ? inputBibtex(entries) : entries.map(entry => plugins.input.data(entry, "@ris/record"));
  const items = [];
  for (const [index, record] of converted.entries()) {
    const number = index + 1;
    report.processed++;
    if (parsed[index].incomplete) issue(report, number, "missing-end-marker");
    let item;
    try {
      item = bibliographyRecord(bibtex ? bibRecord(parsed[index].entry, record) : record);
      if (Buffer.byteLength(JSON.stringify(item)) + 12 > bibliographyBatchBytes) throw new Error();
    } catch {
      report.skipped++;
      issue(report, number, "invalid-reference");
      continue;
    }
    const [again] = plugins.output.format(bibtex ? "biblatex" : "ris", [item], {format: "object"});
    const omitted = bibtex ? droppedFields(entries[index].properties, again.properties, bibAliases, ["crossref", "metisid", "metiskey"])
      : droppedFields(entries[index], again, risAliases, ["TY", "ID"]);
    if (omitted.length) issue(report, number, "fields-omitted", omitted);
    items.push(item);
    report.converted++;
  }
  return {items, report};
}

function risText(entry) {
  const lines = ["TY  - " + entry.TY];
  for (const [tag, values] of Object.entries(entry)) {
    if (tag === "TY") continue;
    for (const value of [].concat(values)) lines.push(`${tag}  - ${value}`);
  }
  return lines.join("\r\n") + "\r\nER  - \r\n\r\n";
}

function bibText(entry) {
  const fields = Object.entries(entry.properties).map(([field, value]) => `  ${field} = {${value}},\n`);
  return `@${entry.type}{${entry.label},\n${fields.join("")}}\n\n`;
}

function sameField(key, original, converted) {
  if (key !== "keyword" || typeof original !== "string" || typeof converted !== "string") return isDeepStrictEqual(original, converted);
  const words = value => value.split(",").map(word => word.trim());
  return isDeepStrictEqual(words(original), words(converted));
}

export function interchangePage(format, items, report, usedKeys) {
  const bibtex = format === "bibtex";
  const source = items.map(item => {
    if (!bibtex) return item;
    const key = item["citation-key"], lower = key?.toLowerCase();
    if (key && safeKey.test(key) && !reservedKey.test(key) && !usedKeys.has(lower)) {
      usedKeys.add(lower);
      return item;
    }
    return {...item, "citation-key": "metis-" + item.id};
  });
  const raw = plugins.output.format(format, source, {format: "object"});
  const extensions = bibtex ? plugins.output.format("biblatex", source, {format: "object"}) : null;
  const parts = [];
  for (const [index, entry] of raw.entries()) {
    const item = items[index], number = ++report.processed;
    let decoded;
    if (bibtex) {
      entry.type ??= "misc";
      entry.label = source[index]["citation-key"];
      for (const field of ["abstract", "keywords", "shorttitle", "translator", "langid", "urldate", "date"]) {
        const value = extensions[index].properties[field];
        if (value !== undefined) entry.properties[field] = value;
      }
      if (entry.properties.howpublished === entry.properties.url) delete entry.properties.howpublished;
      entry.properties.metisid = item.id;
      if (item["citation-key"] && entry.label !== item["citation-key"]) {
        issue(report, number, "citation-key-changed", ["citation-key"]);
        if (safeKey.test(item["citation-key"])) entry.properties.metiskey = item["citation-key"];
      }
      parts.push(bibText(entry));
      decoded = bibRecord(entry, inputBibtex([entry])[0]);
    } else {
      entry.TY ??= "GEN";
      entry.ID = item.id;
      const pages = /^([a-z]?\d+)\s*[-–]\s*([a-z]?\d+)$/i.exec(entry.SP ?? "");
      if (pages && !entry.EP) [, entry.SP, entry.EP] = pages;
      for (const [tag, value] of Object.entries(entry)) {
        const flatten = value => String(value).replace(/[\r\n]+/g, " ").trim();
        entry[tag] = Array.isArray(value) ? value.map(flatten) : flatten(value);
      }
      parts.push(risText(entry));
      decoded = plugins.input.data(entry, "@ris/record");
    }
    const roundTrip = bibliographyRecord(decoded, {forExport: true});
    const changed = Object.keys(item).filter(key => key !== "id" && !(bibtex && key === "citation-key") &&
      !sameField(key, item[key], roundTrip[key])).sort().slice(0, 64);
    if (changed.length) issue(report, number, "fields-changed", changed);
    report.converted++;
  }
  return parts.join("");
}
