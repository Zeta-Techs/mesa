/**
 * 设置页的搜索索引（分区级 + 控件级同源索引，R29 / M14）。
 *
 * 既支持按大类和口语别名搜分区（「代理」→「网络」，「卡顿」→「终端」），也建立覆盖全部可见静态/动态控件标题
 * 与 T19 收归旧入口别称的控件级索引（含设置项 ID、可见标题、分区路径与适用平台/开发态条件），
 * 选中后直达所属分区并自动展开折叠块、滚到并聚焦具体目标控件。
 */
import { PAGE_HOTKEY_DEFS } from "./hotkeys.ts";

/** 设置分区 id，与 SettingsPage 的 SETTING_NAV 一一对应（那里是 string，收紧在这里） */
export type SettingSectionId =
  | "appearance"
  | "chat"
  | "pet"
  | "terminal"
  | "startup"
  | "hotkeys"
  | "integration"
  | "collab"
  | "profile"
  | "stats"
  | "network"
  | "diag"
  | "storage"
  | "about";

/** 旧分区 ID 与 T19 合并/改名旧入口到分区 ID 的兼容映射 */
const LEGACY_SECTION_ALIAS: Record<string, SettingSectionId> = {
  update: "about",
  assistant: "hotkeys",
  consult: "hotkeys",
  "project-assistant": "hotkeys",
  "expert-teams": "hotkeys",
  "mobile-workbench": "collab",
  feishu: "collab",
};

/** 外部跳转请求的「分区::控件标题」分隔符 */
const SETTING_TARGET_DELIM = "::";

export type SettingControlCondition = "all" | "windows" | "macos" | "dev";

export interface SettingsSearchEntry {
  id: SettingSectionId;
  label: string;
  /** 别名。写用户可能打的词，不写字段名——字段名在界面上不出现，搜它没意义。 */
  aliases: readonly string[];
}

export interface SettingControlEntry {
  /** 唯一设置条目 ID */
  id: string;
  /** 界面可见控件标题（与 Row/CardRow/Card/SubHeading 一致） */
  title: string;
  /** 所属分区 ID */
  sectionId: SettingSectionId;
  /** 所属分区名称 */
  sectionLabel: string;
  /** 搜索结果展示路径（如「外观 → 侧栏 / 顶栏透明度」） */
  pathLabel: string;
  /** 别名与 T19 合并旧入口名称 */
  aliases: readonly string[];
  /** 适用平台或开发态条件（默认 "all"） */
  condition?: SettingControlCondition;
}

/**
 * 分区级索引。label 与 SETTING_NAV 一致，别名按各档实际内容写；
 * 顺序即界面顺序（常用 → AI 与协作 → 系统），无结果时按原序展示。
 */
export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = [
  {
    id: "appearance",
    label: "外观",
    aliases: [
      "主题", "深色", "浅色", "暗色", "配色", "颜色", "色卡", "自定义主题", "跟随系统", "自动深浅", "我的配色",
      "透明度", "磨砂", "毛玻璃", "侧栏透明", "顶栏透明", "玻璃", "透视", "壁纸",
      "应用图标", "图标", "程序坞", "Dock", "任务栏图标", "托盘图标",
      "界面大小", "界面缩放", "缩放", "放大", "缩小", "字太小", "看不清", "分辨率", "高分屏",
      "顶栏", "顶栏快捷", "快捷操作", "快捷按钮", "右上角", "从手机添加", "命令面板", "提示词",
      "侧栏用量圆环", "用量圆环", "全部圆环", "极简单环",
      "theme", "appearance", "opacity", "blur", "icon", "zoom", "topbar",
    ],
  },
  {
    id: "chat",
    label: "聊天",
    aliases: [
      "聊天字号", "聊天字体", "正文大小", "对话字号", "对话字体", "衬线", "楷体", "现代黑体", "阅读", "排版",
      "行内代码", "行内代码颜色", "代码颜色", "聊天滚动条", "滚动条", "常显", "聊天预览", "实时预览",
      "工作界面", "默认工作界面", "旧对话直接进终端", "打开对话时先显示", "聊天模式", "终端模式", "原生模式", "聊天层", "终端层", "默认聊天", "默认终端",
      "状态栏", "底部状态栏",
      "地平光晕", "新对话地平光晕", "新对话背景", "光晕", "概览卡", "科研概览卡", "新对话科研概览卡", "热力图",
      "chat", "typography", "reading", "scrollbar", "composer",
    ],
  },
  {
    id: "pet",
    label: "桌宠与形象",
    aliases: [
      "宠物", "宠物与助手", "桌宠", "桌宠与形象", "桌面宠物", "悬浮宠物", "小桌", "桌面助手", "助手形象", "桌宠形象", "项目助手形象", "选择形象",
      "黑猫", "桌角黑猫", "像素小桌机", "小桌机", "极简石碑", "石碑", "monolith",
      "在桌面上显示桌宠", "提醒方式", "动作风格", "桌宠大小", "小桌说话", "小桌动作", "小桌大小", "安静", "活泼", "静音", "悬浮", "置顶",
      "栖息宠物", "输入框宠物", "输入框栖息宠物", "显示输入框栖息宠物", "陪伴写作", "点戳", "散步",
      "pet", "buddy", "deskpet", "cat", "bot",
    ],
  },
  {
    id: "terminal",
    label: "终端",
    aliases: [
      "字体", "字号", "字体大小", "等宽字体", "终端字体", "终端字号", "终端渲染",
      "渲染器", "画布", "GPU", "WebGL", "DOM", "兼容模式", "性能", "卡顿", "流畅",
      "调色板", "终端调色板", "终端配色", "滚动缓冲", "滚动缓冲行数", "回滚", "scrollback", "底色", "向 Agent 告知终端底色", "预览",
      "外部终端", "外部终端权限", "外部终端默认完全访问", "完全访问", "跳过确认", "终端应用", "iTerm", "Ghostty", "PowerShell", "cmd",
      "shell", "内置终端 shell", "pwsh", "PowerShell 7", "Git Bash", "bash", "zsh", "fish",
      "自定义运行时", "运行时", "命令",
      "terminal", "font", "runtime",
    ],
  },
  {
    id: "startup",
    label: "通用",
    aliases: [
      "启动", "启动行为", "开机自启", "登录时启动", "默认页面", "启动时进入",
      "关闭窗口", "关闭窗口时", "关窗", "留在后台", "退出", "托盘",
      "导航形态", "默认侧栏形态", "默认导航形态", "侧栏", "导航", "隐藏侧栏", "展开侧栏", "图标侧栏",
      "通知", "系统通知", "播报", "一轮做完时提醒", "防休眠", "运行时保持唤醒", "自动收尾旧对话", "听写词典",
      "权限", "系统权限", "隐私权限", "麦克风", "语音识别", "本地语音识别", "离线语音", "语音模型", "SenseVoice", "Whisper", "听写", "录屏", "截屏", "辅助功能", "自动化",
      "general", "startup", "launch", "nav", "notification", "permission", "microphone",
    ],
  },
  {
    id: "hotkeys",
    label: "快捷键",
    aliases: [
      "快捷键", "页面快捷键", "全局快捷键", "固定快捷键", "热键", "键盘", "按键", "绑定", "组合键", "冲突",
      "新对话", "新项目", "搜索对话和项目", "项目助手", "在侧栏里选对话", "聊天 / 终端", "命令面板", "隐藏侧栏",
      "shortcut", "hotkey", "keybinding",
    ],
  },
  {
    id: "integration",
    label: "AI 与 Agent",
    aliases: [
      "集成", "AI", "AI 配置", "AI 专用", "AI 专用配置", "模型", "按功能", "按功能单独配置",
      "自动命名", "会话自动命名", "起名", "命名", "会话标题", "改标题", "标题",
      "翻译", "提交信息", "摘要", "PR 描述", "冲突建议", "雷达解读",
      "hooks", "注意力", "精确注意力", "精确注意力标记",
      "环境变量", "共用环境变量", "遥测", "计费说明", "Claude 计费", "Claude 计费说明",
      "沙箱", "Windows 沙箱", "Codex 沙箱", "定时任务", "定时任务里 Codex 用 Windows 沙箱",
      "出图", "出图模型", "画图", "生图", "图片生成", "gpt-image", "image",
      "integration", "agent", "env",
    ],
  },
  {
    id: "collab",
    label: "手机与协作",
    aliases: [
      "手机", "手机工作台", "开启手机工作台本机服务", "PWA", "扫码", "配对", "Cloudflare", "Tailscale", "加密通道", "手机看文件", "远程",
      "围观", "只读链接", "围观链接", "分享", "导师", "同门", "批注", "guest", "share",
      "飞书", "飞书通道", "步骤与目标通知", "夜间免打扰", "机器人", "bot", "feishu", "lark", "手机上指挥", "项目助手",
      "mobile", "workbench", "collab", "remote",
    ],
  },
  {
    id: "profile",
    label: "研究档案",
    aliases: [
      "研究档案", "记一条新习惯", "附给 AI", "研究背景", "研究方向", "方法偏好", "数据处理习惯", "写作偏好", "导师意见", "放弃的方向",
      "跨项目", "记忆", "长期记忆", "个人档案", "文献总表", "读过的文献", "profile", "memory",
    ],
  },
  {
    id: "stats",
    label: "用量与预算",
    aliases: [
      "统计", "用量", "花费", "成本", "额度", "余额", "汇率", "汇率（USD→CNY）", "货币", "内部活动",
      "预算", "安全上限", "每日上限", "每日花费安全上限（美元）", "花费上限", "超额", "撞超额扣费前自动拦截", "拦截", "防超额", "扣费",
      "图表", "价目", "定价", "自定义定价", "价格", "没有价格", "算不出价",
      "stats", "usage", "cost", "quota", "budget",
    ],
  },
  {
    id: "network",
    label: "网络",
    aliases: [
      "网络", "代理", "出网代理", "proxy", "HTTP 代理", "不走代理", "不走代理的地址", "白名单", "NO_PROXY",
      "线路体检", "出口", "连通性",
      "镜像", "brew", "brew 镜像", "Homebrew", "国内镜像",
      "学校图书馆", "图书馆", "CARSI", "校外访问", "校外访问链接", "已存的学校登录", "文献全文", "浏览器", "登录", "会话",
      "network", "library",
    ],
  },
  {
    id: "diag",
    label: "诊断",
    aliases: [
      "诊断", "日志", "应用日志", "导出日志", "排查", "报错", "依赖", "依赖体检", "体检", "自检",
      "后台任务", "停止任务", "Git", "Node.js", "Quarto", "TeX",
      "配置快照", "生效配置", "生效配置快照", "诊断包",
      "diagnostics", "log", "debug",
    ],
  },
  {
    id: "storage",
    label: "数据与存储",
    aliases: [
      "数据", "存储", "存放位置", "目录", "项目目录", "位置", "路径", "导出", "备份",
      "清理", "缓存", "清缓存", "打开文件夹", "定位", "卸载", "彻底卸载 Mesa", "删除", "回收站", "快照", "工作树", "工作副本", "占用", "磁盘", "C盘", "换盘", "存储位置", "自定义位置", "挪位置", "迁移",
      "内部对话", "内部 AI", "后台对话", "清理对话", "保留天数", "自动清理",
      "storage", "data", "folder", "path",
    ],
  },
  {
    id: "about",
    label: "更新与关于",
    aliases: [
      "更新", "升级", "检查更新", "预览可更新状态", "预览更新进度", "下载更新", "新版本", "update", "upgrade",
      "关于", "版本", "主页", "项目主页", "开源", "许可", "许可证", "开源许可", "开源许可与致谢",
      "第三方", "组件", "版权", "致谢", "隐私", "商标", "反馈", "发送反馈", "问题反馈",
      "数据来源", "邮箱直发", "授权码", "SMTP", "反馈邮箱", "issue", "licenses",
      "about", "version", "标星", "star",
    ],
  },
];

const SECTION_LABELS = new Map<SettingSectionId, string>(
  SETTINGS_SEARCH_INDEX.map((s) => [s.id, s.label]),
);

function makeCtrl(
  id: string,
  sectionId: SettingSectionId,
  title: string,
  aliases: readonly string[] = [],
  condition: SettingControlCondition = "all",
): SettingControlEntry {
  const sectionLabel = SECTION_LABELS.get(sectionId) ?? sectionId;
  return {
    id,
    title,
    sectionId,
    sectionLabel,
    pathLabel: `${sectionLabel} → ${title}`,
    aliases,
    condition,
  };
}

/**
 * 控件级搜索索引：覆盖设置页全部静态/动态 Row、CardRow、Card、SubHeading 可见标题及 T19 收归旧入口别称。
 */
export const SETTING_CONTROLS_INDEX: readonly SettingControlEntry[] = [
  // 外观
  makeCtrl("appearance:theme", "appearance", "主题与配色", ["主题", "深色", "浅色", "配色", "跟随系统深浅", "深浅各选一套", "我的配色", "导入配色", "复制配色", "分享主题"]),
  makeCtrl("appearance:opacity", "appearance", "侧栏 / 顶栏透明度", ["毛玻璃", "磨砂", "侧栏透明", "顶栏透明", "opacity"]),
  makeCtrl("appearance:high-contrast", "appearance", "提高对比度", ["高对比度", "对比度", "字太淡", "看不清", "contrast"]),
  makeCtrl("appearance:motion", "appearance", "动态效果", ["减少动态效果", "减弱动效", "动画", "过渡", "晕", "motion"]),
  makeCtrl("appearance:ui-zoom", "appearance", "界面大小", ["界面缩放", "放大", "缩小", "高分屏", "字太小", "zoom"]),
  makeCtrl("appearance:app-icon", "appearance", "应用图标", ["Dock 图标", "程序坞图标", "托盘图标"], "macos"),
  makeCtrl("appearance:rail-quota-style", "appearance", "侧栏用量圆环", ["用量圆环", "全部圆环", "极简单环", "左下角", "侧栏额度", "单环", "多环"]),
  makeCtrl("appearance:topbar-quick-actions", "appearance", "顶栏快捷操作", ["顶栏按钮", "右上角快捷按钮", "从手机添加", "自定义顶栏快捷操作"]),

  // 聊天
  makeCtrl("chat:font-size", "chat", "聊天字号", ["正文大小", "对话字号"]),
  makeCtrl("chat:font-family", "chat", "聊天字体", ["对话字体", "衬线", "楷体", "现代黑体"]),
  makeCtrl("chat:inline-code-color", "chat", "行内代码颜色", ["代码颜色", "行内代码"]),
  makeCtrl("chat:scrollbar", "chat", "聊天滚动条", ["滚动条常显"]),
  makeCtrl("chat:width", "chat", "正文宽度", ["对话宽度", "聊天宽度", "栏宽", "行宽", "宽屏"]),
  makeCtrl("chat:code-font", "chat", "代码字体", ["代码块字体", "编辑器字体", "等宽", "diff 字体"]),
  makeCtrl("chat:code-font-size", "chat", "代码字号", ["代码块字号", "编辑器字号", "代码大小"]),
  makeCtrl("chat:live-preview", "chat", "实时预览", ["聊天预览", "排版预览"]),
  makeCtrl("chat:default-surface", "chat", "默认工作界面", ["打开对话时先显示", "默认聊天", "默认终端", "聊天模式", "终端模式", "整页步进器归宿"]),
  makeCtrl("chat:history-in-terminal", "chat", "旧对话直接进终端", ["打开旧对话", "接回终端", "历史对话进终端"]),
  makeCtrl("chat:send-key", "chat", "发送键", ["回车发送", "Enter", "Ctrl+Enter", "换行", "发送快捷键"]),
  makeCtrl("chat:process", "chat", "过程详细程度", ["简洁", "常规", "显示思考", "详尽", "详细", "思考过程", "工具调用", "展开过程", "默认显示的过程", "verbose"]),
  makeCtrl("chat:status-bar", "chat", "底部状态栏", ["状态栏"]),
  makeCtrl("chat:horizon-glow", "chat", "新对话地平光晕", ["地平光晕", "新对话背景"]),
  makeCtrl("chat:research-overview-card", "chat", "新对话科研概览卡", ["科研概览卡", "活跃度热力图"]),

  // 宠物与助手
  makeCtrl("pet:avatar", "pet", "选择形象", ["助手形象", "黑猫", "像素小桌机", "极简石碑", "monolith"]),
  makeCtrl("pet:desktop-buddy", "pet", "在桌面上显示桌宠", ["桌面悬浮宠物", "悬浮桌宠"]),
  makeCtrl("pet:remind-mode", "pet", "提醒方式", ["小桌说话", "安静", "静音"]),
  makeCtrl("pet:motion-style", "pet", "动作风格", ["小桌动作", "活泼"]),
  makeCtrl("pet:size", "pet", "桌宠大小", ["小桌大小"]),
  makeCtrl("pet:composer-buddy", "pet", "显示输入框栖息宠物", ["聊天输入框栖息宠物", "输入框宠物", "陪伴写作"]),

  // 终端
  makeCtrl("terminal:renderer", "terminal", "终端渲染", ["WebGL", "DOM", "渲染器", "卡顿", "GPU"]),
  makeCtrl("terminal:builtin-shell", "terminal", "内置终端 shell", ["默认 shell", "pwsh", "PowerShell", "Git Bash", "zsh", "bash"]),
  makeCtrl("terminal:font-size", "terminal", "终端字号", ["等宽字号", "终端字体大小"]),
  makeCtrl("terminal:font-family", "terminal", "终端字体", ["等宽字体", "JetBrains Mono"]),
  makeCtrl("terminal:palette", "terminal", "终端调色板", ["终端配色"]),
  makeCtrl("terminal:scrollback", "terminal", "滚动缓冲行数", ["回滚行数", "scrollback"]),
  makeCtrl("terminal:colorfgbg", "terminal", "向 Agent 告知终端底色", ["COLORFGBG", "终端底色"]),
  makeCtrl("terminal:external-app", "terminal", "外部终端", ["iTerm", "Ghostty", "Windows Terminal", "终端应用"]),
  makeCtrl("terminal:external-full-access", "terminal", "外部终端默认完全访问", ["外部终端权限", "跳过确认"]),
  makeCtrl("terminal:custom-runtime", "terminal", "自定义运行时", ["自定义命令", "custom runtime"]),

  // 通用
  makeCtrl("startup:default-page", "startup", "启动时进入", ["默认页面", "启动行为", "开机进入"]),
  makeCtrl("startup:login-start", "startup", "登录时启动", ["开机自启", "开机启动", "自启动", "登录启动项"]),
  makeCtrl("startup:close-behavior", "startup", "关闭窗口时", ["关窗留在后台", "最小化到托盘", "直接退出"]),
  makeCtrl("startup:notifications", "startup", "系统通知", ["桌面通知"]),
  makeCtrl("startup:turn-done", "startup", "一轮做完时提醒", ["完成通知", "回复完成提醒", "做完通知"]),
  makeCtrl("startup:keep-awake", "startup", "运行时保持唤醒", ["防休眠", "防睡眠", "不休眠", "保持唤醒"]),
  makeCtrl("startup:keep-awake-battery", "startup", "用电池时也保持唤醒", ["电池", "省电"]),
  makeCtrl("startup:nav-mode", "startup", "默认侧栏形态", ["默认导航形态", "隐藏侧栏", "展开侧栏", "图标侧栏"]),
  makeCtrl("startup:auto-settle", "startup", "自动收尾旧对话", ["自动归档", "归档旧对话", "旧对话"]),
  makeCtrl("startup:permissions", "startup", "系统权限", ["麦克风", "录屏", "截屏", "辅助功能", "隐私权限"], "macos"),
  makeCtrl("startup:dictation-terms", "startup", "听写词典", ["专业词", "词典", "热词", "术语", "人名", "语音纠错"]),
  makeCtrl("startup:local-speech", "startup", "本地语音识别", ["离线语音", "语音模型", "SenseVoice", "Whisper", "听写", "语音输入"]),

  // 快捷键（含动态页切行与 T19 合并旧入口别称）
  makeCtrl("hotkeys:pages", "hotkeys", "页面快捷键", ["页面切换", "页切快捷键"]),
  ...PAGE_HOTKEY_DEFS.map((p) =>
    makeCtrl(
      `hotkeys:page:${p.id}`,
      "hotkeys",
      p.label,
      p.id === "workbench"
        ? ["模板库快捷键", "专家团", "专家团快捷键", "流程模板", "发起研讨", "独立会审入口"]
        : [`${p.label}快捷键`, p.id],
    ),
  ),
  makeCtrl("hotkeys:global", "hotkeys", "全局快捷键", ["全局热键"]),
  makeCtrl("hotkeys:new-chat", "hotkeys", "新对话", ["快速开聊", "新建聊天快捷键"]),
  makeCtrl("hotkeys:new-project", "hotkeys", "新项目", ["新建项目快捷键"]),
  makeCtrl("hotkeys:rail-search", "hotkeys", "搜索对话和项目", ["侧栏搜索快捷键", "放大镜快捷键"]),
  makeCtrl("hotkeys:assistant", "hotkeys", "项目助手", ["独立项目助手", "项目助手面板", "问项目助手", "在主对话询问项目进度"]),
  makeCtrl("hotkeys:focus-rail", "hotkeys", "在侧栏里选对话", ["聚焦侧栏", "光标移到侧栏"]),
  makeCtrl("hotkeys:toggle-surface", "hotkeys", "聊天 / 终端", ["切换聊天和终端", "聊天终端切换"]),
  makeCtrl("hotkeys:palette", "hotkeys", "命令面板", ["⌘K", "Ctrl+K"]),
  makeCtrl("hotkeys:hide-chrome", "hotkeys", "隐藏侧栏", ["专注模式", "收起侧栏快捷键"]),
  makeCtrl("hotkeys:fixed", "hotkeys", "固定快捷键", ["不可改快捷键", "关掉这段对话", "界面放大缩小"]),

  // AI 与 Agent
  makeCtrl("integration:ai-dedicated", "integration", "AI 专用配置", ["内置 AI 模型", "内部 AI 连接"]),
  makeCtrl("integration:per-feature", "integration", "按功能单独配置", ["翻译模型", "提交信息模型", "摘要模型", "雷达解读模型"]),
  makeCtrl("integration:auto-title", "integration", "会话自动命名", ["自动起名", "会话标题生成"]),
  makeCtrl("integration:commit-style", "integration", "提交信息风格", ["提交风格", "commit 风格", "提交说明写法"]),
  makeCtrl("integration:codex-win-sandbox", "integration", "定时任务里 Codex 用 Windows 沙箱", ["Codex 沙箱", "Windows 沙箱"], "windows"),
  makeCtrl("integration:image-model", "integration", "出图模型", ["科研做图模型", "生图模型", "画图模型", "gpt-image"]),
  makeCtrl("integration:shared-env", "integration", "环境变量", ["共用环境变量", "全局环境变量"]),
  makeCtrl("integration:attention-hooks", "integration", "精确注意力标记", ["Agent hooks", "hooks 开关"]),
  makeCtrl("integration:claude-billing", "integration", "Claude 计费说明", ["遥测与计费提示"]),

  // 手机与协作
  makeCtrl("collab:mobile-workbench", "collab", "开启手机工作台本机服务", ["手机工作台", "围观链接", "只读围观", "导师围观", "扫码配对", "Cloudflare", "Tailscale"]),
  makeCtrl("collab:feishu-notify", "collab", "步骤与目标通知", ["飞书机器人", "飞书通道", "手机上指挥"]),
  makeCtrl("collab:feishu-quiet", "collab", "夜间免打扰", ["飞书免打扰"]),

  // 研究档案
  makeCtrl("profile:new-habit", "profile", "记一条新习惯", ["研究档案", "附给 AI", "写作偏好", "方法偏好", "导师意见", "研究方向"]),

  // 用量与预算
  makeCtrl("stats:exchange-rate", "stats", "汇率（USD→CNY）", ["美元汇率", "人民币折算"]),
  makeCtrl("stats:daily-cap", "stats", "每日花费安全上限（美元）", ["每日预算上限", "安全上限"]),
  makeCtrl("stats:auto-block", "stats", "撞超额扣费前自动拦截", ["超额自动拦截", "防超额扣费"]),
  makeCtrl("stats:custom-pricing", "stats", "自定义定价", ["模型价目", "缓存读价", "缓存写价"]),

  // 网络
  makeCtrl("network:outbound-proxy", "network", "出网代理", ["HTTP 代理", "SOCKS5 代理", "Clash", "V2Ray"]),
  makeCtrl("network:route-check", "network", "线路体检", ["连通性测试", "出口检测"]),
  makeCtrl("network:no-proxy", "network", "不走代理的地址", ["NO_PROXY", "代理白名单"]),
  makeCtrl("network:brew-mirror", "network", "brew 镜像", ["Homebrew 国内镜像"], "macos"),
  makeCtrl("network:library", "network", "学校图书馆", ["机构访问", "图书馆入口"]),
  makeCtrl("network:inst-proxy", "network", "校外访问链接", ["CARSI", "WebVPN", "EZproxy"]),
  makeCtrl("network:saved-inst-login", "network", "已存的学校登录", ["清除学校登录会话", "图书馆 Cookie"]),

  // 诊断
  makeCtrl("diag:bundle", "diag", "诊断包", ["导出诊断包", "排障打包"]),
  makeCtrl("diag:effective-config", "diag", "生效配置快照", ["导出配置快照"]),
  makeCtrl("diag:dep-check", "diag", "依赖体检", ["Git", "Node.js", "Python", "Quarto", "TeX", "环境自检"]),
  makeCtrl("diag:app-log", "diag", "应用日志", ["查看日志", "清空日志", "复制日志"]),

  // 数据与存储
  makeCtrl("storage:worktree-dir", "storage", "存放位置", ["工作副本位置", "工作树目录", "挪出 C 盘"]),
  makeCtrl("storage:uninstall", "storage", "卸载", ["彻底卸载 Mesa", "清除本机数据"]),

  // 更新与关于
  makeCtrl("about:check-update", "about", "检查更新", ["软件更新", "下载新版本", "旧更新分区"]),
  makeCtrl("about:dev-preview-ready", "about", "预览可更新状态", ["开发态更新预览"], "dev"),
  makeCtrl("about:dev-preview-progress", "about", "预览更新进度", ["开发态进度预览"], "dev"),
  makeCtrl("about:feedback", "about", "发送反馈", ["问题反馈", "提 Issue"]),
  makeCtrl("about:licenses", "about", "关于 Mesa", ["开源许可与致谢", "第三方组件许可", "版本号"]),
];

const VALID_SECTION_IDS = new Set<string>(SETTINGS_SEARCH_INDEX.map((entry) => entry.id));

/** 组装跳往指定设置分区（可选直达具体控件标题）的请求串 */
export function formatSettingTargetReq(
  sectionId: SettingSectionId,
  controlTitle?: string | null,
): string {
  const title = controlTitle?.trim();
  return title ? `${sectionId}${SETTING_TARGET_DELIM}${title}` : sectionId;
}

/** 解析设置跳转请求（兼容纯分区 ID、旧合并分区别名与「分区::控件标题」直达格式） */
export function parseSettingTargetReq(
  req: string | null | undefined,
): { sectionId: SettingSectionId; controlTitle: string | null } | null {
  if (!req) return null;
  const delimIdx = req.indexOf(SETTING_TARGET_DELIM);
  const rawSection = (delimIdx >= 0 ? req.slice(0, delimIdx) : req).trim();
  const rawControl = delimIdx >= 0 ? req.slice(delimIdx + SETTING_TARGET_DELIM.length).trim() : "";
  const mapped = LEGACY_SECTION_ALIAS[rawSection] ?? rawSection;
  if (VALID_SECTION_IDS.has(mapped)) {
    // 若通过旧入口别名（如 "assistant"）跳入且未显式带控件名，补上唯一目标控件名
    const defaultCtrl =
      !rawControl && rawSection === "assistant"
        ? "项目助手"
        : !rawControl && rawSection === "project-assistant"
          ? "项目助手"
          : !rawControl && (rawSection === "consult" || rawSection === "expert-teams")
            ? "模板库"
            : !rawControl && rawSection === "update"
              ? "检查更新"
              : null;
    return {
      sectionId: mapped as SettingSectionId,
      controlTitle: rawControl || defaultCtrl,
    };
  }
  // 兜底：若直接传入了控件 ID 或可见标题，也能解析到唯一控件
  const byCtrl = SETTING_CONTROLS_INDEX.find(
    (c) => c.id === req.trim() || norm(c.title) === norm(req),
  );
  if (byCtrl) {
    return { sectionId: byCtrl.sectionId, controlTitle: byCtrl.title };
  }
  return null;
}

/** 归一化分区 ID：识别合法分区并兼容已合并的旧 ID（如 "update" → "about"）及带控件目标的请求串 */
export function resolveSettingSection(id: string | null | undefined): SettingSectionId | null {
  return parseSettingTargetReq(id)?.sectionId ?? null;
}

/** 查询归一：小写 + 去首尾空白。中文不分词，直接 substring。 */
function norm(s: string): string {
  return s.trim().toLocaleLowerCase();
}

/** 一档的全部可搜文字（档名 + 别名 + 该档下所有控件标题与别名）。 */
function entryText(entry: SettingsSearchEntry): string {
  const ctrlText = SETTING_CONTROLS_INDEX.filter((c) => c.sectionId === entry.id)
    .map((c) => `${c.title} ${c.aliases.join(" ")}`)
    .join(" ");
  return norm(`${entry.label} ${entry.aliases.join(" ")} ${ctrlText}`);
}

/**
 * 复合词：用户会把两个词连着打成一个查询（「依赖体检」「字体大小」），中间没有空格，
 * 而这个组合本身不在任何一条别名里——两条别名各管一半。拆成两半，两半都命中同档
 * 才算命中。只在长度够拆时才试（每半至少 2 字），短查询拆了没意义还会误伤。
 */
function matchesCompound(hay: string, q: string): boolean {
  if (q.length < 4) return false;
  for (let i = 2; i <= q.length - 2; i++) {
    if (hay.includes(q.slice(0, i)) && hay.includes(q.slice(i))) return true;
  }
  return false;
}

function controlVisibleForEnv(
  ctrl: SettingControlEntry,
  opts?: { platform?: "windows" | "macos" | "linux"; isDev?: boolean },
): boolean {
  const cond = ctrl.condition ?? "all";
  if (cond === "all") return true;
  if (cond === "dev") return opts?.isDev !== false;
  if (cond === "windows") return !opts?.platform || opts.platform === "windows";
  if (cond === "macos") return !opts?.platform || opts.platform === "macos";
  return true;
}

/**
 * 按查询过滤具体设置控件（空查询返回空数组；按原名全等 → 原名前缀 → 原名包含 → 别名全等 → 别名包含 → 复合词排序）。
 */
export function searchSettingControls(
  query: string,
  opts?: { platform?: "windows" | "macos" | "linux"; isDev?: boolean },
): SettingControlEntry[] {
  const q = norm(query);
  if (!q) return [];
  const tiers: SettingControlEntry[][] = [[], [], [], [], [], []];
  for (const ctrl of SETTING_CONTROLS_INDEX) {
    if (!controlVisibleForEnv(ctrl, opts)) continue;
    const title = norm(ctrl.title);
    const aliases = ctrl.aliases.map(norm);
    const hay = norm(`${ctrl.sectionLabel} ${ctrl.title} ${ctrl.aliases.join(" ")}`);
    if (title === q) tiers[0].push(ctrl);
    else if (title.startsWith(q)) tiers[1].push(ctrl);
    else if (title.includes(q)) tiers[2].push(ctrl);
    else if (aliases.some((a) => a === q)) tiers[3].push(ctrl);
    else if (aliases.some((a) => a.includes(q))) tiers[4].push(ctrl);
    else if (matchesCompound(hay, q)) tiers[5].push(ctrl);
  }
  return tiers.flat();
}

/**
 * 按查询过滤档位。空查询返回全部（调用方据此决定是否显示「无结果」）。
 *
 * 分档排序，从强到弱（同时汇总分区级别名与控件级标题/别名，保证界面任意可见标题均可搜到对应分区）：
 *   1. 档名命中——用户打的就是档名，必须在最前；
 *   2. 别名或控件原名**全等**；
 *   3. 别名或控件原名包含；
 *   4. 复合词（见 matchesCompound）。
 */
export function searchSettings(query: string): SettingsSearchEntry[] {
  const q = norm(query);
  if (!q) return [...SETTINGS_SEARCH_INDEX];
  const tiers: SettingsSearchEntry[][] = [[], [], [], []];
  for (const entry of SETTINGS_SEARCH_INDEX) {
    const label = norm(entry.label);
    if (label.includes(q)) {
      tiers[0].push(entry);
      continue;
    }
    const controls = SETTING_CONTROLS_INDEX.filter((c) => c.sectionId === entry.id);
    const aliases = [
      ...entry.aliases.map(norm),
      ...controls.map((c) => norm(c.title)),
      ...controls.flatMap((c) => c.aliases.map(norm)),
    ];
    if (aliases.some((a) => a === q)) tiers[1].push(entry);
    else if (aliases.some((a) => a.includes(q))) tiers[2].push(entry);
    else if (matchesCompound(entryText(entry), q)) tiers[3].push(entry);
  }
  return tiers.flat();
}

/**
 * 在设置内容容器内定位具体控件：展开外层折叠块（details）、滚动居中并聚焦首个可交互子控件。
 */
export function focusSettingControlInContainer(
  container: ParentNode | null | undefined,
  controlTitle: string | null | undefined,
): HTMLElement | null {
  const wanted = controlTitle?.trim();
  if (!container || !wanted) return null;
  const candidates = Array.from(
    container.querySelectorAll<HTMLElement>(
      "[data-setting-control], [data-setting-card], [data-setting-heading], [aria-label]",
    ),
  );
  const readAttr = (el: HTMLElement): string =>
    el.getAttribute("data-setting-control") ??
    el.getAttribute("data-setting-card") ??
    el.getAttribute("data-setting-heading") ??
    el.getAttribute("aria-label") ??
    "";
  const target =
    candidates.find(
      (el) =>
        el.getAttribute("data-setting-control") === wanted ||
        el.getAttribute("data-setting-card") === wanted ||
        el.getAttribute("data-setting-heading") === wanted,
    ) ??
    candidates.find((el) => el.getAttribute("aria-label") === wanted) ??
    candidates.find((el) => norm(readAttr(el)) === norm(wanted));
  if (!target) return null;

  // 若目标嵌在折叠的 <details> 内，先自动展开
  let cur: HTMLElement | null = target;
  while (cur) {
    if (cur.tagName === "DETAILS" && !(cur as HTMLDetailsElement).open) {
      (cur as HTMLDetailsElement).open = true;
    }
    cur = cur.parentElement;
  }

  target.scrollIntoView?.({ block: "center" });

  const focusable = target.querySelector<HTMLElement>(
    'input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]):not([aria-hidden="true"]), [tabindex]:not([tabindex="-1"])',
  );
  const toFocus = focusable ?? target;
  if (toFocus === target && !target.hasAttribute("tabindex")) {
    target.setAttribute("tabindex", "-1");
  }
  try {
    toFocus.focus({ preventScroll: true });
  } catch {
    toFocus.focus();
  }
  return toFocus;
}
