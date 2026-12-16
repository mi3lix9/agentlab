// What Docket asks of Linear, through @linear/sdk's GraphQL client (one query per need, every field at once). Every call
// is an Effect that fails with LinearUnreachable; tests put an in-memory Linear behind the same service.
import { LinearClient as SdkClient } from '@linear/sdk';
import { Context, Effect, Layer } from 'effect';
import type { LinearPerson } from '@/features/boards/index.ts';
import { LinearUnreachable } from './errors.ts';
import {
  ISSUE,
  issueOf,
  linearTrouble,
  PERSON,
  personOf,
  type RawIssue,
  type RawPerson,
} from './utils/linear-parse.ts';
import type {
  IssueInput,
  LinearApi,
  LinearClientApi,
  LinearIssue,
  LinearStateRow,
  LinearTeam,
  LinearUploadTarget,
} from './utils/types.ts';

const LINEAR_HOST = 'api.linear.app'; // where the sdk sends its requests
const PAGE = 50;
const MAX_PAGES = 100;

interface IssuesPage {
  issues: { nodes: RawIssue[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
}

export class LinearClient extends Context.Service<LinearClient, LinearClientApi>()('agentlab/linear/LinearClient') {
  static readonly make = Effect.sync(
    () =>
      ({
        // the sdk's GraphQL client behind LinearApi, one key's
        api: (apiKey: string): LinearApi => {
          const gql = new SdkClient({ apiKey }).client;
          const unreachable = (error: unknown, what = '') =>
            new LinearUnreachable({
              message: linearTrouble(error),
              detail: (what || String(error)).slice(0, 300),
              host: LINEAR_HOST,
              ...(typeof (error as { status?: unknown }).status === 'number'
                ? { status: (error as { status: number }).status }
                : {}),
            });
          const ask = <T>(
            query: string,
            variables: Record<string, unknown> = {},
          ): Effect.Effect<T, LinearUnreachable> =>
            Effect.flatMap(
              Effect.tryPromise({
                try: () => gql.rawRequest<T, Record<string, unknown>>(query, variables),
                catch: (error) => unreachable(error),
              }),
              (res) =>
                res.data
                  ? Effect.succeed(res.data)
                  : Effect.fail(
                      unreachable(new Error('Linear answered without data'), 'Error: Linear answered without data'),
                    ),
            );
          const issues = (filter: Record<string, unknown>): Effect.Effect<LinearIssue[], LinearUnreachable> =>
            Effect.gen(function* issues() {
              const out: LinearIssue[] = [];
              let after: string | null = null;
              for (let page = 0; page < MAX_PAGES; page++) {
                const data: IssuesPage = yield* ask<IssuesPage>(
                  `query($filter: IssueFilter, $after: String) { issues(filter: $filter, first: ${PAGE}, after: $after, orderBy: updatedAt, includeArchived: true) { nodes { ${ISSUE} } pageInfo { hasNextPage endCursor } } }`,
                  { filter, after },
                );
                out.push(...data.issues.nodes.map(issueOf));
                if (!data.issues.pageInfo.hasNextPage) break;
                after = data.issues.pageInfo.endCursor;
              }
              return out;
            });
          const ok = (query: string, variables: Record<string, unknown>) => Effect.asVoid(ask(query, variables));
          return {
            teams: () =>
              Effect.map(
                ask<{ teams: { nodes: (LinearTeam & { issueCount: number })[] } }>(
                  'query { teams(first: 100) { nodes { id key name issueCount } } }',
                ),
                (data) => data.teams.nodes.map(({ issueCount, ...t }) => ({ ...t, issues: issueCount })),
              ),
            viewer: () =>
              Effect.map(ask<{ viewer: RawPerson }>(`query { viewer { ${PERSON} } }`), (data): LinearPerson =>
                personOf(data.viewer),
              ),
            users: () =>
              Effect.map(
                ask<{ users: { nodes: RawPerson[] } }>(`query { users(first: 250) { nodes { ${PERSON} } } }`),
                (data) => data.users.nodes.map(personOf),
              ),
            states: (team) =>
              Effect.map(
                ask<{
                  team: { states: { nodes: LinearStateRow[] }; labels: { nodes: { id: string; name: string }[] } };
                }>(
                  'query($team: String!) { team(id: $team) { states(first: 100) { nodes { id name type color position } } labels(first: 250) { nodes { id name } } } }',
                  { team },
                ),
                (data) => ({ states: data.team.states.nodes, labels: data.team.labels.nodes }),
              ),
            issuesSince: (team, label, since) =>
              issues({
                team: { id: { eq: team } },
                updatedAt: { gt: since },
                ...(label ? { labels: { name: { eqIgnoreCase: label } } } : {}),
              }),
            issuesByIds: (ids) =>
              Effect.gen(function* issuesByIds() {
                const out: LinearIssue[] = [];
                for (let n = 0; n < ids.length; n += PAGE)
                  out.push(...(yield* issues({ id: { in: ids.slice(n, n + PAGE) } })));
                return out;
              }),
            createIssue: (team, input: IssueInput) =>
              Effect.map(
                ask<{ issueCreate: { issue: RawIssue } }>(
                  `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { ${ISSUE} } } }`,
                  { input: { teamId: team, ...input } },
                ),
                (data) => issueOf(data.issueCreate.issue),
              ),
            updateIssue: (id, input: IssueInput) =>
              Effect.map(
                ask<{ issueUpdate: { issue: RawIssue } }>(
                  `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { issue { ${ISSUE} } } }`,
                  { id, input },
                ),
                (data) => issueOf(data.issueUpdate.issue),
              ),
            createComment: (issue, body, parent) =>
              Effect.map(
                ask<{ commentCreate: { comment: { id: string } } }>(
                  'mutation($input: CommentCreateInput!) { commentCreate(input: $input) { comment { id } } }',
                  { input: { issueId: issue, body, ...(parent ? { parentId: parent } : {}) } },
                ),
                (data) => data.commentCreate.comment.id,
              ),
            updateComment: (id, body) =>
              ok(
                'mutation($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success } }',
                { id, input: { body } },
              ),
            deleteComment: (id) => ok('mutation($id: String!) { commentDelete(id: $id) { success } }', { id }),
            resolveComment: (id) => ok('mutation($id: String!) { commentResolve(id: $id) { success } }', { id }),
            unresolveComment: (id) => ok('mutation($id: String!) { commentUnresolve(id: $id) { success } }', { id }),
            createRelation: (from, to, type) =>
              Effect.map(
                ask<{ issueRelationCreate: { issueRelation: { id: string } } }>(
                  'mutation($input: IssueRelationCreateInput!) { issueRelationCreate(input: $input) { issueRelation { id } } }',
                  { input: { issueId: from, relatedIssueId: to, type } },
                ),
                (data) => data.issueRelationCreate.issueRelation.id,
              ),
            deleteRelation: (id) => ok('mutation($id: String!) { issueRelationDelete(id: $id) { success } }', { id }),
            createLink: (issue, url, title) =>
              Effect.map(
                ask<{ attachmentLinkURL: { attachment: { id: string } } }>(
                  'mutation($issue: String!, $url: String!, $title: String) { attachmentLinkURL(issueId: $issue, url: $url, title: $title) { attachment { id } } }',
                  { issue, url, title: title || null },
                ),
                (data) => data.attachmentLinkURL.attachment.id,
              ),
            deleteLink: (id) => ok('mutation($id: String!) { attachmentDelete(id: $id) { success } }', { id }),
            fileUpload: (contentType, filename, size) =>
              Effect.flatMap(
                ask<{ fileUpload: { uploadFile: LinearUploadTarget | null } }>(
                  'mutation($contentType: String!, $filename: String!, $size: Int!) { fileUpload(contentType: $contentType, filename: $filename, size: $size) { uploadFile { uploadUrl assetUrl headers { key value } } } }',
                  { contentType, filename, size },
                ),
                (data) =>
                  data.fileUpload.uploadFile
                    ? Effect.succeed(data.fileUpload.uploadFile)
                    : Effect.fail(
                        unreachable(new Error('Linear gave no upload address'), 'Error: Linear gave no upload address'),
                      ),
              ),
          };
        },
      }) satisfies LinearClient['Service'],
  );

  static readonly layer = Layer.effect(this, this.make);
}
