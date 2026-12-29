/** Product limits enforced by the server and advertised to clients at bootstrap. */
export const CLIENT_CAPABILITIES = {
  uploads: {
    maxAttachmentsPerMessage: 20,
    maxRegularBytes: 25 * 1024 * 1024,
    maxVideoBytes: 200 * 1024 * 1024,
  },
  /** Messages may carry `voiceNote`: the server transcribes it while accepting the message. */
  voiceNoteMessages: true,
  /** Attachments may be uploaded in resumable chunks (`/api/asset-uploads/{id}`). */
  resumableUploads: true,
} as const;

export interface ClientCapabilities {
  uploads: {
    maxAttachmentsPerMessage: number;
    maxRegularBytes: number;
    maxVideoBytes: number;
  };
  /** Absent on servers that predate voice notes sent with their message. */
  voiceNoteMessages?: boolean;
  /** Absent on servers that predate resumable uploads; clients then POST the whole file. */
  resumableUploads?: boolean;
}
