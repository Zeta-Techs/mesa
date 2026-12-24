import { COMMIT_STYLE_KEY, useLocalPref } from "../local-pref";
import { AUTO_SETTLE_DAY_OPTIONS, AUTO_SETTLE_DAYS_KEY, parseAutoSettleDays } from "../sidebar-chats";
import { fieldClass, SegTabs } from "./PageFrame";
import { Row } from "./SettingsPrimitives";

/** 自动收尾旧对话：与侧栏「随手聊」⋯ 菜单里的同一项同步 */
export function AutoSettleRow() {
  const [raw, setRaw] = useLocalPref(AUTO_SETTLE_DAYS_KEY);
  return (
    <Row
      label="自动收尾旧对话"
      hint="超过这么久没动的对话自动归档，在对话页「已归档」里能找回"
      labelTitle="置顶、开着、运行中和未读的对话不归档；记录不删。侧栏「随手聊」的 ⋯ 菜单里也能改"
    >
      <SegTabs
        variant="boxed"
        size="sm"
        items={AUTO_SETTLE_DAY_OPTIONS.map((d) => ({ id: String(d), label: d === 0 ? "关" : `${d} 天` }))}
        value={String(parseAutoSettleDays(raw))}
        onChange={setRaw}
      />
    </Row>
  );
}

/** 提交信息风格：与编程页状态栏提交菜单里的同一项同步 */
export function CommitStyleRow() {
  const [style, setStyle] = useLocalPref(COMMIT_STYLE_KEY);
  return (
    <Row
      label="提交信息风格"
      hint="AI 起草提交信息时照这个写，留空用默认写法"
      labelTitle="编程页状态栏「提交」旁的菜单里也能改，两处是同一项"
    >
      <input
        aria-label="提交信息风格"
        className={`${fieldClass} max-w-md`}
        value={style}
        maxLength={300}
        placeholder="如：全英文，带 emoji"
        onChange={(e) => setStyle(e.target.value)}
      />
    </Row>
  );
}
