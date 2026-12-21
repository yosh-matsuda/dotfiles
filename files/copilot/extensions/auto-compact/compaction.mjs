// Let the main agent decide whether to compact in a long-context window before the default window fills.
// The agent writes the focus; this module compacts once the session goes idle.
import { MAX_FOCUS, mergeWindows, readWindows, thresholds, writeWindows } from "../../hooks/context-windows.mjs";

export const TOOL = "decide_compaction";
const KEEP_REASONS = ["needs_details", "awaiting_user", "work_ending", "unclear"];
// Tools that may follow the decision without making it stale.
const AFTER_DECISION = new Set([TOOL, "sql", "task_complete", "store_memory", "vote_memory",
    "add_artifact_or_reference"]);
const BOUNDARIES = new Set(["session.compaction_start", "session.model_change", "session.truncation",
    "session.context_cleared"]);

// For testing: lowers the model's threshold, never raises it.
function lowered(env) {
    const value = Number(env.COPILOT_AUTO_COMPACT_MIN_TOKENS);
    return Number.isSafeInteger(value) && value > 0 ? value : Infinity;
}

function isRoot(event) {
    return !event.agentId && !event.data?.parentToolCallId;
}

function failure(text) {
    return { textResultForLlm: text, resultType: "failure", error: text };
}

function oneLine(value) {
    return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function tokens(value) {
    return Number.isSafeInteger(value) ? value.toLocaleString("en-US") : "?";
}

export function createAutoCompact(getSession, env = process.env) {
    const override = lowered(env);
    let usage;
    let callIds = new Set();
    let blockReasons = [];
    let pending;
    let focusRetry;
    let users = 0;
    let turns = 0;

    async function log(message, level = "info") {
        try {
            await getSession().log(message, { level });
        } catch {
            // The timeline is best effort; never fail the turn over a log line.
        }
    }

    function cancel(why) {
        if (pending) {
            const { focus } = pending;
            pending = undefined;
            void log(`Auto-compact cancelled: ${why}. To compact manually, run: /compact ${focus}`, "warning");
        }
    }

    // Cache the catalog for the context-advice hook, which cannot call the SDK.
    async function refreshWindows() {
        try {
            const list = (await getSession().rpc.model.list())?.list;
            // Read after the await so a refresh that finished meanwhile is merged, not overwritten.
            const merged = mergeWindows(readWindows(env), list);
            if (merged.size) {
                writeWindows(merged, env);
            }
        } catch (error) {
            await log(`Auto-compact could not cache the context windows: ${error?.message ?? error}`, "warning");
        }
    }

    function reject(why) {
        return failure(why + (pending
            ? "要約は予約済み。今の予約を維持し、再試行も手動の案内もしない。"
            : "要約は予約していない。再試行せず、要約の条件を満たす場合だけ手動の /compact を案内する。"));
    }

    function decide(args, invocation) {
        const mainCall = !invocation?.agentId && callIds.has(invocation?.toolCallId);
        const retry = focusRetry;
        // The next main-agent decision consumes the retry even if validation fails.
        if (mainCall && retry === "requested") {
            focusRetry = "used";
        }
        // Read the cache on each call, as the hook does, so both judge the window from the same file.
        const window = usage && readWindows(env).get(usage.model);
        const threshold = window && Math.min(thresholds(window.standard).compact, override);
        const observed = usage
            ? `model=${usage.model}, maxPromptTokens=${usage.maxPromptTokens}, inputTokens=${usage.inputTokens}`
            : "メインのエージェントの利用記録なし";
        if (!mainCall || !window || !(usage.maxPromptTokens > window.standard) || !(usage.inputTokens >= threshold)) {
            const limit = window ? `既定枠${window.standard}トークンを超える長文枠を使い、入力が${threshold}トークン以上`
                : "既定枠より大きい長文枠を持つモデルの長文枠を使い、入力が既定枠の約85%以上";
            return reject(`${TOOL} は、メインのエージェントが${limit}のときだけ使える。観測値: ${observed}。`);
        }
        const reason = oneLine(args?.reason);
        if (!reason) {
            return reject("reason に判断の理由が必要。");
        }
        if (args.action === "keep") {
            if (!KEEP_REASONS.includes(args.keep_reason)) {
                return reject(`keep では keep_reason に ${KEEP_REASONS.join("、")} のいずれかが必要。`);
            }
            const replaced = Boolean(pending);
            pending = undefined;
            void log(`Auto-compact: keeping the conversation (${args.keep_reason}): ${reason}`);
            return (replaced ? "前の要約の予約を取り消した。" : "") + "要約しない判断を記録した。返信でこの判断に触れなくてよい。";
        }
        if (args.action !== "compact") {
            return reject("action には compact か keep が必要。");
        }
        if (retry === "used") {
            return reject("この返信での再試行は終了した。");
        }
        const focus = oneLine(args.focus);
        if (!focus) {
            return reject("compact では focus に要約の指示が必要。");
        }
        if (focus.length > MAX_FOCUS) {
            const why = `focus は${focus.length}文字で、上限の${MAX_FOCUS}文字を超えている。`;
            if (retry === "requested" || pending) {
                return reject(why);
            }
            focusRetry = "requested";
            return failure(why + "要約はまだ予約していない。要点を残して focus を短く書き直し、"
                + `同じ返信で ${TOOL} を action=compact のまま1回だけ再試行する。`);
        }
        pending = { focus, tokens: usage.inputTokens };
        void log(`Auto-compact scheduled after this reply: ${reason}`);
        return "応答の終了後に、この focus で会話を要約する予約をした。"
            + "返信の最後に、応答の終了後に会話を自動で要約することを一文で伝える。コマンド名は書かない。"
            + "このあと作業のためのツールを使うと、予約は取り消される。";
    }

    async function compactWhenIdle(data) {
        const scheduled = pending;
        pending = undefined;
        if (!scheduled) {
            return;
        }
        const skip = (why) => log(
            `Auto-compact skipped: ${why}. To compact manually, run: /compact ${scheduled.focus}`, "warning");
        if (data?.aborted) {
            return skip("the turn was cancelled");
        }
        const seen = { users, turns };
        try {
            const session = getSession();
            let mode = data?.mode ?? await session.rpc.mode.get();
            mode = typeof mode === "object" ? mode?.mode : mode;
            if (mode !== "interactive") {
                return skip(`the session is in ${mode ?? "an unknown"} mode`);
            }
            const queue = await session.rpc.queue.pendingItems();
            if (users !== seen.users || turns !== seen.turns || queue?.items?.length
                || queue?.steeringMessages?.length || queue?.inFlightSteeringCount) {
                return skip("new input is waiting");
            }
            const result = await session.rpc.history.compact({ customInstructions: scheduled.focus });
            if (!result?.success) {
                return skip("the compaction did not succeed");
            }
            const after = result.contextWindow?.currentTokens;
            await log(`Auto-compacted the conversation: ${tokens(scheduled.tokens)} tokens at the decision, `
                + `${tokens(result.tokensRemoved)} removed`
                + (Number.isSafeInteger(after) ? `, ${tokens(after)} now in context.` : "."));
        } catch (error) {
            await skip(`the compaction failed (${error?.message ?? error})`);
        }
    }

    function handleEvent(event) {
        const type = event?.type;
        const data = event?.data ?? {};
        // Subagents forward their own session.idle; only the main agent's ends the reply.
        if (!type || !isRoot(event)) {
            return;
        }
        if (focusRetry === "requested" && (type === "session.idle" || BOUNDARIES.has(type))) {
            focusRetry = "used";
        }
        if (type === "session.idle") {
            return compactWhenIdle(data);
        }
        // Extensions receive assistant.usage but not session.usage_record, which only the log keeps.
        if (type === "assistant.usage") {
            if (data.interactionType === "conversation-agent") {
                usage = { model: data.model, inputTokens: data.inputTokens, maxPromptTokens: data.maxPromptTokens };
            }
        } else if (type === "assistant.message" && data.toolRequests?.length) {
            if (callIds.size > 256) {
                callIds = new Set();
            }
            for (const request of data.toolRequests) {
                callIds.add(request.toolCallId);
            }
        } else if (type === "assistant.turn_start") {
            turns++;
        } else if (type === "hook.end" && data.hookType === "agentStop" && data.output?.decision === "block"
            && typeof data.output.reason === "string" && data.output.reason.trim()) {
            blockReasons.push(data.output.reason.trim());
        } else if (type === "user.message") {
            users++;
            const content = typeof data.content === "string" ? data.content.trim() : "";
            // A stop hook's retry arrives as a queued user message whose content is the block reason.
            const retry = content && blockReasons.some((reason) => content.includes(reason));
            blockReasons = [];
            if (!retry) {
                focusRetry = undefined;
                cancel("a new message arrived");
            }
        } else if (type === "tool.execution_start") {
            if (pending && !AFTER_DECISION.has(data.toolName)) {
                cancel(`${data.toolName} ran after the decision`);
            }
        } else if (BOUNDARIES.has(type)) {
            cancel(`${type} happened before the reply ended`);
            usage = undefined;
        } else if (type === "session.compaction_complete") {
            usage = undefined;
        }
    }

    const tool = {
        name: TOOL,
        description: "Decide whether to compact the conversation once this reply ends. "
            + "Call it only when the context-advice hook or the user asks, once as the last tool after finishing the request. "
            + "Only if the tool asks you to shorten an overlong focus, rewrite it and retry compact once in the same reply. "
            + "It works only for the main agent in a long-context window, once the input reaches about 85% of the model's default window.",
        parameters: {
            type: "object",
            properties: {
                action: { type: "string", enum: ["compact", "keep"],
                    description: "Prefer keep. Choose compact only when the user's request moves to a new topic or the next stage, "
                        + "that stage's work or awaited answer continues after this reply, and the summary and available files "
                        + "suffice to make the same decisions in the next step. Record the new stage in TODOs or a file first." },
                reason: { type: "string", description: "One short Japanese sentence on why" },
                keep_reason: { type: "string", enum: KEEP_REASONS,
                    description: "Required for keep: needs_details for ongoing comparisons, investigations or discussions, "
                        + "or when the next step needs conditions, exceptions, dependencies, earlier reasoning, "
                        + "exact text or evidence that is hard or costly to recover; "
                        + "awaiting_user when waiting for the user's answer in the middle of a discussion, "
                        + "work_ending when the requested work ends here, even if the reply recommends a follow-up, "
                        + "unclear when you cannot judge" },
                focus: { type: "string",
                    description: `Required for compact: a short Japanese instruction, up to ${MAX_FOCUS} characters, `
                        + "in this priority: the latest request's intent, constraints, corrections and approved scope; "
                        + "the last proposal, answers and open questions; the new work's goal and next action; "
                        + "where the earlier work resumes; key past decisions with sources such as commits, files, times "
                        + "and searchable terms. Point to TODOs and files instead of copying them. "
                        + "To fit the limit, cut past decisions first, then the resume point. No secrets." },
            },
            required: ["action", "reason"],
            additionalProperties: false,
        },
        defer: "never",
        skipPermission: true,
        handler: decide,
    };

    return { tool, handleEvent, refreshWindows, pending: () => pending };
}
