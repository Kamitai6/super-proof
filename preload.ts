import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("superChat", {
    analyzeAnswer: (text: string, words: { evaluation: string[]; conditions: string[]; demonstratives: string[] }) =>
        ipcRenderer.invoke("analyze-answer", text, words),
    loadSettings: () => ipcRenderer.invoke("load-settings"),
    saveSettings: (json: string) => ipcRenderer.invoke("save-settings", json),
});
