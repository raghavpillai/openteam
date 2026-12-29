/** Manual sign-in stays in OpenTeam until the user has read the copy/paste steps. */
export function openAutomaticPluginSignIn(callbackMode: string | undefined, url: string) {
  if (callbackMode !== "manual") window.open(url, "_blank", "noopener,noreferrer");
}
