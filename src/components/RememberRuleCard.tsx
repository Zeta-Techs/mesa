import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { BookmarkCheck } from "lucide-react";
import { formatRuleTargetLine, type RememberRuleResultDto } from "../reviewer";
import type { TaskPackDto } from "../types";
import { toast } from "../toast";
import { compactPrimaryActionClass, fieldClass, ghostActionClass } from "./PageFrame";
import Select from "./Select";

/**
 * §7.7「记住你的口径」长期要求沉淀卡（含拍板第 63 条「也记进我的任务」）：
 * - 用户点击才写回 `.ccode/project.toml` 对应步骤简报的「本步补充要求」；
 * - 勾「也记进我的任务」（默认不勾）同步写入用户已有自定义团对应步骤简报；
 * - 项目尚未保存为自定义团时，勾选区提示「先另存一份我的版本」，调用 `onRequestSavePack` 走现有 SavePackModal。
 */
export default function RememberRuleCard({
  projectRoot,
  stepName,
  initialRule = "",
  onSaved,
  onRequestSavePack,
}: {
  projectRoot: string;
  stepName: string;
  initialRule?: string;
  onSaved?: (res: RememberRuleResultDto) => void;
  onRequestSavePack?: () => void;
}) {
  const [ruleText, setRuleText] = useState(initialRule);
  const [packs, setPacks] = useState<TaskPackDto[]>([]);
  const [alsoPack, setAlsoPack] = useState(false);
  const [selectedPackId, setSelectedPackId] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [savedTip, setSavedTip] = useState<string | null>(null);

  useEffect(() => {
    if (initialRule) {
      setRuleText(initialRule);
      setSavedTip(null);
    }
  }, [initialRule]);

  useEffect(() => {
    invoke<TaskPackDto[]>("list_task_packs")
      .then((list) => {
        setPacks(list);
        if (list.length > 0) {
          setSelectedPackId((cur) => cur || list[0].id);
        }
      })
      .catch(() => setPacks([]));
  }, []);

  const targetPack = packs.find((p) => p.id === selectedPackId) ?? null;

  async function handleSave() {
    const trimmed = ruleText.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const res = await invoke<RememberRuleResultDto>("reviewer_remember_rule", {
        projectRoot,
        stepName,
        ruleText: trimmed,
        alsoPackId: alsoPack && targetPack ? targetPack.id : null,
      });
      setRuleText("");
      const msg = res.updatedPackName
        ? `已记进「${res.stepName}」并同步写进我的任务「${res.updatedPackName}」`
        : `已记进「${res.stepName}」的长期要求`;
      setSavedTip(msg);
      toast(msg, "success");
      onSaved?.(res);
    } catch (reason) {
      toast(`保存长期要求失败：${String(reason)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label="记住你的口径"
      className="rounded-xl border border-hairline px-3.5 py-3 text-xs"
    >
      <div className="flex items-center gap-1.5 font-medium text-l1">
        <BookmarkCheck size={14} strokeWidth={1.8} className="text-cta" aria-hidden="true" />
        <span>记住你的口径（沉淀为「{stepName}」长期要求）</span>
      </div>
      <p className="mt-1 text-micro text-l3">
        {formatRuleTargetLine(stepName, alsoPack && targetPack ? targetPack.name : null)}
      </p>

      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input
          type="text"
          aria-label="要长期记住的本步口径"
          value={ruleText}
          onChange={(e) => {
            setRuleText(e.target.value);
            setSavedTip(null);
          }}
          placeholder="例如：引文统一用 Nature 风格；讨论段先写机制再写临床局限…"
          className={`${fieldClass} !h-8 min-w-[200px] flex-1 !text-xs`}
        />
        <button
          type="button"
          disabled={busy || !ruleText.trim()}
          onClick={() => void handleSave()}
          className={`${compactPrimaryActionClass} disabled:opacity-50`}
        >
          {busy ? "保存中…" : "记住这条口径"}
        </button>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-2 text-micro text-l3">
        {packs.length > 0 ? (
          <>
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={alsoPack}
                onChange={(e) => setAlsoPack(e.target.checked)}
                className="accent-cta"
              />
              <span>也记进我的任务</span>
            </label>
            {alsoPack && (
              <Select
                aria-label="选择要同步写入的我的任务"
                value={selectedPackId}
                onChange={(e) => setSelectedPackId(e.target.value)}
                className="h-6 rounded border border-field bg-canvas px-1.5 text-micro text-l1"
              >
                {packs.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} · {stepName}
                  </option>
                ))}
              </Select>
            )}
          </>
        ) : (
          <div className="flex items-center gap-2">
            <span>想把这条口径带给以后新开的课题？</span>
            {onRequestSavePack ? (
              <button
                type="button"
                onClick={onRequestSavePack}
                className={`${ghostActionClass} !h-6 !px-2 !text-micro`}
              >
                先另存一份我的版本
              </button>
            ) : (
              <span className="text-l4">可在模板库点「另存为我的版本」后再勾选同步</span>
            )}
          </div>
        )}
      </div>

      {savedTip && <p className="mt-1.5 text-micro text-ok-text">{savedTip}</p>}
    </section>
  );
}
