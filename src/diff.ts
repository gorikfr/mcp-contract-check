import type { ContractSnapshot, DiffChange, DiffReport, McpTool } from "./types.ts";

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asStrArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function stableJson(v: unknown): string {
  return JSON.stringify(v);
}

function diffSchemaObject(
  toolName: string,
  baseSchema: Record<string, unknown>,
  currSchema: Record<string, unknown>,
  path: string,
  direction: "input" | "output",
  changes: DiffChange[],
): void {
  const baseType = baseSchema.type;
  const currType = currSchema.type;
  if (stableJson(baseType) !== stableJson(currType)) {
    changes.push({
      severity: "breaking",
      code: direction === "input" ? "PARAM_TYPE_CHANGED" : "OUTPUT_TYPE_CHANGED",
      tool: toolName,
      path: `${path}.type`,
      message: `Type changed from ${stableJson(baseType)} to ${stableJson(currType)}`,
      before: baseType,
      after: currType,
    });
  }

  // Enum diffing
  if (Array.isArray(baseSchema.enum) || Array.isArray(currSchema.enum)) {
    const baseEnum = new Set((Array.isArray(baseSchema.enum) ? baseSchema.enum : []).map((x) => stableJson(x)));
    const currEnum = new Set((Array.isArray(currSchema.enum) ? currSchema.enum : []).map((x) => stableJson(x)));

    if (Array.isArray(baseSchema.enum) && !Array.isArray(currSchema.enum)) {
      changes.push({
        severity: direction === "output" ? "breaking" : "advisory",
        code: "ENUM_REMOVED",
        tool: toolName,
        path: `${path}.enum`,
        message: "Enum constraint removed",
        before: baseSchema.enum,
        after: undefined,
      });
    } else if (!Array.isArray(baseSchema.enum) && Array.isArray(currSchema.enum)) {
      changes.push({
        severity: direction === "input" ? "breaking" : "advisory",
        code: "ENUM_ADDED",
        tool: toolName,
        path: `${path}.enum`,
        message: "New enum restriction added",
        before: undefined,
        after: currSchema.enum,
      });
    } else {
      const removed = [...baseEnum].filter((v) => !currEnum.has(v));
      const added = [...currEnum].filter((v) => !baseEnum.has(v));
      if (removed.length > 0) {
        changes.push({
          severity: direction === "input" ? "breaking" : "advisory",
          code: "ENUM_NARROWED",
          tool: toolName,
          path: `${path}.enum`,
          message: `Enum values removed: ${removed.join(", ")}`,
          before: baseSchema.enum,
          after: currSchema.enum,
        });
      }
      if (added.length > 0) {
        changes.push({
          severity: direction === "output" ? "breaking" : "advisory",
          code: "ENUM_WIDENED",
          tool: toolName,
          path: `${path}.enum`,
          message: `Enum values added: ${added.join(", ")}`,
          before: baseSchema.enum,
          after: currSchema.enum,
        });
      }
    }
  }

  // Required diffing
  const baseReq = new Set(asStrArray(baseSchema.required));
  const currReq = new Set(asStrArray(currSchema.required));
  for (const r of currReq) {
    if (!baseReq.has(r)) {
      changes.push({
        severity: direction === "input" ? "breaking" : "advisory",
        code: direction === "input" ? "REQUIRED_PARAM_ADDED" : "OUTPUT_FIELD_REQUIRED",
        tool: toolName,
        path: `${path}.required.${r}`,
        message: `Property "${r}" became required`,
      });
    }
  }
  for (const r of baseReq) {
    if (!currReq.has(r)) {
      changes.push({
        severity: direction === "output" ? "breaking" : "advisory",
        code: direction === "input" ? "REQUIRED_PARAM_RELAXED" : "OUTPUT_FIELD_OPTIONAL",
        tool: toolName,
        path: `${path}.required.${r}`,
        message: `Property "${r}" is no longer required`,
      });
    }
  }

  // Properties diffing
  const baseProps = asObj(baseSchema.properties);
  const currProps = asObj(currSchema.properties);
  const allKeys = new Set([...Object.keys(baseProps), ...Object.keys(currProps)]);

  for (const key of [...allKeys].sort()) {
    const bp = baseProps[key];
    const cp = currProps[key];
    const propPath = `${path}.properties.${key}`;

    if (bp !== undefined && cp === undefined) {
      changes.push({
        severity: "breaking",
        code: direction === "input" ? "PARAM_REMOVED" : "OUTPUT_FIELD_REMOVED",
        tool: toolName,
        path: propPath,
        message: `${direction === "input" ? "Input parameter" : "Output field"} "${key}" was removed`,
        before: bp,
      });
      continue;
    }

    if (bp === undefined && cp !== undefined) {
      const isReq = currReq.has(key);
      if (!isReq) {
        changes.push({
          severity: "advisory",
          code: direction === "input" ? "OPTIONAL_PARAM_ADDED" : "OUTPUT_FIELD_ADDED",
          tool: toolName,
          path: propPath,
          message: `New optional ${direction === "input" ? "parameter" : "output field"} "${key}" added`,
          after: cp,
        });
      }
      continue;
    }

    const bpObj = asObj(bp);
    const cpObj = asObj(cp);
    if ((bpObj.description ?? "") !== (cpObj.description ?? "")) {
      changes.push({
        severity: "advisory",
        code: "PARAM_DESCRIPTION_DRIFT",
        tool: toolName,
        path: `${propPath}.description`,
        message: `Description changed for "${key}"`,
        before: bpObj.description ?? "",
        after: cpObj.description ?? "",
      });
    }

    diffSchemaObject(toolName, bpObj, cpObj, propPath, direction, changes);
  }

  // Array items diffing
  if (baseSchema.items && currSchema.items) {
    diffSchemaObject(
      toolName,
      asObj(baseSchema.items),
      asObj(currSchema.items),
      `${path}.items`,
      direction,
      changes,
    );
  }
}

export function diffSnapshots(baseline: ContractSnapshot, current: ContractSnapshot): DiffReport {
  const changes: DiffChange[] = [];
  const baseMap = new Map<string, McpTool>(baseline.tools.map((t) => [t.name, t]));
  const currMap = new Map<string, McpTool>(current.tools.map((t) => [t.name, t]));

  for (const [name, baseTool] of baseMap) {
    const currTool = currMap.get(name);
    if (!currTool) {
      changes.push({
        severity: "breaking",
        code: "TOOL_REMOVED",
        tool: name,
        path: "tools",
        message: `Tool "${name}" was removed`,
      });
      continue;
    }

    if ((baseTool.description ?? "") !== (currTool.description ?? "")) {
      changes.push({
        severity: "advisory",
        code: "TOOL_DESCRIPTION_DRIFT",
        tool: name,
        path: "description",
        message: `Tool "${name}" description wording changed`,
        before: baseTool.description ?? "",
        after: currTool.description ?? "",
      });
    }

    diffSchemaObject(
      name,
      asObj(baseTool.inputSchema),
      asObj(currTool.inputSchema),
      "inputSchema",
      "input",
      changes,
    );

    if (baseTool.outputSchema && !currTool.outputSchema) {
      changes.push({
        severity: "breaking",
        code: "OUTPUT_SCHEMA_REMOVED",
        tool: name,
        path: "outputSchema",
        message: `Tool "${name}" removed its outputSchema`,
      });
    } else if (!baseTool.outputSchema && currTool.outputSchema) {
      changes.push({
        severity: "advisory",
        code: "OUTPUT_SCHEMA_ADDED",
        tool: name,
        path: "outputSchema",
        message: `Tool "${name}" added an outputSchema`,
      });
    } else if (baseTool.outputSchema && currTool.outputSchema) {
      diffSchemaObject(
        name,
        asObj(baseTool.outputSchema),
        asObj(currTool.outputSchema),
        "outputSchema",
        "output",
        changes,
      );
    }

    if (stableJson(baseTool.annotations ?? {}) !== stableJson(currTool.annotations ?? {})) {
      const baseRo = baseTool.annotations?.readOnlyHint === true;
      const currRo = currTool.annotations?.readOnlyHint === true;
      const safetyDowngrade = baseRo && !currRo;
      changes.push({
        severity: safetyDowngrade ? "breaking" : "advisory",
        code: safetyDowngrade ? "READONLY_HINT_REMOVED" : "ANNOTATIONS_CHANGED",
        tool: name,
        path: "annotations",
        message: safetyDowngrade
          ? `Tool "${name}" dropped readOnlyHint: true`
          : `Tool "${name}" annotations changed`,
        before: baseTool.annotations,
        after: currTool.annotations,
      });
    }
  }

  for (const [name] of currMap) {
    if (!baseMap.has(name)) {
      changes.push({
        severity: "advisory",
        code: "TOOL_ADDED",
        tool: name,
        path: "tools",
        message: `New tool "${name}" added`,
      });
    }
  }

  const breakingCount = changes.filter((c) => c.severity === "breaking").length;
  const advisoryCount = changes.filter((c) => c.severity === "advisory").length;
  const status = breakingCount > 0 ? "breaking" : advisoryCount > 0 ? "advisory" : "clean";
  const exitCode = breakingCount > 0 ? 1 : advisoryCount > 0 ? 2 : 0;

  return {
    status,
    exitCode,
    summary: {
      baselineTools: baseline.tools.length,
      currentTools: current.tools.length,
      breakingCount,
      advisoryCount,
    },
    changes,
  };
}
