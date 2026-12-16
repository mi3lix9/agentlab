-- channels.db as the service first made it (kept as it was: channels_v2 reads these tables and sets them aside)
CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, config JSON NOT NULL, snapshot JSON, updated FLOAT NOT NULL);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS threads (channel TEXT NOT NULL, conversation TEXT NOT NULL, thread TEXT NOT NULL,
  companion TEXT NOT NULL, at FLOAT NOT NULL, PRIMARY KEY (channel, conversation, thread));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS contacts (channel TEXT NOT NULL, conversation TEXT NOT NULL, at FLOAT NOT NULL,
  PRIMARY KEY (channel, conversation));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS store (channel TEXT NOT NULL, key TEXT NOT NULL, value JSON NOT NULL,
  PRIMARY KEY (channel, key));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS owners (channel TEXT PRIMARY KEY, owner TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS policies (channel TEXT NOT NULL, companion TEXT NOT NULL, policy JSON NOT NULL,
  at FLOAT NOT NULL, PRIMARY KEY (channel, companion));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS links (channel TEXT PRIMARY KEY, link JSON NOT NULL, at FLOAT NOT NULL);
