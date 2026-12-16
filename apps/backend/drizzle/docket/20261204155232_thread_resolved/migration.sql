ALTER TABLE `comments` ADD `resolved` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `comments` ADD `resolvedBy` text DEFAULT '' NOT NULL;