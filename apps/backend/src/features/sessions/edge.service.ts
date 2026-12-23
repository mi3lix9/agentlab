// Who may call the gate. Every container on an agent network can reach its port, and /verify trusts the identity
// headers it is sent, so an answer to such a container would mint a proof for any person. A request from inside the
// cluster's range (GATE_CLUSTER) is therefore answered only when it comes from the edge (GATE_FROM). Loopback (the
// container's own health check) and addresses outside the range (Coolify's own network for the core stack, which holds
// the core services alone) are answered. Without GATE_CLUSTER (a compose not yet applied) everyone is, as before.
import { Context, Layer } from 'effect';
import { plain, within, type Range } from './utils/address.ts';

const LOOPBACK = new Set(['127.0.0.1', '::1']);

export interface SessionsEdge {
  readonly allows: (remote: string | undefined) => boolean;
}

export class SessionsEdgeService extends Context.Service<SessionsEdgeService, SessionsEdge>()(
  'agentlab/sessions/SessionsEdgeService',
) {
  // `from` is the edge's address, `cluster` the cluster's range (undefined: every address is answered).
  static make(from: string | undefined, cluster: Range | undefined): SessionsEdge {
    if (!cluster) return { allows: () => true };
    const edge = from?.trim() ? plain(from.trim()) : '';
    return {
      allows: (remote) => {
        if (!remote) return false;
        const address = plain(remote);
        return LOOPBACK.has(address) || !within(cluster, address) || address === edge;
      },
    };
  }

  static layer(edge: SessionsEdge): Layer.Layer<SessionsEdgeService> {
    return Layer.succeed(SessionsEdgeService, edge);
  }
}
