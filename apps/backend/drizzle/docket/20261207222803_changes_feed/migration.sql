CREATE TABLE `changes` (
	`seq` integer PRIMARY KEY AUTOINCREMENT,
	`topic` text NOT NULL,
	`id` text NOT NULL,
	`at_ms` integer NOT NULL
);--> statement-breakpoint
INSERT INTO `changes` (`topic`, `id`, `at_ms`) SELECT 'board', `id`, CAST(unixepoch('subsec') * 1000 AS integer) FROM `boards` WHERE `archived` = 0 ORDER BY `created`;
