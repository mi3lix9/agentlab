import { keysFor } from '@/shared/api/live';

describe('what a changed screen refetches', () => {
  it("a Docket topic refetches Docket's pages, and the inbox refetches the inbox, Needs you and the menu", () => {
    expect(keysFor('docket:person')).toEqual([['docket']]);
    expect(keysFor('docket:inbox')).toEqual([['docket', 'inbox'], ['overview'], ['nav']]);
  });

  it('what can change what waits on a person also refetches Needs you and the menu', () => {
    for (const topic of ['run', 'issue', 'jobs', 'agent', 'board'])
      expect(keysFor(`docket:${topic}`)).toEqual([['docket'], ['overview'], ['nav']]);
    expect(keysFor('docket')).toEqual([['docket'], ['overview'], ['nav']]);
  });

  it("a companion's page refetches its own queries, and Home its tiles", () => {
    expect(keysFor('companion:scout')).toContainEqual(['companion-tasks', 'scout']);
    expect(keysFor('overview')).toContainEqual(['agents']);
  });
});
