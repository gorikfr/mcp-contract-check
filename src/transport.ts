import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { JsonRpcResponse, TargetConfig } from "./types.ts";

export interface RawCallResult {
  httpStatus?: number;
  contentType?: string;
  bodyText: string;
  parsed?: JsonRpcResponse;
  error?: string;
}

export type InitResult = {
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
  capabilities?: Record<string, unknown>;
};

export interface DiscoverResult extends InitResult {
  protocolMode: "discover-2026-07-28" | "legacy-initialize";
}

export const DISCOVER_PROTOCOL_VERSION = "2026-07-28";

/** Builds a readable message from a JSON-RPC error object, an OAuth style body, or plain text. Never returns "undefined". */
export function describeErrorPayload(payload: unknown, bodyText = ""): string {
  if (payload && typeof payload === "object") {
    const p = payload as Record<string, unknown>;
    const err = p.error;
    if (err && typeof err === "object") {
      const e = err as Record<string, unknown>;
      const code = typeof e.code === "number" || typeof e.code === "string" ? String(e.code) : "";
      const msg = typeof e.message === "string" ? e.message : "";
      const parts = [code ? "JSON-RPC " + code : "", msg].filter(Boolean);
      if (parts.length > 0) return parts.join(": ");
    }
    const bits: string[] = [];
    if (typeof err === "string" && err) bits.push(err);
    if (typeof p.error_description === "string" && p.error_description) bits.push(p.error_description);
    if (typeof p.message === "string" && p.message) bits.push(p.message);
    if (bits.length > 0) return bits.join(": ");
  }
  const text = bodyText.replace(/\s+/g, " ").trim().slice(0, 200);
  return text || "(empty response body)";
}

function rpcErrorCode(resp: JsonRpcResponse): number | undefined {
  const e = resp.error as unknown;
  if (e && typeof e === "object" && typeof (e as { code?: unknown }).code === "number") {
    return (e as { code: number }).code;
  }
  return undefined;
}

function hasRpcErrorObject(parsed: JsonRpcResponse | undefined): boolean {
  return rpcErrorCode(parsed ?? {}) !== undefined;
}

export interface McpClient {
  discover(): Promise<DiscoverResult>;
  initialize(): Promise<{
    protocolVersion?: string;
    serverInfo?: { name?: string; version?: string };
    capabilities?: Record<string, unknown>;
  }>;
  request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse>;
  sendRaw(payload: string): Promise<RawCallResult>;
  close(): Promise<void>;
}

function parseSseDataBlocks(text: string): string[] {
  const events: string[] = [];
  const blocks = text.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) {
      events.push(dataLines.join("\n"));
    }
  }
  return events;
}

function extractJsonRpcFromBody(bodyText: string, contentType: string | null, expectedId?: number): JsonRpcResponse | undefined {
  const trimmed = bodyText.trim();
  if (!trimmed) return undefined;

  if ((contentType && contentType.includes("text/event-stream")) || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    const payloads = parseSseDataBlocks(trimmed);
    const parsedList: JsonRpcResponse[] = [];
    for (const p of payloads) {
      try {
        const obj = JSON.parse(p) as JsonRpcResponse;
        if (obj && typeof obj === "object") {
          parsedList.push(obj);
        }
      } catch {
        // skip non-JSON SSE chunks
      }
    }
    if (expectedId !== undefined) {
      const exact = parsedList.find((m) => m.id === expectedId);
      if (exact) return exact;
    }
    return parsedList.find((m) => "result" in m || "error" in m) ?? parsedList[0];
  }

  try {
    const parsed = JSON.parse(trimmed) as JsonRpcResponse | JsonRpcResponse[];
    if (Array.isArray(parsed)) {
      if (expectedId !== undefined) {
        return parsed.find((m) => m.id === expectedId) ?? parsed[0];
      }
      return parsed[0];
    }
    return parsed;
  } catch {
    return undefined;
  }
}

class StreamableHttpClient implements McpClient {
  private url: string;
  private headers: Record<string, string>;
  private timeoutMs: number;
  private sessionId?: string;
  private nextId = 1;

  constructor(config: TargetConfig) {
    if (!config.url) throw new Error("HTTP transport requires url");
    this.url = config.url;
    this.headers = config.headers ?? {};
    this.timeoutMs = config.timeoutMs ?? 12000;
  }

  private buildHeaders(): Record<string, string> {
    const h: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "user-agent": "mcp-contract-check/0.1.0",
      ...this.headers,
    };
    if (this.sessionId) {
      h["mcp-session-id"] = this.sessionId;
    }
    return h;
  }

  async sendRaw(payload: string): Promise<RawCallResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.url, {
        method: "POST",
        headers: this.buildHeaders(),
        body: payload,
        signal: controller.signal,
      });
      const sid = res.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;
      const contentType = res.headers.get("content-type") ?? "";
      const bodyText = await res.text();
      const parsed = extractJsonRpcFromBody(bodyText, contentType);
      return {
        httpStatus: res.status,
        contentType,
        bodyText,
        parsed,
      };
    } catch (err) {
      return {
        bodyText: "",
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });
    const raw = await this.sendRaw(body);
    if (raw.error) {
      throw new Error(`HTTP transport error on ${method}: ${raw.error}`);
    }
    const status = raw.httpStatus ?? 0;
    // Auth failures, server errors, and 4xx bodies without a JSON-RPC error object always throw with the status.
    // A 4xx carrying a proper JSON-RPC error object (for example -32601 or -32602) is returned so callers can inspect it.
    if (status === 401 || status === 403 || status >= 500 || (status >= 400 && !hasRpcErrorObject(raw.parsed))) {
      throw new Error(`HTTP ${status} on ${method}: ${describeErrorPayload(raw.parsed, raw.bodyText)}`);
    }
    if (!raw.parsed) {
      throw new Error(`Invalid JSON-RPC response on ${method} (HTTP ${raw.httpStatus}): ${raw.bodyText.slice(0, 200)}`);
    }
    return raw.parsed;
  }

  async discover(): Promise<DiscoverResult> {
    const resp = await this.request("server/discover", {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": DISCOVER_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientInfo": { name: "mcp-contract-check", version: "0.2.0" },
      },
    });
    if (resp.error) {
      if (rpcErrorCode(resp) === -32601) {
        const legacy = await this.initialize();
        return { ...legacy, protocolMode: "legacy-initialize" };
      }
      throw new Error(`Discover failed: ${describeErrorPayload(resp)}`);
    }
    const r = (resp.result ?? {}) as Record<string, unknown>;
    return {
      protocolMode: "discover-2026-07-28",
      protocolVersion:
        (typeof r.protocolVersion === "string" ? r.protocolVersion : undefined) ??
        (Array.isArray(r.supportedVersions) && typeof r.supportedVersions[0] === "string" ? (r.supportedVersions[0] as string) : DISCOVER_PROTOCOL_VERSION),
      serverInfo: r.serverInfo as InitResult["serverInfo"],
      capabilities: r.capabilities as InitResult["capabilities"],
    };
  }

  async initialize() {
    const resp = await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "mcp-contract-check", version: "0.1.0" },
    });
    if (resp.error) {
      throw new Error(`Initialize failed: ${describeErrorPayload(resp)}`);
    }
    // Best-effort initialized notification
    await this.sendRaw(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })).catch(() => {});
    const result = (resp.result ?? {}) as {
      protocolVersion?: string;
      serverInfo?: { name?: string; version?: string };
      capabilities?: Record<string, unknown>;
    };
    return result;
  }

  async close(): Promise<void> {
    // Stateless or session-scoped HTTP, nothing to tear down locally
  }
}

class StdioMcpClient implements McpClient {
  private proc: ChildProcessWithoutNullStreams;
  private timeoutMs: number;
  private nextId = 1;
  private buffer = "";
  private pending = new Map<number, { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private rawWaiters: Array<{ resolve: (line: string) => void; timer: ReturnType<typeof setTimeout> }> = [];
  private closed = false;
  private stderrBuf = "";

  constructor(config: TargetConfig) {
    if (!config.cmd || config.cmd.length === 0) {
      throw new Error("stdio transport requires cmd");
    }
    this.timeoutMs = config.timeoutMs ?? 12000;
    const [bin, ...args] = config.cmd;
    this.proc = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");

    this.proc.stderr.on("data", (chunk: string) => {
      if (this.stderrBuf.length < 8000) this.stderrBuf += chunk;
    });

    this.proc.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        this.handleLine(line);
      }
    });

    this.proc.on("exit", (code, signal) => {
      this.closed = true;
      const err = new Error(`stdio server exited (code=${code}, signal=${signal}): ${this.stderrBuf.slice(0, 300)}`);
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      for (const w of this.rawWaiters) {
        clearTimeout(w.timer);
        w.resolve("");
      }
      this.rawWaiters = [];
    });
  }

  private handleLine(line: string) {
    if (this.rawWaiters.length > 0) {
      const waiter = this.rawWaiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.resolve(line);
      return;
    }
    try {
      const parsed = JSON.parse(line) as JsonRpcResponse;
      if (typeof parsed.id === "number" && this.pending.has(parsed.id)) {
        const p = this.pending.get(parsed.id)!;
        this.pending.delete(parsed.id);
        clearTimeout(p.timer);
        p.resolve(parsed);
      }
    } catch {
      // Ignore non-JSON stdout noise
    }
  }

  async request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    if (this.closed) throw new Error("stdio server process already exited");
    const id = this.nextId++;
    const line = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`stdio timeout after ${this.timeoutMs}ms on ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(line + "\n");
    });
  }

  async sendRaw(payload: string): Promise<RawCallResult> {
    if (this.closed) {
      return { bodyText: "", error: "stdio server process already exited" };
    }
    const linePromise = new Promise<string>((resolve) => {
      const timer = setTimeout(() => {
        this.rawWaiters = this.rawWaiters.filter((w) => w.timer !== timer);
        resolve("");
      }, Math.min(this.timeoutMs, 2500));
      this.rawWaiters.push({ resolve, timer });
    });
    this.proc.stdin.write(payload.replace(/\r?\n/g, " ") + "\n");
    const bodyText = await linePromise;
    let parsed: JsonRpcResponse | undefined;
    try {
      if (bodyText) parsed = JSON.parse(bodyText) as JsonRpcResponse;
    } catch {
      // leave undefined
    }
    return { bodyText, parsed };
  }

  async discover(): Promise<DiscoverResult> {
    const resp = await this.request("server/discover", {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": DISCOVER_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientInfo": { name: "mcp-contract-check", version: "0.2.0" },
      },
    });
    if (resp.error) {
      if (rpcErrorCode(resp) === -32601) {
        const legacy = await this.initialize();
        return { ...legacy, protocolMode: "legacy-initialize" };
      }
      throw new Error(`Discover failed: ${describeErrorPayload(resp)}`);
    }
    const r = (resp.result ?? {}) as Record<string, unknown>;
    return {
      protocolMode: "discover-2026-07-28",
      protocolVersion:
        (typeof r.protocolVersion === "string" ? r.protocolVersion : undefined) ??
        (Array.isArray(r.supportedVersions) && typeof r.supportedVersions[0] === "string" ? (r.supportedVersions[0] as string) : DISCOVER_PROTOCOL_VERSION),
      serverInfo: r.serverInfo as InitResult["serverInfo"],
      capabilities: r.capabilities as InitResult["capabilities"],
    };
  }

  async initialize() {
    const resp = await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "mcp-contract-check", version: "0.1.0" },
    });
    if (resp.error) {
      throw new Error(`Initialize failed: ${describeErrorPayload(resp)}`);
    }
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return (resp.result ?? {}) as {
      protocolVersion?: string;
      serverInfo?: { name?: string; version?: string };
      capabilities?: Record<string, unknown>;
    };
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.proc.kill("SIGTERM");
    }
  }
}

export function createMcpClient(config: TargetConfig): McpClient {
  if (config.transport === "stdio") {
    return new StdioMcpClient(config);
  }
  return new StreamableHttpClient(config);
}
