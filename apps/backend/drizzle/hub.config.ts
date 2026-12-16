// drizzle-kit generate: hub.db's migrations, from the tables of the features that keep their rows there, into drizzle/hub.
export default {
  dialect: 'sqlite',
  schema: [
    './src/features/display/schema.ts',
    './src/features/inbox/schema.ts',
    './src/features/people/schema.ts',
    './src/features/push/schema.ts',
  ],
  out: './drizzle/hub',
};
