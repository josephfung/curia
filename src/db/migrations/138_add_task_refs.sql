-- 138_add_task_refs.sql
--
-- #2920: a task names the drafts, threads and messages it waits on only in prose (its
-- description or progress notes), so a send, a deleted draft or a reply on that thread
-- cannot find it. `refs` holds them as structured data, written by code from tool results:
--   [{ "kind": "thread" | "draft" | "message", "id": "<provider id>", "mailbox": "<mailbox id>"? }]
-- The GIN index (jsonb_path_ops) serves containment lookups such as
--   refs @> '[{"kind":"thread","id":"..."}]'.

-- Up Migration

ALTER TABLE tasks ADD COLUMN refs JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE INDEX idx_tasks_refs ON tasks USING GIN (refs jsonb_path_ops);

-- Down Migration

DROP INDEX IF EXISTS idx_tasks_refs;
ALTER TABLE tasks DROP COLUMN IF EXISTS refs;
