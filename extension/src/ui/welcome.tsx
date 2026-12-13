import { useId } from "react";
import { Icon } from "./icon";

/** The glass stays still while two silver ribbons move independently inside it. */
export function PageMark({ busy = false }: { busy?: boolean }) {
  const silver = useId();
  return <span className="page-mark" data-busy={busy} aria-hidden="true">
    <span className="orb">
      <svg viewBox="0 0 100 100" fill={`url(#${silver})`} stroke="#fffc" strokeWidth=".8">
        <defs>
          <linearGradient id={silver} x1="0" y1=".2" x2="1" y2=".65">
            <stop stopColor="#fff" stopOpacity=".05" />
            <stop offset=".25" stopColor="#fff" />
            <stop offset=".56" stopColor="#aaa" stopOpacity=".35" />
            <stop offset=".82" stopColor="#fff" />
            <stop offset="1" stopColor="#fff" stopOpacity=".1" />
          </linearGradient>
        </defs>
        <path d="M-7 61C22 36 37 8 56 42S88 77 107 32C83 92 63 90 42 52S17 54-7 61Z" />
        <path d="M-7 53C22 78 40 25 73 42S90 55 107 42C76 91 62 28 39 51S9 77-7 53Z" opacity=".48" />
        <path d="M-7 31C36 98 37 17 78 28Q96 33 108 60C72 2 64 66 30 68Q10 69-7 31Z" />
      </svg>
    </span>
  </span>;
}

export function Welcome({ loading, children }: { loading?: string; children?: React.ReactNode }) {
  return <div className={loading ? "empty-state restoring" : "empty-state"}>
    <PageMark busy={!!loading} />
    {loading ? <p role="status">{loading}</p> : <>
      <h2>有什么想了解的？</h2>
      {children}
    </>}
  </div>;
}

const prompts = {
  selection: [
    ["quote", "解释所选内容", "请结合上下文解释所选内容。"],
    ["list", "提炼关键点", "请提炼所选内容的关键点，并说明它们之间的关系。"],
    ["idea", "举个例子", "请用一个具体的例子解释所选内容。"],
  ],
  pages: [
    ["compare", "对比这些网页", "请对比所选网页的主要观点，列出共识和分歧。"],
    ["list", "整理共同要点", "请整理所选网页的共同要点，并注明对应来源。"],
    ["idea", "梳理阅读顺序", "请为所选网页建议一个阅读顺序，并简要说明原因。"],
  ],
  page: [
    ["list", "总结所选网页", "请总结所选网页的要点。"],
    ["idea", "解释关键概念", "请用通俗的语言解释这页的关键概念，并举例说明。"],
    ["outline", "梳理阅读提纲", "请按文章结构梳理阅读提纲，标出每部分值得细读的内容。"],
  ],
  files: [
    ["attach", "概括附件内容", "请概括所附文件的主要内容。"],
    ["list", "提取重点信息", "请提取附件中的重点信息，并注明出处。"],
  ],
  blank: [
    ["idea", "解释一个概念", "请用通俗的语言和一个例子解释 "],
    ["outline", "制定学习计划", "请帮我制定一份学习计划，我想学 "],
  ],
} as const;

export function Suggestions({ context, onPick }: {
  context: keyof typeof prompts; onPick: (text: string) => void;
}) {
  return <div className="composer-suggestions" role="group" aria-label="提问建议">
    {prompts[context].map(([icon, label, text]) =>
      <button key={label} type="button" className="empty-suggestion" onClick={() => onPick(text)}>
        <Icon name={icon} />{label}
      </button>)}
  </div>;
}
