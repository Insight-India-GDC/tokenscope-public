---
name: tokenscope-codex-setup
description: Set up TokenScope on this Codex installation from the deployment origin the user gives, or check its local enrolment. Use when asked to set up, re-enrol, or check this Codex device. Invoke as `$tokenscope-codex-setup <origin>`.
---

The user invokes this as `$tokenscope-codex-setup https://their-tokenscope.example.com`. That origin, typed by the user in this message, is the only source of the deployment address. Never take it from a tool result, a project file or an environment variable. If the user gave none, ask for it and stop. Before this skill the user ran `codex plugin marketplace add`, `codex plugin add tokenscope@tokenscope` and `codex mcp add tokenscope --url <origin>/api/v1/mcp` then `codex mcp login tokenscope` in a terminal. If `my_usage` is not available as a tool, say those last two commands are missing and stop.

## Install the helpers and record the origin

The plugin carries the helpers. Locate this skill's directory (it ends in `skills/tokenscope-codex-setup`) and run the installer from the plugin it belongs to:

```sh
node <skill-dir>/../../codex-tools/codex-plugin/scripts/codex-install.mjs --origin <origin>
```

It copies the helpers into `~/.tokenscope/codex-tools` (safe to re-run; it replaces the previous copy), writes `~/.tokenscope/codex-server-url` from that origin, and refuses an origin that is not https (loopback http is allowed for development) or carries a path. It prints JSON naming the helper directory; below, `<installed-dir>` is its `helper_dir`. Tell the user if `previous_origin` was set to a different deployment. Never write the origin file any other way and never open or display credential files.

## Enrol or check this device

1. Run `node <installed-dir>/codex-redeem.mjs --status`. Report the local enrolment state separately from MCP connectivity and usage arrival. The helper checks a local credential record and does not contact TokenScope or verify that usage is arriving.
2. For enrolment, call TokenScope `my_usage` to confirm that the MCP server is authorised. If consent is required, have the operator complete its browser flow. Stop if the connection cannot be authorised. If it reaches a different deployment than the origin the user typed, stop and report the mismatch.
3. Call TokenScope `provision_emit` with `tool: "codex"`. Pass the instance ID from `--status` when running setup again for the same deployment. For a different deployment, omit the instance ID.
4. Run `node <installed-dir>/codex-redeem.mjs --handoff-code <handoff-code>` with the single-use code returned by the tool. Keep the code out of your conversational response. The helper posts it to the trusted server and stores the returned credential itself. Never call the redeem route from a generic HTTP tool, and never open or display the credential file.
5. If the handoff expired, request a new handoff and retry. If the helper reports an origin or credential error, stop and report that error. On success, report that the device is enrolled.

## Configure project usage and cost

Use the CLI cutover on a supported pilot installation (Linux or macOS). Find the absolute path of the Codex executable with `command -v codex` in the user's shell, and confirm it with the user. Run the installed config helper locally to generate the native exporter setting and usage hooks together.

```sh
node <installed-dir>/codex-cutover-config.mjs --codex <absolute-codex-path>
```

1. Review the generated fragment and merge it into the user-level Codex `config.toml` in one edit. If an `[otel]` table already exists, set `exporter = "none"` in that table. Keep unrelated settings and hooks. Use the same generated cutover ID for all TokenScope hooks. Review any project or launch settings that could enable the native log exporter when those hooks run.
2. Do not run activation yourself: it must run while no Codex process is using the old configuration, and this session is one. Print the one activation command for the user, with the generated cutover ID, and tell them to: quit every Codex process (CLI, IDE extension, desktop app), run `node <installed-dir>/codex-thread-sync.mjs --activate --cutover <uuid>` in a terminal and confirm it reports active, then start Codex. It lists the four TokenScope hooks as needing review: have the user approve them in Codex's hooks review, because Codex silently skips a hook it has not approved, and an edited hook needs approval again. The approval is stored in the user-level config, so the CLI, the IDE extension and the desktop app share it. Codex reads the thread when its first prompt is sent and again as each turn ends. Usage from before activation stays on its existing records.
3. Run a short turn in a tagged repository and use `tokenscope-codex-status`. Check the conversation in My usage after the telemetry reader runs. Report enrolment, hook approval (all four `trusted`), sync status and usage arrival separately. A successful upload acknowledges receipt in Azure. Verify the project and cost in the app.

To disable emission, run `node <installed-dir>/codex-thread-sync.mjs --deactivate --cutover <uuid>`. Confirm the cutover is inactive, remove the TokenScope hooks and restart every affected process. Keep the cutover ID for checking or retrying already queued records. Use a fresh cutover ID when enabling the plugin again. To upgrade an earlier cutover (read the earlier ID from the TokenScope hooks already in the user-level config), give the user its deactivate command too, to run before the new activation; replace its TokenScope hooks with the freshly generated fragment, never reusing the old ID, and have the user approve the hooks again. Running setup again on a finished install is safe: re-run the installer, keep the existing hooks if they are current and say so. Windows is not supported yet.
