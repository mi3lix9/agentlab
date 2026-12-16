// The issues' full-text index: an FTS5 table over each issue's title, description and live comments (trigram, so any
// part of a word of three letters or more is found), kept by triggers in the same transaction as the change. Its rows
// are the issues' rowids, which a migration's table rebuild may change: after one, it is filled again from scratch.
// What is said here is the index's SQL; the repository runs it.
import { sql, type SQL } from 'drizzle-orm';
import { issues } from '@/features/issues/schema.ts';

// The issues whose title, description or comments hold `words` (any case): through the index from three letters on,
// shorter ones by a scan of it.
export function searchMatch(words: string): SQL {
  if (Array.from(words).length >= 3) {
    const phrase = `"${words.replaceAll('"', '""')}"`;
    return sql`${issues}.rowid in (select rowid from issue_search where issue_search match ${phrase})`;
  }
  const like = `%${words.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return sql`${issues}.rowid in (select rowid from issue_search
    where title like ${like} escape '\\' or body like ${like} escape '\\' or comments like ${like} escape '\\')`;
}

export const COMMENTS_OF = (issue: string) =>
  `(select coalesce(group_concat(body, char(10)), '') from comments where issue = ${issue} and deleted = 0)`;
const ROW_OF = (issue: string) => `(select rowid from issues where id = ${issue})`;
const REFRESH = (issue: string) =>
  `update issue_search set comments = ${COMMENTS_OF(issue)} where rowid = ${ROW_OF(issue)};`;

export const SEARCH_TRIGGERS = [
  `create trigger if not exists search_issue_insert after insert on issues begin
    insert into issue_search (rowid, title, body, comments) values (new.rowid, new.title, new.body, ''); end`,
  `create trigger if not exists search_issue_update after update of title, body on issues begin
    update issue_search set title = new.title, body = new.body where rowid = new.rowid; end`,
  `create trigger if not exists search_issue_delete after delete on issues begin
    delete from issue_search where rowid = old.rowid; end`,
  `create trigger if not exists search_comment_insert after insert on comments begin ${REFRESH('new.issue')} end`,
  `create trigger if not exists search_comment_update after update of body, deleted, issue on comments begin
    ${REFRESH('new.issue')} ${REFRESH('old.issue')} end`,
  `create trigger if not exists search_comment_delete after delete on comments begin ${REFRESH('old.issue')} end`,
];
