import type { AssetRef } from "@openteam/contracts";
import { VOICE_NOTE_UPLOAD_HEADER } from "@openteam/contracts/transcription";
import { OpenTeamClientError } from "@openteam/client-core";
import { expireAuthToken, getAuthToken } from "../client/auth";
import { API_BASE } from "../client/http";
import { recordPerformance } from "./performance";

export interface AssetUploadOptions {
  signal?: AbortSignal;
  /** Bytes of the body handed to the network so far, out of `total`. */
  onProgress?: (sent: number, total: number) => void;
  /** A voice note's recording: the server starts transcribing it as soon as it lands. */
  voiceNote?: boolean;
}

const abortError = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException("The upload was cancelled.", "AbortError");

/**
 * POST /api/v0/assets with upload progress. fetch reports no request-body progress,
 * so this uses XMLHttpRequest with the transport's auth and error semantics.
 */
export const uploadAssetWithProgress = (
  file: Blob,
  fileName: string,
  mimeType: string,
  { signal, onProgress, voiceNote }: AssetUploadOptions = {}
): Promise<AssetRef> =>
  new Promise<AssetRef>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const startedAt = performance.now();
    const token = getAuthToken()?.trim() || null;
    const request = new XMLHttpRequest();
    request.open("POST", `${API_BASE}/api/v0/assets`);
    request.setRequestHeader("content-type", mimeType || file.type || "application/octet-stream");
    request.setRequestHeader("x-file-name", encodeURIComponent(fileName));
    request.setRequestHeader("accept", "application/json");
    if (voiceNote) request.setRequestHeader(VOICE_NOTE_UPLOAD_HEADER, "1");
    if (token) request.setRequestHeader("authorization", `Bearer ${token}`);
    const finish = (status: number, failed: boolean) =>
      recordPerformance("api.ttfb", performance.now() - startedAt, {
        path: "/api/v0/assets",
        status,
        bytes: file.size,
        serverTiming: "",
        failed,
      });
    const onAbort = () => request.abort();
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    signal?.addEventListener("abort", onAbort, { once: true });
    request.upload.onprogress = (event) => {
      onProgress?.(event.loaded, event.lengthComputable ? event.total : file.size);
    };
    request.onerror = () => {
      cleanup();
      finish(0, true);
      reject(new OpenTeamClientError("OpenTeam server is unreachable", "offline"));
    };
    request.ontimeout = request.onerror;
    request.onabort = () => {
      cleanup();
      reject(signal ? abortError(signal) : new OpenTeamClientError("Upload cancelled", "offline"));
    };
    request.onload = () => {
      cleanup();
      const status = request.status;
      finish(status, status < 200 || status >= 300);
      if (status === 401) expireAuthToken(token);
      let body: { error?: { code?: string; message?: string } } & Partial<AssetRef>;
      try {
        body = request.responseText ? JSON.parse(request.responseText) : {};
      } catch {
        reject(
          status >= 200 && status < 300
            ? new OpenTeamClientError("OpenTeam returned an invalid response", "invalid_response")
            : new OpenTeamClientError(`Request failed (${status})`, undefined, status)
        );
        return;
      }
      if (status < 200 || status >= 300) {
        reject(
          new OpenTeamClientError(
            body.error?.message ?? `Request failed (${status})`,
            body.error?.code,
            status
          )
        );
        return;
      }
      onProgress?.(file.size, file.size);
      resolve(body as AssetRef);
    };
    request.send(file);
  });
