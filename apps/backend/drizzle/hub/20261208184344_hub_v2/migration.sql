CREATE TABLE `display` (
	`key` text PRIMARY KEY,
	`mode` text NOT NULL,
	CONSTRAINT "display_mode" CHECK("mode" in ('show', 'present', 'hide'))
);
--> statement-breakpoint
CREATE TABLE `display_state` (
	`id` integer PRIMARY KEY,
	`presenting` integer DEFAULT false NOT NULL,
	CONSTRAINT "display_state_one" CHECK("id" = 1)
);
--> statement-breakpoint
CREATE TABLE `snoozes` (
	`email` text NOT NULL,
	`row_key` text NOT NULL,
	`until_ms` integer NOT NULL,
	CONSTRAINT `snoozes_pk` PRIMARY KEY(`email`, `row_key`),
	CONSTRAINT `fk_snoozes_email_people_email_fk` FOREIGN KEY (`email`) REFERENCES `people`(`email`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `bark_alerts` (
	`email` text NOT NULL,
	`kind` text NOT NULL,
	`on` integer NOT NULL,
	CONSTRAINT `bark_alerts_pk` PRIMARY KEY(`email`, `kind`),
	CONSTRAINT `fk_bark_alerts_email_bark_devices_email_fk` FOREIGN KEY (`email`) REFERENCES `bark_devices`(`email`) ON DELETE CASCADE,
	CONSTRAINT "bark_alerts_kind" CHECK("kind" in ('memory', 'autoheal', 'services', 'watchdog', 'storage'))
);
--> statement-breakpoint
CREATE TABLE `bark_devices` (
	`email` text PRIMARY KEY,
	`device_key` text NOT NULL,
	`sound` text NOT NULL,
	`muted` integer NOT NULL,
	`min_minutes` integer NOT NULL,
	`encrypt` integer NOT NULL,
	`enc_key` text NOT NULL,
	`enc_iv` text NOT NULL,
	`reregister_at_ms` integer,
	`reregister_reason` text,
	CONSTRAINT `fk_bark_devices_email_people_email_fk` FOREIGN KEY (`email`) REFERENCES `people`(`email`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `notify_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`email` text NOT NULL,
	`at_ms` integer NOT NULL,
	`kind` text NOT NULL,
	`profile` text NOT NULL,
	`title` text NOT NULL,
	`subtitle` text NOT NULL,
	`body` text NOT NULL,
	`ok` integer NOT NULL,
	`detail` text NOT NULL,
	CONSTRAINT `fk_notify_log_email_people_email_fk` FOREIGN KEY (`email`) REFERENCES `people`(`email`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `push_subscriptions` (
	`endpoint` text PRIMARY KEY,
	`email` text NOT NULL,
	`p256dh` text NOT NULL,
	`auth` text NOT NULL,
	`created_ms` integer NOT NULL,
	CONSTRAINT `fk_push_subscriptions_email_people_email_fk` FOREIGN KEY (`email`) REFERENCES `people`(`email`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `sent` (
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`at_ms` integer NOT NULL,
	CONSTRAINT `sent_pk` PRIMARY KEY(`kind`, `key`)
);
--> statement-breakpoint
CREATE TABLE `imports` (
	`step` text PRIMARY KEY,
	`at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `people` (
	`email` text PRIMARY KEY
);
--> statement-breakpoint
CREATE INDEX `snoozes_until` ON `snoozes` (`until_ms`);--> statement-breakpoint
CREATE INDEX `notify_log_email_at` ON `notify_log` (`email`,`at_ms`);--> statement-breakpoint
CREATE INDEX `push_subscriptions_email` ON `push_subscriptions` (`email`,`created_ms`);