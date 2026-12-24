import type { AppSettings } from "../store";
import { CHAT_WIDTH_LABEL, CHAT_WIDTHS, normalizeChatWidth } from "../chat-style";
import { CHAT_PROCESS_HINT, CHAT_PROCESS_LABEL, CHAT_PROCESS_LEVELS, normalizeChatProcess } from "../chat-process";
import { CODE_FONT_SIZES, CODE_FONT_TERMINAL, normalizeCodeFontSize } from "../code-font";
import { EDITOR_FONT_DEFAULT, writeEditorFont } from "../editor-font";
import { TERMINAL_FONT_CHOICES } from "../terminal-font";
import { MenuSelect, SegTabs } from "./PageFrame";
import { Row } from "./SettingsPrimitives";

type RowProps = {
  settings: AppSettings | null;
  patch: (p: Partial<AppSettings>) => Promise<void>;
};

/** 设置 → 聊天「阅读排版」：正文宽度、代码字体与字号 */
export function ReadingLayoutRows({ settings, patch }: RowProps) {
  const family = settings?.codeFontFamily ?? "";
  const known = family === "" || family === CODE_FONT_TERMINAL || TERMINAL_FONT_CHOICES.some((f) => f.value === family);
  return (
    <>
      <Row
        label="正文宽度"
        hint="自动：跟着字号和窗口走；其余三档固定，窗口再宽也不变"
        labelTitle="窄约 42 个汉字一行，中约 60，宽约 84。窗口比这一档窄时按窗口走。输入框、对话回放一起变"
      >
        <SegTabs
          variant="boxed"
          size="sm"
          items={CHAT_WIDTHS.map((id) => ({ id, label: CHAT_WIDTH_LABEL[id] }))}
          value={normalizeChatWidth(settings?.chatWidth)}
          onChange={(id) => void patch({ chatWidth: id })}
        />
      </Row>
      <Row
        label="代码字体"
        hint="代码块、工具输出、改动差异和文件预览共用；终端在「终端」里单独选"
        labelTitle="默认：代码块用内置的 JetBrains Mono，文件预览用系统等宽。选了没安装的字体时，自动用下一个可用的等宽字体"
      >
        <MenuSelect
          aria-label="代码字体"
          value={family}
          options={[
            { value: "", label: "默认（内置字体）", short: "默认" },
            { value: CODE_FONT_TERMINAL, label: "和终端一样" },
            ...TERMINAL_FONT_CHOICES.map((f) => ({ value: f.value, label: f.label, short: f.value === "ui-monospace" ? "系统等宽" : f.value })),
            ...(known ? [] : [{ value: family, label: family }]),
          ]}
          onChange={(v) => void patch({ codeFontFamily: v })}
        />
      </Row>
      <Row
        label="代码字号"
        hint="自动：代码块跟聊天字号走；选定后文件预览也用这一档，预览里仍可单独放大缩小"
      >
        <SegTabs
          variant="boxed"
          size="sm"
          wrap
          items={CODE_FONT_SIZES.map((n) => ({ id: String(n), label: n ? String(n) : "自动" }))}
          value={String(normalizeCodeFontSize(settings?.codeFontSize))}
          onChange={(id) => {
            const size = Number(id);
            writeEditorFont(size || EDITOR_FONT_DEFAULT);
            void patch({ codeFontSize: size });
          }}
        />
      </Row>
    </>
  );
}

/** 设置 → 聊天「对话界面」：过程详细程度。说明随所选档位换，一眼看出这一档留多少 */
export function ChatProcessRow({ settings, patch }: RowProps) {
  const level = normalizeChatProcess(settings?.chatProcess);
  return (
    <Row
      label="过程详细程度"
      hint={CHAT_PROCESS_HINT[level]}
      labelTitle="思考和工具调用在页面上留多少。每一行都能单独点开或收起，点过的以你点的为准；读文件、搜索在「详尽」里也只列出查了哪些。对话回放同样生效"
    >
      <SegTabs
        variant="boxed"
        size="sm"
        items={CHAT_PROCESS_LEVELS.map((id) => ({ id, label: CHAT_PROCESS_LABEL[id] }))}
        value={level}
        onChange={(id) => void patch({ chatProcess: id })}
      />
    </Row>
  );
}
