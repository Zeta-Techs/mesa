// 主窗口入口只懒加载启动模块再调 boot()，不静态 import 任何东西。
// 文件查看窗口懒载的预览块（FilePreviewEditor 等）与主窗口共用 md-render 等模块，Rollup 把它们放进了入口块；
// 入口块顶层就是渲染整个 App，于是打包版独立文件窗口里渲染出了整个 Mesa（2026-11-16 用户反馈，开发态不打包不复现）。
// 入口不带模块，共用模块就进不了入口块；vite.config.ts 的 entryGuardPlugin 守着「一个入口不得引到另一个入口」。
function showBootFailure(err: unknown) {
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
  try {
    (
      window as unknown as {
        __TAURI_INTERNALS__?: {
          invoke: (cmd: string, args: Record<string, string>) => Promise<unknown>;
        };
      }
    ).__TAURI_INTERNALS__
      ?.invoke("log_event", { level: "error", source: "boot", message: detail })
      .catch(() => {});
  } catch {
    // 忽略上报失败，先把界面提示画出来
  }
  const root = document.getElementById("root");
  if (!root) return;
  const dark = document.documentElement.dataset.boot === "dark";
  root.textContent = "";
  const box = document.createElement("div");
  box.style.cssText = [
    "height:100%",
    "display:flex",
    "flex-direction:column",
    "align-items:center",
    "justify-content:center",
    "gap:12px",
    "padding:32px",
    "text-align:center",
    `color:${dark ? "#e5e7eb" : "#1f2937"}`,
    "font-family:-apple-system,'SF Pro','Segoe UI Variable','Segoe UI',sans-serif",
  ].join(";");
  const title = document.createElement("p");
  title.textContent = "界面启动失败";
  title.style.cssText = "margin:0;font-size:15px;font-weight:500;";
  const pre = document.createElement("pre");
  pre.textContent = detail;
  pre.style.cssText = [
    "margin:0",
    "max-width:560px",
    "max-height:180px",
    "overflow:auto",
    "white-space:pre-wrap",
    "word-break:break-word",
    "padding:10px 12px",
    "border-radius:6px",
    "font-size:12px",
    "text-align:left",
    `background:${dark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.05)"}`,
    `color:${dark ? "#9ca3af" : "#4b5563"}`,
  ].join(";");
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = "重新加载";
  btn.style.cssText = [
    "padding:6px 14px",
    "border-radius:6px",
    "border:none",
    "cursor:pointer",
    "font-size:12px",
    `background:${dark ? "#374151" : "#e5e7eb"}`,
    `color:${dark ? "#f9fafb" : "#111827"}`,
  ].join(";");
  btn.addEventListener("click", () => location.reload());
  box.append(title, pre, btn);
  root.appendChild(box);
}

void import("./main-app")
  .then((m) => {
    try {
      sessionStorage.removeItem("ccode.devBootReload");
    } catch {
      // 忽略隐私模式等 storage 限制
    }
    m.boot();
  })
  .catch((err) => {
    // 开发态 Vite 动态重编预构建依赖时可能返回 504 Outdated Optimize Dep，自动重载一次拿最新 hash
    if (import.meta.env.DEV) {
      try {
        if (!sessionStorage.getItem("ccode.devBootReload")) {
          sessionStorage.setItem("ccode.devBootReload", "1");
          location.reload();
          return;
        }
      } catch {
        // 无法写 sessionStorage 时直接展示报错页
      }
    }
    showBootFailure(err);
  });
