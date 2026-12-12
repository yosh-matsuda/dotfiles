// Check the explanation before an ask_user call. See README.md, Question context.
import { parse, pendingMessage, runHook } from "./transcript.mjs";

const MIN_EXPLANATION_LETTERS = 40;
const MIN_MESSAGE_LETTERS = 80;
const TARGET_REFERENCE = /[!#]\d+|\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b|https?:\/\//;
const FENCED_CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[`~]*[ \t]*$/gm;
const DENY_MARK = "ask_user の前に説明が無かった。";

function letters(text) {
    const prose = (text ?? "").replace(FENCED_CODE, "")
        .replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, "$1").replace(/https?:\/\/\S+/g, "");
    return (prose.match(/\p{L}/gu) || []).length;
}

export function lacksExplanation(explanation, args) {
    const schema = parse(args?.requestedSchema) ?? {};
    const fields = Object.keys(schema.properties ?? {}).length;
    if (fields === 0
        || letters(explanation) >= MIN_EXPLANATION_LETTERS
        || letters(args?.message) >= MIN_MESSAGE_LETTERS) {
        return false;
    }
    return fields > 1 || !TARGET_REFERENCE.test(String(args?.message ?? ""));
}

await runHook(import.meta.url, async (input) => {
    const args = parse(input.toolArgs ?? input.tool_input);
    if (!lacksExplanation("", args)) {
        return;
    }
    const message = await pendingMessage(input, "ask_user", DENY_MARK);
    if (message && !message.denied && lacksExplanation(message.text, args)) {
        return {
            permissionDecision: "deny",
            permissionDecisionReason: DENY_MARK + "質問はまだ表示していない。フォームの項目を書き換えるだけでは説明にならない。"
                + "まず会話の本文に、何を決めるのか、選択肢の違い、推奨案とその理由を日本語で書く。"
                + "ユーザーはツール出力や要約を読んでいない。下書きや計画の承認には要点とパスも示す。"
                + "その本文に続けて、同じ応答で ask_user をもう一度呼ぶ。",
        };
    }
});
