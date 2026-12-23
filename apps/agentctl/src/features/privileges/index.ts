// Which commands need root, and how they get it through sudo.
import { Layer } from 'effect';
import { PrivilegesFoldersService } from './folders.service.ts';
import { PrivilegesService } from './service.ts';

// The privileges services; need the core.
export const PrivilegesLayer = Layer.mergeAll(PrivilegesService.layer, PrivilegesFoldersService.layer);

export { PrivilegesService, type Exec, type Privileges } from './service.ts';
export { PrivilegesFoldersService, type PrivilegesFolders } from './folders.service.ts';
export { limitedSudo, needsSudo, quote, SUDO_LIMITED, sudoCommand } from './utils/sudo.ts';
