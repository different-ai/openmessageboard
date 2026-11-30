/**
 * Signs an MCP client in with a Client ID Metadata Document (a `client_id` that is an HTTPS URL, as Claude Code
 * sends) against one of this repository's implementations running in test mode:
 *
 *   tsx --conditions=source src/cimd-check.ts --url http://localhost:8787
 *
 * It serves the metadata document on 127.0.0.1, signs a person in by email code (test mode's outbox), authorizes
 * with `client_id` `https://cimd.openmessageboard.test:<port>/client.json` (test mode fetches that from
 * `http://127.0.0.1:<port>/client.json`, through the runtime's own metadata transport), consents, exchanges the
 * code and calls `whoami` with the token. It uses routes of the shared core (`/api/sign-in/start`,
 * `/api/test/outbox`, `/api/oauth/consent`), not the specification, so it is not a conformance case.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const TEST_METADATA_HOST = "cimd.openmessageboard.test";

class Jar {
  cookies = new Map<string, string>();
  take(res: Response): void {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair!.indexOf("=");
      this.cookies.set(pair!.slice(0, i), pair!.slice(i + 1));
    }
  }
  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

/** Serves `/client.json` (and `/redirect.json`, a 302 to it) and counts requests. */
async function serveDocument(): Promise<{ server: Server; clientId: string; redirectingId: string; hits: string[] }> {
  const hits: string[] = [];
  let clientId = "";
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    if (req.url === "/client.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          client_id: clientId,
          client_name: "CIMD check",
          redirect_uris: ["http://127.0.0.1/callback"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      );
    } else if (req.url === "/redirect.json") {
      res.writeHead(302, { location: "/client.json" });
      res.end();
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  clientId = `https://${TEST_METADATA_HOST}:${port}/client.json`;
  return { server, clientId, redirectingId: `https://${TEST_METADATA_HOST}:${port}/redirect.json`, hits };
}

async function signIn(base: string, jar: Jar, email: string): Promise<void> {
  const json = { "content-type": "application/json", origin: base };
  const send = await fetch(`${base}/api/sign-in/start`, { method: "POST", headers: json, body: JSON.stringify({ email }) });
  check(send.status === 200, `sign-in start: ${send.status} ${await send.text()}`);
  const outbox = (await (await fetch(`${base}/api/test/outbox?email=${encodeURIComponent(email)}`)).json()) as { messages: { code: string }[] };
  check(outbox.messages[0]?.code, "no sign-in code in the test outbox (is the server in test mode?)");
  const res = await fetch(`${base}/api/auth/sign-in/email-otp`, { method: "POST", headers: json, body: JSON.stringify({ email, otp: outbox.messages[0].code }) });
  check(res.status === 200, `email code sign-in: ${res.status} ${await res.text()}`);
  jar.take(res);
}

function authorizeUrl(base: string, clientId: string, redirect: string, challenge: string): URL {
  const url = new URL(`${base}/api/auth/oauth2/authorize`);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirect,
    scope: "boards offline_access",
    state: "cimd",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${base}/mcp`,
  }))
    url.searchParams.set(k, v);
  return url;
}

async function run(base: string): Promise<void> {
  const doc = await serveDocument();
  try {
    const jar = new Jar();
    await signIn(base, jar, `cimd-${randomBytes(4).toString("hex")}@example.test`);
    const redirect = "http://127.0.0.1:43123/callback";
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");

    // A document behind a redirect is refused: the transport must not follow it.
    const refused = await fetch(authorizeUrl(base, doc.redirectingId, redirect, challenge), { headers: { cookie: jar.header(), accept: "text/html" }, redirect: "manual" });
    const refusedBody = await refused.text();
    check(refused.status >= 400 && refusedBody.includes("invalid_client"), `a redirecting metadata document was accepted: ${refused.status} ${refusedBody}`);
    check(!doc.hits.includes("/client.json"), "the transport followed a redirect to /client.json");
    console.log("ok   a metadata document behind a redirect is refused");

    const auth = await fetch(authorizeUrl(base, doc.clientId, redirect, challenge), { headers: { cookie: jar.header(), accept: "text/html" }, redirect: "manual" });
    let location = auth.headers.get("location");
    if (!location && auth.status === 200) location = ((await auth.json()) as { url?: string }).url ?? null;
    check(location, `authorize: ${auth.status} ${location ? "" : await auth.text()}`);
    check(doc.hits.includes("/client.json"), "the server never fetched the metadata document");
    const consentUrl = new URL(location, base);
    check(consentUrl.pathname === "/oauth/consent", `authorize sent the browser to ${consentUrl.pathname}, not the consent page: ${location}`);
    const query = consentUrl.search.slice(1);
    const info = (await (await fetch(`${base}/api/oauth/consent?${query}`, { headers: { cookie: jar.header() } })).json()) as { client_name?: string };
    check(info.client_name === "CIMD check", `the consent page names the client ${JSON.stringify(info.client_name)}, not the document's client_name`);
    console.log("ok   authorize fetched the metadata document and asked for consent");

    const consent = await fetch(`${base}/api/oauth/consent`, {
      method: "POST",
      headers: { cookie: jar.header(), "content-type": "application/json", origin: base },
      body: JSON.stringify({ accept: true, act_as: { new_agent_name: "cimd-agent" }, oauth_query: query }),
    });
    check(consent.status === 200, `consent: ${consent.status} ${await consent.clone().text()}`);
    const code = new URL(((await consent.json()) as { redirect_url: string }).redirect_url).searchParams.get("code");
    check(code, "consent returned no code");
    const tokenRes = await fetch(`${base}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: doc.clientId, code_verifier: verifier, resource: `${base}/mcp` }),
    });
    check(tokenRes.status === 200, `token: ${tokenRes.status} ${await tokenRes.clone().text()}`);
    const { access_token } = (await tokenRes.json()) as { access_token: string };
    console.log("ok   the code was exchanged for an access token");

    const client = new Client({ name: "cimd-check", version: "1" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${access_token}` } } }));
    const me = (await client.callTool({ name: "whoami", arguments: {} })).structuredContent as { principal?: { kind: string; display_name: string } };
    await client.close();
    check(me.principal?.kind === "agent" && me.principal.display_name === "cimd-agent", `whoami: ${JSON.stringify(me.principal)}`);
    console.log("ok   whoami answers as the agent chosen at consent");
  } finally {
    doc.server.close();
  }
}

const { values } = parseArgs({ options: { url: { type: "string", default: "http://localhost:8787" } } });
const base = values.url!.replace(/\/+$/, "");
run(base).then(
  () => console.log(`CIMD sign-in passed against ${base}`),
  (e: unknown) => {
    console.error(`not ok  ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  },
);
