-- the columns renamed here hold seconds until the rebuilds below convert them to ms; a watch's child rows whose watch is
-- gone are dropped (the new foreign keys refuse them)
ALTER TABLE `mentions` RENAME COLUMN `at` TO `at_ms`;--> statement-breakpoint
ALTER TABLE `handovers` RENAME COLUMN `created` TO `created_ms`;--> statement-breakpoint
ALTER TABLE `handovers` RENAME COLUMN `taken` TO `taken_ms`;--> statement-breakpoint
ALTER TABLE `handovers` RENAME COLUMN `answered` TO `answered_ms`;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_watch_checks` (
	`id` text PRIMARY KEY,
	`watch_id` text NOT NULL,
	`thread` text NOT NULL,
	`model` text DEFAULT '' NOT NULL,
	`run_id` text DEFAULT '' NOT NULL,
	`from` real NOT NULL,
	`at` real NOT NULL,
	`state` text NOT NULL,
	`why` text DEFAULT '' NOT NULL,
	`output` text,
	CONSTRAINT `fk_watch_checks_watch_id_watches_id_fk` FOREIGN KEY (`watch_id`) REFERENCES `watches`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_watch_checks`(`id`, `watch_id`, `thread`, `model`, `run_id`, `from`, `at`, `state`, `why`, `output`) SELECT `id`, `watch_id`, `thread`, `model`, `run_id`, `from`, `at`, `state`, `why`, `output` FROM `watch_checks`
WHERE `watch_id` IN (SELECT `id` FROM `watches`);--> statement-breakpoint
DROP TABLE `watch_checks`;--> statement-breakpoint
ALTER TABLE `__new_watch_checks` RENAME TO `watch_checks`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_watch_claims` (
	`id` text PRIMARY KEY,
	`watch_id` text NOT NULL,
	`spec` text NOT NULL,
	`state` text NOT NULL,
	`context` text NOT NULL,
	CONSTRAINT `fk_watch_claims_watch_id_watches_id_fk` FOREIGN KEY (`watch_id`) REFERENCES `watches`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_watch_claims`(`id`, `watch_id`, `spec`, `state`, `context`) SELECT `id`, `watch_id`, `spec`, `state`, `context` FROM `watch_claims`
WHERE `watch_id` IN (SELECT `id` FROM `watches`);--> statement-breakpoint
DROP TABLE `watch_claims`;--> statement-breakpoint
ALTER TABLE `__new_watch_claims` RENAME TO `watch_claims`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_watch_hits` (
	`id` text PRIMARY KEY,
	`watch_id` text NOT NULL,
	`claim` text DEFAULT '' NOT NULL,
	`is_new` integer DEFAULT false NOT NULL,
	`title` text NOT NULL,
	`why` text DEFAULT '' NOT NULL,
	`severe` integer DEFAULT false NOT NULL,
	`evidence` text DEFAULT '[]' NOT NULL,
	`first` real NOT NULL,
	`last` real NOT NULL,
	`woken` integer DEFAULT false NOT NULL,
	`models` text DEFAULT '{"triage":"","fix":""}' NOT NULL,
	`fix_state` text,
	`fix_context` text,
	CONSTRAINT `fk_watch_hits_watch_id_watches_id_fk` FOREIGN KEY (`watch_id`) REFERENCES `watches`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_watch_hits`(`id`, `watch_id`, `claim`, `is_new`, `title`, `why`, `severe`, `evidence`, `first`, `last`, `woken`, `models`, `fix_state`, `fix_context`) SELECT `id`, `watch_id`, `claim`, `is_new`, `title`, `why`, `severe`, `evidence`, `first`, `last`, `woken`, `models`, `fix_state`, `fix_context` FROM `watch_hits`
WHERE `watch_id` IN (SELECT `id` FROM `watches`);--> statement-breakpoint
DROP TABLE `watch_hits`;--> statement-breakpoint
ALTER TABLE `__new_watch_hits` RENAME TO `watch_hits`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_watch_notices` (
	`id` text PRIMARY KEY,
	`watch_id` text NOT NULL,
	`kind` text NOT NULL,
	`text` text NOT NULL,
	`called` text,
	`buttons` text DEFAULT '[]' NOT NULL,
	`created` real NOT NULL,
	`taken` real,
	CONSTRAINT `fk_watch_notices_watch_id_watches_id_fk` FOREIGN KEY (`watch_id`) REFERENCES `watches`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_watch_notices`(`id`, `watch_id`, `kind`, `text`, `called`, `buttons`, `created`, `taken`) SELECT `id`, `watch_id`, `kind`, `text`, `called`, `buttons`, `created`, `taken` FROM `watch_notices`
WHERE `watch_id` IN (SELECT `id` FROM `watches`);--> statement-breakpoint
DROP TABLE `watch_notices`;--> statement-breakpoint
ALTER TABLE `__new_watch_notices` RENAME TO `watch_notices`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_mentions` (
	`mention_id` text PRIMARY KEY,
	`issue` text NOT NULL,
	`root` text NOT NULL,
	`companion` text NOT NULL,
	`thread` text DEFAULT '' NOT NULL,
	`state` text NOT NULL,
	`context` text,
	`at_ms` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_mentions`(`mention_id`, `issue`, `root`, `companion`, `thread`, `state`, `context`, `at_ms`)
SELECT `mention_id`, `issue`, `root`, `companion`, `thread`, `state`, `context`, CAST(ROUND(`at_ms` * 1000) AS integer)
FROM `mentions`;--> statement-breakpoint
DROP TABLE `mentions`;--> statement-breakpoint
ALTER TABLE `__new_mentions` RENAME TO `mentions`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_handovers` (
	`id` text PRIMARY KEY,
	`run_id` text NOT NULL,
	`kind` text NOT NULL,
	`repo` text NOT NULL,
	`number` integer NOT NULL,
	`state` text NOT NULL,
	`verdict` text DEFAULT '' NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`url` text DEFAULT '' NOT NULL,
	`head` text DEFAULT '' NOT NULL,
	`problem` text DEFAULT '' NOT NULL,
	`created_ms` integer NOT NULL,
	`taken_ms` integer,
	`taker` text,
	`answered_ms` integer
);
--> statement-breakpoint
INSERT INTO `__new_handovers`(`id`, `run_id`, `kind`, `repo`, `number`, `state`, `verdict`, `summary`, `url`, `head`, `problem`, `created_ms`, `taken_ms`, `taker`, `answered_ms`)
SELECT `id`, `run_id`, `kind`, `repo`, `number`, `state`, `verdict`, `summary`, `url`, `head`, `problem`,
  CAST(ROUND(`created_ms` * 1000) AS integer), CAST(ROUND(`taken_ms` * 1000) AS integer), `taker`,
  CAST(ROUND(`answered_ms` * 1000) AS integer)
FROM `handovers`;--> statement-breakpoint
DROP TABLE `handovers`;--> statement-breakpoint
ALTER TABLE `__new_handovers` RENAME TO `handovers`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `watch_checks_watch` ON `watch_checks` (`watch_id`);--> statement-breakpoint
CREATE INDEX `watch_claims_watch` ON `watch_claims` (`watch_id`);--> statement-breakpoint
CREATE INDEX `watch_hits_watch` ON `watch_hits` (`watch_id`);--> statement-breakpoint
CREATE INDEX `watch_hits_fix` ON `watch_hits` (`fix_state`);--> statement-breakpoint
CREATE INDEX `watch_notices_watch` ON `watch_notices` (`watch_id`);--> statement-breakpoint
CREATE INDEX `watch_notices_open` ON `watch_notices` (`taken`);--> statement-breakpoint
CREATE INDEX `mentions_state` ON `mentions` (`state`);--> statement-breakpoint
CREATE INDEX `handovers_run` ON `handovers` (`run_id`,`state`);--> statement-breakpoint
CREATE INDEX `handovers_pr` ON `handovers` (`repo`,`number`);