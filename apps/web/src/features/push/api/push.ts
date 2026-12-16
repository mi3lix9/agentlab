import { get, post } from '@/shared/api/client';

/** This browser can take web push (an iPhone only once the hub is opened from the Home Screen). */
export const canPush = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

/** An iPhone or iPad, where a Safari tab never gets web push. */
export const onIos = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1);

/** Opened as the installed app (from the Home Screen or the dock), not in a browser tab. */
export const installed = () =>
  matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;

/** The service worker: the offline page and the notifications (never cached data). */
export function registerWorker() {
  if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js').catch(() => undefined);
}

const bytes = (b64: string) =>
  Uint8Array.from(atob(b64.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.codePointAt(0) ?? 0);

/** Whether this browser is subscribed now. */
export async function pushing(): Promise<boolean> {
  const reg = await navigator.serviceWorker.getRegistration();
  return !!(await reg?.pushManager.getSubscription());
}

/** Asks the browser, then hands the hub this device's subscription (yours alone); resolves to the hub's word. */
export async function startPush(): Promise<string> {
  if ((await Notification.requestPermission()) !== 'granted')
    throw new Error('Notifications are blocked for this site: allow them in the browser’s settings.');
  const reg = await navigator.serviceWorker.ready;
  const { key } = await get<{ key: string }>('/api/push');
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(key) });
  return post('/api/push/subscribe', { subscription: sub.toJSON() });
}

export async function stopPush(): Promise<string> {
  const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
  if (!sub) return 'Notifications are off for this device.';
  const said = await post('/api/push/unsubscribe', { endpoint: sub.endpoint });
  await sub.unsubscribe();
  return said;
}
