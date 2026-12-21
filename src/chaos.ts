import { createMcpClient } from "./transport.ts";
import { lintTools } from "./schema-lint.ts";
import type { ChaosCheckResult, ChaosReport, McpTool, TargetConfig } from "./types.ts";

export interface ChaosOptions {
  probeReadOnly?: boolean;
  probeAllToolsLocalOnly?: boolean;
}

function buildWrongTypePayload(tool: McpTool): Record<string, unknown> | null {
  const props = (tool.inputSchema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const keys = Object.keys(props);
  if (keys.length === 0) return null;
  const payload: Record<string, unknown> = {};
  for (const k of keys.slice(0, 3)) {
    const t = props[k]?.type;
    if (t === "string") payload[k] = 987654321;
    else if (t === "number" || t === "integer") payload[k] = "not_a_number_xyz";
    else if (t === "boolean") payload[k] = "not_a_boolean";
    else if (t === "array") payload[k] = "not_an_array";
    else if (t === "object") payload[k] = "not_an_object";
    else payload[k] = { __invalid_chaos_probe__: true };
  }
  return payload;
}

export async function runChaos(config: TargetConfig, options: ChaosOptions = {}): Promise<ChaosReport> {
  const client = createMcpClient(config);
  const checks: ChaosCheckResult[] = [];
  let tools: McpTool[] = [];
  let serverInfo: ChaosReport["serverInfo"];

  try {
    // 1. Initialize & protocol compliance
    const init = await client.initialize();
    serverInfo = {
      name: init.serverInfo?.name,
      version: init.serverInfo?.version,
      protocolVersion: init.protocolVersion,
      capabilities: init.capabilities,
    };

    const hasMeta = Boolean(init.protocolVersion && init.serverInfo?.name);
    checks.push({
      name: "protocol_initialize_metadata",
      passed: hasMeta,
      severity: hasMeta ? "info" : "warning",
      detail: hasMeta
        ? `Initialized (${init.serverInfo?.name} v${init.serverInfo?.version ?? "?"}, protocol ${init.protocolVersion})`
        : "Initialize response omitted protocolVersion or serverInfo.name",
      evidence: serverInfo,
    });

    // 2. Fetch tools/list
    const listResp = await client.request("tools/list", {});
    if (listResp.error) {
      throw new Error(`tools/list error (${listResp.error.code}): ${listResp.error.message}`);
    }
    const listRes = (listResp.result ?? {}) as { tools?: McpTool[] };
    tools = Array.isArray(listRes.tools) ? listRes.tools : [];

    // 3. Schema lint across all tools
    const schemaIssues = lintTools(tools);
    const schemaErrors = schemaIssues.filter((i) => i.severity === "error").length;
    const schemaWarnings = schemaIssues.filter((i) => i.severity === "warning").length;

    // 4. Malformed JSON-RPC handling
    const badJson = await client.sendRaw("{not valid json");
    const badJsonHandled =
      !badJson.error &&
      (badJson.parsed?.error !== undefined ||
        (badJson.httpStatus !== undefined && badJson.httpStatus >= 400 && badJson.httpStatus < 500));
    const badJson500 = badJson.httpStatus !== undefined && badJson.httpStatus >= 500;
    checks.push({
      name: "malformed_json_handling",
      passed: badJsonHandled && !badJson500,
      severity: badJson500 ? "error" : badJsonHandled ? "info" : "warning",
      detail: badJson500
        ? `Server returned HTTP ${badJson.httpStatus} on malformed JSON instead of 400 / JSON-RPC -32700`
        : badJsonHandled
          ? `Properly rejected malformed JSON (HTTP ${badJson.httpStatus ?? "stdio"}, code ${badJson.parsed?.error?.code ?? "n/a"})`
          : `Unexpected handling of malformed JSON (HTTP ${badJson.httpStatus ?? "stdio"}, err=${badJson.error ?? "none"})`,
      evidence: {
        httpStatus: badJson.httpStatus,
        rpcError: badJson.parsed?.error,
        bodyPreview: badJson.bodyText.slice(0, 160),
      },
    });

    // 5. Nonexistent tool call check (strictly read-only / no-op)
    try {
      const ghostResp = await client.request("tools/call", {
        name: "__mcp_contract_check_nonexistent_tool_404__",
        arguments: {},
      });
      const resObj = (ghostResp.result ?? {}) as { isError?: boolean };
      const properlyRejected = ghostResp.error !== undefined || resObj.isError === true;
      checks.push({
        name: "nonexistent_tool_rejection",
        passed: properlyRejected,
        severity: properlyRejected ? "info" : "error",
        detail: properlyRejected
          ? ghostResp.error
            ? `Properly returned JSON-RPC error (${ghostResp.error.code}): ${String(ghostResp.error.message ?? "(missing error.message)").slice(0, 100)}`
            : "Properly returned MCP result with isError: true"
          : "Server returned success (isError !== true, no JSON-RPC error) for a nonexistent tool name",
        evidence: ghostResp.error ?? ghostResp.result,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const is500 = /HTTP 5\d\d/.test(msg);
      checks.push({
        name: "nonexistent_tool_rejection",
        passed: false,
        severity: "error",
        detail: is500
          ? `Unhandled server error on nonexistent tool: ${msg.slice(0, 160)}`
          : `Protocol failure on nonexistent tool: ${msg.slice(0, 160)}`,
      });
    }

    // 6. Optional read-only tool invalid-arg probing (local/explicit opt-in only)
    if (options.probeReadOnly || options.probeAllToolsLocalOnly) {
      const candidates = tools.filter((t) =>
        options.probeAllToolsLocalOnly ? true : t.annotations?.readOnlyHint === true,
      );
      for (const tool of candidates.slice(0, 5)) {
        const reqFields = Array.isArray(tool.inputSchema?.required)
          ? (tool.inputSchema.required as string[])
          : [];

        // Probe A: missing required params
        if (reqFields.length > 0) {
          try {
            const resp = await client.request("tools/call", {
              name: tool.name,
              arguments: {},
            });
            const resObj = (resp.result ?? {}) as { isError?: boolean };
            const rejected = resp.error !== undefined || resObj.isError === true;
            checks.push({
              name: `missing_required_args:${tool.name}`,
              passed: rejected,
              severity: rejected ? "info" : "error",
              detail: rejected
                ? `Tool "${tool.name}" rejected missing required args (${reqFields.join(", ")})`
                : `Tool "${tool.name}" accepted {} despite required args (${reqFields.join(", ")})`,
            });
          } catch (err) {
            checks.push({
              name: `missing_required_args:${tool.name}`,
              passed: false,
              severity: "error",
              detail: `Tool "${tool.name}" crashed or returned 500 on missing required args: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }

        // Probe B: wrong argument types
        const wrongPayload = buildWrongTypePayload(tool);
        if (wrongPayload) {
          try {
            const resp = await client.request("tools/call", {
              name: tool.name,
              arguments: wrongPayload,
            });
            const resObj = (resp.result ?? {}) as { isError?: boolean };
            const rejected = resp.error !== undefined || resObj.isError === true;
            checks.push({
              name: `wrong_arg_types:${tool.name}`,
              passed: rejected,
              severity: rejected ? "info" : "error",
              detail: rejected
                ? `Tool "${tool.name}" rejected wrong argument types`
                : `Tool "${tool.name}" accepted wrong argument types without error`,
            });
          } catch (err) {
            checks.push({
              name: `wrong_arg_types:${tool.name}`,
              passed: false,
              severity: "error",
              detail: `Tool "${tool.name}" crashed or returned 500 on wrong arg types: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }
      }
    }

    const checksPassed = checks.filter((c) => c.passed).length;
    const checksFailed = checks.filter((c) => !c.passed).length;
    const hasHardFail =
      checks.some((c) => !c.passed && c.severity === "error") || schemaErrors > 0;
    const hasWarn =
      checks.some((c) => !c.passed && c.severity === "warning") || schemaWarnings > 0;

    return {
      status: hasHardFail ? "fail" : hasWarn ? "warn" : "pass",
      exitCode: hasHardFail ? 1 : hasWarn ? 2 : 0,
      target: {
        transport: config.transport,
        ...(config.url ? { url: config.url } : {}),
        ...(config.cmd ? { cmd: config.cmd } : {}),
      },
      serverInfo,
      toolCount: tools.length,
      checks,
      schemaIssues,
      summary: {
        checksPassed,
        checksFailed,
        schemaErrors,
        schemaWarnings,
      },
    };
  } finally {
    await client.close();
  }
}
