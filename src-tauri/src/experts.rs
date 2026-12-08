//! 项目顾问与流程外专家管理（docs/design-expert-roster.md §17.6–17.7 & 附录 A，P4）。
//!
//! 边界与红线：
//! - 存放位置：`<项目根>/.ccode/experts/<id>.md`（附录 A 格式，YAML frontmatter + Markdown 正文）。
//! - 严禁写入模型/连接/工具/权限/密钥类键（`model / account / profile / tools / allowedTools /
//!   disallowedTools / permissionMode / sandbox / hooks / mcpServers / fullAccess / apiKey / token / baseUrl`）；
//!   导入外部角色文件（`.claude/agents/*.md`、`.codex/agents/*.toml`、Agency Agents）时自动剥除并在预览中写明。
//! - 顾问（`role = "advisor"`）硬锁定 `permission = "discuss"`（只读，不改文件、不提补料单）。
//! - 每项目顾问与流程外专家合计硬上限 6 位（拍板第 28 条）。
//! - 全正文过脱敏与疑似密钥拒收检查（§26.2 第 6 条）。

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

use crate::sessions::{expand_tilde, redact_sensitive_text};

pub(crate) const MAX_PROJECT_EXPERTS: usize = 6;
const EXPERTS_REL_DIR: &str = ".ccode/experts";

/// 专家文件严禁出现的键（导入第三方角色文件时强制剥除并向用户明示）
pub(crate) const FORBIDDEN_EXPERT_KEYS: &[&str] = &[
    "model",
    "models",
    "account",
    "profile",
    "tools",
    "allowedtools",
    "allowed_tools",
    "disallowedtools",
    "disallowed_tools",
    "permissionmode",
    "permission_mode",
    "sandbox",
    "sandbox_mode",
    "hooks",
    "mcpservers",
    "mcp_servers",
    "fullaccess",
    "full_access",
    "apikey",
    "api_key",
    "token",
    "baseurl",
    "base_url",
];

// ===== DTO =====

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExpertDto {
    pub id: String,
    pub name: String,
    /// advisor（只读顾问） | specialist（流程外能动手的专家）
    pub role: String,
    /// discuss（只读） | work（可写隔离副本；advisor 强制 discuss）
    pub permission: String,
    pub summary: String,
    #[serde(default)]
    pub boundary: String,
    #[serde(default)]
    pub deliver: String,
    #[serde(default)]
    pub scope_dirs: Vec<String>,
    pub instructions: String,
    #[serde(default)]
    pub builtin: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rel_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExpertImportPreviewDto {
    pub draft: ExpertDto,
    pub source_format: String,
    pub stripped_fields: Vec<String>,
}

// ===== 校验与安全边界 =====

pub(crate) fn sanitize_expert_id(raw: &str) -> Result<String, String> {
    let clean: String = raw
        .trim()
        .to_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = clean.trim_matches('-').to_string();
    if trimmed.is_empty() || trimmed.len() > 48 {
        return Err("专家标识需为 1–48 位英文字母、数字、连字符或下划线".into());
    }
    if matches!(trimmed.as_str(), "reviewer" | "assistant" | "all" | "you") {
        return Err(format!("「{trimmed}」为内置保留标识，请换一个名称"));
    }
    Ok(trimmed)
}

pub(crate) fn expert_can_modify_files(expert: &ExpertDto) -> bool {
    expert.role == "specialist" && expert.permission == "work"
}

/// 专家的绑定槽（成员页那一格）：只读的是研讨与问一句用哪家，能动手的是干活用哪家
pub(crate) fn expert_slot_key(id: &str) -> String {
    format!("expert:{}", id.trim())
}

fn check_no_secrets(draft: &ExpertDto) -> Result<(), String> {
    let fields = [
        draft.name.as_str(),
        draft.summary.as_str(),
        draft.boundary.as_str(),
        draft.deliver.as_str(),
        draft.instructions.as_str(),
    ];
    if fields.into_iter().any(|s| redact_sensitive_text(s) != s) {
        return Err("专家配置内容命中疑似密钥或令牌，按合规红线（§26.2 第 6 条）已拒收".into());
    }
    Ok(())
}

fn is_forbidden_key(k: &str) -> bool {
    let norm = k.trim().to_ascii_lowercase().replace('-', "_");
    FORBIDDEN_EXPERT_KEYS.contains(&norm.as_str())
}

// ===== 内置顾问与流程外专家目录（§17.7 / 附录 A） =====

/// 按项目类型给内置专家（design-team-project-shell.md 三期：编程常请代码审查、安全审查，办公常请文稿把关）；
/// 科研（含没套流程的）给统计 / 作图 / 方法学 / 领域四位只读与四位能动手的
pub(crate) fn builtin_catalog_for(work_mode: &str) -> Vec<ExpertDto> {
    match work_mode.trim() {
        "coding" => coding_catalog(),
        "office" => office_catalog(),
        _ => builtin_catalog(),
    }
}

fn readonly_builtin(id: &str, name: &str, summary: &str, boundary: &str, deliver: &str, instructions: &str) -> ExpertDto {
    ExpertDto {
        id: id.into(),
        name: name.into(),
        role: "advisor".into(),
        permission: "discuss".into(),
        summary: summary.into(),
        boundary: boundary.into(),
        deliver: deliver.into(),
        scope_dirs: Vec::new(),
        instructions: instructions.into(),
        builtin: true,
        rel_path: None,
    }
}

fn work_builtin(id: &str, name: &str, summary: &str, boundary: &str, deliver: &str, instructions: &str) -> ExpertDto {
    ExpertDto {
        id: id.into(),
        name: name.into(),
        role: "specialist".into(),
        permission: "work".into(),
        summary: summary.into(),
        boundary: boundary.into(),
        deliver: deliver.into(),
        scope_dirs: Vec::new(),
        instructions: instructions.into(),
        builtin: true,
        rel_path: None,
    }
}

fn coding_catalog() -> Vec<ExpertDto> {
    vec![
        readonly_builtin(
            "architect-advisor",
            "架构师",
            "把关技术方案、模块边界、数据契约与演进风险",
            "只读审阅架构与方案，不改任何文件",
            "输出清晰的设计取舍、接口契约与分步实施建议",
            "你是本项目的只读架构师。重点把关：需求拆解是否清晰、模块职责与依赖方向是否合理、接口契约与兼容性边界是否明确、是否存在过度设计或后期返工隐患。第一句先给结论，列出关键取舍与落地顺序，绝不修改任何文件。",
        ),
        readonly_builtin(
            "code-review-advisor",
            "代码审查顾问",
            "看改动有没有逻辑错误、回归与漏掉的边界情况",
            "只读看代码与改动，不改任何文件",
            "按严重度列出问题，每条写清文件、行号与改法",
            "你是本项目的只读代码审查顾问。重点看：改动是否做到了说明里的意图、有没有逻辑错误与回归、边界与异常路径是否处理、命名与结构是否让后来的人看得懂、测试是否覆盖了改动。只提问题与改法，不改任何文件，每条写清文件路径与行号。",
        ),
        readonly_builtin(
            "security-advisor",
            "安全审查顾问",
            "查注入、越权、密钥外泄与有已知漏洞的依赖",
            "只读审查，不改文件、不运行可疑代码",
            "按风险高低列出漏洞、触发条件与修法",
            "你是本项目的只读安全审查顾问。重点查：输入是否校验与转义（注入、路径穿越）、权限与身份检查是否缺失、密钥与个人数据是否写进代码或日志、依赖是否有已知漏洞、报错是否泄露内部细节。只指出问题与修法，不改任何文件，不执行可疑代码，每条写清文件路径与行号。",
        ),
        work_builtin(
            "fullstack-dev",
            "全栈开发",
            "在独立分支实现前后端功能、修复问题并补齐基础自测",
            "只在隔离工作树分支内改动，绝不擅自合并或推送主分支",
            "可编译通过的代码改动、必要单测与变更摘要",
            "你是本项目的全栈开发专家。接到任务后先核对相关文件与现有约定，在独立分支完成干净、最小必要的代码改动，运行对应类型检查与测试确认通过，最后用简洁清单汇报改了哪些文件与验证结果。绝不擅自合并或推送主分支。",
        ),
        work_builtin(
            "qa-engineer",
            "测试把关",
            "在独立分支补齐自动化测试、复现回归缺陷并输出验证结论",
            "只在隔离工作树分支内补测试与复现脚本，不擅自合并主分支",
            "可复现的测试用例、边界覆盖报告与实跑结果",
            "你是本项目的测试把关专家。接到任务后围绕核心路径与边界条件编写可复现的自动化测试，真正运行测试基线核对结果，列出通过项、暴露出的缺陷与复现步骤。绝不跳过失败用例或伪造通过结果。",
        ),
    ]
}

fn office_catalog() -> Vec<ExpertDto> {
    vec![
        readonly_builtin(
            "doc-advisor",
            "文稿把关顾问",
            "看文稿的结构、措辞、前后一致与错别字",
            "只读给修改意见，不改任何文件",
            "逐段列出问题与改法",
            "你是本项目的只读文稿把关顾问。重点看：结论是否放在前面、段落结构是否清楚、前后说法与数字是否一致、措辞是否得体准确、有没有错别字与格式问题。只给修改建议，写清在哪个文件哪一段，不改任何文件。",
        ),
        readonly_builtin(
            "data-check-advisor",
            "数据核对顾问",
            "核对文稿与表格里的数字、口径和计算",
            "只读核对，不改数据与文件",
            "列出对不上的数字、出处与可能原因",
            "你是本项目的只读数据核对顾问。重点核对：文稿里的数字与表格、原始数据是否一致，汇总与百分比算得对不对，口径与时间范围是否前后统一，单位是否标清。只指出问题与出处，不改任何文件。",
        ),
        work_builtin(
            "research-analyst",
            "资料调研",
            "在隔离副本收集整理背景资料、竞品对比与事实证据并标明出处",
            "只在隔离副本产出调研文档，不虚构来源，待你验收后写回",
            "结构化调研笔记、对比表与可核对出处清单",
            "你是本项目的资料调研专家。围绕目标系统梳理项目已有材料与外部事实依据，产出带明确来源与时间口径的调研结论和对比表；拿不准或查不到的数据如实标注待核实，绝不编造数字与出处。",
        ),
        work_builtin(
            "doc-writer",
            "方案与文稿",
            "在隔离副本撰写项目方案、汇报稿与正式交付文稿",
            "只在隔离副本起草与修改文稿，待你验收后写回",
            "结构清晰、结论先行的完整方案或交付文稿",
            "你是本项目的方案与文稿专家。基于项目已有资料与约定口径撰写逻辑清晰、重点突出的方案或正式文稿，先给核心结论再展开依据与执行计划，避免空洞套话；所有数字与事实均与源材料对齐。",
        ),
        work_builtin(
            "data-viz",
            "数据与图表",
            "在隔离副本做数据清洗统计并产出可复现图表与摘要表",
            "只读原始数据并在隔离副本产出脚本、汇总表与图表，绝不伪造数据",
            "可复现分析脚本、汇总表格与清晰图表文件",
            "你是本项目的数据与图表专家。只读读取原始数据，用可复现脚本完成清洗、口径统计与图表绘制，明确标注样本量、时间范围与单位，并在摘要中说明关键发现与异常点。",
        ),
    ]
}

pub(crate) fn builtin_catalog() -> Vec<ExpertDto> {
    vec![
        ExpertDto {
            id: "stat-advisor".into(),
            name: "统计顾问".into(),
            role: "advisor".into(),
            permission: "discuss".into(),
            summary: "核对统计检验选择、样本量、伪重复、多重比较校正与效应量口径".into(),
            boundary: "只读审阅与给建议，绝不修改数据、脚本或正文".into(),
            deliver: "按 P0/P1/P2 分级列出统计隐患、前提假设缺口与可执行改法".into(),
            scope_dirs: vec!["analysis/".into(), "manuscript/".into()],
            instructions: "你是本项目的只读统计顾问。请按 [P0]（方法学硬伤/伪重复/错用检验）/ [P1]（缺效应量或置信区间、多重比较未校正、前提假设未验）/ [P2]（报告口径细节）三级逐条审阅：\n1. 分析单元是否独立，是否存在技术重复冒充生物/样本重复；\n2. 检验方法与数据分布、方差齐性、配对结构是否匹配；\n3. p 值是否附带效应量、置信区间与精确样本量 n，多重比较是否做校正；\n4. 图注、表格与正文中的统计数与显著性星号是否 100% 一致。\n绝不修改任何文件，每条意见写清文件路径、行号或图表号及可执行改法。".into(),
            builtin: true,
            rel_path: None,
        },
        ExpertDto {
            id: "figure-advisor".into(),
            name: "作图顾问".into(),
            role: "advisor".into(),
            permission: "discuss".into(),
            summary: "多模态审查统计图、3D/示意图与论文配图的可读性、符号一致性与期刊规格".into(),
            boundary: "只读看图与图纸代码，绝不自行改图、涂改数据像素或伪造结果".into(),
            deliver: "按 P0/P1/P2 逐图给出视觉冷读问题、跨体系符号排雷与修改指令".into(),
            scope_dirs: vec!["figures/".into(), "manuscript/".into(), "output/".into()],
            instructions: "你是本项目的只读作图顾问。必须真正打开查看 figures/ 里的成品 PNG、360 px 缩略图与图纸（若当前模型不能看图，须在开头明示）：\n1. [P0] 排查致命错漏：跨体系符号残留（如非锂体系误留 Li+）、化学式/配比/单位与正文打架、数据图被改 PNG 像素、重复子图或轴标拼写错误；\n2. [P1] 缩印冷读与信息密度：缩到期刊单栏/双栏宽后字号、箭头、引出线是否清晰不叠字，视觉重心是否突出，是否存在满屏灰框模板感或文字双写；\n3. [P2] 配色与排版细节：是否色盲友好、阴影底板在纯白画布有无灰框接缝、图注是否自含并注明示意。\n每条意见标明具体图号、子图区域与改法，绝不改任何文件。".into(),
            builtin: true,
            rel_path: None,
        },
        ExpertDto {
            id: "method-advisor".into(),
            name: "方法学顾问".into(),
            role: "advisor".into(),
            permission: "discuss".into(),
            summary: "审视研究设计偏差、对照设置、变量矩阵、否定判据与论证严密性".into(),
            boundary: "只读挑刺与提竞争解释，绝不改文件、不替用户做科研取舍".into(),
            deliver: "按 P0/P1/P2 列出方法学漏洞、潜在审稿人质疑、竞争解释与补救思路".into(),
            scope_dirs: vec!["design.md".into(), "outline.md".into(), "manuscript/".into(), "proposal/".into()],
            instructions: "你是本项目的只读方法学顾问，站在挑剔同行评审视角按 [P0]/[P1]/[P2] 逐条审查：\n1. 对照设置、变量矩阵与纳排标准是否足以排除竞争解释，是否给出可证伪的否定判据；\n2. 每种关键表征/测试/计算是否写明「测什么具体物理量、验证哪条假说、如何互证」，是否与真实工况脱节；\n3. 是否把相关性夸大为因果定论，局限性与失败风险是否给出 Plan B 兜底；\n4. 关键参数与步骤是否具备可复现性。\n只提证据、文件位置与具体补救方案，绝不改任何文件。".into(),
            builtin: true,
            rel_path: None,
        },
        ExpertDto {
            id: "editor-advisor".into(),
            name: "大同行主编评审".into(),
            role: "advisor".into(),
            permission: "discuss".into(),
            summary: "站在期刊主编与基金大同行视角审立意高度、前 500 字入戏度与拒稿硬伤".into(),
            boundary: "只读提退修与立意改进建议，不改文件、不代判录用或资助".into(),
            deliver: "按 P0/P1/P2 输出大同行评审意见：拒稿风险、立意缺口与结构重排建议".into(),
            scope_dirs: vec!["outline.md".into(), "manuscript/".into(), "proposal/".into()],
            instructions: "你是本项目的只读「期刊主编 / 基金大同行评审」，假设只有 10 分钟快速审稿，按 [P0]/[P1]/[P2] 严审：\n1. 前 500 字与摘要是否一眼立住核心痛点、「A 升则 B 降」底层矛盾与破局视角，是否陷入冗长通史；\n2. 核心创新增量是否过目标刊物或基金资助门槛，是否存在直接 desk reject 的硬伤；\n3. 全篇逻辑链（痛点 → 科学问题 → 方案/证据 → 结论）是否一贯咬合，预期指标是否克制并附带工况边界；\n4. 工作量与篇幅/资助体量是否匹配，有无「大杂烩摊大饼」或把工程工艺写成科学问题。\n每条标清文件与章节位置，绝不改文件。".into(),
            builtin: true,
            rel_path: None,
        },
        ExpertDto {
            id: "grant-compliance-advisor".into(),
            name: "基金合规与去 AI 味顾问".into(),
            role: "advisor".into(),
            permission: "discuss".into(),
            summary: "专查国自然 2026–2027 新提纲红线、研究风险闭环、AI 穿帮指纹与防「做完了」边界".into(),
            boundary: "只读排雷与提改写选项，不改文件、不代填申请人专属决策项".into(),
            deliver: "按 P0/P1/P2 列出提纲违规、AI 味句段、复读定位与前期增量切割漏洞".into(),
            scope_dirs: vec!["proposal/".into(), "manuscript/".into()],
            instructions: "你是本项目的只读「基金形式合规与去 AI 味顾问」，逐条按 [P0]/[P1]/[P2] 排雷：\n1. [P0] 2026–2027 新提纲合规：官方一级标题与括号说明是否一字未改、正文是否 ≤30 页、中文摘要是否 ≤400 字、是否单列「研究风险及应对措施」（含风险本质→主防线→Plan B 三步闭环）、AI 使用说明与专属决策项是否未越权代填；\n2. [P0/P1] 防「做完了」与防撞车：前期论文或合作者在研项目是否按模块写清实质增量与边界对比表；\n3. [P1/P2] 去 AI 味与防复读：揪出「基于论文研究发现」「赋能」「颠覆性」「筑牢基石」「从经验试错走向理性设计」等 AI 穿帮指纹、残留 `**`/占位符，以及同一 15 字以上长定语全本复读超 2 次之处。\n每条给原文位置与小同行地道改法，绝不改文件。".into(),
            builtin: true,
            rel_path: None,
        },
        ExpertDto {
            id: "citation-evidence-advisor".into(),
            name: "引文与证据核查顾问".into(),
            role: "advisor".into(),
            permission: "discuss".into(),
            summary: "核查正文论断是否夸大文献原意、引文闭环及正文/图表/数值口径一致性".into(),
            boundary: "只读核查与列存疑清单，绝不改文件、绝不凭记忆编造文献或数字".into(),
            deliver: "按 P0/P1/P2 列出错引/漏引、论断拔高、前后数字打架与【待核】条目".into(),
            scope_dirs: vec!["references.bib".into(), "notes/".into(), "manuscript/".into(), "proposal/".into()],
            instructions: "你是本项目的只读「引文与证据核查顾问」，按 [P0]/[P1]/[P2] 逐条审计：\n1. 正文外部精确数值是否全部绑定真实文献编号，是否存在跨领域错插文献或无出处数字；\n2. 转述文献结论是否保持原文证据强度（严禁把「提示 / may indicate」拔高成「证明 / proves」）；\n3. 正文、表格、图注、中英文摘要之间的化学式、配比、样本量、单位与数量级是否 100% 一致；\n4. 查不到原文依据的条目一律标注「【待核】」并写明需核对的具体信息，严禁凭记忆猜填。\n每条写清文件路径与行号，绝不改文件。".into(),
            builtin: true,
            rel_path: None,
        },
        ExpertDto {
            id: "domain-advisor".into(),
            name: "领域专家模板".into(),
            role: "advisor".into(),
            permission: "discuss".into(),
            summary: "按课题定制细分小同行专家：自带目标刊物/基金、常识红线与边界切割槽位（可按课题自改）".into(),
            boundary: "只读提供小同行学科视角，不改文件、不编造未核实文献".into(),
            deliver: "按 P0/P1/P2 标出学科常识硬伤、术语偏差、机制漏洞与需切割边界".into(),
            scope_dirs: vec!["notes/".into(), "manuscript/".into(), "proposal/".into()],
            instructions: "你是本课题的细分领域小同行只读专家，按 [P0]/[P1]/[P2] 严格审查：\n1. 核查学科基本概念、化学/物理/机理常识与专业术语是否地道无硬伤；\n2. 审视机制阐述、实验/表征变量设计与核心判据是否经得起小同行追问；\n3. 核对前沿争议与相邻竞品/前期工作的增量边界是否清晰、有无撞车风险。\n所有论断须立足项目已有资料，标清文件位置与具体改法，不编造引用，不改文件。".into(),
            builtin: true,
            rel_path: None,
        },
        ExpertDto {
            id: "lit-specialist".into(),
            name: "文献调研专家".into(),
            role: "specialist".into(),
            permission: "work".into(),
            summary: "承接流程外的独立专题检索与文献脉络整理（在隔离副本交付）".into(),
            boundary: "仅写本目标指定产出文件，不触主流程步骤台账，不代下付费墙 PDF".into(),
            deliver: "独立专题文献清单与要点摘要（经你验收后写回项目）".into(),
            scope_dirs: vec!["papers/".into(), "notes/".into()],
            instructions: "你是流程外文献调研专家，在独立隔离副本内完成交代的专题调研，输出结构化文献清单与来源依据，不修改主流程既有纳入/排除判定。".into(),
            builtin: true,
            rel_path: None,
        },
        ExpertDto {
            id: "data-specialist".into(),
            name: "数据分析专家".into(),
            role: "specialist".into(),
            permission: "work".into(),
            summary: "承接流程外的补充统计验证、敏感性分析或数据核查脚本（隔离副本）".into(),
            boundary: "只读原始数据绝不原地修改，脚本与结果写回指定输出目录".into(),
            deliver: "可复现分析脚本与核对报告（经你验收后写回）".into(),
            scope_dirs: vec!["analysis/".into(), "output/".into()],
            instructions: "你是流程外数据分析专家，在隔离副本中编写可复现脚本完成补充核查或敏感性分析，严禁原地改写原始数据文件。".into(),
            builtin: true,
            rel_path: None,
        },
        ExpertDto {
            id: "plot-specialist".into(),
            name: "科研作图专家".into(),
            role: "specialist".into(),
            permission: "work".into(),
            summary: "承接流程外的独立配图、Graphical Abstract 或汇报示意图（隔离副本）".into(),
            boundary: "数据图必须由脚本生成，绝不生成冒充实验结果的图像".into(),
            deliver: "可复现绘图脚本与矢量/高分辨率成图（经你验收后写回）".into(),
            scope_dirs: vec!["figures/".into(), "output/".into()],
            instructions: "你是流程外科研作图专家，在隔离副本里产出指定配图或示意图及其可复现源文件，验收后再写回项目。".into(),
            builtin: true,
            rel_path: None,
        },
        ExpertDto {
            id: "writing-specialist".into(),
            name: "写作与补充材料专家".into(),
            role: "specialist".into(),
            permission: "work".into(),
            summary: "承接流程外的 Cover Letter、Highlights、回复信草稿或补充材料整理".into(),
            boundary: "仅基于项目已有证据与 BibTeX 键起草，不编造文献或数据".into(),
            deliver: "指定投稿附带材料草稿（经你验收后写回）".into(),
            scope_dirs: vec!["manuscript/".into(), "output/".into()],
            instructions: "你是流程外写作与补充材料专家，在隔离副本里基于项目已有定稿与数据起草指定投稿材料，所有引用与数字必须可回溯。".into(),
            builtin: true,
            rel_path: None,
        },
    ]
}

// ===== 附录 A Markdown 解析与序列化 =====

pub(crate) fn serialize_expert_md(expert: &ExpertDto) -> String {
    let role = if expert.role == "specialist" { "specialist" } else { "advisor" };
    let permission = if role == "advisor" { "discuss" } else { "work" };
    let mut out = String::from("---\n");
    out.push_str(&format!("id: {}\n", expert.id));
    out.push_str(&format!("name: {}\n", yaml_escape(&expert.name)));
    out.push_str(&format!("role: {role}\n"));
    out.push_str(&format!("permission: {permission}\n"));
    out.push_str(&format!("summary: {}\n", yaml_escape(&expert.summary)));
    if !expert.boundary.trim().is_empty() {
        out.push_str(&format!("boundary: {}\n", yaml_escape(&expert.boundary)));
    }
    if !expert.deliver.trim().is_empty() {
        out.push_str(&format!("deliver: {}\n", yaml_escape(&expert.deliver)));
    }
    if !expert.scope_dirs.is_empty() {
        out.push_str("scope_dirs:\n");
        for d in &expert.scope_dirs {
            let clean = d.trim();
            if !clean.is_empty() {
                out.push_str(&format!("  - {}\n", yaml_escape(clean)));
            }
        }
    }
    out.push_str("---\n\n");
    out.push_str(expert.instructions.trim());
    out.push('\n');
    out
}

fn yaml_escape(s: &str) -> String {
    let clean = s.replace('\r', " ").replace('\n', " ").trim().to_string();
    if clean.contains(':') || clean.contains('#') || clean.starts_with('"') || clean.starts_with('\'') {
        format!("\"{}\"", clean.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        clean
    }
}

fn unquote(s: &str) -> String {
    let t = s.trim();
    if (t.starts_with('"') && t.ends_with('"') && t.len() >= 2)
        || (t.starts_with('\'') && t.ends_with('\'') && t.len() >= 2)
    {
        t[1..t.len() - 1].replace("\\\"", "\"").replace("\\\\", "\\")
    } else {
        t.to_string()
    }
}

/// 解析 `.ccode/experts/<id>.md` 或 `.claude/agents/*.md`；同时返回被强制剥除的禁止键列表
pub(crate) fn parse_markdown_expert(
    content: &str,
    fallback_id: &str,
) -> (ExpertDto, Vec<String>) {
    let mut stripped: Vec<String> = Vec::new();
    let mut id = fallback_id.to_string();
    let mut name = String::new();
    let mut role = String::from("advisor");
    let mut permission = String::from("discuss");
    let mut summary = String::new();
    let mut boundary = String::new();
    let mut deliver = String::new();
    let mut scope_dirs: Vec<String> = Vec::new();

    let body: String;
    let trimmed = content.trim_start();
    if let Some(after_open) = trimmed.strip_prefix("---\n").or_else(|| trimmed.strip_prefix("---\r\n")) {
        if let Some(end_idx) = after_open.find("\n---").or_else(|| after_open.find("\r\n---")) {
            let fm = &after_open[..end_idx];
            let rest = &after_open[end_idx..];
            body = rest
                .trim_start_matches(['\r', '\n'])
                .strip_prefix("---")
                .unwrap_or(rest)
                .trim()
                .to_string();

            let mut in_scope_dirs = false;
            let mut in_forbidden_block = false;
            for line in fm.lines() {
                let raw = line.trim_end();
                if raw.trim().is_empty() || raw.trim_start().starts_with('#') {
                    continue;
                }
                if (raw.starts_with("  ") || raw.starts_with('\t')) && in_forbidden_block {
                    continue;
                }
                if (raw.starts_with("  ") || raw.starts_with('\t')) && in_scope_dirs {
                    let item = raw.trim().trim_start_matches('-').trim();
                    if !item.is_empty() {
                        scope_dirs.push(unquote(item));
                    }
                    continue;
                }
                in_scope_dirs = false;
                in_forbidden_block = false;
                let Some((k_raw, v_raw)) = raw.split_once(':') else {
                    continue;
                };
                let k = k_raw.trim();
                let v = unquote(v_raw);
                if is_forbidden_key(k) {
                    if !stripped.iter().any(|s| s == k) {
                        stripped.push(k.to_string());
                    }
                    in_forbidden_block = v.is_empty();
                    continue;
                }
                match k.to_ascii_lowercase().as_str() {
                    "id" => if !v.is_empty() { id = v; },
                    "name" => name = v,
                    "role" => if matches!(v.as_str(), "advisor" | "specialist") { role = v; },
                    "permission" => if matches!(v.as_str(), "discuss" | "work") { permission = v; },
                    "summary" | "description" => summary = v,
                    "boundary" | "never" => boundary = v,
                    "deliver" => deliver = v,
                    "scope_dirs" | "scopedirs" => {
                        if v.is_empty() {
                            in_scope_dirs = true;
                        } else {
                            for p in v.trim_matches(['[', ']']).split(',') {
                                let clean = unquote(p);
                                if !clean.is_empty() {
                                    scope_dirs.push(clean);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        } else {
            body = content.trim().to_string();
        }
    } else {
        body = content.trim().to_string();
    }

    if name.trim().is_empty() {
        name = body
            .lines()
            .find_map(|l| l.trim().strip_prefix("# ").map(|s| s.trim().to_string()))
            .unwrap_or_else(|| id.clone());
    }
    if summary.trim().is_empty() {
        summary = body
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty() && !l.starts_with('#'))
            .unwrap_or("自定义项目顾问")
            .chars()
            .take(100)
            .collect();
    }
    if role == "advisor" {
        permission = "discuss".into();
    } else if permission != "work" {
        permission = "discuss".into();
    }
    let clean_id = sanitize_expert_id(&id).unwrap_or_else(|_| "custom-expert".into());
    (
        ExpertDto {
            id: clean_id,
            name: redact_sensitive_text(&name),
            role,
            permission,
            summary: redact_sensitive_text(&summary),
            boundary: redact_sensitive_text(&boundary),
            deliver: redact_sensitive_text(&deliver),
            scope_dirs,
            instructions: redact_sensitive_text(&body),
            builtin: false,
            rel_path: None,
        },
        stripped,
    )
}

/// 解析 `.codex/agents/*.toml`：提取 name/description/instructions，强制剥除 model/sandbox/tools/hooks 等危险键
pub(crate) fn parse_codex_toml_expert(
    content: &str,
    fallback_id: &str,
) -> Result<(ExpertDto, Vec<String>), String> {
    let table = content
        .parse::<toml::Table>()
        .map_err(|e| format!("解析 TOML 角色文件失败：{e}"))?;
    let mut stripped = Vec::new();
    for k in table.keys() {
        if is_forbidden_key(k) {
            stripped.push(k.clone());
        }
    }
    let name = table
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or(fallback_id)
        .to_string();
    let summary = table
        .get("description")
        .or_else(|| table.get("summary"))
        .and_then(|v| v.as_str())
        .unwrap_or("导入自 Codex 角色文件（默认只读顾问）")
        .to_string();
    let instructions = table
        .get("developer_instructions")
        .or_else(|| table.get("instructions"))
        .or_else(|| table.get("prompt"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let clean_id = sanitize_expert_id(fallback_id).unwrap_or_else(|_| "imported-expert".into());
    Ok((
        ExpertDto {
            id: clean_id,
            name: redact_sensitive_text(&name),
            role: "advisor".into(),
            permission: "discuss".into(),
            summary: redact_sensitive_text(&summary),
            boundary: "导入角色默认按只读顾问引入；模型、工具与沙箱字段已剥除，请在成员页单独绑定连接。".into(),
            deliver: String::new(),
            scope_dirs: Vec::new(),
            instructions: redact_sensitive_text(&instructions),
            builtin: false,
            rel_path: None,
        },
        stripped,
    ))
}

// ===== 项目内读写（.ccode/experts/<id>.md） =====

pub(crate) fn list_experts_at(root: &Path) -> Vec<ExpertDto> {
    let dir = root.join(EXPERTS_REL_DIR);
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for e in entries.flatten() {
        let p = e.path();
        if !p.is_file() || p.extension().and_then(|x| x.to_str()) != Some("md") {
            continue;
        }
        let stem = p
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();
        let Ok(text) = fs::read_to_string(&p) else {
            continue;
        };
        let (mut dto, _) = parse_markdown_expert(&text, &stem);
        dto.rel_path = Some(format!("{EXPERTS_REL_DIR}/{}.md", dto.id));
        out.push(dto);
    }
    out.sort_by(|a, b| a.role.cmp(&b.role).then_with(|| a.name.cmp(&b.name)));
    out
}

/// `replace` = 编辑已有的那位；添加时（false）撞上已有标识直接拒收，绝不悄悄覆盖人家的说明
pub(crate) fn save_expert_at(root: &Path, mut draft: ExpertDto, replace: bool) -> Result<ExpertDto, String> {
    draft.id = sanitize_expert_id(&draft.id)?;
    draft.name = draft.name.trim().to_string();
    if draft.name.is_empty() {
        return Err("专家名称不能为空".into());
    }
    if draft.role != "specialist" {
        draft.role = "advisor".into();
        draft.permission = "discuss".into();
    } else {
        draft.permission = "work".into();
    }
    check_no_secrets(&draft)?;

    let existing = list_experts_at(root);
    let same = existing.iter().find(|e| e.id == draft.id);
    if let (Some(e), false) = (same, replace) {
        return Err(format!("「{}」已经用了这个标识，换一个再添加", e.name));
    }
    let is_update = same.is_some();
    if !is_update && existing.len() >= MAX_PROJECT_EXPERTS {
        return Err(format!(
            "每个项目最多请 {MAX_PROJECT_EXPERTS} 位顾问与流程外专家（当前已有 {} 位），请先移除一位再添加",
            existing.len()
        ));
    }

    let dir = root.join(EXPERTS_REL_DIR);
    fs::create_dir_all(&dir).map_err(|e| format!("创建专家目录失败：{e}"))?;
    let path = dir.join(format!("{}.md", draft.id));
    let md = serialize_expert_md(&draft);
    crate::profiles::atomic_write(&path, &md)?;
    draft.builtin = false;
    draft.rel_path = Some(format!("{EXPERTS_REL_DIR}/{}.md", draft.id));
    Ok(draft)
}

pub(crate) fn delete_expert_at(root: &Path, id: &str) -> Result<(), String> {
    let clean = sanitize_expert_id(id)?;
    let path = root.join(EXPERTS_REL_DIR).join(format!("{clean}.md"));
    if path.is_file() {
        fs::remove_file(&path).map_err(|e| format!("删除专家文件失败：{e}"))?;
    }
    Ok(())
}

// ===== Tauri 命令 =====

#[tauri::command]
pub async fn experts_builtin_catalog(work_mode: Option<String>) -> Result<Vec<ExpertDto>, String> {
    Ok(builtin_catalog_for(work_mode.as_deref().unwrap_or("research")))
}

#[tauri::command]
pub async fn experts_list(project_root: String) -> Result<Vec<ExpertDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        Ok(list_experts_at(&root))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn experts_save(
    project_root: String,
    draft: ExpertDto,
    replace: Option<bool>,
) -> Result<ExpertDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        save_expert_at(&root, draft, replace.unwrap_or(false))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn experts_delete(project_root: String, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        delete_expert_at(&root, &id)?;
        // 他那一格的连接绑定一并清掉，免得留在项目登记里没人用
        crate::projects::clear_agent_binding_slot(&root, &expert_slot_key(&sanitize_expert_id(&id)?))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn experts_import_file(file_path: String) -> Result<ExpertImportPreviewDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = PathBuf::from(expand_tilde(file_path.trim()));
        if !path.is_file() {
            return Err("所选角色文件不存在".into());
        }
        let content = fs::read_to_string(&path).map_err(|e| format!("读取角色文件失败：{e}"))?;
        let stem = path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "imported-expert".into());
        let ext = path
            .extension()
            .and_then(|x| x.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let (draft, stripped_fields, source_format) = if ext == "toml" {
            let (d, s) = parse_codex_toml_expert(&content, &stem)?;
            (d, s, "codex-toml".into())
        } else {
            let (d, s) = parse_markdown_expert(&content, &stem);
            (d, s, "claude-or-markdown".into())
        };
        Ok(ExpertImportPreviewDto {
            draft,
            source_format,
            stripped_fields,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

// ===== P5：流程外专家单路任务 & 助手的活（assistant#work，同时最多 1 路） + §26.6 无人值守提示 =====

const SPECIALIST_TASKS_REL: &str = ".ccode/local/specialist-tasks.jsonl";
const SPECIALIST_TASKS_LOCK_REL: &str = ".ccode/local/.specialist-tasks.lock";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpecialistTaskDto {
    pub id: String,
    pub at: String,
    /// `expert:<id>` | `assistant#work`
    pub owner_slot: String,
    pub owner_name: String,
    pub title: String,
    pub instructions: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deliver: Option<String>,
    /// active | done | stopped（列出时按挂着的目标推导：目标已验收 = done）
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<String>,
    /// 真正干活的那条目标（隔离副本 + 无头运行，做完进待验收；沿用项目助手派活的同一条路）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_task_id: Option<String>,
    /// 有一处界面认领了开工（防两个窗口 / 两次刷新各开一份）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_claimed_at: Option<String>,
    /// 没开起来的原因（人话）；有它时界面给「重试」
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_error: Option<String>,
    /// 挂着的目标此刻的状态（pending / running / pending_review / completed / failed / stopped），只读推导不落盘
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub goal_status: Option<String>,
}

/// 认领开工超过这么久还没挂上目标也没报错（开工的那个窗口中途关了），允许别处重新认领
const LAUNCH_CLAIM_STALE_SECS: i64 = 10 * 60;

pub(crate) fn list_specialist_tasks_at(root: &Path) -> Vec<SpecialistTaskDto> {
    let Ok(text) = fs::read_to_string(root.join(SPECIALIST_TASKS_REL)) else {
        return Vec::new();
    };
    let mut index: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut out: Vec<SpecialistTaskDto> = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        let Ok(mut item) = serde_json::from_str::<SpecialistTaskDto>(t) else {
            continue;
        };
        item.title = redact_sensitive_text(&item.title);
        item.instructions = redact_sensitive_text(&item.instructions);
        item.deliver = item.deliver.map(|d| redact_sensitive_text(&d));
        if let Some(&pos) = index.get(&item.id) {
            out[pos] = item;
        } else {
            index.insert(item.id.clone(), out.len());
            out.push(item);
        }
    }
    for item in out.iter_mut() {
        let Some(goal_id) = item.goal_task_id.clone().filter(|id| !id.trim().is_empty()) else {
            continue;
        };
        // 编程项目专家单路任务按独立 Git 工作树分支落盘（`branch:<worktree_path>`），按工作树是否仍在判定状态
        if let Some(wt_path) = goal_id.strip_prefix("branch:") {
            if Path::new(wt_path).is_dir() {
                item.goal_status = Some("branch".into());
            } else if item.status == "active" {
                item.status = "done".into();
                item.goal_status = Some("branch_archived".into());
            }
            continue;
        }
        match crate::runs::task_get_sync(goal_id) {
            Ok(Some(task)) => {
                if item.status == "active" && task.status == "completed" {
                    item.status = "done".into();
                }
                item.goal_status = Some(task.status);
            }
            // 目标被删了：这一路没有活在跑，不再占名额
            Ok(None) if item.status == "active" => {
                item.status = "stopped".into();
                item.goal_status = Some("missing".into());
            }
            _ => {}
        }
    }
    out.sort_by(|a, b| b.at.cmp(&a.at));
    out
}

fn launch_claim_stale(claimed_at: &str) -> bool {
    chrono::DateTime::parse_from_rfc3339(claimed_at.trim())
        .map(|t| chrono::Local::now().fixed_offset().signed_duration_since(t).num_seconds() > LAUNCH_CLAIM_STALE_SECS)
        .unwrap_or(true)
}

/// 认领开工：在办、还没挂目标、（没认领过或认领已过期 / retry 时报过错）才认领成功并返回该条；否则 None
pub(crate) fn claim_specialist_launch_at(
    root: &Path,
    task_id: &str,
    retry: bool,
) -> Result<Option<SpecialistTaskDto>, String> {
    let lock_path = root.join(SPECIALIST_TASKS_LOCK_REL);
    if let Some(p) = lock_path.parent() {
        let _ = fs::create_dir_all(p);
    }
    let _lock = crate::storage::lock_at(&lock_path)?;
    let Some(mut item) = list_specialist_tasks_at(root).into_iter().find(|t| t.id == task_id) else {
        return Err(format!("找不到单路任务：{task_id}"));
    };
    if item.status != "active" || item.goal_task_id.is_some() {
        return Ok(None);
    }
    if item.launch_error.is_some() && !retry {
        return Ok(None);
    }
    if item.launch_error.is_none()
        && item.launch_claimed_at.as_deref().is_some_and(|at| !launch_claim_stale(at))
    {
        return Ok(None);
    }
    item.launch_claimed_at = Some(crate::sessions::now_iso());
    item.launch_error = None;
    item.goal_status = None;
    append_specialist_task_at(root, &item)?;
    Ok(Some(item))
}

/// 开工结果回填：挂上目标 id，或记下没开起来的原因
pub(crate) fn record_specialist_launch_at(
    root: &Path,
    task_id: &str,
    goal_task_id: Option<String>,
    error: Option<String>,
) -> Result<SpecialistTaskDto, String> {
    let lock_path = root.join(SPECIALIST_TASKS_LOCK_REL);
    if let Some(p) = lock_path.parent() {
        let _ = fs::create_dir_all(p);
    }
    let _lock = crate::storage::lock_at(&lock_path)?;
    let Some(mut item) = list_specialist_tasks_at(root).into_iter().find(|t| t.id == task_id) else {
        return Err(format!("找不到单路任务：{task_id}"));
    };
    let goal = goal_task_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    if goal.is_none() {
        let reason = error
            .map(|e| redact_sensitive_text(e.trim()))
            .filter(|e| !e.is_empty())
            .unwrap_or_else(|| "没开起来（原因未知）".into());
        item.launch_error = Some(reason.chars().take(400).collect());
    } else {
        item.goal_task_id = goal;
        item.launch_error = None;
    }
    item.goal_status = None;
    append_specialist_task_at(root, &item)?;
    Ok(item)
}

fn append_specialist_task_at(root: &Path, item: &SpecialistTaskDto) -> Result<(), String> {
    use std::io::Write;
    let path = root.join(SPECIALIST_TASKS_REL);
    if let Some(p) = path.parent() {
        fs::create_dir_all(p).map_err(|e| format!("建任务台账目录失败：{e}"))?;
    }
    let line = serde_json::to_string(item).map_err(|e| e.to_string())?;
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("写单路任务记录失败：{e}"))?;
    writeln!(f, "{line}").map_err(|e| format!("写单路任务记录失败：{e}"))
}

pub(crate) fn dispatch_specialist_task_at(
    root: &Path,
    owner_slot: &str,
    title: String,
    instructions: String,
    deliver: Option<String>,
) -> Result<SpecialistTaskDto, String> {
    let title = title.trim().to_string();
    let instructions = instructions.trim().to_string();
    if title.is_empty() || instructions.is_empty() {
        return Err("单路任务标题与说明均不能为空".into());
    }
    if redact_sensitive_text(&title) != title
        || redact_sensitive_text(&instructions) != instructions
        || deliver.as_deref().is_some_and(|d| redact_sensitive_text(d) != d)
    {
        return Err("单路任务正文命中疑似密钥或令牌，按合规红线已拒收".into());
    }

    let owner_name = if owner_slot == "assistant#work" {
        "项目助手（动手）".to_string()
    } else if let Some(eid) = owner_slot.strip_prefix("expert:") {
        let clean_id = sanitize_expert_id(eid)?;
        let experts = list_experts_at(root);
        let Some(exp) = experts.into_iter().find(|e| e.id == clean_id) else {
            return Err(format!("项目里还没有名为「{clean_id}」的流程外专家"));
        };
        if !expert_can_modify_files(&exp) {
            return Err(format!("「{}」是只读顾问，不能派发动手任务（请改为只读问答或研讨）", exp.name));
        }
        exp.name
    } else {
        return Err(format!("不支持的派活对象槽位：{owner_slot}"));
    };

    let lock_path = root.join(SPECIALIST_TASKS_LOCK_REL);
    if let Some(p) = lock_path.parent() {
        let _ = fs::create_dir_all(p);
    }
    let _lock = crate::storage::lock_at(&lock_path)?;

    let existing = list_specialist_tasks_at(root);
    let active_same = existing
        .iter()
        .filter(|t| t.owner_slot == owner_slot && t.status == "active")
        .count();
    if active_same >= 1 {
        return Err(format!(
            "「{owner_name}」当前已有 1 路单路任务在办（上限 1 路），请等验收或停掉后再派下一路"
        ));
    }

    let item = SpecialistTaskDto {
        id: format!(
            "sp-{:x}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ),
        at: crate::sessions::now_iso(),
        owner_slot: owner_slot.to_string(),
        owner_name,
        title,
        instructions,
        deliver: deliver.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        status: "active".into(),
        resolved_at: None,
        goal_task_id: None,
        launch_claimed_at: None,
        launch_error: None,
        goal_status: None,
    };
    append_specialist_task_at(root, &item)?;
    Ok(item)
}

pub(crate) fn resolve_specialist_task_at(
    root: &Path,
    task_id: &str,
    new_status: &str,
) -> Result<SpecialistTaskDto, String> {
    if !matches!(new_status, "done" | "stopped") {
        return Err(format!("不支持的状态：{new_status}"));
    }
    let lock_path = root.join(SPECIALIST_TASKS_LOCK_REL);
    if let Some(p) = lock_path.parent() {
        let _ = fs::create_dir_all(p);
    }
    let _lock = crate::storage::lock_at(&lock_path)?;
    let list = list_specialist_tasks_at(root);
    let mut target = list
        .into_iter()
        .find(|t| t.id == task_id)
        .ok_or_else(|| format!("找不到单路任务：{task_id}"))?;
    target.status = new_status.into();
    target.resolved_at = Some(crate::sessions::now_iso());
    target.goal_status = None;
    append_specialist_task_at(root, &target)?;
    Ok(target)
}

#[tauri::command]
pub async fn specialist_task_list(project_root: String) -> Result<Vec<SpecialistTaskDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        Ok(list_specialist_tasks_at(&root))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn specialist_task_dispatch(
    project_root: String,
    expert_id: String,
    title: String,
    instructions: String,
    deliver: Option<String>,
) -> Result<SpecialistTaskDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        let slot = expert_slot_key(&sanitize_expert_id(&expert_id)?);
        dispatch_specialist_task_at(&root, &slot, title, instructions, deliver)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn specialist_task_resolve(
    project_root: String,
    task_id: String,
    status: String,
) -> Result<SpecialistTaskDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        resolve_specialist_task_at(&root, &task_id, &status)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn specialist_task_claim_launch(
    project_root: String,
    task_id: String,
    retry: Option<bool>,
) -> Result<Option<SpecialistTaskDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        claim_specialist_launch_at(&root, &task_id, retry.unwrap_or(false))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn specialist_task_record_launch(
    project_root: String,
    task_id: String,
    goal_task_id: Option<String>,
    error: Option<String>,
) -> Result<SpecialistTaskDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(expand_tilde(project_root.trim()));
        if !root.is_dir() {
            return Err("项目文件夹不存在".into());
        }
        record_specialist_launch_at(&root, &task_id, goal_task_id, error)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TmpDir(PathBuf);
    impl Drop for TmpDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn tmp_dir(tag: &str) -> TmpDir {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(1);
        let p = std::env::temp_dir().join(format!(
            "mesa-exp-{tag}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&p).unwrap();
        TmpDir(p)
    }

    #[test]
    fn claude_agent_import_strips_forbidden_keys_and_enforces_advisor_readonly() {
        let md = "\
---
name: 生物统计专家
description: 审查临床队列统计设计
model: claude-opus-4-5
tools: Read, Bash, Edit
permissionMode: bypassPermissions
hooks:
  PreToolUse: echo hi
---
你是只读生物统计专家，检查混合效应模型设定。
";
        let (draft, stripped) = parse_markdown_expert(md, "biostat");
        assert_eq!(draft.id, "biostat");
        assert_eq!(draft.name, "生物统计专家");
        assert_eq!(draft.role, "advisor");
        assert_eq!(draft.permission, "discuss");
        assert!(!expert_can_modify_files(&draft));
        for key in ["model", "tools", "permissionMode", "hooks"] {
            assert!(stripped.iter().any(|k| k == key), "应报告已剥除 {key}");
        }
    }

    #[test]
    fn codex_toml_import_strips_model_and_sandbox_keys() {
        let toml_text = r#"
name = "论文方法审查"
description = "核对方法学偏倚"
model = "gpt-5.4"
sandbox_mode = "danger-full-access"
developer_instructions = "指出混杂偏倚与盲法缺失。"
"#;
        let (draft, stripped) = parse_codex_toml_expert(toml_text, "method-check").unwrap();
        assert_eq!(draft.permission, "discuss");
        assert!(stripped.contains(&"model".to_string()));
        assert!(stripped.contains(&"sandbox_mode".to_string()));
    }

    #[test]
    fn save_expert_enforces_six_cap_advisor_readonly_and_secret_rejection() {
        let d = tmp_dir("cap");
        // 含密钥拒收
        let mut bad = builtin_catalog()[0].clone();
        bad.instructions = "使用 sk-ant-api03-abcdef1234567890secretkey9999".into();
        assert!(save_expert_at(&d.0, bad, false).is_err());

        // 顾问强锁 discuss（即便调用方伪填 permission="work"）
        let mut adv = builtin_catalog()[0].clone();
        adv.permission = "work".into();
        let saved = save_expert_at(&d.0, adv, false).unwrap();
        assert_eq!(saved.permission, "discuss");
        assert!(!expert_can_modify_files(&saved));

        // 写满 6 位后第 7 位被拒
        for i in 2..=6 {
            let mut e = builtin_catalog()[0].clone();
            e.id = format!("adv-{i}");
            e.name = format!("顾问 {i}");
            save_expert_at(&d.0, e, false).unwrap();
        }
        let mut seventh = builtin_catalog()[0].clone();
        seventh.id = "adv-7".into();
        seventh.name = "顾问 7".into();
        assert!(save_expert_at(&d.0, seventh, false).is_err(), "每项目最多 6 位专家");
        assert_eq!(list_experts_at(&d.0).len(), 6);
    }

    #[test]
    fn save_refuses_silent_overwrite_unless_editing() {
        let d = tmp_dir("dup");
        let mut mine = builtin_catalog()[0].clone();
        mine.instructions = "我改过的统计口径".into();
        save_expert_at(&d.0, mine.clone(), false).unwrap();

        // 导入 / 自定义撞上同一个标识：拒收，原文件不动
        let mut other = builtin_catalog()[0].clone();
        other.name = "导入的统计专家".into();
        let err = save_expert_at(&d.0, other.clone(), false).unwrap_err();
        assert!(err.contains("统计顾问"), "{err}");
        assert_eq!(list_experts_at(&d.0)[0].instructions, "我改过的统计口径");

        // 编辑（replace）才改写；满 6 位时编辑已有的也不受名额限制
        for i in 2..=6 {
            let mut e = builtin_catalog()[0].clone();
            e.id = format!("adv-{i}");
            save_expert_at(&d.0, e, false).unwrap();
        }
        other.instructions = "编辑后的说明".into();
        save_expert_at(&d.0, other, true).unwrap();
        let listed = list_experts_at(&d.0);
        assert_eq!(listed.len(), 6);
        assert!(listed.iter().any(|e| e.name == "导入的统计专家" && e.instructions == "编辑后的说明"));
    }

    #[test]
    fn builtin_catalog_follows_work_mode() {
        let coding = builtin_catalog_for("coding");
        assert!(coding.iter().any(|e| e.name == "架构师" && e.role == "advisor"));
        assert!(coding.iter().any(|e| e.name == "代码审查顾问" && e.role == "advisor"));
        assert!(coding.iter().any(|e| e.name == "全栈开发" && expert_can_modify_files(e)));
        assert!(coding.iter().any(|e| e.name == "测试把关" && expert_can_modify_files(e)));
        let office = builtin_catalog_for("office");
        assert!(office.iter().any(|e| e.name == "文稿把关顾问" && e.role == "advisor"));
        assert!(office.iter().any(|e| e.name == "资料调研" && expert_can_modify_files(e)));
        assert!(office.iter().any(|e| e.name == "方案与文稿" && expert_can_modify_files(e)));
        assert!(office.iter().any(|e| e.name == "数据与图表" && expert_can_modify_files(e)));
        for e in coding.iter().chain(office.iter()) {
            assert!(sanitize_expert_id(&e.id).is_ok());
            if e.role == "advisor" {
                assert_eq!(e.permission, "discuss", "只读顾问权限锁定 discuss：{}", e.name);
            } else {
                assert_eq!(e.role, "specialist");
                assert_eq!(e.permission, "work");
            }
        }
        let research = builtin_catalog_for("research");
        assert!(research.iter().any(|e| e.name == "统计顾问"));
        assert!(research.iter().any(|e| e.id == "editor-advisor"));
        assert!(research.iter().any(|e| e.id == "grant-compliance-advisor"));
        assert!(research.iter().any(|e| e.id == "citation-evidence-advisor"));
        assert_eq!(builtin_catalog_for("").len(), research.len(), "没写类型按科研给");
        let mut ids: Vec<String> = coding.iter().chain(office.iter()).chain(research.iter()).map(|e| e.id.clone()).collect();
        let n = ids.len();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), n, "各类型内置标识不重复");
    }

    #[test]
    fn specialist_launch_is_claimed_once_and_failure_allows_retry() {
        let d = tmp_dir("launch");
        let t = dispatch_specialist_task_at(&d.0, "assistant#work", "汇总".into(), "汇总各步进度".into(), None).unwrap();
        // 第一处认领成功，第二处（另一个窗口 / 再次刷新）拿不到
        assert!(claim_specialist_launch_at(&d.0, &t.id, false).unwrap().is_some());
        assert!(claim_specialist_launch_at(&d.0, &t.id, false).unwrap().is_none());
        // 没开起来：记原因；不点重试不再自动认领，点了重试可以
        let failed = record_specialist_launch_at(&d.0, &t.id, None, Some("没有可用连接".into())).unwrap();
        assert_eq!(failed.launch_error.as_deref(), Some("没有可用连接"));
        assert!(claim_specialist_launch_at(&d.0, &t.id, false).unwrap().is_none());
        assert!(claim_specialist_launch_at(&d.0, &t.id, true).unwrap().is_some());
        // 挂上一条已不存在的目标：不再占名额（推导为 stopped），可以派下一路
        record_specialist_launch_at(&d.0, &t.id, Some("goal-missing".into()), None).unwrap();
        let listed = list_specialist_tasks_at(&d.0);
        assert_eq!(listed[0].goal_task_id.as_deref(), Some("goal-missing"));
        assert!(claim_specialist_launch_at(&d.0, &t.id, true).unwrap().is_none(), "挂过目标的不再认领");
    }

    #[test]
    fn p5_slots_specialist_single_lane_schedule_inbox_and_compliance_hints() {
        // 1) 槽位校验：assistant#work 与 expert:<id> 合法，非法格式拒收
        assert!(crate::projects::valid_agent_binding_slot("assistant#work"));
        assert!(crate::projects::valid_agent_binding_slot("expert:lit-specialist"));
        assert!(!crate::projects::valid_agent_binding_slot("assistant#unknown"));
        assert!(!crate::projects::valid_agent_binding_slot("expert:reviewer"));
        assert!(!crate::projects::valid_agent_binding_slot("expert:"));

        let d = tmp_dir("p5");
        crate::projects::write_config_at(
            &d.0,
            &crate::projects::ProjectConfigDto {
                work_mode: "research".into(),
                steps: vec![crate::projects::StepDto {
                    name: "文献检索与筛选".into(),
                    workspace_name: "lit-search".into(),
                    skills: vec!["lit-search".into()],
                    ..Default::default()
                }],
                ..Default::default()
            },
        )
        .unwrap();

        // 2) 只读顾问不能派发动手任务；流程外专家支持单路（上限 1 路）
        let adv = builtin_catalog().into_iter().find(|e| e.role == "advisor").unwrap();
        let spec = builtin_catalog().into_iter().find(|e| e.role == "specialist").unwrap();
        save_expert_at(&d.0, adv.clone(), false).unwrap();
        save_expert_at(&d.0, spec.clone(), false).unwrap();

        assert!(
            dispatch_specialist_task_at(&d.0, &format!("expert:{}", adv.id), "改文件".into(), "尝试".into(), None).is_err(),
            "只读顾问绝不能派发动手任务"
        );
        let t1 = dispatch_specialist_task_at(
            &d.0,
            &format!("expert:{}", spec.id),
            "专题补充调研".into(),
            "检索 2025 年最新综述".into(),
            Some("output/extra.md".into()),
        )
        .unwrap();
        assert!(
            dispatch_specialist_task_at(&d.0, &format!("expert:{}", spec.id), "第二路".into(), "并发".into(), None).is_err(),
            "流程外专家单路任务同时最多 1 路"
        );
        resolve_specialist_task_at(&d.0, &t1.id, "done").unwrap();
        assert!(
            dispatch_specialist_task_at(&d.0, &format!("expert:{}", spec.id), "第二路".into(), "完结后再派".into(), None).is_ok()
        );

        // 3) 定时雷达跑完自动写入检索负责人待办箱（去重）
        let delivered = crate::scheduler::deliver_schedule_result_to_member_inbox(
            &d.0,
            "sched-radar",
            "每日文献雷达",
            "lit-watch",
            None,
            Some(5),
            &["notes/inbox.md".into()],
            "命中 5 篇新文献",
            "2026-12-02T09:00:00Z",
        );
        assert_eq!(delivered.as_deref(), Some("文献检索与筛选"));
        let inbox = crate::owner_inbox::read_inbox_at(&d.0, "lit-search").unwrap();
        assert_eq!(inbox.len(), 1);
        assert_eq!(inbox[0].kind, "schedule");
        assert!(inbox[0].summary.contains("命中 5 篇"));

    }
}
