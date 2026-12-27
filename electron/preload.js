const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("maestroDesktop", {
  isDesktop: true,
  platform: process.platform,
  pickExportFolder: () => ipcRenderer.invoke("maestro:pickExportFolder"),
  openFolder: (folderPath) => ipcRenderer.invoke("maestro:openFolder", folderPath),
  getEngineUrl: () => ipcRenderer.invoke("maestro:getEngineUrl"),
});
