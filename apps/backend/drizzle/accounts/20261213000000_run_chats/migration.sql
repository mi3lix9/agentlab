-- a run's chats are kept once, in `chats` (run_id): the work chat ('work'), the chat that holds its plan when that is
-- not the work chat ('plan') and the agent's own review chat ('review'); runs.facts no longer holds them
ALTER TABLE `chats` ADD `run_id` text REFERENCES `runs`(`run_id`) ON DELETE SET NULL;--> statement-breakpoint
CREATE INDEX `chats_run` ON `chats` (`run_id`);--> statement-breakpoint
-- each chat a run names, once: a chat several runs named (a run that went back to an earlier run's chat) is the run's
-- that has not ended, else the newest run's; it is made as of the first run's first effect (else its last save)
CREATE TEMP TABLE `_run_chats` AS
WITH named AS (
  SELECT `run_id`, `updated_ms`, `stage`, json_extract(`facts`, '$.thread') AS `thread`, 'work' AS `purpose`, 0 AS `rank` FROM `runs`
  UNION ALL
  SELECT `run_id`, `updated_ms`, `stage`, json_extract(`facts`, '$.planThread'), 'plan', 1 FROM `runs`
  WHERE json_extract(`facts`, '$.planThread') IS NOT json_extract(`facts`, '$.thread')
  UNION ALL
  SELECT `run_id`, `updated_ms`, `stage`, json_extract(`facts`, '$.reviewThread'), 'review', 2 FROM `runs`
), live AS (
  SELECT `run_id`, `thread`, `purpose`, `updated_ms`, `rank`,
    `stage` IN ('stopping', 'stopped', 'failed', 'merged') AS `over`,
    coalesce((SELECT min(`at_ms`) FROM `effects` e WHERE e.`run_id` = named.`run_id`), `updated_ms`) AS `born_ms`
  FROM named WHERE `thread` IS NOT NULL AND `thread` <> ''
), ranked AS (
  SELECT `run_id`, `thread`, `purpose`,
    min(`born_ms`) OVER (PARTITION BY `thread`) AS `created_ms`,
    row_number() OVER (PARTITION BY `thread` ORDER BY `over`, `updated_ms` DESC, `run_id` DESC, `rank`) AS `n`
  FROM live
)
SELECT `thread`, `purpose`, `run_id`, `created_ms` FROM ranked WHERE `n` = 1;--> statement-breakpoint
INSERT INTO `chats` (`thread_id`, `purpose`, `run_id`, `created_ms`)
SELECT `thread`, `purpose`, `run_id`, `created_ms` FROM `_run_chats` WHERE true
ON CONFLICT (`thread_id`) DO UPDATE SET `run_id` = excluded.`run_id`, `purpose` = excluded.`purpose`
WHERE `chats`.`run_id` IS NULL AND `chats`.`purpose` IN ('plan', 'work', 'review', 'fix');--> statement-breakpoint
-- read back before anything is taken out of the facts: every chat named is bound to its run with its purpose, and no
-- chat is bound that was not named (a violation fails the migration, which is then not applied)
CREATE TEMP TABLE `_run_chats_read_back` (`ok` integer NOT NULL CHECK (`ok` = 1));--> statement-breakpoint
INSERT INTO `_run_chats_read_back`
SELECT (SELECT count(*) FROM `_run_chats`) = (SELECT count(*) FROM `chats` WHERE `run_id` IS NOT NULL)
  AND NOT EXISTS (
    SELECT 1 FROM `_run_chats` n
    WHERE NOT EXISTS (
      SELECT 1 FROM `chats` c WHERE c.`thread_id` = n.`thread` AND c.`run_id` = n.`run_id` AND c.`purpose` = n.`purpose`
    )
  );--> statement-breakpoint
DROP INDEX IF EXISTS `runs_thread`;--> statement-breakpoint
ALTER TABLE `runs` DROP COLUMN `thread`;--> statement-breakpoint
UPDATE `runs` SET `facts` = json_remove(`facts`, '$.thread', '$.planThread', '$.reviewThread');--> statement-breakpoint
DROP TABLE `_run_chats_read_back`;--> statement-breakpoint
DROP TABLE `_run_chats`;
