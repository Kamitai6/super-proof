import { app, BrowserWindow, ipcMain } from "electron";
import { join } from "node:path";
import { readFile, writeFile, rename } from "node:fs/promises";
import { createLinter, loadTextlintrc } from "textlint";
import { parse } from "@textlint/markdown-to-ast";
import { builder, type IpadicFeatures, type Tokenizer } from "kuromoji";

interface LintMessage {
    line: number;
    column: number;
    ruleId: string;
    message: string;
    severity: number;
    matchedText?: string;
}

interface DetectionWords {
    evaluation: string[];
    conditions: string[];
    demonstratives: string[];
}

interface MarkdownNode {
    type: string;
    range?: readonly [number, number];
    children?: readonly MarkdownNode[];
}

let tokenizerPromise: Promise<Tokenizer<IpadicFeatures>> | undefined;

function createWindow(): void {
    const window = new BrowserWindow({
        width: 1000,
        height: 700,
        title: "Super Chat",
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
    ipcMain.handle("load-settings", async () => {
        try {
            return await readFile(join(app.getPath("userData"), "settings.json"), "utf8");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
        }
    });
    ipcMain.handle("save-settings", async (_event, json: unknown) => {
        if (typeof json !== "string" || json.length > 1_000_000) {
            throw new Error("設定データが不正です。");
        }
        JSON.parse(json);
        const path = join(app.getPath("userData"), "settings.json");
        await writeFile(path + ".tmp", json, "utf8");
        await rename(path + ".tmp", path);
    });
    ipcMain.handle("analyze-answer", async (_event, text: unknown, words: DetectionWords) => {
        if (typeof text !== "string") {
            throw new Error("回答文は文字列である必要があります。");
        }

        if (!words || ![words.evaluation, words.conditions, words.demonstratives].every(
            list => Array.isArray(list) && list.every(word => typeof word === "string" && word.trim().length > 0))) {
            throw new Error("検査対象語が不正です。");
        }
        const descriptor = await loadTextlintrc({
            configFilePath: join(__dirname, "..", ".textlintrc.json"),
        });
        const linter = createLinter({ descriptor });
        const result = await linter.lintText(text, "answer.md");

        const messages: LintMessage[] = result.messages.map(({ line, column, ruleId, message, severity }) => ({
            line, column, ruleId, message, severity,
        }));
        const tokenizer = await getTokenizer();
        return messages.concat(analyzeJapanese(text, tokenizer, words));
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

function getTokenizer(): Promise<Tokenizer<IpadicFeatures>> {
    if (tokenizerPromise === undefined) {
        tokenizerPromise = new Promise<Tokenizer<IpadicFeatures>>((resolve, reject) => {
            builder({ dicPath: join(__dirname, "..", "node_modules", "kuromoji", "dict") })
                .build((error, tokenizer) => {
                    if (error) {
                        reject(error);
                    } else {
                        resolve(tokenizer);
                    }
                });
        }).catch((error: unknown) => {
            tokenizerPromise = undefined;
            throw error;
        });
    }
    return tokenizerPromise;
}

function analyzeJapanese(input: string, tokenizer: Pick<Tokenizer<IpadicFeatures>, "tokenize">, words: DetectionWords): LintMessage[] {
    // markdown-to-ast の range は先頭の BOM を除いた文字列に対応する。
    const text = input.startsWith("\uFEFF") ? input.slice(1) : input;
    const document = parse(text) as MarkdownNode;
    const messages: LintMessage[] = [];
    const evaluationWords = new Set(words.evaluation);
    const conditionPhrases = words.conditions;
    const demonstratives = new Set(words.demonstratives);

    function report(offset: number, ruleId: string, message: string, matchedText?: string): void {
        const lines = text.slice(0, offset).split(/\r\n|\n|\r/);
        messages.push({
            line: lines.length,
            column: lines[lines.length - 1].length + 1,
            ruleId: `super-chat/${ruleId}`,
            message,
            severity: 1,
            matchedText,
        });
    }

    function inspectSentence(sentence: string, offset: number, complete: boolean): void {
        if (!/[ぁ-んァ-ヶ一-龯]/.test(sentence)) {
            return;
        }
        // word_position ではなく表層形を順に探索し、UTF-16 の原文位置を得る。
        const tokens = tokenizer.tokenize(sentence);
        let cursor = 0;
        for (const token of tokens) {
            const index = sentence.indexOf(token.surface_form, cursor);
            if (index < 0 || token.surface_form.length === 0) {
                continue;
            }
            cursor = index + token.surface_form.length;
            if ((evaluationWords.has(token.basic_form) || evaluationWords.has(token.surface_form)) &&
                ["形容詞", "名詞", "副詞"].includes(token.pos)) {
                report(offset + index, "ambiguous-evaluation",
                    `「${token.surface_form}」の評価対象・評価基準が具体的に示されているか確認してください。`, token.surface_form);
            }
        }

        for (const phrase of conditionPhrases) {
            let index = sentence.indexOf(phrase);
            while (index !== -1) {
                report(offset + index, "unspecified-condition",
                    `「${phrase}」が示す具体的な条件が説明されているか確認してください。`, phrase);
                index = sentence.indexOf(phrase, index + phrase.length);
            }
        }

        const first = tokens.find(token => token.surface_form.trim().length > 0);
        if (first && demonstratives.has(first.surface_form)) {
            const index = sentence.indexOf(first.surface_form);
            if (index !== -1) {
                report(offset + index, "demonstrative-reference",
                    `「${first.surface_form}」が指す対象を読者が一意に特定できるか確認してください。`, first.surface_form);
            }
        }

        // 「は」「が」は主題・主語の候補であり、構文解析による主語の確定ではない。
        const hasSubjectMarker = tokens.some(token => token.pos === "助詞" &&
            ((token.surface_form === "は" && token.pos_detail_1 === "係助詞") ||
             (token.surface_form === "が" && token.pos_detail_1 === "格助詞")));
        const trimmed = sentence.trim();
        const politeStatement = /(?:ます|ました|ません|です|でした|ませんでした)[ \t]*。$/.test(trimmed);
        if (complete && politeStatement && !hasSubjectMarker) {
            report(offset + sentence.search(/\S/), "possible-missing-subject",
                "主語・主題を示す助詞「は」「が」を確認できません。誰が、または何が動作・状態の主体なのか明示されているか確認してください。");
        }
    }

    function inspectBlock(node: MarkdownNode): void {
        if (!node.range) {
            return;
        }
        const [start, end] = node.range;
        // Markdown 記号・インラインコード等を空白に置換し、原文の位置を維持する。
        const visible = text.slice(start, end).replace(/[^\r\n]/g, " ").split("");
        function collectText(child: MarkdownNode): void {
            if (child.type === "Str" && child.range) {
                const [from, to] = child.range;
                if (from >= start && to <= end) {
                    for (let i = from; i < to; i++) {
                        visible[i - start] = text[i];
                    }
                }
                return;
            }
            if (["Code", "CodeBlock", "Html", "HtmlBlock", "Image"].includes(child.type)) {
                return;
            }
            child.children?.forEach(collectText);
        }
        collectText(node);
        const content = visible.join("");
        const sentencePattern = /[^。！？]+[。！？]?/g;
        for (const match of content.matchAll(sentencePattern)) {
            inspectSentence(match[0], start + match.index!, node.type === "Paragraph");
        }
    }

    function visit(node: MarkdownNode): void {
        if (["Paragraph", "Header", "TableCell"].includes(node.type)) {
            inspectBlock(node);
            return;
        }
        if (["Code", "CodeBlock", "Html", "HtmlBlock", "Image"].includes(node.type)) {
            return;
        }
        node.children?.forEach(visit);
    }
    visit(document);
    return messages;
}
