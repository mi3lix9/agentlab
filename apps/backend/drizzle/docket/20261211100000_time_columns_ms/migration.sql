ALTER TABLE `boards` RENAME COLUMN `created` TO `created_ms`;--> statement-breakpoint
ALTER TABLE `invites` RENAME COLUMN `at` TO `at_ms`;--> statement-breakpoint
ALTER TABLE `comments` RENAME COLUMN `created` TO `created_ms`;--> statement-breakpoint
ALTER TABLE `comments` RENAME COLUMN `edited` TO `edited_ms`;--> statement-breakpoint
ALTER TABLE `comments` RENAME COLUMN `resolved` TO `resolved_ms`;--> statement-breakpoint
ALTER TABLE `issues` RENAME COLUMN `created` TO `created_ms`;--> statement-breakpoint
ALTER TABLE `issues` RENAME COLUMN `updated` TO `updated_ms`;--> statement-breakpoint
ALTER TABLE `issues` RENAME COLUMN `entered` TO `entered_ms`;--> statement-breakpoint
ALTER TABLE `links` RENAME COLUMN `at` TO `at_ms`;--> statement-breakpoint
ALTER TABLE `history` RENAME COLUMN `at` TO `at_ms`;--> statement-breakpoint
ALTER TABLE `notices` RENAME COLUMN `at` TO `at_ms`;--> statement-breakpoint
ALTER TABLE `agents` RENAME COLUMN `linked` TO `linked_ms`;
