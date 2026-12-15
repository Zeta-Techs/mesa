import { packDeskPaneCount } from "../expert-teams";
import { openPackDesk } from "../team-apply";
import { DEFAULT_RESEARCH_TOOLS, researchToolsFromSettings, settingsWithResearchTools, withResearchTools } from "../research-tools";
import { confirmDialog } from "./ConfirmDialog";
import { conflictingTemplateSteps, renameConflictingSteps } from "../pipeline-append";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  PIPELINE_TEMPLATES,
  pipelineStepsForTemplate,
  settingsForTemplateApply,
  UNTESTED_TEMPLATE_BADGE,
  UNTESTED_TEMPLATE_HINT,
  type PipelineTemplateDef,
  type SubmissionMode,
} from "../pipeline-presets";
import type { AppendStepsResultDto, ProjectConfigReadDto, TaskPackDto } from "../types";
import { addPackToProject } from "../pack-add";
import { importedScriptsNote } from "../task-packs";
import {
  fieldClass,
  primaryActionClass,
  quietActionClass,
  secondaryActionClass,
  NoticeBar,
} from "./PageFrame";
import { Modal } from "./Modal";
import {
  SETTING_FOLLOW_UPS,
  SETTING_NOTES,
  answerWithFollowUp,
  customPlaceholderFor,
  isSettingOptionHidden,
  parseSettingLine,
} from "../setting-choices";

/**
 * 「套一整套流程」选择层（v3.79；2026-11-08 起不在注册后自动弹，由无流程科研项目的目标空态打开）：
 * 选项 = 内置六套模板（名称 + 一句话说明 + 步骤数），选中即把模板步骤追加进
 * project.toml（apply_pipeline_template：重名跳过、全跳过不落盘、顺带清 pipeline_opt_out）；
 * 新科研项目注册时已写 pipeline_opt_out，这里不再给「不使用研究流程」；「先不套」只关闭（已填的课题主题照样落盘）。
 * 课题主题只在本层顶部填（科研流程开工才写进 TASK.md），不在「添加项目」弹窗。
 *
 * v3.90 第二屏「全局设定」：模板带 projectSettings（贯穿全程的决定）时，
 * 选中模板先进入填写屏——注册当下正是人最有耐心的时刻，只预填空答案等人
 * 自己去项目设置抽屉里发现，等于没引导（用户实测反馈）。全部可留空跳过。
 * 留空仍写入「名称：（提示）」占位，人在项目设置的规则里改，或让「跟 AI 商量一下」逐项问完再改。占位不进 TASK.md。
 * 2026-09-14：设定屏只填全局设定。稿件载体问在会换正式稿的步骤；库交付/Origin/Blender 问在用得上的那一步。
 */
/** 设定选项按钮：与新建项目「工作方式」卡片同一套选中样式 */
function choiceClass(on: boolean): string {
  return `rounded-lg border transition-colors ${on ? "border-cta-bd bg-cta/15" : "border-field hover:bg-hover"}`;
}

export default function TemplatePickModal({
  projectPath,
  projectName,
  onClose,
  onApplied,
}: {
  projectPath: string;
  projectName: string;
  /** 「先不套」/遮罩点击：不写流程标记；已填的课题主题会落盘 */
  onClose: () => void;
  /** 模板步骤追加成功：携带结果供页面刷新与成功提示 */
  onApplied: (result: AppendStepsResultDto, templateName: string) => void;
}) {
  // 追加中的模板 id（防连击）；失败留在弹层内报错可换选/重试
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 第二屏：选中的带全局设定模板 + 逐条答案（下标对齐 tpl.projectSettings）
  const [settingsTpl, setSettingsTpl] = useState<PipelineTemplateDef | null>(
    null,
  );
  const [answers, setAnswers] = useState<string[]>([]);
  // 点选题里点了「其他…」的题号；投期刊时追问的目标期刊（按题号）
  const [customOpen, setCustomOpen] = useState<Record<number, boolean>>({});
  const [followUps, setFollowUps] = useState<Record<number, string>>({});
  // 投稿与返修模板先选真实分支；返修轮次写入 project.toml，产物由轮次化步骤生成。
  const [submissionTpl, setSubmissionTpl] =
    useState<PipelineTemplateDef | null>(null);
  const [submissionMode, setSubmissionMode] =
    useState<SubmissionMode>("initial");
  const [submissionRound, setSubmissionRound] = useState(1);
  // 课题主题默认预填项目名、打开时整段选中（2026-11-04 用户拍板）：像主题就直接用，不像就打字整段替换；
  // 项目里已存过主题的以存的为准。人动过输入框后，读回的配置不再覆盖
  const [topic, setTopic] = useState(projectName);
  const topicEditedRef = useRef(false);
  const topicInputRef = useRef<HTMLInputElement>(null);
  const [tools, setTools] = useState({ ...DEFAULT_RESEARCH_TOOLS });
  // 我的任务（2026-11-03）：内置下面一起列，选中按默认参数整条加进来（填参数、建触发事后在编辑研究流程里做）
  const [packs, setPacks] = useState<TaskPackDto[]>([]);
  useEffect(() => {
    let stale = false;
    invoke<TaskPackDto[]>("list_task_packs")
      .then((list) => {
        if (!stale) setPacks(list);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    invoke<ProjectConfigReadDto>("read_project_config", { path: projectPath })
      .then((read) => {
        if (cancelled) return;
        setTools(researchToolsFromSettings(read.config.settings));
        const t = read.config.topic?.trim();
        if (t && !topicEditedRef.current) {
          setTopic(t);
          requestAnimationFrame(() => topicInputRef.current?.select());
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectPath]);

  async function persistTopicIfFilled() {
    const t = topic.trim();
    if (!t) return;
    try {
      const read = await invoke<ProjectConfigReadDto>("read_project_config", {
        path: projectPath,
      });
      if ((read.config.topic ?? "").trim() === t) return;
      await invoke("write_project_config", {
        path: projectPath,
        config: { ...read.config, topic: t },
        expectedVersion: read.version ?? null,
      });
    } catch {
      /* 稍后仍可在项目头补 */
    }
  }

  async function closeLater() {
    if (busy) return;
    await persistTopicIfFilled();
    onClose();
  }

  /** 选中模板：有全局设定建议项先进填写屏，否则直接应用 */
  function pick(templateId: string) {
    const tpl = PIPELINE_TEMPLATES.find((t) => t.id === templateId);
    if (!tpl || busy) return;
    if (tpl.id === "submission-rebuttal") {
      setSubmissionTpl(tpl);
      setSubmissionMode("initial");
      setSubmissionRound(1);
      setError(null);
      return;
    }
    if (tpl.projectSettings?.length) {
      setSettingsTpl(tpl);
      setAnswers(tpl.projectSettings.map(() => ""));
      setCustomOpen({});
      setFollowUps({});
      setError(null);
    } else {
      void apply(tpl);
    }
  }

  async function apply(tpl: PipelineTemplateDef, filled?: string[]) {
    if (busy) return;
    setBusy(tpl.id);
    setError(null);
    try {
      const mode = tpl.id === "submission-rebuttal" ? submissionMode : undefined;
      const round = Math.max(1, Math.floor(submissionRound));
      const submission = tpl.id === "submission-rebuttal";
      const projectSettings = settingsWithResearchTools(settingsForTemplateApply(tpl, filled), tools);
      const current = await invoke<ProjectConfigReadDto>("read_project_config", { path: projectPath });
      if (current.config.steps.length && JSON.stringify(researchToolsFromSettings(current.config.settings)) !== JSON.stringify(tools)) {
        throw new Error("已有流程的工具选择请在「编辑研究流程」统一修改，再追加模板；未改变现有步骤");
      }
      let steps = pipelineStepsForTemplate(tpl, mode ?? "initial", round).map((s) => withResearchTools(s, tools, current.config.artifactDir, current.config.litSource));
      const conflicts = conflictingTemplateSteps(current.config.steps, steps);
      if (conflicts.length) {
        if (!(await confirmDialog(`已有同名步骤：${conflicts.join("、")}。保留旧的，新的改名追加？`, { confirmText: "改名追加" }))) { setBusy(null); return; }
        steps = renameConflictingSteps(current.config.steps, steps, tpl.name);
      }
      const res = await invoke<AppendStepsResultDto>(
        "apply_pipeline_template",
        {
          projectRoot: projectPath,
          steps,
          projectSettings,
          strategy: "append",
          topic: topic.trim() || null,
          submissionMode: submission ? mode ?? "initial" : null,
          submissionRound: submission && mode === "revision" ? round : null,
        },
      );
      onApplied(res, tpl.name);
    } catch (reason) {
      setError(String(reason));
      setBusy(null);
    }
  }

  async function applyPack(pack: TaskPackDto) {
    if (busy) return;
    if (packDeskPaneCount(pack)) {
      try {
        await openPackDesk(pack, projectPath);
        onClose();
      } catch (reason) {
        setError(String(reason));
      }
      return;
    }

    const note = importedScriptsNote(pack);
    if (note && !(await confirmDialog(note, { confirmText: "看过了，继续" }))) return;
    setBusy(pack.id);
    setError(null);
    try {
      const current = await invoke<ProjectConfigReadDto>("read_project_config", { path: projectPath });
      if (current.config.steps.length && JSON.stringify(researchToolsFromSettings(current.config.settings)) !== JSON.stringify(tools)) {
        throw new Error("已有流程的工具选择请在「编辑研究流程」统一修改，再追加；未改变现有步骤");
      }
      const res = await addPackToProject({ projectPath, pack, tools, topic, scriptsReviewed: Boolean(note) });
      onApplied({ appended: res.appended, skipped: res.skipped, renamed: res.renamed }, pack.name);
    } catch (reason) {
      setError(String(reason));
      setBusy(null);
    }
  }

  const parsedSettings = settingsTpl?.projectSettings?.map(parseSettingLine) ?? [];
  const answersByQ: Record<string, string> = {};
  for (let i = 0; i < parsedSettings.length; i++) {
    answersByQ[parsedSettings[i].q] = answers[i] ?? "";
  }
  const filledCount = answers.filter((a) => a.trim().length > 0).length;
  const totalSettings = parsedSettings.length;

  function updateSettingAnswer(index: number, nextValue: string) {
    setAnswers((prev) => {
      const next = prev.map((a, j) => (j === index ? nextValue : a));
      const nextByQ: Record<string, string> = {};
      for (let k = 0; k < parsedSettings.length; k++) {
        nextByQ[parsedSettings[k].q] = next[k] ?? "";
      }
      return next.map((val, k) => {
        const field = parsedSettings[k];
        if (!field?.options || !val) return val;
        return isSettingOptionHidden(field.q, val, nextByQ) ? "" : val;
      });
    });
  }

  const description = submissionTpl
    ? "首投与返修不是同一条流水线；返修会按轮次生成独立的意见、回复信、修订稿和再投稿清单。"
    : settingsTpl
      ? "这些设定会写进之后每一步的任务书，AI 照着干活。拿不准的先空着，之后可以在项目设置里补，或开工时让 AI 问你。"
      : `给「${projectName}」套一整套流程：写整篇综述、论文、学位论文或投稿返修时用，步骤排好顺序，每步你评审过再往下走。只做一件件具体的事，用不着套，关掉在「目标」里写就行。`;

  const footer = (
    <>
      {error && <NoticeBar tone="err" className="mb-1 w-full">{error}</NoticeBar>}
      {submissionTpl ? (
        <div className="flex w-full items-center justify-between gap-2">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => {
              setSubmissionTpl(null);
              setError(null);
            }}
            className={quietActionClass}
          >
            ‹ 换个模板
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => {
              const tpl = submissionTpl;
              setSubmissionTpl(null);
              if (tpl.projectSettings?.length) {
                setSettingsTpl(tpl);
                setAnswers(tpl.projectSettings.map(() => ""));
                setCustomOpen({});
                setFollowUps({});
              } else {
                void apply(tpl);
              }
            }}
            className={`${primaryActionClass} disabled:opacity-50`}
          >
            下一步
          </button>
        </div>
      ) : settingsTpl ? (
        <div className="flex w-full items-center justify-between gap-3">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => {
              setSettingsTpl(null);
              setError(null);
            }}
            className={quietActionClass}
          >
            ‹ 换个模板
          </button>
          <div className="flex items-center gap-3">
            {filledCount > 0 && (
              <span className="text-xs text-l3 tabular-nums">
                已选 {filledCount}/{totalSettings}
                {filledCount < totalSettings ? "，其余稍后可补" : ""}
              </span>
            )}
            <button
              type="button"
              disabled={busy !== null}
              title={
                filledCount === 0
                  ? "空着的项会留在项目设置的规则里，带括号提示"
                  : undefined
              }
              onClick={() =>
                filledCount === 0
                  ? void apply(settingsTpl)
                  : void apply(
                      settingsTpl,
                      answers.map((a, i) =>
                        answerWithFollowUp(
                          parsedSettings[i].q,
                          a,
                          followUps[i] ?? "",
                        ),
                      ),
                    )
              }
              className={`${primaryActionClass} disabled:opacity-50`}
            >
              {busy === settingsTpl.id
                ? "写入中…"
                : filledCount === 0
                  ? "暂不填写，直接应用模板"
                  : "保存设定并应用模板"}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex w-full items-center justify-end">
          <button
            type="button"
            onClick={() => void closeLater()}
            title="之后可从目标空态「添加研究流程模板」、项目设置「选择模板」或编辑器「＋ 从模板追加」随时添加"
            className={secondaryActionClass}
          >
            先不套
          </button>
        </div>
      )}
    </>
  );

  return (
    <Modal
      open
      title={
        submissionTpl
          ? "选择「投稿与返修」分支"
          : settingsTpl
            ? `「${settingsTpl.name}」的项目全局设定`
            : "选择研究流程模板"
      }
      description={description}
      onClose={() => void closeLater()}
      size="lg"
      overflow="hidden"
      contentClassName="flex-1 overflow-y-auto -mx-1 px-1"
      footer={footer}
    >
        {submissionTpl ? (
          <div className="space-y-2.5">
              <label
                className={`flex cursor-pointer items-start gap-3 rounded-xl ccode-well px-3.5 py-3 transition-colors hover:bg-hover ${
                  submissionMode === "initial" ? "ring-1 ring-inset ring-cta-bd" : ""
                }`}
              >
                <input
                  type="radio"
                  name="submission-mode"
                  checked={submissionMode === "initial"}
                  onChange={() => setSubmissionMode("initial")}
                  className="sr-only"
                />
                <span
                  aria-hidden
                  className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                    submissionMode === "initial"
                      ? "border-cta-bd bg-cta/20"
                      : "border-l2"
                  }`}
                >
                  {submissionMode === "initial" && (
                    <span className="h-2 w-2 rounded-full bg-cta" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-l1">首投</span>
                    <span className="rounded-full bg-inset px-2 py-0.5 text-micro font-medium text-l3">
                      {pipelineStepsForTemplate(submissionTpl, "initial", 1).length} 步
                    </span>
                  </span>
                  <span className="mt-1 block text-xs leading-5 text-l3">
                    期刊格式适配 → 投稿材料（cover letter、投稿前自查、投稿清单）
                  </span>
                </span>
              </label>
              <label
                className={`flex cursor-pointer items-start gap-3 rounded-xl ccode-well px-3.5 py-3 transition-colors hover:bg-hover ${
                  submissionMode === "revision" ? "ring-1 ring-inset ring-cta-bd" : ""
                }`}
              >
                <input
                  type="radio"
                  name="submission-mode"
                  checked={submissionMode === "revision"}
                  onChange={() => setSubmissionMode("revision")}
                  className="sr-only"
                />
                <span
                  aria-hidden
                  className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                    submissionMode === "revision"
                      ? "border-cta-bd bg-cta/20"
                      : "border-l2"
                  }`}
                >
                  {submissionMode === "revision" && (
                    <span className="h-2 w-2 rounded-full bg-cta" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-l1">返修</span>
                    <span className="rounded-full bg-inset px-2 py-0.5 text-micro font-medium text-l3">
                      {pipelineStepsForTemplate(submissionTpl, "revision", submissionRound).length} 步
                    </span>
                  </span>
                  <span className="mt-1 block text-xs leading-5 text-l3">
                    读取对应轮次审稿意见，生成轮次化回复信、修订稿与再投稿清单
                  </span>
                  {submissionMode === "revision" && (
                    <span className="mt-2.5 inline-flex items-center gap-2 rounded-lg bg-canvas/55 px-2.5 py-1.5 text-xs text-l2">
                      返修轮次
                      <input
                        type="number"
                        min={1}
                        step={1}
                        value={submissionRound}
                        onChange={(e) =>
                          setSubmissionRound(
                            Math.max(1, Number.parseInt(e.target.value, 10) || 1),
                          )
                        }
                        className={`${fieldClass} w-20`}
                      />
                    </span>
                  )}
                </span>
              </label>
          </div>
        ) : settingsTpl ? (
          /* 第二屏只填全局设定。文献来源在检索步；稿件载体/库交付/Origin/Blender
             在用得上的那一步问，不挡在创建屏。 */
          <div className="space-y-2">
              {parsedSettings.map(({ q, hint, options }, i) => {
                const notes = SETTING_NOTES[q];
                const followUp = SETTING_FOLLOW_UPS[q];
                const value = answers[i] ?? "";
                const visibleOptions = options
                  ? options.filter((opt) => !isSettingOptionHidden(q, opt, answersByQ))
                  : null;
                const custom =
                  visibleOptions !== null &&
                  (customOpen[i] || (value !== "" && !visibleOptions.includes(value)));
                return (
                  <div key={q} className="rounded-xl ccode-well px-3 py-2.5">
                    <span className="mb-1.5 block text-xs font-medium text-l1">{q}</span>
                    {visibleOptions ? (
                      <div
                        className={notes ? "grid grid-cols-2 gap-1.5" : "flex flex-wrap gap-1.5"}
                        role="group"
                        aria-label={q}
                      >
                        {visibleOptions.map((opt) => {
                          const on = !custom && value === opt;
                          return (
                            <button
                              key={opt}
                              type="button"
                              aria-pressed={on}
                              onClick={() => {
                                setCustomOpen((prev) => ({ ...prev, [i]: false }));
                                updateSettingAnswer(i, on ? "" : opt);
                              }}
                              className={`${choiceClass(on)} ${
                                notes
                                  ? "flex flex-col justify-start px-3 py-2 text-left"
                                  : `h-8 px-3 text-center whitespace-nowrap text-sm ${
                                      on ? "font-medium text-l1" : "text-l2 hover:text-l1"
                                    }`
                              }`}
                            >
                              {notes ? (
                                <>
                                  <span className="block text-sm font-medium text-l1">{opt}</span>
                                  {notes.options[opt] && (
                                    <span className="mt-0.5 block text-xs leading-5 text-l3">
                                      {notes.options[opt]}
                                    </span>
                                  )}
                                </>
                              ) : (
                                opt
                              )}
                            </button>
                          );
                        })}
                        {!notes?.closed && (
                          <button
                            type="button"
                            aria-pressed={custom}
                            onClick={() => {
                              setCustomOpen((prev) => ({ ...prev, [i]: !custom }));
                              if (!custom || visibleOptions.includes(value)) updateSettingAnswer(i, "");
                            }}
                            className={`${choiceClass(custom)} ${
                              notes
                                ? "col-span-2 flex flex-col justify-start px-3 py-2 text-left"
                                : `h-8 px-3 text-center whitespace-nowrap text-sm ${
                                    custom ? "font-medium text-l1" : "text-l3 hover:text-l1"
                                  }`
                            }`}
                          >
                            {notes ? (
                              <>
                                <span
                                  className={`block text-sm font-medium ${custom ? "text-l1" : "text-l2"}`}
                                >
                                  {notes.custom?.label ?? "其他…"}
                                </span>
                                {notes.custom?.note && (
                                  <span className="mt-0.5 block text-xs leading-5 text-l3">
                                    {notes.custom.note}
                                  </span>
                                )}
                              </>
                            ) : (
                              "其他…"
                            )}
                          </button>
                        )}
                      </div>
                    ) : null}
                    {(visibleOptions === null || custom) && (
                      <input
                        className={`${fieldClass}${visibleOptions ? " mt-2" : ""}`}
                        value={value}
                        placeholder={visibleOptions ? customPlaceholderFor(q) : hint}
                        autoFocus={custom}
                        onChange={(e) => updateSettingAnswer(i, e.target.value)}
                      />
                    )}
                    {followUp && !custom && value === followUp.option && (
                      <label className="mt-2 block">
                        <span className="mb-1 block text-xs text-l3">{followUp.label}</span>
                        <input
                          className={fieldClass}
                          value={followUps[i] ?? ""}
                          placeholder={followUp.placeholder}
                          onChange={(e) =>
                            setFollowUps((prev) => ({ ...prev, [i]: e.target.value }))
                          }
                        />
                      </label>
                    )}
                  </div>
                );
              })}
          </div>
        ) : (
          <>
            <label className="mb-4 block rounded-xl ccode-well px-3.5 py-3">
              <span
                className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2 text-xs font-medium text-l2"
                title="每次开工时写进 TASK.md，给 Agent 交代研究背景"
              >
                <span>课题主题（可选）</span>
                {!topicEditedRef.current && topic === projectName && (
                  <span className="font-normal text-micro text-l4">先填了项目名，直接打字就整段换掉</span>
                )}
              </span>
              <input
                className={fieldClass}
                ref={topicInputRef}
                value={topic}
                onChange={(e) => {
                  topicEditedRef.current = true;
                  setTopic(e.target.value);
                }}
                onFocus={(e) => {
                  if (!topicEditedRef.current) e.currentTarget.select();
                }}
                placeholder="如 GLP-1 受体激动剂的心血管结局"
                autoFocus
              />
            </label>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-micro font-medium text-l3">内置研究流程（{PIPELINE_TEMPLATES.length}）</span>
              <span className="text-micro text-l4">点选后先过一遍全局设定</span>
            </div>
            <ul className="space-y-2">
              {PIPELINE_TEMPLATES.map((t) => (
                <li key={t.id}>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => pick(t.id)}
                    className="group w-full rounded-xl ccode-well px-3.5 py-3 text-left transition-colors hover:bg-hover disabled:opacity-50"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-l1">{t.name}</span>
                      <span className="shrink-0 rounded-full bg-inset px-2 py-0.5 text-micro font-medium text-l3">
                        {t.steps.length} 步
                      </span>
                      {!t.fieldTested && (
                        <span
                          className="shrink-0 rounded-full bg-inset px-2 py-0.5 text-micro text-l3"
                          title={UNTESTED_TEMPLATE_HINT}
                        >
                          {UNTESTED_TEMPLATE_BADGE}
                        </span>
                      )}
                      <span className="ml-auto shrink-0 text-xs text-l4 transition-colors group-hover:text-l1">
                        {busy === t.id ? "写入中…" : "选择 →"}
                      </span>
                    </div>
                    <p className="mt-1 text-xs leading-5 text-l3">{t.description}</p>
                    <div className="mt-2 flex flex-wrap items-center gap-1">
                      {t.steps.map((s, si) => (
                        <span key={s.name} className="inline-flex items-center gap-1">
                          {si > 0 && <span aria-hidden className="text-micro text-l4">›</span>}
                          <span className="inline-flex items-center gap-1 rounded-md bg-canvas/55 px-1.5 py-0.5 text-micro text-l2">
                            <span className="font-mono text-l4 tabular-nums">{si + 1}</span>
                            <span>{s.name}</span>
                          </span>
                        </span>
                      ))}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
            {packs.length > 0 && (
              <>
                <div className="mb-1.5 mt-4 flex items-center justify-between">
                  <span className="text-micro font-medium text-l3">我的任务（{packs.length}）</span>
                </div>
                <ul className="space-y-2">
                  {packs.map((p) => (
                    <li key={p.id}>
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void applyPack(p)}
                        title={p.params.length > 0 ? "参数先用默认值，之后在「编辑研究流程」里改" : undefined}
                        className="group w-full rounded-xl ccode-well px-3.5 py-3 text-left transition-colors hover:bg-hover disabled:opacity-50"
                      >
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold text-l1">{p.name}</span>
                          <span className="shrink-0 rounded-full bg-inset px-2 py-0.5 text-micro font-medium text-l3">
                            {packDeskPaneCount(p) ? `协作桌 · ${packDeskPaneCount(p)} 栏` : `${p.steps.length} 步`}{p.params.length > 0 ? ` · ${p.params.length} 个参数` : ""}
                          </span>
                          {p.imported && <span className="shrink-0 rounded-full bg-inset px-2 py-0.5 text-micro text-l3">导入</span>}
                          <span className="ml-auto shrink-0 text-xs text-l4 transition-colors group-hover:text-l1">
                            {busy === p.id ? "写入中…" : "应用 →"}
                          </span>
                        </div>
                        {p.description && <p className="mt-1 text-xs leading-5 text-l3">{p.description}</p>}
                        {p.steps.length > 0 && (
                          <div className="mt-2 flex flex-wrap items-center gap-1">
                            {p.steps.map((s, si) => (
                              <span key={`${s.name}-${si}`} className="inline-flex items-center gap-1">
                                {si > 0 && <span aria-hidden className="text-micro text-l4">›</span>}
                                <span className="inline-flex items-center gap-1 rounded-md bg-canvas/55 px-1.5 py-0.5 text-micro text-l2">
                                  <span className="font-mono text-l4 tabular-nums">{si + 1}</span>
                                  <span>{s.name}</span>
                                </span>
                              </span>
                            ))}
                          </div>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
    </Modal>
  );
}
