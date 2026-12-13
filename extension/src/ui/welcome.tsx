import { Icon } from "./icon";

/** The same little stack of pages marks the welcome screen and a live response. */
export function PageMark({ busy = false }: { busy?: boolean }) {
  return <span className="page-mark" data-busy={busy} aria-hidden="true">
    <span className="page-leaf" /><span className="page-leaf" />
    <span className="page-leaf"><i /><i /><i /></span>
    <svg viewBox="0 0 32 32" fill="currentColor">
      <path d="M16 0C18 12 20 14 32 16C20 18 18 20 16 32C14 20 12 18 0 16C12 14 14 12 16 0Z" />
    </svg>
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
