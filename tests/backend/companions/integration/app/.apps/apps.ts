// The three-apps suite's apps, set before ../harness.ts (and config.ts) load: imports run in order, so harness.ts
// imports this first.
process.env['COMPANION_TEST_APPS'] = 'slack,telegram,whatsapp';
process.env['COMPANION_NAME'] = 'Leafy';
