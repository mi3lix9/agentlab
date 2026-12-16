// Who a request is for and what it may be shown: the viewer's scope (@agentlab/platform/auth) and the display settings.
// Screens ask `shown`; only this feature decides what is shown.
import { agentIds, owners, person as personOf, type ClusterJson } from '@agentlab/platform/cluster';
import {
  LOCAL,
  owns,
  ownsCompanion,
  sees,
  seesAgent,
  seesCompanion,
  viewerOf,
  type Viewer,
} from '@agentlab/platform/auth';
import { agentKey, companionKey, visible, type Display } from './items.ts';

export interface Ctx {
  readonly cluster: ClusterJson;
  readonly viewer: Viewer;
  readonly host: string; // the request's host name, for published-port links ('' when none)
  readonly display: Display;
}

// In the viewer's scope.
export function inScope(ctx: Ctx, key: string): boolean {
  return sees(ctx.cluster, ctx.viewer, key);
}

// On the page (display settings) and in the viewer's scope: what a screen sends.
export function shown(ctx: Ctx, key: string): boolean {
  return visible(ctx.cluster, key, ctx.display) && inScope(ctx, key);
}

// The agents on the page and in the viewer's scope.
export function shownProfiles(ctx: Ctx): string[] {
  return agentIds(ctx.cluster).filter((p) => shown(ctx, agentKey(p)));
}

// A companion on the page and in the viewer's scope, by its name.
export function shownCompanion(ctx: Ctx, name: string): boolean {
  return visible(ctx.cluster, companionKey(name), ctx.display) && seesCompanion(ctx.cluster, ctx.viewer, name);
}

export function mine(ctx: Ctx, agentId: string): boolean {
  return owns(ctx.viewer, agentId);
}

export function mineCompanion(ctx: Ctx, name: string): boolean {
  return ownsCompanion(ctx.cluster, ctx.viewer, name);
}

// A channel of the viewer's own (a person's channels are theirs alone, even for an admin).
export function mineChannel(ctx: Ctx, id: string): boolean {
  const c = ctx.cluster.channels.find((x) => x.id === id);
  const email = person(ctx);
  return c !== undefined && email !== '' && personOf(email) === c.owner;
}

// A secret on the Secrets page: a companion's (companions/<name>/...) or a channel's (channels/<id>/...) is its
// owner's alone, even for an admin.
export function mineSecret(ctx: Ctx, name: string): boolean {
  if (name.startsWith('channels/')) return mineChannel(ctx, name.split('/')[1] ?? '');
  if (!name.startsWith('companions/')) return true;
  return mineCompanion(ctx, name.split('/')[1] ?? '');
}

export function seesTheAgent(ctx: Ctx, agentId: string): boolean {
  return seesAgent(ctx.viewer, agentId);
}

// Whose notification settings this request is about: the signed-in email; without a sign-in (auth.mode "none"), the
// cluster's one owner, or nobody.
export function person(ctx: Ctx): string {
  if (ctx.viewer.email.includes('@')) return ctx.viewer.email;
  const people = [...owners(ctx.cluster).keys()].filter(Boolean);
  return people.length === 1 ? (people[0] ?? '') : '';
}

// The same request as someone else (the push loop asks what waits on each person).
export function as(ctx: Ctx, email: string): Ctx {
  return { ...ctx, viewer: email ? viewerOf(ctx.cluster, email) : LOCAL };
}
