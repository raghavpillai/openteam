/** Host CLI status exposed by the desktop bridge; contains no credentials. */
export interface TailscaleStatus {
  enabled: boolean;
  publicUrl: string;
  backendUrl: string;
  httpsPort: string;
  hostname: string | null;
  route: "matching" | "missing" | "conflict" | "unavailable" | "disabled";
  ownership: "openteam" | "external" | "none";
  issue: string | null;
  verified: boolean;
  managedRoutes: number;
}
export interface DesktopTailscaleStatus {
  canManage: boolean;
  status: TailscaleStatus | null;
  message: string | null;
}

export const funnelPorts = ["443", "8443", "10000"] as const;
export const isWebhookHostname = (value: string): boolean =>
  value.length <= 253 &&
  value === value.trim() &&
  /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(value);
export type WebhookTunnelProvider = "funnel" | "cloudflare";

export interface WebhookTunnelStatus {
  enabled: boolean;
  publicUrl: string | null;
  verified: boolean;
  issue: string | null;
}
export interface WebhookIngressStatus {
  supported: boolean;
  funnel: WebhookTunnelStatus;
  cloudflare: WebhookTunnelStatus;
}
export type RemoteAccessRequest = {
  serverUrl: string;
  sshHost?: string;
  action: "status" | "enable" | "disable";
  httpsPort?: string;
} & (
  | { provider?: "serve" }
  | { provider: "funnel" }
  | { provider: "cloudflare"; hostname?: string; token?: string }
);
export interface DesktopWebhookIngressStatus {
  canManage: boolean;
  status: WebhookIngressStatus | null;
  message: string | null;
}

export interface DesktopRemoteAccessBridge {
  request(
    request: Extract<RemoteAccessRequest, { provider?: "serve" }>
  ): Promise<DesktopTailscaleStatus>;
  request(
    request: Extract<RemoteAccessRequest, { provider: WebhookTunnelProvider }>
  ): Promise<DesktopWebhookIngressStatus>;
}
