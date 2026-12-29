import { expect } from "bun:test";
import { realBrowserTest, withConnectedSession } from "./real-browser";

const PAGE = `<title>Sign in</title>
  <label>Email <input name="email"></label>
  <label>Password <input name="password" type="password"></label>
  <a href="/next?email=alice%40example.com">Continue</a>`;

const EMAIL = "alice@example.com", PASSWORD = "correct horse/battery+staple", CODE = "482913";

realBrowserTest("browser_run_code runs with protected values in the session and redacts them from what it returns", () =>
  withConnectedSession(async ({ session, origin }) => {
    const run = async (code: string) => {
      const result = await session.execute("browser_run_code", { code });
      return { result, text: (result.content[0] as { text: string }).text, payload: JSON.parse((result.content[0] as { text: string }).text) };
    };
    await session.execute("browser_navigate", { url: origin });
    expect((await run("async page => page.title()")).payload.result).toBe("Sign in");

    // What a user's form and a cookie import leave behind.
    session.registerPrivateValues([EMAIL, PASSWORD, CODE]);

    const read = await run(`async page => {
      await page.getByLabel('Email').fill(${JSON.stringify(EMAIL)});
      await page.getByLabel('Password').fill(${JSON.stringify(PASSWORD)});
      const email = await page.getByLabel('Email').inputValue(), password = await page.getByLabel('Password').inputValue();
      console.log('typed', email);
      return { title: await page.title(), email, password, link: await page.getByRole('link').getAttribute('href'),
        form: 'password=' + encodeURIComponent(password).replace(/%20/g, '+'), base64: Buffer.from(password).toString('base64'),
        code: Number(${JSON.stringify(CODE)}), total: 1482913, [email]: 'key',
        shot: new Blob([await page.screenshot()], { type: 'image/png' }) };
    }`);
    expect(read.payload.result).toEqual({ title: "Sign in", email: "[REDACTED]", password: "[REDACTED]", link: "/next?email=[REDACTED]",
      form: "password=[REDACTED]", base64: "[REDACTED]", code: "[REDACTED]", total: 1482913, "[REDACTED]": "key",
      shot: expect.stringContaining("<image shot") });
    expect(read.payload.stdio).toEqual([{ type: "log", text: "typed [REDACTED]" }]);
    expect(read.result.content.some((part) => part.type === "image")).toBe(true);
    const everything = JSON.stringify({ content: read.result.content.filter((part) => part.type === "text"), details: read.result.details });
    for (const secret of [EMAIL, PASSWORD, CODE, encodeURIComponent(EMAIL), Buffer.from(PASSWORD).toString("base64")])
      expect(everything.replaceAll("1482913", "")).not.toContain(secret);
    expect(read.result.details.result).toEqual(read.payload.result);

    const failed = await run(`async page => { throw new Error('could not submit ' + await page.getByLabel('Password').inputValue()); }`);
    expect(failed.payload.error).toEqual({ code: "job_failed", message: "could not submit [REDACTED]" });

    // The page still holds what was typed: the script acted on the real values.
    const page = await (session as any).ensurePage();
    expect(await page.getByLabel("Password").inputValue()).toBe(PASSWORD);
  }, PAGE), 60_000);
