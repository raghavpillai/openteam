/**
 * Set while the workspace is mounted. A window that last closed on the workspace
 * loads the workspace code early on its next launch, while the server confirms the
 * sign-in (index.tsx). Signing out unmounts the workspace and clears it, and a
 * launch that ends signed out clears it too (auth-gate.tsx).
 */
export const WORKSPACE_OPEN_KEY = "openteam:workspace-open";
