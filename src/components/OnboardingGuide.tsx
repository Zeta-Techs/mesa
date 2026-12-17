import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "../store";
import {
  classifyFirstUseScenario,
  shouldSuppressOnboardingNag,
  type FirstUseScenarioPlan,
} from "../first-use-discovery";
import { dismissToast, toast } from "../toast";
import { AGENTS } from "../types";
import { probeOfficial } from "../connect-official";
import {
  completionNotice,
  decideInitialStatus,
  doneStepIds,
  newlyDone,
  onboardingProgress,
  stepById,
  tipsNotice,
  type OnboardingFacts,
  type OnboardingStepId,
} from "../onboarding";
import { deriveSessionVerificationFacts } from "../chat-model-eligibility";
const OnboardingWizard = lazy(() =>
  import("./OnboardingWizard").then((m) => ({ default: m.OnboardingWizard })),
);

/**
 * 上手引导的外壳（2026-10-29 改全屏向导后）：首次判定与自动弹出、官方账号探测、步骤完成后的右下角提示、
 * 侧栏进度行用的 hook 与进度环。向导本体在 OnboardingWizard.tsx，完成判定与文案在 onboarding.ts。
 */

/** 完成提示 / 小提示共用的 key：新的一条顶掉旧的，收起引导时一并撤掉 */
const TOAST_KEY = "onboarding";

const labelOf = (agentId: string | undefined) =>
  agentId ? (AGENTS.find((a) => a.id === agentId)?.label ?? agentId) : null;

/** 由 store 里已有的数据现算；agents 为空 = 连接数据还没到，不判定 */
export function useOnboardingFacts(): OnboardingFacts | null {
  const agents = useAppStore((s) => s.agents);
  const gateways = useAppStore((s) => s.gateways);
  const profiles = useAppStore((s) => s.profiles);
  // 取引用、在 memo 里数：选择器里现数会在每次 store 更新时把整份会话表扫一遍
  const sessions = useAppStore((s) => s.sessions);
  const projectCount = useAppStore((s) => s.projectPaths.length);
  const official = useAppStore((s) => s.onboardingOfficial);
  return useMemo(() => {
    if (agents.length === 0) return null;
    const installed = new Set(agents.filter((a) => a.binaryPath).map((a) => a.id));
    const gwById = new Map(gateways.map((g) => [g.id, g]));
    const sessionVerify = deriveSessionVerificationFacts(sessions);
    return {
      installedAgents: AGENTS.map((a) => a.id as string).filter((id) => installed.has(id)),
      gatewayCount: gateways.length,
      profileCount: profiles.length,
      userSessionCount: sessionVerify.userSessionCount,
      projectCount,
      officialReady: Object.keys(official).filter((id) => official[id] === "ready"),
      profiles: profiles.map((p) => ({
        id: p.id,
        agent: p.agent,
        name: p.name,
        models: p.models,
        accountType: p.accountType,
        hasKey: p.hasKey,
        noAuth: p.gatewayId ? Boolean(gwById.get(p.gatewayId)?.noAuth) : false,
        slotMissing: p.slotMissing,
        connectionStatus: p.connectionStatus,
        modelSyncStatus: p.modelSyncStatus,
        lastUsedAt: p.lastUsedAt,
      })),
      officialProbe: official,
      verifiedReplyAtByProfile: sessionVerify.verifiedReplyAtByProfile,
      interruptedProfileIds: sessionVerify.interruptedProfileIds,
      externalHistoryCount: sessionVerify.externalHistoryCount,
    };
  }, [agents, gateways, profiles, sessions, projectCount, official]);
}

/** 帮助菜单 / 命令面板「上手引导」：弹出向导。点过「不再显示」的只是回来看看，不把侧栏那一行和右下角提示
 *  重新招回来（2026-10-29 用户：引导没用了要能手动永远关掉）；还没判定过的照常进入引导 */
export function openOnboardingGuide() {
  const s = useAppStore.getState();
  if (s.onboarding.status === "unset") {
    s.updateOnboarding({ status: "active", welcomed: true });
  }
  s.setOnboardingWizardOpen(true);
}

/** 进度环：底圈 field 色、完成段品牌色（与上下文圆环同一画法，完成段平滑过渡） */
export function OnboardingRing({
  done,
  total,
  size = 16,
}: {
  done: number;
  total: number;
  size?: number;
}) {
  const r = 6;
  const c = 2 * Math.PI * r;
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" className="shrink-0 text-cta">
      <circle cx="8" cy="8" r={r} fill="none" stroke="var(--color-field)" strokeWidth="2" />
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - ratio)}
        strokeLinecap="round"
        transform="rotate(-90 8 8)"
        className={`transition-[stroke-dashoffset,opacity] duration-300 ease-[var(--ccode-motion-ease)] ${
          ratio > 0 ? "opacity-100" : "opacity-0"
        }`}
      />
    </svg>
  );
}

/** 侧栏「上手引导」行要的数据；引导没在进行（或数据还没到）返回 null，侧栏就不画这一行 */
export function useOnboardingRail(): {
  done: number;
  total: number;
  next: string | null;
  open: boolean;
} | null {
  const facts = useOnboardingFacts();
  const state = useAppStore((s) => s.onboarding);
  const open = useAppStore((s) => s.onboardingWizardOpen);
  if (!facts || state.status !== "active") return null;
  const progress = onboardingProgress(facts);
  return {
    done: progress.doneCount,
    total: progress.total,
    next: progress.current ? stepById(progress.current).title : null,
    open,
  };
}

/**
 * 挂在 App 根部：首次判定、向导自动弹出、官方账号探测、步骤完成后的提示。
 * ready = 首屏数据（连接 / 会话 / 项目）都到齐了——没到齐时判定会把老用户当新人、
 * 把陆续到达的数据当成「刚做完」。
 */
export function OnboardingHost({ ready }: { ready: boolean }) {
  const facts = useOnboardingFacts();
  const state = useAppStore((s) => s.onboarding);
  const wizardOpen = useAppStore((s) => s.onboardingWizardOpen);
  const updateOnboarding = useAppStore((s) => s.updateOnboarding);
  const projectPaths = useAppStore((s) => s.projectPaths);
  const settings = useAppStore((s) => s.settings);
  const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;

  const scenarioPlan: FirstUseScenarioPlan | null = useMemo(() => {
    if (!facts) return null;
    return classifyFirstUseScenario({
      homeDir: "~",
      projects: projectPaths.map((path) => ({ path })),
      profileCount: facts.profileCount,
      userSessionCount: facts.userSessionCount,
      hasLastChat: facts.userSessionCount > 0,
      startPageSetting: settings?.startPage,
      isOffline,
    });
  }, [facts, projectPaths, settings?.startPage, isOffline]);

  useEffect(() => {
    if (!ready || !facts || state.status !== "unset") return;
    // 老用户（已有连接或已有历史会话）首次判定直接收起向导，回上次位置
    const status =
      scenarioPlan?.scenario === "returning_user" ? "dismissed" : decideInitialStatus(facts);
    updateOnboarding({ status, welcomed: status !== "active" });
  }, [ready, facts, state.status, scenarioPlan?.scenario, updateOnboarding]);

  // 新装第一次：自动弹出向导（只弹一次；离线、已跳过连接或老用户不反复弹窗拦截）
  useEffect(() => {
    if (
      !ready ||
      shouldSuppressOnboardingNag({
        status: state.status,
        welcomed: state.welcomed,
        connectionSkipped: Boolean(state.acks.skipConnect),
        isOffline,
        trigger: "auto_modal",
      })
    ) {
      return;
    }
    updateOnboarding({ welcomed: true });
    useAppStore.getState().setOnboardingWizardOpen(true);
  }, [ready, state.status, state.welcomed, state.acks.skipConnect, isOffline, updateOnboarding]);

  // 引导进行中、还没有连接时，或向导开着时：探测已装 Agent 的官方账号登录状态（只读 auth 文件）；
  // 窗口回前台先刷新已装 Agent 检测（外部终端刚装完 CLI 切回来即自动认出），再复查官方账号登录态
  const probeKey =
    ready &&
    facts &&
    (wizardOpen ||
      (state.status === "active" &&
        (facts.profileCount === 0 ||
          Boolean(facts.profiles?.some((p) => p.accountType === "official")))))
      ? facts.installedAgents.join(",")
      : null;
  useEffect(() => {
    const setOfficial = useAppStore.getState().setOnboardingOfficial;
    if (probeKey === null) {
      setOfficial({});
      return;
    }
    let cancelled = false;
    const probeCurrent = () => {
      const ids = probeKey.split(",").filter(Boolean);
      if (!ids.length) {
        setOfficial({});
        return;
      }
      void probeOfficial(ids).then((probe) => {
        if (!cancelled) setOfficial(probe);
      });
    };
    probeCurrent();
    const onFocus = () => {
      void useAppStore
        .getState()
        .loadAll()
        .catch(() => {})
        .finally(() => {
          if (!cancelled) probeCurrent();
        });
    };
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
    };
  }, [probeKey]);

  const prevDone = useRef<OnboardingStepId[] | null>(null);
  useEffect(() => {
    if (!ready || !facts) return;
    const progress = onboardingProgress(facts);
    const done = doneStepIds(progress);
    const prev = prevDone.current;
    prevDone.current = done;
    // 第一次只记基线；引导没在进行时做完的步骤不提示
    if (!prev || state.status !== "active") return;
    const fresh = newlyDone(prev, done);
    if (!fresh.length) return;
    if (progress.current === null) {
      dismissToast(TOAST_KEY);
      useAppStore.getState().setOnboardingWizardOpen(false);
      toast(completionNotice("project", null).text, "success");
      updateOnboarding({ status: "done" });
      return;
    }
    if (fresh.includes("chat")) {
      // 第一段对话出现：讲终端和标题两个小提示（讲过就不再弹）
      const tips = tipsNotice(state.acks);
      if (tips) {
        useAppStore.getState().updateOnboarding({ acks: { terminal: true, naming: true } });
        toast(tips, "info", { key: TOAST_KEY, sticky: true, actions: [{ label: "知道了", onClick: () => dismissToast(TOAST_KEY), primary: true }] });
        return;
      }
    }
    // 向导开着时界面自己就在展示结果，不再另弹；用户已选择跳过连接或离线时不再弹催接账号的提示
    if (useAppStore.getState().onboardingWizardOpen) return;
    if (
      progress.current === "connect" &&
      shouldSuppressOnboardingNag({
        status: state.status,
        welcomed: state.welcomed,
        connectionSkipped: Boolean(state.acks.skipConnect),
        isOffline,
        trigger: "connect_toast",
      })
    ) {
      return;
    }
    const notice = completionNotice(fresh[fresh.length - 1]!, progress.current, {
      installedLabel: labelOf(facts.installedAgents[0]),
    });
    toast(notice.text, notice.tone, {
      key: TOAST_KEY,
      sticky: true,
      actions: [
        {
          label: "打开上手引导",
          onClick: () => {
            dismissToast(TOAST_KEY);
            useAppStore.getState().setOnboardingWizardOpen(true);
          },
          primary: true,
        },
      ],
    });
  }, [ready, facts, state, updateOnboarding]);

  // 收起或完成后，残留的提示一并撤掉
  useEffect(() => {
    if (state.status !== "active") dismissToast(TOAST_KEY);
  }, [state.status]);

  // 向导打开时撤掉残留的「下一步」提示
  useEffect(() => {
    if (wizardOpen) dismissToast(TOAST_KEY);
  }, [wizardOpen]);

  const [wizardMounted, setWizardMounted] = useState(() => wizardOpen);
  useEffect(() => {
    if (wizardOpen) setWizardMounted(true);
  }, [wizardOpen]);

  if (!facts || (!wizardOpen && !wizardMounted)) return null;
  return (
    <Suspense fallback={null}>
      <OnboardingWizard facts={facts} />
    </Suspense>
  );
}
