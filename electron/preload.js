const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("maestroDesktop", {
  isDesktop: true,
  platform: process.platform,
  pickExportFolder: () => ipcRenderer.invoke("maestro:pickExportFolder"),
  pickMultitrackFiles: () => ipcRenderer.invoke("maestro:pickMultitrackFiles"),
  pickMultitrackFolder: () => ipcRenderer.invoke("maestro:pickMultitrackFolder"),
  inspectMultitrackPaths: (paths) => ipcRenderer.invoke("maestro:inspectMultitrackPaths", paths),
  openFolder: (folderPath) => ipcRenderer.invoke("maestro:openFolder", folderPath),
  getEngineUrl: () => ipcRenderer.invoke("maestro:getEngineUrl"),
});
