import React, { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { ATTACHMENT_ACCEPT } from "../materials/attachments";

const symbols = {
  plus: "M12 5v14M5 12h14", close: "m6 6 12 12M18 6 6 18",
  more: "M4 12h.01M12 12h.01M20 12h.01", next: "m9 6 6 6-6 6", back: "m15 6-6 6 6 6",
  globe: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM3 12h18M12 3c-5 5-5 13 0 18 5-5 5-13 0-18Z",
  checked: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-13 0 3 3 5-6",
  capture: "M4 9V5a1 1 0 0 1 1-1h4m6 0h4a1 1 0 0 1 1 1v4m0 6v4a1 1 0 0 1-1 1h-4m-6 0H5a1 1 0 0 1-1-1v-4",
  attach: "m8 13 6.8-6.8a2.5 2.5 0 0 1 3.5 3.5l-9 9a4 4 0 1 1-5.6-5.6L13 3.8",
  compose: "m14 5 5 5m-9 4 9-9a2 2 0 0 1 3 3l-9 9-4 1ZM10 5H6a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-4",
  history: "M3 10a9 9 0 1 1 1 8M3 4v6h6m3-3v5l3 2",
  chat: "M20 16a2 2 0 0 1-2 2H9l-5 3V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2Z",
  pages: "M5 7h10a2 2 0 0 1 2 2v10H7a2 2 0 0 1-2-2Zm4-4h10a2 2 0 0 1 2 2v10",
  settings: "M4 6h8m4 0h4M4 12h2m4 0h10M4 18h10m4 0h2M12 3v6m-6 0v6m8 0v6",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6",
  quote: "M4 6h6v6l-4 6H4l3-6H4Zm11 0h6v6l-4 6h-2l3-6h-3Z",
  document: "M6 3h8l5 5v13H6ZM14 3v6h5M9 13h7m-7 4h5",
  image: "M4 4h16v16H4Zm0 13 5-5 4 4 3-3 4 4M9 8h.01",
  pin: "m9 3 10 6-2 2-3-1-2 4v3L4 12l3-1 3-5Zm0 12-4 6",
  restore: "M3 10a9 9 0 1 1 1 8M3 4v6h6",
};
type SymbolName = keyof typeof symbols;
function Icon({ name }: { name: SymbolName }) {
  return <svg className="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={name === "more" ? 3.6 : 1.7} strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true" focusable="false"><path d={symbols[name]} /></svg>;
}

/** Both menus stay within the side panel and give keyboard focus back to their opener. */
function usePanelMenu(placement: "above" | "below") {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  function dismiss() {
    trigger.current?.focus({ preventScroll: true });
    setOpen(false);
  }
  useLayoutEffect(() => {
    if (!open) return;
    function fit() {
      const rect = trigger.current?.getBoundingClientRect();
      if (rect && panel.current) {
        const room = placement === "above" ? rect.top : window.innerHeight - rect.bottom;
        panel.current.style.maxHeight = Math.max(40, room - 16) + "px";
      }
    }
    fit();
    panel.current?.querySelector<HTMLElement>("button:enabled")?.focus({ preventScroll: true });
    window.addEventListener("resize", fit);
    const observer = new ResizeObserver(fit);
    const composer = root.current?.closest(".composer");
    if (composer) observer.observe(composer);
    return () => { window.removeEventListener("resize", fit); observer.disconnect(); };
  }, [open, placement]);
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [open]);
  function onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); dismiss(); return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    if (event.target instanceof HTMLInputElement && ["Home", "End"].includes(event.key)) return;
    const rows = Array.from(panel.current?.querySelectorAll<HTMLButtonElement>("button:enabled") ?? []);
    if (!rows.length) return;
    const index = rows.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
      : event.key === "ArrowUp" ? (index <= 0 ? rows.length - 1 : index - 1) : (index + 1) % rows.length;
    event.preventDefault(); rows[next]?.focus();
  }
  function onBlur(event: React.FocusEvent<HTMLElement>) {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) setOpen(false);
  }
  return { open, setOpen, root, panel, trigger, id, dismiss, onKeyDown, onBlur };
}

function MenuRow({ icon, children, onClick, disabled, checked, title, end }: {
  icon: SymbolName | React.ReactElement; children: React.ReactNode; onClick: () => void;
  disabled?: boolean; checked?: boolean; title?: string; end?: React.ReactNode;
}) {
  return <button type="button" className="sidebar-menu-row" disabled={disabled} onClick={onClick}
    role={checked === undefined ? "menuitem" : "menuitemcheckbox"} aria-checked={checked} title={title}>
    {typeof icon === "string" ? <Icon name={icon} /> : icon}
    <span className="sidebar-row-label">{children}</span>
    {end || (checked && <span className="sidebar-checked"><Icon name="checked" /></span>)}
  </button>;
}

export interface MenuTab {
  id: number;
  title: string;
  url: string;
  selected: boolean;
  current?: boolean;
  iconUrl?: string;
  disabled?: boolean;
}

function TabIcon({ src }: { src?: string }) {
  const [failed, setFailed] = useState<string>();
  // Browser-cached or inline icons avoid network requests to sites just because the menu opened.
  return src && src !== failed && /^(chrome-extension:|data:image\/(?:png|jpeg|webp|gif);base64,|blob:)/i.test(src)
    ? <img className="sidebar-tab-icon" alt="" src={src} onError={() => setFailed(src)} />
    : <Icon name="globe" />;
}

export function ComposerAddMenu({ tabs, disabled, canCapture, canNewChat, onToggleTab, onCapture, onFiles, onNewChat, onOpen }: {
  tabs: MenuTab[]; disabled?: boolean; canCapture: boolean; canNewChat: boolean;
  onToggleTab: (id: number) => void; onCapture: () => void; onFiles: (files: File[]) => void;
  onNewChat: () => void; onOpen?: () => void;
}) {
  const menu = usePanelMenu("above");
  const [allTabs, setAllTabs] = useState(false);
  const [filter, setFilter] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const files = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => { if (menu.open && allTabs) search.current?.focus(); }, [menu.open, allTabs]);
  useEffect(() => { if (disabled) menu.setOpen(false); }, [disabled, menu.setOpen]);
  const query = filter.trim().toLocaleLowerCase();
  const shown = allTabs ? tabs.filter(tab => (tab.title + " " + tab.url).toLocaleLowerCase().includes(query)) : tabs.slice(0, 3);
  function show() { setAllTabs(false); setFilter(""); menu.setOpen(true); onOpen?.(); }
  function execute(action: () => void) { menu.dismiss(); action(); }
  return <div className="sidebar-menu-anchor add-menu-anchor" ref={menu.root} onBlur={menu.onBlur}>
    <button type="button" className="sidebar-add-button" ref={menu.trigger} aria-label="添加上下文"
      title="添加上下文" aria-haspopup="menu" aria-expanded={menu.open} aria-controls={menu.open ? menu.id : undefined}
      disabled={disabled} onClick={() => menu.open ? menu.dismiss() : show()}
      onKeyDown={event => { if (event.key === "ArrowUp" && !menu.open) { event.preventDefault(); show(); } }}>
      <Icon name={menu.open ? "close" : "plus"} />
    </button>
    <input type="file" accept={ATTACHMENT_ACCEPT} hidden multiple ref={files}
      onChange={event => { const picked = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ""; if (picked.length) onFiles(picked); }} />
    {menu.open && <div id={menu.id} ref={menu.panel} className="sidebar-menu add-menu" role={allTabs ? "dialog" : "menu"}
      aria-label={allTabs ? "添加更多标签页" : "添加上下文"} onKeyDown={menu.onKeyDown}>
      {allTabs && <div className="sidebar-menu-search">
        <button type="button" className="sidebar-small-button" aria-label="返回添加菜单" onClick={() => {
          setAllTabs(false); requestAnimationFrame(() => more.current?.focus());
        }}><Icon name="back" /></button>
        <label><Icon name="search" /><input ref={search} type="search" autoComplete="off" placeholder="搜索打开的标签页"
          aria-label="搜索打开的标签页" value={filter} onChange={event => setFilter(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} /></label>
      </div>}
      <div role={allTabs ? "menu" : "group"} aria-label="打开的标签页" className="sidebar-tab-list">
        {shown.map(tab => <MenuRow key={tab.id} icon={<TabIcon src={tab.iconUrl} />}
          checked={tab.selected} title={tab.url} disabled={tab.disabled} onClick={() => onToggleTab(tab.id)}>
          <span className="sidebar-row-title">{tab.title || tab.url}</span>{tab.current && <small>当前标签页</small>}
        </MenuRow>)}
        {allTabs && !shown.length && <p className="sidebar-menu-empty" role="status">{tabs.length ? "没有匹配的标签页" : "没有可添加的网页"}</p>}
      </div>
      {!allTabs && <>
        <button ref={more} type="button" className="sidebar-menu-row" role="menuitem" aria-haspopup="dialog"
          onClick={() => setAllTabs(true)}><Icon name="more" /><span className="sidebar-row-label">添加更多标签页</span><Icon name="next" /></button>
        <hr />
        <MenuRow icon="capture" disabled={!canCapture} onClick={() => execute(onCapture)}>从屏幕选择</MenuRow>
        <MenuRow icon="attach" onClick={() => execute(() => files.current?.click())}>上传文件</MenuRow>
        <hr />
        <MenuRow icon="compose" disabled={!canNewChat} onClick={() => execute(onNewChat)}>新建对话</MenuRow>
      </>}
    </div>}
  </div>;
}

export function ChatMenu({ sessions, currentId, canSwitch, onSession, onHistory, onSettings, onMaterials, onHandoff, onNewChat, triggerRef }: {
  sessions: { id: string; title: string }[]; currentId: string; canSwitch: boolean;
  onSession: (id: string) => void; onHistory: () => void; onSettings: () => void; onMaterials: () => void;
  onHandoff?: () => void; onNewChat?: () => void; triggerRef?: React.Ref<HTMLButtonElement>;
}) {
  const menu = usePanelMenu("below");
  useImperativeHandle(triggerRef, () => menu.trigger.current!, [menu.trigger]);
  function execute(action: () => void) { menu.dismiss(); action(); }
  return <div className="sidebar-menu-anchor chat-menu-anchor" ref={menu.root} onBlur={menu.onBlur}>
    <button type="button" className="icon-button chat-menu-trigger" ref={menu.trigger} aria-label="更多对话选项" title="更多对话选项"
      aria-haspopup="menu" aria-controls={menu.open ? menu.id : undefined} aria-expanded={menu.open}
      onClick={() => menu.setOpen(!menu.open)}
      onKeyDown={event => { if (event.key === "ArrowDown") { event.preventDefault(); menu.setOpen(true); } }}><Icon name="more" /></button>
    {menu.open && <div className="sidebar-menu chat-menu" id={menu.id} ref={menu.panel} role="menu" aria-label="对话选项" onKeyDown={menu.onKeyDown}>
      {!!sessions.length && <><div className="sidebar-menu-label">最近对话</div>
        {sessions.slice(0, 5).map(session => <MenuRow key={session.id} icon="chat"
          checked={currentId === session.id} disabled={!canSwitch && currentId !== session.id}
          onClick={() => execute(() => onSession(session.id))}><span className="sidebar-row-title">{session.title}</span></MenuRow>)}
        <hr /></>}
      <MenuRow icon="compose" disabled={!onNewChat} onClick={() => onNewChat && execute(onNewChat)}>新建对话</MenuRow>
      <MenuRow icon="pages" disabled={!onHandoff} onClick={() => onHandoff && execute(onHandoff)}>交接给 Agent</MenuRow>
      <MenuRow icon="history" onClick={() => execute(onHistory)}>全部历史</MenuRow>
      <MenuRow icon="pages" onClick={() => execute(onMaterials)}>会话材料</MenuRow>
      <MenuRow icon="settings" onClick={() => execute(onSettings)}>设置</MenuRow>
    </div>}
  </div>;
}

export interface ContextItem {
  id: string;
  kind: "page" | "selection" | "image" | "pdf" | "text";
  title: string;
  detail?: string;
  url?: string;
  text?: string;
  previewUrl?: string;
  loadDataUrl?: () => Promise<string>;
  onRemove?: () => void;
  onPin?: () => void;
  onRefresh?: () => void;
  refreshLabel?: string;
  onLocate?: () => Promise<string>;
}

const kindNames = { page: "网页", selection: "选区", image: "图片", pdf: "PDF", text: "文本" } as const;
const kindIcons: Record<ContextItem["kind"], SymbolName> = { page: "globe", selection: "quote", image: "image", pdf: "document", text: "document" };

function decodeFile(value: string): Blob {
  const match = /^data:([^;,]+);base64,([a-z0-9+/=\s]+)$/i.exec(value);
  if (!match) throw new Error("invalid_attachment");
  const raw = atob(match[2]);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
  return new Blob([bytes], { type: match[1] });
}

/** Lazily load encrypted bytes. Only raster images and native PDF files get a display URL. */
function usePreview(item: ContextItem, visible: boolean) {
  const loader = useRef(item);
  loader.current = item;
  const needed = !!item.loadDataUrl && visible;
  const [preview, setPreview] = useState<{ id: string; error?: boolean; src?: string; text?: string }>();
  useEffect(() => {
    if (!needed) return;
    let cancelled = false;
    let url: string | undefined;
    const source = loader.current;
    async function read() {
      const blob = decodeFile(await source.loadDataUrl!());
      if (cancelled) return;
      if (source.kind === "text") {
        const text = await blob.text();
        if (!cancelled) setPreview({ id: source.id, text });
      } else {
        if (source.kind === "image" && !/^image\/(png|jpeg|webp|gif)$/.test(blob.type) ||
          source.kind === "pdf" && blob.type !== "application/pdf") throw new Error("invalid_attachment");
        url = URL.createObjectURL(blob);
        setPreview({ id: source.id, src: url });
      }
    }
    void read().catch(() => { if (!cancelled) setPreview({ id: source.id, error: true }); });
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); setPreview(undefined); };
  }, [item.id, item.kind, needed]);
  return preview?.id === item.id ? preview : undefined;
}

function ContextCard({ item }: { item: ContextItem }) {
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [showThumb, setShowThumb] = useState(false);
  useEffect(() => {
    if (item.kind !== "image" || item.previewUrl || !trigger.current || showThumb) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setShowThumb(true);
    });
    observer.observe(trigger.current);
    return () => observer.disconnect();
  }, [item.kind, item.previewUrl, showThumb]);
  const preview = usePreview(item, showThumb);
  const liveImage = item.kind === "image" && item.previewUrl && /^(blob:|data:image\/(?:png|jpeg|webp|gif);base64,)/i.test(item.previewUrl) ? item.previewUrl : undefined;
  const imageUrl = liveImage ?? preview?.src;
  const caption = item.detail || kindNames[item.kind];
  const excerpt = item.kind === "selection" ? item.text?.slice(0, 360) : undefined;
  return <div className={"context-card context-" + item.kind}>
    <button type="button" className="context-card-body" ref={trigger} aria-haspopup="dialog"
      aria-label={"预览" + kindNames[item.kind] + " " + item.title} onClick={() => setExpanded(true)}>
      {item.kind === "image" && imageUrl ? <img className="context-thumb" alt="" src={imageUrl} /> :
        <span className="context-file-icon"><Icon name={kindIcons[item.kind]} /></span>}
      <span className="context-card-copy"><strong>{item.title}</strong>{excerpt && <span className="context-excerpt">{excerpt}</span>}
        <small>{caption}</small></span>
    </button>
    <div className="context-card-actions">
      {item.onPin && <button type="button" className="context-pin" title="固定选区" onClick={item.onPin}><Icon name="pin" />固定</button>}
      {item.onRemove && <button type="button" className="sidebar-small-button" aria-label={"移除 " + item.title} title="移除" onClick={item.onRemove}><Icon name="close" /></button>}
    </div>
    {item.onRefresh && <button type="button" className="context-refresh" onClick={item.onRefresh}><Icon name="restore" />{item.refreshLabel || "重新打开并更新"}</button>}
    {expanded && <ContextPreview item={item} imageUrl={imageUrl} onClose={() => {
      setExpanded(false); trigger.current?.focus({ preventScroll: true });
    }} />}
  </div>;
}

/** One modal for composer attachments, saved snapshots and verified inline source labels. */
export function ContextPreview({ item, imageUrl, onClose }: { item: ContextItem; imageUrl?: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const preview = usePreview(item, !imageUrl);
  const [locating, setLocating] = useState(false);
  const [status, setStatus] = useState("");
  const reference = item.url && /^https?:\/\//i.test(item.url) ? item.url : undefined;
  const fullText = item.text ?? preview?.text;
  const image = imageUrl ?? preview?.src;
  useEffect(() => { dialog.current?.showModal(); }, []);
  function close() { dialog.current?.close(); onClose(); }
  async function locate() {
    if (!item.onLocate || locating) return;
    setLocating(true);
    try { setStatus(await item.onLocate()); }
    catch { setStatus("无法定位原文，可查看保存的摘录。"); }
    finally { setLocating(false); }
  }
  return <dialog className="context-preview" ref={dialog} aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); close(); }}
      onKeyDown={event => { if (event.key === "Escape") event.stopPropagation(); }}
      onClick={event => { if (event.target === dialog.current) {
        const r = dialog.current.getBoundingClientRect();
        if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) close();
      } }}>
      <header><div><small>{item.detail || kindNames[item.kind]}</small><h2 id={titleId}>{item.title}</h2></div>
        <button type="button" className="sidebar-small-button" aria-label="关闭预览" autoFocus onClick={close}><Icon name="close" /></button></header>
      {reference && <a className="context-source-link" href={reference} target="_blank" rel="noopener noreferrer">{reference}</a>}
      {item.onLocate && <button type="button" className="text-button" disabled={locating} onClick={() => void locate()}>返回原文</button>}
      {status && <p role="status">{status}</p>}
      {item.kind === "image" && image && <img className="context-full-image" src={image} alt={item.title} />}
      {item.kind === "pdf" && preview?.src && <a className="context-pdf-link" href={preview.src} target="_blank" rel="noopener noreferrer">在新标签页预览 PDF ↗</a>}
      {fullText && <pre tabIndex={0}>{fullText}</pre>}
      {preview?.error && <p role="alert">无法载入保存的附件。</p>}
      {item.loadDataUrl && !preview && !image && <p role="status">正在读取附件…</p>}
    </dialog>;
}

/** Items are deliberately keyed by immutable attachment or page identity. */
export function ContextTray({ items }: { items: ContextItem[] }) {
  if (!items.length) return null;
  return <div className="context-tray" role="group" aria-label="本轮上下文">
    {items.map(item => <ContextCard key={item.id} item={item} />)}
  </div>;
}
