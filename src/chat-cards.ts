/**
 * 聊天层「风格 A · 主题建筑感」结构化卡片解析与校验（纯逻辑，零 DOM / React 依赖）。
 *
 * 约定：AI 回复中用 ```mesa-card 围栏输出一段 JSON；解析或字段校验不通过时
 * fail-closed 回退为普通 Markdown 代码块，绝不吞掉正文、绝不执行原始 HTML。
 */

import { validateSecretVarName } from "./session-secrets.ts";

export type CardTone = "ok" | "warn" | "err" | "neutral";

export interface MetricsCardSpec {
  type: "metrics";
  title?: string;
  subtitle?: string;
  footnote?: string;
  items: Array<{
    label: string;
    value: string;
    unit?: string;
    delta?: string;
    tone?: CardTone;
  }>;
}

export interface CompareCardSpec {
  type: "compare";
  title?: string;
  subtitle?: string;
  columns: string[];
  rows: Array<{
    cells: string[];
    recommended?: boolean;
  }>;
  recommendation?: {
    title: string;
    body?: string;
  };
}

export interface StepsCardSpec {
  type: "steps";
  title?: string;
  subtitle?: string;
  items: Array<{
    title: string;
    detail?: string;
    done?: boolean;
  }>;
}

export interface TimelineCardSpec {
  type: "timeline";
  title?: string;
  subtitle?: string;
  badge?: string;
  items: Array<{
    title: string;
    meta?: string;
    detail?: string;
    status?: "done" | "now" | "todo";
  }>;
}

export interface ChartCardSpec {
  type: "chart";
  title?: string;
  subtitle?: string;
  mode?: "line" | "bar";
  unit?: string;
  labels: string[];
  series: Array<{
    name: string;
    values: number[];
  }>;
}

export interface DraftsCardSpec {
  type: "drafts";
  title?: string;
  subtitle?: string;
  items: Array<{
    label: string;
    subject?: string;
    note?: string;
    body: string;
  }>;
}

export interface LinksCardSpec {
  type: "links";
  title?: string;
  subtitle?: string;
  items: Array<{
    title: string;
    host?: string;
    desc?: string;
    url?: string;
    badge?: string;
    badgeTone?: "accent" | "ok" | "neutral";
    citeKey?: string;
  }>;
}

export interface QuizCardSpec {
  type: "quiz";
  title?: string;
  subtitle?: string;
  items: Array<{
    question: string;
    options: string[];
    answer: number;
    explanation?: string;
  }>;
}

export type FormCardField =
  | {
      kind: "radio";
      id: string;
      label: string;
      options: Array<{ value: string; label: string; desc?: string }>;
      defaultValue?: string;
    }
  | {
      kind: "multi";
      id: string;
      label: string;
      options: string[];
      defaultValue?: string[];
    }
  | {
      kind: "select";
      id: string;
      label: string;
      options: string[];
      defaultValue?: string;
    }
  | {
      kind: "range";
      id: string;
      label: string;
      min: number;
      max: number;
      step?: number;
      unit?: string;
      defaultValue?: number;
    }
  | {
      kind: "text";
      id: string;
      label: string;
      placeholder?: string;
      defaultValue?: string;
    };

export interface FormCardSpec {
  type: "form";
  title: string;
  subtitle?: string;
  submitLabel?: string;
  fields: FormCardField[];
}

export interface ScaleCardSpec {
  type: "scale";
  title: string;
  subtitle?: string;
  unitLabel?: string;
  base: number;
  steps: number[];
  defaultStepIndex?: number;
  unitSuffix?: string;
  items: Array<{
    name: string;
    amount: number;
    unit: string;
  }>;
  instructions?: string[];
}

export interface SecretCardSpec {
  type: "secret";
  varName: string;
  title?: string;
  subtitle?: string;
  hint?: string;
  submitLabel?: string;
}

export type MesaCardSpec =
  | MetricsCardSpec
  | CompareCardSpec
  | StepsCardSpec
  | TimelineCardSpec
  | ChartCardSpec
  | DraftsCardSpec
  | LinksCardSpec
  | QuizCardSpec
  | FormCardSpec
  | ScaleCardSpec
  | SecretCardSpec;

export type ChatMarkdownSegment =
  | { kind: "markdown"; text: string }
  | { kind: "card"; spec: MesaCardSpec; raw: string };

const MAX_ITEMS = 24;
const MAX_JSON_LEN = 32_000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asStr(v: unknown, max = 400): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t ? t.slice(0, max) : undefined;
}

function asBodyStr(v: unknown, max = 6000): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.replace(/\r\n/g, "\n").trim();
  return t ? t.slice(0, max) : undefined;
}

function asNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function asTone(v: unknown): CardTone | undefined {
  if (v === "ok" || v === "up" || v === "positive" || v === "good") return "ok";
  if (v === "warn" || v === "warning" || v === "caution") return "warn";
  if (v === "err" || v === "down" || v === "negative" || v === "bad" || v === "error") return "err";
  if (v === "neutral" || v === "flat") return "neutral";
  return undefined;
}

function normalizeFormKind(v: unknown): FormCardField["kind"] | null {
  if (typeof v !== "string") return null;
  switch (v.trim().toLowerCase()) {
    case "radio":
    case "single":
    case "single_choice":
    case "choice":
      return "radio";
    case "multi":
    case "multiple":
    case "multi_choice":
    case "checkbox":
    case "checkboxes":
    case "tags":
      return "multi";
    case "select":
    case "dropdown":
      return "select";
    case "range":
    case "slider":
      return "range";
    case "text":
    case "textarea":
    case "input":
    case "short_text":
    case "long_text":
      return "text";
    default:
      return null;
  }
}

function optionText(o: unknown, max: number): string | undefined {
  if (typeof o === "string") return asStr(o, max);
  if (isRecord(o)) return asStr(o.label ?? o.value, max);
  return undefined;
}

/** 仅允许标准 http(s) 外链，拒绝 javascript: / data: / file: 等协议 */
export function safeCardUrl(v: unknown): string | undefined {
  const s = asStr(v, 1000);
  if (!s) return undefined;
  try {
    const u = new URL(s);
    if (u.protocol === "http:" || u.protocol === "https:") return u.toString();
  } catch {
    return undefined;
  }
  return undefined;
}

/** 校验并归一化单张卡片 JSON；不合法返回 null（调用方回落原代码块） */
export function parseMesaCardSpec(rawJson: string): MesaCardSpec | null {
  const trimmed = rawJson.trim();
  if (!trimmed || trimmed.length > MAX_JSON_LEN) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string") return null;

  const title = asStr(parsed.title, 160);
  const subtitle = asStr(parsed.subtitle ?? parsed.description ?? parsed.desc, 280);

  switch (parsed.type) {
    case "metrics": {
      const rawItems = Array.isArray(parsed.items)
        ? parsed.items
        : Array.isArray(parsed.metrics)
          ? parsed.metrics
          : null;
      if (!rawItems) return null;
      const items = rawItems
        .slice(0, 8)
        .map((row) => {
          if (!isRecord(row)) return null;
          const label = asStr(row.label ?? row.name ?? row.title, 80);
          const value =
            typeof row.value === "number" && Number.isFinite(row.value)
              ? String(row.value)
              : asStr(row.value, 60);
          if (!label || !value) return null;
          return {
            label,
            value,
            unit: asStr(row.unit, 16),
            delta: asStr(row.delta ?? row.change ?? row.note, 80),
            tone: asTone(row.tone ?? row.trend),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      if (items.length === 0) return null;
      const footnote = asStr(parsed.footnote ?? parsed.footer, 260);
      return { type: "metrics", title, subtitle, footnote, items };
    }

    case "compare": {
      const rawCols = Array.isArray(parsed.columns)
        ? parsed.columns
        : Array.isArray(parsed.headers)
          ? parsed.headers
          : null;
      if (!rawCols || !Array.isArray(parsed.rows)) return null;
      const columns = rawCols
        .slice(0, 8)
        .map((c) => asStr(c, 60))
        .filter((x): x is string => Boolean(x));
      if (columns.length < 2) return null;
      const rows = parsed.rows
        .slice(0, MAX_ITEMS)
        .map((row) => {
          const rawCells = Array.isArray(row)
            ? row
            : isRecord(row) && Array.isArray(row.cells)
              ? row.cells
              : null;
          if (!rawCells) return null;
          const cells = rawCells.slice(0, columns.length).map((c) => {
            if (typeof c === "number" && Number.isFinite(c)) return String(c);
            return typeof c === "string" ? c.trim().slice(0, 200) : "";
          });
          if (cells.length === 0 || cells.every((c) => !c)) return null;
          while (cells.length < columns.length) cells.push("");
          return { cells, recommended: isRecord(row) && row.recommended === true };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      if (rows.length === 0) return null;
      let recommendation: CompareCardSpec["recommendation"];
      if (typeof parsed.recommendation === "string") {
        const rt = asStr(parsed.recommendation, 200);
        if (rt) recommendation = { title: rt };
      } else if (isRecord(parsed.recommendation)) {
        const rt = asStr(parsed.recommendation.title, 200);
        if (rt) recommendation = { title: rt, body: asStr(parsed.recommendation.body ?? parsed.recommendation.desc, 400) };
      }
      return { type: "compare", title, subtitle, columns, rows, recommendation };
    }

    case "steps": {
      const rawItems = Array.isArray(parsed.items)
        ? parsed.items
        : Array.isArray(parsed.steps)
          ? parsed.steps
          : null;
      if (!rawItems) return null;
      const items = rawItems
        .slice(0, MAX_ITEMS)
        .map((row) => {
          if (typeof row === "string") {
            const t = asStr(row, 180);
            return t ? { title: t } : null;
          }
          if (!isRecord(row)) return null;
          const t = asStr(row.title ?? row.label ?? row.text, 180);
          if (!t) return null;
          return {
            title: t,
            detail: asStr(row.detail ?? row.desc ?? row.description, 320),
            done: row.done === true || row.completed === true || row.status === "done",
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      if (items.length === 0) return null;
      return { type: "steps", title, subtitle, items };
    }

    case "timeline": {
      const rawItems = Array.isArray(parsed.items)
        ? parsed.items
        : Array.isArray(parsed.events)
          ? parsed.events
          : Array.isArray(parsed.milestones)
            ? parsed.milestones
            : null;
      if (!rawItems) return null;
      const items = rawItems
        .slice(0, MAX_ITEMS)
        .map((row) => {
          if (!isRecord(row)) return null;
          const t = asStr(row.title ?? row.label, 160);
          if (!t) return null;
          const rawStatus = typeof row.status === "string" ? row.status.toLowerCase() : "";
          const status: "done" | "now" | "todo" =
            rawStatus === "done" || rawStatus === "completed"
              ? "done"
              : rawStatus === "now" || rawStatus === "current" || rawStatus === "in_progress" || rawStatus === "active"
                ? "now"
                : "todo";
          return {
            title: t,
            meta: asStr(row.meta ?? row.time ?? row.date, 80),
            detail: asStr(row.detail ?? row.desc ?? row.description, 320),
            status,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      if (items.length === 0) return null;
      return { type: "timeline", title, subtitle, badge: asStr(parsed.badge, 40), items };
    }

    case "chart": {
      const rawLabels = Array.isArray(parsed.labels)
        ? parsed.labels
        : Array.isArray(parsed.categories)
          ? parsed.categories
          : null;
      const rawSeries = Array.isArray(parsed.series)
        ? parsed.series
        : Array.isArray(parsed.datasets)
          ? parsed.datasets
          : null;
      if (!rawLabels || !rawSeries) return null;
      const labels = rawLabels
        .slice(0, 16)
        .map((l) => asStr(String(l), 40))
        .filter((x): x is string => Boolean(x));
      if (labels.length < 2) return null;
      const series = rawSeries
        .slice(0, 3)
        .map((s) => {
          if (!isRecord(s)) return null;
          const rawVals = Array.isArray(s.values) ? s.values : Array.isArray(s.data) ? s.data : null;
          if (!rawVals) return null;
          const name = asStr(s.name ?? s.label, 60);
          const values = rawVals.slice(0, labels.length).map(asNum);
          if (!name || values.length !== labels.length || values.some((v) => v === undefined)) {
            return null;
          }
          return { name, values: values as number[] };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      if (series.length === 0) return null;
      const mode = parsed.mode === "bar" ? "bar" : "line";
      return {
        type: "chart",
        title,
        subtitle,
        mode,
        unit: asStr(parsed.unit, 16),
        labels,
        series,
      };
    }

    case "drafts": {
      const rawItems = Array.isArray(parsed.items)
        ? parsed.items
        : Array.isArray(parsed.drafts)
          ? parsed.drafts
          : Array.isArray(parsed.versions)
            ? parsed.versions
            : null;
      if (!rawItems) return null;
      const items = rawItems
        .slice(0, 6)
        .map((row) => {
          if (!isRecord(row)) return null;
          const label = asStr(row.label ?? row.title ?? row.name, 60);
          const body = asBodyStr(row.body ?? row.content ?? row.text, 6000);
          if (!label || !body) return null;
          return {
            label,
            subject: asStr(row.subject, 200),
            note: asStr(row.note, 200),
            body,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      if (items.length === 0) return null;
      return { type: "drafts", title, subtitle, items };
    }

    case "links": {
      const rawItems = Array.isArray(parsed.items)
        ? parsed.items
        : Array.isArray(parsed.links)
          ? parsed.links
          : Array.isArray(parsed.sources)
            ? parsed.sources
            : null;
      if (!rawItems) return null;
      const items = rawItems
        .slice(0, 12)
        .map((row) => {
          if (!isRecord(row)) return null;
          const t = asStr(row.title, 220);
          if (!t) return null;
          const rawBadgeTone = row.badgeTone ?? row.badge_tone;
          const badgeTone: "accent" | "ok" | "neutral" | undefined =
            rawBadgeTone === "accent" || rawBadgeTone === "ok" || rawBadgeTone === "neutral"
              ? rawBadgeTone
              : undefined;
          return {
            title: t,
            host: asStr(row.host ?? row.source, 120),
            desc: asStr(row.desc ?? row.description ?? row.summary, 360),
            url: safeCardUrl(row.url),
            badge: asStr(row.badge, 40),
            badgeTone,
            citeKey: asStr(row.citeKey ?? row.cite_key, 80),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      if (items.length === 0) return null;
      return { type: "links", title, subtitle, items };
    }

    case "quiz": {
      const rawItems = Array.isArray(parsed.items)
        ? parsed.items
        : Array.isArray(parsed.questions)
          ? parsed.questions
          : null;
      if (!rawItems) return null;
      const items = rawItems
        .slice(0, 10)
        .map((row) => {
          if (!isRecord(row) || !Array.isArray(row.options)) return null;
          const question = asStr(row.question ?? row.prompt, 300);
          const options = row.options
            .slice(0, 6)
            .map((o) => optionText(o, 200))
            .filter((x): x is string => Boolean(x));
          const answer = asNum(row.answer ?? row.correct ?? row.correctIndex ?? row.correct_index);
          if (
            !question ||
            options.length < 2 ||
            answer === undefined ||
            !Number.isInteger(answer) ||
            answer < 0 ||
            answer >= options.length
          ) {
            return null;
          }
          return {
            question,
            options,
            answer,
            explanation: asStr(row.explanation ?? row.reason, 400),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      if (items.length === 0) return null;
      return { type: "quiz", title, subtitle, items };
    }

    case "form": {
      const rawFields = Array.isArray(parsed.fields)
        ? parsed.fields
        : Array.isArray(parsed.questions)
          ? parsed.questions
          : null;
      if (!title || !rawFields) return null;
      const fields: FormCardField[] = [];
      const usedIds = new Set<string>();
      for (const [idx, raw] of rawFields.slice(0, 8).entries()) {
        if (!isRecord(raw)) continue;
        const kind = normalizeFormKind(raw.kind ?? raw.type);
        if (!kind) continue;
        const label = asStr(raw.label ?? raw.question ?? raw.title, 140);
        if (!label) continue;
        const baseId = asStr(raw.id, 40) ?? `f${idx + 1}`;
        const id = usedIds.has(baseId) ? `${baseId}_${idx + 1}` : baseId;
        usedIds.add(id);
        const rawDefault = raw.defaultValue ?? raw.default_value ?? raw.default;

        if (kind === "radio" && Array.isArray(raw.options)) {
          const options = raw.options
            .slice(0, 8)
            .map((o) => {
              if (typeof o === "string") {
                const s = asStr(o, 120);
                return s ? { value: s, label: s } : null;
              }
              if (!isRecord(o)) return null;
              const lbl = asStr(o.label, 120);
              const val = asStr(o.value, 120) ?? lbl;
              if (!lbl || !val) return null;
              return { value: val, label: lbl, desc: asStr(o.desc ?? o.description, 220) };
            })
            .filter((x): x is NonNullable<typeof x> => x !== null);
          if (options.length < 2) continue;
          const def = asStr(rawDefault, 120);
          fields.push({
            kind: "radio",
            id,
            label,
            options,
            defaultValue: options.some((o) => o.value === def) ? def : options[0].value,
          });
        } else if (kind === "multi" && Array.isArray(raw.options)) {
          const options = raw.options
            .slice(0, 12)
            .map((o) => optionText(o, 80))
            .filter((x): x is string => Boolean(x));
          if (options.length < 2) continue;
          const def = Array.isArray(rawDefault)
            ? rawDefault
                .map((x) => asStr(x, 80))
                .filter((x): x is string => Boolean(x && options.includes(x)))
            : [];
          fields.push({ kind: "multi", id, label, options, defaultValue: def });
        } else if (kind === "select" && Array.isArray(raw.options)) {
          const options = raw.options
            .slice(0, 16)
            .map((o) => optionText(o, 100))
            .filter((x): x is string => Boolean(x));
          if (options.length < 2) continue;
          const def = asStr(rawDefault, 100);
          fields.push({
            kind: "select",
            id,
            label,
            options,
            defaultValue: def && options.includes(def) ? def : options[0],
          });
        } else if (kind === "range") {
          const min = asNum(raw.min);
          const max = asNum(raw.max);
          if (min === undefined || max === undefined || max <= min) continue;
          const step = asNum(raw.step);
          const safeStep = step && step > 0 ? step : 1;
          const def = asNum(rawDefault);
          const clamped =
            def !== undefined ? Math.min(max, Math.max(min, def)) : Math.round((min + max) / 2);
          fields.push({
            kind: "range",
            id,
            label,
            min,
            max,
            step: safeStep,
            unit: asStr(raw.unit, 16),
            defaultValue: clamped,
          });
        } else if (kind === "text") {
          fields.push({
            kind: "text",
            id,
            label,
            placeholder: asStr(raw.placeholder, 160),
            defaultValue: asStr(rawDefault, 400),
          });
        }
      }
      if (fields.length === 0) return null;
      return {
        type: "form",
        title,
        subtitle,
        submitLabel: asStr(parsed.submitLabel ?? parsed.submit_label, 40),
        fields,
      };
    }

    case "scale": {
      const base = asNum(parsed.base);
      const rawItems = Array.isArray(parsed.items)
        ? parsed.items
        : Array.isArray(parsed.ingredients)
          ? parsed.ingredients
          : null;
      if (!title || base === undefined || base <= 0 || !Array.isArray(parsed.steps) || !rawItems) {
        return null;
      }
      const steps = parsed.steps
        .slice(0, 12)
        .map(asNum)
        .filter((x): x is number => x !== undefined && x > 0);
      if (steps.length === 0) return null;
      const items = rawItems
        .slice(0, MAX_ITEMS)
        .map((row) => {
          if (!isRecord(row)) return null;
          const name = asStr(row.name ?? row.label, 80);
          const amount = asNum(row.amount);
          const unit = asStr(row.unit, 24) ?? "";
          if (!name || amount === undefined || amount < 0) return null;
          return { name, amount, unit };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      if (items.length === 0) return null;
      const instructions = Array.isArray(parsed.instructions)
        ? parsed.instructions
            .slice(0, 12)
            .map((s) => asStr(s, 260))
            .filter((x): x is string => Boolean(x))
        : undefined;
      const rawIdx = asNum(parsed.defaultStepIndex ?? parsed.default_step_index);
      const defaultStepIndex =
        rawIdx !== undefined && Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < steps.length
          ? rawIdx
          : Math.max(0, steps.indexOf(base));
      return {
        type: "scale",
        title,
        subtitle,
        unitLabel: asStr(parsed.unitLabel ?? parsed.unit_label, 40),
        base,
        steps,
        defaultStepIndex,
        unitSuffix: asStr(parsed.unitSuffix ?? parsed.unit_suffix, 20),
        items,
        instructions: instructions && instructions.length > 0 ? instructions : undefined,
      };
    }

    case "secret": {
      const rawName = asStr(parsed.varName ?? parsed.var_name ?? parsed.env ?? parsed.key, 64);
      if (!rawName || validateSecretVarName(rawName) !== null) return null;
      return {
        type: "secret",
        varName: rawName.toUpperCase(),
        title,
        subtitle,
        hint: asStr(parsed.hint ?? parsed.placeholder, 240),
        submitLabel: asStr(parsed.submitLabel ?? parsed.submit_label, 40),
      };
    }

    default:
      return null;
  }
}

/** 快速判断正文里是否可能包含 mesa-card 围栏 */
export function hasMesaCardFence(text: string): boolean {
  return /(?:^|\n)[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*mesa-card\b/i.test(text);
}

/**
 * 把 Markdown 正文按 ```mesa-card 围栏切成「普通 Markdown」与「有效卡片」序列。
 * 遵循 CommonMark 围栏规则：普通代码块里的字样不会被误切；JSON 不合法的块原样保留为 Markdown。
 */
export function splitMesaCardBlocks(text: string): ChatMarkdownSegment[] {
  if (!hasMesaCardFence(text)) return [{ kind: "markdown", text }];

  const lines = text.split("\n");
  const segments: ChatMarkdownSegment[] = [];
  let mdBuf: string[] = [];

  const flushMd = () => {
    if (mdBuf.length === 0) return;
    const chunk = mdBuf.join("\n");
    mdBuf = [];
    if (chunk.length > 0) segments.push({ kind: "markdown", text: chunk });
  };

  let inOtherFence: { char: string; len: number } | null = null;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (inOtherFence) {
      mdBuf.push(line);
      const closeRe = new RegExp(`^[ \\t]{0,3}${inOtherFence.char}{${inOtherFence.len},}[ \\t]*$`);
      if (closeRe.test(line)) inOtherFence = null;
      i++;
      continue;
    }

    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\r\n]*)$/.exec(line);
    if (!openMatch) {
      mdBuf.push(line);
      i++;
      continue;
    }

    const fenceStr = openMatch[1];
    const fenceChar = fenceStr[0];
    const fenceLen = fenceStr.length;
    const info = openMatch[2].trim();

    // 非 mesa-card 围栏：照常记录开关状态，防止普通代码里的演示示例被当成真实卡片
    if (!/^mesa-card(?:\s|$)/i.test(info)) {
      mdBuf.push(line);
      inOtherFence = { char: fenceChar, len: fenceLen };
      i++;
      continue;
    }

    // 收集 mesa-card 围栏直到配对收口
    const bodyLines: string[] = [];
    const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
    let j = i + 1;
    let closed = false;
    while (j < lines.length) {
      if (closeRe.test(lines[j])) {
        closed = true;
        break;
      }
      bodyLines.push(lines[j]);
      j++;
    }

    if (!closed) {
      // 未闭合围栏（如截断或仍在生成）：整段原样回落 Markdown
      mdBuf.push(...lines.slice(i));
      break;
    }

    const rawFence = lines.slice(i, j + 1).join("\n");
    const spec = parseMesaCardSpec(bodyLines.join("\n"));
    if (spec) {
      flushMd();
      segments.push({ kind: "card", spec, raw: rawFence });
    } else {
      mdBuf.push(rawFence);
    }
    i = j + 1;
  }

  flushMd();
  return segments.length > 0 ? segments : [{ kind: "markdown", text }];
}

/** 把交互提问表单卡里用户的选择格式化成清晰文本，直接发回给 AI */
export function formatCardFormReply(
  spec: FormCardSpec,
  values: Record<string, string | number | string[]>,
): string {
  const lines = [`关于「${spec.title}」的回复：`];
  for (const field of spec.fields) {
    const val = values[field.id];
    if (field.kind === "radio") {
      const picked = field.options.find((o) => o.value === val)?.label ?? String(val ?? "");
      if (picked) lines.push(`- ${field.label}：${picked}`);
    } else if (field.kind === "multi") {
      const arr = Array.isArray(val) ? val : [];
      lines.push(`- ${field.label}：${arr.length > 0 ? arr.join("、") : "未选择"}`);
    } else if (field.kind === "range") {
      const num = typeof val === "number" ? val : field.defaultValue ?? field.min;
      lines.push(`- ${field.label}：${num}${field.unit ?? ""}`);
    } else if (field.kind === "select") {
      if (typeof val === "string" && val) lines.push(`- ${field.label}：${val}`);
    } else if (field.kind === "text") {
      const txt = typeof val === "string" ? val.trim() : "";
      if (txt) lines.push(`- ${field.label}：${txt}`);
    }
  }
  return lines.join("\n");
}
