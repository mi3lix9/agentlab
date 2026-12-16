-- a run whose snapshot does not say its stage yet takes it from its column, which the snapshot owns from here on
UPDATE `runs` SET `saved` = json_set(`saved`, '$.stage', `stage`) WHERE json_extract(`saved`, '$.stage') IS NOT `stage`;--> statement-breakpoint
-- the old stage, stop_cause, stop_by and resume_to columns are dropped: the stage is read from the saved snapshot, and why
-- a run is over and where it resumes to are worked out from its stage and facts
-- the columns hold seconds until the rebuild of effects below converts them
ALTER TABLE `effects` RENAME COLUMN `due` TO `due_ms`;--> statement-breakpoint
ALTER TABLE `effects` RENAME COLUMN `at` TO `at_ms`;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_runs` (
	`run_id` text PRIMARY KEY,
	`dispatch` text NOT NULL,
	`saved` text NOT NULL,
	`facts` text NOT NULL,
	`stage` text GENERATED ALWAYS AS (json_extract(saved, '$.stage')) VIRTUAL NOT NULL,
	`issue_id` text GENERATED ALWAYS AS (json_extract(dispatch, '$.issue.id')) VIRTUAL,
	`board` text GENERATED ALWAYS AS (json_extract(dispatch, '$.issue.board.id')) VIRTUAL,
	`identifier` text GENERATED ALWAYS AS (json_extract(dispatch, '$.issue.identifier')) VIRTUAL,
	`thread` text GENERATED ALWAYS AS (json_extract(facts, '$.thread')) VIRTUAL,
	`updated_ms` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_runs`(`run_id`, `dispatch`, `saved`, `facts`, `updated_ms`) SELECT `run_id`, `dispatch`, `saved`, `facts`, `updated_ms` FROM `runs`;--> statement-breakpoint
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
	`due_ms` integer DEFAULT 0 NOT NULL,
	`why` text DEFAULT '' NOT NULL,
	`at_ms` integer NOT NULL,
	CONSTRAINT `fk_effects_run_id_runs_run_id_fk` FOREIGN KEY (`run_id`) REFERENCES `runs`(`run_id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_effects`(`id`, `run_id`, `key`, `lane`, `effect`, `state`, `tries`, `due_ms`, `why`, `at_ms`)
-- seconds become ms
SELECT `id`, `run_id`, `key`, `lane`, `effect`, `state`, `tries`, CAST(ROUND(`due_ms` * 1000) AS integer), `why`,
  CAST(ROUND(`at_ms` * 1000) AS integer)
FROM `effects`;--> statement-breakpoint
DROP TABLE `effects`;--> statement-breakpoint
ALTER TABLE `__new_effects` RENAME TO `effects`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `runs_updated` ON `runs` (`updated_ms`);--> statement-breakpoint
CREATE INDEX `runs_open` ON `runs` (`stage`) WHERE stage not in ('merged', 'stopped', 'failed');--> statement-breakpoint
CREATE INDEX `runs_issue` ON `runs` (`issue_id`);--> statement-breakpoint
CREATE INDEX `runs_issue_ref` ON `runs` (`board`,`identifier`);--> statement-breakpoint
CREATE INDEX `runs_thread` ON `runs` (`thread`);--> statement-breakpoint
CREATE INDEX `effects_drain` ON `effects` (`run_id`,`lane`,`state`,`id`);