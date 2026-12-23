import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import Fastify from 'fastify';
import { accounts } from '@agentlab/core/accounts';
import { DEFAULT_SETTINGS, ModelSettings, ModelsView, type Resolved } from '@agentlab/core/models';
import { useContracts } from '@agentlab/platform/rpc/fastify';
import { T3, type T3Client } from '@agentlab/t3';
import { Runner } from '#backend/src/core/runner.ts';
import { ModelsController, ModelsLayer, ModelsService, readSettings } from '#backend/src/features/models/index.ts';
import { CLAUDE, CODEX, tiersOf } from '#tests/support/t3-models.ts';

const dirs: string[] = [];
const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

// The feature over T3's tiers as `now.tiers` says; refreshed counts the agent's notes rewrites.
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'models-'));
  dirs.push(dir);
  const files = {
    models: join(dir, 'model-settings.json'),
    agent: join(dir, 'settings.json'),
    notes: join(dir, 'model-tiers.json'),
  };
  const now: { tiers: Resolved | undefined } = { tiers: tiersOf(CLAUDE) };
  const refreshed = { count: 0 };
  const t3 = { tiers: Effect.sync(() => now.tiers) } as unknown as T3Client;
  const layer = ModelsLayer(files, () => {
    refreshed.count += 1;
    return Promise.resolve();
  }).pipe(Layer.provide(Layer.mergeAll(Layer.succeed(T3, t3), Runner.layer(Effect))));
  const run = <A>(effect: Effect.Effect<A, never, ModelsService | ModelsController>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer)));
  return { files, now, refreshed, run, layer };
}

const written = (path: string) => ModelsView.parse(JSON.parse(readFileSync(path, 'utf8')));

describe("an agent's model tiers and the owner's settings", () => {
  test('Token efficiency mode is on for an agent that has saved nothing, and the view says what each tier runs', async () => {
    const { run } = setup();
    const view = await run(ModelsService.use((s) => s.view));
    expect(view.settings).toEqual(DEFAULT_SETTINGS);
    expect(view.settings.enabled).toBe(true);
    expect(view.tiers?.tiers.standard.model).toBe('claude-sonnet-5-5');
  });

  test('T3 reporting no model is a view with no tiers, not an error', async () => {
    const { run, now } = setup();
    now.tiers = undefined;
    expect((await run(ModelsService.use((s) => s.view))).tiers).toBeNull();
  });

  test('saving settings keeps them, rewrites the notes file and refreshes the instructions once', async () => {
    const { run, files, refreshed } = setup();
    const settings: ModelSettings = {
      ...DEFAULT_SETTINGS,
      uses: { ...DEFAULT_SETTINGS.uses, helpers: 'quick' },
      pins: { claudeAgent: { deep: { model: 'claude-opus-5-5', effort: 'high' } } },
    };
    const view = await run(ModelsService.use((s) => s.save(settings)));
    expect(view.settings).toEqual(settings);
    expect(readSettings(files)).toEqual(settings);
    expect(written(files.notes).settings.uses.helpers).toBe('quick');
    expect(refreshed.count).toBe(1);
    // the same settings again change nothing
    await run(ModelsService.use((s) => s.save(settings)));
    expect(refreshed.count).toBe(1);
  });

  test("a file saved while 'ladder' was the default reads as the new default, and a ladder chosen since sticks", async () => {
    const { run, files } = setup();
    const old = { enabled: true, uses: { helpers: 'standard', reviews: 'ladder' }, pins: {} };
    writeFileSync(files.models, JSON.stringify(old));
    expect(readSettings(files).uses.reviews).toBe('orchestrator');
    writeFileSync(files.models, JSON.stringify({ ...old, uses: { ...old.uses, reviews: 'deep' } }));
    expect(readSettings(files).uses.reviews).toBe('deep');
    // the owner picks the ladder in the hub (settings as the hub read them, so versioned): it stays
    const saved = await run(
      ModelsService.use((s) =>
        s.save({ ...readSettings(files), uses: { ...DEFAULT_SETTINGS.uses, reviews: 'ladder' } }),
      ),
    );
    expect(saved.settings.uses.reviews).toBe('ladder');
    expect(readSettings(files).uses.reviews).toBe('ladder');
    expect(ModelSettings.parse(JSON.parse(readFileSync(files.models, 'utf8'))).version).toBe(2);
    // a save from a client that never heard of the version is versioned too
    const { version: _, ...unversioned } = DEFAULT_SETTINGS;
    await run(ModelsService.use((s) => s.save({ ...unversioned, uses: { ...unversioned.uses, reviews: 'ladder' } })));
    expect(readSettings(files).uses.reviews).toBe('ladder');
  });

  test('following refreshes the instructions when T3 reports other models, and only then', async () => {
    const { run, now, refreshed, files } = setup();
    const follow = () => run(ModelsService.use((s) => s.follow));
    await follow(); // nothing written yet: the first view is written
    expect(refreshed.count).toBe(1);
    await follow();
    expect(refreshed.count).toBe(1);
    now.tiers = tiersOf(CODEX); // the default provider's models changed
    await follow();
    expect(refreshed.count).toBe(2);
    expect(written(files.notes).tiers?.driver).toBe('codex');
    now.tiers = undefined;
    await follow();
    expect(refreshed.count).toBe(3);
    expect(written(files.notes).tiers).toBeNull();
  });

  test("the hub's routes read and save the settings", async () => {
    const { layer, files } = setup();
    const app = Fastify();
    useContracts(app);
    const controller = await Effect.runPromise(
      ModelsController.use((c) => Effect.succeed(c)).pipe(Effect.provide(layer)),
    );
    controller.routes(app);
    await app.ready();
    stops.push(() => void app.close());
    const got = await app.inject({ method: accounts.models.method, url: accounts.models.path });
    expect(ModelsView.parse(got.json()).settings.enabled).toBe(true);
    const off = { ...DEFAULT_SETTINGS, enabled: false };
    const saved = await app.inject({ method: accounts.saveModels.method, url: accounts.saveModels.path, payload: off });
    expect(ModelsView.parse(saved.json()).settings.enabled).toBe(false);
    expect(readSettings(files).enabled).toBe(false);
    // the switch is the agent's token_efficiency setting, which the rtk hook reads too; its other settings stay
    expect(JSON.parse(readFileSync(files.agent, 'utf8'))).toEqual({ token_efficiency: false });
    expect(
      (await app.inject({ method: 'POST', url: accounts.saveModels.path, payload: { enabled: 'yes' } })).statusCode,
    ).toBe(400);
  });
});
