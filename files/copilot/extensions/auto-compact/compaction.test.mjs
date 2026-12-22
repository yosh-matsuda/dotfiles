import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createAutoCompact } from "./compaction.mjs";

const home = mkdtempSync(join(tmpdir(), "auto-compact-"));
after(() => rmSync(home, { recursive: true, force: true }));
let homes = 0;

function setup({ env = {}, mode = "interactive", queue = {}, compact, models } = {}) {
    const logs = [];
    const calls = [];
    const session = {
        sessionId: "main",
        log: async (message, options) => logs.push({ message, level: options?.level }),
        rpc: {
            mode: { get: async () => mode },
            model: { list: async () => {
                if (models instanceof Error) {
                    throw models;
                }
                return { list: (typeof models === "function" ? await models() : models) ?? [] };
            } },
            queue: { pendingItems: async () => ({ items: [], steeringMessages: [], ...queue }) },
            history: {
                compact: async (params) => {
                    calls.push(params);
                    return compact ? compact(params) : { success: true, tokensRemoved: 200000, contextWindow: { currentTokens: 30000 } };
                },
            },
        },
    };
    env = { COPILOT_HOME: join(home, String(homes++)), ...env };
    const auto = createAutoCompact(() => session, env);
    const emit = (type, data = {}, fields = {}) => auto.handleEvent({ type, data, ...fields });
    const usage = (inputTokens, maxPromptTokens = 922000, model = "gpt-6.3-astra", fields = {}) =>
        emit("assistant.usage", { model, inputTokens, maxPromptTokens, interactionType: "conversation-agent" }, fields);
    const request = (id, fields = {}) =>
        emit("assistant.message", { toolRequests: [{ toolCallId: id, name: "decide_compaction" }] }, fields);
    const decide = (args, id = "call", invocation = {}) =>
        auto.tool.handler(args, { toolCallId: id, sessionId: "main", ...invocation });
    return { auto, emit, usage, request, decide, logs, calls, env };
}

const compact = { action: "compact", reason: "要点で続けられる", focus: "配備済みの対象と承認待ちを残す" };
const idle = (s, data = { mode: "interactive" }) => s.emit("session.idle", data);

function requestCompact(s, id, focus) {
    s.request(id);
    return s.decide({ ...compact, focus }, id);
}

test("accept a root decision in a long window at the threshold and compact once at idle", async () => {
    const s = setup();
    s.usage(230000);
    s.request("call");
    assert.match(s.decide(compact), /予約/);
    s.emit("tool.execution_start", { toolName: "sql" });
    await s.emit("session.idle", { mode: "interactive" }, { agentId: "child" });
    assert.deepEqual(s.calls, []);
    await idle(s);
    assert.deepEqual(s.calls, [{ customInstructions: "配備済みの対象と承認待ちを残す" }]);
    assert.match(s.logs.at(-1).message, /230,000 tokens at the decision, 200,000 removed, 30,000 now in context/);
    await idle(s);
    assert.equal(s.calls.length, 1);
});

test("reject calls outside the main agent, a known long window or the threshold", () => {
    for (const [prepare, invocation] of [
        [(s) => { s.usage(229999); s.request("call"); }],
        [(s) => { s.usage(240000, 272000); s.request("call"); }],
        [(s) => { s.usage(240000); }],
        [(s) => { s.usage(240000); s.request("call", { agentId: "child" }); }],
        [(s) => { s.usage(240000); s.request("call"); }, { agentId: "child" }],
        [(s) => { s.usage(240000); s.usage(10, 922000, "gpt-6.3-astra", { agentId: "child" }); s.request("call"); }, { agentId: "child" }],
    ]) {
        const s = setup();
        prepare(s);
        const result = s.decide(compact, "call", invocation);
        assert.equal(result.resultType, "failure");
        assert.match(result.textResultForLlm, /既定枠272000トークンを超える長文枠.*230000トークン以上.*観測値/);
        assert.equal(s.auto.pending(), undefined);
    }
    for (const prepare of [(s) => s.request("call"), (s) => { s.usage(240000, 922000, "claude-sonnet-5"); s.request("call"); }]) {
        const s = setup();
        prepare(s);
        assert.match(s.decide(compact).textResultForLlm, /既定枠の約85%以上.*観測値/);
    }
    for (const [tokens, override] of [[20000, "20000"], [230000, "300000"]]) {
        const lowered = setup({ env: { COPILOT_AUTO_COMPACT_MIN_TOKENS: override } });
        lowered.usage(tokens);
        lowered.request("call");
        assert.match(lowered.decide(compact), /予約/);
    }
});

test("cache the catalog's long windows and use them instead of the built-in ones", async () => {
    // session.rpc.model.list() returns the API's snake_case token_prices.
    const raw = (max, input, long) => ({ billing: { token_prices: {
        default: { max_prompt_tokens: max, input_price: input, output_price: 10 },
        ...(long && { long_context: { max_prompt_tokens: long[0], input_price: long[1], output_price: 10 } }),
    } } });
    const models = [
        { id: "claude-sonnet-5", ...raw(200000, 300, [936000, 300]) },
        { id: "claude-haiku-5.5", ...raw(100000, 10, [936000, 50]) },
        { id: "gpt-5.3-codex", ...raw(272000, 175) },
        // Listed without a long tier, so the built-in entry goes.
        { id: "gpt-6.3-astra", ...raw(272000, 800) },
        // The SDK's listModels() shape; a missing default price is not a cheaper one.
        { id: "gpt-6.1-sol", billing: { tokenPrices: { maxPromptTokens: 272000, inputPrice: 200,
            longContext: { maxPromptTokens: 922000, inputPrice: 400 } } } },
        { id: "gemini-4-neon", billing: { tokenPrices: { maxPromptTokens: 200000, inputPrice: 300, cacheWritePrice: null,
            longContext: { maxPromptTokens: 983040, inputPrice: 300, cacheWritePrice: 5 } } } },
        { id: "auto", billing: { discountPercent: 10 } },
    ];
    const s = setup({ models });
    const cacheFile = join(s.env.COPILOT_HOME, "cache", "context-windows.json");
    const early = setup({ env: s.env });
    await s.auto.refreshWindows();
    const cached = () => JSON.parse(readFileSync(cacheFile, "utf8")).models;
    assert.deepEqual(cached(), {
        "claude-opus-5.6": { standard: 200000, priceJump: false },
        "claude-opus-5.5": { standard: 200000, priceJump: false },
        "claude-sonnet-5": { standard: 200000, priceJump: false },
        "claude-haiku-5.5": { standard: 100000, priceJump: true },
        "gpt-6.1-sol": { standard: 272000, priceJump: true },
        "gemini-4-neon": { standard: 200000, priceJump: false },
    });
    const check = (session, tokens, max, model) => {
        session.usage(tokens, max, model);
        session.request("call");
        return session.decide(compact);
    };
    assert.equal(check(s, 169999, 936000, "claude-sonnet-5").resultType, "failure");
    assert.match(check(s, 170000, 936000, "claude-sonnet-5"), /予約/);
    assert.match(check(s, 80000, 936000, "claude-haiku-5.5"), /予約/);
    assert.equal(check(s, 240000, 922000).resultType, "failure");
    assert.equal(check(s, 240000, 400000, "gpt-5.3-codex").resultType, "failure");
    // A session started before the refresh judges from the same file as the hook.
    assert.match(check(early, 170000, 936000, "claude-sonnet-5"), /予約/);

    const sonnetOnly = [{ id: "claude-sonnet-5", ...raw(200000, 300, [500000, 300]) }];
    // Another session refreshes the cache while this one waits for its list.
    const restricted = setup({ env: s.env, models: async () => {
        await setup({ env: s.env, models: [{ id: "grok-4.7", ...raw(200000, 200, [500000, 400]) }] }).auto.refreshWindows();
        return sonnetOnly;
    } });
    await restricted.auto.refreshWindows();
    assert.deepEqual(Object.keys(cached()).sort(),
        ["claude-haiku-5.5", "claude-opus-5.5", "claude-opus-5.6", "claude-sonnet-5", "gemini-4-neon", "gpt-6.1-sol", "grok-4.7"]);
    const restarted = setup({ env: s.env, models: new Error("offline") });
    await restarted.auto.refreshWindows();
    assert.match(restarted.logs.at(-1).message, /could not cache.*offline/);
    assert.match(check(restarted, 80000, 936000, "claude-haiku-5.5"), /予約/);

    const fallback = setup();
    assert.match(check(fallback, 170000, 952000, "claude-opus-5.5"), /予約/);
    const invalid = setup();
    mkdirSync(join(invalid.env.COPILOT_HOME, "cache"), { recursive: true });
    writeFileSync(join(invalid.env.COPILOT_HOME, "cache", "context-windows.json"), JSON.stringify({ models: [] }));
    assert.match(check(invalid, 230000, 922000), /予約/);
});

test("validate the arguments and let keep replace a scheduled compaction", () => {
    const s = setup();
    s.usage(240000);
    s.request("call");
    for (const args of [
        { action: "keep", reason: "詳細が要る" },
        { action: "compact", reason: "要点で足りる" },
        { ...compact, focus: " \n " },
        { action: "later", reason: "迷う" },
        { action: "compact", focus: "あ".repeat(421) },
    ]) {
        const result = s.decide(args);
        assert.equal(result.resultType, "failure");
        assert.match(result.textResultForLlm, /再試行せず.*\/compact/);
    }
    assert.match(s.decide({ ...compact, focus: " 決定事項を\n残す " }), /予約/);
    assert.equal(s.auto.pending().focus, "決定事項を 残す");
    assert.match(s.decide({ action: "keep", reason: "詳細が要る", keep_reason: "needs_details" }), /取り消した/);
    assert.equal(s.auto.pending(), undefined);
});

test("retry an overlong focus once and compact only the rewritten focus at idle", async () => {
    const s = setup();
    s.usage(288012);
    const first = requestCompact(s, "first", ` ${"あ".repeat(421)}\n`);
    assert.equal(first.resultType, "failure");
    assert.match(first.textResultForLlm, /421文字.*400文字.*focus.*短く.*1回だけ再試行/);
    assert.doesNotMatch(first.textResultForLlm, /\/compact/);
    assert.equal(s.auto.pending(), undefined);

    s.emit("assistant.turn_start");
    s.usage(288382);
    const focus = "い".repeat(396) + " 例外も";
    assert.match(requestCompact(s, "retry", focus.replace(" ", " \n ")), /予約/);
    const extra = requestCompact(s, "extra", compact.focus);
    assert.equal(extra.resultType, "failure");
    assert.match(extra.textResultForLlm, /予約済み/);
    assert.doesNotMatch(extra.textResultForLlm, /\/compact/);
    assert.deepEqual(s.calls, []);
    await idle(s);
    assert.deepEqual(s.calls, [{ customInstructions: focus }]);
});

test("stop after a failed focus retry until a new user request", async () => {
    const s = setup();
    s.usage(240000);
    const long = "あ".repeat(401);
    s.request("invalid");
    const invalid = s.decide({ action: "compact", focus: long }, "invalid");
    assert.match(invalid.textResultForLlm, /reason に判断の理由が必要.*再試行せず/);
    assert.match(requestCompact(s, "first-again", long).textResultForLlm, /1回だけ再試行/);
    s.emit("user.message", { content: "もう一つの依頼" });
    s.usage(240500);
    assert.match(requestCompact(s, "first", long).textResultForLlm, /1回だけ再試行/);
    await s.emit("session.idle", {}, { agentId: "child" });
    s.emit("assistant.turn_start");
    s.usage(241000);
    const retry = requestCompact(s, "retry", long);
    assert.equal(retry.resultType, "failure");
    assert.match(retry.textResultForLlm, /401文字.*400文字.*再試行せず.*\/compact/);
    const reason = "返信を日本語で書き直す。";
    s.emit("hook.end", { hookType: "agentStop", output: { decision: "block", reason } });
    s.emit("user.message", { content: reason, delivery: "queued" });
    assert.equal(requestCompact(s, "extra", compact.focus).resultType, "failure");
    await idle(s);
    assert.deepEqual(s.calls, []);

    s.emit("user.message", { content: "次の依頼" });
    s.usage(242000);
    assert.match(requestCompact(s, "next", long).textResultForLlm, /1回だけ再試行/);
});

test("cancel on new input, further work or a context boundary, but not on a stop-hook retry", async () => {
    const scheduled = () => {
        const s = setup();
        s.usage(240000);
        s.request("call");
        s.decide(compact);
        return s;
    };
    for (const [type, data] of [
        ["user.message", { content: "別の依頼" }],
        ["tool.execution_start", { toolName: "bash" }],
        ["session.model_change", {}],
        ["session.truncation", {}],
    ]) {
        const s = scheduled();
        s.emit(type, data);
        assert.equal(s.auto.pending(), undefined);
        assert.match(s.logs.at(-1).message, /cancelled.*\/compact 配備済みの対象と承認待ちを残す/);
        await idle(s);
        assert.equal(s.calls.length, 0);
    }
    const s = scheduled();
    const reason = "返信を日本語で書き直す。";
    s.emit("hook.end", { hookType: "agentStop", output: { decision: "block", reason } });
    s.emit("user.message", { content: reason, delivery: "queued" });
    s.emit("tool.execution_start", { toolName: "bash" }, { agentId: "child" });
    await idle(s);
    assert.equal(s.calls.length, 1);
});

test("skip at idle after cancellation, outside interactive mode, with queued input or on failure", async () => {
    const cases = [
        [{}, { aborted: true, mode: "interactive" }, /cancelled/],
        [{ mode: "plan" }, {}, /plan mode/],
        [{}, { mode: "autopilot" }, /autopilot mode/],
        [{ queue: { items: [{ id: "next" }] } }, undefined, /waiting/],
        [{ queue: { steeringMessages: ["待って"] } }, undefined, /waiting/],
        [{ compact: () => ({ success: false }) }, undefined, /did not succeed/],
        [{ compact: () => { throw new Error("busy"); } }, undefined, /failed \(busy\)/],
    ];
    for (const [options, data, pattern] of cases) {
        const s = setup(options);
        s.usage(240000);
        s.request("call");
        s.decide(compact);
        await idle(s, data);
        assert.match(s.logs.at(-1).message, pattern);
        assert.equal(s.logs.at(-1).level, "warning");
        assert.match(s.logs.at(-1).message, /\/compact 配備済みの対象と承認待ちを残す/);
    }
});

test("skip when a new turn starts while checking the queue", async () => {
    const s = setup();
    s.usage(240000);
    s.request("call");
    s.decide(compact);
    const waiting = idle(s, {});
    s.emit("assistant.turn_start");
    await waiting;
    assert.equal(s.calls.length, 0);
    assert.match(s.logs.at(-1).message, /waiting/);
});
