-- #2877 re-measure queries (ADR-075). Read-only aggregates over prod: no message
-- content is returned. Run before and after deploying the #2877 PRs and compare.
-- Recipe: ssh to the prod host and pipe this file into psql over stdin.
-- #2877 evidence: aggregate shape of context use in prod. Read-only, no message content returned.
\pset pager off
\timing off

\echo '== Q1 context.budget per agent, last 14d (estimated tokens) =='
SELECT payload->>'agentId' AS agent,
       count(*) AS calls,
       percentile_disc(ARRAY[0.5,0.9,0.99]) WITHIN GROUP (ORDER BY (payload->>'totalUsed')::int) AS total_used_p50_90_99,
       percentile_disc(ARRAY[0.5,0.9,0.99]) WITHIN GROUP (ORDER BY coalesce((
         SELECT (t->>'estimatedTokens')::int FROM jsonb_array_elements(payload->'tiers') t
          WHERE t->>'name' = 'conversation_history'), 0)) AS history_tok_p50_90_99,
       percentile_disc(ARRAY[0.5,0.9,0.99]) WITHIN GROUP (ORDER BY (payload->>'historyTurnsTotal')::int) AS history_turns_p50_90_99,
       max((payload->>'contextWindow')::int) AS window,
       sum(CASE WHEN (payload->>'historyTurnsIncluded')::int < (payload->>'historyTurnsTotal')::int THEN 1 ELSE 0 END) AS history_truncated_calls
  FROM audit_log
 WHERE event_type = 'context.budget' AND timestamp > now() - interval '14 days'
 GROUP BY 1 ORDER BY 2 DESC;

\echo '== Q1b mean tokens per tier, coordinator, last 14d =='
SELECT t->>'name' AS tier,
       round(avg((t->>'estimatedTokens')::int)) AS avg_tok,
       percentile_disc(0.9) WITHIN GROUP (ORDER BY (t->>'estimatedTokens')::int) AS p90_tok,
       round(100.0 * avg(CASE WHEN (t->>'included')::boolean THEN 1 ELSE 0 END)) AS pct_included
  FROM audit_log a, jsonb_array_elements(a.payload->'tiers') t
 WHERE a.event_type = 'context.budget' AND a.timestamp > now() - interval '14 days'
   AND a.payload->>'agentId' = 'coordinator'
 GROUP BY 1 ORDER BY 2 DESC;

\echo '== Q2 per agent.task: rounds, first vs last round input, cache share (coordinator, 14d) =='
WITH calls AS (
  SELECT parent_event_id AS task, timestamp,
         (payload->>'inputTokens')::bigint AS inp,
         (payload->>'cacheReadInputTokens')::bigint AS cread,
         (payload->>'estimatedCostUsd')::numeric AS cost,
         row_number() OVER (PARTITION BY parent_event_id ORDER BY timestamp) AS rn,
         count(*) OVER (PARTITION BY parent_event_id) AS rounds
    FROM audit_log
   WHERE event_type = 'llm.call' AND timestamp > now() - interval '14 days'
     AND payload->>'agentId' = 'coordinator' AND parent_event_id IS NOT NULL
), per_task AS (
  SELECT task, max(rounds) AS rounds,
         max(inp) FILTER (WHERE rn = 1) AS first_inp,
         max(inp) FILTER (WHERE rn = rounds) AS last_inp,
         sum(inp) AS sum_inp, sum(cread) AS sum_cread, sum(cost) AS cost
    FROM calls GROUP BY task
)
SELECT count(*) AS tasks,
       percentile_disc(ARRAY[0.5,0.9,0.99]) WITHIN GROUP (ORDER BY rounds) AS rounds_p50_90_99,
       percentile_disc(ARRAY[0.5,0.9,0.99]) WITHIN GROUP (ORDER BY first_inp) AS first_round_inp_p50_90_99,
       percentile_disc(ARRAY[0.5,0.9,0.99]) WITHIN GROUP (ORDER BY last_inp) AS last_round_inp_p50_90_99,
       percentile_disc(ARRAY[0.5,0.9,0.99]) WITHIN GROUP (ORDER BY sum_inp) AS task_inp_p50_90_99,
       round(100.0 * sum(sum_cread) / nullif(sum(sum_inp), 0), 1) AS cache_read_pct_of_input,
       round(sum(cost), 2) AS total_cost_usd,
       round(sum(cost) FILTER (WHERE rounds >= 4), 2) AS cost_in_4plus_round_tasks
  FROM per_task;

\echo '== Q3 tool.result size by tool, last 14d (chars of result JSON) =='
SELECT i.payload->>'toolName' AS tool,
       count(*) AS results,
       percentile_disc(ARRAY[0.5,0.9]) WITHIN GROUP (ORDER BY length((r.payload->'result')::text)) AS chars_p50_90,
       max(length((r.payload->'result')::text)) AS chars_max,
       sum(CASE WHEN length((r.payload->'result')::text) > 8000 THEN 1 ELSE 0 END) AS over_8k,
       sum(CASE WHEN length((r.payload->'result')::text) > 32000 THEN 1 ELSE 0 END) AS over_32k
  FROM audit_log r JOIN audit_log i ON r.parent_event_id = i.id::text
 WHERE r.event_type = 'tool.result' AND i.event_type = 'tool.invoke'
   AND r.timestamp > now() - interval '14 days'
 GROUP BY 1
HAVING max(length((r.payload->'result')::text)) > 4000
 ORDER BY sum(length((r.payload->'result')::text)) DESC
 LIMIT 25;

\echo '== Q4 working memory shape: active rows per conversation (coordinator) =='
SELECT percentile_disc(ARRAY[0.5,0.9,0.99]) WITHIN GROUP (ORDER BY n) AS active_rows_p50_90_99,
       percentile_disc(ARRAY[0.5,0.9,0.99]) WITHIN GROUP (ORDER BY chars) AS active_chars_p50_90_99,
       count(*) AS conversations
  FROM (SELECT conversation_id, count(*) AS n, sum(length(content)) AS chars
          FROM working_memory WHERE agent_id = 'coordinator' AND archived = false
         GROUP BY 1) s;

\echo '== Q4b row size by role (coordinator, active, last 30d) =='
SELECT role, count(*),
       percentile_disc(ARRAY[0.5,0.9,0.99]) WITHIN GROUP (ORDER BY length(content)) AS chars_p50_90_99,
       max(length(content)) AS chars_max
  FROM working_memory
 WHERE agent_id = 'coordinator' AND created_at > now() - interval '30 days'
 GROUP BY 1;

\echo '== Q5 summarization passes last 14d, and archived depth =='
SELECT agent_id, count(*) AS summary_rows_14d,
       count(DISTINCT conversation_id) AS conversations,
       round(avg(length(content))) AS avg_summary_chars
  FROM working_memory
 WHERE role = 'system' AND content LIKE '[Conversation summary]%'
   AND created_at > now() - interval '14 days'
 GROUP BY 1 ORDER BY 2 DESC;

SELECT agent_id,
       percentile_disc(ARRAY[0.5,0.9,0.99]) WITHIN GROUP (ORDER BY archived_n) AS archived_rows_per_conv_p50_90_99,
       max(archived_n) AS max_archived
  FROM (SELECT agent_id, conversation_id, count(*) FILTER (WHERE archived) AS archived_n
          FROM working_memory GROUP BY 1, 2) s
 GROUP BY 1 ORDER BY 1;

\echo '== Q6 re-fetch signal: same tool+input in a later task of the same conversation within 48h (read tools, 14d) =='
WITH inv AS (
  SELECT coalesce(conversation_id, payload->>'conversationId') AS conversation_id,
         payload->>'taskEventId' AS task, timestamp,
         payload->>'toolName' AS tool, md5((payload->'input')::text) AS ih
    FROM audit_log
   WHERE event_type = 'tool.invoke' AND timestamp > now() - interval '14 days'
     AND coalesce(conversation_id, payload->>'conversationId') IS NOT NULL
     AND payload->>'taskEventId' IS NOT NULL
)
SELECT a.tool, count(*) AS repeats
  FROM inv a JOIN inv b
    ON a.conversation_id = b.conversation_id AND a.tool = b.tool AND a.ih = b.ih
   AND b.task <> a.task AND b.timestamp > a.timestamp AND b.timestamp < a.timestamp + interval '48 hours'
 GROUP BY 1 ORDER BY 2 DESC LIMIT 15;
