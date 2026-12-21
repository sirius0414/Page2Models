import React, { useState } from "react";
import type { AttachmentRef } from "../materials/attachments";
import { ContextTray, type ContextItem } from "./sidebar-controls";

/** An unopened history entry needs only its attachment count, even for long image-heavy conversations. */
export function TurnAttachments({ refs, describe }: {
  refs?: AttachmentRef[];
  describe: (ref: AttachmentRef, index: number) => ContextItem;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!refs?.length) return null;
  return <details className="turn-materials" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>Attachments · {refs.length}</summary>
    {expanded && <ContextTray items={refs.map(describe)} />}
  </details>;
}
