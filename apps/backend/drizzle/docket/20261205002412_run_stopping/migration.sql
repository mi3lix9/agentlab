-- a run saved stopped before stopping, its chats not seen settled yet (or stuck): stopping until they are
UPDATE `runs` SET `stage` = 'stopping' WHERE `stage` = 'stopped' AND json_extract(`halt`, '$.state') IN ('requesting', 'confirming', 'stuck');
