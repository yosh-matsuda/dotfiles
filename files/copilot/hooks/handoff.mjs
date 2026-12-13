// Remind the agent about outstanding work after SQL and before a final reply.
import { parse, runHook, sessionLog, turnEvents } from "./transcript.mjs";
import { contextAdvice, mentionsContextCommand } from "./context-advice.mjs";

const DONE = /\bupdate\s+todos\s+set\b[^;]*?\bstatus\s*=\s*['"]done['"]/i;
const OPEN = /未(?:送信|配備|反映|公開|提出|デプロイ|push)|(?:送信|配備|反映|公開|提出|デプロイ|push)(?:は|を)?(?:まだ)?していな/i;
const HOLD = /保留|見送|対象外|不要|後回し|ここまで|今回は(?:行わ|し)ない|指示どおり|依頼どおり|離席|中断/;
const NEXT = /次(?:は|に|の一手|の作業|の手順|のステップ|の工程|の操作|[：:])|承認(?:待ち|後|が必要)|確認待ち|判断が必要|待ってい|再開|おすすめ|推奨/;

function afterCompaction(path, callId) {
    if (!path) {
        return false;
    }
    const completed = new Set();
    for (const { type, data } of turnEvents(path)) {
        if (type === "session.compaction_complete" && data.success) {
            return true;
        }
        if (type === "tool.execution_complete") {
            completed.add(data.toolCallId);
        }
        if (type === "assistant.message" && data.toolRequests?.some((r) => r.name === "sql"
            && (callId ? r.toolCallId !== callId : completed.has(r.toolCallId))
            && /\btodos\b/i.test(parse(r.arguments)?.query))) {
            return false;
        }
    }
    return false;
}

export function todoReminder(input) {
    const query = parse(input.toolArgs ?? input.tool_input)?.query;
    if (!query || !/\btodos\b/i.test(query)) {
        return;
    }
    let resumed = false;
    try {
        resumed = afterCompaction(sessionLog(input), input.toolCallId ?? input.tool_use_id);
    } catch (error) {
        if (!["ENOENT", "EACCES", "EPERM"].includes(error.code)) {
            throw error;
        }
    }
    if (!resumed && !DONE.test(query)) {
        return;
    }
    let advice;
    if (!resumed) {
        try {
            advice = contextAdvice(input);
        } catch (error) {
            if (error.code !== "ENOENT") {
                console.error(`context-advice.mjs: ${error.code ?? error.name}`);
            }
        }
    }
    return {
        additionalContext: (resumed ? "圧縮前後の依頼と実行結果を照合し、済んだ操作を繰り返さない。" : "")
            + "今回の完了条件を確認する。承認済みの工程は続け、判断が必要なら ask_user で確認する。"
            + "離席中や保留の指示がある場合はその指示を守る。残作業があれば、報告に次の操作と担当を含める。"
            + (advice ? "\n" + advice.additionalContext : ""),
    };
}

// Require two signals from this turn. A backlog or an undeployed change alone proves nothing.
export function handoffCheck(input, text) {
    const work = text.split(/[。！？\n]/).filter((s) => !mentionsContextCommand(s)).join("\n");
    if (HOLD.test(work) || NEXT.test(work)
        || !(OPEN.test(text) || /完了|終わった|実装済み|修正済み/.test(text))) {
        return;
    }
    const completed = new Set();
    for (const { type, data } of turnEvents(input.transcriptPath ?? input.transcript_path)) {
        if (type === "tool.execution_complete" && data.success
            && !/\b0 row\(s\) updated/.test(data.result?.content ?? "")) {
            completed.add(data.toolCallId);
        }
        if (type !== "assistant.message" || !data.toolRequests?.length) {
            continue;
        }
        const tools = data.toolRequests.filter((r) => r.name !== "task_complete");
        if (!tools.length) {
            continue;
        }
        const [tool] = tools;
        if (tools.length !== 1 || tool.name !== "sql" || !completed.has(tool.toolCallId)) {
            return;
        }
        const query = parse(tool.arguments)?.query ?? "";
        if (!query.split(";").some((s) => DONE.test(s) && OPEN.test(s) && !HOLD.test(s))) {
            return;
        }
        return {
            decision: "block",
            reason: "完了の記録に未実施の操作がある。次の行動を伝え忘れていないか確認する。"
                + "直近の依頼と完了条件を確認する。残作業があれば次に誰が何をするか、保留ならその理由を伝える。"
                + "承認を推測しない。この確認だけを根拠に外部操作を行わない。離席や中断の指示を守る。",
        };
    }
}

await runHook(import.meta.url, todoReminder);
