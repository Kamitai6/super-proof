import { join } from "node:path";
import { createLinter, loadTextlintrc } from "textlint";
import { parse } from "@textlint/markdown-to-ast";
import { builder, type IpadicFeatures, type Tokenizer } from "kuromoji";

export interface LintMessage {
    line: number;
    column: number;
    ruleId: string;
    message: string;
    severity: number;
    matchedText?: string;
}

export type RuleKind = "textlint" | "evaluation" | "condition" | "demonstrative" | "subject" | "required-opening" | "opening-order" | "answer-length" | "prose-phrase" | "affirmative-phrase" | "intent-phrase" | "numeric-basis" | "verification-sections" | "pseudo-code-label";

export interface RuleSetting {
    id: string;
    kind: RuleKind;
    enabled: boolean;
    severity: number; // 0: 検査器の既定値、1: 警告、2: エラー
    words: string[];
    parameters?: Record<string, string[] | string | number>;
    message: string; // 空欄の場合は検査器の元のメッセージを使用する。
    request: string;
}

export interface Settings {
    rules: { "preset-ja-technical-writing": true }; // textlint の提供元。実行するルールは registeredRules で指定する。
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

// 検査方式とその入力項目。既定値は旧設定の移行・新規ルール作成時にのみ使用する。
export const customKinds: { kind: RuleKind; label: string; usesWords: boolean; fields: ParameterField[] }[] = [
    { kind: "evaluation", label: "単語の一致（形態素解析）", usesWords: true, fields: [
        { key: "partsOfSpeech", label: "品詞（1行1項目）", type: "list", defaultValue: ["形容詞", "名詞", "副詞"] },
    ] },
    { kind: "condition", label: "文中の語句の一致", usesWords: true, fields: [
    ] },
    { kind: "demonstrative", label: "文頭の単語の一致", usesWords: true, fields: [
    ] },
    { kind: "subject", label: "助詞の存在確認", usesWords: false, fields: [
        { key: "particles", label: "存在を確認する助詞（1行1語）", type: "list", defaultValue: ["は", "が"] },
        { key: "style", label: "検査対象の文体", type: "select", defaultValue: "polite", options: [{"value": "all", "label": "すべて"}, {"value": "polite", "label": "丁寧体"}, {"value": "plain", "label": "普通体"}] },
    ] },
    { kind: "required-opening", label: "文頭の必須項目の確認", usesWords: false, fields: [
        { key: "required", label: "必須項目（記述順に1行1項目）", type: "list", defaultValue: ["① 文意", "② 論理過程"] },
        { key: "optional", label: "その他の認識対象項目（1行1項目）", type: "list", defaultValue: ["③ 確認済み事実", "④ 未確定事項"] },
    ] },
    { kind: "opening-order", label: "項目の順序・重複確認", usesWords: false, fields: [
        { key: "headings", label: "項目一覧（記述順に1行1項目）", type: "list", defaultValue: ["① 文意", "② 論理過程", "③ 確認済み事実", "④ 未確定事項"] },
    ] },
    { kind: "answer-length", label: "文章の文字数", usesWords: false, fields: [
        { key: "min", label: "最小文字数", type: "number", defaultValue: 600 },
        { key: "max", label: "最大文字数", type: "number", defaultValue: 1000 },
    ] },
    { kind: "prose-phrase", label: "本文・見出し内の語句の一致", usesWords: true, fields: [
    ] },
    { kind: "affirmative-phrase", label: "語句の一致（否定述語を除外）", usesWords: true, fields: [
    ] },
    { kind: "intent-phrase", label: "指定項目内の語句の一致", usesWords: true, fields: [
        { key: "section", label: "検査対象項目", type: "text", defaultValue: "① 文意" },
        { key: "boundaries", label: "区切りとなる項目（1行1項目）", type: "list", defaultValue: ["② 論理過程", "③ 確認済み事実", "④ 未確定事項"] },
    ] },
    { kind: "numeric-basis", label: "数値・単位の検出", usesWords: false, fields: [
        { key: "units", label: "単位（1行1項目）", type: "list", defaultValue: ["%", "％", "℃", "°", "秒", "分", "時間", "日間", "文字", "件", "個", "倍", "円", "ビット", "バイト"] },
        { key: "baseUnits", label: "接頭辞を許容する単位（1行1項目）", type: "list", defaultValue: ["Hz", "bps", "B", "V", "A", "W", "Ω", "s", "m", "g", "F", "H"] },
        { key: "prefixes", label: "単位の接頭辞（1行1項目）", type: "list", defaultValue: ["k", "M", "G", "T", "m", "u", "n", "µ", "μ"] },
    ] },
    { kind: "verification-sections", label: "条件付き必須項目の確認", usesWords: true, fields: [
        { key: "required", label: "必須項目（1行1項目）", type: "list", defaultValue: ["確認済み事実", "未確認の仮説", "修正テーマ", "検証対象"] },
    ] },
    { kind: "pseudo-code-label", label: "コードブロック前の語句の確認", usesWords: false, fields: [
        { key: "labels", label: "必要な語句（いずれか1つ、1行1語）", type: "list", defaultValue: ["疑似コード", "擬似コード", "原文", "実コード", "コードの引用"] },
        { key: "lines", label: "直前の非空白行の検査数", type: "number", defaultValue: 2, minimum: 1 },
    ] },
];

export function parseSettings(json: string): Settings {
    const value: Settings = JSON.parse(json);
    if (value && Array.isArray(value.registeredRules)) {
        for (const rule of value.registeredRules) {
            if (!rule || typeof rule !== "object") continue;
            // 旧版の普通体専用方式を、文体を指定する方式に移行する。
            if ((rule.kind as string) === "subject-plain") {
                rule.kind = "subject";
                rule.parameters = { particles: ["は", "が"], style: "plain" };
            }
            const kind = customKinds.find(item => item.kind === rule.kind);
            if (kind && rule.parameters === undefined) {
                rule.parameters = Object.fromEntries(kind.fields.map(field => [field.key, Array.isArray(field.defaultValue) ? [...field.defaultValue] : field.defaultValue]));
            }
        }
    }
    if (!value || value.rules?.["preset-ja-technical-writing"] !== true ||
        Object.keys(value.rules).length !== 1 || !Array.isArray(value.registeredRules) ||
        typeof value.prefix !== "string" || typeof value.suffix !== "string" || typeof value.defaultRequest !== "string" ||
        !value.registeredRules.every(rule => rule && typeof rule.id === "string" &&
            (rule.kind === "textlint" ? /^ja-technical-writing\/[a-z0-9-]+$/.test(rule.id) :
                rule.id.trim().length > 0 && rule.id === rule.id.trim() && !/[\u0000-\u001f\u007f]/.test(rule.id) &&
                customKinds.some(kind => kind.kind === rule.kind)) &&
            typeof rule.enabled === "boolean" && [0, 1, 2].includes(rule.severity) &&
            Array.isArray(rule.words) && rule.words.every(word => typeof word === "string" && word.trim().length > 0) &&
            typeof rule.message === "string" && typeof rule.request === "string" && validParameters(rule)) ||
        new Set(value.registeredRules.map(rule => rule.id)).size !== value.registeredRules.length) {
        throw new Error("rules.json の形式が不正です。");
    }
    return value;
}

function validParameters(rule: RuleSetting): boolean {
    if (rule.kind === "textlint") return rule.parameters === undefined;
    const kind = customKinds.find(item => item.kind === rule.kind);
    const values = rule.parameters;
    if (!kind || !values || typeof values !== "object" || Array.isArray(values) ||
        Object.keys(values).length !== kind.fields.length) return false;
    for (const field of kind.fields) {
        const value = values[field.key];
        switch (field.type) {
            case "list":
                if (!Array.isArray(value) || !value.every(item => typeof item === "string" && item.trim().length > 0)) return false;
                break;
            case "number":
                if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (field.minimum ?? 0)) return false;
                break;
            case "select":
                if (!field.options?.some(option => option.value === value)) return false;
                break;
            case "text":
                if (typeof value !== "string" || !value.trim()) return false;
                break;
        }
    }
    if (rule.kind === "answer-length" && (values.min as number) > (values.max as number)) return false;
    if (rule.kind === "required-opening") {
        const required = values.required as string[];
        const labels = [...required, ...values.optional as string[]];
        if (!required.length || new Set(labels).size !== labels.length) return false;
    }
    if (rule.kind === "opening-order" && new Set(values.headings as string[]).size !== (values.headings as string[]).length) return false;
    return true;
}

function parameter<T extends string[] | string | number>(rule: RuleSetting, key: string): T {
    // parseSettings で型と必須項目を検証する。
    return rule.parameters![key] as T;
}

export async function loadRuleCatalog(configPath: string) {
    const descriptor = await loadTextlintrc({
        configFilePath: configPath,
        node_modulesDir: join(__dirname, "..", "node_modules"),
    });
    if (descriptor.rule.allDescriptors.length === 0) throw new Error("textlint のルールを読み込めませんでした。");
    return descriptor;
}

export function validateRegisteredRules(settings: Settings, descriptor: Awaited<ReturnType<typeof loadRuleCatalog>>): void {
    const available = new Set(descriptor.rule.allDescriptors.map(rule => rule.id));
    for (const rule of settings.registeredRules) {
        if (rule.kind === "textlint" && !available.has(rule.id)) {
            throw new Error(`利用できない textlint ルール：${rule.id}`);
        }
        if (rule.kind !== "textlint" && available.has(rule.id)) {
            throw new Error(`textlint と同じルール名は使用できません：${rule.id}`);
        }
    }
}

export async function analyzeAnswer(text: string, settings: Settings, descriptor: Awaited<ReturnType<typeof loadRuleCatalog>>): Promise<LintMessage[]> {
    const active = settings.registeredRules.filter(rule => rule.enabled);
    const activeTextlint = new Set(active.filter(rule => rule.kind === "textlint").map(rule => rule.id));
    const activeCustom = active.filter(rule => rule.kind !== "textlint");
    const messages: LintMessage[] = [];
    if (activeTextlint.size > 0) {
        // プリセットの既定オプションを維持し、登録済みかつ有効なルールだけを実行する。
        const selected = descriptor.rule.allDescriptors.filter(rule => activeTextlint.has(rule.id)).map(rule => {
            const kernelRule = rule.toKernel();
            return { ...kernelRule, options: kernelRule.options === false ? true : kernelRule.options };
        });
        const linter = createLinter({ descriptor: descriptor.shallowMerge({ rules: selected }) });
        const result = await linter.lintText(text, "answer.md");
        messages.push(...result.messages.map(({ line, column, ruleId, message, severity }) => ({ line, column, ruleId, message, severity })));
    }
    const sentenceRules = activeCustom.filter(rule => ["evaluation", "condition", "demonstrative", "subject"].includes(rule.kind));
    const documentRules = activeCustom.filter(rule => !sentenceRules.includes(rule));
    if (sentenceRules.length > 0) messages.push(...analyzeJapanese(text, await getTokenizer(), sentenceRules));
    if (documentRules.length > 0) {
        const tokenizer = documentRules.some(rule => rule.kind === "affirmative-phrase") ? await getTokenizer() : undefined;
        messages.push(...analyzeDocument(text, documentRules, tokenizer));
    }
    const byId = new Map(active.map(rule => [rule.id, rule]));
    return messages.flatMap(item => {
        const rule = byId.get(item.ruleId);
        if (!rule) return [];
        return [{ ...item, severity: rule.severity || item.severity,
            message: expandTemplate(rule.message || item.message, item, rule) }];
    });
}

function expandTemplate(template: string, item: LintMessage, rule?: RuleSetting): string {
    return template.replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, (placeholder, key: string) => {
        if (key === "word") return item.matchedText ?? placeholder;
        if (!rule?.parameters || !Object.hasOwn(rule.parameters, key)) return placeholder;
        const value = rule.parameters[key];
        return Array.isArray(value) ? value.join("、") : String(value);
    });
}

interface MarkdownNode {
    type: string;
    range?: readonly [number, number];
    children?: readonly MarkdownNode[];
    value?: string;
}

let tokenizerPromise: Promise<Tokenizer<IpadicFeatures>> | undefined;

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

function analyzeJapanese(input: string, tokenizer: Pick<Tokenizer<IpadicFeatures>, "tokenize">, rules: readonly RuleSetting[]): LintMessage[] {
    // markdown-to-ast の range は先頭の BOM を除いた文字列に対応する。
    const text = input.startsWith("\uFEFF") ? input.slice(1) : input;
    const document = parse(text) as MarkdownNode;
    const messages: LintMessage[] = [];


    function report(offset: number, rule: RuleSetting, matchedText?: string): void {
        const lines = text.slice(0, offset).split(/\r\n|\n|\r/);
        messages.push({
            line: lines.length,
            column: lines[lines.length - 1].length + 1,
            ruleId: rule.id,
            message: rule.message || (matchedText ? `「${matchedText}」が検査条件に該当しました。` : "検査条件に該当しました。"),
            severity: 1,
            matchedText,
        });
    }

    function inspectSentence(sentence: string, offset: number, complete: boolean, inQuote: boolean): void {
        if (!/[ぁ-んァ-ヶ一-龯]/.test(sentence)) return;
        const tokens = tokenizer.tokenize(sentence);
        for (const rule of rules) {
            const words = new Set(rule.words);
            switch (rule.kind) {
                case "evaluation": {
                    // word_position ではなく表層形を順に探索し、UTF-16 の原文位置を得る。
                    let cursor = 0;
                    for (const token of tokens) {
                        const index = sentence.indexOf(token.surface_form, cursor);
                        if (index < 0 || token.surface_form.length === 0) continue;
                        cursor = index + token.surface_form.length;
                        if ((words.has(token.basic_form) || words.has(token.surface_form)) &&
                            parameter<string[]>(rule, "partsOfSpeech").includes(token.pos)) {
                            report(offset + index, rule, token.surface_form);
                        }
                    }
                    break;
                }
                case "condition":
                    for (const phrase of rule.words) {
                        let index = sentence.indexOf(phrase);
                        while (index !== -1) {
                            report(offset + index, rule, phrase);
                            index = sentence.indexOf(phrase, index + phrase.length);
                        }
                    }
                    break;
                case "demonstrative": {
                    const first = tokens.find(token => token.surface_form.trim().length > 0);
                    if (first && words.has(first.surface_form)) {
                        const index = sentence.indexOf(first.surface_form);
                        if (index !== -1) report(offset + index, rule, first.surface_form);
                    }
                    break;
                }
                case "subject": {
                    // 「は」「が」は主題・主語の候補であり、構文解析による主語の確定ではない。
                    const particles = parameter<string[]>(rule, "particles");
                    const style = parameter<string>(rule, "style");
                    const hasSubjectMarker = tokens.some(token => token.pos === "助詞" && particles.includes(token.surface_form) &&
                        (token.surface_form !== "は" || token.pos_detail_1 === "係助詞") &&
                        (token.surface_form !== "が" || token.pos_detail_1 === "格助詞"));
                    const politeStatement = /(?:ます|ました|ません|です|でした|ませんでした)[ \t]*。$/.test(sentence.trim());
                    const last = [...tokens].reverse().find(token => token.surface_form.trim() && token.pos !== "記号");
                    // 普通体は述語候補が末尾にある文だけを検出する。体言止めや丁寧体との重複を避ける。
                    const plainStatement = !politeStatement && /。$/.test(sentence.trim()) &&
                        last !== undefined && ["動詞", "形容詞", "助動詞"].includes(last.pos);
                    if (complete && !hasSubjectMarker && ((style !== "plain" && politeStatement) || (style !== "polite" && !inQuote && plainStatement))) {
                        report(offset + sentence.search(/\S/), rule);
                    }
                    break;
                }
            }
        }
    }

    function inspectBlock(node: MarkdownNode, inQuote: boolean): void {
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
            inspectSentence(match[0], start + match.index!, node.type === "Paragraph", inQuote);
        }
    }

    function visit(node: MarkdownNode, inQuote = false): void {
        if (["Paragraph", "Header", "TableCell"].includes(node.type)) {
            inspectBlock(node, inQuote);
            return;
        }
        if (["Code", "CodeBlock", "Html", "HtmlBlock", "Image"].includes(node.type)) {
            return;
        }
        node.children?.forEach(child => visit(child, inQuote || node.type === "BlockQuote"));
    }
    visit(document);
    return messages;
}


// 回答全体の形式と、文脈の確認が必要な表現を検査する。
function analyzeDocument(input: string, rules: readonly RuleSetting[], tokenizer?: Pick<Tokenizer<IpadicFeatures>, "tokenize">): LintMessage[] {
    const text = input.startsWith("\uFEFF") ? input.slice(1) : input;
    const document = parse(text) as MarkdownNode;
    const messages: LintMessage[] = [];
    const paragraphs: { text: string; start: number }[] = [];
    const blocks: { text: string; start: number }[] = [];
    const codeBlocks: number[] = [];
    let visibleLength = 0;
    const excluded = ["Code", "CodeBlock", "Html", "HtmlBlock", "Image"];

    function report(offset: number, rule: RuleSetting, message: string, severity = 1, matchedText?: string): void {
        const lines = text.slice(0, offset).split(/\r\n|\n|\r/);
        messages.push({ line: lines.length, column: lines[lines.length - 1].length + 1,
            ruleId: rule.id, message, severity, matchedText });
    }

    function visibleBlock(node: MarkdownNode): { text: string; start: number } | undefined {
        if (!node.range) return undefined;
        const [start, end] = node.range;
        const visible = text.slice(start, end).replace(/[^\r\n]/g, " ").split("");
        function collect(child: MarkdownNode): void {
            if (excluded.includes(child.type)) return;
            if (child.type === "Str" && child.range) {
                const [from, to] = child.range;
                if (from >= start && to <= end) {
                    for (let i = from; i < to; i++) visible[i - start] = text[i];
                }
                return;
            }
            child.children?.forEach(collect);
        }
        collect(node);
        return { text: visible.join(""), start };
    }

    function visit(node: MarkdownNode, inQuote = false, inListOrTable = false): void {
        if (node.type === "CodeBlock") {
            if (!inQuote && node.range) codeBlocks.push(node.range[0]);
            return;
        }
        if (excluded.includes(node.type)) return;
        if (node.type === "Str" && node.range) {
            const value = node.value ?? text.slice(...node.range);
            visibleLength += [...value.replace(/\s/gu, "")].length;
            return;
        }
        if (!inQuote && !inListOrTable && ["Paragraph", "Header"].includes(node.type)) {
            const block = visibleBlock(node);
            if (block) {
                blocks.push(block);
                if (node.type === "Paragraph") paragraphs.push(block);
            }
        }
        node.children?.forEach(child => visit(child, inQuote || node.type === "BlockQuote",
            inListOrTable || ["List", "ListItem", "Table", "TableRow", "TableCell"].includes(node.type)));
    }
    visit(document);

    // 項目名を設定から受け取り、コロン付きの項目名と独立行を認識する。
    function findHeadings(labels: readonly string[]): { label: string; start: number; end: number }[] {
        const headings: { label: string; start: number; end: number }[] = [];
        for (const label of new Set(labels)) {
            const name = label.trim().split(/\s+/u).map(escapeRegex).join("[ \\t]*");
            const pattern = new RegExp(`^[ \\t]*(${name})(?:[ \\t]*[：:]|[ \\t]*(?=\\r?$))`, "gm");
            for (const block of blocks) {
                for (const match of block.text.matchAll(pattern)) {
                    const start = block.start + match.index! + match[0].indexOf(match[1]);
                    headings.push({ label, start, end: block.start + match.index! + match[0].length });
                }
            }
        }
        return headings.sort((a, b) => a.start - b.start || b.end - a.end);
    }
    const firstBlock = document.children?.find(node => node.range && text.slice(...node.range).trim());
    const firstVisible = blocks.find(block => /\S/.test(block.text));
    const firstOffset = firstVisible ? firstVisible.start + firstVisible.text.search(/\S/) : 0;
    const body = blocks.map(block => block.text).join("\n");

    for (const rule of rules) {
        switch (rule.kind) {
            case "required-opening": {
                const required = parameter<string[]>(rule, "required");
                const headings = findHeadings([...required, ...parameter<string[]>(rule, "optional")]);
                if (headings[0]?.start !== firstOffset || !firstBlock?.range || firstBlock.range[0] !== firstVisible?.start ||
                    !required.every((label, index) => headings[index]?.label === label)) {
                    report(firstOffset, rule, `回答の文頭に${required.join("と")}がこの順序で必要です（コロン付きの項目名、または独立した項目名の行）。`, 2);
                }
                break;
            }
            case "opening-order": {
                const labels = parameter<string[]>(rule, "headings");
                let previous = -1;
                const seen = new Set<string>();
                for (const heading of findHeadings(labels)) {
                    const index = labels.indexOf(heading.label);
                    if (seen.has(heading.label) || index < previous) {
                        report(heading.start, rule, `文頭項目${heading.label}の順序または重複を確認してください。`, 2);
                    }
                    seen.add(heading.label);
                    previous = index;
                }
                break;
            }
            case "answer-length": {
                const min = parameter<number>(rule, "min");
                const max = parameter<number>(rule, "max");
                if (visibleLength < min || visibleLength > max) {
                    report(firstOffset, rule, `回答の可視文字数は${visibleLength}文字です（目安：${min}～${max}文字、空白・コードを除く）。必要情報を省略せず調整できるか確認してください。`);
                }
                break;
            }
            case "prose-phrase":
            case "affirmative-phrase":
            case "intent-phrase": {
                const section = rule.kind === "intent-phrase" ? parameter<string>(rule, "section") : undefined;
                const headings = section === undefined ? [] : findHeadings([section, ...parameter<string[]>(rule, "boundaries")]);
                const target = headings.find(heading => heading.label === section);
                const end = target ? headings.find(heading => heading.start > target.start)?.start ?? text.length : 0;
                for (const block of blocks) {
                    if (section !== undefined && !target) break;
                    for (const phrase of rule.words) {
                        let index = block.text.indexOf(phrase);
                        while (index !== -1) {
                            const offset = block.start + index;
                            if ((section === undefined || (offset >= target!.end && offset < end)) &&
                                !(rule.kind === "affirmative-phrase" && tokenizer &&
                                    hasNegativePredicate(block.text.slice(index + phrase.length), tokenizer))) {
                                report(offset, rule, `「${phrase}」について確認してください。`, 1, phrase);
                            }
                            index = block.text.indexOf(phrase, index + phrase.length);
                        }
                    }
                }
                break;
            }
            case "numeric-basis": {
                // 数値の出現を検出するだけで、出典や計算の妥当性は判定しない。
                const units = parameter<string[]>(rule, "units");
                const base = parameter<string[]>(rule, "baseUnits");
                const prefixes = parameter<string[]>(rule, "prefixes");
                const alternatives: string[] = [];
                if (units.length) alternatives.push(units.map(escapeRegex).sort((a, b) => b.length - a.length).join("|"));
                if (base.length) alternatives.push(`${prefixes.length ? `(?:${prefixes.map(escapeRegex).join("|")})?` : ""}(?:${base.map(escapeRegex).join("|")})(?![a-zA-Z])`);
                if (!alternatives.length) break;
                const pattern = new RegExp(`[+−-]?[0-9０-９]+(?:[.,．，][0-9０-９]+)*[ \\t]*(?:${alternatives.join("|")})`, "g");
                for (const block of paragraphs) {
                    for (const match of block.text.matchAll(pattern)) {
                        report(block.start + match.index!, rule, `「${match[0]}」が数値・単位の検査条件に該当しました。`, 1, match[0]);
                    }
                }
                break;
            }
            case "verification-sections": {
                if (!rule.words.some(word => body.includes(word))) break;
                const missing = parameter<string[]>(rule, "required").filter(label => !body.includes(label));
                if (missing.length) report(firstOffset, rule, `検査条件に該当する場合は、次の項目を確認してください：${missing.join("、")}。`);
                break;
            }
            case "pseudo-code-label":
                for (const offset of codeBlocks) {
                    // 指定された数の直前の非空白行に、指定語句があるかを確認する。
                    const before = text.slice(0, offset).split(/\r\n|\n|\r/).filter(line => line.trim()).slice(-parameter<number>(rule, "lines")).join("\n");
                    if (!parameter<string[]>(rule, "labels").some(label => before.includes(label))) {
                        report(offset, rule, "コードブロック前に必要な語句があるか確認してください。");
                    }
                }
                break;
        }
    }
    return messages;
}

function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 語句の直後から同じ節の末尾までを調べる。意味・係り受けの確定ではなく、単純な否定述語の候補だけを除外する。
function hasNegativePredicate(afterPhrase: string, tokenizer: Pick<Tokenizer<IpadicFeatures>, "tokenize">): boolean {
    const clause = afterPhrase.split(/[、，,。！？!?；;：:\r\n]/u, 1)[0];
    const tokens = tokenizer.tokenize(clause).filter(token => token.surface_form.trim() && token.pos !== "記号");
    // 別の節の否定を、検査対象語に対応する否定と誤認しないようにする。
    const boundary = tokens.findIndex(token => token.pos === "助詞" && token.pos_detail_1 === "接続助詞" &&
        ["が", "けれど", "けれども", "けど", "から", "ので", "のに", "ものの"].includes(token.surface_form));
    const predicate = boundary === -1 ? tokens : tokens.slice(0, boundary);
    const negativeIndices = predicate.flatMap((token, index) =>
        token.pos === "助動詞" && ["ない", "ぬ", "ん", "ず"].includes(token.basic_form) ? [index] : []);
    // 二重否定、または否定の後に別の述語が続く場合は警告を維持する。
    if (negativeIndices.length !== 1) return false;
    const negativeIndex = negativeIndices[0];
    const ending = predicate.slice(negativeIndex).map(token => token.surface_form).join("");
    if (!/(?:ない(?:です)?|なかった(?:です)?|なく|ず|ぬ|ん(?:でした)?)$/u.test(ending)) return false;
    if (!predicate.slice(0, negativeIndex).some(token => ["動詞", "形容詞", "助動詞"].includes(token.pos))) return false;
    if (predicate.slice(negativeIndex + 1).some(token => token.pos !== "助動詞" || !["た", "です"].includes(token.basic_form))) return false;
    // 否定の前に別の主題・主語が現れる場合も判定を保留する。
    if (predicate.slice(0, negativeIndex).some(token => token.pos === "助詞" &&
        ((token.surface_form === "は" && token.pos_detail_1 === "係助詞") ||
         (token.surface_form === "が" && token.pos_detail_1 === "格助詞")))) return false;
    return true;
}
