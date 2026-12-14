-- Up Migration

-- The task a Bullpen consult serves (#2969). Set by bullpen-post's task_id input; the
-- dispatcher carries it on a wake when the thread is the agent's only pending thread, so the
-- participants' email drafts link to the task. No foreign key: a deleted task only means a later draft links to nothing,
-- which the draft tool already reports.
ALTER TABLE bullpen_threads ADD COLUMN task_id UUID;

-- Down Migration

ALTER TABLE bullpen_threads DROP COLUMN IF EXISTS task_id;
