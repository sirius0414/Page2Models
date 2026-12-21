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
      <h2>What would you like to know?</h2>
      {children}
    </>}
  </div>;
}

const prompts = {
  selection: [
    ["quote", "Explain selection", "Explain the selected passage in context."],
    ["list", "Find key points", "What are the main points of this selection, and how do they relate?"],
    ["idea", "Give an example", "Explain the selection with a concrete example."],
  ],
  pages: [
    ["compare", "Compare pages", "Compare the main points of these pages. Where do they agree or disagree?"],
    ["list", "Find common ground", "Summarize the points these pages have in common and cite each source."],
    ["idea", "Suggest a reading order", "In what order should I read these pages, and why?"],
  ],
  page: [
    ["list", "Summarize page", "Summarize the main points of this page."],
    ["idea", "Explain key ideas", "Explain this page’s key ideas in plain language with examples."],
    ["outline", "Outline page", "Outline this page by section and flag the passages worth reading closely."],
  ],
  files: [
    ["attach", "Summarize files", "Summarize the attached files."],
    ["list", "Find key details", "List the key details from the attachments and cite where you found them."],
  ],
  blank: [
    ["idea", "Explain a concept", "Use plain language and an example to explain "],
    ["outline", "Make a study plan", "Help me make a study plan for "],
  ],
} as const;

export function Suggestions({ context, onPick }: {
  context: keyof typeof prompts; onPick: (text: string) => void;
}) {
  return <div className="composer-suggestions" role="group" aria-label="Suggested questions">
    {prompts[context].map(([icon, label, text]) =>
      <button key={label} type="button" className="empty-suggestion" onClick={() => onPick(text)}>
        <Icon name={icon} />{label}
      </button>)}
  </div>;
}
