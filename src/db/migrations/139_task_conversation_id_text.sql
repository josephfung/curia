-- 139_task_conversation_id_text.sql
--
-- #2742: a task records the conversation it was created in, so a later turn in that
-- conversation is shown the open task and a heartbeat wake can read what happened there.
-- The column has existed since 008 as UUID, but conversation ids are text
-- ('signal:+1…', 'scheduler:<job>:<run>', web thread ids), and nothing ever wrote it,
-- so every row is NULL and the type change rewrites no data.
-- The partial index serves the per-turn lookup of a conversation's open tasks.

-- Up Migration

ALTER TABLE tasks ALTER COLUMN conversation_id TYPE TEXT USING conversation_id::text;
CREATE INDEX idx_tasks_conversation_active ON tasks (conversation_id)
  WHERE conversation_id IS NOT NULL AND status IN ('open', 'in_progress', 'blocked', 'waiting');

-- Down Migration

DROP INDEX IF EXISTS idx_tasks_conversation_active;
ALTER TABLE tasks ALTER COLUMN conversation_id TYPE UUID USING (
  CASE WHEN conversation_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN conversation_id::uuid END
);
