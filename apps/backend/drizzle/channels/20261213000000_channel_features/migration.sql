-- the owner's feature values live on each attachment (they were each companion's pushed policy, a copy of its config.db's
-- channel_features): the values that differ from a feature's default are carried over from the policies, which then
-- lose the column. What config.db still holds is handed over by the hub, which adds only what is not here yet.
CREATE TABLE `attachment_features` (
	`channel_id` text NOT NULL,
	`companion_id` text NOT NULL,
	`feature` text NOT NULL,
	`value` text NOT NULL,
	`setting_by` text DEFAULT '' NOT NULL,
	`updated_ms` integer NOT NULL,
	CONSTRAINT `attachment_features_pk` PRIMARY KEY(`channel_id`, `companion_id`, `feature`),
	CONSTRAINT `attachment_features_attachment` FOREIGN KEY (`channel_id`,`companion_id`) REFERENCES `attachments`(`channel_id`,`companion_id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `attachment_features` (`channel_id`, `companion_id`, `feature`, `value`, `setting_by`, `updated_ms`)
SELECT p.`channel_id`, p.`companion_id`, j.`key`, p.`features` -> j.`key`, '', p.`updated_ms`
FROM `policies` p
JOIN `attachments` a ON a.`channel_id` = p.`channel_id` AND a.`companion_id` = p.`companion_id`
JOIN json_each(p.`features`) j
WHERE json_valid(p.`features`) AND j.`type` != 'null'
  AND j.`key` IN ('errands', 'topics', 'group_topics', 'native', 'group_direct', 'team_groups', 'group_access', 'guest_files_chat', 'auto_settle', 'route_by_name', 'trigger')
  AND (p.`features` -> j.`key`) IS NOT CASE j.`key`
    WHEN 'errands' THEN 'true'
    WHEN 'topics' THEN 'true'
    WHEN 'team_groups' THEN '""'
    WHEN 'guest_files_chat' THEN '""'
    WHEN 'trigger' THEN '"/' || p.`companion_id` || '"'
    ELSE 'false'
  END;
--> statement-breakpoint
ALTER TABLE `policies` DROP COLUMN `features`;
