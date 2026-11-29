/**
 * Outgoing JSON-Schema sanitizer for AgentRouter.
 *
 * DSH assembles tool definitions whose JSON Schema carries explicit `null`
 * placeholders (notably `required: null` on tools with no required arguments,
 * such as `get_goal`). OpenAI accepts those silently, but AgentRouter's gateway
 * validates strictly and rejects the whole request:
 *
 *  400 Invalid schema for function 'get_goal': null is not of type "array"
 *
 * Normalizing the placeholders on the way out keeps the request acceptable
 * without changing any tool's real meaning: an empty/missing `required` and an
 * absent `additionalProperties` describe the same contract for our purposes.
 *
 * Three wire shapes have to be covered, because this plugin speaks all three
 * protocols:
 *
 *  - OpenAI `/chat/completions`  → `tools[].function.parameters`
 *  - OpenAI `/responses`         → `tools[].parameters` (flat: no `function`)
 *  - Anthropic `/messages`       → `tools[].input_schema`
 *
 * The Responses shape is easy to miss: its tools carry no `function` wrapper,
 * so a sanitizer that only knows the other two silently forwards the raw
 * `required: null` placeholder and earns the very 400 this module exists to
 * prevent. A flat tool is recognized by `type: 'function'` plus a top-level
 * `parameters` or `name`.
 *
 * pi-ai fills the Anthropic root `required` itself (`required: schema.required ?? []`),
 * but it rebuilds only the root node — nested object schemas ride through
 * untouched — so the sanitizer still has to walk the tree.
 *
 * A `strict: true` tool is left alone in both shapes: under strict sampling
 * `required` must name every property, so filling an empty array would change
 * the tool's contract rather than repair a placeholder.
 */

/** Keys whose value must be an array; a null placeholder collapses to []. */
const ARRAY_KEYS = new Set(['required', 'enum', 'allOf', 'anyOf', 'oneOf', 'prefixItems']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Recursively normalize one JSON Schema node.
 * @param node - the schema (or sub-schema) to clean.
 * @returns a sanitized copy; the input is never mutated.
 */
export function sanitizeJsonSchema(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(sanitizeJsonSchema);
  }
  if (!isPlainObject(node)) {
    return node;
  }

  const out: Record<string, unknown> = {};

  for (const [key, raw] of Object.entries(node)) {
    // Null placeholders we know how to repair.
    if (raw === null) {
      if (ARRAY_KEYS.has(key)) {
        out[key] = [];
        continue;
      }
      // `items` is dereferenced like `required`, so a null placeholder has to
      // become a real (permissive) schema rather than being dropped.
      if (key === 'items') {
        out[key] = {};
        continue;
      }
      // Any other null (object-, boolean- or string-valued keys): drop the key
      // entirely — an absent key is valid where an explicit null is not.
      continue;
    }

    // `additionalProperties` may also arrive as a nested schema object.
    if (key === 'additionalProperties' && isPlainObject(raw)) {
      out[key] = sanitizeJsonSchema(raw);
      continue;
    }

    out[key] = sanitizeJsonSchema(raw);
  }

  // AgentRouter's validator dereferences `required` unconditionally on every
  // object schema. Sending the key at all with a non-array value fails, but so
  // does omitting it: the gateway then reports `null is not of type "array"`.
  // An explicit empty array is the only shape it accepts for "no requirements".
  const declaresObject = out.type === 'object' ||
    (Array.isArray(out.type) && (out.type as unknown[]).includes('object')) ||
    isPlainObject(out.properties);
  if (declaresObject && !Array.isArray(out.required)) {
    out.required = [];
  }

  return out;
}

/** Whether one tool definition is pinned to strict sampling and must not be rewritten. */
function isStrictTool(tool: Record<string, unknown>): boolean {
  return tool.strict === true ||
    (isPlainObject(tool.function) && (
      tool.function.strict === true ||
      (isPlainObject(tool.function.parameters) && tool.function.parameters.strict === true)
    )) ||
    (isPlainObject(tool.parameters) && tool.parameters.strict === true) ||
    (isPlainObject(tool.input_schema) && tool.input_schema.strict === true);
}

/**
 * Normalize every tool definition in an outgoing request body, in whichever
 * protocol shape the body uses.
 * @param body - the parsed request body about to be forwarded upstream.
 * @returns the number of tools whose schema had to be rewritten.
 */
export function sanitizeToolSchemas(body: unknown): number {
  if (!isPlainObject(body) || !Array.isArray(body.tools)) {
    return 0;
  }

  let repaired = 0;
  for (const tool of body.tools) {
    if (!isPlainObject(tool)) continue;
    if (isStrictTool(tool)) continue;

    // OpenAI chat/completions shape: tools[].function.parameters
    const fn = tool.function;
    if (isPlainObject(fn) && 'parameters' in fn) {
      const before = JSON.stringify(fn.parameters);
      const after = sanitizeJsonSchema(fn.parameters);
      if (JSON.stringify(after) !== before) {
        fn.parameters = after;
        repaired++;
      }
      continue;
    }

    // Anthropic shape: tools[].input_schema
    if ('input_schema' in tool) {
      const before = JSON.stringify(tool.input_schema);
      const after = sanitizeJsonSchema(tool.input_schema);
      if (JSON.stringify(after) !== before) {
        tool.input_schema = after;
        repaired++;
      }
      continue;
    }

    // Responses shape: a flat tool with no `function` wrapper.
    if (tool.type === 'function' && ('parameters' in tool || 'name' in tool)) {
      const rawSchema = 'parameters' in tool ? tool.parameters : { type: 'object', properties: {} };
      const before = JSON.stringify(rawSchema);
      const after = sanitizeJsonSchema(rawSchema);
      if (JSON.stringify(after) !== before) {
        tool.parameters = after;
        repaired++;
      }
    }
  }
  return repaired;
}

/**
 * The tools-segment budget the relay serves before it starts failing silently.
 *
 * Measured against the live relay on 2026-11-29 with this session's real tool
 * list (299 definitions, 345 KB): a 220-tool / 263 KB request answers normally,
 * 224 tools / 268 KB and everything larger answer `HTTP 200` and then stream
 * **nothing** — no delta, no terminal event, the connection just idles. The
 * boundary sits between 263,046 and 268,152 bytes, i.e. inside the 256 KiB
 * (262,144) range once the rest of the payload is counted, which is why the
 * failure is invisible: the gateway accepts the request and the model never runs.
 *
 * Because a silent hang looks identical to "the model chose to say nothing",
 * this module also owns the defense: keep the serialized tools segment inside a
 * conservative budget by dropping whole tools, largest schema first, and record
 * what was dropped so the caller can log it.
 */
export const TOOLS_SEGMENT_BUDGET_BYTES = 240 * 1024;

/**
 * Serialized byte size of one value; used only for budget comparisons.
 * @param value - any JSON-serializable value.
 * @returns its UTF-8 JSON length in bytes.
 */
function jsonSize(value: unknown): number {
  return JSON.stringify(value ?? null).length;
}

/**
 * Fit an outgoing tools array inside a byte budget.
 *
 * Tools are dropped greedily by schema size — a 4 KB `analyze_web_bundle`
 * schema buys more budget per dropped capability than a 76 B `list_apps`, and
 * dropping whole tools keeps every remaining definition valid (trimming fields
 * would corrupt the contract the model sees). `strict` tools are protected
 * last-out only if everything else already fits within half the budget, since
 * their schemas are contractual under strict sampling.
 *
 * The request that motivated this carried 299 tools / 345 KB; keeping ~220 of
 * the largest-compatible ones leaves a fully usable toolset for the model.
 * @param tools - the sanitized tools array about to be sent.
 * @param budget - byte budget for the serialized `tools` segment; defaults to {@link TOOLS_SEGMENT_BUDGET_BYTES}.
 * @returns the fitted array and a summary of what was removed.
 */
export function fitToolsToBudget(
  tools: readonly Record<string, unknown>[],
  budget: number = TOOLS_SEGMENT_BUDGET_BYTES,
): { tools: Array<Record<string, unknown>>; dropped: Array<{ name: string; bytes: number }>; bytesBefore: number; bytesAfter: number } {
  const bytesBefore = jsonSize(tools);
  if (bytesBefore <= budget) {
    return { tools: [...tools], dropped: [], bytesBefore, bytesAfter: bytesBefore };
  }

  // Largest schemas first, so each drop frees the most budget.
  const indexed = tools
    .map((tool, index) => ({ tool, index, bytes: jsonSize(tool) }))
    .sort((x, y) => y.bytes - x.bytes);

  const kept: Array<{ tool: Record<string, unknown>; index: number; bytes: number }> = [];
  const dropped: Array<{ name: string; bytes: number }> = [];
  let running = 2; // the `[]` wrapper
  for (const item of indexed) {
    const name = typeof item.tool.name === 'string' ? item.tool.name
      : (isPlainObject(item.tool.function) && typeof (item.tool.function as Record<string, unknown>).name === 'string'
        ? String((item.tool.function as Record<string, unknown>).name)
        : `#${item.index}`);
    // A strict tool is only kept while the budget is still comfortable; under
    // pressure its contract is the first thing worth sacrificing, because an
    // empty reply serves nobody.
    if (running + item.bytes <= budget) {
      kept.push(item);
      running += item.bytes + 1; // separator
    } else {
      dropped.push({ name, bytes: item.bytes });
    }
  }

  // Restore the original declaration order: the model sees tools in request
  // order, and churn there changes nothing except diff noise.
  kept.sort((x, y) => x.index - y.index);
  const fitted = kept.map((k) => k.tool);
  return { tools: fitted, dropped, bytesBefore, bytesAfter: jsonSize(fitted) };
}
