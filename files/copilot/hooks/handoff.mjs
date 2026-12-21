// Remind the agent about outstanding work after SQL and before a final reply.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, runHook, sessionLog, turnEvents } from "./transcript.mjs";
import { compactionReference, contextAdvice, mentionsContextCommand } from "./context-advice.mjs";

const DONE = /\bupdate\s+todos\s+set\b[^;]*?\bstatus\s*=\s*['"]done['"]/i;
const OPEN = /未\s*(?:送信|配備|反映|公開|提出|適用|デプロイ|push)|(?:送信|配備|反映|公開|提出|適用|デプロイ|push)(?:は|を)?(?:まだ)?していな|\bnot (?:yet )?(?:pushed|deployed|published|sent|submitted)\b/i;
const APPROVAL = /未承認|承認(?:待ち|が必要|を要)|\b(?:requires?|needs?|awaiting|pending) (?:user )?approval\b/i;
const HOLD = /保留|見送|対象外|不要|後回し|ここまで|今回は(?:行わ|し)ない|指示どおり|依頼どおり|離席|中断/;
const NEXT = /次(?:は|に|の一手|の作業|の手順|のステップ|の工程|の操作|[：:])|承認(?:待ち|後|が必要|を待|したら)|確認待ち|判断が必要|待ってい|再開|おすすめ|推奨|してほしい|してください/;

// Only follow dependencies from IDs explicitly completed by this call. Never execute logged SQL.
function dependentTodos(input, updates) {
    const path = sessionLog(input);
    if (!path) {
        return [];
    }
    const file = join(dirname(path), "session.db");
    if (!existsSync(file)) {
        return [];
    }
    const ids = new Set();
    for (const update of updates) {
        const where = update.match(/\bwhere\s+id\s*(?:=\s*['"][\w.-]+['"]|in\s*\([^)]+\))/i);
        for (const [, id] of (where?.[0] ?? "").matchAll(/['"]([\w.-]+)['"]/g)) {
            ids.add(id);
        }
    }
    if (!ids.size) {
        return [];
    }
    let db;
    try {
        const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
        db = new DatabaseSync(file, { readOnly: true });
        const dependents = db.prepare(`
            SELECT t.description FROM todo_deps d
            JOIN todos t ON t.id = d.todo_id
            JOIN todos done ON done.id = d.depends_on
            WHERE done.id = ? AND done.status = 'done' AND t.status != 'done'
        `);
        return [...ids].flatMap((id) => dependents.all(id));
    } catch (error) {
        console.error(`handoff.mjs: ${error.code ?? error.name}`);
        return [];
    } finally {
        db?.close();
    }
}

function followUp(input, query) {
    // A completion note may contain a semicolon inside a quoted value.
    const updates = query.match(/(?:'[^']*'|"[^"]*"|[^;'"])+/g)?.filter((s) => DONE.test(s)) ?? [];
    const related = dependentTodos(input, updates);
    const approval = [...updates, ...related.map((row) => row.description)]
        .some((s) => APPROVAL.test(s) && !HOLD.test(s));
    return {
        remaining: related.length > 0,
        approval,
        delivery: approval || updates.some((s) => OPEN.test(s) && !HOLD.test(s)),
    };
}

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
    const path = sessionLog(input);
    try {
        resumed = afterCompaction(path, input.toolCallId ?? input.tool_use_id);
    } catch (error) {
        if (!["ENOENT", "EACCES", "EPERM"].includes(error.code)) {
            throw error;
        }
    }
    const done = DONE.test(query);
    if (!resumed && !done) {
        return;
    }
    const state = done ? followUp(input, query) : undefined;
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
        additionalContext: (resumed ? "圧縮前後の依頼と実行結果を照合し、済んだ操作を繰り返さない。" + compactionReference(path) : "")
            + (state?.remaining ? "完了したTODOに依存する未完了の作業がある。" : "")
            + (state?.approval ? "承認待ちの記録がある。何を誰が承認し、その後誰が何をするか明示する。" : "")
            + "今回の完了条件を確認する。承認済みの工程は続け、判断が必要なら ask_user で確認する。"
            + "離席や保留を守る。関連する残作業は、次に誰が何をするかを報告する。"
            + "完了後も、今回の結果から具体的な改善を勧められるなら、最も有益な1件と理由を提案として添える。"
            + "提案を承認とみなさず、無理に作業を作らない。"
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
        const tools = data.toolRequests.filter((r) => r.name !== "task_complete" && r.name !== "decide_compaction");
        if (!tools.length) {
            continue;
        }
        const [tool] = tools;
        if (tools.length !== 1 || tool.name !== "sql" || !completed.has(tool.toolCallId)) {
            return;
        }
        const query = parse(tool.arguments)?.query ?? "";
        if (/^\s*select\b[^;]*;?\s*$/i.test(query)) {
            continue;
        }
        if (!DONE.test(query) || !followUp(input, query).delivery) {
            return;
        }
        return {
            decision: "block",
            reason: "完了の記録か関連TODOに未実施の操作がある。次の行動を伝え忘れていないか確認する。"
                + "直近の依頼と完了条件を確認する。残作業があれば次に誰が何をするか、保留ならその理由を伝える。"
                + "承認待ちなら何を誰が承認し、その後誰が何をするかを伝える。"
                + "承認を推測しない。この確認だけを根拠に外部操作を行わない。離席や中断の指示を守る。",
        };
    }
}

await runHook(import.meta.url, todoReminder);
