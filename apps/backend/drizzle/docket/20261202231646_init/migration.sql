CREATE TABLE `agents` (
	`id` text PRIMARY KEY,
	`own` text NOT NULL,
	`linked` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `boards` (
	`id` text PRIMARY KEY,
	`kind` text NOT NULL,
	`key` text NOT NULL UNIQUE,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`owner` text NOT NULL,
	`nextNumber` integer DEFAULT 1 NOT NULL,
	`estimates` text DEFAULT 'fibonacci' NOT NULL,
	`pipeline` text NOT NULL,
	`linear` text NOT NULL,
	`archived` integer DEFAULT false NOT NULL,
	`created` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `comments` (
	`id` text PRIMARY KEY,
	`issue` text NOT NULL,
	`parent` text DEFAULT '' NOT NULL,
	`body` text NOT NULL,
	`author` text NOT NULL,
	`created` integer NOT NULL,
	`edited` integer DEFAULT 0 NOT NULL,
	`deleted` integer DEFAULT false NOT NULL,
	`mentions` text NOT NULL,
	`linearId` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `companions` (
	`agent` text NOT NULL,
	`handle` text NOT NULL,
	`name` text NOT NULL,
	`tools` text NOT NULL,
	`bot` text DEFAULT '' NOT NULL,
	CONSTRAINT `companions_pk` PRIMARY KEY(`agent`, `handle`)
);
--> statement-breakpoint
CREATE TABLE `grants` (
	`board` text NOT NULL,
	`agent` text NOT NULL,
	`level` text NOT NULL,
	`by` text NOT NULL,
	CONSTRAINT `grants_pk` PRIMARY KEY(`board`, `agent`)
);
--> statement-breakpoint
CREATE TABLE `history` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`issue` text NOT NULL,
	`at` integer NOT NULL,
	`kind` text NOT NULL,
	`by` text NOT NULL,
	`from` text DEFAULT '' NOT NULL,
	`to` text DEFAULT '' NOT NULL,
	`detail` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `invites` (
	`board` text NOT NULL,
	`email` text NOT NULL,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	CONSTRAINT `invites_pk` PRIMARY KEY(`board`, `email`)
);
--> statement-breakpoint
CREATE TABLE `issues` (
	`id` text PRIMARY KEY,
	`board` text NOT NULL,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`status` text NOT NULL,
	`position` real NOT NULL,
	`priority` integer DEFAULT 0 NOT NULL,
	`labels` text NOT NULL,
	`project` text DEFAULT '' NOT NULL,
	`estimate` integer,
	`due` text DEFAULT '' NOT NULL,
	`parent` text DEFAULT '' NOT NULL,
	`assignee` text,
	`creator` text NOT NULL,
	`run` text DEFAULT '' NOT NULL,
	`start` text,
	`archived` integer DEFAULT false NOT NULL,
	`created` integer NOT NULL,
	`updated` integer NOT NULL,
	`entered` integer NOT NULL,
	`linearId` text DEFAULT '' NOT NULL,
	`linearKey` text DEFAULT '' NOT NULL,
	`linearUrl` text DEFAULT '' NOT NULL,
	`linearSeen` text DEFAULT '' NOT NULL,
	`linearWanted` integer DEFAULT false NOT NULL,
	`linearSync` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `labels` (
	`board` text NOT NULL,
	`name` text NOT NULL,
	`color` text NOT NULL,
	CONSTRAINT `labels_pk` PRIMARY KEY(`board`, `name`)
);
--> statement-breakpoint
CREATE TABLE `members` (
	`board` text NOT NULL,
	`email` text NOT NULL,
	`role` text NOT NULL,
	CONSTRAINT `members_pk` PRIMARY KEY(`board`, `email`)
);
--> statement-breakpoint
CREATE TABLE `mention_runs` (
	`id` text PRIMARY KEY,
	`issue` text NOT NULL,
	`comment` text NOT NULL,
	`root` text NOT NULL,
	`agent` text NOT NULL,
	`companion` text NOT NULL,
	`by` text NOT NULL,
	`state` text NOT NULL,
	`thread` text DEFAULT '' NOT NULL,
	`reason` text DEFAULT '' NOT NULL,
	`reply` text DEFAULT '' NOT NULL,
	`asked` integer NOT NULL,
	`ended` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `notices` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`person` text NOT NULL,
	`board` text NOT NULL,
	`issue` text DEFAULT '' NOT NULL,
	`kind` text NOT NULL,
	`comment` text DEFAULT '' NOT NULL,
	`by` text NOT NULL,
	`at` integer NOT NULL,
	`read` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE `people` (
	`email` text PRIMARY KEY,
	`handle` text NOT NULL UNIQUE,
	`name` text NOT NULL,
	`handleSet` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY,
	`board` text NOT NULL,
	`name` text NOT NULL,
	`repo` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `reactions` (
	`comment` text NOT NULL,
	`emoji` text NOT NULL,
	`who` text NOT NULL,
	`name` text NOT NULL,
	CONSTRAINT `reactions_pk` PRIMARY KEY(`comment`, `emoji`, `who`)
);
--> statement-breakpoint
CREATE TABLE `relations` (
	`id` text PRIMARY KEY,
	`issue` text NOT NULL,
	`type` text NOT NULL,
	`to` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `runs` (
	`id` text PRIMARY KEY,
	`issue` text NOT NULL,
	`agent` text NOT NULL,
	`companion` text DEFAULT '' NOT NULL,
	`attempt` integer NOT NULL,
	`stage` text NOT NULL,
	`detail` text DEFAULT '' NOT NULL,
	`pr` text,
	`ask` text,
	`mergeAt` integer DEFAULT 0 NOT NULL,
	`by` text NOT NULL,
	`started` integer NOT NULL,
	`updated` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `statuses` (
	`id` text PRIMARY KEY,
	`board` text NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`color` text NOT NULL,
	`position` real NOT NULL,
	`role` text,
	`linear` text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `subscribers` (
	`issue` text NOT NULL,
	`email` text NOT NULL,
	`on` integer NOT NULL,
	CONSTRAINT `subscribers_pk` PRIMARY KEY(`issue`, `email`)
);
--> statement-breakpoint
CREATE TABLE `views` (
	`id` text PRIMARY KEY,
	`board` text NOT NULL,
	`person` text NOT NULL,
	`shared` integer DEFAULT false NOT NULL,
	`name` text NOT NULL,
	`filters` text NOT NULL,
	`group` text DEFAULT '' NOT NULL,
	`sort` text DEFAULT '' NOT NULL,
	`layout` text DEFAULT 'board' NOT NULL
);
--> statement-breakpoint
CREATE INDEX `comments_issue` ON `comments` (`issue`,`created`);--> statement-breakpoint
CREATE INDEX `comments_linear` ON `comments` (`linearId`);--> statement-breakpoint
CREATE INDEX `history_issue` ON `history` (`issue`,`at`);--> statement-breakpoint
CREATE UNIQUE INDEX `issues_number` ON `issues` (`board`,`number`);--> statement-breakpoint
CREATE INDEX `issues_board` ON `issues` (`board`,`status`);--> statement-breakpoint
CREATE INDEX `issues_linear` ON `issues` (`linearId`);--> statement-breakpoint
CREATE INDEX `members_email` ON `members` (`email`);--> statement-breakpoint
CREATE INDEX `mention_runs_issue` ON `mention_runs` (`issue`);--> statement-breakpoint
CREATE INDEX `notices_person` ON `notices` (`person`,`read`);--> statement-breakpoint
CREATE INDEX `relations_issue` ON `relations` (`issue`);--> statement-breakpoint
CREATE INDEX `relations_to` ON `relations` (`to`);--> statement-breakpoint
CREATE INDEX `runs_issue` ON `runs` (`issue`);--> statement-breakpoint
CREATE INDEX `runs_agent` ON `runs` (`agent`,`stage`);--> statement-breakpoint
CREATE INDEX `statuses_board` ON `statuses` (`board`);