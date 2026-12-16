// Catches a render error under a screen and shows it in the screen's place, so a bug is a message and not a blank page.
// It clears when the screen is remounted (give it a `key` that changes with the address).

import { Component, type ReactNode } from 'react';
import { Button, EmptyState, Icon } from 'liquid-glass-ui-sdk';
import { Screen } from './Screen';

interface Props {
  title: string;
  back?: { label: string; to: string };
  children: ReactNode;
}

export class ScreenBoundary extends Component<Props, { error: Error | null }> {
  constructor(props: Props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <Screen title={this.props.title} {...(this.props.back ? { back: this.props.back } : {})}>
        <EmptyState
          icon={<Icon name="alert" />}
          tone="warn"
          title="This page hit a problem"
          action={
            <Button
              onClick={() => {
                window.location.reload();
              }}
            >
              Reload
            </Button>
          }
        >
          {error.message}
        </EmptyState>
      </Screen>
    );
  }
}
