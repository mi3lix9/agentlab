CREATE TABLE `effects` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`run_id` text NOT NULL,
	`key` text NOT NULL UNIQUE,
	`lane` text NOT NULL,
	`effect` text NOT NULL,
	`state` text NOT NULL,
	`tries` integer DEFAULT 0 NOT NULL,
	`due` real DEFAULT 0 NOT NULL,
	`why` text DEFAULT '' NOT NULL,
	`at` real NOT NULL
);
