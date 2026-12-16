PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_notices` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`person` text NOT NULL,
	`board` text,
	`issue` text,
	`kind` text NOT NULL,
	`comment` text DEFAULT '' NOT NULL,
	`canceled` integer DEFAULT false NOT NULL,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`read` integer DEFAULT false NOT NULL,
	CONSTRAINT `fk_notices_board_boards_id_fk` FOREIGN KEY (`board`) REFERENCES `boards`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_notices_issue_issues_id_fk` FOREIGN KEY (`issue`) REFERENCES `issues`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
-- an issue's notice keeps only its issue (its board is the issue's); a notice whose issue or board is gone has nothing to show
INSERT INTO `__new_notices`(`id`, `person`, `board`, `issue`, `kind`, `comment`, `canceled`, `by`, `at`, `read`) SELECT `id`, `person`, CASE WHEN `issue` = '' THEN `board` END, NULLIF(`issue`, ''), `kind`, `comment`, `canceled`, `by`, `at`, `read` FROM `notices` WHERE (`issue` = '' AND `board` IN (SELECT `id` FROM `boards`)) OR `issue` IN (SELECT `id` FROM `issues`);--> statement-breakpoint
DROP TABLE `notices`;--> statement-breakpoint
ALTER TABLE `__new_notices` RENAME TO `notices`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `notices_person` ON `notices` (`person`,`read`);--> statement-breakpoint
CREATE INDEX `notices_issue` ON `notices` (`issue`);--> statement-breakpoint
CREATE INDEX `notices_board` ON `notices` (`board`);