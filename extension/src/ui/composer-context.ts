import { sameDocument, type MaterialSnapshot } from "../materials/types";
import type { SharedPage } from "../materials/attachments";
import type { PageInfo } from "../pages/bridge";

/** Resolve the document originally selected. A matching URL alone does not authorize a new document. */
export function resolvePages(selected: SharedPage[], tabs: PageInfo[], materials: MaterialSnapshot[]) {
  return selected.map(page => {
    const live = tabs.find(tab => sameDocument(tab.identity, page.identity));
    // A turn may have committed just before the side panel closed and its draft snapshot ID was updated.
    const matching = materials.filter(material => material.kind === "page" && sameDocument(material.source, page.identity));
    // A user may have reopened this URL and closed it again before capturing an updated version.
    const snapshot = page.snapshotId ? materials.find(material => material.kind === "page" &&
      material.id === page.snapshotId && material.source.url === page.identity.url) :
      matching.reduce<MaterialSnapshot | undefined>((latest, item) => !latest || latest.capturedAt < item.capturedAt ? item : latest, undefined);
    return { page, live, snapshot };
  });
}

export function sharedPage(info: PageInfo): SharedPage {
  return { title: info.title || info.origin, identity: { ...info.identity } };
}

/** Files arrive from the trusted screenshot bridge as cropped PNGs. Decode locally without fetching. */
export function screenshotFile(dataUrl: string, capturedAt: number) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec(dataUrl);
  if (!match) throw new Error("Invalid screen capture");
  const bytes = Uint8Array.from(atob(match[2]!), char => char.charCodeAt(0));
  const date = new Date(capturedAt).toISOString().replace(/[:.]/g, "-");
  return new File([bytes], `screenshot-${date}.${match[1]!.split("/")[1]}`, { type: match[1] });
}
