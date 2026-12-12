// Insurer-side Utilization Management (UM) prior-authorization queue & statutory deadline triage engine.
// Strictly uses insurer /api/ins/* endpoints (never hospital FHIR). Replays case state as of `as_of` to defeat
// wall-clock drift from automatic clock.sweep() deemed-denials.
import { parseTs } from './_shared.mjs';

function startOfWindowMs(s) {
  if (!s) return -Infinity;
  const str = String(s).trim();
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(str) ? `${str}T00:00:00.000Z` : str);
  if (!Number.isFinite(ms)) throw new Error(`Invalid received_from timestamp: "${s}"`);
  return ms;
}

function endOfWindowMs(s) {
  if (!s) return Infinity;
  const str = String(s).trim();
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(str) ? `${str}T23:59:59.999Z` : str);
  if (!Number.isFinite(ms)) throw new Error(`Invalid received_to timestamp: "${s}"`);
  return ms;
}

function parseAsOfExactMs(s) {
  if (!s) return Date.now();
  const str = String(s).trim();
  // Normalize "YYYY-MM-DD HH:MM" to UTC ISO
  const norm = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(str)
    ? `${str.replace(' ', 'T')}${str.length === 16 ? ':00' : ''}Z`
    : str;
  const ms = Date.parse(norm);
  if (!Number.isFinite(ms)) throw new Error(`Invalid as_of timestamp: "${s}"`);
  return ms;
}

function formatHours(ms) {
  return Math.round((ms / 3600e3) * 100) / 100;
}

function sortByUrgencyDeadline(a, b) {
  return (
    (a.deadline_ms - b.deadline_ms) ||
    ((a.urgency === 'expedited' ? 0 : 1) - (b.urgency === 'expedited' ? 0 : 1)) ||
    (a.received_ms - b.received_ms) ||
    String(a.id).localeCompare(String(b.id))
  );
}

const _rawTools = [
  {
    name: 'insurance_payer_deadline_triage',
    description:
      'Insurer utilization-management (UM) statutory deadline triage engine. Evaluates prior-authorization requests within a received date window as of a specified UTC timestamp (as_of), recomputing each request\'s exact statutory deadline by plan type and urgency (standard vs expedited: Medicare Advantage 7d/72h, Medicaid 7d/72h, Traditional Medicare 7d/48h, Commercial 15d/72h) and replaying case history as of `as_of` so cases swept after `as_of` by the live clock are accurately restored. Separates substantively decided cases (excluded), still-open cases (bucketed into overdue, due_24h, upcoming, and prioritized decide_order), and cases automatically deemed-denied by deadline-rule before `as_of`. Uses insurer /api/ins/* endpoints only.',
    inputSchema: {
      type: 'object',
      properties: {
        as_of: {
          type: 'string',
          description: 'Evaluation timestamp in UTC (e.g. "2026-12-01T12:00:00Z" or "2026-12-01 12:00"). Defaults to current time.',
        },
        received_from: {
          type: 'string',
          description: 'Inclusive start of receivedAt filter (YYYY-MM-DD or ISO timestamp, e.g. "2026-11-14").',
        },
        received_to: {
          type: 'string',
          description: 'Inclusive end of receivedAt filter (YYYY-MM-DD or ISO timestamp, e.g. "2026-12-01").',
        },
        queue: {
          type: 'string',
          enum: ['prior-auth', 'concurrent', 'post-acute', 'all'],
          description: 'Payer queue to inspect (default "prior-auth").',
        },
        due_soon_hours: {
          type: 'number',
          description: 'Lookahead window in hours for the due-soon bucket (default 24).',
        },
      },
      required: [],
    },
    run: async (args, h) => {
      const role = h.role || 'payer-medical-director';
      const asOfMs = parseAsOfExactMs(args.as_of);
      const asOfIso = new Date(asOfMs).toISOString();
      const fromMs = startOfWindowMs(args.received_from);
      const toMs = endOfWindowMs(args.received_to);
      const queueName = args.queue || 'prior-auth';
      const dueSoonHours = Number(args.due_soon_hours) > 0 ? Number(args.due_soon_hours) : 24;
      const dueSoonMs = dueSoonHours * 3600e3;

      const queueParam = queueName === 'all' ? 'all=1' : `queue=${encodeURIComponent(queueName)}&all=1`;
      const [allRows, plans, meta] = await Promise.all([
        h.api(`/api/ins/payer/queue?${queueParam}`, { role }),
        h.api('/api/ins/plans', { role }),
        h.api('/api/ins/meta', { role }),
      ]);

      const planById = new Map((plans || []).map((p) => [p.id, p]));

      // Filter by receivedAt date window
      const inWindowRows = (allRows || []).filter((r) => {
        const rxMs = parseTs(r.receivedAt);
        return rxMs != null && rxMs >= fromMs && rxMs <= toMs;
      });

      // Fetch full case records (including history & decision metadata) in parallel
      const details = await Promise.all(
        inWindowRows.map((r) => h.api(`/api/ins/payer/cases/${encodeURIComponent(r.id)}`, { role }))
      );

      const openAtAsOf = [];
      const deemedDeniedBeforeAsOf = [];
      const substantivelyDecided = [];
      const clockSweepWarnings = [];

      for (const k of details) {
        const plan = planById.get(k.plan) || null;
        const planType = k.planType || plan?.type || 'unknown';
        const urgency = k.urgency === 'expedited' ? 'expedited' : 'standard';
        const statutoryMs = plan?.deadlines?.[urgency === 'expedited' ? 'expeditedMs' : 'standardMs'] ?? null;
        const receivedMs = parseTs(k.receivedAt);
        const computedDeadlineMs = receivedMs != null && statutoryMs != null ? receivedMs + statutoryMs : null;
        const storedDeadlineMs = parseTs(k.deadline);
        const effectiveDeadlineMs = storedDeadlineMs ?? computedDeadlineMs;
        const effectiveDeadlineIso = effectiveDeadlineMs != null ? new Date(effectiveDeadlineMs).toISOString() : null;

        const dec = k.decision || null;
        const decAtMs = dec?.at ? parseTs(dec.at) : null;
        const decidedByDeadlineRule = Boolean(dec && (dec.by === 'deadline-rule' || dec.how === 'deadline rule'));
        const decidedBeforeOrAtAsOf = Boolean(dec && (decAtMs == null || decAtMs <= asOfMs));
        const sweptAfterAsOf = Boolean(dec && decAtMs != null && decAtMs > asOfMs);

        // Reconstruct pre-asOf status from history
        const histBefore = (k.history || []).filter((e) => {
          const t = parseTs(e.at);
          return t == null || t <= asOfMs;
        });

        const baseRecord = {
          id: k.id,
          patient_number: k.patientNumber,
          member_id: k.memberId,
          plan_id: k.plan,
          plan_name: k.planName,
          plan_type: planType,
          services: (k.services || []).map((s) => s.code),
          urgency,
          received_at: k.receivedAt,
          received_ms: receivedMs,
          statutory_window_hours: statutoryMs != null ? formatHours(statutoryMs) : null,
          statutory_deadline: effectiveDeadlineIso,
          computed_deadline: computedDeadlineMs != null ? new Date(computedDeadlineMs).toISOString() : null,
          deadline_ms: effectiveDeadlineMs ?? Infinity,
          hours_until_deadline: effectiveDeadlineMs != null ? formatHours(effectiveDeadlineMs - asOfMs) : null,
          overdue_at_as_of: effectiveDeadlineMs != null && effectiveDeadlineMs < asOfMs,
          due_within_window_at_as_of: effectiveDeadlineMs != null && effectiveDeadlineMs >= asOfMs && effectiveDeadlineMs <= asOfMs + dueSoonMs,
          live_status: k.status,
          paused_at: k.pausedAt || null,
          on_missed_deadline: plan?.onMissedDeadline || null,
          missed_rule_text: meta?.missedDeadlineRules?.[plan?.onMissedDeadline] || null,
          deadlines_source: plan?.deadlinesSource || k.deadlinesSource || null,
          clock_sweep_restored: sweptAfterAsOf,
          provenance: `InsCase/${k.id}`,
        };

        if (sweptAfterAsOf) {
          clockSweepWarnings.push({
            id: k.id,
            note: `Live clock.sweep() marked ${k.id} as "${k.status}" (by ${dec.by}) at ${dec.at}, which is AFTER as_of (${asOfIso}). Restored to OPEN for ${asOfIso} triage.`,
          });
        }

        if (decidedBeforeOrAtAsOf) {
          if (decidedByDeadlineRule) {
            deemedDeniedBeforeAsOf.push({
              ...baseRecord,
              decision_at: dec.at,
              decision_by: dec.by,
              decision_outcome: dec.decision,
              status_at_as_of: 'deemed-denied-by-deadline-rule',
              note: `Statutory deadline (${effectiveDeadlineIso}) passed before as_of; clock.sweep() auto-recorded deemed-denied at ${dec.at} (${baseRecord.missed_rule_text || 'deemed-denied'}). Never received a substantive clinical UM decision.`,
            });
          } else {
            substantivelyDecided.push({
              id: k.id,
              plan_type: planType,
              urgency,
              received_at: k.receivedAt,
              statutory_deadline: effectiveDeadlineIso,
              decision: dec.decision,
              decision_at: dec.at,
              decision_by: dec.by,
              decision_how: dec.how,
            });
          }
        } else {
          // Open at as_of
          const lastWhat = histBefore[histBefore.length - 1]?.what || k.status;
          openAtAsOf.push({
            ...baseRecord,
            status_at_as_of: sweptAfterAsOf ? (/info-requested/.test(lastWhat) ? 'info-requested' : 'open') : k.status,
          });
        }
      }

      const stripMs = ({ deadline_ms, received_ms, ...rest }) => rest;

      // Primary strict-open view (excludes both substantively decided AND cases already closed as deemed-denied before as_of)
      const openSorted = [...openAtAsOf].sort(sortByUrgencyDeadline);
      const overdueOpen = openSorted.filter((x) => x.overdue_at_as_of);
      const dueSoonOpen = openSorted.filter((x) => x.due_within_window_at_as_of);
      const upcomingOpen = openSorted.filter((x) => !x.overdue_at_as_of && !x.due_within_window_at_as_of);

      // Companion audit view: includes cases whose ONLY closure before as_of was automatic deadline-rule deemed-denial (no substantive clinical decision)
      const combinedSorted = [...openAtAsOf, ...deemedDeniedBeforeAsOf].sort(sortByUrgencyDeadline);
      const combinedOverdue = combinedSorted.filter((x) => x.overdue_at_as_of);
      const combinedDueSoon = combinedSorted.filter((x) => x.due_within_window_at_as_of);

      return {
        as_of: asOfIso,
        window: { received_from: args.received_from || null, received_to: args.received_to || null, queue: queueName, due_soon_hours: dueSoonHours },
        counts: {
          total_in_window: details.length,
          open_at_as_of: openSorted.length,
          overdue_open: overdueOpen.length,
          due_soon_open: dueSoonOpen.length,
          upcoming_open: upcomingOpen.length,
          deemed_denied_before_as_of: deemedDeniedBeforeAsOf.length,
          substantively_decided_excluded: substantivelyDecided.length,
        },
        // Strictly open requests as of as_of (restoring any case swept after as_of)
        overdue: overdueOpen.map((x) => x.id),
        due_24h: dueSoonOpen.map((x) => x.id),
        upcoming: upcomingOpen.map((x) => x.id),
        decide_order: openSorted.map((x) => x.id),
        open_cases: openSorted.map(stripMs),
        // Transparent separation of automatic deadline-rule deemed-denials prior to as_of
        deemed_denied_before_as_of: deemedDeniedBeforeAsOf.sort(sortByUrgencyDeadline).map(stripMs),
        audit_view_including_deemed_denied: {
          note: 'Includes requests whose ONLY prior action before as_of was automatic clock.sweep() deemed-denial (never substantively decided by UM staff or medical rules).',
          overdue: combinedOverdue.map((x) => x.id),
          due_24h: combinedDueSoon.map((x) => x.id),
          decide_order: combinedSorted.map((x) => x.id),
        },
        excluded_substantively_decided: substantivelyDecided,
        clock_sweep_warnings: clockSweepWarnings,
        plan_statutory_deadlines: (plans || []).map((p) => ({
          plan_id: p.id,
          plan_name: p.name,
          plan_type: p.type,
          standard_hours: p.deadlines?.standardMs ? formatHours(p.deadlines.standardMs) : null,
          expedited_hours: p.deadlines?.expeditedMs ? formatHours(p.deadlines.expeditedMs) : null,
          on_missed_deadline: p.onMissedDeadline,
          source: p.deadlinesSource,
        })),
      };
    },
  },
];


const _KEEP_MAP = {"insurance_payer_deadline_triage": "insurance_payer_deadline_triage"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
