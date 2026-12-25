import type { RoundCause } from "./step-loop";
export type {
  DetectResult,
  EffortSpecDto,
  GitFileDto,
  GitStatusDto,
  HistoryEntryDto,
  LogEntryDto,
  ModelSwitchDto,
  OfficialLoginSessionDto,
  PortInfoDto,
  PromptDto,
  WorkspaceDiffDto,
} from "./generated/dto.gen";

export interface FileVersion {
  id: string;
  path: string;
  savedAt: string;
  note: string;
  source: string;
  workspaceId: string | null;
  sha256: string;
  size: number;
  gitBlob: string | null;
  saveId: string | null;
  round: number | null;
  cause: RoundCause | null;
}

export interface VersionFile {
  path: string;
  tracked: boolean;
  exists: boolean;
  versions: FileVersion[];
}

export interface FileVersionsDto {
  root: string;
  files: VersionFile[];
}

export interface VersionComparison {
  before: string | null;
  after: string | null;
  beforePath: string | null;
  afterPath: string | null;
}

export interface RuntimeOverrides {
  /** 自定义可执行文件路径（留空自动探测） */
  binaryPath?: string;
  /** 自定义配置目录（按各家官方搬迁环境变量注入，如 CODEX_HOME / CLAUDE_CONFIG_DIR） */
  homeDir?: string;
  /** 附加 CLI 启动参数 */
  extraArgs?: string[];
}

export interface Profile {
  id: string;
  agent: string;
  name: string;
  /** 账号类型：api = 端点+密钥；official = CLI 官方账号登录（P1a），缺省 api */
  accountType: "api" | "official";
  /** API profile explicitly allows no credential, normally for localhost endpoints. */
  noAuth: boolean;
  protocol: string | null;
  /** Grok 专用：API 后端（chat_completions/responses/messages），仅「设为全局默认」写入消费 */
  apiBackend?: string | null;
  baseUrl: string | null;
  /** 可用模型列表，首个为默认 */
  models: string[];
  /** 模型分工：后台小模型 / 子 Agent（只有 Claude Code、Grok、OpenCode 消费）；不设 = 跟主模型 */
  roleModels?: RoleModels;
  /** 附加环境变量，启动时注入，优先级高于 adapter 内置 env */
  extraEnv: Record<string, string>;
  requestPolicy: RequestPolicy;
  /** 密钥尾号提示（如 "···abc1"），用于区分多个 key */
  keyHint: string | null;
  hasKey: boolean;
  /** 最近一次用该配置启动的时间（ISO）；null = 从未使用 */
  lastUsedAt: string | null;
  /** 所属网关；官方账号为 null */
  gatewayId?: string | null;
  /** 该 Agent 所需协议槽未填 */
  slotMissing?: boolean;
  /** 连接状态机细分状态，由后端统一判定 */
  connectionStatus?: string;
  /** 绑定模型相对网关目录的同步状态 */
  modelSyncStatus?: "synced" | "stale" | "missing" | "unknown" | string;
  modelSyncNote?: string | null;
  /** 多官方账号元信息（缺省或 mode="default" = 本机默认 CLI 槽位） */
  officialRef?: OfficialAccountRef | null;
  /** 单条连接运行环境覆盖（自定义程序路径 / 配置目录 / 启动参数） */
  runtimeOverrides?: RuntimeOverrides;
}

export type OfficialAccountMode = "default" | "isolatedDir";

export interface OfficialAccountRef {
  mode: OfficialAccountMode;
  localDirId?: string | null;
  accountHint?: string | null;
  /** 隔离目录模式是否共享主目录的非凭证配置（技能、提示词、设置等），只隔离登录态 */
  shareHome?: boolean;
}

export interface OfficialBindingStatusDto {
  bindingId: string;
  agent: string;
  name: string;
  mode: OfficialAccountMode;
  connected: boolean;
  detail: string | null;
  email: string | null;
  plan: string | null;
  loginCommand: string | null;
  loginEnv: Record<string, string>;
  isolatedDir: string | null;
  shareHome?: boolean;
}

export interface CreateOfficialAccountResult {
  profile: Profile;
  loginCommand: string | null;
  loginEnv: Record<string, string>;
  alreadyConnected: boolean;
}

export type ProbeStatus = "never" | "passed" | "failed";

/** 思考档不可调时的精确原因（由 Rust combo.rs 单算下发，前端据此说人话） */
export type EffortUnavailableReason =
  | "not_thinking"
  | "probe_failed"
  | "toggle_only"
  | "protocol_unsupported"
  | "grok_undeclared"
  | "model_no_levels"
  | "persist_only"
  | "cli_unsupported";

export interface ComboSurfaceDto {
  agent: string;
  agents: string[];
  model: string;
  gatewayId: string | null;
  slot: string | null;
  thinking: boolean;
  vision: boolean;
  /** 确知的上下文窗口；不知道是 null（不画上下文圈，不拿 128K 保守值冒充） */
  context: number | null;
  output: number;
  showNativeEffort: boolean;
  /** 网关勾选的可切换档。空 = 用 CLI 整张档位表。 */
  effortLevels: string[];
  /** 这次启动会注入的开场档；没注入（通道不通 / 没存策略）= null，状态栏不得冒充某一档 */
  launchEffort: string | null;
  injectEffortAllowed: boolean;
  /** `injectEffortAllowed === false` 时的精确原因码 */
  effortUnavailableReason?: EffortUnavailableReason | null;
  injectTemperatureAllowed: boolean;
  injectTopPAllowed: boolean;
  injectMaxTokensAllowed: boolean;
  injectHeadersAllowed: boolean;
  effortReadonly: boolean;
  temperatureReadonly: boolean;
  topPReadonly: boolean;
  maxTokensReadonly: boolean;
  mixedModelsNote: string | null;
  /** 逐字段通道种类并集（inject/persist/tui/unsupported/unknown） */
  channelEffort: string;
  channelTemperature: string;
  channelTopP: string;
  channelMaxTokens: string;
  channelHeaders: string;
  probeEffort: ProbeStatus;
  probeTemperature: ProbeStatus;
  probeHeaders: ProbeStatus;
  probeNote: string | null;
  /** 策略通道形态说明（如 qwen「温度/topP 仅设为全局生效」） */
  policyChannelNote?: string | null;
  missingSlot: boolean;
}

export interface ProtocolSlots {
  anthropic?: string | null;
  openai?: string | null;
  responses?: string | null;
  gemini?: string | null;
  cursor?: string | null;
}

export interface GatewayModel {
  id: string;
  source: string;
  status?: "available" | "stale" | string;
  lastSeenAt?: string | null;
  catalogSlot?: string | null;
  temperature: number | null;
  topP: number | null;
  maxOutputTokens: number | null;
  reasoningEffort: string | null;
}

export interface ProbeRecord {
  slot: string;
  model: string | null;
  urlFp: string;
  keyFp: string;
  streaming: ProbeStatus;
  effort: ProbeStatus;
  sampling: ProbeStatus;
  headers: ProbeStatus;
  basic: ProbeStatus;
  probedAt: string;
  latencyMs?: number | null;
}

export interface SlotProbeSummary {
  slot: string;
  lastLatencyMs: number | null;
  lastProbeAt: string | null;
  lastOk: boolean | null;
}

export interface Gateway {
  id: string;
  name: string;
  noAuth: boolean;
  keyHint: string | null;
  slots: ProtocolSlots;
  headerEnv: Record<string, string>;
  models: GatewayModel[];
  catalogFetchedAt: string | null;
  catalogFromSlot: string | null;
  lastProbe: ProbeRecord[];
  slotProbes?: SlotProbeSummary[];
  revision?: string;
  /** New API 钱包查询用户 ID（非密钥） */
  walletUserId?: string | null;
  /** 系统访问令牌尾号；本体不进前端 */
  walletKeyHint?: string | null;
  /** 兼容选项（没设的字段不出现） */
  compat?: GatewayCompat;
}

/** 网关兼容选项：绑到这个网关的 Agent 启动 / 设为全局时按各自通道注入（gateway_store / agents.rs claude_compat_env） */
export interface GatewayCompat {
  /** 请求超时（秒）：各家写到哪见 profiles.rs GatewayCompat */
  timeoutSecs?: number | null;
  /** 不发实验性请求头：Claude CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS */
  noExperimentalBetas?: boolean;
  /** 不发思考参数：Claude CLAUDE_CODE_DISABLE_THINKING */
  noThinking?: boolean;
  /** 通用余额查询模式：null/缺省 = 仅内置白名单自动查；"newapi" = 任意 New API / One API 兼容站点；"http" = 自定义 HTTP JSON 接口 */
  balanceMode?: "newapi" | "http" | null;
  /** 自定义 HTTP 余额接口 GET URL（balanceMode === "http" 时生效） */
  balanceUrl?: string | null;
}

export interface GlobalDriftDto {
  status: "matches" | "drifted" | "neverWritten" | "error" | string;
  files: string[];
  message: string | null;
  /** 用户在外部（如 Codex 客户端内）切到另一条 Mesa 已有连接时，后端认出的实际生效连接 id */
  activeProfileId?: string | null;
  /** 为 true 表示由外部切到该连接（尚未经 Mesa 重新同步完整辅助项） */
  switchedExternally?: boolean | null;
}

/** Codex 客户端续聊体检（codex_client_continuity）：哪些对话在客户端里接不上、补齐能救几条 */
export interface CodexContinuityDto {
  /** 渠道没定义（客户端报 Model provider not found）的对话数 */
  missingProviderThreads: number;
  /** 模型不在模型目录里（客户端报 This model isn't available）的对话数 */
  missingModelThreads: number;
  /** 补不了：连接已删除或旧版 Mesa 的对话 */
  unfixableThreads: number;
  /** Mesa 以前写下、还存着明文密钥的渠道定义块 */
  plaintextBlocks: number;
  helperMissing: boolean;
}

export interface GatewayUsageRow {
  gatewayId: string;
  gatewayName: string;
  bucket: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number | null;
  costPartial: boolean;
  sessionCount: number;
  agents: string[];
}

export interface ImportV2Result {
  addedGateways: number;
  addedBindings: number;
  skippedSlots: string[];
}

export interface GatewayInput {
  name: string;
  noAuth: boolean;
  slots: ProtocolSlots;
  headerEnv: Record<string, string>;
  compat?: GatewayCompat;
  models: GatewayModel[];
  apiKey: string | null;
  expectedRevision?: string | null;
  /** 明确删除密钥；不发或 false = 不改 */
  clearKey?: boolean;
  /** 前端拉取目录后保存时回传；None = 不改（新建时可带） */
  catalogFetchedAt?: string | null;
  catalogFromSlot?: string | null;
  /** New API 系统访问令牌；空 = 不改。清除走 clear_gateway_wallet_token（带二次确认） */
  walletAccessToken?: string | null;
  /** 空串清空；缺省不改 */
  walletUserId?: string | null;
}

/** 绑定的模型分工（profiles.rs RoleModels）。不设 = 跟主模型（这次启动选的模型） */
export interface RoleModels {
  /** 后台小模型：会话标题、摘要、输入提示这类小任务 */
  small?: string | null;
  /** 子 Agent 模型：主对话派出去的子任务 */
  subagent?: string | null;
  /** Claude 别名显式指向（sonnet / opus / fable → 模型；缺的跟默认）。null / 缺省 = 旧绑定，按名单顺序占槽 */
  slots?: Record<string, string> | null;
  /** 模型在 CLI 选择器里的显示名（模型 id → 名字）；没设用「连接名 · 模型」 */
  displayNames?: Record<string, string>;
}

export interface BindingInput {
  agent: string;
  /** 绑定级显示名；留空时后端回退网关名。 */
  name?: string;
  gatewayId: string | null;
  kind: "api" | "official";
  protocol: string | null;
  apiBackend?: string | null;
  models: string[];
  roleModels?: RoleModels;
  extraEnv: Record<string, string>;
  runtimeOverrides?: RuntimeOverrides;
}

export interface ProfileInput {
  agent: string;
  name: string;
  accountType: "api" | "official";
  noAuth: boolean;
  protocol: string | null;
  apiBackend?: string | null;
  baseUrl: string | null;
  models: string[];
  /** 模型分工；不带 = 不改 */
  roleModels?: RoleModels;
  extraEnv: Record<string, string>;
  requestPolicy?: RequestPolicy;
  /** 明文密钥，仅保存时提交；编辑时留空表示不修改 */
  apiKey: string | null;
  expectedGatewayRevision?: string | null;
  runtimeOverrides?: RuntimeOverrides;
}

/** 请求级策略声明。仅在对应 Agent/协议支持时才会实际生效。 */
export interface RequestPolicy {
  temperature: number | null;
  topP: number | null;
  maxOutputTokens: number | null;
  reasoningEffort: string | null;
  /** Header 名 → 读取值的环境变量名，避免把密钥明文存入 Profile。 */
  headerEnv: Record<string, string>;
}

export interface ModelCapabilityDto {
  model: string;
  thinking: boolean;
  /** 确知才有；null = 不知道 */
  context: number | null;
  tools: boolean | null;
  vision: boolean | null;
  video: boolean | null;
  streaming: boolean | null;
}

/** 模型能力覆盖条目（model-capabilities.json，注册链最高层；api_backend 不进 UI、往返保留） */
export interface ModelCapsOverrideDto {
  prefix: string;
  thinking: boolean | null;
  context: number | null;
  output: number | null;
  vision: boolean | null;
  api_backend: string | null;
}

/** 订阅余量（用量页「订阅余量」卡）：智谱 GLM Coding Plan 先行，窗口名闭集供多供应商复用 */
export interface PlanQuotaWindowDto {
  /** five_hour | weekly | monthly（monthly 为保留位） */
  window: string;
  /** 已用百分比 0-100 */
  usedPercent: number;
  /** 重置时间（毫秒 epoch），null = 未知 */
  resetsAt: number | null;
  /** 已用/总量的绝对值（智谱积分、Kimi 配额点数）；只给百分比的供应商为 null */
  used: number | null;
  total: number | null;
}

export interface PlanResetCardsDto {
  ok: boolean;
  fiveHour: number;
  weekly: number;
  /** 每类最早过期的可用卡（毫秒 epoch）；用卡按它优先消费 */
  fiveHourExpiresAt: number | null;
  weeklyExpiresAt: number | null;
  lastFiveHourResetAt: string | null;
  lastWeekResetAt: string | null;
  error: string | null;
  /** 不分窗口的重置卡（Codex：一张卡重置当下卡住你的那个窗口）；智谱恒 0 */
  general: number;
  generalExpiresAt: number | null;
  /** 此刻能用的张数（Codex 只在额度被卡住后才 > 0）；null = 供应商不报 */
  generalApplicable: number | null;
}

export interface PlanQuotaDto {
  gatewayId: string;
  gatewayName: string;
  /** zhipu | kimi | minimax；官方账号行 claude | codex（gatewayId 为 official:…）。显示名前端映射 */
  provider: string;
  planLevel: string | null;
  ok: boolean;
  error: string | null;
  windows: PlanQuotaWindowDto[];
  /** 只有智谱有重置卡接口；false 时不渲染重置卡行 */
  resetCardsSupported: boolean;
  resetCards: PlanResetCardsDto;
  /** 本条数据时间（毫秒 epoch） */
  queriedAt: number;
  fromCache: boolean;
  /** 「去控制台」地址：后端按供应商与站点（国内 / 国际）给，前端不自己拼 */
  consoleUrl: string;
  /** 若该行对应连接页具体的官方账号绑定，返回 bindingId */
  bindingId?: string | null;
  /** 账号区分副标题（如邮箱/组织名） */
  accountHint?: string | null;
  /** 这一行按设计就没有数据时的说明（不是出错）：这家不提供官方额度、要先配出网代理等，用中性色显示 */
  note?: string | null;
}

/** 网关余额（用量页「网关余额」卡）：New API 预付钱包，与订阅余量并列 */
export interface GatewayBalanceDto {
  gatewayId: string;
  gatewayName: string;
  /** 站点 origin，去钱包拼 `{origin}/wallet` */
  origin: string;
  /** 这个钱包属于哪个账户；同站多网关合并成一张卡的分组键（同站不同账户必须分开） */
  account: string | null;
  /** newapi（显示名前端映射） */
  kind: string;
  ok: boolean;
  error: string | null;
  /** wallet = 账户钱包；token = 这把密钥的额度 */
  source: string;
  /** 这个密钥不限额度（看钱包页才有账户余额） */
  unlimited: boolean;
  /** CNY | USD | TOKENS */
  currency: string;
  remaining: number | null;
  used: number | null;
  total: number | null;
  /** 令牌过期（毫秒 epoch） */
  expiresAt: number | null;
  /** 已保存系统访问令牌 */
  hasWalletToken: boolean;
  /** 这把推理密钥的额度，与钱包并列 */
  tokenRemaining: number | null;
  tokenUsed: number | null;
  tokenTotal: number | null;
  tokenUnlimited: boolean;
  /** 站点上这个令牌的名字（悬停说明用） */
  tokenName: string | null;
  queriedAt: number;
  fromCache: boolean;
}

/** fetch_models 返回：模型列表 + 缓存命中标记 + 拉取时间（RFC3339 本地） */
export interface FetchModelsResultDto {
  models: string[];
  fromCache: boolean;
  fetchedAt: string;
  capabilityMetadataCount: number;
}

/** fetch_gateway_catalog：写入网关目录，并带回本次 /models 里解析到的能力条数 */
export interface FetchGatewayCatalogDto {
  gateway: Gateway;
  capabilityMetadataCount: number;
}

/** 官方账号连接状态（official_account_status，P1a） */
export interface OfficialAccountStatusDto {
  /** 注册表已填该 Agent 的官方账号规格 */
  supported: boolean;
  /** auth 文件检出凭证 */
  connected: boolean;
  /** 检测说明（漏报场景/文件异常） */
  detail: string | null;
  /** 终端内执行的登录命令（含二进制名；不支持时 null） */
  loginCommand: string | null;
  /** 配置文件冲突告警（只含文件名与变量名，不含密钥值） */
  conflicts: string[];
  cleanupSupported: boolean;
  /** 组头登录标签要注入的环境（出网代理；连接 extraEnv 再覆盖） */
  loginEnv: Record<string, string>;
  /** 登录账号的套餐（Pro / Max / Plus / Free …），只在已登录时有；目前 Claude Code / Codex 读得到 */
  plan?: string | null;
  /** 登录账号的邮箱，只放悬停提示不常驻；Claude Code / Codex / Cursor 读得到 */
  email?: string | null;
}

export interface ValidationCheckDto {
  status: "passed" | "failed" | "skipped";
  message: string;
  latencyMs: number | null;
}

export interface ProfileValidationDto {
  ok: boolean;
  checkedAt: string;
  local: ValidationCheckDto;
  cli: ValidationCheckDto;
  api: ValidationCheckDto;
}

export interface GlobalApplyResultDto {
  files: string[];
  validation: ProfileValidationDto;
  /** 同预览的 overrideNotes；一键切换写完用提示条说 */
  overrideNotes: string[];
}

export interface GlobalWriteChangeDto {
  path: string;
  op: string;
  before: string | null;
  after: string | null;
}

export interface GlobalWriteFilePreviewDto {
  path: string;
  tag: string;
  action: string;
  changes: GlobalWriteChangeDto[];
  omitted: number;
}

/** 「外部 CLI 文件已被改过」明细：before = Mesa 写的，after = 磁盘现在的（已脱敏） */
export interface GlobalDriftDetailDto {
  profileId: string;
  files: GlobalWriteFilePreviewDto[];
}

export interface GlobalWritePreviewDto {
  files: GlobalWriteFilePreviewDto[];
  skippedPolicies: string[];
  /** 外部终端里会盖过这次写入的来源（shell 变量、项目级 / 托管配置） */
  overrideNotes: string[];
  restartNote: string;
  scopeNote: string;
}

/** 「看实际会拿到什么」一格：value 为空 = 这一侧不带这一项；via = 落在哪（环境变量 / 参数 / 文件里的键） */
export interface EffectCellDto {
  value: string | null;
  via: string | null;
}

/** 同一项在 Mesa 里启动与设为全局后的对照（effect_preview.rs）；密钥行只给落点与尾号 */
export interface EffectRowDto {
  label: string;
  launch: EffectCellDto;
  global: EffectCellDto;
  differs: boolean;
}

export interface EffectPreviewDto {
  rows: EffectRowDto[];
  launchError: string | null;
  globalError: string | null;
  globalUnchanged: boolean;
  launch: LaunchPlanPreviewDto | null;
  global: GlobalWritePreviewDto | null;
}

/** 启动计划预览：只展示环境变量名称与脱敏参数，不返回密钥值。 */
export interface LaunchPlanPreviewDto {
  agent: string;
  binary: string | null;
  args: string[];
  /** 注入环境变量（名称 + 来源标注）；同键重复属正常（覆盖语义），原样列出 */
  env: { name: string; source: string }[];
  envRemove: string[];
  promptSupported: boolean;
  requestPolicy: RequestPolicy;
  /** 配置 overlay 预览（白名单放行、值里无密文才带原文）；note 交代注不进的字段去向 */
  overlays: { name: string; content: string; note: string | null }[];
  /** agent 级协议/上下文说明行（如 codex 的 Responses 与 catalog 上下文窗口） */
  notes: string[];
}

/** 网关体检探针结果：绕过 CLI 直连端点的裸响应观测（流式/参数透传/Header 接受度） */
export interface GatewayProbeDto {
  ok: boolean;
  model: string;
  checks: ValidationCheckDto[];
}

/** 终端主工作区的显示层；仅运行时状态，不写入标签恢复数据。 */
export type SurfaceMode = "chat" | "terminal";

/** 聊天输入统一发送到当前标签 PTY 后的结果。 */
export interface ChatSendResult {
  error: string | null;
  /** CLI 需要终端专属交互或不支持启动注入，调用方应切回终端。 */
  needsTerminal?: boolean;
}

/** 会话文件同步通道状态。 */
export type SessionSyncState =
  | "detecting"
  | "watching"
  | "waiting"
  | "polling";

/** 单会话累计用量（终端状态栏 token 段） */
export interface SessionUsageDto {
  /** 没命中缓存的输入（各家入库时已拆好） */
  input: number;
  output: number;
  /** 读缓存 / 写缓存：带缓存的长对话里这才是大头，合计要算上 */
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  /** 至少一个模型命中定价表（false = 费用无意义，只显示 token） */
  priced: boolean;
}

export interface TokenUsageDto {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** 接力对话里的一段（某一家的一段原生会话） */
export interface RelaySegmentRef {
  agent: string;
  sessionId: string;
  title: string | null;
  filePath: string;
  updatedAt: string | null;
}

export interface SessionMetaDto {
  agent: string;
  sessionId: string;
  projectPath: string;
  /** 原始会话工作目录；项目路径可能因 worktree 归并为主仓库 */
  cwd?: string | null;
  title: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  filePath: string;
  tokenUsage: TokenUsageDto | null;
  cliVersion: string | null;
  pinned: boolean;
  archived: boolean;
  customTitle: string | null;
  tags: string[];
  /** 源文件是否还在；不在则回放走 pin 快照 */
  alive: boolean;
  /** 接着聊产生的多份文件合并成一条时的文件数（Codex resume、Grok 继续、Claude 桌面版继续）；无链为 1 */
  chainCount: number;
  /** 会话发生在任务工作区（git worktree）里时的工作区名；此时 projectPath 已改写为真实仓库 */
  workspace: string | null;
  /** 工作区名命中项目流水线 steps[].workspaceName 时的步骤名；null 时回落显示 workspace 原名 */
  stepName: string | null;
  /** AI 生成的会话摘要（命中缓存；null = 尚未生成） */
  summary: string | null;
  /** 后端探测到该会话的 CLI 进程仍存活（外部 live；无终端标签可跳转） */
  live: boolean;
  /** 会话来源：普通 CLI 为 cli，Mesa 无头 AI 为 ccode-ai。 */
  source: string;
  /** 后端精确标记的 Mesa 内部 AI 会话。 */
  internal: boolean;
  /** 接力来源（P3 机制四）：该会话接自哪个 Agent 的哪个会话；非接力会话为 null */
  handoffFromAgent: string | null;
  handoffFromSession: string | null;
  /** 归入的话题（卡片 = 对话的文件夹）；后端按项目回填卡片名，卡片删除后两者回落 null */
  taskId: string | null;
  taskName: string | null;
  /** Codex rollout 元信息的 model_provider："ccode" = Mesa 内联 provider 启动的会话，
   *  恢复时只能用带 Base URL 的配置（否则 codex 报 provider not found）；其他 Agent 为 null */
  provider?: string | null;
  /** Mesa profile used to start this session, when the launch was observed by Mesa. */
  profileId: string | null;
  /** 从同一 Agent 的哪条对话中途分出来（原对话分开后还在继续写）；直线接续已合并，不填 */
  forkedFrom?: string | null;
  /** 接力对话（relay.rs apply_relay_chains）：先后用过的几家（按出现先后）；不是接力对话不带 */
  relayAgents?: string[];
  /** 接力对话的各段（列表里只留最后接手那段这一行，其余在这里） */
  relaySegments?: RelaySegmentRef[];
  /** 沉浸阅读区派的精读对话（后端照 Run 记录认）：侧栏默认不列，项目菜单可打开（2026-11-06） */
  reader?: boolean;
  /** 精读对话读的哪篇 PDF；按项目一个的旧精读对话为 null（认不出篇目） */
  readerPdf?: string | null;
  /** 流程对话：这一步在档案卡里排第几（1 起，后端 apply_step_index；2026-11-10 侧栏按步骤分组） */
  stepIndex?: number | null;
  /** 流程对话在这一步里是哪一段（后端照 Run 复用键认）：discuss / work / lane / merge / round（某次开轮开的）；认不出为空 */
  stepRole?: "discuss" | "work" | "lane" | "merge" | "round" | null;
  /** round 的起因（.ccode/step-rounds.jsonl）：rework / followup / fresh / comments / catchup */
  roundKind?: string | null;
  /** 分路的第几路（1 起） */
  laneNo?: number | null;
  /** 这一路写了做完标记 */
  laneDone?: boolean;
  /** 标题是人手改的：侧栏照写，不换成角色名 */
  titleByUser?: boolean;
}

/** 会话瘦身检测结果（session_slim.rs，只读估算；level 由后端按请求体大小判定） */
export interface SlimInspectDto {
  /** false = 不是 Claude Code 会话文件 / 不在白名单内：不显示任何瘦身入口 */
  supported: boolean;
  fileBytes: number;
  /** false = 文件小，没扫描（下面的数字是 0，不代表没有图） */
  scanned: boolean;
  /** 下次请求会带上的截图/文档附件张数（最近一次压缩之后） */
  mediaCount: number;
  mediaBytes: number;
  /** 下次请求体估算字节数 */
  bodyBytes: number;
  level: "ok" | "warn" | "danger";
  /** 按默认保留数可移除多少张 */
  removable: number;
  keep: number;
  recentlyWritten: boolean;
}

export interface SlimApplyDto {
  removed: number;
  kept: number;
  bytesBefore: number;
  bytesAfter: number;
  bodyBefore: number;
  bodyAfter: number;
  backupPath: string;
}

export interface SessionSearchHitDto {
  agent: string;
  sessionId: string;
  score: number;
  snippet: string | null;
  matchedKeywords: string[];
}

/** 一条对话里的一处命中（一条消息算一处）；打开搜索结果时由 locate_session_matches 现算 */
export interface SessionMatchDto {
  /** jsonl 字节偏移 / OpenCode time_created，交给分页接口的 around */
  around: number | null;
  timestamp: string | null;
  role: string;
  snippet: string | null;
  score: number;
}

export interface SessionMatchesDto {
  /** 按对话里的先后顺序 */
  matches: SessionMatchDto[];
  /** 最该先看的那处（整句 > 词最全 > 最早） */
  best: number | null;
  truncated: boolean;
  keywords: string[];
}

export interface SessionSearchResultDto {
  hits: SessionSearchHitDto[];
  /** 还没建好索引的对话条数（后台在建）；>0 时结果可能不全 */
  pending: number;
}

export interface SessionExportKey {
  agent: string;
  sessionId: string;
  filePath: string;
  title: string | null;
  projectPath: string;
  provider?: string | null;
  pinned: boolean;
  customTitle: string | null;
  tags: string[];
  summary: string | null;
}

export interface ImportPreviewEntryDto {
  index: number;
  agent: string;
  sessionId: string;
  title: string | null;
  projectPath: string;
  /** 会话文件里的真实 cwd；工作区会话可能与 projectPath（主仓）不同 */
  cwd: string | null;
  provider: string | null;
  status: "ok" | "needs-path" | "conflict" | "unsupported" | string;
  reason: string | null;
  needsClientRegister: boolean;
}

export interface CodexBindingDto {
  id: string;
  name: string;
  baseUrl: string | null;
  hasKey: boolean;
}

export interface ImportPreviewDto {
  exportedAt: string;
  appVersion: string;
  entries: ImportPreviewEntryDto[];
  codexBindings: CodexBindingDto[];
}

export interface ImportItemReportDto {
  index: number;
  agent: string;
  sessionId: string;
  status: string;
  reason: string | null;
}

export interface ImportReportDto {
  imported: number;
  skipped: number;
  failed: number;
  items: ImportItemReportDto[];
  registerNote: string | null;
}

/** 接力目标（handoff_targets）：各 CLI 的安装与启动注入支持情况 */
export interface HandoffTargetDto {
  id: string;
  installed: boolean;
  /** false（目前仅 kimi）= 无交互注入参数，简报路径需手动发送 */
  promptSupported: boolean;
  /** 有原生分叉：分叉成新对话走 CLI 自己的 fork（整段上下文带过去）；false = 写简报另开 */
  nativeFork: boolean;
  /** 聊天的原生模式下也能整段分叉（经协议） */
  channelFork: boolean;
}

export interface BlockDto {
  /** command / command_output：Claude 斜杠命令、! 命令及其本地输出（sessions.rs claude_command_block） */
  kind: "text" | "thinking" | "tool_use" | "tool_result" | "command" | "command_output";
  text: string;
  toolName: string | null;
  /** 工具结果被 CLI 自己标成出错（Claude 的 is_error；没出错不带这个字段） */
  isError?: boolean;
  /** 工具调用 id（tool_use / tool_result 两头都带，按它配对；来源没有就不带，退回按顺序配对） */
  callId?: string;
  /** 工具结果是「已放到后台」时，会话记录里写着的结局；记录不写的家没有这个字段 */
  taskStatus?: "running" | "completed" | "failed" | "stopped";
}

export interface ChatMessageDto {
  role: string;
  blocks: BlockDto[];
  timestamp: string | null;
  usage: TokenUsageDto | null;
  /** 来源给的消息 id（Claude 行 uuid、Codex 条目 id …）：稳定身份，没有就不带 */
  id?: string;
  /** 写这条回复时 Agent 所在目录（Claude 每行 cwd，它 cd 过就变）：回复里的相对路径按它解析，没有就用会话目录 */
  cwd?: string;
  /** 本条回复实际使用的模型名（来自会话记录；工具行 / 未记录时不带） */
  model?: string | null;
  /** 仅前端乐观消息：上一轮还在生成时发出、CLI 排队待处理（会话文件记下后由解析结果替换，不再带这个标记） */
  queued?: boolean;
}

export interface ConversationPageDto {
  messages: ChatMessageDto[];
  /** 下一页上界：文件会话为字节偏移，OpenCode 为 time_created。 */
  cursor: number | null;
}

/** 任务工作区（§6.10）：一条 ccode/<name> 分支 + 一个 git worktree */
export interface SetupResultDto {
  ok: boolean;
  outputTail: string;
}

export interface WorkspaceDto {
  id: string;
  repoPath: string;
  repoName: string;
  name: string;
  branch: string;
  worktreePath: string;
  baseBranch: string;
  portBase: number;
  status: "creating" | "active" | "archived";
  createdAt: string;
  archivedAt: string | null;
  /** 「合并（保留工作区）」后置位：已合并进基准分支的时间；继续提交后按 ahead>0 隐藏 */
  mergedAt: string | null;
  /** 上游漂移提醒（启发式）：上游步骤晚于本步最后推进时间合并时，回填该上游步骤名 */
  staleUpstream: string | null;
  /** 仅创建时返回：setup 脚本执行结果（失败不阻断创建） */
  setupResult: SetupResultDto | null;
  projectId?: string | null;
}

/** 引用健康检查（check_citation_health）：.md 引用键对照 references.bib 的可解析统计 */
export interface CitationHealthDto {
  totalRefs: number;
  resolved: number;
  missing: string[];
  bibFound: boolean;
}

/** 端口运行时监控（portwatch.rs）：一条 LISTEN 端口及其归属 */
export interface RepoDto {
  path: string;
  name: string;
  /** 该仓库最近一条会话的更新时间；用于“最近项目”稳定排序。 */
  lastActive: string | null;
}

/** 项目级 .ccode/settings.toml 三层合并结果（W2） */
export interface RunScriptDto {
  name: string;
  command: string;
  default: boolean;
}

export interface WsSettingsDto {
  filesToCopy: string[];
  runMode: string;
  setup: string | null;
  archive: string | null;
  run: RunScriptDto[];
}

export type ResearchWorkspaceRef = Pick<WorkspaceDto, "id" | "repoPath" | "worktreePath" | "status">;
export interface ResearchSourceDto {
  root: string;
  projectId: string | null;
  resultVersion: string;
  revision: string;
  warnings: string[];
}

export interface ResearchRunDto {
  id: string;
  workspaceId: string;
  worktreePath: string;
  command: string[];
  entry: string;
  entryRevision: string | null;
  input: string;
  outputDir: string;
  status: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  outputs: string[];
  resultFile: string | null;
  startedAt: string;
  finishedAt: string | null;
  projectId?: string | null;
  resultVersion?: string | null;
  sourceRevision?: string | null;
  sourceChanged?: boolean;
  resultRevision?: string | null;
  runStatus?: string | null;
  verificationStatus?: string | null;
  verificationDetail?: string | null;
}

export interface ResearchAcceptedFile {
  path: string;
  revision: string;
}

export interface ResearchAcceptanceDto {
  verdict: "accept" | "accept_with_conditions" | "return" | string;
  stepName: string;
  workspaceId: string;
  files: ResearchAcceptedFile[];
  conclusionScope: string;
  /** 作者限定的用途：primary 可作主要依据 / background 只作背景；缺省 = 没有限定 */
  intendedUse?: string;
  openBlockers: string[];
  runId: string | null;
  createdAt: string;
  projectId?: string | null;
  resultVersion?: string | null;
  sourceRevision?: string | null;
  sourceRoot?: string | null;
  sourceRunId?: string | null;
}

/** 人工事项（步骤的人机分工清单，声明在 project.toml steps[].human_tasks）：
 *  引擎不识语义（科研语义只进模板），只做文本/路径透传 */
export interface HumanTaskDto {
  /** 一句话说明（checklist 条目文本） */
  title: string;
  /** 引导说明（渠道选项等，只告知不推荐）；空串 = 无 */
  guidance: string;
  /** 交付落点（相对项目根/工作树）：目录（结尾 /）、精确文件、或「目录/通配」；
      空串 = 纯脑力事项，只能手动勾选 */
  target: string;
  /** 时机：before（开工前）| during（并行）| after（收尾） */
  timing: string;
  /** 可选事项：不做也不影响这一步跑完；缺省 false = 必办 */
  optional?: boolean;
  /** 完成判定：exists = 落点出现即检测完成；manual = 必须人工确认；
   * all = 目标通配/清单全部满足；no_placeholders = 文件存在且不含待填占位；
   * decisions_cleared = 裁决清单每条的「裁决：」都已填、且无「待裁决」。 */
  completion?: "exists" | "manual" | "all" | "no_placeholders" | "decisions_cleared";
  /** all 的显式目标总数；缺省时仅对 papers/*.pdf 从 to-fetch.md 推导 */
  expectedCount?: number;
  /** all 的目标清单；每行一个目标，空行与 # 注释行不计数 */
  manifestPath?: string;
}

/** 人工事项派生状态（list_human_task_states）：后端统一计算 done；显式取消会压过落点检测结果。 */
export interface HumanTaskStateDto {
  step: string;
  title: string;
  guidance: string;
  target: string;
  timing: string;
  /** 可选事项：流程线标「可选」，且不计入「N 件待做」 */
  optional?: boolean;
  /** 落点位置检测到文件 */
  detected: boolean;
  /** 落点命中的文件数（v3.97，目录/通配现算、两侧根取 max；未命中/空 target 无此字段） */
  hitCount?: number;
  /** 待获取清单总篇数（v3.97，仅 papers/*.pdf 落点且存在 to-fetch.md 时有） */
  expectedCount?: number;
  /** 后端采用的完成判定口径 */
  completion?: "exists" | "manual" | "all" | "no_placeholders" | "decisions_cleared";
  /** 人手动勾成完成（勾了系统不再追问） */
  manual: boolean;
  /** 人手动取消过。自动完成不得把它勾回来。 */
  explicitCancel: boolean;
  done: boolean;
}

/** import_human_deliverable 返回：复制落位 + 提货单登记结果（登记失败不否决复制） */
export interface ImportDeliverableDto {
  destPath: string;
  destRel: string;
  destRoot: string;
  registered: boolean;
  registerError: string | null;
}

/** 项目知识（project_memory_read）：只收人确认的条目；goalName 在人工请求记下的条目里是分类「已定」「不做」 */
export interface ProjectMemoryDocumentDto {
  revision: string;
  legacyText: string;
  entries: {
    meta: {
      id: string;
      createdAt: string;
      goalName: string;
      sourceVersion?: string | null;
      state: string;
      replaces?: string | null;
      reason: string;
    };
    text: string;
    stalePaths: string[];
  }[];
  projectId?: string | null;
  projectRoot?: string;
  candidates?: {
    id: string;
    createdAt: string;
    updatedAt: string;
    text: string;
    goalName: string;
    scope: "project" | "turn_only";
    sourceLabel: string;
    sourceVersion?: string | null;
    status: string;
    conflict?: {
      targetKind: "memory" | "rule";
      targetId: string | null;
      existingText: string;
      existingSource: string;
    } | null;
    affectedArtifacts?: string[];
    affectedArtifactsTruncated?: boolean;
    resolvedReason?: string | null;
  }[];
  historyBackupsCount?: number;
  affectedArtifacts?: string[];
  affectedArtifactsTruncated?: boolean;
}

/** 项目知识交给 AI 的那一份（project_memory_for_ai；任务书、开对话、项目助手、设置里的预览同一份） */
export interface KnowledgeForAiDto {
  revision?: string;
  lines: string[];
  included: number;
  omitted: number;
  omittedIds: string[];
  stale: number;
  includedItems?: {
    id: string;
    goalName: string;
    text: string;
    sourceVersion?: string | null;
    reason: string;
    createdAt: string;
  }[];
  omittedItems?: {
    id: string;
    goalName: string;
    preview: string;
  }[];
  staleItems?: {
    id: string;
    goalName: string;
    preview: string;
    stalePaths: string[];
  }[];
}

/** 人工请求里的一个选项（「A：选项 —— 后果」） */
export interface HelpOptionDto {
  key: string;
  label: string;
  effect: string | null;
}

/** 人工请求里的一条问题（help_requests.rs 解析固定字段；只有一行的旧写法只有 question） */
export interface HelpItemDto {
  /** 问题原文短哈希：写回答时据此找回这一条 */
  id: string;
  question: string;
  detail: string[];
  /** 指向存在的选项键 */
  recommend: string | null;
  options: HelpOptionDto[];
  fallback: string | null;
  /** 范围 / 数据 / 对外 / 花钱 / 人写的内容 / 保护路径 / 一般 */
  category: string;
  refs: string | null;
  /** 人在 Mesa 里的回答（文件里的「已答：」行） */
  answer: string | null;
  /** 交给 Agent 的时间（「已送：」行） */
  sent: string | null;
  /** 人点了「以后同类照此办」记进项目知识的类别 */
  remembered?: string | null;
}

/** agent 人工请求（.ccode/help-wanted.md 约定文件，list_help_requests 返回） */
export interface HelpRequestDto {
  /** 来源根（工作树根或主仓根） */
  root: string;
  workspaceId: string | null;
  workspaceName: string | null;
  repoName: string;
  /** 项目根：「以后同类照此办」记进这里的项目知识 */
  repoPath: string;
  items: HelpItemDto[];
}

/** 提货单 artifacts.yaml 条目（§11.3 机制五）：产物本体不进 git，清单随分支提交传递 */
export interface ArtifactEntryDto {
  name: string;
  /** 绝对路径 */
  path: string;
  /** md5 hex */
  hash: string;
  size: number;
  /** 产出工作区名 */
  producedBy: string;
  createdAt: string;
}

/** 工作区健康度（ReadyToMerge 判定输入，W3） */
export interface WorkspaceHealthDto {
  uncommitted: boolean;
  ahead: number;
  behind: number;
  /** 与 base 是否冲突；无法判定时为 null */
  conflict: boolean | null;
  /** 冲突文件清单（conflict 为 true 时非空） */
  conflictFiles: string[];
  /** 主仓库未停在基准分支 */
  mainOffBase: boolean;
  /** 主仓库有未提交改动 */
  mainDirty: boolean;
  trialMergeEligible?: boolean;
  /** 冲突现场已落后基准（MERGE_HEAD ≠ 基准 tip），需重新同步后再选边 */
  staleBase: boolean;
  readyToMerge: boolean;
  worktreeHead?: string | null;
  gitdirDetached?: boolean;
  /** 持久恢复记录需要补记；重新打开项目仍可找回。 */
  ledgerPending?: boolean;
  /** 上次 git 操作留下的锁文件（主文件夹或工作区），够旧才算 */
  staleLock?: boolean;
  /** 主文件夹里没做完的 git 操作：merge / rebase / cherry-pick / revert */
  mainUnfinished?: string | null;
  /** 主文件夹当前分支（detached 时为 "HEAD"） */
  mainBranch?: string;
}

/** 产物待核验（收件箱）：活跃工作区绑定步骤的预期产物已全部产出且够新 */
export interface PendingArtifactDto {
  workspaceId: string;
  workspaceName: string;
  repoName: string;
}

export interface WorkspaceDriftIssueDto {
  code:
    | "creating_incomplete"
    | "repo_missing"
    | "branch_missing"
    | "worktree_missing"
    | "worktree_unregistered"
    | "worktree_branch_mismatch"
    | "archived_worktree_present"
    | "merge_in_progress";
  message: string;
}

export interface WorkspaceDriftDto {
  healthy: boolean;
  issues: WorkspaceDriftIssueDto[];
  canRemount: boolean;
  canRelocate: boolean;
  canMarkArchived: boolean;
  canCleanRecord: boolean;
  canResolveMerge: boolean;
}

/** git 提交/推送的分阶段结果；push 失败时 committed 仍为 true。 */
export interface GitCommitResultDto {
  committed: boolean;
  pushed: boolean;
  failedPhase: "push" | null;
  message: string;
  output: string;
  /** 提交短哈希（rev-parse --short HEAD；取不到为 null） */
  hash: string | null;
}

/** 本地合并/归档的分阶段结果；归档失败时 merged 仍为 true。 */
export interface WorkspaceDeliverableReviewDto {
  candidateId?: string;
  token: string;
  workspaceId: string;
  projectRoot: string;
  payloadDir: string;
  /** skipped = 人在评审页勾掉、不带回项目（留在工作区）；required = 流程要用、不能勾掉（预期产物与 papers/） */
  files: { path: string; size: number; sha256: string | null; disposition: "copy" | "protected" | "conflict" | "too_large" | "tracked" | "skipped"; required?: boolean }[];
}

export interface WorkspaceMergeResultDto {
  merged: boolean;
  archived: boolean;
  failedPhase: "state" | "archive" | null;
  message: string;
  output: string;
  versionId?: string | null;
  reviewedSha?: string | null;
  ledgerWritten?: boolean;
  salvage?: { copied: string[]; conflicts: string[]; skippedProtected: string[]; failed: string[] };
}

/** 推送分支/创建 PR 的分阶段结果。 */
export interface WorkspacePrResultDto {
  pushed: boolean;
  prCreated: boolean;
  prUrl: string | null;
  failedPhase: "push" | "pr" | null;
  message: string;
}

/** 技能库条目（技能页）：apps 记录各 Agent 的应用开关 */
export interface SkillDto {
  id: string;
  name: string;
  description: string;
  /** 可顶替的内置技能位（闭集=内置技能名；frontmatter provides 声明，list 时现算） */
  provides?: string[] | null;
  /** 人点选让它顶替的内置技能位（已并进 provides；没有时后端省略） */
  pickedSlots?: string[];
  /** 合成溯源（「AI 优化另存」记录源技能名单；纯展示，不做运行时依赖） */
  derivedFrom?: { name: string; digest?: string | null }[] | null;
  /** builtin | ccode（Mesa 新建）| local（本地导入；旧数据含早期自建）| zip | github | discovered */
  source: string;
  repo: string | null;
  repoRef: string | null;
  repoSubdir: string | null;
  sourceRevision: string | null;
  apps: Record<string, boolean>;
  installedAt: string;
  /** 用户自定义分类（null = 未分类；内部列表分组字段） */
  category: string | null;
  /** 用户自定义标签（名称后展示的小 pill，最多 4 个；旧数据无此字段时用 ?? [] 兜底） */
  tags?: string[];
  /** 内容已与库版本不一致的副本（所在 Agent id 列表；空 = 无漂移） */
  /** 副本过期的 agent（后端空数组时省略该字段） */
  staleCopies?: string[];
  /** 各 Agent 的分发形态（"symlink" | "copy"；仅启用的 Agent 有键） */
  appModes?: Record<string, string>;
  /** SKILL.md 正文提及 MCP 工具/服务器（后端内容扫描，serde camelCase） */
  mentionsMcp: boolean;
  /** SKILL.md frontmatter 声明的产物路径（目录带尾斜杠，list 时现算）；空/缺 = 未声明，不参与产物冲突检测 */
  outputs?: string[];
  /** SKILL.md frontmatter 声明的读取路径（口径同 outputs，list 时现算） */
  inputs?: string[];
  /** true = inputs/outputs 来自正文推断而非 frontmatter 声明（外部技能常见；提示按「推断」口径） */
  interfaceInferred?: boolean;
  /** 库目录内容摘要（list 时现算）：执行快照/项目上下文按它记录技能版本 */
  contentDigest?: string | null;
  /** ◈ 优化「原地改」留了底、还没验收（list 时现算）：changed = Agent 已改过、可看对照 */
  optimizeReview?: { startedAt: string; changed: boolean } | null;
}

/** begin_skill_optimize 返回（先留底）：SKILL.md 绝对路径 + 技能库目录（◈ 优化开终端的 cwd） */
export interface SkillPathDto {
  mdPath: string;
  dir: string;
}

export interface SkillImportConflictDto {
  name: string;
  existingId: string | null;
  source: string;
  updateAvailable: boolean;
}

export interface SkillImportResultDto {
  added: string[];
  updated: string[];
  skipped: string[];
  conflicts: SkillImportConflictDto[];
}

export interface SkillUpdateDto {
  id: string;
  updateAvailable: boolean;
  currentRevision: string | null;
  latestRevision: string | null;
  message: string;
}

/** 未被纳管的已发现技能（各 Agent 目录里已存在但不在库中） */
export interface DiscoveredSkillDto {
  name: string;
  description: string;
  path: string;
  fromAgent: string;
}

/** 用量统计（统计页） */
export interface UsageCardsDto {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  sessions: number;
  /** 计费范围（不含官方账号与内部活动）内已计价模型的份额合计 */
  costUsd: number | null;
  /** true = 计费桶里另含未计价模型的用量，costUsd 只是已计价份额 */
  costPartial: boolean;
  /** 计费范围内已计价模型的缓存读相对全价输入省下的钱；无定价缓存为 null */
  cacheSavingsUsd: number | null;
  /** 含官方订阅在内的全部非内部用量按官方价推算的缓存节省金额；无定价缓存为 null */
  cacheSavingsAllUsd?: number | null;
  /** 官方账号（订阅制）用量的 token 量：单列展示，不计入费用 */
  officialTokens: number;
  /** 内部活动（无头 AI / 定时巡检）的 token 量：单列展示，不计入费用 */
  internalTokens: number;
}

export interface UsageTrendDayDto {
  day: string;
  costUsd: number | null;
  costPartial: boolean;
  hasUsage: boolean;
}

export interface UsageTrendDto {
  days: UsageTrendDayDto[];
  rateUsdCny: number;
}

export interface UsageTopSessionDto {
  agent: string;
  sessionId: string;
  projectPath: string;
  title: string | null;
  tokens: number;
  costUsd: number | null;
  costPartial: boolean;
}

/** 活跃度热力图的单日行：四列主量只计非 internal（官方订阅计入）；
 *  official/internal 子计量仅供「显示内部活动」开关做展示层注记 */
export interface UsageActivityDayDto {
  /** 本机时区日期 YYYY-MM-DD；只出现有行的天，年份窗口零填由前端做 */
  day: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** 当天非 internal 不重复会话数 */
  sessions: number;
  /** 其中官方订阅份额（四类合计），不参与计费 */
  officialTokens: number;
  /** 内部活动四类合计：不进格子着色与连续天数 */
  internalTokens: number;
  internalSessions: number;
  /** 与 usage_trend 同口径：无可计费行记 0，全未计价为 null（显示 ~） */
  costUsd: number | null;
  costPartial: boolean;
}

/** 全历史非零日序列：翻年/streak/开关全部前端推导，零重查 */
export interface UsageActivityDto {
  /** 查询时刻的本机日期（前端年份窗口与「今天」宽限的唯一今天出处） */
  today: string;
  /** 最早有记录的日子；空库为 null（区块不渲染） */
  firstDay: string | null;
  days: UsageActivityDayDto[];
  /** 增量索引刷新失败但返回了已建索引数据 */
  stale: boolean;
  /** 冷启动兜底：重建超预算仍在后台跑、先返回了旧数据（后台刷完发事件补拉） */
  refreshing: boolean;
}

/** 按 Agent 的单日分解（四类合计；非 internal） */
export interface UsageDayAgentRowDto {
  agent: string;
  tokens: number;
  sessions: number;
}

/** 点格下钻的当日会话行：标题出站前已脱敏；无自定义名为 null（前端回落扫描标题/短 id） */
export interface UsageDaySessionDto {
  agent: string;
  sessionId: string;
  title: string | null;
  projectPath: string;
  tokens: number;
  official: boolean;
  internal: boolean;
  /** 仅可计费会话有估算费用；订阅/内部会话为 null */
  costUsd: number | null;
  costPartial: boolean;
}

/** 点格下钻：当日总量 + 按 Agent 分解 + 会话列表 */
export interface UsageDayDetailDto {
  day: string;
  totals: UsageActivityDayDto;
  /** tokens 降序 */
  byAgent: UsageDayAgentRowDto[];
  /** 四类合计降序，internal 沉底 */
  sessions: UsageDaySessionDto[];
}

/** 按 Agent 拆分的年矩阵（筛选胶囊用） */
export interface UsageActivityAgentsDayDto {
  day: string;
  byAgent: UsageDayAgentRowDto[];
}

export interface UsageActivityAgentsDto {
  year: number;
  /** 该年出现过的非 internal agent（按年总量降序） */
  agents: string[];
  days: UsageActivityAgentsDayDto[];
}

export interface AgentUsageDto {
  agent: string;
  tokens: number;
  cacheRead?: number;
  cacheWrite?: number;
  sessions?: number;
  costUsd: number | null;
  costPartial: boolean;
  /** 统计范围内该 Agent 用过的不同模型数 */
  modelCount: number;
  /** 官方账号（订阅制）用量：不按量计费，费用栏显示「订阅」 */
  official: boolean;
}

export interface ProjectUsageDto {
  projectPath: string;
  tokens: number;
  sessions: number;
  costUsd: number | null;
  costPartial: boolean;
  /** 后端登记的来源，例如 cli / ccode-ai。 */
  source: string;
  internal: boolean;
  /** 官方账号（订阅制）用量：不按量计费，费用栏显示「订阅」 */
  official: boolean;
}

export interface ModelUsageDto {
  model: string;
  input: number;
  output: number;
  costUsd: number | null;
  costPartial: boolean;
  source: string;
  internal: boolean;
  /** 官方账号（订阅制）用量：不按量计费，费用栏显示「订阅」 */
  official?: boolean;
}

/** 任务成本：usage 落在某工作区 worktree 内的部分按工作区成桶 */
export interface WorkspaceUsageDto {
  workspaceName: string;
  /** 所属项目（仓库）名 */
  repoName: string;
  tokensIn: number;
  tokensOut: number;
  /** 已计价模型份额合计；全部不明价为 null（显示 ~） */
  cost: number | null;
  costPartial: boolean;
  /** 统计范围内用过的不同模型数 */
  models: number;
  internal: boolean;
  /** 官方账号（订阅制）用量：不按量计费，费用栏显示「订阅」 */
  official: boolean;
}

/** 按天的 token 与费用（升序）：统计页趋势线用 */
export interface UsageDayDto {
  /** 本机日期 YYYY-MM-DD */
  day: string;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  sessions?: number;
  costUsd: number | null;
  costPartial: boolean;
}

export interface UsageDailyAgentPointDto {
  day: string;
  agent: string;
  tokens: number;
  totalTokens: number;
  costUsd: number | null;
  costPartial?: boolean;
}

export interface UsageStatsDto {
  cards: UsageCardsDto;
  daily: UsageDayDto[];
  dailyByAgent?: UsageDailyAgentPointDto[];
  availableAgents?: string[];
  availableProjects?: string[];
  byAgent: AgentUsageDto[];
  byProject: ProjectUsageDto[];
  byModel: ModelUsageDto[];
  /** 按工作区/任务归因的成本（仅含命中工作区的用量，按 token 降序） */
  byWorkspace: WorkspaceUsageDto[];
  /** 美元→人民币汇率（官方价换算用，默认 7.2） */
  rateUsdCny: number;
}

/** Zotero 进料口（只读适配器，不做文献库）：探测结果 */
export interface ZoteroCollectionDto {
  id: number;
  name: string;
  /** 该分类下的条目数（不含附件与笔记） */
  count: number;
}

export interface ZoteroLibraryDto {
  dbPath: string;
  storageDir: string;
  collections: ZoteroCollectionDto[];
  /** 全库条目数（含未分类） */
  total: number;
}

export const AGENTS = [
  { id: "claude-code", label: "Claude Code", binary: "claude" },
  { id: "codex", label: "Codex", binary: "codex" },
  { id: "gemini", label: "Gemini CLI", binary: "gemini" },
  { id: "qwen", label: "Qwen Code", binary: "qwen" },
  { id: "opencode", label: "OpenCode", binary: "opencode" },
  { id: "kimi", label: "Kimi Code", binary: "kimi" },
  { id: "codebuddy", label: "CodeBuddy", binary: "codebuddy" },
  { id: "cursor", label: "Cursor", binary: "cursor-agent" },
  { id: "grok", label: "Grok Build", binary: "grok" },
  { id: "agy", label: "Antigravity CLI", binary: "agy" },
] as const;

/** 多协议 Agent 的协议选项与默认值（其余 Agent 返回 null，profile 不存协议） */
export const AGENT_PROTOCOLS: Record<string, { options: string[]; default: string }> = {
  qwen: { options: ["openai", "anthropic"], default: "openai" },
  kimi: { options: ["kimi", "anthropic", "openai"], default: "kimi" },
};

/** 项目注册表条目（§11.4 P1b；app.db projects 表） */
/** 项目默认给某家 Agent 的预设（projects 表 default_presets） */
export interface ProjectDefaultPreset {
  effort?: string | null;
  permissionTier?: "ask" | "auto" | "full" | null;
}

export interface ProjectDto {
  /** 稳定身份（uuid，存 project.toml 顶层 id 行，跟随文件夹移动）；空串 = 旧项目尚未分配 */
  id?: string;
  /** canonical 绝对路径，注册表主键 */
  path: string;
  name: string;
  createdAt: string | null;
  lastOpenedAt: string | null;
  /** research / coding / office；缺省 research */
  workMode?: string;
  /** 项目级默认 Agent；密钥与 profile 不落在项目注册表。 */
  defaultAgent?: string | null;
  /** Agent id → 项目默认 profile id；只保存引用。 */
  defaultProfiles?: Record<string, string>;
  /** Agent id → 本项目在该默认连接里选用的模型。空 = 用连接名单的第一个。 */
  defaultModels?: Record<string, string>;
  /** Agent id → 项目默认的思考强度与权限预设（权限只有 ask / auto / full）；专属绑定没设的入口用它 */
  defaultPresets?: Record<string, ProjectDefaultPreset>;
  /** 槽位 → 专属绑定（固定用途单独指一条连接+模型+可选思考/权限预设，agent 跟随连接；键见
   *  project-agents.ts READER_BINDING_SLOT 等，与后端 PROJECT_AGENT_BINDING_SLOTS 同源） */
  taskBindings?: Record<
    string,
    {
      profile: string;
      model?: string | null;
      effort?: string | null;
      permissionTier?: "discuss" | "ask" | "auto" | "full" | null;
    }
  >;
  /** R09：项目归档时间（ISO）；非空表示已从常用项目收起，仍可搜索与只读浏览，恢复时不自启付费计划 */
  archivedAt?: string | null;
}

/** 档案卡 .ccode/project.toml 的资源条目 */
export interface ProjectResourceDto {
  name: string;
  path: string;
  /** paper | dataset | reference | other */
  type: string;
  readonly: boolean;
  note: string;
}

export interface ProjectStepRunDto {
  name: string;
  command: string;
  default: boolean;
  /** Windows 上给 Agent 的 PowerShell 写法（command 是 bash 写法）；只进 TASK.md，人点运行仍走 Git Bash */
  commandWindows?: string;
}

/** 步骤决策项（模板预置的「开工前要拍板的选择题」）：答案可枚举的走这里——点一下就答完，
 *  不开会话；真正开放、需要来回讨论的留在 discussionSeeds。同样不进 TASK.md：
 *  答案选定后写进任务书草稿，草稿才是开工合同 */
/** 任务包参数（2026-11-03）：options 非空 = 下拉选择，否则自由填写；value 在包里是默认值、在项目里是取值 */
export interface StepParamDto {
  key: string;
  label: string;
  value: string;
  help: string;
  options: string[];
  /** 空 = 文字（options 非空即下拉）；number 数字 / bool 是否 / path 项目内文件夹 / file 项目内文件（2026-11-04） */
  kind?: string;
}

/** 任务包核验脚本（第三期）：脚本在某个技能目录里，结果写 .ccode/checks/pack-<包>-<名>.jsonl，「通过」降为待你判断 */
export interface StepCheckDto {
  name: string;
  skill: string;
  /** 技能目录内的相对路径，如 scripts/qc_check.py */
  script: string;
  description: string;
}

/** 任务包带的触发：schedule 按时间；folder / radar / phone 是事件规则（mode 缺省 record 只记录） */
export interface PackTriggerDto {
  name: string;
  kind: string;
  skill: string;
  frequency: string;
  weekday: number | null;
  intervalHours: number | null;
  hour: number;
  minute: number;
  folder: string;
  exts: string[];
  mode: string;
}

/** 我的任务（task_packs.rs list_task_packs） */
export interface TaskPackDto {
  id: string;
  name: string;
  description: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  params: StepParamDto[];
  steps: ProjectStepDto[];
  /** 随包的用户技能 */
  skills: string[];
  /** 可选的触发：加进项目时勾选一并建 */
  trigger?: PackTriggerDto | null;
  /** 从内置模板另存的「我的版本」：记基于哪个内置与当时的内置步骤原样（第四期） */
  basedOn?: PackBasedOnDto | null;
  /** 从别人的 zip 导入、带的文件还没在加进项目前确认过 */
  imported: boolean;
  /** 随包技能里 SKILL.md 以外的文件（skills/<技能>/<相对路径>） */
  scripts: string[];
  /** 加进项目时带上的项目规则与全局设定（内置另存为我的版本时带上；「名称：（提示）」是待填空位） */
  projectSettings: string[];
  /** 推荐配的 MCP（每条「名字：用途」）：只列给人看，不自动安装（2026-11-04） */
  mcp?: string[];
  /** M3 统一「我的团」可选成员段（[[members]]） */
  members?: PackMemberDto[];
  /** M3 统一「我的团」可选协作桌段（[desk]） */
  desk?: PackDeskDto | null;
}

export interface PackMemberDto {
  id: string;
  name: string;
  roleInstruction: string;
  agentId: string;
  model: string;
  effort: string;
  readonly: boolean;
  canCommand: boolean;
  blind?: boolean;
}

export interface PackDeskSlotDto {
  alias: string;
  agentId: string;
  profileId: string;
  model: string;
  effort: string;
  canCommand: boolean;
  blind?: boolean;
  readonly: boolean;
  roleInstruction: string;
}

export interface PackDeskDto {
  mode: string;
  allowAllCommand: boolean;
  slots: PackDeskSlotDto[];
}

/** 我的版本基于哪个内置模板；steps 是另存时内置步骤原样，前端拿来算「内置有更新」 */
export interface PackBasedOnDto {
  template: string;
  templateName: string;
  /** 投稿与返修模板的分支与轮次；其他模板为空 / 0 */
  mode: string;
  round: number;
  steps: ProjectStepDto[];
}

/** 一步按数据分几路（2026-11-03 协作四期，project.toml [steps.fan_out]；fan_out.rs） */
export interface StepFanOutDto {
  /** 项目内 JSON 文件（数组或对象里第一个数组） */
  items: string;
  /** 「字段=值」，空 = 全要 */
  filter: string;
  key: string;
  label: string;
  per: number;
  max: number;
  /** 每路只许写什么（白话） */
  own: string;
  /** 收尾一路要做的事 */
  merge: string;
}

export interface FanOutItemDto {
  seq: number;
  key: string;
  label: string;
}

export interface FanOutPlanDto {
  total: number;
  lanes: FanOutItemDto[][];
}

/** 留话（mail_list，project_mail.rs）：一段工作给另一段的话，或人在项目助手/私聊里留的话 */
export interface ProjectMailDto {
  id: string;
  at: string;
  /** 发话的 Run；人在工作台留的是 "you" */
  fromRun: string;
  fromLabel: string;
  fromAgent: string;
  toRun: string;
  toLabel: string;
  text: string;
  /** pending 等送 | delivered 已送进对话 | withdrawn 人撤回了 */
  status: "pending" | "delivered" | "withdrawn";
  deliveredAt: string | null;
  /** 收话方还开着 */
  toOpen: boolean;
  /** 两段工作你没插手时已来回到上限（project_mail.rs RELAY_CAP）：先不送，等你点「接着送」 */
  held?: boolean;
}

/** 导入任务包预览（preview_task_pack_import）：人看过、确认才装 */
export interface PackImportPreviewDto {
  token: string;
  pack: TaskPackDto;
  issues: PackIssueDto[];
  /** new 会装 | same 库里有、一样 | differs 库里有同名但不一样：用库里那份 */
  skills: { name: string; status: "new" | "same" | "differs" }[];
  /** 随包的全部文件；text 为空 = 二进制或太大 */
  files: { path: string; size: number; text: string | null }[];
  ignored: number;
}

/** 任务包机器校验的一条（task_packs.rs check_pack）：block 拦下不让存，warn 只提醒 */
export interface PackIssueDto {
  level: "block" | "warn";
  /** 哪一步；整包的问题为空 */
  step: string | null;
  message: string;
}

/** 跟 AI 写的任务草稿（<项目>/.ccode/pack-drafts/<id>/，不进 git） */
export interface PackDraftDto {
  id: string;
  name: string;
  dirRel: string;
  packRel: string;
  updatedAt: string;
  /** 内置技能名（简报 {skill:锚名} 的闭集） */
  anchors: string[];
  /** 本机库里的用户技能 */
  userSkills: string[];
}

export interface PackDraftCheckDto {
  pack: TaskPackDto | null;
  issues: PackIssueDto[];
  /** pack.toml 还没写或写法不对 */
  parseError: string | null;
}

/** 从我的任务加进项目的结果 */
export interface AddPackResultDto {
  appended: number;
  skipped: string[];
  renamed: { name: string; from: string; to: string }[];
  /** 这次新装进技能库的随包技能（没分发给任何 Agent） */
  skillsAdded: string[];
  /** 触发建了什么 / 为什么没建；没带触发或没勾为空 */
  triggerNote?: string | null;
}

export interface StepDecisionDto {
  /** 问题（短句，不带问号） */
  q: string;
  /** 可选答案，首项即推荐值（「全部用推荐值」按首项一键应用）；后端保证非空 */
  options: string[];
}

/** 档案卡流水线步骤：工作区名/简报/技能/预期产物/人工事项均为可编辑预设 */
export interface ProjectStepDto {
  name: string;
  workspaceName: string;
  brief: string;
  expectedArtifacts: string[];
  /** 人可核对的内容级验收条件；路径存在只是最低门槛。 */
  acceptanceCriteria?: string[];
  /** 决策暂停：auto_continue | soft_pause | hard_pause */
  decisionMode?: "auto_continue" | "soft_pause" | "hard_pause" | string;
  /** 结构化输入依赖；相对项目根路径或上游提货单路径。缺省兼容旧配置。 */
  inputs?: string[];
  /** 可选输入：存在则读取，不存在不阻断步骤。 */
  optionalInputs?: string[];
  /** 输入二选一/多选一组：每组至少满足一项即可。 */
  anyOfInputs?: string[][];
  skills: string[];
  /** 必须执行的技能子集；未列出的挂载技能按可选处理。 */
  requiredSkills?: string[];
  run: ProjectStepRunDto[];
  /** 资源绑定：[[resources]] 条目的 path；空/缺省 = 绑定全部资源（向后兼容旧后端与旧配置） */
  resources?: string[];
  /** 人工事项（人机分工清单）；缺省 = 无（向后兼容旧后端与旧配置） */
  humanTasks?: HumanTaskDto[];
  /** 讨论种子（模板预置的「开工前建议想清楚的问题」）：卡片区按步骤列出，点击即聊；不进 TASK.md */
  discussionSeeds?: string[];
  /** 决策项（可枚举的拍板点，点选即答）；缺省 = 无（向后兼容旧后端与旧配置） */
  decisions?: StepDecisionDto[];
  /** 这一步主要由谁出场：ai（AI 干活，你验收）| you（要你出场）| both（协作）；缺省 ai。
   *  只供内部判断这一步是否露出「请几家 AI 研讨」，不在步进器与步骤卡上画视觉标签（2026-11-23） */
  role?: string;
  /** 「这一步要先拍板文献从哪来」（模板声明）：流程线「定方向」节点里出现
   *  文献来源选择器 + 就地导入入口，答案写 config.litSource。
   *  与 decisions 分属两类——decisions 写草稿只做记录，这条写项目配置且带动作 */
  asksLitSource?: boolean;
  /** 从哪个任务包加进来的（包 id；只作溯源） */
  pack?: string;
  /** 任务包参数（定义连同取值）；文字里的 {param:键} 拼任务书时替换 */
  params?: StepParamDto[];
  /** 任务包核验脚本：任务书「本步核验」叫 Agent 跑 */
  checks?: StepCheckDto[];
  /** 按数据分几路（协作四期）：开工弹层勾选才分 */
  fanOut?: StepFanOutDto | null;
  /** 预置完成：产物已在主仓（示例课题检索步），步进器视为已完成。真建了工作区后以工作区为准 */
  seedComplete?: boolean;
}

export interface TaskDraftDto {
  relPath: string;
  text: string | null;
  revision: string | null;
}

export interface ProjectConfigDto {
  /** 课题主题：一键开步写进 TASK.md「课题主题」段；可空 */
  topic?: string | null;
  /** 项目规则：贯穿全程的决定（综述角度/篇幅/读者/文风，以及默认行为规则）。
   *  每条一行；随 Context Pack / TASK.md 下发。 */
  settings?: string[];
  /** 人在规则编辑器里保存过完整列表。未置位时启动仍补工作方式默认规则。 */
  rulesOwned?: boolean;
  /** 验收写回时拒绝覆盖的相对路径（目录或文件）。有研究步骤的科研不在界面展示。 */
  protectedPaths?: string[];
  artifactDir: string;
  resources: ProjectResourceDto[];
  steps: ProjectStepDto[];
  /** 「不使用研究流程」显式标记：true = 隐藏模板引导横幅；选 true 时同时清空步骤表。选模板后后端自动清回 false */
  pipelineOptOut?: boolean;
  /** 文献来源：search（默认，让 Agent 系统检索）| zotero | folder。
   *  后两者 = 用户已有文献库，TASK.md 会加「文献来源」段把检索步骤降级为「盘点 + 查漏补缺」。
   *  缺省 = search（向后兼容旧后端与旧配置） */
  litSource?: string;
  /** 投稿流程分支：initial = 首投，revision = 返修。缺省表示尚未选择。 */
  submissionMode?: "initial" | "revision";
  /** 当前返修轮次；首投不使用。 */
  submissionRound?: number;
  /** 文献雷达筛选：新命中展示与推送计数按期刊指标过滤；null/全空 = 不筛选 */
  litWatchFilter?: LitWatchFilterDto | null;
  /** 项目技能池（技能库 name）：仅无流程科研 / 办公 / 编程进上下文包；有研究步骤的科研不用此字段 */
  skills?: string[];
  /** 工作方式：research / coding / office；缺省 research */
  workMode?: string;
  /** 对话注入：＋新对话 / 问 AI 的 session 包开关。auto = 自动生成（缺省）；
   *  custom = 按模板（占位符开对话时填入）；off = 不注入。
   *  只管 session 包；开工/验收后写入/编程车道 goal 的目标包不受影响。 */
  sessionInjectionMode?: "auto" | "custom" | "off";
  /** 自定义模板全文；空 = 未编辑（按 auto 处理）。占位符清单见 project-context.ts SESSION_TEMPLATE_VARS。 */
  sessionInjectionTemplate?: string;
}

export interface AcceptedGoalStatusDto {
  name: string;
  outputs: string[];
  note?: string;
}

export interface ProjectStatusDto {
  accepted: AcceptedGoalStatusDto[];
}

/** 文献雷达筛选（存 project.toml；设了条件而指标未知的条目不显示，口径见 lit-watch.ts entryPassesFilter） */
export interface LitWatchFilterDto {
  /** 只看 IF ≥ 此值的期刊；null/缺省 = 不限 */
  minIf?: number | null;
  /** 只收中科院 N 区及以上（1 = 仅 1 区 … 4 = 不限）；null/缺省 = 不限 */
  maxCasQuartile?: number | null;
  /** 只要中科院 Top 期刊 */
  topOnly?: boolean;
}

/** 话题（list_task_cards 等）：挂在项目下的「对话文件夹」，无独立状态机 */
export interface TaskCardDto {
  /** "t-<短随机>"，项目内唯一 */
  id: string;
  /** 卡片名（同项目内唯一，大小写敏感） */
  name: string;
  /** 挂到的流水线步骤名（steps[].name）；未挂为 null */
  step: string | null;
  /** 开工后绑定的工作区名（预留字段，后端暂无写入入口） */
  workspace: string | null;
  /** 卡片种类：draft = 服务于任务书草稿的讨论卡；idea = 自由想法卡（只读纯聊、结论可追加进任务书）。
   *  旧卡缺 kind 时后端按 step 推断回填（step 非空 → draft，否则 idea） */
  kind: "idea" | "draft";
  createdAt: string;
}

/** read_project_config 返回：坏字段不阻断，逐条进 warnings */
export interface ProjectConfigReadDto {
  config: ProjectConfigDto;
  warnings: string[];
  /** 当前 project.toml 内容版本哈希（未建文件时为 "missing"），写回时用于锁内 CAS 防覆盖 */
  version?: string;
}

/** append_pipeline_steps 返回：实际追加步数 + 因步骤名重复跳过的步骤名 + 工作区改名明细 */
export interface AppendStepsResultDto {
  appended: number;
  skipped: string[];
  /** 工作区名冲突时自动加后缀，避免模板步骤被静默丢弃 */
  renamed: { name: string; from: string; to: string }[];
}

export interface DiscoveredResourceDto {
  /** 相对项目根，统一正斜杠 */
  path: string;
  /** paper | dataset | reference */
  type: string;
  size: number;
  mtime: string | null;
  /** 已在 project.toml 资源清单里登记过 */
  exists: boolean;
}

export interface EnsureGitDto {
  /** 本次执行了 git init */
  initialized: boolean;
  /** 本次新建了 .gitignore */
  gitignoreWritten: boolean;
}

export interface BootstrapCommitDto {
  /** 本次是否产生了提交 */
  committed: boolean;
  /** 实际提交的文件（相对仓库根，仅 .ccode 与 .gitignore 内） */
  paths: string[];
}

export interface CodingWorktreeDto {
  path: string;
  branch: string;
  isPrimary: boolean;
  isBase: boolean;
  dirty: boolean;
  ahead: number;
  behind: number;
  unpushed: number;
  hasUpstream: boolean;
  detached: boolean;
  lastCommitAt?: string | null;
  dirtyCount?: number;
  upstreamBehind?: number;
  /** 打开改动时记下的 worktree HEAD，合并时作 expectReviewedSha */
  head?: string | null;
  /** 持久恢复记录需要补记；重新打开项目仍可找回。 */
  ledgerPending?: boolean;
}

export interface CodingBranchDto {
  name: string;
  worktreePath: string | null;
  isPrimary: boolean;
  isBase: boolean;
  dirty: boolean;
  ahead: number;
  behind: number;
  unpushed: number;
  hasUpstream: boolean;
  upstreamBehind?: number;
}

export type CodingOpCode =
  | "ok"
  | "branch_exists"
  | "worktree_busy"
  | "invalid_url"
  | "no_origin"
  | "not_github"
  | "no_upstream"
  | "not_worktree"
  | "ff_only"
  | "desktop_missing"
  | "gh_unauth"
  | "git_failed";

export type CodingOpPhase = "add" | "fetch" | "push" | "pr" | "open" | null;

export interface CodingOpDto {
  ok: boolean;
  code: CodingOpCode;
  failedPhase: CodingOpPhase;
  message: string;
  setUpstream?: boolean;
  createdInitialCommit?: boolean;
  method?: "github-cli" | "macos-open" | "gh-view" | "gh-create-web" | "compare-url";
  url?: string | null;
  tried?: string[];
  worktree?: CodingWorktreeDto | null;
}

export interface CodingRemoteDto {
  name: string;
  url: string;
  display: string;
  hostKind: "github" | "other";
}

export interface CodingRemoteBranchDto {
  remote: string;
  name: string;
  hasLocal: boolean;
  occupiedPath: string | null;
}

export interface CodingOverviewDto {
  repoPath: string;
  baseBranch: string;
  isRepo: boolean;
  worktrees: CodingWorktreeDto[];
  branches: CodingBranchDto[];
  createdInitialCommit?: boolean;
  merging?: boolean;
  mergingCwd?: string | null;
  origin?: CodingRemoteDto | null;
  remoteBranches?: CodingRemoteBranchDto[];
  lanes?: CodingLaneDto[];
}

export interface CodingMergeDto {
  merged: boolean;
  conflict: boolean;
  cwd: string;
  message: string;
  code?: "ok" | "base_not_checked_out";
  versionId?: string | null;
  reviewedSha?: string | null;
  ledgerWritten?: boolean;
}

export interface OfficeDocDto {
  path: string;
  name: string;
  rel: string;
  size: number;
  modified: string | null;
}

/** MCP server 清单项（src-tauri/src/mcp.rs；分发规格 = docs/agent-integration-matrix.md §10） */
export interface McpEnvPair {
  key: string;
  /** 字面值，或 $VAR / ${VAR} 引用环境变量（不落明文密钥） */
  value: string;
}

/** MCP 密钥栏尾号（list_mcp_env_secrets）；不含密钥本体 */
export interface McpEnvSecretHintDto {
  name: string;
  /** 如 ···Y41 */
  hint: string;
}

export interface McpServerDto {
  id: string;
  /** [A-Za-z0-9-]（下划线禁：gemini policy 引擎按下划线切分） */
  name: string;
  kind: "stdio" | "remote";
  command: string;
  args: string[];
  cwd: string;
  env: McpEnvPair[];
  url: string;
  headers: McpEnvPair[];
  /** agent id → 是否分发到其用户级配置 */
  apps: Record<string, boolean>;
  /** 全局启用开关（v3.93）：false = 已从所有 Agent 移除条目但保留分发映射，重开按原样重投 */
  enabled: boolean;
  /** 来源标记：ccode = 本应用新建；imported:<agent> = 收编；imported:json = 粘贴导入；
   *  空串 = 旧数据来源未知，删除分流按收编条目对待（mcp.rs） */
  origin: string;
  /** 是否允许在只读讨论或只读会审会话中启用（用户级清单显式声明） */
  readonly?: boolean;
  /** 慢启动 server 的启动超时声明（毫秒，可空）：收编 codex/grok 的 startup_timeout_sec
   *  自动带入，也可在编辑表单手调；只被体检消费（按 8–30s clamp 生效） */
  startupTimeoutMs?: number | null;
  /** 最近一次体检沉淀（单条/批量检测都会更新，随清单落盘） */
  lastCheck?: McpLastCheckDto | null;
  /** 收编或粘贴导入时携带的未知扩展属性（编辑改名与重投时原样保留） */
  extraFields?: Record<string, unknown>;
}

/** 相对路径命令的修复候选（resolve_mcp_command_fix）：
 *  解析出的绝对路径命令 + 规范化后的工作目录（相对 cwd 已改成命中基准目录） */
export interface McpCommandFixCandidate {
  command: string;
  cwd: string;
}

/** 最近一次连通性体检的沉淀（随 mcp-servers.json 落盘） */
export interface McpLastCheckDto {
  /** ISO 时间戳（UTC） */
  at: string;
  ok: boolean;
  latencyMs: number;
  /** 失败原因；成功为 null */
  error: string | null;
}

/** check_mcp_server 返回：连通性健康检测（v3.93） */
export interface McpHealthDto {
  ok: boolean;
  /** 握手/请求耗时（毫秒） */
  latencyMs: number;
  /** 失败原因；成功为 null */
  error: string | null;
  /** stdio = serverInfo.name@version；remote = HTTP 状态行 */
  detail: string | null;
  /** 状态细分（闭集，与 src-tauri/src/mcp.rs McpHealthDto 同源）：
   *  handshake = MCP initialize 握手成功；reachable = 地址可达但握手未确认；
   *  auth = 认证失败（401/403）；not_found = 路径错误（404）；error = 其余失败 */
  status: "handshake" | "reachable" | "auth" | "not_found" | "error";
}

/** 远程 MCP 的 OAuth 登录态（逐 Agent，mcp_oauth_status）：令牌在各 CLI 手里，只能问 CLI */
export interface McpOauthAgentDto {
  agentId: string;
  /** unknown = 这家查不到登录态 */
  state: "logged_in" | "logged_out" | "unknown";
  /** 终端执行即可登录；null = 只能在这家的对话里登录，看 how */
  loginCommand: string | null;
  how: string;
}

// ===== 能力表（src-tauri/src/agent_specs.rs agent_capabilities） =====

export interface CapabilityFlagDto {
  supported: boolean;
  /** 不支持时的用户可见原因（fail-loud） */
  reason?: string;
}

/** 九家三项能力一览：前端置灰/提示与后端报错同源，不另维护硬编码 */
export interface AgentCapabilitiesDto {
  agent: string;
  setGlobal: CapabilityFlagDto;
  mcpWrite: CapabilityFlagDto;
  skillDist: { mode: "symlinkOrCopy" | "copyOnly"; reason?: string };
  requestPolicy: {
    temperature: "supported" | "unsupported" | "unknown";
    topP: "supported" | "unsupported" | "unknown";
    maxOutputTokens: "supported" | "unsupported" | "unknown";
    reasoningEffort: "supported" | "unsupported" | "unknown";
    customHeaders: "supported" | "unsupported" | "unknown";
  };
  /** reasoningEffort 已知档位集（非空 = 表单出下拉，空 = 自由输入） */
  effortOptions: string[];
  /** 只读 / 计划模式硬保护（readonly_args 非空；聊天「先出方案」、目标与聊想法的「只讨论」都靠它） */
  readonly: CapabilityFlagDto;
  /** 无头/定时写盘：不支持则禁选；支持但有 reason 则当附注（grok 无沙箱） */
  headlessWrite: CapabilityFlagDto;
  headlessFollowup?: CapabilityFlagDto;
  /** local_cli / headless；cloud 不预研 */
  runtimeKinds: string[];
  /** 支持分级（2026-11-02）：1 一等 / 2 维护级；tierNote 是悬停人话 */
  supportTier: 1 | 2;
  tierNote: string;
  /** 连接弹层「怎么用这些模型」一块画什么 */
  connectionForm: import("./agent-model-usage").ConnectionFormDto;
}

export interface RunDto {
  id: string;
  projectRoot: string | null;
  taskKind: string;
  taskRef: string | null;
  isolationPath: string;
  runtime: string;
  agent: string;
  profileId: string | null;
  permission: string;
  reuseKey: string | null;
  sessionId: string | null;
  internal: boolean;
  sentinel: boolean;
  createdAt: string;
  closedAt: string | null;
  status: "created" | "starting" | "running" | "completed" | "failed" | "stopped";
  exitCode: number | null;
  closeReason: string | null;
  /** 归属的 Task；旧记录可能为空字符串。 */
  taskId: string;
  /** Custom Runtime 的稳定配置 id；普通 Runtime 为 null。 */
  customRuntimeId: string | null;
  capabilities: RuntimeCapabilitiesDto;
}

/** 持久化用户意图；科研流程步骤仍以 project.toml 为真相，只有实际使用时才 materialize。 */
export interface TaskDto {
  id: string;
  projectRoot: string | null;
  kind: string;
  taskRef: string | null;
  name: string;
  description: string;
  status: string;
  inputPaths: string[];
  outputPaths: string[];
  reviewRequired: boolean;
  archivedAt: string | null;
  agent: string | null;
  profileId: string | null;
  /** 目标绑定的模型（B2；空 = 该连接名单第一） */
  model?: string | null;
  createdAt: string;
  updatedAt: string;
  /** 人在「新建任务」里声明的步骤。会话/开步自动登记的为 false。 */
  declared?: boolean;
  /** 最近一次验收写回的相对路径。 */
  adoptedPaths?: string[];
  /** 本目标点名的技能（新建目标时从项目技能池勾选）；空 = 不点名 */
  skills?: string[];
  /** 项目稳定 id（双写中；旧数据可能为空） */
  projectId?: string | null;
  pendingApplyRunId?: string | null;
  workspaceCleared?: boolean;
  reviewCleared?: boolean;
  storageCleanupPending?: boolean;
}

export interface TaskStorageUsageDto {
  bytes: number;
  files: number;
  directories: number;
}
export interface TaskStorageReviewDto {
  taskId: string;
  workspace: TaskStorageUsageDto;
  review: TaskStorageUsageDto;
  revision: string;
  blockedReason: string | null;
  reviewBlockedReason: string | null;
  pending: { id: string; scope: "workspace" | "review" } | null;
}

/** 长期验收账本 `.ccode/acceptance-log.jsonl` 的一行（只读展示） */
export interface AcceptanceLogEntryDto {
  goalId: string;
  goalName: string;
  runId: string;
  paths: string[];
  note: string;
  frozen: boolean;
  decidedAt: string;
  kind?: string;
  versionId?: string;
  reviewedSha?: string | null;
  projectId?: string | null;
  sceneRef?: string | null;
}

export interface RunEventDto {
  id: string;
  runId: string;
  eventType: string;
  payload: string | null;
  createdAt: string;
}

export interface TaskOutputChangeDto {
  path: string;
  kind: "added" | "modified" | "deleted" | string;
  bytes: number;
  tooLarge?: boolean;
}

/** 目标评审：frozen=true 时变更来自收尾冻结副本，预览与采纳只读 payloadDir。 */
export interface TaskReviewDto {
  frozen: boolean;
  payloadDir: string | null;
  /** 冻结版本号（回合再冻结递增）；采纳时回传绑定「看过的那版」 */
  seq?: number | null;
  changes: TaskOutputChangeDto[];
  freezeRequired?: boolean;
  readiness?: "none" | "reviewable" | "blocked" | "applied" | "ledger_pending";
  pendingApply?: { id: string; versionId: string; paths: string[]; phase: string; note: string; memorize: boolean } | null;
}

/** 开工时冻结的有效上下文快照（Context Pack + 目标行全文）。 */
export interface TaskContextDto {
  runId: string;
  createdAt: string;
  sha256: string;
  text: string;
  environment?: { projectId: string | null; projectRoot: string; isolationPath: string; agent: string; permission: string; inputPaths: string[]; outputPaths: string[]; files: { path: string; copySize?: number }[]; skills: { name: string; libraryDigest: string; runtimeDigest: string | null }[]; warnings: string[] } | null;
}

export interface RuntimeCapabilitiesDto {
  canResume: boolean;
  canStop: boolean;
  streamsOutput: boolean;
  canReview: boolean;
  resumeReason: string | null;
}

export interface RunArtifactDto {
  path: string;
  kind: string;
  producerRunId: string;
  expected: boolean;
  reviewStatus: string;
}

export interface CustomRuntimeDto {
  id: string;
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string | null;
  createdAt: string;
}

export interface CodingLaneDto {
  id: string;
  repoPath: string;
  name: string;
  theme: string | null;
  branch: string;
  worktreePath: string;
  currentRunId: string | null;
  projectId?: string | null;
}

// ===== 定时雷达（src-tauri/src/scheduler.rs） =====

/** 单次运行记录（status: "ok" | "error"；at 为 ISO 时间） */
export interface RunRecordDto {
  at: string;
  status: string;
  /** 脱敏后截断的简报/错误信息 */
  summary: string;
  /** 本次巡检的新命中数（仅 lit-watch 类任务成功时有值；老记录缺省） */
  newEntries?: number | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  /** 本次运行时间窗内写入的隔离树相对路径（最多 50 条） */
  artifacts?: string[];
  runId?: string | null;
  isolationPath?: string | null;
  /** 隔离树产物是否已采纳进主仓 */
  adopted?: boolean;
  /** 这次的后台对话：历史行「看过程」据此打开只读回放 */
  agent?: string | null;
  sessionId?: string | null;
  /** 跑完了但没有新内容：不弹通知、不进待处理 */
  noop?: boolean;
  /** 这次对应的应跑时刻（本地时间，无时区 ISO）；手动跑为空 */
  scheduledFor?: string | null;
  /** "schedule" 准点 | "catchup" 补跑 | "manual" 立即跑 */
  trigger?: string | null;
  /** 立即跑时附的一句话 */
  note?: string | null;
  /** status="skipped" 时的原因：missed_closed / missed_asleep / missed / unreviewed / no_keywords */
  skipReason?: string | null;
  /** 同一原因连着跳过的次数 */
  skipCount?: number | null;
  /** 事件规则触发的这次：凭哪条规则的哪一版、什么事件、哪些文件（status="recorded" 是只记录档） */
  origin?: RunOriginDto | null;
}

/** 事件规则（scheduler.rs EventRule，2026-11-02） */
export interface EventRuleDto {
  /** "folder" | "radar" | "phone" */
  kind: string;
  folder?: string | null;
  /** 小写、不带点；空 = 都认 */
  exts: string[];
  /** "record" 只记录 | "run" 直接跑 */
  mode: string;
  /** 每周花费上限（美元，2026-11-04）：近 7 天这条规则历次运行合计到了，攒着的那批只记录、不叫 AI；不设为空 */
  weeklyCapUsd?: number | null;
}

/** 运行依据 */
export interface RunOriginDto {
  ruleVersion: string;
  kind: string;
  mode: string;
  objects: string[];
  summary: string;
}

  /** 定时任务（serde camelCase）；默认 lit-watch，也可运行技能库中的其它技能 */
export interface ScheduleDto {
  id: string;
  runningRunId?: string | null;
  /** 到点该跑但还没跑起来（并发上限或同项目互斥在等）；排队中标记的数据源 */
  queued?: boolean;
  name: string;
  /** 项目根绝对路径（任务 cwd） */
  projectRoot: string;
  skill: string;
  /** null = 每次运行现解析（设置页 AI 专用 profile → 最近使用） */
  profileId: string | null;
  /** 任务钉住的模型（B3）：在所选连接名单内生效；null = 名单第一 */
  model?: string | null;
  /** "daily" | "weekly" | "weekdays" | "hourly" | "manual" */
  frequency: string;
  /** weekly 时 1-7（周一=1）；daily 忽略 */
  weekday: number | null;
  /** hourly 时每 N 小时（1/2/3/4/6/8/12），在 minute 分 */
  intervalHours?: number | null;
  hour: number;
  minute: number;
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: string | null;
  /** 上一轮还没评审时跳过这一轮（生效值：雷达默认否，其他巡检默认是） */
  skipIfUnreviewed?: boolean;
  /** 单次上限（分钟，生效值） */
  timeoutMinutes?: number;
  /** 自动暂停的原因（连续失败 / 连接已删）；人重新打开开关时清掉 */
  pausedReason?: string | null;
  consecutiveFailures?: number;
  /** 下一次应跑时刻（本地时间，无时区 ISO）；停用 / 仅手动为空 */
  nextRunAt?: string | null;
  /** 旧字段。2026-09-29 起界面不再设置；保存时写 null 清掉。 */
  linkedStep?: string | null;
  /** 最近 20 条，新的在前 */
  history: RunRecordDto[];
  /** 事件规则；空 = 按时间跑 */
  event?: EventRuleDto | null;
  /** 攒着还没处理的事件批数 */
  pendingEvents?: number;
  /** 规则关着期间漏掉的事件批数与文件数；人点「补跑」才处理 */
  missedEvents?: number;
  missedFiles?: number;
  /** 正在跑但这么多分钟没有任何动静（可能卡住）；空 = 没卡或没在跑 */
  stalledMinutes?: number | null;
  /** 授权范围（2026-11-08，grant.rs）：联网档与每次花费上限；没设过的后端给默认（只放行学术网站） */
  grant?: ScheduleGrant;
  /** 上一次运行被授权范围拦下的事；人答过（放宽重跑一次 / 不用）就没了 */
  grantRequest?: { at: string; runId?: string | null; blocked: string[] } | null;
  followup?: { maxRounds: number; days: number; budgetUsd: number; probe?: string | null } | null;
  followupState?: string | null;
  followupAt?: string | null;
  followupAbout?: string | null;
}

export type GrantNetwork = "mesa_only" | "academic" | "open";

export interface ScheduleGrant {
  network: GrantNetwork;
  budgetUsd?: number | null;
}

/** 新建巡检技能：确认落盘前的草稿（.ccode/drafts/watch-*.meta.json） */
export interface WatchSkillDraftDto {
  id: string;
  name: string;
  skillName: string;
  intent: string;
  frequency: string;
  weekday: number | null;
  intervalHours?: number | null;
  hour: number;
  minute: number;
  profileId: string | null;
  linkedStep?: string | null;
  draftRelPath: string;
  /** AI 写周期建议的位置（.ccode/drafts/watch-<id>.schedule.json） */
  scheduleRelPath?: string;
  hasDraft: boolean;
  draftText?: string | null;
  /** AI 按描述给的周期建议；落盘弹层据此预填，人可改 */
  suggestion?: ScheduleSuggestionDto | null;
}

export interface ScheduleSuggestionDto {
  frequency: string;
  weekday?: number | null;
  intervalHours?: number | null;
  hour: number;
  minute: number;
  reason?: string | null;
}

/** scheduler-run-done 事件载荷（summary 已脱敏） */
export interface SchedulerRunDonePayload {
  scheduleId: string;
  projectRoot: string;
  scheduleName: string;
  skill: string;
  newEntries?: number | null;
  status: string;
  summary: string;
  /** 本次运行改动过的文件（changed_artifacts，相对项目根） */
  artifacts?: string[];
  /** 跑完但没有新内容：不弹通知 */
  noop?: boolean;
  /** 这次之后任务被自动暂停的原因 */
  autoPaused?: string | null;
}

/** scheduler-run-started 事件载荷：补跑（trigger=catchup）时另弹一条通知 */
export interface SchedulerRunStartedPayload {
  scheduleId: string;
  scheduleName?: string;
  projectRoot?: string;
  trigger?: string;
  scheduledFor?: string | null;
  missed?: number;
}

/** 应用数据占用（设置页「数据与存储」） */
export interface StorageEntryDto {
  label: string;
  path: string;
  bytes: number;
  exists: boolean;
  /** 可清理（快照/备份/缓存）；配置与索引一律 false */
  clearable: boolean;
  /** 清理用的条目键（配置目录下的相对名；工作副本为 ~worktrees / ~workspaces） */
  id: string;
  /** 统计达到条目上限提前收手或子目录读取异常：bytes 是下限，显示「≥」 */
  approx: boolean;
  /** config = Mesa 配置目录；home = 当前家目录（默认 ~/ccode）下的工作副本；
   *  home-old = 换位置前遗留在旧家目录里的工作副本 */
  root: "config" | "home" | "home-old";
  /** cache = 可再生缓存；history = 研究与对话历史（默认批清不触碰）；core / workspace */
  category?: "cache" | "history" | "core" | "workspace" | string;
  purpose?: string | null;
  recoveryHint?: string | null;
  latestModified?: string | null;
  itemCount?: number | null;
  projects?: string[];
  scanError?: string | null;
}

export interface StorageClearResultDto {
  id: string;
  status: "cleared" | "partial" | "blocked" | string;
  movedCount: number;
  freedBytes: number;
  skippedProtectedCount: number;
  failedCount: number;
  scanIncomplete: boolean;
  message: string;
}

/** 用量里出现过、但查不到价格的模型（设置页「自定义定价」待补清单） */
export interface UnpricedModelDto {
  model: string;
  tokens: number;
  lastDay: string;
}

/** 自定义定价每行下面那句：不填时按什么价算（美元 / 每百万 token）、用量里会管到哪些模型（usage_pricing_preview） */
export interface PricingPreviewDto {
  prefix: string;
  base: { input: number; output: number; cacheRead: number; cacheWrite: number; source: "builtin" | "db" } | null;
  matched: UnpricedModelDto[];
  matchedCount: number;
}
