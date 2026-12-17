import { useContext } from "react";
import { FLOAT_BTN, FloatingSelectionText } from "./SelectionFloatBar";

export default function ParagraphReviewEntryButton({ text, onFeedback }: { text?: string; onFeedback: (text: string) => void }) {
  const selection = useContext(FloatingSelectionText);
  return <button type="button" className={FLOAT_BTN} aria-label="审我这一段"
    onMouseDown={(event) => event.preventDefault()} onClick={() => {
      const picked = text ?? selection;
      if (picked) onFeedback(picked);
    }}>审我这一段</button>;
}
