import type {
  CanonicalOperationalStageCode,
  ResolvedOperationalStage,
} from './currentStageResolver.js';

export type StageQualificationCategory = 'HOT' | 'WARM' | 'COLD' | 'COMPLETED';
export type StageQualificationPercentageValue = 0 | 10 | 20 | 30 | 40 | 50 | 60 | 80 | 100;
export type StageQualificationActivePercentageValue = 0 | 10 | 20 | 30 | 40 | 50 | 60 | 80;
export type StageQualificationPercentageLabel =
  | '0%'
  | '10%'
  | '20%'
  | '30%'
  | '40%'
  | '50%'
  | '60%'
  | '80%'
  | '100%';

export interface StageQualificationEntry {
  stageCode: CanonicalOperationalStageCode;
  percentage: StageQualificationPercentageValue;
  percentageLabel: StageQualificationPercentageLabel;
  category: StageQualificationCategory;
  stageLabel: string;
}

/**
 * Active Lead Qualification Matrix columns (0%–80%, NO 5% column).
 * Completed Deals (100%) are reported separately under category='COMPLETED'.
 */
export const QUALIFICATION_MATRIX_ACTIVE_PERCENT_VALUES: readonly StageQualificationActivePercentageValue[] =
  [0, 10, 20, 30, 40, 50, 60, 80] as const;

export const QUALIFICATION_MATRIX_ACTIVE_PERCENTAGES: readonly StageQualificationPercentageLabel[] =
  ['0%', '10%', '20%', '30%', '40%', '50%', '60%', '80%'] as const;

export const QUALIFICATION_MATRIX_ALL_PERCENT_VALUES: readonly StageQualificationPercentageValue[] =
  [0, 10, 20, 30, 40, 50, 60, 80, 100] as const;

/**
 * Authoritative Current Stage -> Lead Qualification mapping.
 *
 * Strictly explicit (NEVER percentage-threshold based alone):
 *  - Meeting Done (40%) is intentionally HOT.
 *  - Site Visit Planned (50%) is intentionally WARM.
 *
 * Rejected/terminal non-converted stages and DNC are excluded (return null).
 */
export const STAGE_TO_QUALIFICATION_MAP: Partial<
  Record<CanonicalOperationalStageCode, StageQualificationEntry>
> = {
  NEW_LEAD: {
    stageCode: 'NEW_LEAD',
    percentage: 0,
    percentageLabel: '0%',
    category: 'COLD',
    stageLabel: 'New Lead',
  },
  CONNECTED: {
    stageCode: 'CONNECTED',
    percentage: 10,
    percentageLabel: '10%',
    category: 'COLD',
    stageLabel: 'Connected & Discussed',
  },
  DETAILS_SHARED: {
    stageCode: 'DETAILS_SHARED',
    percentage: 20,
    percentageLabel: '20%',
    category: 'WARM',
    stageLabel: 'Details Shared',
  },
  MEETING_PLAN: {
    stageCode: 'MEETING_PLAN',
    percentage: 30,
    percentageLabel: '30%',
    category: 'WARM',
    stageLabel: 'Meeting Planned',
  },
  MEETING_DONE: {
    stageCode: 'MEETING_DONE',
    percentage: 40,
    percentageLabel: '40%',
    category: 'HOT',
    stageLabel: 'Meeting Done',
  },
  SITE_VISIT_PLAN: {
    stageCode: 'SITE_VISIT_PLAN',
    percentage: 50,
    percentageLabel: '50%',
    category: 'WARM',
    stageLabel: 'Site Visit Planned',
  },
  SITE_VISIT_COMPLETED: {
    stageCode: 'SITE_VISIT_COMPLETED',
    percentage: 60,
    percentageLabel: '60%',
    category: 'HOT',
    stageLabel: 'Site Visit Done',
  },
  NEGOTIATION: {
    stageCode: 'NEGOTIATION',
    percentage: 80,
    percentageLabel: '80%',
    category: 'HOT',
    stageLabel: 'Negotiation',
  },
  DEAL_DONE: {
    stageCode: 'DEAL_DONE',
    percentage: 100,
    percentageLabel: '100%',
    category: 'COMPLETED',
    stageLabel: 'Deal Done',
  },
};

export const ALLOWED_QUALIFICATION_PERCENTAGES: readonly StageQualificationPercentageValue[] =
  [0, 10, 20, 30, 40, 50, 60, 80, 100] as const;

/**
 * Pure single-source-of-truth qualification mapper.
 *
 * Accepts ONLY the canonical resolved Current Operational Stage code.
 * NEVER reads interaction outcomes, journey progress, legacy percentages,
 * follow-up dates, task statuses, or raw database FOLLOW_UP values.
 *
 * Explicit mapping (NOT percentage-threshold based):
 *  - NEW_LEAD             ->   0% COLD
 *  - CONNECTED            ->  10% COLD
 *  - DETAILS_SHARED       ->  20% WARM
 *  - MEETING_PLAN         ->  30% WARM
 *  - MEETING_DONE         ->  40% HOT  (intentional)
 *  - SITE_VISIT_PLAN      ->  50% WARM (intentional)
 *  - SITE_VISIT_COMPLETED ->  60% HOT
 *  - NEGOTIATION          ->  80% HOT
 *  - DEAL_DONE            -> 100% COMPLETED
 *
 * Rejected, DNC, raw FOLLOW_UP, and unknown stage codes return null.
 */
export function getQualificationByCurrentStage(
  resolvedStageCode: CanonicalOperationalStageCode | string | null | undefined,
): StageQualificationEntry | null {
  if (!resolvedStageCode) return null;
  const normalized = String(resolvedStageCode)
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "_") as CanonicalOperationalStageCode;
  return STAGE_TO_QUALIFICATION_MAP[normalized] ?? null;
}

export function resolveQualificationFromStage(
  resolved:
    | Pick<ResolvedOperationalStage, 'stageCode' | 'isRejected' | 'parentCategory'>
    | null
    | undefined,
): StageQualificationEntry | null {
  if (!resolved) return null;
  if (
    resolved.isRejected ||
    resolved.parentCategory === 'REJECTED' ||
    resolved.parentCategory === 'DNC' ||
    resolved.stageCode === 'DNC'
  ) {
    return null;
  }
  return getQualificationByCurrentStage(resolved.stageCode);
}

export function isStageCodeExcludedFromQualification(
  resolved:
    | Pick<ResolvedOperationalStage, 'stageCode' | 'isRejected' | 'parentCategory'>
    | null
    | undefined,
): boolean {
  return resolveQualificationFromStage(resolved) === null;
}
