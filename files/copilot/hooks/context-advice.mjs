import { mainEvents, runHook, sessionLog } from "./transcript.mjs";

const STANDARD = new Map([["gpt-6.3-astra", 272000], ["claude-opus-5.5", 200000]]);
const TYPES = /"(?:session\.(?:usage_record|compaction_start|compaction_complete|truncation|context_cleared|model_change|resume|start)|assistant\.message|tool\.execution_start|hook\.end)"/;
const WORK = new Set(["ask_user", "task", "read_agent", "apply_patch", "edit", "session_store_sql"]);
const PREFIX = "直近の標準枠での入力は ";
const SAMPLE = 16;

export function mentionsContextCommand(text) {
    return typeof text === "string" && /(?<![\w./-])\/(?:model|new)(?![\w./-])/.test(text);
}

function evidence(path, sessionId, afterTool) {
    let latest;
    let oldest;
    let calls = 0;
    const tools = new Set();
    const failed = new Set();
    for (const { type, data } of mainEvents(path, TYPES, 4 * 1024 * 1024)) {
        if (!data || type === "session.truncation" || type === "session.context_cleared"
            || type === "session.model_change" || type === "session.start") {
            break;
        }
        if (type === "session.compaction_complete") {
            if (data.success !== false || !data.compactionAttemptId) {
                break;
            }
            failed.add(data.compactionAttemptId);
        }
        if (type === "session.compaction_start" && !failed.has(data.compactionAttemptId)) {
            return;
        }
        if (type === "session.resume" && (!latest || data.selectedModel !== latest.model
            || data.contextTier === "long_context")) {
            break;
        }
        if (type === "assistant.message" && mentionsContextCommand(data.content)) {
            return;
        }
        if (calls === SAMPLE) {
            continue;
        }
        if (afterTool && type === "hook.end" && typeof data.output?.additionalContext === "string"
            && data.output.additionalContext.includes(PREFIX)) {
            return;
        }
        if (type === "tool.execution_start") {
            if (WORK.has(data.toolName)) {
                tools.add(data.toolName);
            } else if (data.toolName === "sql" && /\btodos\b/i.test(data.arguments?.query)) {
                tools.add("TODO");
            }
        }
        if (type !== "session.usage_record" || data.usage?.interactionType !== "conversation-agent") {
            continue;
        }
        const u = data.usage;
        if (u.accounting?.sourceSessionId !== sessionId || !Number.isSafeInteger(u.inputTokens)
            || !STANDARD.has(u.model) || STANDARD.get(u.model) !== u.maxPromptTokens
            || u.inputTokens < 0 || u.inputTokens > u.maxPromptTokens || (latest && u.model !== latest.model)) {
            break;
        }
        latest ??= u;
        if (latest.inputTokens < latest.maxPromptTokens * 0.5) {
            return;
        }
        oldest = u.inputTokens;
        if (++calls === SAMPLE && !tools.size) {
            return;
        }
    }
    if (!latest || !tools.size) {
        return;
    }
    const { inputTokens, maxPromptTokens } = latest;
    const growth = inputTokens - oldest;
    if (inputTokens < maxPromptTokens * 0.6 && growth < maxPromptTokens * 0.08) {
        return;
    }
    return `${PREFIX}${inputTokens}/${maxPromptTokens} トークン。`
        + `直近 ${calls} 回の入力の増減は ${growth} トークン。作業：${[...tools].join(", ")}。`;
}

export function contextAdvice(input) {
    const path = sessionLog(input);
    if (!path) {
        return;
    }
    const facts = evidence(path, input.sessionId ?? input.session_id, (input.toolName ?? input.tool_name) === "sql");
    if (facts) {
        return {
            additionalContext: facts + "次の工程が長く、要約で失うと復元が難しい情報を使う場合だけ、"
                + "区切りで同じモデルの長文枠（/model）を勧める。理由も含めて 1 文にする。"
                + "別件、短い作業、形式指定、提案済みの場合は省く。作業を止めず、自動変更もしない。",
        };
    }
}

await runHook(import.meta.url, contextAdvice);
