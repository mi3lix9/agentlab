// An email as a key: trimmed and lowercase, so two spellings of one address compare equal.
export function emailKey(email: string): string {
  return email.trim().toLowerCase();
}

const ADDRESS = /^[^\s@<>()|,;]+@[^\s@<>()|,;]+\.[^\s@<>()|,;]+$/;

// The email a text is: "a@b.co", "mailto:a@b.co" or Slack's "<mailto:a@b.co|a@b.co>" as an email key; '' when it isn't one.
export function emailOf(text: string): string {
  const bare = text
    .trim()
    .replace(/^<(.*)>$/, (_m, inner: string) => inner.split('|')[0] ?? '')
    .replace(/^mailto:/i, '');
  return ADDRESS.test(bare) ? emailKey(bare) : '';
}

// An owner's storage name: their email as a slug (sara@example.com -> sara-example-com). The web app and agentctl
// name a person's disk the same way.
export function person(email: string): string {
  return email
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
