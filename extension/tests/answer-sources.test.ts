import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { AnswerWithSources } from "../src/ui/answer-with-sources";
import { createMaterialSnapshot } from "../src/materials/types";
import type { ContextItem } from "../src/ui/sidebar-controls";

const url = "https://docs.example.test/guide";
const material = await createMaterialSnapshot({
  kind: "page", capturedAt: 1, text: "This is the saved version.",
  source: { title: "Saved guide", url, documentKey: url, documentId: "fixture-doc", tabId: 1, frameId: 0, navigationEpoch: 1 },
  scope: { kind: "main", complete: true, description: "Page text" },
});
const attachment: ContextItem = { kind: "text", id: "demo-file", title: "Notes.txt" };

test("answer citations resolve only local records and preserve code, historical labels and source URL checks", () => {
  const text = [
    "Use [S2] and [A1]. Missing [S1] or [A7]. See [prior:S2] and prior:[S2].",
    "[S2](https://docs.example.test/guide) [A1](https://untrusted.example/file) [S2](https://untrusted.example/wrong)",
    "[prior:S2](https://docs.example.test/guide)",
    "`[S2]`\n\n```js\n[A1]\n```",
  ].join("\n\n");
  const { document } = parseHTML(renderToStaticMarkup(React.createElement(AnswerWithSources, {
    text, materials: [undefined, material], attachments: [attachment],
    sourceReferences: [{ label: "S2", url }, { label: "prior:S2", url }],
  })));
  assert.deepEqual([...document.querySelectorAll("button.answer-reference")].map(node => node.textContent), ["[S2]", "[A1]", "[S2]", "[A1]"]);
  assert.equal(document.querySelectorAll("a[href*=untrusted]").length, 0);
  assert.match(document.querySelector('[title*="does not match a source"]')!.textContent!, /unverified source/);
  assert.equal(document.querySelector("a")!.textContent, "prior:S2");
  assert.deepEqual([...document.querySelectorAll("code")].map(node => node.textContent), ["[S2]", "[A1]"]);
});

test("clicking an attachment citation loads its bytes on demand and returns focus to that citation", async () => {
  const { window, document } = parseHTML("<html><body><main></main></body></html>");
  let focused: HTMLElement | null = null;
  Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(window.HTMLElement.prototype, {
    focus(this: HTMLElement) { focused = this; },
    showModal(this: HTMLElement) { this.setAttribute("open", ""); },
    close(this: HTMLElement) { this.removeAttribute("open"); },
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.querySelector("main")!);
  let reads = 0;
  await act(async () => root.render(React.createElement(AnswerWithSources, { text: "[S1] and [A1]",
    materials: [material], attachments: [{ ...attachment, loadDataUrl: async () => {
      reads++; return "data:text/plain;base64," + btoa("Local attachment contents");
    } }],
  })));
  try {
    assert.equal(reads, 0);
    const [page, file] = [...document.querySelectorAll<HTMLButtonElement>("button.answer-reference")];
    await act(async () => page.click());
    assert.equal(document.querySelector("dialog[open] pre")?.textContent, material.text);
    assert.equal(reads, 0);
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Close preview"]')!.click());
    assert.equal(focused, page);
    await act(async () => file.click());
    assert.equal(reads, 1);
    assert.equal(document.querySelector("dialog[open] pre")?.textContent, "Local attachment contents");
    await act(async () => document.querySelector("dialog")!.dispatchEvent(new window.Event("cancel", { bubbles: true, cancelable: true })));
    assert.equal(document.querySelector("dialog"), null);
    assert.equal(focused, file);
  } finally { await act(async () => root.unmount()); }
});

test("unverified attachment labels cannot open external links", () => {
  const screenshot = { ...attachment, kind: "image" as const, sourceUrl: url };
  const labels = ["A9", "[A9]", "prior:A9", "[prior:A9]", "A1", "A2"];
  const text = labels.map(label => `[${label}](https://evil.example)`).join(" ");
  const { document } = parseHTML(renderToStaticMarkup(React.createElement(AnswerWithSources, {
    text, materials: [], attachments: [screenshot, { ...attachment, kind: "image", url }],
  })));
  assert.equal(document.querySelectorAll("a,button").length, 0);
  assert.deepEqual([...document.querySelectorAll('span[title]')].map(node => node.textContent),
    labels.map(label => label + " (unverified source)"));
});
