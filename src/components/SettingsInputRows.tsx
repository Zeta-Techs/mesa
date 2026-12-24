import { useEffect, useRef, useState } from "react";
import type { AppSettings } from "../store";
import { DICTATION_TERMS_MAX_CHARS, parseDictationTerms } from "../dictation-dictionary";
import { immediateKeyLabel, newlineKeyLabel, normalizeSendKey, SEND_KEYS, sendKeyLabel } from "../send-key";
import { fieldClass, SegTabs } from "./PageFrame";
import { Row } from "./SettingsPrimitives";

type RowProps = {
  settings: AppSettings | null;
  patch: (p: Partial<AppSettings>) => Promise<void>;
};

/** 设置 → 聊天「对话界面」：用哪个键发送 */
export function SendKeyRow({ settings, patch }: RowProps) {
  const key = normalizeSendKey(settings?.chatSendKey);
  return (
    <Row
      label="发送键"
      hint={`${newlineKeyLabel(key)} 换行；生成中按 ${immediateKeyLabel(key)} 停下当前这轮并立即发送`}
      labelTitle="主输入框、侧边对话和排队消息的编辑框都按这个键。选命令、选文件的列表里，Enter 仍是选中"
    >
      <SegTabs
        variant="boxed"
        size="sm"
        items={SEND_KEYS.map((id) => ({ id, label: sendKeyLabel(id) }))}
        value={key}
        onChange={(id) => void patch({ chatSendKey: id })}
      />
    </Row>
  );
}

/** 设置 → 通用「本地语音识别」：听写词典。失焦时保存；按 Esc 直接关掉设置时没有失焦，卸载前补存 */
export function DictationTermsRow({ settings, patch }: RowProps) {
  const saved = settings?.dictationTerms ?? "";
  const [draft, setDraft] = useState(saved);
  const dirtyRef = useRef(false);
  useEffect(() => {
    if (!dirtyRef.current) setDraft(saved);
  }, [saved]);
  const save = () => {
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    if (draft !== saved) void patch({ dictationTerms: draft });
  };
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => () => saveRef.current(), []);
  const count = parseDictationTerms(draft).length;
  return (
    <Row
      label="听写词典"
      align="start"
      hint="专业词、人名、缩写，每行一个；等号右边写常被听错的说法"
      labelTitle="识别完成后按词典改写。英文词会自动认出大小写、空格和连字符不同的写法；中文同音字认不出来，要在等号右边写上听错的样子，多个用顿号隔开。用 Mesa 的麦克风按钮听写时生效，系统自带的 Win + H 不受影响"
    >
      <div className="w-full max-w-md">
        <textarea
          aria-label="听写词典"
          className={`${fieldClass} min-h-24 w-full resize-y py-1.5 text-xs leading-5`}
          rows={4}
          maxLength={DICTATION_TERMS_MAX_CHARS}
          spellCheck={false}
          value={draft}
          placeholder={"PyTorch\nCRISPR-Cas9\n小肠类器官 = 小肠类七关、小肠雷器官"}
          onChange={(e) => {
            dirtyRef.current = true;
            setDraft(e.target.value);
          }}
          onBlur={save}
        />
        {count > 0 && <p className="mt-1 text-micro text-l4">共 {count} 个词</p>}
      </div>
    </Row>
  );
}
