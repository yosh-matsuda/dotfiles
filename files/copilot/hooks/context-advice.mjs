import { mainEvents, runHook, sessionLog } from "./transcript.mjs";

const STANDARD = new Map([["gpt-6.3-astra", 272000], ["claude-opus-5.5", 200000]]);
const LONG_CONTEXT = new Map([["gpt-6.3-astra", { review: 180000, compact: 230000 }]]);
const TYPES = /"(?:session\.(?:usage_record|compaction_start|compaction_complete|truncation|context_cleared|model_change|resume|start)|assistant\.message|user\.message|tool\.execution_start|hook\.end|userPromptSubmitted)"/;
const WORK = new Set(["ask_user", "task", "read_agent", "apply_patch", "edit", "session_store_sql"]);
const PREFIX = "同じ作業がまだ続く場合だけ、";
const LONG_REVIEW = "長文枠の必要性を確認する";
const SAMPLE = 16;
const NOTIFICATION = /^\s*<system_notification>/;
const COMPACT = /(?<![\w./-])\/compact(?![\w./-])/;
const MODEL = /(?<![\w./-])\/model(?![\w./-])/;
const NEW = /(?<![\w./-])\/new(?![\w./-])/;

export function mentionsContextCommand(text) {
    return typeof text === "string" && (COMPACT.test(text) || MODEL.test(text) || NEW.test(text));
}

function windowAdvice({ model, inputTokens, maxPromptTokens }, oldest, mentionedModel, reviewedLongContext) {
    const standard = maxPromptTokens === STANDARD.get(model);
    const longContext = !standard && LONG_CONTEXT.get(model);
    if (longContext) {
        const boundary = STANDARD.get(model);
        const percent = (tokens) => `約${Math.round(tokens * 100 / maxPromptTokens)}%`;
        if (inputTokens >= longContext.compact) {
            const remaining = boundary - inputTokens;
            const billing = remaining > 0
                ? `長文料金の境界まで約${Math.round(remaining / 1000)}Kトークン。`
                : `長文料金の境界${boundary / 1000}Kを超えている。`;
            return PREFIX + `長文コンテキストの使用量が約${Math.round(inputTokens / 1000)}Kトークン（${percent(inputTokens)}）で、`
                + billing
                + "これまでの細かな経緯が不要で、要点や決定事項で続けられるなら /compact を今の区切りで実行するよう強く勧める。"
                + "前のやり取りの詳細が必要なら、長文枠を維持する。勝手に要約を実行しない。";
        }
        if (!reviewedLongContext && inputTokens >= longContext.review && oldest < longContext.review) {
            return PREFIX + `長文コンテキストの使用量が約${Math.round(inputTokens / 1000)}Kトークン（${percent(inputTokens)}）に達した。`
                + `長文料金の境界は${boundary / 1000}K。${LONG_REVIEW}。これからの作業で以前の会話の逐語的な詳細が必要かを確認する。`
                + "細部が必要ならこのまま続け、決定事項と要点だけで進められるなら次の区切りで要約するよう案内する。"
                + "ここではまだ要約を勧めず、不要な要約で必要な情報を失わない。";
        }
        return;
    }
    const growing = inputTokens - oldest >= maxPromptTokens * 0.08;
    if ((standard && mentionedModel) || inputTokens < maxPromptTokens * (growing ? 0.5 : 0.6)) {
        return;
    }
    const percent = (tokens) => `約${Math.round(tokens * 100 / maxPromptTokens)}%`;
    const usage = growing
        ? `コンテキストの使用率が直近で${percent(oldest)}から${percent(inputTokens)}に増えた。`
        : `現在のコンテキストの使用率は${percent(inputTokens)}。`;
    const compact = "要点だけで続けられるなら、区切りのよいところで /compact を実行すると、会話を要約して空きを増やせる。";
    const options = standard
        ? "次の二つの選択肢を示す。" + compact
            + "細かい経緯を参照し続けたいなら、/model で同じモデルのコンテキストサイズを大きくすると、自動要約までの余裕が増える。"
        : "すでにコンテキストを拡大しているので、手動要約だけを案内する。" + compact;
    return PREFIX + "使用率と選び方を伝える。短い確認や仕上げだけなら省く。" + usage + options;
}

function adviceForSession(path, sessionId, afterTool, checkTopic) {
    let latest;
    let oldest;
    let calls = 0;
    let needsUser = afterTool;
    let checkWindow = true;
    let mentionedModel = false;
    let reviewedLongContext = false;
    let hasWork = false;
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
        if (type === "session.resume" && data.contextTier === "long_context"
            && latest.maxPromptTokens === STANDARD.get(latest.model)) {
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
            checkWindow &&= !COMPACT.test(data.content);
            mentionedModel ||= MODEL.test(data.content);
            checkTopic &&= !NEW.test(data.content);
        }
        if (type === "hook.end" && typeof data.output?.additionalContext === "string") {
            reviewedLongContext ||= data.output.additionalContext.includes(LONG_REVIEW);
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
            hasWork ||= WORK.has(data.toolName)
                || (data.toolName === "sql" && /\btodos\b/i.test(data.arguments?.query));
        }
        if (type !== "session.usage_record" || data.usage?.interactionType !== "conversation-agent") {
            continue;
        }
        const u = data.usage;
        if (u.accounting?.sourceSessionId !== sessionId || !Number.isSafeInteger(u.inputTokens)
            || !STANDARD.has(u.model) || !Number.isSafeInteger(u.maxPromptTokens)
            || u.maxPromptTokens < STANDARD.get(u.model)
            || u.inputTokens < 0 || u.inputTokens > u.maxPromptTokens) {
            break;
        }
        if (latest && (u.model !== latest.model || u.maxPromptTokens !== latest.maxPromptTokens)) {
            // Without a model-change event, recent tools may belong to the previous window.
            checkWindow = false;
            break;
        }
        latest ??= u;
        if (latest.inputTokens < STANDARD.get(latest.model) * 0.5) {
            return;
        }
        oldest = u.inputTokens;
        calls++;
    }
    // A background turn can reuse the previous user message ID. Don't guess beyond the log window.
    if (!latest || needsUser) {
        return;
    }
    const advice = [];
    const tip = checkWindow && hasWork && windowAdvice(latest, oldest, mentionedModel, reviewedLongContext);
    if (tip) {
        advice.push(tip);
    }
    if (checkTopic) {
        advice.push("以前の判断や結果が不要な別件を本格的に始める場合だけ、/new を勧める。"
            + "新しいセッションなら、これまでの長いやり取りを引き継がずに、新しい作業にコンテキストを使えると伝える。"
            + "短い寄り道なら省く。");
    }
    if (advice.length) {
        const routing = checkTopic
            ? "同じ作業か別件かを判断し、別件なら /new だけを案内する。継続作業ならコンテキストの案内を使う。"
            : "継続作業に該当する場合だけ案内する。";
        return advice.join("\n") + "\n" + routing
            + "最初の進捗報告か回答で、作業報告と段落を分けて簡潔に伝える。"
            + "作業内容は列挙しない。形式指定や提案済みの場合は省く。作業を止めず、自動変更もしない。";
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
