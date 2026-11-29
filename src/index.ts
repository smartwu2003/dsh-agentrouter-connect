/**
 * AgentRouter plugin for DeepSeek Harness.
 *
 * Connects AgentRouter aggregated models into DSH with built-in proxy support,
 * client-identity header spoofing, and a native settings page.
 *
 * Implements a pure native LlmAdapter: zero local ports, zero child processes,
 * and direct proxy-aware undici dispatch.
 *
 * @module dsh-agentrouter-connect
 */

import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import {
  resolveConfig,
  syncModelCatalog,
  dropLegacyApiKeyIfSuperseded,
  hasLegacyApiKey,
  credentialApiKey,
  saveConfig,
  DEFAULT_QUOTA_HINT,
  DEFAULT_API_KEY_REF,
  DEFAULT_ACCOUNT_TOKEN_REF,
  DEFAULT_DASHBOARD_ORIGIN,
  type AgentRouterConfig,
} from './config.ts';
import { validateProxyUrl, testConnection, fetchRelayModels, getAgentRouterUserAgent } from './net.ts';
import { fetchConsoleSnapshot } from './console.ts';
import {
  AgentRouterLlmAdapter,
  AGENTROUTER_PROVIDER,
  describeActiveModels,
  effectiveModels,
} from './adapter.ts';

export {
  AgentRouterLlmAdapter,
  AGENTROUTER_PROVIDER,
  describeActiveModels,
  effectiveModels,
} from './adapter.ts';
export {
  AGENTROUTER_DEFAULT_MODELS,
  resolveActiveModels,
  resolveModelProtocol,
  applyProtocolOverrides,
} from './catalog.ts';
export {
  resolveConfig,
  saveConfig,
  syncModelCatalog,
  effectiveModelIds,
  stateDir,
  configFile,
  credentialApiKey,
  dropLegacyApiKeyIfSuperseded,
  hasLegacyApiKey,
  DEFAULT_QUOTA_HINT,
  DEFAULT_API_KEY_REF,
} from './config.ts';
export {
  testConnection,
  fetchRelayModels,
  getAgentRouterUserAgent,
  agentRouterFetch,
  getDispatcherForEndpoint,
  shouldBypassProxy,
  validateProxyUrl,
} from './net.ts';
export {
  fetchConsoleSnapshot,
  consoleOriginOf,
  projectCheckin,
  shanghaiDate,
  shanghaiDayStart,
  DEFAULT_CONSOLE_ORIGIN,
  FAILOVER_CONSOLE_ORIGIN,
  type ConsoleSnapshot,
  type ConsoleBalance,
  type ConsoleUsage,
  type ConsoleCheckinStatus,
  type ConsoleLogEntry,
  type ConsoleAnnouncement,
  type ConsoleClientOptions,
  type ConsoleCredentials,
} from './console.ts';
export { buildModelRows, toggleModel, type ModelRowView } from './model-picker.ts';
export { fitToolsToBudget, TOOLS_SEGMENT_BUDGET_BYTES, sanitizeToolSchemas, sanitizeJsonSchema } from './schema.ts';

export const name = 'llm-agentrouter';
export const inject = ['llm'];

/**
 * 一个 volatile 配置引用单元（与 cosmokit 的 `Volatile` 结构一致）。
 */
export interface Volatile<T> { get(): T }

/** 解包一个 volatile 引用单元；普通值原样返回。 */
function readCell<T>(value: T | Volatile<T> | undefined): T | undefined {
  if (value !== null && typeof value === 'object' && typeof (value as Volatile<T>).get === 'function') {
    return (value as Volatile<T>).get();
  }
  return value as T | undefined;
}

/**
 * apply() 收到的运行时配置形状。
 */
export interface PluginConfig {
  apiKeyEnv: Volatile<string>;
  proxy: Volatile<string>;
  endpoint: Volatile<string>;
  userAgent: Volatile<string>;
  customModels: Volatile<string[]>;
  directEndpoints: Volatile<'auto' | 'always' | 'none'>;
  protocolPreference: Volatile<'responses-first' | 'openai-first' | 'anthropic-first'>;
  autoRefreshModels: Volatile<boolean>;
  silentRetry: Volatile<boolean>;
  silentRetryAttempts: Volatile<number>;
  quotaHint: Volatile<string>;
  accountTokenEnv: Volatile<string>;
  accountUserId: Volatile<string>;
  dashboardBaseUrl: Volatile<string>;
}

export const Config = z.object({
  apiKeyEnv: z.string().default(DEFAULT_API_KEY_REF)
    .role('credential-ref')
    .volatile()
    .description('凭据引用名：密钥从环境变量或 .credentials.yaml 的 refs 段解析（只写不回读，防外泄）'),
  proxy: z.string().default('http://127.0.0.1:7897')
    .volatile()
    .description('上游网络代理（如 http://127.0.0.1:7897；填 direct 表示直连；不支持 SOCKS）'),
  endpoint: z.string().default('https://ps.air-outer.com/v1')
    .volatile()
    .description('AgentRouter API 端点（默认国内源站直连 https://ps.air-outer.com/v1；国际源站 agentrouter.org 需代理）'),
  userAgent: z.string().default('')
    .volatile()
    .description('客户端 User-Agent 标识（留空自动生成官方支持的 pi 客户端标识）'),
  customModels: z.array(z.string()).default([])
    .volatile()
    .description('自定义模型列表（留空使用在线同步缓存或内置种子表）'),
  directEndpoints: z.union([z.const('auto'), z.const('always'), z.const('none')]).default('auto')
    .volatile()
    .description('端点传输方式：auto=国内源站直连其余走代理；always=全部直连；none=全部走代理'),
  protocolPreference: z.union([
    z.const('responses-first'),
    z.const('openai-first'),
    z.const('anthropic-first'),
  ]).default('responses-first')
    .volatile()
    .description('协议择优策略：responses-first=优先 /v1/responses（当前在售模型唯一支持的接口）；openai-first=优先 /v1/chat/completions；anthropic-first=优先 /v1/messages'),
  autoRefreshModels: z.boolean().default(true)
    .volatile()
    .description('启动时用中转站 /v1/models 的真实在售列表刷新模型目录'),
  silentRetry: z.boolean().default(true)
    .volatile()
    .description('中转站渠道抖动（5xx / 渠道方言 400）时自动重发，harness 只看到最终结果'),
  silentRetryAttempts: z.number().step(1).min(1).max(10).default(3)
    .volatile()
    .description('单次请求的最大发送次数（含首次）'),
  quotaHint: z.string().default(DEFAULT_QUOTA_HINT)
    .volatile()
    .description('402 配额错误后追加的提示文案；留空关闭'),
  accountTokenEnv: z.string().default(DEFAULT_ACCOUNT_TOKEN_REF)
    .role('credential-ref')
    .volatile()
    .description('控制台「系统令牌」的凭据引用名（读余额/用量/签到状态用；不是推理用的 API Key）'),
  accountUserId: z.string().default('')
    .volatile()
    .description('控制台数字用户 ID（随系统令牌一起发送，对应 New-Api-User 请求头）'),
  dashboardBaseUrl: z.string().default(DEFAULT_DASHBOARD_ORIGIN)
    .volatile()
    .description('控制台备用源站（默认 agentrouter.org，国内需代理）；国内源站被 WAF 拦截时自动切到这里'),
});

export async function apply(ctx: Context, config: PluginConfig = {} as PluginConfig): Promise<void> {
  const liveConfig = (): AgentRouterConfig => resolveConfig({
    apiKeyEnv: readCell(config.apiKeyEnv),
    proxyUrl: readCell(config.proxy),
    endpoint: readCell(config.endpoint),
    userAgent: readCell(config.userAgent),
    customModels: readCell(config.customModels),
    directEndpoints: readCell(config.directEndpoints),
    protocolPreference: readCell(config.protocolPreference),
    autoRefreshModels: readCell(config.autoRefreshModels),
    silentRetry: readCell(config.silentRetry),
    silentRetryAttempts: readCell(config.silentRetryAttempts),
    quotaHint: readCell(config.quotaHint),
    accountTokenEnv: readCell(config.accountTokenEnv),
    accountUserId: readCell(config.accountUserId),
    dashboardBaseUrl: readCell(config.dashboardBaseUrl),
  });

  const initialCfg = liveConfig();

  const proxyCheck = validateProxyUrl(initialCfg.proxyUrl);
  if (!proxyCheck.ok) {
    ctx.logger?.warn?.(`AgentRouter 代理地址不可用：${proxyCheck.message}`);
  }

  if (initialCfg.correctedEndpoint) {
    ctx.logger?.warn?.(
      `AgentRouter 端点 "${initialCfg.correctedEndpoint}" 已知不可用（会触发上游 WAF 并拒绝密钥），` +
      `已自动改用 ${initialCfg.endpoint}。`,
    );
  }

  // 纯原生 LlmAdapter：零本地端口、零子进程、纯内存直连
  const adapter = new AgentRouterLlmAdapter({
    resolveConfig: liveConfig,
    logger: ctx.logger,
  });

  const release = ctx.llm.registerAdapter([AGENTROUTER_PROVIDER], adapter);

  ctx.effect(() => () => {
    release();
  });

  // 旧版明文密钥迁移保护
  if (hasLegacyApiKey()) {
    if (credentialApiKey(initialCfg.apiKeyEnv)) {
      const migrated = dropLegacyApiKeyIfSuperseded(true);
      if (migrated) {
        ctx.logger?.info?.('AgentRouter: API Key 已迁移到凭据存储，旧的明文副本已从 config.json 移除。');
      }
    } else {
      ctx.logger?.warn?.(
        'AgentRouter: 检测到 ~/.dsh/agentrouter/config.json 里仍有明文 API Key。' +
        '请在「设置 → 插件 → AgentRouter」里重新填写一次（写入凭据存储），插件随后会自动移除旧副本。',
      );
    }
  }

  // 模型目录同步
  void (async () => {
    const cfg = liveConfig();
    if (!cfg.autoRefreshModels) return;
    const synced = await syncModelCatalog(cfg, ctx.logger);
    if (synced && synced.length > 0) {
      try {
        (ctx as any).emit('llm/adapters-updated');
      } catch {
        // 忽略通知失败
      }
    }
  })();

  registerDiagnostics(ctx, liveConfig, ctx.logger);
}

/**
 * 注册一个无参数的诊断路由。
 */
function registerDiagnostics(
  ctx: Context,
  liveConfig: () => AgentRouterConfig,
  liveLogger?: { info?(...a: unknown[]): void; warn?(...a: unknown[]): void },
): void {
  ctx.inject(['webServer'], (sub) => {
    const webServer = sub.get('webServer') as {
      register?(route: { kind: string; path: string; handler: (req: unknown, res: unknown) => void }): (() => void) | undefined;
    } | undefined;
    if (!webServer?.register) return;
    const register = webServer.register.bind(webServer);

    const sendJson = (res: unknown, status: number, body: unknown): void => {
      const r = res as { writeHead(status: number, headers?: Record<string, string>): void; end(chunk?: string): void };
      r.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      r.end(JSON.stringify(body));
    };

    const disposers: Array<(() => void) | undefined> = [];

    const disconnectTest = register({
      kind: 'exact',
      path: '/plugins/agentrouter/test',
      handler: (req, res) => {
        void (async () => {
          const method = String((req as { method?: unknown }).method ?? 'GET').toUpperCase();
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'POST only' });
            return;
          }
          const cfg = liveConfig();
          if (!cfg.apiKey) {
            sendJson(res, 200, { ok: false, status: 0, latencyMs: 0, message: '尚未配置 API Key：请在上方填写并保存，或在 .credentials.yaml 里配置 AGENTROUTER_API_KEY。' });
            return;
          }
          const result = await testConnection({
            endpoint: cfg.endpoint,
            apiKey: cfg.apiKey,
            proxyUrl: cfg.proxyUrl,
            userAgent: cfg.userAgent,
            directMode: cfg.directEndpoints,
          });
          sendJson(res, 200, result);
        })();
      },
    });
    disposers.push(disconnectTest);

    // 控制台快照：余额 / 用量 / 模型 / 公告 / 签到状态。
    // 与 /test 一样不接受任何参数 —— 端点、代理、凭据全部取自已保存的配置，
    // 因此不存在把令牌导向任意主机的可能。
    const disconnectConsole = register({
      kind: 'exact',
      path: '/plugins/agentrouter/console',
      handler: (req, res) => {
        void (async () => {
          const method = String((req as { method?: unknown }).method ?? 'GET').toUpperCase();
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'POST only' });
            return;
          }
          const cfg = liveConfig();
          const snapshot = await fetchConsoleSnapshot({
            endpoint: cfg.endpoint,
            dashboardBaseUrl: cfg.dashboardBaseUrl,
            proxyUrl: cfg.proxyUrl,
            directEndpoints: cfg.directEndpoints,
            credentials: { accountToken: cfg.accountToken, userId: cfg.accountUserId },
            userAgent: cfg.userAgent || getAgentRouterUserAgent(),
            logger: liveLogger,
          });
          sendJson(res, 200, snapshot);
        })();
      },
    });
    disposers.push(disconnectConsole);

    // 模型目录：给设置卡片的勾选列表用。
    // 必须走服务端：中转站按 User-Agent 放行客户端，浏览器发不出该头。
    // 顺带把结果写回缓存，这样「刷新」不只是刷新界面，也让下次启动有新鲜数据。
    const disconnectModels = register({
      kind: 'exact',
      path: '/plugins/agentrouter/models',
      handler: (req, res) => {
        void (async () => {
          const method = String((req as { method?: unknown }).method ?? 'GET').toUpperCase();
          if (method !== 'POST') {
            sendJson(res, 405, { error: 'POST only' });
            return;
          }
          const cfg = liveConfig();
          if (!cfg.apiKey) {
            sendJson(res, 200, {
              ok: false,
              models: [],
              message: '尚未配置 API Key，无法读取中转站模型列表。',
            });
            return;
          }
          try {
            // 控制台接口优先：它报告的是账号可用的模型，比 /v1/models 更准。
            const snapshot = await fetchConsoleSnapshot({
              endpoint: cfg.endpoint,
              dashboardBaseUrl: cfg.dashboardBaseUrl,
              proxyUrl: cfg.proxyUrl,
              directEndpoints: cfg.directEndpoints,
              credentials: { accountToken: cfg.accountToken, userId: cfg.accountUserId },
              userAgent: cfg.userAgent || getAgentRouterUserAgent(),
              logger: liveLogger,
              timeoutMs: 15000,
            });
            let ids = snapshot.models ?? [];
            let source = 'console';

            // 没配系统令牌时退回 /v1/models —— 它只需要推理密钥。
            if (ids.length === 0) {
              ids = await fetchRelayModels({
                endpoint: cfg.endpoint,
                apiKey: cfg.apiKey,
                proxyUrl: cfg.proxyUrl,
                userAgent: cfg.userAgent,
                directMode: cfg.directEndpoints,
              });
              source = 'relay';
            }

            if (ids.length > 0) {
              const cached = cfg.relayModels ?? [];
              const unchanged = cached.length === ids.length && ids.every((id) => cached.includes(id));
              if (!unchanged) {
                saveConfig({ relayModels: ids, modelCatalogSyncedAt: new Date().toISOString() });
              }
            }

            const active = effectiveModels(cfg);
            sendJson(res, 200, {
              ok: ids.length > 0,
              source,
              models: ids,
              catalog: active.map((m) => ({
                id: m.id,
                name: m.name,
                contextWindow: m.contextWindow,
                maxTokens: m.maxTokens,
                protocols: m.protocols ?? ['responses'],
              })),
              syncedAt: new Date().toISOString(),
            });
          } catch (e: any) {
            sendJson(res, 200, {
              ok: false,
              models: [],
              message: e?.message || String(e),
            });
          }
        })();
      },
    });
    disposers.push(disconnectModels);

    return () => {
      for (const dispose of disposers) {
        try { dispose?.(); } catch { /* ignore */ }
      }
    };
  });
}
