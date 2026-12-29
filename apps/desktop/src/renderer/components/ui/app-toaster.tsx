import type { CSSProperties } from "react";
import { Toaster } from "sonner";
import { attachToaster } from "../../lib/toast-inset";

// Above the composer and a call's bar (toast-inset.ts), or near the window's edge without them.
const BOTTOM = "calc(var(--toast-inset-composer, 8px) + var(--toast-inset-call, 0px) + 16px)";

export function AppToaster() {
  return (
    <Toaster
      closeButton
      mobileOffset={{ bottom: BOTTOM }}
      // App sets --toast-inset-right so toasts stay clear of the open details panel.
      offset={{ bottom: BOTTOM, right: "calc(var(--toast-inset-right, 0px) + 24px)" }}
      position="bottom-right"
      ref={attachToaster}
      richColors
      style={{ "--width": "324px" } as CSSProperties}
      theme="system"
    />
  );
}
