CREATE TABLE `links` (
	`id` text PRIMARY KEY,
	`issue` text NOT NULL,
	`url` text NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`pr` text,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`linearId` text DEFAULT '' NOT NULL,
	`gone` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE `redirects` (
	`key` text PRIMARY KEY,
	`issue` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `history` ADD `linearId` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `issues` ADD `linearAssignee` text;--> statement-breakpoint
ALTER TABLE `issues` ADD `linearParent` text;--> statement-breakpoint
ALTER TABLE `issues` ADD `cycle` text;--> statement-breakpoint
ALTER TABLE `issues` ADD `milestone` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `linear` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `relations` ADD `ref` text;--> statement-breakpoint
ALTER TABLE `relations` ADD `linearId` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `relations` ADD `gone` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `history_linear` ON `history` (`linearId`);--> statement-breakpoint
CREATE INDEX `issues_linear_key` ON `issues` (`linearKey`);--> statement-breakpoint
CREATE UNIQUE INDEX `issues_linear_once` ON `issues` (`board`,`linearId`) WHERE "linearId" <> '';--> statement-breakpoint
CREATE INDEX `links_issue` ON `links` (`issue`);