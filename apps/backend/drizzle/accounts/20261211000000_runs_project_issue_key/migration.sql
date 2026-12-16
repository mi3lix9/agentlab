-- two more facts read from the JSON of a run, as generated columns with the indexes their reads use: the repository a
-- run settled on (a board's other runs' history) and the issue as one key (each issue's newest run)
ALTER TABLE `runs` ADD `project` text GENERATED ALWAYS AS (json_extract(facts, '$.project')) VIRTUAL;--> statement-breakpoint
ALTER TABLE `runs` ADD `issue_key` text GENERATED ALWAYS AS (coalesce(json_extract(dispatch, '$.issue.id'), json_extract(dispatch, '$.issue.board.id') || '/' || json_extract(dispatch, '$.issue.identifier'))) VIRTUAL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `runs_board_updated` ON `runs` (`board`,`updated_ms`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `runs_issue_key` ON `runs` (`issue_key`,`updated_ms`,`run_id`);
