-- Issues keep each fact in a column of its own or a child table: the assignee and a pending start in columns, labels
-- in issue_labels (every name an issue had becomes a label of its board), Linear's cycle and milestone once in cycles
-- and milestones, the due day in ms; a board's pipeline in board_pipeline; foreign keys on what belongs to a board or
-- an issue; and each move's cause in its history. openDb runs migrations with foreign keys off, so a rebuilt table
-- keeps the rows that point at it; a row whose parent is missing is kept and reported, never deleted.
CREATE TABLE `board_pipeline` (
	`board` text PRIMARY KEY,
	`on` integer NOT NULL,
	`start` text NOT NULL,
	`plans` text NOT NULL,
	`merge` text NOT NULL,
	`rounds` integer NOT NULL,
	`wip` integer NOT NULL,
	`repo` text DEFAULT '' NOT NULL,
	`agent` text DEFAULT '' NOT NULL,
	`auto_pickup` integer DEFAULT false NOT NULL,
	CONSTRAINT `fk_board_pipeline_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE,
	CONSTRAINT "board_pipeline_start" CHECK("start" in ('auto', 'ask')),
	CONSTRAINT "board_pipeline_plans" CHECK("plans" in ('always', 'risky', 'never')),
	CONSTRAINT "board_pipeline_merge" CHECK("merge" in ('ask', 'low_risk', 'never'))
);
--> statement-breakpoint
INSERT INTO `board_pipeline` (`board`, `on`, `start`, `plans`, `merge`, `rounds`, `wip`, `repo`, `agent`, `auto_pickup`)
SELECT `id`,
	coalesce(json_extract(`pipeline`, '$.on'), 1),
	CASE WHEN json_extract(`pipeline`, '$.start') IN ('auto', 'ask') THEN json_extract(`pipeline`, '$.start') ELSE 'auto' END,
	CASE WHEN json_extract(`pipeline`, '$.plans') IN ('always', 'risky', 'never') THEN json_extract(`pipeline`, '$.plans') ELSE 'risky' END,
	CASE WHEN json_extract(`pipeline`, '$.merge') IN ('ask', 'low_risk', 'never') THEN json_extract(`pipeline`, '$.merge') ELSE 'ask' END,
	coalesce(json_extract(`pipeline`, '$.rounds'), 3),
	coalesce(json_extract(`pipeline`, '$.wip'), 3),
	coalesce(json_extract(`pipeline`, '$.repo'), ''),
	coalesce(json_extract(`pipeline`, '$.agent'), ''),
	coalesce(json_extract(`pipeline`, '$.autoPickup'), 0)
FROM `boards`;
--> statement-breakpoint
CREATE TABLE `__new_boards` (
	`id` text PRIMARY KEY,
	`kind` text NOT NULL,
	`key` text NOT NULL UNIQUE,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`owner` text NOT NULL,
	`nextNumber` integer DEFAULT 1 NOT NULL,
	`estimates` text DEFAULT 'fibonacci' NOT NULL,
	`linear` text NOT NULL,
	`archived` integer DEFAULT false NOT NULL,
	`created` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_boards` (`id`, `kind`, `key`, `name`, `description`, `owner`, `nextNumber`, `estimates`, `linear`, `archived`, `created`)
SELECT `id`, `kind`, `key`, `name`, `description`, `owner`, `nextNumber`, `estimates`, `linear`, `archived`, `created` FROM `boards`;
--> statement-breakpoint
DROP TABLE `boards`;
--> statement-breakpoint
ALTER TABLE `__new_boards` RENAME TO `boards`;
--> statement-breakpoint
CREATE TABLE `__new_statuses` (
	`id` text PRIMARY KEY,
	`board` text NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`color` text NOT NULL,
	`position` real NOT NULL,
	`role` text,
	`linear` text DEFAULT '' NOT NULL,
	CONSTRAINT `fk_statuses_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_statuses` (`id`, `board`, `name`, `type`, `color`, `position`, `role`, `linear`)
SELECT `id`, `board`, `name`, `type`, `color`, `position`, `role`, `linear` FROM `statuses`;
--> statement-breakpoint
DROP TABLE `statuses`;
--> statement-breakpoint
ALTER TABLE `__new_statuses` RENAME TO `statuses`;
--> statement-breakpoint
CREATE INDEX `statuses_board` ON `statuses` (`board`);
--> statement-breakpoint
CREATE TABLE `__new_labels` (
	`id` text PRIMARY KEY,
	`board` text NOT NULL,
	`name` text NOT NULL,
	`color` text NOT NULL,
	CONSTRAINT `fk_labels_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
-- the board's labels, one per name whatever its case (the first kept)
INSERT INTO `__new_labels` (`id`, `board`, `name`, `color`)
SELECT lower(hex(randomblob(8))), `board`, `name`, `color` FROM `labels` AS `l`
WHERE `l`.`rowid` = (SELECT min(`m`.`rowid`) FROM `labels` AS `m` WHERE `m`.`board` = `l`.`board` AND lower(`m`.`name`) = lower(`l`.`name`));
--> statement-breakpoint
-- a name an issue had that its board's labels lacked becomes one, light grey
INSERT INTO `__new_labels` (`id`, `board`, `name`, `color`)
SELECT lower(hex(randomblob(8))), `u`.`board`, `u`.`name`, '#bec2c8' FROM (
	SELECT `i`.`board` AS `board`, trim(`j`.`value`) AS `name`
	FROM `issues` AS `i`, json_each(CASE WHEN json_valid(`i`.`labels`) THEN `i`.`labels` ELSE '[]' END) AS `j`
	WHERE `j`.`type` = 'text' AND trim(`j`.`value`) <> ''
	GROUP BY `i`.`board`, lower(trim(`j`.`value`))
) AS `u`
WHERE NOT EXISTS (SELECT 1 FROM `__new_labels` AS `n` WHERE `n`.`board` = `u`.`board` AND lower(`n`.`name`) = lower(`u`.`name`));
--> statement-breakpoint
CREATE TABLE `issue_labels` (
	`issue` text NOT NULL,
	`label` text NOT NULL,
	CONSTRAINT `issue_labels_pk` PRIMARY KEY(`issue`, `label`),
	CONSTRAINT `fk_issue_labels_issue_issues_id_fk` FOREIGN KEY (`issue`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_issue_labels_label_labels_id_fk` FOREIGN KEY (`label`) REFERENCES `labels`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT OR IGNORE INTO `issue_labels` (`issue`, `label`)
SELECT `i`.`id`, `n`.`id`
FROM `issues` AS `i`, json_each(CASE WHEN json_valid(`i`.`labels`) THEN `i`.`labels` ELSE '[]' END) AS `j`
JOIN `__new_labels` AS `n` ON `n`.`board` = `i`.`board` AND lower(`n`.`name`) = lower(trim(`j`.`value`))
WHERE `j`.`type` = 'text';
--> statement-breakpoint
DROP TABLE `labels`;
--> statement-breakpoint
ALTER TABLE `__new_labels` RENAME TO `labels`;
--> statement-breakpoint
CREATE UNIQUE INDEX `labels_name` ON `labels` (`board`,lower("name"));
--> statement-breakpoint
CREATE INDEX `issue_labels_label` ON `issue_labels` (`label`);
--> statement-breakpoint
CREATE TABLE `__new_projects` (
	`id` text PRIMARY KEY,
	`board` text NOT NULL,
	`name` text NOT NULL,
	`repo` text DEFAULT '' NOT NULL,
	`linear` text DEFAULT '' NOT NULL,
	CONSTRAINT `fk_projects_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_projects` (`id`, `board`, `name`, `repo`, `linear`) SELECT `id`, `board`, `name`, `repo`, `linear` FROM `projects`;
--> statement-breakpoint
DROP TABLE `projects`;
--> statement-breakpoint
ALTER TABLE `__new_projects` RENAME TO `projects`;
--> statement-breakpoint
CREATE INDEX `projects_board` ON `projects` (`board`);
--> statement-breakpoint
CREATE TABLE `cycles` (
	`id` text PRIMARY KEY,
	`board` text NOT NULL,
	`linear_id` text NOT NULL,
	`number` integer NOT NULL,
	`name` text NOT NULL,
	`starts_ms` integer NOT NULL,
	`ends_ms` integer NOT NULL,
	CONSTRAINT `fk_cycles_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `cycles` (`id`, `board`, `linear_id`, `number`, `name`, `starts_ms`, `ends_ms`)
SELECT lower(hex(randomblob(8))), `board`, `linear_id`, `number`, `name`, `starts_ms`, `ends_ms` FROM (
	SELECT `board`,
		json_extract(`cycle`, '$.id') AS `linear_id`,
		coalesce(json_extract(`cycle`, '$.number'), 0) AS `number`,
		coalesce(json_extract(`cycle`, '$.name'), '') AS `name`,
		coalesce(cast(unixepoch(json_extract(`cycle`, '$.starts'), 'subsec') * 1000 AS integer), 0) AS `starts_ms`,
		coalesce(cast(unixepoch(json_extract(`cycle`, '$.ends'), 'subsec') * 1000 AS integer), 0) AS `ends_ms`
	FROM `issues`
	WHERE json_valid(`cycle`) AND json_type(`cycle`) = 'object' AND json_extract(`cycle`, '$.id') IS NOT NULL
	GROUP BY `board`, json_extract(`cycle`, '$.id')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `cycles_linear` ON `cycles` (`board`,`linear_id`);
--> statement-breakpoint
CREATE TABLE `milestones` (
	`id` text PRIMARY KEY,
	`board` text NOT NULL,
	`linear_id` text NOT NULL,
	`name` text NOT NULL,
	CONSTRAINT `fk_milestones_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `milestones` (`id`, `board`, `linear_id`, `name`)
SELECT lower(hex(randomblob(8))), `board`, `linear_id`, `name` FROM (
	SELECT `board`, json_extract(`milestone`, '$.id') AS `linear_id`, coalesce(json_extract(`milestone`, '$.name'), '') AS `name`
	FROM `issues`
	WHERE json_valid(`milestone`) AND json_type(`milestone`) = 'object' AND json_extract(`milestone`, '$.id') IS NOT NULL
	GROUP BY `board`, json_extract(`milestone`, '$.id')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `milestones_linear` ON `milestones` (`board`,`linear_id`);
--> statement-breakpoint
CREATE TABLE `__new_views` (
	`id` text PRIMARY KEY,
	`board` text NOT NULL,
	`person` text NOT NULL,
	`shared` integer DEFAULT false NOT NULL,
	`name` text NOT NULL,
	`filters` text NOT NULL,
	`group` text DEFAULT '' NOT NULL,
	`sort` text DEFAULT '' NOT NULL,
	`layout` text DEFAULT 'board' NOT NULL,
	CONSTRAINT `fk_views_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_views` (`id`, `board`, `person`, `shared`, `name`, `filters`, `group`, `sort`, `layout`)
SELECT `id`, `board`, `person`, `shared`, `name`, `filters`, `group`, `sort`, `layout` FROM `views`;
--> statement-breakpoint
DROP TABLE `views`;
--> statement-breakpoint
ALTER TABLE `__new_views` RENAME TO `views`;
--> statement-breakpoint
CREATE INDEX `views_board` ON `views` (`board`);
--> statement-breakpoint
CREATE TABLE `__new_members` (
	`board` text NOT NULL,
	`email` text NOT NULL,
	`role` text NOT NULL,
	CONSTRAINT `members_pk` PRIMARY KEY(`board`, `email`),
	CONSTRAINT `fk_members_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_members` (`board`, `email`, `role`) SELECT `board`, `email`, `role` FROM `members`;
--> statement-breakpoint
DROP TABLE `members`;
--> statement-breakpoint
ALTER TABLE `__new_members` RENAME TO `members`;
--> statement-breakpoint
CREATE INDEX `members_email` ON `members` (`email`);
--> statement-breakpoint
CREATE TABLE `__new_invites` (
	`board` text NOT NULL,
	`email` text NOT NULL,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	CONSTRAINT `invites_pk` PRIMARY KEY(`board`, `email`),
	CONSTRAINT `fk_invites_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_invites` (`board`, `email`, `by`, `at`) SELECT `board`, `email`, `by`, `at` FROM `invites`;
--> statement-breakpoint
DROP TABLE `invites`;
--> statement-breakpoint
ALTER TABLE `__new_invites` RENAME TO `invites`;
--> statement-breakpoint
CREATE TABLE `__new_grants` (
	`board` text NOT NULL,
	`agent` text NOT NULL,
	`level` text NOT NULL,
	`by` text NOT NULL,
	CONSTRAINT `grants_pk` PRIMARY KEY(`board`, `agent`),
	CONSTRAINT `fk_grants_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_grants` (`board`, `agent`, `level`, `by`) SELECT `board`, `agent`, `level`, `by` FROM `grants`;
--> statement-breakpoint
DROP TABLE `grants`;
--> statement-breakpoint
ALTER TABLE `__new_grants` RENAME TO `grants`;
--> statement-breakpoint
CREATE INDEX `grants_agent` ON `grants` (`agent`);
--> statement-breakpoint
CREATE TABLE `__new_issues` (
	`id` text PRIMARY KEY,
	`board` text NOT NULL,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`status` text NOT NULL,
	`position` real NOT NULL,
	`priority` integer DEFAULT 0 NOT NULL,
	`project` text,
	`estimate` integer,
	`due_ms` integer,
	`parent` text,
	`assignee_kind` text DEFAULT '' NOT NULL,
	`assignee_person` text DEFAULT '' NOT NULL,
	`assignee_agent` text DEFAULT '' NOT NULL,
	`assignee_companion` text DEFAULT '' NOT NULL,
	`creator` text NOT NULL,
	`run` text DEFAULT '' NOT NULL,
	`part` text DEFAULT '' NOT NULL,
	`start_state` text DEFAULT '' NOT NULL,
	`start_by` text DEFAULT '' NOT NULL,
	`start_ms` integer DEFAULT 0 NOT NULL,
	`start_why` text DEFAULT '' NOT NULL,
	`start_about` text DEFAULT '' NOT NULL,
	`start_about_who` text DEFAULT '' NOT NULL,
	`approved` text,
	`archived` integer DEFAULT false NOT NULL,
	`created` integer NOT NULL,
	`updated` integer NOT NULL,
	`entered` integer NOT NULL,
	`linearId` text DEFAULT '' NOT NULL,
	`linearKey` text DEFAULT '' NOT NULL,
	`linearUrl` text DEFAULT '' NOT NULL,
	`linearSeen` text DEFAULT '' NOT NULL,
	`linearSync` text NOT NULL,
	`linearAssignee` text,
	`linearParent` text,
	`cycle` text,
	`milestone` text,
	CONSTRAINT `fk_issues_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_issues_status_statuses_id_fk` FOREIGN KEY (`status`) REFERENCES `statuses`(`id`),
	CONSTRAINT `fk_issues_project_projects_id_fk` FOREIGN KEY (`project`) REFERENCES `projects`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_issues_parent_issues_id_fk` FOREIGN KEY (`parent`) REFERENCES `issues`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_issues_cycle_cycles_id_fk` FOREIGN KEY (`cycle`) REFERENCES `cycles`(`id`) ON DELETE SET NULL,
	CONSTRAINT `fk_issues_milestone_milestones_id_fk` FOREIGN KEY (`milestone`) REFERENCES `milestones`(`id`) ON DELETE SET NULL,
	CONSTRAINT "issues_assignee_kind" CHECK("assignee_kind" in ('', 'person', 'agent')),
	CONSTRAINT "issues_start_state" CHECK("start_state" in ('', 'ask', 'wip', 'blocked')),
	CONSTRAINT "issues_start_about" CHECK("start_about" in ('', 'readied', 'text', 'board'))
);
--> statement-breakpoint
INSERT INTO `__new_issues` (`id`, `board`, `number`, `title`, `body`, `status`, `position`, `priority`, `project`,
	`estimate`, `due_ms`, `parent`, `assignee_kind`, `assignee_person`, `assignee_agent`, `assignee_companion`, `creator`,
	`run`, `part`, `start_state`, `start_by`, `start_ms`, `start_why`, `start_about`, `start_about_who`, `approved`,
	`archived`, `created`, `updated`, `entered`, `linearId`, `linearKey`, `linearUrl`, `linearSeen`, `linearSync`,
	`linearAssignee`, `linearParent`, `cycle`, `milestone`)
SELECT `i`.`id`, `i`.`board`, `i`.`number`, `i`.`title`, `i`.`body`, `i`.`status`, `i`.`position`, `i`.`priority`,
	(SELECT `p`.`id` FROM `projects` AS `p` WHERE `p`.`id` = `i`.`project`),
	`i`.`estimate`,
	CASE WHEN `i`.`due` GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' THEN unixepoch(`i`.`due`) * 1000 END,
	(SELECT `k`.`id` FROM `issues` AS `k` WHERE `k`.`id` = `i`.`parent`),
	CASE json_extract(`i`.`assignee`, '$.kind') WHEN 'person' THEN 'person' WHEN 'agent' THEN 'agent' ELSE '' END,
	CASE WHEN json_extract(`i`.`assignee`, '$.kind') = 'person' THEN coalesce(json_extract(`i`.`assignee`, '$.email'), '') ELSE '' END,
	CASE WHEN json_extract(`i`.`assignee`, '$.kind') = 'agent' THEN coalesce(json_extract(`i`.`assignee`, '$.agent'), '') ELSE '' END,
	CASE WHEN json_extract(`i`.`assignee`, '$.kind') = 'agent' THEN coalesce(json_extract(`i`.`assignee`, '$.companion'), '') ELSE '' END,
	`i`.`creator`, `i`.`run`, `i`.`part`,
	CASE WHEN json_extract(`i`.`start`, '$.state') IN ('ask', 'wip', 'blocked') THEN json_extract(`i`.`start`, '$.state') ELSE '' END,
	CASE WHEN json_extract(`i`.`start`, '$.state') IN ('ask', 'wip', 'blocked') THEN coalesce(json_extract(`i`.`start`, '$.by'), '') ELSE '' END,
	CASE WHEN json_extract(`i`.`start`, '$.state') IN ('ask', 'wip', 'blocked') THEN coalesce(json_extract(`i`.`start`, '$.at'), 0) ELSE 0 END,
	CASE WHEN json_extract(`i`.`start`, '$.state') IN ('ask', 'wip', 'blocked') THEN coalesce(json_extract(`i`.`start`, '$.why'), '') ELSE '' END,
	CASE WHEN json_extract(`i`.`start`, '$.state') IN ('ask', 'wip', 'blocked') AND json_extract(`i`.`start`, '$.about.reason') IN ('readied', 'text', 'board')
		THEN json_extract(`i`.`start`, '$.about.reason') ELSE '' END,
	CASE WHEN json_extract(`i`.`start`, '$.state') IN ('ask', 'wip', 'blocked') AND json_extract(`i`.`start`, '$.about.reason') IN ('readied', 'text', 'board')
		THEN coalesce(json_extract(`i`.`start`, '$.about.who'), '') ELSE '' END,
	`i`.`approved`, `i`.`archived`, `i`.`created`, `i`.`updated`, `i`.`entered`, `i`.`linearId`, `i`.`linearKey`,
	`i`.`linearUrl`, `i`.`linearSeen`, `i`.`linearSync`, `i`.`linearAssignee`, `i`.`linearParent`,
	(SELECT `c`.`id` FROM `cycles` AS `c` WHERE `c`.`board` = `i`.`board` AND `c`.`linear_id` = json_extract(`i`.`cycle`, '$.id')),
	(SELECT `m`.`id` FROM `milestones` AS `m` WHERE `m`.`board` = `i`.`board` AND `m`.`linear_id` = json_extract(`i`.`milestone`, '$.id'))
FROM `issues` AS `i`;
--> statement-breakpoint
DROP TABLE `issues`;
--> statement-breakpoint
ALTER TABLE `__new_issues` RENAME TO `issues`;
--> statement-breakpoint
CREATE UNIQUE INDEX `issues_number` ON `issues` (`board`,`number`);
--> statement-breakpoint
CREATE INDEX `issues_board` ON `issues` (`board`,`status`);
--> statement-breakpoint
CREATE INDEX `issues_linear` ON `issues` (`linearId`);
--> statement-breakpoint
CREATE INDEX `issues_linear_key` ON `issues` (`linearKey`);
--> statement-breakpoint
CREATE UNIQUE INDEX `issues_linear_once` ON `issues` (`board`,`linearId`) WHERE "linearId" <> '';
--> statement-breakpoint
CREATE INDEX `issues_parent` ON `issues` (`parent`);
--> statement-breakpoint
CREATE INDEX `issues_part` ON `issues` (`part`) WHERE "part" <> '';
--> statement-breakpoint
CREATE INDEX `issues_assignee` ON `issues` (`assignee_agent`,`status`) WHERE "archived" = 0;
--> statement-breakpoint
CREATE INDEX `issues_start` ON `issues` (`start_state`) WHERE "start_state" <> '' and "archived" = 0;
--> statement-breakpoint
CREATE TABLE `__new_redirects` (
	`key` text PRIMARY KEY,
	`issue` text NOT NULL,
	CONSTRAINT `fk_redirects_issue_issues_id_fk` FOREIGN KEY (`issue`) REFERENCES `issues`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_redirects` (`key`, `issue`) SELECT `key`, `issue` FROM `redirects`;
--> statement-breakpoint
DROP TABLE `redirects`;
--> statement-breakpoint
ALTER TABLE `__new_redirects` RENAME TO `redirects`;
--> statement-breakpoint
CREATE INDEX `redirects_issue` ON `redirects` (`issue`);
--> statement-breakpoint
CREATE TABLE `__new_links` (
	`id` text PRIMARY KEY,
	`issue` text NOT NULL,
	`url` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`pr` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`linearId` text DEFAULT '' NOT NULL,
	`gone` integer DEFAULT false NOT NULL,
	CONSTRAINT `fk_links_issue_issues_id_fk` FOREIGN KEY (`issue`) REFERENCES `issues`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_links` (`id`, `issue`, `url`, `title`, `pr`, `by`, `at`, `linearId`, `gone`)
SELECT `id`, `issue`, `url`, `title`, `pr`, `by`, `at`, `linearId`, `gone` FROM `links`;
--> statement-breakpoint
DROP TABLE `links`;
--> statement-breakpoint
ALTER TABLE `__new_links` RENAME TO `links`;
--> statement-breakpoint
CREATE INDEX `links_issue` ON `links` (`issue`);
--> statement-breakpoint
CREATE TABLE `__new_subscribers` (
	`issue` text NOT NULL,
	`email` text NOT NULL,
	`on` integer NOT NULL,
	CONSTRAINT `subscribers_pk` PRIMARY KEY(`issue`, `email`),
	CONSTRAINT `fk_subscribers_issue_issues_id_fk` FOREIGN KEY (`issue`) REFERENCES `issues`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_subscribers` (`issue`, `email`, `on`) SELECT `issue`, `email`, `on` FROM `subscribers`;
--> statement-breakpoint
DROP TABLE `subscribers`;
--> statement-breakpoint
ALTER TABLE `__new_subscribers` RENAME TO `subscribers`;
--> statement-breakpoint
CREATE TABLE `__new_comments` (
	`id` text PRIMARY KEY,
	`issue` text NOT NULL,
	`parent` text DEFAULT '' NOT NULL,
	`body` text NOT NULL,
	`author` text NOT NULL,
	`created` integer NOT NULL,
	`edited` integer DEFAULT 0 NOT NULL,
	`deleted` integer DEFAULT false NOT NULL,
	`mentions` text NOT NULL,
	`linearId` text DEFAULT '' NOT NULL,
	`linearPending` text DEFAULT '' NOT NULL,
	`shared` integer DEFAULT false NOT NULL,
	`resolved` integer DEFAULT 0 NOT NULL,
	`resolvedBy` text DEFAULT '' NOT NULL,
	`linearResolved` integer DEFAULT false NOT NULL,
	CONSTRAINT `fk_comments_issue_issues_id_fk` FOREIGN KEY (`issue`) REFERENCES `issues`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_comments` (`id`, `issue`, `parent`, `body`, `author`, `created`, `edited`, `deleted`, `mentions`,
	`linearId`, `linearPending`, `shared`, `resolved`, `resolvedBy`, `linearResolved`)
SELECT `id`, `issue`, `parent`, `body`, `author`, `created`, `edited`, `deleted`, `mentions`, `linearId`, `linearPending`,
	`shared`, `resolved`, `resolvedBy`, `linearResolved` FROM `comments`;
--> statement-breakpoint
DROP TABLE `comments`;
--> statement-breakpoint
ALTER TABLE `__new_comments` RENAME TO `comments`;
--> statement-breakpoint
CREATE INDEX `comments_issue` ON `comments` (`issue`,`created`);
--> statement-breakpoint
CREATE INDEX `comments_linear` ON `comments` (`linearId`);
--> statement-breakpoint
CREATE TABLE `__new_reactions` (
	`comment` text NOT NULL,
	`emoji` text NOT NULL,
	`who` text NOT NULL,
	`name` text NOT NULL,
	CONSTRAINT `reactions_pk` PRIMARY KEY(`comment`, `emoji`, `who`),
	CONSTRAINT `fk_reactions_comment_comments_id_fk` FOREIGN KEY (`comment`) REFERENCES `comments`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_reactions` (`comment`, `emoji`, `who`, `name`) SELECT `comment`, `emoji`, `who`, `name` FROM `reactions`;
--> statement-breakpoint
DROP TABLE `reactions`;
--> statement-breakpoint
ALTER TABLE `__new_reactions` RENAME TO `reactions`;
--> statement-breakpoint
CREATE TABLE `__new_history` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`issue` text NOT NULL,
	`at` integer NOT NULL,
	`kind` text NOT NULL,
	`by` text NOT NULL,
	`from` text DEFAULT '' NOT NULL,
	`to` text DEFAULT '' NOT NULL,
	`detail` text DEFAULT '' NOT NULL,
	`linearId` text DEFAULT '' NOT NULL,
	`cause` text DEFAULT '' NOT NULL,
	CONSTRAINT `fk_history_issue_issues_id_fk` FOREIGN KEY (`issue`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT "history_cause" CHECK("cause" in ('', 'person', 'agent', 'linear', 'run', 'board'))
);
--> statement-breakpoint
-- a move's cause, from who made it: Linear, a person, an agent, the pipeline (its run), or a status the board dropped
INSERT INTO `__new_history` (`id`, `issue`, `at`, `kind`, `by`, `from`, `to`, `detail`, `linearId`, `cause`)
SELECT `id`, `issue`, `at`, `kind`, `by`, `from`, `to`, `detail`, `linearId`,
	CASE WHEN `kind` <> 'moved' THEN ''
		WHEN `detail` = 'its status was removed' THEN 'board'
		WHEN `detail` = 'not started' OR `by` = 'pipeline' THEN 'run'
		WHEN `by` = 'linear' OR `by` LIKE 'linear:%' THEN 'linear'
		WHEN `by` LIKE 'person:%' THEN 'person'
		WHEN `by` LIKE 'agent:%' THEN 'agent'
		ELSE '' END
FROM `history`;
--> statement-breakpoint
DROP TABLE `history`;
--> statement-breakpoint
ALTER TABLE `__new_history` RENAME TO `history`;
--> statement-breakpoint
CREATE INDEX `history_issue` ON `history` (`issue`,`at`);
--> statement-breakpoint
CREATE INDEX `history_linear` ON `history` (`linearId`);
--> statement-breakpoint
CREATE TABLE `__new_companions` (
	`agent` text NOT NULL,
	`handle` text NOT NULL,
	`name` text NOT NULL,
	`tools` text NOT NULL,
	`bot` text DEFAULT '' NOT NULL,
	CONSTRAINT `companions_pk` PRIMARY KEY(`agent`, `handle`),
	CONSTRAINT `fk_companions_agent_agents_id_fk` FOREIGN KEY (`agent`) REFERENCES `agents`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_companions` (`agent`, `handle`, `name`, `tools`, `bot`) SELECT `agent`, `handle`, `name`, `tools`, `bot` FROM `companions`;
--> statement-breakpoint
DROP TABLE `companions`;
--> statement-breakpoint
ALTER TABLE `__new_companions` RENAME TO `companions`;
--> statement-breakpoint
CREATE INDEX `companions_handle` ON `companions` (`handle`);
