import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createMcpClient } from "../src/transport.ts";

type Handler = (body: Record<string, unknown>) => { status: number; json: unknown };

async function serve(handler: Handler): Promise<{ url: string; close: () => Promise<void>; methods: string[] }> {
  const methods: string[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      methods.push(String(body.method));
      const { status, json } = handler(body);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(status === 202 ? "" : JSON.stringify(json));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { url: "http://127.0.0.1:" + port + "/mcp", methods, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("HTTP 401 with OAuth JSON body surfaces status and real message", async () => {
  const s = await serve(() => ({ status: 401, json: { error: "unauthorized", error_description: "Sign in to use this connector." } }));
  try {
    const c = createMcpClient({ transport: "http", url: s.url, timeoutMs: 3000 });
    await assert.rejects(c.initialize(), (err: Error) => {
      assert.match(err.message, /HTTP 401/);
      assert.match(err.message, /Sign in to use this connector/);
      assert.doesNotMatch(err.message, /undefined/);
      return true;
    });
  } finally {
    await s.close();
  }
});

test("HTTP 401 with JSON-RPC -32001 surfaces status and code", async () => {
  const s = await serve((b) => ({ status: 401, json: { jsonrpc: "2.0", id: b.id ?? null, error: { code: -32001, message: "invalid or missing MCP token" } } }));
  try {
    const c = createMcpClient({ transport: "http", url: s.url, timeoutMs: 3000 });
    await assert.rejects(c.discover(), (err: Error) => {
      assert.match(err.message, /HTTP 401/);
      assert.match(err.message, /-32001/);
      assert.doesNotMatch(err.message, /undefined/);
      return true;
    });
  } finally {
    await s.close();
  }
});

test("server/discover success path sends 2026-07-28 _meta", async () => {
  let meta: Record<string, unknown> | undefined;
  const s = await serve((b) => {
    if (b.method === "server/discover") {
      meta = (b.params as { _meta?: Record<string, unknown> })._meta;
      return { status: 200, json: { jsonrpc: "2.0", id: b.id, result: { supportedVersions: ["2026-07-28"], serverInfo: { name: "modern", version: "2.0.0" }, capabilities: { tools: {} } } } };
    }
    return { status: 200, json: { jsonrpc: "2.0", id: b.id, error: { code: -32601, message: "nope" } } };
  });
  try {
    const c = createMcpClient({ transport: "http", url: s.url, timeoutMs: 3000 });
    const r = await c.discover();
    assert.equal(r.protocolMode, "discover-2026-07-28");
    assert.equal(r.protocolVersion, "2026-07-28");
    assert.equal(r.serverInfo?.name, "modern");
    assert.equal(meta?.["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
    assert.ok(meta?.["io.modelcontextprotocol/clientInfo"]);
    assert.deepEqual(s.methods, ["server/discover"]);
  } finally {
    await s.close();
  }
});

test("server/discover -32601 falls back to legacy initialize", async () => {
  const s = await serve((b) => {
    if (b.method === "server/discover") return { status: 200, json: { jsonrpc: "2.0", id: b.id, error: { code: -32601, message: "Method not found" } } };
    if (b.method === "initialize") return { status: 200, json: { jsonrpc: "2.0", id: b.id, result: { protocolVersion: "2025-03-26", serverInfo: { name: "legacy", version: "1.0.0" }, capabilities: {} } } };
    return { status: 202, json: {} };
  });
  try {
    const c = createMcpClient({ transport: "http", url: s.url, timeoutMs: 3000 });
    const r = await c.discover();
    assert.equal(r.protocolMode, "legacy-initialize");
    assert.equal(r.protocolVersion, "2025-03-26");
    assert.equal(r.serverInfo?.name, "legacy");
    assert.deepEqual(s.methods.slice(0, 2), ["server/discover", "initialize"]);
  } finally {
    await s.close();
  }
});
