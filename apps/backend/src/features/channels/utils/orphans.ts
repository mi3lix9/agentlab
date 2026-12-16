// What channels v2's migration leaves behind, listed before it runs: rows of a channel that is gone (old services never
// deleted them), and threads and policies of a companion no longer attached. Only an old channels.db (it still has its
// `owners` table) has any; the log says each, then the migration does not copy them. The queries and what each says.
export const OLD_TABLES = ['threads', 'contacts', 'store', 'owners', 'policies', 'links', 'buttons'] as const;
// the tables whose rows are also kept by the companion they belong to
export const ATTACHED_TABLES = ['threads', 'policies'] as const;

export const HAS_TABLE = "select 1 from sqlite_master where type = 'table' and name = ?";

// the rows of a table that name a channel which is gone, counted per channel
export const removedChannelRows = (table: string): string =>
  `select channel, count(*) as n from ${table} where channel not in (select id from channels) group by channel`;

// the rows of a table of a channel that is there but no longer has the companion attached, counted per companion
export const detachedRows = (table: string): string =>
  `select t.channel, t.companion, count(*) as n from ${table} t
         where t.channel in (select id from channels) and not exists (
           select 1 from channels c, json_each(c.config, '$.attach') a
           where c.id = t.channel and json_extract(a.value, '$.companion') = t.companion)
         group by t.channel, t.companion`;

export const removedChannelLine = (table: string, rows: number, channel: string): string =>
  `${table}: ${rows} row(s) of the removed channel ${channel}`;

export const detachedLine = (table: string, rows: number, companion: string, channel: string): string =>
  `${table}: ${rows} row(s) of ${companion}, no longer attached to ${channel}`;
