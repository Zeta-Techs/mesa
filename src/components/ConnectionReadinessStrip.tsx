import type { ConnectionReadiness } from "../chat-model-eligibility";

function pillToneClass(tone: "ok" | "warn" | "err" | "muted"): string {
  switch (tone) {
    case "ok":
      return "bg-ok/80 text-ok-text";
    case "warn":
      return "bg-warn/80 text-warn-text";
    case "err":
      return "bg-err/80 text-err-text";
    case "muted":
      return "bg-inset text-l3";
  }
}

/**
 * 连接四态就绪徽标条（R12 · V12A / V12B / M13）：
 * 在上手向导与连接页以统一口径同时呈现「已配置 / 本机可启动 / 最近成功或未知」及模型用途、计费方式，
 * 避免把「装好 CLI」或「刚保存配置」误示为已收到真实回复。
 */
export function ConnectionReadinessStrip({
  readiness,
  compact = false,
  onRepair,
  repairLabel,
}: {
  readiness: ConnectionReadiness;
  compact?: boolean;
  onRepair?: (() => void) | null;
  repairLabel?: string | null;
}) {
  const configuredTone = readiness.configured === "ready" ? "ok" : "warn";
  const launchTone =
    readiness.launchable === "yes"
      ? "ok"
      : readiness.launchable === "no"
        ? "err"
        : "muted";
  const verifyTone =
    readiness.verification === "replied" || readiness.verification === "probed"
      ? "ok"
      : readiness.verification === "failed"
        ? "err"
        : "muted";

  return (
    <div
      data-connection-readiness="1"
      className={`flex flex-wrap items-center gap-1.5 ${compact ? "text-micro" : "text-xs"}`}
    >
      <span
        data-readiness-configured={readiness.configured}
        className={`inline-flex items-center rounded-full px-2 py-0.5 ${pillToneClass(configuredTone)}`}
      >
        {readiness.configuredLabel}
      </span>
      <span
        data-readiness-launchable={readiness.launchable}
        title={readiness.blockingReason ?? undefined}
        className={`inline-flex items-center rounded-full px-2 py-0.5 ${pillToneClass(launchTone)}`}
      >
        {readiness.launchableLabel}
      </span>
      <span
        data-readiness-verification={readiness.verification}
        title={
          readiness.lastSucceededAt && readiness.lastSucceededAt !== "verified"
            ? `最近验证时间：${readiness.lastSucceededAt}`
            : undefined
        }
        className={`inline-flex items-center rounded-full px-2 py-0.5 ${pillToneClass(verifyTone)}`}
      >
        {readiness.verificationLabel}
      </span>
      {!compact && (
        <>
          <span className="inline-flex items-center rounded-full bg-inset px-2 py-0.5 text-l3">
            {readiness.modelPurposeLabel}
          </span>
          <span className="inline-flex items-center rounded-full bg-inset px-2 py-0.5 text-l3">
            {readiness.billingLabel}
          </span>
        </>
      )}
      {onRepair && repairLabel && (
        <button
          type="button"
          data-readiness-repair="1"
          onClick={onRepair}
          className="ml-0.5 inline-flex items-center rounded-full border border-cta/40 bg-cta/10 px-2.5 py-0.5 font-medium text-cta transition-colors hover:bg-cta/15"
        >
          {repairLabel}
        </button>
      )}
    </div>
  );
}
