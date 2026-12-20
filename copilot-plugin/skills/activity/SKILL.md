---
description: Say what you are working on from now on in this Copilot session (an activity and optionally a work item), or clear it
argument-hint: '[activity [work item] | clear]'
---

# activity: say what the work is from now on

Tell TokenScope what the work is **from now on** in the current Copilot CLI
session: an activity (research, development, review, ...) and, if you have one,
the work item it is for (`a sibling project#1566`, `PROJ-42`). What you say here beats
anything TokenScope works out for itself. Usage before this moment keeps what it
had; the usage that follows counts as this activity on this work item until you
change it. `clear` removes the session's own activity.

## Steps

1. **Find this session.** Copilot CLI does not tell a skill its own session id,
   so ask the TokenScope plugin which session last sent usage from this folder
   (run it from the folder Copilot was started in):

   ```bash
   sh -c 's=$(ls -d "$HOME"/.copilot/installed-plugins/*/tokenscope-copilot/scripts/copilot-session.mjs 2>/dev/null | grep -v "/installed-plugins/_direct/" | sort -V | tail -n1); [ -n "$s" ] || s=$(for d in "$HOME"/.copilot/installed-plugins/_direct/*/; do [ -f "${d}scripts/copilot-session.mjs" ] && node -e "try{process.exit(JSON.parse(require(\"fs\").readFileSync(process.argv[1],\"utf8\")).name===\"tokenscope\"?0:1)}catch(e){process.exit(1)}" "${d}plugin.json" 2>/dev/null && echo "${d}scripts/copilot-session.mjs"; done | sort -V | tail -n1);
     [ -n "$s" ] || { echo "copilot-session.mjs not found — is the tokenscope plugin installed?" >&2; exit 1; }
     exec node "$s"'
   ```

   It prints `{"session_id": "...", "at": "..."}`, or a null
   `session_id` when nothing was sent from this folder in the last two
   hours. When it is null, say so in one line ("TokenScope hasn't received
   usage from this session yet; it arrives a few minutes after your first
   prompt. Run this again shortly, or tag it on the web under Recent sessions."),
   and stop. Never ask the user to paste an id.

2. **No argument:** call `list_activity_types`. Show the suggestions as a short
   numbered list and ask which one (or another label of theirs).

3. **`clear`:** call `tag_session` with `session_id` = the `session_id`
   and `activity: null`.

4. **Anything else:** split the argument into an activity and an optional work
   item. The work item is the last word when it holds a digit and a `#` or `-`
   (`a sibling project#1566`, `PROJ-42`), or whatever follows "on" or "for". The rest is
   the activity: use their wording, but if it matches an activity from
   `list_activity_types` apart from case, use that spelling. If they also name
   one of that activity's use cases (for example "Development bug fix"), pass it
   as `use_case`, spelled as `list_activity_types` spells it; never invent one.

   Call `set_work` with `session_id` = the `session_id`, `activity`, `work_item`
   (when given), `use_case` (when given) and `source: "person"`. Leave out
   `from`: it starts now. A 400 for an unknown activity or use case: quote the
   message and show the choices. `applied: false`: say nothing changed, and why.

5. **Reply in one line**, naming the session briefly so it is clear which one
   was set (with two Copilot sessions in one folder it is the one that last
   sent usage):
   - set: "From now on this session (<first 8 characters of the id>) is <activity> on <work item>." Leave out "on <work item>" when there is none.
   - cleared: "This session's own activity is cleared." If the folder has a
     default activity (below), add: "New usage gets the folder default."

If `tag_session` (for `clear`) says the session is not recorded yet, say usage
arrives within about 5 minutes and to try again. If it says you are not signed in, tell them to
sign in to the TokenScope MCP server and run this again.

## A default for this folder

To tag every new session in this folder, put the activity in the folder's
`.claude/settings.local.json` (a personal file, kept out of git; never the
committed `.tokenscope`):

```json
{ "tokenscope": { "activity": "research" } }
```

TokenScope keeps it only when it is one of your region's activity types, and a
tag set with this skill always wins over it. A name that is not kept is still
sent with the session's telemetry, so put only an activity name there.
