// Read the main agent's current response from the Copilot event log.
import { closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, normalize } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const MIB = 1024 * 1024;

export function parse(value) {
    return typeof value === "string" ? JSON.parse(value) : value;
}

// A nonzero exit from a preToolUse hook denies the tool.
export async function runHook(url, check) {
    try {
        if (!process.argv[1] || realpathSync(process.argv[1]) !== fileURLToPath(url)) {
            return;
        }
        const input = parse(readFileSync(0, "utf8") || "{}");
        if (!isSubagent(input)) {
            const output = await check(input, process.argv[2]);
            if (output) {
                process.stdout.write(JSON.stringify(output));
            }
        }
    } catch (error) {
        if (error.code !== "ENOENT") {
            console.error(`${basename(fileURLToPath(url))}: ${error.code ?? error.name}`);
        }
    }
}

export function isSubagent(input) {
    return Boolean(input.agentId || input.agent_id || input.parentAgentId || input.parent_agent_id);
}

export function sessionLog(input) {
    const id = input.sessionId ?? input.session_id;
    if (isSubagent(input) || typeof id !== "string" || !/^[\w-]+$/.test(id)) {
        return undefined;
    }
    const home = process.env.COPILOT_HOME || join(homedir(), ".copilot");
    return join(home, "session-state", id, "events.jsonl");
}

// Keep bytes across block boundaries: a block can start inside a UTF-8 character.
function* lines(path, limit) {
    const fd = openSync(path, "r");
    try {
        let end = fstatSync(fd).size;
        const start = Math.max(0, end - limit);
        let rest = Buffer.alloc(0);
        while (end > start) {
            const size = Math.min(end - start, 64 * 1024);
            end -= size;
            const block = Buffer.alloc(size);
            if (readSync(fd, block, 0, size, end) !== size) {
                return;
            }
            const first = block.indexOf(10);
            if (first < 0) {
                rest = Buffer.concat([block, rest]);
                continue;
            }
            const tail = Buffer.concat([block.subarray(first + 1), rest]);
            yield* tail.toString("utf8").split("\n").reverse();
            rest = block.subarray(0, first);
        }
        if (start === 0) {
            yield rest.toString("utf8");
        }
    } finally {
        closeSync(fd);
    }
}

export function* mainEvents(path, types, limit) {
    for (const line of lines(path, limit)) {
        if (!types.test(line)) {
            continue;
        }
        let event;
        try {
            event = JSON.parse(line);
        } catch {
            // The CLI may still be writing the last line.
            continue;
        }
        if (event.agentId || event.data?.parentToolCallId) {
            continue;
        }
        yield event;
    }
}

export function* turnEvents(path, limit = MIB) {
    const types = /"(?:assistant\.message|user\.message|tool\.execution_complete|session\.compaction_complete)"/;
    for (const event of mainEvents(path, types, limit)) {
        if (event.type === "user.message") {
            return;
        }
        yield event;
    }
}

// The CLI can flush the message after the hook starts.
async function waitFor(read) {
    for (const delay of [0, 16, 32, 64, 128, 250, 250, 250, 250, 250, 250, 250]) {
        if (delay) {
            await sleep(delay);
        }
        const result = read();
        if (result) {
            return result;
        }
    }
}

function sameResponse(a, b) {
    return a.apiCallId && a.apiCallId === b.apiCallId
        && a.interactionId === b.interactionId && a.turnId === b.turnId;
}

function readPending(path, tool, callId, denialMark) {
    const completed = new Set();
    let request;
    let text = "";
    let denied = false;
    let collect = true;
    for (const { type, data } of turnEvents(path, denialMark ? 4 * MIB : MIB)) {
        if (type === "tool.execution_complete") {
            completed.add(data.toolCallId);
            denied ||= Boolean(denialMark && data.error?.message?.includes(denialMark));
            collect = false;
        } else if (type === "assistant.message") {
            if (!request) {
                if (!data.toolRequests?.some((r) => r.name === tool && (!callId || callId === r.toolCallId)
                    && !completed.has(r.toolCallId))) {
                    return undefined;
                }
                request = data;
                text = data.content || "";
                collect = Boolean(data.apiCallId) && data.chunkIndex !== 0;
            } else if (collect && sameResponse(request, data) && !data.toolRequests?.length) {
                if (data.phase === "commentary" && data.content) {
                    text = data.content + (text ? "\n" + text : "");
                }
                collect = data.chunkIndex !== 0;
            } else {
                collect = false;
            }
        }
        if (request && (denied || (!collect && !denialMark))) {
            break;
        }
    }
    return request && { text, denied };
}

export async function pendingMessage(input, tool, denialMark) {
    const path = sessionLog(input);
    if (!path || !tool) {
        return undefined;
    }
    return waitFor(() => readPending(path, tool, input.toolCallId ?? input.tool_use_id, denialMark));
}

function millis(value) {
    return typeof value === "number" ? value : Date.parse(value);
}

export async function finalReply(input) {
    const path = input.transcriptPath ?? input.transcript_path;
    const id = input.sessionId ?? input.session_id;
    const reason = input.stopReason ?? input.stop_reason;
    if (!path || isSubagent(input) || input.stop_hook_active || input.stopHookActive
        || (reason && reason !== "end_turn") || (id && basename(dirname(normalize(path))) !== id)) {
        return undefined;
    }
    const stop = millis(input.timestamp);
    const reference = Number.isFinite(stop) ? stop : Date.now();
    return waitFor(() => {
        for (const { type, data, timestamp } of turnEvents(path)) {
            if (type !== "assistant.message") {
                continue;
            }
            const time = millis(timestamp);
            if (data.toolRequests?.length || data.phase === "commentary" || !Number.isFinite(time)
                || Math.abs(reference - time) > 5000) {
                return undefined;
            }
            if (data.content?.trim()) {
                return data.content;
            }
        }
    });
}
