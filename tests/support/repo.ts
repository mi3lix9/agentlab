// The checkout's root, for the tests that read a file of the repo by its path (the image's scripts, the fixtures).
import { join } from 'node:path';

export const REPO = join(import.meta.dir, '..', '..');
