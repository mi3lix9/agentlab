-- the times the watches keep inside their JSON were epoch seconds; they are epoch ms under the same keys: watches.context
-- (releasedAt, endsAt, rollbackAt, resumedAt), watches.pr (openedAt, mergedAt), each entry's `at` of watches.log,
-- watch_claims.context.checkedAt, watch_signins.context.expiresAt and watch_hits.fix_context.releasedAt. Only a number
-- under one of those keys is converted; nothing else holds a time.
CREATE TEMP TABLE `_watch_json_ms_watches` AS SELECT `id`, `context`, `pr`, `log` FROM `watches`;--> statement-breakpoint
CREATE TEMP TABLE `_watch_json_ms_claims` AS SELECT `id`, `context` FROM `watch_claims`;--> statement-breakpoint
CREATE TEMP TABLE `_watch_json_ms_hits` AS SELECT `id`, `fix_context` FROM `watch_hits`;--> statement-breakpoint
CREATE TEMP TABLE `_watch_json_ms_signins` AS SELECT `server`, `context` FROM `watch_signins`;--> statement-breakpoint
UPDATE `watches` SET `context` = json_set(`context`, '$.releasedAt', CAST(ROUND(json_extract(`context`, '$.releasedAt') * 1000) AS integer))
WHERE json_type(`context`, '$.releasedAt') IN ('integer', 'real');--> statement-breakpoint
UPDATE `watches` SET `context` = json_set(`context`, '$.endsAt', CAST(ROUND(json_extract(`context`, '$.endsAt') * 1000) AS integer))
WHERE json_type(`context`, '$.endsAt') IN ('integer', 'real');--> statement-breakpoint
UPDATE `watches` SET `context` = json_set(`context`, '$.rollbackAt', CAST(ROUND(json_extract(`context`, '$.rollbackAt') * 1000) AS integer))
WHERE json_type(`context`, '$.rollbackAt') IN ('integer', 'real');--> statement-breakpoint
UPDATE `watches` SET `context` = json_set(`context`, '$.resumedAt', CAST(ROUND(json_extract(`context`, '$.resumedAt') * 1000) AS integer))
WHERE json_type(`context`, '$.resumedAt') IN ('integer', 'real');--> statement-breakpoint
UPDATE `watches` SET `pr` = json_set(`pr`, '$.openedAt', CAST(ROUND(json_extract(`pr`, '$.openedAt') * 1000) AS integer))
WHERE json_type(`pr`, '$.openedAt') IN ('integer', 'real');--> statement-breakpoint
UPDATE `watches` SET `pr` = json_set(`pr`, '$.mergedAt', CAST(ROUND(json_extract(`pr`, '$.mergedAt') * 1000) AS integer))
WHERE json_type(`pr`, '$.mergedAt') IN ('integer', 'real');--> statement-breakpoint
UPDATE `watches` SET `log` = (
  SELECT json_group_array(
    CASE WHEN json_type(`e`.`value`, '$.at') IN ('integer', 'real')
      THEN json_set(`e`.`value`, '$.at', CAST(ROUND(json_extract(`e`.`value`, '$.at') * 1000) AS integer))
      ELSE json(`e`.`value`)
    END
    ORDER BY `e`.`key`
  )
  FROM json_each(`watches`.`log`) AS `e`
)
WHERE json_type(`log`) = 'array' AND json_array_length(`log`) > 0;--> statement-breakpoint
UPDATE `watch_claims` SET `context` = json_set(`context`, '$.checkedAt', CAST(ROUND(json_extract(`context`, '$.checkedAt') * 1000) AS integer))
WHERE json_type(`context`, '$.checkedAt') IN ('integer', 'real');--> statement-breakpoint
UPDATE `watch_signins` SET `context` = json_set(`context`, '$.expiresAt', CAST(ROUND(json_extract(`context`, '$.expiresAt') * 1000) AS integer))
WHERE json_type(`context`, '$.expiresAt') IN ('integer', 'real');--> statement-breakpoint
UPDATE `watch_hits` SET `fix_context` = json_set(`fix_context`, '$.releasedAt', CAST(ROUND(json_extract(`fix_context`, '$.releasedAt') * 1000) AS integer))
WHERE json_type(`fix_context`, '$.releasedAt') IN ('integer', 'real');--> statement-breakpoint
-- read back: no row was added or lost, every number under those keys is its old value x 1000 as an integer and every other
-- value is as it was (a violation fails the migration, which is then not applied)
CREATE TEMP TABLE `_watch_json_ms_read_back` (`ok` integer NOT NULL CHECK (`ok` = 1));--> statement-breakpoint
INSERT INTO `_watch_json_ms_read_back`
SELECT (SELECT count(*) FROM `watches`) = (SELECT count(*) FROM `_watch_json_ms_watches`)
  AND (SELECT count(*) FROM `watch_claims`) = (SELECT count(*) FROM `_watch_json_ms_claims`)
  AND (SELECT count(*) FROM `watch_hits`) = (SELECT count(*) FROM `_watch_json_ms_hits`)
  AND (SELECT count(*) FROM `watch_signins`) = (SELECT count(*) FROM `_watch_json_ms_signins`);--> statement-breakpoint
INSERT INTO `_watch_json_ms_read_back`
SELECT count(*) = 0 FROM `_watch_json_ms_watches` AS `o` JOIN `watches` AS `n` USING (`id`)
WHERE CASE WHEN json_type(`o`.`context`, '$.releasedAt') IN ('integer', 'real')
    THEN json_type(`n`.`context`, '$.releasedAt') IS NOT 'integer'
      OR json_extract(`n`.`context`, '$.releasedAt') IS NOT CAST(ROUND(json_extract(`o`.`context`, '$.releasedAt') * 1000) AS integer)
    ELSE json_extract(`n`.`context`, '$.releasedAt') IS NOT json_extract(`o`.`context`, '$.releasedAt') END
  OR CASE WHEN json_type(`o`.`context`, '$.endsAt') IN ('integer', 'real')
    THEN json_type(`n`.`context`, '$.endsAt') IS NOT 'integer'
      OR json_extract(`n`.`context`, '$.endsAt') IS NOT CAST(ROUND(json_extract(`o`.`context`, '$.endsAt') * 1000) AS integer)
    ELSE json_extract(`n`.`context`, '$.endsAt') IS NOT json_extract(`o`.`context`, '$.endsAt') END
  OR CASE WHEN json_type(`o`.`context`, '$.rollbackAt') IN ('integer', 'real')
    THEN json_type(`n`.`context`, '$.rollbackAt') IS NOT 'integer'
      OR json_extract(`n`.`context`, '$.rollbackAt') IS NOT CAST(ROUND(json_extract(`o`.`context`, '$.rollbackAt') * 1000) AS integer)
    ELSE json_extract(`n`.`context`, '$.rollbackAt') IS NOT json_extract(`o`.`context`, '$.rollbackAt') END
  OR CASE WHEN json_type(`o`.`context`, '$.resumedAt') IN ('integer', 'real')
    THEN json_type(`n`.`context`, '$.resumedAt') IS NOT 'integer'
      OR json_extract(`n`.`context`, '$.resumedAt') IS NOT CAST(ROUND(json_extract(`o`.`context`, '$.resumedAt') * 1000) AS integer)
    ELSE json_extract(`n`.`context`, '$.resumedAt') IS NOT json_extract(`o`.`context`, '$.resumedAt') END
  OR json_remove(`n`.`context`, '$.releasedAt', '$.endsAt', '$.rollbackAt', '$.resumedAt')
    IS NOT json_remove(`o`.`context`, '$.releasedAt', '$.endsAt', '$.rollbackAt', '$.resumedAt')
  OR CASE WHEN json_type(`o`.`pr`, '$.openedAt') IN ('integer', 'real')
    THEN json_type(`n`.`pr`, '$.openedAt') IS NOT 'integer'
      OR json_extract(`n`.`pr`, '$.openedAt') IS NOT CAST(ROUND(json_extract(`o`.`pr`, '$.openedAt') * 1000) AS integer)
    ELSE json_extract(`n`.`pr`, '$.openedAt') IS NOT json_extract(`o`.`pr`, '$.openedAt') END
  OR CASE WHEN json_type(`o`.`pr`, '$.mergedAt') IN ('integer', 'real')
    THEN json_type(`n`.`pr`, '$.mergedAt') IS NOT 'integer'
      OR json_extract(`n`.`pr`, '$.mergedAt') IS NOT CAST(ROUND(json_extract(`o`.`pr`, '$.mergedAt') * 1000) AS integer)
    ELSE json_extract(`n`.`pr`, '$.mergedAt') IS NOT json_extract(`o`.`pr`, '$.mergedAt') END
  OR json_remove(`n`.`pr`, '$.openedAt', '$.mergedAt') IS NOT json_remove(`o`.`pr`, '$.openedAt', '$.mergedAt');--> statement-breakpoint
INSERT INTO `_watch_json_ms_read_back`
SELECT count(*) = 0 FROM `_watch_json_ms_watches` AS `o` JOIN `watches` AS `n` USING (`id`)
WHERE json_type(`o`.`log`) = 'array'
  AND (
    json_array_length(`n`.`log`) IS NOT json_array_length(`o`.`log`)
    OR EXISTS (
      SELECT 1 FROM json_each(`o`.`log`) AS `x` JOIN json_each(`n`.`log`) AS `y` ON `x`.`key` = `y`.`key`
      WHERE CASE WHEN json_type(`x`.`value`, '$.at') IN ('integer', 'real')
          THEN json_type(`y`.`value`, '$.at') IS NOT 'integer'
            OR json_extract(`y`.`value`, '$.at') IS NOT CAST(ROUND(json_extract(`x`.`value`, '$.at') * 1000) AS integer)
          ELSE json_extract(`y`.`value`, '$.at') IS NOT json_extract(`x`.`value`, '$.at') END
        OR json_remove(`y`.`value`, '$.at') IS NOT json_remove(`x`.`value`, '$.at')
    )
  );--> statement-breakpoint
INSERT INTO `_watch_json_ms_read_back`
SELECT count(*) = 0 FROM `_watch_json_ms_claims` AS `o` JOIN `watch_claims` AS `n` USING (`id`)
WHERE CASE WHEN json_type(`o`.`context`, '$.checkedAt') IN ('integer', 'real')
    THEN json_type(`n`.`context`, '$.checkedAt') IS NOT 'integer'
      OR json_extract(`n`.`context`, '$.checkedAt') IS NOT CAST(ROUND(json_extract(`o`.`context`, '$.checkedAt') * 1000) AS integer)
    ELSE json_extract(`n`.`context`, '$.checkedAt') IS NOT json_extract(`o`.`context`, '$.checkedAt') END
  OR json_remove(`n`.`context`, '$.checkedAt') IS NOT json_remove(`o`.`context`, '$.checkedAt');--> statement-breakpoint
INSERT INTO `_watch_json_ms_read_back`
SELECT count(*) = 0 FROM `_watch_json_ms_hits` AS `o` JOIN `watch_hits` AS `n` USING (`id`)
WHERE CASE WHEN json_type(`o`.`fix_context`, '$.releasedAt') IN ('integer', 'real')
    THEN json_type(`n`.`fix_context`, '$.releasedAt') IS NOT 'integer'
      OR json_extract(`n`.`fix_context`, '$.releasedAt') IS NOT CAST(ROUND(json_extract(`o`.`fix_context`, '$.releasedAt') * 1000) AS integer)
    ELSE json_extract(`n`.`fix_context`, '$.releasedAt') IS NOT json_extract(`o`.`fix_context`, '$.releasedAt') END
  OR json_remove(`n`.`fix_context`, '$.releasedAt') IS NOT json_remove(`o`.`fix_context`, '$.releasedAt');--> statement-breakpoint
INSERT INTO `_watch_json_ms_read_back`
SELECT count(*) = 0 FROM `_watch_json_ms_signins` AS `o` JOIN `watch_signins` AS `n` USING (`server`)
WHERE CASE WHEN json_type(`o`.`context`, '$.expiresAt') IN ('integer', 'real')
    THEN json_type(`n`.`context`, '$.expiresAt') IS NOT 'integer'
      OR json_extract(`n`.`context`, '$.expiresAt') IS NOT CAST(ROUND(json_extract(`o`.`context`, '$.expiresAt') * 1000) AS integer)
    ELSE json_extract(`n`.`context`, '$.expiresAt') IS NOT json_extract(`o`.`context`, '$.expiresAt') END
  OR json_remove(`n`.`context`, '$.expiresAt') IS NOT json_remove(`o`.`context`, '$.expiresAt');--> statement-breakpoint
DROP TABLE `_watch_json_ms_read_back`;--> statement-breakpoint
DROP TABLE `_watch_json_ms_watches`;--> statement-breakpoint
DROP TABLE `_watch_json_ms_claims`;--> statement-breakpoint
DROP TABLE `_watch_json_ms_hits`;--> statement-breakpoint
DROP TABLE `_watch_json_ms_signins`;
