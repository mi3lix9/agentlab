import { Link } from 'react-router';
import { Button, EmptyState, Icon, Screen } from '@agentlab/ui';

export default function Missing() {
  return (
    <Screen title="Not found">
      <EmptyState
        icon={<Icon name="search" />}
        title="Nothing lives at this address"
        action={
          <Button variant="tinted" render={<Link to="/" />}>
            Go to Needs you
          </Button>
        }
      >
        It may have moved, or the link was cut short.
      </EmptyState>
    </Screen>
  );
}
