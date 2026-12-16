// The iOS Simulator's host side: `agentctl ios install` (install.service.ts) and the per-agent runtime clone apply makes.
import { IosInstallService } from './install.service.ts';

// The iOS services; need the core.
export const IosLayer = IosInstallService.layer;

export { cloneRuntime } from './utils/clone.ts';
export { IosInstallService, type InstallOptions, type IosInstall } from './install.service.ts';
export * as ios from './utils/ios.ts';
