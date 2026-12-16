// Private HTTPS, rolled out step by step (setup, then apply's finishHttps) and turned off the same way back. It lives
// in Cloudflare and a file, so its state is read from what exists (HttpsFacts); every write that changes one of those
// must be a move HTTPS allows (NetworkGateService.move).
//   off       no sign-in app                         sign_in  the gate's OIDC app exists; Access covers port 80 only
//   port_443  Access covers 443 too                  live     the gate redirects plain HTTP (the https-live marker)
//   broken    a mix no move leads to (443 without the sign-in app, the marker without 443): setup repairs it
import { machine } from '@/core/utils/machine.ts';

export type HttpsState = 'off' | 'sign_in' | 'port_443' | 'live' | 'broken';
export const HTTPS = machine<HttpsState>('https', {
  off: ['sign_in'],
  sign_in: ['port_443', 'off'],
  port_443: ['live', 'sign_in'],
  live: ['port_443'],
  broken: ['off', 'sign_in', 'port_443', 'live'],
});

export interface HttpsFacts {
  sign_in: boolean; // agentlab's OIDC application for the gate
  port_443: boolean; // a port 443 destination in the people's app
  live: boolean; // the https-live marker
}

export function httpsState(f: HttpsFacts): HttpsState {
  if (f.live) return f.port_443 && f.sign_in ? 'live' : 'broken';
  if (f.port_443) return f.sign_in ? 'port_443' : 'broken';
  return f.sign_in ? 'sign_in' : 'off';
}
