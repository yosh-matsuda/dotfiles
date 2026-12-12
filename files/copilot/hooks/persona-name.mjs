// Check the opening of a progress message (tool) or a final reply (stop).
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { finalReply, pendingMessage, runHook } from "./transcript.mjs";

const SELF_NAMES = {
    zundamon: ["ずんだもん"],
    metan: ["四国めたん", "めたん"],
    tsumugi: ["春日部つむぎ", "つむぎ"],
    akane: ["琴葉茜", "茜"],
    aoi: ["琴葉葵", "葵"],
    kiritan: ["東北きりたん", "きりたん"],
    yukari: ["結月ゆかり", "ゆかり"],
    reimu: ["ゆっくり霊夢", "霊夢"],
    marisa: ["ゆっくり魔理沙", "魔理沙"],
    yousei: ["妖精さん", "ようせいさん"],
    sebastian: ["セバスチャン・ミカエリス", "セバスチャン"],
    secretary: ["秘書"],
    concierge: ["コンシェルジュ"],
};

export function openingName(text, names) {
    const head = text.replace(/^[\s>*_#-]+/, "");
    for (const name of names) {
        if (head.startsWith(name) && /^[*_]*(?:ちゃん|さん)?[*_]*\s*[、,，がは]/.test(head.slice(name.length))) {
            return name;
        }
    }
    return undefined;
}

export function personaNames(dirs) {
    for (const dir of (dirs ?? "").split(",")) {
        try {
            const names = SELF_NAMES[basename(realpathSync(dir.trim()))];
            if (names) {
                return names;
            }
        } catch {
            continue;
        }
    }
    return undefined;
}

await runHook(import.meta.url, async (input, mode) => {
    const names = personaNames(process.env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS);
    if (!names) {
        return;
    }
    const text = mode === "tool" ? (await pendingMessage(input, input.toolName ?? input.tool_name))?.text
        : mode === "stop" ? await finalReply(input) : undefined;
    const name = text && openingName(text, names);
    if (!name) {
        return;
    }
    if (mode === "tool") {
        return {
            permissionDecision: "deny",
            permissionDecisionReason: `直前のメッセージが「${name}」で始まり、persona の名前を呼びかけか主語にしていた。`
                + "ツールは実行していない。名前を使わずに、これからする動作から書くか一人称を主語にして"
                + "メッセージを書き直し、同じツールをもう一度呼ぶ。この後のメッセージも名前で始めない。",
        };
    }
    return {
        decision: "block",
        reason: `直前の最終回答が「${name}」で始まり、persona の名前を呼びかけか主語にしていた。`
            + "名前を使わずに、答えか一人称から始めて同じ内容でもう一度回答する。ツールは呼ばない。",
    };
});
