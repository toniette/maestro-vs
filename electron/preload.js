const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("maestroDesktop", {
  isDesktop: true,
  platform: process.platform,
  pickExportFolder: () => ipcRenderer.invoke("maestro:pickExportFolder"),
  pickMultitrackFiles: () => ipcRenderer.invoke("maestro:pickMultitrackFiles"),
  pickMultitrackFolder: () => ipcRenderer.invoke("maestro:pickMultitrackFolder"),
  inspectMultitrackPaths: (paths) => ipcRenderer.invoke("maestro:inspectMultitrackPaths", paths),
  openFolder: (folderPath) => ipcRenderer.invoke("maestro:openFolder", folderPath),
  saveBackupZip: (defaultName) => ipcRenderer.invoke("maestro:saveBackupZip", defaultName),
  pickBackupZip: () => ipcRenderer.invoke("maestro:pickBackupZip"),
  getEngineUrl: () => ipcRenderer.invoke("maestro:getEngineUrl"),
  getLocalToken: () => ipcRenderer.invoke("maestro:getLocalToken"),
  openExternal: (url) => ipcRenderer.invoke("maestro:openExternal", url),
  onFlushState: (cb) => {
    const handler = () => cb();
    ipcRenderer.on("maestro:flushState", handler);
    return () => ipcRenderer.removeListener("maestro:flushState", handler);
  },
  notifyFlushStateDone: () => ipcRenderer.send("maestro:flushStateDone"),
});
