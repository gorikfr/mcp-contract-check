#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { captureSnapshot } from "./snapshot.ts";
import { diffSnapshots } from "./diff.ts";
import { runChaos } from "./chaos.ts";
import type { ContractSnapshot, TargetConfig } from "./types.ts";

function parseArgs(argv: string[]) {
  const [command, ...rest] = argv;
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return { command, flags };
}

function targetFromFlags(flags: Record<string, string | boolean>): TargetConfig {
  const timeoutMs = typeof flags.timeout === "string" ? Number(flags.timeout) : 12000;
  if (typeof flags.url === "string") {
    return {
      transport: flags.transport === "sse" ? "sse" : "http",
      url: flags.url,
      timeoutMs,
    };
  }
  if (typeof flags.cmd === "string") {
    return {
      transport: "stdio",
      cmd: flags.cmd.split(/\s+/).filter(Boolean),
      timeoutMs,
    };
  }
  throw new Error("Provide --url <http-endpoint> or --cmd \"<command>\"");
}

function usage() {
  console.log(`mcp-contract-check v0.1.0
Usage:
  mcp-contract-check snapshot (--url <url> | --cmd "<cmd>") [--out baseline.json] [--timeout 12000]
  mcp-contract-check diff --baseline baseline.json (--url <url> | --cmd "<cmd>" | --current current.json) [--json]
  mcp-contract-check chaos (--url <url> | --cmd "<cmd>") [--probe-readonly] [--probe-all-local] [--json]

Exit codes:
  0 = clean / pass
  1 = breaking diff or hard chaos/schema failure
  2 = advisory diff or warnings only
  3 = connection, transport, or usage error`);
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (!command || command === "--help" || command === "-h") {
    usage();
    process.exit(0);
  }

  try {
    if (command === "snapshot") {
      const target = targetFromFlags(flags);
      const snap = await captureSnapshot(target);
      const json = JSON.stringify(snap, null, 2) + "\n";
      if (typeof flags.out === "string") {
        writeFileSync(flags.out, json, "utf8");
        console.log(`Snapshot written to ${flags.out} (${snap.toolCount} tools)`);
      } else {
        process.stdout.write(json);
      }
      process.exit(0);
    }

    if (command === "diff") {
      if (typeof flags.baseline !== "string") {
        throw new Error("diff requires --baseline <path>");
      }
      const baseline = JSON.parse(readFileSync(flags.baseline, "utf8")) as ContractSnapshot;
      const current =
        typeof flags.current === "string"
          ? (JSON.parse(readFileSync(flags.current, "utf8")) as ContractSnapshot)
          : await captureSnapshot(targetFromFlags(flags));

      const report = diffSnapshots(baseline, current);
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `Status: ${report.status.toUpperCase()} | Breaking: ${report.summary.breakingCount} | Advisory: ${report.summary.advisoryCount} | Tools: ${report.summary.baselineTools} -> ${report.summary.currentTools}`,
        );
        for (const c of report.changes) {
          console.log(`  [${c.severity.toUpperCase()}] ${c.code} (${c.tool} @ ${c.path}): ${c.message}`);
        }
      }
      process.exit(report.exitCode);
    }

    if (command === "chaos") {
      const target = targetFromFlags(flags);
      const report = await runChaos(target, {
        probeReadOnly: flags["probe-readonly"] === true,
        probeAllToolsLocalOnly: flags["probe-all-local"] === true,
      });
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          `Chaos Status: ${report.status.toUpperCase()} | Tools: ${report.toolCount} | Checks: ${report.summary.checksPassed} pass, ${report.summary.checksFailed} fail | Schema: ${report.summary.schemaErrors} errors, ${report.summary.schemaWarnings} warnings`,
        );
        for (const ch of report.checks) {
          console.log(`  [${ch.passed ? "PASS" : ch.severity.toUpperCase()}] ${ch.name}: ${ch.detail}`);
        }
        for (const iss of report.schemaIssues.slice(0, 20)) {
          console.log(`  [SCHEMA ${iss.severity.toUpperCase()}] ${iss.code} (${iss.tool} @ ${iss.path}): ${iss.message}`);
        }
        if (report.schemaIssues.length > 20) {
          console.log(`  ... and ${report.schemaIssues.length - 20} more schema issues`);
        }
      }
      process.exit(report.exitCode);
    }

    throw new Error(`Unknown command: ${command}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`ERROR: ${msg}`);
    process.exit(3);
  }
}

main();
