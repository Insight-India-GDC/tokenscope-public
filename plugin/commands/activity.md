---
description: Say what you are working on from now on in this session (an activity and optionally a work item), or clear it
argument-hint: "[activity [work item] | clear]"
allowed-tools: mcp__plugin_tokenscope_tokenscope__set_work, mcp__plugin_tokenscope_tokenscope__tag_session, mcp__plugin_tokenscope_tokenscope__list_activity_types, mcp__tokenscope__set_work, mcp__tokenscope__tag_session, mcp__tokenscope__list_activity_types, Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/session-activity.mjs":*)
---

Tell TokenScope what the work is **from now on** in the current Claude Code
session: an activity (research, development, review, ...) and, if you have
one, the work item it is for (`a sibling project#1566`, `PROJ-42`). What you say here
beats anything TokenScope works out for itself. Usage before this moment keeps
what it had; the usage that follows is counted as this activity on this work
item until you change it.

This session's id is `${CLAUDE_SESSION_ID}`. Use it as is; never ask the user
for a session id.

The argument is: `$ARGUMENTS`

## Steps

1. **Check the session id.** If the id above is empty, or still reads literally
   as a dollar sign and `CLAUDE_SESSION_ID` in braces, this Claude Code version
   cannot name its own session. Say so in one line ("This Claude Code version
   can't tag its own session from a command; use the TokenScope tag prompt, or
   tag it on the web under Recent sessions"), and stop.

2. **No argument:** call `list_activity_types`. Show the activities as a short
   numbered list, and ask which one (and the work item, if any). Then continue
   with their answer as the argument.

3. **`clear`:** call `tag_session` with `session_id` = the id above and
   `activity: null`. This clears the session's own activity (the one used for
   usage outside any stretch).

4. **Anything else:** split the argument into an activity and an optional work
   item. The work item is the last word when it holds a digit and a `#` or `-`
   (`a sibling project#1566`, `PROJ-42`), or whatever follows "on" or "for". The rest is
   the activity: use their wording, but if it matches an activity from
   `list_activity_types` apart from case, use that spelling.

   If they also name one of that activity's use cases (for example "Development
   bug fix"), pass it as `use_case`, spelled as `list_activity_types` spells it.
   Never invent one.

   Call `set_work` with `session_id` = the id above, `activity`, `work_item`
   (when given), `use_case` (when given) and `source: "person"`. Leave out
   `from`: it starts now.

5. **Remember it locally**, so the status line shows it. Run this with the
   activity (and work item, when given); leave out `--work-item` when there is
   none:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/session-activity.mjs" --session "${CLAUDE_SESSION_ID}" --activity "<activity>" --work-item "<work item>"
   ```

   If `node` is not found (a Windows device set up without Node), skip this
   step: the choice is saved on TokenScope either way.

6. **Reply in one line:**
   - set: "From now on this session is <activity> on <work item>." Leave out
     "on <work item>" when there is none.
   - cleared: "This session's own activity is cleared." If the folder has a
     default activity (below), add: "New usage gets the folder default."

## When it fails

- **"unknown activity" or "unknown use case"** (a 400): quote the message in one
  line and show the choices from `list_activity_types`.
- **`applied: false`**: nothing was changed. Say so in one line with the reason.
- **Not authenticated, or a missing scope**: say "You're not signed in to
  TokenScope in this chat: run `/mcp`, choose tokenscope and approve in your
  browser, then run `/tokenscope:activity` again."
- **Anything else**: quote the error in one line. Do not retry with another
  session id.

## Automatic work detection

An admin can turn on detection for the organisation, which sets the activity
and work item from your branch, commits and commands, with no model. You can
turn it off for yourself with `/tokenscope:status` (see its detection setting).
Anything you set here wins over detection.

## A default for this folder

To tag every new session started in this folder with an activity, put it in
the folder's `.claude/settings.local.json` (the personal file Claude Code keeps
out of git; never `.claude/settings.json` or `.tokenscope`, which are shared):

```json
{ "tokenscope": { "activity": "research" } }
```

It applies from the next session. TokenScope keeps it only when it is one of
your region's activity types (your own custom labels are not accepted as a
folder default), and a choice made with this command always wins over it. A
name that is not kept is still sent with the session's telemetry, so put only
an activity name there.
