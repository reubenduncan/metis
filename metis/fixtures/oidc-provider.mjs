import {createHash, randomUUID} from "node:crypto";
import {once} from "node:events";
import {createServer} from "node:http";
import {text} from "node:stream/consumers";
import {exportJWK, generateKeyPair, SignJWT} from "jose";

export async function testIssuer(t) {
  const {publicKey, privateKey} = await generateKeyPair("RS256", {extractable: true});
  const jwk = {...await exportJWK(publicKey), kid: "fixture", alg: "RS256", use: "sig"};
  const clientId = "metis-fixture", secret = randomUUID();
  const codes = new Map();
  const state = {subject: "faculty-fixture", altered: null, exchanges: 0};
  let origin;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    function json(result, status = 200) {
      res.writeHead(status, {"content-type": "application/json", "cache-control": "no-store"}).end(JSON.stringify(result));
    }
    if (url.pathname === "/.well-known/openid-configuration") return json({issuer: origin,
      authorization_endpoint: origin + "/authorize", token_endpoint: origin + "/token", jwks_uri: origin + "/jwks",
      response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], subject_types_supported: ["public"],
      token_endpoint_auth_methods_supported: ["client_secret_basic"], id_token_signing_alg_values_supported: ["RS256"]});
    if (url.pathname === "/jwks") return json({keys: [jwk]});
    if (url.pathname === "/authorize") {
      const params = url.searchParams;
      if (params.get("client_id") !== clientId || params.get("response_type") !== "code" || params.get("scope") !== "openid" ||
          params.get("code_challenge_method") !== "S256" || !params.get("nonce") || !params.get("state")) {
        return json({error: "invalid_request"}, 400);
      }
      const redirect = new URL(params.get("redirect_uri"));
      if (redirect.hostname !== "127.0.0.1" || redirect.pathname !== "/auth/callback") return json({error: "invalid_request"}, 400);
      const code = randomUUID();
      codes.set(code, {redirect: redirect.href, challenge: params.get("code_challenge"), nonce: params.get("nonce"),
        subject: state.subject, altered: state.altered});
      redirect.searchParams.set("code", code);
      redirect.searchParams.set("state", params.get("state"));
      return res.writeHead(302, {location: redirect.href}).end();
    }
    if (req.method === "POST" && url.pathname === "/token") {
      state.exchanges++;
      const form = new URLSearchParams(await text(req));
      const code = form.get("code");
      const exchange = codes.get(code);
      codes.delete(code);
      const basic = req.headers.authorization?.match(/^Basic (.+)$/)?.[1] ?? "";
      const credentials = Buffer.from(basic, "base64").toString().split(":").map(part => decodeURIComponent(part));
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (!exchange || challenge !== exchange.challenge || form.get("redirect_uri") !== exchange.redirect ||
          credentials[0] !== clientId || credentials[1] !== secret || form.get("grant_type") !== "authorization_code") return json({error: "invalid_grant"}, 400);
      let token = await new SignJWT({nonce: exchange.altered === "nonce" ? "unexpected" : exchange.nonce})
        .setProtectedHeader({alg: "RS256", kid: "fixture"}).setIssuer(origin)
        .setAudience(clientId).setSubject(exchange.subject).setIssuedAt().setExpirationTime("5m").sign(privateKey);
      if (exchange.altered === "signature") {
        const parts = token.split(".");
        parts[2] = (parts[2][0] === "A" ? "B" : "A") + parts[2].slice(1);
        token = parts.join(".");
      }
      return json({access_token: "opaque-fixture", token_type: "Bearer", expires_in: 300, id_token: token});
    }
    return json({error: "not_found"}, 404);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://localhost:" + server.address().port;
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return {state, settings(publicOrigin) {
    return {METIS_OIDC_ISSUER: origin, METIS_OIDC_CLIENT_ID: clientId, METIS_OIDC_CLIENT_SECRET: secret,
      METIS_OIDC_COOKIE_KEY: createHash("sha256").update(secret).digest("hex"), METIS_PUBLIC_ORIGIN: publicOrigin};
  }};
}
