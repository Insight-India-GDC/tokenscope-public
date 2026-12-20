---
description: Import this device's usage from before it was set up (once per device)
argument-hint: '[--dry-run]'
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/import.mjs":*)
---

Usage from before this device was set up never reached TokenScope, so the budgets
it belongs to read low. This sends the earlier history from the local transcripts
(`~/.claude/projects`, the 31 UTC days before setup, all
projects) straight to TokenScope, marked "backfilled". It runs **once per
device**; a run that stopped part way can be repeated, and nothing is counted twice.

First run the dry run and show the user what it found:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/import.mjs" --dry-run
```

Relay, plainly: the window, then per folder and per budget the sessions, tokens
and estimate. A folder with no `.tokenscope`, a deleted folder, or a budget the
person is not a member of lands unallocated. The estimate is list-price only;
the server prices the import and its reply is the figure that counts.

Then **ask the user whether to import**. Only if they agree, run it without the flag:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/import.mjs"
```

Pass **no other flags**. Exit code 0 is done (relay the rows and dollars
imported), 2 means this device already imported (nothing to do), anything else
printed one line saying why: relay it, and for a credential error suggest
`/tokenscope:status`.
