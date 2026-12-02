import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("superProof", {
    analyzeAnswer: (text: string) => ipcRenderer.invoke("analyze-answer", text),
    loadSettings: () => ipcRenderer.invoke("load-settings"),
    saveSettings: (json: string) => ipcRenderer.invoke("save-settings", json),
});
