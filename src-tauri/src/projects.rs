use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

// 项目档案卡与项目注册（§11.3 机制一、§11.4 P1b 后端部分）：
// - 注册表：app.db 的 projects 表，只记 path/name/时间戳，不碰磁盘；
// - 档案卡：项目目录下 .ccode/project.toml，资源清单 + 流水线定义，跟着 git 走；
// - 资源自动发现与 git 引导为纯只读/幂等辅助，供「添加项目」流程组合调用。

const DEFAULT_ARTIFACT_DIR: &str = "artifacts";
const RESOURCE_TYPES: [&str; 4] = ["paper", "dataset", "reference", "other"];

// ===== 前端 DTO =====

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDto {
    /// 稳定身份（审计 §4.6）：project.toml 顶层 `id`（uuid），跟随文件夹移动/备份；
    /// 空串 = 旧项目尚未分配（注册/配置写入时补齐）。路径只是当前位置，不是永久身份。
    #[serde(default)]
    pub id: String,
    pub path: String, // canonical 绝对路径，注册表主键
    pub name: String,
    pub created_at: Option<String>,
    pub last_opened_at: Option<String>,
    /// research / coding / office；读自 project.toml，缺省 research
    pub work_mode: String,
    /// 项目级默认 Agent；密钥与 profile 仍只存全局配置。
    pub default_agent: Option<String>,
    /// Agent id → 项目默认 profile id；只保存引用，不保存密钥。
    pub default_profiles: BTreeMap<String, String>,
    /// Agent id → 本项目选用的模型 id。须属于该默认连接的模型名单；空 = 用名单第一个。
    #[serde(default)]
    pub default_models: BTreeMap<String, String>,
    /// Agent id → 项目默认的思考强度与权限预设（2026-11-20）：专属绑定没设的入口用它
    #[serde(default)]
    pub default_presets: BTreeMap<String, ProjectDefaultPreset>,
    /// 槽位 → 专属 Agent 绑定（见 ProjectAgentBinding）：某个固定用途不吃项目默认、
    /// 单独指一条连接+模型。槽位是稳定 key（reader = 沉浸阅读会话），按需扩展。
    #[serde(default)]
    pub task_bindings: BTreeMap<String, ProjectAgentBinding>,
}

/// 项目默认的预设：思考强度跟连接走（档名由 combo_surface 给），权限只收写树三档——
/// 问 AI / 聊想法这类只读入口不吃权限，步骤不接「先出方案」
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectDefaultPreset {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_tier: Option<String>,
}

/// 项目槽位的专属 Agent 绑定：agent 不单存，跟随 profile 所属 CLI。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectAgentBinding {
    /// 绑定的 profile id（连接被删时读取侧按未绑定回落，写入侧有清理）
    pub profile: String,
    /// 该连接里选用的模型 id；空/不在名单 = 用名单第一个
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// 预设思考强度（如 low / medium / high / xhigh / max）；空 = 跟随连接策略或 CLI 默认
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// 预设权限档位（discuss / ask / auto / full）；空 = 按槽位默认或 CLI 本机设置
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_tier: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ResourceDto {
    pub name: String,
    pub path: String,
    // type 是 Rust 关键字；TOML 与 JSON 两侧都叫 type
    #[serde(rename = "type")]
    pub kind: String,
    pub readonly: bool,
    pub note: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct StepRunDto {
    pub name: String,
    pub command: String,
    #[serde(rename = "default")]
    pub is_default: bool,
    /// Windows 上给 Agent 用的 PowerShell 写法（command 是 bash 写法）。人点「运行脚本」
    /// 仍走 Git Bash + command；这一份只进 TASK.md，供命令工具是 PowerShell 的 Agent 照跑
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_windows: Option<String>,
}

/// 人工事项（步骤的一等属性，人机分工清单）：人要做的事 + 引导说明 + 交付落点 + 时机。
/// 引擎不识语义（科研语义只进模板），只做文本/路径透传；状态由落点检测 + 手动勾选派生，
/// 不在步骤定义里存任何状态。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct HumanTaskDto {
    /// 一句话说明（checklist 条目文本）
    pub title: String,
    /// 引导说明（渠道选项等，只告知不推荐）；可空
    pub guidance: String,
    /// 交付落点（相对项目根/工作树）：目录（结尾 /）、精确文件、或「目录/通配」（如
    /// papers/search/*.bib）；空 = 纯脑力事项，只能靠手动勾选
    pub target: String,
    /// 时机：before（开工前）| during（并行）| after（收尾）；非法值解析期归一为 during
    pub timing: String,
    /// 可选事项：不做也不影响这一步跑完（如「下载付费墙文献全文」——拿不到全文时 agent 按摘要写）。
    /// 流程线标「可选」并从「N 件待做」里排除，免得摆出一个永远做不完的必办项。
    /// 缺省 false = 必办（旧档案卡与旧模板照原样按必办处理）
    pub optional: bool,
    /// 完成判定：exists（默认）| manual | all | no_placeholders。
    pub completion: String,
    /// `all` 的显式目标总数；缺省时仅对 papers/*.pdf 从 to-fetch.md 推导。
    pub expected_count: Option<usize>,
    /// `all` 的目标清单；每行一个目标，空行与 # 注释行不计数。
    pub manifest_path: String,
}

/// 步骤决策项（模板预置的「开工前要拍板的选择题」）。
/// 与 discussion_seeds 的分工：答案可枚举的走 decisions（点一下就答完，不开会话），
/// 真正开放、需要来回讨论的留在 discussion_seeds（点了去聊）。
/// 同样只做透传、不进 TASK.md——答案由人选定后落进任务书草稿，草稿才是开工合同。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DecisionDto {
    /// 问题（短句；不带问号更好渲染成一行）
    pub q: String,
    /// 可选答案，首项即推荐值（「全部用推荐值」按首项一键应用）；
    /// 空 options 保留为需人填写依据的决策，不提供推荐值；讨论种子不算已答决策。
    pub options: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct StepDto {
    pub name: String,
    pub workspace_name: String,
    pub brief: String,
    pub expected_artifacts: Vec<String>,
    /// 内容级验收条件；不改变旧档案卡的路径验收兼容性。
    pub acceptance_criteria: Vec<String>,
    /// 决策暂停策略：auto_continue（默认）| soft_pause（提醒）| hard_pause（未答不可开工）。
    #[serde(default = "default_decision_mode")]
    pub decision_mode: String,
    /// 结构化输入依赖；缺省兼容旧档案卡。
    pub inputs: Vec<String>,
    /// 可选输入：存在则读取，不存在不阻断步骤。
    pub optional_inputs: Vec<String>,
    /// 输入二选一/多选一组：每组至少满足一项即可。
    pub any_of_inputs: Vec<Vec<String>>,
    pub skills: Vec<String>,
    pub required_skills: Vec<String>,
    // 资源绑定：[[resources]] 条目的 path 精确匹配（相对/绝对均可）；
    // 空数组 = 不绑定 = 全部资源（向后兼容旧档案卡）
    pub resources: Vec<String>,
    pub run: Vec<StepRunDto>,
    pub human_tasks: Vec<HumanTaskDto>,
    /// 讨论种子（模板预置的「开工前建议想清楚的问题」）：卡片区按步骤列出，点击即聊；
    /// 引擎只做透传，不进 TASK.md（种子是给人的入口，不是给 agent 的合同）
    pub discussion_seeds: Vec<String>,
    /// 决策项（可枚举的拍板点，点选即答）：见 DecisionDto
    pub decisions: Vec<DecisionDto>,
    /// 这一步主要由谁出场：ai（AI 干活，你验收）| you（要你出场）| both（协作）。
    /// 缺省 ai。只影响界面上的角色标记与「轮到谁」提示，不参与任何流程判定
    /// （科研语义进模板不进引擎：引擎不认识「检索」「写作」，只认识这个中性字段）。
    pub role: String,
    /// 「这一步要先拍板文献从哪来」（模板声明，引擎只做透传）。
    /// true = 该步骤的「定方向」节点里出现文献来源选择器 + 就地导入入口，答案写 config.lit_source。
    /// 语义进模板不进引擎：哪一步该问由模板说了算，引擎不去猜（曾评估过按 skills 含 lit-search
    /// 推断，属隐式魔法，用户删个技能就没了，否决）。
    pub asks_lit_source: bool,
    /// 预置完成：本步产物已在主仓（示例课题的检索步），步进器视为已完成。
    /// 一旦用户真的建了该步工作区，以工作区状态为准。缺省 false。
    pub seed_complete: bool,
    /// 从哪个任务包加进来的（包 id；2026-11-03 任务包第一期）。只作溯源展示，不参与任何流程判定
    pub pack: String,
    /// 任务包参数（定义连同取值，项目自带一份：换机器、包被删也照样能拼任务书）。
    /// 简报等文字里的 `{param:键}` 在拼任务书时替换（task-packs.ts applyStepParams）
    pub params: Vec<StepParamDto>,
    /// 任务包里的核验脚本（第三期，2026-11-03）：Agent 按任务书「本步核验」跑，结果写
    /// `.ccode/checks/pack-<包>-<名>.jsonl`；判「通过」一律降为待你判断（research_record CheckSource::Pack）
    pub checks: Vec<StepCheckDto>,
    /// 按数据分几路（2026-11-03 项目内协作四期）：模板 / 任务包声明，开工时人勾选才分；几路由数据定（fan_out.rs）
    pub fan_out: Option<StepFanOutDto>,
}

/// 一步按数据分几路：从 `items`（项目内 JSON 文件，数组或对象里第一个数组）按 `filter`（`字段=值`）挑条目、以 `key` 为编号、`label` 为显示名，
/// 每路 `per` 条、最多 `max` 路；`own` 是每路只许写什么的白话规则，`merge` 是最后收尾一路要做的事（写共享文件、验收摘要）
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct StepFanOutDto {
    pub items: String,
    pub filter: String,
    pub key: String,
    pub label: String,
    pub per: u32,
    pub max: u32,
    pub own: String,
    pub merge: String,
}

/// 任务包核验脚本：脚本放在某个技能目录里（跟着技能分发走），script 是技能目录内的相对路径
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct StepCheckDto {
    pub name: String,
    pub skill: String,
    pub script: String,
    pub description: String,
}

/// 任务包参数：kind 空 = options 非空下拉选择、否则自由填写；`number` 数字、`bool` 是 / 否、
/// `path` 项目内文件夹、`file` 项目内文件（2026-11-04 补齐，两种路径都只收项目内相对路径）
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct StepParamDto {
    pub key: String,
    pub label: String,
    pub value: String,
    pub help: String,
    pub options: Vec<String>,
    pub kind: String,
}

pub(crate) const PARAM_KINDS: [&str; 4] = ["number", "bool", "path", "file"];

/// 参数取值哪里不对（空值不算错：未填时任务书写明缺这一项）。与 src/task-packs.ts paramValueProblem 同口径
pub(crate) fn param_value_problem(kind: &str, value: &str) -> Option<&'static str> {
    let v = value.trim();
    if v.is_empty() {
        return None;
    }
    match kind {
        "number" => v.parse::<f64>().ok().filter(|n| n.is_finite()).is_none().then_some("要填数字"),
        "bool" => (!matches!(v, "是" | "否")).then_some("只能是「是」或「否」"),
        "path" | "file" => {
            let rel = v.replace('\\', "/");
            let rel = rel.trim_end_matches('/');
            // 盘符（C:）在 macOS 上会被当成普通一段，冒号单独拦：跨平台文件名本来就不许有
            let ok = !rel.is_empty()
                && !rel.contains(':')
                && std::path::Path::new(rel).components().all(|c| matches!(c, std::path::Component::Normal(_)));
            (!ok).then_some("要写项目里的相对路径，如 data/raw（不能是绝对路径、不能带 ..）")
        }
        _ => None,
    }
}

/// 是 / 否的几种写法归成「是」「否」，认不出的原样留着给校验报
fn normalize_bool(v: &str) -> String {
    match v.trim().to_ascii_lowercase().as_str() {
        "true" | "yes" | "y" | "1" => "是".into(),
        "false" | "no" | "n" | "0" => "否".into(),
        _ => v.trim().to_string(),
    }
}

fn default_decision_mode() -> String {
    "auto_continue".into()
}

/// 参数键只收字母数字下划线连字符（`{param:键}` 里要能认出来），重复键留第一个；label 空就用键
pub(crate) fn normalize_step_params(params: Vec<StepParamDto>) -> Vec<StepParamDto> {
    let mut out: Vec<StepParamDto> = Vec::new();
    for mut p in params {
        p.key = p.key.trim().to_string();
        if p.key.is_empty()
            || !p.key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            || out.iter().any(|q| q.key == p.key)
        {
            continue;
        }
        p.label = p.label.trim().to_string();
        if p.label.is_empty() {
            p.label = p.key.clone();
        }
        p.help = p.help.trim().to_string();
        p.options = p
            .options
            .into_iter()
            .map(|o| o.trim().to_string())
            .filter(|o| !o.is_empty())
            .collect();
        p.kind = p.kind.trim().to_ascii_lowercase();
        if !PARAM_KINDS.contains(&p.kind.as_str()) {
            p.kind.clear();
        }
        if !p.kind.is_empty() {
            // 有类型的不是下拉
            p.options.clear();
        }
        if p.kind == "bool" {
            p.value = normalize_bool(&p.value);
        }
        // 不合规的取值不进任务书（路径越界尤其不能交给 Agent 去读写）：清空，任务书写明缺这一项
        if param_value_problem(&p.kind, &p.value).is_some() {
            p.value.clear();
        }
        out.push(p);
    }
    out
}

/// 文献雷达筛选（可选，存 project.toml）：新命中的展示与推送计数按期刊指标过滤。
/// 全空 = 不筛选（写盘时归一为 None，toml 不留空段）；指标未知的条目一律放行不误伤
/// （判定口径在 lit_watch.rs::metrics_pass_filter，前端 lit-watch.ts 有镜像）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct LitWatchFilterDto {
    /// 只看 IF ≥ 此值的期刊；None = 不限
    pub min_if: Option<f64>,
    /// 只收中科院 N 区及以上（1 = 仅 1 区 … 4 = 不限）；None = 不限
    pub max_cas_quartile: Option<u8>,
    /// 只要中科院 Top 期刊
    pub top_only: bool,
}

impl LitWatchFilterDto {
    /// 全空 = 不筛选
    pub fn is_inert(&self) -> bool {
        self.min_if.is_none() && self.max_cas_quartile.is_none() && !self.top_only
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectConfigDto {
    // 课题主题：一键开步写进 TASK.md「课题主题」段；可省
    pub topic: Option<String>,
    /// 全局设定（v3.89）：贯穿全程的决定——如综述角度、目标篇幅、读者与文风、投稿去向。
    /// 它们决定后面每一步，摆在某个步骤的决策项里属层级错配（用户实测反馈）。
    /// 每条一行「问题：答案」，随 TASK.md 下发给每一步。引擎不认识内容，只做透传。
    pub settings: Vec<String>,
    /// 人在规则编辑器里保存过完整列表。未置位时启动仍补工作方式默认规则。
    pub rules_owned: bool,
    /// 验收写回时拒绝覆盖的相对路径（目录或文件）。
    /// 有研究步骤的科研界面不展示；合并/定时采纳仍认（去掉流程后设置回来）。
    pub protected_paths: Vec<String>,
    pub artifact_dir: String,
    pub resources: Vec<ResourceDto>,
    pub steps: Vec<StepDto>,
    /// 「不使用研究流程」显式标记：true = 用户明确不要流水线（隐藏模板引导横幅与定时任务区块），
    /// 与「稍后再选」（不写标记、保留引导）区分；追加模板步骤时自动清回 false
    pub pipeline_opt_out: bool,
    /// 文献来源：search = 让 agent 系统检索（默认，缺省即此）；
    /// zotero / endnote / folder = 用户已有文献，检索这一步降级为「盘点已有 + 查漏补缺」。
    /// 纯透传标记——引擎不认科研语义，怎么变形由模板简报自述（§11.1 纪律一）
    pub lit_source: String,
    /// 投稿流程分支：initial = 首投，revision = 返修；缺省表示尚未选择。
    pub submission_mode: Option<String>,
    /// 当前返修轮次；首投不使用。缺省按第 1 轮返修处理。
    pub submission_round: Option<u32>,
    /// 文献雷达筛选：新命中展示与推送计数按期刊指标过滤；None/全空 = 不筛选
    pub lit_watch_filter: Option<LitWatchFilterDto>,
    /// 工作方式：research / coding / office。缺省 research（旧档案卡 = 科研）
    pub work_mode: String,
    /// 项目技能池（技能库 name，审计 §4.9）：无流程科研 / 办公 / 编程进上下文包；
    /// 有研究步骤的科研不用此字段（技能以 steps[].skills 为准）。空 = 不写行。
    pub skills: Vec<String>,
    /// 对话注入（2026-10-16 拍板）：＋新对话 / 问 AI 的 session 包开关。
    /// auto = 自动生成（缺省）；custom = 按模板；off = 不注入。
    /// 只管 session 包；开工任务书 / 验收后写入 / 编程车道 goal 的目标包不受影响。
    pub session_injection_mode: Option<String>,
    /// 自定义模板全文；占位符（{{课题主题}} 等，清单见前端 project-context.ts）
    /// 开对话时按项目当时数据填入。空模板按 auto 处理；非空即写盘（切 mode 不清草稿）。
    pub session_injection_template: Option<String>,
}

/// 文献来源合法值；非法值解析期归一为 search
pub const LIT_SOURCES: [&str; 4] = ["search", "zotero", "endnote", "folder"];
pub const SUBMISSION_MODES: [&str; 2] = ["initial", "revision"];
/// `chat` = 对话文件夹：没请专家团的项目，只装对话、没有项目页（design-expert-roster 附录 B，2026-12-03）
pub const WORK_MODES: [&str; 4] = ["research", "coding", "office", "chat"];
/// 对话注入合法值；非法值解析期按 auto（现状行为）
pub const SESSION_INJECTION_MODES: [&str; 3] = ["auto", "custom", "off"];

pub(crate) fn normalize_work_mode(value: &str) -> String {
    let v = value.trim();
    if WORK_MODES.contains(&v) {
        v.to_string()
    } else {
        "research".into()
    }
}

impl Default for ProjectConfigDto {
    fn default() -> Self {
        Self {
            topic: None,
            settings: Vec::new(),
            rules_owned: false,
            protected_paths: Vec::new(),
            artifact_dir: DEFAULT_ARTIFACT_DIR.into(),
            resources: Vec::new(),
            steps: Vec::new(),
            pipeline_opt_out: false,
            lit_source: "search".into(),
            submission_mode: None,
            submission_round: None,
            lit_watch_filter: None,
            work_mode: "research".into(),
            skills: Vec::new(),
            session_injection_mode: None,
            session_injection_template: None,
        }
    }
}

/// 读档案卡结果：坏字段不阻断，逐条进 warnings 告知前端
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectConfigReadDto {
    pub config: ProjectConfigDto,
    pub warnings: Vec<String>,
    /// 当前 `.ccode/project.toml` 内容版本（SHA-256 十六进制，文件尚未创建时为 `"missing"`），供写回 CAS 防并发覆盖
    pub version: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredResourceDto {
    pub path: String, // 相对项目根，统一正斜杠
    #[serde(rename = "type")]
    pub kind: String,
    pub size: u64,
    pub mtime: Option<String>,
    pub exists: bool, // 已在 project.toml 资源清单里登记过
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EnsureGitDto {
    pub initialized: bool,       // 本次执行了 git init
    pub gitignore_written: bool, // 本次新建了 .gitignore
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapCommitDto {
    pub committed: bool,    // 本次是否产生了提交
    pub paths: Vec<String>, // 实际提交的文件（相对仓库根）
}

// ===== 注册表（app.db projects 表；建表风格同 workspaces::db_at） =====

fn app_db_path() -> Result<PathBuf, String> {
    crate::storage::app_db_path()
}

fn ensure_projects_table(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS projects(
          path TEXT PRIMARY KEY, name TEXT NOT NULL,
          created_at TEXT, last_opened_at TEXT);",
    )
    .map_err(|e| format!("初始化 projects 表失败: {e}"))?;
    let columns: Vec<String> = conn
        .prepare("PRAGMA table_info(projects)")
        .map_err(|e| format!("读取 projects 表结构失败: {e}"))?
        .query_map([], |r| r.get(1))
        .map_err(|e| format!("读取 projects 表结构失败: {e}"))?
        .collect::<Result<_, _>>()
        .map_err(|e| format!("读取 projects 表结构失败: {e}"))?;
    if !columns.iter().any(|c| c == "default_agent") {
        conn.execute("ALTER TABLE projects ADD COLUMN default_agent TEXT", [])
            .map_err(|e| format!("升级 projects 表失败: {e}"))?;
    }
    if !columns.iter().any(|c| c == "default_profiles") {
        conn.execute(
            "ALTER TABLE projects ADD COLUMN default_profiles TEXT NOT NULL DEFAULT '{}'",
            [],
        )
        .map_err(|e| format!("升级 projects 表失败: {e}"))?;
    }
    if !columns.iter().any(|c| c == "default_models") {
        conn.execute(
            "ALTER TABLE projects ADD COLUMN default_models TEXT NOT NULL DEFAULT '{}'",
            [],
        )
        .map_err(|e| format!("升级 projects 表失败: {e}"))?;
    }
    if !columns.iter().any(|c| c == "default_presets") {
        conn.execute(
            "ALTER TABLE projects ADD COLUMN default_presets TEXT NOT NULL DEFAULT '{}'",
            [],
        )
        .map_err(|e| format!("升级 projects 表失败: {e}"))?;
    }
    if !columns.iter().any(|c| c == "task_bindings") {
        conn.execute(
            "ALTER TABLE projects ADD COLUMN task_bindings TEXT NOT NULL DEFAULT '{}'",
            [],
        )
        .map_err(|e| format!("升级 projects 表失败: {e}"))?;
    }
    // §4.6：稳定项目身份；旧行在注册/配置写入/列表读到档案卡 id 时回填
    if !columns.iter().any(|c| c == "id") {
        conn.execute("ALTER TABLE projects ADD COLUMN id TEXT", [])
            .map_err(|e| format!("升级 projects 表失败: {e}"))?;
    }
    Ok(())
}

fn db_at(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败: {e}"))?;
    }
    let conn = Connection::open(path).map_err(|e| format!("打开 app.db 失败: {e}"))?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|e| format!("设置 app.db 等待时间失败: {e}"))?;
    crate::storage::ensure_db_schema_once(&conn, "projects", ensure_projects_table)?;
    Ok(conn)
}

fn db() -> Result<Connection, String> {
    db_at(&app_db_path()?)
}

/// 注册用主键：能 canonicalize 就用 canonical 路径，不同写法指向同一目录时去重
/// （pub(crate)：workspaces.rs 人工事项检测根归属同一口径）
pub(crate) fn canonical_key(path: &Path) -> String {
    // 剥掉 canonicalize 在 Windows 带出的 `\\?\` 前缀再落库：verbatim 形式与普通形式
    // （子进程报告的 cwd、crate::dirs::home_dir()、用户手输）按 PathBuf 分量比永不相等，
    // 直接进库会让「已注册项目的会话被当成随手聊」「worktree 被误判为仓库候选」
    // 这一串跨方言比较全部失效，界面上还会直接显示 `\\?\C:\Users\...`。
    // 剥完仍是可直接用于文件操作的合法路径；macOS 上是恒等变换。
    crate::paths::strip_verbatim(fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()))
        .to_string_lossy()
        .into_owned()
}

fn register_at(
    conn: &Connection,
    path: &Path,
    name: &str,
    now: &str,
) -> Result<ProjectDto, String> {
    let key = canonical_key(path);
    // 名称为空时回落目录 basename，避免注册表出现无意义空名
    let name = if name.trim().is_empty() {
        Path::new(&key)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| key.clone())
    } else {
        name.trim().to_string()
    };
    // 稳定身份（§4.6）：档案卡 id 跟随文件夹；同一 id 出现在新路径 = 目录被移动过，
    // 把注册行改到新路径（保留 created_at 与项目默认配置），不建新行
    let toml_id = project_id_at(path);
    if let Some(pid) = toml_id.as_deref() {
        let moved: Option<String> = conn
            .query_row(
                "SELECT path FROM projects WHERE id=?1 AND path<>?2",
                params![pid, key],
                |r| r.get(0),
            )
            .ok();
        if let Some(old) = moved.as_deref() {
            if !crate::paths::same_path(old, &key)
                && Path::new(old)
                    .try_exists()
                    .map_err(|e| format!("无法确认原项目位置：{e}"))?
            {
                return Err(format!("同一项目身份的原目录仍存在：{old}。这是副本或另一个检出，不会自动当作搬家；请先明确项目身份，原项目与历史记录未改动"));
            }
            let tx = conn
                .unchecked_transaction()
                .map_err(|e| format!("开始项目重定位失败：{e}"))?;
            tx.execute(
                "UPDATE projects SET path=?2, name=?3, last_opened_at=?4 WHERE id=?1",
                params![pid, key, name, now],
            )
            .map_err(|e| format!("重连已移动项目失败: {e}"))?;
            for table in ["tasks", "runs"] {
                let columns: Vec<String> = tx
                    .prepare(&format!("PRAGMA table_info({table})"))
                    .map_err(|e| e.to_string())?
                    .query_map([], |r| r.get(1))
                    .map_err(|e| e.to_string())?
                    .collect::<Result<_, _>>()
                    .map_err(|e| e.to_string())?;
                if columns.iter().any(|c| c == "project_id")
                    && columns.iter().any(|c| c == "project_root")
                {
                    tx.execute(&format!("UPDATE {table} SET project_id=?1 WHERE project_id IS NULL AND project_root=?2"), params![pid, old])
                        .map_err(|e| format!("关联旧任务项目身份失败：{e}"))?;
                }
            }
            tx.commit()
                .map_err(|e| format!("保存项目重定位失败：{e}"))?;
            if let Some(old) = moved.as_deref() {
                let _ = crate::workspaces::relocate_repo_paths(pid, old, &key);
                let _ = crate::coding::relocate_lane_repo_paths(pid, old, &key);
            }
            let created_at: Option<String> = conn
                .query_row(
                    "SELECT created_at FROM projects WHERE path=?1",
                    params![key],
                    |r| r.get(0),
                )
                .ok();
            return Ok(attach_work_mode(ProjectDto {
                id: pid.to_string(),
                path: key.clone(),
                name,
                created_at,
                last_opened_at: Some(now.to_string()),
                work_mode: "research".into(),
                default_agent: conn
                    .query_row(
                        "SELECT default_agent FROM projects WHERE path=?1",
                        params![key],
                        |r| r.get(0),
                    )
                    .ok()
                    .flatten(),
                default_profiles: project_string_map(&conn, &key, "default_profiles"),
                default_models: project_string_map(&conn, &key, "default_models"),
                default_presets: project_default_presets(&conn, &key),
                task_bindings: project_task_bindings(&conn, &key),
            }));
        }
    }
    let id = match toml_id {
        Some(pid) => pid,
        None => {
            // 补 id 是档案卡读改写：与编辑器保存同持项目配置锁，锁内复查防并发各写一个 id
            let _guard = project_config_lock(path)?;
            ensure_project_id_at(path)?
        }
    };
    // 重复注册：保留 created_at，更新 name 与 last_opened_at
    conn.execute(
        "INSERT INTO projects(path, name, created_at, last_opened_at, id) VALUES(?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(path) DO UPDATE SET name=?2, last_opened_at=?4, id=?5",
        params![key, name, now, now, id],
    )
    .map_err(|e| format!("注册项目失败: {e}"))?;
    let created_at: Option<String> = conn
        .query_row(
            "SELECT created_at FROM projects WHERE path=?1",
            params![key],
            |r| r.get(0),
        )
        .ok();
    Ok(attach_work_mode(ProjectDto {
        id,
        path: key.clone(),
        name,
        created_at,
        last_opened_at: Some(now.to_string()),
        work_mode: "research".into(),
        default_agent: conn
            .query_row(
                "SELECT default_agent FROM projects WHERE path=?1",
                params![key],
                |r| r.get(0),
            )
            .ok()
            .flatten(),
        default_profiles: project_string_map(&conn, &key, "default_profiles"),
        default_models: project_string_map(&conn, &key, "default_models"),
        default_presets: project_default_presets(&conn, &key),
        task_bindings: project_task_bindings(&conn, &key),
    }))
}

/// 项目名册默认（Agents 页「项目默认」）：默认 Agent + 名册给这家绑的连接与点选模型。
/// 定时任务未钉连接时据此取连接（scheduler::pick_project_default）。
pub(crate) struct ProjectDefaultPrefs {
    pub agent: String,
    pub profile: Option<String>,
    pub model: Option<String>,
}

/// 读项目默认；项目没注册或没设默认 Agent 返回 None。
pub(crate) fn project_default_prefs(root: &Path) -> Option<ProjectDefaultPrefs> {
    let conn = db().ok()?;
    let key = canonical_key(root);
    let agent: Option<String> = conn
        .query_row(
            "SELECT default_agent FROM projects WHERE path=?1",
            params![key],
            |r| r.get(0),
        )
        .ok()
        .flatten();
    let agent = agent.map(|a| a.trim().to_string()).filter(|a| !a.is_empty())?;
    let pick = |column: &str| {
        project_string_map(&conn, &key, column)
            .get(&agent)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    let profile = pick("default_profiles");
    let model = pick("default_models");
    Some(ProjectDefaultPrefs {
        agent,
        profile,
        model,
    })
}

fn project_string_map(conn: &Connection, path: &str, column: &str) -> BTreeMap<String, String> {
    let sql = match column {
        "default_profiles" => "SELECT default_profiles FROM projects WHERE path=?1",
        "default_models" => "SELECT default_models FROM projects WHERE path=?1",
        _ => return BTreeMap::new(),
    };
    conn.query_row(sql, params![path], |row| row.get::<_, String>(0))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// default_presets 列（Agent → ProjectDefaultPreset 的 JSON map）；坏值按空处理
fn project_default_presets(conn: &Connection, path: &str) -> BTreeMap<String, ProjectDefaultPreset> {
    conn.query_row(
        "SELECT default_presets FROM projects WHERE path=?1",
        params![path],
        |row| row.get::<_, String>(0),
    )
    .ok()
    .and_then(|raw| serde_json::from_str(&raw).ok())
    .unwrap_or_default()
}

/// task_bindings 列（槽位 → ProjectAgentBinding 的 JSON map）；坏值按空处理
fn project_task_bindings(
    conn: &Connection,
    path: &str,
) -> BTreeMap<String, ProjectAgentBinding> {
    conn.query_row(
        "SELECT task_bindings FROM projects WHERE path=?1",
        params![path],
        |row| row.get::<_, String>(0),
    )
    .ok()
    .and_then(|raw| serde_json::from_str(&raw).ok())
    .unwrap_or_default()
}

/// 项目只记住连接名单里的一个模型 id。空 = 用名单第一个；不在名单里的拒绝写入。
pub(crate) fn accept_project_model(
    models: &[String],
    model: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(model) = model.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if models.iter().any(|item| item == model) {
        return Ok(Some(model.to_string()));
    }
    Err("这个模型不在所选连接里".into())
}

fn attach_work_mode(mut p: ProjectDto) -> ProjectDto {
    p.work_mode = normalize_work_mode(&read_config_at(Path::new(&p.path)).config.work_mode);
    p
}

pub(crate) fn list_projects_in(conn: &Connection) -> Result<Vec<ProjectDto>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT path, name, created_at, last_opened_at, default_agent, default_profiles, id, default_models, task_bindings, default_presets FROM projects
             ORDER BY last_opened_at DESC, path ASC",
        )
        .map_err(|e| format!("读取项目列表失败: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(ProjectDto {
                id: r.get::<_, Option<String>>(6)?.unwrap_or_default(),
                path: r.get(0)?,
                name: r.get(1)?,
                created_at: r.get(2)?,
                last_opened_at: r.get(3)?,
                work_mode: "research".into(),
                default_agent: r.get(4)?,
                default_profiles: serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or_default(),
                default_models: serde_json::from_str(&r.get::<_, String>(7)?).unwrap_or_default(),
                task_bindings: serde_json::from_str(&r.get::<_, String>(8)?).unwrap_or_default(),
                default_presets: serde_json::from_str(&r.get::<_, String>(9)?).unwrap_or_default(),
            })
        })
        .map_err(|e| format!("读取项目列表失败: {e}"))?;
    let mut projects: Vec<ProjectDto> = rows.flatten().collect();
    // 旧行 id 回填：档案卡里已有 id 的只补注册表（纯 DB 写，不动文件）；
    // 档案卡也没有 id 的保持空串，等注册/配置写入时分配（list 不做文件副作用）
    //
    // 只对**缺 id 的行**读档案卡，且批量 + 有界：这是列表路径，前端按 2s 轮询，
    // 逐个同步读会让一个卡在云同步的文件系统把项目列表整个挂死
    //（2026-09-26 修；2026-09-13 只修了测试侧，产品侧一直没修）。
    let needs_id: Vec<usize> = projects
        .iter()
        .enumerate()
        .filter(|(_, p)| p.id.is_empty())
        .map(|(i, _)| i)
        .collect();
    if !needs_id.is_empty() {
        let roots: Vec<PathBuf> = needs_id
            .iter()
            .map(|i| PathBuf::from(&projects[*i].path))
            .collect();
        for (&i, text) in needs_id.iter().zip(cards_bounded(&roots)) {
            let Some(pid) = text.as_deref().and_then(project_id_in_text) else {
                continue;
            };
            let _ = conn.execute(
                "UPDATE projects SET id=?2 WHERE path=?1",
                params![projects[i].path, pid],
            );
            projects[i].id = pid;
        }
    }
    Ok(projects.into_iter().map(attach_work_mode).collect())
}

/// 注册项目根：cwd 落在哪个项目里（最长前缀）。scratch / 未注册返回 None。
pub(crate) fn project_root_containing(path: &str) -> Option<String> {
    let Ok(conn) = db() else {
        return None;
    };
    let Ok(list) = list_projects_in(&conn) else {
        return None;
    };
    let mut best: Option<(usize, String)> = None;
    for p in list {
        if crate::paths::path_within(path, &p.path) {
            let len = p.path.len();
            if best.as_ref().map(|(l, _)| len > *l).unwrap_or(true) {
                best = Some((len, p.path));
            }
        }
    }
    best.map(|(_, p)| p)
}

/// 删除 profile 时清理项目默认配置引用；不影响项目默认 Agent。
/// 槽位专属绑定（task_bindings）里指向该连接的槽位一并清掉（读取侧也有失效回落，
/// 这里是写侧收口，避免列表里挂着死引用）。
pub(crate) fn clear_project_default_profile(profile_id: &str) {
    let Ok(conn) = db() else {
        return;
    };
    let Ok(mut stmt) = conn
        .prepare("SELECT path, default_profiles, default_models, task_bindings FROM projects")
    else {
        return;
    };
    let rows: Vec<(String, String, String, String)> = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })
        .ok()
        .map(|rows| rows.flatten().collect())
        .unwrap_or_default();
    drop(stmt);
    if rows.is_empty() {
        return;
    }
    for (path, raw, raw_models, raw_bindings) in rows {
        let mut defaults: BTreeMap<String, String> = serde_json::from_str(&raw).unwrap_or_default();
        let removed: Vec<String> = defaults
            .iter()
            .filter(|(_, id)| id.as_str() == profile_id)
            .map(|(agent, _)| agent.clone())
            .collect();
        let mut bindings: BTreeMap<String, ProjectAgentBinding> =
            serde_json::from_str(&raw_bindings).unwrap_or_default();
        let bound_slots: Vec<String> = bindings
            .iter()
            .filter(|(_, b)| b.profile == profile_id)
            .map(|(slot, _)| slot.clone())
            .collect();
        if removed.is_empty() && bound_slots.is_empty() {
            continue;
        }
        defaults.retain(|_, id| id != profile_id);
        let mut models: BTreeMap<String, String> =
            serde_json::from_str(&raw_models).unwrap_or_default();
        for agent in &removed {
            models.remove(agent);
        }
        for slot in &bound_slots {
            bindings.remove(slot);
        }
        let Ok(encoded) = serde_json::to_string(&defaults) else {
            continue;
        };
        let Ok(encoded_models) = serde_json::to_string(&models) else {
            continue;
        };
        let Ok(encoded_bindings) = serde_json::to_string(&bindings) else {
            continue;
        };
        let _ = conn.execute(
            "UPDATE projects SET default_profiles=?2, default_models=?3, task_bindings=?4 WHERE path=?1",
            params![path, encoded, encoded_models, encoded_bindings],
        );
    }
}

/// 研究档案跨项目文献总表用：注册项目（名字取文件夹名）；测试不读本机注册表
pub(crate) fn registered_project_roots() -> Vec<(String, PathBuf)> {
    if cfg!(test) {
        return Vec::new();
    }
    let Ok(conn) = db() else {
        return Vec::new();
    };
    list_projects_in(&conn)
        .unwrap_or_default()
        .into_iter()
        .map(|p| {
            let root = PathBuf::from(&p.path);
            let name = root
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| p.path.clone());
            (name, root)
        })
        .collect()
}

/// P2a PDF 白名单用（pdf.rs）：全部注册项目根 + 各项目 project.toml 登记资源的绝对路径。
/// 资源相对路径按项目根解析；读不到配置的项目静默跳过（白名单宁缺勿滥）。
pub(crate) fn project_roots_and_resources() -> (Vec<PathBuf>, Vec<PathBuf>) {
    if cfg!(test) {
        // 单测不读本机真实注册表：注册项目的档案卡可能落在 iCloud 等慢文件系统上，
        // open() 内核级阻塞会把整条测试线挂死（2026-09-13 实证）；需要白名单的测试
        // 自行注入临时根（同 model_registry cfg!(test) 不读本机缓存的先例）
        return (Vec::new(), Vec::new());
    }
    let Ok(conn) = db() else {
        return (Vec::new(), Vec::new());
    };
    let roots: Vec<PathBuf> = list_projects_in(&conn)
        .unwrap_or_default()
        .into_iter()
        .map(|p| PathBuf::from(&p.path))
        .collect();
    // 档案卡批量有界读取：坏路径只让**该项目**的资源缺席，不再拖垮整批
    //（2026-09-26 修：此前逐个同步读，一个卡住的云同步项目会让引用检查/PDF 预览一起挂死）
    let mut resources = Vec::new();
    for (root, text) in roots.iter().zip(cards_bounded(&roots)) {
        let Some(text) = text else { continue };
        let (config, _) = parse_config(&text);
        for r in config.resources {
            let rp = PathBuf::from(&r.path);
            resources.push(if rp.is_absolute() { rp } else { root.join(&rp) });
        }
    }
    (roots, resources)
}

/// portwatch 归属判定用：注册项目 (path, name) 清单；读取失败降级为空（标注缺失不阻断端口列表）
pub(crate) fn registered_project_rows() -> Vec<(String, String)> {
    let Ok(conn) = db() else {
        return Vec::new();
    };
    list_projects_in(&conn)
        .unwrap_or_default()
        .into_iter()
        .map(|p| (p.path, p.name))
        .collect()
}

/// 当前已注册项目的路径清单（定时任务孤儿清理用）。读库失败上抛，
/// 调用方不得把失败当成「零项目」——否则会把全部 schedules 清掉。
pub(crate) fn registered_path_keys() -> Result<Vec<String>, String> {
    let conn = db()?;
    Ok(list_projects_in(&conn)?
        .into_iter()
        .map(|p| p.path)
        .collect())
}

/// 只删注册记录，磁盘上的项目目录一概不动
fn remove_project_at(conn: &Connection, path: &Path) -> Result<(), String> {
    let key = canonical_key(path);
    conn.execute("DELETE FROM projects WHERE path=?1", params![key])
        .map_err(|e| format!("移除项目注册失败: {e}"))?;
    // 定时任务挂在应用级 schedules.json，不跟项目目录走；摘注册后 UI 管不到它，
    // 不删就会继续巡检、收件箱还拿已删项目的「N 条新命中」来烦。失败只记日志，
    // 主路径已经成功（同 cleanup_project_db_traces 口径）。
    if let Err(e) = crate::scheduler::delete_schedules_for_project(path) {
        crate::logbuf::record("warn", "projects", &format!("清理定时任务失败: {e}"));
    }
    Ok(())
}

/// 是否在 projects 表有注册记录（读取失败按未注册处理，防护宁严勿宽）
fn is_registered_at(conn: &Connection, path: &Path) -> bool {
    let key = canonical_key(path);
    conn.query_row(
        "SELECT COUNT(*) FROM projects WHERE path=?1",
        params![key],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n > 0)
    .unwrap_or(false)
}

// ===== 项目目录删除（工作区页右键「删除项目目录…」） =====
// 与「移除注册」相反：删全部工作区 + 目录本身 + 注册记录。主目录走系统回收站（可反悔），
// 工作区 worktree/分支是 git 元数据只能彻底删。防护宁严勿宽：必须是 Mesa 项目、
// 拒绝主目录/文档目录/浅层路径/系统目录。

/// 目录删除防护：拒绝 home/document_dir 本身、少于两级的浅层路径（防误传 ~/Documents
/// 这类）、系统与关键用户目录（复用 fs_tree 的重要路径黑名单，含 canonicalize 双校验）。
/// 回收站入口（测试态直删）。单测里走真实 trash 会在开发机上驱动 Finder
/// （AppleScript）：慢、与用户桌面上的回收站操作互相争抢，还会把瞬态
/// -47「正在使用中」带进测试结果（2026-10-12 实证：全量测试与用户界面
/// 同分钟报同款错）。trash 库行为不是被测对象——测试里直删即可。
#[allow(unused)]
pub(crate) fn trash_to_recycle_bin(path: &Path) -> Result<(), trash::Error> {
    #[cfg(test)]
    {
        let r = if path.is_dir() {
            std::fs::remove_dir_all(path)
        } else {
            std::fs::remove_file(path)
        };
        return r.map_err(|e| trash::Error::Unknown {
            description: format!("测试直删失败: {e}"),
        });
    }
    #[cfg(not(test))]
    {
        trash::delete(path)
    }
}

/// 移入系统回收站（带重试）。macOS 上 trash 走 Finder AppleScript，目录刚经历
/// 大批文件操作后（如清痕迹先删全部 worktree）、或系统元数据服务尚未放手时，
/// Finder 会瞬时返回 -47「正在使用中」——实测连单测都会偶发。重试两轮（300ms /
/// 1s）吃掉瞬态；仍失败则给可执行提示（常见占用方：打开该目录的终端/编辑器/
/// Finder 窗口、工作目录在其内的运行中 agent）。
pub(crate) fn trash_delete_retry(path: &Path, what: &str) -> Result<(), String> {
    let mut last = None;
    for attempt in 0..3 {
        match trash_to_recycle_bin(path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = Some(e);
                if attempt < 2 {
                    std::thread::sleep(std::time::Duration::from_millis(
                        if attempt == 0 { 300 } else { 1000 },
                    ));
                }
            }
        }
    }
    Err(format!(
        "{what}移入回收站失败（目录被占用：常见于打开它的终端 / 编辑器 / Finder 窗口，或工作目录在其内的运行中 agent；关掉后重试）: {}",
        last.map(|e| e.to_string()).unwrap_or_default()
    ))
}

fn guard_project_dir(dir: &Path) -> Result<(), String> {
    // 两侧都归一到 canonicalize 口径再比。调用方（:464 / :501）传进来的是 canonicalize
    // 过的路径，Windows 上带 `\\?\` verbatim 前缀，而 home_dir()/document_dir() 是普通形式，
    // 只归一一侧就永远比不中、这两道闸静默失效（workspaces.rs:3156 同款修法）。
    // dir 也归一是为了兼容直接传普通路径的调用（含单测）。
    let canon = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let dir_c = canon(dir);
    if crate::dirs::home_dir().is_some_and(|h| dir_c == canon(&h)) {
        return Err("不能删除用户主目录".to_string());
    }
    if crate::dirs::document_dir().is_some_and(|d| dir_c == canon(&d)) {
        return Err("不能删除文档目录本身".to_string());
    }
    // 规范化路径的有效段数（去掉根/盘符）少于 2 拒绝，如 /tmp、C:\proj
    let depth = dir
        .components()
        .filter(|c| matches!(c, std::path::Component::Normal(_)))
        .count();
    if depth < 2 {
        return Err("路径层级过浅，为避免误删拒绝操作".to_string());
    }
    if crate::fs_tree::is_protected_path(&dir.to_string_lossy()) {
        return Err("系统/重要目录受保护，拒绝删除".to_string());
    }
    Ok(())
}

/// 清掉项目在 app.db 里留下的行（删项目 / 清痕迹共用）。
///
/// 这三张表都以「项目路径」或「卡片 id」为键，删项目时不清就永久变孤儿：
/// `human_task_checks` 会让同路径的新项目继承上一个项目的勾选状态；
/// `session_meta.task_id` / `card_claims` 会让会话永远挂着已不存在的卡片 id。
/// （`delete_task_card` 早就记得清 session_meta，只是项目级删除漏了这一步。）
///
/// best-effort：主删除流程已经成功，清理失败不该把整个操作判失败——
/// 但逐条记进 warnings 由调用方拼进摘要，不静默吞掉。
///
/// 返回 (清掉的行数, warnings)。行数为 0 时调用方不提这件事：
/// 三张表都是懒建的（用户没勾过人工事项就没有 human_task_checks），
/// 表不存在 = 本来就没有痕迹，不是错误。
fn cleanup_project_db_traces(
    conn: &Connection,
    dir: &Path,
    task_ids: &[String],
) -> (usize, Vec<String>) {
    let mut warnings = Vec::new();
    let mut cleaned = 0usize;
    let key = canonical_key(dir);
    /// 懒建表未创建时的错误一律当「没有痕迹」处理，不回报给用户
    fn missing_table(e: &rusqlite::Error) -> bool {
        e.to_string().contains("no such table")
    }
    let mut run = |sql: &str, p: &[&dyn rusqlite::ToSql], what: &str| match conn.execute(sql, p) {
        Ok(n) => cleaned += n,
        Err(e) if missing_table(&e) => {}
        Err(e) => warnings.push(format!("{what}清理失败: {e}")),
    };
    run(
        "DELETE FROM human_task_checks WHERE project_path = ?1",
        &[&key],
        "人工事项勾选记录",
    );
    run(
        "DELETE FROM card_claims WHERE cwd = ?1",
        &[&key],
        "卡片认领登记",
    );
    for id in task_ids {
        match conn.execute(
            "UPDATE session_meta SET task_id=NULL WHERE task_id=?1",
            rusqlite::params![id],
        ) {
            Ok(n) => cleaned += n,
            Err(e) if missing_table(&e) => {}
            Err(e) => warnings.push(format!("会话归卡标记清理失败（{id}）: {e}")),
        }
    }
    (cleaned, warnings)
}

/// 目录已不在磁盘上时的降级清理：摘注册记录 + 清工作区行（只清库不动磁盘）+
/// 人工事项/卡片勾选痕迹。定时任务由 remove_project_at 顺带清。
/// 只在 fs::canonicalize 报 NotFound 时才进这条路——目录都没了，worktree/分支没有可操作
/// 对象，只能清库。权限/IO 错误由调用方报错，不误判成「目录不在」（磁盘上可能还有文件）。
fn cleanup_records_for_missing_dir(conn: &Connection, path: &Path) -> Result<String, String> {
    // 工作区行按 repo_path 匹配删除。workspaces_of_repo 对缺失目录用原样路径比对，
    // 与落库时的 canonical_key 口径一致（canonicalize 失败才回落原样）。
    let workspaces = crate::workspaces::workspaces_of_repo(conn, path)?;
    for w in &workspaces {
        conn.execute("DELETE FROM workspaces WHERE id=?1", params![w.id])
            .map_err(|e| format!("清理工作区记录失败: {e}"))?;
    }
    remove_project_at(conn, path)?;
    let (cleaned, warn) = cleanup_project_db_traces(conn, path, &[]);
    let mut parts: Vec<String> = vec!["注册记录".to_string()];
    if !workspaces.is_empty() {
        parts.push(format!("{} 个工作区记录", workspaces.len()));
    }
    if cleaned > 0 {
        parts.push("勾选与归卡记录".to_string());
    }
    Ok(format!(
        "项目目录已不在磁盘上，无法删除目录本身；已移除：{}{}",
        parts.join("、"),
        warn.first().map(|w| format!("；{w}")).unwrap_or_default()
    ))
}

/// 删除项目目录：全部工作区（含已归档，彻底删）→ 主目录移入系统回收站（可反悔）→ 注册记录。
/// 工作区任一删除失败即中止，已删的不回滚（错误信息由 workspaces 层说明已删哪些）。
/// 目录已不在磁盘上时降级为只清库（注册记录 + 工作区行 + 痕迹），报「目录不在」而非 os error 2。
fn delete_project_dir_impl(conn: &Connection, path: &Path) -> Result<String, String> {
    let dir = match fs::canonicalize(path) {
        Ok(d) => d,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return cleanup_records_for_missing_dir(conn, path);
        }
        // 权限不足/IO 错误时磁盘上可能仍有文件，按「目录不在」降级会留孤儿数据
        Err(e) => return Err(format!("无法访问项目目录（未做清理）: {e}")),
    };
    if !dir.is_dir() {
        return Err("目标不是目录，拒绝删除".to_string());
    }
    // Mesa 项目判定：档案卡、注册记录、工作区记录三者有其一
    let has_card = config_path(&dir).exists();
    let has_workspaces = !crate::workspaces::workspaces_of_repo(conn, &dir)?.is_empty();
    if !has_card && !is_registered_at(conn, &dir) && !has_workspaces {
        return Err(
            "该目录不是 Mesa 项目（无 .ccode/project.toml、注册或工作区记录），拒绝删除"
                .to_string(),
        );
    }
    guard_project_dir(&dir)?;
    // 卡片 id 必须在目录还在时读出来：删完 .ccode/project.toml 就没地方查了
    let task_ids: Vec<String> = task_cards_at(&dir).into_iter().map(|c| c.id).collect();
    let deleted = crate::workspaces::delete_workspaces_for_repo(conn, &dir)?;
    // 主目录走系统回收站可反悔；工作区 worktree/分支属 git 元数据，回收站管不了，仍为彻底删除
    trash_delete_retry(&dir, "")?;
    remove_project_at(conn, &dir)?;
    let (_, warn) = cleanup_project_db_traces(conn, &dir, &task_ids);
    let tail = warn.first().map(|w| format!("；{w}")).unwrap_or_default();
    if deleted.is_empty() {
        Ok(format!("目录已移入回收站，注册记录已删除{tail}"))
    } else {
        Ok(format!(
            "目录已移入回收站，已删除 {} 个工作区{tail}",
            deleted.len()
        ))
    }
}

/// 清除 Mesa 痕迹（中间档：保留项目文件夹与用户的全部文件，其余 Mesa 痕迹清掉）：
/// 全部工作区（worktree + 分支 + 记录，彻底删——同删除项目目录口径）→ `.ccode/` 移入系统
/// 回收站（可反悔）→ 摘注册记录。**不自动 git rm/提交**：.ccode 若被 git 跟踪过，删除会显在
/// 改动面板，由用户自行提交（自动提交用户仓库违反既有纪律；摘要文案里提示）。
/// 目录已不在磁盘上时与删除项目目录同口径降级：只清库。
fn purge_project_traces_impl(conn: &Connection, path: &Path) -> Result<String, String> {
    let dir = match fs::canonicalize(path) {
        Ok(d) => d,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return cleanup_records_for_missing_dir(conn, path);
        }
        // 权限不足/IO 错误时磁盘上可能仍有痕迹，按「目录不在」降级会留孤儿数据
        Err(e) => return Err(format!("无法访问项目目录（未做清理）: {e}")),
    };
    if !dir.is_dir() {
        return Err("目标不是目录，拒绝操作".to_string());
    }
    guard_project_dir(&dir)?;
    let has_ccode = dir.join(".ccode").is_dir();
    let registered = is_registered_at(conn, &dir);
    let has_workspaces = !crate::workspaces::workspaces_of_repo(conn, &dir)?.is_empty();
    if !has_ccode && !registered && !has_workspaces {
        return Err("该目录没有 Mesa 痕迹（无 .ccode、注册或工作区记录）".to_string());
    }
    // 工作区任一删除失败即中止（已删的不回滚），错误信息由 workspaces 层说明已删哪些
    let deleted = crate::workspaces::delete_workspaces_for_repo(conn, &dir)?;
    // 卡片 id 在 .ccode 还在时读出来（下面就要把它移进回收站了）
    let task_ids: Vec<String> = task_cards_at(&dir).into_iter().map(|c| c.id).collect();
    if has_ccode {
        trash_delete_retry(&dir.join(".ccode"), "工作区已清理，但 .ccode ")?;
    }
    remove_project_at(conn, &dir)?;
    let (cleaned, warn) = cleanup_project_db_traces(conn, &dir, &task_ids);
    let mut parts: Vec<String> = Vec::new();
    if !deleted.is_empty() {
        parts.push(format!("{} 个工作区", deleted.len()));
    }
    if has_ccode {
        parts.push("档案卡与简报（回收站）".to_string());
    }
    if registered {
        parts.push("注册记录".to_string());
    }
    // 只在真清掉行时才提：没勾过任何事项的项目提这句纯属噪音
    if cleaned > 0 {
        parts.push("勾选与归卡记录".to_string());
    }
    Ok(format!(
        "已清除：{}{}",
        parts.join("、"),
        warn.first().map(|w| format!("；{w}")).unwrap_or_default()
    ))
}

// ===== 档案卡 .ccode/project.toml =====

fn config_path(project: &Path) -> PathBuf {
    project.join(".ccode").join("project.toml")
}

/// 档案卡文件头。Git 客户端把未跟踪的 `.ccode/` 当普通改动，丢弃后
/// `work_mode` 丢失，已添加项目按科研重分类。写入时缺则补、已有不重复。
const PROJECT_TOML_HEADER: &str = "\
# Mesa 项目档案卡（工作方式 / 研究流程 / 资源清单）。\n\
# 删掉此文件后，已添加的项目会按「科研」重新分类。请勿在 Git 客户端里丢弃未跟踪的 .ccode/。\n";

fn with_project_toml_header(text: String) -> String {
    if text.contains("Mesa 项目档案卡") || text.contains("Ccode 项目档案卡") {
        return text;
    }
    if text.is_empty() {
        return PROJECT_TOML_HEADER.to_string();
    }
    let rest = text.trim_start_matches('\n');
    format!("{PROJECT_TOML_HEADER}\n{rest}")
}

/// 档案卡读取预算（聚合路径用）。健康文件系统上是亚毫秒级，这个值只管
/// 「无响应」那一档；共享总预算，所以项目数再多也只等这么久。
const CARD_READ_BUDGET: Duration = Duration::from_secs(2);

/// 批量读档案卡，总时长受 `CARD_READ_BUDGET` 约束，返回与入参同序。
///
/// 为什么不像以前那样逐个 `fs::read_to_string`：注册项目可能落在无响应的文件系统上
/// （云同步未落地、网络盘断连），`open()` 会在内核里阻塞，一个坏路径就能把
/// 项目列表 / 引用检查 / PDF 预览整个挂死。这里改用有界读取——超时就跳过该项目，
/// 并把路径记进 `storage` 的卡住表，后续调用直接返回不再新建线程（细节见 storage.rs）。
///
/// 跳过是**显性**的：首次判定卡住时记一条 warn（`StillStuck` 是重复观察，不再记，
/// 否则前端每 2s 轮询一次就把日志刷爆）。
fn cards_bounded(roots: &[PathBuf]) -> Vec<Option<String>> {
    let paths: Vec<PathBuf> = roots.iter().map(|r| config_path(r)).collect();
    crate::storage::read_many_within(&paths, CARD_READ_BUDGET)
        .into_iter()
        .zip(roots)
        .map(|(outcome, root)| {
            if matches!(outcome, crate::storage::BoundedRead::TimedOut) {
                crate::logbuf::record(
                    "warn",
                    "projects",
                    &format!(
                        "档案卡读取超时，本次跳过「{}」：路径所在文件系统无响应\
                         （云同步未落地或网络盘断连）。文件系统恢复后自动重新可读，无需手动操作",
                        root.display()
                    ),
                );
            }
            outcome.text().map(str::to_string)
        })
        .collect()
}

/// 从档案卡文本里取稳定项目 id（无 id 行 = None）。
fn project_id_in_text(text: &str) -> Option<String> {
    let value = text.parse::<toml::Value>().ok()?;
    value
        .get("id")?
        .as_str()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
}

/// 读档案卡里的稳定项目 id（无文件/无 id 行 = None）。
///
/// 单项目路径用这个（调用方正在操作那个项目，挂住是合理的——用户在等它）。
/// 遍历全部注册项目的**聚合**路径请走 `cards_bounded`，否则一个坏路径拖垮整批。
pub(crate) fn project_id_at(project: &Path) -> Option<String> {
    let text = fs::read_to_string(config_path(project)).ok()?;
    project_id_in_text(&text)
}

/// 读取或分配项目 id：分配即在档案卡顶部加 `id` 行（原子写，其余内容不动）。
pub(crate) fn ensure_project_id_at(project: &Path) -> Result<String, String> {
    if let Some(id) = project_id_at(project) {
        return Ok(id);
    }
    if !project.is_dir() {
        return Err("项目目录不存在，无法分配项目 id".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    let path = config_path(project);
    let existing = fs::read_to_string(&path).ok();
    let mut doc = existing
        .as_deref()
        .unwrap_or_default()
        .parse::<toml_edit::DocumentMut>()
        .map_err(|e| format!("project.toml 解析失败，无法写入项目 id: {e}"))?;
    doc["id"] = toml_edit::value(id.clone());
    // 档案卡从无到有 = 新项目，直接记成最新一代结构；老档案卡补 id 不动 layout（升级还要跑）
    if existing.is_none() {
        crate::project_upgrade::stamp_current(&mut doc);
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 .ccode 目录失败: {e}"))?;
    }
    crate::profiles::atomic_write(&path, &with_project_toml_header(doc.to_string()))?;
    Ok(id)
}

// 解析模型：未知键忽略（前向兼容），风格同 ws_settings.rs
// 坏字段不整体失败：先解析成 toml::Value，再逐条 try_into，坏条目跳过并记 warning。

#[derive(Debug, Deserialize)]
struct TomlResource {
    name: String,
    path: String,
    #[serde(rename = "type", default = "default_resource_type")]
    kind: String,
    #[serde(default)]
    readonly: bool,
    #[serde(default)]
    note: String,
}

fn default_resource_type() -> String {
    "other".into()
}

#[derive(Debug, Deserialize)]
struct TomlStepRun {
    command: String,
    #[serde(default)]
    default: bool,
    #[serde(default)]
    command_windows: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TomlHumanTask {
    title: String,
    #[serde(default)]
    guidance: String,
    #[serde(default)]
    target: String,
    #[serde(default)]
    timing: String,
    #[serde(default)]
    optional: bool,
    #[serde(default)]
    completion: String,
    #[serde(default)]
    expected_count: Option<usize>,
    #[serde(default)]
    manifest_path: String,
}

#[derive(Debug, Deserialize)]
struct TomlStep {
    name: String,
    #[serde(default)]
    workspace_name: String,
    #[serde(default)]
    brief: String,
    #[serde(default)]
    expected_artifacts: Vec<String>,
    #[serde(default)]
    acceptance_criteria: Vec<String>,
    #[serde(default)]
    decision_mode: String,
    #[serde(default)]
    inputs: Vec<String>,
    #[serde(default)]
    optional_inputs: Vec<String>,
    #[serde(default)]
    any_of_inputs: Vec<Vec<String>>,
    #[serde(default)]
    skills: Vec<String>,
    /// None = 旧配置未声明，兼容为 skills 全部必需；Some([]) = 明确全部可选。
    #[serde(default)]
    required_skills: Option<Vec<String>>,
    #[serde(default)]
    run: BTreeMap<String, TomlStepRun>,
    #[serde(default)]
    human_tasks: Vec<TomlHumanTask>,
    #[serde(default)]
    discussion_seeds: Vec<String>,
    #[serde(default)]
    decisions: Vec<TomlDecision>,
    #[serde(default)]
    asks_lit_source: bool,
    #[serde(default)]
    seed_complete: bool,
    #[serde(default)]
    role: String,
    #[serde(default)]
    pack: String,
    #[serde(default)]
    params: Vec<StepParamDto>,
    #[serde(default)]
    checks: Vec<StepCheckDto>,
    #[serde(default)]
    fan_out: Option<StepFanOutDto>,
}

#[derive(Debug, Deserialize)]
struct TomlDecision {
    #[serde(default)]
    q: String,
    #[serde(default)]
    options: Vec<String>,
}

/// 人工事项时机归一：before/during/after 之外一律按 during（并行），不阻断
fn normalize_human_timing(timing: &str) -> String {
    match timing.trim() {
        "before" | "after" | "during" => timing.trim().to_string(),
        _ => "during".into(),
    }
}

/// 人工事项完成判定归一：未知值按 exists 处理，保证旧 project.toml 可读。
pub(crate) fn normalize_human_completion(completion: &str) -> String {
    match completion.trim() {
        "manual" | "all" | "no_placeholders" | "decisions_cleared" => completion.trim().to_string(),
        _ => "exists".into(),
    }
}

fn normalize_resource_type(kind: &str) -> String {
    if RESOURCE_TYPES.contains(&kind) {
        kind.to_string()
    } else {
        "other".into()
    }
}

fn normalize_protected_paths(raw: &[String]) -> Vec<String> {
    let mut unique = Vec::new();
    for path in raw {
        let path = path.trim().replace('\\', "/");
        let path = path.trim_matches('/').to_string();
        if path.is_empty() || path == "." {
            continue;
        }
        if path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
        {
            continue;
        }
        if !unique.contains(&path) {
            unique.push(path);
        }
    }
    unique.sort_by(|a, b| a.len().cmp(&b.len()).then_with(|| a.cmp(b)));
    let mut kept = Vec::new();
    for path in unique {
        if kept
            .iter()
            .any(|parent: &String| path == *parent || path.starts_with(&format!("{parent}/")))
        {
            continue;
        }
        kept.push(path);
    }
    kept
}

/// 保护路径命中判定：按文件系统默认语义折叠大小写（macOS 默认 APFS / Windows NTFS
/// 都大小写不敏感，仅改大小写的路径在盘上是同一个文件），防止 `raw/` 绕过 `RAW/` 保护。
pub(crate) fn path_is_protected(relative: &str, protected: &[String]) -> bool {
    let path = relative.replace('\\', "/");
    let path = path.trim_matches('/');
    if path.is_empty() {
        return false;
    }
    let key = crate::paths::path_key_folded(path);
    protected.iter().any(|item| {
        let parent = item.replace('\\', "/");
        let parent = parent.trim_matches('/');
        if parent.is_empty() {
            return false;
        }
        let parent = crate::paths::path_key_folded(parent);
        key == parent || key.starts_with(&format!("{parent}/"))
    })
}

pub(crate) fn parse_config(text: &str) -> (ProjectConfigDto, Vec<String>) {
    let mut warnings = Vec::new();
    let value: toml::Value = match toml::from_str(text) {
        Ok(v) => v,
        Err(e) => {
            // 整份文件坏掉：回落空配置，错误进 warnings，不谎报「无配置」
            return (
                ProjectConfigDto::default(),
                vec![format!("project.toml 解析失败，已按空配置处理: {e}")],
            );
        }
    };
    let mut config = ProjectConfigDto::default();
    match value.get("topic") {
        None => {}
        // 空白字符串视为未填写，不告警
        Some(toml::Value::String(s)) => {
            let t = s.trim();
            if !t.is_empty() {
                config.topic = Some(t.to_string());
            }
        }
        Some(_) => warnings.push("topic 不是有效字符串，已忽略".to_string()),
    }
    // 全局设定：字符串数组，逐项去空白丢空（防御式，同 discussion_seeds 口径）
    match value.get("settings") {
        None => {}
        Some(toml::Value::Array(arr)) => {
            config.settings = arr
                .iter()
                .filter_map(|v| v.as_str())
                .map(|x| x.trim().to_string())
                .filter(|x| !x.is_empty())
                .collect();
        }
        Some(_) => warnings.push("settings 不是字符串数组，已忽略".to_string()),
    }
    match value.get("rules_owned") {
        None => {}
        Some(toml::Value::Boolean(b)) => config.rules_owned = *b,
        Some(_) => warnings.push("rules_owned 不是布尔值，已忽略".to_string()),
    }
    match value.get("protected_paths") {
        None => {}
        Some(toml::Value::Array(arr)) => {
            if arr.iter().any(|v| v.as_str().is_none()) {
                warnings.push("protected_paths 含非字符串项，已忽略这些项".to_string());
            }
            config.protected_paths = normalize_protected_paths(
                &arr.iter()
                    .filter_map(|v| v.as_str())
                    .map(|x| x.to_string())
                    .collect::<Vec<_>>(),
            );
        }
        Some(_) => warnings.push("protected_paths 不是字符串数组，已忽略".to_string()),
    }
    match value.get("skills") {
        None => {}
        Some(toml::Value::Array(arr)) => {
            if arr.iter().any(|v| v.as_str().is_none()) {
                warnings.push("skills 含非字符串项，已忽略这些项".to_string());
            }
            let mut skills: Vec<String> = arr
                .iter()
                .filter_map(|v| v.as_str())
                .map(|x| x.trim().to_string())
                .filter(|x| !x.is_empty())
                .collect();
            skills.dedup();
            config.skills = skills;
        }
        Some(_) => warnings.push("skills 不是字符串数组，已忽略".to_string()),
    }
    // 对话注入：非法值告警并按 auto（现状行为），不阻断开对话
    match value.get("session_injection_mode") {
        None => {}
        Some(toml::Value::String(s)) if SESSION_INJECTION_MODES.contains(&s.trim()) => {
            config.session_injection_mode = Some(s.trim().to_string())
        }
        Some(toml::Value::String(s)) => warnings.push(format!(
            "session_injection_mode 取值无效（{s}），已按自动生成处理"
        )),
        Some(_) => warnings.push("session_injection_mode 不是字符串，已忽略".to_string()),
    }
    // 模板空白视为未填写（同 topic 口径，不告警）
    match value.get("session_injection_template") {
        None => {}
        Some(toml::Value::String(s)) if !s.trim().is_empty() => {
            config.session_injection_template = Some(s.clone())
        }
        Some(toml::Value::String(_)) => {}
        Some(_) => warnings.push("session_injection_template 不是字符串，已忽略".to_string()),
    }
    match value.get("artifact_dir") {
        None => {}
        Some(toml::Value::String(s)) if !s.trim().is_empty() => config.artifact_dir = s.clone(),
        Some(_) => warnings.push(format!(
            "artifact_dir 不是有效字符串，已使用默认值 {DEFAULT_ARTIFACT_DIR}"
        )),
    }
    // 「不使用研究流程」显式标记：非布尔容错忽略，缺省 false
    match value.get("pipeline_opt_out") {
        None => {}
        Some(toml::Value::Boolean(b)) => config.pipeline_opt_out = *b,
        Some(_) => warnings.push("pipeline_opt_out 不是布尔值，已忽略".to_string()),
    }
    match value.get("work_mode") {
        None => {}
        Some(toml::Value::String(s)) if WORK_MODES.contains(&s.trim()) => {
            config.work_mode = s.trim().to_string();
        }
        Some(toml::Value::String(s)) => {
            warnings.push(format!("work_mode 取值无效（{s}），已按 research 处理"));
            config.work_mode = "research".into();
        }
        Some(_) => warnings.push("work_mode 不是字符串，已忽略".to_string()),
    }
    // 文献来源：非法值归一为 search（同 resource type 口径，坏字段不阻断整份解析）
    match value.get("lit_source") {
        None => {}
        Some(toml::Value::String(s)) if LIT_SOURCES.contains(&s.trim()) => {
            config.lit_source = s.trim().to_string()
        }
        Some(toml::Value::String(s)) => {
            warnings.push(format!("lit_source 取值无效（{s}），已按 search 处理"))
        }
        Some(_) => warnings.push("lit_source 不是字符串，已忽略".to_string()),
    }
    // 投稿/返修分支：结构化保存，非法值不阻断旧档案卡读取。
    match value.get("submission_mode") {
        None => {}
        Some(toml::Value::String(s)) if SUBMISSION_MODES.contains(&s.trim()) => {
            config.submission_mode = Some(s.trim().to_string());
        }
        Some(toml::Value::String(s)) => {
            warnings.push(format!("submission_mode 取值无效（{s}），已忽略"))
        }
        Some(_) => warnings.push("submission_mode 不是字符串，已忽略".to_string()),
    }
    match value.get("submission_round") {
        None => {}
        Some(toml::Value::Integer(n)) if *n >= 1 && *n <= u32::MAX as i64 => {
            config.submission_round = Some(*n as u32);
        }
        Some(_) => warnings.push("submission_round 必须是大于等于 1 的整数，已忽略".to_string()),
    }
    if let Some(resources) = value.get("resources").and_then(|v| v.as_array()) {
        for (i, item) in resources.iter().enumerate() {
            match item.clone().try_into::<TomlResource>() {
                Ok(r) => {
                    let kind = normalize_resource_type(&r.kind);
                    if kind != r.kind {
                        warnings.push(format!(
                            "resources[{i}]（{}）的 type「{}」无法识别，已归为 other",
                            r.name, r.kind
                        ));
                    }
                    config.resources.push(ResourceDto {
                        name: r.name,
                        path: r.path,
                        kind,
                        readonly: r.readonly,
                        note: r.note,
                    });
                }
                Err(e) => warnings.push(format!("resources[{i}] 字段无效，已跳过: {e}")),
            }
        }
    } else if value.get("resources").is_some() {
        warnings.push("resources 不是表数组，已忽略".to_string());
    }
    if let Some(steps) = value.get("steps").and_then(|v| v.as_array()) {
        for (i, item) in steps.iter().enumerate() {
            match item.clone().try_into::<TomlStep>() {
                Ok(s) => {
                    // resources 不进 TomlStep 由 serde 解析：非数组/非字符串项要逐条容错跳过，
                    // 避免一个坏绑定拖垮整个步骤（风格同其他字段的 warning 文案）
                    let mut bound = Vec::new();
                    match item.get("resources") {
                        None => {}
                        Some(toml::Value::Array(arr)) => {
                            for (j, v) in arr.iter().enumerate() {
                                match v.as_str() {
                                    Some(p) if !p.trim().is_empty() => bound.push(p.to_string()),
                                    _ => warnings.push(format!(
                                        "steps[{i}] 的 resources[{j}] 不是有效字符串，已跳过"
                                    )),
                                }
                            }
                        }
                        Some(_) => {
                            warnings.push(format!("steps[{i}] 的 resources 不是数组，已忽略"))
                        }
                    }
                    // 人工事项：title 空白整条跳过；timing 非法值归一 warning（不拖垮步骤）
                    let mut human_tasks = Vec::new();
                    for (j, h) in s.human_tasks.into_iter().enumerate() {
                        let title = h.title.trim().to_string();
                        if title.is_empty() {
                            warnings
                                .push(format!("steps[{i}] 的 human_tasks[{j}] 标题为空，已跳过"));
                            continue;
                        }
                        let timing = normalize_human_timing(&h.timing);
                        if !h.timing.trim().is_empty() && timing != h.timing.trim() {
                            warnings.push(format!(
                                "steps[{i}] 的人工事项「{title}」时机「{}」无法识别，已按 during 处理",
                                h.timing.trim()
                            ));
                        }
                        let completion = if h.target.trim().is_empty() {
                            "manual".to_string()
                        } else {
                            normalize_human_completion(&h.completion)
                        };
                        if !h.completion.trim().is_empty() && completion != h.completion.trim() {
                            warnings.push(format!(
                                "步骤[{i}] 的人工事项「{title}」完成判定「{}」无法识别，已按 exists 处理",
                                h.completion.trim()
                            ));
                        }
                        human_tasks.push(HumanTaskDto {
                            title,
                            guidance: h.guidance.trim().to_string(),
                            target: h.target.trim().to_string(),
                            timing,
                            optional: h.optional,
                            completion,
                            expected_count: h.expected_count,
                            manifest_path: h.manifest_path.trim().to_string(),
                        });
                    }
                    let step_skills = s.skills;
                    let required_skills = s.required_skills;
                    config.steps.push(StepDto {
                        name: s.name,
                        workspace_name: s.workspace_name,
                        brief: s.brief,
                        expected_artifacts: s.expected_artifacts,
                        acceptance_criteria: s
                            .acceptance_criteria
                            .into_iter()
                            .map(|x| x.trim().to_string())
                            .filter(|x| !x.is_empty())
                            .collect(),
                        decision_mode: match s.decision_mode.trim() {
                            "soft_pause" | "hard_pause" => s.decision_mode.trim().to_string(),
                            _ => "auto_continue".into(),
                        },
                        inputs: s
                            .inputs
                            .into_iter()
                            .map(|x| x.trim().to_string())
                            .filter(|x| !x.is_empty())
                            .collect(),
                        optional_inputs: s
                            .optional_inputs
                            .into_iter()
                            .map(|x| x.trim().to_string())
                            .filter(|x| !x.is_empty())
                            .collect(),
                        any_of_inputs: s
                            .any_of_inputs
                            .into_iter()
                            .map(|group| {
                                group
                                    .into_iter()
                                    .map(|x| x.trim().to_string())
                                    .filter(|x| !x.is_empty())
                                    .collect::<Vec<_>>()
                            })
                            .filter(|group| !group.is_empty())
                            .collect(),
                        skills: step_skills.clone(),
                        required_skills: required_skills
                            .map(|skills| {
                                skills
                                    .into_iter()
                                    .map(|x| x.trim().to_string())
                                    .filter(|x| !x.is_empty())
                                    .collect()
                            })
                            .unwrap_or(step_skills),
                        resources: bound,
                        run: s
                            .run
                            .into_iter()
                            .map(|(name, r)| StepRunDto {
                                name,
                                command: r.command,
                                is_default: r.default,
                                command_windows: r
                                    .command_windows
                                    .filter(|c| !c.trim().is_empty()),
                            })
                            .collect(),
                        human_tasks,
                        discussion_seeds: s
                            .discussion_seeds
                            .into_iter()
                            .map(|d| d.trim().to_string())
                            .filter(|d| !d.is_empty())
                            .collect(),
                        // 空选项是需人工填写的依据；不能在持久化后静默删除硬暂停条件。
                        decisions: s
                            .decisions
                            .into_iter()
                            .map(|d| DecisionDto {
                                q: d.q.trim().to_string(),
                                options: d
                                    .options
                                    .into_iter()
                                    .map(|o| o.trim().to_string())
                                    .filter(|o| !o.is_empty())
                                    .collect(),
                            })
                            .filter(|d| !d.q.is_empty())
                            .collect(),
                        asks_lit_source: s.asks_lit_source,
                        seed_complete: s.seed_complete,
                        role: match s.role.trim() {
                            "you" => "you".to_string(),
                            "both" => "both".to_string(),
                            _ => "ai".to_string(),
                        },
                        pack: s.pack.trim().to_string(),
                        params: normalize_step_params(s.params),
                        checks: s
                            .checks
                            .into_iter()
                            .map(|c| StepCheckDto {
                                name: c.name.trim().to_string(),
                                skill: c.skill.trim().to_string(),
                                script: c.script.trim().replace('\\', "/"),
                                description: c.description.trim().to_string(),
                            })
                            .filter(|c| !c.name.is_empty())
                            .collect(),
                        // 没写数据来源的当没声明；路数至少 1、每路至少 1 条
                        fan_out: s.fan_out.filter(|f| !f.items.trim().is_empty()).map(|f| StepFanOutDto {
                            items: f.items.trim().replace('\\', "/"),
                            filter: f.filter.trim().to_string(),
                            key: if f.key.trim().is_empty() { "id".into() } else { f.key.trim().to_string() },
                            label: f.label.trim().to_string(),
                            per: f.per.max(1),
                            max: f.max.clamp(1, 8),
                            own: f.own.trim().to_string(),
                            merge: f.merge.trim().to_string(),
                        }),
                    });
                }
                Err(e) => warnings.push(format!("steps[{i}] 字段无效，已跳过: {e}")),
            }
        }
    } else if value.get("steps").is_some() {
        warnings.push("steps 不是表数组，已忽略".to_string());
    }
    // 雷达筛选。整份反序列化走的是上面的逐项读取，不读这一段时保存后再打开是空的。
    match value.get("litWatchFilter").or_else(|| value.get("lit_watch_filter")) {
        None => {}
        Some(toml::Value::Table(table)) => {
            let mut filter = LitWatchFilterDto::default();
            match table.get("minIf").or_else(|| table.get("min_if")) {
                None => {}
                Some(toml::Value::Float(n)) if *n >= 0.0 => filter.min_if = Some(*n),
                Some(toml::Value::Integer(n)) if *n >= 0 => filter.min_if = Some(*n as f64),
                Some(_) => warnings.push("litWatchFilter.minIf 不是非负数字，已忽略".into()),
            }
            match table
                .get("maxCasQuartile")
                .or_else(|| table.get("max_cas_quartile"))
            {
                None => {}
                Some(toml::Value::Integer(n)) if (1..=4).contains(n) => {
                    filter.max_cas_quartile = Some(*n as u8);
                }
                Some(_) => {
                    warnings.push("litWatchFilter.maxCasQuartile 要是 1 到 4，已忽略".into())
                }
            }
            match table.get("topOnly").or_else(|| table.get("top_only")) {
                None => {}
                Some(toml::Value::Boolean(b)) => filter.top_only = *b,
                Some(_) => warnings.push("litWatchFilter.topOnly 不是布尔值，已忽略".into()),
            }
            if !filter.is_inert() {
                config.lit_watch_filter = Some(filter);
            }
        }
        Some(_) => warnings.push("litWatchFilter 不是表，已忽略".into()),
    }
    // 语义级校验（绑定资源、结构化输入、简报产物引用）并入 warnings，read_project_config 自动产出
    // prior_artifacts 按步骤顺序累计：简报引用上游产物 = 合法输入，不报（见 validate_step ②）
    let mut prior_artifacts: Vec<String> = Vec::new();
    for (index, step) in config.steps.iter().enumerate() {
        warnings.extend(validate_step(
            step,
            &config.resources,
            &prior_artifacts,
            index == 0,
        ));
        prior_artifacts.extend(step.expected_artifacts.iter().cloned());
    }
    (config, warnings)
}

// ===== 步骤资源绑定的轻量校验（纯函数，供 read 流程与后续 command 复用） =====

/// brief 里约定俗成的产物路径引用：引用了但 expectedArtifacts 没有对应项时提示
const BRIEF_ARTIFACT_REFS: [&str; 5] = [
    "papers/",
    "notes/",
    "references.bib",
    "outline.md",
    "manuscript/",
];

/// 校验单个步骤，返回中文提示文案（不做翻译层）：
/// ① 绑定值必须在 [[resources]] 的 path 里精确存在；空数组 = 不绑定，不触发；
/// ② inputs 中的路径必须由上游产物或项目资源覆盖；
/// ③ brief 引用了约定产物路径，但本步产物、上游、登记资源和已声明输入都查无对应项时提示。
pub(crate) fn validate_step(
    step: &StepDto,
    resources: &[ResourceDto],
    prior_artifacts: &[String],
    is_first_step: bool,
) -> Vec<String> {
    let mut warnings = Vec::new();
    fn glob_match(pattern: &str, value: &str) -> bool {
        let p: Vec<char> = pattern.chars().collect();
        let v: Vec<char> = value.chars().collect();
        let (mut pi, mut vi) = (0usize, 0usize);
        let (mut star, mut retry) = (None, None);
        while vi < v.len() {
            if pi < p.len() && p[pi] == v[vi] {
                pi += 1;
                vi += 1;
            } else if pi < p.len() && p[pi] == '*' {
                star = Some(pi);
                retry = Some(vi);
                pi += 1;
            } else if let (Some(star), Some(retry_at)) = (star, retry) {
                pi = star + 1;
                vi = retry_at + 1;
                retry = Some(vi);
            } else {
                return false;
            }
        }
        while pi < p.len() && p[pi] == '*' {
            pi += 1;
        }
        pi == p.len()
    }
    let path_match = |candidate: &str, pattern: &str| {
        let candidate = candidate.trim().replace('\\', "/");
        let pattern = pattern.trim().replace('\\', "/");
        if candidate.is_empty() || pattern.is_empty() {
            return false;
        }
        let pattern_is_dir = pattern.ends_with('/');
        let candidate = candidate.trim_end_matches('/');
        let pattern = pattern.trim_end_matches('/');
        glob_match(pattern, candidate)
            || (pattern_is_dir
                && (candidate == pattern || candidate.starts_with(&format!("{pattern}/"))))
    };
    for bound in &step.resources {
        if !resources.iter().any(|r| r.path == *bound) {
            warnings.push(format!("步骤「{}」绑定的资源不存在：{bound}", step.name));
        }
    }
    let covered_by_known = |input: &str| {
        prior_artifacts
            .iter()
            .any(|e| path_match(e, input) || path_match(input, e))
            || resources
                .iter()
                .any(|r| path_match(&r.path, input) || path_match(input, &r.path))
    };
    for input in &step.inputs {
        // 第一步的输入允许来自模板外部（上游项目、用户资源或尚未登记的主仓文件）。
        // 没有上游步骤时给出“输入不存在”只会制造不可行动的噪声；从第二步起再严格检查链路。
        if !is_first_step && !covered_by_known(input) {
            warnings.push(format!(
                "步骤「{}」声明的输入不存在上游产物或项目资源：{input}",
                step.name
            ));
        }
    }
    for group in &step.any_of_inputs {
        if !is_first_step && !group.iter().any(|input| covered_by_known(input)) {
            warnings.push(format!(
                "步骤「{}」的任一输入组未接到上游产物或项目资源：{}",
                step.name,
                group.join(" 或 ")
            ));
        }
    }
    for token in BRIEF_ARTIFACT_REFS {
        if !step.brief.contains(token) {
            continue;
        }
        let covered = |e: &String| path_match(e, token) || path_match(token, e);
        let own = step.expected_artifacts.iter().any(covered);
        let upstream = prior_artifacts.iter().any(covered);
        let resourced = resources.iter().any(|r| covered(&r.path));
        let declared = step
            .inputs
            .iter()
            .chain(step.optional_inputs.iter())
            .any(covered);
        if !(own || upstream || resourced || declared) {
            warnings.push(format!(
                "步骤「{}」的简报引用了「{token}」，但 expectedArtifacts 未包含对应产物",
                step.name
            ));
        }
    }
    warnings
}

pub(crate) const CONFIG_VERSION_MISSING: &str = "missing";
pub(crate) const CONFIG_VERSION_CONFLICT_PREFIX: &str = "CONFIG_VERSION_CONFLICT";

pub(crate) fn config_version_for_text(text: Option<&str>) -> String {
    match text {
        Some(raw) => {
            use sha2::{Digest, Sha256};
            format!("{:x}", Sha256::digest(raw.as_bytes()))
        }
        None => CONFIG_VERSION_MISSING.to_string(),
    }
}

pub(crate) fn read_config_at(project: &Path) -> ProjectConfigReadDto {
    let path = config_path(project);
    if !path.exists() {
        return ProjectConfigReadDto {
            config: ProjectConfigDto::default(),
            warnings: Vec::new(),
            version: CONFIG_VERSION_MISSING.to_string(),
        };
    }
    match fs::read_to_string(&path) {
        Ok(text) => {
            let version = config_version_for_text(Some(&text));
            let (config, warnings) = parse_config(&text);
            ProjectConfigReadDto { config, warnings, version }
        }
        Err(e) => ProjectConfigReadDto {
            config: ProjectConfigDto::default(),
            warnings: vec![format!("读取 project.toml 失败，已按空配置处理: {e}")],
            version: String::new(),
        },
    }
}

/// 验收写回/验收合并专用的保护路径读取（fail-closed）：`read_config_at` 的容错口径
/// 是「坏字段进 warnings、按空配置继续展示」，但写回主仓前不能按「没有保护」继续——
/// project.toml 存在却读不出/解析失败、或 protected_paths 键类型不对（含数组里混
/// 非字符串项）时，保护清单不可信，必须拒绝本次写回，由用户先修复档案卡。
pub(crate) fn protected_paths_at(project: &Path) -> Result<Vec<String>, String> {
    let path = config_path(project);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = fs::read_to_string(&path)
        .map_err(|e| format!("读取 project.toml 失败，无法确认保护路径，已拒绝本次写回: {e}"))?;
    let value: toml::Value = toml::from_str(&text)
        .map_err(|e| format!("project.toml 解析失败，无法确认保护路径，已拒绝本次写回: {e}"))?;
    match value.get("protected_paths") {
        None => Ok(Vec::new()),
        Some(toml::Value::Array(arr)) => {
            let mut raw = Vec::with_capacity(arr.len());
            for item in arr {
                match item.as_str() {
                    Some(s) => raw.push(s.to_string()),
                    None => {
                        return Err(
                            "protected_paths 含非字符串项，无法确认保护路径，已拒绝本次写回".into(),
                        )
                    }
                }
            }
            Ok(normalize_protected_paths(&raw))
        }
        Some(_) => Err("protected_paths 不是字符串数组，无法确认保护路径，已拒绝本次写回".into()),
    }
}

/// RX3a 对话步骤化：workspace_name → 步骤名映射（会话列表按步骤标注/搜索/分组用）。
/// 读不到配置返回空映射，与 read_project_config 的容错风格一致（宁缺勿阻断）。
pub(crate) fn step_names_at(project: &Path) -> std::collections::HashMap<String, String> {
    read_config_at(project)
        .config
        .steps
        .into_iter()
        .filter(|s| !s.workspace_name.is_empty())
        .map(|s| (s.workspace_name, s.name))
        .collect()
}

/// 档案卡里的步骤名，按流程顺序（侧栏按步骤分组时算「第几步」用；读不到配置为空）
pub(crate) fn step_order_at(project: &Path) -> Vec<String> {
    read_config_at(project).config.steps.into_iter().map(|s| s.name).collect()
}

/// 生成写入文本：以现有文件为底用 toml_edit 打补丁（同 global_config.rs 的 TOML 补丁风格），
/// 只全量替换 topic/artifact_dir/resources/steps 四个已知部分，其余未知键、注释、格式原样保留。
/// 现有文件无法解析时停止写入并报错，宁可让用户手工修复也不覆盖未知内容。
pub(crate) fn render_config(existing: Option<&str>, config: &ProjectConfigDto) -> Result<String, String> {
    use toml_edit::{value, ArrayOfTables, DocumentMut, Item, Table};
    let mut doc = existing
        .unwrap_or("")
        .parse::<DocumentMut>()
        .map_err(|e| format!("现有 project.toml 解析失败，已停止写入: {e}"))?;
    match config.topic.as_deref().map(str::trim) {
        Some(topic) if !topic.is_empty() => {
            doc["topic"] = value(topic);
        }
        // 空 topic 视为清除：移除已有行，不写空字符串
        _ => {
            doc.remove("topic");
        }
    }
    // 全局设定：同 topic 口径，空则清除
    let settings: Vec<&str> = config
        .settings
        .iter()
        .map(|x| x.trim())
        .filter(|x| !x.is_empty())
        .collect();
    if settings.is_empty() {
        doc.remove("settings");
    } else {
        let mut arr = toml_edit::Array::new();
        for x in &settings {
            arr.push(*x);
        }
        doc["settings"] = value(arr);
    }
    if config.rules_owned {
        doc["rules_owned"] = value(true);
    } else {
        doc.remove("rules_owned");
    }
    let protected_paths = normalize_protected_paths(&config.protected_paths);
    if protected_paths.is_empty() {
        doc.remove("protected_paths");
    } else {
        let mut arr = toml_edit::Array::new();
        for path in &protected_paths {
            arr.push(path.as_str());
        }
        doc["protected_paths"] = value(arr);
    }
    // skills 空 = 不写行（同 protected_paths 口径）
    if config.skills.is_empty() {
        doc.remove("skills");
    } else {
        let mut arr = toml_edit::Array::new();
        for skill in &config.skills {
            arr.push(skill.as_str());
        }
        doc["skills"] = value(arr);
    }
    // 对话注入：auto 是缺省不写行（同 pipeline_opt_out 口径）；
    // 模板非空就写、不随 mode 清（切到 off/auto 保留草稿，切回来不丢）
    match config
        .session_injection_mode
        .as_deref()
        .map(str::trim)
        .filter(|mode| SESSION_INJECTION_MODES.contains(mode) && *mode != "auto")
    {
        Some(mode) => {
            doc["session_injection_mode"] = value(mode);
        }
        None => {
            doc.remove("session_injection_mode");
        }
    }
    match config
        .session_injection_template
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        Some(text) => {
            doc["session_injection_template"] = value(text);
        }
        None => {
            doc.remove("session_injection_template");
        }
    }
    let artifact_dir = if config.artifact_dir.trim().is_empty() {
        DEFAULT_ARTIFACT_DIR
    } else {
        config.artifact_dir.trim()
    };
    doc["artifact_dir"] = value(artifact_dir);
    // false 是缺省：清回 false 时移除该行，保持档案卡简洁（同 topic 清除口径）
    if config.pipeline_opt_out {
        doc["pipeline_opt_out"] = value(true);
    } else {
        doc.remove("pipeline_opt_out");
    }
    let work_mode = normalize_work_mode(&config.work_mode);
    if work_mode != "research" {
        doc["work_mode"] = value(work_mode);
    } else {
        doc.remove("work_mode");
    }
    if config.lit_source != "search" {
        doc["lit_source"] = value(config.lit_source.as_str());
    } else {
        doc.remove("lit_source");
    }
    match config.submission_mode.as_deref() {
        Some(mode) if SUBMISSION_MODES.contains(&mode) => {
            doc["submission_mode"] = value(mode);
        }
        _ => {
            doc.remove("submission_mode");
        }
    }
    match config.submission_round {
        Some(round) if round >= 1 => {
            doc["submission_round"] = value(round as i64);
        }
        _ => {
            doc.remove("submission_round");
        }
    }
    // 全空 = 不筛选，清掉已有段。漏写这一段时，保存筛选会在下一次整卡重写里消失，
    // 弹层再打开是空的，列表也不会变。
    match config.lit_watch_filter.as_ref().filter(|f| !f.is_inert()) {
        Some(filter) => {
            let mut t = Table::new();
            if let Some(min_if) = filter.min_if {
                t["minIf"] = value(min_if);
            }
            if let Some(max_q) = filter.max_cas_quartile {
                t["maxCasQuartile"] = value(max_q as i64);
            }
            if filter.top_only {
                t["topOnly"] = value(true);
            }
            doc["litWatchFilter"] = Item::Table(t);
        }
        None => {
            doc.remove("litWatchFilter");
        }
    }
    if config.resources.is_empty() {
        doc.remove("resources");
    } else {
        let mut arr = ArrayOfTables::new();
        for r in &config.resources {
            let mut t = Table::new();
            t["name"] = value(&r.name);
            t["path"] = value(&r.path);
            t["type"] = value(normalize_resource_type(&r.kind));
            if r.readonly {
                t["readonly"] = value(true);
            }
            if !r.note.is_empty() {
                t["note"] = value(&r.note);
            }
            arr.push(t);
        }
        doc["resources"] = Item::ArrayOfTables(arr);
    }
    if config.steps.is_empty() {
        doc.remove("steps");
    } else {
        let mut arr = ArrayOfTables::new();
        for s in &config.steps {
            let mut t = Table::new();
            t["name"] = value(&s.name);
            if !s.workspace_name.is_empty() {
                t["workspace_name"] = value(&s.workspace_name);
            }
            if !s.brief.is_empty() {
                t["brief"] = value(&s.brief);
            }
            if !s.expected_artifacts.is_empty() {
                let mut artifacts = toml_edit::Array::new();
                for a in &s.expected_artifacts {
                    artifacts.push(a.as_str());
                }
                t["expected_artifacts"] = value(artifacts);
            }
            if !s.acceptance_criteria.is_empty() {
                let mut criteria = toml_edit::Array::new();
                for criterion in &s.acceptance_criteria {
                    criteria.push(criterion.as_str());
                }
                t["acceptance_criteria"] = value(criteria);
            }
            if s.decision_mode != "auto_continue" {
                t["decision_mode"] = value(&s.decision_mode);
            }
            if !s.inputs.is_empty() {
                let mut inputs = toml_edit::Array::new();
                for input in &s.inputs {
                    inputs.push(input.as_str());
                }
                t["inputs"] = value(inputs);
            }
            if !s.optional_inputs.is_empty() {
                let mut inputs = toml_edit::Array::new();
                for input in &s.optional_inputs {
                    inputs.push(input.as_str());
                }
                t["optional_inputs"] = value(inputs);
            }
            if !s.any_of_inputs.is_empty() {
                let mut groups = toml_edit::Array::new();
                for group in &s.any_of_inputs {
                    let mut values = toml_edit::Array::new();
                    for input in group {
                        values.push(input.as_str());
                    }
                    groups.push(values);
                }
                t["any_of_inputs"] = value(groups);
            }
            if !s.skills.is_empty() {
                let mut skills = toml_edit::Array::new();
                for k in &s.skills {
                    skills.push(k.as_str());
                }
                t["skills"] = value(skills);
            }
            if !s.required_skills.is_empty() || !s.skills.is_empty() {
                let mut required = toml_edit::Array::new();
                for skill in &s.required_skills {
                    required.push(skill.as_str());
                }
                t["required_skills"] = value(required);
            }
            // 空数组省略不写：空 = 不绑定 = 全部资源，与省略同语义，档案卡更简洁
            if !s.resources.is_empty() {
                let mut resources = toml_edit::Array::new();
                for r in &s.resources {
                    resources.push(r.as_str());
                }
                t["resources"] = value(resources);
            }
            if !s.run.is_empty() {
                let mut run = Table::new();
                for r in &s.run {
                    let mut entry = Table::new();
                    entry["command"] = value(&r.command);
                    if r.is_default {
                        entry["default"] = value(true);
                    }
                    if let Some(win) = r.command_windows.as_deref().filter(|c| !c.trim().is_empty()) {
                        entry["command_windows"] = value(win);
                    }
                    run[&r.name] = Item::Table(entry);
                }
                t["run"] = Item::Table(run);
            }
            // 人工事项：空数组省略不写；timing 为默认 during 时省略该键，档案卡更简洁
            if !s.human_tasks.is_empty() {
                let mut hts = ArrayOfTables::new();
                for h in &s.human_tasks {
                    let mut ht = Table::new();
                    ht["title"] = value(&h.title);
                    if !h.guidance.is_empty() {
                        ht["guidance"] = value(&h.guidance);
                    }
                    if !h.target.is_empty() {
                        ht["target"] = value(&h.target);
                    }
                    if h.timing != "during" {
                        ht["timing"] = value(&h.timing);
                    }
                    // 默认值（必办）省略不写，同 timing 口径
                    if h.optional {
                        ht["optional"] = value(true);
                    }
                    if h.completion != "exists" && !h.completion.is_empty() {
                        ht["completion"] = value(h.completion.as_str());
                    }
                    if let Some(expected) = h.expected_count {
                        ht["expected_count"] = value(expected as i64);
                    }
                    if !h.manifest_path.trim().is_empty() {
                        ht["manifest_path"] = value(h.manifest_path.trim());
                    }
                    hts.push(ht);
                }
                t["human_tasks"] = Item::ArrayOfTables(hts);
            }
            // 讨论种子：空数组省略不写（同 skills 口径）
            if !s.discussion_seeds.is_empty() {
                let mut seeds = toml_edit::Array::new();
                for d in &s.discussion_seeds {
                    seeds.push(d.as_str());
                }
                t["discussion_seeds"] = value(seeds);
            }
            // 决策项：空数组省略；options 可为空，表示必须手写依据而非选择推荐值。
            if !s.decisions.is_empty() {
                let mut ds = ArrayOfTables::new();
                for d in &s.decisions {
                    let mut dt = Table::new();
                    dt["q"] = value(&d.q);
                    let mut opts = toml_edit::Array::new();
                    for o in &d.options {
                        opts.push(o.as_str());
                    }
                    dt["options"] = value(opts);
                    ds.push(dt);
                }
                t["decisions"] = Item::ArrayOfTables(ds);
            }
            // 缺省 false 时不写这一行（同 pipeline_opt_out 的清除口径，档案卡保持简洁）
            if s.asks_lit_source {
                t["asks_lit_source"] = value(true);
            }
            if s.seed_complete {
                t["seed_complete"] = value(true);
            }
            if s.role != "ai" && !s.role.is_empty() {
                t["role"] = value(s.role.as_str());
            }
            if !s.pack.trim().is_empty() {
                t["pack"] = value(s.pack.trim());
            }
            if !s.params.is_empty() {
                let mut ps = ArrayOfTables::new();
                for p in &s.params {
                    let mut pt = Table::new();
                    pt["key"] = value(&p.key);
                    pt["label"] = value(&p.label);
                    pt["value"] = value(&p.value);
                    if !p.help.is_empty() {
                        pt["help"] = value(&p.help);
                    }
                    if !p.kind.is_empty() {
                        pt["kind"] = value(&p.kind);
                    }
                    if !p.options.is_empty() {
                        let mut opts = toml_edit::Array::new();
                        for o in &p.options {
                            opts.push(o.as_str());
                        }
                        pt["options"] = value(opts);
                    }
                    ps.push(pt);
                }
                t["params"] = Item::ArrayOfTables(ps);
            }
            if !s.checks.is_empty() {
                let mut cs = ArrayOfTables::new();
                for c in &s.checks {
                    let mut ct = Table::new();
                    ct["name"] = value(&c.name);
                    ct["skill"] = value(&c.skill);
                    ct["script"] = value(&c.script);
                    if !c.description.is_empty() {
                        ct["description"] = value(&c.description);
                    }
                    cs.push(ct);
                }
                t["checks"] = Item::ArrayOfTables(cs);
            }
            if let Some(f) = &s.fan_out {
                let mut ft = Table::new();
                ft["items"] = value(&f.items);
                if !f.filter.is_empty() {
                    ft["filter"] = value(&f.filter);
                }
                ft["key"] = value(&f.key);
                if !f.label.is_empty() {
                    ft["label"] = value(&f.label);
                }
                ft["per"] = value(i64::from(f.per));
                ft["max"] = value(i64::from(f.max));
                if !f.own.is_empty() {
                    ft["own"] = value(&f.own);
                }
                if !f.merge.is_empty() {
                    ft["merge"] = value(&f.merge);
                }
                t["fan_out"] = Item::Table(ft);
            }
            arr.push(t);
        }
        doc["steps"] = Item::ArrayOfTables(arr);
    }
    Ok(with_project_toml_header(doc.to_string()))
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AcceptedGoalStatusDto {
    pub name: String,
    pub outputs: Vec<String>,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectStatusDto {
    pub accepted: Vec<AcceptedGoalStatusDto>,
}

fn project_status_path(root: &Path) -> PathBuf {
    root.join(".ccode").join("project-status.json")
}

pub(crate) fn read_project_status_at(root: &Path) -> ProjectStatusDto {
    let path = project_status_path(root);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(_) => return ProjectStatusDto::default(),
    };
    serde_json::from_str(&text).unwrap_or_default()
}

pub(crate) fn record_accepted_goal_at(
    root: &Path,
    name: &str,
    outputs: &[String],
    note: &str,
) -> Result<(), String> {
    let mut status = read_project_status_at(root);
    let name = name.trim();
    if name.is_empty() {
        return Ok(());
    }
    status.accepted.retain(|item| item.name != name);
    status.accepted.insert(
        0,
        AcceptedGoalStatusDto {
            name: name.to_string(),
            outputs: outputs
                .iter()
                .map(|item| item.trim().to_string())
                .filter(|item| !item.is_empty() && item != ".")
                .collect(),
            note: note.trim().to_string(),
        },
    );
    status.accepted.truncate(20);
    let dir = root.join(".ccode");
    fs::create_dir_all(&dir).map_err(|e| format!("创建 .ccode 目录失败: {e}"))?;
    let text = serde_json::to_string_pretty(&status).map_err(|e| e.to_string())?;
    crate::profiles::atomic_write(&project_status_path(root), &text)
}

/// 长期接受账本（`.ccode/acceptance-log.jsonl`，append-only JSONL）：
/// project-status.json 是按目标名替换、最多 20 条的「最近摘要」，会轮换、曾被目标删除连带清掉；
/// 账本回答「这份文件是哪次验收写进来的」——目标删除、摘要轮换都不动它。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ContentFingerprint {
    pub path: String,
    pub size: u64,
    #[serde(default)]
    pub sha256: Option<String>,
}

fn default_kind_goal_adopt() -> String {
    "goal_adopt".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AcceptanceLogEntry {
    pub goal_id: String,
    pub goal_name: String,
    pub run_id: String,
    pub paths: Vec<String>,
    pub note: String,
    /// true = 采纳的是冻结快照（review-freeze），false = 旧路径目录现读。
    pub frozen: bool,
    pub decided_at: String,
    #[serde(default = "default_kind_goal_adopt")]
    pub kind: String,
    #[serde(default)]
    pub version_id: String,
    #[serde(default)]
    pub reviewed_sha: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub scene_ref: Option<String>,
    #[serde(default)]
    pub content_fingerprints: Vec<ContentFingerprint>,
}

impl Default for AcceptanceLogEntry {
    fn default() -> Self {
        Self {
            goal_id: String::new(),
            goal_name: String::new(),
            run_id: String::new(),
            paths: Vec::new(),
            note: String::new(),
            frozen: false,
            decided_at: String::new(),
            kind: default_kind_goal_adopt(),
            version_id: String::new(),
            reviewed_sha: None,
            project_id: None,
            scene_ref: None,
            content_fingerprints: Vec::new(),
        }
    }
}

pub(crate) fn acceptance_log_path(root: &Path) -> PathBuf {
    root.join(".ccode").join("acceptance-log.jsonl")
}

// ===== 项目长期知识（memory.md，审计 §8 Memory Proposal 的最小闭环） =====
// 只进人确认过的内容：验收时人勾选「沉淀」才把意见写进来；Agent 自称的结论不进。
// 上下文包注入这份文件 = 已确认知识；未确认的讨论留在会话里。

pub(crate) fn memory_path(root: &Path) -> PathBuf {
    root.join(".ccode").join("memory.md")
}

/// 台账 marker 段名（gitignore_text 里的积累台账段用；模板钉住测试断言它存在）。
/// 2026-10-13 迁移命令按「未发布无用即删」拍板移除——存量项目当日已手工迁移完。
#[cfg(test)]
pub(crate) const GITIGNORE_LEDGER_MARKER: &str = "# Mesa 雷达与积累台账";

/// gitignore 模板里的台账忽略路径清单（模板钉住测试逐条断言，二者必须同步改）。
#[cfg(test)]
pub(crate) const LEDGER_IGNORE_PATHS: [&str; 14] = [
    "/papers/reading-list.md",
    "/notes/inbox.md",
    "/papers/watch-seen.md",
    "/papers/watch-followup.md",
    "/.ccode/watch-explains.json",
    "/.ccode/pending-registrations.json",
    "/.ccode/acceptance-log.jsonl",
    "/.ccode/acceptance-log.lock",
    "/.ccode/watch/",
    "/.ccode/record.jsonl",
    "/.ccode/record.lock",
    "/.ccode/ai-usage.md",
    "/.ccode/checks/",
    "/.ccode/record/",
];

#[cfg(test)]
pub(crate) fn read_memory_at(root: &Path) -> String {
    crate::project_memory::read_raw(root).unwrap()
}

pub(crate) fn append_project_memory_at(
    root: &Path,
    goal_name: &str,
    text: &str,
    run_id: Option<&str>,
) -> Result<(), String> {
    crate::project_memory::append_confirmed(root, goal_name, text, run_id)
}

/// 开对话附带的「项目长期知识」；研究档案另走 research_profile_context，在项目说明里单独成段
/// （放在「不要与之矛盾」的项目知识段下会把偏好说成事实）
#[tauri::command]
pub async fn read_project_memory(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(crate::sessions::expand_tilde(&path));
        crate::project_memory::context_at(&root)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_acceptance_log(path: String) -> Result<Vec<AcceptanceLogEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || read_acceptance_log_sync(path))
        .await
        .map_err(|e| e.to_string())?
}
fn read_acceptance_log_sync(path: String) -> Result<Vec<AcceptanceLogEntry>, String> {
    let root = PathBuf::from(crate::sessions::expand_tilde(&path));
    Ok(read_acceptance_log_at(&root))
}

pub(crate) fn read_acceptance_log_at(root: &Path) -> Vec<AcceptanceLogEntry> {
    let Ok(text) = fs::read_to_string(acceptance_log_path(root)) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (index, line) in text.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        match serde_json::from_str::<AcceptanceLogEntry>(line) {
            Ok(entry) => out.push(entry),
            Err(error) => {
                crate::logbuf::record(
                    "warn",
                    "projects",
                    &format!("验收账本第 {} 行无法解析，已跳过：{error}", index + 1),
                );
            }
        }
    }
    out
}

fn fact_already_recorded(existed: &[AcceptanceLogEntry], entry: &AcceptanceLogEntry) -> bool {
    let kind = if entry.kind.is_empty() {
        "goal_adopt"
    } else {
        entry.kind.as_str()
    };
    existed.iter().any(|item| {
        let item_kind = if item.kind.is_empty() {
            "goal_adopt"
        } else {
            item.kind.as_str()
        };
        match kind {
            "watch_adopt" => item_kind == "watch_adopt" && item.run_id == entry.run_id,
            "pipeline_merge" | "coding_merge" => {
                item_kind == kind
                    && item.version_id == entry.version_id
                    && !entry.version_id.is_empty()
            }
            _ => {
                let mut old_paths = item.paths.clone();
                let mut new_paths = entry.paths.clone();
                old_paths.sort();
                new_paths.sort();
                item_kind == kind
                    && item.run_id == entry.run_id
                    && item.goal_id == entry.goal_id
                    && item.version_id == entry.version_id
                    && old_paths == new_paths
                    && item.note == entry.note
            }
        }
    })
}

/// 追加一条接受记录；去重键按 kind 分化（见 review_contract）。
/// 调用方应经 `review_contract::commit_fact` 持项目锁。
pub(crate) fn append_acceptance_log_at(
    root: &Path,
    entry: &AcceptanceLogEntry,
) -> Result<(), String> {
    let existed = read_acceptance_log_at(root);
    if fact_already_recorded(&existed, entry) {
        return Ok(());
    }
    // 上次进程可能在 JSONL 一行写到一半时退出：通用追加会保留原字节并另起一行
    let line = serde_json::to_string(entry).map_err(|e| e.to_string())?;
    crate::research_record::append_jsonl_line(&acceptance_log_path(root), &line)
        .map_err(|e| format!("写入接受记录失败：{e}"))?;
    crate::local_stats::record_accept();
    Ok(())
}

#[tauri::command]
pub async fn read_project_status(path: String) -> Result<ProjectStatusDto, String> {
    tauri::async_runtime::spawn_blocking(move || read_project_status_sync(path))
        .await
        .map_err(|e| e.to_string())?
}
fn read_project_status_sync(path: String) -> Result<ProjectStatusDto, String> {
    let root = PathBuf::from(crate::sessions::expand_tilde(&path));
    // 项目打开时回放流程期间暂缓的 PDF 资源登记（幂等 best-effort）
    crate::lit_watch::replay_pending_registrations(&root);
    Ok(read_project_status_at(&root))
}

pub(crate) fn write_config_at(project: &Path, config: &ProjectConfigDto) -> Result<(), String> {
    write_config_at_checked(project, config, None).map(|_| ())
}

/// 持锁写回 `.ccode/project.toml` 并做可选 CAS 版本比对：须在 `ensure_project_id_at` 之前校验磁盘版本，
/// 防止新建卡片写 id 造成假冲突；冲突时直接拒写且原文件一字节不动，返回最新版本号供前端更新。
pub(crate) fn write_config_at_checked(
    project: &Path,
    config: &ProjectConfigDto,
    expected_version: Option<&str>,
) -> Result<String, String> {
    let path = config_path(project);
    if let Some(expected) = expected_version.map(str::trim).filter(|s| !s.is_empty()) {
        let cur_text = if path.exists() {
            Some(
                fs::read_to_string(&path)
                    .map_err(|e| format!("读取现有 project.toml 失败，已停止写入: {e}"))?,
            )
        } else {
            None
        };
        let actual = config_version_for_text(cur_text.as_deref());
        if actual != expected {
            return Err(format!(
                "{CONFIG_VERSION_CONFLICT_PREFIX}: 项目配置已被其他操作更新，请刷新后重试"
            ));
        }
    }
    // 配置写入是档案卡的写时刻：项目目录真实存在时先保证稳定 id（新建卡片不能没有身份）；
    // 目录不存在的是纯拼装调用方（模板渲染/测试），跳过分配。render_config 基于现有文档
    // 增量编辑，id 行在后续改写中天然保留
    if project.is_dir() {
        ensure_project_id_at(project)?;
    }
    let existing = if path.exists() {
        Some(
            fs::read_to_string(&path)
                .map_err(|e| format!("读取现有 project.toml 失败，已停止写入: {e}"))?,
        )
    } else {
        None
    };
    let text = render_config(existing.as_deref(), config)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 .ccode 目录失败: {e}"))?;
    }
    crate::profiles::atomic_write(&path, &text)?;
    Ok(config_version_for_text(Some(&text)))
}

/// 改 project.toml 里档案卡 DTO 管不到的段（如 `[group.delegation]` / `[group.reviewer]`）的唯一入口：
/// 持 project_config_lock、toml_edit 增量改（保留注释与排版）、原子写回。
/// 调用方不得已持 project_config_lock（进程内锁不可重入）
pub(crate) fn edit_project_toml_at(
    root: &Path,
    edit: impl FnOnce(&mut toml_edit::DocumentMut),
) -> Result<(), String> {
    let _guard = project_config_lock(root)?;
    let path = config_path(root);
    let existing = if path.exists() {
        fs::read_to_string(&path)
            .map_err(|e| format!("读取现有 project.toml 失败，已停止写入: {e}"))?
    } else {
        String::new()
    };
    let mut doc = existing
        .parse::<toml_edit::DocumentMut>()
        .map_err(|e| format!("现有 project.toml 解析失败，已停止写入: {e}"))?;
    edit(&mut doc);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 .ccode 目录失败: {e}"))?;
    }
    crate::profiles::atomic_write(&path, &doc.to_string())
}

// ===== 任务书草稿（v3.72：讨论直接服务于 TASK.md，砍掉「提炼→定稿→钉卡→拼装」中间层） =====
// 每个步骤一份草稿 .ccode/drafts/<workspace_name>.md（项目根，随 .ccode 进 git——草稿是源、
// 工作区 TASK.md 是开工那一刻的产物）；聊想法 = agent 只允许改这一个文件；开工弹层预览
// 草稿优先于模板拼装；评审沉淀从「钉卡」改为追加进下一步草稿。

/// 草稿相对路径（单一出处）：文件名取 workspace_name，空则回落步骤名。
/// **两个分支都必须清洗**——原注释写「workspace_name 已 sanitize」但写入链路
/// （write_project_config → render_config）全程原样落 TOML，从未清洗过，
/// 而它来自 PipelineEditor 的裸输入框。含 `: ? * |` 时在 Windows 上落盘直接
/// os error 123，「聊想法 / 评审沉淀 / 融合进任务书」在该步骤永久不可用；
/// `../../evil` 更会写到项目根之外（这一条 macOS 同样中招）。
pub(crate) fn draft_rel_path(step_name: &str, workspace_name: &str) -> String {
    let raw = if !workspace_name.trim().is_empty() {
        workspace_name
    } else {
        step_name
    };
    // 沿用既有口径：只留字母数字（含中文）与 - _，其余（含空格）换成 -。
    // 草稿路径会被写进给 agent 的 prompt，不留空格省得两边都要加引号。
    let narrowed: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    // 再过一道通用落盘校验兜底（保留设备名、尾部点/空格）；全非法时回落固定名，
    // 不让整条草稿链路因为一个名字失败
    let base = crate::paths::sanitize_fs_name(&narrowed).unwrap_or_else(|_| "draft".to_string());
    format!(".ccode/drafts/{base}.md")
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDraftDto {
    /// 相对项目根路径（正斜杠）
    pub rel_path: String,
    /// 草稿全文；不存在为 null
    pub text: Option<String>,
    /// 完整 UTF-8 内容的 SHA-256；文件不存在为 null，保存必须带回同一版本
    pub revision: Option<String>,
}

fn draft_revision(text: Option<&str>) -> Option<String> {
    text.map(|t| format!("{:x}", Sha256::digest(t.as_bytes())))
}

/// 读步骤任务书草稿（list 口径无门槛：非项目/无草稿返回 text=null）
#[tauri::command]
pub async fn read_task_draft(
    project_root: String,
    step_name: String,
) -> Result<TaskDraftDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = fs::canonicalize(crate::sessions::expand_tilde(&project_root))
            .map_err(|e| format!("项目目录无效: {e}"))?;
        let cfg = read_config_at(&root).config;
        let step = cfg
            .steps
            .iter()
            .find(|s| s.name == step_name)
            .ok_or_else(|| format!("步骤不存在: {step_name}"))?;
        let rel = draft_rel_path(&step.name, &step.workspace_name);
        let text = fs::read_to_string(root.join(&rel)).ok();
        let revision = draft_revision(text.as_deref());
        Ok(TaskDraftDto {
            rel_path: rel,
            text,
            revision,
        })
    })
    .await
    .map_err(|e| format!("读取任务书草稿失败: {e}"))?
}

/// 评审沉淀追加进下一步草稿（读-改-原子写；不存在则以标题头新建）
#[tauri::command]
pub async fn append_step_draft(
    project_root: String,
    step_name: String,
    heading: String,
    content: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root =
            ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(&project_root)))?;
        // 草稿读-改-写与任务书保存串行，防两路追加互相覆盖
        let _guard = project_config_lock(&root)?;
        append_step_draft_at(&root, &step_name, &heading, &content)
    })
    .await
    .map_err(|e| format!("写入任务书草稿失败: {e}"))?
}

/// 追加实现（root 需已过项目门槛校验；测试直接调这里）。返回草稿相对路径
pub(crate) fn append_step_draft_at(
    root: &Path,
    step_name: &str,
    heading: &str,
    content: &str,
) -> Result<String, String> {
    let cfg = read_config_at(root).config;
    let step = cfg
        .steps
        .iter()
        .find(|s| s.name == step_name)
        .ok_or_else(|| format!("步骤不存在: {step_name}"))?;
    let rel = draft_rel_path(&step.name, &step.workspace_name);
    let path = root.join(&rel);
    let existing = fs::read_to_string(&path).unwrap_or_default();
    let body = if existing.trim().is_empty() {
        format!("# 任务书草稿：{}\n", step.name)
    } else {
        existing.trim_end().to_string()
    };
    let next = format!(
        "{body}\n\n## {}（{}）\n{}\n",
        heading.trim(),
        crate::sessions::now_iso(),
        content.trim()
    );
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建草稿目录失败: {e}"))?;
    }
    crate::profiles::atomic_write(&path, &next)?;
    Ok(rel)
}

// ===== 任务卡（project.toml 的 [[tasks]] 段） =====
// 卡片 = 对话/会话的归档夹：只增删改名，无独立状态机，不碰工作区/评审流程。
// tasks 段与 resources/steps 相互独立：
// write_project_config 的 toml_edit 补丁不触碰 tasks（未知段原样保留），
// 任务卡写回同样只替换 tasks 段，档案卡其余内容原样保留。

use crate::models::TaskCardDto;

#[derive(Debug, Deserialize)]
struct TomlTask {
    id: String,
    name: String,
    #[serde(default)]
    step: Option<String>,
    #[serde(default)]
    workspace: Option<String>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    created_at: String,
    // 旧版残留的 briefs = [...] 由 serde 默认忽略，下次写回自然丢弃
}

/// 卡片种类推断：只认显式 "idea"/"draft"；缺省/未知值按 step 推断
/// （step 非空 → draft，否则 idea——正好等于引入 kind 前的两种行为，免迁移脚本）
fn infer_task_kind(kind: Option<String>, step: &Option<String>) -> String {
    match kind.as_deref().map(str::trim) {
        Some("idea") => "idea",
        Some("draft") => "draft",
        _ => {
            if step.is_some() {
                "draft"
            } else {
                "idea"
            }
        }
    }
    .to_string()
}

/// 防御式解析：整份坏掉或单条坏字段都不阻断，坏条目跳过（风格同 parse_config）
fn parse_task_cards(text: &str) -> Vec<TaskCardDto> {
    let Ok(value) = toml::from_str::<toml::Value>(text) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    if let Some(arr) = value.get("tasks").and_then(|v| v.as_array()) {
        for item in arr {
            let Ok(t) = item.clone().try_into::<TomlTask>() else {
                continue;
            };
            let id = t.id.trim().to_string();
            let name = t.name.trim().to_string();
            if id.is_empty() || name.is_empty() {
                continue;
            }
            let clean =
                |v: Option<String>| v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
            let step = clean(t.step);
            let kind = infer_task_kind(t.kind, &step);
            out.push(TaskCardDto {
                id,
                name,
                step,
                workspace: clean(t.workspace),
                kind,
                created_at: t.created_at,
            });
        }
    }
    out
}

/// 读项目根下的任务卡清单；无档案卡/无 tasks 段返回空表
pub(crate) fn task_cards_at(root: &Path) -> Vec<TaskCardDto> {
    let Ok(text) = fs::read_to_string(config_path(root)) else {
        return Vec::new();
    };
    parse_task_cards(&text)
}

/// 会话列表回填用：task_id → 卡片名（sessions.rs 按项目根缓存一次）
pub(crate) fn task_names_at(root: &Path) -> std::collections::HashMap<String, String> {
    task_cards_at(root)
        .into_iter()
        .map(|t| (t.id, t.name))
        .collect()
}

/// 写回 tasks 段：以现有文件为底用 toml_edit 打补丁（同 render_config），
/// 只全量替换 tasks，其余键、注释、格式原样保留；现有文件无法解析时停止写入。
fn render_tasks(existing: Option<&str>, tasks: &[TaskCardDto]) -> Result<String, String> {
    use toml_edit::{value, ArrayOfTables, DocumentMut, Item, Table};
    let mut doc = existing
        .unwrap_or("")
        .parse::<DocumentMut>()
        .map_err(|e| format!("现有 project.toml 解析失败，已停止写入: {e}"))?;
    if tasks.is_empty() {
        doc.remove("tasks");
    } else {
        let mut arr = ArrayOfTables::new();
        for t in tasks {
            let mut tab = Table::new();
            tab["id"] = value(&t.id);
            tab["name"] = value(&t.name);
            if let Some(step) = &t.step {
                tab["step"] = value(step);
            }
            if let Some(ws) = &t.workspace {
                tab["workspace"] = value(ws);
            }
            // kind 恒写回（含旧卡推断值——读时现算，写回固化，免迁移脚本）
            tab["kind"] = value(&t.kind);
            tab["created_at"] = value(&t.created_at);
            arr.push(tab);
        }
        doc["tasks"] = Item::ArrayOfTables(arr);
    }
    Ok(with_project_toml_header(doc.to_string()))
}

fn write_tasks_at(root: &Path, tasks: &[TaskCardDto]) -> Result<(), String> {
    let path = config_path(root);
    let existing = if path.exists() {
        Some(
            fs::read_to_string(&path)
                .map_err(|e| format!("读取现有 project.toml 失败，已停止写入: {e}"))?,
        )
    } else {
        None
    };
    let text = render_tasks(existing.as_deref(), tasks)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 .ccode 目录失败: {e}"))?;
    }
    crate::profiles::atomic_write(&path, &text)
}

/// 任务卡写入门槛：已注册项目或含 .ccode/project.toml（沿用项目删除的判定口径）。
/// 返回 canonical 项目根。list 不需要门槛（无档案卡读为空表），写操作一律先过这里。
pub(crate) fn ensure_task_project_root(project_root: &Path) -> Result<PathBuf, String> {
    // 剥 verbatim：Windows canonicalize 带 `\\?\`，与 strip 过的项目根 / 前端路径
    // 按分量永不相等，reader/lit_watch/citation 的前缀判定会误报「不在项目内」。
    // macOS/Linux 上 strip_verbatim 是恒等变换。
    let root =
        crate::paths::canonicalize_plain(project_root).map_err(|e| format!("项目目录无效: {e}"))?;
    if !root.is_dir() {
        return Err("项目路径不是目录".into());
    }
    let conn = db()?;
    if !is_registered_at(&conn, &root) && !config_path(&root).exists() {
        return Err("该目录不是 Mesa 项目（未注册且无 .ccode/project.toml）".into());
    }
    Ok(root)
}

/// 卡片 id：t-<8 位随机十六进制>（项目内唯一由 uuid 随机性保证，重名拒绝按 name 判定）
fn new_task_id() -> String {
    let hex = uuid::Uuid::new_v4().simple().to_string();
    format!("t-{}", hex.chars().take(8).collect::<String>())
}

pub(crate) fn create_task_card_at(
    root: &Path,
    name: &str,
    step: Option<&str>,
    kind: Option<&str>,
) -> Result<TaskCardDto, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("卡片名不能为空".into());
    }
    let _guard = project_config_lock(root)?;
    let mut tasks = task_cards_at(root);
    if tasks.iter().any(|t| t.name == name) {
        return Err(format!("已存在同名卡片「{name}」"));
    }
    let step = step.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let card = TaskCardDto {
        id: new_task_id(),
        name: name.to_string(),
        // kind 缺省 = 推断规则（step 非空 → draft，否则 idea），与旧卡解析口径一致
        kind: infer_task_kind(kind.map(str::to_string), &step),
        step,
        workspace: None,
        created_at: crate::sessions::now_iso(),
    };
    tasks.push(card.clone());
    write_tasks_at(root, &tasks)?;
    Ok(card)
}

fn rename_task_card_at(root: &Path, task_id: &str, new_name: &str) -> Result<(), String> {
    let new_name = new_name.trim();
    if new_name.is_empty() {
        return Err("卡片名不能为空".into());
    }
    let _guard = project_config_lock(root)?;
    let mut tasks = task_cards_at(root);
    if tasks.iter().any(|t| t.id != task_id && t.name == new_name) {
        return Err(format!("已存在同名卡片「{new_name}」"));
    }
    let Some(task) = tasks.iter_mut().find(|t| t.id == task_id) else {
        return Err("卡片不存在（可能已被删除）".into());
    };
    task.name = new_name.to_string();
    write_tasks_at(root, &tasks)
}

fn delete_task_card_at(root: &Path, task_id: &str) -> Result<(), String> {
    let _guard = project_config_lock(root)?;
    let mut tasks = task_cards_at(root);
    let before = tasks.len();
    tasks.retain(|t| t.id != task_id);
    if tasks.len() == before {
        return Err("卡片不存在（可能已被删除）".into());
    }
    write_tasks_at(root, &tasks)
}

// ===== 资源自动发现（只读 stat，不读文件内容） =====

fn classify_extension(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        "pdf" => Some("paper"),
        "csv" | "tsv" | "parquet" | "xlsx" | "sav" | "dta" => Some("dataset"),
        "bib" | "ris" | "enw" => Some("reference"),
        _ => None,
    }
}

/// 路径规范化比较键：统一正斜杠、去 ./ 前缀与尾部斜杠（三平台路径混写都能对上）
fn norm_path_key(p: &str) -> String {
    p.replace('\\', "/")
        .trim_start_matches("./")
        .trim_end_matches('/')
        .to_string()
}

fn walk_discover(
    dir: &Path,
    root: &Path,
    depth: usize,
    artifact_dir: &str,
    registered: &[String],
    out: &mut Vec<DiscoveredResourceDto>,
) {
    const MAX_DEPTH: usize = 3;
    let Ok(entries) = fs::read_dir(dir) else {
        return; // 无权限等子目录跳过，不阻断整体扫描
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        // file_type 不跟随符号链接：链接环不会导致无限递归，链接指向的目录也不会下钻
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            if depth >= MAX_DEPTH
                || name.starts_with('.')
                || name == "node_modules"
                || name == "target"
                || name == artifact_dir
            {
                continue;
            }
            walk_discover(
                &entry.path(),
                root,
                depth + 1,
                artifact_dir,
                registered,
                out,
            );
        } else {
            let ext = entry
                .path()
                .extension()
                .map(|e| e.to_string_lossy().into_owned())
                .unwrap_or_default();
            let Some(kind) = classify_extension(&ext) else {
                continue;
            };
            let entry_path = entry.path();
            let Ok(rel) = entry_path.strip_prefix(root) else {
                continue;
            };
            let rel_key = norm_path_key(&rel.to_string_lossy());
            let abs_key = norm_path_key(&entry_path.to_string_lossy());
            let exists = registered.iter().any(|r| *r == rel_key || *r == abs_key);
            let (size, mtime) = match entry.metadata() {
                Ok(m) => (
                    m.len(),
                    m.modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| crate::sessions::iso_from_unix(d.as_secs())),
                ),
                Err(_) => (0, None),
            };
            out.push(DiscoveredResourceDto {
                path: rel_key,
                kind: kind.to_string(),
                size,
                mtime,
                exists,
            });
        }
    }
}

fn discover_at(project: &Path) -> Result<Vec<DiscoveredResourceDto>, String> {
    if !project.is_dir() {
        return Err(format!("项目目录不存在或不是目录: {}", project.display()));
    }
    let read = read_config_at(project);
    let registered: Vec<String> = read
        .config
        .resources
        .iter()
        .map(|r| norm_path_key(&r.path))
        .collect();
    let mut out = Vec::new();
    walk_discover(
        project,
        project,
        1,
        read.config.artifact_dir.trim(),
        &registered,
        &mut out,
    );
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

// ===== git 引导（幂等：已是仓库直接返回） =====

pub(crate) fn gitignore_text(work_mode: &str, artifact_dir: &str) -> String {
    if work_mode == "coding" {
        return "# Mesa 生成：系统垃圾与过程文件不进 git\n\
             .DS_Store\n\
             \n\
             # Mesa 过程文件（人工请求一步一份、只放没答的问题）\n\
             .ccode/handoff-*.md\n\
             .ccode/help-wanted.md\n\
             .ccode/outbox.jsonl\n\
             /output/\n"
            .into();
    }
    format!(
        "# Mesa 生成：产物与系统垃圾不进 git\n\
         /{artifact_dir}/\n\
         .DS_Store\n\
         \n\
         # Mesa 接力简报与人工请求：过程文件，不进版本库（人工请求一步一份、只放没答的问题）\n\
         .ccode/handoff-*.md\n\
         .ccode/help-wanted.md\n\
         .ccode/outbox.jsonl\n\
         \n\
         # 同步到文献库时 Mesa 按引文库生成的导入文件与本机库指针：每次重写或本机私有，不进 git\n\
         /papers/zotero-library.ris\n\
         /papers/zotero-library.xml\n\
         /papers/endnote-library.ris\n\
         /papers/endnote-library.xml\n\
         /papers/endnote-journals.txt\n\
         /papers/endnote-library.path\n\
         \n\
         # 文献 PDF 等大文件登记为资源引用，不进 git\n\
         *.pdf\n\
         \n\
         # Mesa 雷达与积累台账（日常积累，不进 git；2026-10-13 双台账口径）\n\
         /papers/reading-list.md\n\
         /notes/inbox.md\n\
         /papers/watch-seen.md\n\
         /papers/watch-followup.md\n\
         /.ccode/watch-explains.json\n\
         /.ccode/pending-registrations.json\n\
         /.ccode/acceptance-log.jsonl\n\
         /.ccode/acceptance-log.lock\n\
         /.ccode/watch/\n\
         \n\
         # Mesa 研究记录与核验记录（只追加的本机账本，不进 git；2026-11-02）\n\
         /.ccode/record.jsonl\n\
         /.ccode/record.lock\n\
         /.ccode/ai-usage.md\n\
         /.ccode/checks/\n\
         /.ccode/record/\n\
         \n\
         # 综述回路：补料单与开轮起因（本机记录，不进 git；2026-11-05）\n\
         /.ccode/rework/\n\
         /.ccode/step-rounds.jsonl\n\
         /.ccode/versions/\n\
         /.ccode/next-actions.json\n\
         /.ccode/step-next/\n\
         /.ccode/local/\n\
         \n\
         # 研讨记录：几家 AI 只读研讨同一个问题（本机记录，不进 git；2026-11-11）\n\
         /.ccode/consults/\n\
         \n\
         # 常见数据/产物目录（按需取消注释）\n\
         # /data/\n\
         /output/\n\
         # /results/\n\
         # /figures/\n"
    )
}

#[cfg(test)]
fn ensure_git_at(project: &Path) -> Result<EnsureGitDto, String> {
    ensure_git_at_mode(project, "research")
}

fn ensure_git_at_mode(project: &Path, work_mode: &str) -> Result<EnsureGitDto, String> {
    if !project.is_dir() {
        return Err(format!("项目目录不存在或不是目录: {}", project.display()));
    }
    // git 缺失与「不是仓库」要分开：先解析二进制，缺失直接报错，不误判成未初始化
    if crate::agents::resolve_binary("git").is_none() {
        return Err("找不到 git 可执行文件，请先安装 git".to_string());
    }
    let inside = crate::workspaces::run_git(
        project,
        &["rev-parse", "--is-inside-work-tree"],
        Duration::from_secs(10),
    )
    .map(|out| out.trim() == "true")
    .unwrap_or(false);
    if inside {
        return Ok(EnsureGitDto {
            initialized: false,
            gitignore_written: false,
        });
    }
    crate::workspaces::run_git(project, &["init"], Duration::from_secs(30))
        .map_err(|e| format!("git init 失败: {e}"))?;
    // 改动面板的非仓库负缓存可能刚记过这个目录，init 成功后立即失效
    crate::git_info::invalidate_repo_probe(&project.to_string_lossy());
    let gitignore = project.join(".gitignore");
    let mut gitignore_written = false;
    if !gitignore.exists() {
        // 已有 .gitignore 不覆盖，避免清掉用户既有规则
        let read = read_config_at(project);
        let artifact_dir = read.config.artifact_dir.trim().trim_matches('/');
        let artifact_dir = if artifact_dir.is_empty() {
            DEFAULT_ARTIFACT_DIR
        } else {
            artifact_dir
        };
        let text = gitignore_text(work_mode, artifact_dir);
        crate::profiles::atomic_write(&gitignore, &text)
            .map_err(|e| format!("写入 .gitignore 失败: {e}"))?;
        gitignore_written = true;
    }
    Ok(EnsureGitDto {
        initialized: true,
        gitignore_written,
    })
}

/// 科研项目在要用 Git 的地方自动初始化（2026-11-05）：开步本来就自动 init（pipeline-start），
/// 但定时任务与手动「新建工作区」原先直接报「必须在 Git 项目中运行」，而新建项目进页已不再提示先初始化，
/// 用户建完雷达第一次跑就失败。只管科研项目——编程项目的仓库归用户，不替它 init。
/// 已是仓库且有提交时什么都不做；刚 init 或还没有任何提交时把档案卡与 .gitignore 提交成第一笔（没有提交建不了 worktree）。
/// 返回是否这次新建了仓库。
pub(crate) fn ensure_research_git(root: &Path) -> Result<bool, String> {
    // 对话文件夹同科研：定时任务也要 Git，替它 init；编程、办公的仓库归用户
    if !matches!(normalize_work_mode(&read_config_at(root).config.work_mode).as_str(), "research" | "chat") {
        return Ok(false);
    }
    let ensured = ensure_git_at_mode(root, "research")?;
    let has_head = crate::workspaces::run_git(
        root,
        &["rev-parse", "--verify", "HEAD"],
        Duration::from_secs(10),
    )
    .is_ok();
    if ensured.initialized || !has_head {
        commit_bootstrap_at(root)?;
    }
    Ok(ensured.initialized)
}

// ===== 开步自动提交：只把 .ccode 与 .gitignore 两个 Mesa 自有路径提交进主仓库 =====
// 背景：git init 后档案卡（.ccode/project.toml）与 .gitignore 长期未跟踪，
// 工作区评审合并会被「主仓库有未提交改动」拦截。此命令只碰这两个路径，
// 用户其他文件（PDF 等）绝不纳入——commit 同样带 pathspec，防止扫进用户已暂存的内容。

/// 开步自动提交只处理的两个 Mesa 自有路径（literal pathspec，无 glob 展开）
const BOOTSTRAP_PATHS: [&str; 2] = [".ccode", ".gitignore"];

/// 老项目补忽略行时追加段的标题（测试按它找段）
const IGNORE_UPGRADE_MARKER: &str = "# Mesa 本机记录与台账（Mesa 补上的忽略规则，不进 git）";

/// 老科研项目的 .gitignore 是早先模板写的，缺后来进模板的 Mesa 本机记录 / 台账忽略行（2026-11-18 拍板补）：
/// 缺哪行补哪行，追加在末尾一段，不改不删已有行。只补 Mesa 自己的文件（`.ccode/` 下、文献库导入文件、雷达台账），
/// 不补 `*.pdf`、`/output/` 这类会改变用户文件去留的规则。已被跟踪的文件不受忽略规则影响，照旧留在历史里。
/// 返回是否改了 .gitignore。
/// 项目的工作方式（research / coding / office；缺省 research）
pub(crate) fn project_work_mode_at(root: &Path) -> String {
    normalize_work_mode(&read_config_at(root).config.work_mode).to_string()
}

pub(crate) fn upgrade_mesa_ignores_at(repo: &Path) -> Result<bool, String> {
    let path = repo.join(".gitignore");
    let current = match fs::read_to_string(&path) {
        Ok(text) => text,
        // 没有 .gitignore 的不替人新建（建仓时 ensure_git_at 才写整份模板）
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("读取 .gitignore 失败: {e}")),
    };
    let have: std::collections::HashSet<&str> = current
        .lines()
        .map(|l| l.trim().trim_start_matches('/'))
        .collect();
    let template = gitignore_text("research", DEFAULT_ARTIFACT_DIR);
    let missing: Vec<&str> = template
        .lines()
        .map(str::trim)
        .filter(|l| {
            !l.starts_with('#')
                && (l.contains(".ccode/") || l.starts_with("/papers/") || *l == "/notes/inbox.md")
        })
        .filter(|l| !have.contains(l.trim_start_matches('/')))
        .collect();
    if missing.is_empty() {
        return Ok(false);
    }
    let mut text = current;
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    text.push('\n');
    text.push_str(IGNORE_UPGRADE_MARKER);
    text.push('\n');
    for line in missing {
        text.push_str(line);
        text.push('\n');
    }
    crate::profiles::atomic_write(&path, &text).map_err(|e| format!("写入 .gitignore 失败: {e}"))?;
    Ok(true)
}

pub(crate) fn commit_bootstrap_at(repo: &Path) -> Result<BootstrapCommitDto, String> {
    const T: Duration = Duration::from_secs(30);
    if !repo.is_dir() {
        return Err(format!("项目目录不存在或不是目录: {}", repo.display()));
    }
    // 老项目逐级升到最新结构（project_upgrade），改动随下面这次档案卡提交一起进历史；升不上不挡提交
    if let Err(e) = crate::project_upgrade::upgrade_at(repo) {
        eprintln!("[projects] {e}");
    }
    // 同步全部 Mesa 过程文件到仓库共享 .git/info/exclude（老项目与已有 worktree 立即生效）
    crate::git_exemptions::sync_git_exclude(repo);
    if crate::agents::resolve_binary("git").is_none() {
        return Err("找不到 git 可执行文件，请先安装 git".to_string());
    }
    let inside = crate::workspaces::run_git(repo, &["rev-parse", "--is-inside-work-tree"], T)
        .map(|out| out.trim() == "true")
        .unwrap_or(false);
    if !inside {
        return Err("不是 git 仓库，请先在项目页执行 git 初始化".to_string());
    }
    // 只处理磁盘上存在的路径：git add 对不存在的 pathspec 会整体失败，先过滤
    let existing: Vec<&str> = BOOTSTRAP_PATHS
        .into_iter()
        .filter(|p| repo.join(p).exists())
        .collect();
    if existing.is_empty() {
        return Ok(BootstrapCommitDto {
            committed: false,
            paths: Vec::new(),
        });
    }
    // 暂存这两个路径下的全部改动（untracked / modified / 已暂存）。
    // 排除全部 Mesa 过程文件与台账（单一真源 git_exemptions::bootstrap_exclude_paths，
    // 避免老项目 .gitignore 缺行时把过程文件提交成 tracked）。
    let bootstrap_excludes = crate::git_exemptions::bootstrap_exclude_paths();
    // 已被 .gitignore / .git/info/exclude 忽略的路径不再写 :(exclude)（2026-10-22 实测：
    // exclude 点名一个存在且已忽略的文件时，git add 整条报「paths are ignored」退出 1）。
    let ignored: Vec<String> = {
        let mut args: Vec<&str> = vec!["check-ignore", "--"];
        args.extend(bootstrap_excludes.iter().map(String::as_str));
        crate::workspaces::run_git(repo, &args, T)
            .map(|out| out.lines().map(|l| l.trim().replace('\\', "/")).collect())
            .unwrap_or_default()
    };
    let excludes: Vec<String> = bootstrap_excludes
        .iter()
        .filter(|p| !ignored.iter().any(|i| i == *p))
        .map(|p| format!(":(exclude){p}"))
        .collect();
    let mut add_args: Vec<&str> = vec!["add", "--"];
    add_args.extend(existing.iter().copied());
    add_args.extend(excludes.iter().map(String::as_str));
    crate::workspaces::run_git(repo, &add_args, T)
        .map_err(|e| format!("暂存 .ccode/.gitignore 失败: {e}"))?;
    // 有暂存内容才提交；空仓库（unborn HEAD）下 diff --cached 与空树比较，也能列出新增文件
    let mut staged_args: Vec<&str> = vec![
        "--literal-pathspecs",
        "diff",
        "--cached",
        "--name-only",
        "--",
    ];
    staged_args.extend(existing.iter().copied());
    let staged = crate::workspaces::run_git(repo, &staged_args, T)
        .map_err(|e| format!("检查暂存内容失败: {e}"))?;
    let paths: Vec<String> = staged
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .collect();
    if paths.is_empty() {
        return Ok(BootstrapCommitDto {
            committed: false,
            paths: Vec::new(),
        });
    }
    // 与 ensure_initial_commit 同一模式：绕过 gpgsign；git 身份缺失时仅本次提交
    // 用 -c 注入临时身份，不写入用户 git config
    let ident = crate::git_info::commit_identity_args(repo);
    let mut args: Vec<&str> = vec!["-c", "commit.gpgsign=false", "--literal-pathspecs"];
    args.extend(ident.iter().map(String::as_str));
    // pathspec 限定提交范围：用户先前自行暂存的其他文件留在暂存区，不被本次提交带走
    args.extend([
        "commit",
        "-m",
        "Mesa: 项目档案卡与 gitignore 自动提交",
        "--",
    ]);
    args.extend(existing.iter().copied());
    crate::workspaces::run_git(repo, &args, T).map_err(|e| format!("自动提交失败: {e}"))?;
    Ok(BootstrapCommitDto {
        committed: true,
        paths,
    })
}

/// 已保存步骤的清单（文献台账）可在项目根直接改的文件：都进 git，改完不提交会让主仓库一直有未提交改动、
/// 挡住后面的保存。白名单之外一律拒绝（2026-11-05）。
const SAVED_LEDGER_PATHS: [&str; 6] = [
    "papers/included.json",
    "papers/included.md",
    "papers/to-fetch.md",
    "papers/to-fetch.ris",
    "papers/endnote-import.ris",
    "papers/screening.md",
];

/// 只提交白名单里真有改动的那几份；被忽略或没改的跳过。pathspec 限定提交，
/// 人自己暂存 / 改着的其他文件原样留下。返回是否提交了。
fn commit_ledger_at(repo: &Path, paths: &[String]) -> Result<bool, String> {
    const T: Duration = Duration::from_secs(30);
    let mut wanted: Vec<&'static str> = Vec::new();
    for raw in paths {
        let norm = raw.trim().replace('\\', "/");
        let hit = SAVED_LEDGER_PATHS
            .iter()
            .find(|p| **p == norm)
            .ok_or_else(|| format!("不能这样提交的文件：{raw}"))?;
        if !wanted.contains(hit) {
            wanted.push(hit);
        }
    }
    // 未跟踪且被忽略的 status 里不出现；没改的也不出现
    let changed: Vec<&str> = wanted
        .into_iter()
        .filter(|p| {
            crate::workspaces::run_git(
                repo,
                &["--literal-pathspecs", "status", "--porcelain=v1", "--", p],
                T,
            )
            .is_ok_and(|out| !out.trim().is_empty())
        })
        .collect();
    if changed.is_empty() {
        return Ok(false);
    }
    let mut add_args: Vec<&str> = vec!["--literal-pathspecs", "add", "--"];
    add_args.extend(changed.iter().copied());
    crate::workspaces::run_git(repo, &add_args, T).map_err(|e| format!("暂存清单改动失败：{e}"))?;
    let ident = crate::git_info::commit_identity_args(repo);
    let mut args: Vec<&str> = vec!["-c", "commit.gpgsign=false", "--literal-pathspecs"];
    args.extend(ident.iter().map(String::as_str));
    args.extend(["commit", "-m", "Mesa: 已保存步骤的清单改动", "--"]);
    args.extend(changed.iter().copied());
    crate::workspaces::run_git(repo, &args, T)
        .map_err(|e| format!("清单改动没能存进项目历史（git 提交失败）：{e}"))?;
    Ok(true)
}

#[tauri::command]
pub async fn commit_project_ledger(project_root: String, paths: Vec<String>) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root =
            ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(&project_root)))?;
        commit_ledger_at(&root, &paths)
    })
    .await
    .map_err(|e| format!("提交清单改动失败: {e}"))?
}

// ===== Tauri commands =====

#[tauri::command]
pub async fn list_projects() -> Result<Vec<ProjectDto>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let conn = db()?;
        list_projects_in(&conn)
    })
    .await
    .map_err(|e| format!("读取项目列表失败: {e}"))?
}

#[tauri::command]
pub async fn register_project(path: String, name: String) -> Result<ProjectDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&path));
        let conn = db()?;
        register_at(&conn, &project, &name, &crate::sessions::now_iso())
    })
    .await
    .map_err(|e| format!("注册项目失败: {e}"))?
}

/// 项目只保存默认 Agent id 引用，不保存密钥或模型目录。
#[tauri::command]
pub async fn set_project_default_agent(
    project_root: String,
    agent: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&project_root));
        let key = canonical_key(&project);
        let agent = agent.and_then(|value| {
            let value = value.trim().to_string();
            (!value.is_empty()).then_some(value)
        });
        if let Some(agent) = agent.as_deref() {
            if crate::agent_specs::agent_spec(agent).is_none() {
                return Err(format!("未知 Agent：{agent}"));
            }
        }
        let conn = db()?;
        let changed = conn
            .execute(
                "UPDATE projects SET default_agent=?2 WHERE path=?1",
                params![key, agent],
            )
            .map_err(|e| format!("保存项目默认 Agent 失败: {e}"))?;
        if changed == 0 {
            return Err("项目尚未注册，不能保存默认 Agent".into());
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("保存项目默认 Agent 失败: {e}"))?
}

/// 保存某个 Agent 在该项目中的默认 profile，以及这条连接里选用的模型 id。
/// 模型必须在该连接的名单里；不传模型 = 用名单第一个。只保存引用，不改连接本身。
#[tauri::command]
pub async fn set_project_default_profile(
    project_root: String,
    agent: String,
    profile_id: Option<String>,
    model: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&project_root));
        let key = canonical_key(&project);
        if crate::agent_specs::agent_spec(&agent).is_none() {
            return Err(format!("未知 Agent：{agent}"));
        }
        let profile_id = profile_id
            .map(|value| value.trim().to_string())
            .filter(|id| !id.is_empty());
        let model = if let Some(profile_id) = profile_id.as_deref() {
            let bindings = crate::gateway_store::load_bindings()?;
            let binding = bindings
                .iter()
                .find(|binding| binding.id == profile_id)
                .ok_or("默认配置不存在")?;
            if binding.agent != agent {
                return Err("默认配置与 Agent 不匹配".into());
            }
            accept_project_model(&binding.models, model.as_deref())?
        } else {
            None
        };
        let conn = db()?;
        let raw: String = conn
            .query_row(
                "SELECT default_profiles FROM projects WHERE path=?1",
                params![key],
                |r| r.get(0),
            )
            .map_err(|_| "项目尚未注册，不能保存默认配置".to_string())?;
        let raw_models: String = conn
            .query_row(
                "SELECT default_models FROM projects WHERE path=?1",
                params![key],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| "{}".to_string());
        let mut defaults: BTreeMap<String, String> = serde_json::from_str(&raw).unwrap_or_default();
        let mut models: BTreeMap<String, String> =
            serde_json::from_str(&raw_models).unwrap_or_default();
        if let Some(profile_id) = profile_id {
            defaults.insert(agent.clone(), profile_id);
            match model {
                Some(model) => {
                    models.insert(agent, model);
                }
                None => {
                    models.remove(&agent);
                }
            }
        } else {
            defaults.remove(&agent);
            models.remove(&agent);
        }
        let encoded =
            serde_json::to_string(&defaults).map_err(|e| format!("保存默认配置失败: {e}"))?;
        let encoded_models =
            serde_json::to_string(&models).map_err(|e| format!("保存默认模型失败: {e}"))?;
        conn.execute(
            "UPDATE projects SET default_profiles=?2, default_models=?3 WHERE path=?1",
            params![key, encoded, encoded_models],
        )
        .map_err(|e| format!("保存项目默认配置失败: {e}"))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("保存项目默认配置失败: {e}"))?
}

/// 保存项目默认给某家 Agent 的思考强度与权限预设（2026-11-20）。两项都空 = 撤掉这家的预设。
/// 权限只收 ask / auto / full：项目默认同时喂项目对话与步骤，步骤不接「先出方案」
#[tauri::command]
pub async fn set_project_default_preset(
    project_root: String,
    agent: String,
    effort: Option<String>,
    permission_tier: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&project_root));
        let key = canonical_key(&project);
        let conn = db()?;
        set_project_default_preset_at(&conn, &key, &agent, effort.as_deref(), permission_tier.as_deref())
    })
    .await
    .map_err(|e| format!("保存项目默认预设失败: {e}"))?
}

/// 读项目默认的各家预设（自动拉起的步骤入口现读，不走前端缓存的项目列表）；未注册返回空
#[tauri::command]
pub async fn get_project_default_presets(
    project_root: String,
) -> Result<BTreeMap<String, ProjectDefaultPreset>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&project_root));
        let conn = db()?;
        Ok(project_default_presets(&conn, &canonical_key(&project)))
    })
    .await
    .map_err(|e| format!("读取项目默认预设失败: {e}"))?
}

fn set_project_default_preset_at(
    conn: &Connection,
    key: &str,
    agent: &str,
    effort: Option<&str>,
    permission_tier: Option<&str>,
) -> Result<(), String> {
    if crate::agent_specs::agent_spec(agent).is_none() {
        return Err(format!("未知 Agent：{agent}"));
    }
    let effort = accept_binding_effort("", effort)?;
    let permission_tier = permission_tier.map(str::trim).filter(|t| !t.is_empty());
    if let Some(tier) = permission_tier {
        if !matches!(tier, "ask" | "auto" | "full") {
            return Err(format!("项目默认不支持这个权限档位：{tier}"));
        }
    }
    let raw: String = conn
        .query_row(
            "SELECT default_presets FROM projects WHERE path=?1",
            params![key],
            |r| r.get(0),
        )
        .map_err(|_| "项目尚未注册，不能保存默认预设".to_string())?;
    let mut map: BTreeMap<String, ProjectDefaultPreset> =
        serde_json::from_str(&raw).unwrap_or_default();
    if effort.is_none() && permission_tier.is_none() {
        map.remove(agent);
    } else {
        map.insert(
            agent.to_string(),
            ProjectDefaultPreset {
                effort,
                permission_tier: permission_tier.map(str::to_string),
            },
        );
    }
    let encoded = serde_json::to_string(&map).map_err(|e| format!("保存项目默认预设失败: {e}"))?;
    conn.execute(
        "UPDATE projects SET default_presets=?2 WHERE path=?1",
        params![key, encoded],
    )
    .map_err(|e| format!("保存项目默认预设失败: {e}"))?;
    Ok(())
}

/// 项目槽位专属 Agent 绑定可用槽位（白名单：槽位是稳定契约 key，先开一个，
/// 后续任务槽位按需入列）
/// 槽位白名单：固定用途槽逐一列出（reader=精读阅读会话；discuss=问 AI 与聊想法；
/// assistant=项目助手，只做无头问答、不启动 CLI 会话，2026-11-04）。
/// 步骤槽走 `step:<步骤名>` 前缀（B1）。读取侧
/// （get_project_agent_binding）不做白名单校验，天然通用
const PROJECT_AGENT_BINDING_SLOTS: &[&str] = &["reader", "discuss", "chat", "assistant", "assistant#work", "reviewer"];
const STEP_SLOT_PREFIX: &str = "step:";
const EXPERT_SLOT_PREFIX: &str = "expert:";
/// 成员（步骤负责人）下的子任务覆盖后缀（§20.5 拍板第 38 条）：
/// `step:<步骤名>#discuss | #lane | #schedule | #consult`
pub(crate) const MEMBER_TASK_SUFFIXES: &[&str] = &["discuss", "lane", "schedule", "consult"];

/// 解析 `step:<步骤名>` 或 `step:<步骤名>#<任务>`；步骤名不得为空且不得含 `#`，子任务须在白名单内
pub(crate) fn parse_step_binding_slot(slot: &str) -> Option<(&str, Option<&str>)> {
    let rest = slot.strip_prefix(STEP_SLOT_PREFIX)?;
    if let Some((step, task)) = rest.split_once('#') {
        let step = step.trim();
        if step.is_empty() || step.contains('#') || !MEMBER_TASK_SUFFIXES.contains(&task) {
            return None;
        }
        Some((step, Some(task)))
    } else {
        let step = rest.trim();
        if step.is_empty() {
            return None;
        }
        Some((step, None))
    }
}

/// 槽位合法性：固定槽在白名单（含 assistant#work / reviewer），或合法的 `step:<步骤名>[#<任务>]` / `expert:<id>`
pub(crate) fn valid_agent_binding_slot(slot: &str) -> bool {
    if PROJECT_AGENT_BINDING_SLOTS.contains(&slot) {
        return true;
    }
    if let Some(expert_id) = slot.strip_prefix(EXPERT_SLOT_PREFIX) {
        return crate::experts::sanitize_expert_id(expert_id).is_ok();
    }
    parse_step_binding_slot(slot).is_some()
}

const BINDING_PERMISSION_TIERS: &[&str] = &["discuss", "ask", "auto", "full"];

fn accept_binding_effort(_slot: &str, raw: Option<&str>) -> Result<Option<String>, String> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if trimmed.chars().count() > 32
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!("思考档位格式不合法：{trimmed}"));
    }
    Ok(Some(trimmed.to_string()))
}

fn accept_binding_permission_tier(slot: &str, raw: Option<&str>) -> Result<Option<String>, String> {
    if slot == "assistant" || slot == "discuss" || slot == "reviewer" {
        return Ok(None);
    }
    if let Some((_, Some(task))) = parse_step_binding_slot(slot) {
        // 商量、研讨拉进来聊均为只读，定时职责按定时规则独立控制，都不写入权限档位
        if matches!(task, "discuss" | "consult" | "schedule") {
            return Ok(None);
        }
    }
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if !BINDING_PERMISSION_TIERS.contains(&trimmed) {
        return Err(format!("未知权限档位：{trimmed}"));
    }
    if (slot.starts_with(STEP_SLOT_PREFIX) || slot == "assistant#work" || slot.starts_with(EXPERT_SLOT_PREFIX))
        && trimmed == "discuss"
    {
        return Err("需要写入工作副本的槽位不支持预设「先出方案」".to_string());
    }
    Ok(Some(trimmed.to_string()))
}

/// 槽位是否允许绑定直连网关（`gw:<gateway_id>`）：
/// 仅限严格只读岗位（项目助手、审稿人、负责人商量/研讨、以及当前以只读出场的项目专家）；
/// 任何需要写工作区、跑命令或定时任务的岗位必须使用完整 Agent 连接。
pub(crate) fn slot_allows_direct_gateway(project_root: &Path, slot: &str) -> bool {
    if matches!(slot, "assistant" | "reviewer") {
        return true;
    }
    if slot.starts_with(STEP_SLOT_PREFIX)
        && (slot.ends_with("#discuss") || slot.ends_with("#consult"))
    {
        return true;
    }
    if let Some(exp_id) = slot.strip_prefix(EXPERT_SLOT_PREFIX) {
        let experts = crate::experts::list_experts_at(project_root);
        if let Some(exp) = experts.into_iter().find(|e| e.id == exp_id) {
            return !crate::experts::expert_can_modify_files(&exp);
        }
        return false;
    }
    false
}

/// 槽位对 Agent 能力的限制（P3 §9：审稿人固定只读，只能绑进程级只读五家 INSPECT_AGENTS）
pub(crate) fn validate_slot_agent(slot: &str, agent: &str) -> Result<(), String> {
    if slot == "reviewer" && !crate::consult::INSPECT_AGENTS.contains(&agent) {
        return Err(format!(
            "审稿人必须保持进程级只读看文件，仅支持 Claude Code / Codex / Kimi / Grok / Antigravity 五家，暂不支持 {agent}"
        ));
    }
    Ok(())
}

/// 保存项目某槽位的专属 Agent 绑定（profile + model + 可选 effort / permissionTier；
/// agent 跟随 profile 所属 CLI，不单存；只读岗位亦支持直连网关 `gw:<gateway_id>`）。
/// 模型须在该连接/网关名单里；不传 = 用名单第一个。
/// 清空 = profile 传 None（该槽位回落项目默认/启动栏自动链）。只保存引用，不改连接本身。
#[tauri::command]
pub async fn set_project_agent_binding(
    project_root: String,
    slot: String,
    profile_id: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    permission_tier: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&project_root));
        let key = canonical_key(&project);
        if !valid_agent_binding_slot(&slot) {
            return Err(format!("未知绑定槽位：{slot}"));
        }
        let profile_id = profile_id
            .map(|value| value.trim().to_string())
            .filter(|id| !id.is_empty());
        let (model, effort, permission_tier) = if let Some(profile_id) = profile_id.as_deref() {
            if let Some(gw_id) = crate::direct_llm::parse_direct_gateway_id(profile_id) {
                if !slot_allows_direct_gateway(&project, &slot) {
                    return Err(
                        "只有只读岗位（项目助手、审稿人、只读专家、负责人商量/研讨）可以使用直连网关；需要动手改文件的岗位请选择 Agent 连接"
                            .to_string(),
                    );
                }
                let gateways = crate::gateway_store::load_gateways()?;
                let gw = gateways
                    .iter()
                    .find(|g| g.id == gw_id)
                    .ok_or("直连网关不存在")?;
                let chat_models: Vec<String> = gw
                    .models
                    .iter()
                    .filter(|m| {
                        m.status != "stale"
                            && crate::image_gen::model_kind(&m.id)
                                == crate::image_gen::ModelKind::Chat
                    })
                    .map(|m| m.id.clone())
                    .collect();
                let probe_model = model
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| chat_models.first().map(String::as_str))
                    .unwrap_or("");
                if crate::direct_llm::pick_gateway_slot_for_model(gw, probe_model).is_none() {
                    return Err("该网关没有可用的按量直连协议槽位（编程套餐端点不支持直连）".into());
                }
                (
                    accept_project_model(&chat_models, model.as_deref())?,
                    accept_binding_effort(&slot, effort.as_deref())?,
                    None,
                )
            } else {
                let bindings = crate::gateway_store::load_bindings()?;
                let binding = bindings
                    .iter()
                    .find(|binding| binding.id == profile_id)
                    .ok_or("连接不存在")?;
                // 按量 API 网关绑定走内置 direct_agent 物理只读沙箱，审稿人槽位不受官方 CLI 进程级只读四家限制
                let is_api_gateway_binding =
                    binding.kind == crate::profiles::BindingKind::Api;
                if !(slot == "reviewer" && is_api_gateway_binding) {
                    validate_slot_agent(&slot, &binding.agent)?;
                }
                (
                    accept_project_model(&binding.models, model.as_deref())?,
                    accept_binding_effort(&slot, effort.as_deref())?,
                    accept_binding_permission_tier(&slot, permission_tier.as_deref())?,
                )
            }
        } else {
            (None, None, None)
        };
        let conn = db()?;
        let raw: String = conn
            .query_row(
                "SELECT task_bindings FROM projects WHERE path=?1",
                params![key],
                |r| r.get(0),
            )
            .map_err(|_| "项目尚未注册，不能保存专属绑定".to_string())?;
        let mut map: BTreeMap<String, ProjectAgentBinding> =
            serde_json::from_str(&raw).unwrap_or_default();
        match profile_id {
            Some(profile_id) => {
                map.insert(
                    slot,
                    ProjectAgentBinding {
                        profile: profile_id,
                        model,
                        effort,
                        permission_tier,
                    },
                );
            }
            None => {
                map.remove(&slot);
            }
        }
        let encoded =
            serde_json::to_string(&map).map_err(|e| format!("保存专属绑定失败: {e}"))?;
        conn.execute(
            "UPDATE projects SET task_bindings=?2 WHERE path=?1",
            params![key, encoded],
        )
        .map_err(|e| format!("保存专属绑定失败: {e}"))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("保存专属绑定失败: {e}"))?
}

/// 去掉某一格的专属绑定（专家移出项目时清他那一格 `expert:<id>`）；项目没登记或本来没绑都算成功
pub(crate) fn clear_agent_binding_slot(project_root: &Path, slot: &str) -> Result<(), String> {
    let key = canonical_key(project_root);
    let conn = db()?;
    let Ok(raw) = conn.query_row(
        "SELECT task_bindings FROM projects WHERE path=?1",
        params![key],
        |r| r.get::<_, String>(0),
    ) else {
        return Ok(());
    };
    let mut map: BTreeMap<String, ProjectAgentBinding> =
        serde_json::from_str(&raw).unwrap_or_default();
    if map.remove(slot).is_none() {
        return Ok(());
    }
    let encoded =
        serde_json::to_string(&map).map_err(|e| format!("清除专属绑定失败: {e}"))?;
    conn.execute(
        "UPDATE projects SET task_bindings=?2 WHERE path=?1",
        params![key, encoded],
    )
    .map_err(|e| format!("清除专属绑定失败: {e}"))?;
    Ok(())
}

/// 读项目某槽位的专属绑定（前端拉起前现读，不动注册表）；未绑定/未注册返回 None
#[tauri::command]
pub async fn get_project_agent_binding(
    project_root: String,
    slot: String,
) -> Result<Option<ProjectAgentBinding>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&project_root));
        let key = canonical_key(&project);
        let conn = db()?;
        let map = project_task_bindings(&conn, &key);
        Ok(map.into_iter().find(|(s, _)| s == &slot).map(|(_, b)| b))
    })
    .await
    .map_err(|e| format!("读取专属绑定失败: {e}"))?
}

#[tauri::command]
pub async fn remove_project(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&path));
        let conn = db()?;
        remove_project_at(&conn, &project)
    })
    .await
    .map_err(|e| format!("移除项目注册失败: {e}"))?
}

/// 彻底删除项目目录：该 repo 的全部工作区 + 目录本身 + 注册记录（不可逆，前端已确认）。
/// 返回中文成功摘要（如「已删除目录与 2 个工作区」）；防护口径见 delete_project_dir_impl。
#[tauri::command]
pub async fn delete_project_dir(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&path));
        let conn = db()?;
        delete_project_dir_impl(&conn, &project)
    })
    .await
    .map_err(|e| format!("删除项目目录失败: {e}"))?
}

/// 清除 Mesa 痕迹（保留文件夹）：全部工作区 + `.ccode/`（回收站）+ 注册记录。
/// 返回中文成功摘要（如「已清除：2 个工作区、档案卡与简报（回收站）、注册记录」）。
#[tauri::command]
pub async fn purge_project_traces(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&path));
        let conn = db()?;
        purge_project_traces_impl(&conn, &project)
    })
    .await
    .map_err(|e| format!("清除 Mesa 痕迹失败: {e}"))?
}

#[tauri::command]
pub async fn read_project_config(path: String) -> ProjectConfigReadDto {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&path));
        // 打开旧项目时静默把最新 Mesa 过程文件同步到 .git/info/exclude（幂等、不脏 git）
        if project.join(".git").exists() {
            crate::git_exemptions::sync_git_exclude(&project);
        }
        read_config_at(&project)
    })
    .await
    .unwrap_or_else(|_| ProjectConfigReadDto {
        config: ProjectConfigDto::default(),
        warnings: vec!["读取项目配置时发生内部错误".to_string()],
        version: String::new(),
    })
}

/// 步骤名校验（write_project_config 入口；纯函数供测试）：非空、不含 `#` 且不重名。
/// 重名会让 step:<名> 绑定与成员页坏行归堆错乱（B1）；`#` 保留给成员子任务覆盖 `step:<步骤名>#<任务>`（§20.5）。
fn validate_step_names(steps: &[StepDto]) -> Result<(), String> {
    let mut seen = std::collections::BTreeSet::new();
    for (i, step) in steps.iter().enumerate() {
        let name = step.name.trim();
        if name.is_empty() {
            return Err(format!("第 {} 步还没有填写步骤名", i + 1));
        }
        if name.contains('#') {
            return Err(format!(
                "步骤名不能包含 #：{name}（第 {} 步）；# 用于区分成员下的子任务绑定",
                i + 1
            ));
        }
        if !seen.insert(name.to_string()) {
            return Err(format!(
                "步骤名重复：{name}（第 {} 步）；步骤专属绑定按步骤名匹配，重名会错乱",
                i + 1
            ));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn write_project_config(
    path: String,
    config: ProjectConfigDto,
    expected_version: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&path));
        let _guard = project_config_lock(&project)?;
        // 步骤重名防御（B1 步骤绑定按步骤名做槽键）：编辑器保存只拦空名，
        // 手工改名可造重名。内部模板追加路径自带去重（append 步骤重名跳过），
        // 不走本命令
        validate_step_names(&config.steps)?;
        write_config_at_checked(&project, &config, expected_version.as_deref())
    })
    .await
    .map_err(|e| format!("写入项目配置失败: {e}"))?
}

/// 对话注入两键的原子单键写（2026-10-16 审查补审拍板）：设置抽屉里注入面板与规则面板
/// 同卡片并存，走整份 write_project_config 的前端「读最新→改→写」往返会让两个写者
/// 的窗口互相覆盖。本命令在配置锁内读改写，只动 session_injection_mode/template
/// 两个键，其余字段（含未知键与用户手写内容）由 render_config 原样保留。
#[tauri::command]
pub async fn project_set_session_injection(
    path: String,
    mode: String,
    template: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&path));
        let mode_arg = mode.trim().to_string();
        if !SESSION_INJECTION_MODES.contains(&mode_arg.as_str()) {
            return Err(format!("对话注入模式取值无效：{mode_arg}"));
        }
        let root = ensure_task_project_root(&project)?;
        set_session_injection_at(&root, &mode_arg, &template)
    })
    .await
    .map_err(|e| format!("保存对话注入设置失败: {e}"))?
}

/// 读-改-原子写对话注入两键（root 需已过项目门槛校验；测试直接调这里）。
/// mode = auto 不写行；template 空白 = 清除；模板非空即写（切 mode 不清草稿）。
/// 锁罩住整段读改写：与规则面板等整卡写者的交错窗口里，本命令总是基于最新盘面落笔。
pub(crate) fn set_session_injection_at(
    root: &Path,
    mode: &str,
    template: &str,
) -> Result<(), String> {
    let template = template.trim();
    let _guard = project_config_lock(root)?;
    let mut cfg = read_config_at(root).config;
    cfg.session_injection_mode = if mode == "auto" {
        None
    } else {
        Some(mode.to_string())
    };
    cfg.session_injection_template = if template.is_empty() {
        None
    } else {
        Some(template.to_string())
    };
    write_config_at(root, &cfg)
}

/// 步骤推荐技能的读-改-原子写（开工确认弹层技能区增删写回 steps[].skills，v3.67）：
/// 不走整份 write_project_config 往返——read_config_at 读出现有配置，只改目标步骤的 skills，
/// 其余字段（含未知键）由 render_config 原样保留。
#[tauri::command]
pub async fn update_step_skills(
    project_root: String,
    step_name: String,
    skills: Vec<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        update_step_skills_impl(&project_root, &step_name, skills)
    })
    .await
    .map_err(|e| format!("更新步骤技能失败: {e}"))?
}

fn update_step_skills_impl(
    project_root: &str,
    step_name: &str,
    skills: Vec<String>,
) -> Result<(), String> {
    let root = ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(project_root)))?;
    update_step_skills_at(&root, step_name, skills)
}

/// scheduler 用：读项目的雷达筛选（读失败/无配置/全空 = None，不阻断任务）
pub(crate) fn lit_watch_filter_for(root: &Path) -> Option<LitWatchFilterDto> {
    read_config_at(root)
        .config
        .lit_watch_filter
        .filter(|f| !f.is_inert())
}

#[tauri::command]
pub async fn update_lit_watch_filter(
    project_root: String,
    filter: Option<LitWatchFilterDto>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root =
            ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(&project_root)))?;
        // 持锁读-改-原子写；全空筛选归一为 None（toml 不留空段）
        update_config_at(&root, |cfg| {
            cfg.lit_watch_filter = filter.filter(|f| !f.is_inert());
            Ok((true, ()))
        })
    })
    .await
    .map_err(|e| format!("更新文献筛选失败: {e}"))?
}

/// 读-改-原子写 steps[].skills（root 需已过项目门槛校验；测试直接调这里）。
/// 新挂载技能沿用旧入口语义，默认加入 required_skills；编辑器若要改成可选，走整份配置保存。
pub(crate) fn update_step_skills_at(
    root: &Path,
    step_name: &str,
    skills: Vec<String>,
) -> Result<(), String> {
    update_config_at(root, |cfg| {
        let step = cfg
            .steps
            .iter_mut()
            .find(|s| s.name == step_name)
            .ok_or_else(|| format!("步骤不存在: {step_name}"))?;
        let previous = step.skills.clone();
        // 归一：去空白、去空项、保序去重
        let mut seen = std::collections::HashSet::new();
        step.skills = skills
            .into_iter()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && seen.insert(s.clone()))
            .collect();
        step.required_skills
            .retain(|skill| step.skills.contains(skill));
        for skill in &step.skills {
            if !previous.contains(skill) && !step.required_skills.contains(skill) {
                step.required_skills.push(skill.clone());
            }
        }
        Ok((true, ()))
    })
}

#[tauri::command]
pub async fn discover_resources(path: String) -> Result<Vec<DiscoveredResourceDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&path));
        discover_at(&project)
    })
    .await
    .map_err(|e| format!("扫描项目资源失败: {e}"))?
}

#[tauri::command]
pub async fn ensure_git_repo(
    path: String,
    work_mode: Option<String>,
) -> Result<EnsureGitDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let project = PathBuf::from(crate::sessions::expand_tilde(&path));
        let mode = work_mode
            .as_deref()
            .map(normalize_work_mode)
            .unwrap_or_else(|| "research".into());
        ensure_git_at_mode(&project, &mode)
    })
    .await
    .map_err(|e| format!("git 初始化失败: {e}"))?
}

/// 一键开步前置：把 .ccode 与 .gitignore 两个 Mesa 自有路径提交进主仓库。
/// 幂等：无改动返回 committed=false；非仓库报错（前端开步流程已先走 ensure_git_repo）。
#[tauri::command]
pub async fn commit_project_bootstrap(repo_path: String) -> Result<BootstrapCommitDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let repo = PathBuf::from(crate::sessions::expand_tilde(&repo_path));
        commit_bootstrap_at(&repo)
    })
    .await
    .map_err(|e| format!("自动提交项目档案卡失败: {e}"))?
}

// ===== 任务卡 commands（[[tasks]] 段，实现见上方「任务卡」节） =====

#[tauri::command]
pub async fn list_task_cards(project_root: String) -> Result<Vec<TaskCardDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(crate::sessions::expand_tilde(&project_root));
        Ok(task_cards_at(&root))
    })
    .await
    .map_err(|e| format!("读取任务卡失败: {e}"))?
}

#[tauri::command]
pub async fn create_task_card(
    project_root: String,
    name: String,
    step: Option<String>,
    kind: Option<String>,
) -> Result<TaskCardDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root =
            ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(&project_root)))?;
        create_task_card_at(&root, &name, step.as_deref(), kind.as_deref())
    })
    .await
    .map_err(|e| format!("创建任务卡失败: {e}"))?
}

#[tauri::command]
pub async fn rename_task_card(
    project_root: String,
    task_id: String,
    new_name: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root =
            ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(&project_root)))?;
        rename_task_card_at(&root, &task_id, &new_name)
    })
    .await
    .map_err(|e| format!("重命名任务卡失败: {e}"))?
}

/// 只删卡片记录：归到该卡的会话由后端顺手摘掉失效的 task_id（session_meta 在同一份 app.db）
#[tauri::command]
pub async fn delete_task_card(project_root: String, task_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root =
            ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(&project_root)))?;
        delete_task_card_at(&root, &task_id)?;
        if let Ok(conn) = crate::sessions::open_db() {
            let _ = crate::sessions::clear_task_assignment(&conn, &task_id);
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("删除任务卡失败: {e}"))?
}

// ===== 「◈ 融合进任务书」（想法卡 → 任务书草稿，两阶段：AI 出稿 → 人确认落盘） =====

/// 融合稿 command 返回：新草稿全文（AI 输出已过 redact_and_cap 脱敏截断）+ 草稿相对路径
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FuseDraftDto {
    pub rel_path: String,
    pub text: String,
    /// 纳入融合的会话数（该卡名下；0 时前端不应走到这里）
    pub session_count: usize,
}

/// 融合 prompt（纯函数，可测）：草稿非空 = 织进既有结构；草稿为空 = 以讨论结论直接起草
pub(crate) fn build_fuse_prompt(
    card_name: &str,
    step_name: &str,
    draft: Option<&str>,
    discussion: &str,
) -> String {
    let base = format!(
        "项目里有一张某步骤「{step_name}」的想法卡「{card_name}」，下面是归到这张卡里的自由讨论记录。\n\n\
         【讨论记录】\n{discussion}\n\n"
    );
    let task = match draft {
        Some(d) if !d.trim().is_empty() => format!(
            "【当前任务书草稿】\n{}\n\n\
             请从讨论记录里提炼与「{step_name}」相关的结论，输出一段可直接追加到草稿末尾的 Markdown 片段：\n\
             - 一条结论一个要点（`- ` 开头），只写讨论中真的定下来的事，没定的收进末尾「### 待拍板」小项；\n\
             - 草稿里已经写过的结论不要重复；\n\
             - 不要复述讨论过程，不要输出标题行（调用方会自动加），不要解释、前后缀或代码围栏；\n\
             - 提炼不出任何新结论时输出一行「（本轮讨论未产生新结论）」。",
            d.trim()
        ),
        _ => "当前还没有任务书草稿。请从讨论记录里提炼与本步骤相关的结论，\
              输出一段 Markdown 片段：一条结论一个要点（`- ` 开头），没定下来的收进末尾「### 待拍板」小项。\
              不要复述讨论过程，不要输出标题行（调用方会自动加），不要解释、前后缀或代码围栏。"
            .to_string(),
    };
    format!("{base}{task}")
}

fn fuse_card_into_draft_impl(
    profiles: Vec<crate::profiles::Profile>,
    project_root: &str,
    task_id: &str,
    step_name: &str,
) -> Result<FuseDraftDto, String> {
    let root = ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(project_root)))?;
    let card = task_cards_at(&root)
        .into_iter()
        .find(|c| c.id == task_id)
        .ok_or_else(|| "卡片不存在（可能已被删除）".to_string())?;
    let cfg = read_config_at(&root).config;
    let step = cfg
        .steps
        .iter()
        .find(|s| s.name == step_name)
        .ok_or_else(|| format!("步骤不存在: {step_name}"))?;
    let rel = draft_rel_path(&step.name, &step.workspace_name);
    let draft_text = fs::read_to_string(root.join(&rel)).ok();
    // 范围 = 该卡名下的会话（session_meta.task_id 口径），逐个读全文（DTO 层已脱敏）
    let sessions = crate::sessions::sessions_for_card(task_id);
    if sessions.is_empty() {
        return Err("这张卡片还没有归入任何对话，先去「聊想法」聊一轮再融合".into());
    }
    let mut discussion = String::new();
    for s in &sessions {
        let text = crate::ai::conversation_text(&crate::sessions::conversation_impl(
            &s.agent,
            &s.file_path,
        ));
        if text.trim().is_empty() {
            continue;
        }
        discussion.push_str(&format!("--- 会话：{} ---\n{}\n\n", s.session_id, text));
    }
    if discussion.trim().is_empty() {
        return Err("卡片内的对话内容为空，无法融合".into());
    }
    // 与「◈ 提炼接力」同口径：中段挖空截 24KB，profile 走设置页 digest 功能键
    let prompt = build_fuse_prompt(
        &card.name,
        step_name,
        draft_text.as_deref(),
        &crate::ai::cap_text_middle(&discussion, 24 * 1024),
    );
    let ai_out = crate::ai::ai_prompt_impl(profiles, None, Some(crate::ai::FN_DIGEST), prompt)?;
    let text = crate::handoff::redact_and_cap(&ai_out).trim().to_string();
    if text.is_empty() {
        return Err("AI 没有产出融合稿，请重试".into());
    }
    Ok(FuseDraftDto {
        rel_path: rel,
        text,
        session_count: sessions.len(),
    })
}

/// 「◈ 沉淀进任务书」第一阶段：从想法卡的讨论里提炼结论片段（不写盘）。
/// 人在前端预览/编辑后经 append_step_draft 追加到草稿末尾——**不是整份覆盖**：
/// 头脑风暴是发散的半成品，拿它重写一份已定好的合同方向就反了，
/// 且整份覆盖时唯一的防线只有那个 textarea（无 diff、无备份）。追加则不可能删掉已有内容。
#[tauri::command]
pub async fn fuse_card_into_draft(
    store: tauri::State<'_, crate::profiles::ProfileStore>,
    project_root: String,
    task_id: String,
    step_name: String,
) -> Result<FuseDraftDto, String> {
    let profiles = store.list()?;
    tauri::async_runtime::spawn_blocking(move || {
        fuse_card_into_draft_impl(profiles, &project_root, &task_id, &step_name)
    })
    .await
    .map_err(|e| format!("融合进任务书失败: {e}"))?
}

fn write_task_draft_at(
    root: &Path,
    step_name: &str,
    content: &str,
    expected_revision: Option<&str>,
) -> Result<TaskDraftDto, String> {
    let cfg = read_config_at(root).config;
    let step = cfg
        .steps
        .iter()
        .find(|s| s.name == step_name)
        .ok_or_else(|| format!("步骤不存在: {step_name}"))?;
    let rel = draft_rel_path(&step.name, &step.workspace_name);
    let path = root.join(&rel);
    let current = fs::read_to_string(&path).ok();
    let current_rev = draft_revision(current.as_deref());
    if current_rev.as_deref() != expected_revision {
        return Err(
            "任务书已被 Agent 或其他程序修改，未覆盖磁盘内容。请先保留本次编辑，再重新打开对比。"
                .into(),
        );
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建草稿目录失败: {e}"))?;
    }
    crate::profiles::atomic_write(&path, content)?;
    Ok(TaskDraftDto {
        rel_path: rel,
        text: Some(content.to_string()),
        revision: draft_revision(Some(content)),
    })
}

/// 整份覆盖写任务书草稿（融合稿确认落盘用；读-改-原子写同 drafts 口径：路径单一出处
/// draft_rel_path，atomic_write，父目录缺失自动建）。保存必须携带读取时的 revision。
#[tauri::command]
pub async fn write_task_draft(
    project_root: String,
    step_name: String,
    content: String,
    expected_revision: Option<String>,
) -> Result<TaskDraftDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root =
            ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(&project_root)))?;
        // revision 比对与写回在同一把锁内完成，CAS 才成立
        let _guard = project_config_lock(&root)?;
        write_task_draft_at(&root, &step_name, &content, expected_revision.as_deref())
    })
    .await
    .map_err(|e| format!("写入任务书草稿失败: {e}"))?
}

/// 一键开步（§11.4 P1b）：把步骤简报落成工作区 TASK.md。
/// 只写固定文件名且必须位于给定工作树根内；不存在则新建，原子写入。
#[tauri::command]
pub async fn write_workspace_task_md(worktree_path: String, content: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        const CAP: usize = 64 * 1024;
        if content.len() > CAP {
            return Err("TASK.md 内容超过 64 KB".into());
        }
        let root = fs::canonicalize(crate::sessions::expand_tilde(&worktree_path))
            .map_err(|e| format!("工作区目录无效: {e}"))?;
        // TASK.md 是开步脚手架而非任务产物：把它加进仓库级 .git/info/exclude，
        // 防止工作区全量提交把它带进分支、合并后污染主项目根目录（旧 TASK.md 会误导后续 Agent）
        exclude_task_md(&root);
        crate::profiles::atomic_write(&root.join("TASK.md"), &content)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepInputChipDto {
    pub pattern: String,
    pub role: String,
    pub present: bool,
    pub count: u32,
    pub preview_path: Option<String>,
}

fn count_list_lines(path: &Path) -> u32 {
    fs::read_to_string(path)
        .map(|text| {
            text.lines()
                .filter(|l| {
                    let t = l.trim();
                    !t.is_empty() && !t.starts_with('#')
                })
                .count() as u32
        })
        .unwrap_or(0)
}

fn chips_for_patterns(root: &Path, patterns: &[String], role: &str) -> Vec<StepInputChipDto> {
    let mut out = Vec::new();
    for pattern in patterns {
        let p = pattern.trim();
        if p.is_empty() {
            continue;
        }
        let files = crate::workspaces::glob_files_at(root, p);
        let mut count = files.len() as u32;
        if p.replace('\\', "/").ends_with("included.md") {
            if let Some(f) = files.first() {
                let n = count_list_lines(f);
                if n > 0 {
                    count = n;
                }
            }
        }
        let preview_path = files.first().map(|f| f.to_string_lossy().into_owned());
        out.push(StepInputChipDto {
            pattern: p.to_string(),
            role: role.into(),
            present: count > 0,
            count,
            preview_path,
        });
    }
    out
}

fn inspect_step_inputs_at(root: &Path, step_name: &str) -> Result<Vec<StepInputChipDto>, String> {
    let cfg = read_config_at(root).config;
    let step = cfg
        .steps
        .iter()
        .find(|s| s.name == step_name)
        .ok_or_else(|| format!("步骤不存在: {step_name}"))?;
    let mut chips = chips_for_patterns(root, &step.inputs, "required");
    chips.extend(chips_for_patterns(root, &step.optional_inputs, "optional"));
    for group in &step.any_of_inputs {
        chips.extend(chips_for_patterns(root, group, "any"));
    }
    Ok(chips)
}

/// 开步确认弹层：扫本步 inputs 在项目根的实文件，供芯片展示（不读提货单）。
#[tauri::command]
pub async fn inspect_step_inputs(
    project_root: String,
    step_name: String,
) -> Result<Vec<StepInputChipDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root =
            ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(&project_root)))?;
        inspect_step_inputs_at(&root, &step_name)
    })
    .await
    .map_err(|e| format!("检查步骤输入失败: {e}"))?
}

/// 把 TASK.md 追加到仓库共享的 .git/info/exclude（对所有 worktree 与主仓生效）。
/// best-effort：拿不到 git 公共目录（非仓库/异常）时静默跳过，不阻断 TASK.md 写入。
pub(crate) fn exclude_task_md(worktree_root: &Path) {
    exclude_in_git(worktree_root, "TASK.md");
    // 项目内传话的发件箱（project_mail.rs）：Agent 写在自己工作目录，过程文件不进 git
    exclude_in_git(worktree_root, crate::project_mail::OUTBOX_REL);
    // 同步全部 Mesa 过程文件与本机台账到仓库共享 .git/info/exclude（主仓与所有 worktree 立即生效）
    crate::git_exemptions::sync_git_exclude(worktree_root);
}

const GEMINIIGNORE_HEADER: &str = "# Mesa 生成：";
const GEMINIIGNORE_CONTENT: &str = "\
# Mesa 生成：放行工作区内被 .gitignore 忽略但需供 Gemini CLI read_file 读取的任务书、简报、预览与文献产物
!TASK.md
!/.ccode/
!/.ccode/**
!/artifacts/
!/artifacts/**
!/output/
!/output/**
!/papers/
!/papers/**
!/notes/
!/notes/**
!*.pdf
";

/// Gemini CLI 的 `read_file` 按 `FileDiscoveryService`（`.gitignore` + `.geminiignore`）拦截被忽略路径，
/// 会拒绝读取 `.ccode/handoff-*.md`、`TASK.md`、`artifacts/` 联系表预览与 `output/` 成稿（2026-11-14 HER 实证）。
/// 在启动 Gemini 前按需于 Git 仓/工作树根写入 `.geminiignore` 并记入 `.git/info/exclude`（不污染 git status，不覆盖用户手写文件）。
pub(crate) fn ensure_geminiignore(worktree_root: &Path) {
    if !worktree_root.join(".git").exists() {
        return;
    }
    let path = worktree_root.join(".geminiignore");
    if let Ok(existing) = fs::read_to_string(&path) {
        if !existing.trim().is_empty() && !existing.starts_with(GEMINIIGNORE_HEADER) {
            return;
        }
        if existing == GEMINIIGNORE_CONTENT {
            exclude_in_git(worktree_root, ".geminiignore");
            return;
        }
    }
    exclude_in_git(worktree_root, ".geminiignore");
    let _ = crate::profiles::atomic_write(&path, GEMINIIGNORE_CONTENT);
}

/// 往仓库的 `.git/info/exclude` 加一行（已有就不加；不是 git 仓库或失败都静默——best-effort，不阻断）。
/// 只影响本机，不改项目的 .gitignore
pub(crate) fn exclude_in_git(worktree_root: &Path, line: &str) {
    let Ok(common) = crate::workspaces::run_git(
        worktree_root,
        &["rev-parse", "--git-common-dir"],
        std::time::Duration::from_secs(30),
    ) else {
        return;
    };
    let common = common.trim();
    if common.is_empty() {
        return;
    }
    // --git-common-dir 可能返回相对路径（相对 worktree 根）
    let dir = Path::new(common);
    let dir = if dir.is_absolute() {
        dir.to_path_buf()
    } else {
        worktree_root.join(dir)
    };
    let exclude = dir.join("info").join("exclude");
    let existing = fs::read_to_string(&exclude).unwrap_or_default();
    if existing.lines().any(|l| l.trim() == line) {
        return;
    }
    let mut content = existing;
    if !content.is_empty() && !content.ends_with('\n') {
        content.push('\n');
    }
    content.push_str(line);
    content.push('\n');
    let _ = fs::create_dir_all(exclude.parent().unwrap());
    let _ = crate::profiles::atomic_write(&exclude, &content);
}

// ===== P2b「整理为笔记」：PDF 选段 → notes/excerpts.md（精读工作区在跑写工作区，否则写项目根） =====

/// 归属判定（纯函数，测试友好）：登记资源精确命中优先，其次项目根前缀命中；
/// 前缀取最长匹配（项目嵌套时归内层）。输入均为 canonical 路径。
fn resolve_owner(target: &Path, projects: &[(PathBuf, Vec<PathBuf>)]) -> Option<usize> {
    // 资源可以是项目根外的单个文件，故精确命中先于前缀判定
    if let Some(i) = projects
        .iter()
        .position(|(_, resources)| resources.iter().any(|r| target == r))
    {
        return Some(i);
    }
    projects
        .iter()
        .enumerate()
        .filter(|(_, (root, _))| target.starts_with(root))
        .max_by_key(|(_, (root, _))| root.as_os_str().len())
        .map(|(i, _)| i)
}

fn pdf_owner_at(pdf_path: &Path) -> Result<Option<ProjectDto>, String> {
    let target = fs::canonicalize(pdf_path).map_err(|e| format!("PDF 路径无效: {e}"))?;
    let conn = db()?;
    let projects = list_projects_in(&conn)?;
    let mut entries: Vec<(PathBuf, Vec<PathBuf>)> = Vec::new();
    for p in &projects {
        // 根已失效（目录被移走）的项目跳过，不阻断其它项目的判定
        let Ok(root) = fs::canonicalize(&p.path) else {
            continue;
        };
        let mut resources = Vec::new();
        if let Ok(text) = fs::read_to_string(config_path(&root)) {
            let (config, _) = parse_config(&text);
            for r in config.resources {
                let rp = PathBuf::from(&r.path);
                let abs = if rp.is_absolute() { rp } else { root.join(&rp) };
                // 资源文件被移动/删除后无法精确命中，跳过（宁缺勿滥）
                if let Ok(c) = fs::canonicalize(&abs) {
                    resources.push(c);
                }
            }
        }
        entries.push((root, resources));
    }
    Ok(resolve_owner(&target, &entries).map(|i| projects[i].clone()))
}

/// 按 PDF 路径反查归属项目：登记资源精确命中 → 项目根前缀命中 → Ok(None)
/// （前端询问是否把所在文件夹添加为项目，默认不挂研究流程）。
#[tauri::command]
pub async fn pdf_owner_project(pdf_path: String) -> Result<Option<ProjectDto>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        pdf_owner_at(&PathBuf::from(crate::sessions::expand_tilde(&pdf_path)))
    })
    .await
    .map_err(|e| format!("查询 PDF 归属项目失败: {e}"))?
}

/// 首次创建 excerpts.md 时的文件头（注明来源与用途）
const EXCERPTS_HEADER: &str = "# 文献摘录\n\n\
     > 由 Mesa「整理为笔记」从 PDF 选段自动追加；精读时并进对应文献的笔记，这份摘录原样保留。\n";

/// 摘录文件（2026-10-17 审查修复）：原先写 notes/inbox.md，那是文献雷达的收件箱——
/// 被 gitignore（摘录进不了合并、删工作区即丢），还会让雷达采纳把主仓多出的行当冲突。
const EXCERPTS_FILE: &str = "excerpts.md";

/// 追加语义 + 白名单（同步函数供测试）：
/// 目标固定为根内 notes/excerpts.md（不接受外部传入子路径），单次追加 ≤ 64 KB；
/// 读-改-原子写（atomic_write 走 tmp+rename，symlink 会被整体替换而非穿透）；
/// 已存在的摘录文件先 canonicalize 双校验仍在根内，堵符号链接逃逸。
fn append_excerpt_at(worktree_path: &Path, content: &str) -> Result<(), String> {
    append_notes_file_at(worktree_path, EXCERPTS_FILE, EXCERPTS_HEADER, content)
}

/// 摘记（2026-10-17 用户：选中终端文字「存进笔记」）：独立一份 notes/clips.md，不混进文献摘录——
/// 摘录会被精读步并进文献笔记，终端输出不是文献。前端只在科研 / 办公项目里给这个按钮。
/// 2026-10-20 起手机发来的话也存这里（phone_drop），新建时文件头写通用的「摘记」；已有文件不改写
const CLIPS_HEADER: &str = "# 摘记\n\n\
     > 由 Mesa「存进笔记」追加（终端里选中的文字、手机发来的话），最新的在最后。\n";
const CLIPS_FILE: &str = "clips.md";

/// 手机发来的话追加进 notes/clips.md（phone_drop 用；root 须已过项目根门槛）
pub(crate) fn append_clip_at(root: &Path, content: &str) -> Result<(), String> {
    append_notes_file_at(root, CLIPS_FILE, CLIPS_HEADER, content)
}

/// notes/<file> 追加的公共内核（摘录 / 摘记共用写入规则，见上）
fn append_notes_file_at(
    worktree_path: &Path,
    file: &str,
    header: &str,
    content: &str,
) -> Result<(), String> {
    const CAP: usize = 64 * 1024;
    if content.len() > CAP {
        return Err("追加内容超过 64 KB".into());
    }
    let root = fs::canonicalize(worktree_path).map_err(|e| format!("工作区目录无效: {e}"))?;
    if !root.is_dir() {
        return Err("工作区路径不是目录".into());
    }
    let notes_dir = root.join("notes");
    fs::create_dir_all(&notes_dir).map_err(|e| format!("创建 notes 目录失败: {e}"))?;
    let target = notes_dir.join(file);
    if target.exists() {
        let canon_target =
            fs::canonicalize(&target).map_err(|e| format!("读取 {file} 失败: {e}"))?;
        if !canon_target.starts_with(&root) {
            return Err(format!("notes/{file} 指向目录之外，拒绝写入"));
        }
    }
    let mut text = if target.exists() {
        fs::read_to_string(&target).map_err(|e| format!("读取 {file} 失败: {e}"))?
    } else {
        header.to_string()
    };
    text.push_str(content);
    crate::profiles::atomic_write(&target, &text)
}

/// 把终端里选中的一段追加到项目 notes/clips.md；写入规则同 append_excerpt_at
#[tauri::command]
pub async fn append_project_clip(project_root: String, content: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        append_notes_file_at(
            Path::new(&crate::sessions::expand_tilde(&project_root)),
            CLIPS_FILE,
            CLIPS_HEADER,
            &content,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 把选段追加到 notes/excerpts.md（P2b；根 = 在跑的精读工作区或项目根）；写入规则见 append_excerpt_at。
#[tauri::command]
pub async fn append_notes_excerpt(worktree_path: String, content: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        append_excerpt_at(
            Path::new(&crate::sessions::expand_tilde(&worktree_path)),
            &content,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 契约名别名：流水线步骤 DTO 即本文件的 StepDto（字段/camelCase 完全一致）。
/// 用户自己的模板已并进任务包（2026-11-03 第四期，task_packs.rs），旧的 pipeline-templates.json 机器拆掉
pub type ProjectStepDto = StepDto;

/// 「快速开聊」的落脚目录 `~/ccode/scratch`（不存在则创建）。
///
/// 刻意**不**做的事：不 git init、不写 `.ccode`、不登记项目——快速开聊就是「先聊聊」，
/// 不该在磁盘上留下项目结构。改动面板对这个目录如实显示「不是 git 仓库」即为预期。
/// 想转正时由用户显式走 `register_project`（终端标签 ⋯「转为项目…」）。
#[tauri::command]
pub async fn ensure_scratch_dir() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::dirs::home_dir()
            .ok_or("无法确定用户主目录")?
            .join("ccode")
            .join("scratch");
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建 {} 失败: {e}", dir.display()))?;
        Ok(dir.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("准备快速开聊目录失败: {e}"))?
}

// ===== 从模板追加步骤（模板接壤拼接：相邻段模板追加进同一项目续走） =====
// 与「使用模板 = 整体替换 steps」不同：把模板步骤追加到 [[steps]] 末尾，
// 步骤链/提货单/资源机制对新步骤天然生效。步骤名重复时跳过；非空 workspace_name
// 冲突时自动加序号后缀，避免覆盖已有工作区绑定且不静默丢步骤。

/// 追加结果：实际追加步数 + 因步骤名重复跳过的步骤名 + 因工作区名冲突自动改名的记录。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppendStepsResultDto {
    pub appended: usize,
    pub skipped: Vec<String>,
    pub renamed: Vec<WorkspaceRenameDto>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRenameDto {
    pub name: String,
    pub from: String,
    pub to: String,
}

fn setting_parts(line: &str) -> (&str, &str) {
    if let Some((q, answer)) = line.split_once('：') {
        (q.trim(), answer.trim())
    } else if let Some((q, answer)) = line.split_once(':') {
        (q.trim(), answer.trim())
    } else {
        (line.trim(), "")
    }
}

fn setting_is_placeholder(line: &str) -> bool {
    let (question, answer) = setting_parts(line);
    // 没有冒号的是纪律句，不是待填设定。
    if question.is_empty() || question == line.trim() {
        return false;
    }
    answer.is_empty()
        || (answer.starts_with('（') && answer.ends_with('）'))
        || (answer.starts_with('(') && answer.ends_with(')'))
}

/// 合并模板建议的项目级设定：按问题名去重；已有真实答案优先，没填过的占位也要留下。
pub(crate) fn merge_project_settings(existing: &mut Vec<String>, candidates: &[String]) {
    for candidate in candidates {
        let candidate = candidate.trim();
        if candidate.is_empty() {
            continue;
        }
        let key = setting_parts(candidate).0;
        if key.is_empty() {
            continue;
        }
        if let Some(index) = existing
            .iter()
            .position(|current| setting_parts(current).0 == key)
        {
            if setting_is_placeholder(&existing[index]) && !setting_is_placeholder(candidate) {
                existing[index] = candidate.to_string();
            }
        } else {
            existing.push(candidate.to_string());
        }
    }
}

/// 统一模板应用实现：追加与替换共用同一份读-改-原子写逻辑。
pub(crate) fn apply_pipeline_template_at(
    root: &Path,
    steps: Vec<ProjectStepDto>,
    project_settings: Vec<String>,
    strategy: &str,
    topic: Option<String>,
    submission_mode: Option<&str>,
    submission_round: Option<u32>,
) -> Result<AppendStepsResultDto, String> {
    apply_pipeline_template_at_with_lit_source(
        root, steps, project_settings, strategy, topic, submission_mode, submission_round, None,
    )
}

pub(crate) fn apply_pipeline_template_at_with_lit_source(
    root: &Path,
    steps: Vec<ProjectStepDto>,
    project_settings: Vec<String>,
    strategy: &str,
    topic: Option<String>,
    submission_mode: Option<&str>,
    submission_round: Option<u32>,
    lit_source: Option<&str>,
) -> Result<AppendStepsResultDto, String> {
    if steps.is_empty() {
        return Err("没有可应用的步骤（模板为空）".into());
    }
    if strategy != "append" && strategy != "replace" {
        return Err(format!("模板应用策略无效：{strategy}"));
    }
    if let Some(mode) = submission_mode {
        if !SUBMISSION_MODES.contains(&mode) {
            return Err(format!("投稿分支取值无效：{mode}"));
        }
    }
    let normalized_lit_source = lit_source.map(str::trim).filter(|s| !s.is_empty());
    if let Some(src) = normalized_lit_source.filter(|src| !LIT_SOURCES.contains(src)) {
        return Err(format!("文献来源取值无效：{src}"));
    }
    let _guard = project_config_lock(root)?;
    let mut cfg = read_config_at(root).config;
    let original_cfg = cfg.clone();
    let mut result = AppendStepsResultDto {
        appended: 0,
        skipped: Vec::new(),
        renamed: Vec::new(),
    };

    if strategy == "replace" {
        let mut normalized_steps = Vec::with_capacity(steps.len());
        for mut step in steps {
            let name = step.name.trim().to_string();
            if name.is_empty() {
                return Err("替换模板包含未命名步骤".into());
            }
            if name.contains('#') {
                return Err(format!("步骤名不能包含 #：{name}；# 用于区分成员下的子任务绑定"));
            }
            if normalized_steps.iter().any(|s: &StepDto| s.name == name) {
                return Err(format!("替换模板包含重复步骤名：{name}"));
            }
            let original_workspace_name = step.workspace_name.trim().to_string();
            let mut workspace_name = original_workspace_name.clone();
            if !workspace_name.is_empty()
                && normalized_steps
                    .iter()
                    .any(|s: &StepDto| s.workspace_name == workspace_name)
            {
                let base = workspace_name.clone();
                let mut n = 2usize;
                loop {
                    let candidate = format!("{base}-{n}");
                    if !normalized_steps
                        .iter()
                        .any(|s: &StepDto| s.workspace_name == candidate)
                    {
                        workspace_name = candidate;
                        break;
                    }
                    n += 1;
                }
                result.renamed.push(WorkspaceRenameDto {
                    name: name.clone(),
                    from: original_workspace_name,
                    to: workspace_name.clone(),
                });
            }
            step.name = name;
            step.workspace_name = workspace_name;
            normalized_steps.push(step);
        }
        result.appended = normalized_steps.len();
        cfg.steps = normalized_steps;
    } else {
        for step in steps {
            let name = step.name.trim().to_string();
            if name.is_empty() {
                result.skipped.push("（未命名步骤）".to_string());
                continue;
            }
            if name.contains('#') {
                return Err(format!("步骤名不能包含 #：{name}；# 用于区分成员下的子任务绑定"));
            }
            if let Some(previous) = cfg.steps.iter().find(|s| s.name == name) {
                let missing: Vec<_> = step
                    .expected_artifacts
                    .iter()
                    .filter(|path| !previous.expected_artifacts.contains(path))
                    .collect();
                if !missing.is_empty() {
                    return Err(format!("同名步骤「{name}」交付不同，未应用模板。请改名追加或确认复用后调整输入：{}", missing.into_iter().cloned().collect::<Vec<_>>().join("、")));
                }
                result.skipped.push(name);
                continue;
            }
            let original_workspace_name = step.workspace_name.trim().to_string();
            let mut workspace_name = original_workspace_name.clone();
            if !workspace_name.is_empty()
                && cfg.steps.iter().any(|s| s.workspace_name == workspace_name)
            {
                let base = workspace_name.clone();
                let mut n = 2usize;
                loop {
                    let candidate = format!("{base}-{n}");
                    if !cfg.steps.iter().any(|s| s.workspace_name == candidate) {
                        workspace_name = candidate;
                        break;
                    }
                    n += 1;
                }
                result.renamed.push(WorkspaceRenameDto {
                    name: name.clone(),
                    from: original_workspace_name,
                    to: workspace_name.clone(),
                });
            }
            cfg.steps.push(StepDto {
                name,
                workspace_name,
                ..step
            });
            result.appended += 1;
        }
    }

    cfg.settings.retain(|line| !setting_is_placeholder(line));
    if original_cfg.steps.is_empty() {
        // 首次选择工具可覆盖旧 opt-out 留下的偏好；已有流程必须经编辑器统一改步骤。
        for candidate in project_settings
            .iter()
            .filter(|s| s.starts_with("科研工具/"))
        {
            cfg.settings
                .retain(|line| setting_parts(line).0 != setting_parts(candidate).0);
        }
    }
    merge_project_settings(&mut cfg.settings, &project_settings);
    let has_topic = topic
        .as_deref()
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false);
    let has_settings = project_settings
        .iter()
        .any(|value| !value.trim().is_empty());
    if let Some(topic) = topic.map(|x| x.trim().to_string()) {
        if !topic.is_empty() {
            cfg.topic = Some(topic);
        }
    }
    if let Some(src) = normalized_lit_source {
        cfg.lit_source = src.to_string();
    }
    // 选择模板或写入模板附带元数据都意味着启用研究流程；普通追加全部跳过且无元数据时
    // 保留原文件，避免把一次无效操作伪装成成功写入。
    let template_selected = strategy == "replace"
        || result.appended > 0
        || submission_mode.is_some()
        || normalized_lit_source.is_some()
        || has_settings
        || has_topic;
    if template_selected {
        cfg.pipeline_opt_out = false;
    }
    match submission_mode {
        Some(mode) => {
            cfg.submission_mode = Some(mode.to_string());
            cfg.submission_round = if mode == "revision" {
                Some(submission_round.unwrap_or(1).max(1))
            } else {
                None
            };
        }
        None if strategy == "replace" => {
            cfg.submission_mode = None;
            cfg.submission_round = None;
        }
        None => {}
    }
    if cfg != original_cfg {
        write_config_at(root, &cfg)?;
    }
    // 先释放 project.toml 进程与文件锁再调 write_delegation_at（其内部也会获取同一把锁，避免重入死锁）
    drop(_guard);
    // 新套入研究流程的项目自动按推荐初始化 [group.delegation]（仅当原本无步骤且尚未配置时写入；
    // 已有流程的老项目绝不擅改，保留项目群一次性确认卡）
    if original_cfg.steps.is_empty()
        && !cfg.steps.is_empty()
        && !crate::delegation::read_delegation_at(root).configured
    {
        let _ = crate::delegation::write_delegation_at(
            root,
            crate::delegation::recommended_delegation_config(),
        );
    }
    Ok(result)
}

#[tauri::command]
pub async fn apply_pipeline_template(
    project_root: String,
    steps: Vec<ProjectStepDto>,
    project_settings: Vec<String>,
    strategy: String,
    topic: Option<String>,
    submission_mode: Option<String>,
    submission_round: Option<u32>,
    lit_source: Option<String>,
) -> Result<AppendStepsResultDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root =
            ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(&project_root)))?;
        apply_pipeline_template_at_with_lit_source(
            &root,
            steps,
            project_settings,
            &strategy,
            topic,
            submission_mode.as_deref(),
            submission_round,
            lit_source.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("应用研究流程模板失败: {e}"))?
}

/// 追加实现（root 需已过项目门槛校验；测试直接调这里）。
/// 保留旧测试/内部调用名，但实现统一委托给模板应用事务，避免三处入口再次分叉。
#[cfg(test)]
pub(crate) fn append_pipeline_steps_at(
    root: &Path,
    steps: Vec<ProjectStepDto>,
) -> Result<AppendStepsResultDto, String> {
    if steps.is_empty() {
        return Err("没有可追加的步骤（模板为空）".into());
    }
    apply_pipeline_template_at(root, steps, Vec::new(), "append", None, None, None)
}

#[cfg(test)]
pub(crate) fn append_pipeline_steps_at_with_submission(
    root: &Path,
    steps: Vec<ProjectStepDto>,
    submission_mode: Option<&str>,
    submission_round: Option<u32>,
) -> Result<AppendStepsResultDto, String> {
    if steps.is_empty() {
        return Err("没有可追加的步骤（模板为空）".into());
    }
    apply_pipeline_template_at(
        root,
        steps,
        Vec::new(),
        "append",
        None,
        submission_mode,
        submission_round,
    )
}

// ===== 「不使用研究流程」显式标记（pipeline_opt_out） =====
// 与「稍后再选」（不写标记、保留模板引导）区分：true = 隐藏模板引导横幅与定时任务区块。

/// 读-改-原子写实现（root 需已过项目门槛校验；测试直接调这里）。
/// 选 true：同时清空步骤表（否则步进器还在），投稿元数据一并拿掉；
/// 资源、笔记、课题主题、工作区目录都不动。
pub(crate) fn set_pipeline_opt_out_at(root: &Path, opt_out: bool) -> Result<(), String> {
    update_config_at(root, |cfg| {
        cfg.pipeline_opt_out = opt_out;
        if opt_out {
            cfg.steps.clear();
            cfg.submission_mode = None;
            cfg.submission_round = None;
        }
        Ok((true, ()))
    })
}

pub(crate) fn set_work_mode_at(root: &Path, mode: &str) -> Result<(), String> {
    update_config_at(root, |cfg| {
        cfg.work_mode = normalize_work_mode(mode);
        Ok((true, ()))
    })
}

#[tauri::command]
pub async fn set_work_mode(project_root: String, mode: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(crate::sessions::expand_tilde(&project_root));
        set_work_mode_at(&root, &mode)
    })
    .await
    .map_err(|e| format!("写入工作方式失败: {e}"))?
}

#[tauri::command]
pub async fn set_pipeline_opt_out(project_root: String, opt_out: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root =
            ensure_task_project_root(Path::new(&crate::sessions::expand_tilde(&project_root)))?;
        set_pipeline_opt_out_at(&root, opt_out)
    })
    .await
    .map_err(|e| format!("更新研究流程标记失败: {e}"))?
}

mod config_lock;
pub(crate) use config_lock::{project_config_lock, update_config_at};

#[cfg(test)]
mod tests;
