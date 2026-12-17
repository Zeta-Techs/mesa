//! 统一 HTTP 出站客户端与线路路由策略表。
//!
//! 把此前分散在 16 个文件里的出站代理读取、NO_PROXY 应用与 `reqwest::Client` 构建收敛到一处，
//! 按连接池复用 TLS 会话，并在设置变更后自动切换到新代理配置：
//! - [`Route::Gateway`]：中转网关 API / 模型列表 / 余额查询——默认不挂设置页全局出网代理（防国内中转被海外代理绕路中断），支持失败后调 [`configured_proxy_client`] 回落；
//! - [`Route::Outbound`]：海外公共数据源（`models.dev`、GitHub Release/Zipball、Crossref、期刊指标库）——若「设置 → 网络 → 出网代理」填了合法代理则自动挂载（同时携带 `outbound_no_proxy`）；
//! - [`Route::ProcessEnv`]：严格沿用 Mesa 进程环境（与未注入出网代理的 CLI 子进程保持同一网络视图，如 `grok_login` 预检、飞书长连接接入点）；
//! - [`Route::Loopback`]：本机进程回环通信（`127.0.0.1` / `localhost`），强制 `.no_proxy()` 绝不经过任何系统或环境代理。
//!
//! 任何线路都**不读操作系统代理设置**：reqwest 0.13 开着 `system-proxy` 时默认会套用 macOS / Windows 系统代理，
//! 会把本该直连的国内网关送进本机全局代理。没显式配代理的客户端一律经 [`with_env_proxies`]，
//! 只认进程环境变量 `HTTP(S)_PROXY` / `ALL_PROXY` / `NO_PROXY`（与升级前 reqwest 0.12 关闭系统代理特性时一致）。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 15_000;
const POOL_CACHE_CAP: usize = 24;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Route {
    /// API 网关直连优先（不主动套全局出网代理）
    Gateway,
    /// 授权绑定的单次投递，不跟随重定向或协议级自动重试。
    BoundedGateway,
    /// 优先挂载「设置 → 网络 → 出网代理」（含不走代理列表）
    Outbound,
    /// 与进程环境保持一致
    ProcessEnv,
    /// 本机回环强制 `.no_proxy()`
    Loopback,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ClientKey {
    route: Route,
    proxy: Option<String>,
    no_proxy: Option<String>,
    connect_ms: u64,
    total_ms: Option<u64>,
    user_agent: Option<&'static str>,
}

fn client_pool() -> &'static Mutex<HashMap<ClientKey, reqwest::Client>> {
    static POOL: OnceLock<Mutex<HashMap<ClientKey, reqwest::Client>>> = OnceLock::new();
    POOL.get_or_init(Default::default)
}

/// 幂等安装进程级 `rustls` ring 加密后端（配合 `reqwest` 的 `rustls-no-provider`，免引入需要 CMake/NASM 的 `aws-lc-rs`）。
pub fn ensure_crypto_provider() {
    static INIT: OnceLock<()> = OnceLock::new();
    INIT.get_or_init(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// 供需要自定义 `redirect::Policy` 或单次特殊参数的模块构造 `reqwest::ClientBuilder`，自动确保加密后端已就绪。
/// 已按 [`with_env_proxies`] 只挂进程环境代理；调用方要换成显式代理时先 `.no_proxy()` 清空再 `.proxy(..)`，
/// 否则环境代理排在前面会先命中。
pub(crate) fn client_builder() -> reqwest::ClientBuilder {
    ensure_crypto_provider();
    with_env_proxies(reqwest::Client::builder())
}

/// 进程环境变量里的代理配置，取值次序与 hyper-util `Matcher::from_env` 一致：
/// 大写优先、变量存在即算（空串表示不走代理）、CGI 环境忽略 `HTTP_PROXY`、未单设时回落 `ALL_PROXY`。
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct EnvProxyConfig {
    http: Option<String>,
    https: Option<String>,
    no_proxy: Option<String>,
}

impl EnvProxyConfig {
    fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Self {
        let first = |names: &[&str]| {
            names
                .iter()
                .find_map(|n| get(n))
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        let all = first(&["ALL_PROXY", "all_proxy"]);
        let http = if get("REQUEST_METHOD").is_some() {
            None
        } else {
            first(&["HTTP_PROXY", "http_proxy"])
        };
        let https = first(&["HTTPS_PROXY", "https_proxy"]);
        Self {
            http: http.or_else(|| all.clone()),
            https: https.or(all),
            no_proxy: first(&["NO_PROXY", "no_proxy"]),
        }
    }

    fn from_process_env() -> Self {
        Self::from_lookup(|k| std::env::var(k).ok())
    }
}

/// 关掉 reqwest 的系统代理自动探测，只挂进程环境变量里的代理。
pub(crate) fn with_env_proxies(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    apply_env_proxies(builder, &EnvProxyConfig::from_process_env())
}

fn apply_env_proxies(
    builder: reqwest::ClientBuilder,
    cfg: &EnvProxyConfig,
) -> reqwest::ClientBuilder {
    let mut builder = builder.no_proxy();
    let no = cfg.no_proxy.as_deref().and_then(reqwest::NoProxy::from_string);
    if let Some(p) = cfg.https.as_deref().and_then(|u| reqwest::Proxy::https(u).ok()) {
        builder = builder.proxy(p.no_proxy(no.clone()));
    }
    if let Some(p) = cfg.http.as_deref().and_then(|u| reqwest::Proxy::http(u).ok()) {
        builder = builder.proxy(p.no_proxy(no));
    }
    builder
}

/// 读取用户在「设置 → 网络」里配置的合法 `(outbound_proxy, outbound_no_proxy)`。
/// 单元测试（`cfg!(test)`）下固定返回 `None`，确保测试可复现且不受本机用户设置干扰。
pub(crate) fn configured_outbound_proxy_pair() -> Option<(String, Option<String>)> {
    if cfg!(test) {
        return None;
    }
    let s = crate::settings::read_current();
    let proxy = s
        .outbound_proxy
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty() && crate::settings::validate_outbound_proxy(p).is_ok())?
        .to_string();
    let no_proxy = s
        .outbound_no_proxy
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    Some((proxy, no_proxy))
}

/// 仅返回当前有效的出网代理 URL（供提示文案或显式分支判断）。
pub(crate) fn configured_outbound_proxy() -> Option<String> {
    configured_outbound_proxy_pair().map(|(p, _)| p)
}

/// 按线路策略与超时参数获取可复用的长连接 `reqwest::Client`。
pub(crate) fn client_custom(
    route: Route,
    connect_timeout: Option<Duration>,
    total_timeout: Option<Duration>,
    user_agent: Option<&'static str>,
) -> Result<reqwest::Client, String> {
    let (proxy, no_proxy) = match route {
        Route::Outbound => configured_outbound_proxy_pair()
            .map(|(p, np)| (Some(p), np))
            .unwrap_or((None, None)),
        Route::Gateway | Route::BoundedGateway | Route::ProcessEnv | Route::Loopback => (None, None),
    };
    get_or_build_client(ClientKey {
        route,
        proxy,
        no_proxy,
        connect_ms: connect_timeout.map_or(DEFAULT_CONNECT_TIMEOUT_MS, |d| d.as_millis() as u64),
        total_ms: total_timeout.map(|d| d.as_millis() as u64),
        user_agent,
    })
}

/// 按线路策略与总超时获取复用客户端（默认 15s 连接超时）。
pub(crate) fn client(route: Route, total_timeout: Option<Duration>) -> Result<reqwest::Client, String> {
    client_custom(route, None, total_timeout, None)
}

/// 仅当设置里确实配置了合法出网代理时返回挂载该代理的复用客户端（供 `direct_llm` / `image_gen` 直连失败回落）。
pub(crate) fn configured_proxy_client(
    total_timeout: Option<Duration>,
) -> Result<Option<reqwest::Client>, String> {
    let Some((proxy, no_proxy)) = configured_outbound_proxy_pair() else {
        return Ok(None);
    };
    get_or_build_client(ClientKey {
        route: Route::Outbound,
        proxy: Some(proxy),
        no_proxy,
        connect_ms: DEFAULT_CONNECT_TIMEOUT_MS,
        total_ms: total_timeout.map(|d| d.as_millis() as u64),
        user_agent: None,
    })
    .map(Some)
}

fn get_or_build_client(key: ClientKey) -> Result<reqwest::Client, String> {
    ensure_crypto_provider();
    if let Some(hit) = client_pool()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&key)
        .cloned()
    {
        return Ok(hit);
    }

    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_millis(key.connect_ms))
        .pool_idle_timeout(Duration::from_secs(60))
        .pool_max_idle_per_host(8)
        .tcp_keepalive(Duration::from_secs(30));

    if let Some(ms) = key.total_ms {
        builder = builder.timeout(Duration::from_millis(ms));
    }
    if let Some(ua) = key.user_agent {
        builder = builder.user_agent(ua);
    }
    match key.route {
        Route::Loopback => {
            builder = builder.no_proxy();
        }
        Route::Outbound if key.proxy.is_some() => {
            let p = key.proxy.as_deref().unwrap_or_default();
            builder = builder.no_proxy().proxy(crate::settings::build_reqwest_proxy(
                p,
                key.no_proxy.as_deref(),
            )?);
        }
        Route::BoundedGateway => {
            builder = with_env_proxies(builder)
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never());
        }
        Route::Outbound | Route::Gateway | Route::ProcessEnv => {
            builder = with_env_proxies(builder);
        }
    }

    let built = builder
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))?;

    let mut guard = client_pool()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if guard.len() >= POOL_CACHE_CAP {
        guard.clear();
    }
    guard.insert(key, built.clone());
    Ok(built)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_pool_builds_and_reuses_clients_across_all_routes() {
        let g1 = client(Route::Gateway, Some(Duration::from_secs(10))).unwrap();
        let g2 = client(Route::Gateway, Some(Duration::from_secs(10))).unwrap();
        let lo = client(Route::Loopback, Some(Duration::from_secs(5))).unwrap();
        let ob = client_custom(
            Route::Outbound,
            Some(Duration::from_secs(5)),
            Some(Duration::from_secs(20)),
            Some("Mesa-Test/1.0"),
        )
        .unwrap();
        // 确认 reqwest 0.13 + rustls ring provider 能正常构造 HTTPS 请求而不 panic
        let req = g1.get("https://example.com").build().unwrap();
        assert_eq!(req.url().as_str(), "https://example.com/");
        let _ = (g2, lo, ob);
        assert_eq!(configured_outbound_proxy(), None);
    }

    fn lookup(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |k| map.get(k).cloned()
    }

    #[test]
    fn env_proxy_config_follows_hyper_util_precedence() {
        assert_eq!(EnvProxyConfig::from_lookup(lookup(&[])), EnvProxyConfig::default());

        let all = EnvProxyConfig::from_lookup(lookup(&[("all_proxy", "socks5://127.0.0.1:1080")]));
        assert_eq!(all.http.as_deref(), Some("socks5://127.0.0.1:1080"));
        assert_eq!(all.https.as_deref(), Some("socks5://127.0.0.1:1080"));

        let split = EnvProxyConfig::from_lookup(lookup(&[
            ("HTTPS_PROXY", "http://a:1"),
            ("https_proxy", "http://b:2"),
            ("ALL_PROXY", "http://c:3"),
            ("NO_PROXY", "localhost,.cn"),
        ]));
        assert_eq!(split.https.as_deref(), Some("http://a:1"));
        assert_eq!(split.http.as_deref(), Some("http://c:3"));
        assert_eq!(split.no_proxy.as_deref(), Some("localhost,.cn"));

        // 变量存在但为空 = 明确不走代理，不回落小写或 ALL_PROXY
        let blank = EnvProxyConfig::from_lookup(lookup(&[("HTTPS_PROXY", " "), ("https_proxy", "http://b:2")]));
        assert_eq!(blank.https, None);

        // CGI 环境下 HTTP_PROXY 可被请求头伪造，按惯例忽略
        let cgi = EnvProxyConfig::from_lookup(lookup(&[("REQUEST_METHOD", "GET"), ("HTTP_PROXY", "http://x:1")]));
        assert_eq!(cgi.http, None);
    }

    #[test]
    fn clients_without_explicit_proxy_never_pick_up_os_system_proxy() {
        ensure_crypto_provider();
        // 对照：reqwest 0.13 默认会自动挂系统代理匹配器（不管本机是否开了系统代理）
        let auto = reqwest::Client::builder().build().unwrap();
        assert!(format!("{auto:?}").contains("proxies"));

        // 环境里没代理变量时：不挂任何代理，国内网关直连
        let direct = apply_env_proxies(reqwest::Client::builder(), &EnvProxyConfig::default())
            .build()
            .unwrap();
        assert!(!format!("{direct:?}").contains("proxies"), "{direct:?}");

        // 环境里有代理变量时：只挂环境代理
        let cfg = EnvProxyConfig {
            https: Some("http://127.0.0.1:7897".into()),
            ..Default::default()
        };
        let env = apply_env_proxies(reqwest::Client::builder(), &cfg).build().unwrap();
        let dbg = format!("{env:?}");
        assert!(dbg.contains("proxies") && dbg.contains("7897"), "{dbg}");
    }
}
