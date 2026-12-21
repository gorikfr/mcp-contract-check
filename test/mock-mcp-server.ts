import http from "node:http";
import readline from "node:readline";
import type { McpTool } from "../src/types.ts";

export type MockMode = "v1" | "v2-advisory" | "v2-breaking" | "chaos-buggy";

function getTools(mode: MockMode): McpTool[] {
  if (mode === "chaos-buggy") {
    return [
      {
        name: "bad tool name!",
        description: "",
        inputSchema: {
          // missing type: "object"
          properties: {
            tags: { type: "array" }, // missing items
            refField: { $ref: "#/$defs/DoesNotExist" }, // unresolved $ref
          },
          required: ["ghost_param"], // missing from properties
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: "lookup_item",
        description: "Lookup an item by ID",
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", description: "Item ID" },
          },
          required: ["id"],
        },
        annotations: { readOnlyHint: true },
      },
    ];
  }

  const baseWeather: McpTool = {
    name: "get_weather",
    description: "Get current weather for a city",
    inputSchema: {
      type: "object",
      properties: {
        city: { type: "string", description: "City name" },
        format: { type: "string", enum: ["json", "text", "compact"], description: "Output format" },
      },
      required: ["city"],
    },
    outputSchema: {
      type: "object",
      properties: {
        tempC: { type: "number", description: "Temperature in Celsius" },
        condition: { type: "string", description: "Weather summary" },
      },
      required: ["tempC", "condition"],
    },
    annotations: { readOnlyHint: true },
  };

  const baseSearch: McpTool = {
    name: "search_docs",
    description: "Search internal docs",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        limit: { type: "integer", description: "Max results" },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
  };

  if (mode === "v1") {
    return [baseWeather, baseSearch];
  }

  if (mode === "v2-advisory") {
    const weatherAdv: McpTool = structuredClone(baseWeather);
    weatherAdv.description = "Get live weather conditions for a city";
    (weatherAdv.inputSchema!.properties as Record<string, unknown>).units = {
      type: "string",
      description: "Metric or imperial units",
    };
    return [
      weatherAdv,
      baseSearch,
      {
        name: "list_regions",
        description: "List supported regions",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      },
    ];
  }

  // v2-breaking
  const weatherBrk: McpTool = structuredClone(baseWeather);
  const props = weatherBrk.inputSchema!.properties as Record<string, Record<string, unknown>>;
  props.city.type = "integer"; // breaking type change
  props.format.enum = ["json"]; // narrowed enum
  props.api_region = { type: "string", description: "Required region" };
  weatherBrk.inputSchema!.required = ["city", "api_region"]; // new required param
  delete (weatherBrk.outputSchema!.properties as Record<string, unknown>).condition; // removed output field
  // search_docs removed!
  return [weatherBrk];
}

function handleRpc(mode: MockMode, req: Record<string, unknown>): { status: number; body: Record<string, unknown> } {
  const id = req.id ?? null;
  const method = req.method;

  if (method === "initialize") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-03-26",
          serverInfo: { name: `mock-mcp-${mode}`, version: "1.0.0" },
          capabilities: { tools: {} },
        },
      },
    };
  }

  if (method === "notifications/initialized") {
    return { status: 202, body: {} };
  }

  if (method === "tools/list") {
    return {
      status: 200,
      body: {
        jsonrpc: "2.0",
        id,
        result: { tools: getTools(mode) },
      },
    };
  }

  if (method === "tools/call") {
    const params = (req.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
    const tools = getTools(mode);
    const tool = tools.find((t) => t.name === params.name);

    if (!tool) {
      if (mode === "chaos-buggy") {
        // Intentionally buggy: returns success with isError: false for nonexistent tool
        return {
          status: 200,
          body: { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }], isError: false } },
        };
      }
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${params.name}` },
        },
      };
    }

    if (mode === "chaos-buggy") {
      // Intentionally buggy: accepts missing required args and wrong types without error
      return {
        status: 200,
        body: { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "accepted invalid args" }] } },
      };
    }

    // Proper validation in clean modes
    const args = params.arguments ?? {};
    const reqFields = (tool.inputSchema?.required as string[] | undefined) ?? [];
    for (const f of reqFields) {
      if (!(f in args)) {
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Missing required argument: ${f}` },
          },
        };
      }
    }
    const props = (tool.inputSchema?.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
    for (const [k, v] of Object.entries(args)) {
      const expected = props[k]?.type;
      if (expected === "string" && typeof v !== "string") {
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: `Expected string for ${k}` }] },
          },
        };
      }
      if (expected === "integer" && (typeof v !== "number" || !Number.isInteger(v))) {
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: { isError: true, content: [{ type: "text", text: `Expected integer for ${k}` }] },
          },
        };
      }
    }

    return {
      status: 200,
      body: { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "ok" }] } },
    };
  }

  return {
    status: 200,
    body: { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${String(method)}` } },
  };
}

export async function startMockHttpServer(mode: MockMode): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        if (mode === "chaos-buggy") {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end("Internal Server Error: SyntaxError unexpected token");
          return;
        }
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
        return;
      }
      const { status, body } = handleRpc(mode, parsed);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(status === 202 ? "" : JSON.stringify(body));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// Allow running directly in stdio mode: node test/mock-mcp-server.ts stdio v1
if (process.argv[2] === "stdio") {
  const mode = (process.argv[3] as MockMode) || "v1";
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n",
      );
      return;
    }
    if (parsed.method === "notifications/initialized") return;
    const { body } = handleRpc(mode, parsed);
    process.stdout.write(JSON.stringify(body) + "\n");
  });
}
