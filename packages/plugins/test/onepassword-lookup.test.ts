import { expect, test } from "bun:test";

test("the documented 1Password lookup propagates CLI errors through a successful filter", async () => {
  const skill = await Bun.file(
    new URL("../1password/skills/1password/SKILL.md", import.meta.url)
  ).text();
  const command = skill.match(/Logins for a site: `([^`]+)`/)![1]!.replace("<op>", "op");
  const child = Bun.spawn(
    [
      "bash",
      "-c",
      `
    op() { echo 'connection reset by peer' >&2; return 17; }
    jq() { cat >/dev/null; }
    ${command}
  `,
    ],
    { stdout: "pipe", stderr: "pipe" }
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(code).toBe(17);
  expect(stdout).toBe("");
  expect(stderr).toContain("connection reset by peer");
});

const skillText = () => Bun.file(new URL("../1password/skills/1password/SKILL.md", import.meta.url)).text();
const run = async (script: string) => {
  const child = Bun.spawn(["bash", "-c", script], { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
};

test("the documented card commands list saved cards and print a card's filled fields", async () => {
  const skill = await skillText();
  const list = skill.match(/Payment cards: `([^`]+)`/)![1]!.replaceAll("<op>", "op");
  const details = skill.match(/A card's details: `([^`]+)`/)![1]!.replaceAll("<op>", "op").replace("<item-id>", "card1").replace("<vault-id>", "vault1");
  const items = JSON.stringify([{ id: "card1", title: "Travel Visa", category: "CREDIT_CARD", vault: { id: "vault1", name: "Bots" } }]);
  const item = JSON.stringify({ id: "card1", title: "Travel Visa", category: "CREDIT_CARD", fields: [
    { id: "notesPlain", type: "STRING", purpose: "NOTES", label: "notesPlain" },
    { id: "cardholder", type: "STRING", label: "cardholder name", value: "Alex Example" },
    { id: "type", type: "CREDIT_CARD_TYPE", label: "type", value: "Visa" },
    { id: "ccnum", type: "CREDIT_CARD_NUMBER", label: "number", value: "4242424242424242" },
    { id: "cvv", type: "CONCEALED", label: "verification number", value: "123" },
    { id: "expiry", type: "MONTH_YEAR", label: "expiry date", value: "203012" },
    { id: "validFrom", type: "MONTH_YEAR", label: "valid from", value: "" },
  ] });
  const op = `op() { case "$*" in *"item list --categories Credit Card"*) printf '%s' '${items}';; *"item get card1 --vault vault1"*) printf '%s' '${item}';; *) echo "unexpected: $*" >&2; return 2;; esac; }`;
  expect((await run(`${op}\n${list}`)).stdout).toBe("card1\tvault1\tTravel Visa\n");
  const printed = await run(`${op}\n${details}`);
  expect(printed.code).toBe(0);
  expect(printed.stdout.trim().split("\n")).toEqual([
    "cardholder name\tAlex Example", "type\tVisa", "number\t4242424242424242", "verification number\t123", "expiry date\t203012",
  ]);
});

test("a failed card lookup is an error, not an empty vault", async () => {
  const skill = await skillText();
  for (const label of ["Payment cards", "A card's details"]) {
    const command = skill.match(new RegExp(`${label}: \`([^\`]+)\``))![1]!.replaceAll("<op>", "op").replace("<item-id>", "card1").replace("<vault-id>", "vault1");
    const result = await run(`op() { echo 'connection reset by peer' >&2; return 17; }\n${command}`);
    expect([label, result.code, result.stdout]).toEqual([label, 17, ""]);
  }
});
