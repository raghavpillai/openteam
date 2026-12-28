import { readWorkspaceShape, type ShapeBox, WORKSPACE_SHAPE_KEY, type WorkspaceShape } from "./workspace-shape";

// Measures the workspace on screen for the next launch's skeleton (workspace-shape.ts). Kept out
// of the startup bundle, which only reads what this writes.
const round = (value: number) => Math.round(value * 2) / 2;

/** Text's own glyph boxes, one per line, as a skeleton bar of roughly cap height. */
function textLines(element: Element, origin: DOMRect, into: ShapeBox[], bottom: number) {
  const range = document.createRange();
  range.selectNodeContents(element);
  const size = Number.parseFloat(getComputedStyle(element).fontSize) || 13;
  const height = Math.round(size * 0.78);
  // A truncated line's text runs on under its ellipsis; keep what's visible.
  const right = Math.min(element.getBoundingClientRect().right, origin.right);
  for (const rect of range.getClientRects()) {
    if (rect.width < 2 || rect.bottom > bottom || rect.top < origin.top) continue;
    const middle = rect.top + rect.height / 2 - origin.top;
    const width = Math.min(rect.right, right) - rect.left;
    into.push([round(rect.left - origin.left), round(middle - height / 2), round(width), height, 4]);
    break;
  }
}

function box(rect: DOMRect, origin: DOMRect, radius: number): ShapeBox {
  return [round(rect.left - origin.left), round(rect.top - origin.top), round(rect.width), round(rect.height), radius];
}

/** Saves the layout on screen; returns whether its transcript had laid out. */
function captureWorkspaceShape(channelId: string | null): boolean {
  const aside = document.querySelector<HTMLElement>("[data-sidebar]");
  const main = document.querySelector<HTMLElement>("[data-workspace-main]");
  if (!aside || !main) return false;
  const origin = aside.getBoundingClientRect();
  const footer = aside.querySelector(".sidebar-account-footer")?.getBoundingClientRect().top ?? origin.bottom;
  const sidebar: WorkspaceShape["sidebar"] = { selected: [], avatars: [], lines: [] };
  const rows = aside.querySelectorAll<HTMLElement>(
    "[data-channel-id] button, [data-pinned-channel-id] button, button[data-compact-channel-id]"
  );
  for (const row of rows) {
    const rect = row.getBoundingClientRect();
    if (!rect.width || rect.bottom > footer || rect.top < origin.top + 48) continue;
    if (row.className.includes("bg-selected"))
      sidebar.selected.push(box(rect, origin, Number.parseFloat(getComputedStyle(row).borderTopLeftRadius) || 12));
    const avatar = [...row.querySelectorAll<HTMLElement>("*")].find((element) => {
      const r = element.getBoundingClientRect();
      return r.width >= 24 && Math.abs(r.width - r.height) < 1;
    });
    if (avatar) sidebar.avatars.push(box(avatar.getBoundingClientRect(), origin, 999));
    for (const text of row.querySelectorAll('[class*="text-[14px]"], [class*="text-[13px]"]'))
      if (text.textContent?.trim()) textLines(text, origin, sidebar.lines, footer);
    // Title badges ("Research", "Group") keep their own capsule.
    for (const badge of row.querySelectorAll('[class*="text-[11px]"]'))
      sidebar.lines.push(box(badge.getBoundingClientRect(), origin, 4));
  }

  const pane = main.getBoundingClientRect();
  const surface = main.querySelector(".desktop-conversation-surface")?.getBoundingClientRect();
  // The name alone: a call's mark beside it comes and goes.
  const name = main.querySelector("[data-conversation-name]") ?? main.querySelector(".desktop-conversation-name");
  const nameWidth = name ? (() => { const r = document.createRange(); r.selectNodeContents(name); return r.getBoundingClientRect().width; })() : 0;
  const composerTop = main.querySelector("textarea")?.closest('[class*="rounded-[22px]"], [class*="rounded-[18px]"]')?.getBoundingClientRect().top ?? pane.bottom;
  const active = main.querySelector('div.absolute.inset-0[aria-hidden="false"]') ?? main;
  const visible = [...active.querySelectorAll<HTMLElement>("[data-message-bubble-id]")]
    .map((element) => ({ element, rect: element.getBoundingClientRect() }))
    .filter(({ rect }) => rect.width && rect.top >= pane.top + 61 && rect.bottom <= composerTop);
  const last = visible.at(-1)?.rect;
  const from: "top" | "bottom" = last && composerTop - last.bottom < 140 ? "bottom" : "top";
  // A transcript still loading has no bubbles yet; keep the ones last seen in this chat.
  const settled = Boolean(active.querySelector('[data-chat-layout-ready="true"]'));
  const previous = readWorkspaceShape();
  const bubbles = !settled
    ? previous?.channelId === channelId ? previous.bubbles : []
    : visible.map(({ element, rect }) => {
    const side = rect.left + rect.width / 2 > pane.left + pane.width / 2 ? ("right" as const) : ("left" as const);
    return {
      side,
      from,
      x: round(side === "left" ? rect.left - pane.left : pane.right - rect.right),
      y: round(from === "top" ? rect.top - pane.top : pane.bottom - rect.bottom),
      width: round(rect.width),
      height: round(rect.height),
      radius: getComputedStyle(element).borderRadius,
    };
    });
  const shape: WorkspaceShape = {
    v: 1,
    channelId,
    sidebar,
    pill: surface ? { width: round(surface.width), name: round(nameWidth) } : null,
    bubbles,
  };
  try {
    localStorage.setItem(WORKSPACE_SHAPE_KEY, JSON.stringify(shape));
  } catch {
    // A full or blocked store only costs the next launch its remembered layout.
  }
  return settled;
}

export function watchWorkspaceShape(channelId: string | null): () => void {
  const capture = () => captureWorkspaceShape(channelId);
  const onHide = () => {
    if (document.visibilityState === "hidden") capture();
  };
  // Once the roster or chat settles, and again until its transcript has laid out.
  let attempts = 0;
  let settled = 0;
  const settle = () => {
    settled = window.setTimeout(() => {
      if (!capture() && ++attempts < 10) settle();
    }, 1500);
  };
  settle();
  window.addEventListener("pagehide", capture);
  document.addEventListener("visibilitychange", onHide);
  onHide();
  return () => {
    window.clearTimeout(settled);
    window.removeEventListener("pagehide", capture);
    document.removeEventListener("visibilitychange", onHide);
  };
}
