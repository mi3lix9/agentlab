-- a wait's state is its machine's (waiting, resetting, resumed, cancelled): `sent` is resumed ("continue" was taken) and
-- `dropped` is cancelled (its chat went on, or was settled, first); waiting stays. A state already renamed is kept, so
-- running this again changes nothing. The table is rebuilt because its CHECK names the states.
CREATE TEMP TABLE `_waits_machine` AS
SELECT
  (SELECT count(*) FROM `waits`) AS `total`,
  (SELECT count(*) FROM `waits` WHERE `state` = 'waiting') AS `waiting`,
  (SELECT count(*) FROM `waits` WHERE `state` IN ('sent', 'resumed')) AS `resumed`,
  (SELECT count(*) FROM `waits` WHERE `state` IN ('dropped', 'cancelled')) AS `cancelled`;--> statement-breakpoint
CREATE TABLE `__new_waits` (
	`t3_run_id` text PRIMARY KEY,
	`thread_id` text NOT NULL,
	`stopped_ms` integer NOT NULL,
	`resets_ms` integer,
	`due_ms` integer NOT NULL,
	`state` text DEFAULT 'waiting' NOT NULL,
	`updated_ms` integer NOT NULL,
	CONSTRAINT "waits_state" CHECK("state" in ('waiting', 'resetting', 'resumed', 'cancelled'))
);
--> statement-breakpoint
INSERT INTO `__new_waits`(`t3_run_id`, `thread_id`, `stopped_ms`, `resets_ms`, `due_ms`, `state`, `updated_ms`)
SELECT `t3_run_id`, `thread_id`, `stopped_ms`, `resets_ms`, `due_ms`,
  CASE `state` WHEN 'sent' THEN 'resumed' WHEN 'dropped' THEN 'cancelled' ELSE `state` END, `updated_ms`
FROM `waits`;--> statement-breakpoint
DROP TABLE `waits`;--> statement-breakpoint
ALTER TABLE `__new_waits` RENAME TO `waits`;--> statement-breakpoint
CREATE INDEX `waits_due` ON `waits` (`state`,`due_ms`);--> statement-breakpoint
CREATE INDEX `waits_thread` ON `waits` (`thread_id`);--> statement-breakpoint
-- read back: no wait was added or lost and each state holds the waits of the old states it came from (a violation fails
-- the migration, which is then not applied)
CREATE TEMP TABLE `_waits_machine_read_back` (`ok` integer NOT NULL CHECK (`ok` = 1));--> statement-breakpoint
INSERT INTO `_waits_machine_read_back`
SELECT (SELECT count(*) FROM `waits`) = (SELECT `total` FROM `_waits_machine`)
  AND (SELECT count(*) FROM `waits` WHERE `state` = 'waiting') = (SELECT `waiting` FROM `_waits_machine`)
  AND (SELECT count(*) FROM `waits` WHERE `state` = 'resumed') = (SELECT `resumed` FROM `_waits_machine`)
  AND (SELECT count(*) FROM `waits` WHERE `state` = 'cancelled') = (SELECT `cancelled` FROM `_waits_machine`);--> statement-breakpoint
DROP TABLE `_waits_machine_read_back`;--> statement-breakpoint
DROP TABLE `_waits_machine`;
