// Which commands need root, and how they get it through sudo.
import { PrivilegesService } from './service.ts';

// The privileges service; needs the core.
export const PrivilegesLayer = PrivilegesService.layer;

export { PrivilegesService, type Exec, type Privileges } from './service.ts';
export { needsSudo, quote, sudoCommand } from './utils/sudo.ts';
