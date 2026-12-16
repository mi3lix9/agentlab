-- the times kept inside JSON were epoch seconds, now epoch ms under keys named for it, each old key removed once its value
-- is in the new one: a run's facts `limitHeld` (seconds a usage limit held the companion's review) is `limitHeldMs`, and
-- a mention's context `started` (when its chat started) is `startedMs`
CREATE TEMP TABLE `_accounts_times_ms` AS
SELECT
  (SELECT count(*) FROM `runs`) AS `runs`,
  (SELECT count(json_extract(`facts`, '$.limitHeld')) FROM `runs`) AS `limit_held`,
  (SELECT count(*) FROM `mentions`) AS `mentions`,
  (SELECT count(json_extract(`context`, '$.started')) FROM `mentions`) AS `started`;--> statement-breakpoint
UPDATE `runs` SET `facts` = json_set(json_remove(`facts`, '$.limitHeld'), '$.limitHeldMs', CAST(ROUND(json_extract(`facts`, '$.limitHeld') * 1000) AS integer))
WHERE json_type(`facts`, '$.limitHeld') IN ('integer', 'real');--> statement-breakpoint
UPDATE `mentions` SET `context` = json_set(json_remove(`context`, '$.started'), '$.startedMs', CAST(ROUND(json_extract(`context`, '$.started') * 1000) AS integer))
WHERE json_type(`context`, '$.started') IN ('integer', 'real');--> statement-breakpoint
-- read back: no run or mention was added or lost and every old key became its new one (a violation fails the migration,
-- which is then not applied)
CREATE TEMP TABLE `_accounts_times_ms_read_back` (`ok` integer NOT NULL CHECK (`ok` = 1));--> statement-breakpoint
INSERT INTO `_accounts_times_ms_read_back`
SELECT (SELECT count(*) FROM `runs`) = (SELECT `runs` FROM `_accounts_times_ms`)
  AND (SELECT count(json_extract(`facts`, '$.limitHeldMs')) FROM `runs`) = (SELECT `limit_held` FROM `_accounts_times_ms`)
  AND NOT EXISTS (SELECT 1 FROM `runs` WHERE json_extract(`facts`, '$.limitHeld') IS NOT NULL)
  AND (SELECT count(*) FROM `mentions`) = (SELECT `mentions` FROM `_accounts_times_ms`)
  AND (SELECT count(json_extract(`context`, '$.startedMs')) FROM `mentions`) = (SELECT `started` FROM `_accounts_times_ms`)
  AND NOT EXISTS (SELECT 1 FROM `mentions` WHERE json_extract(`context`, '$.started') IS NOT NULL);--> statement-breakpoint
DROP TABLE `_accounts_times_ms_read_back`;--> statement-breakpoint
DROP TABLE `_accounts_times_ms`;
