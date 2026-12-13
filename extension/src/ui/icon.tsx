const symbols = {
  plus: "M12 5v14M5 12h14", close: "m6 6 12 12M18 6 6 18",
  chevron: "m6 9 6 6 6-6",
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
  list: "M9 6h12M9 12h9M9 18h7M3 6h1m-1 6h1m-1 6h1",
  outline: "M4 4v12q0 2 2 2h3M4 9h5m3-3h8v6h-8zM12 16h8v4h-8z",
  idea: "M9 17c0-4-4-4-4-9a7 7 0 1 1 14 0c0 5-4 5-4 9ZM10 21h4M12 17v-6l2-2m-2 2-2-2",
  compare: "M3 6h7v13H3zM14 4h7v13h-7z",
  models: "m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5",
  shield: "M12 2 4 5v6c0 5 3 8 8 11 5-3 8-6 8-11V5ZM9 12l2 2 4-5",
  help: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM9.4 9a2.7 2.7 0 1 1 4.2 2.2Q12 12 12 14m0 3h.01",
  handoff: "M5 12h14m-6-6 6 6-6 6M5 5v14",
  down: "M12 4v16m-7-7 7 7 7-7",
  edit: "M4 16 16 4q2-2 4 0t0 4L8 20l-5 1ZM14 6l4 4",
  connection: "m8 8-4 4 4 4m8-8 4 4-4 4M14 4l-4 16",
};
export type SymbolName = keyof typeof symbols;
export function Icon({ name }: { name: SymbolName }) {
  return <svg className="sidebar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={name === "more" ? 3.6 : 1.7} strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true" focusable="false"><path d={symbols[name]} /></svg>;
}
