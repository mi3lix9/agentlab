// drizzle-kit generate: channels.db's migrations from its tables (the channels feature's schema.ts) into drizzle/channels.
export default {
  dialect: 'sqlite',
  schema: ['./src/features/channels/schema.ts'],
  out: './drizzle/channels',
};
