import { useId, useMemo, useState } from "react";
import { calibrateScreening, pickHeterogeneousCalibrationSample, type CalibrationRecord } from "../screening-calibration";
import { InlineNotice, quietActionClass, surfaceFieldClass } from "./PageFrame";

const RELEVANCE = { high: "高相关", borderline: "边界", low: "低相关", unknown: "未标注" };
const DECISIONS = { included: "已纳入", pending: "待确认", excluded: "已排除", unknown: "未判定" };
const ACCESS = { fulltext: "已有全文", abstract: "仅摘要", paywalled: "付费墙待获取", missing: "缺件", unknown: "未核对" };

export function ScreeningCalibrationSection({ records }: { records: CalibrationRecord[] }) {
  const [expanded, setExpanded] = useState(false);
  const [showSample, setShowSample] = useState(false);
  const [rule, setRule] = useState("");
  const rulesId = useId();
  const calibration = useMemo(() => expanded ? calibrateScreening(records, rule) : null, [records, expanded, rule]);
  const sample = useMemo(() => showSample ? pickHeterogeneousCalibrationSample(records) : [], [records, showSample]);
  const rules = useMemo(() => [...new Set(records.map((row) => row.rule).filter(Boolean))], [records]);

  return (
    <details
      className="mt-3 rounded-md border border-hairline bg-surface"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary aria-label="试筛校准与缺口盘点" className="cursor-pointer rounded-md px-3 py-2 text-sm font-medium text-l1 focus-visible:outline-2">
        试筛校准与缺口盘点
      </summary>
      {calibration && (
        <div className="space-y-3 border-t border-hairline px-3 py-3 text-xs">
          <div className="grid grid-cols-3 gap-2" aria-label="清单分布">
            <div className="rounded-md border border-hairline bg-inset p-2">
              <h5 className="mb-1 font-medium text-l1">相关程度</h5>
              {Object.entries(calibration.relevance).map(([key, value]) => (
                <p key={key} className="text-l3">{RELEVANCE[key as keyof typeof RELEVANCE]} <span className="tabular-nums text-l1">{value}</span></p>
              ))}
            </div>
            <div className="rounded-md border border-hairline bg-inset p-2">
              <h5 className="mb-1 font-medium text-l1">纳排状态</h5>
              {Object.entries(calibration.decisions).map(([key, value]) => (
                <p key={key} className="text-l3">{DECISIONS[key as keyof typeof DECISIONS]} <span className="tabular-nums text-l1">{value}</span></p>
              ))}
            </div>
            <div className="rounded-md border border-hairline bg-inset p-2">
              <h5 className="mb-1 font-medium text-l1">原文获取状态</h5>
              {Object.entries(calibration.fullText).map(([key, value]) => (
                <p key={key} className="text-l3">{ACCESS[key as keyof typeof ACCESS]} <span className="tabular-nums text-l1">{value}</span></p>
              ))}
            </div>
          </div>
          <section aria-label="异质试筛">
            <button type="button" aria-label="抽取试筛样本" className={quietActionClass} onClick={() => setShowSample(true)}>
              抽取试筛样本
            </button>
            {showSample && (
              <ul className="space-y-1" aria-live="polite">
                {sample.map(({ label, record }) => (
                  <li key={label} className="rounded-md border border-hairline bg-canvas px-2 py-1.5">
                    <span className="font-medium text-l2">{label} </span>
                    {record ? <><span className="text-l1">{record.title}</span> <span className="text-l3">{record.reason}</span></> : <span className="text-warn-text">没有可用样本</span>}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-label="重复题录合并候选" className="space-y-1">
            <h5 className="font-medium text-l1">重复题录合并候选</h5>
            {calibration.duplicateGroups.length === 0 && <p className="text-l3">当前未发现合并候选。</p>}
            {calibration.duplicateGroups.map(({ basis, rows }) => (
              <details key={JSON.stringify(rows.map((row) => row.id))} className="rounded-md border border-hairline bg-canvas px-2 py-1.5">
                <summary aria-label={basis + "，" + rows[0].title} className="cursor-pointer text-l2 focus-visible:outline-2">{basis} · {rows[0].title} · {rows.length} 条</summary>
                <ul className="mt-1 space-y-1">
                  {rows.map((row, index) => (
                    <li key={row.id + index} className="text-l3">
                      <span className="text-l1">{row.id} · {row.title}</span> · {row.source || "来源未登记"} · {DECISIONS[row.decision]}
                      {row.manualDecision && " · 人工决定"} · {row.reason || "未记录理由"}
                    </li>
                  ))}
                </ul>
              </details>
            ))}
          </section>
          <section aria-label="规则调整影响预览" className="space-y-1">
            <h5 className="font-medium text-l1">规则调整影响预览</h5>
            <label className="block text-l3">
              拟调整的纳排口径
              <input
                aria-label="拟调整的纳排口径"
                list={rulesId}
                value={rule}
                onChange={(event) => setRule(event.target.value)}
                className={surfaceFieldClass}
              />
            </label>
            <datalist id={rulesId}>
              {rules.map((value) => <option key={value} value={value} />)}
            </datalist>
            {rule.trim() && (
              <div aria-live="polite">
                {!calibration.knownRule && <p className="text-l3">清单中没有这条规则的绑定记录，以下为可能受影响的候选。</p>}
                <p className="text-l2">待复查候选 {calibration.affected.length} 条</p>
                {calibration.affected.length > 0 && <ul className="max-h-40 overflow-y-auto">
                  {calibration.affected.map((row, index) => <li className="text-l3" key={row.id + index}>{row.id} · {row.title}</li>)}
                </ul>}
                <InlineNotice tone="warn" className="mt-1">预览保留人工决定。缺摘要或付费墙仍按原纳排决定显示。</InlineNotice>
              </div>
            )}
          </section>
        </div>
      )}
    </details>
  );
}
