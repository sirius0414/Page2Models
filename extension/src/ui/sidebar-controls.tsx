import React, { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { ATTACHMENT_ACCEPT } from "../materials/attachments";
import { sameDocument, type DocumentIdentity } from "../materials/types";
import { Icon, type SymbolName } from "./icon";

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
    if (panel.current) panel.current.scrollTop = 0;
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
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); dismiss(); return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    if ((event.target as HTMLElement).tagName === "INPUT" && ["Home", "End"].includes(event.key)) return;
    const rows = Array.from(panel.current?.querySelectorAll<HTMLElement>("button:enabled, input:enabled") ?? []);
    if (!rows.length) return;
    const index = rows.indexOf(event.target as HTMLElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
      : event.key === "ArrowUp" ? (index <= 0 ? rows.length - 1 : index - 1) : (index + 1) % rows.length;
    event.preventDefault(); rows[next]?.focus();
  }
  function onTriggerKey(event: React.KeyboardEvent<HTMLElement>) {
    if (open && event.key === "Escape") onKeyDown(event);
    else if (!open && event.key === (placement === "above" ? "ArrowUp" : "ArrowDown")) {
      event.preventDefault(); setOpen(true);
    }
  }
  function onBlur(event: React.FocusEvent<HTMLElement>) {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) setOpen(false);
  }
  return { open, setOpen, root, panel, trigger, id, dismiss, onKeyDown, onTriggerKey, onBlur };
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

export function ComposerAddMenu({ tabs, disabled, canEditContext = true, canCapture, canNewChat, onToggleTab, onCapture, onFiles, onNewChat, onOpen }: {
  tabs: MenuTab[]; disabled?: boolean; canEditContext?: boolean; canCapture: boolean; canNewChat: boolean;
  onToggleTab: (id: number) => void; onCapture: () => void; onFiles: (files: File[]) => void;
  onNewChat: () => void; onOpen?: () => void;
}) {
  const menu = usePanelMenu("above");
  const [allTabs, setAllTabs] = useState(false);
  const [filter, setFilter] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const returning = useRef(false);
  useLayoutEffect(() => {
    if (!menu.open) return;
    if (allTabs) search.current?.focus({ preventScroll: true });
    else if (returning.current) more.current?.focus();
    returning.current = false;
  }, [menu.open, allTabs]);
  useEffect(() => { if (disabled) menu.setOpen(false); }, [disabled, menu.setOpen]);
  const query = filter.trim().toLocaleLowerCase();
  const shown = allTabs && menu.open ? tabs.filter(tab => (tab.title + " " + tab.url).toLocaleLowerCase().includes(query)) : tabs.slice(0, 3);
  function show() { setAllTabs(false); setFilter(""); menu.setOpen(true); onOpen?.(); }
  function back() { returning.current = true; setAllTabs(false); }
  function execute(action: () => void) { menu.dismiss(); action(); }
  return <div className="sidebar-menu-anchor add-menu-anchor" ref={menu.root} onBlur={menu.onBlur}>
    <button type="button" className="sidebar-add-button" ref={menu.trigger} aria-label="Add context"
      title="Add context" aria-haspopup="menu" aria-expanded={menu.open} aria-controls={menu.open ? menu.id : undefined}
      disabled={disabled} onClick={() => menu.open ? menu.dismiss() : show()}
      onKeyDown={event => { if (event.key === "ArrowUp" && !menu.open) { event.preventDefault(); show(); } else menu.onTriggerKey(event); }}>
      <Icon name="plus" />
    </button>
    <input type="file" accept={ATTACHMENT_ACCEPT} hidden multiple ref={files}
      onChange={event => { const picked = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ""; if (picked.length) onFiles(picked); }} />
    <div id={menu.id} ref={menu.panel} className="sidebar-menu add-menu" role={allTabs ? "dialog" : "menu"}
      hidden={!menu.open} inert={!menu.open} aria-label={allTabs ? "Add more tabs" : "Add context"} onKeyDown={event => {
        if (allTabs && event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.preventDefault(); event.stopPropagation();
          if (filter) { setFilter(""); search.current?.focus(); } else back();
        } else menu.onKeyDown(event);
      }}>
      {allTabs && <div className="sidebar-menu-search">
        <button type="button" className="sidebar-small-button" aria-label="Back to add menu" onClick={back}><Icon name="back" /></button>
        <label><Icon name="search" /><input ref={search} type="search" autoComplete="off" placeholder="Search open tabs"
          aria-label="Search open tabs" value={filter} onChange={event => setFilter(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              const first = shown.find(tab => !tab.disabled);
              if (first && canEditContext) onToggleTab(first.id);
            }
          }} /></label>
      </div>}
      <div role={allTabs ? "menu" : "group"} aria-label="Open tabs" className="sidebar-tab-list">
        {shown.map(tab => <MenuRow key={tab.id} icon={<TabIcon src={tab.iconUrl} />}
          checked={tab.selected} title={tab.url} disabled={!canEditContext || tab.disabled} onClick={() => onToggleTab(tab.id)}>
          <span className="sidebar-row-title">{tab.title || tab.url}</span>{tab.current && <small>Current tab</small>}
        </MenuRow>)}
        {allTabs && !shown.length && <p className="sidebar-menu-empty" role="status">{tabs.length ? "No matching tabs" : "No pages to add"}</p>}
      </div>
      {!allTabs && <>
        <button ref={more} type="button" className="sidebar-menu-row" role="menuitem" aria-haspopup="dialog"
          onClick={() => setAllTabs(true)}><Icon name="more" /><span className="sidebar-row-label">Add more tabs</span><Icon name="next" /></button>
        <hr />
        <MenuRow icon="capture" disabled={!canEditContext || !canCapture} onClick={() => execute(onCapture)}>Capture area</MenuRow>
        <MenuRow icon="attach" disabled={!canEditContext} onClick={() => execute(() => files.current?.click())}>Upload files</MenuRow>
        <hr />
        <MenuRow icon="compose" disabled={!canNewChat} onClick={() => execute(onNewChat)}>New chat</MenuRow>
      </>}
    </div>
  </div>;
}

export function ChatMenu({ sessions, runningSessions, currentId, canSwitch, onSession, onHistory, onSettings, onMaterials, onHandoff, onNewChat, triggerRef }: {
  sessions: { id: string; title: string }[]; runningSessions?: ReadonlySet<string>; currentId: string; canSwitch: boolean;
  onSession: (id: string) => void; onHistory: () => void; onSettings: () => void; onMaterials: () => void;
  onHandoff?: () => void; onNewChat?: () => void; triggerRef?: React.Ref<HTMLButtonElement>;
}) {
  const menu = usePanelMenu("below");
  useImperativeHandle(triggerRef, () => menu.trigger.current!, [menu.trigger]);
  function execute(action: () => void) { menu.dismiss(); action(); }
  return <div className="sidebar-menu-anchor chat-menu-anchor" ref={menu.root} onBlur={menu.onBlur}>
    <button type="button" className="icon-button chat-menu-trigger" ref={menu.trigger} aria-label="More chat options" title="More chat options"
      aria-haspopup="menu" aria-controls={menu.open ? menu.id : undefined} aria-expanded={menu.open}
      onClick={() => menu.setOpen(!menu.open)}
      onKeyDown={menu.onTriggerKey}><Icon name="more" /></button>
    <div className="sidebar-menu chat-menu" id={menu.id} ref={menu.panel} role="menu" aria-label="Chat options"
      hidden={!menu.open} inert={!menu.open} onKeyDown={menu.onKeyDown}>
      {!!sessions.length && <><div className="sidebar-menu-label">Recent chats</div>
        {sessions.slice(0, 5).map(session => <MenuRow key={session.id} icon="chat"
          checked={currentId === session.id} disabled={!canSwitch && currentId !== session.id}
          onClick={() => execute(() => onSession(session.id))}><span className="sidebar-row-title">{session.title}</span>{runningSessions?.has(session.id) && <RunningIndicator />}</MenuRow>)}
      </>}
      <MenuRow icon="history" end={<Icon name="next" />} onClick={() => execute(onHistory)}>All history</MenuRow>
      <hr />
      <MenuRow icon="compose" disabled={!onNewChat} onClick={() => onNewChat && execute(onNewChat)}>New chat</MenuRow>
      <MenuRow icon="pages" end={<Icon name="next" />} onClick={() => execute(onMaterials)}>Chat materials</MenuRow>
      <MenuRow icon="handoff" end={<Icon name="next" />} disabled={!onHandoff} onClick={() => onHandoff && execute(onHandoff)}>Hand off to agent</MenuRow>
      <hr />
      <MenuRow icon="settings" end={<Icon name="next" />} onClick={() => execute(onSettings)}>Settings</MenuRow>
    </div>
  </div>;
}

export function RunningIndicator() {
  return <span className="session-running" role="img" aria-label="Answering" title="Answering" />;
}

interface ConversationChoice { id: string; title: string }

export function ContinuationBar({ primary, others, previous, runningSessions, disabled, onContinue, onInclude, onDismiss }: {
  primary?: ConversationChoice; others: ConversationChoice[];
  previous?: { cachedIconUrl?: string; title: string; identity: { url: string } };
  runningSessions: ReadonlySet<string>; disabled: boolean;
  onContinue: (id: string) => void; onInclude: () => void; onDismiss: () => void;
}) {
  const menu = usePanelMenu("above");
  return <div className="continuation-bar" role="group" aria-label="Continue a chat">
    <div className="continuation-actions">
      {primary && <div className="continuation-session" ref={menu.root} onBlur={menu.onBlur}>
        <button className="continuation-action" type="button" title={`Continue “${primary.title}” with this page`}
          disabled={disabled} onClick={() => onContinue(primary.id)}>
          <Icon name="chat" /><span>Continue “{primary.title}”</span>
          {runningSessions.has(primary.id) && <RunningIndicator />}
        </button>
        {!!others.length && <button ref={menu.trigger} className="sidebar-small-button" type="button"
          disabled={disabled} aria-label="Choose another chat" aria-haspopup="menu" aria-expanded={menu.open}
          aria-controls={menu.open ? menu.id : undefined} onClick={() => menu.setOpen(!menu.open)}
          onKeyDown={menu.onTriggerKey}>
          <Icon name="chevron" />
        </button>}
        <div ref={menu.panel} id={menu.id} className="sidebar-menu continuation-menu" role="menu" hidden={!menu.open} inert={!menu.open}
          aria-label="Other chats" onKeyDown={menu.onKeyDown}>
          {others.map(item => <MenuRow key={item.id} icon="chat" title={item.title} disabled={disabled}
            onClick={() => { menu.dismiss(); onContinue(item.id); }}>
            <span className="sidebar-row-title">{item.title}</span>{runningSessions.has(item.id) && <RunningIndicator />}
          </MenuRow>)}
        </div>
      </div>}
      {previous && <button className="continuation-action" type="button" disabled={disabled}
        title={`Add previous page “${previous.title}” · ${previous.identity.url}`} onClick={onInclude}>
        <TabIcon src={previous.cachedIconUrl} /><span>Add previous page “{previous.title}”</span>
      </button>}
    </div>
    <button className="sidebar-small-button" type="button" aria-label="Dismiss suggestion" onClick={onDismiss}><Icon name="close" /></button>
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

type DocumentItem = ContextItem & { kind: "page" | "selection"; identity: DocumentIdentity; iconUrl?: string };
export type ComposerItem = DocumentItem | (ContextItem & { kind: "image" | "pdf" | "text" });

const kindNames = { page: "page", selection: "selection", image: "image", pdf: "PDF", text: "text" } as const;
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
  return <div className={"context-card context-" + item.kind} data-selecting={item.id === "screen-preview" || undefined}>
    <button type="button" className="context-card-body" ref={trigger} aria-haspopup="dialog"
      aria-label={"Preview " + kindNames[item.kind] + " " + item.title} onClick={() => setExpanded(true)}>
      {item.kind === "image" && imageUrl ? <img className="context-thumb" alt="" src={imageUrl} /> :
        <span className="context-file-icon"><Icon name={kindIcons[item.kind]} /></span>}
      <span className="context-card-copy"><strong>{item.title}</strong>
        <small>{caption}</small></span>
    </button>
    <div className="context-card-actions">
      <RemoveContextItem item={item} />
    </div>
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
    catch { setStatus("Could not locate the passage. Check the saved excerpt."); }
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
        <button type="button" className="sidebar-small-button" aria-label="Close preview" autoFocus onClick={close}><Icon name="close" /></button></header>
      {reference && <a className="context-source-link" href={reference} target="_blank" rel="noopener noreferrer">{reference}</a>}
      {item.onLocate && <button type="button" className="text-button" disabled={locating} onClick={() => void locate()}>Go to passage</button>}
      {status && <p role="status">{status}</p>}
      {item.kind === "image" && image && <img className="context-full-image" src={image} alt={item.title} />}
      {item.kind === "pdf" && preview?.src && <a className="context-pdf-link" href={preview.src} target="_blank" rel="noopener noreferrer">Preview PDF in new tab ↗</a>}
      {fullText && <pre tabIndex={0}>{fullText}</pre>}
      {preview?.error && <p role="alert">Could not load the saved attachment.</p>}
      {item.loadDataUrl && !preview && !image && <p role="status">Loading attachment…</p>}
    </dialog>;
}

function RemoveContextItem({ item }: { item: ContextItem }) {
  if (!item.onRemove) return null;
  return <button type="button" className="sidebar-small-button" title="Remove"
    aria-label={`Remove ${kindNames[item.kind]} ${item.title}`} onClick={item.onRemove}><Icon name="close" /></button>;
}

/** A tab may contribute several independent quotes, even when its full page is deselected. */
export function ComposerContext({ items }: { items: ComposerItem[] }) {
  const [expanded, setExpanded] = useState(false);
  const [previewId, setPreviewId] = useState<string>();
  const opener = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const sources: { first: DocumentItem; pages: DocumentItem[] }[] = [];
  const quotes: DocumentItem[] = [];
  const files: ContextItem[] = [];
  for (const item of items) {
    if (!("identity" in item)) { files.push(item); continue; }
    let source = sources.find(group => sameDocument(group.first.identity, item.identity));
    if (!source) { source = { first: item, pages: [] }; sources.push(source); }
    if (item.kind === "page") source.pages.push(item);
    else quotes.push(item);
  }
  if (!items.length) return null;
  const disclosure = sources.length > 1 || sources.some(group => group.pages.length > 1);
  const preview = items.find(item => item.id === previewId);
  function open(item: ContextItem, button: HTMLButtonElement) {
    opener.current = button;
    setPreviewId(item.id);
  }
  return <div className="composer-context" role="group" aria-label="Message context">
    {disclosure && <button type="button" className="sharing-summary" aria-expanded={expanded}
      aria-controls={expanded ? listId : undefined} onClick={() => setExpanded(!expanded)}>
      <span className="sharing-icons" aria-hidden="true">{sources.slice(0, 3).map(({ first }) =>
        <span key={first.id}><TabIcon src={first.iconUrl} /></span>)}</span>
      <span>{sources.every(group => group.pages.length) ? "Sharing" : "Quoting"} {sources.length} {sources.length === 1 ? "page" : "pages"}</span>
      <Icon name="chevron" />
    </button>}
    {!!sources.length && (!disclosure || expanded) && <div className="sharing-sources" id={listId}>
      {sources.flatMap(({ first, pages }) => (pages.length ? pages : [first]).map(item => {
        const wholePage = item.kind === "page";
        const title = disclosure ? item.title : `${wholePage ? "Sharing" : "Quoting"} “${item.title}”`;
        const detail = wholePage ? item.detail : "Selection only";
        return <div className={"sharing-source" + (wholePage ? " context-page" : "")} key={item.id}>
          <button type="button" className="source-preview" aria-haspopup="dialog" title={`${item.title} · ${detail}`}
            aria-label={`Preview ${kindNames[item.kind]} ${item.title}`} onClick={event => open(item, event.currentTarget)}>
            <TabIcon src={item.iconUrl} /><span className="source-copy"><span>{title}</span>
              <small className={!disclosure && !item.onRefresh ? "sr-only" : undefined}>{detail}</small></span>
          </button>
          {wholePage && <RemoveContextItem item={item} />}
          {item.onRefresh && <button type="button" className="context-refresh" onClick={item.onRefresh}>
            <Icon name="restore" />{item.refreshLabel || "Reopen and refresh"}</button>}
        </div>;
      }))}
    </div>}
    {quotes.map(item => <div className="context-selection" key={item.id}>
      <blockquote><button type="button" className="quote-preview" aria-haspopup="dialog" title={`${item.detail} · ${item.title}`}
        aria-label={`Preview selection from ${item.title} · ${item.text?.slice(0, 80)}`} onClick={event => open(item, event.currentTarget)}>
        <span className="context-excerpt">“{item.text && item.text.length > 360 ? item.text.slice(0, 360) + "…" : item.text}”</span>
        {sources.length > 1 && <cite>{item.title}</cite>}
      </button></blockquote>
      {item.onPin && <button type="button" className="sidebar-small-button" aria-label="Pin selection" title="Pin selection" onClick={item.onPin}><Icon name="pin" /></button>}
      <RemoveContextItem item={item} />
    </div>)}
    <ContextTray items={files} />
    {preview && <ContextPreview key={preview.id} item={preview} onClose={() => {
      setPreviewId(undefined); opener.current?.focus({ preventScroll: true });
    }} />}
  </div>;
}

/** File attachments in the draft and history share the same preview controls. */
export function ContextTray({ items }: { items: ContextItem[] }) {
  if (!items.length) return null;
  return <div className="context-tray" role="group" aria-label="Attachments">
    {items.map(item => <ContextCard key={item.id} item={item} />)}
  </div>;
}
