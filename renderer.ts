interface LintMessage {
    line: number;
    column: number;
    ruleId: string;
    message: string;
    severity: number;
    matchedText?: string;
}

type RuleKind = "textlint" | "evaluation" | "condition" | "demonstrative" | "subject" | "required-opening" | "opening-order" | "answer-length" | "prose-phrase" | "affirmative-phrase" | "intent-phrase" | "numeric-basis" | "verification-sections" | "pseudo-code-label";
interface RuleSetting {
    id: string;
    kind: RuleKind;
    enabled: boolean;
    severity: number; // 0: 検査器の既定値、1: 警告、2: エラー
    words: string[];
    parameters?: Record<string, string[] | string | number>;
    message: string; // 空欄の場合は検査器の元のメッセージを使用する。
    request: string;
}
interface Settings {
    rules: { "preset-ja-technical-writing": true };
    registeredRules: RuleSetting[];
    prefix: string;
    suffix: string;
    defaultRequest: string;
}
interface ParameterField {
    key: string;
    label: string;
    type: "list" | "number" | "select" | "text";
    defaultValue: string[] | string | number;
    options?: { value: string; label: string }[];
    minimum?: number;
}
interface CustomKind { kind: RuleKind; label: string; usesWords: boolean; fields: ParameterField[]; }
interface Window {
    superProof: {
        analyzeAnswer(text: string): Promise<LintMessage[]>;
        loadSettings(): Promise<{ settings: Settings; textlintIds: string[]; customKinds: CustomKind[] }>;
        saveSettings(json: string): Promise<void>;
    };
}
let settings: Settings;
let settingsReady = false;
let textlintIds: string[] = [];
let customKinds: CustomKind[] = [];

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
        const messages = await window.superProof.analyzeAnswer(text);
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
        const rule = settings.registeredRules.find(rule => rule.id === item.ruleId);
        const request = expandTemplate(rule?.request || settings.defaultRequest, item, rule);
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


function expandTemplate(template: string, item: LintMessage, rule?: RuleSetting): string {
    return template.replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, (placeholder, key: string) => {
        if (key === "word") return item.matchedText ?? placeholder;
        if (!rule?.parameters || !Object.hasOwn(rule.parameters, key)) return placeholder;
        const value = rule.parameters[key];
        return Array.isArray(value) ? value.join("、") : String(value);
    });
}

function setupSettingsUI(): void {
    const open = document.getElementById("open-settings") as HTMLButtonElement;
    const dialog = document.getElementById("settings-dialog") as HTMLDialogElement;
    const textlintList = document.getElementById("textlint-rule-list")!;
    const textlintFields = document.getElementById("textlint-edit-fields")!;
    const textlintName = document.getElementById("textlint-rule-name")!;
    const textlintSeverity = document.getElementById("textlint-rule-severity") as HTMLSelectElement;
    const textlintMessage = document.getElementById("textlint-rule-message") as HTMLTextAreaElement;
    const textlintRequest = document.getElementById("textlint-rule-request") as HTMLTextAreaElement;
    const customList = document.getElementById("custom-rule-list")!;
    const name = document.getElementById("rule-name") as HTMLInputElement;
    const kindSelect = document.getElementById("rule-kind") as HTMLSelectElement;
    const enabled = document.getElementById("rule-enabled") as HTMLInputElement;
    const severity = document.getElementById("rule-severity") as HTMLSelectElement;
    const message = document.getElementById("rule-message") as HTMLTextAreaElement;
    const request = document.getElementById("rule-request") as HTMLTextAreaElement;
    const words = document.getElementById("rule-words") as HTMLTextAreaElement;
    const wordsLabel = document.getElementById("rule-words-label") as HTMLLabelElement;
    const parameterFields = document.getElementById("rule-parameters")!;
    const parameterHint = document.getElementById("rule-parameter-hint")!;
    const prefix = document.getElementById("prompt-prefix") as HTMLTextAreaElement;
    const suffix = document.getElementById("prompt-suffix") as HTMLTextAreaElement;
    const save = document.getElementById("save-settings") as HTMLButtonElement;
    const cancel = document.getElementById("cancel-settings") as HTMLButtonElement;
    const reset = document.getElementById("reset-settings") as HTMLButtonElement;
    const notice = document.getElementById("settings-status")!;
    const add = document.getElementById("add-rule") as HTMLButtonElement;
    const remove = document.getElementById("delete-rule") as HTMLButtonElement;
    const editFields = document.getElementById("rule-edit-fields")!;
    const tabs = ["textlint", "custom", "common"].map(id => document.getElementById(`settings-${id}-tab`) as HTMLButtonElement);
    const panels = ["textlint", "custom", "common"].map(id => document.getElementById(`settings-${id}-panel`)!);
    let draft: Settings;
    let current: RuleSetting | undefined;
    let currentTextlint: string | undefined;
    let saving = false;

    function selectTab(index: number): void {
        tabs.forEach((tab, i) => {
            tab.setAttribute("aria-selected", String(i === index));
            tab.tabIndex = i === index ? 0 : -1;
            panels[i].hidden = i !== index;
        });
    }
    tabs.forEach((tab, index) => {
        tab.addEventListener("click", () => selectTab(index));
        tab.addEventListener("keydown", event => {
            let next: number;
            switch (event.key) {
                case "ArrowLeft": next = (index + tabs.length - 1) % tabs.length; break;
                case "ArrowRight": next = (index + 1) % tabs.length; break;
                case "Home": next = 0; break;
                case "End": next = tabs.length - 1; break;
                default: return;
            }
            event.preventDefault();
            selectTab(next);
            tabs[next].focus();
        });
    });

    function findTextlint(id: string): RuleSetting | undefined {
        return draft.registeredRules.find(rule => rule.kind === "textlint" && rule.id === id);
    }
    function ensureTextlint(id: string): RuleSetting {
        const existing = findTextlint(id);
        if (existing) return existing;
        // 未登録のルールは、ユーザーがチェックまたは編集した場合にだけ登録する。
        const rule: RuleSetting = { id, kind: "textlint", enabled: false, severity: 0, words: [], message: "", request: "" };
        draft.registeredRules.push(rule);
        return rule;
    }
    function showTextlint(): void {
        textlintFields.hidden = currentTextlint === undefined;
        if (currentTextlint === undefined) return;
        const rule = findTextlint(currentTextlint);
        textlintName.textContent = currentTextlint;
        textlintSeverity.value = String(rule?.severity ?? 0);
        textlintMessage.value = rule?.message ?? "";
        textlintRequest.value = rule?.request ?? "";
    }
    function renderTextlintRules(): void {
        const scroll = textlintList.scrollTop;
        textlintList.replaceChildren();
        for (const id of textlintIds) {
            const row = document.createElement("div");
            row.className = "rule-list-row";
            row.classList.toggle("selected", id === currentTextlint);
            const checkbox = document.createElement("input");
            checkbox.type = "checkbox";
            checkbox.checked = findTextlint(id)?.enabled ?? false;
            checkbox.setAttribute("aria-label", `${id} を有効にする`);
            checkbox.addEventListener("change", () => {
                ensureTextlint(id).enabled = checkbox.checked;
            });
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = id;
            button.setAttribute("aria-pressed", String(id === currentTextlint));
            button.addEventListener("click", () => {
                currentTextlint = id;
                renderTextlintRules();
                showTextlint();
                // 一覧の再描画後もキーボード操作の位置を維持する。
                (textlintList.querySelector('button[aria-pressed="true"]') as HTMLButtonElement | null)?.focus();
            });
            row.append(checkbox, button);
            textlintList.append(row);
        }
        textlintList.scrollTop = scroll;
    }
    textlintSeverity.addEventListener("change", () => {
        if (currentTextlint !== undefined) ensureTextlint(currentTextlint).severity = Number(textlintSeverity.value);
    });
    textlintMessage.addEventListener("input", () => {
        if (currentTextlint !== undefined) ensureTextlint(currentTextlint).message = textlintMessage.value;
    });
    textlintRequest.addEventListener("input", () => {
        if (currentTextlint !== undefined) ensureTextlint(currentTextlint).request = textlintRequest.value;
    });

    function defaultParameters(kind: CustomKind): Record<string, string[] | string | number> {
        return Object.fromEntries(kind.fields.map(field => [field.key, structuredClone(field.defaultValue)]));
    }
    function showParameters(): void {
        const kind = customKinds.find(kind => kind.kind === current?.kind);
        words.hidden = wordsLabel.hidden = !kind?.usesWords;
        wordsLabel.textContent = kind?.kind === "verification-sections" ? "発動条件となる語句（1行1語）" : "検査対象語句（1行1語）";
        parameterFields.replaceChildren();
        const placeholders = (kind?.fields ?? []).map(field => `{${field.key}}`);
        if ((kind?.usesWords && kind.kind !== "verification-sections") || kind?.kind === "numeric-basis") placeholders.unshift("{word}");
        parameterHint.hidden = placeholders.length === 0;
        parameterHint.textContent = "検査内容・修正要求で使用できる置換項目：" + placeholders.join("、");
        if (!current || !kind) return;
        const rule = current;
        const values = rule.parameters ??= defaultParameters(kind);
        for (const field of kind.fields) {
            const id = `rule-parameter-${field.key}`;
            const label = document.createElement("label");
            label.htmlFor = id;
            label.textContent = field.label;
            let control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
            if (field.type === "list") {
                control = document.createElement("textarea");
                control.spellcheck = false;
                control.value = (values[field.key] as string[]).join("\n");
            } else if (field.type === "select") {
                control = document.createElement("select");
                for (const item of field.options ?? []) {
                    const option = document.createElement("option");
                    option.value = item.value;
                    option.textContent = item.label;
                    control.append(option);
                }
                control.value = String(values[field.key]);
            } else {
                control = document.createElement("input");
                control.type = field.type;
                if (field.type === "number") {
                    control.min = String(field.minimum ?? 0);
                    control.step = "1";
                }
                control.spellcheck = false;
                control.value = String(values[field.key]);
            }
            control.id = id;
            control.addEventListener("input", () => {
                values[field.key] = field.type === "list"
                    ? [...new Set(control.value.split(/\r?\n/).map(word => word.trim()).filter(Boolean))]
                    : field.type === "number" ? (control as HTMLInputElement).valueAsNumber : control.value;
            });
            parameterFields.append(label, control);
        }
    }
    function showRule(): void {
        editFields.hidden = !current;
        remove.disabled = !current;
        if (!current) return;
        name.value = current.id;
        kindSelect.value = current.kind;
        enabled.checked = current.enabled;
        severity.value = String(current.severity);
        message.value = current.message;
        request.value = current.request;
        words.value = current.words.join("\n");
        showParameters();
    }
    function renderCustomRules(): void {
        const scroll = customList.scrollTop;
        customList.replaceChildren();
        for (const rule of draft.registeredRules.filter(rule => rule.kind !== "textlint")) {
            const row = document.createElement("div");
            row.className = "rule-list-row";
            row.classList.toggle("selected", rule === current);
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = rule.id || "（名前未入力）";
            button.setAttribute("aria-pressed", String(rule === current));
            button.addEventListener("click", () => {
                current = rule;
                renderCustomRules();
                showRule();
                (customList.querySelector('button[aria-pressed="true"]') as HTMLButtonElement | null)?.focus();
            });
            row.append(button);
            customList.append(row);
        }
        if (customList.childElementCount === 0) {
            const empty = document.createElement("p");
            empty.className = "empty-rule-list";
            empty.textContent = "独自ルールはありません。";
            customList.append(empty);
        }
        customList.scrollTop = scroll;
    }
    name.addEventListener("input", () => {
        if (!current) return;
        current.id = name.value;
        const button = customList.querySelector('button[aria-pressed="true"]');
        if (button) button.textContent = current.id || "（名前未入力）";
    });
    kindSelect.addEventListener("change", () => {
        if (!current) return;
        const kind = customKinds.find(item => item.kind === kindSelect.value);
        if (kind && current.kind !== kind.kind) {
            current.kind = kind.kind;
            current.parameters = defaultParameters(kind);
            notice.textContent = "検査方式を変更しました。新しい方式の検査条件を確認してください。";
        }
        showParameters();
    });
    enabled.addEventListener("change", () => { if (current) current.enabled = enabled.checked; });
    severity.addEventListener("change", () => { if (current) current.severity = Number(severity.value); });
    message.addEventListener("input", () => { if (current) current.message = message.value; });
    request.addEventListener("input", () => { if (current) current.request = request.value; });
    words.addEventListener("input", () => {
        if (current) current.words = [...new Set(words.value.split(/\r?\n/).map(word => word.trim()).filter(Boolean))];
    });
    prefix.addEventListener("input", () => { draft.prefix = prefix.value; });
    suffix.addEventListener("input", () => { draft.suffix = suffix.value; });

    function renderDraft(): void {
        current = draft.registeredRules.find(rule => rule.kind !== "textlint");
        currentTextlint = textlintIds[0];
        prefix.value = draft.prefix;
        suffix.value = draft.suffix;
        kindSelect.replaceChildren();
        for (const kind of customKinds) {
            const option = document.createElement("option");
            option.value = kind.kind;
            option.textContent = kind.label;
            kindSelect.append(option);
        }
        add.disabled = customKinds.length === 0;
        renderTextlintRules();
        showTextlint();
        renderCustomRules();
        showRule();
    }
    open.addEventListener("click", () => {
        draft = structuredClone(settings);
        renderDraft();
        selectTab(0);
        notice.textContent = "";
        dialog.showModal();
    });
    add.addEventListener("click", () => {
        if (!customKinds.length) return;
        let id = "新しいルール";
        let number = 2;
        while (draft.registeredRules.some(rule => rule.id === id) || textlintIds.includes(id)) id = `新しいルール ${number++}`;
        current = { id, kind: customKinds[0].kind, enabled: true, severity: 0, words: [], parameters: defaultParameters(customKinds[0]), message: "", request: "" };
        draft.registeredRules.push(current);
        renderCustomRules();
        showRule();
        name.focus();
        name.select();
        notice.textContent = "ルールを追加しました。保存すると反映されます。";
    });
    remove.addEventListener("click", () => {
        if (!current) return;
        const customRules = draft.registeredRules.filter(rule => rule.kind !== "textlint");
        const index = customRules.indexOf(current);
        draft.registeredRules.splice(draft.registeredRules.indexOf(current), 1);
        customRules.splice(index, 1);
        current = customRules[Math.min(index, customRules.length - 1)];
        renderCustomRules();
        showRule();
        notice.textContent = "ルールを削除しました。保存すると反映されます。";
    });
    reset.addEventListener("click", () => {
        draft = structuredClone(settings);
        renderDraft();
        notice.textContent = "保存済みの設定に戻しました。";
    });
    cancel.addEventListener("click", () => dialog.close());
    dialog.addEventListener("cancel", event => { if (saving) event.preventDefault(); });
    save.addEventListener("click", async () => {
        if (saving) return;
        // 名前は表示と識別に共用するため、空欄・重複・textlint の既存名との衝突を禁止する。
        const usedIds = new Set<string>(textlintIds);
        for (const rule of draft.registeredRules.filter(rule => rule.kind !== "textlint")) {
            if (!rule.id.trim() || rule.id !== rule.id.trim() || /[\u0000-\u001f\u007f]/.test(rule.id) || usedIds.has(rule.id)) {
                current = rule;
                selectTab(1);
                renderCustomRules();
                showRule();
                name.focus();
                notice.textContent = "空欄・前後の空白・制御文字・重複のないルール名を指定してください。";
                return;
            }
            usedIds.add(rule.id);
        }
        saving = true;
        const controls = Array.from(dialog.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement | HTMLSelectElement>("input, button, textarea, select"));
        const disabledBefore = controls.map(control => control.disabled);
        controls.forEach(control => control.disabled = true);
        try {
            await window.superProof.saveSettings(JSON.stringify(draft, null, 4));
            settings = structuredClone(draft);
            clearAnalysis();
            document.getElementById("status")!.textContent = "設定を保存しました。再度解析してください。";
            dialog.close();
        } catch (error) {
            notice.textContent = `設定を保存できませんでした：${error instanceof Error ? error.message : String(error)}`;
        } finally {
            saving = false;
            controls.forEach((control, index) => control.disabled = disabledBefore[index]);
        }
    });
    // 読み込みが完了するまでは、初期値で誤って検査を開始しない。
    const analyze = document.getElementById("analyze") as HTMLButtonElement;
    analyze.disabled = open.disabled = true;
    void window.superProof.loadSettings().then(result => {
        settings = result.settings;
        textlintIds = result.textlintIds;
        customKinds = result.customKinds;
        settingsReady = true;
        analyze.disabled = open.disabled = false;
    }).catch(error => {
        document.getElementById("status")!.textContent = `rules.json を読み込めませんでした：${error instanceof Error ? error.message : String(error)}`;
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
