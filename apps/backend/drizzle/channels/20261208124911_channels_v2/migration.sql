-- channels v2: the tables of the first two migrations (every channel's config as JSON, one primary key each, seconds)
-- are set aside, made again with foreign keys, and copied over below; what points at no channel is not copied
ALTER TABLE `channels` RENAME TO `channels_v1`;
--> statement-breakpoint
ALTER TABLE `threads` RENAME TO `threads_v1`;
--> statement-breakpoint
ALTER TABLE `contacts` RENAME TO `contacts_v1`;
--> statement-breakpoint
ALTER TABLE `store` RENAME TO `store_v1`;
--> statement-breakpoint
ALTER TABLE `owners` RENAME TO `owners_v1`;
--> statement-breakpoint
ALTER TABLE `policies` RENAME TO `policies_v1`;
--> statement-breakpoint
ALTER TABLE `links` RENAME TO `links_v1`;
--> statement-breakpoint
ALTER TABLE `buttons` RENAME TO `buttons_v1`;
--> statement-breakpoint
CREATE TABLE `attachment_access` (
	`channel_id` text NOT NULL,
	`companion_id` text NOT NULL,
	`user_id` text NOT NULL,
	CONSTRAINT `attachment_access_pk` PRIMARY KEY(`channel_id`, `companion_id`, `user_id`),
	CONSTRAINT `attachment_access_attachment` FOREIGN KEY (`channel_id`,`companion_id`) REFERENCES `attachments`(`channel_id`,`companion_id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `attachment_triggers` (
	`channel_id` text NOT NULL,
	`companion_id` text NOT NULL,
	`position` integer NOT NULL,
	`word` text NOT NULL,
	CONSTRAINT `attachment_triggers_pk` PRIMARY KEY(`channel_id`, `companion_id`, `word`),
	CONSTRAINT `attachment_triggers_attachment` FOREIGN KEY (`channel_id`,`companion_id`) REFERENCES `attachments`(`channel_id`,`companion_id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `attachments` (
	`channel_id` text NOT NULL,
	`companion_id` text NOT NULL,
	`name` text NOT NULL,
	`is_default` integer NOT NULL,
	`hooks` text,
	`home` integer DEFAULT false NOT NULL,
	`paused` integer DEFAULT false NOT NULL,
	`setting_by` text DEFAULT '' NOT NULL,
	`updated_ms` integer NOT NULL,
	CONSTRAINT `attachments_pk` PRIMARY KEY(`channel_id`, `companion_id`),
	CONSTRAINT `fk_attachments_channel_id_channels_id_fk` FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `buttons` (
	`channel_id` text NOT NULL,
	`conversation` text NOT NULL,
	`ts` text NOT NULL,
	`hash` text NOT NULL,
	`at_ms` integer NOT NULL,
	CONSTRAINT `buttons_pk` PRIMARY KEY(`channel_id`, `conversation`, `ts`, `hash`),
	CONSTRAINT `fk_buttons_channel_id_channels_id_fk` FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `channels` (
	`id` text PRIMARY KEY,
	`app` text NOT NULL,
	`owner_id` text NOT NULL,
	`label` text NOT NULL,
	`app_owner` text,
	`snapshot` text,
	`updated_ms` integer NOT NULL,
	CONSTRAINT "channels_app" CHECK("app" in ('slack', 'telegram', 'whatsapp', 'discord'))
);
--> statement-breakpoint
CREATE TABLE `contacts` (
	`channel_id` text NOT NULL,
	`conversation` text NOT NULL,
	`at_ms` integer NOT NULL,
	CONSTRAINT `contacts_pk` PRIMARY KEY(`channel_id`, `conversation`),
	CONSTRAINT `fk_contacts_channel_id_channels_id_fk` FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `policies` (
	`channel_id` text NOT NULL,
	`companion_id` text NOT NULL,
	`dry_run` integer NOT NULL,
	`features` text NOT NULL,
	`updated_ms` integer NOT NULL,
	CONSTRAINT `policies_pk` PRIMARY KEY(`channel_id`, `companion_id`),
	CONSTRAINT `policies_attachment` FOREIGN KEY (`channel_id`,`companion_id`) REFERENCES `attachments`(`channel_id`,`companion_id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `policy_access` (
	`channel_id` text NOT NULL,
	`companion_id` text NOT NULL,
	`user_id` text NOT NULL,
	CONSTRAINT `policy_access_pk` PRIMARY KEY(`channel_id`, `companion_id`, `user_id`),
	CONSTRAINT `policy_access_policy` FOREIGN KEY (`channel_id`,`companion_id`) REFERENCES `policies`(`channel_id`,`companion_id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `store` (
	`channel_id` text NOT NULL,
	`key` text NOT NULL,
	`value` text NOT NULL,
	CONSTRAINT `store_pk` PRIMARY KEY(`channel_id`, `key`),
	CONSTRAINT `fk_store_channel_id_channels_id_fk` FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `threads` (
	`channel_id` text NOT NULL,
	`conversation` text NOT NULL,
	`thread` text NOT NULL,
	`companion_id` text NOT NULL,
	`at_ms` integer NOT NULL,
	CONSTRAINT `threads_pk` PRIMARY KEY(`channel_id`, `conversation`, `thread`),
	CONSTRAINT `threads_attachment` FOREIGN KEY (`channel_id`,`companion_id`) REFERENCES `attachments`(`channel_id`,`companion_id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `whatsapp_links` (
	`channel_id` text PRIMARY KEY,
	`state` text NOT NULL,
	`qr` text,
	`code` text,
	`expires_ms` integer,
	`error` text,
	`at_ms` integer,
	CONSTRAINT `fk_whatsapp_links_channel_id_channels_id_fk` FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON DELETE CASCADE,
	CONSTRAINT "whatsapp_links_state" CHECK("state" in ('qr', 'code', 'failed'))
);
--> statement-breakpoint
CREATE INDEX `attachments_companion` ON `attachments` (`companion_id`);--> statement-breakpoint
CREATE INDEX `buttons_at` ON `buttons` (`at_ms`);--> statement-breakpoint
CREATE INDEX `threads_companion` ON `threads` (`companion_id`);--> statement-breakpoint
-- each channel: its record's app, owner and label (a record of an app agentlab does not know is left behind), the owner's
-- id the transport learnt, and its lifecycle snapshot
INSERT INTO `channels` (`id`, `app`, `owner_id`, `label`, `app_owner`, `snapshot`, `updated_ms`)
SELECT c.`id`, json_extract(c.`config`, '$.app'), json_extract(c.`config`, '$.owner'),
  COALESCE(json_extract(c.`config`, '$.label'), ''), o.`owner`, c.`snapshot`, CAST(c.`updated` * 1000 AS integer)
FROM `channels_v1` c LEFT JOIN `owners_v1` o ON o.`channel` = c.`id`
WHERE json_extract(c.`config`, '$.app') IN ('slack', 'telegram', 'whatsapp', 'discord')
  AND json_extract(c.`config`, '$.owner') IS NOT NULL;
--> statement-breakpoint
-- who is attached, with each one's own words and access
INSERT OR IGNORE INTO `attachments` (`channel_id`, `companion_id`, `name`, `is_default`, `hooks`, `updated_ms`)
SELECT c.`id`, json_extract(a.`value`, '$.companion'), json_extract(a.`value`, '$.name'),
  COALESCE(json_extract(a.`value`, '$.default'), 0), json_extract(a.`value`, '$.hooks'), CAST(c.`updated` * 1000 AS integer)
FROM `channels_v1` c, json_each(c.`config`, '$.attach') a
WHERE c.`id` IN (SELECT `id` FROM `channels`) AND json_extract(a.`value`, '$.companion') IS NOT NULL
  AND json_extract(a.`value`, '$.name') IS NOT NULL;
--> statement-breakpoint
INSERT OR IGNORE INTO `attachment_triggers` (`channel_id`, `companion_id`, `position`, `word`)
SELECT c.`id`, json_extract(a.`value`, '$.companion'), t.`key`, t.`value`
FROM `channels_v1` c, json_each(c.`config`, '$.attach') a, json_each(a.`value`, '$.triggers') t
WHERE EXISTS (SELECT 1 FROM `attachments` x WHERE x.`channel_id` = c.`id` AND x.`companion_id` = json_extract(a.`value`, '$.companion'));
--> statement-breakpoint
INSERT OR IGNORE INTO `attachment_access` (`channel_id`, `companion_id`, `user_id`)
SELECT c.`id`, json_extract(a.`value`, '$.companion'), u.`value`
FROM `channels_v1` c, json_each(c.`config`, '$.attach') a, json_each(a.`value`, '$.access') u
WHERE EXISTS (SELECT 1 FROM `attachments` x WHERE x.`channel_id` = c.`id` AND x.`companion_id` = json_extract(a.`value`, '$.companion'));
--> statement-breakpoint
INSERT INTO `policies` (`channel_id`, `companion_id`, `dry_run`, `features`, `updated_ms`)
SELECT p.`channel`, p.`companion`, COALESCE(json_extract(p.`policy`, '$.dryRun'), 0),
  COALESCE(json_extract(p.`policy`, '$.features'), '{}'), CAST(p.`at` * 1000 AS integer)
FROM `policies_v1` p
WHERE EXISTS (SELECT 1 FROM `attachments` x WHERE x.`channel_id` = p.`channel` AND x.`companion_id` = p.`companion`);
--> statement-breakpoint
INSERT OR IGNORE INTO `policy_access` (`channel_id`, `companion_id`, `user_id`)
SELECT p.`channel`, p.`companion`, u.`value`
FROM `policies_v1` p, json_each(p.`policy`, '$.access') u
WHERE EXISTS (SELECT 1 FROM `policies` x WHERE x.`channel_id` = p.`channel` AND x.`companion_id` = p.`companion`);
--> statement-breakpoint
INSERT INTO `threads` (`channel_id`, `conversation`, `thread`, `companion_id`, `at_ms`)
SELECT t.`channel`, t.`conversation`, t.`thread`, t.`companion`, CAST(t.`at` * 1000 AS integer)
FROM `threads_v1` t
WHERE EXISTS (SELECT 1 FROM `attachments` x WHERE x.`channel_id` = t.`channel` AND x.`companion_id` = t.`companion`);
--> statement-breakpoint
INSERT INTO `contacts` (`channel_id`, `conversation`, `at_ms`)
SELECT `channel`, `conversation`, CAST(`at` * 1000 AS integer) FROM `contacts_v1` WHERE `channel` IN (SELECT `id` FROM `channels`);
--> statement-breakpoint
INSERT INTO `store` (`channel_id`, `key`, `value`)
SELECT `channel`, `key`, `value` FROM `store_v1` WHERE `channel` IN (SELECT `id` FROM `channels`);
--> statement-breakpoint
INSERT INTO `whatsapp_links` (`channel_id`, `state`, `qr`, `code`, `expires_ms`, `error`, `at_ms`)
SELECT `channel`, json_extract(`link`, '$.state'), json_extract(`link`, '$.qr'), json_extract(`link`, '$.code'),
  CAST(json_extract(`link`, '$.expires') * 1000 AS integer), json_extract(`link`, '$.error'),
  CAST(json_extract(`link`, '$.at') * 1000 AS integer)
FROM `links_v1`
WHERE `channel` IN (SELECT `id` FROM `channels`) AND json_extract(`link`, '$.state') IN ('qr', 'code', 'failed');
--> statement-breakpoint
INSERT INTO `buttons` (`channel_id`, `conversation`, `ts`, `hash`, `at_ms`)
SELECT `channel`, `conversation`, `ts`, `hash`, CAST(`at` * 1000 AS integer)
FROM `buttons_v1` WHERE `channel` IN (SELECT `id` FROM `channels`);
--> statement-breakpoint
DROP TABLE `channels_v1`;
--> statement-breakpoint
DROP TABLE `threads_v1`;
--> statement-breakpoint
DROP TABLE `contacts_v1`;
--> statement-breakpoint
DROP TABLE `store_v1`;
--> statement-breakpoint
DROP TABLE `owners_v1`;
--> statement-breakpoint
DROP TABLE `policies_v1`;
--> statement-breakpoint
DROP TABLE `links_v1`;
--> statement-breakpoint
DROP TABLE `buttons_v1`;
--> statement-breakpoint
-- the first two migrations were recorded under journal names; their folders above are recorded now
DELETE FROM `__drizzle_migrations` WHERE `name` IN ('0000_baseline', '0001_buttons');