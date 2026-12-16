import { agentName, hostNames, peopleOnline } from '@/shared/utils/hostAgent';

describe('the host agent', () => {
  it('is named by its role, every other agent by its name', () => {
    expect(agentName({ name: 'host', host: true })).toBe('Host agent');
    expect(agentName({ name: 'sara' })).toBe('sara');
  });

  it('is never counted among the people’s agents', () => {
    const agents = [
      { name: 'host', host: true, online: false },
      { name: 'sara', online: true },
      { name: 'lab', online: false },
    ];
    expect(peopleOnline(agents)).toEqual({ online: 1, total: 2 });
    expect(peopleOnline([{ host: true, online: true }])).toEqual({ online: 0, total: 0 });
  });

  it('is told apart by its flag, not its id', () => {
    expect([...hostNames([{ name: 'root', host: true }, { name: 'host' }])]).toEqual(['root']);
    expect(hostNames(undefined).size).toBe(0);
  });
});
