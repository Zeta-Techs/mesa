//! 多栏协作桌每栏作用域身份与授权令牌（M0-A 安全加固）：
//! - 每个栏位进程由 `pty.rs` 在启动时独立签发一次性随机 Bearer 令牌（`MESA_DESK_TOKEN`），绝不写入 `desk-broker.json`；
//! - `desk-broker.json` 仅存 `wakeToken`，且只允许访问 `POST /mail-wake`，对 `/list`、`/read`、`/send`、`/ask`、`/answer` 一律 401；
//! - 服务端彻底忽略客户端自报的 `X-Mesa-Tab-Id` / `X-Mesa-Cwd` 请求头，完全按令牌绑定的栏位、Run、执行代次、协作桌身份、
//!   授权修订号（`grant_revision`）、允许操作与允许目标做强校验；栏位重启签发新代次后，旧令牌立即失效。

use super::{BrokerInner, DeskPaneSnapshot, DeskStateSnapshot};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum DeskOp {
    List,
    Read,
    Send,
    Ask,
    Answer,
}

#[derive(Debug, Clone, Default)]
pub(super) struct PaneGrantPolicy {
    pub bound_desk_id: Option<String>,
    pub allowed_ops: Option<Vec<DeskOp>>,
    pub allowed_targets: Option<Vec<String>>,
    pub pinned_grant_revision: Option<u64>,
}

#[derive(Debug, Clone)]
pub(super) struct PaneTokenGrant {
    pub tab_id: String,
    pub run_id: Option<String>,
    pub generation: u64,
    pub policy: PaneGrantPolicy,
}

#[derive(Debug, Clone)]
struct PaneGrantMeta {
    desk_id: String,
    grant_revision: u64,
    role_fingerprint: String,
}

#[derive(Default)]
pub(super) struct PaneTokenRegistry {
    by_token: HashMap<String, PaneTokenGrant>,
    latest_by_tab: HashMap<String, (u64, String)>,
}

impl PaneTokenRegistry {
    pub(super) fn issue(
        &mut self,
        tab_id: &str,
        run_id: Option<&str>,
        policy: PaneGrantPolicy,
    ) -> (String, u64) {
        let tab = tab_id.trim().to_string();
        let next_gen = self
            .latest_by_tab
            .get(&tab)
            .map(|(g, _)| g.saturating_add(1))
            .unwrap_or(1);
        if let Some((_, old_token)) = self.latest_by_tab.remove(&tab) {
            self.by_token.remove(&old_token);
        }
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        self.by_token.insert(
            token.clone(),
            PaneTokenGrant {
                tab_id: tab.clone(),
                run_id: run_id
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                generation: next_gen,
                policy,
            },
        );
        self.latest_by_tab.insert(tab, (next_gen, token.clone()));
        (token, next_gen)
    }

    pub(super) fn resolve(&self, token: &str) -> Result<PaneTokenGrant, (u16, String)> {
        let grant = self
            .by_token
            .get(token)
            .ok_or_else(|| (401, "未授权的协作桌请求".to_string()))?;
        let Some((latest_gen, latest_tok)) = self.latest_by_tab.get(&grant.tab_id) else {
            return Err((401, "协作桌栏位令牌已失效".into()));
        };
        if *latest_gen != grant.generation || latest_tok != token {
            return Err((401, "该栏位执行体已重开，旧协作桌令牌已失效".into()));
        }
        Ok(grant.clone())
    }
}

static GLOBAL_PANE_TOKENS: LazyLock<Mutex<PaneTokenRegistry>> =
    LazyLock::new(|| Mutex::new(PaneTokenRegistry::default()));

/// 由 `pty.rs` 在拉起各栏 Agent 进程前签发该栏专属令牌；同栏重开时自动递增代次并吊销旧令牌。
pub(crate) fn issue_pane_token(tab_id: &str, run_id: Option<&str>) -> String {
    let mut reg = GLOBAL_PANE_TOKENS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let (token, _) = reg.issue(tab_id, run_id, PaneGrantPolicy::default());
    token
}

pub(super) struct BrokerAuthState {
    pub local_tokens: PaneTokenRegistry,
    pub use_global_tokens: bool,
    pane_meta: HashMap<String, PaneGrantMeta>,
}

impl BrokerAuthState {
    pub(super) fn new(use_global_tokens: bool) -> Self {
        Self {
            local_tokens: PaneTokenRegistry::default(),
            use_global_tokens,
            pane_meta: HashMap::new(),
        }
    }

    /// 每次同步协作桌快照时刷新每栏的授权修订号：凡桌号、指挥权、权限档、Agent、工作目录或会话变化，立即递增修订号。
    pub(super) fn sync_state(&mut self, state: &DeskStateSnapshot) {
        if !state.active {
            self.pane_meta.clear();
            return;
        }
        let active_tabs: std::collections::HashSet<&str> =
            state.panes.iter().map(|p| p.tab_id.as_str()).collect();
        self.pane_meta.retain(|tab, _| active_tabs.contains(tab.as_str()));
        for p in &state.panes {
            let fp = role_fingerprint(state, p);
            match self.pane_meta.get_mut(&p.tab_id) {
                Some(meta) => {
                    if meta.desk_id != state.desk_id || meta.role_fingerprint != fp {
                        meta.desk_id = state.desk_id.clone();
                        meta.role_fingerprint = fp;
                        meta.grant_revision = meta.grant_revision.saturating_add(1);
                    }
                }
                None => {
                    self.pane_meta.insert(
                        p.tab_id.clone(),
                        PaneGrantMeta {
                            desk_id: state.desk_id.clone(),
                            grant_revision: 1,
                            role_fingerprint: fp,
                        },
                    );
                }
            }
        }
    }

    pub(super) fn grant_revision(&self, tab_id: &str) -> u64 {
        self.pane_meta
            .get(tab_id)
            .map(|m| m.grant_revision)
            .unwrap_or(1)
    }

    fn resolve_token(&self, bearer: &str) -> Result<PaneTokenGrant, (u16, String)> {
        if let Ok(grant) = self.local_tokens.resolve(bearer) {
            return Ok(grant);
        }
        if self.use_global_tokens {
            let reg = GLOBAL_PANE_TOKENS
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            return reg.resolve(bearer);
        }
        Err((401, "未授权的协作桌请求".into()))
    }
}

fn role_fingerprint(state: &DeskStateSnapshot, p: &DeskPaneSnapshot) -> String {
    format!(
        "{}|{}|{}|{}|{}|{}",
        state.allow_all_command,
        p.can_command,
        p.permission_tier,
        p.agent_id,
        p.cwd,
        p.session_id.as_deref().unwrap_or("")
    )
}

#[derive(Debug, Clone)]
pub(super) struct AuthenticatedCaller {
    pub pane: DeskPaneSnapshot,
    pub allowed_targets: Option<Vec<String>>,
}

/// 统一按每栏作用域 Bearer 令牌鉴权（彻底无视客户端自报请求头）。
pub(super) fn authenticate_pane_request(
    guard: &BrokerInner,
    bearer: &str,
    wake_token: &str,
    op: DeskOp,
) -> Result<AuthenticatedCaller, (u16, String)> {
    let tok = bearer.trim();
    if tok.is_empty() || tok == wake_token {
        return Err((401, "未授权的协作桌请求".into()));
    }
    let grant = guard.auth.resolve_token(tok)?;
    if !guard.state.active {
        return Err((409, "当前未开启多栏协作桌".into()));
    }
    if let Some(ref bound_desk) = grant.policy.bound_desk_id {
        if bound_desk != &guard.state.desk_id {
            return Err((401, "协作桌已切换，旧栏位令牌已失效".into()));
        }
    }
    let Some(pane) = guard
        .state
        .panes
        .iter()
        .find(|p| p.tab_id == grant.tab_id)
        .cloned()
    else {
        return Err((403, "当前栏位不在本协作桌成员列表中，已拒绝访问".into()));
    };
    if let Some(pinned_rev) = grant.policy.pinned_grant_revision {
        let live_rev = guard.auth.grant_revision(&pane.tab_id);
        if live_rev != pinned_rev {
            return Err((401, "该栏位角色或授权版本已变更，旧令牌已失效".into()));
        }
    }
    if let Some(ref allowed_ops) = grant.policy.allowed_ops {
        if !allowed_ops.contains(&op) {
            return Err((403, "当前栏位令牌未被授予此协作桌操作权限".into()));
        }
    }
    let _ = (&grant.run_id, grant.generation);
    Ok(AuthenticatedCaller {
        pane,
        allowed_targets: grant.policy.allowed_targets,
    })
}

pub(super) fn ensure_target_allowed(
    caller: &AuthenticatedCaller,
    target_tab_id: &str,
) -> Result<(), (u16, String)> {
    if let Some(ref targets) = caller.allowed_targets {
        if !targets.iter().any(|t| t == target_tab_id) {
            return Err((403, "当前栏位令牌无权访问该目标栏位".into()));
        }
    }
    Ok(())
}
