#!/bin/sh
# Herdr tracks one agent state per pane and infers it from the visible screen, so
# sessions running behind the current one in the same Copilot process never notify.
# This hook runs per session and pushes its own toast through the herdr socket API.

set -eu

[ "${HERDR_ENV:-}" = "1" ] || exit 0
[ -n "${HERDR_SOCKET_PATH:-}" ] || exit 0
command -v python3 >/dev/null 2>&1 || exit 0

python3 - 3<&0 <<'PY'
import datetime
import json
import os
import socket
import time

TRANSCRIPT_TAIL_BYTES = 256 * 1024
BODY_LIMIT = 240
FRESH_WINDOW_SECONDS = 5.0
RETRY_ATTEMPTS = 8
RETRY_INTERVAL = 0.25

socket_path = os.environ.get("HERDR_SOCKET_PATH")
try:
    with os.fdopen(3, encoding="utf-8") as handle:
        hook_input = json.load(handle)
except (OSError, ValueError):
    raise SystemExit(0)
if not isinstance(hook_input, dict) or hook_input.get("agentId") or hook_input.get("agent_id"):
    raise SystemExit(0)


def first_text(*keys):
    for key in keys:
        value = hook_input.get(key)
        if isinstance(value, str) and value.strip():
            return " ".join(value.split())
    return None


def to_epoch(value):
    if isinstance(value, (int, float)):
        return value / 1000.0
    if isinstance(value, str):
        try:
            return datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


# The Stop payload carries no message, so the turn's last reply is used as the body.
def last_assistant_message(path):
    try:
        with open(path, "rb") as handle:
            handle.seek(0, os.SEEK_END)
            start = max(0, handle.tell() - TRANSCRIPT_TAIL_BYTES)
            handle.seek(start)
            chunk = handle.read()
    except OSError:
        return None, None
    lines = chunk.split(b"\n")
    if start:
        lines = lines[1:]
    for line in reversed(lines):
        if b"assistant.message" not in line and b"user.message" not in line:
            continue
        try:
            event = json.loads(line.decode("utf-8"))
        except ValueError:
            continue
        data = event.get("data") or {}
        if event.get("agentId") or data.get("parentToolCallId"):
            continue
        if event.get("type") == "user.message":
            return None, None
        if event.get("type") != "assistant.message":
            continue
        if data.get("toolRequests") or data.get("phase") == "commentary":
            return None, None
        text = data.get("content")
        if isinstance(text, str) and text.strip():
            return " ".join(text.split()), to_epoch(event.get("timestamp"))
        return None, None
    return None, None


if first_text("stop_reason", "stopReason") not in (None, "end_turn"):
    raise SystemExit(0)

body = first_text("message", "notification_message", "notificationMessage")
transcript = first_text("transcript_path", "transcriptPath")

# A subagent also raises Stop, but reports its parent's transcript under its own
# session id. Staying silent there keeps the toast tied to the user's turn.
if transcript:
    session_id = first_text("session_id", "sessionId")
    owner = os.path.basename(os.path.dirname(os.path.normpath(transcript)))
    if session_id and owner and session_id != owner:
        raise SystemExit(0)


def is_copilot(pid):
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as handle:
            argv = [arg.decode("utf-8", "replace") for arg in handle.read().split(b"\0") if arg]
    except OSError:
        return False
    if not argv:
        return False
    name = os.path.basename(argv[0])
    return name == "copilot" or (name in ("node", "nodejs") and len(argv) > 1 and "copilot" in argv[1])


def parent_pid(pid):
    try:
        with open(f"/proc/{pid}/stat", encoding="utf-8") as handle:
            return int(handle.read().rsplit(")", 1)[1].split()[1])
    except (OSError, ValueError, IndexError):
        return 0


def launched_by_agent(pid):
    try:
        with open(f"/proc/{pid}/environ", "rb") as handle:
            return any(entry.startswith(b"COPILOT_AGENT_SESSION_ID=") for entry in handle.read().split(b"\0"))
    except OSError:
        return False


# A copilot run by an agent's shell tool inherits the pane's herdr env and hooks;
# only the outermost session belongs to the user. The parent chain alone misses a
# copilot started under a detached runner, so the inherited agent env is checked too.
copilot_ancestors = 0
pid = os.getppid()
while pid > 1:
    if is_copilot(pid):
        copilot_ancestors += 1
        if launched_by_agent(pid):
            raise SystemExit(0)
    pid = parent_pid(pid)
if copilot_ancestors > 1:
    raise SystemExit(0)

if not body and transcript:
    # The reply is still being flushed when the hook starts, and the half written
    # line parses as the previous turn, which reads like a mid-turn toast.
    stop_time = to_epoch(hook_input.get("timestamp"))
    if stop_time is None:
        stop_time = time.time()
    for attempt in range(RETRY_ATTEMPTS):
        candidate, body_time = last_assistant_message(transcript)
        if candidate and body_time is not None and abs(stop_time - body_time) <= FRESH_WINDOW_SECONDS:
            body = candidate
            break
        if attempt + 1 < RETRY_ATTEMPTS:
            time.sleep(RETRY_INTERVAL)
    if not body:
        raise SystemExit(0)
if not body:
    body = first_text("notification_type", "notificationType", "stop_reason", "stopReason")
if not body:
    raise SystemExit(0)

cwd = first_text("cwd", "workspace_dir", "workspaceDir") or os.getcwd()
title = os.path.basename(os.path.normpath(cwd)) or "copilot"

request = {
    "id": f"copilot:session-notify:{time.time_ns()}",
    "method": "notification.show",
    # Sound is left to herdr's own state notifications and the OS toast itself.
    "params": {"title": title, "body": body[:BODY_LIMIT], "sound": "none"},
}

try:
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.settimeout(0.5)
    client.connect(socket_path)
    client.sendall((json.dumps(request) + "\n").encode("utf-8"))
    try:
        client.recv(4096)
    except Exception:
        pass
    client.close()
except Exception:
    pass
PY
