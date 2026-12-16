-- the times a run's facts keep were epoch seconds; they are epoch ms under keys named for it (activeMs, heldMs,
-- limitLookedMs, haltReadMs), each old key removed once its value is in the new one; the times of runs saved before
-- (`held`, `send.at`) are ms where they are
CREATE TEMP TABLE `_runs_facts_ms` AS
SELECT
  count(*) AS `runs`,
  count(json_extract(`facts`, '$.active')) AS `active`,
  count(json_extract(`facts`, '$.heldAt')) AS `held_at`,
  count(json_extract(`facts`, '$.limitLooked')) AS `limit_looked`,
  count(json_extract(`facts`, '$.haltReadAt')) AS `halt_read`
FROM `runs`;--> statement-breakpoint
UPDATE `runs` SET `facts` = json_set(json_remove(`facts`, '$.active'), '$.activeMs', CAST(ROUND(json_extract(`facts`, '$.active') * 1000) AS integer))
WHERE json_type(`facts`, '$.active') IN ('integer', 'real');--> statement-breakpoint
UPDATE `runs` SET `facts` = json_set(json_remove(`facts`, '$.heldAt'), '$.heldMs', CAST(ROUND(json_extract(`facts`, '$.heldAt') * 1000) AS integer))
WHERE json_type(`facts`, '$.heldAt') IN ('integer', 'real');--> statement-breakpoint
UPDATE `runs` SET `facts` = json_set(json_remove(`facts`, '$.limitLooked'), '$.limitLookedMs', CAST(ROUND(json_extract(`facts`, '$.limitLooked') * 1000) AS integer))
WHERE json_type(`facts`, '$.limitLooked') IN ('integer', 'real');--> statement-breakpoint
UPDATE `runs` SET `facts` = json_set(json_remove(`facts`, '$.haltReadAt'), '$.haltReadMs', CAST(ROUND(json_extract(`facts`, '$.haltReadAt') * 1000) AS integer))
WHERE json_type(`facts`, '$.haltReadAt') IN ('integer', 'real');--> statement-breakpoint
UPDATE `runs` SET `facts` = json_set(`facts`, '$.held', CAST(ROUND(json_extract(`facts`, '$.held') * 1000) AS integer))
WHERE json_type(`facts`, '$.held') IN ('integer', 'real');--> statement-breakpoint
UPDATE `runs` SET `facts` = json_set(`facts`, '$.send.at', CAST(ROUND(json_extract(`facts`, '$.send.at') * 1000) AS integer))
WHERE json_type(`facts`, '$.send.at') IN ('integer', 'real');--> statement-breakpoint
-- read back: no run was added or lost and every old key became its new one (a violation fails the migration, which is then
-- not applied)
CREATE TEMP TABLE `_runs_facts_ms_read_back` (`ok` integer NOT NULL CHECK (`ok` = 1));--> statement-breakpoint
INSERT INTO `_runs_facts_ms_read_back`
SELECT (SELECT count(*) FROM `runs`) = (SELECT `runs` FROM `_runs_facts_ms`)
  AND (SELECT count(json_extract(`facts`, '$.activeMs')) FROM `runs`) = (SELECT `active` FROM `_runs_facts_ms`)
  AND (SELECT count(json_extract(`facts`, '$.heldMs')) FROM `runs`) = (SELECT `held_at` FROM `_runs_facts_ms`)
  AND (SELECT count(json_extract(`facts`, '$.limitLookedMs')) FROM `runs`) = (SELECT `limit_looked` FROM `_runs_facts_ms`)
  AND (SELECT count(json_extract(`facts`, '$.haltReadMs')) FROM `runs`) = (SELECT `halt_read` FROM `_runs_facts_ms`)
  AND NOT EXISTS (
    SELECT 1 FROM `runs`
    WHERE json_extract(`facts`, '$.active') IS NOT NULL OR json_extract(`facts`, '$.heldAt') IS NOT NULL
      OR json_extract(`facts`, '$.limitLooked') IS NOT NULL OR json_extract(`facts`, '$.haltReadAt') IS NOT NULL
  );--> statement-breakpoint
DROP TABLE `_runs_facts_ms_read_back`;--> statement-breakpoint
DROP TABLE `_runs_facts_ms`;
