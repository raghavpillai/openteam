const { protocol } = require("electron");

module.exports = async ({ open, url }) => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2V0AAAAASUVORK5CYII=",
    "base64"
  );
  const win = open();
  let stageAvailable = true;
  protocol.handle("openteam-staged", (request) => {
    if (new URL(request.url).pathname !== "/saved" || !stageAvailable) {
      return new Response(null, { status: 404 });
    }
    stageAvailable = false;
    return new Response(png, {
      headers: { "content-type": "image/png", "cache-control": "no-store" },
    });
  });
  const result = new Promise((resolve) => {
    win.webContents.on("console-message", ({ message }) => {
      if (message.startsWith("FIXTURE_RESULT ")) resolve(JSON.parse(message.slice(15)));
    });
  });
  await win.loadURL(url);
  return result;
};
