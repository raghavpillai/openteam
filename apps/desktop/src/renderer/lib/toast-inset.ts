const insets = new Map<string, string>();
let toaster: HTMLElement | null = null;

/** Ref for the toaster. Insets set before it mounts are applied when it does. */
export const attachToaster = (element: HTMLElement | null) => {
  toaster = element;
  for (const [name, value] of insets) element?.style.setProperty(name, value);
};

/**
 * Keep toasts clear of something along the window's bottom edge; null when it's gone. This is set
 * on the toaster, not the root: the composer reports every frame while it grows, and a custom
 * property changed on the root restyles the whole document.
 */
export const setToastInset = (source: "composer" | "call", pixels: number | null) => {
  const name = `--toast-inset-${source}`;
  if (pixels === null) {
    insets.delete(name);
    toaster?.style.removeProperty(name);
  } else {
    insets.set(name, `${pixels}px`);
    toaster?.style.setProperty(name, `${pixels}px`);
  }
};
