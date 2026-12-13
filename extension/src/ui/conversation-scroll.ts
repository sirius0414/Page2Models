import { useLayoutEffect, useRef, useState } from "react";
import type { TurnRecord } from "../execution/types";

/** A new question starts at the top. Only follow the tail once the reader goes there. */
export function useConversationScroll(sessionId: string, turns: TurnRecord[], visible: boolean) {
  const viewport = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const nextQuestion = useRef<string | null>(null);
  const jumpTarget = useRef<number | null>(null);
  const [showLatest, setShowLatest] = useState(false);
  const lastRequest = turns.at(-1)?.requestId;

  useLayoutEffect(() => {
    follow.current = true;
    nextQuestion.current = null;
    if (viewport.current) delete viewport.current.dataset.anchored;
    setShowLatest(false);
  }, [sessionId]);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!visible || !element) return;

    const latest = element.querySelector<HTMLElement>(".turn:last-child");
    if (!latest) {
      setShowLatest(false);
      return;
    }
    const away = () => element.scrollHeight - element.scrollTop - element.clientHeight > 32;
    let followedTop = element.scrollTop;
    const resized = () => {
      if (jumpTarget.current !== null) return;
      if (follow.current) {
        element.scrollTop = element.scrollHeight;
        followedTop = element.scrollTop;
      }
      setShowLatest(away());
    };
    const scrolled = () => {
      // A smooth jump emits many intermediate scroll events. Keep the button
      // hidden and avoid treating these as the reader scrolling back up.
      if (jumpTarget.current !== null) return;
      // An anchored short reply still has padding below it. Don't confuse that
      // space with the reader scrolling to the end of a long reply.
      if (away()) {
        // A restored input or attachment can shrink the viewport before the
        // previous scroll event arrives. Only a move upwards leaves the tail.
        if (follow.current && element.scrollTop >= followedTop) return;
        follow.current = false;
      } else if (!element.dataset.anchored || latest.clientHeight > element.clientHeight) {
        follow.current = true;
        followedTop = element.scrollTop;
      }
      setShowLatest(away());
    };
    const finishJump = () => {
      const target = jumpTarget.current;
      if (target === null) return;
      jumpTarget.current = null;
      // Catch up if new text arrived in flight, but respect a cancelled jump.
      if (element.scrollTop >= target - 1) resized();
      else { follow.current = false; scrolled(); }
    };
    const interruptJump = () => {
      if (jumpTarget.current === null) return;
      jumpTarget.current = null;
      follow.current = false;
      element.scrollTo({ top: element.scrollTop, behavior: "instant" });
      scrolled();
    };
    const interactions = ["wheel", "pointerdown", "touchstart", "keydown"];
    const readDetails = (event: MouseEvent) => {
      if ((event.target as Element | null)?.closest("summary, .question-toggle")) follow.current = false;
    };
    if (nextQuestion.current === lastRequest) {
      nextQuestion.current = null;
      follow.current = false;
      element.dataset.anchored = "true";
      element.scrollTop = latest.offsetTop;
    }
    resized();
    element.addEventListener("scroll", scrolled);
    element.addEventListener("scrollend", finishJump);
    element.addEventListener("click", readDetails, true);
    for (const event of interactions) element.addEventListener(event, interruptJump, { passive: true });
    const observer = new ResizeObserver(resized);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => {
      observer.disconnect();
      jumpTarget.current = null;
      element.removeEventListener("scroll", scrolled);
      element.removeEventListener("scrollend", finishJump);
      element.removeEventListener("click", readDetails, true);
      for (const event of interactions) element.removeEventListener(event, interruptJump);
    };
  }, [sessionId, visible, lastRequest]);

  function jump() {
    const element = viewport.current;
    if (!element) return;
    follow.current = true;
    element.focus({ preventScroll: true });
    setShowLatest(false);
    const top = element.scrollHeight - element.clientHeight;
    const smooth = "onscrollend" in element && top > element.scrollTop && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    jumpTarget.current = smooth ? top : null;
    element.scrollTo({ top, behavior: smooth ? "smooth" : "instant" });
  }

  function prepareQuestion(requestId: string) { nextQuestion.current = requestId; }
  return { viewport, prepareQuestion, showLatest, jump };
}
