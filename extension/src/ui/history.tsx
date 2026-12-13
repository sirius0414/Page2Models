import { useRef, useState } from "react";
import type { SessionRecord } from "../execution/types";
import { Icon } from "./icon";
import { RunningIndicator } from "./sidebar-controls";

export type Conversation = Pick<SessionRecord, "id" | "title"> & Partial<Pick<SessionRecord, "binding" | "updatedAt">>;

// Reuse the same formatters across rows and keystrokes when filtering a long history.
const timeOfDay = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const shortDate = new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric" });
const fullDate = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "short", day: "numeric" });
function historyTime(timestamp: number, today: boolean, year: number) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return null;
  const format = today ? timeOfDay : date.getFullYear() === year ? shortDate : fullDate;
  return <time dateTime={date.toISOString()}>{format.format(date)}</time>;
}

/** Local calendar boundaries, including short and long days around daylight saving changes. */
export function groupConversations(items: Conversation[], query: string, now = new Date()) {
  const midnight = (days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days).getTime();
  const today = midnight(0), yesterday = midnight(1), week = midnight(6);
  const terms = query.trim().toLocaleLowerCase().split(/\s+/);
  const groups: Record<string, Conversation[]> = { "未发送草稿": [], "今天": [], "昨天": [], "近 7 天": [], "更早": [] };
  for (const item of items) {
    const { title, binding, updatedAt } = item;
    const text = [title, binding?.modelId ?? "未发送草稿"].join(" ").toLocaleLowerCase();
    if (!terms.every(term => text.includes(term))) continue;
    const group = updatedAt === undefined ? "未发送草稿" : updatedAt >= today ? "今天" :
      updatedAt >= yesterday ? "昨天" : updatedAt >= week ? "近 7 天" : "更早";
    groups[group].push(item);
  }
  return Object.entries(groups).filter(([, rows]) => rows.length);
}

export function History({ items, selected, running, disabled, onOpen }: {
  items: Conversation[]; selected: string; running: ReadonlySet<string>; disabled: boolean;
  onOpen: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const now = new Date();
  const groups = groupConversations(items, query, now);
  const count = groups.reduce((total, [, rows]) => total + rows.length, 0);
  function clear() {
    setQuery("");
    search.current?.focus();
  }
  return <section className="conversation-library" aria-label="历史会话" onKeyDown={event => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && query) {
      event.preventDefault(); event.stopPropagation(); clear();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".history-item:enabled"));
      const index = rows.indexOf(event.target as HTMLButtonElement);
      event.preventDefault();
      if (event.key === "ArrowDown") rows[index + 1]?.focus();
      else if (index > 0) rows[index - 1]?.focus();
      else search.current?.focus();
    }
  }}>
    <div className="history-search">
      <Icon name="search" />
      <input ref={search} type="search" aria-label="搜索对话标题或模型" autoComplete="off" placeholder="搜索对话标题或模型"
        value={query} onChange={event => setQuery(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229 && !disabled && count)
            onOpen(groups[0][1][0].id);
        }} />
      {query && <button className="sidebar-small-button" type="button" onClick={clear} aria-label="清空搜索"><Icon name="close" /></button>}
    </div>
    <span role="status" className="sr-only">{count} 个对话</span>
    {!count && <div className="library-empty">
      <Icon name={query ? "search" : "history"} />
      <h2>{query ? "没有匹配的对话" : "还没有历史对话"}</h2>
      <p>{query ? "试试其他关键词或模型名称。" : "对话和未发送的草稿会保存在此浏览器。"}</p>
    </div>}
    {groups.map(([label, rows]) => <div className="history-group" key={label}>
      <h2>{label}</h2>
      <div className="history-list">
        {rows.map(item => <button className="history-item" key={item.id} type="button" disabled={disabled}
          aria-current={item.id === selected ? "true" : undefined} title={item.title} onClick={() => onOpen(item.id)}>
          <Icon name={item.binding ? "chat" : "compose"} />
          <span className="history-copy">
            <span className="history-heading"><span className="history-title">{item.title}</span>{running.has(item.id) && <RunningIndicator />}</span>
            <span className="history-meta">{item.binding?.modelId ?? "未发送草稿"}</span>
          </span>
          {item.updatedAt !== undefined && historyTime(item.updatedAt, label === "今天", now.getFullYear())}
        </button>)}
      </div>
    </div>)}
  </section>;
}
