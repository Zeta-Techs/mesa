import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Eye, TriangleAlert, X } from "lucide-react";
import type { ChatAnnotation } from "../chat-annotations";
import type { ChatQuote } from "../chat-navigation";
import type { ComposerSelectionRange } from "../composer-drafts";
import {
  loadProjectContextPackDetailed,
  type DetailedProjectContextPack,
} from "../project-context-load";
import {
  buildPreSendContextPreview,
  type PreSendAttachmentSummary,
} from "../pre-send-preview";
import type { LinkedSessionRef } from "../session-mention";
import type { KnowledgeForAiDto, ProjectConfigReadDto } from "../types";
import type { DirEntryDto } from "./FileTree";
import {
  emptyInstructionStore,
  type AgentInstructionStoreDto,
} from "../agent-instructions";
import type { StructuredPreferenceKey } from "../instruction-layering";
import { IS_WINDOWS } from "../hotkeys";
import {
  explainAgentSwitchCapabilityDiff,
  fetchMainChatRuntimeCapability,
  type AgentSwitchCapabilityDiff,
  type MainChatRuntimeCapabilityDto,
} from "../main-chat-capability";
import InstructionLayerPreviewCard from "./InstructionLayerPreviewCard";

export default function PreSendContextPreview({
  open,
  onClose,
  recipientLabel,
  projectRoot,
  cwd,
  agentId,
  tone,
  isFirstTurn,
  draftText,
  selection,
  quote,
  annotations,
  linkedSessions,
  attachments,
  hasStashedDraft,
  quarantinedCrossProjectItems,
  enabledSkillsCount,
  enabledMcpsCount,
  activeRunId,
}: {
  open: boolean;
  onClose: () => void;
  recipientLabel: string;
  projectRoot: string | null;
  cwd: string | null;
  agentId?: string | null;
  tone?: "full" | "discuss" | null;
  isFirstTurn?: boolean;
  draftText: string;
  selection?: ComposerSelectionRange | null;
  quote?: ChatQuote | null;
  annotations: readonly ChatAnnotation[];
  linkedSessions: readonly LinkedSessionRef[];
  attachments: readonly PreSendAttachmentSummary[];
  hasStashedDraft: boolean;
  quarantinedCrossProjectItems: readonly string[];
  enabledSkillsCount: number;
  enabledMcpsCount: number;
  activeRunId?: string | null;
}) {
  const [pack, setPack] = useState<DetailedProjectContextPack | null>(null);
  const [memForAi, setMemForAi] = useState<KnowledgeForAiDto | null>(null);
  const [hasProfile, setHasProfile] = useState(false);
  const [repoDocs, setRepoDocs] = useState<string[]>([]);
  const [instStore, setInstStore] = useState<AgentInstructionStoreDto>(() =>
    emptyInstructionStore(),
  );
  const [projectSettings, setProjectSettings] = useState<string[]>([]);
  const [ignoredPrefs, setIgnoredPrefs] = useState<StructuredPreferenceKey[]>([]);
  const [runtimeCap, setRuntimeCap] = useState<MainChatRuntimeCapabilityDto | null>(null);
  const [switchDiff, setSwitchDiff] = useState<AgentSwitchCapabilityDiff | null>(null);
  const prevCapRef = useRef<MainChatRuntimeCapabilityDto | null>(null);

  const effectiveRoot = projectRoot || cwd;

  useEffect(() => {
    if (!open) return;
    let stale = false;
    void fetchMainChatRuntimeCapability({
      projectRoot: effectiveRoot,
      agentId: agentId || "claude-code",
      isResumeOrFork: isFirstTurn === false,
    })
      .then((dto) => {
        if (stale) return;
        const prev = prevCapRef.current;
        if (prev && prev.agentId !== dto.agentId) {
          setSwitchDiff(explainAgentSwitchCapabilityDiff(prev, dto, IS_WINDOWS));
        }
        prevCapRef.current = dto;
        setRuntimeCap(dto);
      })
      .catch(() => {
        if (!stale) setRuntimeCap(null);
      });
    if (!effectiveRoot) {
      setPack(null);
      setMemForAi(null);
      setHasProfile(false);
      setRepoDocs([]);
      setProjectSettings([]);
      void invoke<AgentInstructionStoreDto>("get_agent_instructions")
        .then((dto) => {
          if (!stale && dto) setInstStore(dto);
        })
        .catch(() => {});
      return () => {
        stale = true;
      };
    }
    const projectName = effectiveRoot.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "当前项目";
    void Promise.all([
      loadProjectContextPackDetailed({
        name: projectName,
        path: effectiveRoot,
        kind: "session",
        agentId: agentId ?? null,
      }).catch((err) => ({
        text: "",
        injectionMode: "auto" as const,
        configLoadError: String(err),
        memoryLoadError: null,
        lockedRulesWarning: null,
      })),
      invoke<KnowledgeForAiDto>("project_memory_for_ai", { path: effectiveRoot }).catch(
        () => null,
      ),
      invoke<string>("research_profile_context")
        .then((s) => Boolean(s && s.trim()))
        .catch(() => false),
      invoke<DirEntryDto[]>("list_dir", { path: effectiveRoot, showHidden: false })
        .then((entries) =>
          (Array.isArray(entries) ? entries : [])
            .filter((e) => !e.isDir && /^(AGENTS|CLAUDE)\.md$/i.test(e.name))
            .map((e) => e.name),
        )
        .catch(() => [] as string[]),
      invoke<AgentInstructionStoreDto>("get_agent_instructions").catch(() => null),
      invoke<ProjectConfigReadDto>("read_project_config", { path: effectiveRoot })
        .then((r) => r?.config?.settings ?? [])
        .catch(() => [] as string[]),
    ]).then(([nextPack, nextMem, nextProf, nextDocs, nextInst, nextSettings]) => {
      if (stale) return;
      setPack(nextPack);
      setMemForAi(nextMem);
      setHasProfile(nextProf);
      setRepoDocs(nextDocs);
      if (nextInst) setInstStore(nextInst);
      setProjectSettings(Array.isArray(nextSettings) ? nextSettings : []);
    });
    return () => {
      stale = true;
    };
  }, [open, effectiveRoot, agentId, isFirstTurn]);

  if (!open) return null;

  const report = buildPreSendContextPreview({
    recipientLabel,
    projectRoot,
    cwd,
    agentId,
    tone,
    isFirstTurn,
    draftText,
    selection,
    quote,
    annotations,
    linkedSessions,
    attachments,
    hasStashedDraft,
    quarantinedCrossProjectItems,
    enabledSkillsCount,
    enabledMcpsCount,
    contextPack: pack,
    memoryForAi: memForAi,
    hasProfileContext: hasProfile,
    repoDocNames: repoDocs,
  });

  return (
    <section
      aria-label="发送前资料与背景预览"
      className="mb-2 rounded-xl border border-field bg-raised p-3 text-xs shadow-sm"
    >
      <div className="flex items-center justify-between gap-2 border-b border-hairline pb-2">
        <div className="flex min-w-0 items-center gap-2">
          <Eye size={13} strokeWidth={1.8} className="shrink-0 text-l3" aria-hidden="true" />
          <span className="font-medium text-l1">
            发送前预览 · 发给「{report.recipientLabel}」
          </span>
          <span
            className={`truncate rounded px-1.5 py-0.5 text-micro ${
              report.isComplete
                ? "bg-ok-bg/40 text-ok-text"
                : "bg-warn-bg/40 text-warn-text"
            }`}
          >
            {report.completenessBadge}
          </span>
        </div>
        <button
          type="button"
          aria-label="关闭发送前预览"
          onClick={onClose}
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1"
        >
          <X size={13} />
        </button>
      </div>

      <div className="mt-2 max-h-64 space-y-2.5 overflow-y-auto pr-1">
        {runtimeCap && (
          <div
            data-main-chat-capability-strip="1"
            className="space-y-1 rounded-md border border-hairline bg-inset/60 p-2 text-micro"
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="font-medium text-l1">
                真实运行能力 · 指令落点：{runtimeCap.instructionDelivery.modeLabel}
              </span>
              <span className="rounded bg-canvas px-1.5 py-0.5 text-l3">
                隐形分类模型请求：{runtimeCap.classifierModelCalls}
              </span>
            </div>
            <p className="text-l2">
              <span className="font-medium">内置工具：</span>
              {runtimeCap.builtinToolLabel}（{runtimeCap.builtinToolDetail}）
            </p>
            <p className="text-l2">
              <span className="font-medium">项目身份与背景：</span>
              {runtimeCap.projectIdentity
                ? `${runtimeCap.projectIdentity.projectName}${
                    runtimeCap.projectIdentity.projectId
                      ? ` (${runtimeCap.projectIdentity.projectId})`
                      : ""
                  }`
                : "随手聊"}
              {" · "}
              {runtimeCap.backgroundDetail}
            </p>
            <p className="text-l4">
              第三方服务端与 CLI 内部隐藏系统提示词不可见；未提供项：{runtimeCap.notProvidedItems.join("；")}
            </p>
            {switchDiff && (
              <p data-agent-switch-diff="1" className="border-t border-hairline pt-1 text-l2">
                <span className="font-medium">换 Agent 变化：</span>
                {switchDiff.instructionLayerExplanation}；{switchDiff.toolExplanation}
              </p>
            )}
          </div>
        )}

        {report.truncationsAndWarnings.length > 0 && (
          <div className="space-y-1 rounded-md ccode-well p-2">
            <p className="flex items-center gap-1 font-medium text-warn-text">
              <TriangleAlert size={12} strokeWidth={1.8} aria-hidden="true" />
              <span>截断与完整性提示（{report.truncationsAndWarnings.length}）</span>
            </p>
            {report.truncationsAndWarnings.map((w, idx) => (
              <p
                key={`${w.label}-${idx}`}
                className={w.severity === "err" ? "text-micro text-err-text" : "text-micro text-l2"}
              >
                <span className="font-medium">{w.label}：</span>
                {w.reason}
              </p>
            ))}
          </div>
        )}

        <div>
          <p className="font-medium text-l2">
            本次实际附带（{report.attachedItems.length} 项 · 本地预览不产生任何请求费用）
          </p>
          {report.attachedItems.length === 0 ? (
            <p className="mt-0.5 text-micro text-l4">当前尚未输入文字或添加附件。</p>
          ) : (
            <ul className="mt-1 space-y-1">
              {report.attachedItems.map((it, idx) => (
                <li key={`${it.label}-${idx}`} className="text-micro leading-5 text-l2">
                  <span className="mr-1.5 rounded border border-hairline px-1 py-px text-l3">
                    {it.deliveryForm}
                  </span>
                  <span className="font-medium text-l1">{it.label}</span>
                  <span className="text-l3"> — {it.detail}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div>
          <p className="font-medium text-l2">工具可按权限读取范围</p>
          <ul className="mt-1 space-y-0.5">
            {report.readableScopeItems.map((it) => (
              <li key={it.label} className="text-micro leading-5 text-l3">
                <span className="font-medium text-l2">{it.label}：</span>
                {it.detail}
              </li>
            ))}
          </ul>
        </div>

        <div>
          <p className="font-medium text-l2">已排除项及原因（{report.excludedItems.length}）</p>
          <ul className="mt-1 space-y-0.5">
            {report.excludedItems.map((it, idx) => (
              <li key={`${it.label}-${idx}`} className="text-micro leading-5 text-l4">
                <span className="text-l3">{it.label}：</span>
                {it.reason}
              </li>
            ))}
          </ul>
        </div>

        <div className="border-t border-hairline pt-2">
          <InstructionLayerPreviewCard
            layerInput={{
              personalText: instStore.personalDefault,
              agentText: agentId ? (instStore.agents[agentId]?.body ?? "") : "",
              agentVersionId: agentId ? (instStore.agents[agentId]?.activeVersionId ?? null) : null,
              inheritPersonal: agentId ? (instStore.agents[agentId]?.inheritPersonal ?? true) : true,
              projectName: effectiveRoot
                ? effectiveRoot.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "当前项目"
                : null,
              projectRules: projectSettings.filter((s) => !/不得|严禁|必须|务必|禁止/.test(s)),
              lockedRules: projectSettings.filter((s) => /不得|严禁|必须|务必|禁止/.test(s)),
              turnInstructions: draftText,
              referenceMaterials: [
                ...(quote
                  ? [
                      {
                        label: quote.sourceLabel || "引用摘录",
                        kind: "excerpt" as const,
                        detail: "选区引用",
                        snippet: quote.text,
                      },
                    ]
                  : []),
                ...linkedSessions.map((ls) => ({
                  label: ls.title,
                  kind: "history" as const,
                  detail: "跨会话引用摘要",
                  snippet: ls.excerpt ?? "",
                })),
                ...attachments.map((att) => ({
                  label: att.path.split(/[\\/]/).pop() || att.path,
                  kind: "file" as const,
                  detail: att.isImage ? "图像附件" : "文件路径引用",
                })),
              ],
              runtimeExecution: {
                permission: tone === "discuss" ? "discuss" : tone === "full" ? "full" : "write_tree",
                allowedWriteRoots: tone === "discuss" ? [] : [effectiveRoot || "."],
                networkAllowed: tone === "full",
              },
            }}
            ignoredPreferenceKeys={ignoredPrefs}
            onToggleIgnorePreference={(key) =>
              setIgnoredPrefs((prev) =>
                prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
              )
            }
            activeRunId={activeRunId ?? null}
          />
        </div>
      </div>
    </section>
  );
}
