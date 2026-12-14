import {readFile, rm} from "node:fs/promises";
import {join} from "node:path";
import {reasoningEfforts, researchProvider} from "../service/research.mjs";
import {replaceProfileFile} from "./profile.mjs";

function configuration(input) {
  const {endpoint, model, reasoningEffort = ""} = input ?? {};
  if (typeof endpoint !== "string" || endpoint.length > 2048 ||
      typeof model !== "string" || !model.trim() || model.length > 200 || /[\p{Cc}\p{Cf}]/u.test(model)) {
    throw new Error("Enter the full completion endpoint and the model name.");
  }
  const url = URL.parse(endpoint.trim());
  if (!url || url.search || url.hash || url.username || url.password) {
    throw new Error("Enter a completion URL without credentials, a query, or a fragment.");
  }
  try { researchProvider({METIS_AI_URL: url.href, METIS_AI_MODEL: model.trim()}); }
  catch { throw new Error("Use an HTTP or HTTPS completion endpoint on localhost."); }
  if (reasoningEffort !== "" && !reasoningEfforts.includes(reasoningEffort)) throw new Error("Choose a valid reasoning effort.");
  return {endpoint: url.href, model: model.trim(), ...(reasoningEffort && {reasoningEffort})};
}

function apiKey(value) {
  if (typeof value !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(value)) throw new Error("Enter a valid API key.");
  return value;
}

export async function desktopResearchSettings(home, credentials, env = process.env) {
  if (env.METIS_AI_URL || env.METIS_AI_MODEL || env.METIS_AI_WORKER === "external") {
    const provider = researchProvider(env);
    return {
      provider: () => provider,
      view: () => ({managed: true, model: provider?.model}),
      async save() { throw new Error("The research provider is managed by the installation."); }
    };
  }

  const file = join(home, "research-provider.json");
  let settings, key, provider, warning;
  function install(next, secret) {
    provider = next && researchProvider({METIS_AI_URL: next.endpoint, METIS_AI_MODEL: next.model,
      METIS_AI_KEY: secret, METIS_AI_REASONING_EFFORT: next.reasoningEffort});
    settings = next;
    key = secret;
    warning = undefined;
  }
  try {
    const stored = JSON.parse(await readFile(file, "utf8"));
    settings = {...configuration(stored), ...(stored.key !== undefined && {key: stored.key})};
    let secret;
    if (settings.key !== undefined) {
      const {version, ciphertext} = settings.key ?? {};
      if (version !== 1 || typeof ciphertext !== "string" || ciphertext.length > 16000 || !credentials) throw new Error();
      const bytes = Buffer.from(ciphertext, "base64");
      if (!bytes.length || bytes.toString("base64") !== ciphertext) throw new Error();
      const {result} = await credentials.open(bytes);
      const saved = JSON.parse(result);
      if (saved?.endpoint !== settings.endpoint) throw new Error();
      secret = apiKey(saved.key);
    }
    install(settings, secret);
  } catch (error) {
    if (error?.code !== "ENOENT") warning = "Metis could not load the saved model. Check the settings and unlock or replace its API key.";
  }

  function view() {
    return {endpoint: settings?.endpoint, model: settings?.model, reasoningEffort: settings?.reasoningEffort,
      hasKey: Boolean(settings?.key), configured: Boolean(provider), warning};
  }
  return {
    provider: () => provider ?? null,
    view,
    async save(input) {
      if (input === null) {
        await rm(file, {force: true});
        install(undefined);
        return view();
      }
      const next = configuration(input);
      if (input.key !== undefined && typeof input.key !== "string") throw new Error("Enter a valid API key.");
      const newKey = input.key?.trim() ?? "";
      let secret;
      if (newKey) {
        if (input.clearKey === true) throw new Error("Choose whether to replace or remove the API key.");
        secret = apiKey(newKey);
        const contents = JSON.stringify({endpoint: next.endpoint, key: secret});
        const bytes = await credentials?.seal(contents);
        if (!bytes || (await credentials.open(bytes)).result !== contents) throw new Error("Unlock the system credential store to save an API key.");
        next.key = {version: 1, ciphertext: bytes.toString("base64")};
      } else if (next.endpoint === settings?.endpoint && settings.key && input.clearKey !== true) {
        if (!key) throw new Error("Enter a replacement API key or remove the saved key.");
        next.key = settings.key;
        secret = key;
      }
      await replaceProfileFile(file, next);
      install(next, secret);
      return view();
    }
  };
}
