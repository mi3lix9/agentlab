ALTER TABLE `runs` ADD `resumable` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `runs` ADD `dismissed` integer DEFAULT false NOT NULL;