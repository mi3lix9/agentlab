CREATE TABLE `watch_batches` (
	`id` text PRIMARY KEY,
	`asked` text DEFAULT '' NOT NULL,
	`created` real NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watch_check_chats` (
	`thread` text PRIMARY KEY,
	`opened` real NOT NULL,
	`tools` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `watch_checks` ADD `turn` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `watches` ADD `batch` text DEFAULT '' NOT NULL;
