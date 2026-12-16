// What the checks compare against: the lock's age, the kernel's task flags, the host's services.
export const LOCK_HOURS = 6;
export const PF_EXITING = 0x4;
export const DUMPING = ['do_coredump', 'coredump_wait', 'wait_task_inactive'];
export const WINDOWS_TAILSCALE = '/mnt/c/Program Files/Tailscale/tailscale.exe';
export const WINDOWS_NETBIRD = '/mnt/c/Program Files/NetBird/netbird.exe';
export const SYSBOX_DROPIN = '/etc/systemd/system/sysbox-mgr.service.d/agentlab.conf'; // 20-sysbox.sh removes it
export const FREE_SPACE = 'free space (sudo agentctl storage clean) or raise [storage] budget';
// The host's services; the janitor, backups and updates are schedules of the host queue now, not timers.
export const UNITS = [
  'agentlab-disks.service',
  'agentlab-throttle.service',
  'agentlab-watch.service',
  'agentlab-queue.service',
  'agentlab-firewall.service',
];
