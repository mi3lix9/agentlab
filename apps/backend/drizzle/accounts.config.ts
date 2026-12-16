// drizzle-kit generate: runs.db's migrations from its tables (each feature's schema.ts) into drizzle/.
export default {
  dialect: 'sqlite',
  schema: ['./src/features/*/schema.ts'],
  out: './drizzle',
};
