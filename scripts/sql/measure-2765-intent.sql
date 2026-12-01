-- measure-2765-intent.sql: does scheduling guidance reach the turns that need it (#2765)?
--
-- READ-ONLY. Joins the after-the-turn intent check (`intent.checked`, one per live principal
-- turn) to what the turn actually got:
--   - the dispatcher's scheduling trigger keys on the agent.task (`turnGuidance`), and
--   - `skill.activated` for the `scheduling` skill, by path, once that skill ships.
--
-- A check label is a model's reading, not ground truth: a "miss" here is a turn to look at,
-- not a proven failure. Voice turns have no agent.task (their id is the inbound.message) and
-- no skill activation; they are reported on their own line as a baseline.
--
-- Output is aggregates only: no message content, addresses or ids.
--
--   psql "$DATABASE_URL" -v days=14 -f scripts/sql/measure-2765-intent.sql
--
-- `days` defaults to 14 when omitted. `since` (a date, e.g. -v since=2026-12-01) is when the
-- check shipped: section 4 counts live turns from then, so pass it when the window starts
-- before the deploy. The script prints "== done ==" last.

\set ON_ERROR_STOP on
BEGIN READ ONLY;

\if :{?days}
\else
\set days 14
\endif
\if :{?since}
\else
\set since 1970-01-01
\endif

SELECT :'days' AS window_days \gset
\echo
\echo '== #2765 intent check window (days)' :window_days

\echo
\echo '== 1. Checked turns by channel and label'
SELECT
  payload->>'channelId' AS channel,
  CASE WHEN payload->'labels' ? 'scheduling' THEN 'scheduling' ELSE 'none' END AS label,
  count(*) AS turns
FROM audit_log
WHERE event_type = 'intent.checked'
  AND timestamp > now() - (:window_days || ' days')::interval
GROUP BY 1, 2
ORDER BY 1, 2;

\echo
\echo '== 2. Scheduling label against what the turn got (text channels)'
-- trigger:   the dispatcher put a scheduling key on the task (the wording or structural triggers).
-- activated: `scheduling` entered the turn, by path (model / trigger / conversation / ...).
-- Rows labelled scheduling with neither are misses; rows labelled none with either are
-- over-reach (a carried `conversation` activation on a follow-up is expected, so it is split out).
WITH checked AS (
  SELECT payload->>'taskEventId' AS task,
    (payload->'labels' ? 'scheduling') AS wants
  FROM audit_log
  WHERE event_type = 'intent.checked'
    AND payload->>'channelId' <> 'voice'
    AND timestamp > now() - (:window_days || ' days')::interval
), tasks AS (
  SELECT id::text AS task,
    COALESCE(payload->'turnGuidance', '[]'::jsonb)
      ?| array['running-late', 'reschedule', 'make-room', 'booking-link', 'acquaintance-time-request'] AS trigger
  FROM audit_log
  WHERE event_type = 'agent.task'
    AND timestamp > now() - ((:window_days)::int + 1 || ' days')::interval
), acts AS (
  SELECT payload->>'taskEventId' AS task,
    string_agg(DISTINCT payload->>'by', '+' ORDER BY payload->>'by') AS by
  FROM audit_log
  WHERE event_type = 'skill.activated'
    AND payload->>'skill' = 'scheduling'
    AND timestamp > now() - ((:window_days)::int + 1 || ' days')::interval
  GROUP BY 1
)
SELECT
  CASE WHEN c.wants THEN 'scheduling' ELSE 'none' END AS label,
  COALESCE(t.trigger, false) AS trigger,
  COALESCE(a.by, '-') AS activated_by,
  count(*) AS turns
FROM checked c
LEFT JOIN tasks t ON t.task = c.task
LEFT JOIN acts a ON a.task = c.task
GROUP BY 1, 2, 3
ORDER BY 1 DESC, 2 DESC, 3;

\echo
\echo '== 3. Summary: recall and over-reach of each path on text channels'
WITH checked AS (
  SELECT payload->>'taskEventId' AS task,
    (payload->'labels' ? 'scheduling') AS wants
  FROM audit_log
  WHERE event_type = 'intent.checked'
    AND payload->>'channelId' <> 'voice'
    AND timestamp > now() - (:window_days || ' days')::interval
), tasks AS (
  SELECT id::text AS task,
    COALESCE(payload->'turnGuidance', '[]'::jsonb)
      ?| array['running-late', 'reschedule', 'make-room', 'booking-link', 'acquaintance-time-request'] AS trigger
  FROM audit_log
  WHERE event_type = 'agent.task'
    AND timestamp > now() - ((:window_days)::int + 1 || ' days')::interval
), acts AS (
  SELECT payload->>'taskEventId' AS task,
    bool_or(payload->>'by' = 'model') AS by_model,
    bool_or(payload->>'by' = 'conversation') AS by_carry,
    bool_or(payload->>'by' NOT IN ('model', 'conversation')) AS by_code
  FROM audit_log
  WHERE event_type = 'skill.activated'
    AND payload->>'skill' = 'scheduling'
    AND timestamp > now() - ((:window_days)::int + 1 || ' days')::interval
  GROUP BY 1
), j AS (
  SELECT c.wants,
    COALESCE(t.trigger, false) AS trigger,
    a.task IS NOT NULL AS activated,
    COALESCE(a.by_model, false) OR COALESCE(a.by_carry, false) AS model_or_carry
  FROM checked c
  LEFT JOIN tasks t ON t.task = c.task
  LEFT JOIN acts a ON a.task = c.task
)
SELECT
  count(*) FILTER (WHERE wants) AS labelled_scheduling,
  count(*) FILTER (WHERE wants AND trigger) AS with_trigger,
  count(*) FILTER (WHERE wants AND activated) AS with_activation,
  count(*) FILTER (WHERE wants AND model_or_carry) AS with_model_or_carry,
  count(*) FILTER (WHERE wants AND NOT trigger AND NOT activated) AS misses,
  count(*) FILTER (WHERE NOT wants AND trigger) AS trigger_on_none,
  count(*) FILTER (WHERE NOT wants AND activated AND NOT model_or_carry) AS code_activation_on_none,
  count(*) FILTER (WHERE NOT wants AND activated AND model_or_carry) AS model_or_carry_on_none
FROM j;

\echo
\echo '== 4. Live principal text turns with no check: failed, timed out, or no text of their own'
-- Not anchored on the first intent.checked: if the check never succeeds, every live turn
-- must show here as unchecked, not vanish. Pass `since` to leave out pre-deploy turns.
WITH live AS (
  SELECT id::text AS task
  FROM audit_log
  WHERE event_type = 'agent.task'
    AND source_id = 'coordinator'
    AND payload->>'liveTurn' = 'true'
    AND timestamp > now() - (:window_days || ' days')::interval
    AND timestamp >= :'since'::date
)
SELECT
  count(*) AS live_turns,
  count(*) FILTER (WHERE NOT EXISTS (
    SELECT 1 FROM audit_log i
    WHERE i.event_type = 'intent.checked' AND i.payload->>'taskEventId' = live.task
  )) AS without_check
FROM live;

\echo
\echo '== done =='
COMMIT;
