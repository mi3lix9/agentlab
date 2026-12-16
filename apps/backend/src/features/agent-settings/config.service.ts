// Per-start configuration the entrypoint delegates (the agent-config command), written to the agent's files:
//   agent-config codex <config.toml> <command>   register the browser tool in Codex's config, replacing older forms
//   agent-config notes <agent id>                environment notes for the agents (CLAUDE.md / AGENTS.md are theirs)
//   agent-config rtk                             rtk's config (Pro hint and telemetry off); drops the old Codex hook
//   agent-config skills                          install our skills for Claude Code and Codex (only our own folders)
// The rules for what the files say are utils/agent-notes.ts.
import { ModelsView } from '@agentlab/core/models';
import { writeErr } from '@agentlab/platform/io/stdio';
import { errorText } from '@agentlab/core/text-rules';
import { Context, Effect, Layer } from 'effect';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { AgentConfigInvalid } from './errors.ts';
import {
  ALREADY_TOLD,
  BLOCK_BEGIN,
  BLOCK_END,
  codexWithBrowser,
  codexWithoutRtkHook,
  INSTRUCTIONS,
  MANAGED,
  modelNotes,
  MODEL_TIERS,
  refreshBlock,
  rtkConfig,
  sections,
  skillRoots,
  SKILLS,
  USAGE,
  type NotesOptions,
} from './utils/agent-notes.ts';
import { readSettings, SETTINGS } from './utils/settings.ts';

type Env = Record<string, string | undefined>;

const invalid = (error: unknown): AgentConfigInvalid => new AgentConfigInvalid({ why: errorText(error) });

export class AgentSettingsConfigService extends Context.Service<
  AgentSettingsConfigService,
  {
    // Codex's config with the browser tool; an unparsable result is never written
    readonly writeCodex: (path: string, command: string) => Effect.Effect<void, AgentConfigInvalid>;
    // rtk's config, and the old Codex hook gone; a hooks file that is not JSON is left as it is
    readonly writeRtk: (home: string) => Effect.Effect<void, AgentConfigInvalid>;
    // environment.md, and our block in CLAUDE.md (an @import) and AGENTS.md (the text), refreshed or appended once
    readonly writeNotes: (agent: string, home: string, opts?: NotesOptions) => Effect.Effect<void, AgentConfigInvalid>;
    // each skill copied into every root, replacing only our own folders -> the paths it skipped
    readonly installSkills: (src: string, home: string, env?: Env) => Effect.Effect<string[]>;
    // whether token efficiency mode is on (rtk compresses shell output): unless the owner turned it off
    readonly tokenEfficiency: (home: string) => Effect.Effect<boolean>;
    // the command line of agent-config -> its exit code; `companions`: the live companion bots' names, for the notes
    readonly run: (argv: readonly string[], companions: () => string[]) => Effect.Effect<number>;
  }
>()('agentlab/agent-settings/AgentSettingsConfigService', {
  make: Effect.sync(() => {
    const read = (path: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : '');
    // the file with its line endings kept; null when missing or not UTF-8
    const raw = (path: string): string | null => {
      try {
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path)); // a BOM is kept
      } catch {
        return null;
      }
    };
    const setting = (home: string, key: string): unknown => readSettings(join(home, SETTINGS))[key];
    // the models Accounts last resolved and the owner's settings for them; undefined until it wrote them
    const modelView = (home: string): ModelsView | undefined => {
      try {
        const parsed = ModelsView.safeParse(JSON.parse(read(join(home, MODEL_TIERS))));
        return parsed.success ? parsed.data : undefined;
      } catch {
        return undefined;
      }
    };
    const launcherAvailable = (command: string): boolean => {
      try {
        return Bun.spawnSync([command, 'available'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;
      } catch {
        return false; // no launcher at all
      }
    };
    const androidAvailable = () => launcherAvailable('android-emulator');
    const iosAvailable = () => launcherAvailable('ios-simulator');
    const writeCodex = (path: string, command: string) =>
      Effect.try({
        try: () => {
          const updated = codexWithBrowser(read(path), command);
          Bun.TOML.parse(updated);
          writeFileSync(path, updated); // in place, like Codex itself: the file keeps its mode and any link
        },
        catch: invalid,
      });
    const writeRtk = (home: string) =>
      Effect.try({
        try: () => {
          const hooks = join(home, '.codex', 'hooks.json');
          const config = join(home, '.config', 'rtk', 'config.toml');
          const unhooked = codexWithoutRtkHook(read(hooks));
          const configured = rtkConfig(read(config));
          Bun.TOML.parse(configured);
          for (const [path, body] of [
            [hooks, unhooked],
            [config, configured],
          ] as const) {
            if (body === read(path)) continue;
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, body);
          }
        },
        catch: invalid,
      });
    const tokenEfficiency = (home: string) => Effect.sync(() => setting(home, 'token_efficiency') !== false);
    const writeNotes = (agent: string, home: string, opts: NotesOptions = {}) =>
      Effect.try({
        try: () => {
          const companions = opts.companions ?? [];
          const efficient = setting(home, 'token_efficiency') !== false;
          let text = read(opts.instructions ?? INSTRUCTIONS)
            .replaceAll('{{AGENT_ID}}', agent)
            .replaceAll('{{COMPANIONS}}', companions.join(', '))
            .replaceAll('{{MODELS}}', modelNotes(modelView(home)));
          text = sections(text, {
            'token-efficiency': efficient,
            'no-token-efficiency': !efficient,
            android: opts.android ?? false,
            gpu: opts.gpu ?? false,
            'no-gpu': !(opts.gpu ?? false),
            ios: opts.ios ?? false,
            companions: companions.length > 0,
            'code-mode': setting(home, 'code_mode') === true, // the Sign-ins page
            'code-index': setting(home, 'code_index') !== false, // on unless the owner turned it off
          });
          const own = read(join(home, '.config', 'agent', 'notes.md')).trim(); // the owner's: their tools, their rules
          if (own) text += `\n\n## From your owner\n\n${own}`;
          const notes = join(home, '.config', 'agent', 'environment.md');
          mkdirSync(dirname(notes), { recursive: true });
          writeFileSync(notes, `${text}\n`);
          for (const [path, body] of [
            [join(home, '.claude', 'CLAUDE.md'), `@${notes}`],
            [join(home, '.codex', 'AGENTS.md'), text],
          ] as const) {
            mkdirSync(dirname(path), { recursive: true });
            const current = raw(path);
            if (current === null && existsSync(path)) continue; // not UTF-8: not ours to touch
            const refreshed = refreshBlock(current ?? '', body);
            if (refreshed !== null) {
              if (refreshed !== current) writeFileSync(path, refreshed);
              continue;
            }
            if (current && (current.includes(notes) || ALREADY_TOLD.some((marker) => current.includes(marker))))
              continue;
            writeFileSync(path, `${current?.trim() ? '\n\n' : ''}${BLOCK_BEGIN}\n${body}\n${BLOCK_END}\n`, {
              flag: 'a',
            });
          }
        },
        catch: invalid,
      });
    const installSkills = (src: string, home: string, env: Env = process.env) =>
      Effect.sync(() => {
        const skipped: string[] = [];
        const skills = existsSync(src) && statSync(src).isDirectory() ? readdirSync(src).toSorted() : [];
        for (const name of skills) {
          for (const root of skillRoots(home, env)) {
            const dest = join(root, name);
            if (existsSync(dest) && !existsSync(join(dest, MANAGED))) {
              skipped.push(dest);
              continue;
            }
            rmSync(dest, { recursive: true, force: true });
            cpSync(join(src, name), dest, { recursive: true });
            writeFileSync(join(dest, MANAGED), 'Installed by agentlab on every start; edits here are overwritten.\n');
          }
        }
        return skipped;
      });
    const stderr = (text: string) =>
      Effect.sync(() => {
        writeErr(text);
      });
    const run = (argv: readonly string[], companions: () => string[]) =>
      Effect.gen(function* running() {
        const [command, ...rest] = argv;
        if (command === 'codex' && rest.length === 2) {
          yield* writeCodex(rest[0] ?? '', rest[1] ?? '').pipe(Effect.orDie);
          return 0;
        }
        if (command === 'notes' && rest.length === 1) {
          yield* writeNotes(rest[0] ?? '', homedir(), {
            android: androidAvailable(),
            gpu: Boolean(process.env['AGENTLAB_GPU']), // agentctl sets it for an agent with gpu = true
            ios: iosAvailable(),
            companions: companions(),
          }).pipe(Effect.orDie);
          return 0;
        }
        if (command === 'rtk' && rest.length === 0) {
          yield* writeRtk(homedir()).pipe(
            Effect.catchTag('AgentConfigInvalid', (error) => stderr(`rtk setup left as it was: ${error.why}\n`)),
          );
          return 0;
        }
        if (command === 'skills' && rest.length === 0) {
          for (const path of yield* installSkills(SKILLS, homedir()))
            yield* stderr(`skill not installed: ${path} exists and is not ours\n`);
          return 0;
        }
        yield* stderr(USAGE);
        return 2;
      });
    return { writeCodex, writeRtk, writeNotes, installSkills, tokenEfficiency, run };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
