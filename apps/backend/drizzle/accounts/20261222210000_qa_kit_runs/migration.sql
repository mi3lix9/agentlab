CREATE TABLE `qa_kit_runs` (
	`repo` text PRIMARY KEY,
	`project` text NOT NULL,
	`thread` text DEFAULT '' NOT NULL,
	`state` text NOT NULL,
	`why` text DEFAULT '' NOT NULL,
	`started_ms` integer NOT NULL
);
