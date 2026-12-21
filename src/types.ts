export type TransportKind = "http" | "sse" | "stdio";

export interface TargetConfig {
  transport: TransportKind;
  url?: string;
  cmd?: string[];
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: JsonRpcError;
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  [key: string]: unknown;
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface McpServerInfo {
  name?: string;
  version?: string;
  protocolVersion?: string;
  capabilities?: Record<string, unknown>;
}

export interface ContractSnapshot {
  schemaVersion: "1.0";
  capturedAt: string;
  target: {
    transport: TransportKind;
    url?: string;
    cmd?: string[];
  };
  serverInfo: McpServerInfo;
  toolCount: number;
  tools: McpTool[];
}

export type FindingSeverity = "breaking" | "advisory" | "error" | "warning" | "info";

export interface DiffChange {
  severity: "breaking" | "advisory";
  code: string;
  tool: string;
  path: string;
  message: string;
  before?: unknown;
  after?: unknown;
}

export interface DiffReport {
  status: "clean" | "advisory" | "breaking";
  exitCode: 0 | 1 | 2;
  summary: {
    baselineTools: number;
    currentTools: number;
    breakingCount: number;
    advisoryCount: number;
  };
  changes: DiffChange[];
}

export interface SchemaLintIssue {
  severity: "error" | "warning";
  code: string;
  tool: string;
  path: string;
  message: string;
}

export interface ChaosCheckResult {
  name: string;
  passed: boolean;
  severity: "error" | "warning" | "info";
  detail: string;
  evidence?: unknown;
}

export interface ChaosReport {
  status: "pass" | "warn" | "fail";
  exitCode: 0 | 1 | 2 | 3;
  target: {
    transport: TransportKind;
    url?: string;
    cmd?: string[];
  };
  serverInfo?: McpServerInfo;
  toolCount: number;
  checks: ChaosCheckResult[];
  schemaIssues: SchemaLintIssue[];
  summary: {
    checksPassed: number;
    checksFailed: number;
    schemaErrors: number;
    schemaWarnings: number;
  };
}
