import * as oidc from "openid-client";
import {EncryptJWT, jwtDecrypt} from "jose";
import {ApiError, isUuid, uuid} from "./errors.mjs";
import {desktopSessionToken, tokenDigest} from "./members.mjs";

const transactionCookie = "__Host-metis-oidc";
const desktopTransactionCookie = "__Host-metis-desktop-oidc";
const sessionCookie = "__Host-metis-session";
const transactionSeconds = 600;
const desktopCodeSeconds = 90;
const sessionMs = 8 * 60 * 60 * 1000;
const digest = /^[a-f0-9]{64}$/;
const desktopProof = /^[A-Za-z0-9_-]{43}$/;
const desktopRedirect = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/metis-sign-in$/;
const restrictedURL = url => url.protocol === "https:" || (url.protocol === "http:" &&
  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));

function configuredURL(value, {endpoint = false} = {}) {
  const url = new URL(value ?? "");
  if (!restrictedURL(url) || url.username || url.password || (!endpoint && url.search) || url.hash) {
    throw new Error("Invalid institutional sign-in URL");
  }
  return url;
}

export function oidcSettings(env = process.env) {
  const {METIS_OIDC_ISSUER: issuer, METIS_OIDC_CLIENT_ID: clientId, METIS_OIDC_CLIENT_SECRET: secret,
    METIS_OIDC_COOKIE_KEY: cookieKey, METIS_PUBLIC_ORIGIN: publicOrigin, METIS_OIDC_CLIENT_AUTH: authentication} = env;
  if (!issuer) return null;
  const provider = configuredURL(issuer), origin = configuredURL(publicOrigin);
  if (origin.pathname !== "/" || !clientId || !secret || !digest.test(cookieKey ?? "")) {
    throw new Error("Configure METIS_PUBLIC_ORIGIN, OIDC client credentials and a 32-byte hexadecimal cookie key");
  }
  if (origin.protocol === "https:" && provider.protocol !== "https:") throw new Error("Use an HTTPS identity provider for an HTTPS Metis installation");
  const method = authentication || "client_secret_basic";
  if (!["client_secret_basic", "client_secret_post"].includes(method)) throw new Error("Invalid METIS_OIDC_CLIENT_AUTH");
  return {issuer, provider, origin: origin.origin, clientId, secret, method, key: Buffer.from(cookieKey, "hex")};
}

function cookie(req, name) {
  const matches = (req.headers.cookie ?? "").split(/;\s*/).filter(part => part.startsWith(name + "="));
  return matches.length === 1 ? matches[0].slice(name.length + 1) : undefined;
}

function setCookie(res, name, value, seconds, sameSite) {
  res.appendHeader("Set-Cookie", `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=${sameSite}; Max-Age=${seconds}`);
}

function sessionFrom(req) {
  const [library, token, extra] = (cookie(req, sessionCookie) ?? "").split(".");
  if (!isUuid(library) || !digest.test(token ?? "") || extra !== undefined) return null;
  return {library, sessionId: tokenDigest(token)};
}

export function institutionalAccess(settings, resolveLibrary) {
  if (!settings) return null;
  const {issuer, provider, origin, clientId, secret, method, key} = settings;
  const callback = origin + "/auth/callback";
  const exchange = origin + "/auth/desktop/exchange";
  let configuration;
  function openId() {
    if (!configuration) {
      const allowLoopback = provider.protocol === "http:";
      const authentication = method === "client_secret_post" ? oidc.ClientSecretPost(secret) : oidc.ClientSecretBasic(secret);
      configuration = oidc.discovery(provider, clientId, undefined, authentication, {
        timeout: 8,
        ...(allowLoopback && {execute: [oidc.allowInsecureRequests]})
      }).then(config => {
        const metadata = config.serverMetadata();
        if (metadata.issuer !== issuer) throw new Error("Issuer does not match its configuration");
        for (const uri of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri]) {
          if (configuredURL(uri, {endpoint: true}).protocol !== "https:" && !allowLoopback) throw new Error("Identity provider endpoints require HTTPS");
        }
        oidc.enableNonRepudiationChecks(config);
        return config;
      }).catch(error => { configuration = undefined; throw error; });
    }
    return configuration;
  }

  function requireWebOrigin(req) {
    if (req.headers.origin !== origin) throw new ApiError(403, "Expected a request from the Metis origin");
  }

  const encryption = {keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"]};
  function seal(data, audience, typ, seconds) {
    return new EncryptJWT(data).setAudience(audience).setIssuer(issuer)
      .setProtectedHeader({alg: "dir", enc: "A256GCM", typ}).setIssuedAt().setExpirationTime(seconds + "s").encrypt(key);
  }
  async function begin(res, library, desktop) {
    const verifier = oidc.randomPKCECodeVerifier(), state = oidc.randomState(), nonce = oidc.randomNonce();
    let location;
    try {
      location = oidc.buildAuthorizationUrl(await openId(), {redirect_uri: callback, scope: "openid", state, nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256"});
    } catch { throw new ApiError(502, "The institutional identity provider is unavailable"); }
    const name = desktop ? desktopTransactionCookie : transactionCookie;
    const encrypted = await seal({library, state, nonce, verifier, ...(desktop && {desktop})}, callback, "metis-oidc-login", transactionSeconds);
    setCookie(res, name, encrypted, transactionSeconds, "Lax");
    return location.href;
  }
  function finishDesktop(res, login, result) {
    const target = new URL(login.desktop.redirect);
    target.search = new URLSearchParams({state: login.desktop.state, ...result});
    res.writeHead(303, {location: target.href}).end();
  }

  return {
    issuer,
    authenticateDesktop(context, token) {
      if (!context || !desktopSessionToken.test(token ?? "")) return null;
      return context.library.members.authenticateSession(tokenDigest(token), issuer);
    },
    async authenticate(req, context, sessionId, {socket = false} = {}) {
      const sameOrigin = req.headers.origin === origin;
      const noOriginRead = !socket && !req.headers.origin && ["GET", "HEAD"].includes(req.method);
      if (typeof sessionId !== "string" || !digest.test(sessionId) || (!sameOrigin && !noOriginRead)) return null;
      const ticket = sessionFrom(req);
      if (!ticket || !context || ticket.library !== context.libraryId || ticket.sessionId !== sessionId) return null;
      return context.library.members.authenticateSession(sessionId, issuer);
    },
    async route(req, res, url, readBody) {
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (req.method === "GET" && url.pathname === "/auth/session") {
        const ticket = sessionFrom(req);
        const context = ticket && await resolveLibrary(ticket.library);
        const member = await context?.library.members.sessionMember(ticket.sessionId, issuer);
        res.end(JSON.stringify({enabled: true, desktop: true, origin, ...(member && {...ticket, member})}));
        return;
      }
      if (req.method === "POST" && url.pathname === "/auth/start") {
        requireWebOrigin(req);
        const library = uuid((await readBody(req, 4000)).library);
        res.end(JSON.stringify({location: await begin(res, library)}));
        return;
      }
      if (req.method === "GET" && url.pathname === "/auth/desktop/start") {
        const library = uuid(url.searchParams.get("library"));
        const redirect = url.searchParams.get("redirect_uri"), challenge = url.searchParams.get("code_challenge");
        const state = url.searchParams.get("state");
        if (!desktopRedirect.test(redirect ?? "") || !URL.canParse(redirect) || !desktopProof.test(challenge ?? "") || !desktopProof.test(state ?? "")) {
          throw new ApiError(400, "Invalid desktop sign-in request");
        }
        res.writeHead(303, {location: await begin(res, library, {redirect, challenge, state})}).end();
        return;
      }
      if (req.method === "GET" && url.pathname === "/auth/callback") {
        let login, subject;
        try {
          const transactions = await Promise.all([transactionCookie, desktopTransactionCookie].map(async name => {
            const value = cookie(req, name);
            if (!value) return null;
            const decoded = await jwtDecrypt(value, key, {issuer, audience: callback, typ: "metis-oidc-login", ...encryption}).catch(() => null);
            return decoded?.payload ?? null;
          }));
          login = transactions.find(transaction => transaction?.state === url.searchParams.get("state"));
          if (!login) throw new Error("Invalid sign-in state");
          setCookie(res, login.desktop ? desktopTransactionCookie : transactionCookie, "", 0, "Lax");
          const tokens = await oidc.authorizationCodeGrant(await openId(), new URL(url.search, callback), {
            pkceCodeVerifier: login.verifier, expectedState: login.state, expectedNonce: login.nonce, idTokenExpected: true
          });
          subject = tokens.claims()?.sub;
        } catch {
          if (login?.desktop) finishDesktop(res, login, {error: "failed"});
          else res.writeHead(303, {location: "/?signIn=failed"}).end();
          return;
        }
        if (login.desktop) {
          try {
            const context = subject && await resolveLibrary(login.library);
            const code = context && await seal({library: login.library, subject, ...login.desktop}, exchange, "metis-desktop-code", desktopCodeSeconds);
            const issued = code && await context.library.members.issueDesktopSignIn(issuer, subject, tokenDigest(code), Date.now() + desktopCodeSeconds * 1000);
            finishDesktop(res, login, issued ? {code} : {error: "denied"});
          } catch { finishDesktop(res, login, {error: "failed"}); }
          return;
        }
        const context = await resolveLibrary(login.library);
        const session = subject && await context?.library.members.openInstitution(issuer, subject, Date.now() + sessionMs);
        if (session) setCookie(res, sessionCookie, login.library + "." + session.token,
          Math.ceil((session.expiresAt - Date.now()) / 1000), "Strict");
        res.writeHead(303, {location: session ? "/" : "/?signIn=denied"}).end();
        return;
      }
      if (req.method === "POST" && url.pathname === "/auth/desktop/exchange") {
        const {code, verifier, redirect, state} = await readBody(req, 4000);
        if (typeof code !== "string" || typeof verifier !== "string" || !desktopProof.test(verifier)) {
          throw new ApiError(400, "Invalid desktop sign-in code");
        }
        const decoded = await jwtDecrypt(code, key, {issuer, audience: exchange, typ: "metis-desktop-code", ...encryption}).catch(() => null);
        const handoff = decoded?.payload;
        if (!handoff || handoff.redirect !== redirect || handoff.state !== state || handoff.challenge !== await oidc.calculatePKCECodeChallenge(verifier)) {
          throw new ApiError(401, "Invalid or expired desktop sign-in code");
        }
        const context = await resolveLibrary(handoff.library);
        const session = await context?.library.members.openInstitution(issuer, handoff.subject, Date.now() + sessionMs, tokenDigest(code));
        if (!session) throw new ApiError(403, "This account has no access or the sign-in code has already been used");
        res.end(JSON.stringify(session));
        return;
      }
      if (req.method === "POST" && url.pathname === "/auth/desktop/sign-out") {
        const {library} = await readBody(req, 4000);
        const token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
        if (!desktopSessionToken.test(token ?? "")) throw new ApiError(401, "Institutional session has ended");
        const context = await resolveLibrary(uuid(library));
        await context?.library.members.closeSession(tokenDigest(token));
        res.statusCode = 204;
        res.end();
        return;
      }
      if (req.method === "POST" && url.pathname === "/auth/sign-out") {
        requireWebOrigin(req);
        const ticket = sessionFrom(req);
        if (!ticket || req.headers["x-metis-session"] !== ticket.sessionId) throw new ApiError(401, "Institutional session has ended");
        const context = await resolveLibrary(ticket.library);
        await context?.library.members.closeSession(ticket.sessionId);
        setCookie(res, sessionCookie, "", 0, "Strict");
        res.statusCode = 204;
        res.end();
        return;
      }
      throw new ApiError(404, "Unknown sign-in route");
    }
  };
}
