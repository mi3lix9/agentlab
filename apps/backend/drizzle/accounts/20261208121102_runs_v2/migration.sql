CREATE TABLE `chats` (
	`thread_id` text PRIMARY KEY,
	`purpose` text NOT NULL,
	`mention_id` text,
	`companion_id` text,
	`persona_id` text,
	`request_id` text UNIQUE,
	`created_ms` integer NOT NULL,
	`archived_ms` integer,
	CONSTRAINT `fk_chats_mention_id_mentions_mention_id_fk` FOREIGN KEY (`mention_id`) REFERENCES `mentions`(`mention_id`) ON DELETE SET NULL,
	CONSTRAINT "chats_purpose" CHECK("purpose" in ('plan', 'work', 'review', 'fix', 'mention', 'bridge', 'watch', 'check'))
);
--> statement-breakpoint
-- a chat a companion bot started over the bridge: its companion, and the record it was granted when it had one
INSERT INTO `chats` (`thread_id`, `purpose`, `companion_id`, `persona_id`, `created_ms`)
SELECT b.`thread`, 'bridge', b.`companion`, g.`companion`, CAST(MIN(b.`at`, COALESCE(g.`at`, b.`at`)) * 1000 AS integer)
FROM `bridged_threads` b LEFT JOIN `grants` g ON g.`thread` = b.`thread`;
--> statement-breakpoint
-- a chat only granted: a companion's @mention run (its mention) or a companion chat from before bridged_threads
INSERT INTO `chats` (`thread_id`, `purpose`, `mention_id`, `persona_id`, `created_ms`)
SELECT g.`thread`, CASE WHEN m.`mention_id` IS NULL THEN 'bridge' ELSE 'mention' END, m.`mention_id`, g.`companion`,
  CAST(g.`at` * 1000 AS integer)
FROM `grants` g
LEFT JOIN (SELECT `thread`, MAX(`mention_id`) AS `mention_id` FROM `mentions` WHERE `thread` != '' GROUP BY `thread`) m
  ON m.`thread` = g.`thread`
WHERE g.`thread` NOT IN (SELECT `thread` FROM `bridged_threads`);
--> statement-breakpoint
-- the bridge start that opened each chat, so a retried start still gets it
UPDATE `chats` SET `request_id` = (
  SELECT s.`request_id` FROM `starts` s WHERE s.`thread` = `chats`.`thread_id` ORDER BY s.`at` DESC LIMIT 1
) WHERE `thread_id` IN (SELECT `thread` FROM `starts`);
--> statement-breakpoint
INSERT INTO `chats` (`thread_id`, `purpose`, `request_id`, `created_ms`)
SELECT s.`thread`, 'bridge', MAX(s.`request_id`), CAST(MIN(s.`at`) * 1000 AS integer)
FROM `starts` s WHERE s.`thread` NOT IN (SELECT `thread_id` FROM `chats`) GROUP BY s.`thread`;
--> statement-breakpoint
CREATE TABLE `waits` (
	`t3_run_id` text PRIMARY KEY,
	`thread_id` text NOT NULL,
	`stopped_ms` integer NOT NULL,
	`resets_ms` integer,
	`due_ms` integer NOT NULL,
	`state` text DEFAULT 'waiting' NOT NULL,
	`updated_ms` integer NOT NULL,
	CONSTRAINT "waits_state" CHECK("state" in ('waiting', 'sent', 'dropped'))
);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_runs` (
	`run_id` text PRIMARY KEY,
	`dispatch` text NOT NULL,
	`saved` text NOT NULL,
	`facts` text NOT NULL,
	`stage` text NOT NULL,
	`resume_to` text DEFAULT '' NOT NULL,
	`stop_cause` text DEFAULT '' NOT NULL,
	`stop_by` text DEFAULT '' NOT NULL,
	`updated_ms` integer NOT NULL,
	CONSTRAINT "runs_resume_to" CHECK("resume_to" in ('', 'plan', 'work', 'review')),
	CONSTRAINT "runs_stop_cause" CHECK("stop_cause" in ('', 'person', 'docket', 'limit', 'failed', 'agentlab'))
);
--> statement-breakpoint
-- seconds become ms; an over run keeps why it ended, from the words its card shows ('stopped by <who>', 'plan declined')
INSERT INTO `__new_runs`(`run_id`, `dispatch`, `saved`, `facts`, `stage`, `stop_cause`, `stop_by`, `updated_ms`)
SELECT `run_id`, `dispatch`, `saved`, `facts`, `stage`,
  CASE
    WHEN `stage` = 'failed' THEN 'failed'
    WHEN `stage` IN ('stopping', 'stopped') AND json_extract(`facts`, '$.ended') = 'plan declined' THEN 'person'
    WHEN `stage` IN ('stopping', 'stopped') THEN 'docket'
    ELSE ''
  END,
  CASE
    WHEN `stage` = 'failed' THEN 'agentlab'
    WHEN `stage` IN ('stopping', 'stopped') AND json_extract(`facts`, '$.ended') LIKE 'stopped by %'
      THEN substr(json_extract(`facts`, '$.ended'), 12)
    ELSE ''
  END,
  CAST(`updated` * 1000 AS integer)
FROM `runs`;--> statement-breakpoint
DROP TABLE `runs`;--> statement-breakpoint
ALTER TABLE `__new_runs` RENAME TO `runs`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_effects` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`run_id` text NOT NULL,
	`key` text NOT NULL UNIQUE,
	`lane` text NOT NULL,
	`effect` text NOT NULL,
	`state` text NOT NULL,
	`tries` integer DEFAULT 0 NOT NULL,
	`due` real DEFAULT 0 NOT NULL,
	`why` text DEFAULT '' NOT NULL,
	`at` real NOT NULL,
	CONSTRAINT `fk_effects_run_id_runs_run_id_fk` FOREIGN KEY (`run_id`) REFERENCES `runs`(`run_id`) ON DELETE CASCADE
);
--> statement-breakpoint
-- an effect whose run is gone owes nothing any more (the new foreign key refuses it)
INSERT INTO `__new_effects`(`id`, `run_id`, `key`, `lane`, `effect`, `state`, `tries`, `due`, `why`, `at`) SELECT `id`, `run_id`, `key`, `lane`, `effect`, `state`, `tries`, `due`, `why`, `at` FROM `effects`
WHERE `run_id` IN (SELECT `run_id` FROM `runs`);--> statement-breakpoint
DROP TABLE `effects`;--> statement-breakpoint
ALTER TABLE `__new_effects` RENAME TO `effects`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `runs_updated` ON `runs` (`updated_ms`);--> statement-breakpoint
CREATE INDEX `runs_open` ON `runs` (`stage`) WHERE stage not in ('merged', 'stopped', 'failed');--> statement-breakpoint
CREATE INDEX `effects_drain` ON `effects` (`run_id`,`lane`,`state`,`id`);--> statement-breakpoint
CREATE INDEX `chats_companion` ON `chats` (`companion_id`);--> statement-breakpoint
CREATE INDEX `chats_mention` ON `chats` (`mention_id`);--> statement-breakpoint
CREATE INDEX `waits_due` ON `waits` (`state`,`due_ms`);--> statement-breakpoint
CREATE INDEX `waits_thread` ON `waits` (`thread_id`);--> statement-breakpoint
CREATE INDEX `handovers_run` ON `handovers` (`run_id`,`state`);--> statement-breakpoint
CREATE INDEX `handovers_pr` ON `handovers` (`repo`,`number`);--> statement-breakpoint
CREATE INDEX `mentions_state` ON `mentions` (`state`);--> statement-breakpoint
CREATE INDEX `watch_checks_watch` ON `watch_checks` (`watch_id`);--> statement-breakpoint
CREATE INDEX `watch_claims_watch` ON `watch_claims` (`watch_id`);--> statement-breakpoint
CREATE INDEX `watch_hits_watch` ON `watch_hits` (`watch_id`);--> statement-breakpoint
CREATE INDEX `watch_hits_fix` ON `watch_hits` (`fix_state`);--> statement-breakpoint
CREATE INDEX `watch_notices_watch` ON `watch_notices` (`watch_id`);--> statement-breakpoint
CREATE INDEX `watch_notices_open` ON `watch_notices` (`taken`);--> statement-breakpoint
CREATE INDEX `watches_state` ON `watches` (`state`);--> statement-breakpoint
DROP TABLE `bridged_threads`;--> statement-breakpoint
DROP TABLE `grants`;--> statement-breakpoint
DROP TABLE `starts`;