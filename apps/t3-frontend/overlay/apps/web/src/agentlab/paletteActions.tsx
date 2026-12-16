import type { useNavigate } from '@tanstack/react-router';

import type { CommandPaletteActionItem } from '~/components/CommandPalette.logic';

import { PLACES, routeFromHubPath } from './bridge.logic';
import { PLACE_ICONS } from './placeIcons';

/** "Agentlab: Needs you / Docket / Agents / Companions / System", one command each. */
export function agentlabPaletteActions(
  navigate: ReturnType<typeof useNavigate>,
  iconClassName: string,
): CommandPaletteActionItem[] {
  return PLACES.map((place) => {
    const Icon = PLACE_ICONS[place.key];
    return {
      kind: 'action',
      value: `action:agentlab:${place.key}`,
      searchTerms: ['agentlab', place.label.toLowerCase(), place.key],
      title: `Agentlab: ${place.label}`,
      icon: <Icon className={iconClassName} />,
      run: async () => {
        const route = routeFromHubPath(place.path);
        await navigate({ to: '/agentlab/$', params: { _splat: route.splat }, search: {} });
      },
    };
  });
}
