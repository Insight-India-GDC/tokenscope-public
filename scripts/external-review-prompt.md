# External review prompt

Template for the one external review a risky PR needs (CLAUDE.md rule 24). Fill in
`<base>` (normally `origin/main`) and `<files>`, run it with a non-Claude executor at the
PR's ready head, then `node scripts/check-external-review.mjs --record <output-file>`.

---

Review ONLY the change `git diff <base>...HEAD`, plus these files the author names as
needed to judge it: `<files>`.

Flag any new spend query (a spend table or view read outside `server/usage/spend`) or provider-name branch (a tool or surface name outside `shared/usage/provider-capabilities.ts`) the diff adds.

Do not explore the rest of the repository. Do not review code the diff does not touch.
Do not run the test suite.

For each problem report a numbered finding:

`N. **SEVERITY — file:line**: the scenario (who does what, in which state, and what goes
wrong), then the fix.`

SEVERITY is HIGH (wrong money, wrong attribution, a security hole, a failed deploy or
migration), MEDIUM (a real defect in a rarer path, or a claim the code does not honour)
or LOW (a nit). Begin every finding line with its number and bold severity exactly as
shown: the gate counts lines that match `^\d+\. \*\*`.

If there is nothing to report, answer exactly: `No findings`.
