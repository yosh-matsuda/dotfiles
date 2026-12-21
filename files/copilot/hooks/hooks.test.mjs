import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { lacksExplanation } from "./ask-user-context.mjs";
import { finalReply } from "./transcript.mjs";

const question = { message: "どちらにするのだ？", requestedSchema: { properties: { mode: {} } } };
const explanation = "手元だけで変更を試す方法と全員に公開する方法があるのだ。今回は手元で試す方法がおすすめなのだ。";
const user = { type: "user.message", data: {} };
const request = { name: "ask_user", toolCallId: "call" };

function message(content, data = {}) {
    return {
        type: "assistant.message",
        timestamp: new Date().toISOString(),
        data: { apiCallId: "api", interactionId: "interaction", turnId: "2", content, ...data },
    };
}

function fixture(t, setup) {
    const root = mkdtempSync(join(tmpdir(), "copilot-hooks-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, "session-state", "test");
    mkdirSync(dir, { recursive: true });
    if (setup) {
        const db = new DatabaseSync(join(dir, "session.db"));
        db.exec(setup);
        db.close();
    }
    const transcriptPath = join(dir, "events.jsonl");
    const run = (name, mode, events, fields = {}) => {
        writeFileSync(transcriptPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
        const input = {
            sessionId: "test", transcriptPath, timestamp: Date.now(),
            toolName: request.name, toolArgs: JSON.stringify(question), ...fields,
        };
        const output = execFileSync(process.execPath, [join(import.meta.dirname, `${name}.mjs`), mode], {
            input: JSON.stringify(input), encoding: "utf8",
            env: {
                HOME: dir, COPILOT_HOME: root,
                COPILOT_CUSTOM_INSTRUCTIONS_DIRS: join(import.meta.dirname, "../souls/zundamon"),
            },
        });
        return output ? JSON.parse(output) : undefined;
    };
    run.root = root;
    return run;
}

const call = message("", { toolRequests: [request], chunkIndex: 1 });
const prose = (text, fields) => message(text, { phase: "commentary", chunkIndex: 0, ...fields });

test("check only the explanation that belongs to this response", (t) => {
    const run = fixture(t);
    const ask = (...events) => run("ask-user-context", "", [user, ...events]);
    assert.equal(ask(message(explanation, { toolRequests: [request] })), undefined);
    assert.equal(ask(prose(explanation), call), undefined);
    assert.equal(ask(prose(explanation), message("補足", { toolRequests: [request], chunkIndex: 1 })), undefined);
    assert.equal(ask(prose(explanation.repeat(600)), call), undefined);
    for (const previous of [
        prose(explanation, { apiCallId: "old" }),
        prose(explanation, { turnId: "1" }),
        prose(explanation, { interactionId: "other" }),
        { ...prose(explanation), agentId: "child" },
        message(explanation, { phase: "final_answer" }),
    ]) {
        assert.match(ask(previous, call)?.permissionDecisionReason, /説明が無かった/);
    }
    assert.equal(ask(prose(explanation), user, call)?.permissionDecision, "deny");
    assert.equal(run("ask-user-context", "", [call], { agentId: "child" }), undefined);
});

test("a denied question costs one retry in the same user turn", (t) => {
    const run = fixture(t);
    const denied = run("ask-user-context", "", [call]);
    const result = {
        type: "tool.execution_complete",
        data: { toolCallId: "previous", error: { message: denied.permissionDecisionReason } },
    };
    assert.equal(run("ask-user-context", "", [result, call]), undefined);
    assert.equal(run("ask-user-context", "", [result, user, call])?.permissionDecision, "deny");
    assert.equal(run("ask-user-context", "", [{ ...result, agentId: "child" }, call])?.permissionDecision, "deny");
});

test("count visible prose and preserve the single-target exception", () => {
    assert.ok(lacksExplanation("あ".repeat(39), question));
    assert.ok(!lacksExplanation("あ".repeat(40), question));
    assert.ok(lacksExplanation(`[説明](/${"a".repeat(90)})`, question));
    assert.ok(!lacksExplanation("", { ...question, message: "確認する対象は #123" }));
    const schema = JSON.stringify({ properties: { branch: {}, tag: {} } });
    assert.ok(lacksExplanation("", { message: "#123", requestedSchema: schema }));
    assert.ok(!lacksExplanation("", { message: "あ".repeat(80), requestedSchema: schema }));
});

test("check both split and inline persona openings and skip child tools", (t) => {
    const run = fixture(t);
    const bad = "**ずんだもん**が調べるのだ。";
    assert.match(run("persona-name", "tool", [prose(bad), call])?.permissionDecisionReason, /ずんだもん/);
    assert.equal(run("persona-name", "tool", [message(bad, { toolRequests: [request] })])?.permissionDecision, "deny");
    assert.equal(run("persona-name", "tool", [prose(bad, { apiCallId: "old" }), call]), undefined);
    assert.equal(run("persona-name", "tool", [prose(bad), call], { agent_id: "child" }), undefined);
    assert.equal(run("persona-name", "stop", [message(bad)])?.decision, "block");
    assert.equal(run("persona-name", "stop", [message(bad)], { stopHookActive: true }), undefined);
});

test("check Japanese forms and final replies without blocking a rewrite", (t) => {
    const run = fixture(t);
    const english = "Which of these choices do you prefer?";
    const schema = { properties: { p: { title: english } } };
    for (const requestedSchema of [schema, JSON.stringify(schema)]) {
        assert.equal(run("reply-language", "ask", [], {
            toolArgs: { message: "選択", requestedSchema },
        })?.permissionDecision, "deny");
    }
    assert.equal(run("reply-language", "stop", [message(english)])?.decision, "block");
    const citedEnglish = "Header-only C++20 reflection for structs and enums, with automatic C++26 static reflection support. No macros or registration required.";
    assert.equal(run("reply-language", "stop", [
        message(`${explanation}\n\n> ${citedEnglish}`),
    ]), undefined);
    assert.equal(run("reply-language", "stop", [
        message(`This explanation is written in English and contains enough letters to fail the Japanese check.\n\n> ${citedEnglish}`),
    ])?.decision, "block");
    assert.equal(run("reply-language", "stop", [message(english)], { stop_hook_active: true }), undefined);
    assert.equal(run("reply-language", "stop", [message(english)], { stop_reason: "cancelled" }), undefined);
    assert.equal(run("reply-language", "stop", [message("```xml\n<ask_user>\n```")]), undefined);
    assert.match(run("reply-language", "stop", [message("<ask_user>")])?.reason, /ask_user/);
    assert.equal(run("reply-language", "stop", [message(explanation), { ...message(english), agentId: "child" }]), undefined);
});

test("a missing stop time or invalid event time does not select an old reply", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "copilot-reply-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const transcriptPath = join(root, "events.jsonl");
    for (const timestamp of ["invalid", Date.now() - 60000]) {
        writeFileSync(transcriptPath, JSON.stringify({ ...message("old"), timestamp }));
        const pending = finalReply({ transcriptPath });
        writeFileSync(transcriptPath, JSON.stringify(message("current")));
        assert.equal(await pending, "current");
    }
});

const query = "UPDATE todos SET status='done', description='実装を完了。GitLab へは未送信。' WHERE id='demo'";
const sql = message("", { toolRequests: [{ name: "sql", toolCallId: "update", arguments: { query } }] });
const success = { type: "tool.execution_complete", data: { toolCallId: "update", success: true } };

function usage(inputTokens, maxPromptTokens = 272000, model = "gpt-6.3-astra", sourceSessionId = "test") {
    return {
        type: "session.usage_record",
        data: { usage: { inputTokens, maxPromptTokens, model,
            interactionType: "conversation-agent", accounting: { sourceSessionId } } },
    };
}

const review = { type: "tool.execution_start", data: { toolName: "task" } };
const focusAdvice = /今の会話.*日本語の引数.*\/compact .*引数.*コードブロックに1行/;

function checkRetention(advice) {
    assert.match(advice, /次の作業に必要な情報.*条件・例外・依存関係.*判断の経緯.*原文/);
    assert.match(advice, /仮説の比較.*原因の調査.*再取得.*時間や費用.*履歴を残す/);
}

function checkCompaction(advice) {
    checkRetention(advice);
    assert.match(advice, /作業を終えて次の依頼を待つ返信.*次の作業を勧めただけ.*追加修正.*寄り道.*議論の途中の回答待ち.*判断に迷う場合.*履歴を残す/);
    assert.match(advice, /依頼が新しい話題や次の段階に移り.*作業や回答待ちが返信の後も続き.*要約と手元のファイル.*同じ判断.*場合だけ.*1回の返信で終えた.*作業終了/);
    assert.match(advice, /要約の前に.*目的・範囲・手順を TODO かファイルに記録.*未承認の提案は承認待ち/);
    assert.match(advice, /①最新の依頼の意図・制約・訂正・承認範囲.*②直前の提案.*③新しい作業の目的.*④元の作業の再開点.*⑤過去の重要な決定.*参照先/);
    assert.match(advice, /実施済み・提案・未確認.*条件.*例外.*境界値.*仮説.*検証結果/);
    assert.match(advice, /数値.*期間・母数・単位・比較対象.*TODO やファイルにある内容.*参照先だけ.*秘密情報/);
}

test("consider growth and recent work, not high usage alone", (t) => {
    const run = fixture(t);
    const check = (...events) => run("context-advice", "", events);
    assert.equal(check(usage(210000)), undefined);
    assert.equal(check(usage(100000), review, usage(135999)), undefined);
    assert.equal(check(usage(130000), review, usage(140000)), undefined);
    const advice = check(usage(100000), review, user, usage(140000));
    assert.deepEqual(Object.keys(advice), ["additionalContext"]);
    checkCompaction(advice.additionalContext);
    assert.match(advice.additionalContext, /約37%から約51%.*\/compact.*要約.*\/model.*同じモデル.*自動要約/);
    assert.match(advice.additionalContext, focusAdvice);
    const steady = check(usage(119000, 200000, "claude-opus-5.5"), review, usage(120000, 200000, "claude-opus-5.5"));
    assert.match(steady.additionalContext, /約60%.*\/compact.*\/model/);
    assert.doesNotMatch(steady.additionalContext, /増えた/);
    assert.equal(check(review, ...Array(16).fill(usage(210000))), undefined);
    assert.equal(check(usage(210000), { ...review, agentId: "child" }), undefined);
    assert.equal(run("context-advice", "", [usage(210000), review], { agentId: "child" }), undefined);
});

test("review long context before the billing boundary and suggest compacting ahead of it", (t) => {
    const run = fixture(t);
    const check = (...events) => run("context-advice", "", events)?.additionalContext;
    const long = (tokens) => usage(tokens, 922000);
    const resume = { type: "session.resume", data: { selectedModel: "gpt-6.3-astra", contextTier: "long_context" } };
    assert.equal(check(long(179999), review), undefined);
    const crossingReview = [long(179999), review, long(180000)];
    const early = check(resume, ...crossingReview);
    assert.match(early, /約180K.*約20%.*272K/);
    checkRetention(early);
    assert.doesNotMatch(early, /\/compact|\/model|\/new|引数|decide_compaction/);
    const reviewed = { type: "hook.end", data: { output: { additionalContext: early } } };
    assert.equal(check(resume, ...crossingReview, reviewed, long(181000)), undefined);
    const crossingPrice = [resume, long(200000), review, long(230000)];
    const compact = check(...crossingPrice);
    assert.match(compact, /約230K.*約42K.*\/compact.*長文枠を維持.*勝手に要約/);
    assert.match(compact, focusAdvice);
    assert.match(compact, /承認待ち.*追加のモデル呼び出しはしない.*実行はユーザー/);
    assert.doesNotMatch(compact, /\/model/);
    assert.match(check(...crossingPrice, reviewed), /\/compact/);
    assert.equal(check(...crossingPrice, message("要約には /compact を使えるのだ。")), undefined);
    const overBoundary = check(resume, long(280000), review);
    assert.match(overBoundary, /272Kを超えている.*\/compact/);
    const opus = (tokens) => usage(tokens, 952000, "claude-opus-5.5");
    const opusReview = check(opus(129999), review, opus(130000));
    assert.match(opusReview, /約130K.*約14%.*既定枠200Kを超えても単価は変わらない/);
    checkRetention(opusReview);
    assert.doesNotMatch(opusReview, /長文料金|\/compact|decide_compaction/);
    const opusCompact = check(opus(169999), review, opus(700000));
    assert.match(opusCompact, /約700K.*約74%.*単価は変わらないが.*入力量に比例.*decide_compaction/);
    assert.doesNotMatch(opusCompact, /長文料金|\/model/);
});

function decided(args, success = true, toolCallId = "decide") {
    return [
        { type: "tool.execution_start", data: { toolName: "decide_compaction", toolCallId, arguments: args } },
        { type: "tool.execution_complete", data: { toolCallId, success } },
    ];
}

test("allow one focus rewrite in Astra's long window and respect the latest decision", (t) => {
    const run = fixture(t);
    const check = (events, fields) => run("context-advice", "", events, fields)?.additionalContext;
    const long = (tokens) => usage(tokens, 922000);
    const reached = [long(200000), review, long(230000)];
    const auto = check(reached);
    checkCompaction(auto);
    assert.match(auto, /約230K.*最後のツール呼び出しとして decide_compaction を1回.*原則は keep/);
    assert.match(auto, /needs_details.*議論の途中.*awaiting_user.*work_ending.*unclear.*compact.*focus.*400文字以内/);
    assert.match(auto, /400文字に収まらなければ⑤、④の順に削る/);
    assert.match(auto, /文字数超過.*場合だけ.*短く.*1回だけ再試行/);
    assert.match(auto, /予約できた場合だけ.*一文で伝え、コマンド名は書かない/);
    assert.match(auto, /使用量の説明は書かない.*再試行.*失敗.*手動.*\/compact/);
    assert.doesNotMatch(auto, /自動変更もしない|段落を分けて/);
    assert.match(check(reached, { prompt: "続けて" }), /別件なら \/new だけを案内して decide_compaction は呼ばない/);

    const after = (decision, tokens) => check([...reached, ...decision, long(232000), user, review, long(tokens)]);
    const keep = (keep_reason) => ({ action: "keep", reason: "判断", keep_reason });
    // Within the margin after needs_details, only a move to the next stage calls the tool, and only to compact.
    const nextStage = after(decided(keep("needs_details")), 259999);
    checkCompaction(nextStage);
    assert.match(nextStage, /約260K.*前回の decide_compaction では履歴を残す.*新しい話題や次の段階に移り.*場合だけ.*action=compact で1回.*keep を選ぶためには呼ばない/);
    assert.match(nextStage, /400文字以内.*1回だけ再試行.*予約できた場合だけ.*手動案内/);
    assert.match(nextStage, /継続作業に該当する場合だけ従う。作業を止めない。$/);
    assert.doesNotMatch(nextStage, /原則は keep|awaiting_user/);
    const full = after(decided(keep("needs_details")), 260000);
    assert.match(full, /原則は keep/);
    assert.doesNotMatch(full, /前回の decide_compaction/);
    const todo = (...shown) => run("handoff", "", [...reached, ...decided(keep("needs_details")), long(232000), user,
        ...shown, review, long(259999)], { toolName: "sql", toolArgs: { query } }).additionalContext;
    assert.match(todo(), /完了条件.*\n.*前回の decide_compaction/);
    assert.doesNotMatch(todo({ type: "hook.end", data: { output: { additionalContext: nextStage } } }), /decide_compaction/);
    for (const decision of [decided(keep("awaiting_user")), decided({ action: "compact", focus: "残す" })]) {
        assert.match(after(decision, 235000), /decide_compaction/);
    }
    const rejected = after(decided({ action: "compact", focus: "残す" }, false), 235000);
    checkCompaction(rejected);
    assert.match(rejected, /場合だけ \/compact を勧め.*長文枠を維持.*勝手に要約.*\/compact に半角スペース.*自動変更もしない/s);
    assert.doesNotMatch(rejected, /decide_compaction/);
    const overlong = decided({ action: "compact", focus: "あ".repeat(421) }, false, "first");
    const corrected = decided({ action: "compact", focus: "条件を残す" }, true, "retry");
    assert.match(after([...overlong, ...corrected], 235000), /decide_compaction/);
    assert.doesNotMatch(after([...overlong, ...decided({ action: "compact", focus: "あ".repeat(401) }, false)], 235000),
        /decide_compaction|再試行/);
    assert.match(after([...decided(keep("needs_details"), false), ...decided(keep("awaiting_user"))], 235000), /decide_compaction/);
    const child = decided(keep("needs_details")).map((e) => ({ ...e, agentId: "child" }));
    assert.match(after(child, 235000), /decide_compaction/);
});

test("scale the windows and thresholds to the cached catalog", (t) => {
    const run = fixture(t);
    const check = (...events) => run("context-advice", "", events)?.additionalContext;
    const haiku = (tokens, max = 936000) => usage(tokens, max, "claude-haiku-5.5");
    const sonnet = (tokens, max = 936000) => usage(tokens, max, "claude-sonnet-5");
    assert.equal(check(haiku(80000), review), undefined);
    assert.match(check(usage(700000, 952000, "claude-opus-5.5"), review), /decide_compaction/);
    mkdirSync(join(run.root, "cache"));
    writeFileSync(join(run.root, "cache", "context-windows.json"), JSON.stringify({ models: {
        "claude-haiku-5.5": { standard: 100000, priceJump: true },
        "claude-sonnet-5": { standard: 200000, priceJump: false },
        "broken": { standard: "200000", priceJump: false },
    } }));
    assert.match(check(haiku(60000, 100000), review), /約60%.*\/compact.*\/model/);
    assert.match(check(sonnet(98000, 190000), review, sonnet(115000, 190000)), /約52%から約61%.*\/model/);
    assert.equal(check(haiku(69999), review), undefined);
    assert.match(check(haiku(69999), review, haiku(70000)), /約70K.*長文料金の境界は100K/);
    assert.match(check(haiku(80000), review), /約80K.*長文料金の境界まで約20K.*decide_compaction/);
    const needsDetails = decided({ action: "keep", reason: "判断", keep_reason: "needs_details" });
    const kept = (tokens) => check(sonnet(165000), review, sonnet(170000), ...needsDetails, sonnet(171000), user, review, sonnet(tokens));
    assert.match(kept(189999), /前回の decide_compaction.*action=compact/);
    assert.match(kept(190000), /単価は変わらないが.*原則は keep/);
    for (const model of ["gpt-6.3-astra", "claude-opus-5.5", "broken"]) {
        assert.equal(check(usage(700000, 952000, model), review), undefined);
    }
    // A cache without a valid entry falls back to the built-in windows.
    writeFileSync(join(run.root, "cache", "context-windows.json"), JSON.stringify({ models: [] }));
    assert.match(check(usage(700000, 952000, "claude-opus-5.5"), review), /decide_compaction/);
    assert.equal(check(haiku(80000), review), undefined);
});

test("skip a stop hook's retry of the reply", (t) => {
    const run = fixture(t);
    const reason = "返信を日本語で書き直す。";
    const block = { type: "hook.end", data: { hookType: "agentStop", output: { decision: "block", reason } } };
    const retry = { type: "user.message", data: { content: reason, delivery: "queued" } };
    const high = [usage(188431), review];
    const typed = (content) => ({ type: "user.message", data: { content } });
    assert.equal(run("context-advice", "", [...high, block, retry], { prompt: reason }), undefined);
    assert.equal(run("context-advice", "", [...high, block], { prompt: reason }), undefined);
    const next = [...high, block, retry, typed("次の依頼")];
    assert.match(run("context-advice", "", next, { prompt: "次の依頼" }).additionalContext, /\/compact/);
    const copied = [...high, block, typed("別の依頼"), typed(reason)];
    assert.match(run("context-advice", "", copied, { prompt: reason }).additionalContext, /\/compact/);
});

test("check for a new topic on human prompts independently of continuing work", (t) => {
    const run = fixture(t);
    const check = (...events) => run("context-advice", "", events, { prompt: "別件を調べたい" })?.additionalContext;
    assert.equal(check(usage(100000)), undefined);
    const long = check(usage(310000, 922000), review);
    assert.match(long, /\/compact[\s\S]*\/new.*新しいセッション.*引き継がず/);
    assert.match(long, /別件なら \/new だけ.*継続作業ならコンテキスト/);
    assert.doesNotMatch(long, /\/model/);
    const high = [usage(188431), review];
    assert.match(check(...high), /\/compact.*\/model.*\n.*\/new/);
    const expanded = check(...high, message("長文枠は /model で選べるのだ。"));
    assert.match(expanded, /\/new/);
    assert.doesNotMatch(expanded, /\/model|\/compact/);
    const summarized = check(...high, message("```text\n/compact 配備済みの対象と承認待ちの変更を区別して残す。\n```"));
    assert.match(summarized, /\/new/);
    assert.doesNotMatch(summarized, /\/model|\/compact|引数/);
    const separate = check(...high, message("別件は /new で始めるのだ。"));
    assert.match(separate, /\/compact.*\/model/);
    assert.doesNotMatch(separate, /\/new/);
});

test("skip background notifications and their TODO updates, but keep the handoff", (t) => {
    const run = fixture(t);
    const prompt = "<system_notification>\nAgent finished\n</system_notification>";
    const recent = [usage(190000), review];
    assert.equal(run("context-advice", "", recent, { prompt }), undefined);
    const notice = { type: "hook.start", data: { hookType: "userPromptSubmitted", input: { prompt } } };
    const done = { toolName: "sql", toolArgs: { query } };
    const events = [user, ...recent, notice];
    const result = run("handoff", "", events, done).additionalContext;
    assert.match(result, /完了条件/);
    assert.doesNotMatch(result, /\/compact|\/model|\/new/);
    assert.doesNotMatch(run("handoff", "", recent, done).additionalContext, /\/compact|\/model|\/new/);
    assert.match(run("handoff", "", [...events, user], done).additionalContext, /\/model/);
});

test("do not reuse stale measurements or repeat recent advice", (t) => {
    const run = fixture(t);
    const events = [usage(175000), review];
    const advice = run("context-advice", "", events);
    for (const boundary of [
        usage(600000, 922000), usage(700000, 952000, "claude-opus-5.5"),
        usage(180000, 272000, "other"), usage(180000, 272000, "gpt-6.3-astra", "fork"),
        { type: "session.model_change", data: { contextTier: "long_context" } },
        { type: "session.resume", data: { selectedModel: "claude-opus-5.5" } },
        { type: "session.truncation", data: {} },
        { type: "session.context_cleared", data: {} },
        message("次は /model で長文枠を選べるのだ。"),
        message("次は /model で長文枠を選べるのだ。", { toolRequests: [request] }),
    ]) {
        assert.equal(run("context-advice", "", [...events, boundary]), undefined);
    }
    // A compaction also resets the window, leaving only the reminder to look up what the summary lacks.
    for (const boundary of [
        { type: "session.compaction_start", data: {} },
        { type: "session.compaction_complete", data: { success: true } },
    ]) {
        const reference = run("context-advice", "", [...events, boundary]).additionalContext;
        assert.match(reference, /^要約に無い条件/);
        assert.doesNotMatch(reference, /\/model|\/compact/);
    }
    const notAdvice = [message("結果は [zip](/dir/model-benchmark.zip) と [log](/compact.log) と https://example.org/models にあるのだ。"),
        { type: "hook.end", data: { output: advice } }, user];
    assert.match(run("context-advice", "", [...events, ...notAdvice]).additionalContext, /\/model/);
});

test("keep earlier advice separate from the recent growth sample", (t) => {
    const run = fixture(t);
    const earlier = message("次は `/model` で長文枠を選べるのだ。");
    const recent = [...Array(17).fill(usage(170000)), review];
    assert.equal(run("context-advice", "", [earlier, ...recent]), undefined);
    const reset = { type: "session.context_cleared", data: {} };
    assert.match(run("context-advice", "", [earlier, reset, ...recent]).additionalContext, /\/model/);
});

test("reconsider the active window after expansion and successful compaction", (t) => {
    const run = fixture(t);
    const expanded = [message("要約は /compact、拡大は /model で選べるのだ。"),
        { type: "session.model_change", data: { contextTier: "long_context" } }];
    const high = [usage(600000, 922000), review];
    const check = (...events) => run("context-advice", "", [...expanded, ...events])?.additionalContext;
    assert.match(check(...high), /\/compact/);
    const completed = [...high, message("要約には /compact を使えるのだ。"),
        { type: "session.compaction_complete", data: { success: true } }];
    assert.doesNotMatch(check(...completed, usage(200000, 922000), review), /\/compact/);
    assert.match(check(...completed, ...high), /\/compact/);
});

test("cancelled compaction keeps the window, but pending compaction does not prompt", (t) => {
    const run = fixture(t);
    const attempt = { compactionAttemptId: "first" };
    const start = { type: "session.compaction_start", data: attempt };
    const cancelled = { type: "session.compaction_complete", data: { ...attempt, success: false } };
    const before = [usage(175000), review, start];
    assert.match(run("context-advice", "", [...before, cancelled]).additionalContext, /\/model/);
    assert.doesNotMatch(run("context-advice", "", [...before, cancelled]).additionalContext, /要約に無い/);
    assert.doesNotMatch(run("context-advice", "", [...before, usage(190000), review]).additionalContext, /\/model|\/compact/);
});

test("judge the window right after a resume from the latest resumed model and tier", (t) => {
    const run = fixture(t);
    const prompt = "次はどうする？";
    const check = (...events) => run("context-advice", "", events, { prompt })?.additionalContext;
    const long = (tokens) => usage(tokens, 922000);
    const resume = (selectedModel, contextTier = "long_context") => (
        { type: "session.resume", data: { selectedModel, contextTier } });
    const submitted = { type: "hook.start", data: { hookType: "userPromptSubmitted", input: { prompt } } };
    const before = [long(300000), review, long(312656)];
    assert.match(check(...before, resume("gpt-6.3-astra"), submitted), /約313K.*原則は keep/);
    assert.match(check(...before, resume("auto", null), resume("gpt-6.3-astra"), submitted), /原則は keep/);
    // An automatic model choice may switch models, so it stays conservative.
    for (const latest of [resume("auto", null), resume("auto"), resume(undefined), resume("claude-opus-5.5")]) {
        assert.equal(check(...before, resume("gpt-6.3-astra"), latest, submitted), undefined);
    }
    const changed = { type: "session.model_change", data: { contextTier: "long_context" } };
    assert.equal(check(...before, resume("gpt-6.3-astra"), changed, submitted), undefined);
    // An explicit model without a tier resumes in its default window.
    const mismatched = check(...before, resume("gpt-6.3-astra", null), submitted);
    assert.match(mismatched, /\/new/);
    assert.doesNotMatch(mismatched, /decide_compaction|\/compact|\/model/);
    assert.match(check(usage(190000), review, resume("gpt-6.3-astra", null), submitted), /約70%.*\/compact.*\/model/);
    assert.doesNotMatch(check(usage(190000), review, resume("gpt-6.3-astra"), submitted), /\/compact|\/model/);
});

test("remind once after a compaction how to look up what the summary lacks", (t) => {
    const run = fixture(t);
    const check = (events, fields = { prompt: "続けて" }) => run("context-advice", "", events, fields)?.additionalContext;
    const attempt = (id, success = true) => [
        { type: "session.compaction_start", data: { compactionAttemptId: id } },
        { type: "session.compaction_complete", data: { compactionAttemptId: id, success } },
    ];
    const typed = { type: "user.message", data: { content: "続けて" } };
    const reply = message("要約後の返信なのだ。");
    const high = [usage(600000, 922000), review];
    const compacted = [...high, ...attempt("first")];
    const reference = check(compacted);
    assert.match(reference, /^要約に無い条件・例外・原文・承認範囲が今回の依頼に必要なら.*推測せずに確かめる/);
    assert.match(reference, /session_store_sql.*依頼・最終返信・要約だけ.*直近の会話はまだ無い.*MATCH でなく LIKE.*ILIKE/);
    assert.ok(reference.includes(`${join(run.root, "session-state", "test", "events.jsonl")} を grep や jq`));
    const shown = { type: "hook.end", data: { output: { additionalContext: reference } } };
    assert.equal(check([...compacted, shown, typed, reply]), undefined);
    assert.match(check([...compacted, ...attempt("failed", false)]), /^要約に無い条件/);
    assert.doesNotMatch(check([...high, ...attempt("failed", false)]), /要約に無い/);
    // A prompt during a compaction gets it once, and so does the reply to the prompt that preceded a model switch's compaction.
    const [start, complete] = attempt("second");
    assert.match(check([...high, start]), /^要約に無い条件/);
    assert.equal(check([...high, start, shown, typed, complete, reply]), undefined);
    const other = { type: "hook.end", data: { output: { additionalContext: "別の案内" } } };
    assert.match(check([...high, other, typed, start, complete, reply]), /^要約に無い条件/);
    const sessionStart = { type: "session.start", data: {} };
    const truncation = { type: "session.truncation", data: {} };
    const olderMessages = Array(4).fill(typed);
    assert.match(check([sessionStart, ...olderMessages, complete]), /^要約に無い条件/);
    assert.match(check([sessionStart, start, truncation, complete]), /^要約に無い条件/);
    const earlierMark = { type: "hook.end", data: { output: { additionalContext: reference } } };
    assert.match(check([sessionStart, earlierMark, complete]), /^要約に無い条件/);
    const failedId = { type: "session.compaction_complete", data: { compactionAttemptId: "failed", success: false } };
    assert.equal(check([
        { type: "session.compaction_start", data: { compactionAttemptId: "orphan" } },
        failedId,
    ]), undefined);
    const olderSuccess = [
        { type: "session.compaction_start", data: { compactionAttemptId: "success" } },
        { type: "session.compaction_complete", data: { compactionAttemptId: "success", success: true } },
        failedId,
    ];
    assert.match(check([...olderSuccess]), /^要約に無い条件/);
    // Notifications get no reminder and do not use up the three prompts.
    assert.equal(check(compacted, { prompt: "<system_notification>\nAgent finished\n</system_notification>" }), undefined);
    const notified = { type: "system.notification", data: {} };
    assert.match(check([...compacted, ...Array(3).fill([typed, reply]).flat(), notified, reply]), /^要約に無い条件/);
    assert.equal(check([...compacted, ...Array(4).fill([typed, reply]).flat()]), undefined);
    assert.equal(check([...compacted, { type: "session.context_cleared", data: {} }]), undefined);
    // TODO checks leave it to handoff.mjs, which marks it for the next prompt.
    const done = { toolName: "sql", toolArgs: { query } };
    assert.doesNotMatch(run("handoff", "", [...compacted, typed, ...high], done).additionalContext, /要約に無い/);
});

test("add advice at a TODO transition without replacing the handoff", (t) => {
    const run = fixture(t);
    const events = [user, usage(175000), { type: "tool.execution_start", data: {
        toolName: "sql", arguments: { query },
    } }];
    const done = { toolName: "sql", toolArgs: { query } };
    const result = run("handoff", "", events, done);
    assert.match(result.additionalContext, /完了条件.*\n.*約64%.*\/compact.*\/model/);
    assert.match(result.additionalContext, focusAdvice);
    assert.doesNotMatch(result.additionalContext, /GitLab|\/new/);
    const previous = { type: "hook.end", data: { output: result } };
    assert.doesNotMatch(run("handoff", "", [...events, previous], done).additionalContext, /\/compact|\/model/);
    const long = run("handoff", "", [user, usage(600000, 922000), review], done).additionalContext;
    assert.match(long, /完了条件.*\n.*約65%.*\/compact/);
    assert.doesNotMatch(long, /\/model|\/new/);
    const unrelated = { type: "hook.end", data: { output: { additionalContext: {} } } };
    assert.match(run("handoff", "", [...events, unrelated], done).additionalContext, /完了条件/);
});

test("remind after a completion update and the first TODO check after compaction", (t) => {
    const run = fixture(t);
    const compact = { type: "session.compaction_complete", data: { success: true } };
    const post = (events, statement) => run("handoff", "", events, {
        toolName: "sql", toolCallId: "read", toolArgs: { query: statement },
    });
    const read = "SELECT * FROM todos";
    const current = message("", { toolRequests: [{ name: "sql", toolCallId: "read", arguments: { query: read } }] });
    assert.match(post([sql], query)?.additionalContext, /完了条件/);
    const resumed = post([compact, current], read)?.additionalContext;
    assert.match(resumed, /圧縮.*要約に無い条件.*session_store_sql.*events\.jsonl/);
    const marked = [compact, current, { type: "hook.end", data: { output: { additionalContext: resumed } } }];
    assert.equal(run("context-advice", "", marked, { prompt: "続けて" }), undefined);
    assert.equal(run("context-advice", "", [compact, current], { prompt: "続けて" }).additionalContext.indexOf("要約に無い条件"), 0);
    const anonymous = { toolName: "sql", toolArgs: { query: read } };
    assert.match(run("handoff", "", [compact, current], anonymous)?.additionalContext, /圧縮/);
    assert.equal(run("handoff", "", [compact, sql, success, current], anonymous), undefined);
    assert.match(run("handoff", "", [], {
        sessionId: "missing", toolCallId: "update", toolArgs: { query },
    })?.additionalContext, /完了条件/);
    assert.equal(post([compact, sql, success, current], read), undefined);
    assert.equal(post([compact, user, current], read), undefined);
    assert.equal(post([compact], "SELECT 1"), undefined);
    assert.equal(post([{ ...compact, data: { success: false } }], read), undefined);
});

test("catch a missing handoff after a local completion, not a backlog or an explicit pause", (t) => {
    const run = fixture(t);
    const complete = message("", { toolRequests: [{ name: "task_complete", toolCallId: "end" }] });
    const report = "実装を完了したのだ。バックエンドはまだ未配備なのだ。配備後に評価するのだ。";
    const stop = (events, text = report, fields = {}) =>
        run("reply-language", "stop", [user, ...events, message(text)], { stopReason: "end_turn", ...fields });
    assert.match(stop([sql, success, complete])?.reason, /次の行動/);
    const decision = message("", { toolRequests: [{ name: "decide_compaction", toolCallId: "decide" }] });
    assert.match(stop([sql, success, decision])?.reason, /次の行動/);
    for (const tip of ["次は `/model` で長文枠を選べるのだ。", "要約には `/compact` がおすすめなのだ。", "別件には /new がおすすめなのだ。"]) {
        assert.equal(stop([sql, success], report + tip)?.decision, "block");
        assert.equal(stop([sql, success], report + "次はきみの承認が必要なのだ。" + tip), undefined);
    }
    assert.equal(stop([sql, success], "実装は完了したのだ。")?.decision, "block");
    assert.equal(stop([sql, success], report, { stop_hook_active: true }), undefined);
    assert.equal(stop([sql, success], report, { stopReason: "cancelled" }), undefined);
    assert.equal(stop([sql, success], report + "次はきみの承認が必要なのだ。"), undefined);
    assert.equal(stop([sql, success], report + "配備は今回は保留なのだ。"), undefined);
    assert.equal(stop([sql, success, user]), undefined);
    assert.equal(stop([sql, success, call]), undefined);
    assert.equal(stop([sql]), undefined);
    assert.equal(stop([sql, { ...success, data: { ...success.data, result: { content: "0 row(s) updated." } } }]), undefined);
    assert.equal(stop([], report), undefined);
});

test("recognize pending publication in an English completion even after a TODO read", (t) => {
    const run = fixture(t);
    const update = "UPDATE todos SET status='done',description='Not pushed; publication requires approval.' WHERE id='demo'";
    const request = (id, query) => message("", { toolRequests: [{ name: "sql", toolCallId: id, arguments: { query } }] });
    const events = [user, request("update", update), success, request("read", "SELECT * FROM todos"),
        { type: "tool.execution_complete", data: { toolCallId: "read", success: true } }];
    const report = "実装とレビューが完了したのだ。MR はまだ公開していないのだ。";
    assert.equal(run("reply-language", "stop", [...events, message(report)])?.decision, "block");
    const approval = "公開はきみの承認待ちなのだ。承認後にボクが送信するのだ。";
    assert.equal(run("reply-language", "stop", [...events, message(report + approval)]), undefined);
});

test("only a directly dependent, outstanding approval warrants another reply", (t) => {
    const run = fixture(t, `
        CREATE TABLE todos (id TEXT PRIMARY KEY, status TEXT, description TEXT);
        CREATE TABLE todo_deps (todo_id TEXT, depends_on TEXT);
        INSERT INTO todos VALUES ('check','done',NULL), ('plan','done',NULL), ('other','done',NULL),
            ('release','blocked','適用と push は未承認。'), ('old','done','未承認。'), ('review','pending',NULL);
        INSERT INTO todo_deps VALUES ('release','check'), ('old','plan'), ('review','plan');
    `);
    const stop = (ids, text) => {
        const query = `UPDATE todos SET status='done' WHERE id IN (${ids})`;
        const update = message("", { toolRequests: [{ name: "sql", toolCallId: "update", arguments: { query } }] });
        return run("reply-language", "stop", [user, update, success, message(text)]);
    };
    const report = "表示名を統一したのだ。実機にはまだ適用していないのだ。";
    assert.equal(stop("'plan','check'", report)?.decision, "block");
    assert.equal(stop("'plan'", report), undefined);
    assert.equal(stop("'other'", report), undefined);
    assert.equal(stop("'check'", report + "今回は保留なのだ。"), undefined);
    const result = run("handoff", "", [user], {
        toolName: "sql", toolArgs: { query: "UPDATE todos SET status='done' WHERE id='check'" },
    });
    assert.match(result.additionalContext, /未完了.*承認待ち/);
});

test("notify only the current main reply through a private socket", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "notify-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const received = [];
    const server = createServer((socket) => {
        socket.once("data", (line) => {
            received.push(JSON.parse(line).params.body);
            socket.end("{}\n");
        });
    });
    server.listen(join(root, "test.sock"));
    await once(server, "listening");
    t.after(() => server.close());
    const notify = async (name, events, stop_reason = "end_turn") => {
        mkdirSync(join(root, name));
        const path = join(root, name, "events.jsonl");
        writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n"));
        const child = spawn("sh", [join(import.meta.dirname, "session-notify.sh")], {
            cwd: root, env: { PATH: process.env.PATH, HERDR_ENV: "1", HERDR_SOCKET_PATH: "test.sock", TMPDIR: root },
        });
        child.stdin.end(JSON.stringify({ transcript_path: path, session_id: name, timestamp: Date.now(), stop_reason }));
        const [code] = await once(child, "close");
        assert.equal(code, 0);
    };
    const old = { ...message("stale"), timestamp: Date.now() - 60000 };
    await Promise.all([
        notify("current", [user, message("answer"), { ...message("other"), agentId: "sub" }]),
        notify("old", [old]),
        notify("cancel", [message("cancelled")], "cancelled"),
        notify("previous", [message("previous answer"), user]),
        notify("progress", [user, prose("progress")]),
        notify("tool", [user, message("tool", { toolRequests: [request] })]),
    ]);
    assert.deepEqual(received, ["answer"]);
});
