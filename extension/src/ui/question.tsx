import { useId, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "./icon";
import { CopyButton } from "./markdown";

/** Only collapse the displayed text. Copying and reusing always use the whole question. */
export function Question({ text, editing, hasDraft, onReuse }: {
  text: string; editing: boolean; hasDraft: boolean; onReuse: (text: string) => void;
}) {
  const id = useId();
  const content = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  // Leave this unset until the reader interacts so initial measurement never animates a collapse.
  const [expanded, setExpanded] = useState<boolean>();

  useLayoutEffect(() => {
    const element = content.current;
    if (!element) return;
    // Measure rendered lines, since a code snippet and a Chinese paragraph wrap differently.
    const measure = () => {
      if (!element.clientWidth) return;
      const line = parseFloat(getComputedStyle(element).lineHeight);
      setLong(element.scrollHeight > line * 5 + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);

  return <div className="user-message">
    <span className="sr-only">你：</span>
    <div className="question-bubble" data-toggled={expanded !== undefined}>
      <div id={id} className="prompt" ref={content} data-collapsed={long && !expanded}>{text}</div>
      {long && <button className="question-toggle" type="button" aria-expanded={!!expanded}
        aria-controls={id} onClick={() => setExpanded(!expanded)}>
        {expanded ? "收起问题" : "展开全文"}<Icon name="chevron" />
      </button>}
    </div>
    <div className="prompt-actions">
      <CopyButton text={text} label="复制问题" />
      <button className="icon-button" aria-label="复用问题文字" title={hasDraft ? "请先处理当前草稿" : "将问题文字填入草稿"}
        disabled={!editing || hasDraft} onClick={() => onReuse(text)}><Icon name="edit" /></button>
    </div>
  </div>;
}
