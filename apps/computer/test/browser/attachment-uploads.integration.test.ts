import { expect } from "bun:test";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { realBrowserTest, refIn, text, withConnectedSession } from "./real-browser";

const PAGE = `<title>Send photos</title>
  <input type="file" id="photos" multiple onchange="document.querySelector('#sent').textContent=[...this.files].map(f=>f.name+':'+f.size).join(',')">
  <button type="button" onclick="document.querySelector('#photos').click()">Add photos</button>
  <output id="sent"></output>`;

realBrowserTest("a chat attachment uploads to a page from the path the bot was given", () =>
  withConnectedSession(async ({ session, root, origin }) => {
    const workspace = join(root, "workspace"), data = join(root, "sand-data"), alias = join(root, "agent-data");
    const attachments = join(alias, "agents", "bot-a", "attachments");
    await chmod(root, 0o755); // files are read as the agent's user
    await mkdir(workspace);
    await mkdir(join(data, "agents", "bot-a", "attachments"), { recursive: true });
    await symlink(data, alias);
    const photo = join(attachments, "a".repeat(64) + ".jpeg"), second = join(attachments, "b".repeat(64) + ".png");
    await writeFile(photo, "first photo");
    await writeFile(second, "second");
    await writeFile(join(data, "settings.json"), "{}");
    const sent = async () => (await (session as any).ensurePage()).locator("#sent").innerText();
    const run = async (code: string) => JSON.parse(text(await session.execute("browser_run_code", { code })).split("\n")[0]!);
    await session.execute("browser_navigate", { url: origin });

    // Before: only workspace files.
    session.configureUploads(workspace, [join(root, "pi-agent")]);
    expect((await run(`async page => { await page.locator('#photos').setInputFiles(${JSON.stringify(photo)}); }`)).error.code).toBe("policy_denied");

    session.configureUploads(workspace, [join(root, "pi-agent")], [attachments]);
    // A script sets the files on the input.
    expect((await run(`async page => { await page.locator('#photos').setInputFiles([${JSON.stringify(photo)}, ${JSON.stringify(second)}]); return page.locator('#sent').innerText(); }`)).result)
      .toBe(`${"a".repeat(64)}.jpeg:11,${"b".repeat(64)}.png:6`);

    // The page's own button opens a file chooser, answered by browser_file_upload.
    const addPhotos = async () => session.execute("browser_click", { target: refIn(text(await session.execute("browser_snapshot", {})), "Add photos"), element: "Add photos" });
    const opened = text(await addPhotos());
    expect(opened).toContain("File chooser is pending");
    expect(text(await session.execute("browser_file_upload", { paths: [photo] }))).toContain("Uploaded 1 file(s)");
    expect(await sent()).toBe(`${"a".repeat(64)}.jpeg:11`);

    // A chooser left open is answered by the next script.
    await addPhotos();
    expect((await run(`async (page, { fileChooser }) => { await fileChooser.setFiles(${JSON.stringify(second)}); return page.locator('#sent').innerText(); }`)).result)
      .toBe(`${"b".repeat(64)}.png:6`);

    // The rest of agent data stays out of reach, by either tool.
    const refused = await run(`async page => { await page.locator('#photos').setInputFiles(${JSON.stringify(join(alias, "settings.json"))}); }`);
    expect(refused.error.code).toBe("policy_denied");
    await addPhotos();
    await expect(session.execute("browser_file_upload", { paths: [join(alias, "agents", "bot-a", "attachments", "..", "..", "..", "settings.json")] }))
      .rejects.toThrow("outside the allowed workspace root");
  }, PAGE), 60_000);
