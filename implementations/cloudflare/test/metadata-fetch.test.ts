import test from "node:test";
import assert from "node:assert/strict";
import { fetchMetadataDocument } from "../src/platform.ts";

const STRICT = { allowLoopbackHttp: false };

test("metadata documents are fetched with fetch, without following redirects", async (t) => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
  const res = await fetchMetadataDocument(new URL("https://claude.ai/oauth/claude-code-client-metadata"), { headers: { accept: "application/json" }, redirect: "follow" }, STRICT);
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "https://claude.ai/oauth/claude-code-client-metadata");
  assert.equal(calls[0]!.init?.redirect, "manual");
  assert.equal(calls[0]!.init?.method, "GET");
});

test("metadata document URLs on private or local hosts, or over HTTP, are refused", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response("{}"));
  for (const url of ["http://example.com/client", "https://10.0.0.5/client", "https://169.254.169.254/client", "https://[::1]/client", "https://printer.local/client", "https://localhost/client"]) {
    await assert.rejects(fetchMetadataDocument(new URL(url), undefined, STRICT), TypeError, url);
  }
  // Test mode allows plain HTTP to loopback only.
  for (const url of ["http://10.0.0.5/client", "http://example.com/client"]) {
    await assert.rejects(fetchMetadataDocument(new URL(url), undefined, { allowLoopbackHttp: true }), TypeError, url);
  }
  assert.equal(fetchMock.mock.callCount(), 0);
  await fetchMetadataDocument(new URL("http://127.0.0.1:9999/client.json"), undefined, { allowLoopbackHttp: true });
  assert.equal(fetchMock.mock.callCount(), 1);
});
