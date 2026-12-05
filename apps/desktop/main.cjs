const { app, BrowserWindow, net, protocol, shell } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const development = !app.isPackaged;
protocol.registerSchemesAsPrivileged([
  { scheme: "mailerhub", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

function createWindow() {
  const window = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 900,
    minHeight: 640,
    backgroundColor: "#f7f7f9",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (development) {
    void window.loadURL("http://127.0.0.1:5173");
  } else {
    void window.loadURL("mailerhub://app/index.html");
  }
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
}

app.whenReady().then(() => {
  if (!development) {
    const rendererDirectory = path.resolve(__dirname, "../web/dist");
    protocol.handle("mailerhub", (request) => {
      const requestedPath = path.resolve(
        rendererDirectory,
        `.${decodeURIComponent(new URL(request.url).pathname)}`,
      );
      if (!requestedPath.startsWith(`${rendererDirectory}${path.sep}`)) {
        return new Response("Not found", { status: 404 });
      }
      return net.fetch(pathToFileURL(requestedPath).toString());
    });
  }
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
