-- 0260: list prices for the Claude models in use today on the organisation's Claude Code rate card.
--
-- 0061 gave the default card (0004) lines for Opus 4.6-4.8, Sonnet 4.6 and Haiku 4.5 only. Usage on
-- claude-opus-5-5, claude-sonnet-5-5, claude-haiku-5-5 and claude-fable-5-2 fell through to the card's
-- model-less lines, which hold 0004's placeholder pilot prices (Sonnet 4.x figures), and the frontier
-- levers (server/usage/insights.ts priceFrontierMove) said "Not priced" for them, as they price a
-- frontier model only from a line of its own.
--
-- Which card: an Admin never edits a card's lines; a price change mints a new card row with the next
-- version (server/api/v1/admin/rate-cards/index.post.ts), and the costing worker prices each instant
-- with the newest live card in force per tier (azure-monitor-reader.ts resolveRateCards). So the lines
-- go on every live organisation-wide (no region, no Business Unit) list-basis card for
-- anthropic:claude-code that is still in force or starts later: card 0004 on an install that kept it,
-- the Admin's replacement on one that did not. Region and Business Unit cards, and negotiated or
-- invoice-derived cards, hold the installer's own prices and are left alone.
--
-- Prices: Anthropic list prices per 1M tokens, from the Model pricing table at
-- https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-18. cache-write is the
-- 5-minute write price, as in 0061. cache-read is NOT 0.1x input for every model: 0.05x for Opus 5.5
-- and Sonnet 5.5, 0.025x for Fable 5.2. Haiku 5.5 is priced by prompt length; a line holds one price,
-- so its lines carry the price for prompts up to 100,000 tokens (over that it is 0.50 / 2.50 / 0.05 /
-- 0.625), and usage on longer prompts is under-costed by the card.
--
-- The 0004 model-less lines stay the fallback for unknown models, and the 0061 lines stay to price
-- past usage; nothing is changed, deleted or end-dated. A model the card already prices in any unit
-- gets nothing (NOT EXISTS), so an Admin who priced some units of a model never has list prices mixed
-- in for the rest; ON CONFLICT DO NOTHING on 0001's UNIQUE (rate_card_id, unit, model) stays as the
-- backstop. A price an installer set is never overwritten, and running this again adds nothing.
--
-- No new card version: these are the list prices in force for these models' whole life, and a new
-- version would split the card's no-overlap range mid-month for no gain. Each card that gained lines
-- gets one audit_event instead (rate-card-lines-added, actor_system 'migration:0260') naming them.
WITH new_line (unit, unit_cost_usd, model, notes) AS (
  VALUES
    ('input',       4.00,  'claude-opus-5-5',   'Opus 5.5 list, read 2026-12-18'),
    ('output',      20.00, 'claude-opus-5-5',   'Opus 5.5 list, read 2026-12-18'),
    ('cache-read',  0.20,  'claude-opus-5-5',   'Opus 5.5 list, 0.05x input'),
    ('cache-write', 5.00,  'claude-opus-5-5',   'Opus 5.5 list, 5m write'),

    ('input',       2.00,  'claude-sonnet-5-5', 'Sonnet 5.5 list, read 2026-12-18'),
    ('output',      10.00, 'claude-sonnet-5-5', 'Sonnet 5.5 list, read 2026-12-18'),
    ('cache-read',  0.10,  'claude-sonnet-5-5', 'Sonnet 5.5 list, 0.05x input'),
    ('cache-write', 2.50,  'claude-sonnet-5-5', 'Sonnet 5.5 list, 5m write'),

    ('input',       0.10,  'claude-haiku-5-5',  'Haiku 5.5 list, prompts up to 100k tokens, read 2026-12-18'),
    ('output',      0.50,  'claude-haiku-5-5',  'Haiku 5.5 list, prompts up to 100k tokens, read 2026-12-18'),
    ('cache-read',  0.01,  'claude-haiku-5-5',  'Haiku 5.5 list, prompts up to 100k tokens'),
    ('cache-write', 0.125, 'claude-haiku-5-5',  'Haiku 5.5 list, prompts up to 100k tokens, 5m write'),

    ('input',       8.00,  'claude-fable-5-2',  'Fable 5.2 list, read 2026-12-18'),
    ('output',      40.00, 'claude-fable-5-2',  'Fable 5.2 list, read 2026-12-18'),
    ('cache-read',  0.20,  'claude-fable-5-2',  'Fable 5.2 list, 0.025x input'),
    ('cache-write', 10.00, 'claude-fable-5-2',  'Fable 5.2 list, 5m write')
),
added AS (
  INSERT INTO rate_line (rate_card_id, unit, unit_qty, unit_cost_usd, model, notes)
  SELECT rc.id, n.unit, 1000000, n.unit_cost_usd, n.model, n.notes
    FROM rate_card rc
   CROSS JOIN new_line n
   WHERE rc.scope_key = 'anthropic:claude-code'
     AND rc.region_id IS NULL
     AND rc.cou_id IS NULL
     AND rc.retired_at IS NULL
     AND rc.basis = 'list'
     AND (upper_inf(rc.effective) OR upper(rc.effective) > now())
     AND NOT EXISTS (SELECT 1 FROM rate_line x WHERE x.rate_card_id = rc.id AND x.model = n.model)
  ON CONFLICT (rate_card_id, unit, model) DO NOTHING
  RETURNING rate_card_id, unit, unit_qty, unit_cost_usd, model
)
INSERT INTO audit_event (event_type, actor_system, subject_kind, subject_id, payload)
SELECT 'rate-card-lines-added', 'migration:0260', 'rate-card', a.rate_card_id,
       jsonb_build_object(
         'migration', '0260_current_claude_rate_lines',
         'models', to_jsonb(array_agg(DISTINCT a.model ORDER BY a.model)),
         'lines', jsonb_agg(
           jsonb_build_object(
             'unit', a.unit,
             'unit_qty', a.unit_qty::bigint,
             'unit_cost_usd', trim_scale(a.unit_cost_usd)::text,
             'model', a.model
           ) ORDER BY a.model, a.unit
         )
       )
  FROM added a
 GROUP BY a.rate_card_id;
