interface LintMessage {
    line: number;
    column: number;
    ruleId: string;
    message: string;
    severity: number;
    matchedText?: string;
}

interface Window {
    superChat: {
        analyzeAnswer(text: string, words: DetectionWords): Promise<LintMessage[]>;
        loadSettings(): Promise<string | null>;
        saveSettings(json: string): Promise<void>;
    };
}

interface DetectionWords {
    evaluation: string[];
    conditions: string[];
    demonstratives: string[];
}

interface RuleSetting {
    id: string;
    enabled: boolean;
    severity: number; // 0: 検査器の既定値、1: 警告、2: エラー
    message: string; // 空欄の場合は検査器の元のメッセージを使用する。
    request: string;
}

interface Settings {
    rules: RuleSetting[];
    words: DetectionWords;
    prefix: string;
    suffix: string;
}

let settings = defaultSettings();
let settingsReady = false;

const answer = document.getElementById("answer");
const promptOutput = document.getElementById("prompt");
const resultsOutput = document.getElementById("results");
const copyResultsButton = document.getElementById("copy-results");
const pasteButton = document.getElementById("paste");
const analyzeButton = document.getElementById("analyze");
const copyButton = document.getElementById("copy");
const statusMessage = document.getElementById("status");

if (!(answer instanceof HTMLTextAreaElement) ||
    !(promptOutput instanceof HTMLTextAreaElement) ||
    !(resultsOutput instanceof HTMLTextAreaElement) ||
    !(copyResultsButton instanceof HTMLButtonElement) ||
    !(pasteButton instanceof HTMLButtonElement) ||
    !(copyButton instanceof HTMLButtonElement) ||
    !(analyzeButton instanceof HTMLButtonElement) ||
    statusMessage === null) {
    throw new Error("Required UI element not found");
}

pasteButton.addEventListener("click", async () => {
    try {
        answer.value = await navigator.clipboard.readText();
        answer.focus();
        clearAnalysis();
        statusMessage.textContent = "回答文を貼り付けました。";
    } catch {
        answer.focus();
        statusMessage.textContent = "クリップボードを読み取れませんでした。Ctrl+Vで貼り付けてください。";
    }
});

copyButton.addEventListener("click", async () => {
    try {
        await navigator.clipboard.writeText(promptOutput.value);
        statusMessage.textContent = "修正要求プロンプトをコピーしました。";
    } catch {
        promptOutput.focus();
        promptOutput.select();
        statusMessage.textContent = "クリップボードに書き込めませんでした。Ctrl+Cでコピーしてください。";
    }
});

copyResultsButton.addEventListener("click", async () => {
    try {
        await navigator.clipboard.writeText(resultsOutput.value);
        statusMessage.textContent = "検査結果をコピーしました。";
    } catch {
        resultsOutput.focus();
        resultsOutput.select();
        statusMessage.textContent = "クリップボードに書き込めませんでした。Ctrl+Cでコピーしてください。";
    }
});

answer.addEventListener("input", () => {
    clearAnalysis();
    statusMessage.textContent = "回答文を入力して解析してください。";
});

analyzeButton.addEventListener("click", async () => {
    if (!settingsReady) return;
    const text = answer.value;
    clearAnalysis();

    if (text.trim().length === 0) {
        statusMessage.textContent = "回答文を入力してください。";
        answer.focus();
        return;
    }

    analyzeButton.disabled = true;
    (document.getElementById("open-settings") as HTMLButtonElement).disabled = true;
    statusMessage.textContent = "解析中です。";

    try {
        const rawMessages = await window.superChat.analyzeAnswer(text, settings.words);
        for (const item of rawMessages) {
            if (!settings.rules.some(rule => rule.id === item.ruleId)) {
                settings.rules.push(defaultRule(item.ruleId));
            }
        }
        const messages = applyRuleSettings(rawMessages, settings);
        if (answer.value !== text) {
            statusMessage.textContent = "回答文が変更されました。再度解析してください。";
            return;
        }

        messages.sort((a, b) => a.line - b.line || a.column - b.column ||
            compareText(a.ruleId, b.ruleId) || compareText(a.message, b.message) ||
            a.severity - b.severity);

        resultsOutput.value = messages.length === 0
            ? "検査ルールに該当する問題は検出されませんでした。"
            : messages.map((item, index) =>
                `[${index + 1}] ${item.line}行 ${item.column}列 (${item.severity === 2 ? "エラー" : "警告"})\n` +
                `${item.message}\n` +
                `ルール: ${item.ruleId}`
            ).join("\n\n");
        promptOutput.value = generateCorrectionPrompt(messages);
        copyButton.disabled = messages.length === 0;
        copyResultsButton.disabled = false;
        statusMessage.textContent = `検出結果：${messages.length}件`;
    } catch (error) {
        statusMessage.textContent = `文章検査に失敗しました：${error instanceof Error ? error.message : String(error)}`;
    } finally {
        analyzeButton.disabled = false;
        (document.getElementById("open-settings") as HTMLButtonElement).disabled = false;
    }
});

function clearAnalysis(): void {
    if (!(promptOutput instanceof HTMLTextAreaElement) || !(copyButton instanceof HTMLButtonElement) ||
        !(resultsOutput instanceof HTMLTextAreaElement) || !(copyResultsButton instanceof HTMLButtonElement)) {
        throw new Error("Required UI element not found");
    }
    promptOutput.value = "";
    resultsOutput.value = "";
    copyButton.disabled = true;
    copyResultsButton.disabled = true;
}

function compareText(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

function generateCorrectionPrompt(messages: readonly LintMessage[]): string {
    if (messages.length === 0) {
        return "";
    }

    const requests = messages.map((item, index) => {
        const rule = settings.rules.find(rule => rule.id === item.ruleId);
        const request = expandWord(rule?.request ?? defaultRequest(item.ruleId), item);
        return `${index + 1}. ${item.line}行 ${item.column}列 (${item.severity === 2 ? "エラー" : "警告"})\n` +
            `検査内容：${item.message}\n` +
            `修正要求：${request}`;
    });

    return [
        settings.prefix,
        "",
        requests.join("\n\n"),
        "",
        settings.suffix,
    ].join("\n");
}


function defaultRequest(id: string): string {
    switch (id) {
        case "super-chat/ambiguous-evaluation":
            return "評価対象・評価基準を具体的に明示してください。定量的な情報が確認できる場合は、その情報も示してください。";
        case "super-chat/unspecified-condition":
            return "どのような条件が成立した場合に、その動作を行うのか具体的に明示してください。";
        case "super-chat/demonstrative-reference":
            return "指示語が指す対象を確認し、対象が不明確な場合は具体的な名称で記述してください。";
        case "super-chat/possible-missing-subject":
            return "誰が、または何が動作・状態の主体なのかを明示してください。";
        default:
            return "検査内容を確認し、該当箇所の表現を修正してください。";
    }
}

function defaultRule(id: string): RuleSetting {
    return { id, enabled: true, severity: 0, message: "", request: defaultRequest(id) };
}

function defaultSettings(): Settings {
    const custom = ["ambiguous-evaluation", "unspecified-condition", "demonstrative-reference", "possible-missing-subject"];
    const technical = ["sentence-length", "max-comma", "max-ten", "max-kanji-continuous-len",
        "arabic-kanji-numbers", "no-mix-dearu-desumasu", "ja-no-mixed-period", "no-double-negative-ja",
        "no-dropping-the-ra", "no-doubled-conjunctive-particle-ga", "no-doubled-conjunction", "no-doubled-joshi",
        "no-nfd", "no-invalid-control-character", "no-zero-width-spaces", "no-exclamation-question-mark",
        "no-hankaku-kana", "ja-no-weak-phrase", "ja-no-successive-word", "ja-no-abusage",
        "ja-no-redundant-expression", "ja-unnatural-alphabet", "no-unmatched-pair"];
    return {
        rules: [...custom.map(id => `super-chat/${id}`), ...technical.map(id => `ja-technical-writing/${id}`)].map(defaultRule),
        words: {
            evaluation: ["重い", "軽い", "粒度", "適切", "最適", "効率的", "十分"],
            conditions: ["必要に応じて", "状況に応じて", "場合によって"],
            demonstratives: ["これ", "それ", "あれ", "この", "その", "あの", "こう", "そう"],
        },
        prefix: ["直前の回答について、以下の検査結果を確認し、問題のある箇所を修正してください。",
            "警告は問題箇所の候補です。問題がない表現は変更しないでください。",
            "行・列は入力された回答文の位置を示します。"].join("\n"),
        suffix: ["元の回答の意味・技術的な事実・コードを維持してください。確認できない情報を推測で補わないでください。",
            "修正箇所だけではなく、修正後の回答全文を出力してください。"].join("\n"),
    };
}

function expandWord(template: string, item: LintMessage): string {
    return template.replaceAll("{word}", () => item.matchedText ?? "{word}");
}

function applyRuleSettings(messages: readonly LintMessage[], config: Settings): LintMessage[] {
    return messages.flatMap(item => {
        const rule = config.rules.find(rule => rule.id === item.ruleId);
        if (rule && !rule.enabled) return [];
        return [{ ...item, severity: rule?.severity || item.severity,
            message: rule?.message ? expandWord(rule.message, item) : item.message }];
    });
}

function parseSettings(json: string): Settings {
    const value: Settings = JSON.parse(json);
    if (!value || !Array.isArray(value.rules) || !value.words ||
        typeof value.prefix !== "string" || typeof value.suffix !== "string" ||
        ![value.words.evaluation, value.words.conditions, value.words.demonstratives].every(list =>
            Array.isArray(list) && list.every(word => typeof word === "string" && word.trim().length > 0)) ||
        !value.rules.every(rule => rule && typeof rule.id === "string" && rule.id.length > 0 &&
            typeof rule.enabled === "boolean" && [0, 1, 2].includes(rule.severity) &&
            typeof rule.message === "string" && typeof rule.request === "string") ||
        new Set(value.rules.map(rule => rule.id)).size !== value.rules.length) {
        throw new Error("設定ファイルの形式が不正です。");
    }
    const defaults = defaultSettings();
    for (const rule of defaults.rules) {
        if (!value.rules.some(saved => saved.id === rule.id)) value.rules.push(rule);
    }
    return value;
}

function setupSettingsUI(): void {
    const open = document.getElementById("open-settings") as HTMLButtonElement;
    const dialog = document.getElementById("settings-dialog") as HTMLDialogElement;
    const select = document.getElementById("rule-select") as HTMLSelectElement;
    const enabled = document.getElementById("rule-enabled") as HTMLInputElement;
    const severity = document.getElementById("rule-severity") as HTMLSelectElement;
    const message = document.getElementById("rule-message") as HTMLTextAreaElement;
    const request = document.getElementById("rule-request") as HTMLTextAreaElement;
    const words = document.getElementById("rule-words") as HTMLTextAreaElement;
    const wordsLabel = document.getElementById("rule-words-label") as HTMLLabelElement;
    const prefix = document.getElementById("prompt-prefix") as HTMLTextAreaElement;
    const suffix = document.getElementById("prompt-suffix") as HTMLTextAreaElement;
    const save = document.getElementById("save-settings") as HTMLButtonElement;
    const cancel = document.getElementById("cancel-settings") as HTMLButtonElement;
    const reset = document.getElementById("reset-settings") as HTMLButtonElement;
    const notice = document.getElementById("settings-status") as HTMLElement;
    let draft = defaultSettings();
    let current: RuleSetting | undefined;
    let saving = false;

    function wordKey(id: string): keyof DetectionWords | undefined {
        switch (id) {
            case "super-chat/ambiguous-evaluation": return "evaluation";
            case "super-chat/unspecified-condition": return "conditions";
            case "super-chat/demonstrative-reference": return "demonstratives";
            default: return undefined;
        }
    }
    function storeCurrent(): void {
        if (!current) return;
        current.enabled = enabled.checked;
        current.severity = Number(severity.value);
        current.message = message.value;
        current.request = request.value;
        const key = wordKey(current.id);
        if (key) draft.words[key] = [...new Set(words.value.split(/\r?\n/).map(word => word.trim()).filter(Boolean))];
    }
    function showRule(): void {
        current = draft.rules.find(rule => rule.id === select.value);
        if (!current) return;
        enabled.checked = current.enabled;
        severity.value = String(current.severity);
        message.value = current.message;
        request.value = current.request;
        const key = wordKey(current.id);
        words.hidden = wordsLabel.hidden = !key;
        words.value = key ? draft.words[key].join("\n") : "";
    }
    function renderDraft(): void {
        select.replaceChildren();
        for (const rule of draft.rules) {
            const option = document.createElement("option");
            option.value = option.textContent = rule.id;
            select.append(option);
        }
        prefix.value = draft.prefix;
        suffix.value = draft.suffix;
        showRule();
    }
    open.addEventListener("click", () => {
        draft = structuredClone(settings);
        renderDraft();
        notice.textContent = "";
        dialog.showModal();
    });
    select.addEventListener("change", () => { storeCurrent(); showRule(); });
    reset.addEventListener("click", () => {
        draft = defaultSettings();
        for (const rule of settings.rules) {
            if (!draft.rules.some(item => item.id === rule.id)) draft.rules.push(defaultRule(rule.id));
        }
        renderDraft();
        notice.textContent = "初期値に戻しました。保存すると反映されます。";
    });
    cancel.addEventListener("click", () => dialog.close());
    dialog.addEventListener("cancel", event => { if (saving) event.preventDefault(); });
    save.addEventListener("click", async () => {
        if (saving) return;
        storeCurrent();
        draft.prefix = prefix.value;
        draft.suffix = suffix.value;
        saving = true;
        const controls = [select, enabled, severity, message, request, words, prefix, suffix, save, cancel, reset];
        controls.forEach(control => control.disabled = true);
        try {
            const json = JSON.stringify(draft, null, 2);
            const validated = parseSettings(json);
            await window.superChat.saveSettings(json);
            settings = validated;
            clearAnalysis();
            document.getElementById("status")!.textContent = "設定を保存しました。再度解析してください。";
            dialog.close();
        } catch (error) {
            notice.textContent = `設定を保存できませんでした：${error instanceof Error ? error.message : String(error)}`;
        } finally {
            saving = false;
            controls.forEach(control => control.disabled = false);
        }
    });
    // 読み込みが完了するまでは、初期値で誤って検査を開始しない。
    const analyze = document.getElementById("analyze") as HTMLButtonElement;
    analyze.disabled = open.disabled = true;
    void window.superChat.loadSettings().then(json => {
        if (json !== null) settings = parseSettings(json);
    }).catch(error => {
        document.getElementById("status")!.textContent = `設定を読み込めませんでした。初期値を使用します：${error instanceof Error ? error.message : String(error)}`;
    }).finally(() => {
        settingsReady = true;
        analyze.disabled = open.disabled = false;
    });
}

function setupOutputTabs(): void {
    const promptTab = document.getElementById("prompt-tab");
    const resultsTab = document.getElementById("results-tab");
    const promptPanel = document.getElementById("prompt-panel");
    const resultsPanel = document.getElementById("results-panel");
    if (!(promptTab instanceof HTMLButtonElement) || !(resultsTab instanceof HTMLButtonElement) ||
        !(promptPanel instanceof HTMLElement) || !(resultsPanel instanceof HTMLElement)) {
        throw new Error("Required output tab element not found");
    }

    function selectTab(showPrompt: boolean): void {
        promptTab!.setAttribute("aria-selected", String(showPrompt));
        resultsTab!.setAttribute("aria-selected", String(!showPrompt));
        promptTab!.tabIndex = showPrompt ? 0 : -1;
        resultsTab!.tabIndex = showPrompt ? -1 : 0;
        promptPanel!.hidden = !showPrompt;
        resultsPanel!.hidden = showPrompt;
    }

    promptTab.addEventListener("click", () => selectTab(true));
    resultsTab.addEventListener("click", () => selectTab(false));
    for (const tab of [promptTab, resultsTab]) {
        tab.addEventListener("keydown", event => {
            let showPrompt: boolean;
            switch (event.key) {
                case "ArrowLeft":
                case "ArrowRight":
                    showPrompt = tab === resultsTab;
                    break;
                case "Home": showPrompt = true; break;
                case "End": showPrompt = false; break;
                default: return;
            }
            event.preventDefault();
            selectTab(showPrompt);
            (showPrompt ? promptTab : resultsTab).focus();
        });
    }
    selectTab(true);
}

setupOutputTabs();
setupSettingsUI();
