import { deviceKind } from '@/features/agents/screens/agentParts';

test('a device reads as what it is, not its user-agent string', () => {
  expect(deviceKind('T3Code/248 CFNetwork/3896.200.61 Darwin/27.2.0')).toBe('T3 app');
  expect(
    deviceKind(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) T3CodeBeta/0.1.9 Chrome/152.0 Electron/44.10.1 Safari/537.36',
    ),
  ).toBe('T3 desktop');
  expect(
    deviceKind('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit Version/18.0 Safari/604.1'),
  ).toBe('Safari on a phone');
  expect(deviceKind('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/152.0 Safari/537.36')).toBe(
    'Chrome on a computer',
  );
  expect(deviceKind('')).toBe('A browser');
});
