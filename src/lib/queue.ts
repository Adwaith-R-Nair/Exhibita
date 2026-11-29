// Loads the open dispute queue for the agent's queue tool and the command center. The list comes from a
// search run as the asking user, so Jira itself leaves out disputes they cannot see; the verdict for each
// comes from Exhibita's stored record (D-11).

import api, { route } from '@forge/api';
import type { QueueItem } from '../core/queue';
import { getConfig } from './config';
import { evaluateIssue } from './evaluate-issue';
import { JiraError } from './jira';

const quote = (v: string) => `"${v.replace(/[\\"]/g, (c) => `\\${c}`)}"`;

export async function loadOpenQueue(max = 200): Promise<QueueItem[]> {
  const { projectKey } = await getConfig();
  const found: { id: string; key: string; due: string | null }[] = [];
  let nextPageToken: string | undefined;
  do {
    const res = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        jql: `project = ${quote(projectKey)} AND labels = "dispute" AND statusCategory != Done ORDER BY duedate ASC`,
        fields: ['duedate'],
        maxResults: 100,
        ...(nextPageToken ? { nextPageToken } : {}),
      }),
    });
    const text = await res.text();
    if (!res.ok) throw new JiraError('Reading the dispute queue', res.status, text);
    const body = JSON.parse(text) as { issues: { id: string; key: string; fields: { duedate?: string | null } }[]; nextPageToken?: string };
    for (const i of body.issues) found.push({ id: i.id, key: i.key, due: i.fields.duedate ?? null });
    nextPageToken = found.length < max ? body.nextPageToken : undefined;
  } while (nextPageToken);

  const items: QueueItem[] = [];
  for (let i = 0; i < found.length; i += 10) {
    const batch = await Promise.all(
      found.slice(i, i + 10).map(async (f): Promise<QueueItem | null> => {
        const e = await evaluateIssue(f.key, f.id);
        if (!e.record) return null;
        return {
          issueKey: f.key,
          dueDate: f.due ?? e.record.dispute.respondBy,
          amount: e.record.dispute.amount,
          currency: e.record.dispute.currency,
          recommendation: e.verdict.recommendation,
          coverage: e.evaluation.coverage.label,
          // Unsupported networks have no Visa reason label; say why instead of leaving it blank.
          reasonLabel:
            e.evaluation.reasonLabel ??
            (e.record.dispute.network && !['visa', 'unknown'].includes(e.record.dispute.network)
              ? `${e.record.dispute.network.charAt(0).toUpperCase()}${e.record.dispute.network.slice(1)} dispute (not supported yet)`
              : e.record.dispute.processorReason),
          canSubmit: e.verdict.canSubmit,
        };
      }),
    );
    items.push(...batch.filter((b): b is QueueItem => b !== null));
  }
  return items;
}
