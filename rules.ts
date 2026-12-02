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

export type RuleKind = "textlint" | "evaluation" | "condition" | "demonstrative" | "subject" | "subject-plain" | "required-opening" | "opening-order" | "answer-length" | "prose-phrase" | "affirmative-phrase" | "intent-phrase" | "numeric-basis" | "verification-sections" | "pseudo-code-label";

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
    { kind: "subject", label: "主語・主題の欠落候補（丁寧体）", usesWords: false },
    { kind: "subject-plain", label: "主語・主題の欠落候補（普通体）", usesWords: false },
    { kind: "required-opening", label: "文頭の必須項目（①文意・②論理過程）", usesWords: false },
    { kind: "opening-order", label: "文頭の項目順序・重複", usesWords: false },
    { kind: "answer-length", label: "回答の文字数（600～1000文字）", usesWords: false },
    { kind: "prose-phrase", label: "本文・見出し内の語句の一致", usesWords: true },
    { kind: "affirmative-phrase", label: "本文・見出し内の語句の一致（否定述語の候補を除外）", usesWords: true },
    { kind: "intent-phrase", label: "①文意内の語句の一致", usesWords: true },
    { kind: "numeric-basis", label: "数値・単位の根拠確認候補", usesWords: false },
    { kind: "verification-sections", label: "実装・デバッグの確認項目候補", usesWords: true },
    { kind: "pseudo-code-label", label: "コードの引用・疑似コード区別の確認候補", usesWords: false },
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
    const sentenceRules = activeCustom.filter(rule => ["evaluation", "condition", "demonstrative", "subject", "subject-plain"].includes(rule.kind));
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
                case "subject":
                case "subject-plain": {
                    // 「は」「が」は主題・主語の候補であり、構文解析による主語の確定ではない。
                    const hasSubjectMarker = tokens.some(token => token.pos === "助詞" &&
                        ((token.surface_form === "は" && token.pos_detail_1 === "係助詞") ||
                         (token.surface_form === "が" && token.pos_detail_1 === "格助詞")));
                    const politeStatement = /(?:ます|ました|ません|です|でした|ませんでした)[ \t]*。$/.test(sentence.trim());
                    const last = [...tokens].reverse().find(token => token.surface_form.trim() && token.pos !== "記号");
                    // 普通体は述語候補が末尾にある文だけを検出する。体言止めや丁寧体との重複を避ける。
                    const plainStatement = !politeStatement && /。$/.test(sentence.trim()) &&
                        last !== undefined && ["動詞", "形容詞", "助動詞"].includes(last.pos);
                    if (complete && !hasSubjectMarker && (rule.kind === "subject" ? politeStatement : !inQuote && plainStatement)) {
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

    const headings: { number: number; start: number; end: number }[] = [];
    // コロン付きの項目名と、項目名だけの独立行を許容する。
    const headingPattern = /^[ \t]*([①②③④])[ \t]*(文意|論理過程|確認済み事実|未確定事項)(?:[ \t]*[：:]|[ \t]*(?=\r?$))/gm;
    const headingNames = ["文意", "論理過程", "確認済み事実", "未確定事項"];
    for (const block of blocks) {
        for (const match of block.text.matchAll(headingPattern)) {
            const number = "①②③④".indexOf(match[1]) + 1;
            if (headingNames[number - 1] !== match[2]) continue;
            const start = block.start + match.index! + match[0].indexOf(match[1]);
            headings.push({ number, start, end: block.start + match.index! + match[0].length });
        }
    }
    const firstBlock = document.children?.find(node => node.range && text.slice(...node.range).trim());
    const firstVisible = blocks.find(block => /\S/.test(block.text));
    const firstOffset = firstVisible ? firstVisible.start + firstVisible.text.search(/\S/) : 0;
    const firstHeading = headings[0];
    const intentEnd = headings.find(heading => heading.start > (firstHeading?.start ?? -1))?.start ?? text.length;
    const body = blocks.map(block => block.text).join("\n");

    for (const rule of rules) {
        switch (rule.kind) {
            case "required-opening":
                if (!firstHeading || firstHeading.number !== 1 || firstHeading.start !== firstOffset ||
                    !firstBlock?.range || firstBlock.range[0] !== firstVisible?.start || headings[1]?.number !== 2) {
                    report(firstOffset, rule, "回答の文頭に① 文意と② 論理過程がこの順序で必要です（コロン付きの項目名、または独立した項目名の行）。", 2);
                }
                break;
            case "opening-order": {
                let previous = 0;
                const seen = new Set<number>();
                for (const heading of headings) {
                    if (seen.has(heading.number) || heading.number < previous) {
                        report(heading.start, rule, `文頭項目${"①②③④"[heading.number - 1]}の順序または重複を確認してください。`, 2);
                    }
                    seen.add(heading.number);
                    previous = heading.number;
                }
                break;
            }
            case "answer-length":
                if (visibleLength < 600 || visibleLength > 1000) {
                    report(firstOffset, rule, `回答の可視文字数は${visibleLength}文字です（目安：600～1000文字、空白・コードを除く）。必要情報を省略せず調整できるか確認してください。`);
                }
                break;
            case "prose-phrase":
            case "affirmative-phrase":
            case "intent-phrase":
                for (const block of blocks) {
                    if (rule.kind === "intent-phrase" && firstHeading?.number !== 1) break;
                    for (const phrase of rule.words) {
                        let index = block.text.indexOf(phrase);
                        while (index !== -1) {
                            const offset = block.start + index;
                            if ((rule.kind !== "intent-phrase" || (offset >= firstHeading!.end && offset < intentEnd)) &&
                                !(rule.kind === "affirmative-phrase" && tokenizer &&
                                    hasNegativePredicate(block.text.slice(index + phrase.length), tokenizer))) {
                                report(offset, rule, `「${phrase}」について確認してください。`, 1, phrase);
                            }
                            index = block.text.indexOf(phrase, index + phrase.length);
                        }
                    }
                }
                break;
            case "numeric-basis": {
                // 数値の出現を検出するだけで、出典や計算の妥当性は判定しない。
                const pattern = /[+−-]?[0-9０-９]+(?:[.,．，][0-9０-９]+)*[ \t]*(?:[%％℃°]|(?:[kMGTmunµμ]?)(?:Hz|bps|B|V|A|W|Ω|s|m|g|F|H)(?![a-zA-Z])|秒|分|時間|日間|文字|件|個|倍|円|ビット|バイト)/g;
                for (const block of paragraphs) {
                    for (const match of block.text.matchAll(pattern)) {
                        report(block.start + match.index!, rule, `「${match[0]}」の根拠・測定条件を確認してください。`, 1, match[0]);
                    }
                }
                break;
            }
            case "verification-sections": {
                if (!rule.words.some(word => body.includes(word))) break;
                const missing = ["確認済み事実", "未確認の仮説", "修正テーマ", "検証対象"].filter(label => !body.includes(label));
                if (missing.length) report(firstOffset, rule, `実装・デバッグ支援に該当する場合は、次の確認項目を整理してください：${missing.join("、")}。`);
                break;
            }
            case "pseudo-code-label":
                for (const offset of codeBlocks) {
                    // 直前の非空白行とその前の行にある表示を確認する。原文引用かどうかは判定しない。
                    const before = text.slice(0, offset).split(/\r\n|\n|\r/).filter(line => line.trim()).slice(-2).join("\n");
                    if (!/(?:疑似コード|擬似コード|原文|実コード|コードの引用)/.test(before)) {
                        report(offset, rule, "コードが原文の引用か、変更・省略した例かを確認してください。");
                    }
                }
                break;
        }
    }
    return messages;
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
