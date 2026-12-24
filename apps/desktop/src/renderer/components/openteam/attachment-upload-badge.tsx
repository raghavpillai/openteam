import { CircleAlert, RefreshCw } from "lucide-react";
import { useAttachmentUpload } from "../../lib/attachment-uploads";
import { cn } from "../../lib/cn";

const shape = "grid size-5 shrink-0 place-items-center rounded-full";
const badge = `${shape} bg-[#1c1c1c] text-[#fcfcfc] dark:bg-[#f5f5f5] dark:text-[#121212]`;

/**
 * A staged file's upload on its chip in the composer: a ring while it uploads, a mark while
 * it is retrying or was refused, and nothing once the server has the file.
 */
export function AttachmentUploadBadge({
  stagingId,
  name,
  className,
}: {
  stagingId: string | undefined;
  name: string;
  className?: string;
}) {
  const upload = useAttachmentUpload(stagingId);
  if (!upload) return null;
  if (upload.state === "failed") {
    return (
      <span
        aria-label={`Upload of ${name} failed`}
        className={cn(shape, "bg-destructive text-white", className)}
        data-attachment-upload="failed"
        role="img"
      >
        <CircleAlert className="size-3" strokeWidth={2.4} />
      </span>
    );
  }
  if (upload.state === "retrying") {
    return (
      <span
        aria-label={`Upload of ${name} interrupted. Retrying…`}
        className={cn(badge, className)}
        data-attachment-upload="retrying"
        role="status"
      >
        <RefreshCw className="size-3" strokeWidth={2.4} />
      </span>
    );
  }
  return (
    <span
      aria-label={`Uploading ${name}`}
      aria-valuemax={100}
      aria-valuemin={0}
      aria-valuenow={upload.percent}
      className={cn(badge, className)}
      data-attachment-upload="uploading"
      role="progressbar"
      // A quick upload finishes before its ring would show.
      style={{ animation: "delivery-caption-reveal 160ms ease-out 400ms both" }}
    >
      <svg aria-hidden="true" className="size-3.5 -rotate-90" viewBox="0 0 16 16">
        <circle cx="8" cy="8" fill="none" opacity="0.25" r="6" stroke="currentColor" strokeWidth="2.5" />
        <circle
          cx="8"
          cy="8"
          fill="none"
          pathLength={100}
          r="6"
          stroke="currentColor"
          strokeDasharray={`${upload.percent} 100`}
          strokeLinecap="round"
          strokeWidth="2.5"
          style={{ transition: "stroke-dasharray 200ms ease-out" }}
        />
      </svg>
    </span>
  );
}
