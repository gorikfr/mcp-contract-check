import { writeFileSync } from "node:fs";
import path from "node:path";
import { runChaos } from "../src/chaos.ts";
import { createMcpClient } from "../src/transport.ts";
import type { ChaosReport, McpTool } from "../src/types.ts";

interface RegistryEntry {
  server: {
    name: string;
    title?: string;
    description?: string;
    version?: string;
    remotes?: Array<{
      type: string;
      url: string;
      headers?: Array<{ name: string; isRequired?: boolean }>;
    }>;
  };
}

interface Candidate {
  registryName: string;
  title: string;
  url: string;
  transport: "http" | "sse";
}

interface AuditedServer {
  registryName: string;
  title: string;
  url: string;
  status: "audited" | "auth_required" | "broken_or_unreachable";
  protocolMode?: string;
  error?: string;
  httpStatus?: number;
  serverInfo?: ChaosReport["serverInfo"];
  toolCount?: number;
  estimatedSchemaTokens?: number;
  chaosStatus?: ChaosReport["status"];
  checks?: ChaosReport["checks"];
  schemaIssues?: ChaosReport["schemaIssues"];
  summary?: ChaosReport["summary"];
}

async function fetchRegistryCandidates(maxPages = 8): Promise<Candidate[]> {
  const seen = new Set<string>();
  const candidates: Candidate[] = [];
  let cursor: string | undefined;

  for (let page = 0; page < maxPages; page++) {
    const url = new URL("https://registry.modelcontextprotocol.io/v0/servers");
    url.searchParams.set("limit", "100");
    if (cursor) url.searchParams.set("cursor", cursor);

    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) break;
    const data = (await res.json()) as {
      servers?: RegistryEntry[];
      metadata?: { nextCursor?: string };
    };
    const entries = data.servers ?? [];
    for (const entry of entries) {
      const remotes = entry.server?.remotes ?? [];
      for (const r of remotes) {
        if (r.type !== "streamable-http") continue;
        if (!r.url || !r.url.startsWith("https://")) continue;
        if (r.url.includes("{") || r.url.includes("localhost") || r.url.includes("127.0.0.1")) continue;
        const requiresHeader = (r.headers ?? []).some((h) => h.isRequired === true);
        if (requiresHeader) continue;
        if (seen.has(r.url) || seen.has(entry.server.name)) continue;
        seen.add(r.url);
        seen.add(entry.server.name);
        candidates.push({
          registryName: entry.server.name,
          title: entry.server.title || entry.server.name,
          url: r.url,
          transport: "http",
        });
      }
    }
    cursor = data.metadata?.nextCursor;
    if (!cursor) break;
  }
  return candidates;
}

async function auditOne(c: Candidate): Promise<AuditedServer> {
  let protocolMode: string | undefined;
  try {
    // Probe MCP 2026-07-28 server/discover first (falls back to legacy initialize on -32601)
    const probe = createMcpClient({ transport: c.transport, url: c.url, timeoutMs: 7000 });
    try {
      protocolMode = (await probe.discover()).protocolMode;
    } finally {
      await probe.close();
    }
    // Quick initialize + tools/list check via runChaos (strictly read-only: no real tool calls)
    const report = await runChaos(
      { transport: c.transport, url: c.url, timeoutMs: 7000 },
      { probeReadOnly: false, probeAllToolsLocalOnly: false },
    );

    // Estimate raw schema footprint for token bloat visibility
    let estimatedSchemaTokens = 0;
    try {
      const client = createMcpClient({ transport: c.transport, url: c.url, timeoutMs: 5000 });
      await client.initialize();
      const lr = await client.request("tools/list", {});
      const tools = ((lr.result as { tools?: McpTool[] })?.tools ?? []) as McpTool[];
      estimatedSchemaTokens = Math.round(JSON.stringify(tools).length / 4);
      await client.close();
    } catch {
      // ignore token estimation failure
    }

    return {
      registryName: c.registryName,
      title: c.title,
      url: c.url,
      status: "audited",
      protocolMode,
      serverInfo: report.serverInfo,
      toolCount: report.toolCount,
      estimatedSchemaTokens,
      chaosStatus: report.status,
      checks: report.checks,
      schemaIssues: report.schemaIssues,
      summary: report.summary,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const httpMatch = msg.match(/HTTP (\d{3})/);
    const httpStatus = httpMatch ? Number(httpMatch[1]) : undefined;
    if (httpStatus === 401 || httpStatus === 403 || /-32001/.test(msg) || /unauthorized|forbidden|oauth|auth/i.test(msg)) {
      return {
        registryName: c.registryName,
        title: c.title,
        url: c.url,
        status: "auth_required",
        httpStatus,
        error: msg.slice(0, 220),
      };
    }
    return {
      registryName: c.registryName,
      title: c.title,
      url: c.url,
      status: "broken_or_unreachable",
      httpStatus,
      error: msg.slice(0, 220),
    };
  }
}

async function main() {
  console.log("Discovering public streamable-http MCP servers from official MCP registry...");
  const candidates = await fetchRegistryCandidates(10);
  console.log(`Found ${candidates.length} unique candidate streamable-http endpoints.`);

  const targetAuditedCount = 45;
  const maxTested = Math.min(candidates.length, 180);
  const results: AuditedServer[] = [];
  let idx = 0;
  let auditedCount = 0;

  async function worker() {
    while (idx < maxTested && auditedCount < targetAuditedCount) {
      const current = candidates[idx++];
      const res = await auditOne(current);
      results.push(res);
      if (res.status === "audited") {
        auditedCount++;
        console.log(
          `[${auditedCount}/${targetAuditedCount}] AUDITED ${res.registryName} | tools=${res.toolCount} | status=${res.chaosStatus} | schemaErr=${res.summary?.schemaErrors} | schemaWarn=${res.summary?.schemaWarnings} | checksFail=${res.summary?.checksFailed}`,
        );
      }
    }
  }

  await Promise.all(Array.from({ length: 8 }, () => worker()));

  const audited = results.filter((r) => r.status === "audited");
  const authReq = results.filter((r) => r.status === "auth_required");
  const broken = results.filter((r) => r.status === "broken_or_unreachable");

  // Aggregate findings
  const codeCounts = new Map<string, { severity: string; count: number; servers: Set<string>; examples: string[] }>();
  const checkFailCounts = new Map<string, { count: number; servers: Array<{ name: string; detail: string }> }>();

  let totalTools = 0;
  let serversWithHardFail = 0;
  let serversWithSchemaErrors = 0;
  let serversWithAnyIssue = 0;
  let serversPassingClean = 0;

  for (const s of audited) {
    totalTools += s.toolCount ?? 0;
    if (s.chaosStatus === "fail") serversWithHardFail++;
    if ((s.summary?.schemaErrors ?? 0) > 0) serversWithSchemaErrors++;
    if (s.chaosStatus === "pass") serversPassingClean++;
    else serversWithAnyIssue++;

    for (const iss of s.schemaIssues ?? []) {
      const entry = codeCounts.get(iss.code) ?? {
        severity: iss.severity,
        count: 0,
        servers: new Set<string>(),
        examples: [],
      };
      entry.count++;
      entry.servers.add(s.registryName);
      if (entry.examples.length < 4) {
        entry.examples.push(`${s.registryName} -> ${iss.tool} (${iss.path}): ${iss.message}`);
      }
      codeCounts.set(iss.code, entry);
    }

    for (const ch of s.checks ?? []) {
      if (!ch.passed) {
        const entry = checkFailCounts.get(ch.name) ?? { count: 0, servers: [] };
        entry.count++;
        entry.servers.push({ name: s.registryName, detail: ch.detail });
        checkFailCounts.set(ch.name, entry);
      }
    }
  }

  const outDir = path.resolve(import.meta.dirname, "..");
  const jsonOut = {
    auditedAt: new Date().toISOString(),
    registrySource: "https://registry.modelcontextprotocol.io/v0/servers",
    totals: {
      candidatesDiscovered: candidates.length,
      endpointsTested: results.length,
      publicAudited: audited.length,
      authRequiredSkipped: authReq.length,
      brokenOrUnreachableOnInit: broken.length,
      totalToolsInspected: totalTools,
      serversPassingClean,
      serversWithHardFail,
      serversWithSchemaErrors,
      serversWithAnyIssue,
    },
    schemaIssueSummary: [...codeCounts.entries()]
      .sort((a, b) => b[1].servers.size - a[1].servers.size || b[1].count - a[1].count)
      .map(([code, v]) => ({
        code,
        severity: v.severity,
        occurrences: v.count,
        affectedServers: v.servers.size,
        examples: v.examples,
      })),
    protocolCheckFailures: [...checkFailCounts.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .map(([check, v]) => ({
        check,
        affectedServers: v.count,
        examples: v.servers.slice(0, 6),
      })),
    auditedServers: audited,
    brokenOrUnreachableSample: broken.slice(0, 25),
  };

  writeFileSync(path.join(outDir, "audit-results.json"), JSON.stringify(jsonOut, null, 2) + "\n", "utf8");

  // Build crisp Markdown report (strictly zero em dashes)
  const pct = (n: number, d: number) => (d === 0 ? "0%" : Math.round((n / d) * 100) + "%");
  const topTokenServers = [...audited]
    .sort((a, b) => (b.estimatedSchemaTokens ?? 0) - (a.estimatedSchemaTokens ?? 0))
    .slice(0, 8);

  const bt = String.fromCharCode(96);
  const code = (s: string) => bt + s + bt;

  const mdLines: string[] = [
    "# Public MCP Server Contract & Chaos Audit Report",
    "",
    "- **Audit date (UTC):** " + jsonOut.auditedAt,
    "- **Source:** Official MCP Registry (" + code("registry.modelcontextprotocol.io/v0/servers") + ")",
    "- **Scope:** Strictly read-only inspection (" + code("initialize") + ", " + code("tools/list") + ", static JSON Schema lint, malformed JSON-RPC check, nonexistent-tool error check). Zero real tool mutations.",
    "",
    "## Headline Numbers",
    "",
    "- **Registry candidates discovered:** " + jsonOut.totals.candidatesDiscovered,
    "- **Endpoints probed:** " + jsonOut.totals.endpointsTested,
    "- **Public unauthenticated MCP servers fully audited:** **" + audited.length + "** (covering **" + totalTools + " tools**)",
    "- **Auth-required (401/403, skipped):** " + authReq.length,
    "- **Broken or unreachable on " + code("initialize") + " / " + code("tools/list") + ":** " + broken.length + " (" + pct(broken.length, results.length) + " of probed registry endpoints)",
    "- **Audited servers with at least one hard failure (protocol or schema error):** **" + serversWithHardFail + " / " + audited.length + " (" + pct(serversWithHardFail, audited.length) + ")**",
    "- **Audited servers with hard JSON Schema errors (break OpenAI/Anthropic/Cursor strict tool calling):** **" + serversWithSchemaErrors + " / " + audited.length + " (" + pct(serversWithSchemaErrors, audited.length) + ")**",
    "- **Audited servers passing completely clean (0 errors, 0 warnings):** **" + serversPassingClean + " / " + audited.length + " (" + pct(serversPassingClean, audited.length) + ")**",
    "",
    "## Protocol & Chaos Check Failures",
    "",
    "| Check | Failing Servers | % of Audited | Example Real Failures |",
    "| :--- | ---: | ---: | :--- |",
  ];

  for (const pf of jsonOut.protocolCheckFailures) {
    const ex = pf.examples
      .slice(0, 3)
      .map((e) => code(e.name) + ": " + e.detail.replace(/[\r\n]+/g, " ").replace(/\|/g, "/").slice(0, 140))
      .join("; ");
    mdLines.push("| " + code(pf.check) + " | " + pf.affectedServers + " | " + pct(pf.affectedServers, audited.length) + " | " + ex + " |");
  }

  mdLines.push(
    "",
    "## JSON Schema & Tool Contract Issues",
    "",
    "| Issue Code | Severity | Affected Servers | % of Audited | Total Tool Occurrences | Real Example |",
    "| :--- | :--- | ---: | ---: | ---: | :--- |",
  );

  for (const si of jsonOut.schemaIssueSummary) {
    const ex = (si.examples[0] ?? "").replace(/[\r\n]+/g, " ").replace(/\|/g, "/");
    mdLines.push(
      "| " + code(si.code) + " | " + si.severity + " | " + si.affectedServers + " | " + pct(si.affectedServers, audited.length) + " | " + si.occurrences + " | " + ex + " |",
    );
  }

  mdLines.push(
    "",
    "## Heaviest Tool Schema Footprints (Context Token Bloat)",
    "",
    "| Server | Tools | Est. Schema Tokens | Chaos Status | Schema Errors | Schema Warnings |",
    "| :--- | ---: | ---: | :--- | ---: | ---: |",
  );

  for (const s of topTokenServers) {
    mdLines.push(
      "| " + code(s.registryName) + " | " + (s.toolCount ?? 0) + " | ~" + (s.estimatedSchemaTokens ?? 0).toLocaleString("en-US") + " | " + s.chaosStatus + " | " + (s.summary?.schemaErrors ?? 0) + " | " + (s.summary?.schemaWarnings ?? 0) + " |",
    );
  }

  mdLines.push(
    "",
    "## Full Audited Server Table",
    "",
    "| Server | URL | Tools | Status | Checks Fail | Schema Errors | Schema Warnings |",
    "| :--- | :--- | ---: | :--- | ---: | ---: | ---: |",
  );

  for (const s of audited) {
    mdLines.push(
      "| " + code(s.registryName) + " | " + s.url + " | " + (s.toolCount ?? 0) + " | " + s.chaosStatus + " | " + (s.summary?.checksFailed ?? 0) + " | " + (s.summary?.schemaErrors ?? 0) + " | " + (s.summary?.schemaWarnings ?? 0) + " |",
    );
  }

  writeFileSync(path.join(outDir, "audit-report.md"), mdLines.join("\n") + "\n", "utf8");
  console.log("\nDONE!");
  console.log(JSON.stringify(jsonOut.totals, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
