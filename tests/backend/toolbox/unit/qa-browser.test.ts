// image/qa-browser (scripts take turns on the Chromes it keeps open) and image/chrome-gpu's limit on Chromes of their own.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const IMAGE = join(import.meta.dir, '..', '..', '..', '..', 'image');

describe('the shared test browser', () => {
  const lines = (p: { stdout: Uint8Array }) => new TextDecoder().decode(p.stdout).trim().split('\n');
  // a port no other run uses, and a curl that finds Chrome up
  const browser = (home: string) => {
    writeFileSync(join(home, 'curl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return {
      ...process.env,
      PATH: `${home}:${process.env['PATH'] ?? ''}`,
      HOME: home,
      QA_BROWSER_PORT: String(port),
      OWN_CHROME_SLOT: join(home, 'own'),
      QA_BROWSER_SLOT: join(home, 'slot'),
      QA_BROWSER_MAX: '1', // no slots beyond QA_BROWSER_SLOTS, however idle the machine is
    };
  };
  let home = '';
  let port = 0;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'qa-browser-'));
    port = 70_000 + Math.floor(Math.random() * 1e6) * 100; // no real port: curl is a stand-in, only the lock files carry it
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    for (const name of readdirSync('/tmp')) if (name.startsWith(`qa-browser-${port / 100}`)) rmSync(join('/tmp', name));
  });

  test('a run of checks inside a timeout is refused at once', () => {
    const file = join(home, 'checks.mjs');
    writeFileSync(file, '');
    const run = Bun.spawnSync(['timeout', '15', join(IMAGE, 'qa-browser'), 'check', file], { env: browser(home) });
    expect(run.exitCode).toBe(2);
    expect(run.stderr.toString()).toContain('Start it again without `timeout`');
  });

  test('it is started without what T3 finds the programs of an ended chat by', () => {
    expect(readFileSync(join(IMAGE, 'qa-browser'), 'utf8')).toContain(
      'env -u T3CODE_THREAD_ID -u T3CODE_CLAUDE_CLI setsid /opt/google/chrome/chrome',
    );
  });

  test('scripts take turns on its slots, each with the address of its slot’s own Chrome', () => {
    const script = `for i in 1 2 3; do ${join(IMAGE, 'qa-browser')} run sh -c 'echo "start $QA_BROWSER"; sleep 0.4; echo end' & done; wait`;
    const env = { ...browser(home), QA_BROWSER_SLOTS: '2' };
    const said = lines(Bun.spawnSync(['bash', '-c', script], { env, timeout: 20_000 }));
    const urls = [0, 1].map((n) => `start http://127.0.0.1:${port + n}`);
    expect(said).toHaveLength(6);
    expect(said.slice(0, 2).toSorted()).toEqual(urls);
    expect(said[2]).toBe('end'); // the third starts once one ended
    expect(urls).toContain(said.filter((l) => l !== 'end')[2] ?? '');
  });

  test('a slot’s Chrome stays open for the next script and does not keep the slot', () => {
    const env = { ...browser(home), QA_BROWSER_SLOTS: '2' };
    mkdirSync(join(home, 'logs'));
    // a Chrome that is up once it was started, and stays
    writeFileSync(join(home, 'curl'), `#!/bin/sh\ntest -e ${home}/up\n`, { mode: 0o755 });
    writeFileSync(join(home, 'chrome'), `#!/bin/sh\necho x >>${home}/up\nexec sleep 3\n`, { mode: 0o755 });
    const script = join(home, 'qa-browser');
    const text = readFileSync(join(IMAGE, 'qa-browser'), 'utf8');
    writeFileSync(script, text.replace('/opt/google/chrome/chrome', join(home, 'chrome')), { mode: 0o755 });
    const three = `for i in 1 2 3; do ${script} run sh -c 'echo $QA_BROWSER'; done`;
    const said = lines(Bun.spawnSync(['bash', '-c', three], { env, timeout: 7000 }));
    expect(said.slice(0, 3)).toEqual([1, 2, 3].map(() => `http://127.0.0.1:${port}`)); // the first slot is free each time
    expect(readFileSync(join(home, 'up'), 'utf8')).toBe('x\n');
  });

  test('a second Chrome on another port shares the same slots', () => {
    const env = { ...browser(home), QA_BROWSER_SLOTS: '2' };
    const run = (port: string) =>
      `QA_BROWSER_PORT=${env.QA_BROWSER_PORT}${port} ${join(IMAGE, 'qa-browser')} run sh -c 'echo start; sleep 0.6; echo end'`;
    const p = Bun.spawnSync(['bash', '-c', `${run('')} & ${run('-b')} & ${run('-c')} & wait`], {
      env,
      timeout: 20_000,
    });
    expect(lines(p).slice(0, 3)).toEqual(['start', 'start', 'end']);
    expect(p.stderr.toString()).toContain('all 2 slots are busy');
  });

  test('scripts get a slot in the order they came, and one stopped while it waits holds nobody up', () => {
    const run = (n: number) => `${join(IMAGE, 'qa-browser')} run sh -c 'echo ${n}; sleep 0.5'`;
    const script = [1, 2, 3, 4, 5, 6].map((n) => `${run(n)} & p${n}=$!; sleep 0.15`).join('; ');
    const p = Bun.spawnSync(['bash', '-c', `${script}; kill $p4; wait`], {
      env: { ...browser(home), QA_BROWSER_SLOTS: '2' },
      timeout: 20_000,
    });
    expect(lines(p)).toEqual(['1', '2', '3', '5', '6']);
  });

  test('more scripts run while processors sit idle, and none more while they are busy', async () => {
    const run = (last: string) => `${join(IMAGE, 'qa-browser')} run sh -c 'echo start; ${last}'`;
    const long = run('sleep 4.2; echo end');
    // what three scripts on two slots say while so many ticks pass idle each tenth of a second
    const said = async (ticks: number) => {
      const stat = join(home, `stat-${ticks}`);
      const script = `(for ((i = 0; i < 90; i++)); do echo "cpu 0 0 0 $((i * ${ticks})) 0" >${stat}.new; mv ${stat}.new ${stat}; sleep 0.1; done) >/dev/null & w=$!
        sleep 0.2; ${long} & ${long} & sleep 0.3; ${run('')} & wait %2 %3 %4; kill $w`;
      const p = Bun.spawn(['bash', '-c', script], {
        env: {
          ...browser(home),
          QA_BROWSER_SLOT: join(home, `slot-${ticks}`),
          QA_BROWSER_SLOTS: '2',
          QA_BROWSER_MAX: '3',
          QA_BROWSER_STAT: stat,
        },
        stderr: 'ignore',
        timeout: 20_000,
      });
      return (await p.stdout.text()).trim().split('\n').slice(0, 3);
    };
    const [idle, busy] = await Promise.all([said(25), said(2)]); // two processors and a half idle, a fifth of one
    expect(idle).toEqual(['start', 'start', 'start']);
    expect(busy).toEqual(['start', 'start', 'end']);
  }, 20_000);

  test('a script that takes too long is ended, and told about the pictures in one go', () => {
    const env = { ...browser(home), QA_BROWSER_LIMIT: '1' };
    const p = Bun.spawnSync([join(IMAGE, 'qa-browser'), 'run', 'sh', '-c', 'echo first; exec sleep 9'], {
      env,
      timeout: 20_000,
    });
    expect([p.exitCode, lines(p)]).toEqual([124, ['first']]);
    expect(p.stderr.toString()).toContain('qa-browser shots');
    const own = Bun.spawnSync([join(IMAGE, 'qa-browser'), 'run', 'sh', '-c', 'exit 3'], { env, timeout: 20_000 });
    expect(own.exitCode).toBe(3);
  });

  test('a script gets a Chrome of its own until too many run, and is told how to share', () => {
    const wrapper = join(home, 'chrome');
    const real = join(home, 'chrome-bin');
    writeFileSync(real, '#!/bin/sh\necho started\nexec sleep "${HOLD:-0}"\n', { mode: 0o755 });
    const text = readFileSync(join(IMAGE, 'chrome-gpu'), 'utf8');
    writeFileSync(wrapper, text.replace('/opt/google/chrome/chrome-bin', real).replace('{1..20}', '1'), {
      mode: 0o755,
    });
    const env = { ...browser(home), DISPLAY: '', OWN_CHROMES: '1' };
    const own = `${wrapper} --headless --remote-debugging-pipe`;
    const at = (command: string, more = {}) =>
      Bun.spawnSync(['bash', '-c', `HOLD=5 ${own} >/dev/null & sleep 0.3; ${command}; kill %1`], {
        env: { ...env, ...more },
        timeout: 20_000,
      });
    const refused = at(`${own} || echo refused`);
    expect(lines(refused)).toEqual(['refused']);
    expect(refused.stderr.toString()).toContain('qa-browser run node');
    expect(lines(at(`${wrapper} --headless=new --remote-debugging-port=9`))).toEqual(['started']); // the shared one
    expect(lines(at(own, { TEST_WORKER_INDEX: '0' }))).toEqual(['started']); // Playwright's test runner
  });

  test('a headless Chrome has a memory cap and goes first when memory runs out, the one people see does not', () => {
    const wrapper = join(home, 'chrome');
    const real = join(home, 'chrome-bin');
    writeFileSync(real, '#!/bin/bash\necho "$(ulimit -d) $(cat /proc/self/oom_score_adj)"\n', { mode: 0o755 });
    const text = readFileSync(join(IMAGE, 'chrome-gpu'), 'utf8');
    writeFileSync(wrapper, text.replace('/opt/google/chrome/chrome-bin', real), { mode: 0o755 });
    const env = { ...browser(home), DISPLAY: '' };
    const limits = (...args: string[]) => lines(Bun.spawnSync([wrapper, ...args], { env, timeout: 20_000 }))[0];
    const plain = lines(Bun.spawnSync([real], { env, timeout: 20_000 }))[0];
    expect(limits('--headless=new')).toBe('3145728 800');
    expect(limits('--headless', '--remote-debugging-pipe')).toBe('3145728 800');
    expect(limits('about:blank')).toBe(plain);
  });
});
