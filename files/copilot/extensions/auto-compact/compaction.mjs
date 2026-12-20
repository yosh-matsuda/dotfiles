// Let the main agent decide whether to compact near GPT-6.3 Astra's long-context price boundary.
// The agent writes the focus; this module compacts once the session goes idle.
export const TOOL = "decide_compaction";
export const MODEL = "gpt-6.3-astra";
export const STANDARD_WINDOW = 272000;
const DEFAULT_MIN_TOKENS = 230000;
const MAX_FOCUS = 400;
const KEEP_REASONS = ["needs_details", "awaiting_user", "work_ending", "unclear"];
// Tools that may follow the decision without making it stale.
const AFTER_DECISION = new Set([TOOL, "sql", "task_complete", "store_memory", "vote_memory",
    "add_artifact_or_reference"]);
const BOUNDARIES = new Set(["session.compaction_start", "session.model_change", "session.truncation",
    "session.context_cleared"]);

export function minTokens(env) {
    const value = Number(env.COPILOT_AUTO_COMPACT_MIN_TOKENS);
    return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MIN_TOKENS;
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
    const threshold = minTokens(env);
    let usage;
    let callIds = new Set();
    let blockReasons = [];
    let pending;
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

    function decide(args, invocation) {
        const observed = usage
            ? `model=${usage.model}, maxPromptTokens=${usage.maxPromptTokens}, inputTokens=${usage.inputTokens}`
            : "メインのエージェントの利用記録なし";
        if (invocation?.agentId || !callIds.has(invocation?.toolCallId) || !usage || usage.model !== MODEL
            || !(usage.maxPromptTokens > STANDARD_WINDOW) || !(usage.inputTokens >= threshold)) {
            return failure(`${TOOL} は、メインのエージェントが ${MODEL} の長文枠を使い、入力が${threshold}トークン以上のときだけ使える。`
                + `観測値: ${observed}。要約は予約していない。必要なら手動の /compact を案内する。`);
        }
        const reason = oneLine(args?.reason);
        if (!reason) {
            return failure("reason に判断の理由を短い日本語で書いて、もう一度呼ぶ。");
        }
        if (args.action === "keep") {
            if (!KEEP_REASONS.includes(args.keep_reason)) {
                return failure(`keep では keep_reason に ${KEEP_REASONS.join("、")} のいずれかを指定して、もう一度呼ぶ。`);
            }
            const replaced = Boolean(pending);
            pending = undefined;
            void log(`Auto-compact: keeping the conversation (${args.keep_reason}): ${reason}`);
            return (replaced ? "前の要約の予約を取り消した。" : "") + "要約しない判断を記録した。返信でこの判断に触れなくてよい。";
        }
        if (args.action !== "compact") {
            return failure("action には compact か keep を指定して、もう一度呼ぶ。");
        }
        const focus = oneLine(args.focus);
        if (!focus || focus.length > MAX_FOCUS) {
            return failure(`compact では focus に残す論点を${MAX_FOCUS}文字以内の日本語で書いて、もう一度呼ぶ。`);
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
        if (type === "session.idle") {
            return compactWhenIdle(data);
        }
        if (!type || !isRoot(event)) {
            return;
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
            + "Call it only when the context-advice hook or the user asks for it, once, as the last tool call after finishing the request. "
            + `It works only for the main agent in ${MODEL}'s long-context window at ${threshold} input tokens or more.`,
        parameters: {
            type: "object",
            properties: {
                action: { type: "string", enum: ["compact", "keep"],
                    description: "compact to summarize after the reply, keep to retain the full conversation" },
                reason: { type: "string", description: "One short Japanese sentence on why" },
                keep_reason: { type: "string", enum: KEEP_REASONS,
                    description: "Required for keep: needs_details when later work needs earlier details verbatim, "
                        + "awaiting_user when waiting for the user's answer, work_ending when the work ends here, "
                        + "unclear when you cannot judge" },
                focus: { type: "string",
                    description: `Required for compact: a short Japanese instruction, up to ${MAX_FOCUS} characters, `
                        + "naming what the summary must preserve for resuming the work. No secrets." },
            },
            required: ["action", "reason"],
            additionalProperties: false,
        },
        defer: "never",
        skipPermission: true,
        handler: decide,
    };

    return { tool, handleEvent, pending: () => pending };
}
