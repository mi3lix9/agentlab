CREATE TABLE `bridged_threads` (
	`thread` text PRIMARY KEY,
	`companion` text NOT NULL,
	`at` real NOT NULL
);
--> statement-breakpoint
ALTER TABLE `handovers` ADD `taker` text;