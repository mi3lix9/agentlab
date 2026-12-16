-- runs at once was 1 by default and nobody tuned it: a board still at 1 takes the new default of 3, any other value stays
UPDATE `boards` SET `pipeline` = json_set(`pipeline`, '$.wip', 3) WHERE json_extract(`pipeline`, '$.wip') = 1;
