// What the gate reads from a request (the headers the edge forwards or sets, Zod-checked) and what it answers.
import { z } from 'zod';

// A header the client may repeat: the first one counts, as the Python gate read it.
const Header = z.union([z.string(), z.array(z.string()).transform((all) => all[0])]).optional();

export const Headers = z.object({
  host: Header,
  cookie: Header,
  accept: Header,
  origin: Header,
  'sec-fetch-mode': Header,
  'x-forwarded-host': Header,
  'x-forwarded-port': Header,
  'x-forwarded-proto': Header,
  'x-forwarded-uri': Header,
  'x-forwarded-method': Header,
  'x-agentlab-site': Header,
  'x-agentlab-user': Header,
  'x-agentlab-admin': Header,
  'x-agentlab-agent': Header,
  'x-agentlab-proof': Header,
  'cf-access-jwt-assertion': Header,
  'cf-access-authenticated-user-email': Header,
  'tailscale-user-login': Header,
  'remote-email': Header,
  'user-agent': Header,
  'x-forwarded-for': Header,
});
export type Headers = z.infer<typeof Headers>;

export const LOCAL = 'local@localhost'; // who everyone is under auth.mode none
export const VIEW = 'agentlab_view'; // an admin's chosen agent
export const T3_OPEN = 'agentlab_t3'; // set once T3 was opened in this browser session: the main domain's / is T3 again
export const VIEW_PATH = /^\/_agentlab\/view\/([a-z0-9-]+)\/?$/;
export const T3_PATH = /^\/_agentlab\/t3\/([a-z0-9-]+)\/?$/; // the view switch that also signs the owner in to T3

export type Extra = [string, string][]; // headers to send, a Set-Cookie each time one is named

// What a request is answered with; the controller sends it.
export interface Answer {
  status: number;
  type: string;
  body: string;
  extra: Extra;
}
