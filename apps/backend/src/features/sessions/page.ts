// The gate's own pages; no external assets, so they load even when nothing else does.
import { urlQuote as quote } from '@agentlab/platform/utils/quote';
import { NONE, type Config } from './utils/config.ts';

const TOOLS: readonly (readonly [href: string, label: string, hint: string])[] = [
  ['/?t3', 'Chats', 'T3: your agent chats'],
  ['/_agentlab/accounts/browser', 'Browser', "The agent's screen, while it has a browser open"],
  ['/_agentlab/terminal/', 'Terminal', 'A shell in the workspace'],
  ['/_agentlab/files/', 'Files', 'Browse and transfer workspace files'],
];

const STYLE = `
:root{--bg:#f5f5f7;--card:#fff;--fg:#1d1d1f;--muted:#6e6e73;--line:#d2d2d7;--accent:#0071e3;--accent-soft:#e8f1fc;
--warn-soft:#fff4e5;--warn:#a05a00}
@media (prefers-color-scheme:dark){:root{--bg:#000;--card:#1c1c1e;--fg:#f5f5f7;--muted:#98989d;--line:#38383a;
--accent:#2997ff;--accent-soft:#0a2540;--warn-soft:#3a2a10;--warn:#ffb340;color-scheme:dark}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Text",
"Segoe UI",Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:760px;margin:0 auto;padding:56px max(16px,env(safe-area-inset-right)) 64px max(16px,env(safe-area-inset-left))}
h1{font-size:32px;font-weight:700;letter-spacing:-.02em;margin:0 0 4px;text-wrap:balance}
h2{font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:36px 0 10px}
.who{color:var(--muted);margin:0}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:18px 20px;margin-bottom:12px}
.card h3{margin:0 0 12px;font-size:17px;font-weight:600}
.banner{background:var(--warn-soft);color:var(--warn);border-radius:14px;padding:12px 16px;margin-top:20px;
display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
.banner a{color:inherit;font-weight:600}
.apps{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
a.app{display:block;padding:12px 14px;border-radius:12px;background:var(--accent-soft);color:var(--fg);
text-decoration:none;transition:transform .2s cubic-bezier(.32,.72,0,1)}
a.app:hover{transform:translateY(-2px)}
a.app b{display:block;color:var(--accent);font-weight:600}
a.app span{font-size:13px;color:var(--muted)}
.row{display:flex;justify-content:space-between;gap:12px;align-items:center;padding:10px 0;border-top:1px solid var(--line)}
.row:first-child{border-top:0}
.row a{color:var(--accent);text-decoration:none;font-weight:500}
.sub{color:var(--muted);font-size:14px;margin-left:6px}
.empty{color:var(--muted)}
@media (prefers-reduced-motion:reduce){a.app{transition:none}}
`;

const ENTITIES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#x27;',
};

export function escape(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);
}

function doc(title: string, body: string): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" ' +
    `content="width=device-width,initial-scale=1,viewport-fit=cover"><title>${escape(title)}</title>` +
    `<style>${STYLE}</style></head><body><main>${body}</main></body></html>`
  );
}

function rows(ids: string[], current: string): string {
  return ids
    .map(
      (i) =>
        `<div class="row"><span>${escape(i)}</span>` +
        (i === current ? '<span class="sub">Current</span>' : `<a href="/_agentlab/view/${quote(i)}">Open</a>`) +
        '</div>',
    )
    .join('');
}

// The picker and switcher; `current` is the agent this domain reaches now, or NONE.
export function menu(cfg: Config, email: string, admin: boolean, current: string, pending = false): string {
  const hub = cfg.hubUrl();
  const own = cfg.owned(email);
  const out = cfg.https ? ' &middot; <a href="/_agentlab/oidc/logout">Sign out</a>' : '';
  let body = `<h1>${escape(cfg.name)} agents</h1><p class="who">Signed in as ${escape(email)}${out}</p>`;
  if (current !== NONE && !own.includes(current)) {
    const owner = cfg.agents.get(current)?.owner ?? '';
    body +=
      `<div class="banner"><span>Viewing <b>${escape(current)}</b> (${escape(owner)})</span>` +
      '<a href="/_agentlab/view/me">Stop viewing</a></div>';
  }
  if (pending) {
    body +=
      '<div class="banner"><span>Finish setting up this agent: sign in to Claude or Codex.</span>' +
      `<a href="${escape(hub)}/agents/${quote(current)}/onboarding">Continue</a></div>`;
  }
  if (current !== NONE) {
    const tools = [
      TOOLS[0],
      [`${hub}/agents/${quote(current)}`, 'Accounts', 'Sign-ins, connectors, apps'] as const,
      ...TOOLS.slice(1),
    ].filter((t) => t !== undefined);
    const links = tools
      .map(
        ([href, label, hint]) =>
          `<a class="app" href="${escape(href)}"><b>${label}</b><span>${escape(hint)}</span></a>`,
      )
      .join('');
    body += `<h2>Agent</h2><div class="card"><h3>${escape(current)}</h3><div class="apps">${links}</div></div>`;
  }
  if (own.length) {
    body += `<h2>Your agents</h2><div class="card">${rows(own, current)}</div>`;
  } else if (!admin) {
    body +=
      '<h2>Your agents</h2><div class="card empty">You don&rsquo;t have an agent yet. Ask an admin to add you.</div>';
  }
  if (own.length || admin) {
    body +=
      '<h2>Hub</h2><div class="card"><div class="row"><span>Sign-ins, apps, companions' +
      `${admin ? ', the cluster' : ''}</span><a href="${escape(hub)}/">Open</a></div></div>`;
  }
  if (admin && cfg.adminOpen) {
    const others = [...cfg.agents.values()].filter((a) => !own.includes(a.id));
    const owners = [...new Set(others.map((a) => a.owner))].sort();
    const groups = owners
      .map((o) => {
        const theirs = [...cfg.agents.values()].filter((a) => a.owner === o).map((a) => a.id);
        return `<div class="card"><h3>${escape(o)}</h3>${rows(theirs, current)}</div>`;
      })
      .join('');
    body += `<h2>Everyone else</h2>${groups || '<div class=card><span class=empty>Nobody else yet.</span></div>'}`;
  }
  return doc(`${cfg.name} agents`, body);
}

export function denied(): string {
  return doc(
    'Not available',
    '<h1>Not available</h1><p class="who">You\'re not signed in, or this isn\'t yours. ' +
      'If you think it should be, ask an admin.</p>',
  );
}

// A NetBird user who is not set up here: said plainly, so they know to ask their admin.
export function notSetUp(): string {
  return doc(
    'Not set up yet',
    '<h1>Not set up yet</h1><p class="who">You are signed in to NetBird, but you are not set up on this agentlab. ' +
      'Ask your admin to add you.</p>',
  );
}

export function unavailable(): string {
  return doc(
    'Cannot check who you are',
    '<h1>Cannot check who you are</h1><p class="who">NetBird could not be reached right now. ' +
      'Try again in a minute.</p>',
  );
}

export function signinFailed(): string {
  return doc(
    'Sign-in did not finish',
    '<h1>Sign-in did not finish</h1><p class="who">It took too long or was interrupted. ' +
      '<a href="/">Try again</a>.</p>',
  );
}
