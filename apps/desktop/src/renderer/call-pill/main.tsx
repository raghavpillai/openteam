import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { CallPill } from "./call-pill";
import "./call-pill.css";

const root = document.getElementById("call-pill-root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <CallPill />
    </StrictMode>
  );
}
