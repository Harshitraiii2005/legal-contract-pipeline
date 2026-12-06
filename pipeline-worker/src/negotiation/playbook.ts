// The org playbook our counsel follows. Each anonymous session gets its own
// copy of the defaults on its first negotiation; accept/reject decisions in
// the UI nudge rule weights (backend-go handlers/negotiations.go, logged to
// the audit trail). Rules are retrieved per clause by type, plus pgvector
// nearest neighbours when embeddings are available.

import crypto from 'crypto';
import { pool } from '../db';
import { embedText } from '../services/vector-store';
import type { PlaybookRule } from './engine';

type DefaultRule = Pick<PlaybookRule, 'clause_type' | 'title' | 'guidance' | 'fallback'>;

// Market-practice positions for a services customer. Generic on purpose:
// they are a starting point a team would replace with its own.
export const DEFAULT_PLAYBOOK: DefaultRule[] = [
  {
    clause_type: 'limitation_of_liability',
    title: 'Mutual cap tied to fees',
    guidance: 'Liability caps must be mutual and set at no less than 12 months of fees paid or payable.',
    fallback: 'Accept a cap of 6 months of fees if the excluded claims below survive.',
  },
  {
    clause_type: 'limitation_of_liability',
    title: 'Carve-outs from the cap',
    guidance: 'Breach of confidentiality, data protection breaches, indemnified claims, gross negligence and wilful misconduct sit outside the cap.',
    fallback: 'A separate, higher super-cap (e.g. 2-3x fees) for data protection breaches.',
  },
  {
    clause_type: 'indemnification',
    title: 'Mutual, fault-based indemnities',
    guidance: 'Indemnities are mutual and limited to third-party claims caused by the indemnifying party.',
    fallback: 'Accept a one-way indemnity only for our own IP infringement or wilful misconduct.',
  },
  {
    clause_type: 'termination',
    title: 'Termination for convenience',
    guidance: 'We can terminate for convenience on no more than 30 days notice, with a pro-rata refund of prepaid fees.',
    fallback: '60 days notice with the refund.',
  },
  {
    clause_type: 'termination',
    title: 'Cure period before termination for breach',
    guidance: 'Termination for breach requires written notice and a cure period of at least 30 days.',
    fallback: '15 days for payment breaches only.',
  },
  {
    clause_type: 'intellectual_property',
    title: 'We own deliverables',
    guidance: 'Deliverables created for us, and our data, are owned by us; the vendor keeps pre-existing IP and grants a licence to use it.',
    fallback: 'A perpetual, royalty-free, irrevocable licence to deliverables.',
  },
  {
    clause_type: 'confidentiality',
    title: 'Mutual confidentiality that survives',
    guidance: 'Obligations are mutual, survive at least 3 years after termination (trade secrets indefinitely), with standard exclusions.',
    fallback: '2 years survival.',
  },
  {
    clause_type: 'payment',
    title: 'Net 30 and no unilateral increases',
    guidance: 'Payment net 30 from a valid invoice; fees fixed for the initial term; disputed amounts may be withheld in good faith.',
    fallback: 'Increases capped at CPI or 5% per year with 60 days notice.',
  },
  {
    clause_type: 'data_protection',
    title: 'Breach notice and processor terms',
    guidance: 'The vendor notifies us of a personal data breach within 72 hours and processes data only on our documented instructions.',
    fallback: 'Notice without undue delay, and in any case within 5 days.',
  },
  {
    clause_type: 'service_level_agreement',
    title: 'Credits are not the sole remedy',
    guidance: 'Service credits apply to SLA misses but do not cap our other remedies; repeated misses allow termination.',
    fallback: 'Credits as sole remedy only below a defined chronic-failure threshold.',
  },
  {
    clause_type: 'dispute_resolution',
    title: 'Escalation before litigation',
    guidance: 'Disputes escalate to senior executives for 30 days before either side may litigate or arbitrate; injunctive relief always available.',
    fallback: 'Mediation before arbitration.',
  },
  {
    clause_type: 'governing_law',
    title: 'Our home jurisdiction',
    guidance: 'Governing law and venue are our home jurisdiction.',
    fallback: 'A neutral jurisdiction with an established commercial court.',
  },
  {
    clause_type: 'warranty',
    title: 'Performance warranty with a real remedy',
    guidance: 'Services are performed with reasonable skill and care and materially conform to the documentation; non-conformity is re-performed or refunded.',
    fallback: 'A 90-day warranty period.',
  },
  {
    clause_type: 'assignment',
    title: 'No assignment without consent',
    guidance: 'Neither party may assign without consent, except to a successor in a merger or sale of substantially all assets.',
    fallback: 'Consent not to be unreasonably withheld.',
  },
  {
    clause_type: 'force_majeure',
    title: 'Mutual force majeure with an exit',
    guidance: 'Force majeure is mutual, excludes payment obligations, and lets the unaffected party terminate after 30 days.',
    fallback: 'Exit after 60 days.',
  },
];

// Rules below this cosine distance count as related to a clause of another type.
const MAX_DISTANCE = 0.6;

const toVector = (v: number[] | null) => (v ? `[${v.join(',')}]` : null);

// Seeds the session's playbook from the defaults the first time. Idempotent
// and safe to race (the unique key drops duplicates).
export async function ensurePlaybook(ownerId: string): Promise<void> {
  const { rows } = await pool.query('SELECT 1 FROM playbook_rules WHERE owner_id = $1 LIMIT 1', [ownerId]);
  if (rows.length) return;
  for (const r of DEFAULT_PLAYBOOK) {
    const embedding = await embedText(`${r.title}. ${r.guidance}`);
    await pool.query(
      `INSERT INTO playbook_rules (id, owner_id, clause_type, title, guidance, fallback, embedding)
       VALUES ($1, $2, $3, $4, $5, $6, $7::vector)
       ON CONFLICT (owner_id, clause_type, title) DO NOTHING`,
      [crypto.randomUUID(), ownerId, r.clause_type, r.title, r.guidance, r.fallback, toVector(embedding)]
    );
  }
}

// Rules for one clause: every rule of the same type first, then the nearest
// related rules of other types. Without an embedding, exact type only.
export async function rulesForClause(
  ownerId: string,
  clause: { type: string; heading: string; original_text: string },
  limit = 3
): Promise<PlaybookRule[]> {
  const embedding = toVector(await embedText(`${clause.heading}. ${clause.original_text}`.slice(0, 2000)));
  const { rows } = await pool.query(
    `SELECT id, clause_type, title, guidance, fallback, weight::float8 AS weight
     FROM playbook_rules
     WHERE owner_id = $1 AND (clause_type = $2 OR embedding <=> $3::vector < $4)
     ORDER BY clause_type = $2 DESC, embedding <=> $3::vector, title
     LIMIT $5`,
    [ownerId, clause.type, embedding, MAX_DISTANCE, limit]
  );
  return rows;
}
