---
name: tokenscope-codex-backfill
description: Retry saved Codex usage or recover a registered conversation from its last sync checkpoint.
---

Use the installed helpers in `.tokenscope/codex-tools/codex-plugin/scripts` under the OS user's real home directory, using the trusted absolute path.

- Run `node <installed-dir>/codex-thread-sync.mjs --retry --cutover <uuid>` to retry queued records.
- Run `node <installed-dir>/codex-thread-sync.mjs --recover <thread-uuid> --cutover <uuid> --codex <absolute-codex-path>` to read a registered conversation from its saved checkpoint. Use the conversation's full UUID. For the current conversation use `CODEX_THREAD_ID` if the host provides it.

If the checkpoint was lost, report the gap and establish a new baseline at the next supported start or resume. Historical conversation files stay on the device. Check the conversation in My usage to verify attribution.
