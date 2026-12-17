import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Plugin as EsbuildPlugin } from "esbuild";
import { defineConfig, type Plugin, type Rollup } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/** monaco 在 WKWebView 里每次 click/keydown 会 cancel 上一次剪贴板 DeferredPromise。 */
const MONACO_CLIPBOARD_CANCEL =
  "this.webKitPendingClipboardWritePromise.cancel();";
const MONACO_CLIPBOARD_CANCEL_PATCH =
  "void this.webKitPendingClipboardWritePromise.p.catch(() => {}); this.webKitPendingClipboardWritePromise.cancel();";

function patchMonacoClipboardCancel(code: string): string | null {
  if (
    !code.includes(MONACO_CLIPBOARD_CANCEL) ||
    code.includes(MONACO_CLIPBOARD_CANCEL_PATCH)
  ) {
    return null;
  }
  return code.replace(MONACO_CLIPBOARD_CANCEL, MONACO_CLIPBOARD_CANCEL_PATCH);
}

function monacoClipboardCancelPlugin(): Plugin {
  return {
    name: "monaco-clipboard-cancel",
    transform(code, id) {
      const path = id.replace(/\\/g, "/");
      if (
        !path.includes("/monaco-editor/") ||
        !path.includes("clipboardService")
      ) {
        return undefined;
      }
      const patched = patchMonacoClipboardCancel(code);
      return patched ? { code: patched, map: null } : undefined;
    },
  };
}

function monacoClipboardCancelEsbuildPlugin(): EsbuildPlugin {
  return {
    name: "monaco-clipboard-cancel",
    setup(build) {
      build.onLoad({ filter: /clipboardService\.js$/ }, (args) => {
        if (!args.path.replace(/\\/g, "/").includes("/monaco-editor/")) {
          return;
        }
        const patched = patchMonacoClipboardCancel(
          readFileSync(args.path, "utf8"),
        );
        return patched ? { contents: patched, loader: "js" } : undefined;
      });
    },
  };
}

/**
 * 启动包守卫（2026-10-26）：入口连同它静态引入的块里不得出现 monaco / mermaid / xterm / pdfjs / mammoth / xlsx。
 * 回退过两次（v1.6 首屏 224KB → 2026-10 约 8MB）：manualChunks 把共用小件收进大 vendor 块、
 * 挂在 App 上的弹层静态引了预览组件。出现就让构建失败，改成懒加载再提交。
 * 主窗口启动模块 main-app.tsx 由入口懒加载，同样算启动包。
 * 另守一条（2026-11-16）：从一个入口出发（含懒加载）不得引到另一个入口块——入口块顶层会渲染自己的窗口，
 * 打包版独立文件窗口就因此渲染出整个 Mesa。
 */
function entryGuardPlugin(): Plugin {
  const heavyChunk = /(^|\/)(monaco|mermaid|xterm)-[^/]*\.js$/;
  const heavyModule =
    /node_modules\/(monaco-editor|mermaid|@xterm|pdfjs-dist|mammoth|xlsx|katex|highlight\.js)\//;
  return {
    name: "entry-guard",
    apply: "build",
    generateBundle(_options, bundle) {
      // 2026-11-09 起有两个入口（主窗口 index.html、桌宠 src/pet/index.html；另有文件查看窗口），每个入口都查
      const entries = Object.values(bundle).filter(
        (c): c is Rollup.OutputChunk => c.type === "chunk" && c.isEntry,
      );
      if (!entries.length) return;
      for (const entry of entries) {
        const reached = new Set<string>();
        const todo = [...entry.imports, ...entry.dynamicImports];
        while (todo.length) {
          const file = todo.pop()!;
          if (reached.has(file)) continue;
          reached.add(file);
          const chunk = bundle[file];
          if (chunk?.type !== "chunk") continue;
          if (chunk.isEntry) {
            this.error(`入口 ${entry.fileName} 会引到另一个入口块 ${file}（会在本窗口执行那个入口的顶层代码）`);
          }
          todo.push(...chunk.imports, ...chunk.dynamicImports);
        }
      }
      const boot = Object.values(bundle).filter(
        (c): c is Rollup.OutputChunk => c.type === "chunk" && /\/src\/main-app\.tsx$/.test(c.facadeModuleId ?? ""),
      );
      const seen = new Set<string>();
      const stack = [...entries, ...boot].map((e) => e.fileName);
      while (stack.length) {
        const file = stack.pop()!;
        if (seen.has(file)) continue;
        seen.add(file);
        const chunk = bundle[file];
        if (chunk?.type === "chunk") stack.push(...chunk.imports);
      }
      const bad = [...seen].flatMap((file) => {
        const chunk = bundle[file];
        if (chunk?.type !== "chunk") return [];
        if (heavyChunk.test(file)) return [file];
        return Object.keys(chunk.modules).filter((id) => heavyModule.test(id));
      });
      if (bad.length) {
        this.error(`启动包静态带上了大依赖（应懒加载）：\n  ${bad.slice(0, 8).join("\n  ")}`);
      }
    },
  };
}

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;
// 工作区（git worktree）或第二 clone 里跑第二个实例时，用注入的 CCODE_PORT 避免与主实例撞端口
// 默认 17575：Codex 桌面版的 NetworkService 会占用 Tauri 惯例端口 1420（本机实测冲突）
// 注意：CCODE_PORT 只改 vite 监听端口；tauri dev 加载的 devUrl（tauri.conf.json，固定
// 17575）不支持环境变量。第二实例不要临时拼 --config，直接用入库的固定配置：
// npm run tauri:dev:17576（窗口标题带「 :17576」后缀，验收按标题+端口区分实例）
// @ts-expect-error process is a nodejs global
const port = Number(process.env.CCODE_PORT ?? 17575);

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss(), monacoClipboardCancelPlugin(), entryGuardPlugin()],
  resolve: {
    // 应用里的 `@tauri-apps/api/core` 指到薄包装：后台调用失败时记进 Mesa 出错记录（src/tauri-core-shim.ts）。
    // 只认这一个精确路径；包装自己按相对路径引原模块，不会绕回来
    alias: [
      {
        find: /^@tauri-apps\/api\/core$/,
        replacement: fileURLToPath(new URL("./src/tauri-core-shim.ts", import.meta.url)),
      },
    ],
  },
  optimizeDeps: {
    esbuildOptions: {
      plugins: [monacoClipboardCancelEsbuildPlugin()],
    },
  },

  build: {
    reportCompressedSize: false,
    rollupOptions: {
      // 桌宠小窗与独立文件查看窗口各自一个入口：不载主窗口那一整套
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        pet: fileURLToPath(new URL("./src/pet/index.html", import.meta.url)),
        fileViewer: fileURLToPath(new URL("./src/file-viewer/index.html", import.meta.url)),
      },
      output: {
        // 大依赖拆独立 vendor chunk：首屏只载 react + 当前页，
        // xterm 随终端页懒加载，monaco 随文件预览懒加载
        manualChunks(id: string) {
          // 入口和懒加载块都要用的小件单独成块：manualChunks 会把大 vendor 块的依赖一起收进去，
          // 入口为了 __vitePreload 静态带上整个 monaco、为了 dompurify 带上整个 mermaid
          //（2026-10-26 实测启动时多载约 6.5MB，见 architecture §10 当日「操作流畅性一批」）
          // modulepreload-polyfill 三个入口共用：不收进来会被并进 mermaid 的小块，三个窗口启动都带上整个 mermaid
          if (id.includes("vite/preload-helper") || id.includes("vite/modulepreload-polyfill") || id.includes("commonjsHelpers")) {
            return "runtime";
          }
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("node_modules/dompurify/")) return "dompurify";
          if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return "react";
          if (id.includes("node_modules/@xterm/")) return "xterm";
          if (id.includes("node_modules/monaco-editor/")) {
            // 语言定义/语言服务由 monaco 内部动态 import 按需加载，保持独立小 chunk
            if (/monaco-editor\/esm\/vs\/(languages|language)\//.test(id)) {
              return undefined;
            }
            return "monaco";
          }
          if (id.includes("node_modules/mermaid") || id.includes("node_modules/@mermaid-js/")) {
            return "mermaid";
          }
          return undefined;
        },
      },
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: port + 1,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
