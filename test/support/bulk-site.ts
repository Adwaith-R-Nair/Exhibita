// A site with many more disputes in the incident's cluster than the demo has, made by copying one demo
// dispute's rows and record, so the number of calls a page makes can be counted at 1000 and 3000 disputes.

import { demoSite, issueFor } from './demo-site';
import { addIssue, issues, runSql, store } from './forge';

const COPY = ['ORD-10001', 'REF-1001', 'ch_demo_0001', 'dp_demo_0034', 'cus_demo_0001'] as const;

export async function bulkSite(total: number): Promise<void> {
  await demoSite(['ORD-10001']);
  const template = issueFor('ORD-10001');
  const record = JSON.stringify(store.get(`record:${template.id}`));
  const cols = (table: string) => Object.keys(runSql(`SELECT * FROM ${table} LIMIT 1`)[0]!);
  const copy = (table: string, where: string, id: string, n: number, extra: Record<string, unknown> = {}) => {
    const row = { ...runSql(`SELECT * FROM ${table} WHERE ${where} = ?`, id)[0]! } as Record<string, unknown>;
    for (const [k, v] of Object.entries(row)) if (typeof v === 'string') row[k] = COPY.reduce((s, c) => s.replaceAll(c, c.replace(/\d+$/, '') + `S${n}`.replace('ORD-', 'ORD-')), v);
    Object.assign(row, extra);
    const names = cols(table);
    runSql(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, ...names.map((c) => row[c]));
  };
  const swap = (text: string, n: number) =>
    text.replaceAll('ORD-10001', `ORD-S${n}`).replaceAll('REF-1001', `REF-S${n}`).replaceAll('ch_demo_0001', `ch_S${n}`).replaceAll('dp_demo_0034', `dp_S${n}`).replaceAll('cus_demo_0001', `cus_S${n}`);
  for (let n = 1; n < total; n++) {
    runSql('INSERT INTO customers SELECT ?, name, email, created_at FROM customers WHERE id = ?', `cus_S${n}`, 'cus_demo_0001');
    copy('orders', 'id', 'ORD-10001', n, { id: `ORD-S${n}`, customer_id: `cus_S${n}` });
    copy('charges', 'id', 'ch_demo_0001', n, { id: `ch_S${n}`, order_id: `ORD-S${n}`, customer_id: `cus_S${n}` });
    copy('refunds', 'id', 'REF-1001', n, { id: `REF-S${n}`, order_id: `ORD-S${n}`, charge_id: `ch_S${n}` });
    runSql('INSERT INTO incident_impacts (incident_key, refund_id, charge_id) VALUES (?, ?, NULL)', 'INC-1', `REF-S${n}`);
    const issue = addIssue('DSP', { summary: `dispute ${n}`, status: 'Collecting evidence', duedate: '2027-01-01' });
    runSql('INSERT INTO disputes (external_id, order_id, customer_id, issue_key, received_at) VALUES (?, ?, ?, ?, ?)', `dp_S${n}`, `ORD-S${n}`, `cus_S${n}`, issue.key, '2026-12-13 03:57:00.000');
    store.set(`record:${issue.id}`, JSON.parse(swap(record, n)));
  }
}

/** The same, with the disputes shared out over this many incidents, INC-100 and on. */
export async function manyIncidents(total: number, incidents: number): Promise<void> {
  await bulkSite(total);
  for (let k = 0; k < incidents; k++) addIssue('INC', { key: `INC-${100 + k}`, summary: `Outage ${k}`, properties: structuredClone(issues.get('INC-1')!.properties), causedBy: ['DEP-1'] });
  runSql('SELECT order_id, issue_key FROM disputes ORDER BY external_id').forEach((r, i) => {
    const key = `INC-${100 + (i % incidents)}`;
    const id = `record:${issues.get(String(r.issue_key))!.id}`;
    store.set(id, JSON.parse(JSON.stringify(store.get(id)).replace(/INC-1\b/g, key)));
    runSql('UPDATE incident_impacts SET incident_key = ? WHERE refund_id IN (SELECT id FROM refunds WHERE order_id = ?)', key, r.order_id);
  });
}
