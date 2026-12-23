-- how a watch notice reads at a glance: the chat app's emoji and colour for it
ALTER TABLE `watch_notices` ADD `tone` text DEFAULT 'watch' NOT NULL;
