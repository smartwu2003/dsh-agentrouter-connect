import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici';
import { AgentRouterLlmAdapter } from '../lib/index.js';

const endpoint = 'http://agentrouter.test';
const model = 'gpt-6.2-astra';
const options = { model, messages: [{ role: 'user', content: 'hello' }] };
const tool = { name: 'example', description: 'Example tool', parameters: { type: 'object', properties: {} } };
const done = { type: 'response.completed', response: { status: 'completed', output: [] } };
const reasoning = { type: 'reasoning', encrypted_content: 'opaque-test-fixture' };
const message = (text) => ({ type: 'message', content: [{ type: 'output_text', text }] });
const onlyReasoning = [
  { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning' } },
  { type: 'response.output_item.done', output_index: 0, item: reasoning },
  done,
];

function encode(events, suffix = '\n\n') {
  return events.map(event => `data: ${JSON.stringify(event)}`).join('\n\n') + suffix;
}

async function collectStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function setup(t, ...responses) {
  const mock = new MockAgent();
  mock.disableNetConnect();
  const previous = getGlobalDispatcher();
  setGlobalDispatcher(mock);
  t.after(async () => {
    setGlobalDispatcher(previous);
    await mock.close();
  });
  const requests = [];
  for (const response of responses) {
    mock.get(endpoint).intercept({ method: 'POST', path: '/v1/responses' }).reply(200, ({ body }) => {
      requests.push(JSON.parse(body));
      return response;
    }, { headers: { 'content-type': 'text/event-stream' } });
  }
  const adapter = new AgentRouterLlmAdapter({ resolveConfig: () => ({
    endpoint: `${endpoint}/v1`, apiKey: 'test-token', proxyUrl: 'direct',
    protocolPreference: 'responses-first', customModels: [model], silentRetry: false,
  }) });
  return { adapter, requests };
}

test('recovers once from reasoning-only output and keeps fallback text', async (t) => {
  const final = { ...done, response: { status: 'completed', output: [message('连接成功')] } };
  const { adapter, requests } = setup(t, encode(onlyReasoning), encode([final], ''));
  const tools = Array.from({ length: 299 }, (_, i) => ({
    ...tool, name: `example_${i}`, description: 'Tool documentation. '.repeat(65),
  }));
  const chunks = await collectStream(adapter.stream({ ...options, tools }));
  assert.equal(requests.length, 2);
  assert.ok(requests[0].tools.length > 0 && requests[0].tools.length < tools.length);
  assert.equal(requests[1].tools, undefined);
  assert.equal(chunks.some(chunk => chunk.blockType === 'reasoning'), false);
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta')?.text, '连接成功');
  assert.equal(chunks.at(-1).reason.kind, 'stop');
});

test('reports an error after two unusable responses', async (t) => {
  const emptyText = [{ type: 'response.output_item.done', output_index: 0, item: message('  ') }, done];
  const { adapter, requests } = setup(t, encode(emptyText), encode(onlyReasoning));
  const chunks = await collectStream(adapter.stream({ ...options, tools: [tool] }));
  assert.equal(requests.length, 2);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].reason.kind, 'error');
  assert.equal(chunks[0].reason.failure.code, 'INVALID_RESPONSE');
});

test('preserves upstream errors and skips empty-output retries', async (t) => {
  const failure = { type: 'error', code: 'upstream_error', message: 'Upstream failed' };
  const { adapter, requests } = setup(t, encode([failure]));
  const chunks = await collectStream(adapter.stream({ ...options, tools: [tool] }));
  assert.equal(requests.length, 1);
  assert.deepEqual(chunks[0].reason.failure, { code: 'upstream_error', message: 'Upstream failed' });
});

test('recognizes a tool call supplied in the completed output', async (t) => {
  const item = { type: 'function_call', id: 'fc_test', call_id: 'call_test', name: tool.name, arguments: '{}' };
  const final = { ...done, response: { status: 'completed', output: [item] } };
  const { adapter, requests } = setup(t, encode([final]));
  const chunks = await collectStream(adapter.stream({ ...options, tools: [tool] }));
  assert.equal(requests.length, 1);
  assert.equal(chunks.find(chunk => chunk.type === 'block-end').block.arguments, '{}');
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls');
});

test('emits intact UTF-8 text before the upstream response completes', async (t) => {
  const { adapter } = setup(t, '');
  let releaseUpstream;
  const gate = new Promise(resolve => { releaseUpstream = resolve; });
  const delta = Buffer.from(encode([{ type: 'response.output_text.delta', output_index: 0, delta: '你好' }]));
  const split = delta.indexOf(Buffer.from('你')) + 1;
  const readResponses = adapter.streamResponses.bind(adapter);
  adapter.streamResponses = async function* (body, signal) {
    await body.text();
    const response = Readable.from((async function* () {
      yield delta.subarray(0, split);
      yield delta.subarray(split);
      await gate;
      yield Buffer.from(encode([done]));
    })());
    yield* readResponses(response, signal);
  };

  const pending = adapter.stream(options)[Symbol.asyncIterator]();
  let timer;
  try {
    const firstText = (async () => {
      assert.equal((await pending.next()).value.type, 'block-start');
      return (await pending.next()).value;
    })();
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Text arrived only after completion')), 1000);
    });
    assert.equal((await Promise.race([firstText, deadline])).text, '你好');
  } finally {
    clearTimeout(timer);
    releaseUpstream();
    for await (const chunk of pending) {
      if (chunk.type === 'finish') assert.equal(chunk.reason.kind, 'stop');
    }
  }
});
