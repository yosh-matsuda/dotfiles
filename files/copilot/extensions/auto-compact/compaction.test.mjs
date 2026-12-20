import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
                return { list: models ?? [] };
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

test("accept a root decision in a long window at the threshold and compact once at idle", async () => {
    const s = setup();
    s.usage(230000);
    s.request("call");
    assert.match(s.decide(compact), /予約/);
    s.emit("tool.execution_start", { toolName: "sql" });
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
        // The SDK's listModels() shape.
        { id: "gpt-6.1-sol", billing: { tokenPrices: { maxPromptTokens: 272000, inputPrice: 200,
            longContext: { maxPromptTokens: 922000, inputPrice: 400 } } } },
        { id: "auto", billing: { discountPercent: 10 } },
    ];
    const s = setup({ models });
    await s.auto.refreshWindows();
    const cached = JSON.parse(readFileSync(join(s.env.COPILOT_HOME, "cache", "context-windows.json"), "utf8"));
    assert.deepEqual(cached, { models: {
        "claude-sonnet-5": { standard: 200000, priceJump: false },
        "claude-haiku-5.5": { standard: 100000, priceJump: true },
        "gpt-6.1-sol": { standard: 272000, priceJump: true },
    } });
    const check = (tokens, max, model) => {
        s.usage(tokens, max, model);
        s.request("call");
        return s.decide(compact);
    };
    assert.equal(check(169999, 936000, "claude-sonnet-5").resultType, "failure");
    assert.match(check(170000, 936000, "claude-sonnet-5"), /予約/);
    assert.match(check(80000, 936000, "claude-haiku-5.5"), /予約/);
    assert.equal(check(240000, 922000).resultType, "failure");
    assert.equal(check(240000, 400000, "gpt-5.3-codex").resultType, "failure");

    const restarted = setup({ env: s.env, models: new Error("offline") });
    await restarted.auto.refreshWindows();
    assert.match(restarted.logs.at(-1).message, /could not cache.*offline/);
    restarted.usage(170000, 936000, "claude-sonnet-5");
    restarted.request("call");
    assert.match(restarted.decide(compact), /予約/);
    const fallback = setup();
    fallback.usage(170000, 952000, "claude-opus-5.5");
    fallback.request("call");
    assert.match(fallback.decide(compact), /予約/);
});

test("validate the arguments and let keep replace a scheduled compaction", () => {
    const s = setup();
    s.usage(240000);
    s.request("call");
    for (const args of [
        { action: "keep", reason: "詳細が要る" },
        { action: "compact", reason: "要点で足りる" },
        { action: "compact", reason: "要点で足りる", focus: "あ".repeat(401) },
        { action: "later", reason: "迷う" },
        { action: "compact", focus: "残す" },
    ]) {
        assert.equal(s.decide(args).resultType, "failure");
    }
    assert.match(s.decide({ ...compact, focus: " 決定事項を\n残す " }), /予約/);
    assert.equal(s.auto.pending().focus, "決定事項を 残す");
    assert.match(s.decide({ action: "keep", reason: "詳細が要る", keep_reason: "needs_details" }), /取り消した/);
    assert.equal(s.auto.pending(), undefined);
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
