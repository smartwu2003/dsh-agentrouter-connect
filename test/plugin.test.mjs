/**
 * Behavioural tests for dsh-agentrouter-connect.
 *
 * Run with `node --test test/*.test.mjs`. Everything runs offline against a
 * local stub relay: what needs proving is the wire shape this plugin produces
 * and the decisions it makes, not that AgentRouter is reachable.
 *
 * Each test that touches configuration points `DSH_HOME` at a fresh temporary
 * directory, so the suite never reads or writes the real
 * `~/.dsh/agentrouter/config.json`.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SHARED = { logger: { info() {}, warn() {}, error() {} } };

/** Every request the stub relay saw, most recent last. */
let seen = [];
/** Scripted upstream answers, consumed in order; empty means "200 SSE". */
let script = [];
let stub;
let stubPort;

/** Point the plugin at a fresh state directory and store a credential. */
function useHome(state = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ar-test-'));
  mkdirSync(join(home, 'agentrouter'), { recursive: true });
  process.env.DSH_HOME = home;
  writeConfig(state);
  writeCredential();
  return home;
}

function configPath() {
  return join(process.env.DSH_HOME, 'agentrouter', 'config.json');
}

function writeConfig(config = {}) {
  writeFileSync(configPath(), JSON.stringify(config, null, 2));
}

function readConfig() {
  return JSON.parse(readFileSync(configPath(), 'utf8'));
}

/**
 * The section config every test starts from: local stub, direct transport.
 *
 * This is the *profile patch* shape (the plugin's settings), which is now the
 * only source of these values. The JSON state file holds caches and overrides
 * only, so tests that need a key write it to the credential store instead.
 */
function baseSection(extra = {}) {
  return {
    endpoint: `http://127.0.0.1:${stubPort}/v1`,
    proxy: 'direct',
    directEndpoints: 'always',
    customModels: ['deepseek-v4-flash'],
    ...extra,
  };
}

/** Write the credential the plugin resolves through `apiKeyEnv`. */
function writeCredential(value = 'test-key') {
  writeFileSync(join(process.env.DSH_HOME, '.credentials.yaml'), `version: 1\nrefs:\n  AGENTROUTER_API_KEY: ${value}\n`);
}

/** Resolve config the way `apply()` does: the section is the only source. */
function section(mod, extra = {}) {
  return mod.resolveConfig(baseSection(extra));
}

/** Wrap one value the way schemastery hands a `.volatile()` field to the plugin. */
function cell(value) {
  return { get: () => value, [Symbol.for('cosmokit.volatile.write')]: () => {} };
}

/**
 * Resolve config from a runtime section, exactly as `apply()` does.
 *
 * `baseSection()` is already the *parsed* shape, so it has to be wrapped back
 * into cells before it can stand in for what the loader hands the plugin.
 */
function resolveRuntime(mod, extra = {}) {
  return mod.resolveConfig(runtimeSection(extra));
}

/**
 * Build the runtime config shape `apply()` receives from the loader.
 *
 * Two naming layers meet here: the **schema** field is `proxy`, while the
 * resolver input is `proxyUrl`; `apply()` performs that rename. Everything else
 * keeps its name. Getting this wrong is invisible — the resolver simply falls
 * back to its default — so the mapping is stated once, here.
 */
function runtimeSection(extra = {}) {
  const values = { ...baseSection(extra), userAgent: '' };
  const out = {};
  for (const [key, value] of Object.entries(values)) {
    const inputKey = key === 'proxy' ? 'proxyUrl' : key;
    out[inputKey] = key === 'userAgent' ? value : cell(value);
  }
  return out;
}

/** Import the built host half against the current DSH_HOME. */
async function host() {
  return await import('../lib/index.js');
}

/** Create an AgentRouterLlmAdapter wired to a runtime section. */
function createAdapter(mod, extra = {}) {
  return new mod.AgentRouterLlmAdapter({
    ...SHARED,
    resolveConfig: () => resolveRuntime(mod, extra),
  });
}

/** Collect all chunks yielded by an async iterable stream. */
async function collectStream(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return chunks;
}

before(async () => {
  stub = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.url.endsWith('/models')) {
        seen.push({ url: req.url, headers: req.headers, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          object: 'list',
          data: [{ id: 'claude-opus-4-8' }, { id: 'claude-opus-5' }, { id: 'deepseek-v4-flash' }, { id: 'gpt-6-astra' }],
        }));
        return;
      }
      seen.push({ url: req.url, headers: req.headers, body });
      // A `persist` entry stays for every subsequent request; others are consumed once.
      const step = script[0]?.persist === true ? script[0] : script.shift();
      if (step !== undefined) {
        if (step.raw) {
          res.writeHead(step.status ?? 200, { 'content-type': step.contentType ?? 'text/event-stream' });
          res.end(step.raw);
          return;
        }
        res.writeHead(step.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: step.message } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // Default body must match the protocol the caller chose: the Responses
      // stream parser looks for output_item/output_text events, and feeding it
      // an OpenAI chat frame yields zero blocks — which the adapter now treats
      // as a silent upstream failure and retries without tools.
      if (req.url.endsWith('/responses')) {
        res.end([
          'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"m1","type":"message","status":"in_progress","content":[],"role":"assistant"}}',
          'data: {"type":"response.output_text.delta","output_index":0,"item_id":"m1","delta":"ok"}',
          'data: {"type":"response.output_item.done","output_index":0,"item":{"id":"m1","type":"message","status":"completed","content":[{"type":"output_text","text":"ok"}],"role":"assistant"}}',
          'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}',
          '',
        ].join('\n\n'));
        return;
      }
      res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
    });
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  stubPort = stub.address().port;
});

after(() => new Promise((resolve) => stub.close(resolve)));

beforeEach(() => {
  seen = [];
  script = [];
});

// ---------------------------------------------------------------------------
// Security & Authentication
// ---------------------------------------------------------------------------

test('adapter.stream rejects unauthenticated requests before making upstream calls', async () => {
  useHome();
  writeFileSync(join(process.env.DSH_HOME, '.credentials.yaml'), 'version: 1\nrefs:\n');
  const mod = await host();
  const adapter = createAdapter(mod);
  await assert.rejects(
    async () => {
      await collectStream(adapter.stream({ model: 'deepseek-v4-flash', messages: [] }));
    },
    (err) => {
      assert.match(err.message, /API Key/);
      assert.equal(err.code, 'AUTH');
      assert.equal(err.failure?.status, 401);
      return true;
    },
  );
  assert.equal(seen.length, 0, 'an unauthenticated request must never reach upstream');
});

test('adapter.stream rejects invalid proxy configs before making upstream calls', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { proxy: 'socks5://127.0.0.1:1080' });
  await assert.rejects(
    async () => {
      await collectStream(adapter.stream({ model: 'deepseek-v4-flash', messages: [] }));
    },
    (err) => {
      assert.match(err.message, /代理配置不可用/);
      assert.equal(err.code, 'INVALID_CONFIG', 'built-in failure code: the proxy is local misconfiguration');
      return true;
    },
  );
  assert.equal(seen.length, 0, 'invalid proxy must fail before dispatch');
});

test('the plugin exposes no loopback HTTP server or shim', async () => {
  const mod = await host();
  assert.equal(mod.createAgentRouterShim, undefined, 'no local shim server should be exported');
});

// ---------------------------------------------------------------------------
// Outgoing wire shape
// ---------------------------------------------------------------------------

test('the OpenAI path rewrites the developer role and fills a null required', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'openai-first' });
  await collectStream(adapter.stream({
    model: 'deepseek-v4-flash',
    messages: [{ role: 'developer', content: 'sys' }],
    tools: [{ name: 'get_goal', parameters: { type: 'object', properties: {}, required: null } }],
  }));
  const upstream = seen.at(-1);
  assert.equal(upstream.url, '/v1/chat/completions');
  assert.match(upstream.headers['user-agent'], /^pi \(/);
  assert.equal(upstream.headers.authorization, 'Bearer test-key');
  const body = JSON.parse(upstream.body);
  assert.equal(body.messages[0].role, 'system');
  assert.deepEqual(body.tools[0].function.parameters, { type: 'object', properties: {}, required: [] });
});

test('the Anthropic path repairs input_schema and uses x-api-key', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'anthropic-first' });
  await collectStream(adapter.stream({
    model: 'deepseek-v4-flash',
    maxTokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'get_goal', description: 'x', parameters: { type: 'object', properties: {} } }],
  }));
  const upstream = seen.at(-1);
  assert.equal(upstream.url, '/v1/messages');
  assert.equal(upstream.headers['x-api-key'], 'test-key');
  assert.equal(upstream.headers['anthropic-version'], '2023-06-01');
  assert.equal(upstream.headers.authorization, undefined, 'the Anthropic path must not also send a bearer token');
  assert.deepEqual(JSON.parse(upstream.body).tools[0].input_schema, { type: 'object', properties: {}, required: [] });
});

test('a strict tool schema is left alone', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'openai-first' });
  const strict = { type: 'object', properties: { a: { type: 'string' } }, strict: true };
  await collectStream(adapter.stream({
    model: 'deepseek-v4-flash',
    messages: [],
    tools: [{ name: 'x', parameters: strict, strict: true }],
  }));
  assert.deepEqual(JSON.parse(seen.at(-1).body).tools[0].function.parameters, strict);
});

// ---------------------------------------------------------------------------
// Responses protocol (/v1/responses)
//
// The relay's live models reject /v1/chat/completions with 400 and /v1/messages
// with 404, so this path is the one that actually serves a request. The shapes
// below were captured from ps.air-outer.com on 2026-11-28.
// ---------------------------------------------------------------------------

test('a Responses-only model dispatches to /v1/responses even under another preference', async () => {
  useHome();
  const mod = await host();
  // gpt-6.2-astra declares protocols: ['responses'] — no preference may override that.
  const adapter = createAdapter(mod, { protocolPreference: 'anthropic-first', customModels: ['gpt-6.2-astra'] });
  await collectStream(adapter.stream({ model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'hi' }] }));
  const upstream = seen.at(-1);
  assert.equal(upstream.url, '/v1/responses', 'the model only answers this endpoint');
  assert.equal(upstream.headers.authorization, 'Bearer test-key');
  assert.match(upstream.headers['user-agent'], /^pi \(/);
  assert.equal(upstream.headers['x-api-key'], undefined, 'Responses uses a bearer token, not the Anthropic header');
});

test('the Responses path emits a flat item list, flat tools, and instructions', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'responses-first', customModels: ['gpt-6.2-astra'] });
  await collectStream(adapter.stream({
    model: 'gpt-6.2-astra',
    system: 'be terse',
    maxTokens: 64,
    reasoningEffort: 'low',
    messages: [
      { role: 'developer', content: 'extra rule' },
      { role: 'user', content: 'hi' },
    ],
    tools: [{ name: 'get_goal', description: 'x', parameters: { type: 'object', properties: {}, required: null } }],
  }));
  const body = JSON.parse(seen.at(-1).body);

  assert.equal(body.model, 'gpt-6.2-astra');
  assert.equal(body.stream, true);
  assert.equal(body.store, false, 'no server-side response state');
  assert.equal(body.max_output_tokens, 64, 'Responses spells the output cap this way');
  assert.equal(body.max_tokens, undefined);
  assert.deepEqual(body.reasoning, { effort: 'low' });

  assert.match(body.instructions, /be terse/);
  assert.match(body.instructions, /extra rule/, 'developer messages fold into instructions');
  assert.deepEqual(body.input, [
    { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
  ], 'input is a flat item list, not a messages array');
  assert.equal(body.messages, undefined);

  // Tools are flat: no `function` wrapper, strict/parameters at the top level.
  assert.equal(body.tools[0].type, 'function');
  assert.equal(body.tools[0].name, 'get_goal');
  assert.equal(body.tools[0].function, undefined);
  assert.deepEqual(body.tools[0].parameters, { type: 'object', properties: {}, required: [] });
  assert.equal(body.tool_choice, 'auto');
});

test('the Responses path sends tool results back as function_call_output items', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'responses-first', customModels: ['gpt-6.2-astra'] });
  await collectStream(adapter.stream({
    model: 'gpt-6.2-astra',
    messages: [
      { role: 'user', content: 'weather?' },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' }],
        source: { kind: 'model', provider: 'agentrouter', model: 'gpt-6.2-astra' },
      },
      { role: 'tool', toolCallId: 'call_1', content: '{"tempC":21}', source: { kind: 'tool', callId: 'call_1' } },
    ],
  }));
  const body = JSON.parse(seen.at(-1).body);
  const kinds = body.input.map((i) => i.type ?? i.role);
  assert.deepEqual(kinds, ['user', 'function_call', 'function_call_output']);

  const fn = body.input[1];
  assert.equal(fn.call_id, 'call_1');
  assert.equal(fn.name, 'get_weather');
  assert.equal(fn.arguments, '{"city":"Paris"}');

  const out = body.input[2];
  assert.equal(out.call_id, 'call_1', 'the result is linked to the call by call_id');
  assert.equal(out.output, '{"tempC":21}');
});

test('the adapter decodes Responses SSE (text, reasoning, tool call, usage, finish)', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'responses-first', customModels: ['gpt-6.2-astra'] });

  const sse = [
    ['response.created', { type: 'response.created', response: { id: 'r1', status: 'in_progress' } }],
    ['response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: null, status: 'in_progress' } }],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'enc-abc', status: 'completed' } }],
    ['response.output_item.added', { type: 'response.output_item.added', output_index: 1, item: { id: 'msg_1', type: 'message', status: 'in_progress', content: [], role: 'assistant' } }],
    ['response.output_text.delta', { type: 'response.output_text.delta', output_index: 1, item_id: 'msg_1', delta: 'PONG' }],
    ['response.output_item.added', { type: 'response.output_item.added', output_index: 2, item: { id: 'fc_1', type: 'function_call', status: 'completed', arguments: '', call_id: 'call_9', name: 'ping' } }],
    ['response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 2, item_id: 'fc_1', delta: '{"v":7}' }],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 2, item: { id: 'fc_1', type: 'function_call', status: 'completed', arguments: '{"v":7}', call_id: 'call_9', name: 'ping' } }],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 1, item: { id: 'msg_1', type: 'message', status: 'completed', content: [{ type: 'output_text', text: 'PONG' }], role: 'assistant' } }],
    ['response.completed', { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 185, output_tokens: 6, total_tokens: 191, output_tokens_details: { reasoning_tokens: 3 } } } }],
  ].map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('');

  script = [{ raw: sse, persist: true }];
  const chunks = await collectStream(adapter.stream({ model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'hi' }] }));

  const begins = chunks.filter((c) => c.type === 'block-start');
  assert.deepEqual(
    begins.map((c) => c.blockType).sort(),
    ['reasoning', 'text', 'tool-call'],
    'reasoning, text and the tool call each open a block',
  );

  const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
  assert.equal(text, 'PONG');

  const args = chunks.filter((c) => c.type === 'tool-call-delta').map((c) => c.argumentsDelta).join('');
  assert.equal(args, '{"v":7}');

  const ends = chunks.filter((c) => c.type === 'block-end');
  assert.equal(ends.length, begins.length, 'every opened block is closed');
  const toolEnd = ends.find((c) => c.block.type === 'tool-call');
  assert.equal(toolEnd.block.id, 'call_9');
  assert.equal(toolEnd.block.name, 'ping');
  assert.equal(toolEnd.block.arguments, '{"v":7}');
  const reasoningEnd = ends.find((c) => c.block.type === 'reasoning');
  assert.equal(reasoningEnd.block.type, 'reasoning');

  const usage = chunks.find((c) => c.type === 'usage');
  assert.equal(usage.usage.inputTokens, 185);
  assert.equal(usage.usage.outputTokens, 6);
  assert.equal(usage.usage.totalTokens, 191);

  const finish = chunks.find((c) => c.type === 'finish');
  assert.equal(finish.reason.kind, 'tool-calls', 'a turn that produced a tool call finishes as tool-calls');
});

test('a Responses turn with no tool call finishes as stop', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'responses-first', customModels: ['gpt-6.2-astra'] });
  const sse = [
    { type: 'response.output_item.added', output_index: 0, item: { id: 'm1', type: 'message', status: 'in_progress' } },
    { type: 'response.output_text.delta', output_index: 0, item_id: 'm1', delta: 'hi' },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'm1', type: 'message', content: [{ type: 'output_text', text: 'hi' }] } },
    { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ].map((d) => `data: ${JSON.stringify(d)}\n\n`).join('');
  script = [{ raw: sse, persist: true }];
  const chunks = await collectStream(adapter.stream({ model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'hi' }] }));
  const finish = chunks.find((c) => c.type === 'finish');
  assert.equal(finish.reason.kind, 'stop');
});

test('a Responses reasoning item is preserved verbatim for replay', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'responses-first', customModels: ['gpt-6.2-astra'] });

  const reasoningItem = { id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'enc-abc', status: 'completed' };
  const sse = [
    { type: 'response.output_item.added', output_index: 0, item: { ...reasoningItem, encrypted_content: null, status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 0, item: reasoningItem },
    { type: 'response.output_item.added', output_index: 1, item: { id: 'fc_1', type: 'function_call', arguments: '', call_id: 'call_1', name: 'ping' } },
    { type: 'response.function_call_arguments.done', output_index: 1, item_id: 'fc_1', arguments: '{}' },
    { type: 'response.output_item.done', output_index: 1, item: { id: 'fc_1', type: 'function_call', arguments: '{}', call_id: 'call_1', name: 'ping' } },
    { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 } } },
  ].map((d) => `data: ${JSON.stringify(d)}\n\n`).join('');

  script = [{ raw: sse, persist: true }];
  const first = await collectStream(adapter.stream({ model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'hi' }] }));
  const finish = first.find((c) => c.type === 'finish');
  const reasoningSlot = finish.replayState.blocks.find((b) => b.type === 'reasoning');
  assert.equal(reasoningSlot.signature, 'enc-abc', 'the encrypted reasoning content survives as the signature');
  assert.deepEqual(reasoningSlot.item, reasoningItem, 'and the whole item is kept for a byte-identical replay');

  // Now replay that assistant message and confirm the item goes back on the wire.
  await collectStream(adapter.stream({
    model: 'gpt-6.2-astra',
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'call_1', name: 'ping', arguments: '{}' }],
        source: { kind: 'model', provider: 'agentrouter', model: 'gpt-6.2-astra', replayState: finish.replayState },
      },
    ],
  }));
  const body = JSON.parse(seen.at(-1).body);
  const replayed = body.input.find((i) => i.type === 'reasoning');
  assert.deepEqual(replayed, reasoningItem, 'the reasoning item is echoed back into input');
});

test('a Responses output cap maps to max-tokens and an incomplete status', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'responses-first', customModels: ['gpt-6.2-astra'] });
  const sse = [
    { type: 'response.output_item.added', output_index: 0, item: { id: 'm1', type: 'message', status: 'in_progress' } },
    { type: 'response.output_text.delta', output_index: 0, item_id: 'm1', delta: 'partial' },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'm1', type: 'message', content: [{ type: 'output_text', text: 'partial' }] } },
    { type: 'response.incomplete', response: { status: 'incomplete', usage: { input_tokens: 3, output_tokens: 9, total_tokens: 12 } } },
  ].map((d) => `data: ${JSON.stringify(d)}\n\n`).join('');
  script = [{ raw: sse, persist: true }];
  const chunks = await collectStream(adapter.stream({ model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'hi' }] }));
  const finish = chunks.find((c) => c.type === 'finish');
  assert.equal(finish.reason.kind, 'max-tokens', 'an incomplete response is a length stop, not a silent truncation');
});

test('a Responses terminal failure becomes an error finish, not a dropped stream', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'responses-first', customModels: ['gpt-6.2-astra'] });
  const sse = `data: ${JSON.stringify({
    type: 'response.failed',
    response: { status: 'failed', error: { code: 'server_error', message: 'upstream died' } },
  })}\n\n`;
  script = [{ raw: sse, persist: true }];
  const chunks = await collectStream(adapter.stream({ model: 'gpt-6.2-astra', messages: [{ role: 'user', content: 'hi' }] }));
  const finish = chunks.find((c) => c.type === 'finish');
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.message, 'upstream died');
});

// ---------------------------------------------------------------------------
// Silent retry
// ---------------------------------------------------------------------------

const DIALECT = 'The content[].thinking in the thinking mode must be passed back to the API.';

test('silent retry is off when the config says so', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { silentRetry: false });
  script = [{ status: 400, message: DIALECT }];
  await assert.rejects(
    async () => {
      await collectStream(adapter.stream({ model: 'deepseek-v4-flash', messages: [] }));
    },
    (err) => {
      assert.equal(err.failure?.status, 400);
      return true;
    },
  );
  assert.equal(seen.length, 1, 'nothing may be re-sent while the switch is off');
});

test('a channel-dialect 400 is re-sent until a channel accepts it', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { silentRetry: true, silentRetryAttempts: 3 });
  script = [{ status: 400, message: DIALECT }];
  await collectStream(adapter.stream({ model: 'deepseek-v4-flash', messages: [] }));
  assert.equal(seen.length, 2);
  assert.equal(seen[0].body, seen[1].body, 'every attempt must put identical bytes on the wire');
});

test('a genuine 400 is surfaced without being re-sent', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { silentRetry: true, silentRetryAttempts: 3 });
  script = [{ status: 400, message: 'unknown model: no-such-model' }];
  await assert.rejects(
    async () => {
      await collectStream(adapter.stream({ model: 'no-such-model', messages: [] }));
    },
    (err) => {
      assert.equal(err.failure?.status, 400);
      assert.match(err.message, /unknown model/);
      return true;
    },
  );
  assert.equal(seen.length, 1);
});

test('a 5xx is re-sent and the attempt count bounds the total', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { silentRetry: true, silentRetryAttempts: 4 });
  script = [{ status: 503, message: 'unavailable', persist: true }];
  await assert.rejects(
    async () => {
      await collectStream(adapter.stream({ model: 'deepseek-v4-flash', messages: [] }));
    },
    (err) => {
      assert.equal(err.failure?.status, 503);
      return true;
    },
  );
  assert.equal(seen.length, 4, 'the ceiling is a total attempt count, the first included');
});

// ---------------------------------------------------------------------------
// Stream chunk decoding
// ---------------------------------------------------------------------------

test('the adapter decodes OpenAI SSE stream chunks (text, reasoning, tool_calls, usage, finish)', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'openai-first' });
  script = [{
    raw: [
      'data: {"choices":[{"delta":{"reasoning_content":"thinking step"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"hello world"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_123","function":{"name":"search","arguments":"{\\"q\\":\\"test\\"}"}}]}}]}\n\n',
      'data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
      'data: {"choices":[{"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join(''),
  }];

  const chunks = await collectStream(adapter.stream({ model: 'gpt-6-astra', messages: [{ role: 'user', content: 'hi' }] }));
  assert.ok(chunks.some(c => c.type === 'reasoning-delta' && c.text === 'thinking step'));
  assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'hello world'));
  assert.ok(chunks.some(c => c.type === 'tool-call-delta' && c.id === 'call_123' && c.name === 'search'));
  assert.ok(chunks.some(c => c.type === 'usage' && c.usage.totalTokens === 15));
  assert.ok(chunks.some(c => c.type === 'finish' && c.reason.kind === 'stop'));
});

test('the adapter decodes Anthropic SSE stream chunks (text, reasoning, tool_calls, usage, finish)', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'anthropic-first' });
  script = [{
    raw: [
      'event: content_block_start\ndata: {"index":0,"content_block":{"type":"thinking"}}\n\n',
      'event: content_block_delta\ndata: {"index":0,"delta":{"type":"thinking_delta","thinking":"anthropic thought"}}\n\n',
      'event: content_block_stop\ndata: {"index":0}\n\n',
      'event: content_block_start\ndata: {"index":1,"content_block":{"type":"text"}}\n\n',
      'event: content_block_delta\ndata: {"index":1,"delta":{"type":"text_delta","text":"anthropic text"}}\n\n',
      'event: content_block_stop\ndata: {"index":1}\n\n',
      'event: content_block_start\ndata: {"index":2,"content_block":{"type":"tool_use","id":"call_anthropic","name":"lookup"}}\n\n',
      'event: content_block_delta\ndata: {"index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"k\\":1}"}}\n\n',
      'event: content_block_stop\ndata: {"index":2}\n\n',
      'event: message_delta\ndata: {"usage":{"input_tokens":20,"output_tokens":8},"delta":{"stop_reason":"tool_use"}}\n\n',
    ].join(''),
  }];

  const chunks = await collectStream(adapter.stream({ model: 'claude-opus-5', messages: [{ role: 'user', content: 'hi' }] }));
  assert.ok(chunks.some(c => c.type === 'reasoning-delta' && c.text === 'anthropic thought'));
  assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'anthropic text'));
  assert.ok(chunks.some(c => c.type === 'tool-call-delta' && c.id === 'call_anthropic' && c.name === 'lookup'));
  assert.ok(chunks.some(c => c.type === 'usage' && c.usage.totalTokens === 28));
  assert.ok(chunks.some(c => c.type === 'finish' && c.reason.kind === 'tool-calls'));
});

// ---------------------------------------------------------------------------
// Transport selection
// ---------------------------------------------------------------------------

test('every opened block is closed with a block-end carrying the assembled content', async () => {
  // Regression: the native adapter originally emitted block-start + deltas but
  // never block-end. BlockAssembler tolerates that at end-of-stream, so nothing
  // visibly broke — but the authoritative assembled block was never delivered.
  // pi-ai's contract is block-start -> *-delta -> block-end.
  useHome();
  const mod = await host();

  // Build the SSE frames with JSON.stringify so the escaping can never drift.
  const oa = (obj) => 'data: ' + JSON.stringify(obj) + '\n\n';
  const an = (event, obj) => 'event: ' + event + '\ndata: ' + JSON.stringify(obj) + '\n\n';

  const check = (chunks) => {
    const starts = chunks.filter(c => c.type === 'block-start');
    const ends = chunks.filter(c => c.type === 'block-end');
    assert.ok(starts.length > 0, 'the stream must open at least one block');
    assert.equal(ends.length, starts.length, 'every opened block must be closed');
    for (const st of starts) {
      const en = ends.find(x => x.index === st.index);
      assert.ok(en, `block ${st.index} (${st.blockType}) was never closed`);
      assert.equal(en.block.type, st.blockType, 'a block-end must match its block-start type');
    }
    const order = ends.map(x => x.index);
    assert.deepEqual(order, [...order].sort((a, b) => a - b), 'block-ends must follow block order');
  };

  // --- OpenAI ---
  script = [{ raw: [
    oa({ choices: [{ delta: { reasoning_content: 'think' } }] }),
    oa({ choices: [{ delta: { content: 'hello ' } }] }),
    oa({ choices: [{ delta: { content: 'world' } }] }),
    oa({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'f', arguments: '{"a":' } }] } }] }),
    oa({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }] }),
    oa({ choices: [{ finish_reason: 'tool_calls' }] }),
    oa('[DONE]'),
  ].join('') }];
  const openai = await collectStream(createAdapter(mod, { protocolPreference: 'openai-first' }).stream({ model: 'gpt-6-astra', messages: [{ role: 'user', content: 'hi' }] }));
  check(openai);
  assert.equal(openai.find(c => c.type === 'block-end' && c.block.type === 'text').block.text, 'hello world',
    'the text block-end must carry the concatenated text');
  assert.equal(openai.find(c => c.type === 'block-end' && c.block.type === 'reasoning').block.text, 'think');
  const cb = openai.find(c => c.type === 'block-end' && c.block.type === 'tool-call');
  assert.equal(cb.block.id, 'call_1');
  assert.equal(cb.block.name, 'f');
  assert.equal(cb.block.arguments, '{"a":1}', 'arguments split across deltas must be reassembled');

  // --- Anthropic: content_block_stop is the authoritative close ---
  script = [{ raw: [
    an('content_block_start', { index: 0, content_block: { type: 'thinking' } }),
    an('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'deep' } }),
    an('content_block_stop', { index: 0 }),
    an('content_block_start', { index: 1, content_block: { type: 'text' } }),
    an('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'ok' } }),
    an('content_block_stop', { index: 1 }),
    an('content_block_start', { index: 2, content_block: { type: 'tool_use', id: 'tool_9', name: 'g' } }),
    an('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: '{"b":2}' } }),
    an('content_block_stop', { index: 2 }),
    an('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 3, output_tokens: 4 } }),
  ].join('') }];
  const anthropic = await collectStream(createAdapter(mod, { protocolPreference: 'anthropic-first' }).stream({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }] }));
  check(anthropic);
  assert.equal(anthropic.find(c => c.type === 'block-end' && c.block.type === 'reasoning').block.text, 'deep');
  assert.equal(anthropic.find(c => c.type === 'block-end' && c.block.type === 'text').block.text, 'ok');
  const at = anthropic.find(c => c.type === 'block-end' && c.block.type === 'tool-call');
  assert.equal(at.block.id, 'tool_9');
  assert.equal(at.block.name, 'g');
  assert.equal(at.block.arguments, '{"b":2}');
  assert.ok(anthropic.some(c => c.type === 'finish' && c.reason.kind === 'tool-calls'));
});

test('aborting the signal terminates stream with finish aborted and stops consuming', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'openai-first' });
  const controller = new AbortController();

  script = [{ raw: 'data: {"choices":[{"delta":{"content":"start"}}]}\n\n' }];

  // Abort immediately
  controller.abort();
  const chunks = await collectStream(adapter.stream({
    model: 'gpt-6-astra',
    messages: [{ role: 'user', content: 'hi' }],
    signal: controller.signal,
  }));
  assert.ok(chunks.some(c => c.type === 'finish' && c.reason.kind === 'aborted'));
});

test('Anthropic stream captures signature_delta and exports it via replayState on finish', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'anthropic-first' });

  script = [{ raw: [
    'event: content_block_start\ndata: {"index":0,"content_block":{"type":"thinking"}}\n\n',
    'event: content_block_delta\ndata: {"index":0,"delta":{"type":"thinking_delta","thinking":"thinking deep"}}\n\n',
    'event: content_block_delta\ndata: {"index":0,"delta":{"type":"signature_delta","signature":"real_sig_12345"}}\n\n',
    'event: content_block_stop\ndata: {"index":0}\n\n',
    'event: content_block_start\ndata: {"index":1,"content_block":{"type":"text"}}\n\n',
    'event: content_block_delta\ndata: {"index":1,"delta":{"type":"text_delta","text":"done"}}\n\n',
    'event: content_block_stop\ndata: {"index":1}\n\n',
    'event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":10,"output_tokens":10}}\n\n',
  ].join('') }];

  const chunks = await collectStream(adapter.stream({ model: 'deepseek-v4-flash', messages: [{ role: 'user', content: 'hi' }] }));
  const finish = chunks.find(c => c.type === 'finish');
  assert.ok(finish?.replayState);
  assert.equal(finish.replayState.response.stop_reason, 'end_turn');
  const thinkingBlock = finish.replayState.blocks.find(b => b.type === 'thinking');
  assert.equal(thinkingBlock.signature, 'real_sig_12345');
});

test('replaying an assistant message uses real captured signature, and safely degrades to text without fake signature', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'anthropic-first' });

  // 1. With captured signature in replayState -> outputs thinking block with real signature
  await collectStream(adapter.stream({
    model: 'deepseek-v4-flash',
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [{ type: 'reasoning', text: 'my reasoning' }, { type: 'text', text: 'answer' }],
        source: {
          kind: 'model',
          provider: 'agentrouter',
          model: 'deepseek-v4-flash',
          replayState: {
            response: { stop_reason: 'end_turn' },
            blocks: [{ type: 'thinking', signature: 'real_sig_12345' }, { type: 'text' }],
          },
        },
      },
      { role: 'user', content: 'next' },
    ],
  }));

  const upstream1 = JSON.parse(seen.at(-1).body);
  const assistantMsg1 = upstream1.messages.find(m => m.role === 'assistant');
  const thinkingBlock1 = assistantMsg1.content.find(b => b.type === 'thinking');
  assert.ok(thinkingBlock1);
  assert.equal(thinkingBlock1.signature, 'real_sig_12345');

  // 2. Without captured signature -> safely degrades to text block, NEVER emits literal 'signature'
  await collectStream(adapter.stream({
    model: 'deepseek-v4-flash',
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [{ type: 'reasoning', text: 'unverified reasoning' }, { type: 'text', text: 'answer' }],
      },
      { role: 'user', content: 'next' },
    ],
  }));

  const upstream2 = JSON.parse(seen.at(-1).body);
  const assistantMsg2 = upstream2.messages.find(m => m.role === 'assistant');
  const thinkingBlock2 = assistantMsg2.content.find(b => b.type === 'thinking');
  assert.equal(thinkingBlock2, undefined, 'unverified reasoning must not emit a thinking block with fake signature');
  const textBlocks = assistantMsg2.content.filter(b => b.type === 'text');
  assert.ok(textBlocks.some(b => b.text === 'unverified reasoning'));
});

test('providerRetryPolicy returns maxRetries: 0 to prevent double retry amplification', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod);
  const policy = adapter.providerRetryPolicy(mod.AGENTROUTER_PROVIDER);
  assert.equal(policy.maxRetries, 0, 'harness retries must be disabled to avoid multiplying with adapter internal retries');
});

test('Anthropic thinking budget adapts to reasoningEffort and satisfies budget < max_tokens', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'anthropic-first' });

  // Low effort
  await collectStream(adapter.stream({
    model: 'deepseek-v4-flash',
    reasoningEffort: 'low',
    maxTokens: 4096,
    messages: [{ role: 'user', content: 'hi' }],
  }));
  const bodyLow = JSON.parse(seen.at(-1).body);
  assert.ok(bodyLow.thinking?.budget_tokens);
  assert.ok(bodyLow.thinking.budget_tokens < bodyLow.max_tokens);
  assert.ok(bodyLow.thinking.budget_tokens <= 2048);

  // High effort
  await collectStream(adapter.stream({
    model: 'deepseek-v4-flash',
    reasoningEffort: 'high',
    maxTokens: 32000,
    messages: [{ role: 'user', content: 'hi' }],
  }));
  const bodyHigh = JSON.parse(seen.at(-1).body);
  assert.ok(bodyHigh.thinking?.budget_tokens);
  assert.ok(bodyHigh.thinking.budget_tokens < bodyHigh.max_tokens);
  assert.ok(bodyHigh.thinking.budget_tokens > 2048);
});

test('an unsupported proxy scheme is refused with an actionable message', async () => {
  const mod = await host();
  for (const bad of ['socks5://127.0.0.1:1080', 'socks://127.0.0.1:1080', 'not a url', 'ftp://x']) {
    const verdict = mod.validateProxyUrl(bad);
    assert.equal(verdict.ok, false, `${bad} must be refused`);
    assert.match(verdict.message, /代理地址/);
  }
  for (const good of ['', 'direct', 'http://127.0.0.1:7897', 'https://proxy.example:8443']) {
    assert.equal(mod.validateProxyUrl(good).ok, true, `${good} must be accepted`);
  }
});

test('a SOCKS proxy fails loudly at dispatch time too', async () => {
  const mod = await host();
  assert.throws(
    () => mod.getDispatcherForEndpoint('https://example.com/v1', 'socks5://127.0.0.1:1080', 'none'),
    /SOCKS/,
  );
});

test('the domestic origin bypasses the proxy in auto mode only', async () => {
  const mod = await host();
  assert.equal(mod.shouldBypassProxy('https://ps.air-outer.com/v1', 'auto'), true);
  assert.equal(mod.shouldBypassProxy('https://agentrouter.org/v1', 'auto'), false);
  assert.equal(mod.shouldBypassProxy('https://ps.air-outer.com/v1', 'none'), false);
  assert.equal(mod.shouldBypassProxy('https://agentrouter.org/v1', 'always'), true);
});

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

test('volatile config cells are unwrapped on read', async () => {
  useHome({});
  const mod = await host();
  const cell = (value) => ({ get: () => value, [Symbol.for('cosmokit.volatile.write')]: () => {} });
  const resolved = mod.resolveConfig({
    proxyUrl: cell('http://127.0.0.1:1080'),
    endpoint: cell('https://example.com/v1'),
    customModels: cell(['m1']),
    silentRetry: cell(false),
    silentRetryAttempts: cell(7),
    protocolPreference: cell('openai-first'),
  });
  assert.equal(resolved.proxyUrl, 'http://127.0.0.1:1080');
  assert.equal(resolved.endpoint, 'https://example.com/v1');
  assert.deepEqual(resolved.customModels, ['m1']);
  assert.equal(resolved.silentRetry, false);
  assert.equal(resolved.silentRetryAttempts, 7);
  assert.equal(resolved.protocolPreference, 'openai-first');
});

test('the state file can never shadow the settings section', async () => {
  // This is the regression that produced a page showing one endpoint while the
  // plugin used another: the section said X, config.json said Y, and both were
  // read. The section wins by construction now — the state file is not read for
  // any section-owned field at all.
  useHome({
    proxyUrl: 'http://127.0.0.1:9999',
    endpoint: 'https://stale.example.com/v1',
    customModels: ['stale-model'],
    silentRetry: false,
    directEndpoints: 'none',
  });
  const mod = await host();
  const cfg = resolveRuntime(mod, { customModels: ['fresh-model'], silentRetry: true });
  assert.equal(cfg.endpoint, `http://127.0.0.1:${stubPort}/v1`, 'the section endpoint must win');
  assert.equal(cfg.proxyUrl, 'direct', 'the section proxy must win');
  assert.deepEqual(cfg.customModels, ['fresh-model'], 'the section catalog must win');
  assert.equal(cfg.silentRetry, true, 'the section retry switch must win');
  assert.equal(cfg.directEndpoints, 'always', 'the section transport must win');
});

test('the retry attempt count is clamped into the supported range', async () => {
  const mod = await host();
  for (const [input, expected] of [[0, 1], [99, 10], [3.4, 3]]) {
    useHome();
    assert.equal(resolveRuntime(mod, { silentRetryAttempts: input }).silentRetryAttempts, expected);
  }
});

test('the legacy plaintext key is only dropped once the credential store holds one', async () => {
  useHome({ apiKey: 'legacy-key', endpoint: 'http://127.0.0.1:1/v1' });
  const mod = await host();
  assert.equal(mod.hasLegacyApiKey(), true);
  assert.equal(mod.dropLegacyApiKeyIfSuperseded(false), '');
  assert.equal(mod.hasLegacyApiKey(), true, 'nothing may be deleted while no replacement exists');
  assert.equal(mod.dropLegacyApiKeyIfSuperseded(true), 'legacy-key');
  assert.equal(mod.hasLegacyApiKey(), false);
});

test('saveConfig never persists a key into the JSON state file', async () => {
  useHome({});
  const mod = await host();
  mod.saveConfig({ apiKey: 'should-not-be-written', proxyUrl: 'http://127.0.0.1:7897' });
  assert.equal(readConfig().apiKey, undefined);
  assert.equal(readConfig().proxyUrl, 'http://127.0.0.1:7897');
});

// ---------------------------------------------------------------------------
// Model catalog
// ---------------------------------------------------------------------------

test('the seed catalog lists the models the relay actually served', async () => {
  const mod = await host();
  // Verified against https://ps.air-outer.com/v1/models on 2026-11-28.
  assert.deepEqual(
    mod.AGENTROUTER_DEFAULT_MODELS.slice(0, 2).map((m) => m.id),
    ['gpt-6.2-astra', 'gpt-6.2-sol'],
    'the live models come first, so a fresh install without a key offers them',
  );
  assert.deepEqual(
    mod.AGENTROUTER_DEFAULT_MODELS.filter((m) => m.supportsImages).map((m) => m.id),
    [],
    'image input is unverified upstream, so nothing may claim it',
  );
  for (const id of ['gpt-6.2-astra', 'gpt-6.2-sol']) {
    const model = mod.AGENTROUTER_DEFAULT_MODELS.find((m) => m.id === id);
    assert.deepEqual(
      model.protocols,
      ['responses'],
      `${id} rejects /v1/chat/completions with 400 and /v1/messages with 404, so Responses is its only protocol`,
    );
  }
});

test('an unknown custom model falls back to conservative traits', async () => {
  const mod = await host();
  const [unknown] = mod.resolveActiveModels(['totally-new-model']);
  assert.equal(unknown.supportsImages, false);
  assert.equal(unknown.maxTokens, 16384);
  assert.deepEqual(unknown.protocols, ['responses', 'openai'], 'new relay models are Responses-first');
});

test('the catalog sync caches the relay answer without touching the section', async () => {
  useHome();
  const mod = await host();
  const cfg = section(mod, { customModels: [] });
  const ids = await mod.syncModelCatalog(cfg, {});
  assert.deepEqual(ids, ['claude-opus-4-8', 'claude-opus-5', 'deepseek-v4-flash', 'gpt-6-astra']);
  assert.deepEqual(readConfig().relayModels, ids, 'the answer is a cache in the state file');
  assert.equal(readConfig().customModels, undefined, 'and never a second source of the section list');

  const before = readFileSync(configPath(), 'utf8');
  await mod.syncModelCatalog(section(mod, { customModels: [] }), {});
  assert.equal(readFileSync(configPath(), 'utf8'), before, 'an unchanged catalog must not rewrite the file');
});

test('an explicit model list outranks the cached catalog', async () => {
  useHome({ relayModels: ['claude-opus-5', 'gpt-6-astra'] });
  const mod = await host();
  assert.deepEqual(
    mod.effectiveModelIds(mod.resolveConfig(baseSection({ customModels: ['deepseek-v4-flash'] }))),
    ['deepseek-v4-flash'],
    'what the user typed wins',
  );
  assert.deepEqual(
    mod.effectiveModelIds(mod.resolveConfig(baseSection({ customModels: [] }))),
    ['claude-opus-5', 'gpt-6-astra'],
    'an empty section list falls back to the cache',
  );
  assert.equal(
    mod.effectiveModelIds(mod.resolveConfig(baseSection({ customModels: [] })))?.length,
    2,
  );
});

// ---------------------------------------------------------------------------
// Protocol resolution
// ---------------------------------------------------------------------------

test('the active-model view reflects a per-model protocol override', async () => {
  // The card and the adapter both derive the active protocol from the same
  // catalog helpers via describeActiveModels(), so this is the single place the
  // P0-2 regression ("card shows auto while the adapter uses openai") can hide.
  useHome();
  const mod = await host();

  const overridden = mod.describeActiveModels(mod.resolveConfig(baseSection({
    customModels: ['deepseek-v4-flash'],
    modelProtocols: { 'deepseek-v4-flash': 'openai' },
  })));
  assert.equal(overridden.length, 1);
  assert.equal(overridden[0].active, 'openai', 'a per-model override must be visible everywhere');

  const auto = mod.describeActiveModels(mod.resolveConfig(baseSection({ customModels: ['deepseek-v4-flash'] })));
  assert.equal(auto[0].active, 'responses', 'without an override a multi-protocol model follows responses-first');
});

test('the preference only decides among protocols the model supports', async () => {
  const mod = await host();
  const flash = mod.AGENTROUTER_DEFAULT_MODELS.find((m) => m.id === 'deepseek-v4-flash');
  const astra = mod.AGENTROUTER_DEFAULT_MODELS.find((m) => m.id === 'gpt-6.2-astra');
  assert.equal(mod.resolveModelProtocol(flash, 'anthropic-first'), 'anthropic');
  assert.equal(mod.resolveModelProtocol(flash, 'openai-first'), 'openai');
  assert.equal(mod.resolveModelProtocol(flash, 'responses-first'), 'responses');
  assert.equal(
    mod.resolveModelProtocol(astra, 'anthropic-first'),
    'responses',
    'a Responses-only model cannot be talked into Anthropic',
  );
  assert.equal(
    mod.resolveModelProtocol(astra, 'openai-first'),
    'responses',
    'nor into chat/completions',
  );
});

// ---------------------------------------------------------------------------
// Adapter contract & dynamic config
// ---------------------------------------------------------------------------

test('the native adapter implements the LlmAdapter contract and reflects live config dynamically', async () => {
  useHome();
  const mod = await host();
  const live = baseSection();
  const adapter = new mod.AgentRouterLlmAdapter({
    ...SHARED,
    resolveConfig: () => mod.resolveConfig(live),
  });

  // 1. Provider info
  const info = adapter.providerInfo(mod.AGENTROUTER_PROVIDER);
  assert.equal(info.id, mod.AGENTROUTER_PROVIDER);
  assert.equal(info.name, 'AgentRouter');

  // 2. Dynamic listModels reflecting live configuration
  const initialModels = await adapter.listModels(mod.AGENTROUTER_PROVIDER);
  assert.deepEqual(initialModels.map((m) => m.id), ['deepseek-v4-flash']);

  live.customModels = ['gpt-6-astra', 'claude-opus-5'];
  const updatedModels = await adapter.listModels(mod.AGENTROUTER_PROVIDER);
  assert.deepEqual(updatedModels.map((m) => m.id), ['gpt-6-astra', 'claude-opus-5']);

  // 3. resolveModel exposes context windows, max tokens, reasoning
  const resolved = await adapter.resolveModel(mod.AGENTROUTER_PROVIDER, 'claude-opus-5');
  assert.equal(resolved.id, 'claude-opus-5');
  assert.equal(resolved.context?.contextWindow, 1000000);
  assert.equal(resolved.defaultMaxTokens, 128000);

  // 4. prepareCall returns callable stream
  const prep = await adapter.prepareCall(mod.AGENTROUTER_PROVIDER, 'claude-opus-5');
  assert.equal(prep.model.id, 'claude-opus-5');
  assert.equal(typeof prep.stream, 'function');
});

// ---------------------------------------------------------------------------
// Settings surface
// ---------------------------------------------------------------------------

test('the Config schema publishes a form and validates its fields', async () => {
  const mod = await host();
  const schema = mod.Config;
  assert.equal(schema.type, 'object');

  const parsed = schema({});
  const volatile = Symbol.for('cosmokit.volatile.write');
  const cellNames = Object.entries(parsed)
    .filter(([, value]) => typeof value === 'object' && value !== null && volatile in value)
    .map(([name]) => name);
  assert.ok(cellNames.includes('proxy'), 'the proxy is a live field');
  assert.ok(cellNames.includes('customModels'), 'the catalog is a live field');
  assert.ok(cellNames.includes('userAgent'), 'the UA must be volatile: it is an editable card field, and the settings writer rejects non-volatile writes');
  assert.equal(schema.dict.apiKeyEnv.meta.role, 'credential-ref');
  assert.equal(schema.dict.apiKey, undefined, 'the key is not a settings field at all');

  assert.throws(() => schema({ silentRetryAttempts: 99 }), /<= 10/);
  assert.throws(() => schema({ directEndpoints: 'sometimes' }), /expected/);
});

test('every field the card lets you edit is volatile (or the atomic save is rejected)', async () => {
  // dsh-settings' write path throws "Config field ... is not volatile" for any
  // non-volatile path, and a save is atomic — one non-volatile field in the form
  // breaks saving for every field staged alongside it. These are exactly the
  // fields the native card exposes as editable controls (apiKey is not a schema
  // field; it is written through the credential domain).
  const mod = await host();
  const parsed = mod.Config({});
  const volatile = Symbol.for('cosmokit.volatile.write');
  const isCell = (value) => typeof value === 'object' && value !== null && volatile in value;
  const EDITABLE = [
    'apiKeyEnv', 'proxy', 'endpoint', 'userAgent', 'customModels',
    'directEndpoints', 'protocolPreference', 'autoRefreshModels',
    'silentRetry', 'silentRetryAttempts', 'quotaHint',
  ];
  for (const field of EDITABLE) {
    assert.ok(isCell(parsed[field]), `${field} must be volatile to be saveable from the card`);
  }
});

test('a known-bad legacy endpoint host is corrected, not used', async () => {
  useHome();
  const mod = await host();
  const cfg = mod.resolveConfig({ endpoint: 'https://co.agentrouter.org/v1' });
  assert.equal(cfg.endpoint, 'https://ps.air-outer.com/v1', 'the unusable host must not survive resolution');
  assert.equal(cfg.correctedEndpoint, 'https://co.agentrouter.org/v1', 'and the correction must be reported');
});

test('a healthy endpoint is left exactly as configured', async () => {
  useHome();
  const mod = await host();
  assert.equal(mod.resolveConfig({ endpoint: 'https://ps.air-outer.com/v1' }).correctedEndpoint, undefined);
  const cfg = mod.resolveConfig({ endpoint: 'https://example.com/v1' });
  assert.equal(cfg.endpoint, 'https://example.com/v1');
  assert.equal(cfg.correctedEndpoint, undefined, 'only known-bad hosts are touched');
});

test('the only HTTP route is the parameter-free connectivity probe', async () => {
  useHome();
  const mod = await host();
  const routes = new Map();
  const effects = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d); return d; },
    on: () => () => {},
    inject(names, cb) {
      if (names.includes('webServer')) {
        cb({ get: () => ({ register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path); } }) });
      }
      return () => {};
    },
    llm: { registerAdapter: () => (() => {}) },
    get: () => undefined,
  };
  try {
    await mod.apply(ctx, runtimeSection({ autoRefreshModels: false }));
    assert.deepEqual(
      [...routes.keys()].sort(),
      ['/plugins/agentrouter/console', '/plugins/agentrouter/models', '/plugins/agentrouter/test'],
      'every diagnostic route is parameter-free',
    );

    const route = routes.get('/plugins/agentrouter/test');
    const call = (method) => new Promise((resolve) => {
      const res = { status: 0, body: '', writeHead(s) { this.status = s; }, end(c) { this.body = c ?? ''; resolve(this); } };
      route.handler({ method }, res);
    });
    assert.equal((await call('GET')).status, 405);
    const ok = await call('POST');
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).ok, true);
    assert.ok(!ok.body.includes('test-key'), 'the probe must not echo the key');

    // The console route must refuse GET and must not need any request body.
    const consoleRoute = routes.get('/plugins/agentrouter/console');
    const consoleCall = (method) => new Promise((resolve) => {
      const res = { status: 0, body: '', writeHead(s) { this.status = s; }, end(c) { this.body = c ?? ''; resolve(this); } };
      consoleRoute.handler({ method }, res);
    });
    assert.equal((await consoleCall('GET')).status, 405);
    const snap = await consoleCall('POST');
    assert.equal(snap.status, 200);
    const parsed = JSON.parse(snap.body);
    assert.equal(parsed.ok, false, 'without a system token there is nothing to read');
    assert.equal(parsed.needsCredential, true);
    assert.ok(!snap.body.includes('test-key'), 'the console route must not echo any credential');
  } finally {
    for (const dispose of effects) { try { dispose(); } catch { /* ignore */ } }
  }
});

// ---------------------------------------------------------------------------
// Console client
// ---------------------------------------------------------------------------

test('the console client refuses to send anything without a system token', async () => {
  const mod = await host();
  const snap = await mod.fetchConsoleSnapshot({
    endpoint: 'https://relay.invalid/v1',
    credentials: { accountToken: '' },
    userAgent: 'pi (test)',
  });
  assert.equal(snap.ok, false);
  assert.equal(snap.needsCredential, true);
  assert.equal(snap.latencyMs, 0, 'no network attempt is made');
  assert.match(snap.errors.credential, /系统令牌/);
});

test('check-in status is decided in Beijing time from today\u2019s log only', async () => {
  const mod = await host();
  // 2026-11-29 00:30 Beijing == 2026-11-28 16:30 UTC: a host in UTC must still
  // report the 29th, because the relay resets at Beijing midnight.
  const now = new Date('2026-11-28T16:30:00Z');
  assert.equal(mod.shanghaiDate(now), '2026-11-29');

  const todayNoonBeijing = Math.floor(Date.parse('2026-11-29T12:00:00+08:00') / 1000);
  const yesterdayNoonBeijing = Math.floor(Date.parse('2026-11-28T12:00:00+08:00') / 1000);

  const claimed = mod.projectCheckin([
    { createdAt: todayNoonBeijing, type: 4, content: '每日签到成功，增加额度 ＄25.000000 额度' },
  ], now);
  assert.equal(claimed.checkedIn, true);
  assert.equal(claimed.date, '2026-11-29');
  assert.equal(claimed.rewardText, '25.000000');

  // Yesterday's reward must not satisfy today.
  const stale = mod.projectCheckin([
    { createdAt: yesterdayNoonBeijing, type: 4, content: '每日签到成功，增加额度 ＄25.000000 额度' },
  ], now);
  assert.equal(stale.checkedIn, false, 'the daily bonus is per Beijing day');
  assert.equal(stale.known, true);

  // A non-check-in row today is not evidence of a claim.
  const unrelated = mod.projectCheckin([
    { createdAt: todayNoonBeijing, type: 0, content: 'model call', modelName: 'gpt-6.2-sol' },
  ], now);
  assert.equal(unrelated.checkedIn, false);
});

test('the console client falls over to the proxied origin only for transport or WAF failures', async () => {
  useHome();
  const mod = await host();
  // Point both origins at closed ports: the client must report which endpoint
  // failed instead of throwing, and must not treat "unreachable" as "no data".
  const snap = await mod.fetchConsoleSnapshot({
    endpoint: 'http://127.0.0.1:1/v1',
    dashboardBaseUrl: 'http://127.0.0.1:2',
    proxyUrl: 'direct',
    directEndpoints: 'always',
    credentials: { accountToken: 'token' },
    userAgent: 'pi (test)',
    timeoutMs: 4000,
  });
  assert.equal(snap.ok, false);
  assert.ok(snap.errors['status@http://127.0.0.1:1'], 'the first origin failure is recorded');
  assert.ok(snap.errors['status@http://127.0.0.1:2'], 'the failover origin failure is recorded too');
});


// ---------------------------------------------------------------------------
// Model picker
// ---------------------------------------------------------------------------

test('the picker unions the served catalog with the user selection', async () => {
  const mod = await host();
  const rows = mod.buildModelRows(
    ['gpt-6.2-sol'],
    ['gpt-6.2-astra', 'gpt-6.2-sol'],
    mod.AGENTROUTER_DEFAULT_MODELS,
  );
  assert.deepEqual(rows.map((r) => r.id), ['gpt-6.2-astra', 'gpt-6.2-sol'], 'served order wins');
  assert.equal(rows.find((r) => r.id === 'gpt-6.2-sol').checked, true);
  assert.equal(rows.find((r) => r.id === 'gpt-6.2-astra').checked, false);
  assert.ok(rows.every((r) => r.available), 'both are served');

  // A selected id the relay no longer serves must stay visible and checked, so
  // a temporarily missing model is never silently dropped from the selection.
  const stale = mod.buildModelRows(['gpt-5.6-sol'], ['gpt-6.2-astra'], mod.AGENTROUTER_DEFAULT_MODELS);
  const row = stale.find((r) => r.id === 'gpt-5.6-sol');
  assert.ok(row, 'a retired but selected model is still listed');
  assert.equal(row.checked, true);
  assert.equal(row.available, false, 'and flagged as not served');
});

test('toggling a model edits exactly one entry and keeps order', async () => {
  const mod = await host();
  assert.deepEqual(mod.toggleModel(['a', 'b'], 'c', true), ['a', 'b', 'c'], 'ticks append');
  assert.deepEqual(mod.toggleModel(['a', 'b'], 'a', false), ['b'], 'unticks remove');
  assert.deepEqual(mod.toggleModel(['a'], 'A', false), [], 'case-insensitive removal');
  assert.deepEqual(mod.toggleModel([], 'x', true), ['x']);
  assert.deepEqual(mod.toggleModel(['a'], 'a', true), ['a'], 'ticking twice is idempotent');
});

// ---------------------------------------------------------------------------
// Silent-empty upstream defense
//
// The real-world failure (2026-11-29, this machine's own session): a 299-tool /
// 345 KB Responses request got HTTP 200 and then NOTHING — no output item, no
// delta, no terminal event. The relay accepted the payload and the model never
// ran; the user saw a turn with no reply at all. Measured boundary: 220 tools /
// 263 KB answers normally, 224 / 268 KB hangs. The adapter therefore keeps the
// tools segment inside a byte budget and degrades to a tool-less retry when a
// Responses stream still comes back empty.
// ---------------------------------------------------------------------------

test('an oversized tools segment is trimmed to the byte budget', async () => {
  const mod = await host();
  const big = { type: 'object', properties: { pad: { type: 'string', description: 'x'.repeat(2000) } }, required: [] };
  const tools = Array.from({ length: 200 }, (_, i) => ({
    type: 'function', name: `tool_${i}`, description: `t${i}`, parameters: { ...big },
  }));
  const fitted = mod.fitToolsToBudget(tools, 240 * 1024);
  assert.ok(fitted.bytesBefore > 240 * 1024, 'the input must exceed the budget for this test to mean anything');
  assert.ok(fitted.bytesAfter <= 240 * 1024, 'the fitted segment must fit the budget');
  assert.ok(fitted.dropped.length > 0, 'some tools must have been dropped');
  assert.equal(fitted.tools.length + fitted.dropped.length, tools.length, 'no tool is invented or lost');
  // Original order is preserved among the kept tools.
  const names = fitted.tools.map((t) => t.name);
  const sorted = [...names].sort((x, y) => Number(x.slice(5)) - Number(y.slice(5)));
  assert.deepEqual(names, sorted, 'kept tools stay in declaration order');
});

test('a reasoning-only Responses stream also degrades — encrypted thinking is not an answer', async () => {
  // The 12:51 failure: upstream ran the model, streamed a reasoning item
  // (encrypted_content only, no plaintext summary), completed with no text and
  // no tool calls. The user saw an empty turn. Reasoning blocks must not count
  // as usable output for the relay's own protocol, where reasoning never
  // carries plaintext.
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'responses-first', customModels: ['gpt-6.2-astra'] });
  const sse = [
    { type: 'response.output_item.added', output_index: 0, item: { id: 'rs1', type: 'reasoning', summary: [], encrypted_content: null, status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 0, item: { id: 'rs1', type: 'reasoning', summary: [], encrypted_content: 'gAAAA-enc', status: 'completed' } },
    { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 40, output_tokens: 12, total_tokens: 52 } } },
  ].map((d) => `data: ${JSON.stringify(d)}\n\n`).join('');
  script = [{ raw: sse, persist: true, status: 200, contentType: 'text/event-stream' }];

  const chunks = await collectStream(adapter.stream({
    model: 'gpt-6.2-astra',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'ping', description: 'x', parameters: { type: 'object', properties: {} } }],
  }));

  const dispatches = seen.filter((s) => s.url.endsWith('/responses'));
  assert.ok(dispatches.length >= 2, 'reasoning-only output must trigger the degraded retry');
  const second = JSON.parse(dispatches.at(-1).body);
  assert.equal(second.tools, undefined, 'the retry goes out without tools');
  const finish = chunks.find((c) => c.type === 'finish');
  assert.ok(finish, 'the turn still terminates');
});

test('a Responses stream that returns zero content degrades to a tool-less retry', async () => {
  useHome();
  const mod = await host();
  const adapter = createAdapter(mod, { protocolPreference: 'responses-first', customModels: ['gpt-6.2-astra'] });

  // Upstream answers 200 but streams nothing at all — the exact silent failure.
  // (raw must be truthy to hit the SSE branch of the stub; an empty string would
  // fall into the JSON branch with no status and hang the request.)
  script = [{ raw: '\n', persist: true, status: 200, contentType: 'text/event-stream' }];
  const chunks = await collectStream(adapter.stream({
    model: 'gpt-6.2-astra',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'ping', description: 'x', parameters: { type: 'object', properties: {} } }],
  }));

  // The first dispatch carried tools; the degraded retry must not.
  const dispatches = seen.filter((s) => s.url.endsWith('/responses'));
  assert.ok(dispatches.length >= 2, `the adapter must retry once (saw ${dispatches.length} dispatches)`);
  const first = JSON.parse(dispatches[0].body);
  const second = JSON.parse(dispatches.at(-1).body);
  assert.ok(Array.isArray(first.tools) && first.tools.length === 1, 'the first attempt sends the tools');
  assert.equal(second.tools, undefined, 'the degraded retry goes out without tools');

  // The retry went out without tools; against this stub it is empty again, so
  // the turn ends with a clean stop instead of hanging or throwing — the user
  // gets a defined (if empty) answer and a warning in the host log.
  const finish = chunks.find((c) => c.type === 'finish');
  assert.ok(finish, 'the degraded turn still terminates');
  assert.equal(finish.reason.kind, 'stop');
  assert.ok(!chunks.some((c) => c.type === 'error'), 'no unhandled error is thrown');
});

test('a model tick reaches the form as text, not as an array', async () => {
  // The regression this pins: `props.edit(field, value)` takes a STRING for every
  // control (booleans are passed as 'true'/'false'), and the structured fields —
  // customModels included — convert through their spec.parse. Handing `edit` an
  // array made the tick vanish, so the checkbox looked dead.
  const edits = [];
  const { exports } = await loadClientBundle([
    { ok: true, latencyMs: 0, balance: {} },        // consolePanel: snap  (null slot, no `models`)
    { ok: true, source: "relay", models: ["gpt-6.2-astra", "gpt-6.2-sol"], catalog: [] }, // modelPicker: catalog (null slot, has `models`)
  ]);
  let component;
  const ctx = {
    locale: { bind: () => (key) => key, register() {} },
    effect(fn) { return fn(); },
    remote: { $on: () => () => {}, credentials: { describe: async () => ({ ok: true, value: {} }), set: async () => ({}) } },
    configForms: {
      get: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready', writable: true, value: {} }) }),
      whileServed: (_namespaces, register) => register(),
    },
    slots: { inject: (_slot, register) => register(), register: (_options, c) => { component = c; return () => {}; } },
  };
  exports.apply(ctx);

  const tree = component({
    view: 'full',
    t: (key) => key,
    useAgentRouterCard: (select) => select({
      available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false,
      apiKeyEnv: { text: '', overridden: false, invalid: false },
      accountTokenEnv: { text: '', overridden: false, invalid: false },
      accountUserId: { text: '', overridden: false, invalid: false },
      dashboardBaseUrl: { text: '', overridden: false, invalid: false },
      proxy: { text: '', overridden: false, invalid: false },
      endpoint: { text: '', overridden: false, invalid: false },
      userAgent: { text: '', overridden: false, invalid: false },
      silentRetryAttempts: { text: '', overridden: false, invalid: false },
      quotaHint: { text: '', overridden: false, invalid: false },
      customModelsValue: ['gpt-6.2-astra'],
      apiKey: { text: '', overridden: false, invalid: false },
      accountToken: { text: '', overridden: false, invalid: false },
      apiKeyConfigured: false, apiKeyWritable: true,
      accountTokenConfigured: false, accountTokenWritable: true,
    }),
    edit: (field, value) => edits.push([field, value]),
    resetField() {}, save() {}, discard() {},
  });

  // Find the unticked checkbox (gpt-6.2-sol) and tick it.
  let target;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const c of node) walk(c); return; }
    if (node.type === 'input' && node.props?.type === 'checkbox' && node.props.checked === false) target = node.props;
    for (const c of node.children ?? []) walk(c);
  };
  walk(tree);
  assert.ok(target, 'an unticked row must be present');

  target.onChange({ target: { checked: true } });
  assert.equal(edits.length, 1, 'exactly one edit is staged');
  assert.equal(edits[0][0], 'customModels');
  assert.equal(typeof edits[0][1], 'string', 'edit() takes a string; an array is silently dropped');
  assert.deepEqual(
    edits[0][1].split('\n').filter(Boolean).sort(),
    ['gpt-6.2-astra', 'gpt-6.2-sol'],
    'the ticked model joins the existing selection',
  );
});

// ---------------------------------------------------------------------------
// Client bundle
// ---------------------------------------------------------------------------

/**
 * Load the built browser bundle the way the page's module loader does.
 *
 * The bundle is a lazy-CJS factory: executing it only registers the factory,
 * and `factory(require)` materializes the exports. Standing in for both lets
 * the test drive the real registration path without a browser.
 *
 * @returns the captured registration plus a fake primitives surface that
 *   records the field specs the page hands the shared form model.
 */
async function loadClientBundle(seedState) {
  const captured = { registration: undefined, specs: undefined, secrets: undefined, seedState: seedState ? [...seedState] : [] };
  const primitives = {
    SettingsForm: (props) => ({ kind: 'form', props }),
    SettingsValueField: (props) => ({ kind: 'value', props }),
    SettingsSecretField: (props) => ({ kind: 'secret', props }),
    Switch: (props) => ({ kind: 'switch', props }),
    SegmentedControl: (props) => ({ kind: 'segmented', props }),
    settingsTextField: (field) => ({
      field,
      format: (value) => (typeof value === 'string' ? value : ''),
      parse: (text) => (text.trim() === '' ? { kind: 'clear' } : { kind: 'set', value: text.trim() }),
    }),
    settingsNumberField: (field) => ({
      field,
      format: (value) => (typeof value === 'number' ? String(value) : ''),
      parse: (text) => {
        const trimmed = text.trim();
        if (trimmed === '') return { kind: 'clear' };
        const parsed = Number(trimmed);
        return Number.isFinite(parsed) ? { kind: 'set', value: parsed } : undefined;
      },
    }),
    SettingsFormModel: class {
      constructor(scope, specs, secrets) {
        captured.specs = specs;
        captured.secrets = secrets;
      }
      bind() { return { set() {}, getSnapshot: () => ({}) }; }
      shell() { return { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false }; }
      field() { return { text: '', overridden: false, invalid: false }; }
      actions() { return { edit() {}, resetField() {}, save() {}, discard() {} }; }
      dispose() {}
    },
  };
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    // State is inert here: this harness renders once and never re-renders, which
    // is enough to check what each control was handed. A test that needs the
    // picker's rows seeds them through `captured.seedState`, matched BY INITIAL
    // VALUE (null = catalog/snap slots, false = busy flags) so the order in which
    // the components call useState cannot silently shift the seeds.
    useState: (initial) => {
      const pool = captured.seedState;
      let idx = -1;
      for (let i = 0; i < pool.length; i += 1) {
        const cand = pool[i];
        if (cand === undefined) continue;
        if (initial === null && cand !== null && typeof cand === 'object' && !Array.isArray(cand)) {
          // catalog carries models; the console snapshot does not. Prefer the
          // more specific match so the two null slots cannot swap values.
          if (Object.prototype.hasOwnProperty.call(cand, 'models')) { idx = i; break; }
          if (idx === -1) idx = i;
          continue;
        }
        if (typeof initial === 'boolean' && cand === initial) { idx = i; break; }
        if (initial !== null && typeof initial === 'object' && cand?.__for === initial.__for) { idx = i; break; }
      }
      if (idx === -1) return [initial, () => {}];
      const seeded = pool[idx];
      pool[idx] = undefined;
      return [seeded, () => {}];
    },
    useEffect: () => {},
    useRef: (initial) => ({ current: initial }),
  };
  const previousWindow = globalThis.window;
  globalThis.window = {
    __ModuleLoader__: {
      load: (registration) => { captured.registration = registration; },
    },
  };
  try {
    await import(`../lib/client.js?t=${Date.now()}`);
  } finally {
    globalThis.window = previousWindow;
  }
  const factory = captured.registration.factory;
  const exports = factory((spec) => {
    if (spec === 'react') return react;
    if (spec === '@deepseek-ai/dsh-client-ui-primitives') return primitives;
    throw new Error(`unexpected require("${spec}")`);
  });
  return { exports, captured, primitives };
}

test('the client bundle registers under the package name with package-name deps', async () => {
  const { exports, captured } = await loadClientBundle();
  assert.equal(captured.registration.id, 'dsh-agentrouter-connect');
  assert.equal(exports.name, 'dsh-agentrouter-connect-client');
  for (const service of ['slots', 'locale', 'configForms', 'remote', 'remote.credentials']) {
    assert.ok(exports.inject.includes(service), `the page must inject ${service}`);
  }
});

test('the system token is a second, independent credential channel', async () => {
  const written = [];
  const described = [];
  const { exports } = await loadClientBundle();

  const scopeValue = {
    apiKeyEnv: 'AGENTROUTER_API_KEY',
    accountTokenEnv: 'AGENTROUTER_ACCOUNT_TOKEN',
    accountUserId: '12345',
  };
  const ctx = {
    locale: { bind: () => (key) => key, register() {} },
    effect(fn) { const d = fn(); return d; },
    remote: {
      $on: () => () => {},
      credentials: {
        describe: async (refs) => {
          described.push(refs);
          // 推理密钥有、系统令牌没有 —— 两个状态必须各算各的。
          return { ok: true, value: { AGENTROUTER_API_KEY: { configured: true, writable: true } } };
        },
        set: async (ref, value) => { written.push([ref, value]); return {}; },
      },
    },
    configForms: {
      get: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready', writable: true, value: scopeValue }) }),
      whileServed: (_namespaces, register) => register(),
    },
    slots: { inject: (_slot, register) => register(), register: (options) => options },
  };

  exports.apply(ctx);
  // 让挂起的 readCredential() 完成。
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.ok(described.length > 0, 'the card asks the credential domain about both refs');
  assert.deepEqual(
    described.at(-1),
    ['AGENTROUTER_API_KEY', 'AGENTROUTER_ACCOUNT_TOKEN'],
    'one describe call covers the inference key and the system token',
  );
  assert.equal(written.length, 0, 'reading must never write a credential');

  assert.ok(
    exports.inject.includes('remote.credentials'),
    'the token is written through the credential domain, not the settings document',
  );
});

test('the page mounts only into its own bundle slots, never the Official list', async () => {
  const { exports } = await loadClientBundle();
  const mounts = [];
  const effects = [];
  const ctx = {
    locale: { bind: () => (key) => key, register() {} },
    effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d); return d; },
    remote: { $on: () => () => {}, credentials: { describe: async () => ({ ok: true, value: {} }), set: async () => ({}) } },
    configForms: {
      get: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready', writable: true, value: {} }) }),
      whileServed: (_namespaces, register) => register(),
    },
    slots: {
      inject: (_slot, register) => register(),
      register: (options, component) => { mounts.push({ ...options, component }); return () => {}; },
    },
  };
  exports.apply(ctx);
  const names = mounts.map((m) => m.name).sort();
  assert.deepEqual(names, ['plugins.bundle.config', 'plugins.row.config']);
  // `plugins.item` is a LIST slot: the host renders every entry as a standalone
  // card inside the "Official" group, which would present a third-party plugin as
  // a first-party one. Registering it is the bug this asserts against.
  assert.ok(!names.includes('plugins.item'), 'a third-party plugin must not claim an Official-group card');
  assert.equal(mounts.find((m) => m.name === 'plugins.bundle.config').key, 'dsh-agentrouter-connect');
  assert.equal(mounts.find((m) => m.name === 'plugins.row.config').key, 'dsh-agentrouter-connect#llm-agentrouter');
  for (const dispose of effects) { try { dispose(); } catch { /* ignore */ } }
});

test('field specs unwrap volatile cells before formatting', async () => {
  const { exports, captured } = await loadClientBundle();
  const effects = [];
  const ctx = {
    locale: { bind: () => (key) => key, register() {} },
    effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d); return d; },
    remote: { $on: () => () => {}, credentials: { describe: async () => ({ ok: true, value: {} }), set: async () => ({}) } },
    configForms: {
      get: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready', writable: true, value: {} }) }),
      whileServed: (_namespaces, register) => register(),
    },
    slots: { inject: (_slot, register) => register(), register: () => () => {} },
  };
  exports.apply(ctx);

  // Every namespace field arrives as a cosmokit reference cell.
  const cell = (value) => ({ get: () => value, [Symbol.for('cosmokit.volatile.write')]: () => {} });
  const specOf = (field) => captured.specs.find((spec) => spec.field === field);
  assert.ok(specOf('customModels'), 'the catalog field must be registered');

  assert.equal(
    specOf('customModels').format(cell(['claude-opus-5', 'deepseek-v4-flash'])),
    'claude-opus-5\ndeepseek-v4-flash',
    'a wrapped array must render as lines, not as [object Object]',
  );
  assert.equal(specOf('proxy').format(cell('http://127.0.0.1:7897')), 'http://127.0.0.1:7897');
  assert.equal(specOf('endpoint').format(cell('https://ps.air-outer.com/v1')), 'https://ps.air-outer.com/v1');
  assert.equal(specOf('silentRetryAttempts').format(cell(3)), '3');
  assert.equal(specOf('directEndpoints').format(cell('auto')), 'auto');
  assert.equal(specOf('protocolPreference').format(cell('anthropic-first')), 'anthropic-first');
  assert.equal(specOf('silentRetry').format(cell(false)), 'false');

  // Plain values must keep working.
  assert.equal(specOf('proxy').format('http://127.0.0.1:1080'), 'http://127.0.0.1:1080');

  // Parsing still produces the stored shapes.
  assert.deepEqual(specOf('customModels').parse('a\nb'), { kind: 'set', value: ['a', 'b'] });
  assert.deepEqual(specOf('customModels').parse('   '), { kind: 'clear' });
  assert.deepEqual(specOf('silentRetry').parse('true'), { kind: 'set', value: true });
  assert.deepEqual(specOf('silentRetryAttempts').parse('7'), { kind: 'set', value: 7 });
  assert.equal(specOf('silentRetryAttempts').parse('abc'), undefined, 'a bad draft must block the save');
  assert.equal(captured.secrets[0].field, 'apiKey', 'the key is a write-only control');

  for (const dispose of effects) { try { dispose(); } catch { /* ignore */ } }
});


test('the card renders every control from the projection, never from a field object', async () => {
  // The regression this pins: a raw control consumed `form.field(name)` (an object
  // shaped { text, overridden, invalid }) as its React `value`, so the textarea
  // rendered "[object Object]". `SettingsValueField` takes that object spread, a
  // plain <textarea> must take `.text`.
  const { exports } = await loadClientBundle();
  const effects = [];
  let component;
  const ctx = {
    locale: { bind: () => (key) => key, register() {} },
    effect(fn) { const d = fn(); if (typeof d === 'function') effects.push(d); return d; },
    remote: { $on: () => () => {}, credentials: { describe: async () => ({ ok: true, value: {} }), set: async () => ({}) } },
    configForms: {
      get: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready', writable: true, value: {} }) }),
      whileServed: (_namespaces, register) => register(),
    },
    slots: { inject: (_slot, register) => register(), register: (_options, c) => { component = c; return () => {}; } },
  };
  exports.apply(ctx);
  assert.equal(typeof component, 'function');

  const field = (text) => ({ text, overridden: false, invalid: false });
  const state = {
    available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false,
    apiKeyEnv: field('AGENTROUTER_API_KEY'),
    proxy: field('http://127.0.0.1:7897'),
    endpoint: field('https://ps.air-outer.com/v1'),
    userAgent: field(''),
    silentRetryAttempts: field('3'),
    quotaHint: field('hint'),
    customModelsText: '',
    autoRefreshValue: true,
    silentRetryValue: true,
    directEndpointsValue: 'auto',
    protocolPreferenceValue: 'anthropic-first',
    apiKey: field(''),
    apiKeyConfigured: true,
    apiKeyWritable: true,
    accountToken: field(''),
    accountTokenConfigured: false,
    accountTokenWritable: true,
    accountTokenEnv: field('AGENTROUTER_ACCOUNT_TOKEN'),
    accountUserId: field('12345'),
    dashboardBaseUrl: field('https://agentrouter.org'),
  };

  const tree = component({
    view: 'full',
    t: (key) => key,
    useAgentRouterCard: (select) => select(state),
    edit() {}, resetField() {}, save() {}, discard() {},
  });

  // Walk the returned element tree for every control and check its value type.
  const found = new Map();
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) walk(child); return; }
    if (node.props?.id) found.set(node.props.id, node.props);
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);

  // The model list is now a checkbox picker, not a textarea: every row must be
  // driven from the array projection, and every checkbox's `checked` must be a
  // real boolean (a field object there would silently render as `checked`).
  // The harness cannot re-render, so the picker is seeded with the catalog it
  // would have received from /plugins/agentrouter/models.
  const { exports: seededExports, captured: seededCaptured } = await loadClientBundle([
    { ok: true, latencyMs: 0, balance: {} },        // consolePanel: snap  (null slot, no `models`)
    { ok: true, source: "relay", models: ["gpt-6.2-astra", "gpt-6.2-sol"], catalog: [] }, // modelPicker: catalog (null slot, has `models`)
  ]);
  let seededComponent;
  const seededCtx = {
    locale: { bind: () => (key) => key, register() {} },
    effect(fn) { return fn(); },
    remote: { $on: () => () => {}, credentials: { describe: async () => ({ ok: true, value: {} }), set: async () => ({}) } },
    configForms: {
      get: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ status: 'ready', writable: true, value: {} }) }),
      whileServed: (_namespaces, register) => register(),
    },
    slots: { inject: (_slot, register) => register(), register: (_options, c) => { seededComponent = c; return () => {}; } },
  };
  seededExports.apply(seededCtx);
  const seededTree = seededComponent({
    view: 'full',
    t: (key) => key,
    useAgentRouterCard: (select) => select({ ...state, customModelsValue: ['gpt-6.2-astra'] }),
    edit() {}, resetField() {}, save() {}, discard() {},
  });
  const seededFound = new Map();
  const seededWalk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) seededWalk(child); return; }
    if (node.props?.id) seededFound.set(node.props.id, node.props);
    for (const child of node.children ?? []) seededWalk(child);
  };
  seededWalk(seededTree);

  const modelBoxes = [...seededFound.values()].filter((p) => p.type === 'checkbox');
  assert.ok(modelBoxes.length > 0, 'the model picker must render checkbox rows');
  for (const box of modelBoxes) {
    assert.equal(typeof box.checked, 'boolean', 'a checkbox needs a boolean checked, never a field object');
    assert.ok(!String(box.checked).includes('[object'), 'and never stringify an object into the control');
  }
  assert.equal(
    modelBoxes.filter((b) => b.checked).length,
    1,
    'exactly the selected id is ticked',
  );
  assert.ok(
    !found.has('plugin-config-agentrouter-models'),
    'the free-text model box is gone; the picker replaced it',
  );

  // Two different control contracts live side by side:
  //  - `SettingsValueField` takes the whole field object spread, and reads `.text`;
  //  - a raw <textarea> takes a plain string `value`.
  // The bug was feeding the first shape to the second control.
  const proxy = found.get('plugin-config-agentrouter-proxy');
  assert.ok(proxy, 'the proxy field must be rendered');
  assert.equal(typeof proxy.text, 'string');
  assert.equal(proxy.text, 'http://127.0.0.1:7897');

  const attempts = found.get('plugin-config-agentrouter-silentRetryAttempts');
  assert.equal(typeof attempts.text, 'string');
  assert.equal(attempts.text, '3');

  const secret = found.get('plugin-config-agentrouter-api-key');
  assert.equal(typeof secret.text, 'string');

  // Whatever a control receives must be a primitive, never a field object.
  for (const [id, props] of found) {
    for (const key of ['value', 'text']) {
      if (props[key] === undefined) continue;
      assert.ok(
        ['string', 'number', 'boolean'].includes(typeof props[key]),
        `control ${id} rendered a ${typeof props[key]} ${key}`,
      );
    }
  }

  for (const dispose of effects) { try { dispose(); } catch { /* ignore */ } }
});
