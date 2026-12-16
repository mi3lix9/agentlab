// A TEXT column that holds JSON of a shape its Zod schema says: a write that does not match throws (nothing wrong is
// stored), and a read is parsed by it, so the code gets the schema's type and a row that doesn't match shows at once.
import { customType } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';

export function jsonColumn<S extends z.ZodType>(name: string, schema: S) {
  return customType<{ data: z.output<S>; driverData: string }>({
    dataType: () => 'text',
    toDriver: (value) => JSON.stringify(schema.parse(value)),
    fromDriver: (text) => schema.parse(JSON.parse(text)),
  })(name);
}

// A JSON document of no fixed shape (each key's reader knows its own): any value JSON can hold, so not undefined.
export const jsonValue = z.custom<unknown>((value) => value !== undefined, 'not a JSON value');
