-- 0248: what a reconciliation backfill carries across its invocations (issues 1133 and 1142,
-- docs/design/copilot-day-correction.md).
--
-- A backfill runs in 30-second slices, one worker run each, so what it learns per slice is kept on the request:
--   unasserted       login-days the engine left as stored because GitHub did not return them whole; a backfill that
--                    finishes with any is marked failed, so the operator requests it again.
--   changed_months   the UTC months (first day) whose Copilot usage rows the backfill inserted, changed or superseded,
--                    still owed an overage split recompute: emptied once the pool worker has recomputed them; a
--                    failed request keeps them, and the next request of the same enterprise recomputes them too.
-- Safe to run again.
ALTER TABLE reconciliation_backfill_request ADD COLUMN IF NOT EXISTS unasserted integer NOT NULL DEFAULT 0;
ALTER TABLE reconciliation_backfill_request ADD COLUMN IF NOT EXISTS changed_months date[] NOT NULL DEFAULT '{}';
