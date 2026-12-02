import { app, BrowserWindow, ipcMain } from "electron";
import { join } from "node:path";
import { readFile, writeFile, rename, mkdir, copyFile } from "node:fs/promises";
import { constants } from "node:fs";
import { analyzeAnswer, customKinds, loadRuleCatalog, parseSettings, validateRegisteredRules } from "./rules.js";

function createWindow(): void {
    const window = new BrowserWindow({
        width: 1000,
        height: 700,
        title: "Super Proof",
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            preload: join(__dirname, "preload.js"),
        },
    });

    void window.loadFile(join(__dirname, "..", "index.html"));
}

void app.whenReady().then(() => {
    const bundledConfigPath = join(__dirname, "..", "rules.json");
    // 開発版は従来どおりプロジェクト内、配布版はユーザーデータ領域に保存する。
    const configPath = app.isPackaged ? join(app.getPath("userData"), "rules.json") : bundledConfigPath;
    let loaded: { settings: ReturnType<typeof parseSettings>; descriptor: Awaited<ReturnType<typeof loadRuleCatalog>> } | undefined;
    ipcMain.handle("load-settings", async () => {
        if (app.isPackaged) {
            await mkdir(app.getPath("userData"), { recursive: true });
            // 配布版の初回起動時のみ初期設定をコピーする。既存設定は上書きしない。
            try {
                await copyFile(bundledConfigPath, configPath, constants.COPYFILE_EXCL);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            }
        }
        const settings = parseSettings(await readFile(configPath, "utf8"));
        // textlint の提供元は同梱ファイルから読み込み、実行対象は保存済み設定で選択する。
        const descriptor = await loadRuleCatalog(bundledConfigPath);
        validateRegisteredRules(settings, descriptor);
        loaded = { settings, descriptor };
        return { settings, textlintIds: descriptor.rule.allDescriptors.map(rule => rule.id).sort(), customKinds };
    });
    ipcMain.handle("save-settings", async (_event, json: unknown) => {
        if (!loaded || typeof json !== "string" || json.length > 1_000_000) {
            throw new Error("設定データが不正です。");
        }
        const settings = parseSettings(json);
        validateRegisteredRules(settings, loaded.descriptor);
        await writeFile(configPath + ".tmp", JSON.stringify(settings, null, 4) + "\n", "utf8");
        await rename(configPath + ".tmp", configPath);
        loaded = { settings, descriptor: loaded.descriptor };
    });
    ipcMain.handle("analyze-answer", async (_event, text: unknown) => {
        if (typeof text !== "string" || !loaded) throw new Error("回答文または設定が不正です。");
        return analyzeAnswer(text, loaded.settings, loaded.descriptor);
    });

    createWindow();

    app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
});

app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
        app.quit();
    }
});

