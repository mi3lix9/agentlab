import { backLabel, backStep, stepsIn } from '@/shared/utils/back';

// React Router's history state: `idx` counts the hub's own entries, 0 for the page the hub was opened on
const at = (idx: number) => ({ usr: null, key: `k${idx}`, idx });

describe('back', () => {
  it('steps back through the hub’s own history when a hub page is behind this one', () => {
    expect(backStep(at(1), '/agents')).toBe(-1);
    expect(backStep(at(7), '/')).toBe(-1);
  });

  it('goes up to the parent on a page the hub was opened on: a deep link, a push, a reload of the first page', () => {
    expect(backStep(at(0), '/agents/admin')).toBe('/agents/admin');
    expect(backStep(null, '/agents')).toBe('/agents');
    expect(backStep({}, '/agents')).toBe('/agents');
    expect(backStep({ idx: 'x' }, '/agents')).toBe('/agents');
    expect(backStep({ idx: -1 }, '/agents')).toBe('/agents');
  });

  it('counts the entries behind', () => {
    expect(stepsIn(at(3))).toBe(3);
    expect(stepsIn(undefined)).toBe(0);
  });

  it('names the screen it returns to, else the parent', () => {
    const titles = { 0: 'Needs you', 1: 'admin' };
    expect(backLabel(at(2), titles, 'Agents')).toBe('admin');
    expect(backLabel(at(1), titles, 'Agents')).toBe('Needs you');
    // a deep link goes up to the parent, so it names the parent
    expect(backLabel(at(0), titles, 'Agents')).toBe('Agents');
    // an entry from before a reload the hub never saw
    expect(backLabel(at(5), titles, 'Agents')).toBe('Agents');
  });
});
