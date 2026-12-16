// drizzle-kit's settings: `bun run db:generate:docket` writes a migration into drizzle/docket for each change of the
// tables below, which are docket.db's (each feature's own schema).
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'sqlite',
  schema: [
    './src/features/people/docket.schema.ts',
    './src/features/boards/schema.ts',
    './src/features/issues/schema.ts',
    './src/features/comments/schema.ts',
    './src/features/runs/view.schema.ts',
    './src/features/mentions/view.schema.ts',
    './src/features/inbox/docket.schema.ts',
    './src/features/companions/view.schema.ts',
    './src/core/changes.schema.ts',
  ],
  out: './drizzle/docket',
});
