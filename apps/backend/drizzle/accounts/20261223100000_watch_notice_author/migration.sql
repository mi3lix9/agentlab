-- the PR's author hears how a watch goes: who they are on GitHub (filled in at the next look at the PR), and their words
ALTER TABLE `watches` ADD `author` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `watch_notices` ADD `author` text;
