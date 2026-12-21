import { createMcpClient } from "./transport.ts";
import type { ContractSnapshot, McpTool, TargetConfig } from "./types.ts";

export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        sorted[key] = canonicalize(v);
      }
    }
    return sorted;
  }
  return value;
}

export async function captureSnapshot(config: TargetConfig): Promise<ContractSnapshot> {
  const client = createMcpClient(config);
  try {
    const init = await client.initialize();
    const allTools: McpTool[] = [];
    let cursor: string | undefined;
    let pages = 0;

    while (pages < 20) {
      pages++;
      const resp = await client.request("tools/list", cursor ? { cursor } : {});
      if (resp.error) {
        throw new Error(`tools/list failed (${resp.error.code}): ${resp.error.message}`);
      }
      const res = (resp.result ?? {}) as { tools?: McpTool[]; nextCursor?: string };
      if (!Array.isArray(res.tools)) {
        throw new Error("tools/list response did not contain a tools array");
      }
      allTools.push(...res.tools);
      if (!res.nextCursor || res.nextCursor === cursor) break;
      cursor = res.nextCursor;
    }

    const normalizedTools = allTools
      .map((t) =>
        canonicalize({
          name: t.name,
          ...(t.title !== undefined ? { title: t.title } : {}),
          ...(t.description !== undefined ? { description: t.description } : {}),
          ...(t.inputSchema !== undefined ? { inputSchema: t.inputSchema } : {}),
          ...(t.outputSchema !== undefined ? { outputSchema: t.outputSchema } : {}),
          ...(t.annotations !== undefined ? { annotations: t.annotations } : {}),
        }) as McpTool,
      )
      .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));

    return {
      schemaVersion: "1.0",
      capturedAt: new Date().toISOString(),
      target: {
        transport: config.transport,
        ...(config.url ? { url: config.url } : {}),
        ...(config.cmd ? { cmd: config.cmd } : {}),
      },
      serverInfo: {
        name: init.serverInfo?.name,
        version: init.serverInfo?.version,
        protocolVersion: init.protocolVersion,
        capabilities: init.capabilities ? (canonicalize(init.capabilities) as Record<string, unknown>) : undefined,
      },
      toolCount: normalizedTools.length,
      tools: normalizedTools,
    };
  } finally {
    await client.close();
  }
}
