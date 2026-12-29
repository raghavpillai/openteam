import tailscaleDark from "../../../assets/webhook-providers/tailscale-dark.svg?url";
import tailscaleLight from "../../../assets/webhook-providers/tailscale-light.svg?url";

export function TailscaleMark() {
  return (
    <>
      <img alt="" className="size-5 dark:hidden" src={tailscaleDark} />
      <img alt="" className="hidden size-5 dark:block" src={tailscaleLight} />
    </>
  );
}
