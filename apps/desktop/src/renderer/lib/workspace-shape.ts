import { API_BASE } from "../client/http";

/**
 * Where the workspace's visible pieces sat the last time it was on screen: rectangles only, never
 * text. The startup skeleton (workspace-skeleton.tsx) draws them, so a returning launch opens on
 * the same layout the app then fills in place.
 */
export type ShapeBox = [x: number, y: number, width: number, height: number, radius: number];
export type WorkspaceShape = {
  v: 1;
  /** The conversation on screen, whose history the bubbles describe. */
  channelId: string | null;
  /** The sidebar's pieces, relative to its top-left corner. */
  sidebar: { selected: ShapeBox[]; avatars: ShapeBox[]; lines: ShapeBox[] };
  /** The conversation pill's surface width, when the header showed one. */
  pill: { width: number; name: number } | null;
  /** Message bubbles, from the pane's left or right edge, and its top or bottom. */
  bubbles: { side: "left" | "right"; from: "top" | "bottom"; x: number; y: number; width: number; height: number; radius: string }[];
};

export const WORKSPACE_SHAPE_KEY = `openteam:workspace-shape:${API_BASE}`;

export function readWorkspaceShape(): WorkspaceShape | null {
  try {
    const value = JSON.parse(localStorage.getItem(WORKSPACE_SHAPE_KEY) ?? "null") as WorkspaceShape | null;
    return value?.v === 1 ? value : null;
  } catch {
    return null;
  }
}
