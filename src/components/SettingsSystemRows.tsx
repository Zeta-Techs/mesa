import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { normalizeTurnDoneNotify, TURN_DONE_NOTIFY, TURN_DONE_NOTIFY_LABEL } from "../notify";
import type { AppSettings } from "../store";
import { toast } from "../toast";
import { SegTabs, Toggle } from "./PageFrame";
import { Row } from "./SettingsPrimitives";

type RowProps = {
  settings: AppSettings | null;
  patch: (p: Partial<AppSettings>) => Promise<void>;
};

interface LoginStartDto {
  enabled: boolean;
  unavailable: string | null;
}

/** 登录时启动：真实状态在系统的登录启动项里，每次打开这一页现查，不存进 Mesa 设置 */
export function LoginStartRow() {
  const [state, setState] = useState<LoginStartDto | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    invoke<LoginStartDto>("login_start_status")
      .then((s) => live && setState(s))
      .catch((e) => live && setState({ enabled: false, unavailable: String(e) }));
    return () => {
      live = false;
    };
  }, []);

  async function change(enabled: boolean) {
    setBusy(true);
    try {
      setState(await invoke<LoginStartDto>("login_start_set", { enabled }));
    } catch (e) {
      toast(String(e), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Row
      label="登录时启动"
      hint={state?.unavailable ?? "登录电脑后自动打开 Mesa，定时任务不会因为没开应用而跳过"}
      labelTitle="登记在系统的登录启动项里，也可以在系统设置（Windows 任务管理器的「启动应用」）里关掉"
    >
      <Toggle
        label="登录时启动"
        checked={state?.enabled ?? false}
        disabled={busy || !state || Boolean(state.unavailable)}
        onChange={(on) => void change(on)}
      />
    </Row>
  );
}

/** 一轮做完时要不要发系统通知；系统通知总开关关着时不起作用 */
export function TurnDoneNotifyRow({ settings, patch }: RowProps) {
  const mode = normalizeTurnDoneNotify(settings?.turnDoneNotify);
  const muted = !(settings?.notificationsEnabled ?? true);
  return (
    <Row
      label="一轮做完时提醒"
      hint={muted ? "先打开上面的「系统通知」" : "Agent 说完一轮、停下来等你时弹系统通知"}
      labelTitle="「离开窗口时」只在 Mesa 不在最前面时提醒；「始终」连正看着 Mesa 时也提醒。同一段对话 30 秒内最多一条"
    >
      <SegTabs
        variant="boxed"
        size="sm"
        items={TURN_DONE_NOTIFY.map((id) => ({ id, label: TURN_DONE_NOTIFY_LABEL[id] }))}
        value={mode}
        onChange={(id) => void patch({ turnDoneNotify: id })}
      />
    </Row>
  );
}

/** 运行时保持唤醒 + 用电池时也保持 */
export function KeepAwakeRows({ settings, patch }: RowProps) {
  const on = settings?.keepAwake ?? true;
  return (
    <>
      <Row
        label="运行时保持唤醒"
        hint="有 Agent、定时任务或托管的长任务在跑时，电脑空闲也不自动睡眠"
        labelTitle="跑完就放开。合上盖子、手动睡眠照样会睡；屏幕仍会按系统设置熄灭"
      >
        <Toggle label="运行时保持唤醒" checked={on} onChange={(v) => void patch({ keepAwake: v })} />
      </Row>
      {on && (
        <Row
          label="用电池时也保持唤醒"
          hint="关掉后，拔下电源就按系统设置睡眠，插上再继续保持"
          labelTitle="换电源后最多一分钟生效。台式机不受影响"
        >
          <Toggle
            label="用电池时也保持唤醒"
            checked={settings?.keepAwakeOnBattery ?? true}
            onChange={(v) => void patch({ keepAwakeOnBattery: v })}
          />
        </Row>
      )}
    </>
  );
}
