import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startMockHttpServer } from "./mock-mcp-server.ts";

const cliPath = path.resolve(import.meta.dirname, "../src/cli.ts");
const mockPath = path.resolve(import.meta.dirname, "./mock-mcp-server.ts");

function runCli(args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

test("snapshot + clean diff + advisory diff + breaking diff over HTTP", async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "mcp-cc-test-"));
  const baselinePath = path.join(tmp, "baseline.json");

  const sV1 = await startMockHttpServer("v1");
  const sAdv = await startMockHttpServer("v2-advisory");
  const sBrk = await startMockHttpServer("v2-breaking");

  try {
    // 1. Capture baseline
    const snap = await runCli(["snapshot", "--url", sV1.url, "--out", baselinePath]);
    assert.equal(snap.status, 0, snap.stderr);
    const saved = JSON.parse(readFileSync(baselinePath, "utf8"));
    assert.equal(saved.toolCount, 2);
    assert.equal(saved.tools[0].name, "get_weather");
    assert.equal(saved.tools[1].name, "search_docs");

    // 2. Clean diff against v1 -> exit 0
    const clean = await runCli(["diff", "--baseline", baselinePath, "--url", sV1.url, "--json"]);
    assert.equal(clean.status, 0, clean.stderr);
    const cleanReport = JSON.parse(clean.stdout);
    assert.equal(cleanReport.status, "clean");
    assert.equal(cleanReport.summary.breakingCount, 0);
    assert.equal(cleanReport.summary.advisoryCount, 0);

    // 3. Advisory diff against v2-advisory -> exit 2
    const adv = await runCli(["diff", "--baseline", baselinePath, "--url", sAdv.url, "--json"]);
    assert.equal(adv.status, 2, adv.stderr);
    const advReport = JSON.parse(adv.stdout);
    assert.equal(advReport.status, "advisory");
    assert.equal(advReport.summary.breakingCount, 0);
    assert.ok(advReport.summary.advisoryCount >= 3);
    const advCodes = advReport.changes.map((c: { code: string }) => c.code);
    assert.ok(advCodes.includes("TOOL_ADDED"));
    assert.ok(advCodes.includes("OPTIONAL_PARAM_ADDED"));
    assert.ok(advCodes.includes("TOOL_DESCRIPTION_DRIFT"));

    // 4. Breaking diff against v2-breaking -> exit 1
    const brk = await runCli(["diff", "--baseline", baselinePath, "--url", sBrk.url, "--json"]);
    assert.equal(brk.status, 1, brk.stderr);
    const brkReport = JSON.parse(brk.stdout);
    assert.equal(brkReport.status, "breaking");
    const brkCodes = brkReport.changes.map((c: { code: string }) => c.code);
    assert.ok(brkCodes.includes("TOOL_REMOVED"));
    assert.ok(brkCodes.includes("PARAM_TYPE_CHANGED"));
    assert.ok(brkCodes.includes("ENUM_NARROWED"));
    assert.ok(brkCodes.includes("REQUIRED_PARAM_ADDED"));
    assert.ok(brkCodes.includes("OUTPUT_FIELD_REMOVED"));
  } finally {
    await Promise.all([sV1.close(), sAdv.close(), sBrk.close()]);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("stdio transport snapshot + chaos pass on clean server", async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "mcp-cc-stdio-"));
  const baselinePath = path.join(tmp, "stdio-base.json");
  try {
    const cmd = `${process.execPath} ${mockPath} stdio v1`;
    const snap = await runCli(["snapshot", "--cmd", cmd, "--out", baselinePath]);
    assert.equal(snap.status, 0, snap.stderr);
    const saved = JSON.parse(readFileSync(baselinePath, "utf8"));
    assert.equal(saved.toolCount, 2);

    const chaos = await runCli(["chaos", "--cmd", cmd, "--probe-readonly", "--json"]);
    assert.equal(chaos.status, 0, chaos.stdout + chaos.stderr);
    const report = JSON.parse(chaos.stdout);
    assert.equal(report.status, "pass");
    assert.equal(report.summary.checksFailed, 0);
    assert.equal(report.summary.schemaErrors, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("chaos catches malformed JSON 500, nonexistent tool silent success, invalid args, and schema errors", async () => {
  const sBuggy = await startMockHttpServer("chaos-buggy");
  try {
    const res = await runCli(["chaos", "--url", sBuggy.url, "--probe-readonly", "--json"]);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, "fail");

    const failedCheckNames = report.checks
      .filter((c: { passed: boolean }) => !c.passed)
      .map((c: { name: string }) => c.name);
    assert.ok(failedCheckNames.includes("malformed_json_handling"));
    assert.ok(failedCheckNames.includes("nonexistent_tool_rejection"));
    assert.ok(failedCheckNames.includes("missing_required_args:lookup_item"));
    assert.ok(failedCheckNames.includes("wrong_arg_types:lookup_item"));

    const lintCodes = report.schemaIssues.map((i: { code: string }) => i.code);
    assert.ok(lintCodes.includes("INVALID_TOOL_NAME"));
    assert.ok(lintCodes.includes("ROOT_TYPE_NOT_OBJECT"));
    assert.ok(lintCodes.includes("ARRAY_MISSING_ITEMS"));
    assert.ok(lintCodes.includes("UNRESOLVED_REF"));
    assert.ok(lintCodes.includes("REQUIRED_PROP_MISSING"));
  } finally {
    await sBuggy.close();
  }
});

test("connection error returns deterministic exit code 3", async () => {
  const res = await runCli(["chaos", "--url", "http://127.0.0.1:1/mcp", "--timeout", "1000"]);
  assert.equal(res.status, 3);
});
