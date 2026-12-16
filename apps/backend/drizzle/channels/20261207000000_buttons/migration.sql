-- the watch buttons the service posted, as the second migration made them
CREATE TABLE IF NOT EXISTS buttons (channel TEXT NOT NULL, conversation TEXT NOT NULL, ts TEXT NOT NULL,
  hash TEXT NOT NULL, at FLOAT NOT NULL, PRIMARY KEY (channel, conversation, ts, hash));
