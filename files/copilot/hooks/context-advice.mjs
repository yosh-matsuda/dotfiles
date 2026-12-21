import { MAX_FOCUS, readWindows, thresholds } from "./context-windows.mjs";
import { mainEvents, runHook, sessionLog } from "./transcript.mjs";

const TYPES = /"(?:session\.(?:usage_record|compaction_start|compaction_complete|truncation|context_cleared|model_change|resume|start)|assistant\.message|user\.message|tool\.execution_(?:start|complete)|hook\.end|userPromptSubmitted)"/;
const RETRY_TYPES = /"(?:user\.message|hook\.end)"/;
const WORK = new Set(["ask_user", "task", "read_agent", "apply_patch", "edit", "session_store_sql"]);
const PREFIX = "同じ作業がまだ続く場合だけ、";
const LONG_REVIEW = "長文枠の必要性を確認する";
// The auto-compact extension provides this tool and shares the thresholds in context-windows.mjs.
const DECIDE = "decide_compaction";
const RETAIN = "次の作業に必要な情報を特定する。条件・例外・依存関係、判断の経緯や原文を引き続き参照するなら履歴を残す。"
    + "案や仮説の比較中、原因の調査中、必要な情報の再取得ができない場合や多くの時間や費用がかかる場合も履歴を残す。";
const COMPACT_WHEN = RETAIN + "回答待ち、作業終了時、判断に迷う場合も履歴を残す。"
    + "要約を選ぶのは、作業が自然な区切りに達し、要約と手元のファイルだけで必要な情報を復元して次も同じ判断ができる場合だけ。";
const FOCUS = "要約の指示は次の作業に必要な論点に絞る。目的・制約、決定や見送りの理由、完了事項・残作業・承認待ちを考慮する。"
    + "実施済み・提案・未確認を区別し、仕様の条件には例外と境界値を、未解決の仮説には検証結果を添える。"
    + "検証済みの数値には対象範囲・期間・母数・単位・比較対象を分かる範囲で添える。再取得できない情報を優先し、再取得できるものは参照先を残す。秘密情報は含めない。";
const MANUAL_FOCUS = "手動要約を勧めるときだけ、今の会話に即して何を残すかを短い日本語の引数にする。"
    + "この返信で /compact に半角スペースと引数を続け、貼り付け用のコードブロックに1行で示す。"
    + "追加のモデル呼び出しはしない。実行はユーザーに任せる。";
const MANUAL_LONG = "要約の条件を満たす場合だけ /compact を勧め、それ以外は長文枠を維持する。勝手に要約を実行しない。" + MANUAL_FOCUS;
const AUTO_LONG = `依頼への対応を終えたら、最後のツール呼び出しとして ${DECIDE} を1回呼び、この区切りで要約するかを判断する。`
    + "原則は keep。履歴が必要なら needs_details、ユーザーの回答を待つなら awaiting_user、"
    + "作業がここで終わるなら work_ending、判断できなければ unclear を選ぶ。"
    + `要約の条件を満たす場合だけ action を compact にし、focus に今の会話に即した要約の指示を${MAX_FOCUS}文字以内の日本語で書く。`
    + `初回の focus の文字数超過で書き直しを求められた場合だけ、要点を残して短く書き直し、同じ返信で ${DECIDE} を1回だけ再試行する。`
    + "予約できた場合だけ、返信の最後に、応答の終了後に会話を自動で要約することを一文で伝え、コマンド名は書かない。"
    + "使用量の説明は書かない。"
    + `${DECIDE} が無い場合、ほかの理由で拒否された場合、再試行に失敗した場合は、予約がなければ次の手動案内に切り替える。` + MANUAL_LONG;
const SAMPLE = 16;
const NOTIFICATION = /^\s*<system_notification>/;
const COMPACT = /(?<![\w./-])\/compact(?![\w./-])/;
const MODEL = /(?<![\w./-])\/model(?![\w./-])/;
const NEW = /(?<![\w./-])\/new(?![\w./-])/;

export function mentionsContextCommand(text) {
    return typeof text === "string" && (COMPACT.test(text) || MODEL.test(text) || NEW.test(text));
}

function windowAdvice({ inputTokens, maxPromptTokens }, window, oldest, mentionedModel, reviewedLongContext, decision) {
    const percent = (tokens) => `約${Math.round(tokens * 100 / maxPromptTokens)}%`;
    if (maxPromptTokens > window.standard) {
        const boundary = window.standard;
        const { review, compact, margin } = thresholds(boundary);
        const used = `長文コンテキストの使用量が約${Math.round(inputTokens / 1000)}Kトークン（${percent(inputTokens)}）`;
        const flatPrice = `既定枠${boundary / 1000}Kを超えても単価は変わらないが、1回あたりの費用は入力量に比例して増える。`;
        if (inputTokens >= compact) {
            if (decision?.needsDetails && inputTokens < decision.tokens + margin) {
                return;
            }
            const remaining = boundary - inputTokens;
            const billing = !window.priceJump ? flatPrice
                : remaining > 0 ? `長文料金の境界まで約${Math.round(remaining / 1000)}Kトークン。`
                    : `長文料金の境界${boundary / 1000}Kを超えている。`;
            const auto = !decision?.failed;
            return { auto, text: PREFIX + used + "で、" + billing + COMPACT_WHEN + FOCUS + (auto ? AUTO_LONG : MANUAL_LONG) };
        }
        if (!reviewedLongContext && inputTokens >= review && oldest < review) {
            return { text: PREFIX + used + "に達した。"
                + (window.priceJump ? `長文料金の境界は${boundary / 1000}K。` : flatPrice)
                + `${LONG_REVIEW}。` + RETAIN
                + "ここでは必要性の確認にとどめ、まだ要約やコマンドを提案しない。" };
        }
        return;
    }
    const growing = inputTokens - oldest >= maxPromptTokens * 0.08;
    if (mentionedModel || inputTokens < maxPromptTokens * (growing ? 0.5 : 0.6)) {
        return;
    }
    const usage = growing
        ? `コンテキストの使用率が直近で${percent(oldest)}から${percent(inputTokens)}に増えた。`
        : `現在のコンテキストの使用率は${percent(inputTokens)}。`;
    return { text: PREFIX + "使用率と選び方を伝える。短い確認や仕上げだけなら省く。" + usage + COMPACT_WHEN
        + "次の二つの選択肢を示す。条件を満たすなら /compact で会話を要約して空きを増やせる。"
        + "履歴が必要な場合や迷う場合は、/model で同じモデルのコンテキストサイズを大きくすると、自動要約までの余裕が増える。"
        + FOCUS + MANUAL_FOCUS };
}

// A stop hook's block reason comes back as a queued user message and runs this hook again.
function isStopHookRetry(path, prompt) {
    for (const { type, data } of mainEvents(path, RETRY_TYPES, 1024 * 1024)) {
        if (type === "user.message" && data?.content?.trim() !== prompt) {
            return false;
        }
        const reason = type === "hook.end" && data?.hookType === "agentStop"
            && data.output?.decision === "block" && data.output.reason;
        if (typeof reason === "string" && reason.trim()) {
            return prompt.includes(reason.trim());
        }
    }
    return false;
}

function adviceForSession(path, sessionId, afterTool, checkTopic) {
    const windows = readWindows();
    let latest;
    let oldest;
    let calls = 0;
    let needsUser = afterTool;
    let checkWindow = true;
    let mentionedModel = false;
    let reviewedLongContext = false;
    let hasWork = false;
    let decision;
    const results = new Map();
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
            && latest.maxPromptTokens <= windows.get(latest.model).standard) {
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
        // Only the latest decision counts. A rejection falls back to manual advice until the next boundary.
        if (!decision && type === "tool.execution_complete") {
            results.set(data.toolCallId, data.success === true);
        }
        if (!decision && type === "tool.execution_start" && data.toolName === DECIDE) {
            const succeeded = results.get(data.toolCallId) === true;
            decision = {
                failed: !succeeded,
                needsDetails: succeeded && data.arguments?.action === "keep"
                    && data.arguments.keep_reason === "needs_details",
            };
        } else if (decision?.needsDetails && decision.tokens === undefined && type === "session.usage_record"
            && data.usage?.interactionType === "conversation-agent"
            && data.usage.accounting?.sourceSessionId === sessionId) {
            decision.tokens = data.usage.inputTokens;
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
        // Models without a larger long-context tier get no advice.
        const window = windows.get(u.model);
        if (u.accounting?.sourceSessionId !== sessionId || !Number.isSafeInteger(u.inputTokens)
            || !window || !Number.isSafeInteger(u.maxPromptTokens)
            || u.inputTokens < 0 || u.inputTokens > u.maxPromptTokens) {
            break;
        }
        if (latest && (u.model !== latest.model || u.maxPromptTokens !== latest.maxPromptTokens)) {
            // Without a model-change event, recent tools may belong to the previous window.
            checkWindow = false;
            break;
        }
        latest ??= u;
        if (latest.inputTokens < Math.min(window.standard, latest.maxPromptTokens) * 0.5) {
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
    const tip = checkWindow && hasWork
        && windowAdvice(latest, windows.get(latest.model), oldest, mentionedModel, reviewedLongContext, decision);
    if (tip) {
        advice.push(tip.text);
    }
    if (checkTopic) {
        advice.push("以前の判断や結果が不要な別件を本格的に始める場合だけ、/new を勧める。"
            + "新しいセッションなら、これまでの長いやり取りを引き継がずに、新しい作業にコンテキストを使えると伝える。"
            + "短い寄り道なら省く。");
    }
    if (!advice.length) {
        return;
    }
    if (tip?.auto) {
        const routing = checkTopic
            ? `同じ作業か別件かを判断し、別件なら /new だけを案内して ${DECIDE} は呼ばない。継続作業ならコンテキストの指示に従う。`
                + "/new は最初の進捗報告か回答で、作業報告と段落を分けて簡潔に伝える。"
            : "継続作業に該当する場合だけ従う。";
        return advice.join("\n") + "\n" + routing + "作業を止めない。";
    }
    const routing = checkTopic
        ? "同じ作業か別件かを判断し、別件なら /new だけを案内する。継続作業ならコンテキストの案内を使う。"
        : "継続作業に該当する場合だけ案内する。";
    return advice.join("\n") + "\n" + routing
        + "最初の進捗報告か回答で、作業報告と段落を分けて簡潔に伝える。"
        + "説明文では作業内容を列挙しない。形式指定や提案済みの場合は省く。作業を止めず、自動変更もしない。";
}

export function contextAdvice(input) {
    if (NOTIFICATION.test(input.prompt)) {
        return;
    }
    const path = sessionLog(input);
    if (!path) {
        return;
    }
    const prompt = input.prompt?.trim();
    if (prompt && isStopHookRetry(path, prompt)) {
        return;
    }
    const afterTool = (input.toolName ?? input.tool_name) === "sql";
    const checkTopic = !afterTool && Boolean(prompt);
    const advice = adviceForSession(path, input.sessionId ?? input.session_id, afterTool, checkTopic);
    if (advice) {
        return { additionalContext: advice };
    }
}

await runHook(import.meta.url, contextAdvice);
