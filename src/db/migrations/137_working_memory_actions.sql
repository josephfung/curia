-- Up Migration
-- Side-effecting actions Curia took in a turn (#2914).
--
-- A turn's row holds only the reply text, so the next turn could not see that
-- the previous one had already created a task or scheduled a wake, and did it
-- again. The runtime now stores one short line per action on the assistant
-- row, built in code from the tool call (never from tool-result text or
-- outsider content). History shows them as a system row after that turn.
--
-- A summary row carries forward the most recent lines of the rows it archived,
-- so actions outlive summarization.
--
-- Null means no actions recorded. No backfill and no index: readers load a
-- conversation's active rows and read the column in process.

ALTER TABLE working_memory
  ADD COLUMN actions text[] NULL;

-- Down Migration
-- Dropping the column loses the action records. The turns themselves stay.
ALTER TABLE working_memory DROP COLUMN IF EXISTS actions;
