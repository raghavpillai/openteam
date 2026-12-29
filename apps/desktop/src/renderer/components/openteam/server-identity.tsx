import { Server } from "lucide-react";

/**
 * "connecting" and "unreachable" cover startup: before the first load from the server has
 * finished, and after it failed (the screen then offers a retry).
 */
export type ServerConnection = "connecting" | "connected" | "reconnecting" | "unreachable";

export const SERVER_LABEL = "Your server";

const CONNECTION_LABEL: Record<ServerConnection, string> = {
  connecting: "Connecting…",
  connected: "Connected",
  reconnecting: "Reconnecting…",
  unreachable: "Can't connect",
};

export const serverConnectionLabel = (connection: ServerConnection): string =>
  CONNECTION_LABEL[connection];

/**
 * The sidebar footer shows the server rather than the person: an OpenTeam server has one
 * account, so the name never changed, while the connection does. The address stays out of
 * the sidebar; Settings keeps it hidden until revealed.
 */
export function ServerIdentity({
  connection,
  showLabel = true,
}: {
  connection: ServerConnection;
  showLabel?: boolean;
}) {
  return (
    <>
      <span className="sidebar-account-avatar" data-sidebar-account-avatar="" aria-hidden="true">
        <Server className="size-[17px]" strokeWidth={1.7} />
        <span className="sidebar-server-status" data-status={connection} />
      </span>
      {showLabel ? (
        <span className="sidebar-account-name sidebar-server-label">
          <span>{SERVER_LABEL}</span>
          <span className="sidebar-server-detail">{serverConnectionLabel(connection)}</span>
        </span>
      ) : null}
    </>
  );
}
