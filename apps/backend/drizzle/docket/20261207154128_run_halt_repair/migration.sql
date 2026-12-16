-- a halt saved with its agent's clock in epoch seconds (the report's `at`) reads as epoch ms: x1000
UPDATE `runs` SET `halt` = json_set(`halt`, '$.at', CAST(ROUND(json_extract(`halt`, '$.at') * 1000) AS INTEGER)) WHERE json_extract(`halt`, '$.at') < 100000000000;
--> statement-breakpoint
-- a stopped run's chats were seen settled (Docket accepts stopped only with a halted report), but a stop here that raced the report left them requesting
UPDATE `runs` SET `halt` = json_set(`halt`, '$.state', 'halted') WHERE `stage` = 'stopped' AND json_extract(`halt`, '$.state') IN ('requesting', 'confirming', 'stuck');
