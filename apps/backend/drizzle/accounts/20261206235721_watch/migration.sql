CREATE TABLE `watch_approvals` (
	`id` text PRIMARY KEY,
	`at` real NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watch_checks` (
	`id` text PRIMARY KEY,
	`watch_id` text NOT NULL,
	`thread` text NOT NULL,
	`model` text DEFAULT '' NOT NULL,
	`run_id` text DEFAULT '' NOT NULL,
	`from` real NOT NULL,
	`at` real NOT NULL,
	`state` text NOT NULL,
	`why` text DEFAULT '' NOT NULL,
	`output` text
);
--> statement-breakpoint
CREATE TABLE `watch_claims` (
	`id` text PRIMARY KEY,
	`watch_id` text NOT NULL,
	`spec` text NOT NULL,
	`state` text NOT NULL,
	`context` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watch_hits` (
	`id` text PRIMARY KEY,
	`watch_id` text NOT NULL,
	`claim` text DEFAULT '' NOT NULL,
	`is_new` integer DEFAULT false NOT NULL,
	`title` text NOT NULL,
	`why` text DEFAULT '' NOT NULL,
	`severe` integer DEFAULT false NOT NULL,
	`evidence` text DEFAULT '[]' NOT NULL,
	`first` real NOT NULL,
	`last` real NOT NULL,
	`woken` integer DEFAULT false NOT NULL,
	`models` text DEFAULT '{"triage":"","fix":""}' NOT NULL,
	`fix_state` text,
	`fix_context` text
);
--> statement-breakpoint
CREATE TABLE `watch_notices` (
	`id` text PRIMARY KEY,
	`watch_id` text NOT NULL,
	`kind` text NOT NULL,
	`text` text NOT NULL,
	`called` text,
	`buttons` text DEFAULT '[]' NOT NULL,
	`created` real NOT NULL,
	`taken` real
);
--> statement-breakpoint
CREATE TABLE `watch_reads` (
	`key` text PRIMARY KEY,
	`repo` text NOT NULL,
	`server` text NOT NULL,
	`approval` text NOT NULL,
	`plan` text NOT NULL,
	`by` text NOT NULL,
	`at` real NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watch_repos` (
	`repo` text PRIMARY KEY,
	`config` text NOT NULL,
	`by` text NOT NULL,
	`at` real NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watch_signins` (
	`server` text PRIMARY KEY,
	`state` text NOT NULL,
	`context` text NOT NULL,
	`updated` real NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watch_tools` (
	`key` text PRIMARY KEY,
	`repo` text NOT NULL,
	`server` text NOT NULL,
	`tool` text NOT NULL,
	`args` text NOT NULL,
	`approval` text NOT NULL,
	`plan` text NOT NULL,
	`by` text NOT NULL,
	`at` real NOT NULL
);
--> statement-breakpoint
CREATE TABLE `watches` (
	`id` text PRIMARY KEY,
	`repo` text NOT NULL,
	`number` integer NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`url` text DEFAULT '' NOT NULL,
	`pr` text DEFAULT '{"openedAt":0,"mergedAt":0,"review":"","checks":""}' NOT NULL,
	`called` text,
	`by` text NOT NULL,
	`state` text NOT NULL,
	`context` text NOT NULL,
	`thread` text DEFAULT '' NOT NULL,
	`models` text DEFAULT '{"explore":"","look":""}' NOT NULL,
	`config` text,
	`plan` text DEFAULT '{"reads":[],"watchFor":[]}' NOT NULL,
	`asks` text DEFAULT '[]' NOT NULL,
	`answer` text DEFAULT '' NOT NULL,
	`no_signal` text DEFAULT '[]' NOT NULL,
	`log` text DEFAULT '[]' NOT NULL,
	`summary` text DEFAULT '' NOT NULL,
	`created` real NOT NULL,
	`updated` real NOT NULL
);
