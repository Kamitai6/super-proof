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

export type RuleKind = "textlint" | "evaluation" | "condition" | "demonstrative" | "subject";

export interface RuleSetting {
    id: string;
    kind: RuleKind;
    enabled: boolean;
    severity: number; // 0: 検査器の既定値、1: 警告、2: エラー
    words: string[];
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

export const customKinds = [
    { kind: "evaluation", label: "基本形・表層形（形容詞・名詞・副詞）", usesWords: true },
    { kind: "condition", label: "語句の一致", usesWords: true },
    { kind: "demonstrative", label: "文頭の語句", usesWords: true },
    { kind: "subject", label: "主語・主題の欠落候補", usesWords: false },
] as const;

export function parseSettings(json: string): Settings {
    const value: Settings = JSON.parse(json);
    if (!value || value.rules?.["preset-ja-technical-writing"] !== true ||
        Object.keys(value.rules).length !== 1 || !Array.isArray(value.registeredRules) ||
        typeof value.prefix !== "string" || typeof value.suffix !== "string" || typeof value.defaultRequest !== "string" ||
        !value.registeredRules.every(rule => rule && typeof rule.id === "string" &&
            (rule.kind === "textlint" ? /^ja-technical-writing\/[a-z0-9-]+$/.test(rule.id) :
                rule.id.trim().length > 0 && rule.id === rule.id.trim() && !/[\u0000-\u001f\u007f]/.test(rule.id) &&
                customKinds.some(kind => kind.kind === rule.kind)) &&
            typeof rule.enabled === "boolean" && [0, 1, 2].includes(rule.severity) &&
            Array.isArray(rule.words) && rule.words.every(word => typeof word === "string" && word.trim().length > 0) &&
            typeof rule.message === "string" && typeof rule.request === "string") ||
        new Set(value.registeredRules.map(rule => rule.id)).size !== value.registeredRules.length) {
        throw new Error("rules.json の形式が不正です。");
    }
    return value;
}

export async function loadRuleCatalog(configPath: string) {
    const descriptor = await loadTextlintrc({ configFilePath: configPath });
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
    if (activeCustom.length > 0) messages.push(...analyzeJapanese(text, await getTokenizer(), activeCustom));
    const byId = new Map(active.map(rule => [rule.id, rule]));
    return messages.flatMap(item => {
        const rule = byId.get(item.ruleId);
        if (!rule) return [];
        return [{ ...item, severity: rule.severity || item.severity,
            message: expandWord(rule.message || item.message, item) }];
    });
}

function expandWord(template: string, item: LintMessage): string {
    return template.replaceAll("{word}", () => item.matchedText ?? "{word}");
}

interface MarkdownNode {
    type: string;
    range?: readonly [number, number];
    children?: readonly MarkdownNode[];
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

    function inspectSentence(sentence: string, offset: number, complete: boolean): void {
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
                            ["形容詞", "名詞", "副詞"].includes(token.pos)) {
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
                    const hasSubjectMarker = tokens.some(token => token.pos === "助詞" &&
                        ((token.surface_form === "は" && token.pos_detail_1 === "係助詞") ||
                         (token.surface_form === "が" && token.pos_detail_1 === "格助詞")));
                    const politeStatement = /(?:ます|ました|ません|です|でした|ませんでした)[ \t]*。$/.test(sentence.trim());
                    if (complete && politeStatement && !hasSubjectMarker) {
                        report(offset + sentence.search(/\S/), rule);
                    }
                    break;
                }
            }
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
