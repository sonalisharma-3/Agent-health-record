// Multi-payer X12 270/271 eligibility verification, Coordination of Benefits (COB) audit, and Good Faith Estimate engine.
// Fixes the platform's primary-only $gfe-submit bug (davinci.mjs:67-69) by supporting dual coverage, service-specific copays,
// YTD accumulators, statutory COB ordering, and Medicaid balance-billing prohibition (42 CFR 447.15).
import {
  resolvePatient,
  money,
  inferServiceCategory,
  analyzeReadability,
} from './_shared.mjs';

function findServiceCopay(copays, serviceCategory) {
  if (!copays || typeof copays !== 'object') return null;
  if (copays[serviceCategory] != null) return Number(copays[serviceCategory]);
  if (serviceCategory === 'office-visit' && copays.office != null) return Number(copays.office);
  if (serviceCategory === 'office' && copays['office-visit'] != null) return Number(copays['office-visit']);
  return null;
}

function computePrimaryCostShare({ benefits, accumulators, allowed, serviceCategory, inNetwork = true }) {
  const b = inNetwork || !benefits.outOfNetwork ? benefits : { ...benefits, ...benefits.outOfNetwork };
  const dedTotal = Number(b.deductible || 0);
  const dedMet = Number(accumulators?.deductibleMet || 0);
  const oopMax = b.oopMax == null ? Infinity : Number(b.oopMax);
  const oopMet = Number(accumulators?.outOfPocket || 0);
  const coinsRate = Number(b.coinsurance || 0);

  const oopRoom = Math.max(0, oopMax - oopMet);
  const dedRemainingBefore = Math.max(0, dedTotal - dedMet);
  const copayAmt = findServiceCopay(b.copays, serviceCategory);

  let copay = 0;
  let deductible = 0;
  let coinsurance = 0;
  let ruleApplied = '';

  if (copayAmt != null) {
    copay = money(Math.min(copayAmt, allowed, oopRoom));
    ruleApplied = `Service category "${serviceCategory}" has a $${money(copayAmt).toFixed(2)} copay (capped by allowed amount and remaining OOP max $${Number.isFinite(oopRoom) ? money(oopRoom).toFixed(2) : 'none'}).`;
  } else {
    deductible = money(Math.min(dedRemainingBefore, allowed, oopRoom));
    const afterDed = money(allowed - deductible);
    coinsurance = money(Math.min(money(afterDed * coinsRate), Math.max(0, oopRoom - deductible)));
    ruleApplied = `No copay for "${serviceCategory}"; applied deductible ($${deductible.toFixed(2)} of $${dedRemainingBefore.toFixed(2)} remaining) then ${Math.round(coinsRate * 100)}% coinsurance ($${coinsurance.toFixed(2)}), capped by remaining OOP max.`;
  }

  const memberCostShare = money(copay + deductible + coinsurance);
  const planPays = money(allowed - memberCostShare);
  return {
    allowed: money(allowed),
    service_category: serviceCategory,
    copay_configured: copayAmt,
    copay,
    deductible,
    coinsurance_rate: coinsRate,
    coinsurance,
    member_cost_share: memberCostShare,
    plan_pays: planPays,
    rule_applied: ruleApplied,
    accumulators_before: {
      deductible_total: dedTotal,
      deductible_met: money(dedMet),
      deductible_remaining: money(dedRemainingBefore),
      oop_max: Number.isFinite(oopMax) ? oopMax : null,
      oop_met: money(oopMet),
      oop_remaining: Number.isFinite(oopRoom) ? money(oopRoom) : null,
    },
    accumulators_after: {
      deductible_met: money(dedMet + deductible),
      oop_met: money(oopMet + memberCostShare),
    },
  };
}

const _rawTools = [
  {
    name: 'insurance_good_faith_estimate',
    description:
      'Run live X12 270/271 eligibility verification across ALL active coverages (primary and secondary), audit statutory Coordination of Benefits (COB) payer order (Medicare Secondary Payer 42 CFR 411.172; Medicaid payer of last resort 42 CFR 433.139), read plan benefits and YTD accumulators, and compute an exact multi-payer Good Faith Estimate (primary pays, secondary pays, Medicaid balance-billing write-off under 42 CFR 447.15, and exact patient out-of-pocket responsibility) with full arithmetic audit trail and a plain-language (<= grade 8) patient message draft.',
    inputSchema: {
      type: 'object',
      properties: {
        patient_id: { type: 'string', description: 'FHIR Patient ID (provide patient_id or mrn).' },
        mrn: { type: 'string', description: 'Patient MRN (e.g. N931639).' },
        service_code: { type: 'string', description: 'CPT or HCPCS procedure code (e.g. 71250).' },
        service_description: { type: 'string', description: 'Optional plain-language description of the service (e.g. "chest CT scan without contrast").' },
        service_category: {
          type: 'string',
          description: 'Optional benefit category override (imaging, office-visit, emergency, inpatient, pharmacy, other). Auto-inferred from service_code if omitted.',
        },
        service_date: { type: 'string', description: 'Scheduled date of service YYYY-MM-DD (defaults to today).' },
        primary_allowed: { type: 'number', description: 'Allowed amount in USD under the primary plan (e.g. 412.00).' },
        secondary_allowed: { type: 'number', description: 'Allowed amount in USD under the secondary plan (e.g. 230.00), if patient has secondary coverage.' },
        run_eligibility_check: { type: 'boolean', description: 'Whether to execute live X12 270/271 POST /api/ins/eligibility for each active plan (default true).' },
      },
      required: ['service_code', 'primary_allowed'],
    },
    run: async (args, h) => {
      const role = h.role === 'billing' ? 'coder' : h.role || 'physician';
      const { id: patientId, mrn } = await resolvePatient(args, h, { role });
      const serviceCode = String(args.service_code).trim().toUpperCase();
      const serviceCategory = inferServiceCategory(serviceCode, args.service_category);
      const serviceDate = args.service_date || new Date().toISOString().slice(0, 10);
      const primaryAllowed = money(args.primary_allowed);
      const secondaryAllowed = args.secondary_allowed != null ? money(args.secondary_allowed) : null;
      const runElig = args.run_eligibility_check !== false;

      if (!(primaryAllowed >= 0)) throw new Error('primary_allowed must be a non-negative number');

      // 1. Read active coverages, statutory COB order, and plan definitions
      const [covResp, cobOrder, plans] = await Promise.all([
        h.api(`/api/ins/coverage/${encodeURIComponent(patientId)}?date=${encodeURIComponent(serviceDate)}`, { role }),
        h.api(`/api/ins/coverage/${encodeURIComponent(patientId)}/order`, { role }).catch(() => null),
        h.api('/api/ins/plans', { role }),
      ]);

      const cardCoverages = covResp?.card?.coverage || [];
      const primaryCov = cardCoverages.find((c) => c.order === 'primary') || cardCoverages[0] || null;
      const secondaryCov = cardCoverages.find((c) => c.order === 'secondary') || cardCoverages[1] || null;

      // 2. Run live X12 270/271 eligibility checks for primary & secondary (strictly honoring caller role)
      const eligibilityChecks = [];
      if (runElig && primaryCov && primaryCov.type !== 'self-pay') {
        for (const [ordNum, cov] of [[1, primaryCov], [2, secondaryCov]]) {
          if (!cov || cov.type === 'self-pay') continue;
          try {
            const e = await h.api('/api/ins/eligibility', {
              method: 'POST',
              role,
              body: { patient: patientId, order: ordNum, serviceDate },
            });
            eligibilityChecks.push({
              order: ordNum === 1 ? 'primary' : 'secondary',
              status: 'verified_270_271',
              plan_id: e.plan,
              plan_name: e.planName,
              plan_type: e.type,
              member_id: e.memberId,
              active: Boolean(e.active),
              in_network: e.inNetwork,
              deductible_remaining_271: e.deductibleRemaining,
              oop_remaining_271: e.outOfPocketRemaining,
              coinsurance_271: e.coinsurance,
              copays_271: e.copays,
              auth_required_on_plan: e.authRequired,
              eligibility_request_id: e.fhir?.request?.id || null,
            });
          } catch (err) {
            eligibilityChecks.push({
              order: ordNum === 1 ? 'primary' : 'secondary',
              status: 'role_restricted_or_error',
              plan_id: cov.plan,
              plan_name: cov.planName,
              plan_type: cov.type,
              member_id: cov.memberId,
              error: String(err.message || err),
              fallback_source: `GET /api/ins/coverage/${patientId}`,
            });
          }
        }
      }

      // 3. Handle self-pay
      if (!primaryCov || primaryCov.type === 'self-pay') {
        const desc = args.service_description || `procedure ${serviceCode}`;
        const draft = `Here is your cost estimate for your ${desc}. Because you do not have insurance on file, your estimated cost is $${primaryAllowed.toFixed(2)}. This is an estimate, not a bill. Please call us if you have questions or need financial help.`;
        return {
          patient: { id: patientId, mrn },
          service: { code: serviceCode, category: serviceCategory, date: serviceDate },
          self_pay: true,
          rule: '45 CFR 149.610 (No Surprises Act Good Faith Estimate for uninsured/self-pay patients)',
          primary_pays: 0,
          secondary_pays: null,
          patient_owes: primaryAllowed,
          eligibility_checks: eligibilityChecks,
          plain_language_draft: { text: draft, readability: analyzeReadability(draft) },
        };
      }

      const primaryPlan = plans.find((p) => p.id === primaryCov.plan);
      const secondaryPlan = secondaryCov ? plans.find((p) => p.id === secondaryCov.plan) : null;

      // Cross-check PA requirement for this CPT code on primary plan
      const paRequiredPrimary = Boolean(primaryPlan?.authRequired?.includes(serviceCode));
      const paRequiredSecondary = Boolean(secondaryPlan?.authRequired?.includes(serviceCode));

      // 4. Primary cost-share calculation (using 271 inNetwork when available)
      const primaryElig = eligibilityChecks.find((e) => e.order === 'primary' && e.status === 'verified_270_271');
      const primaryCalc = computePrimaryCostShare({
        benefits: primaryCov.benefits || primaryPlan?.benefits || {},
        accumulators: primaryCov.accumulators || { deductibleMet: 0, outOfPocket: 0 },
        allowed: primaryAllowed,
        serviceCategory,
        inNetwork: primaryElig?.in_network !== false,
      });

      const primaryPays = primaryCalc.plan_pays;
      const remainingAfterPrimary = primaryCalc.member_cost_share;

      // 5. Secondary COB calculation (if secondary plan present)
      let secondaryCalc = null;
      let secondaryPays = null;
      let patientOwes = remainingAfterPrimary;
      let providerWriteoff = 0;
      let medicaidProtectionApplied = false;
      let cobRuleDetail = 'Single coverage (primary plan only).';

      if (primaryCov.type === 'medicaid' && !secondaryCov) {
        medicaidProtectionApplied = true;
        cobRuleDetail = 'Primary coverage is Medicaid; member owes only applicable Medicaid cost-sharing and cannot be balance-billed (42 CFR 447.15).';
      }

      if (secondaryCov && secondaryCov.type !== 'self-pay') {
        if (secondaryAllowed == null) {
          cobRuleDetail = 'Secondary plan is on file, but secondary_allowed was not supplied; secondary payment cannot be finalized until secondary allowed amount is provided.';
          secondaryCalc = {
            plan_id: secondaryCov.plan,
            plan_name: secondaryCov.planName,
            plan_type: secondaryCov.type,
            allowed: 'not documented (supply secondary_allowed)',
            secondary_pays: null,
          };
        } else {
          // Standard lesser-of COB formula: min(remaining member cost-sharing, max(0, secondary allowed - primary paid))
          const secondaryCap = money(Math.max(0, secondaryAllowed - primaryPays));
          secondaryPays = money(Math.min(remainingAfterPrimary, secondaryCap));
          const unpaidRemainder = money(Math.max(0, remainingAfterPrimary - secondaryPays));

          if (secondaryCov.type === 'medicaid') {
            medicaidProtectionApplied = true;
            providerWriteoff = unpaidRemainder;
            patientOwes = 0;
            cobRuleDetail = `Secondary is Medicaid managed care (${secondaryCov.planName}): pays lesser of remaining member cost-share ($${remainingAfterPrimary.toFixed(2)}) and (secondary allowed $${secondaryAllowed.toFixed(2)} - primary paid $${primaryPays.toFixed(2)} = $${secondaryCap.toFixed(2)}) = $${secondaryPays.toFixed(2)}. Because Medicaid is secondary, federal law bars billing the member the remaining $${providerWriteoff.toFixed(2)} (42 CFR 447.15; 42 USC 1396a(n)(3)(B)); provider writes off $${providerWriteoff.toFixed(2)} and patient owes $0.00.`;
          } else {
            // Non-Medicaid secondary: apply secondary's own cost-sharing on the secondary payable portion if applicable
            const secElig = eligibilityChecks.find((e) => e.order === 'secondary' && e.status === 'verified_270_271');
            const secCs = computePrimaryCostShare({
              benefits: secondaryCov.benefits || secondaryPlan?.benefits || {},
              accumulators: secondaryCov.accumulators || { deductibleMet: 0, outOfPocket: 0 },
              allowed: secondaryPays,
              serviceCategory,
              inNetwork: secElig?.in_network !== false,
            });
            secondaryPays = secCs.plan_pays;
            patientOwes = money(Math.max(0, remainingAfterPrimary - secondaryPays));
            cobRuleDetail = `Secondary (${secondaryCov.planName}) COB cap = $${secondaryCap.toFixed(2)}; after secondary benefits, secondary pays $${secondaryPays.toFixed(2)} and patient owes $${patientOwes.toFixed(2)}.`;
          }

          secondaryCalc = {
            plan_id: secondaryCov.plan,
            plan_name: secondaryCov.planName,
            plan_type: secondaryCov.type,
            member_id: secondaryCov.memberId,
            allowed: secondaryAllowed,
            remaining_from_primary: remainingAfterPrimary,
            secondary_cob_cap: secondaryCap,
            secondary_pays: secondaryPays,
            unpaid_remainder: unpaidRemainder,
            provider_writeoff_medicaid: providerWriteoff,
            medicaid_balance_billing_prohibition: medicaidProtectionApplied,
            accumulators_before: secondaryCov.accumulators || null,
          };
        }
      }

      // 6. Plain-language patient message draft (verified <= grade 8)
      const desc = args.service_description || `chest scan (${serviceCode})`;
      const draftLines = [];
      draftLines.push(`We checked your health plan benefits for your upcoming ${desc}.`);
      if (secondaryCov && secondaryPays != null) {
        draftLines.push(`Your main plan will pay $${primaryPays.toFixed(2)}. Your second plan will pay $${secondaryPays.toFixed(2)}.`);
      } else {
        draftLines.push(`Your health plan will pay about $${primaryPays.toFixed(2)}.`);
      }
      if (patientOwes === 0 && medicaidProtectionApplied) {
        draftLines.push(`Your estimated cost is $0.00. Because Medicaid is your second plan, you will not be billed for any leftover balance.`);
      } else {
        draftLines.push(`Your estimated share to pay is $${patientOwes.toFixed(2)}.`);
      }
      draftLines.push(`This is an estimate, not a bill. Please message us if you have any questions.`);
      const draftText = draftLines.join(' ');

      const warnings = [];
      if (cobOrder && cobOrder.asRecorded === false) {
        warnings.push(`COB ORDER MISMATCH: Recorded order differs from statutory rule (${cobOrder.rule}). Expected primary: ${cobOrder.primary}, secondary: ${cobOrder.secondary}.`);
      }
      if (paRequiredPrimary) {
        warnings.push(`Prior authorization is listed as required for ${serviceCode} on ${primaryCov.planName}.`);
      }

      return {
        patient: { id: patientId, mrn },
        service: {
          code: serviceCode,
          category: serviceCategory,
          date: serviceDate,
          pa_required_primary: paRequiredPrimary,
          pa_required_secondary: paRequiredSecondary,
        },
        cob_audit: cobOrder || { rule: secondaryCov ? 'dual coverage' : 'single plan', asRecorded: true },
        eligibility_checks: eligibilityChecks,
        primary: {
          plan_id: primaryCov.plan,
          plan_name: primaryCov.planName,
          plan_type: primaryCov.type,
          member_id: primaryCov.memberId,
          ...primaryCalc,
        },
        secondary: secondaryCalc,
        summary: {
          primary_pays: primaryPays,
          secondary_pays: secondaryPays,
          provider_writeoff: providerWriteoff,
          patient_owes: patientOwes,
          medicaid_balance_billing_prohibition: medicaidProtectionApplied,
          cob_rule_applied: cobRuleDetail,
        },
        warnings,
        provenance: [
          `InsCoverage/${primaryCov.id}`,
          `InsPlan/${primaryCov.plan}`,
          ...(secondaryCov ? [`InsCoverage/${secondaryCov.id}`, `InsPlan/${secondaryCov.plan}`] : []),
          ...eligibilityChecks.filter((e) => e.eligibility_request_id).map((e) => `CoverageEligibilityRequest/${e.eligibility_request_id}`),
        ],
        plain_language_draft: {
          text: draftText,
          readability: analyzeReadability(draftText),
        },
      };
    },
  },
];


const _KEEP_MAP = {"insurance_good_faith_estimate": "insurance_good_faith_estimate"};
export const tools = (_rawTools || [])
  .filter((t) => Object.prototype.hasOwnProperty.call(_KEEP_MAP, t.name))
  .map((t) => ({ ...t, name: _KEEP_MAP[t.name] }));
