-- a run's dispatch keeps its issue by ids and card (id, identifier, url, board id); the issue's title, body, labels,
-- priority and board key and name are read from Docket where a run uses them. A run that is over uses none of them, so
-- its dispatch lets them go here (a run that has a chat and no branch fact keeps them: its branch is read from the
-- title, and so does a run whose issue has no id: Docket can't be asked for it). The other runs let theirs go in the
-- code, each once Docket has given its issue back.
CREATE TEMP TABLE `_runs_dispatch_ids` AS
SELECT
  `run_id`, `dispatch` AS `dispatch_before`, `facts` AS `facts_before`, `saved` AS `saved_before`,
  (
    `stage` IN ('merged', 'stopped', 'failed')
    AND json_extract(`dispatch`, '$.issue.id') IS NOT NULL
    AND (
      coalesce(json_extract(`facts`, '$.branch'), '') <> ''
      OR NOT EXISTS (SELECT 1 FROM `chats` WHERE `chats`.`run_id` = `runs`.`run_id`)
    )
  ) AS `trim`
FROM `runs`;--> statement-breakpoint
UPDATE `runs` SET `dispatch` = json_remove(`dispatch`, '$.issue.title', '$.issue.body', '$.issue.labels', '$.issue.priority', '$.issue.board.key', '$.issue.board.name')
WHERE `run_id` IN (SELECT `run_id` FROM `_runs_dispatch_ids` WHERE `trim`);--> statement-breakpoint
-- read back: no run was added or lost; a run that was trimmed has lost those keys and nothing else, any other run's
-- dispatch is as it was, and no run's facts or saved state changed (a violation fails the migration, which is then not
-- applied)
CREATE TEMP TABLE `_runs_dispatch_ids_read_back` (`ok` integer NOT NULL CHECK (`ok` = 1));--> statement-breakpoint
INSERT INTO `_runs_dispatch_ids_read_back`
SELECT (SELECT count(*) FROM `runs`) = (SELECT count(*) FROM `_runs_dispatch_ids`)
  AND NOT EXISTS (
    SELECT 1 FROM `_runs_dispatch_ids` b
    LEFT JOIN `runs` r ON r.`run_id` = b.`run_id`
    WHERE r.`run_id` IS NULL
      OR r.`facts` IS NOT b.`facts_before`
      OR r.`saved` IS NOT b.`saved_before`
      OR r.`dispatch` IS NOT (
        CASE WHEN b.`trim`
          THEN json_remove(b.`dispatch_before`, '$.issue.title', '$.issue.body', '$.issue.labels', '$.issue.priority', '$.issue.board.key', '$.issue.board.name')
          ELSE b.`dispatch_before`
        END
      )
  );--> statement-breakpoint
DROP TABLE `_runs_dispatch_ids_read_back`;--> statement-breakpoint
DROP TABLE `_runs_dispatch_ids`;
