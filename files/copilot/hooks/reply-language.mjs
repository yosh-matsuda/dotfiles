// Check the final reply (stop) or a question form (ask) for Japanese.
import { finalReply, parse, runHook } from "./transcript.mjs";
import { handoffCheck } from "./handoff.mjs";

const MIN_LETTERS = 20;
const MIN_KANA_RATIO = 0.15;
const KANA = /[\u3040-\u309f\u30a0-\u30ff]/;
const FENCED_CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[`~]*[ \t]*$/gm;
const MARKDOWN_QUOTE = /^[ \t]*>[ \t]?.*$/gm;
const ASK_USER_AS_TEXT = /^[ \t]*<ask_user>/m;

function countLetters(text) {
    const prose = text
        .replace(FENCED_CODE, "")
        .replace(MARKDOWN_QUOTE, "")
        .replace(/`[^`\n]*`/g, "")
        .replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, (link, label) => (KANA.test(label) ? label : ""))
        .replace(/https?:\/\/\S+/g, "");
    return {
        letters: (prose.match(/\p{L}/gu) || []).length,
        kana: (prose.match(/[\u3040-\u309f\u30a0-\u30ff]/g) || []).length,
    };
}

export function isJapanese(text) {
    const { letters, kana } = countLetters(text);
    return letters < MIN_LETTERS || kana / letters >= MIN_KANA_RATIO;
}

export function writesAskUserAsText(text) {
    return ASK_USER_AS_TEXT.test(text.replace(FENCED_CODE, ""));
}

// The labels of choices are mostly identifiers, so they fail only when they hold no kana at all.
function areJapaneseChoices(labels) {
    const { letters, kana } = countLetters(labels.join("\n"));
    return letters < MIN_LETTERS || kana > 0;
}

async function onStop(input) {
    const text = await finalReply(input);
    if (!text) {
        return;
    }
    if (writesAskUserAsText(text)) {
        return {
            decision: "block",
            reason: "直前の回答は ask_user の呼び出しを本文に書いて終わっていた。説明は繰り返さず、"
                + "同じ質問で ask_user ツールを呼ぶ。",
        };
    }
    if (!isJapanese(text)) {
        return {
            decision: "block",
            reason: "直前の最終回答は日本語ではなかった。同じ内容を日本語で書き直して、もう一度回答する。"
                + "ツールは呼ばない。",
        };
    }
    return handoffCheck(input, text);
}

function onAsk(input) {
    const args = parse(input.toolArgs ?? input.tool_input) ?? {};
    const parts = [args.message ?? ""];
    const labels = [];
    for (const property of Object.values(parse(args.requestedSchema)?.properties ?? {})) {
        parts.push(property.title ?? "", property.description ?? "");
        const choices = [
            ...(property.enumNames ?? property.enum ?? []),
            ...(property.oneOf ?? []).map((choice) => choice?.title),
            ...(property.items?.enum ?? []),
            ...(property.items?.anyOf ?? []).map((choice) => choice?.title),
        ];
        labels.push(...choices.filter((choice) => typeof choice === "string"));
    }
    if (isJapanese(parts.join("\n")) && areJapaneseChoices(labels)) {
        return;
    }
    return {
        permissionDecision: "deny",
        permissionDecisionReason: "ask_user の質問が日本語ではなかった。message と各項目の title、description、"
            + "選択肢のラベルを日本語で書き直して、もう一度 ask_user を呼ぶ。",
    };
}

await runHook(import.meta.url, (input, mode) =>
    mode === "stop" ? onStop(input) : mode === "ask" ? onAsk(input) : undefined);
