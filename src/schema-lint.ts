import type { McpTool, SchemaLintIssue } from "./types.ts";

const VALID_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

function resolveJsonPointer(root: Record<string, unknown>, ref: string): boolean {
  if (!ref.startsWith("#/")) return false;
  const parts = ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: unknown = root;
  for (const part of parts) {
    if (cur && typeof cur === "object" && part in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return false;
    }
  }
  return cur !== undefined;
}

function walkSchema(
  node: unknown,
  root: Record<string, unknown>,
  toolName: string,
  path: string,
  issues: SchemaLintIssue[],
  depth = 0,
): void {
  if (!node || typeof node !== "object" || Array.isArray(node)) return;
  if (depth > 25) {
    issues.push({
      severity: "warning",
      code: "SCHEMA_EXCESSIVE_DEPTH",
      tool: toolName,
      path,
      message: "Schema nesting exceeds depth 25 (may fail LLM schema compilers)",
    });
    return;
  }

  const obj = node as Record<string, unknown>;

  // Check $ref resolution
  if (typeof obj.$ref === "string") {
    if (!obj.$ref.startsWith("#/")) {
      issues.push({
        severity: "error",
        code: "EXTERNAL_REF_UNSUPPORTED",
        tool: toolName,
        path,
        message: `External $ref "${obj.$ref}" is rejected by OpenAI/Anthropic tool schemas`,
      });
    } else if (!resolveJsonPointer(root, obj.$ref)) {
      issues.push({
        severity: "error",
        code: "UNRESOLVED_REF",
        tool: toolName,
        path,
        message: `Unresolved local $ref "${obj.$ref}"`,
      });
    }
  }

  // Check array without items (breaks OpenAI / Gemini / strict validators)
  if (obj.type === "array" && obj.items === undefined && obj.prefixItems === undefined) {
    issues.push({
      severity: "error",
      code: "ARRAY_MISSING_ITEMS",
      tool: toolName,
      path,
      message: 'Array schema is missing "items" definition (rejected by OpenAI/Gemini tool calling)',
    });
  }

  // Check required referencing missing property
  if (Array.isArray(obj.required) && obj.properties && typeof obj.properties === "object") {
    const props = obj.properties as Record<string, unknown>;
    for (const reqKey of obj.required) {
      if (typeof reqKey === "string" && !(reqKey in props)) {
        issues.push({
          severity: "error",
          code: "REQUIRED_PROP_MISSING",
          tool: toolName,
          path: `${path}.required`,
          message: `Required property "${reqKey}" is not declared in properties`,
        });
      }
    }
  }

  // Check union type arrays (e.g. ["string", "null"])
  if (Array.isArray(obj.type)) {
    issues.push({
      severity: "warning",
      code: "UNION_TYPE_ARRAY",
      tool: toolName,
      path,
      message: `Union type array ${JSON.stringify(obj.type)} can break strict LLM tool schema compilers`,
    });
  }

  // Check enum with empty list
  if (Array.isArray(obj.enum) && obj.enum.length === 0) {
    issues.push({
      severity: "error",
      code: "EMPTY_ENUM",
      tool: toolName,
      path,
      message: "Enum array is empty (impossible to satisfy)",
    });
  }

  // Recurse properties
  if (obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)) {
    const props = obj.properties as Record<string, unknown>;
    for (const [k, v] of Object.entries(props)) {
      const propPath = `${path}.properties.${k}`;
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const pv = v as Record<string, unknown>;
        if (typeof pv.description !== "string" || pv.description.trim().length === 0) {
          issues.push({
            severity: "warning",
            code: "MISSING_PARAM_DESCRIPTION",
            tool: toolName,
            path: propPath,
            message: `Parameter "${k}" has no description`,
          });
        }
      }
      walkSchema(v, root, toolName, propPath, issues, depth + 1);
    }
  }

  if (obj.items) {
    walkSchema(obj.items, root, toolName, `${path}.items`, issues, depth + 1);
  }
  for (const kw of ["anyOf", "oneOf", "allOf"] as const) {
    if (Array.isArray(obj[kw])) {
      (obj[kw] as unknown[]).forEach((branch, i) => {
        walkSchema(branch, root, toolName, `${path}.${kw}[${i}]`, issues, depth + 1);
      });
    }
  }
}

export function lintTools(tools: McpTool[]): SchemaLintIssue[] {
  const issues: SchemaLintIssue[] = [];
  const seenNames = new Set<string>();

  for (const tool of tools) {
    const name = tool.name ?? "";
    if (!name) {
      issues.push({
        severity: "error",
        code: "MISSING_TOOL_NAME",
        tool: "(unnamed)",
        path: "name",
        message: "Tool is missing a name",
      });
      continue;
    }

    if (seenNames.has(name)) {
      issues.push({
        severity: "error",
        code: "DUPLICATE_TOOL_NAME",
        tool: name,
        path: "name",
        message: `Duplicate tool name "${name}"`,
      });
    }
    seenNames.add(name);

    if (!VALID_TOOL_NAME.test(name)) {
      issues.push({
        severity: "error",
        code: "INVALID_TOOL_NAME",
        tool: name,
        path: "name",
        message: `Tool name "${name}" fails ^[a-zA-Z0-9_-]{1,64}$ (breaks OpenAI/Anthropic/Cursor clients)`,
      });
    }

    if (typeof tool.description !== "string" || tool.description.trim().length === 0) {
      issues.push({
        severity: "warning",
        code: "MISSING_TOOL_DESCRIPTION",
        tool: name,
        path: "description",
        message: "Tool has empty or missing description",
      });
    } else if (tool.description.length > 4000) {
      issues.push({
        severity: "warning",
        code: "OVERSIZED_TOOL_DESCRIPTION",
        tool: name,
        path: "description",
        message: `Tool description is ${tool.description.length} chars (>4000 chars inflates context tokens)`,
      });
    }

    if (!tool.inputSchema || typeof tool.inputSchema !== "object") {
      issues.push({
        severity: "error",
        code: "MISSING_INPUT_SCHEMA",
        tool: name,
        path: "inputSchema",
        message: "Tool is missing inputSchema object",
      });
    } else {
      const schema = tool.inputSchema;
      if (schema.type !== "object") {
        issues.push({
          severity: "error",
          code: "ROOT_TYPE_NOT_OBJECT",
          tool: name,
          path: "inputSchema.type",
          message: `Root inputSchema.type is "${String(schema.type)}" instead of "object"`,
        });
      }
      for (const kw of ["oneOf", "anyOf", "allOf"] as const) {
        if (schema[kw] !== undefined) {
          issues.push({
            severity: "error",
            code: "ROOT_COMBINATOR_UNSUPPORTED",
            tool: name,
            path: `inputSchema.${kw}`,
            message: `Top-level "${kw}" in inputSchema is rejected by Anthropic/OpenAI tool APIs`,
          });
        }
      }
      walkSchema(schema, schema, name, "inputSchema", issues);
    }

    if (tool.outputSchema && typeof tool.outputSchema === "object") {
      const out = tool.outputSchema;
      if (out.type !== "object") {
        issues.push({
          severity: "warning",
          code: "OUTPUT_ROOT_TYPE_NOT_OBJECT",
          tool: name,
          path: "outputSchema.type",
          message: `outputSchema.type is "${String(out.type)}" instead of "object"`,
        });
      }
      walkSchema(out, out, name, "outputSchema", issues);
    }
  }

  return issues;
}
