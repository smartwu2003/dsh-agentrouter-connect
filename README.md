# DSH AgentRouter Connect (`dsh-agentrouter-connect`)

让 [AgentRouter](https://agentrouter.org) 聚合模型接入 **DeepSeek Harness (DSH)**。

设置页走宿主**原生表单**（`configForms` + `settings` 命名空间），密钥归凭据域所有，
插件自身不暴露任何可写配置的 HTTP 接口。

---

## ✨ 核心特性

- 🚫 **零本地端口**：不启回环 HTTP 服务、不 spawn 子进程；出站请求由进程内的原生 LlmAdapter 直发，User-Agent / 代理 / 重试全部自主可控。
- 🧩 **原生设置卡片**：注册进「插件」页的三个配置插槽（`plugins.bundle.config` /
  `plugins.row.config` / `plugins.item`），与 DSH 自带插件同一套表单原语
  （`SettingsForm` / `SettingsValueField` / `SettingsSecretField` / `Switch` /
  `SegmentedControl`），保存即写入 profile 补丁。
- ⚡ **分层生效**：代理、端点、模型列表、协议择优、重试策略都声明为 `.volatile()`，
  设置写入原地更新引用单元而不重载 fiber —— **改完下一次请求即生效**。
- 🔐 **密钥不进设置文件**：设置段只保存**凭据引用名**（`apiKeyEnv`，默认
  `AGENTROUTER_API_KEY`），密钥本体存在 `~/.dsh/.credentials.yaml` 或同名环境变量里，
  只允许写入、不随任何响应回传。
- 🛡️ **专治 DNS 污染与 WAF 拦截**：基于 `undici` 的 `ProxyAgent` 隧道转发；
  国内源站 `ps.air-outer.com` **自动直连**以绕开 WAF 对代理出口 IP 的质询
  （`directEndpoints` 可切换 `auto` / `always` / `none`）。
- 🔑 **客户端指纹**：自动携带 `pi (平台 版本; 架构)` —— 中转站按 User-Agent 放行客户端，
  没有它（或带 harness 自身的 `deepseek-harness/<版本>`）会被判 `401 unauthorized client`。
- 📦 **模型目录自动同步**：启动时把中转站 `/v1/models` 的真实在售列表写入缓存，
  模型选择器就不会再出现已下线的条目（可用 `autoRefreshModels` 关闭）。
  你在设置里填了模型列表就以你的为准 —— 缓存只是兜底，不会覆盖你的输入。
- ♻️ **上游抖动自愈**：对渠道方言 400 与 5xx 自动重发（次数可配、可整体关闭）；
  客户端点「停止生成」时同步中止上游请求。
- 🧮 **三协议择优**：`responses-first`（默认）优先走 `/v1/responses`（OpenAI Responses
  API），`openai-first` 优先 `/v1/chat/completions`，`anthropic-first` 优先
  `/v1/messages`。择优只会落在该模型**确实支持**的协议上。

> ### ⚠️ 为什么默认是 Responses
>
> 中转站的模型目录轮换很快，而当前在售的 `gpt-6.2-astra` / `gpt-6.2-sol`（2026-11-28
> 实测）**只接受 `/v1/responses`**：
>
> | 端点 | 实测结果 |
> |---|---|
> | `POST /v1/responses` | **200**，SSE 流正常 |
> | `POST /v1/chat/completions` | `400` 模型 … 不支持 /v1/chat/completions 接口，请改用 /v1/responses |
> | `POST /v1/messages` | `404` |
>
> 所以旧版「只走 chat/completions 或 messages」的构建在这两个模型上**一个请求都发不出去**。
> 三条协议路径现在都已实现并各有独立测试；若中转站日后恢复了某个渠道，改
> `protocolPreference`（或 `config.json` 里的逐模型 `modelProtocols`）即可，无需改代码。
>
> 另外：中转站**不下发思考明文**，Responses 的 `reasoning` item 只带
> `encrypted_content`。插件会把这个 item 原样留档并在下一轮回放，从而续上推理上下文；
> 界面上因此看不到「思考过程」正文 —— 这是上游行为，不是插件丢数据。

---

## 🛠️ 构建与部署

```bash
cd dsh-agentrouter-connect
pnpm install
pnpm run check    # tsc --noEmit
pnpm test         # node --test test/*.test.mjs（50 项，全部离线）
npx tsdown        # 产出 lib/index.js（Host）与 lib/client.js（Web 模块）
```

### 安装（推荐：走宿主自己的安装通道）

```bash
# 本地目录
dsh plugin --profile <profile> add /path/to/dsh-agentrouter-connect
# 或打包后的 tarball
npm pack
dsh plugin --profile <profile> add ./dsh-agentrouter-connect-0.2.0.tgz
```

`dsh plugin add` 会**同时**写入 profile 的 `dependencies` 和 `dsh.profile.bundles`。

> ### ⚠️ 只放一个 junction 是不够的
>
> 用 junction（目录联接）把仓库链进 `~/.dsh/profiles/<profile>/node_modules/dsh-agentrouter-connect`
> 只解决了 Node 的**模块解析**；profile 是通过 `dsh.profile.bundles` 列表去发现 bundle 的
> patch 层的。实测三种组合：
>
> | 做法 | `dependencies` | `dsh.profile.bundles` | 插件行是否出现 | 是否可用 |
> |---|---|---|---|---|
> | `dsh plugin add` | `link:...` | 有 | ✅ | ✅ |
> | 只放 junction | `{}` | 无 | ❌ | ❌ 永远不加载 |
> | junction + 手写 bundles | `{}` | 有 | ✅ | ✅ |
>
> 所以要么用 `dsh plugin add`，要么记得**同时**往 `dsh.profile.bundles` 里加一条
> `dsh-agentrouter-connect`。只链目录会得到「装好了但设置页没有这张卡」的静默失败。

> **构建产物才是被加载的东西。** 插件的 `main` 指向 `lib/index.js`，改完 `src/`
> 不跑 `npx tsdown`，运行时执行的仍是旧代码。

> ### ⚠️ 装之前先清掉 `llm-pi-ai` 里的同名 provider
>
> 如果 `~/.dsh/profiles/<profile>/cordis.patch.yml` 里已经有这样一段：
>
> ```yaml
> - id: llm-pi-ai
>   name: "@deepseek-ai/dsh-llm-pi-ai"
>   config:
>     providers:
>       agentrouter:            # ← 这一段必须删掉
>         apiKeyEnv: AGENTROUTER_API_KEY
>         api: openai-responses
>         baseURL: https://ps.air-outer.com/v1
>         models: [...]
> ```
>
> 它会把 `agentrouter` 这个 provider id 占掉。本插件也要注册同名 provider，两个适配器
> 抢同一个 id 时，先注册的那个赢、后注册的直接失败：
>
> ```
> llm-pi-ai (@deepseek-ai/dsh-llm-pi-ai): LlmError:
> an adapter for provider "agentrouter" is already registered
> ```
>
> 实测这条冲突**只会让 `llm-pi-ai` 这一行停用，本插件照常工作**（同一组合下仍返回
> PONG）。但那条声明已经没用了 —— 它声明的是同一个 provider id、同一个端点，而
> `llm-pi-ai` 无法满足中转站的 User-Agent 门禁（会被强制覆盖成
> `deepseek-harness/<版本>`，上游回 `401 unauthorized client`）。所以删掉它更干净：
> 只删 `agentrouter:` 这一段（含其下的 `apiKeyEnv` / `api` / `baseURL` / `models`），
> 保留同级的其他 provider（`sensenova`、`shusheng`、`easy-cliproxyapi` 等）。

### 在桌面版里安装

桌面版（Desktop）的 `desktop` profile 由 Electron 应用独占管理，CLI 会直接拒绝：

```
dsh --profile desktop --dump-config
→ error: profile "desktop" is managed exclusively by the Electron application
```

所以桌面版走应用内的安装入口：

1. 先按上一条删掉 `cordis.patch.yml` 里的重复 `agentrouter` provider。
2. 打开 **设置 → 内置插件 → 插件市场**，或用 **添加插件** 选择本地目录
   `D:\Desktop\projects\dsh-project\dsh-agentrouter-connect`。
3. **完全退出并重启 DSH**（`lib/` 在启动时加载）。
4. 回到 **设置 → 内置插件**，搜索 `AgentRouter` —— 出现
   「**AgentRouter 聚合代理**」卡片即为安装成功；点进去填 API Key。
5. 模型选择器里应能看到 `gpt-6.2-astra` / `gpt-6.2-sol`（来自进程内适配器，
   与 `llm-pi-ai` 那条路由不是同一个来源）。

> 安装是否成功，看的是**插件列表里有没有这张卡**，而不是 `node_modules` 里有没有目录。
> 只有 junction 没有 `dsh.profile.bundles` 条目时，目录在、卡不在。

### 版本要求

`peerDependencies` 用的是**区间**而不是钉死的版本号：

| 依赖 | 区间 |
|---|---|
| `@deepseek-ai/dsh-llm` | `>=0.2.0-rc.2 <0.3.0-0` |
| `@deepseek-ai/dsh-llm-pi-ai` | `>=0.2.0-rc.2 <0.3.0-0` |
| `@earendil-works/pi-ai` | `>=0.87.1 <2.0.0` |

DSH 在启动时会用 `engines.dsh`（若声明）或这些 peer 区间去校验插件与运行时的兼容性。
写成 `"0.2.0-rc.2"` 这种**精确版本**会让插件在 DSH 升到 `0.2.1-rc.2` 时被判定为
「与当前 dsh 不兼容」并在启动时禁用 —— 这正是 0.1.0 版遇到的问题。改用区间后，
同一份构建可以在整个 `0.2.x` 系列里运行。`engines.node` 只约束 Node 版本，不参与这项判定。

已在 **DSH 0.2.2-rc.5** 上实测通过（含 `new LlmError` 收紧为
`BuiltinLlmFailureCode` 这一破坏性变更：本插件只使用内置失败码
`AUTH` / `INVALID_CONFIG` / `TRANSPORT` / `QUOTA` / `RATE_LIMIT` / `SERVER` /
`INVALID_REQUEST` / `INVALID_RESPONSE`，因此在 0.2.2 上照常编译与运行）。

---

## ⚙️ 配置

插件由 Cordis 在启动时加载（见 `cordis.patch.yml`）。设置页在
**「插件」→ AgentRouter 聚合代理**，也可从 bundle 卡片的详情页进入。

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `apiKeyEnv` | 引用名 | `AGENTROUTER_API_KEY` | 密钥的解析来源（环境变量或 `.credentials.yaml` 的 `refs` 段） |
| `proxy` | 文本 | `http://127.0.0.1:7897` | 上游代理；`direct` 表示直连。**不支持 SOCKS**，保存时会校验 |
| `endpoint` | 文本 | `https://ps.air-outer.com/v1` | 中转站端点（国内源站直连可达） |
| `userAgent` | 文本 | 空 → `pi (平台 版本; 架构)` | 客户端标识；留空即官方支持的取值 |
| `customModels` | 勾选列表 | 空 → 中转站实测缓存 → 内置种子表 | 模型 id 列表（界面上是 checkbox，不是文本框） |
| `directEndpoints` | 三选一 | `auto` | `auto` 国内直连其余走代理 / `always` 全部直连 / `none` 全部走代理 |
| `protocolPreference` | 三选一 | `responses-first` | 协议择优策略：`responses-first` / `openai-first` / `anthropic-first` |
| `autoRefreshModels` | 开关 | 开 | 启动时用 `/v1/models` 刷新模型目录 |
| `silentRetry` | 开关 | 开 | 渠道抖动时由适配器内部重发（请求不再绕本地端口） |
| `silentRetryAttempts` | 数字 1–10 | `3` | 单次请求的最大发送次数（含首次） |
| `quotaHint` | 文本 | 见下 | 402 配额错误后追加的提示；留空关闭 |
| `accountTokenEnv` | 引用名 | `AGENTROUTER_ACCOUNT_TOKEN` | 控制台**系统令牌**的解析来源（与推理密钥分开） |
| `accountUserId` | 文本 | 空 | 控制台数字用户 ID，随令牌以 `New-Api-User` 头发送 |
| `dashboardBaseUrl` | 文本 | `https://agentrouter.org` | 控制台备用源站；国内源站被 WAF 拦时切到它（需代理） |

### 两套凭据，别混用

| 凭据 | 用在哪 | 从哪拿 |
|---|---|---|
| **API Key**（`sk-...`） | 推理 `/v1/*` | 控制台「令牌」页创建 |
| **系统令牌** | 官网 `/api/*`（余额/用量/签到/模型） | 「个人设置 → 系统令牌」 |

拿推理的 API Key 去读 `/api/user/self` 会得到：

```
{"success":false,"message":"无权进行此操作，access token 无效"}
```

这不是密钥错了，而是**用错了一套凭据**。两套都在设置卡片里填，都只写不回读。

### 模型列表是勾选的，不是手打的

设置卡片里的模型区是一张**勾选表**，不是文本框：

- 打开卡片会自动拉一次在售列表，也可以点「刷新」重取；
- 每行显示 `模型 id · 协议 · 上下文/输出上限`，勾选的模型才进入模型选择器；
- 中转站已上线但你没勾的模型照样列出（灰一点、不勾）——「上游有」和「在 DSH 里启用」是两个问题；
- 你勾过但中转站当前不在售的模型**保持可见且保持勾选**（标「未在售」），不会因为一次目录抖动就被悄悄删掉。

数据来源优先用控制台的 `/api/user/models`（账号可用模型，需要系统令牌），
没配令牌时回退到 `/v1/models`（只需要推理密钥）。两者都由 Host 半边去取——
中转站按 User-Agent 放行客户端，浏览器发不出那个头。

> **为什么不用文本框？** 中转站目录轮换很快，手打的列表会静默过期：
> 一个多月前写进去的 id 会让模型选择器一直提供早已下线的模型，而不报任何错。

> **为什么没有「逐模型协议」下拉框？** schemastery 拒绝「volatile 字段嵌套在 volatile
> 字段内部」，而按模型覆盖表的键是动态的（`z.dict`），因此它无法作为可热改字段暴露。
> 需要逐模型控制时，直接在 `~/.dsh/agentrouter/config.json` 里写
> `{"modelProtocols": {"gpt-6.2-sol": "openai"}}`，插件每次请求都会读取它。

**配置只有一个来源：设置段（profile 补丁）。** `~/.dsh/agentrouter/config.json` 不再是
任何配置项的第二个来源 —— 它只保存**缓存与覆盖**（中转站实测模型列表、同步时间、
逐模型协议覆盖）。这消灭了「设置页显示 A、插件实际用 B」这类问题：页面显示的值与
请求使用的值由同一份解析结果产生。

环境变量只在设置段没有提供该字段时兜底（`AGENTROUTER_PROXY` / `AGENTROUTER_ENDPOINT` /
`AGENTROUTER_API_KEY` / `AGENTROUTER_ACCOUNT_TOKEN` / `AGENTROUTER_USER_ID`）。

---

## 🔌 HTTP 接口

设置读写全部走宿主原生通道，插件**不注册任何配置接口**。只保留两个**无参数**的诊断接口：

```
POST /plugins/agentrouter/test      # 连通性：GET /v1/models
POST /plugins/agentrouter/console   # 控制台快照：余额/用量/签到/公告/模型
POST /plugins/agentrouter/models    # 在售模型列表（给勾选表用）
```

两者都按当前**已保存**的配置发请求，返回 JSON。之所以需要服务端参与：中转站要求
`User-Agent` 客户端指纹，而浏览器禁止脚本设置该头 —— 由浏览器直接请求必然被判
`401 unauthorized client`；控制台令牌也只存在于服务端凭据域。

两个接口都**不接收**端点、代理、密钥或令牌参数，也不回传任何凭据，因此不存在把
凭据导向任意主机的可能（没有 SSRF 面，也不需要额外鉴权）。

---

## 🔐 密钥存放

1. **推荐**：在设置卡片的「API Key」框里填写。它写入凭据域
   （`~/.dsh/.credentials.yaml` 的 `refs` 段），设置文件里只留引用名。
2. 也可以自己写进 `~/.dsh/.credentials.yaml`：
   ```yaml
   version: 1
   refs:
     AGENTROUTER_API_KEY: sk-...              # 推理
     AGENTROUTER_ACCOUNT_TOKEN: <系统令牌>      # 控制台看板
     AGENTROUTER_USER_ID: "12345"             # 控制台数字用户 ID
   ```
3. 或设置同名环境变量。

旧版本曾把明文密钥写在 `~/.dsh/agentrouter/config.json`。启动时若检测到该副本，
插件会在**凭据域确实已持有密钥**之后才删除它；否则只打印一条提示，绝不丢钥匙。

---

## 📊 官网控制台面板

设置卡片底部有一块「官网控制台」面板，点「刷新」由 **Host 半边**去取（浏览器发不出
中转站要求的 User-Agent，也读不到凭据存储）：

| 数据 | 来源 |
|---|---|
| 余额 / 已用额度 / 请求次数 / 分组 | `/api/user/self` |
| 消耗趋势 + 按模型统计 | `/api/data/self`、`/api/log/self/stat` |
| 今日签到状态 + 奖励金额 | `/api/log/self`（按 **北京时间** 当天判定） |
| 可用模型 | `/api/user/models` |
| 公告 | `/api/status`（**无需凭据**） |

失败不会静默：面板底部会把**每个读取失败的接口**列出来（WAF 质询页、`access token 无效`、
超时等各自区分）。

源站选择：先试国内源站直连，只有**连不上或返回 WAF 页**才切到 `dashboardBaseUrl`
（默认 `agentrouter.org`，走代理）。**401 不切换** —— 那是凭据问题，换源只会把同一次
被拒的请求再发一遍。

> **签到只读不写。** 面板显示「今日是否已签到 / 奖励多少」，但**不会**替你执行签到。
> 真正签到需要账号密码走「退出 → 重新登录」流程（AgentRouter 的当日奖励在登录时发放），
> 且站方开启 Turnstile 人机验证时会失败。要自动化请另行开启。

---

## 🧪 测试

```bash
node test/plugin.test.mjs     # 或 pnpm test
```

54 项，全部离线（对本地 stub 中转站），覆盖：未鉴权即时拦截、无效代理拦截、零本地回环端口验证、取消生成即时中止上游连接防盗刷、Anthropic 思考真签名捕获与回放（无假签名安全降级）、**三种协议的出站线格式**、**Responses 的扁平 item / 扁平工具 / `function_call_output` 回放**、**Responses 的 reasoning item 原样留档与回放**、**`incomplete` → `max-tokens`**、**`response.failed` → error finish**、`strict` 工具保护、静默重试的四种判定与外层防放大、OpenAI / Responses / Anthropic 三协议 SSE 流式增量解析、自适应 thinking budget 约束、代理 scheme 校验、volatile 解包、模型目录同步的幂等性、协议择优、原生适配器契约与动态配置、**控制台客户端的无凭据即拒/跨源切换/北京时区签到边界**、**两套凭据各自独立追踪**、以及「只有无参数诊断接口」这一约束。

> 若 `node --test` 因沙箱禁止子进程而报 `spawn EPERM`，直接 `node test/plugin.test.mjs` 即可。

### 真实中转站冒烟测试

```bash
node scratch/verify-live-final.mjs        # 需要真实密钥
```

直接驱动**已构建的** `lib/index.js` 适配器，对真实中转站跑四类回合：
纯文本、带思考、工具调用、工具结果回放。2026-11-28 实测结果：

```
gpt-6.2-astra  protocol=responses
  text           finish=stop         text="PONG"    usage=in185/out6
  reasoning      finish=stop         text="391"     usage=in238/out29
  tool-call      finish=tool-calls   args={"city":"Paris"}
  tool-roundtrip finish=stop         text="It’s 21°C (70°F) with clear skies in Paris."

gpt-6.2-sol    protocol=responses
  text / reasoning / tool-call / tool-roundtrip  —— 同样四种回合全部通过
```

再往上一层，用**隔离的 DSH profile**（`--from-default-profile headless`）做整机端到端：

```bash
DSH_HOME=<temp> dsh e2e --patch overlay.yml ... "reply with exactly: PONG"
# → PONG，退出码 0
```

---

## 📁 结构

```
src/index.ts        Host 入口：Config schema、apply()、原生适配器注册、诊断路由
src/config.ts       配置解析与持久化、模型目录同步、旧密钥迁移
src/catalog.ts      种子模型表、协议择优（responses / openai / anthropic）、覆盖套用
src/net.ts          undici 传输、代理校验、连通性探测、UA 指纹
src/schema.ts       出站工具 schema 清洗（三种协议形状、严格模式保护）
src/adapter.ts      原生 AgentRouterLlmAdapter（内存直连、三协议流式、方言重发、真签名/加密推理回放、即时中止）
src/client/index.ts 浏览器半边：原生设置卡片
test/               行为测试（50 项，全离线）
scratch/            真实中转站的探针与冒烟脚本（不随包发布）
```
