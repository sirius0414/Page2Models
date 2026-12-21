import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { REASONING_EFFORTS, type ReasoningEffort } from "../providers/reasoning";
import "./reasoning-picker.css";

const levels = [undefined, ...REASONING_EFFORTS];
export const effortLabels: Record<ReasoningEffort, string> = { low: "Low", medium: "Medium", high: "High" };
const descriptions: Record<ReasoningEffort | "default", string> = {
  default: "Use the model’s default reasoning effort.",
  low: "Faster answers for simple questions.",
  medium: "Balance speed and depth.",
  high: "Allow more time for complex questions.",
};

export function ReasoningPicker({ value, disabled, onChange }: {
  value?: ReasoningEffort;
  disabled: boolean;
  onChange: (value?: ReasoningEffort) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  const id = useId();
  const index = levels.indexOf(value);
  const position = `${index / (levels.length - 1) * 100}%`;
  const label = value ? effortLabels[value] : "Model default";

  useLayoutEffect(() => {
    if (disabled) setOpen(false);
    else if (open) slider.current?.focus({ preventScroll: true });
  }, [open, disabled]);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (root.current && !event.composedPath().includes(root.current)) setOpen(false);
    }
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [open]);

  function returnToTrigger() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  return <div className="effort-picker" ref={root} onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (open && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      returnToTrigger();
    }
  }}>
    <button className="effort-trigger" type="button" ref={trigger} disabled={disabled}
      title={`Reasoning effort · ${label}`} aria-label={`Reasoning effort, ${label}`} aria-expanded={open} aria-controls={id}
      onClick={() => setOpen(!open)}>
      <span className="effort-meter" aria-hidden="true">
        {[1, 2, 3].map(bar => <i key={bar} data-lit={bar <= index} />)}
      </span>
      <span className="effort-label">{value ? label : "Default"}</span>
      <svg className="effort-chevron" width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="m3 4.5 3 3 3-3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
    <div id={id} className="effort-panel" data-open={open} inert={!open} aria-hidden={!open}>
      <div className="effort-panel-title" id={id + "-title"}>Reasoning effort</div>
      <p key={label} className="effort-description" id={id + "-description"}>{descriptions[value ?? "default"]}</p>
      <div className="effort-scale">
        <input ref={slider} type="range" min={0} max={levels.length - 1} step={1} value={index} disabled={disabled}
          aria-labelledby={id + "-title"} aria-describedby={id + "-description"} aria-valuetext={label}
          onChange={event => onChange(levels[event.currentTarget.valueAsNumber])}
          onKeyDown={event => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              returnToTrigger();
            }
          }} />
        <div className="effort-rail" aria-hidden="true">
          <span className="effort-fill" style={{ width: position }} />
          {levels.map((level, i) => <span className="effort-stop" key={level ?? "default"}
            data-selected={i === index} data-filled={i <= index} style={{ left: `${i / (levels.length - 1) * 100}%` }}>
            <span>{level ? effortLabels[level] : "Default"}</span>
          </span>)}
          <span className="effort-thumb" style={{ left: position }} />
        </div>
      </div>
    </div>
  </div>;
}
