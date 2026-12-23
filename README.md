# mcp-contract-check

Deterministic, zero-LLM-token contract diffing, JSON Schema linting, and protocol chaos testing for Model Context Protocol (MCP) servers.

Runs on Node.js 22.18+ / 24+ with **zero runtime dependencies**. Supports **Streamable HTTP / SSE** and **stdio** MCP servers.

Live 52-server public MCP audit & hosted PR-gate waitlist: [mcp.gfc-studio.be](https://mcp.gfc-studio.be)

## Why this exists

MCP servers silently break agent clients in three predictable ways:

1. **Silent contract drift:** removing a tool, adding a required parameter, narrowing an enum, or changing a field type breaks agent tool calls with no compile-time signal.
2. **Invalid JSON Schemas for strict LLM compilers:** missing `items` on arrays, top-level `anyOf` combinators, unresolved `$ref` pointers, or missing `required` property definitions get rejected by OpenAI, Anthropic, and Cursor tool APIs.
3. **Broken error handling:** returning HTML 404s, HTTP 500s, hangs, or `200 OK` silent success when a client sends malformed JSON-RPC or calls a nonexistent tool.

In our December 2026 read-only audit of **52 live public MCP servers (824 tools)** from the Official MCP Registry (`audit-report.md`):

- **Only 2 of 54 (3.7%)** non-auth registry endpoints were genuinely broken or unreachable; 23 of 77 sat behind auth (corrected 23 Dec 2026 after a 401 parsing fix, see `audit-report.md`).
- **60% (31 / 52)** of reachable servers had protocol or schema issues; only **40% (21 / 52)** passed clean.
- **12% (6 / 52)** failed hard protocol or JSON Schema checks.
- **50% (26 / 52)** had undocumented parameters (4,614 occurrences) and **27% (14 / 52)** used union type arrays like `["string", "null"]`.
- The heaviest `tools/list` payloads burned **~27K to ~37.6K context tokens** on connect before a single user prompt.

## Quickstart

```bash
# Run directly via npx from GitHub (Node 22.18+ / 24+)
npx github:gorikfr/mcp-contract-check chaos --url https://example.com/mcp

# Or clone and run locally
git clone https://github.com/gorikfr/mcp-contract-check.git
cd mcp-contract-check
node src/cli.ts --help
```

## Commands

### 1. Capture a canonical contract baseline (`snapshot`)

Connects via Streamable HTTP/SSE or stdio, runs `initialize` and paginated `tools/list`, and writes a key-sorted JSON baseline.

```bash
# Remote Streamable HTTP / SSE server
node src/cli.ts snapshot --url https://example.com/mcp --out baseline.json

# Local stdio server
node src/cli.ts snapshot --cmd "node ./my-mcp-server.js" --out baseline.json
```

### 2. Diff against baseline in CI (`diff`)

Classifies changes into **Breaking** (removed tool, new required param, narrowed enum, changed type, removed output field, dropped `readOnlyHint`) vs **Advisory** (description drift, new optional param, new tool, widened enum).

```bash
# Compare live server against saved baseline
node src/cli.ts diff --baseline baseline.json --url https://example.com/mcp

# Compare two snapshot JSON files
node src/cli.ts diff --baseline v1.json --current v2.json --json
```

### 3. Run deterministic protocol & schema chaos checks (`chaos`)

Runs zero-LLM-token checks: `initialize` metadata compliance, malformed JSON-RPC rejection, nonexistent-tool rejection, static JSON Schema linting across every `inputSchema` and `outputSchema`, and optional read-only tool invalid-argument probing (`--probe-readonly`).

```bash
# Read-only safe check against any remote server (never calls real tools)
node src/cli.ts chaos --url https://example.com/mcp

# Local server check including invalid-arg probing on readOnlyHint tools
node src/cli.ts chaos --cmd "node ./my-mcp-server.js" --probe-readonly --json
```

## Deterministic Exit Codes

| Exit Code | Meaning |
| :--- | :--- |
| `0` | Clean / pass |
| `1` | Breaking contract change or hard chaos/schema failure |
| `2` | Advisory drift or warnings only |
| `3` | Connection, transport, or usage error |

## Run the Test Suite

```bash
npm test
```

## License

MIT. See `LICENSE`.
