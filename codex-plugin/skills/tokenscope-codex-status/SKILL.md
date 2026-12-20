---
name: tokenscope-codex-status
description: Check a Codex device's TokenScope enrolment, local thread sync, MCP sign-in, and whether a specific Codex session landed and reached its project.
---

Use the helpers that `tokenscope-codex-setup` installed in `.tokenscope/codex-tools/codex-plugin/scripts` under the OS user's real home directory. Call the trusted absolute paths. If the directory is missing, tell the user to run `$tokenscope-codex-setup <origin>` first.

1. Run `node <installed-dir>/codex-redeem.mjs --status` and report the local enrolment result. It reads the device store without testing network access. Use `tokenscope-codex-setup` when enrolment is missing or invalid.
2. Use the cutover ID and the absolute Codex path configured in the user-level TokenScope hooks. Run `node <installed-dir>/codex-thread-sync.mjs --status --cutover <uuid> --codex <absolute-codex-path>` and report its local status, coverage gaps and `hooks.events`. Codex runs a hook only while it is approved: each of the four events must read `trusted`. `untrusted` or `modified` means the user approves it in Codex's hooks review, `missing` means the generated fragment was not merged in full, and `otherCutover` counts TokenScope hooks left from an earlier cutover, which the user removes. Confirm that the installation restarted after the hooks and exporter setting were updated.
3. Call TokenScope `my_usage` and report whether MCP responds. Fresh aggregate usage can include records from other tools or devices.
4. For arrival and attribution, check the known conversation in **My usage → Recent sessions**. Use its full ID and date. Confirm the expected project from that session's detail or report that it landed untagged. When the conversation cannot be verified, mark arrival and attribution as unverified.

Report enrolment, sync status, MCP, usage arrival and project assignment separately. Keep local credentials and raw Codex logs out of the response.
