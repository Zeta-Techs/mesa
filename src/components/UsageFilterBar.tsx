/**
 * 用量页 Agent 与项目筛选自绘浮层（替代系统原生 <select>）：
 * - 视觉统一使用 Mesa `.ccode-float-surface` 暗/浅自适应浮层，不再弹出系统亮蓝色菜单；
 * - Agent 筛选每行展示各家真实图标与当前时段会话数；
 * - 项目筛选支持关键词检索，并自动按「我的项目 / 随手聊（合并全部 scratch*）/ 其他目录（默认折叠）」分组。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, Folder, MessageSquare, Search } from "lucide-react";
import { AGENTS } from "../types";
import { IS_WINDOWS } from "../hotkeys";
import { createImeLock } from "../ime-guard";
import {
  groupUsageProjectFilters,
  projectFilterLabel,
  SCRATCH_PROJECT_FILTER,
  type UsageProjectFilterOption,
} from "../usage-analytics";
import AgentIcon from "./AgentIcon";

const agentLabel = (id: string) => AGENTS.find((a) => a.id === id)?.label ?? id;

export default function UsageFilterBar({
  availableAgents,
  availableProjects,
  registeredProjects,
  agentSessions,
  filterAgent,
  filterProject,
  onChangeAgent,
  onChangeProject,
}: {
  availableAgents: readonly string[];
  availableProjects: readonly string[];
  registeredProjects: readonly { path: string; name: string }[];
  /** 可选：各 Agent 在当前未筛选或当前范围内的会话数 */
  agentSessions?: ReadonlyMap<string, number>;
  filterAgent: string;
  filterProject: string;
  onChangeAgent: (next: string) => void;
  onChangeProject: (next: string) => void;
}) {
  const [openMenu, setOpenMenu] = useState<null | "agent" | "project">(null);
  const [projectQuery, setProjectQuery] = useState("");
  const [otherExpanded, setOtherExpanded] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);
  const imeRef = useRef(createImeLock());

  useEffect(() => () => imeRef.current.dispose(), []);

  useEffect(() => {
    if (!openMenu) {
      setProjectQuery("");
      return;
    }
    const onDown = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (imeRef.current.blocksKey(e)) return;
        e.stopPropagation();
        setOpenMenu(null);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [openMenu]);

  const grouped = useMemo(
    () => groupUsageProjectFilters(availableProjects, registeredProjects, IS_WINDOWS),
    [availableProjects, registeredProjects],
  );

  const q = projectQuery.trim().toLowerCase();
  const matchesQuery = (opt: UsageProjectFilterOption) =>
    !q ||
    opt.label.toLowerCase().includes(q) ||
    (opt.subtitle ? opt.subtitle.toLowerCase().includes(q) : false);

  const filteredRegistered = useMemo(
    () => grouped.registered.filter(matchesQuery),
    [grouped.registered, q],
  );
  const filteredOther = useMemo(
    () => grouped.other.filter(matchesQuery),
    [grouped.other, q],
  );
  const showScratchRow =
    (grouped.hasScratch || filterProject === SCRATCH_PROJECT_FILTER) &&
    (!q || "随手聊".includes(q) || "scratch".includes(q));

  const totalProjectItems =
    grouped.registered.length + grouped.other.length + (grouped.hasScratch ? 1 : 0);
  const showProjectSearch = totalProjectItems >= 5;
  const activeInOther = grouped.other.some((o) => o.value === filterProject);
  const otherOpen = Boolean(q) || otherExpanded || activeInOther;

  const showAgentPicker = availableAgents.length > 1 || Boolean(filterAgent);
  const showProjectPicker = totalProjectItems > 1 || Boolean(filterProject);

  if (!showAgentPicker && !showProjectPicker) return null;

  const activeProjectTitle = filterProject
    ? projectFilterLabel(filterProject, registeredProjects, IS_WINDOWS)
    : "全部项目";

  return (
    <div ref={barRef} className="inline-flex flex-wrap items-center gap-2">
      {showAgentPicker && (
        <div className="relative">
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={openMenu === "agent"}
            aria-label="按 Agent 筛选用量"
            onClick={() => setOpenMenu((m) => (m === "agent" ? null : "agent"))}
            className={`inline-flex h-7 max-w-[11rem] items-center gap-1.5 rounded-md border px-2 text-xs transition-colors ${
              filterAgent || openMenu === "agent"
                ? "border-l3 bg-seg-sel text-l1"
                : "border-field bg-canvas text-l2 hover:bg-hover hover:text-l1"
            }`}
          >
            {filterAgent && (
              <AgentIcon agent={filterAgent} label={agentLabel(filterAgent)} size={13} />
            )}
            <span className="min-w-0 truncate">
              {filterAgent ? agentLabel(filterAgent) : "全部 Agent"}
            </span>
            <ChevronDown
              size={12}
              strokeWidth={1.8}
              aria-hidden="true"
              className={`shrink-0 text-l4 transition-transform ${
                openMenu === "agent" ? "rotate-180" : ""
              }`}
            />
          </button>

          {openMenu === "agent" && (
            <div
              role="menu"
              aria-label="按 Agent 筛选"
              className="ccode-float-surface ccode-menu-surface absolute left-0 top-full z-30 mt-1.5 min-w-[12.5rem] max-w-[16rem] rounded-xl border border-field p-1.5 text-xs"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onChangeAgent("");
                  setOpenMenu(null);
                }}
                className={`flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors ${
                  !filterAgent ? "bg-seg-sel text-l1" : "text-l2 hover:bg-hover hover:text-l1"
                }`}
              >
                <span className="min-w-0 flex-1 truncate">全部 Agent</span>
                {!filterAgent && <Check size={12} strokeWidth={2} className="shrink-0 text-l3" aria-hidden="true" />}
              </button>
              <div className="my-1 h-px bg-hairline" />
              <div className="ccode-chat-scroll max-h-60 space-y-0.5 overflow-y-auto">
                {availableAgents.map((ag) => {
                  const active = filterAgent === ag;
                  const count = agentSessions?.get(ag);
                  return (
                    <button
                      key={ag}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onChangeAgent(ag);
                        setOpenMenu(null);
                      }}
                      className={`flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors ${
                        active ? "bg-seg-sel text-l1" : "text-l2 hover:bg-hover hover:text-l1"
                      }`}
                    >
                      <AgentIcon agent={ag} label={agentLabel(ag)} size={14} />
                      <span className="min-w-0 flex-1 truncate">{agentLabel(ag)}</span>
                      {count != null && count > 0 && (
                        <span className="shrink-0 font-mono text-micro tabular-nums text-l4">
                          {count}
                        </span>
                      )}
                      {active && (
                        <Check size={12} strokeWidth={2} className="shrink-0 text-l3" aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {showProjectPicker && (
        <div className="relative">
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={openMenu === "project"}
            aria-label="按项目筛选用量"
            title={filterProject && filterProject !== SCRATCH_PROJECT_FILTER ? filterProject : undefined}
            onClick={() => setOpenMenu((m) => (m === "project" ? null : "project"))}
            className={`inline-flex h-7 max-w-[13rem] items-center gap-1.5 rounded-md border px-2 text-xs transition-colors ${
              filterProject || openMenu === "project"
                ? "border-l3 bg-seg-sel text-l1"
                : "border-field bg-canvas text-l2 hover:bg-hover hover:text-l1"
            }`}
          >
            {filterProject === SCRATCH_PROJECT_FILTER ? (
              <MessageSquare size={12} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
            ) : (
              <Folder size={12} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
            )}
            <span className="min-w-0 truncate">{activeProjectTitle}</span>
            <ChevronDown
              size={12}
              strokeWidth={1.8}
              aria-hidden="true"
              className={`shrink-0 text-l4 transition-transform ${
                openMenu === "project" ? "rotate-180" : ""
              }`}
            />
          </button>

          {openMenu === "project" && (
            <div
              role="menu"
              aria-label="按项目筛选"
              className="ccode-float-surface ccode-menu-surface absolute left-0 top-full z-30 mt-1.5 flex max-h-80 w-64 flex-col overflow-hidden rounded-xl border border-field p-1.5 text-xs"
            >
              {showProjectSearch && (
                <div className="ccode-search-shell mb-1.5 flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-field bg-canvas px-2 transition-colors focus-within:border-l3">
                  <Search size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0 text-l4" />
                  <input
                    autoFocus
                    value={projectQuery}
                    onChange={(e) => setProjectQuery(e.target.value)}
                    onCompositionStart={imeRef.current.onCompositionStart}
                    onCompositionEnd={imeRef.current.onCompositionEnd}
                    placeholder="搜索项目或目录…"
                    aria-label="搜索项目"
                    className="min-w-0 flex-1 bg-transparent text-xs text-l1 outline-none placeholder:text-l4"
                  />
                </div>
              )}

              <div className="ccode-chat-scroll min-h-0 flex-1 space-y-1 overflow-y-auto">
                {!q && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onChangeProject("");
                      setOpenMenu(null);
                    }}
                    className={`flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors ${
                      !filterProject ? "bg-seg-sel text-l1" : "text-l2 hover:bg-hover hover:text-l1"
                    }`}
                  >
                    <span className="min-w-0 flex-1 truncate">全部项目</span>
                    {!filterProject && (
                      <Check size={12} strokeWidth={2} className="shrink-0 text-l3" aria-hidden="true" />
                    )}
                  </button>
                )}

                {filteredRegistered.length > 0 && (
                  <div className="pt-0.5">
                    <div className="px-2 pb-0.5 text-micro font-medium text-l4">我的项目</div>
                    <div className="space-y-0.5">
                      {filteredRegistered.map((item) => {
                        const active = filterProject === item.value;
                        return (
                          <button
                            key={item.value}
                            type="button"
                            role="menuitem"
                            title={item.subtitle}
                            onClick={() => {
                              onChangeProject(item.value);
                              setOpenMenu(null);
                            }}
                            className={`flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors ${
                              active ? "bg-seg-sel text-l1" : "text-l2 hover:bg-hover hover:text-l1"
                            }`}
                          >
                            <Folder size={12.5} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
                            <span className="min-w-0 flex-1 truncate">{item.label}</span>
                            {active && (
                              <Check size={12} strokeWidth={2} className="shrink-0 text-l3" aria-hidden="true" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {showScratchRow && (
                  <div className="pt-0.5">
                    {filteredRegistered.length > 0 && <div className="my-1 h-px bg-hairline" />}
                    <button
                      type="button"
                      role="menuitem"
                      title="合并统计所有随手聊临时目录"
                      onClick={() => {
                        onChangeProject(SCRATCH_PROJECT_FILTER);
                        setOpenMenu(null);
                      }}
                      className={`flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors ${
                        filterProject === SCRATCH_PROJECT_FILTER
                          ? "bg-seg-sel text-l1"
                          : "text-l2 hover:bg-hover hover:text-l1"
                      }`}
                    >
                      <MessageSquare size={12.5} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">随手聊</span>
                      {filterProject === SCRATCH_PROJECT_FILTER && (
                        <Check size={12} strokeWidth={2} className="shrink-0 text-l3" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                )}

                {filteredOther.length > 0 && (
                  <div className="pt-0.5">
                    <div className="my-1 h-px bg-hairline" />
                    {!q ? (
                      <button
                        type="button"
                        onClick={() => setOtherExpanded((v) => !v)}
                        className="flex h-6 w-full items-center gap-1 rounded-md px-2 text-left text-micro text-l4 transition-colors hover:bg-hover hover:text-l2"
                      >
                        <ChevronRight
                          size={11}
                          strokeWidth={1.8}
                          aria-hidden="true"
                          className={`shrink-0 transition-transform ${otherOpen ? "rotate-90" : ""}`}
                        />
                        <span>其他目录（{filteredOther.length}）</span>
                      </button>
                    ) : (
                      <div className="px-2 pb-0.5 text-micro font-medium text-l4">其他目录</div>
                    )}
                    {otherOpen && (
                      <div className="mt-0.5 space-y-0.5">
                        {filteredOther.map((item) => {
                          const active = filterProject === item.value;
                          return (
                            <button
                              key={item.value}
                              type="button"
                              role="menuitem"
                              title={item.subtitle}
                              onClick={() => {
                                onChangeProject(item.value);
                                setOpenMenu(null);
                              }}
                              className={`flex h-7 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors ${
                                active ? "bg-seg-sel text-l1" : "text-l3 hover:bg-hover hover:text-l1"
                              }`}
                            >
                              <Folder size={12} strokeWidth={1.8} className="shrink-0 text-l4" aria-hidden="true" />
                              <span className="min-w-0 flex-1 truncate">{item.label}</span>
                              {active && (
                                <Check size={12} strokeWidth={2} className="shrink-0 text-l3" aria-hidden="true" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {q &&
                  filteredRegistered.length === 0 &&
                  !showScratchRow &&
                  filteredOther.length === 0 && (
                    <p className="px-2 py-3 text-center text-micro text-l4">没有匹配的项目</p>
                  )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
