# Client telemetry filtering

The GitHub Copilot and Codex clients construct new usage records on the device and send those records over OTLP to Azure Monitor. TokenScope resolves the teammate from its own device enrolment. The provider API is a separate data source for workspace usage and reconciliation.

## GitHub Copilot

The usage extension subscribes to the runtime's typed events. For usage it accepts `assistant.usage` and builds an `api_request` log. It hashes the provider call ID (or the runtime event ID when the call ID is missing), validates the session ID and counts, bounds the model string, and adds the provider's numeric nano-AIU when available. It maps the interaction to `query_source` so reporting can distinguish conversation turns from overhead such as compaction.

| Part of the outgoing record | Fields                                                                                                                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OTLP log                    | Event timestamp and the fixed `api_request` body                                                                                                                                                                                                             |
| Usage attributes            | `event.name`, `request_id`, `session.id`, `model`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`, `query_source`, optional `github.copilot.nano_aiu`                                                                         |
| Resource                    | `tokenscope.instance_id` from local enrolment, fixed `tool=copilot-cli`, `copilot.surface`, fixed `tokenscope.emitter=extension`                                                                                                                             |
| Conditional resource fields | `project.code_hash` from the local project binding, `tokenscope.activity` when set, `github.org` when resolved (also written as the value of `github.repository`), `repo.fingerprint` and `tokenscope.launch_code_hash` when repository placement is enabled |
| Instrumentation scope       | Fixed `com.github.copilot`                                                                                                                                                                                                                                   |

The extension emits separate `usage_signal` logs for operational metrics. These carry the event and timestamp, request and session identifiers, and the available numeric `sig.mcp_count`, `sig.turn_count` and `sig.ctx_pct` values. TokenScope reads these separately from usage pricing. The extension spools the constructed records locally for retry, with a seven-day age limit. The legacy forwarder reads native traces from a local file, selects `chat` spans for usage, and constructs new logs from allowlisted fields. It handles its signal spans separately, including a numeric `sig.tool_count` when available. The legacy native trace file stays on the device under the host's trace configuration.

Prompt and response text, tool names and arguments, tool results, file paths, full Git remote URLs, arbitrary span attributes and raw events are left out of the outgoing usage and signal records. See [Copilot CLI Client](Copilot-CLI-Client.md) for the emitter and [Data Protection](Data-Protection.md) for the wider data flows.

## Codex

See [Codex client setup and pilot coverage](Codex-Client.md) for installation.

### Thread usage emitter

The plugin reads cumulative usage for an eligible thread from the signed-in local Codex App Server. It builds a fresh `api_request` OTLP record for usage that increased since the last comparable observation. Readings and retry records are stored locally. Only the allowlisted outgoing record reaches Azure Monitor. The plugin uses the existing instance bearer exchange.

| Part of the outgoing record | Fields |
| --- | --- |
| Log | UTC observation timestamp and fixed `api_request` body |
| Attribution | `event.name`, fixed `query_source=codex-thread-usage`, stable `request_id`, `session.id`, `model`, supported token counters, and the previous observation bound |
| Observed cost | Optional Codex USD micros and source (`native-usd` or `estimated-usd`), or `overlap-held` with no USD amount. Estimated OpenAI credit micros are optional. |
| Resource | Enrolled `tokenscope.instance_id`, fixed `tool=codex`, and optional `project.code_hash` |
| Instrumentation scope | Fixed `tokenscope.codex` |

The emitter keeps account identifiers, email, paths, transcripts, prompt and response text, tool payloads and OpenAI credentials on the device. Project resolution uses the recorded opening directory locally. A retry preserves the original event ID and observation time. The App Server exposes the current sign-in, so the thread-use emitter omits workspace and personal billing evidence. These deltas remain eligible for project attribution with an unknown billing lane.

## Teammate identity and workspace evidence

| Question                                                                               | Source                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Who gets the local usage?                                                              | The TokenScope instance ID resolves through the device enrolment to the teammate who signed in during setup. Copilot, Codex and Claude Code use this binding.                                                                                                                                                      |
| Which OpenAI user gets API-reported usage, including a person with no device enrolled? | The OpenAI pull joins the workspace and its stable provider user ID to a TokenScope teammate. A verified match between the provider roster email and the directory can establish that mapping. The stored provider ID supports later pulls after an email change.                                                  |
| Can this particular local run be compared with that workspace's API usage?             | Claude Code uses the emitted login email as billing-lane evidence against the teammate's known Enterprise addresses. Retained Codex records with per-completion workspace evidence may be compared with the configured Enterprise workspace. Current thread-use deltas have unknown billing provenance. |

Personal and Enterprise Codex runs on the same enrolled device can both reach project attribution. This includes local usage from a personal ChatGPT Plus account. A managed workspace roster match establishes membership, while the active account can differ between runs. Only local usage with verified evidence for a matching managed workspace is eligible for Enterprise reconciliation. The Codex envelope omits email and raw account IDs.
