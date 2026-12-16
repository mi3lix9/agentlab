// Each agent's own chats' tools and its companions, as the agent last sent them (docket.db).
import { Tool } from '@agentlab/core/docket-model';
import { WorkspaceRepo } from '@agentlab/core/docket-repo';
import { jsonColumn } from '@agentlab/platform/utils/json-column';
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';

export const agents = sqliteTable('agents', {
  id: text().primaryKey(),
  own: jsonColumn('own', z.array(Tool)).notNull(),
  repos: jsonColumn('repos', z.array(WorkspaceRepo)).notNull().default([]), // its workspace's repositories
  linked: integer('linked_ms').notNull().default(0), // when it last sent them
});

export const companions = sqliteTable(
  'companions',
  {
    agent: text()
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    handle: text().notNull(),
    name: text().notNull(),
    tools: jsonColumn('tools', z.array(Tool)).notNull(),
    bot: text().notNull().default(''),
  },
  (t) => [primaryKey({ columns: [t.agent, t.handle] }), index('companions_handle').on(t.handle)],
);
