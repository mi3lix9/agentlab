// The remote suite's channels, set before ../env.ts (and config.ts) load: Leafy's Slack and WhatsApp with bare ids (what
// it stored keys them so) and a second Slack with qualified ids.
process.env['COMPANION_CHANNELS_URL'] = 'http://channels.invalid:8794';
process.env['COMPANION_CHANNELS'] = JSON.stringify([
  { channel: 'leafy-slack', app: 'slack', bare: true },
  { channel: 'leafy-whatsapp', app: 'whatsapp', bare: true },
  { channel: 'work-slack', app: 'slack', bare: false },
]);
process.env['COMPANION_NAME'] = 'Leafy';
