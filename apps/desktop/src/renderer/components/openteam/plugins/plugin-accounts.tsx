import { ButtonPrimitive } from "../../ui/button-primitive";
import { PluginSelect } from "./plugin-select";
import type { PluginConnectionView } from "@openteam/contracts";
import { Check, SquarePen, Plus, Settings2 } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { AnimatedCollapse } from "../../ui/animated-collapse";
import { cn } from "../../../lib/cn";
import { pluginAuthorization } from "@openteam/product-core/plugin-authorization";
import { PluginAuthorization } from "./plugin-authorization";
import { useVisibleNow } from "../../../hooks/use-visible-now";

const button =
  "inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1 rounded-full bg-[#77777717] px-3 text-[12px] outline-none transition-colors duration-120 ease-out hover:bg-[#7777772b] focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-default disabled:opacity-45";
const iconButton =
  "grid size-5 shrink-0 cursor-pointer place-items-center rounded text-foreground-tertiary outline-none transition-colors duration-120 ease-out hover:bg-foreground/[0.08] focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-default disabled:opacity-45";

export function PluginAccountRow({
  connection,
  busy,
  onRename,
  onConnect,
  onCheckAccount,
  onRemove,
  onCancelAuthentication,
  children,
}: {
  connection: PluginConnectionView;
  busy: boolean;
  onRename: (name: string) => Promise<boolean>;
  onConnect: (force?: boolean) => void;
  onCheckAccount: () => void;
  onRemove: () => void;
  onCancelAuthentication: () => void;
  children: React.ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const settingsId = useId();
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [alias, setAlias] = useState(connection.alias);
  useEffect(() => setAlias(connection.alias), [connection.alias]);
  const ready = connection.status === "ready";
  const account = connection.accountDetails;
  const accountCaption = account?.verifiedIdentity
    ? `Connected as ${account.verifiedIdentity}`
    : account?.verifiedDestination
      ? `Connected to ${account.verifiedDestination}`
      : account?.configuredTarget
        ? `Configured · ${account.configuredTarget}`
        : account?.method;
  const now = useVisibleNow(1_000, Boolean(connection.deviceLink));
  const qrCodeDataUrl = connection.deviceLink && connection.deviceLink.expiresAt > now
    ? connection.deviceLink.qrCodeDataUrl : null;
  const authorization = pluginAuthorization(connection);
  const status = connection.setupPhase === "provider_setup_required" ? "Setup needed" : connection.setupPhase === "authorization_pending" ? "Finish signing in" : connection.setupPhase === "ready_to_authorize" && connection.auth === "oauth" ? "Sign-in needed" : ready
    ? "Connected"
    : connection.status === "needs_auth"
      ? "Sign-in needed"
      : connection.status === "error"
        ? "Connection error"
        : "Not connected";
  const save = async () => {
    if (alias.trim().length < 2 || busy) return;
    if (await onRename(alias.trim())) setEditing(false);
  };
  return (
    <div className="border-t border-black/[0.065] first:border-t-0 dark:border-white/[0.07]">
      <div className="group/account flex min-h-[48px] items-center gap-2 px-3.5 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            {editing ? (
              <input
                autoFocus
                data-plugin-account-editor
                aria-label={`Rename ${connection.alias} account`}
                value={alias}
                onChange={(e) => setAlias(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") save();
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setAlias(connection.alias);
                    setEditing(false);
                  }
                }}
                className="min-w-0 max-w-full [field-sizing:content] border-0 bg-transparent p-0 text-[13px] leading-[18px] outline-none"
              />
            ) : (
              <span className="truncate text-[13px] font-medium">{connection.alias}</span>
            )}
            <ButtonPrimitive
              aria-label={`${editing ? "Save" : "Edit"} ${connection.alias} account`}
              aria-expanded={editing}
              disabled={busy || (editing && alias.trim().length < 2)}
              className={iconButton}
              onClick={() => {
                if (editing) save();
                else {
                  setConfirmingRemove(false);
                  setEditing(true);
                }
              }}
              type="button"
            >
              {editing ? <Check className="size-3" /> : <SquarePen className="size-3" />}
            </ButtonPrimitive>
            {!editing && (
              <ButtonPrimitive
                aria-label={`${connection.alias} account settings`}
                aria-expanded={expanded}
                aria-controls={settingsId}
                title="Account settings"
                className={cn(
                  iconButton,
                  "opacity-0 group-hover/account:opacity-100 focus-visible:opacity-100",
                  expanded && "opacity-100"
                )}
                onClick={() => setExpanded((value) => !value)}
                type="button"
              >
                <Settings2 className="size-3" />
              </ButtonPrimitive>
            )}
          </div>
          {!editing && accountCaption && (
            <div className="mt-0.5 truncate text-[12px] leading-4 text-foreground-secondary" title={accountCaption}>
              {accountCaption}
            </div>
          )}
        </div>
        {!editing && (
          <span
            role="status"
            title={
              connection.statusMessage ??
              (connection.status === "needs_auth" ? "Sign-in needed" : status)
            }
            className={cn(
              "text-[12px]",
              ready
                ? "text-emerald-600 dark:text-emerald-400"
                : connection.status === "needs_auth"
                  ? "text-amber-600 dark:text-amber-400"
                  : "text-foreground-secondary"
            )}
          >
            {status}
          </span>
        )}
        {!editing && ready && account?.canCheck && (
          <ButtonPrimitive
            aria-label={`Check ${connection.alias} account`}
            className={button}
            disabled={busy}
            loading={busy}
            onClick={onCheckAccount}
            type="button"
          >
            Check account
          </ButtonPrimitive>
        )}
        {!editing && !ready && !authorization && !connection.deviceLink && (
          <ButtonPrimitive
            className={button}
            type="button"
            disabled={busy}
            onClick={() => onConnect()}
            loading={busy}
          >
            {connection.configured ? (connection.auth === "oauth" ? "Sign in" : "Connect") : "Set up"}
          </ButtonPrimitive>
        )}
        {editing && (connection.alias !== "default" || connection.status !== "needs_auth") && (
          <ButtonPrimitive
            aria-label={`${confirmingRemove ? "Confirm removal of" : "Remove"} ${connection.alias} account`}
            className={cn(button, "text-red-600 dark:text-red-400")}
            disabled={busy}
            type="button"
            onClick={() => {
              if (confirmingRemove) {
                setEditing(false);
                onRemove();
              } else setConfirmingRemove(true);
            }}
          >
            {confirmingRemove ? "Confirm" : "Remove"}
          </ButtonPrimitive>
        )}
      </div>
      {connection.deviceLink ? (
        <div className="px-3.5 pb-4 space-y-3">
          <p className="text-[13px]">{connection.deviceLink.instructions}</p>
          {qrCodeDataUrl ? (
            <img
              src={qrCodeDataUrl}
              alt="Scan to link your account"
              width={320}
              height={320}
              className="max-w-full h-auto rounded-lg bg-white"
              style={{ imageRendering: "pixelated" }}
            />
          ) : null}
          <p className="text-[12px] text-foreground-secondary">
            {!qrCodeDataUrl ? (
              "Waiting for an updated code or phone approval. You can also get a new code."
            ) : (
              <>
                Code expires at {new Date(connection.deviceLink.expiresAt).toLocaleTimeString()}.
                Waiting for approval…
              </>
            )}
          </p>
          <ButtonPrimitive type="button" className={button} disabled={busy} onClick={() => onConnect()}>
            Get new code
          </ButtonPrimitive>
          <ButtonPrimitive type="button" className={button} disabled={busy} onClick={onCancelAuthentication}>
            Cancel linking
          </ButtonPrimitive>
        </div>
      ) : null}
      <PluginAuthorization connection={connection} busy={busy} onCancel={onCancelAuthentication} onRetry={onConnect} />
      {connection.statusMessage && !ready && !authorization ? (
        <p role="status" className="px-3.5 pb-3 text-[11px] text-foreground-secondary">
          {connection.statusMessage}
        </p>
      ) : null}
      <AnimatedCollapse open={expanded} id={settingsId}>
        <div className="px-3 pb-3">{children}</div>
      </AnimatedCollapse>
    </div>
  );
}

export function AddPluginAccount({
  connections,
  busy,
  onAdd,
}: {
  connections: PluginConnectionView[];
  busy: boolean;
  onAdd: (connection: PluginConnectionView, alias: string, onCreated: () => void) => void;
}) {
  const [open, setOpen] = useState(false);
  const formId = useId();
  const [alias, setAlias] = useState("");
  const [connector, setConnector] = useState(connections[0]?.connectorKey ?? "");
  const labelRef = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (open) labelRef.current?.focus({ preventScroll: true });
  }, [open]);
  const choices = [...new Map(connections.map((c) => [c.connectorKey, c])).values()];
  const closeForm = () => {
    setOpen(false);
    setAlias("");
  };
  return (
    <div className="border-t border-black/[0.065] [overflow-anchor:none] dark:border-white/[0.07]">
      <AnimatedCollapse open={open} id={formId}>
        <form
          data-plugin-account-editor
          className="flex flex-wrap items-center gap-2 p-3"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              closeForm();
            }
          }}
          onSubmit={(e) => {
            e.preventDefault();
            const connection = choices.find((c) => c.connectorKey === connector);
            const trimmedAlias = alias.trim();
            if (connection && !busy && trimmedAlias.length >= 2) onAdd(connection, trimmedAlias, closeForm);
          }}
        >
          {choices.length > 1 && (
            <PluginSelect
              label="Connector for new account"
              className="h-8 rounded-md bg-background px-2 text-[12px]"
              value={connector}
              onChange={setConnector}
              options={choices.map(c => ({ value: c.connectorKey, label: c.name }))}
            />
          )}
          <input
            ref={labelRef}
            aria-label="New account label"
            placeholder="Label this account, e.g. work or personal"
            className="h-8 min-w-0 flex-1 rounded-md border border-black/10 bg-background px-2 text-[12px] outline-none dark:border-white/10"
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
          />
          <ButtonPrimitive className={button} type="submit" disabled={busy || alias.trim().length < 2}>
            Add Account
          </ButtonPrimitive>
          <ButtonPrimitive
            className={button}
            type="button"
            onClick={closeForm}
          >
            Cancel
          </ButtonPrimitive>
        </form>
      </AnimatedCollapse>
      <AnimatedCollapse open={!open}>
        <ButtonPrimitive
          type="button"
          className="flex min-h-[42px] w-full cursor-pointer items-center gap-1.5 px-3.5 text-left text-[13px] text-foreground-secondary outline-none transition-colors duration-120 ease-out hover:bg-foreground/[0.08] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 disabled:cursor-default disabled:opacity-45"
          disabled={busy}
          aria-expanded={open}
          aria-controls={formId}
          onClick={() => setOpen(true)}
        >
          <Plus className="size-3.5" />
          Add Another Account
        </ButtonPrimitive>
      </AnimatedCollapse>
    </div>
  );
}
