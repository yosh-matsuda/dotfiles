import { mainEvents, runHook, sessionLog } from "./transcript.mjs";

const STANDARD = new Map([["gpt-6.3-astra", 272000], ["claude-opus-5.5", 200000]]);
const TYPES = /"(?:session\.(?:usage_record|compaction_start|compaction_complete|truncation|context_cleared|model_change|resume|start)|assistant\.message|user\.message|tool\.execution_start|hook\.end|userPromptSubmitted)"/;
const WORK = new Set(["ask_user", "task", "read_agent", "apply_patch", "edit", "session_store_sql"]);
const PREFIX = "直近の標準枠での入力は ";
const SAMPLE = 16;
const NOTIFICATION = /^\s*<system_notification>/;
const MODEL = /(?<![\w./-])\/model(?![\w./-])/;
const NEW = /(?<![\w./-])\/new(?![\w./-])/;

export function mentionsContextCommand(text) {
    return typeof text === "string" && (MODEL.test(text) || NEW.test(text));
}

function adviceForSession(path, sessionId, afterTool, checkTopic) {
    let latest;
    let oldest;
    let calls = 0;
    let needsUser = afterTool;
    let checkWindow = true;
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
        if (type === "session.resume" && (!latest || data.selectedModel !== latest.model)) {
            break;
        }
        if (type === "session.resume" && data.contextTier === "long_context") {
            checkWindow = false;
        }
        if (type === "user.message") {
            needsUser = false;
        }
        if (needsUser && type === "hook.start" && data.hookType === "userPromptSubmitted"
            && NOTIFICATION.test(data.input?.prompt)) {
            return;
        }
        if (type === "assistant.message") {
            checkWindow &&= !MODEL.test(data.content);
            checkTopic &&= !NEW.test(data.content);
        }
        if (!checkWindow && !checkTopic) {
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
            || !STANDARD.has(u.model) || !Number.isSafeInteger(u.maxPromptTokens)
            || u.maxPromptTokens < STANDARD.get(u.model)
            || u.inputTokens < 0 || u.inputTokens > u.maxPromptTokens || (latest && u.model !== latest.model)) {
            break;
        }
        latest ??= u;
        if (latest.inputTokens < STANDARD.get(latest.model) * 0.5) {
            return;
        }
        checkWindow &&= u.maxPromptTokens === STANDARD.get(u.model);
        oldest = u.inputTokens;
        calls++;
    }
    // A background turn can reuse the previous user message ID. Don't guess beyond the log window.
    if (!latest || needsUser) {
        return;
    }
    const { inputTokens, maxPromptTokens } = latest;
    const growth = inputTokens - oldest;
    const advice = [];
    if (checkWindow && tools.size && (inputTokens >= maxPromptTokens * 0.6 || growth >= maxPromptTokens * 0.08)) {
        advice.push(`${PREFIX}${inputTokens}/${maxPromptTokens} トークン。`
            + `直近 ${calls} 回の入力の増減は ${growth} トークン。作業：${[...tools].join(", ")}。`
            + "同じ作業を続けるなら、最初の進捗報告か回答で、圧縮前に残したい情報を挙げて"
            + "同じモデルの長文枠（/model）を一度勧める。短い確認や仕上げだけなら省く。");
    }
    if (checkTopic) {
        advice.push("長い会話の後なので、今回の依頼が以前の判断や結果を必要とするか確認する。"
            + "独立した別件を本格的に始めるなら、引き継がずに済む内容を挙げて /new を一度勧める。短い寄り道では省く。");
    }
    if (advice.length) {
        return advice.join("\n") + "助言は一つ、理由を含めて1文。形式指定や提案済みの場合は省く。作業を止めず、自動変更もしない。";
    }
}

export function contextAdvice(input) {
    if (NOTIFICATION.test(input.prompt)) {
        return;
    }
    const path = sessionLog(input);
    if (!path) {
        return;
    }
    const afterTool = (input.toolName ?? input.tool_name) === "sql";
    const checkTopic = !afterTool && Boolean(input.prompt?.trim());
    const advice = adviceForSession(path, input.sessionId ?? input.session_id, afterTool, checkTopic);
    if (advice) {
        return { additionalContext: advice };
    }
}

await runHook(import.meta.url, contextAdvice);
