import type { ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import {
  UNTESTED_TEMPLATE_BADGE,
  UNTESTED_TEMPLATE_HINT,
  pipelineStepsForTemplate,
} from "../pipeline-presets";
import { LIT_SOURCE_CHOICES, topicPlaceholder } from "../setting-choices";
import { startPlace, startPointsOf } from "../start-points";
import type { TemplateSettingsForm } from "../use-template-settings-form";
import {
  NoticeBar,
  fieldClass,
  primaryActionClass,
  quietActionClass,
  secondaryActionClass,
} from "./PageFrame";
import TemplateSettingFieldRow, { settingChoiceClass } from "./TemplateSettingFieldRow";

/** 主对话里原地展开的模板设定卡：主题、用途、写作语言、文献来源在前，其余折叠在「更多设定」。 */
export default function ResearchTemplateSettingsCard({
  form,
  settingsOnly,
  busyId,
  canApply,
  alreadyAppliedMsg,
  error,
  resumeSlot,
  onBack,
  onSwitchTemplate,
  onCancel,
  onApply,
}: {
  form: TemplateSettingsForm;
  /** 步骤已经套好，只补填设定：不再给「换个模板」和步骤预览 */
  settingsOnly: boolean;
  busyId: string | null;
  canApply: boolean;
  alreadyAppliedMsg: string | null;
  error: string | null;
  resumeSlot?: ReactNode;
  onBack: () => void;
  onSwitchTemplate: (templateId: string) => void;
  onCancel: () => void;
  onApply: () => void;
}) {
  const {
    selectedTpl, submissionMode, setSubmissionMode, submissionRound, setSubmissionRound,
    topic, editTopic, chosenLitSource, setChosenLitSource, extraLanguage, setExtraLanguage,
    answers, customOpen, setCustomOpen, followUps, setFollowUps, moreSettingsOpen, setMoreSettingsOpen,
    parsedSettings, partition, answersByQ, updateSettingAnswer, settled, startPoint, startSettled, setStartHave,
  } = form;
  if (!selectedTpl) return null;
  const activeSteps = pipelineStepsForTemplate(
    selectedTpl,
    selectedTpl.id === "submission-rebuttal" ? submissionMode : "initial",
    Math.max(1, Math.floor(submissionRound)),
  );
  const startPoints = startPointsOf(selectedTpl.id);
  const startIndex = startPoint ? activeSteps.findIndex((step) => step.workspaceName === startPoint.workspaceName) : 0;
  const isOpen = (index: number) => index >= 0 && !settled[parsedSettings[index]?.q ?? ""];
  const moreIndices = partition.moreIndices.filter(isOpen);
  const foldMore = partition.foldMore && moreIndices.length > 2;
  const settledQs = parsedSettings.map((field) => field.q).filter((q) => settled[q]);
  const moreFilledCount = moreIndices.filter(
    (idx) => (answers[idx] ?? "").trim().length > 0,
  ).length;

  return (
    <section
      data-research-main-settings={selectedTpl.id}
      aria-label={`「${selectedTpl.name}」设定`}
      className="mx-auto w-full rounded-2xl ccode-well p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-l1">{selectedTpl.name}</h2>
          <span className="rounded-full bg-inset px-2 py-0.5 text-micro font-medium text-l3">
            {activeSteps.length} 步
          </span>
          {partition.fixedEnglish && (
            <span title="任务书、写作和引文核对都按英文设计" className="rounded-full border border-cta-bd/60 bg-cta/10 px-2 py-0.5 text-micro font-medium text-l1">
              英文写作
            </span>
          )}
          {!selectedTpl.fieldTested && (
            <span
              className="rounded-full bg-inset px-2 py-0.5 text-micro text-l3"
              title={UNTESTED_TEMPLATE_HINT}
            >
              {UNTESTED_TEMPLATE_BADGE}
            </span>
          )}
        </div>
        {!settingsOnly && <button
          type="button"
          disabled={busyId !== null}
          onClick={onBack}
          className={quietActionClass}
        >
          ‹ 换个模板
        </button>}
      </div>

      <p className="mt-1 text-xs text-l3">拿不准就留空，之后随时能补。</p>
      {selectedTpl.id === "review" && !settingsOnly && resumeSlot}
      {!settingsOnly && <details className="mt-1 text-xs text-l3">
        <summary className="cursor-pointer" title="追加步骤和设定，已有文件不动">会加入这 {activeSteps.length} 步</summary>
        <ol className="list-decimal pl-5">{activeSteps.map((step) => <li key={step.workspaceName}>{step.name}</li>)}</ol>
      </details>}

      {!settingsOnly && selectedTpl.id === "submission-rebuttal" && (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl ccode-well px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-l1">稿件阶段</span>
            <div className="inline-flex items-center gap-1" role="group" aria-label="稿件阶段">
              <button
                type="button"
                aria-pressed={submissionMode === "initial"}
                onClick={() => setSubmissionMode("initial")}
                className={`${settingChoiceClass(submissionMode === "initial")} h-7 px-2.5 text-xs ${
                  submissionMode === "initial" ? "font-medium text-l1" : "text-l2"
                }`}
              >
                首投
              </button>
              <button
                type="button"
                aria-pressed={submissionMode === "revision"}
                onClick={() => setSubmissionMode("revision")}
                className={`${settingChoiceClass(submissionMode === "revision")} h-7 px-2.5 text-xs ${
                  submissionMode === "revision" ? "font-medium text-l1" : "text-l2"
                }`}
              >
                返修
              </button>
            </div>
            {submissionMode === "revision" && (
              <label className="inline-flex items-center gap-1.5 text-xs text-l2">
                <span>第</span>
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={submissionRound}
                  onChange={(e) =>
                    setSubmissionRound(Math.max(1, Number.parseInt(e.target.value, 10) || 1))
                  }
                  className={`${fieldClass} w-16`}
                />
                <span>轮</span>
              </label>
            )}
          </div>
          <button
            type="button"
            onClick={() => onSwitchTemplate("latex-paper")}
            className="text-micro text-l3 underline decoration-dashed underline-offset-2 hover:text-l1"
          >
            已有稿件转 LaTeX 排版 →
          </button>
        </div>
      )}

      <div className="mt-3 space-y-2">
        {/* 1. 主题 */}
        <label className="block rounded-xl ccode-well px-3 py-2.5">
          <span className="mb-1.5 block text-xs font-medium text-l1">主题</span>
          <input
            className={fieldClass}
            value={topic}
            onChange={(e) => editTopic(e.target.value)}
            placeholder={topicPlaceholder(selectedTpl.id)}
          />
        </label>

        {/* 手上已有材料的，从中间做起 */}
        {startPoints.length > 0 && (
          <div className="rounded-xl ccode-well px-3 py-2.5">
            <span className="mb-1.5 block text-xs font-medium text-l1">手上已有什么</span>
            {!startSettled && <div className="flex flex-wrap gap-1.5" role="group" aria-label="手上已有什么">
              {["", ...startPoints.map((point) => point.have)].map((have) => {
                const on = (startPoint?.have ?? "") === have;
                return (
                  <button
                    key={have || "none"}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setStartHave(have)}
                    className={`${settingChoiceClass(on)} h-8 px-3 text-sm whitespace-nowrap ${on ? "font-medium text-l1" : "text-l2 hover:text-l1"}`}
                  >
                    {have || "从头做"}
                  </button>
                );
              })}
            </div>}
            {startPoint && (
              <p data-start-point="1" className={`${startSettled ? "" : "mt-1.5 "}text-xs leading-5 text-l3`}>
                {startSettled ? "沿用项目里已定的：" : ""}从第 {startIndex + 1} 步「{activeSteps[startIndex]?.name}」做起，前 {startIndex} 步不用做。开工前把{startPoint.have}放到 {startPlace(startPoint)}。
              </p>
            )}
          </div>
        )}

        {/* 2. 用途 */}
        {isOpen(partition.purposeIndex) && parsedSettings[partition.purposeIndex] && (
          <TemplateSettingFieldRow
            field={parsedSettings[partition.purposeIndex]}
            displayLabel={parsedSettings[partition.purposeIndex].q}
            value={answers[partition.purposeIndex] ?? ""}
            answersByQ={answersByQ}
            customOpen={Boolean(customOpen[partition.purposeIndex])}
            followUpValue={followUps[partition.purposeIndex] ?? ""}
            onToggleCustom={(nextOpen) =>
              setCustomOpen((prev) => ({ ...prev, [partition.purposeIndex]: nextOpen }))
            }
            onChangeValue={(nextVal) => updateSettingAnswer(partition.purposeIndex, nextVal)}
            onChangeFollowUp={(nextFu) =>
              setFollowUps((prev) => ({ ...prev, [partition.purposeIndex]: nextFu }))
            }
          />
        )}

        {/* 3. 写作语言 */}
        {partition.fixedEnglish || (partition.languageIndex >= 0 ? !isOpen(partition.languageIndex) : settled["写作语言"]) ? null : partition.languageIndex >= 0 && parsedSettings[partition.languageIndex] ? (
          <TemplateSettingFieldRow
            field={parsedSettings[partition.languageIndex]}
            displayLabel={parsedSettings[partition.languageIndex].q}
            value={answers[partition.languageIndex] ?? ""}
            answersByQ={answersByQ}
            customOpen={Boolean(customOpen[partition.languageIndex])}
            followUpValue={followUps[partition.languageIndex] ?? ""}
            onToggleCustom={(nextOpen) =>
              setCustomOpen((prev) => ({ ...prev, [partition.languageIndex]: nextOpen }))
            }
            onChangeValue={(nextVal) => updateSettingAnswer(partition.languageIndex, nextVal)}
            onChangeFollowUp={(nextFu) =>
              setFollowUps((prev) => ({ ...prev, [partition.languageIndex]: nextFu }))
            }
          />
        ) : (
          <div className="rounded-xl ccode-well px-3 py-2.5">
            <span className="mb-1.5 block text-xs font-medium text-l1">写作语言</span>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="写作语言">
              {(["中文", "英文"] as const).map((lang) => {
                const on = extraLanguage === lang;
                return (
                  <button
                    key={lang}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setExtraLanguage(on ? "" : lang)}
                    className={`${settingChoiceClass(on)} h-8 px-3 text-sm ${
                      on ? "font-medium text-l1" : "text-l2 hover:text-l1"
                    }`}
                  >
                    {lang}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* 4. 文献来源：流程里有检索步才问 */}
        {activeSteps.slice(startIndex).some((step) => step.asksLitSource) && <div className="rounded-xl ccode-well px-3 py-2.5">
          <span className="mb-1.5 block text-xs font-medium text-l1">文献来源</span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="文献来源">
            {LIT_SOURCE_CHOICES.map((choice) => {
              const on = chosenLitSource === choice.id;
              return (
                <button
                  key={choice.id}
                  type="button"
                  aria-pressed={on}
                  title={choice.note}
                  onClick={() => setChosenLitSource(on ? "" : choice.id)}
                  className={`${settingChoiceClass(on)} h-8 px-3 text-sm whitespace-nowrap ${
                    on ? "font-medium text-l1" : "text-l2 hover:text-l1"
                  }`}
                >
                  {choice.label}
                </button>
              );
            })}
          </div>
        </div>}

        {/* 5. 其余 projectSettings：多于两项才折叠在「更多设定」 */}
        {moreIndices.length > 0 && (
          <div className={foldMore ? "pt-0.5" : undefined}>
            {foldMore && (
              <button
                type="button"
                aria-expanded={moreSettingsOpen}
                onClick={() => setMoreSettingsOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-l2 transition-colors hover:bg-hover hover:text-l1"
              >
                {moreSettingsOpen ? (
                  <ChevronDown size={14} strokeWidth={1.8} aria-hidden="true" />
                ) : (
                  <ChevronRight size={14} strokeWidth={1.8} aria-hidden="true" />
                )}
                <span>更多设定</span>
                <span className="text-micro text-l4">
                  （
                  {moreFilledCount > 0
                    ? `已选 ${moreFilledCount}/${moreIndices.length}`
                    : `${moreIndices.length} 项可选`}
                  ）
                </span>
              </button>
            )}
            {(moreSettingsOpen || !foldMore) && (
              <div className={`space-y-2 ${foldMore ? "mt-2" : ""}`}>
                {moreIndices.map((idx) => {
                  const field = parsedSettings[idx];
                  if (!field) return null;
                  return (
                    <TemplateSettingFieldRow
                      key={field.q}
                      field={field}
                      value={answers[idx] ?? ""}
                      answersByQ={answersByQ}
                      customOpen={Boolean(customOpen[idx])}
                      followUpValue={followUps[idx] ?? ""}
                      onToggleCustom={(nextOpen) =>
                        setCustomOpen((prev) => ({ ...prev, [idx]: nextOpen }))
                      }
                      onChangeValue={(nextVal) => updateSettingAnswer(idx, nextVal)}
                      onChangeFollowUp={(nextFu) =>
                        setFollowUps((prev) => ({ ...prev, [idx]: nextFu }))
                      }
                    />
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {settledQs.length > 0 && (
        <p className="mt-2 text-xs text-l3" title={settledQs.map((q) => `${q}：${settled[q]}`).join("\n")}>
          沿用项目里已定的：{settledQs.join("、")}。要改去项目设置。
        </p>
      )}

      {alreadyAppliedMsg && (
        <NoticeBar tone="warn" className="mt-3">
          {alreadyAppliedMsg}
        </NoticeBar>
      )}
      {error && (
        <NoticeBar tone="err" className="mt-3">
          {error}
        </NoticeBar>
      )}

      <div className="mt-3.5 flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          disabled={busyId !== null}
          onClick={onCancel}
          className={secondaryActionClass}
        >
          {settingsOnly ? "先跳过" : "取消"}
        </button>
        <button
          type="button"
          disabled={busyId !== null || !canApply}
          onClick={onApply}
          className={`${primaryActionClass} disabled:opacity-50`}
        >
          {busyId === selectedTpl.id ? "写入中…" : settingsOnly ? "保存设定" : "保存设定并应用"}
        </button>
      </div>
    </section>
  );
}
