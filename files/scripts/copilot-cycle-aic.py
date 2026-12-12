#!/usr/bin/env python3
"""Print the account's AI credits used this billing cycle for the herdr tab bar.

The count comes from GitHub's internal /copilot_internal/user API, the source VS Code
and copilot-powerline use, so it covers every Copilot surface and machine. The token
is the one Copilot CLI uses: COPILOT_GITHUB_TOKEN, GH_TOKEN, or GITHUB_TOKEN, else the
active account's plaintext login in ~/.copilot/config.json, when the CLI stores one.
"""

import datetime
import http.client
import json
import os
import urllib.error
import urllib.request


def token():
    for name in ("COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"):
        if os.environ.get(name):
            return os.environ[name]
    path = os.path.join(os.environ.get("COPILOT_HOME") or os.path.expanduser("~/.copilot"), "config.json")
    try:
        with open(path, encoding="utf-8") as handle:
            return saved_token(json.loads("".join(line for line in handle if not line.lstrip().startswith("//"))))
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        raise SystemExit("AIC: cannot read Copilot's login configuration")


def saved_token(config):
    current = {key.casefold(): record for key, record in (config.get("authTokens") or {}).items()}
    legacy = {key.casefold(): value for key, value in (config.get("copilotTokens") or {}).items()}
    user = config.get("lastLoggedInUser")
    if user is not None:
        if user["host"].rstrip("/").lower() not in ("github.com", "https://github.com"):
            raise SystemExit("AIC: the active Copilot account is not on github.com")
        keys = {f"https://github.com:{user['login']}".casefold()}
    else:
        keys = current.keys() | legacy.keys()
    if len(keys) == 1:
        key = keys.pop()
        if key.startswith("https://github.com:"):
            record = current.get(key)
            for value in (record.get("token") if isinstance(record, dict) else None, legacy.get(key)):
                if isinstance(value, str) and value:
                    return value
    raise SystemExit("AIC: no saved token for the active GitHub account or token in the environment")


def credits_used(snapshot):
    # Without a per-user budget, credits_used is the cycle total; with one, the used
    # part of the budget is entitlement - quota_remaining, as VS Code computes it.
    if snapshot["unlimited"]:
        return snapshot["credits_used"]
    return max(snapshot["entitlement"] - snapshot["quota_remaining"], 0)


def main():
    request = urllib.request.Request(
        "https://api.github.com/copilot_internal/user",
        headers={"Authorization": f"token {token()}", "Accept": "application/json", "User-Agent": "dotfiles-herdr"},
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            used = credits_used(json.load(response)["quota_snapshots"]["premium_interactions"])
        month = datetime.datetime.now(datetime.timezone.utc).strftime("%b")
        print(f"{month} {used:,.0f} AIC")
    except urllib.error.HTTPError as error:
        raise SystemExit(f"AIC: GitHub returned HTTP {error.code}")
    except (OSError, http.client.HTTPException):
        raise SystemExit("AIC: cannot reach GitHub's usage API")
    except (KeyError, TypeError, ValueError):
        raise SystemExit("AIC: cannot read the GitHub usage data")


if __name__ == "__main__":
    main()
