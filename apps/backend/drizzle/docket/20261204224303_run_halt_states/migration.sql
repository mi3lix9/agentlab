-- a run's chats halting before requesting and confirming: a stop that still has to be sent and confirmed
UPDATE `runs` SET `halt` = json_set(`halt`, '$.state', 'requesting') WHERE json_extract(`halt`, '$.state') = 'halting';
