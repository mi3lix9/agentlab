-- keys that were only written by hand: the rows they would refuse (of an issue or comment that is gone) are dropped
ALTER TABLE `comments` ADD `author_kind` text GENERATED ALWAYS AS (json_extract(author, '$.kind')) VIRTUAL;--> statement-breakpoint
ALTER TABLE `comments` ADD `author_agent` text GENERATED ALWAYS AS (json_extract(author, '$.agent')) VIRTUAL;--> statement-breakpoint
ALTER TABLE `comments` ADD `author_companion` text GENERATED ALWAYS AS (coalesce(json_extract(author, '$.companion'), '')) VIRTUAL;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_mention_runs` (
	`id` text PRIMARY KEY,
	`issue` text NOT NULL,
	`comment` text NOT NULL,
	`root` text NOT NULL,
	`agent` text NOT NULL,
	`companion` text NOT NULL,
	`by` text NOT NULL,
	`state` text NOT NULL,
	`thread` text DEFAULT '' NOT NULL,
	`reason` text DEFAULT '' NOT NULL,
	`reply` text DEFAULT '' NOT NULL,
	`asked` integer NOT NULL,
	`ended` integer DEFAULT 0 NOT NULL,
	CONSTRAINT `fk_mention_runs_issue_issues_id_fk` FOREIGN KEY (`issue`) REFERENCES `issues`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_mention_runs_comment_comments_id_fk` FOREIGN KEY (`comment`) REFERENCES `comments`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_mention_runs_root_comments_id_fk` FOREIGN KEY (`root`) REFERENCES `comments`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_mention_runs`(`id`, `issue`, `comment`, `root`, `agent`, `companion`, `by`, `state`, `thread`, `reason`, `reply`, `asked`, `ended`) SELECT `id`, `issue`, `comment`, `root`, `agent`, `companion`, `by`, `state`, `thread`, `reason`, `reply`, `asked`, `ended` FROM `mention_runs`
WHERE `issue` IN (SELECT `id` FROM `issues`) AND `comment` IN (SELECT `id` FROM `comments`)
  AND `root` IN (SELECT `id` FROM `comments`);--> statement-breakpoint
DROP TABLE `mention_runs`;--> statement-breakpoint
ALTER TABLE `__new_mention_runs` RENAME TO `mention_runs`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `mention_runs_issue` ON `mention_runs` (`issue`);--> statement-breakpoint
CREATE INDEX `mention_runs_thread` ON `mention_runs` (`issue`,`root`,`by`,`asked`);--> statement-breakpoint
CREATE INDEX `comments_parent` ON `comments` (`issue`,`parent`);
