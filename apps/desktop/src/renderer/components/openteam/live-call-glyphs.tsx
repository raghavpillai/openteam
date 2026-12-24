/* The call's symbols, shared by the call's bar and its floating pill (which styles them itself). Drawn here, on a
 * 24 grid, because they move: the slash draws itself across the mic. */
export function MicGlyph({ off }: { off: boolean }) {
  return (
    <svg
      aria-hidden
      className="live-call-mic"
      data-off={off}
      fill="none"
      height="18"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.8"
      viewBox="0 0 24 24"
      width="18"
    >
      <mask height="24" id="live-call-mic-cut" maskUnits="userSpaceOnUse" width="24" x="0" y="0">
        <rect fill="#fff" height="24" stroke="none" width="24" />
        <path className="live-call-mic-slash" d="M4 4l16 16" pathLength="1" stroke="#000" strokeWidth="5.4" />
      </mask>
      <g mask="url(#live-call-mic-cut)">
        <rect fill="currentColor" height="12.4" rx="3.3" stroke="none" width="6.6" x="8.7" y="2.4" />
        <path d="M5.6 11.2v.5a6.4 6.4 0 0 0 12.8 0v-.5M12 18.1v3.3M8.9 21.4h6.2" />
      </g>
      <path className="live-call-mic-slash" d="M4 4l16 16" pathLength="1" />
    </svg>
  );
}

export const PhoneDownGlyph = () => (
  <svg aria-hidden fill="currentColor" height="20" viewBox="0 0 24 24" width="20">
    <path d="M12 8.3c-3.5 0-6.6.9-8.8 2.5-1 .7-1.5 1.9-1.3 3.1l.2 1.5c.14 1 1.05 1.65 2 1.43l2.9-.66c.8-.18 1.4-.9 1.4-1.73v-1.4c1.15-.38 2.35-.57 3.6-.57s2.45.19 3.6.57v1.4c0 .83.6 1.55 1.4 1.73l2.9.66c.95.22 1.86-.43 2-1.43l.2-1.5c.2-1.2-.3-2.4-1.3-3.1-2.2-1.6-5.3-2.5-8.8-2.5z" />
  </svg>
);

/** The system's activity indicator: eight spokes, stepping round. */
export const Spinner = () => (
  <svg aria-hidden className="live-call-spinner" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeWidth="2.6" viewBox="0 0 24 24" width="14">
    {Array.from({ length: 8 }, (_, i) => (
      <path d="M12 3.2v4.6" key={i} opacity={0.2 + (0.8 * i) / 7} transform={`rotate(${i * 45} 12 12)`} />
    ))}
  </svg>
);

export const CheckGlyph = () => (
  <svg aria-hidden className="live-call-check" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2.6" viewBox="0 0 24 24" width="14">
    <path d="M5.5 12.8l4.2 4.2 8.8-9.6" />
  </svg>
);
