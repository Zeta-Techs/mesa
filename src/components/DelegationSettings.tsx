import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, Lock, PauseCircle, PlayCircle, ShieldCheck } from "lucide-react";
import {
  DELEGATION_HARD_CAPS_LINE,
  DELEGATION_ITEMS,
  toggleDelegationKind,
  type DelegationConfigDto,
} from "../delegation";
import { toast } from "../toast";
import { compactPrimaryActionClass, secondaryActionClass } from "./PageFrame";

/**
 * 成员页签里的「负责人授权清单」（docs/design-expert-roster.md §8.3 / §18.3，P2）：
 * - 老项目未配置时给出清晰说明与一键「按推荐开启」；
 * - 三档分清：默认自己办（可关）、默认要你点（可放开，含 K4 撞额度自动重开）、永远要你点（锁死不可放开）；
 * - 右上角带「暂停自动 / 恢复自动」项目级总开关，下方固定列出硬编码封顶与底线。
 */
export default function DelegationSettings({
  projectRoot,
  collapsible = false,
  onChanged,
}: {
  projectRoot: string;
  /** 是否默认收成一行状态条，点「展开调整」后再展开完整清单 */
  collapsible?: boolean;
  onChanged?: () => void;
}) {
  const [cfg, setCfg] = useState<DelegationConfigDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(!collapsible);

  const load = useCallback(async () => {
    try {
      const next = await invoke<DelegationConfigDto>("delegation_read", { projectRoot });
      setCfg(next);
    } catch {
      setCfg(null);
    }
  }, [projectRoot]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(next: DelegationConfigDto, msg?: string) {
    setBusy(true);
    try {
      const saved = await invoke<DelegationConfigDto>("delegation_write", {
        projectRoot,
        config: next,
      });
      setCfg(saved);
      onChanged?.();
      if (msg) toast(msg, "success");
    } catch (reason) {
      toast(`保存授权清单失败：${String(reason)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleActivateRecommended() {
    setBusy(true);
    try {
      const saved = await invoke<DelegationConfigDto>("delegation_activate_recommended", {
        projectRoot,
      });
      setCfg(saved);
      onChanged?.();
      toast("已按推荐开启负责人授权清单", "success");
    } catch (reason) {
      toast(`开启授权清单失败：${String(reason)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function handleTogglePaused() {
    if (!cfg) return;
    setBusy(true);
    try {
      const saved = await invoke<DelegationConfigDto>("delegation_toggle_paused", {
        projectRoot,
        paused: !cfg.paused,
      });
      setCfg(saved);
      onChanged?.();
    } catch (reason) {
      toast(`切换暂停自动失败：${String(reason)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  if (!cfg) return null;

  const defaultAuto = DELEGATION_ITEMS.filter((i) => i.tier === "default_auto");
  const optIn = DELEGATION_ITEMS.filter((i) => i.tier === "opt_in");
  const alwaysAsk = DELEGATION_ITEMS.filter((i) => i.tier === "always_ask");
  const showBody = !collapsible || expanded;

  return (
    <section
      aria-label="负责人授权清单"
      className="mt-6 rounded-xl border border-hairline px-4 py-3 text-xs"
    >
      <div
        className={`flex flex-wrap items-center justify-between gap-2 ${
          showBody ? "border-b border-hairline pb-3" : ""
        }`}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <ShieldCheck size={14} strokeWidth={1.8} className="shrink-0 text-cta" aria-hidden="true" />
            <h3 className="text-sm font-medium text-l1">负责人授权清单</h3>
            {!cfg.configured ? (
              <span className="rounded-full bg-inset px-2 py-0.5 text-micro text-l3">
                未开启 · 当前全部手动
              </span>
            ) : cfg.paused ? (
              <span className="rounded-full bg-warn-bg px-2 py-0.5 text-micro font-medium text-warn-text">
                已暂停自动
              </span>
            ) : (
              <span className="rounded-full bg-inset px-2 py-0.5 text-micro text-l3">
                已开启 · {cfg.autoAllowed.length} 项自动
              </span>
            )}
          </div>
          <p className="mt-0.5 text-micro text-l3">
            由 Mesa 按步骤类型自动处理低风险小事；任何改动进项目仍必须由你评审并点击「保存进项目」。
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {!cfg.configured ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleActivateRecommended()}
              className={compactPrimaryActionClass}
            >
              按推荐开启
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleTogglePaused()}
              className={`${secondaryActionClass} inline-flex items-center gap-1`}
            >
              {cfg.paused ? (
                <>
                  <PlayCircle size={13} strokeWidth={1.8} aria-hidden="true" />
                  <span>恢复自动</span>
                </>
              ) : (
                <>
                  <PauseCircle size={13} strokeWidth={1.8} aria-hidden="true" />
                  <span>暂停自动</span>
                </>
              )}
            </button>
          )}
          {collapsible && (
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={expanded ? "收起负责人授权清单" : "展开负责人授权清单"}
              onClick={() => setExpanded((v) => !v)}
              className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-micro text-l3 transition-colors hover:bg-hover hover:text-l1"
            >
              <span>{expanded ? "收起" : "展开调整"}</span>
              <ChevronDown
                size={12}
                strokeWidth={1.8}
                className={`transition-transform ${expanded ? "rotate-180" : ""}`}
                aria-hidden="true"
              />
            </button>
          )}
        </div>
      </div>

      {showBody && (
        <>
      <div className="mt-3 grid grid-cols-1 gap-4 md:grid-cols-2">
        <div>
          <p className="mb-1.5 text-micro font-medium text-l3">
            默认可自己办（随时可关回「要你点」）
          </p>
          <ul className="space-y-1.5">
            {defaultAuto.map((item) => {
              const checked = cfg.configured && cfg.autoAllowed.includes(item.kind);
              return (
                <li
                  key={item.kind}
                  className="flex items-start gap-2 rounded-lg border border-hairline px-2.5 py-2"
                >
                  <input
                    type="checkbox"
                    id={`deleg-${item.kind}`}
                    disabled={busy}
                    checked={checked}
                    onChange={(e) =>
                      void save(toggleDelegationKind(cfg, item.kind, e.target.checked))
                    }
                    className="mt-0.5 shrink-0 accent-cta"
                  />
                  <label htmlFor={`deleg-${item.kind}`} className="min-w-0 flex-1 cursor-pointer">
                    <span className="block font-medium text-l1">{item.label}</span>
                    <span className="block text-micro text-l4">{item.hint}</span>
                  </label>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="space-y-3">
          <div>
            <p className="mb-1.5 text-micro font-medium text-l3">
              默认要你点（可按需勾选放开）
            </p>
            <ul className="space-y-1.5">
              {optIn.map((item) => {
                const checked = cfg.configured && cfg.autoAllowed.includes(item.kind);
                return (
                  <li
                    key={item.kind}
                    className="flex items-start gap-2 rounded-lg border border-hairline px-2.5 py-2"
                  >
                    <input
                      type="checkbox"
                      id={`deleg-${item.kind}`}
                      disabled={busy}
                      checked={checked}
                      onChange={(e) =>
                        void save(toggleDelegationKind(cfg, item.kind, e.target.checked))
                      }
                      className="mt-0.5 shrink-0 accent-cta"
                    />
                    <label htmlFor={`deleg-${item.kind}`} className="min-w-0 flex-1 cursor-pointer">
                      <span className="block font-medium text-l1">{item.label}</span>
                      <span className="block text-micro text-l4">{item.hint}</span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </div>

          <div>
            <p className="mb-1.5 text-micro font-medium text-l3">
              永远要你点（锁死不可放开）
            </p>
            <ul className="space-y-1">
              {alwaysAsk.map((item) => (
                <li
                  key={item.kind}
                  className="flex items-start gap-2 rounded-lg border border-dashed border-hairline px-2.5 py-1.5 text-l3"
                >
                  <Lock size={12} strokeWidth={1.8} className="mt-0.5 shrink-0 text-l4" aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <span className="font-medium text-l2">{item.label}</span>
                    <span className="ml-1.5 text-micro text-l4">{item.hint}</span>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>

      <p className="mt-3 border-t border-hairline pt-2.5 text-micro text-l4">
        {DELEGATION_HARD_CAPS_LINE}
      </p>
        </>
      )}
    </section>
  );
}
