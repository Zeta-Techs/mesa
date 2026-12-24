import { useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { AGENTS } from "../types";
import { Modal } from "./Modal";

type Kind = "plugin" | "hook" | "memory" | "rule";

interface CliSetupItem {
  kind: Kind;
  name: string;
  detail: string;
  project: boolean;
  path: string;
  enabled: boolean;
}

interface CliSetup {
  items: CliSetupItem[];
  unreadable: string[];
}

interface CliSetupRequest {
  agentId: string;
  /** 带上当前目录就连项目级一起列 */
  cwd: string | null;
}

let request: CliSetupRequest | null = null;
const listeners = new Set<() => void>();

function setRequest(next: CliSetupRequest | null) {
  request = next;
  listeners.forEach((fn) => fn());
}

/** 打开「插件、钩子与规则」：菜单一收起就卸载，对话框挂在应用外壳上 */
export function openCliSetup(agentId: string, cwd: string | null) {
  setRequest({ agentId, cwd });
}

export function CliSetupDialogHost() {
  const current = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => request,
  );
  return current && <CliSetupDialog key={`${current.agentId} ${current.cwd}`} {...current} onClose={() => setRequest(null)} />;
}

const SECTIONS: { kind: Kind; title: string; empty: string }[] = [
  { kind: "plugin", title: "插件与扩展", empty: "没有装插件" },
  { kind: "hook", title: "钩子", empty: "没有设钩子" },
  { kind: "memory", title: "记忆与规则文件", empty: "没有找到" },
  { kind: "rule", title: "权限规则", empty: "没有单独设规则" },
];

const DECISIONS: Record<string, string> = {
  allow: "允许",
  deny: "拒绝",
  forbidden: "拒绝",
  ask: "先问",
  ask_user: "先问",
  prompt: "先问",
};

function CliSetupDialog({ agentId, cwd, onClose }: CliSetupRequest & { onClose: () => void }) {
  const [setup, setSetup] = useState<CliSetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  const label = AGENTS.find((a) => a.id === agentId)?.label ?? agentId;

  useEffect(() => {
    let stale = false;
    invoke<CliSetup>("cli_setup_overview", { agent: agentId, cwd })
      .then((s) => !stale && setSetup(s))
      .catch((e) => !stale && setError(String(e)));
    return () => {
      stale = true;
    };
  }, [agentId, cwd]);

  return (
    <Modal
      open
      size="lg"
      title={`插件、钩子与规则 · ${label}`}
      description={`只读，取自 ${label} 自己的配置文件${cwd ? "和当前项目" : ""}。`}
      onClose={onClose}
    >
      {error && <p className="text-xs text-err-text">读取失败：{error}</p>}
      {!setup && !error && <p className="text-xs text-l4">正在读取…</p>}
      {setup && (
        <div className="space-y-4 text-xs">
          {setup.unreadable.map((path) => (
            <p key={path} className="break-all text-warn-text">
              读不懂这个文件，里面的内容没有列出来：{path}
            </p>
          ))}
          {SECTIONS.map(({ kind, title, empty }) => {
            const rows = setup.items.filter((i) => i.kind === kind);
            return (
              <section key={kind} aria-label={title}>
                <h3 className="mb-1 flex items-baseline gap-1.5 text-l2">
                  {title}
                  {rows.length > 0 && <span className="text-micro tabular-nums text-l4">{rows.length}</span>}
                </h3>
                {rows.length === 0 ? (
                  <p className="text-micro text-l4">{empty}</p>
                ) : (
                  <ul className="divide-y divide-hairline rounded-lg border border-hairline">
                    {rows.map((row, i) => (
                      <li key={i} className="flex items-start gap-2 px-2.5 py-1.5">
                        <div className="min-w-0 flex-1">
                          <span className={row.enabled ? "text-l1" : "text-l4"}>
                            {kind === "rule" ? (DECISIONS[row.name] ?? row.name) : row.name}
                          </span>
                          {!row.enabled && <span className="ml-1.5 text-micro text-l4">已关闭</span>}
                          {row.detail && (
                            <p
                              className={`break-all text-micro leading-4 text-l3 ${kind === "hook" || kind === "rule" ? "font-mono" : ""}`}
                            >
                              {row.detail}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          title={row.path}
                          aria-label={`在文件夹里显示 ${row.path}`}
                          onClick={() => void revealItemInDir(row.path).catch((e) => setError(String(e)))}
                          className="shrink-0 rounded px-1.5 py-0.5 text-micro text-l4 hover:bg-hover hover:text-l1"
                        >
                          {row.project ? "项目" : "个人"}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      )}
    </Modal>
  );
}
