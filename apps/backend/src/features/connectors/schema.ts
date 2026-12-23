// The connectors' tables in runs.db: each OAuth connector's sign-in as the keeper sees it (signin.machine.ts).
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { jsonColumn } from '@agentlab/platform/utils/json-column';
import { SIGNIN_STATES } from '@agentlab/core/watch';
import { SigninContext } from './signin.machine.ts';

export const connectorSignins = sqliteTable('connector_signins', {
  server: text('server').primaryKey(),
  state: text('state', { enum: SIGNIN_STATES }).notNull(),
  context: jsonColumn('context', SigninContext).notNull(),
  updated: integer('updated_ms').notNull(),
});
