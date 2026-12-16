// Whose Linear's people are on a board.
import type { BoardRow, LinearPerson } from '@/features/boards/index.ts';
import type { Author } from './types.ts';

// Whose the key is on the board: who pasted it, else the board's owner.
export const keyOwner = (board: BoardRow): string => board.linear.by ?? board.owner;

// Whether someone of Linear's is the key's own user.
export const isKeyUser = (me: LinearPerson, id: string, email: string): boolean =>
  id === me.id || (email !== '' && email === me.email);

// Someone in Linear as Docket knows them: the person Docket found for them, else Linear's own person.
export const authorOf = (someone: string | undefined, name: string, email: string): Author =>
  someone ? { kind: 'person', email: someone } : { kind: 'linear', id: email || name, name };
