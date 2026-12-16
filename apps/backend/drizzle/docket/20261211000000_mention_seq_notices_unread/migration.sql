ALTER TABLE `mention_runs` ADD `seq` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
DROP INDEX IF EXISTS `notices_person`;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `notices_unread` ON `notices` (`person`,`kind`) WHERE "notices"."read" = 0;
