CREATE TABLE `grants` (
	`thread` text PRIMARY KEY,
	`companion` text NOT NULL,
	`at` real NOT NULL
);
--> statement-breakpoint
CREATE TABLE `handovers` (
	`id` text PRIMARY KEY,
	`run_id` text NOT NULL,
	`kind` text NOT NULL,
	`repo` text NOT NULL,
	`number` integer NOT NULL,
	`state` text NOT NULL,
	`verdict` text DEFAULT '' NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`url` text DEFAULT '' NOT NULL,
	`problem` text DEFAULT '' NOT NULL,
	`created` real NOT NULL,
	`answered` real
);
--> statement-breakpoint
CREATE TABLE `mentions` (
	`mention_id` text PRIMARY KEY,
	`issue` text NOT NULL,
	`root` text NOT NULL,
	`companion` text NOT NULL,
	`thread` text DEFAULT '' NOT NULL,
	`state` text NOT NULL,
	`at` real NOT NULL
);
--> statement-breakpoint
CREATE TABLE `runs` (
	`run_id` text PRIMARY KEY,
	`dispatch` text NOT NULL,
	`saved` text NOT NULL,
	`facts` text NOT NULL,
	`stage` text NOT NULL,
	`updated` real NOT NULL
);
--> statement-breakpoint
CREATE TABLE `starts` (
	`request_id` text PRIMARY KEY,
	`thread` text NOT NULL,
	`at` real NOT NULL
);
