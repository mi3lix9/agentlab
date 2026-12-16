-- the watches' times were REAL seconds; they are integer ms in columns named for it (each old column is dropped once its
-- values are in the new one)
ALTER TABLE `watches` ADD `created_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `watches` ADD `updated_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `watches` SET `created_ms` = CAST(ROUND(`created` * 1000) AS integer), `updated_ms` = CAST(ROUND(`updated` * 1000) AS integer);--> statement-breakpoint
ALTER TABLE `watches` DROP COLUMN `created`;--> statement-breakpoint
ALTER TABLE `watches` DROP COLUMN `updated`;--> statement-breakpoint
ALTER TABLE `watch_checks` ADD `from_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `watch_checks` ADD `at_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `watch_checks` SET `from_ms` = CAST(ROUND(`from` * 1000) AS integer), `at_ms` = CAST(ROUND(`at` * 1000) AS integer);--> statement-breakpoint
ALTER TABLE `watch_checks` DROP COLUMN `from`;--> statement-breakpoint
ALTER TABLE `watch_checks` DROP COLUMN `at`;--> statement-breakpoint
ALTER TABLE `watch_batches` ADD `created_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `watch_batches` SET `created_ms` = CAST(ROUND(`created` * 1000) AS integer);--> statement-breakpoint
ALTER TABLE `watch_batches` DROP COLUMN `created`;--> statement-breakpoint
ALTER TABLE `watch_check_chats` ADD `opened_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `watch_check_chats` SET `opened_ms` = CAST(ROUND(`opened` * 1000) AS integer);--> statement-breakpoint
ALTER TABLE `watch_check_chats` DROP COLUMN `opened`;--> statement-breakpoint
ALTER TABLE `watch_hits` ADD `first_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `watch_hits` ADD `last_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `watch_hits` SET `first_ms` = CAST(ROUND(`first` * 1000) AS integer), `last_ms` = CAST(ROUND(`last` * 1000) AS integer);--> statement-breakpoint
ALTER TABLE `watch_hits` DROP COLUMN `first`;--> statement-breakpoint
ALTER TABLE `watch_hits` DROP COLUMN `last`;--> statement-breakpoint
ALTER TABLE `watch_signins` ADD `updated_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `watch_signins` SET `updated_ms` = CAST(ROUND(`updated` * 1000) AS integer);--> statement-breakpoint
ALTER TABLE `watch_signins` DROP COLUMN `updated`;--> statement-breakpoint
ALTER TABLE `watch_repos` ADD `at_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `watch_repos` SET `at_ms` = CAST(ROUND(`at` * 1000) AS integer);--> statement-breakpoint
ALTER TABLE `watch_repos` DROP COLUMN `at`;--> statement-breakpoint
ALTER TABLE `watch_tools` ADD `at_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `watch_tools` SET `at_ms` = CAST(ROUND(`at` * 1000) AS integer);--> statement-breakpoint
ALTER TABLE `watch_tools` DROP COLUMN `at`;--> statement-breakpoint
ALTER TABLE `watch_reads` ADD `at_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `watch_reads` SET `at_ms` = CAST(ROUND(`at` * 1000) AS integer);--> statement-breakpoint
ALTER TABLE `watch_reads` DROP COLUMN `at`;--> statement-breakpoint
ALTER TABLE `watch_approvals` ADD `at_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `watch_approvals` SET `at_ms` = CAST(ROUND(`at` * 1000) AS integer);--> statement-breakpoint
ALTER TABLE `watch_approvals` DROP COLUMN `at`;--> statement-breakpoint
DROP INDEX IF EXISTS `watch_notices_open`;--> statement-breakpoint
ALTER TABLE `watch_notices` ADD `created_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `watch_notices` ADD `taken_ms` integer;--> statement-breakpoint
UPDATE `watch_notices` SET `created_ms` = CAST(ROUND(`created` * 1000) AS integer), `taken_ms` = CAST(ROUND(`taken` * 1000) AS integer);--> statement-breakpoint
ALTER TABLE `watch_notices` DROP COLUMN `created`;--> statement-breakpoint
ALTER TABLE `watch_notices` DROP COLUMN `taken`;--> statement-breakpoint
CREATE INDEX `watch_notices_open` ON `watch_notices` (`taken_ms`);
