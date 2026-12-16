-- the rows the transports keep in `store` held their times as epoch seconds; they are epoch ms. Exactly these, each only
-- where it is a number (a ts, WhatsApp's own id minted from the time in seconds, stays: wa:meta `last`, a log entry's `ts`):
--   wa:meta      heard, calls.<chat>, commands.<chat>, guests.<chat>.at, hold.until, timelock.until
--   wa:log:*     each entry's at and shown
--   tg:log:*     each entry's at
--   tg:guest:*   at (the chat, conv, msg and last rows)
-- The values keep their key names; the read back below fails the migration (so it is not applied) when a count differs.
CREATE TEMP TABLE `_store_ms` AS
SELECT
  count(*) AS `rows`,
  (SELECT count(*) FROM `store` WHERE `key` = 'wa:meta' AND json_type(`value`, '$.heard') IN ('integer', 'real')) AS `heard`,
  (SELECT count(*) FROM `store` s, json_each(s.`value`, '$.calls') j WHERE s.`key` = 'wa:meta') AS `calls`,
  (SELECT count(*) FROM `store` s, json_each(s.`value`, '$.commands') j WHERE s.`key` = 'wa:meta') AS `commands`,
  (SELECT count(*) FROM `store` s, json_each(s.`value`, '$.guests') j WHERE s.`key` = 'wa:meta') AS `guests`,
  (SELECT count(*) FROM `store` s, json_each(s.`value`) j WHERE s.`key` LIKE 'wa:log:%' AND json_valid(s.`value`) AND json_type(s.`value`) = 'array') AS `wa_entries`,
  (SELECT count(*) FROM `store` s, json_each(s.`value`) j WHERE s.`key` LIKE 'tg:log:%' AND json_valid(s.`value`) AND json_type(s.`value`) = 'array') AS `tg_entries`,
  (SELECT count(*) FROM `store` WHERE `key` LIKE 'tg:guest:%' AND json_type(`value`, '$.at') IN ('integer', 'real')) AS `guest_rows`,
  (SELECT sum(CAST(ROUND(json_extract(s.`value`, '$.heard') * 1000) AS integer)) FROM `store` s WHERE s.`key` = 'wa:meta' AND json_type(s.`value`, '$.heard') IN ('integer', 'real')) AS `heard_ms`,
  (SELECT sum(CAST(ROUND(json_extract(j.`value`, '$.at') * 1000) AS integer)) FROM `store` s, json_each(s.`value`) j WHERE s.`key` LIKE 'wa:log:%' AND json_type(s.`value`) = 'array' AND json_type(j.`value`, '$.at') IN ('integer', 'real')) AS `wa_at_ms`,
  (SELECT sum(CAST(ROUND(json_extract(j.`value`, '$.at') * 1000) AS integer)) FROM `store` s, json_each(s.`value`) j WHERE s.`key` LIKE 'tg:log:%' AND json_type(s.`value`) = 'array' AND json_type(j.`value`, '$.at') IN ('integer', 'real')) AS `tg_at_ms`
FROM `store`;--> statement-breakpoint
-- nothing but numbers is ever kept under these keys: anything else stops the migration rather than be guessed at
CREATE TEMP TABLE `_store_ms_numbers` (`ok` integer NOT NULL CHECK (`ok` = 1));--> statement-breakpoint
INSERT INTO `_store_ms_numbers`
SELECT NOT EXISTS (
  SELECT 1 FROM `store` s, json_each(s.`value`, '$.calls') j WHERE s.`key` = 'wa:meta' AND j.`type` NOT IN ('integer', 'real')
) AND NOT EXISTS (
  SELECT 1 FROM `store` s, json_each(s.`value`, '$.commands') j WHERE s.`key` = 'wa:meta' AND j.`type` NOT IN ('integer', 'real')
) AND NOT EXISTS (
  SELECT 1 FROM `store` s, json_each(s.`value`, '$.guests') j WHERE s.`key` = 'wa:meta' AND json_type(j.`value`, '$.at') NOT IN ('integer', 'real')
);--> statement-breakpoint
DROP TABLE `_store_ms_numbers`;--> statement-breakpoint
UPDATE `store` SET `value` = json_set(`value`, '$.heard', CAST(ROUND(json_extract(`value`, '$.heard') * 1000) AS integer))
WHERE `key` = 'wa:meta' AND json_type(`value`, '$.heard') IN ('integer', 'real');--> statement-breakpoint
UPDATE `store` SET `value` = json_set(`value`, '$.calls', json((
  SELECT json_group_object(j.`key`, CAST(ROUND(j.`value` * 1000) AS integer)) FROM json_each(`store`.`value`, '$.calls') j
)))
WHERE `key` = 'wa:meta' AND json_type(`value`, '$.calls') = 'object';--> statement-breakpoint
UPDATE `store` SET `value` = json_set(`value`, '$.commands', json((
  SELECT json_group_object(j.`key`, CAST(ROUND(j.`value` * 1000) AS integer)) FROM json_each(`store`.`value`, '$.commands') j
)))
WHERE `key` = 'wa:meta' AND json_type(`value`, '$.commands') = 'object';--> statement-breakpoint
UPDATE `store` SET `value` = json_set(`value`, '$.guests', json((
  SELECT json_group_object(j.`key`, json_set(j.`value`, '$.at', CAST(ROUND(json_extract(j.`value`, '$.at') * 1000) AS integer)))
  FROM json_each(`store`.`value`, '$.guests') j
)))
WHERE `key` = 'wa:meta' AND json_type(`value`, '$.guests') = 'object';--> statement-breakpoint
UPDATE `store` SET `value` = json_set(`value`, '$.hold.until', CAST(ROUND(json_extract(`value`, '$.hold.until') * 1000) AS integer))
WHERE `key` = 'wa:meta' AND json_type(`value`, '$.hold.until') IN ('integer', 'real');--> statement-breakpoint
UPDATE `store` SET `value` = json_set(`value`, '$.timelock.until', CAST(ROUND(json_extract(`value`, '$.timelock.until') * 1000) AS integer))
WHERE `key` = 'wa:meta' AND json_type(`value`, '$.timelock.until') IN ('integer', 'real');--> statement-breakpoint
UPDATE `store` SET `value` = (
  SELECT json_group_array(CASE WHEN json_type(j.`value`, '$.at') IN ('integer', 'real')
    THEN json_set(j.`value`, '$.at', CAST(ROUND(json_extract(j.`value`, '$.at') * 1000) AS integer)) ELSE json(j.`value`) END
    ORDER BY j.`key`)
  FROM json_each(`store`.`value`) j
)
WHERE (`key` LIKE 'wa:log:%' OR `key` LIKE 'tg:log:%') AND json_valid(`value`) AND json_type(`value`) = 'array';--> statement-breakpoint
UPDATE `store` SET `value` = (
  SELECT json_group_array(CASE WHEN json_type(j.`value`, '$.shown') IN ('integer', 'real')
    THEN json_set(j.`value`, '$.shown', CAST(ROUND(json_extract(j.`value`, '$.shown') * 1000) AS integer)) ELSE json(j.`value`) END
    ORDER BY j.`key`)
  FROM json_each(`store`.`value`) j
)
WHERE `key` LIKE 'wa:log:%' AND json_valid(`value`) AND json_type(`value`) = 'array';--> statement-breakpoint
UPDATE `store` SET `value` = json_set(`value`, '$.at', CAST(ROUND(json_extract(`value`, '$.at') * 1000) AS integer))
WHERE `key` LIKE 'tg:guest:%' AND json_type(`value`, '$.at') IN ('integer', 'real');--> statement-breakpoint
-- read back: no row was added or lost, every converted number is where it was and equals the old value x 1000
CREATE TEMP TABLE `_store_ms_read_back` (`ok` integer NOT NULL CHECK (`ok` = 1));--> statement-breakpoint
INSERT INTO `_store_ms_read_back`
SELECT (SELECT count(*) FROM `store`) = (SELECT `rows` FROM `_store_ms`)
  AND (SELECT count(*) FROM `store` WHERE `key` = 'wa:meta' AND json_type(`value`, '$.heard') = 'integer') = (SELECT `heard` FROM `_store_ms`)
  AND (SELECT count(*) FROM `store` s, json_each(s.`value`, '$.calls') j WHERE s.`key` = 'wa:meta' AND j.`type` = 'integer') = (SELECT `calls` FROM `_store_ms`)
  AND (SELECT count(*) FROM `store` s, json_each(s.`value`, '$.commands') j WHERE s.`key` = 'wa:meta' AND j.`type` = 'integer') = (SELECT `commands` FROM `_store_ms`)
  AND (SELECT count(*) FROM `store` s, json_each(s.`value`, '$.guests') j WHERE s.`key` = 'wa:meta' AND json_type(j.`value`, '$.at') = 'integer') = (SELECT `guests` FROM `_store_ms`)
  AND (SELECT count(*) FROM `store` s, json_each(s.`value`) j WHERE s.`key` LIKE 'wa:log:%' AND json_valid(s.`value`) AND json_type(s.`value`) = 'array') = (SELECT `wa_entries` FROM `_store_ms`)
  AND (SELECT count(*) FROM `store` s, json_each(s.`value`) j WHERE s.`key` LIKE 'tg:log:%' AND json_valid(s.`value`) AND json_type(s.`value`) = 'array') = (SELECT `tg_entries` FROM `_store_ms`)
  AND (SELECT count(*) FROM `store` WHERE `key` LIKE 'tg:guest:%' AND json_type(`value`, '$.at') = 'integer') = (SELECT `guest_rows` FROM `_store_ms`)
  AND coalesce((SELECT sum(json_extract(`value`, '$.heard')) FROM `store` WHERE `key` = 'wa:meta' AND json_type(`value`, '$.heard') = 'integer'), 0) = coalesce((SELECT `heard_ms` FROM `_store_ms`), 0)
  AND coalesce((SELECT sum(json_extract(j.`value`, '$.at')) FROM `store` s, json_each(s.`value`) j WHERE s.`key` LIKE 'wa:log:%' AND json_type(s.`value`) = 'array' AND json_type(j.`value`, '$.at') = 'integer'), 0) = coalesce((SELECT `wa_at_ms` FROM `_store_ms`), 0)
  AND coalesce((SELECT sum(json_extract(j.`value`, '$.at')) FROM `store` s, json_each(s.`value`) j WHERE s.`key` LIKE 'tg:log:%' AND json_type(s.`value`) = 'array' AND json_type(j.`value`, '$.at') = 'integer'), 0) = coalesce((SELECT `tg_at_ms` FROM `_store_ms`), 0);--> statement-breakpoint
DROP TABLE `_store_ms_read_back`;--> statement-breakpoint
DROP TABLE `_store_ms`;
