// ---------------------------------------------------------------------------
// The tool schemas `tools/list` ADVERTISES, projected for size (#1407 Phase 3,
// plan §3.2: "Tool list under a byte budget"; #943, decision record
// product/decisions/2026-11-21-mcp-tool-list-budget.md, stage A).
//
// This is the ONE place "what is advertised" is split from "what is
// enforced". The SDK serialises each registered zod schema to JSON Schema on
// every `tools/list`, and still parses every `tools/call` against the ZOD
// schema before a handler runs. So everything dropped here changes what a
// model reads, never what the server accepts: a call the zod schema refused
// before is refused after, with the same error (advertised-schema.test.ts
// pins one per class). The projection only ever LOOSENS: every call the
// server accepts still validates against the advertised copy.
//
// Dropped (no meaning a model needs, each one repeated):
//   - `$schema` on every tool's root;
//   - `maximum: Number.MAX_SAFE_INTEGER` (zod 4's `.int()` bound);
//   - `minLength: 1` (zod refuses an empty string, naming the field);
//   - `maxLength` 512 (principal refs and filters) and 960 (describe_doc's
//     summary, whose description states the real 240-character rule);
//   - every `pattern` (where the format matters, the description states it);
//   - `additionalProperties: false` BELOW the root.
// Folded: an `anyOf` of closed objects (the mention ref's principal and group
// arms) is advertised as one object with the arms' properties and the
// required keys they share.
// Kept: `additionalProperties: false` on every root (the closed-schema
// contract server*.test.ts pins, and what strict function-calling clients
// require), plus type, properties, required, items, enum, description and
// every other bound.
// ---------------------------------------------------------------------------

/** `maxLength` values that only mirror a host sanity bound. */
const UNADVERTISED_MAX_LENGTHS: ReadonlySet<unknown> = new Set([512, 960]);

function isValidationOnly(key: string, value: unknown, depth: number): boolean {
  switch (key) {
    case "$schema":
    case "pattern":
      return true;
    case "maximum":
      return value === Number.MAX_SAFE_INTEGER;
    case "minLength":
      return value === 1;
    case "maxLength":
      return UNADVERTISED_MAX_LENGTHS.has(value);
    case "additionalProperties":
      return value === false && depth > 0;
    default:
      return false;
  }
}

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * One object for an `anyOf` whose arms are all plain objects: the union of
 * their properties, required only where every arm requires it. Undefined when
 * two arms describe one property differently (the fold would then change what
 * the advertised copy admits for it).
 */
function foldObjectArms(arms: unknown[]): JsonObject | undefined {
  if (arms.length < 2) return undefined;
  const properties: JsonObject = {};
  let required: string[] | undefined;
  for (const arm of arms) {
    if (!isPlainObject(arm) || arm.type !== "object" || !isPlainObject(arm.properties)) return undefined;
    const keys = Object.keys(arm).filter((key) => key !== "type" && key !== "properties" && key !== "required");
    if (keys.length > 0) return undefined;
    for (const [name, sub] of Object.entries(arm.properties)) {
      if (name in properties && JSON.stringify(properties[name]) !== JSON.stringify(sub)) return undefined;
      properties[name] = sub;
    }
    const armRequired = Array.isArray(arm.required) ? (arm.required as string[]) : [];
    required = required === undefined ? [...armRequired] : required.filter((name) => armRequired.includes(name));
  }
  return { type: "object", properties, ...(required !== undefined && required.length > 0 ? { required } : {}) };
}

function compact(schema: unknown, depth: number): unknown {
  if (Array.isArray(schema)) return schema.map((item) => compact(item, depth));
  if (!isPlainObject(schema)) return schema;
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(schema)) {
    // `properties` maps ARGUMENT names to schemas: an argument may be called
    // `pattern` or `maximum`, so its keys are never keywords to drop.
    if (key === "properties" && isPlainObject(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, compact(sub, depth + 1)]));
      continue;
    }
    if (isValidationOnly(key, value, depth)) continue;
    out[key] = compact(value, depth + 1);
  }
  if (Array.isArray(out.anyOf) && Object.keys(out).length === 1) {
    const folded = foldObjectArms(out.anyOf);
    if (folded !== undefined) return folded;
  }
  return out;
}

/** A copy of `schema` without the validation-only keywords, at every depth. */
export function compactAdvertisedSchema<T>(schema: T): T {
  return compact(schema, 0) as T;
}

/**
 * A copy of one listed tool as `tools/list` advertises it: its schemas
 * compacted, the arguments its descriptor does not advertise on this door
 * left out of `properties` (still accepted, exactly as before), and the SDK's
 * `execution: {taskSupport: "forbidden"}` dropped, since an absent
 * `execution` means the same.
 */
export function advertisedTool(
  tool: Record<string, unknown>,
  unadvertised: readonly string[] = []
): Record<string, unknown> {
  const { execution, ...rest } = tool;
  const out: Record<string, unknown> = {
    ...rest,
    ...(isPlainObject(execution) && Object.keys(execution).length === 1 && execution.taskSupport === "forbidden"
      ? {}
      : execution !== undefined ? { execution } : {}),
  };
  if (tool.inputSchema !== undefined) {
    const input = compactAdvertisedSchema(tool.inputSchema);
    if (unadvertised.length > 0 && isPlainObject(input) && isPlainObject(input.properties)) {
      const properties = input.properties;
      input.properties = Object.fromEntries(Object.entries(properties).filter(([name]) => !unadvertised.includes(name)));
      if (Array.isArray(input.required)) input.required = input.required.filter((name) => !unadvertised.includes(name as string));
    }
    out.inputSchema = input;
  }
  if (tool.outputSchema !== undefined) out.outputSchema = compactAdvertisedSchema(tool.outputSchema);
  return out;
}
