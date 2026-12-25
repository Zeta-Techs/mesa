/**
 * TerminalView 暴露给 TerminalPage、ChatSurface、TerminalStatusBar 的公共状态与动作接口。
 * 从 `src/pages/TerminalView.tsx` 原样外抽，保持重导出路径兼容（零运行时行为变化）。
 */

import type { AcpQueueState } from "./acp-queue";
import type { ChatChannelSnapshot } from "./chat-channel";
import type { RelayOptionDto, RelayTarget } from "./chat-relay";
import type { ConvChangeKind } from "./chat-scroll-controller";
import type { DirPick } from "./components/ChatProjectPicker";
import type { LaunchMenuOption } from "./components/LaunchMenu";
import type { ConnIssueKind } from "./conn-issue";
import type { LiveStyledLine } from "./live-reply";
import type { ProjectHandoffRequestDto, RelaySourceDto } from "./main-chat-handoff";
import type {
  FirstRunNote,
  LaunchBlock,
  LaunchFailure,
  SpecialScreen,
  WaitKey,
  WaitScreen,
} from "./terminal-wait";
import type { TrustPrompt } from "./trust-prompt";
import type { AskAction } from "./tui-ask";
import type { MenuAnswer, TuiMenu } from "./tui-menu";
import type { CheckpointEntry } from "./turn-checkpoints";
import type {
  ChatMessageDto,
  ChatSendResult,
  EffortUnavailableReason,
  McpServerDto,
  SessionSyncState,
  SkillDto,
} from "./types";

/** 标签页状态：由 TerminalView 上报，标签条 / 首页收件箱镜像（terminalRunInputs）/ 工作树根目录都用它 */
export interface TabStatus {
  title: string;
  /** 有存活 PTY（agent 或 shell） */
  alive: boolean;
  /** agent 正在运行（关闭前需要确认） */
  running: boolean;
  /** 当前接的是登录 shell（agent 退出回落或手动打开） */
  shell: boolean;
  agentId: string;
  profileId: string;
  model: string;
  /** 启动时注入的模型；状态栏求交用这个，不跟 CLI 内换模 */
  launchModel: string | null;
  cwd: string;
  /** 当前 PTY id（可见性门控用；无存活 PTY 时为 null） */
  ptyId: string | null;
  /** 会话尾部状态（P3c 注意力标记）；无联动/shell/已退出/未知时为 null */
  attention: "done" | "working" | "confirm" | null;
  /** 当前进程按原生模式的纯协议运行时起的（PTY 里是 stdio 桥）：换模型 / 思考档一律停下按会话接回，不往终端里打命令 */
  nativeRuntime?: boolean;
  /** shell 模式下存在可恢复的会话（空态「恢复任务」可用性） */
  canResume: boolean;
  /** 当前或最近一次关联的会话 id；只用于标签恢复元数据，不含会话文件内容。 */
  sessionId: string | null;
  /** agent 启动成功时刻（ms epoch；终端状态栏运行时长用；shell/未启动为 null） */
  startedAt: number | null;
  runId: string | null;
  /** 从 TUI 画面认出的当前思考档（含人在终端里敲 /effort 改的）；没认到为 null */
  effortSeen: string | null;
  /** 从 TUI 画面认出的当前模型（/model 回显、开场横幅；reasoning-effort.ts detectModelInOutput）；没认到为 null */
  modelSeen: string | null;
  /** 本次进程的开工弹层思考档覆盖；没有为 null */
  effortOverride: string | null;
  /** 是否只读讨论会话（R21：同目录单写者并发守卫与权限变化比对使用） */
  readonly?: boolean;
  /** 当前原生权限档位（ask / auto / full） */
  permissionMode?: NativePermissionMode | null;
}

/** TerminalView 暴露给父级的动作表（查找图标 / 聊天发送 / 改目录等；回调经 ref 转发，始终最新） */
export interface FocusTabActions {
  stop: () => void;
  resume: () => void;
  openConversationPage: () => void;
  search: () => void;
  modify: () => void;
  /** 运行中的「插入」在标签栏，菜单本身仍由这个终端画；anchor = 标签栏按钮外框，菜单贴它弹出 */
  toggleInsert: (anchor?: { left: number; bottom: number }) => void;
  /** 往 xterm 画面写一行浅灰日志（状态栏 Commit & Push 的回显；走终端缓冲区不经 PTY，
      运行中的 TUI 会在下一帧覆盖它——只是即时反馈，不是持久日志） */
  logLine: (text: string) => void;
  /** 状态栏目录浮层改工作目录（仅未启动时开放；cwd state 单一出处在 TerminalView） */
  setCwd: (cwd: string) => void;
  chooseCwd: () => void;
  sendMessage: (text: string) => Promise<ChatSendResult>;
  /** 科研主对话「带着项目进展接续」确认执行（或输入框发送时附带勾选的 projectHandoff ID 清单） */
  confirmRelay: (
    message: string,
    projectHandoff?: ProjectHandoffRequestDto | null,
  ) => Promise<ChatSendResult>;
  restartWritable: () => Promise<ChatSendResult>;
  /** 往当前 PTY 直接写字节（聊天层审批 y/n/Esc、生成中暂停 Esc；无存活 PTY 时静默丢弃） */
  writePty: (data: string) => void;
  /** 父级自己往输入行里写了字（引用、带入选段）：接着按回车算发出一句话，要先留快照 */
  noteTyped: (data: string) => void;
  /** 往 PTY 写一条 TUI 命令并提交（模型/思考档直切；picker 由调用方再窥视终端） */
  writeCommand: (cmd: string) => void;
  /** 用户刚提交一轮（聊天发送 / 注入并回车）：允许随后的 PTY 输出点亮「生成中」 */
  noteUserTurn: () => void;
  /** 聊天层向前翻页（会话文件 cursor；压缩会话可能没有更早一页） */
  loadOlderConversation: (settle?: () => Promise<void>) => Promise<void>;
  /** 聊天层替用户回答启动时的「是否信任这个目录」菜单 */
  answerTrust: (accept: boolean) => void;
  /** 聊天输入框的开聊前选择（与启动栏同一写入口） */
  pickLaunchAgent: (id: string) => void;
  pickLaunchProfile: (id: string) => void;
  pickLaunchModel: (model: string) => void;
  /** 恢复占位标签接回上次的会话（同终端空态卡「恢复任务」） */
  restoreHere: () => void;
  /** 开聊前换目录（聊天项目弹层 / 拖进文件夹）：选了项目且这个标签没手动换过 Agent，就带上项目的对话默认（chat 槽 > 项目默认） */
  pickDir: (pick: DirPick) => void;
  /** 「新建项目…」：去项目页建，建好回到这个标签 */
  newProject: () => void;
  /** 换配置层「换一家接着做」：选中接力目标（null = 取消）；发下一句时才交接 */
  pickRelay: (target: RelayTarget | null) => void;
  /** 打开接力那组时取：这段接力对话里已经用过哪几家、换回是接回还是建议新开 */
  loadRelayOptions: () => void;
  /** 「最近用过」的一套搭配：Agent + 连接 + 模型一起换（思考档是标签级，由父级写） */
  applyLaunchCombo: (combo: { agentId: string; profileId: string; model: string }) => void;
  /** 写一条 TUI 命令并盯屏 5 秒，CLI 弹确认菜单时上报 menuPrompt（切模型 / 思考档用） */
  runTuiCommand: (cmd: string) => void;
  /** 替用户在确认菜单里选第 index 项；带 text 时把字打进那一行再回车（方案确认的「接着改方案」，MenuAnswer） */
  answerMenu: (index: number, opts?: MenuAnswer) => void;
  /** 替用户答 Claude 的提问表单（tui-ask.ts：选一项 / 自己写 / 交这一题 / 切题 / 先不答） */
  answerAsk: (action: AskAction) => void;
  /** 运行中换权限：停下 Agent，带着新权限接回原来那段对话（权限在启动参数里，只能重开兑现） */
  restartWithPermission: () => void;
  /** 会话里直接换权限、不重开（Kimi / Codex / Qwen，switch-strategy inSessionPermissionSwitch）；false = 这家这个版本不能 */
  switchPermissionInSession: (tier: "ask" | "auto" | "full") => Promise<boolean>;
  /** 原生模式会话内原地热切模型 / 思考档（ACP / Claude 原生，不重启进程）；失败且空闲时自动回退重开接回 */
  switchModelEffortInSession: (patch: { model?: string; effort?: string | null }) => Promise<boolean>;
  /** 停下 Agent，带着新模型 / 思考档接回原来那段对话（会写回 CLI 全局配置的切换走这条，switch-strategy.ts） */
  relaunchWith: (patch: { model?: string; effort?: string | null }) => void;
  /** 换一条连接接着这段对话：停下 Agent，换成 profileId 那条连接（模型按新连接的名单），再按原会话接回 */
  switchConnection: (profileId: string) => void;
  /** 关掉「连接出问题」提示：此刻屏上的错误记作已看过，同一个错误不再提示，新的照常 */
  dismissConnIssue: () => void;
  /** 满额一键换号轻提示条：resend=true 立刻把上一句原话经接力发给备选号；false 挂接力待发送 */
  applyQuotaSwitch: (resend: boolean) => void;
  dismissQuotaLimitHint: () => void;
  /** Grok 卡在续期过期的官方登录上（grok_login.rs）：停下 Grok、grok logout、按原会话接回 */
  grokLogout: () => void;
  /** 关掉上面那条提示：这次启动不再提示 */
  dismissGrokLogin: () => void;
  /** 「终端在等你」通用卡上的一下按键（terminal-wait.ts） */
  pressWaitKey: (key: WaitKey) => void;
  /** 「没能启动」卡：按原来的设置再启动一次（接得回上次的会话就接） */
  launchAgain: () => void;
  dismissLaunchFailure: () => void;
  /** Gemini 卡：只把认证方式设成 API Key（先备份）再启动 */
  fixGeminiAuth: () => void;
  dismissLaunchBlock: () => void;
  /** 原生 ACP 侧发送队列操作（撤回 / 编辑 / 立即发送） */
  withdrawAcpQueued: (id: string) => void;
  startEditAcpQueued: (id: string) => void;
  cancelEditAcpQueued: () => void;
  commitEditAcpQueued: (id: string, text: string) => void;
  sendNowAcpQueued: (id: string) => void;
  steerAcpQueued: (id: string) => void;
  /** 回合进行中按 ⌘/Ctrl+Enter：将新输入直接入队并立刻停本轮发出 */
  sendImmediateAcp: (text: string) => Promise<ChatSendResult>;
}

/** 开聊前选择：聊天输入框底栏用，与终端启动栏同一份状态 */
export interface LaunchPickState {
  editable: boolean;
  /** 恢复占位：这个标签上次的会话还没接回（聊天空态给「接着聊」而不是新对话入口） */
  resumeSessionId: string | null;
  /** 只看不接：这段对话的记录正在读出来 / 已经摆出来（发第一句才接回）；没有摆为 null */
  preview?: "loading" | "shown" | null;
  /** 只看不接、还没起进程：输入框底部能改这次接回用的连接 / 模型 / 思考档 / 权限（Agent 与目录跟着这段对话，不能换） */
  resumePick?: boolean;
  agentId: string;
  profileId: string;
  model: string;
  profiles: LaunchMenuOption[];
  models: string[];
  /** 本次思考档覆盖（"" = 按连接设置）；effortLevels 为空 = 这个组合调不了 */
  effort: string;
  effortLevels: string[];
  /** 不可调思考档时的精确原因码（来自 combo_surface.effortUnavailableReason） */
  effortReason?: EffortUnavailableReason | null;
  /** 中转体检备注（probe_failed 时供思考区提示） */
  effortProbeNote?: string | null;
  /** 本次权限：可以改文件 / 只讨论（各家 CLI 用自己的只读或计划模式实现） */
  permission: "discuss" | "write_tree";
  /** 可以改文件时的原生权限档：null = 按本机设置；ask / auto / full 只加在本次命令行上 */
  permissionMode: NativePermissionMode | null;
  /** 这家 CLI 能指定的原生权限档（agent_specs permission_args） */
  permissionModes: string[];
  readonlySupported: boolean;
  /** 这家 CLI 本机默认权限（short 上徽标、detail 整句；如 Claude「完全访问」）；默认档为 null */
  permissionNote: CliPermissionNote | null;
  /** 从会话文件读到的实际权限档（Kimi / Codex，sessionModeTier）；读不到为 null，徽标按 Mesa 记录的选择写 */
  observedTier: "ask" | "auto" | "full" | null;
  /** 刚按项目默认换了 Agent / 连接（选项目时）：输入框上短暂写一句「按项目默认」，几秒后清掉 */
  autoNote: string | null;
  /** 聊天对话：人亲手选的权限档按连接记（完全访问记下，chat-permission.ts）；步骤、阅读等入口为 false */
  rememberPermission: boolean;
}

/** 聊天里换一家接着做：这段对话有记录才能接力；生成中换不了 */
export interface RelayPickState {
  available: boolean;
  blocked: string | null;
  pick: RelayTarget | null;
  options: RelayOptionDto[];
  /** 当前可作为交接来源的本段会话（供科研主对话 `main_chat_handoff_items` 枚举上段对话摘要与相关链接） */
  source?: RelaySourceDto | null;
}

/** 后端 relay_prepare：写好的简报与接力抬头 */
export interface RelayPrepareDto {
  kind: "full" | "delta" | "resume_only";
  briefPath: string | null;
  briefName: string | null;
  framing: string | null;
  resumeSessionId: string | null;
  /** 接回那段的 model_provider（Codex 内联渠道要按它挑连接注入） */
  resumeProvider: string | null;
  summary: string;
}

/** 聊天权限菜单的原生档：ask 请求批准 / auto 帮我批准 / full 完全访问（agent_specs permission_args） */
export type NativePermissionMode = "ask" | "auto" | "full";

/** 标签级的本次启动选择（思考档 / 权限）：聊天输入框、终端启动栏、「这次启动」卡都写这一份 */
export interface TabLaunchPatch {
  effort?: string | null;
  permission?: "discuss" | "write_tree";
  permissionMode?: NativePermissionMode | null;
}

/** 这家 CLI 本机权限设置（cli_permission.rs）：tier = 对应菜单哪一档，认不出为 null */
export interface CliPermissionNote {
  tier: "discuss" | NativePermissionMode | null;
  short: string;
  detail: string;
}

/** 连接出问题时给聊天层 / 终端顶栏的那一份（2026-10-17 用户选定「出错时换个连接接着聊」） */
export interface ConnIssueState {
  kind: ConnIssueKind;
  status: number | null;
  /** 网关 / CLI 原文 */
  message: string;
  /** CLI 还在自动重试 */
  retrying: boolean;
  sig: string;
  /** 出问题的那条连接的名字 */
  profileName: string;
  /** 给人看的一句话（connIssueText） */
  text: string;
  /** 原文一行（含状态码、是否还在重试） */
  detail: string;
  /** 同一家 Agent 的其他可用连接（不含当前这条、不含已停用的）；label = 连接名 · 默认模型 */
  alternatives: { profileId: string; label: string }[];
}

/** TerminalView 上报的当前会话联动数据（主工作区聊天层与阅读区 Agent 栏渲染用） */
export interface SessionLinkState {
  file: string | null;
  sessionId: string | null;
  title: string | null;
  agentId: string | null;
  state: "idle" | "detecting" | "linked" | "timeout";
  /** 会话文件同步通道：识别中 / 已监听 / 等待文件 / 签名轮询兜底。 */
  sync: SessionSyncState;
  conv: ChatMessageDto[];
  /** 最近一次 conv 变动的显式语义（init / prepend / append / replace），供聊天滚动管家精确区分前插与新消息 */
  convChangeKind?: ConvChangeKind | null;
  convChangeSeq?: number;
  /** 下一页上界；null = 没有更早的一窗（短会话或压缩包） */
  convCursor: number | null;
  loadingOlder: boolean;
  /** 已发送用户消息，等待会话文件中出现对应 Agent 回复。 */
  pendingReply: boolean;
  /** hooks 精确注意力为 confirm 时的「在等什么」摘要（无 hooks/无详情字段为 null） */
  confirmDetail: string | null;
  /** 屏幕上正停着「是否信任这个目录」菜单（会话文件出现之前才扫） */
  trustPrompt: TrustPrompt | null;
  /** 聊天层发切换命令后，CLI 弹出的确认 / 选择菜单（发命令后几秒内才扫，tui-menu.ts） */
  menuPrompt: TuiMenu | null;
  /** 运行中在终端里换了权限模式（Claude 审批菜单里「切到 auto」、Shift+Tab）：会话文件记下的新模式 + 序号，
   *  父级按序号只应用一次到标签的权限档（聊天徽标跟上）；没换过为 null */
  cliModeSwitch: { agent: string; mode: string; seq: number } | null;
  /** 终端里开着一个只能在终端看、按 Esc 关的面板（/cost、/usage 的 Settings 面板等，tui-panel.ts） */
  tuiPanel: boolean;
  /** 终端里弹了一条要按回车才继续的通知（tui-panel.ts parseTuiNotice）：正文行；没有为 null */
  tuiNotice: string[] | null;
  /** 终端里「在等你」的那一块（terminal-wait.ts）：通用卡用；认得出的屏、看得见输入框时为 null */
  waitScreen: (WaitScreen & { noInputBox: boolean }) | null;
  /** Claude Code 第一次启动时替人走完的配色 / 安全须知 */
  firstRunNote: FirstRunNote | null;
  /** Agent 一启动就退出：退出码与终端最后几行 */
  launchFailure: LaunchFailure | null;
  /** 启动被拦、聊天层能给出处理办法（Gemini 认证方式） */
  launchBlock: LaunchBlock | null;
  /** 认得出的首次启动屏（Gemini 要存密钥、Cursor 要登录） */
  specialScreen: SpecialScreen | null;
  /** 连接出问题（额度 / 限流 / 钥匙 / 服务 / 模型；conn-issue.ts 扫终端画面认出）+ 可换的同家连接 */
  connIssue: ConnIssueState | null;
  /** 满额一键换号轻提示条（检测到当前号额度满或报限额，且同厂存在另一未满账号） */
  quotaLimitHint: QuotaLimitHint | null;
  /** Grok 用 API 连接启动，却卡在续期本地已过期的 xAI 官方登录上（grok_login.rs），消息发不出去 */
  grokLoginStuck: boolean;
  /** 终端画面或结构化旁路里这一轮正在写的回复（live-reply.ts / chat-channel.ts） */
  liveReply: string[] | null;
  /** liveReply 的来源：markdown = 原生 / 结构化通道原始 Markdown（Codex / Qwen / OpenCode / ACP / Claude 原生）；screen = 终端读屏 */
  liveReplySource: "markdown" | "screen" | null;
  /** 读屏来源时按行还原的样式片段，与 liveReply 一一对应；旁路来源为 null */
  liveReplyStyled: LiveStyledLine[] | null;
  /** Claude 转圈行里这一轮已生成的 token 数（live-reply.ts claudeOutputTokens）；别家与没认出时 null */
  liveTokens: number | null;
  /** 终端思考框里正在显示的思考（live-reply.ts extractLiveThinking：Grok、Kimi；去掉竖线与 Thinking 头）；不在想为 null */
  liveThinking: string | null;
  /** Claude Code 输入框里那行灰字：它猜你下一句想说什么（prompt-suggestion.ts）；没有为 null */
  promptSuggestion: string | null;
  /** Agent 在跑但 PTY 已 4 秒没出字：TUI 静止（多半停在菜单 / 登录上），不是模型还在想 */
  ptyQuiet: boolean;
  /** 在跑、十分钟没出一个字（2026-11-06 统一「卡在哪」的兜底：没人盯着的活可能卡在认不出的地方） */
  stalled: boolean;
  /** 开聊前的 Agent / 配置 / 模型选择（与启动栏同一份） */
  launchPick: LaunchPickState;
  /** 聊天里换一家 Agent 接着做（docs/design-chat-relay.md） */
  relay: RelayPickState;
  /** 当前 Agent 可从聊天界面直接调用的技能 / MCP 资源。 */
  skills: SkillDto[];
  mcps: McpServerDto[];
  /** 结构化旁路快照（chat_channel.rs：hooks / Qwen Dual Output / OpenCode 服务 / Codex app-server）；没接上为 null */
  channel: ChatChannelSnapshot | null;
  /** 原生 ACP 模式 Mesa 侧待发队列（回合结束后按序自动发出；发出前支持编辑、撤回与立即发送） */
  acpQueue: AcpQueueState;
  /** 本对话已拍摄的回合工作区检查点（支持在用户气泡上预览并回退文件） */
  checkpoints: CheckpointEntry[];
}

export interface QuotaLimitHint {
  currentName: string;
  altProfileId: string;
  altName: string;
  altUsedPct: number | null;
  canResend: boolean;
}
