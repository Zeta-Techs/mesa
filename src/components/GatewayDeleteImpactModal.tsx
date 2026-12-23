import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowRightLeft, Trash2, X } from "lucide-react";
import {
  gatewayConsumerCategoryLabel,
  type GatewayConsumerReportDto,
} from "../unbind-impact";
import {
  dangerActionClass,
  primaryActionClass,
  quietActionClass,
} from "./PageFrame";
import Select from "./Select";

export default function GatewayDeleteImpactModal({
  report,
  busy,
  onClose,
  onConfirm,
}: {
  report: GatewayConsumerReportDto | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: (opts: { migrateToGatewayId: string | null; unbindProfiles: boolean }) => void;
}) {
  const [migrateToId, setMigrateToId] = useState<string>("");
  const confirmRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!report) return;
    setMigrateToId(
      report.consumers.length > 0 && report.migrationCandidates.length > 0
        ? report.migrationCandidates[0]!.gatewayId
        : "",
    );
  }, [report]);

  if (!report) return null;

  const isUnknown = report.scanStatus !== "complete" || !report.canDelete;
  const hasConsumers = report.consumers.length > 0;
  const hasCandidates = report.migrationCandidates.length > 0;
  const willMigrate = Boolean(hasConsumers && migrateToId.trim());

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`移除网关「${report.gatewayName}」影响确认`}
      data-gateway-delete-impact-modal="1"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
    >
      <div className="w-full max-w-lg rounded-2xl border border-field bg-raised p-4 text-xs shadow-2xl">
        <div className="flex items-center justify-between gap-2 border-b border-hairline pb-2.5">
          <span className="text-sm font-semibold text-l1">
            移除网关「{report.gatewayName}」
          </span>
          <button
            type="button"
            aria-label="关闭移除网关预检"
            onClick={onClose}
            className="flex size-6 items-center justify-center rounded-md text-l3 hover:bg-hover hover:text-l1"
          >
            <X size={14} />
          </button>
        </div>

        <div className="mt-3 max-h-80 space-y-3 overflow-y-auto pr-1">
          {isUnknown ? (
            <div
              role="alert"
              data-gateway-scan-unknown="1"
              className="space-y-1.5 rounded-xl border border-err-text/30 bg-err/35 p-3 text-err-text"
            >
              <p className="flex items-center gap-1.5 font-semibold">
                <AlertTriangle size={14} className="shrink-0" aria-hidden="true" />
                <span>依赖影响范围：未知（已保留原连接与密钥）</span>
              </p>
              <p className="text-micro leading-5">
                以下配置或数据库未能完成读取核实，不能按零引用删除：
              </p>
              <ul className="list-disc space-y-0.5 pl-4 text-micro">
                {report.failedScopes.map((s, idx) => (
                  <li key={`${s}-${idx}`}>{s}</li>
                ))}
              </ul>
            </div>
          ) : !hasConsumers ? (
            <p data-gateway-zero-consumers="1" className="leading-5 text-l2">
              已核查 Agent 连接绑定、内置 AI 直连、出图默认网关、项目岗位绑定、目标任务与定时计划：当前无消费者引用该网关，删除后将一并清除网关密钥。
            </p>
          ) : (
            <>
              <div className="space-y-1.5">
                <p className="font-medium text-l1">
                  实际受影响消费者（共 {report.consumers.length} 项）：
                </p>
                <ul
                  data-gateway-consumer-list="1"
                  className="max-h-40 divide-y divide-hairline overflow-y-auto rounded-lg border border-hairline bg-inset/40"
                >
                  {report.consumers.map((item, idx) => (
                    <li
                      key={`${item.category}-${item.refId}-${idx}`}
                      data-consumer-category={item.category}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5"
                    >
                      <span className="truncate text-l1">{item.label}</span>
                      <span className="shrink-0 rounded bg-canvas px-1.5 py-px text-micro text-l3">
                        {gatewayConsumerCategoryLabel(item.category)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>

              {hasCandidates ? (
                <div className="space-y-1.5 rounded-lg border border-hairline bg-inset/35 p-2.5">
                  <label className="block font-medium text-l1">
                    迁移或清理方式
                  </label>
                  <Select
                    data-gateway-migrate-select="1"
                    value={migrateToId}
                    onChange={(e) => setMigrateToId(e.target.value)}
                    className="h-8 w-full rounded-md border border-field bg-canvas px-2 text-xs text-l1"
                  >
                    {report.migrationCandidates.map((cand) => (
                      <option key={cand.gatewayId} value={cand.gatewayId}>
                        迁移全部受影响配置到「{cand.name}」后再删除
                      </option>
                    ))}
                    <option value="">
                      不迁移：直接解绑清理（定时任务将在下次触发时停下提示重选）
                    </option>
                  </Select>
                </div>
              ) : (
                <p className="rounded-lg bg-warn/35 p-2.5 text-micro leading-5 text-warn-text">
                  当前没有其他可用网关供迁移；确认删除将一并解绑关联连接并清理项目与内置 AI 引用，关联定时任务不会静默改投，将在下次运行时停下提示重选。
                </p>
              )}
            </>
          )}
        </div>

        <div className="mt-4 flex items-center justify-end gap-2 border-t border-hairline pt-3">
          <button
            type="button"
            data-gateway-delete-cancel="1"
            onClick={onClose}
            className={quietActionClass}
          >
            {isUnknown ? "关闭（保留原连接）" : "取消"}
          </button>
          {!isUnknown && (
            <button
              ref={confirmRef}
              type="button"
              disabled={busy}
              data-gateway-delete-confirm="1"
              onClick={() =>
                onConfirm({
                  migrateToGatewayId: willMigrate ? migrateToId : null,
                  unbindProfiles: true,
                })
              }
              className={willMigrate ? primaryActionClass : dangerActionClass}
            >
              {willMigrate ? (
                <>
                  <ArrowRightLeft size={13} aria-hidden="true" />
                  <span>迁移消费者并删除网关</span>
                </>
              ) : (
                <>
                  <Trash2 size={13} aria-hidden="true" />
                  <span>{hasConsumers ? "解绑并删除" : "确认删除"}</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
