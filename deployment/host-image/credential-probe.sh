#!/bin/sh
# One real turn per provider of a disposable sandbox: it prints RESULT <name> PASS|FAIL and ends with FIM.
# Run by `scripts/install.ts install credentials test` inside an OpenShell sandbox, through `bash -lc`.
exec 2>&1
mkdir -p /tmp/w && cd /tmp/w && git init -q .
Q="Compute 417+385. Reply with only the number."
t() { n=$1; shift; o=$(timeout 120 "$@" </dev/null 2>&1); if printf "%s" "$o" | grep -q 802; then echo "RESULT $n PASS"; else echo "RESULT $n FAIL"; fi; }
[ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && t claude claude -p --model claude-opus-5-5 "$Q"
[ -n "${CODEX_AUTH_ACCESS_TOKEN:-}" ] && t codex codex exec --skip-git-repo-check -m gpt-6.2-sol "$Q"
[ -n "${OPENCODE_API_KEY:-}" ] && t opencode-go opencode run -m opencode-go/deepseek-v4.1-flash "$Q"
[ -n "${GROK_AUTH_ACCESS_TOKEN:-}" ] && t grok grok -p "$Q" --model grok-4.7 --permission-mode dontAsk --no-memory --disable-web-search --no-subagents
[ -n "${AGY_AUTH_ACCESS_TOKEN:-}" ] && t agy agy -p "$Q" --model gemini-4-neon-medium --mode accept-edits --output-format text
echo FIM
