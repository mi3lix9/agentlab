ALTER TABLE `comments` ADD `linearPending` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `comments` ADD `shared` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `issues` ADD `approved` text;