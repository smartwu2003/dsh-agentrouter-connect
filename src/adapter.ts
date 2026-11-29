/**
 * Native AgentRouter LlmAdapter implementation for DeepSeek Harness.
 *
 * Implements DSH's abstract LlmAdapter directly without any local HTTP server,
 * random port, or loopback shim. Outbound requests are sent directly via
 * undici with proxy and client-identity header spoofing.
 *
 * Supports both OpenAI (`/v1/chat/completions`) and Anthropic (`/v1/messages`)
 * upstream protocols, selected per model or via the user's protocol preference.
 *
 * @module dsh-agentrouter-connect/adapter
 */

import { LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  RequestMessage,
  ResolvedRetryPolicy,
  StreamChunk,
  ToolCallId,
  ReplayEnvelope,
} from '@deepseek-ai/dsh-llm';
import { request as undiciRequest } from 'undici';
import {
  fallbackModel,
  resolveActiveModels,
  resolveModelProtocol,
  applyProtocolOverrides,
  type AgentRouterModelInfo,
  type AgentRouterProtocol,
} from './catalog.ts';
import {
  effectiveModelIds,
  type AgentRouterConfig,
} from './config.ts';
import {
  getAgentRouterUserAgent,
  getDispatcherForEndpoint,
  validateProxyUrl,
} from './net.ts';
import { sanitizeToolSchemas, fitToolsToBudget } from './schema.ts';

export const AGENTROUTER_PROVIDER = 'agentrouter';

/**
 * 构造一个带内置失败码的 `LlmError`。
 *
 * DSH 0.2.2 起 `new LlmError(...)` 的 `code` 参数类型从 `string` 收紧为
 * `BuiltinLlmFailureCode`（`LLM_FAILURE_CODES` 的键，或 `HTTP_<status>`）；
 * 传入任意字符串不再**编译**。这里仍然只使用内置码，因此两侧都成立：
 *
 *  - `AUTH`          → 未配置 / 被拒绝的密钥
 *  - `INVALID_CONFIG` → 代理地址不合法这类本地配置问题
 *  - `TRANSPORT`      → 连接失败（网络、代理、DNS）
 *  - `RATE_LIMIT` / `QUOTA` / `SERVER` / `INVALID_REQUEST` → 上游状态码映射
 *  - `INVALID_RESPONSE` → 上游返回了 HTML（WAF 验证页）而不是模型数据
 */
function llmFailure(
  message: string,
  code: 'AUTH' | 'INVALID_CONFIG' | 'TRANSPORT' | 'RATE_LIMIT' | 'QUOTA' | 'SERVER' | 'INVALID_REQUEST' | 'INVALID_RESPONSE',
  options?: { status?: number; cause?: unknown },
): LlmError {
  return new LlmError(message, code, options as ConstructorParameters<typeof LlmError>[2]);
}

/**
 * 把一个上游 HTTP 状态码映射到内置失败码。
 * @param status - 上游返回的状态码。
 * @returns 语义最接近的内置失败码。
 */
function codeForStatus(status: number): 'AUTH' | 'QUOTA' | 'RATE_LIMIT' | 'SERVER' | 'INVALID_REQUEST' {
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 402) return 'QUOTA';
  if (status === 429) return 'RATE_LIMIT';
  if (status >= 500) return 'SERVER';
  return 'INVALID_REQUEST';
}

/** 5xx 状态码属于上游渠道瞬时错误。 */
const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);

/**
 * 判定 400 是否为"渠道方言拒绝"（值得重发），而非真正的请求语法错误。
 */
function isTransientConversionError(body: string): boolean {
  return body.includes('must be passed back to the API') ||
    body.includes('upstream rejected the request as invalid') ||
    body.includes('null is not of type "array"') ||
    (body.includes('tool_use_id') && body.includes('tool_result'));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readBodyText(body: import('undici').Dispatcher.ResponseData['body']): Promise<string> {
  let text = '';
  try {
    for await (const chunk of body) {
      text += (chunk as Buffer).toString('utf8');
    }
  } catch {
    // 忽略读取错误
  }
  return text;
}

function formatErrorMessage(status: number, errBody: string, quotaHint: string): string {
  let msg = `AgentRouter 上游错误 (HTTP ${status})`;
  try {
    const parsed = JSON.parse(errBody);
    if (parsed.msg) msg += `: ${parsed.msg}`;
    else if (parsed.error?.message) msg += `: ${parsed.error.message}`;
    else if (parsed.message) msg += `: ${parsed.message}`;
    else msg += `: ${errBody.slice(0, 200)}`;
  } catch {
    msg += `: ${errBody.slice(0, 200)}`;
  }
  if (status === 402 && quotaHint) {
    msg += `（${quotaHint}）`;
  }
  return msg;
}

function extractText(msg: RequestMessage): string {
  if (typeof (msg as any).content === 'string') return (msg as any).content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((b: any) => b && b.type === 'text')
      .map((b: any) => b.text ?? '')
      .join('');
  }
  return '';
}

function extractReasoning(msg: RequestMessage): string {
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((b: any) => b && b.type === 'reasoning')
      .map((b: any) => b.text ?? '')
      .join('');
  }
  return '';
}

function extractToolCalls(msg: RequestMessage): Array<{ id: string; name: string; arguments: string }> {
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((b: any) => b && b.type === 'tool-call')
      .map((b: any) => ({
        id: String(b.id ?? ''),
        name: String(b.name ?? ''),
        arguments: typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {}),
      }));
  }
  return [];
}

function safeParseJson(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null) return parsed;
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * 生效的模型表：用户自定义列表（或中转站缓存 / 内置种子表）→ 用户按模型的协议覆盖。
 */
export function effectiveModels(
  cfg: AgentRouterConfig,
  models?: readonly AgentRouterModelInfo[],
): AgentRouterModelInfo[] {
  return applyProtocolOverrides(
    resolveActiveModels(effectiveModelIds(cfg) ?? models?.map(m => m.id)),
    cfg.modelProtocols,
  );
}

/**
 * 供设置卡片/诊断使用的模型清单投影。
 */
export function describeActiveModels(
  cfg: AgentRouterConfig,
  models?: readonly AgentRouterModelInfo[],
) {
  return effectiveModels(cfg, models).map(m => ({
    id: m.id,
    available: m.protocols ?? ['openai'],
    active: resolveModelProtocol(m, cfg.protocolPreference),
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
  }));
}

export interface AgentRouterAdapterOptions {
  resolveConfig: () => AgentRouterConfig;
  logger?: {
    info?(...args: unknown[]): void;
    warn?(...args: unknown[]): void;
    error?(...args: unknown[]): void;
  };
}

/**
 * 流式解码期间登记的一个已打开内容块。
 *
 * 需要在块结束时交出拼装好的内容：pi-ai 的 chunk 契约是
 * `block-start` → `*-delta` → **`block-end`**（带完整 block）。只发 delta 时
 * harness 的 BlockAssembler 仍能在流末尾兜底拼出结果，但「权威内容」就只剩
 * delta 拼接这一条来源；补上 block-end 才是契约内的形状。
 */
type OpenBlock =
  | { kind: 'text'; acc: string }
  | {
      kind: 'reasoning';
      acc: string;
      /** Anthropic 的真签名，或 Responses 的 encrypted_content。 */
      signature?: string;
      /**
       * Responses 协议下收到的原始 `reasoning` item。
       *
       * 中转站只在 item 里下发加密的推理上下文（没有明文摘要），下一轮必须
       * 把这个 item 原样放回 `input` 才能续上推理；因此这里整条留档。
       */
      item?: unknown;
    }
  | { kind: 'tool-call'; id: string; name: string; acc: string };

export class AgentRouterLlmAdapter extends LlmAdapter {
  private readonly resolveConfig: () => AgentRouterConfig;
  private readonly logger?: AgentRouterAdapterOptions['logger'];

  constructor(options: AgentRouterAdapterOptions) {
    super();
    this.resolveConfig = options.resolveConfig;
    this.logger = options.logger;
  }

  providerInfo(_provider: string): LlmProviderInfo {
    return {
      id: AGENTROUTER_PROVIDER,
      name: 'AgentRouter',
    };
  }

  providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    // 适配器内部已通过 silentRetry 控制渠道方言与 5xx 重试，
    // 此处设为 maxRetries: 0，避免外层 harness 产生指数级重试乘数。
    return resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'dsh-agentrouter-connect retryPolicy');
  }

  async listModels(_provider: string): Promise<LlmModelInfo[]> {
    const cfg = this.resolveConfig();
    const active = effectiveModels(cfg);
    return active.map(m => ({
      provider: AGENTROUTER_PROVIDER,
      id: m.id,
      name: m.name,
      inputModalities: m.supportsImages ? ['text', 'image'] : ['text'],
    }));
  }

  async resolveModel(_provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const cfg = this.resolveConfig();
    const active = effectiveModels(cfg);
    const info = active.find(m => m.id === model) ?? fallbackModel(model);
    const reasoning = info.reasoning?.supports;

    const efforts = reasoning && info.reasoning?.supportedEfforts?.length
      ? info.reasoning.supportedEfforts
      : ['low', 'medium', 'high'];

    return {
      provider: AGENTROUTER_PROVIDER,
      id: info.id,
      name: info.name,
      inputModalities: info.supportsImages ? ['text', 'image'] : ['text'],
      context: { contextWindow: info.contextWindow },
      defaultMaxTokens: info.maxTokens,
      reasoning: reasoning ? {
        efforts: efforts.map((e: string) => ({ id: e as any, name: e })),
        defaultEffort: 'medium' as any,
      } : undefined,
    };
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    };
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const cfg = this.resolveConfig();
    if (!cfg.apiKey) {
      throw llmFailure(
        '未配置 AgentRouter API Key。请在「设置 → 插件 → AgentRouter」中填写，或在 .credentials.yaml 中配置 AGENTROUTER_API_KEY。',
        'AUTH',
        { status: 401 },
      );
    }

    const proxyCheck = validateProxyUrl(cfg.proxyUrl);
    if (!proxyCheck.ok) {
      throw llmFailure(`代理配置不可用：${proxyCheck.message}`, 'INVALID_CONFIG');
    }

    const active = effectiveModels(cfg);
    const modelInfo = active.find(m => m.id === options.model) ?? fallbackModel(options.model);
    const protocol: AgentRouterProtocol = resolveModelProtocol(modelInfo, cfg.protocolPreference);

    const dispatcher = getDispatcherForEndpoint(cfg.endpoint, cfg.proxyUrl, cfg.directEndpoints);
    const userAgent = cfg.userAgent?.trim() || getAgentRouterUserAgent();

    let url: string;
    let headers: Record<string, string>;
    let payload: Record<string, unknown>;

    if (protocol === 'anthropic') {
      url = `${cfg.endpoint.replace(/\/+$/, '')}/messages`;
      headers = {
        'x-api-key': cfg.apiKey,
        'anthropic-version': '2023-06-01',
        'User-Agent': userAgent,
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
      };
      payload = this.buildAnthropicPayload(options, modelInfo);
    } else if (protocol === 'responses') {
      url = `${cfg.endpoint.replace(/\/+$/, '')}/responses`;
      headers = {
        'Authorization': `Bearer ${cfg.apiKey}`,
        'User-Agent': userAgent,
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
      };
      payload = this.buildResponsesPayload(options, modelInfo);
    } else {
      url = `${cfg.endpoint.replace(/\/+$/, '')}/chat/completions`;
      headers = {
        'Authorization': `Bearer ${cfg.apiKey}`,
        'User-Agent': userAgent,
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream, application/json',
      };
      payload = this.buildOpenAiPayload(options, modelInfo);
    }

    // 静默重发循环
    const maxAttempts = cfg.silentRetry ? cfg.silentRetryAttempts : 1;
    let upstreamRes: import('undici').Dispatcher.ResponseData | undefined;
    let lastErrorBody = '';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (options.signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted' } } };
        return;
      }

      try {
        upstreamRes = await undiciRequest(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          dispatcher,
          signal: options.signal,
        });
      } catch (err: any) {
        if (options.signal?.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted' } } };
          return;
        }
        if (attempt < maxAttempts) {
          this.logger?.warn?.(`AgentRouter 网络请求异常，第 ${attempt + 1}/${maxAttempts} 次重发:`, err?.message || String(err));
          await delay(200 * attempt);
          continue;
        }
        throw llmFailure(`连接 AgentRouter 失败: ${err?.message || String(err)}`, 'TRANSPORT', { cause: err });
      }

      if (upstreamRes.statusCode === 200) {
        break; // 成功，退出重发循环
      }

      const bodyText = await readBodyText(upstreamRes.body);
      lastErrorBody = bodyText;

      const isRetryable = RETRYABLE_STATUS.has(upstreamRes.statusCode) ||
        (upstreamRes.statusCode === 400 && isTransientConversionError(bodyText));

      if (isRetryable && attempt < maxAttempts) {
        this.logger?.warn?.(
          `AgentRouter 上游瞬时拒绝 (HTTP ${upstreamRes.statusCode})，第 ${attempt + 1}/${maxAttempts} 次重发:`,
          bodyText.slice(0, 200),
        );
        await delay(200 * attempt);
        continue;
      }

      // 不可重发或已用尽重试次数
      const formatted = formatErrorMessage(upstreamRes.statusCode, bodyText, cfg.quotaHint);
      throw llmFailure(formatted, codeForStatus(upstreamRes.statusCode), { status: upstreamRes.statusCode });
    }

    if (!upstreamRes || upstreamRes.statusCode !== 200) {
      const formatted = formatErrorMessage(upstreamRes?.statusCode ?? 500, lastErrorBody, cfg.quotaHint);
      throw llmFailure(formatted, codeForStatus(upstreamRes?.statusCode ?? 500), { status: upstreamRes?.statusCode });
    }

    const contentType = String(upstreamRes.headers['content-type'] ?? '');
    if (contentType.includes('text/html')) {
      await readBodyText(upstreamRes.body);
      throw llmFailure(
        'AgentRouter 返回了 HTML 网页而不是模型数据流（触发了上游阿里云 WAF 验证码风控）。请尝试在设置里将端点传输方式设为直连或更换端点。',
        'INVALID_RESPONSE',
        { status: 502 },
      );
    }

    // 流式收块而不是直接转发：上游对超大载荷会 200 后静默挂断（0 个内容块、
    // 0 个终止事件），直接 yield* 会把这种「无声死」透传给 harness，用户看到
    // 的就是一轮空回复。这里先收齐再判断，空了就降级重发一次。
    const chunks: StreamChunk[] = [];
    try {
      const upstream = protocol === 'anthropic'
        ? this.streamAnthropic(upstreamRes.body, options.signal)
        : protocol === 'responses'
          ? this.streamResponses(upstreamRes.body, options.signal)
          : this.streamOpenAi(upstreamRes.body, options.signal);
      for await (const chunk of upstream) {
        chunks.push(chunk);
      }
    } finally {
      try {
        upstreamRes.body.destroy();
      } catch {
        // 忽略关闭异常
      }
    }

    // 空流判定：没有任何**实质**内容 —— 上游 200 但什么都没给，或只吐了
    // 加密推理块（relay 的 reasoning item 没有明文摘要，对用户等于空白）。
    // 实测（2026-11-29 12:51 的真实回合）：299 工具载荷下上游回 completed，
    // blocks 只有 reasoning —— 用户看到的仍是「啥回复都没有」。
    // 注意按协议计数：只有 responses 协议在实践中观察到过静默挂断，因此只有它
    // 触发降级重发，避免协议解析差异造成误降级。
    const hasUsableText = chunks.some((c) =>
      (c.type === 'text-delta' && c.text)
      || (c.type === 'tool-call-delta')
      || (c.type === 'block-end' && (c.block.type === 'text' || c.block.type === 'tool-call'))
      || c.type === 'finish' && (c.reason.kind === 'error' || c.reason.kind === 'aborted'));
    if (!hasUsableText && protocol === 'responses' && (options.tools?.length ?? 0) > 0 && !this.degradedRetries.has(AgentRouterLlmAdapter.retryKeyOf(options))) {
      // 降级重发：不带工具。模型至少能给出文字回答，而不是一轮空白。
      // 每个请求只降级一次，防止 299 工具 × 每回合都白打两发。
      this.degradedRetries.add(AgentRouterLlmAdapter.retryKeyOf(options));
      try {
        this.logger?.warn?.(
          `AgentRouter 上游对 ${options.tools!.length} 个工具的载荷静默无响应（HTTP 200 零内容），` +
          `已自动降级为不带工具重发一次（模型 ${options.model}）。这一回合模型无法调用工具。`,
        );
        const stripped = { ...options, tools: undefined } as GenerateOptions;
        yield* this.stream(stripped);
        return;
      } finally {
        this.degradedRetries.delete(AgentRouterLlmAdapter.retryKeyOf(options));
      }
    }
    if (!hasUsableText) {
      this.logger?.warn?.(
        `AgentRouter 上游返回了零可用内容的流（HTTP 200，模型 ${options.model}）。` +
        '通常是上游渠道瞬时故障；若持续出现，请检查该模型是否仍在售。',
      );
    }

    yield* chunks;
  }

  /** 正在降级重发的请求键，防止递归降级。 */
  private readonly degradedRetries = new Set<string>();

  /** 一次调用在降级重发去重里的键：会话+模型+消息条数已足够区分。 */
  private static retryKeyOf(options: GenerateOptions): string {
    return `${options.sessionId ?? '-'}|${options.model}|${options.messages?.length ?? 0}|${options.messages?.[options.messages.length - 1] !== undefined ? JSON.stringify((options.messages[options.messages.length - 1] as any).content ?? '').slice(0, 120) : ''}`;
  }

  /**
   * 记录一次载荷裁剪；裁得越多越值得在日志里说一声，否则用户只会看到
   * 「模型怎么不调那个工具了」而没有任何解释。
   * @param protocol - 发出的协议路径，便于对账。
   * @param fitted - fitToolsToBudget 的结果。
   * @param model - 本回合的模型 id。
   */
  private noteDroppedTools(
    protocol: string,
    fitted: { dropped: Array<{ name: string; bytes: number }>; bytesBefore: number; bytesAfter: number },
    model: string,
  ): void {
    if (fitted.dropped.length === 0) return;
    this.logger?.warn?.(
      `AgentRouter 工具载荷超出预算（${fitted.bytesBefore}B → ${fitted.bytesAfter}B，协议 ${protocol}，模型 ${model}），` +
      `裁掉了 ${fitted.dropped.length} 个工具：` +
      fitted.dropped.map((d) => d.name).join(', ') +
      '。这些工具这一回合不可调用；要长期避免，请在会话里少开几个 MCP 服务。',
    );
  }

  private buildOpenAiPayload(options: GenerateOptions, info: AgentRouterModelInfo): Record<string, unknown> {
    const messages: any[] = [];

    if (options.system && options.system.trim()) {
      messages.push({ role: 'system', content: options.system.trim() });
    }

    for (const msg of options.messages) {
      const role = (msg as any).role;
      if (role === 'system') {
        const text = extractText(msg);
        if (text) messages.push({ role: 'system', content: text });
      } else if (role === 'developer') {
        const text = extractText(msg);
        if (text) messages.push({ role: 'system', content: text }); // 改写 developer 为 system
      } else if (role === 'user') {
        messages.push({ role: 'user', content: extractText(msg) });
      } else if (role === 'assistant') {
        const text = extractText(msg);
        const reasoning = extractReasoning(msg);
        const toolCalls = extractToolCalls(msg);
        const item: any = { role: 'assistant', content: text || null };
        if (toolCalls.length > 0) {
          item.tool_calls = toolCalls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.arguments },
          }));
        }
        if (reasoning && info.thinkingFormat === 'deepseek') {
          item.reasoning_content = reasoning;
        }
        messages.push(item);
      } else if (role === 'tool') {
        const callId = (msg as any).toolCallId ?? (msg as any).source?.callId ?? '';
        messages.push({
          role: 'tool',
          tool_call_id: callId,
          content: extractText(msg),
        });
      }
    }

    const payload: Record<string, unknown> = {
      model: info.id,
      messages,
      stream: true,
      stream_options: { include_usage: true },
    };

    if (options.tools && options.tools.length > 0) {
      const tools = options.tools.map((t: any) => {
        const strict = t.strict ?? t.function?.strict ?? (typeof t.parameters === 'object' && t.parameters !== null ? t.parameters.strict : undefined);
        return {
          type: 'function',
          function: {
            name: t.name,
            description: t.description,
            parameters: t.parameters ?? { type: 'object', properties: {} },
            ...(strict !== undefined ? { strict } : {}),
          },
          ...(strict !== undefined ? { strict } : {}),
        };
      });
      sanitizeToolSchemas({ tools });
      const fitted = fitToolsToBudget(tools);
      this.noteDroppedTools('chat/completions', fitted, options.model);
      payload.tools = fitted.tools;
    }

    if (info.reasoning?.supports) {
      const effort = options.reasoningEffort ?? 'medium';
      if (effort !== 'off' && effort !== 'none') {
        payload.reasoning_effort = effort;
      }
    }

    if (options.temperature !== undefined) payload.temperature = options.temperature;
    if (options.maxTokens !== undefined) payload.max_tokens = options.maxTokens;
    if (options.stop && options.stop.length > 0) payload.stop = options.stop;

    return payload;
  }

  /**
   * 构造 `/v1/responses`（OpenAI Responses API）的请求体。
   *
   * 与 chat/completions 的关键差异（全部经实测确认）：
   *
   *  - 输入是一条**扁平的 item 列表**，不是 messages 数组。用户/助手文本用
   *    `{ role, content: [{ type: 'input_text' | 'output_text', text }] }`，
   *    工具调用与结果用顶层 item：`function_call` / `function_call_output`，
   *    两者靠 `call_id` 关联。
   *  - 工具声明是**扁平**的 `{ type: 'function', name, description, parameters }`，
   *    没有 `function` 包一层；`strict` 与 `parameters` 同级。
   *  - `max_output_tokens` 取代 `max_tokens`；`stop` 不受支持。
   *  - 思考强度放在 `reasoning: { effort }`；关闭思考用 `{ effort: 'none' }`。
   *  - 上游把上一轮的 `reasoning` item（含 `encrypted_content`）原样回传时
   *    能保住推理上下文；我们按 `replayState` 里存下的原样回放，没有就跳过。
   * @param options - harness 传入的一次调用。
   * @param info - 该模型的能力描述。
   * @returns 可直接 POST 的请求体。
   */
  private buildResponsesPayload(options: GenerateOptions, info: AgentRouterModelInfo): Record<string, unknown> {
    const input: any[] = [];
    const systemParts: string[] = [];

    if (options.system && options.system.trim()) {
      systemParts.push(options.system.trim());
    }

    const pushText = (role: 'user' | 'assistant', text: string) => {
      if (!text) return;
      input.push({
        role,
        content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
      });
    };

    for (const msg of options.messages) {
      const role = (msg as any).role;
      if (role === 'system' || role === 'developer') {
        const text = extractText(msg);
        if (text) systemParts.push(text);
        continue;
      }

      if (role === 'user') {
        pushText('user', extractText(msg));
        continue;
      }

      if (role === 'assistant') {
        const replayItems = (msg as any).source?.replayState?.blocks as Array<any> | undefined;
        // 先把上一轮原样回放过的 reasoning item 放回去，保住推理上下文。
        for (const b of replayItems ?? []) {
          if (b?.type === 'reasoning' && b.item && typeof b.item === 'object') {
            input.push(b.item);
          }
        }
        pushText('assistant', extractText(msg));
        for (const tc of extractToolCalls(msg)) {
          input.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.name,
            arguments: tc.arguments || '{}',
          });
        }
        continue;
      }

      if (role === 'tool') {
        const callId = (msg as any).toolCallId ?? (msg as any).source?.callId ?? '';
        const isError = (msg as any).isError === true;
        const text = extractText(msg);
        input.push({
          type: 'function_call_output',
          call_id: callId,
          // Responses API 只接受字符串 output；错误也以字符串表达，保持同形。
          output: isError ? `ERROR: ${text}` : text,
        });
        continue;
      }
    }

    const payload: Record<string, unknown> = {
      model: info.id,
      input,
      stream: true,
      // 中转站不下发 reasoning 明文，只回 encrypted_content；显式关闭存储，
      // 避免服务端会话状态与本地回放两条真相来源。
      store: false,
    };

    if (systemParts.length > 0) {
      payload.instructions = systemParts.join('\n\n');
    }

    if (options.tools && options.tools.length > 0) {
      const tools = options.tools.map((t: any) => {
        const strict = t.strict ?? t.function?.strict ?? (typeof t.parameters === 'object' && t.parameters !== null ? t.parameters.strict : undefined);
        const decl: Record<string, unknown> = {
          type: 'function',
          name: t.name,
          description: t.description,
          parameters: t.parameters ?? { type: 'object', properties: {} },
        };
        if (strict !== undefined) decl.strict = strict;
        return decl;
      });
      sanitizeToolSchemas({ tools });
      const fitted = fitToolsToBudget(tools);
      this.noteDroppedTools('responses', fitted, options.model);
      payload.tools = fitted.tools;
      payload.tool_choice = 'auto';
      payload.parallel_tool_calls = true;
    }

    if (info.reasoning?.supports) {
      const effort = options.reasoningEffort ?? 'medium';
      // off / none 显式传 none：省略字段上游反而会自己思考。
      payload.reasoning = { effort: effort === 'off' || effort === 'none' ? 'none' : effort };
    }

    if (options.temperature !== undefined) payload.temperature = options.temperature;
    if (options.maxTokens !== undefined) payload.max_output_tokens = options.maxTokens;

    return payload;
  }

  private buildAnthropicPayload(options: GenerateOptions, info: AgentRouterModelInfo): Record<string, unknown> {
    const systemParts: string[] = [];
    if (options.system && options.system.trim()) {
      systemParts.push(options.system.trim());
    }

    const rawMessages: Array<{ role: 'user' | 'assistant'; content: any[] }> = [];

    for (const msg of options.messages) {
      const role = (msg as any).role;
      if (role === 'system' || role === 'developer') {
        const text = extractText(msg);
        if (text) systemParts.push(text);
      } else if (role === 'user') {
        rawMessages.push({
          role: 'user',
          content: [{ type: 'text', text: extractText(msg) }],
        });
      } else if (role === 'tool') {
        const callId = (msg as any).toolCallId ?? (msg as any).source?.callId ?? '';
        rawMessages.push({
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: callId,
            content: extractText(msg),
            ...((msg as any).isError ? { is_error: true } : {}),
          }],
        });
      } else if (role === 'assistant') {
        const text = extractText(msg);
        const reasoning = extractReasoning(msg);
        const toolCalls = extractToolCalls(msg);
        const blocks: any[] = [];
        if (reasoning) {
          // 查找该 assistant 消息的历史 replayState 里记录的真实签名
          const replayBlocks = (msg as any).source?.replayState?.blocks as Array<any> | undefined;
          const matchedBlock = replayBlocks?.find((b: any) => b?.type === 'thinking' && b.signature);
          const signature = matchedBlock?.signature || (msg as any).thinkingSignature;
          if (signature && typeof signature === 'string' && signature.trim()) {
            blocks.push({ type: 'thinking', thinking: reasoning, signature: signature.trim() });
          } else {
            // 无真实签名（如跨模型会话、未捕获签名的历史回合），按 Anthropic 规范降级为 text 块，
            // 绝不注入 'signature' 假字面量，避免上游 400 校验拒绝
            blocks.push({ type: 'text', text: reasoning });
          }
        }
        if (text) {
          blocks.push({ type: 'text', text });
        }
        for (const tc of toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: safeParseJson(tc.arguments),
          });
        }
        rawMessages.push({ role: 'assistant', content: blocks.length > 0 ? blocks : [{ type: 'text', text: '' }] });
      }
    }

    // Anthropic 要求 user / assistant 严格交替出现：将连续同角色的消息合并
    const messages: Array<{ role: 'user' | 'assistant'; content: any[] }> = [];
    for (const m of rawMessages) {
      if (messages.length > 0 && messages[messages.length - 1].role === m.role) {
        messages[messages.length - 1].content.push(...m.content);
      } else {
        messages.push({ role: m.role, content: [...m.content] });
      }
    }

    // Anthropic 要求首条消息必须是 user
    if (messages.length === 0 || messages[0].role !== 'user') {
      messages.unshift({ role: 'user', content: [{ type: 'text', text: 'Hello' }] });
    }

    const payload: Record<string, unknown> = {
      model: info.id,
      messages,
      max_tokens: options.maxTokens ?? info.maxTokens ?? 4096,
      stream: true,
    };

    if (systemParts.length > 0) {
      payload.system = systemParts.join('\n\n');
    }

    if (options.tools && options.tools.length > 0) {
      const tools = options.tools.map((t: any) => {
        const strict = t.strict ?? t.input_schema?.strict ?? (typeof t.parameters === 'object' && t.parameters !== null ? t.parameters.strict : undefined);
        return {
          name: t.name,
          description: t.description,
          input_schema: t.parameters ?? { type: 'object', properties: {} },
          ...(strict !== undefined ? { strict } : {}),
        };
      });
      sanitizeToolSchemas({ tools });
      const fitted = fitToolsToBudget(tools);
      this.noteDroppedTools('anthropic', fitted, options.model);
      payload.tools = fitted.tools;
    }

    if (info.reasoning?.supports) {
      const effort = options.reasoningEffort ?? 'medium';
      if (effort !== 'off' && effort !== 'none') {
        const maxTokens = typeof payload.max_tokens === 'number' ? payload.max_tokens : (info.maxTokens ?? 4096);
        let budget = 1024;
        if (effort === 'low') {
          budget = Math.max(1024, Math.min(2048, Math.floor(maxTokens * 0.25)));
        } else if (effort === 'high') {
          budget = Math.max(1024, Math.min(32768, Math.floor(maxTokens * 0.75)));
        } else {
          budget = Math.max(1024, Math.min(8192, Math.floor(maxTokens * 0.5)));
        }
        // Anthropic 约束：budget_tokens 必须严格小于 max_tokens
        if (budget >= maxTokens) {
          budget = Math.max(1024, maxTokens - 256);
        }
        if (maxTokens <= budget) {
          payload.max_tokens = budget + 1024;
        }
        if (budget >= 1024) {
          payload.thinking = { type: 'enabled', budget_tokens: budget };
        }
      }
    }

    if (options.temperature !== undefined) payload.temperature = options.temperature;
    if (options.stop && options.stop.length > 0) payload.stop_sequences = options.stop;

    return payload;
  }

  /**
   * 按块序关闭所有仍打开的块，产出对应的 block-end。
   * @param open - 块序索引 → 已打开块。
   */
  private *closeBlocks(open: Map<number, OpenBlock>): Generator<StreamChunk> {
    for (const [index, block] of [...open.entries()].sort((a, b) => a[0] - b[0])) {
      if (block.kind === 'text') {
        yield { type: 'block-end', index, block: { type: 'text', text: block.acc } };
      } else if (block.kind === 'reasoning') {
        yield { type: 'block-end', index, block: { type: 'reasoning', text: block.acc } };
      } else {
        yield {
          type: 'block-end',
          index,
          block: {
            type: 'tool-call',
            id: (block.id || 'call_' + index) as ToolCallId,
            name: block.name,
            arguments: block.acc,
          },
        };
      }
    }
    open.clear();
  }

  private async *streamOpenAi(
    body: import('undici').Dispatcher.ResponseData['body'],
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    const onAbort = () => {
      try {
        body.destroy();
      } catch {}
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted' } } };
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    let buffer = '';
    let nextBlockIdx = 0;
    let finishEmitted = false;
    let textIdx: number | undefined;
    let reasoningIdx: number | undefined;
    const open = new Map<number, OpenBlock>();
    const allBlocks: OpenBlock[] = [];
    // tool_calls[] 用自己的 index 编号，需要映射到内容块序号。
    const toolBlockOf = new Map<number, number>();

    const buildReplayState = (finishReason: string): ReplayEnvelope => ({
      response: { finish_reason: finishReason },
      blocks: allBlocks.map((b) => {
        if (b.kind === 'reasoning') return { type: 'reasoning', reasoning_content: b.acc };
        if (b.kind === 'tool-call') return { type: 'tool-call', id: b.id, name: b.name };
        return { type: 'text' };
      }),
    });

    try {
      for await (const chunk of body) {
        if (signal?.aborted) {
          yield* this.closeBlocks(open);
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted' } } };
          return;
        }

        buffer += (chunk as Buffer).toString('utf8');
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data: ')) continue;
          const dataStr = line.slice(6).trim();
          if (dataStr === '[DONE]') {
            yield* this.closeBlocks(open);
            // 有的兼容实现只发 [DONE] 不给 finish_reason；补一个终止事件，
            // 否则 harness 会把这次流转当成被截断。
            if (!finishEmitted) {
              finishEmitted = true;
              yield { type: 'finish', reason: { kind: 'stop' }, replayState: buildReplayState('stop') };
            }
            return;
          }

          try {
            const json = JSON.parse(dataStr);
            const choice = json.choices?.[0];
            const delta = choice?.delta;

            // 1. 思考 / 推理增量
            const reasoningContent = delta?.reasoning_content ?? delta?.reasoning;
            if (typeof reasoningContent === 'string' && reasoningContent.length > 0) {
              if (reasoningIdx === undefined) {
                reasoningIdx = nextBlockIdx++;
                const rb: OpenBlock = { kind: 'reasoning', acc: '' };
                open.set(reasoningIdx, rb);
                allBlocks.push(rb);
                yield { type: 'block-start', index: reasoningIdx, blockType: 'reasoning' };
              }
              const rb = open.get(reasoningIdx) as { kind: 'reasoning'; acc: string };
              rb.acc += reasoningContent;
              yield { type: 'reasoning-delta', index: reasoningIdx, text: reasoningContent };
            }

            // 2. 正文文本增量
            if (typeof delta?.content === 'string' && delta.content.length > 0) {
              if (textIdx === undefined) {
                textIdx = nextBlockIdx++;
                const tb2: OpenBlock = { kind: 'text', acc: '' };
                open.set(textIdx, tb2);
                allBlocks.push(tb2);
                yield { type: 'block-start', index: textIdx, blockType: 'text' };
              }
              const tb2 = open.get(textIdx) as { kind: 'text'; acc: string };
              tb2.acc += delta.content;
              yield { type: 'text-delta', index: textIdx, text: delta.content };
            }

            // 3. 工具调用增量
            if (Array.isArray(delta?.tool_calls)) {
              for (const tc of delta.tool_calls) {
                const tcIndex = tc.index ?? 0;
                let bIdx = toolBlockOf.get(tcIndex);
                if (bIdx === undefined) {
                  bIdx = nextBlockIdx++;
                  toolBlockOf.set(tcIndex, bIdx);
                  const tcb: OpenBlock = { kind: 'tool-call', id: '', name: '', acc: '' };
                  open.set(bIdx, tcb);
                  allBlocks.push(tcb);
                  yield { type: 'block-start', index: bIdx, blockType: 'tool-call' };
                }
                const tb = open.get(bIdx) as { kind: 'tool-call'; id: string; name: string; acc: string };
                if (tc.id) tb.id = tc.id;
                if (tc.function?.name) tb.name = tc.function.name;
                const argsDelta: string = tc.function?.arguments ?? '';
                tb.acc += argsDelta;
                yield {
                  type: 'tool-call-delta',
                  index: bIdx,
                  id: (tb.id || 'call_' + tcIndex) as ToolCallId,
                  ...(tb.name ? { name: tb.name } : {}),
                  argumentsDelta: argsDelta,
                };
              }
            }

            // 4. Token 使用量
            if (json.usage) {
              yield {
                type: 'usage',
                usage: {
                  inputTokens: json.usage.prompt_tokens ?? 0,
                  outputTokens: json.usage.completion_tokens ?? 0,
                  totalTokens: json.usage.total_tokens ?? 0,
                },
              };
            }

            // 5. 结束原因：OpenAI 流里唯一可靠的「块结束」信号。
            if (choice?.finish_reason && !finishEmitted) {
              finishEmitted = true;
              yield* this.closeBlocks(open);
              const fr = choice.finish_reason;
              yield {
                type: 'finish',
                reason: fr === 'tool_calls' ? { kind: 'tool-calls' }
                  : fr === 'length' ? { kind: 'max-tokens' }
                  : { kind: 'stop' },
                replayState: buildReplayState(fr),
              };
            }
          } catch {
            // 忽略单行解析失败
          }
        }
      }

      // 流在没有终止事件的情况下结束：仍然把已打开的块收口。
      yield* this.closeBlocks(open);
      if (!finishEmitted) {
        finishEmitted = true;
        yield { type: 'finish', reason: { kind: 'stop' }, replayState: buildReplayState('stop') };
      }
    } catch (err: any) {
      if (signal?.aborted) {
        yield* this.closeBlocks(open);
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted' } } };
        return;
      }
      throw err;
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      onAbort();
    }
  }

  /**
   * 解码 `/v1/responses` 的 SSE 流。
   *
   * 实测事件序列（`gpt-6.2-astra`，2026-11-28）：
   *
   *  文本：  response.created → response.in_progress
   *          → response.output_item.added   (item.type = 'message')
   *          → response.content_part.added
   *          → response.output_text.delta  ×N
   *          → response.output_text.done → response.content_part.done
   *          → response.output_item.done → response.completed
   *
   *  思考：  response.output_item.added/.done  (item.type = 'reasoning',
   *          带 `encrypted_content`，**没有**明文摘要)
   *
   *  工具：  response.output_item.added   (item.type = 'function_call'，带 call_id/name)
   *          → response.function_call_arguments.delta ×N
   *          → response.function_call_arguments.done
   *          → response.output_item.done → response.completed
   *
   * 与 chat/completions 不同，这里**每个 item 都有权威的 added/done 边界**，
   * 因此块序号直接由 `output_index` 决定，块结束落在 `output_item.done`。
   * @param body - undici 的响应体。
   * @param signal - 调用方取消信号；中止时立刻销毁上游 socket 以防继续计费。
   */
  private async *streamResponses(
    body: import('undici').Dispatcher.ResponseData['body'],
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    const onAbort = () => {
      try {
        body.destroy();
      } catch {}
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted' } } };
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    let buffer = '';
    let nextBlockIdx = 0;
    let finishEmitted = false;
    const open = new Map<number, OpenBlock>();
    const allBlocks: OpenBlock[] = [];
    /** output_index → 内容块序号（两者通常相同，但不假设）。 */
    const blockOfOutputIndex = new Map<number, number>();
    /** function_call 的 item_id → 内容块序号。 */
    const blockOfItemId = new Map<string, number>();
    /** 该回合按原样收到、可原样回放的 reasoning item。 */
    const replayReasoningItems: unknown[] = [];
    let sawToolCall = false;

    const buildReplayState = (status: string): ReplayEnvelope => ({
      response: { kind: 'responses', status },
      blocks: allBlocks.map((b) => {
        if (b.kind === 'reasoning') {
          return { type: 'reasoning', signature: b.signature, ...(b.item ? { item: b.item } : {}) };
        }
        if (b.kind === 'tool-call') return { type: 'tool-call', id: b.id, name: b.name };
        return { type: 'text' };
      }),
    });

    const finishKind = (status: string): StreamChunk & { type: 'finish' } => {
      if (status === 'incomplete') return { type: 'finish', reason: { kind: 'max-tokens' } };
      if (sawToolCall) return { type: 'finish', reason: { kind: 'tool-calls' } };
      return { type: 'finish', reason: { kind: 'stop' } };
    };

    try {
      for await (const chunk of body) {
        if (signal?.aborted) {
          yield* this.closeBlocks(open);
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted' } } };
          return;
        }

        buffer += (chunk as Buffer).toString('utf8');
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') continue;

          let json: any;
          try {
            json = JSON.parse(dataStr);
          } catch {
            continue;
          }
          const type = json?.type ?? '';
          const outputIndex: number = typeof json?.output_index === 'number' ? json.output_index : 0;

          // 1. 新 item 开始
          if (type === 'response.output_item.added') {
            const item = json.item;
            if (item?.type === 'message') {
              const idx = nextBlockIdx++;
              blockOfOutputIndex.set(outputIndex, idx);
              const tb: OpenBlock = { kind: 'text', acc: '' };
              open.set(idx, tb);
              allBlocks.push(tb);
              yield { type: 'block-start', index: idx, blockType: 'text' };
            } else if (item?.type === 'reasoning') {
              const idx = nextBlockIdx++;
              blockOfOutputIndex.set(outputIndex, idx);
              const rb: OpenBlock = { kind: 'reasoning', acc: '', signature: '' };
              open.set(idx, rb);
              allBlocks.push(rb);
              yield { type: 'block-start', index: idx, blockType: 'reasoning' };
            } else if (item?.type === 'function_call') {
              sawToolCall = true;
              const idx = nextBlockIdx++;
              blockOfOutputIndex.set(outputIndex, idx);
              if (typeof item.id === 'string') blockOfItemId.set(item.id, idx);
              const tcb: OpenBlock = { kind: 'tool-call', id: item.call_id ?? '', name: item.name ?? '', acc: '' };
              open.set(idx, tcb);
              allBlocks.push(tcb);
              yield { type: 'block-start', index: idx, blockType: 'tool-call' };
            }
            continue;
          }

          // 2. 正文增量
          if (type === 'response.output_text.delta') {
            const idx = blockOfOutputIndex.get(outputIndex);
            const delta = typeof json.delta === 'string' ? json.delta : '';
            if (idx === undefined || !delta) continue;
            const block = open.get(idx);
            if (block?.kind === 'text') block.acc += delta;
            yield { type: 'text-delta', index: idx, text: delta };
            continue;
          }

          // 3. 工具参数增量
          if (type === 'response.function_call_arguments.delta') {
            const idx = blockOfItemId.get(json.item_id) ?? blockOfOutputIndex.get(outputIndex);
            const delta = typeof json.delta === 'string' ? json.delta : '';
            if (idx === undefined) continue;
            const block = open.get(idx);
            if (block?.kind === 'tool-call' && delta) block.acc += delta;
            yield {
              type: 'tool-call-delta',
              index: idx,
              id: ((block?.kind === 'tool-call' && block.id) || 'call_' + idx) as ToolCallId,
              ...(block?.kind === 'tool-call' && block.name ? { name: block.name } : {}),
              argumentsDelta: delta,
            };
            continue;
          }

          // 4. item 结束 —— 块结束的权威位置
          if (type === 'response.output_item.done') {
            const idx = blockOfOutputIndex.get(outputIndex);
            const item = json.item;
            if (idx === undefined) continue;
            const block = open.get(idx);
            if (block === undefined) continue;

            if (block.kind === 'tool-call' && item?.type === 'function_call') {
              // 上游在 done 里给出完整 arguments，比拼接结果更权威。
              if (item.call_id) block.id = item.call_id;
              if (item.name) block.name = item.name;
              if (typeof item.arguments === 'string' && item.arguments.length >= block.acc.length) {
                block.acc = item.arguments;
              }
            }
            if (block.kind === 'reasoning' && item?.type === 'reasoning') {
              // 中转站不发明文摘要，只给加密块；原样留着以便下一轮回放。
              block.signature = typeof item.encrypted_content === 'string' ? item.encrypted_content : '';
              block.item = item;
              replayReasoningItems.push(item);
            }
            if (block.kind === 'text' && Array.isArray(item?.content)) {
              const joined = item.content
                .map((p: any) => (typeof p?.text === 'string' ? p.text : ''))
                .join('');
              if (joined && joined.length >= block.acc.length) block.acc = joined;
            }

            open.delete(idx);
            yield* this.closeBlocks(new Map<number, OpenBlock>([[idx, block]]));
            continue;
          }

          // 5. 终止
          if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') {
            const response = json.response ?? {};
            const usage = response.usage;
            if (usage) {
              yield {
                type: 'usage',
                usage: {
                  inputTokens: usage.input_tokens ?? 0,
                  outputTokens: usage.output_tokens ?? 0,
                  totalTokens: usage.total_tokens ?? 0,
                  ...(usage.input_tokens_details?.cached_tokens
                    ? { cacheReadTokens: usage.input_tokens_details.cached_tokens }
                    : {}),
                  ...(usage.output_tokens_details?.reasoning_tokens
                    ? { reasoningTokens: usage.output_tokens_details.reasoning_tokens }
                    : {}),
                },
              };
            }

            if (type === 'response.failed') {
              // 上游明确报告失败：先把已打开的块收口，再以 error 结束。
              yield* this.closeBlocks(open);
              finishEmitted = true;
              const failure = response.error ?? {};
              yield {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: {
                    code: typeof failure.code === 'string' && failure.code ? failure.code : 'INVALID_RESPONSE',
                    message: typeof failure.message === 'string' && failure.message
                      ? failure.message
                      : 'AgentRouter 上游报告该回合失败。',
                  },
                },
              };
              return;
            }

            if (!finishEmitted) {
              finishEmitted = true;
              yield* this.closeBlocks(open);
              const status = typeof response.status === 'string' ? response.status : (type === 'response.incomplete' ? 'incomplete' : 'completed');
              const terminal = finishKind(status);
              yield { ...terminal, replayState: buildReplayState(status) };
            }
            continue;
          }
        }
      }

      yield* this.closeBlocks(open);
      if (!finishEmitted) {
        finishEmitted = true;
        yield { type: 'finish', reason: { kind: 'stop' }, replayState: buildReplayState('completed') };
      }
    } catch (err: any) {
      if (signal?.aborted) {
        yield* this.closeBlocks(open);
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted' } } };
        return;
      }
      throw err;
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      onAbort();
    }
  }

  private async *streamAnthropic(
    body: import('undici').Dispatcher.ResponseData['body'],
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    const onAbort = () => {
      try {
        body.destroy();
      } catch {}
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted' } } };
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    let buffer = '';
    let currentEvent = '';
    let nextBlockIdx = 0;
    let finishEmitted = false;
    const open = new Map<number, OpenBlock>();
    const allBlocks: OpenBlock[] = [];

    const buildReplayState = (stopReason: string): ReplayEnvelope => ({
      response: { stop_reason: stopReason },
      blocks: allBlocks.map((b) => {
        if (b.kind === 'reasoning') return { type: 'thinking', signature: b.signature };
        if (b.kind === 'tool-call') return { type: 'tool-call', id: b.id, name: b.name };
        return { type: 'text' };
      }),
    });

    try {
      for await (const chunk of body) {
        if (signal?.aborted) {
          yield* this.closeBlocks(open);
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted' } } };
          return;
        }

        buffer += (chunk as Buffer).toString('utf8');
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (line.startsWith('event: ')) {
            currentEvent = line.slice(7).trim();
          } else if (line.startsWith('data: ')) {
            const dataStr = line.slice(6).trim();
            try {
              const json = JSON.parse(dataStr);

              if (currentEvent === 'content_block_start') {
                const b = json.content_block;
                const index = json.index ?? nextBlockIdx;
                if (b?.type === 'text') {
                  const tb: OpenBlock = { kind: 'text', acc: '' };
                  open.set(index, tb);
                  allBlocks.push(tb);
                  yield { type: 'block-start', index, blockType: 'text' };
                } else if (b?.type === 'thinking') {
                  const rb: OpenBlock = { kind: 'reasoning', acc: '', signature: b.signature ?? '' };
                  open.set(index, rb);
                  allBlocks.push(rb);
                  yield { type: 'block-start', index, blockType: 'reasoning' };
                } else if (b?.type === 'tool_use') {
                  const tcb: OpenBlock = { kind: 'tool-call', id: b.id ?? '', name: b.name ?? '', acc: '' };
                  open.set(index, tcb);
                  allBlocks.push(tcb);
                  yield { type: 'block-start', index, blockType: 'tool-call' };
                }
                nextBlockIdx = Math.max(nextBlockIdx, index + 1);
              } else if (currentEvent === 'content_block_delta') {
                const d = json.delta;
                const index = json.index ?? 0;
                const block = open.get(index);
                if (d?.type === 'text_delta') {
                  if (block?.kind === 'text') block.acc += d.text ?? '';
                  yield { type: 'text-delta', index, text: d.text ?? '' };
                } else if (d?.type === 'thinking_delta') {
                  if (block?.kind === 'reasoning') block.acc += d.thinking ?? '';
                  yield { type: 'reasoning-delta', index, text: d.thinking ?? '' };
                } else if (d?.type === 'signature_delta') {
                  if (block?.kind === 'reasoning') {
                    block.signature = (block.signature ?? '') + (d.signature ?? '');
                  }
                } else if (d?.type === 'input_json_delta') {
                  const argsDelta: string = d.partial_json ?? '';
                  if (block?.kind === 'tool-call') block.acc += argsDelta;
                  yield {
                    type: 'tool-call-delta',
                    index,
                    id: ((block?.kind === 'tool-call' && block.id) || 'call_' + index) as ToolCallId,
                    ...(block?.kind === 'tool-call' && block.name ? { name: block.name } : {}),
                    argumentsDelta: argsDelta,
                  };
                }
              } else if (currentEvent === 'content_block_stop') {
                // 上游逐块给出结束信号 —— 这是块结束的权威位置。
                const index = json.index ?? 0;
                const block = open.get(index);
                if (block !== undefined) {
                  open.delete(index);
                  yield* this.closeBlocks(new Map<number, OpenBlock>([[index, block]]));
                }
              } else if (currentEvent === 'message_delta') {
                if (json.usage) {
                  yield {
                    type: 'usage',
                    usage: {
                      inputTokens: json.usage.input_tokens ?? 0,
                      outputTokens: json.usage.output_tokens ?? 0,
                      totalTokens: (json.usage.input_tokens ?? 0) + (json.usage.output_tokens ?? 0),
                    },
                  };
                }
                if (json.delta?.stop_reason && !finishEmitted) {
                  finishEmitted = true;
                  yield* this.closeBlocks(open);
                  const sr = json.delta.stop_reason;
                  yield {
                    type: 'finish',
                    reason: sr === 'tool_use' ? { kind: 'tool-calls' }
                      : sr === 'max_tokens' ? { kind: 'max-tokens' }
                      : { kind: 'stop' },
                    replayState: buildReplayState(sr),
                  };
                }
              }
            } catch {
              // 忽略单行解析失败
            }
          }
        }
      }

      yield* this.closeBlocks(open);
      if (!finishEmitted) {
        finishEmitted = true;
        yield { type: 'finish', reason: { kind: 'stop' }, replayState: buildReplayState('stop') };
      }
    } catch (err: any) {
      if (signal?.aborted) {
        yield* this.closeBlocks(open);
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'Request aborted' } } };
        return;
      }
      throw err;
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      onAbort();
    }
  }
}
