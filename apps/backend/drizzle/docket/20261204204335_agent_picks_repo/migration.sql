ALTER TABLE `agents` ADD `repos` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `runs` ADD `picked` text DEFAULT '' NOT NULL;