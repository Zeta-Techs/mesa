import { useMemo, useRef, useState } from "react";
import {
  PIPELINE_TEMPLATES,
  settingsForTemplateApply,
  type PipelineTemplateDef,
  type SubmissionMode,
} from "./pipeline-presets";
import { isSettingPlaceholder } from "./project-context";
import { settledStartPoint, startPointLine, startPointsOf } from "./start-points";
import {
  answerWithFollowUp,
  isSettingOptionHidden,
  parseSettingLine,
  partitionMainChatSettings,
} from "./setting-choices";

/** 项目设定行 → 已经定下来的「名称 → 取值」（占位行不算） */
export function settledSettings(lines: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of lines) {
    const at = line.search(/[：:]/);
    if (at <= 0 || isSettingPlaceholder(line)) continue;
    const value = line.slice(at + 1).trim();
    if (value) out[line.slice(0, at).trim()] = value;
  }
  return out;
}

/** 主对话设定卡的填写状态：选了哪套模板、各项填了什么。只管表单，不读写项目。 */
export function useTemplateSettingsForm() {
  const [selectedTpl, setSelectedTpl] = useState<PipelineTemplateDef | null>(null);
  const [submissionMode, setSubmissionMode] = useState<SubmissionMode>("initial");
  const [submissionRound, setSubmissionRound] = useState(1);
  const [topic, setTopic] = useState("");
  const topicEditedRef = useRef(false);
  const [chosenLitSource, setChosenLitSource] = useState<string>("");
  const [extraLanguage, setExtraLanguage] = useState<string>("");
  const [answers, setAnswers] = useState<string[]>([]);
  const [customOpen, setCustomOpen] = useState<Record<number, boolean>>({});
  const [followUps, setFollowUps] = useState<Record<number, string>>({});
  const [moreSettingsOpen, setMoreSettingsOpen] = useState(false);
  /** 手上已有的东西（START_POINTS 的 have）；空 = 从头做 */
  const [startHave, setStartHave] = useState("");
  /** 项目里已经定过的设定：改它走项目设置，这里只列出来，不重问 */
  const [settled, setSettled] = useState<Record<string, string>>({});

  const parsedSettings = useMemo(
    () => selectedTpl?.projectSettings?.map(parseSettingLine) ?? [],
    [selectedTpl],
  );
  const partition = useMemo(
    () =>
      selectedTpl
        ? partitionMainChatSettings(selectedTpl.id, parsedSettings)
        : { purposeIndex: -1, languageIndex: -1, moreIndices: [], foldMore: false, fixedEnglish: false },
    [selectedTpl, parsedSettings],
  );
  const answersByQ = useMemo(() => {
    const map: Record<string, string> = {};
    for (let i = 0; i < parsedSettings.length; i += 1) {
      map[parsedSettings[i].q] = answers[i] ?? "";
    }
    return map;
  }, [parsedSettings, answers]);

  /** 换一套模板填：上一套的回答不带过来，主题与文献来源留着。projectLines = 项目现有的设定行，不给就沿用上次的 */
  function openTemplate(
    templateId: string,
    projectLines?: readonly string[],
    submission: { mode: SubmissionMode; round: number } = { mode: "initial", round: 1 },
  ): PipelineTemplateDef | null {
    const tpl = PIPELINE_TEMPLATES.find((t) => t.id === templateId);
    if (!tpl) return null;
    if (projectLines) setSettled(settledSettings(projectLines));
    setSelectedTpl(tpl);
    setSubmissionMode(submission.mode);
    setSubmissionRound(submission.round);
    setAnswers((tpl.projectSettings ?? []).map(() => ""));
    setCustomOpen({});
    setFollowUps({});
    setExtraLanguage("");
    setStartHave("");
    setMoreSettingsOpen(false);
    return tpl;
  }

  function closeTemplate() {
    setSelectedTpl(null);
    setMoreSettingsOpen(false);
  }

  function reset() {
    closeTemplate();
    setTopic("");
    topicEditedRef.current = false;
    setChosenLitSource("");
    setExtraLanguage("");
    setStartHave("");
    setAnswers([]);
    setCustomOpen({});
    setFollowUps({});
    setSettled({});
  }

  function editTopic(value: string) {
    topicEditedRef.current = true;
    setTopic(value);
  }

  function updateSettingAnswer(index: number, nextValue: string) {
    setAnswers((prev) => {
      const next = prev.map((a, j) => (j === index ? nextValue : a));
      const nextByQ: Record<string, string> = {};
      for (let k = 0; k < parsedSettings.length; k += 1) {
        nextByQ[parsedSettings[k].q] = next[k] ?? "";
      }
      return next.map((val, k) => {
        const field = parsedSettings[k];
        if (!field?.options || !val) return val;
        return isSettingOptionHidden(field.q, val, nextByQ) ? "" : val;
      });
    });
  }

  const settledStart = selectedTpl ? settledStartPoint(selectedTpl.id, selectedTpl.name, settled) : null;
  const startPoint = settledStart ?? (selectedTpl && startPointsOf(selectedTpl.id).find((point) => point.have === startHave)) ?? null;

  /** 填的内容 → 写盘用的设定行；startStepName = 起点那步在这个项目里的名字（撞名时会改） */
  function filledSettings(tpl: PipelineTemplateDef, startStepName?: string): string[] {
    const filled = answers.map((a, i) => answerWithFollowUp(parsedSettings[i].q, a, followUps[i] ?? ""));
    const lines = settingsForTemplateApply(tpl, filled);
    if (!partition.fixedEnglish && partition.languageIndex < 0 && extraLanguage.trim() && !settled["写作语言"]) {
      lines.push(`写作语言：${extraLanguage.trim()}`);
    }
    if (startPoint && startStepName) lines.unshift(startPointLine(tpl.name, startStepName, startPoint));
    return lines;
  }

  return {
    selectedTpl,
    submissionMode,
    setSubmissionMode,
    submissionRound,
    setSubmissionRound,
    topic,
    setTopic,
    editTopic,
    topicEditedRef,
    chosenLitSource,
    setChosenLitSource,
    extraLanguage,
    setExtraLanguage,
    answers,
    customOpen,
    setCustomOpen,
    followUps,
    setFollowUps,
    moreSettingsOpen,
    setMoreSettingsOpen,
    parsedSettings,
    partition,
    answersByQ,
    settled,
    startPoint,
    startSettled: settledStart !== null,
    setStartHave,
    openTemplate,
    closeTemplate,
    reset,
    updateSettingAnswer,
    filledSettings,
  };
}

export type TemplateSettingsForm = ReturnType<typeof useTemplateSettingsForm>;
