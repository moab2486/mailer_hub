const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld("mailerHub", Object.freeze({ platform: process.platform }));
