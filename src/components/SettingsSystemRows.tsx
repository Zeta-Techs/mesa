import { normalizeTurnDoneNotify, TURN_DONE_NOTIFY, TURN_DONE_NOTIFY_LABEL } from "../notify";
import type { AppSettings } from "../store";
import { SegTabs } from "./PageFrame";
import { Row } from "./SettingsPrimitives";

type RowProps = {
  settings: AppSettings | null;
  patch: (p: Partial<AppSettings>) => Promise<void>;
};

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
