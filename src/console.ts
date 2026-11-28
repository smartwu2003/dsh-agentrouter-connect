/**
 * AgentRouter console (dashboard) client.
 *
 * The relay exposes two different surfaces, and they need different things:
 *
 *  - **Inference** `/v1/*` authenticates with an **API key** (`sk-...`) plus the
 *    `pi (...)` client User-Agent. That is what the adapter speaks.
 *  - **Console** `/api/*` authenticates with a **system token** from
 *    「个人设置 → 系统令牌」 in `Authorization: Bearer`, together with the numeric
 *    user id in `New-Api-User`. An inference key answers
 *    `{"success":false,"message":"无权进行此操作，access token 无效"}` here, which is
 *    the mistake that makes a dashboard look "broken" rather than unauthenticated.
 *
 * Two origins, deliberately asymmetric (verified 2026-11-28):
 *
 *  | origin | direct from CN | `/v1/*` | `/api/*` |
 *  |---|---|---|---|
 *  | `ps.air-outer.com` | yes | stable | mostly fine, occasional Aliyun WAF challenge |
 *  | `agentrouter.org`  | no (DNS poisoned) | needs proxy | stable **through the proxy** |
 *
 * So the console client tries the direct origin first, and falls back to the
 * proxied origin only when the direct one cannot be reached or answers a WAF
 * challenge page (HTML instead of JSON). A 401/403 is NOT a failover reason —
 * that is a credential problem and re-sending it to the other origin would just
 * burn the same rejected request twice.
 *
 * @module dsh-agentrouter-connect/console
 */

import type { Dispatcher } from 'undici';
import { getDispatcherForEndpoint, type DirectEndpointsMode } from './net.ts';

/** The console endpoints this client reads. */
export type ConsoleEndpoint =
  | 'status'
  | 'self'
  | 'data'
  | 'models'
  | 'groups'
  | 'logStat'
  | 'logs'
  | 'checkin';

/** One announcement shown in the console's announcement bar. */
export interface ConsoleAnnouncement {
  id?: string | number;
  content: string;
  publishDate?: string;
  type?: string;
}

/** Account balance and quota, projected from `/api/user/self`. */
export interface ConsoleBalance {
  /** Display name, when the console reports one. */
  displayName?: string;
  /** Credit balance in the console's own currency units. */
  quota?: number;
  usedQuota?: number;
  requestCount?: number;
  /** Group / tier the account belongs to. */
  group?: string;
  /** Epoch seconds of the last console login. */
  lastLoginAt?: number;
  lastLoginIp?: string;
}

/** Aggregated consumption from `/api/data/self`. */
export interface ConsoleUsage {
  /** Total quota consumed in the window the console reports. */
  usedQuota?: number;
  requestCount?: number;
  /** Per-day series, oldest first, as `{ date, quota, count }`. */
  series?: Array<{ date: string; quota: number; count: number }>;
  /** Per-model totals, sorted descending by quota. */
  byModel?: Array<{ model: string; quota: number; count: number }>;
}

/** One row from `/api/log/self`. */
export interface ConsoleLogEntry {
  id?: number | string;
  createdAt?: number;
  type?: number;
  /** Human-readable content, e.g. `每日签到成功，增加额度 ＄25.000000 额度`. */
  content?: string;
  modelName?: string;
  quota?: number;
  promptTokens?: number;
  completionTokens?: number;
  useTime?: number;
}

/** Today's check-in evidence, read from the console's own log. */
export interface ConsoleCheckinStatus {
  /** Whether today's reward has been claimed. */
  checkedIn: boolean;
  /** The date the answer is about, in Asia/Shanghai (`YYYY-MM-DD`). */
  date: string;
  /** Reward amount parsed from the log line, when present. */
  rewardText?: string;
  /** Whether the answer came from real evidence rather than absence of data. */
  known: boolean;
}

/** Everything the settings card shows, fetched in one round trip. */
export interface ConsoleSnapshot {
  ok: boolean;
  /** Which origin answered. */
  origin?: string;
  /** Milliseconds the whole snapshot took. */
  latencyMs: number;
  balance?: ConsoleBalance;
  usage?: ConsoleUsage;
  models?: string[];
  announcements?: ConsoleAnnouncement[];
  checkin?: ConsoleCheckinStatus;
  /** Per-endpoint failures, so the card can say what is stale. */
  errors?: Record<string, string>;
  /** Set when no console credential is configured at all. */
  needsCredential?: boolean;
}

/** Credentials the console needs. */
export interface ConsoleCredentials {
  /** System token from 「个人设置 → 系统令牌」. */
  accountToken: string;
  /** Numeric user id, sent as `New-Api-User`. */
  userId?: string;
}

export interface ConsoleClientOptions {
  /** Origin used first (direct). Defaults to the domestic origin. */
  endpoint: string;
  /** Origin used as a failover, reached through the proxy. */
  dashboardBaseUrl?: string;
  proxyUrl?: string;
  directEndpoints?: DirectEndpointsMode;
  credentials: ConsoleCredentials;
  userAgent: string;
  timeoutMs?: number;
  logger?: { info?(...a: unknown[]): void; warn?(...a: unknown[]): void };
}

/** The domestic origin, used first because it is reachable without a proxy. */
export const DEFAULT_CONSOLE_ORIGIN = 'https://ps.air-outer.com';

/** The console's own canonical origin; needs the proxy from mainland China. */
export const FAILOVER_CONSOLE_ORIGIN = 'https://agentrouter.org';

/**
 * Strip the `/v1` (or any version suffix) from an inference endpoint so console
 * paths can be joined to the origin.
 * @param endpoint - the configured inference endpoint.
 * @returns just the origin.
 */
export function consoleOriginOf(endpoint: string): string {
  try {
    return new URL(endpoint).origin;
  } catch {
    return DEFAULT_CONSOLE_ORIGIN;
  }
}

/**
 * Today's date in Asia/Shanghai.
 *
 * The console resets the daily bonus on Beijing time, so the answer must be
 * computed in that zone rather than in the host's zone (which may be UTC).
 * @param now - reference instant; defaults to the current time.
 * @returns `YYYY-MM-DD`.
 */
export function shanghaiDate(now: Date = new Date()): string {
  // en-CA renders exactly YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** Start-of-day epoch seconds for Asia/Shanghai. */
export function shanghaiDayStart(now: Date = new Date()): number {
  const day = shanghaiDate(now);
  // Beijing is UTC+8 year round, so midnight Beijing == 16:00Z the day before.
  return Math.floor(Date.parse(`${day}T00:00:00+08:00`) / 1000);
}

/**
 * One parsed console reply.
 */
interface ConsoleReply {
  status: number;
  /** True when the origin answered a WAF challenge page rather than JSON. */
  waf: boolean;
  payload?: any;
  /** Console-level failure message (`success:false`). */
  message?: string;
}

/**
 * Perform one console request against one origin.
 * @param origin - the origin to hit.
 * @param path - path beginning with `/api/`.
 * @param credentials - system token and user id.
 * @param userAgent - the client identity the relay expects.
 * @param dispatcher - transport for this origin; undefined means direct.
 * @param signal - cancellation.
 * @returns the parsed reply.
 */
async function consoleRequest(
  origin: string,
  path: string,
  credentials: ConsoleCredentials,
  userAgent: string,
  dispatcher: Dispatcher | undefined,
  signal: AbortSignal,
): Promise<ConsoleReply> {
  const headers: Record<string, string> = {
    'User-Agent': userAgent,
    'Accept': 'application/json',
    'Authorization': `Bearer ${credentials.accountToken}`,
  };
  if (credentials.userId) headers['New-Api-User'] = credentials.userId;

  const res = await (await import('undici')).request(origin + path, {
    method: 'GET',
    headers,
    ...(dispatcher ? { dispatcher } : {}),
    signal,
  });

  const text = await res.body.text();
  const looksHtml = /^\s*</.test(text.slice(0, 200)) ||
    text.includes('aliyun_waf') ||
    text.includes('<!doctype html');

  if (looksHtml) {
    return { status: res.statusCode, waf: true };
  }

  let payload: any;
  try {
    payload = JSON.parse(text);
  } catch {
    return { status: res.statusCode, waf: false, message: text.slice(0, 200) };
  }

  const failed = payload && typeof payload === 'object' && payload.success === false;
  return {
    status: res.statusCode,
    waf: false,
    payload,
    ...(failed && typeof payload.message === 'string' ? { message: payload.message } : {}),
  };
}

/**
 * Read `data` out of a console envelope, tolerating both `{data:{...}}` and a
 * bare object.
 * @param payload - parsed console body.
 * @returns the data field, or the payload itself.
 */
function dataOf(payload: any): any {
  if (payload && typeof payload === 'object' && 'data' in payload) return payload.data;
  return payload;
}

/**
 * Project `/api/user/self` onto {@link ConsoleBalance}.
 * @param data - the console's data object.
 * @returns the balance view.
 */
function projectBalance(data: any): ConsoleBalance | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
  return {
    displayName: str(data.display_name) ?? str(data.username),
    quota: num(data.quota),
    usedQuota: num(data.used_quota),
    requestCount: num(data.request_count),
    group: str(data.group),
    lastLoginAt: num(data.last_login_time),
    lastLoginIp: str(data.last_login_ip),
  };
}

/**
 * Project `/api/data/self` onto {@link ConsoleUsage}.
 *
 * The console answers either a map of `quota`/`count` or an array of points, so
 * both shapes are accepted and normalized into one series.
 * @param data - the console's data object.
 * @returns the usage view.
 */
function projectUsage(data: any): ConsoleUsage | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

  const series: Array<{ date: string; quota: number; count: number }> = [];
  const pushPoint = (date: unknown, quota: unknown, count: unknown) => {
    const d = String(date ?? '').trim();
    if (!d) return;
    series.push({ date: d, quota: num(quota), count: num(count) });
  };

  // Shape A: { "2026-11-01": {quota, count}, ... }
  for (const [k, v] of Object.entries(data)) {
    if (/^\d{4}-\d{2}-\d{2}/.test(k) && v && typeof v === 'object') {
      pushPoint(k, (v as any).quota, (v as any).count);
    }
  }
  // Shape B: [{created_at, quota, count}, ...] or [{date, ...}]
  if (series.length === 0 && Array.isArray(data)) {
    for (const item of data) {
      if (item && typeof item === 'object') {
        pushPoint((item as any).date ?? (item as any).created_at ?? (item as any).day, (item as any).quota, (item as any).count);
      }
    }
  }
  // Shape C: nested {quota:[...], count:[...]} parallel arrays? left unknown.
  series.sort((a, b) => a.date.localeCompare(b.date));

  const byModelMap = new Map<string, { quota: number; count: number }>();
  for (const item of Array.isArray(data) ? data : []) {
    const model = (item as any)?.model_name ?? (item as any)?.model;
    if (typeof model === 'string' && model) {
      const prev = byModelMap.get(model) ?? { quota: 0, count: 0 };
      byModelMap.set(model, {
        quota: prev.quota + num((item as any).quota),
        count: prev.count + num((item as any).count),
      });
    }
  }
  const byModel = [...byModelMap.entries()]
    .map(([model, v]) => ({ model, ...v }))
    .sort((a, b) => b.quota - a.quota);

  const usedQuota = series.reduce((sum, p) => sum + p.quota, 0);
  const requestCount = series.reduce((sum, p) => sum + p.count, 0);

  return {
    usedQuota: usedQuota || undefined,
    requestCount: requestCount || undefined,
    ...(series.length > 0 ? { series } : {}),
    ...(byModel.length > 0 ? { byModel } : {}),
  };
}

/** The console's log type id for the daily bonus. */
const LOG_TYPE_CHECKIN = 4;

/**
 * Decide today's check-in status from the console log.
 *
 * The relay has no reliable check-in query: `/api/user/self/checkin` answers
 * 404 and the operative route is `GET /api/user/checkin`. So the only
 * authoritative evidence is a `签到` entry in today's log, which is what the
 * reference implementation uses too. Absence of a log row within today's window
 * is reported as `checkedIn:false, known:true` — the console did answer, and it
 * answered that nothing was claimed.
 * @param logs - rows from `/api/log/self` covering today.
 * @param now - reference instant.
 * @returns the check-in view.
 */
export function projectCheckin(logs: ConsoleLogEntry[], now: Date = new Date()): ConsoleCheckinStatus {
  const date = shanghaiDate(now);
  const dayStart = shanghaiDayStart(now);
  const dayEnd = dayStart + 86400;

  const hit = logs.find((row) => {
    const created = typeof row.createdAt === 'number' ? row.createdAt : 0;
    const inDay = created >= dayStart && created < dayEnd;
    const isCheckin = row.type === LOG_TYPE_CHECKIN ||
      (typeof row.content === 'string' && /签到|check-?in/i.test(row.content));
    return inDay && isCheckin;
  });

  if (!hit) return { checkedIn: false, date, known: true };

  const rewardMatch = /[＄$]\s*([0-9]+(?:\.[0-9]+)?)/.exec(hit.content ?? '');
  return {
    checkedIn: true,
    date,
    known: true,
    ...(rewardMatch ? { rewardText: rewardMatch[1] } : {}),
  };
}

/**
 * Project `/api/log/self` rows onto {@link ConsoleLogEntry}.
 * @param data - the console's data payload (usually `{items:[...]}`).
 * @returns normalized rows.
 */
function projectLogs(data: any): ConsoleLogEntry[] {
  const items = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
  return items.map((row: any) => ({
    id: row?.id,
    createdAt: typeof row?.created_at === 'number' ? row.created_at : undefined,
    type: typeof row?.type === 'number' ? row.type : undefined,
    content: typeof row?.content === 'string' ? row.content : undefined,
    modelName: typeof row?.model_name === 'string' ? row.model_name : undefined,
    quota: typeof row?.quota === 'number' ? row.quota : undefined,
    promptTokens: typeof row?.prompt_tokens === 'number' ? row.prompt_tokens : undefined,
    completionTokens: typeof row?.completion_tokens === 'number' ? row.completion_tokens : undefined,
    useTime: typeof row?.use_time === 'number' ? row.use_time : undefined,
  }));
}

/**
 * Project announcements from `/api/status`.
 * @param data - the console's data object.
 * @returns the enabled announcements, newest first by the console's own order.
 */
function projectAnnouncements(data: any): ConsoleAnnouncement[] {
  if (!data || typeof data !== 'object') return [];
  if (data.announcements_enabled === false) return [];
  const list = Array.isArray(data.announcements) ? data.announcements : [];
  return list
    .filter((a: any) => a && typeof a.content === 'string' && a.content.trim())
    .map((a: any) => ({
      id: a.id,
      content: a.content,
      publishDate: typeof a.publishDate === 'string' ? a.publishDate : undefined,
      type: typeof a.type === 'string' ? a.type : undefined,
    }));
}

/**
 * Read one console snapshot, failing over between origins.
 *
 * Endpoint selection is driven by a single probe (`/api/status`, which needs no
 * credential) so a WAF-blocked or unreachable origin costs one request rather
 * than one per endpoint.
 * @param options - origins, credentials and transport.
 * @param signal - cancellation.
 * @returns the snapshot; never throws for endpoint-level failures.
 */
export async function fetchConsoleSnapshot(
  options: ConsoleClientOptions,
  signal?: AbortSignal,
): Promise<ConsoleSnapshot> {
  const started = Date.now();
  const { credentials, userAgent } = options;
  const timeoutMs = options.timeoutMs ?? 12000;

  if (!credentials.accountToken) {
    return {
      ok: false,
      latencyMs: 0,
      needsCredential: true,
      errors: { credential: '未配置系统令牌：请到官网「个人设置 → 系统令牌」生成后填入。' },
    };
  }

  const directOrigin = consoleOriginOf(options.endpoint);
  const failoverOrigin = options.dashboardBaseUrl?.trim() || FAILOVER_CONSOLE_ORIGIN;
  const origins = [...new Set([directOrigin, failoverOrigin])];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onOuter = () => controller.abort();
  signal?.addEventListener('abort', onOuter, { once: true });

  try {
    // 1. Pick an origin with the credential-free probe.
    let origin: string | undefined;
    let dispatcher: Dispatcher | undefined;
    const errors: Record<string, string> = {};

    for (const candidate of origins) {
      try {
        const d = getDispatcherForEndpoint(candidate, options.proxyUrl, options.directEndpoints);
        const reply = await consoleRequest(candidate, '/api/status', credentials, userAgent, d, controller.signal);
        if (reply.waf) {
          errors[`status@${candidate}`] = 'WAF 质询页（返回 HTML）';
          continue;
        }
        if (reply.status === 200 && reply.payload) {
          origin = candidate;
          dispatcher = d;
          break;
        }
        errors[`status@${candidate}`] = `HTTP ${reply.status}`;
      } catch (e: any) {
        errors[`status@${candidate}`] = e?.message || String(e);
      }
    }

    if (!origin) {
      return { ok: false, latencyMs: Date.now() - started, errors };
    }

    // 2. Fetch the authenticated endpoints in parallel; one failure must not
    //    hide the rest.
    const get = async (path: string): Promise<any | undefined> => {
      try {
        const reply = await consoleRequest(origin!, path, credentials, userAgent, dispatcher, controller.signal);
        if (reply.waf) {
          errors[path] = 'WAF 质询页（返回 HTML）';
          return undefined;
        }
        if (reply.status === 401 || reply.status === 403) {
          errors[path] = `凭据被拒绝（HTTP ${reply.status}）：${reply.message ?? 'access token 无效'}`;
          return undefined;
        }
        if (reply.status !== 200) {
          errors[path] = `HTTP ${reply.status}${reply.message ? `: ${reply.message}` : ''}`;
          return undefined;
        }
        if (reply.message) {
          errors[path] = reply.message;
          return undefined;
        }
        return dataOf(reply.payload);
      } catch (e: any) {
        errors[path] = e?.message || String(e);
        return undefined;
      }
    };

    const [statusData, selfData, dataSelf, modelsData, logStatData, logsData] = await Promise.all([
      get('/api/status'),
      get('/api/user/self'),
      get('/api/data/self'),
      get('/api/user/models'),
      get('/api/log/self/stat'),
      get(`/api/log/self?p=1&page_size=50&type=${LOG_TYPE_CHECKIN}`),
    ]);

    const models = Array.isArray(modelsData)
      ? modelsData.map((m: any) => (typeof m === 'string' ? m : m?.id ?? m?.name)).filter((x: any): x is string => typeof x === 'string' && !!x)
      : undefined;

    const logs = logsData ? projectLogs(logsData) : [];

    const snapshot: ConsoleSnapshot = {
      ok: true,
      origin,
      latencyMs: Date.now() - started,
      ...(projectBalance(selfData) ? { balance: projectBalance(selfData) } : {}),
      ...(projectUsage(dataSelf) ? { usage: projectUsage(dataSelf) } : {}),
      ...(models && models.length > 0 ? { models } : {}),
      ...(statusData ? { announcements: projectAnnouncements(statusData) } : {}),
      ...(logsData ? { checkin: projectCheckin(logs) } : {}),
      ...(Object.keys(errors).length > 0 ? { errors } : {}),
    };

    if (logStatData) {
      // Cheap cross-check: the console's own aggregate, when it reports one.
      const used = typeof logStatData.quota === 'number' ? logStatData.quota : undefined;
      const count = typeof logStatData.count === 'number' ? logStatData.count : undefined;
      if (used !== undefined || count !== undefined) {
        snapshot.usage = {
          ...(snapshot.usage ?? {}),
          ...(used !== undefined ? { usedQuota: used } : {}),
          ...(count !== undefined ? { requestCount: count } : {}),
        };
      }
    }

    return snapshot;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onOuter);
  }
}
