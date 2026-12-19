// The Exhibita dispute workflow, as data for Jira's bulk workflow API (POST /rest/api/3/workflows/create).
// Verified by hand on the demo site (spike S8); the setup wizard builds the same thing through this.

export const DISPUTE_WORKFLOW_NAME = 'Exhibita dispute workflow';
export const SUBMIT_TRANSITION = 'Submit to network';

type Category = 'TODO' | 'IN_PROGRESS' | 'DONE';

export const DISPUTE_STATUSES: ReadonlyArray<{ ref: string; name: string; category: Category; description: string; x: number; y: number }> = [
  { ref: 'new', name: 'New', category: 'TODO', description: 'A dispute arrived from the processor and has not been worked yet.', x: 0, y: 0 },
  { ref: 'collect', name: 'Collecting evidence', category: 'IN_PROGRESS', description: 'Evidence is being gathered for the dispute.', x: 260, y: 0 },
  { ref: 'ready', name: 'Ready to submit', category: 'IN_PROGRESS', description: "The defense is assembled and ready to submit in the processor's portal.", x: 520, y: 0 },
  { ref: 'submitted', name: 'Submitted', category: 'IN_PROGRESS', description: "The defense was submitted in the processor's portal; waiting for the network decision.", x: 780, y: 0 },
  { ref: 'won', name: 'Won', category: 'DONE', description: "The network decided in the merchant's favour.", x: 1040, y: -120 },
  { ref: 'lost', name: 'Lost', category: 'DONE', description: "The network decided in the cardholder's favour.", x: 1040, y: 120 },
  { ref: 'accepted', name: 'Accepted', category: 'DONE', description: 'The merchant accepted the dispute instead of fighting it.', x: 520, y: 240 },
];

type StatusRef = (typeof DISPUTE_STATUSES)[number]['ref'];

const TRANSITIONS: ReadonlyArray<{ name: string; from: StatusRef[]; to: StatusRef; description: string }> = [
  { name: 'Start collecting evidence', from: ['new'], to: 'collect', description: 'Begin gathering evidence.' },
  { name: 'Mark ready to submit', from: ['collect'], to: 'ready', description: 'The defense is assembled.' },
  { name: 'Back to collecting evidence', from: ['ready'], to: 'collect', description: 'More evidence is needed.' },
  { name: SUBMIT_TRANSITION, from: ['collect', 'ready'], to: 'submitted', description: "Mark the defense as submitted in your processor's portal." },
  { name: 'Accept dispute', from: ['new', 'collect', 'ready'], to: 'accepted', description: 'Accept the dispute instead of fighting it.' },
  { name: 'Record win', from: ['submitted'], to: 'won', description: 'The network decided for the merchant.' },
  { name: 'Record loss', from: ['submitted'], to: 'lost', description: 'The network decided for the cardholder.' },
];

/**
 * Jira stores a Forge validator as rule `forge:expression-validator` keyed by the module's extension ARI,
 * which includes the environment. Derived from the calling module's localId, which has the same shape
 * with a different module key at the end.
 */
export function validatorExtensionKey(localId: string, validatorModuleKey: string): string {
  const m = /^(ari:cloud:ecosystem::extension\/[^/]+\/[^/]+\/static\/)[^/]+$/.exec(localId);
  if (!m) throw new Error(`Cannot derive the validator key from ${localId}`);
  return `${m[1]}${validatorModuleKey}`;
}

/** A status that already exists on the site. */
export interface ExistingStatus {
  id: string;
  name: string;
  category: string;
  /** Global statuses can be shared; project-scoped ones belong to another team-managed project. */
  global: boolean;
}

export type PlannedStatus = { id: string; name: string } | { name: string };

const variant = (name: string) => `${name} (dispute)`;

/**
 * Decide, for each dispute status, whether to reuse an existing status or create one, and under which
 * name. A site can already have a status with our name that means something else (found live: a demo
 * site's "Accepted" was not a done status); Jira refuses a second status with that name, so a clearly
 * named variant is used instead of failing or borrowing the wrong meaning.
 */
export function planStatuses(existing: readonly ExistingStatus[]): Record<StatusRef, PlannedStatus> {
  const find = (name: string) => existing.filter((e) => e.name.toLowerCase() === name.toLowerCase());
  const plan = {} as Record<StatusRef, PlannedStatus>;
  for (const s of DISPUTE_STATUSES) {
    const same = find(s.name);
    const fits = same.find((e) => e.global && e.category === s.category);
    if (fits) {
      plan[s.ref] = { id: fits.id, name: fits.name };
      continue;
    }
    if (same.length === 0) {
      plan[s.ref] = { name: s.name };
      continue;
    }
    const alt = find(variant(s.name)).find((e) => e.global && e.category === s.category);
    plan[s.ref] = alt ? { id: alt.id, name: alt.name } : { name: variant(s.name) };
  }
  return plan;
}

/** The names a status lookup must try, for every dispute status and its variant. */
export const STATUS_NAMES_TO_LOOK_UP: readonly string[] = DISPUTE_STATUSES.flatMap((s) => [s.name, variant(s.name)]);

/** True when a status name is this dispute status, under either of its names (a site's own spelling of the case is fine). */
const isStatusNamed = (base: string, name: string) => [base, variant(base)].some((n) => n.toLowerCase() === name.trim().toLowerCase());

/** The dispute workflow's accepted, won, lost and submitted statuses, under either of their names. */
export const isAcceptedStatus = (name: string) => isStatusNamed('Accepted', name);
export const isWonStatus = (name: string) => isStatusNamed('Won', name);
export const isLostStatus = (name: string) => isStatusNamed('Lost', name);
export const isSubmittedStatus = (name: string) => isStatusNamed('Submitted', name);

export interface WorkflowCreateInput {
  name?: string;
  /** What to reuse or create for each status, from planStatuses. */
  statuses: Record<StatusRef, PlannedStatus>;
  validatorKey: string;
  /** Source of status reference UUIDs (crypto.randomUUID in production, a counter in tests). */
  uuid: () => string;
}

export function disputeWorkflowCreateBody({ statuses, validatorKey, uuid, name = DISPUTE_WORKFLOW_NAME }: WorkflowCreateInput) {
  const refs = Object.fromEntries(DISPUTE_STATUSES.map((s) => [s.ref, uuid()])) as Record<StatusRef, string>;
  let nextId = 1;
  const transition = (t: (typeof TRANSITIONS)[number]) => ({
    id: String((nextId += 10)),
    name: t.name,
    description: t.description,
    type: 'DIRECTED' as const,
    toStatusReference: refs[t.to],
    links: t.from.map((f) => ({ fromStatusReference: refs[f], fromPort: 1, toPort: 3 })),
    actions: [],
    validators: t.name === SUBMIT_TRANSITION ? [{ ruleKey: 'forge:expression-validator', parameters: { key: validatorKey, config: '' } }] : [],
    triggers: [],
    properties: {},
  });
  return {
    scope: { type: 'GLOBAL' as const },
    statuses: DISPUTE_STATUSES.map((s) => {
      const planned = statuses[s.ref] ?? { name: s.name };
      return {
        statusReference: refs[s.ref],
        name: planned.name,
        statusCategory: s.category,
        description: s.description,
        ...('id' in planned ? { id: planned.id } : {}),
      };
    }),
    workflows: [
      {
        name,
        description: 'One card dispute from arrival to the network decision. Submit to network is gated by the Exhibita evidence check.',
        statuses: DISPUTE_STATUSES.map((s) => ({ statusReference: refs[s.ref], layout: { x: s.x, y: s.y }, properties: {} })),
        transitions: [
          { id: '1', name: 'Create', type: 'INITIAL' as const, toStatusReference: refs.new, links: [], actions: [], validators: [], triggers: [], properties: {} },
          ...TRANSITIONS.map(transition),
        ],
      },
    ],
  };
}

/** True when a workflow's transition already carries our validator (so setup doesn't add it twice). */
export function hasSubmitValidator(
  transitions: ReadonlyArray<{ name: string; validators?: ReadonlyArray<{ ruleKey: string; parameters?: Record<string, unknown> }> }>,
  validatorKey: string,
): boolean {
  const submits = transitions.filter((t) => t.name === SUBMIT_TRANSITION);
  // A second installation's check would also run and judge the dispute against a different store.
  const module = validatorKey.slice(validatorKey.lastIndexOf('/'));
  return submits.length > 0 && submits.every((t) => {
    const rules = (t.validators ?? []).filter((v) => v.ruleKey === 'forge:expression-validator');
    return rules.some((v) => v.parameters?.key === validatorKey) && !rules.some((v) => {
      const key = v.parameters?.key;
      return typeof key === 'string' && key !== validatorKey && key.endsWith(module);
    });
  });
}

/** The parts of a workflow scheme that decide which workflow each work type uses. */
export interface SchemeMappings {
  defaultWorkflow?: string;
  issueTypeMappings?: Record<string, string>;
}

/**
 * Whether publishing this draft would change nothing but the dispute work type's workflow. True for a draft an
 * interrupted setup left; false when someone else's unfinished changes are in it, which are theirs to publish.
 */
export function draftIsOnlyOurs(live: SchemeMappings, draft: SchemeMappings, typeId: string, workflowName = DISPUTE_WORKFLOW_NAME): boolean {
  if (live.defaultWorkflow !== draft.defaultWorkflow) return false;
  const before = live.issueTypeMappings ?? {};
  const after = draft.issueTypeMappings ?? {};
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].every(
    (id) => before[id] === after[id] || (id === typeId && after[id] === workflowName),
  );
}
