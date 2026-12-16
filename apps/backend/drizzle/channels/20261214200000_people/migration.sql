-- the people list: who is who across the person's chat apps. Only new tables: no row of an existing table is touched, and
-- the list fills itself from the apps' address books the next time the service reads them (people.service.ts).
CREATE TABLE `persons` (
	`id` text PRIMARY KEY,
	`created_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `identities` (
	`channel_id` text NOT NULL,
	`app_id` text NOT NULL,
	`person_id` text NOT NULL,
	`name` text NOT NULL,
	`phone` text NOT NULL,
	`email` text NOT NULL,
	`handle` text NOT NULL,
	`aliases` text NOT NULL,
	`present` integer NOT NULL,
	`last_ms` integer NOT NULL,
	CONSTRAINT `identities_pk` PRIMARY KEY(`channel_id`, `app_id`),
	CONSTRAINT `fk_identities_channel_id_channels_id_fk` FOREIGN KEY (`channel_id`) REFERENCES `channels`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_identities_person_id_persons_id_fk` FOREIGN KEY (`person_id`) REFERENCES `persons`(`id`)
);
--> statement-breakpoint
CREATE TABLE `person_links` (
	`a_channel` text NOT NULL,
	`a_id` text NOT NULL,
	`b_channel` text NOT NULL,
	`b_id` text NOT NULL,
	`source` text NOT NULL,
	`reason` text NOT NULL,
	`at_ms` integer NOT NULL,
	CONSTRAINT `person_links_pk` PRIMARY KEY(`a_channel`, `a_id`, `b_channel`, `b_id`),
	CONSTRAINT `person_links_a` FOREIGN KEY (`a_channel`,`a_id`) REFERENCES `identities`(`channel_id`,`app_id`) ON DELETE CASCADE,
	CONSTRAINT `person_links_b` FOREIGN KEY (`b_channel`,`b_id`) REFERENCES `identities`(`channel_id`,`app_id`) ON DELETE CASCADE,
	CONSTRAINT "person_links_source" CHECK("source" in ('certain', 'auto', 'suggested', 'owner'))
);
--> statement-breakpoint
CREATE TABLE `person_apart` (
	`a_channel` text NOT NULL,
	`a_id` text NOT NULL,
	`b_channel` text NOT NULL,
	`b_id` text NOT NULL,
	`at_ms` integer NOT NULL,
	CONSTRAINT `person_apart_pk` PRIMARY KEY(`a_channel`, `a_id`, `b_channel`, `b_id`),
	CONSTRAINT `person_apart_a` FOREIGN KEY (`a_channel`,`a_id`) REFERENCES `identities`(`channel_id`,`app_id`) ON DELETE CASCADE,
	CONSTRAINT `person_apart_b` FOREIGN KEY (`b_channel`,`b_id`) REFERENCES `identities`(`channel_id`,`app_id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `identities_person` ON `identities` (`person_id`);
