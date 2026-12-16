-- Linear's sync gets tables of its own: a board's settings and the teams its key sees (board_linear,
-- board_linear_teams), its re-sync as it goes (linear_jobs), an issue's link to its Linear issue (issue_linear: its sync
-- state, Linear's assignee and parent) and every value sent to Linear (linear_pushes), which echo detection reads instead
-- of the history. Times are ms. Each is copied before the JSON and text columns go; openDb runs migrations with foreign
-- keys off.
CREATE TABLE `board_linear` (
	`board` text PRIMARY KEY,
	`on` integer DEFAULT false NOT NULL,
	`team` text DEFAULT '' NOT NULL,
	`label` text DEFAULT '' NOT NULL,
	`comments` integer DEFAULT false NOT NULL,
	`state` text DEFAULT 'off' NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`last_ok_ms` integer DEFAULT 0 NOT NULL,
	`cursor_ms` integer DEFAULT 0 NOT NULL,
	`key_by` text DEFAULT '' NOT NULL,
	`me_id` text DEFAULT '' NOT NULL,
	`me_name` text DEFAULT '' NOT NULL,
	`me_email` text DEFAULT '' NOT NULL,
	`me_avatar` text DEFAULT '' NOT NULL,
	`repaired` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `fk_board_linear_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE,
	CONSTRAINT "board_linear_state" CHECK("state" in ('off', 'setup', 'ok', 'error'))
);
--> statement-breakpoint
INSERT INTO `board_linear` (`board`, `on`, `team`, `label`, `comments`, `state`, `note`, `last_ok_ms`, `cursor_ms`,
	`key_by`, `me_id`, `me_name`, `me_email`, `me_avatar`, `repaired`)
SELECT `id`,
	coalesce(json_extract(`linear`, '$.on'), 0),
	coalesce(json_extract(`linear`, '$.team'), ''),
	coalesce(json_extract(`linear`, '$.label'), ''),
	coalesce(json_extract(`linear`, '$.comments'), 0),
	CASE WHEN json_extract(`linear`, '$.state') IN ('off', 'setup', 'ok', 'error') THEN json_extract(`linear`, '$.state') ELSE 'off' END,
	coalesce(json_extract(`linear`, '$.note'), ''),
	coalesce(json_extract(`linear`, '$.at'), 0),
	coalesce(CASE WHEN json_type(`linear`, '$.cursor') = 'text'
		THEN cast(unixepoch(nullif(json_extract(`linear`, '$.cursor'), ''), 'subsec') * 1000 AS integer) END, 0),
	coalesce(json_extract(`linear`, '$.by'), ''),
	coalesce(json_extract(`linear`, '$.me.id'), ''),
	coalesce(json_extract(`linear`, '$.me.name'), ''),
	coalesce(json_extract(`linear`, '$.me.email'), ''),
	coalesce(json_extract(`linear`, '$.me.avatar'), ''),
	coalesce(json_extract(`linear`, '$.repaired'), 0)
FROM `boards` WHERE json_valid(`linear`);
--> statement-breakpoint
CREATE TABLE `board_linear_teams` (
	`board` text NOT NULL,
	`id` text NOT NULL,
	`key` text NOT NULL,
	`name` text NOT NULL,
	CONSTRAINT `board_linear_teams_pk` PRIMARY KEY(`board`, `id`),
	CONSTRAINT `fk_board_linear_teams_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT OR IGNORE INTO `board_linear_teams` (`board`, `id`, `key`, `name`)
SELECT `b`.`id`, json_extract(`t`.`value`, '$.id'), coalesce(json_extract(`t`.`value`, '$.key'), ''), coalesce(json_extract(`t`.`value`, '$.name'), '')
FROM `boards` AS `b`, json_each(CASE WHEN json_valid(`b`.`linear`) THEN `b`.`linear` ELSE '{}' END, '$.teams') AS `t`
WHERE json_extract(`t`.`value`, '$.id') IS NOT NULL;
--> statement-breakpoint
CREATE TABLE `linear_jobs` (
	`board` text NOT NULL,
	`kind` text NOT NULL,
	`state` text NOT NULL,
	`done` integer DEFAULT 0 NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`changed` integer DEFAULT 0 NOT NULL,
	`at_ms` integer NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	CONSTRAINT `linear_jobs_pk` PRIMARY KEY(`board`, `kind`),
	CONSTRAINT `fk_linear_jobs_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE,
	CONSTRAINT "linear_jobs_kind" CHECK("kind" in ('import', 'repair')),
	CONSTRAINT "linear_jobs_state" CHECK("state" in ('running', 'done', 'error'))
);
--> statement-breakpoint
INSERT INTO `linear_jobs` (`board`, `kind`, `state`, `done`, `total`, `changed`, `at_ms`, `note`)
SELECT `id`, 'repair', json_extract(`linear`, '$.repair.state'), coalesce(json_extract(`linear`, '$.repair.done'), 0),
	coalesce(json_extract(`linear`, '$.repair.total'), 0), coalesce(json_extract(`linear`, '$.repair.changed'), 0),
	coalesce(json_extract(`linear`, '$.repair.at'), 0), coalesce(json_extract(`linear`, '$.repair.note'), '')
FROM `boards`
WHERE json_valid(`linear`) AND json_extract(`linear`, '$.repair.state') IN ('running', 'done', 'error');
--> statement-breakpoint
CREATE TABLE `issue_linear` (
	`issue` text PRIMARY KEY,
	`linear_id` text,
	`linear_key` text,
	`url` text,
	`seen_ms` integer DEFAULT 0 NOT NULL,
	`sync` text DEFAULT 'ok' NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`rev` integer DEFAULT 0 NOT NULL,
	`assignee_id` text,
	`assignee_name` text,
	`assignee_email` text,
	`assignee_avatar` text,
	`parent_id` text,
	`parent_key` text,
	`parent_title` text,
	`parent_url` text,
	`parent_state` text,
	`parent_type` text,
	CONSTRAINT `fk_issue_linear_issue_issues_id_fk` FOREIGN KEY (`issue`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT "issue_linear_sync" CHECK("sync" in ('ok', 'pending', 'error'))
);
--> statement-breakpoint
-- an issue that never touched Linear (no link, no sync state, nobody of Linear's on it) has no row; a push in flight
-- (its note 'sending') is pending again
INSERT INTO `issue_linear` (`issue`, `linear_id`, `linear_key`, `url`, `seen_ms`, `sync`, `note`, `assignee_id`,
	`assignee_name`, `assignee_email`, `assignee_avatar`, `parent_id`, `parent_key`, `parent_title`, `parent_url`,
	`parent_state`, `parent_type`)
SELECT `id`, nullif(`linearId`, ''), nullif(`linearKey`, ''), nullif(`linearUrl`, ''),
	coalesce(cast(unixepoch(nullif(`linearSeen`, ''), 'subsec') * 1000 AS integer), 0),
	CASE WHEN json_extract(`linearSync`, '$.state') IN ('ok', 'pending', 'error') THEN json_extract(`linearSync`, '$.state') ELSE 'ok' END,
	CASE WHEN json_extract(`linearSync`, '$.note') = 'sending' THEN '' ELSE coalesce(json_extract(`linearSync`, '$.note'), '') END,
	json_extract(`linearAssignee`, '$.id'), json_extract(`linearAssignee`, '$.name'),
	json_extract(`linearAssignee`, '$.email'), json_extract(`linearAssignee`, '$.avatar'),
	json_extract(`linearParent`, '$.id'), json_extract(`linearParent`, '$.identifier'),
	json_extract(`linearParent`, '$.title'), json_extract(`linearParent`, '$.url'),
	json_extract(`linearParent`, '$.state'), json_extract(`linearParent`, '$.type')
FROM `issues`
WHERE `linearId` <> '' OR `linearKey` <> '' OR `linearSeen` <> ''
	OR json_extract(`linearSync`, '$.state') IN ('ok', 'pending', 'error')
	OR json_valid(`linearAssignee`) AND json_type(`linearAssignee`) = 'object'
	OR json_valid(`linearParent`) AND json_type(`linearParent`) = 'object';
--> statement-breakpoint
CREATE INDEX `issue_linear_id` ON `issue_linear` (`linear_id`);
--> statement-breakpoint
CREATE INDEX `issue_linear_key` ON `issue_linear` (`linear_key`);
--> statement-breakpoint
CREATE TABLE `linear_pushes` (
	`issue` text NOT NULL,
	`field` text NOT NULL,
	`value` text NOT NULL,
	`pushed_ms` integer NOT NULL,
	`remote_updated_ms` integer NOT NULL,
	CONSTRAINT `linear_pushes_pk` PRIMARY KEY(`issue`, `field`, `pushed_ms`),
	CONSTRAINT `fk_linear_pushes_issue_issues_id_fk` FOREIGN KEY (`issue`) REFERENCES `issues`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `linear_pushes_recent` ON `linear_pushes` (`issue`,`field`,"pushed_ms" desc);
--> statement-breakpoint
DROP INDEX `issues_linear`;
--> statement-breakpoint
DROP INDEX `issues_linear_key`;
--> statement-breakpoint
DROP INDEX `issues_linear_once`;
--> statement-breakpoint
ALTER TABLE `issues` DROP COLUMN `linearId`;
--> statement-breakpoint
ALTER TABLE `issues` DROP COLUMN `linearKey`;
--> statement-breakpoint
ALTER TABLE `issues` DROP COLUMN `linearUrl`;
--> statement-breakpoint
ALTER TABLE `issues` DROP COLUMN `linearSeen`;
--> statement-breakpoint
ALTER TABLE `issues` DROP COLUMN `linearSync`;
--> statement-breakpoint
ALTER TABLE `issues` DROP COLUMN `linearAssignee`;
--> statement-breakpoint
ALTER TABLE `issues` DROP COLUMN `linearParent`;
--> statement-breakpoint
ALTER TABLE `boards` DROP COLUMN `linear`;
