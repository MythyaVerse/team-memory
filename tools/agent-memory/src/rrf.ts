export interface RankedRow {
  id: string;
  score: number;
  [key: string]: unknown;
}

export interface ArmConfig {
  weight?: number;
}

export interface FusedRow extends Omit<RankedRow, "score"> {
  rrf_score: number;
  rrf_raw: number;
  vector_rank?: number;
  keyword_rank?: number;
  anchor_rank?: number;
}

export const BASE_K = 60;

export function rrfFuse(
  vectorRows: RankedRow[],
  keywordRows: RankedRow[],
  armConfigs: [ArmConfig?, ArmConfig?, ArmConfig?] = [],
  anchorRows: RankedRow[] = []
): FusedRow[] {
  const vWeight = armConfigs[0]?.weight ?? 1.0;
  const kWeight = armConfigs[1]?.weight ?? 1.0;
  const aWeight = armConfigs[2]?.weight ?? 1.0;

  const kVector  = BASE_K / Math.max(vWeight, 0.01);
  const kKeyword = BASE_K / Math.max(kWeight, 0.01);
  const kAnchor  = BASE_K / Math.max(aWeight, 0.01);

  const acc = new Map<string, {
    row: RankedRow;
    rrf_raw: number;
    vector_rank?: number;
    keyword_rank?: number;
    anchor_rank?: number;
  }>();

  for (let i = 0; i < vectorRows.length; i++) {
    const row = vectorRows[i];
    const rank = i + 1;
    const contrib = 1.0 / (kVector + rank);
    const existing = acc.get(row.id);
    if (existing) {
      existing.rrf_raw += contrib;
      existing.vector_rank = rank;
    } else {
      acc.set(row.id, { row, rrf_raw: contrib, vector_rank: rank });
    }
  }

  for (let i = 0; i < keywordRows.length; i++) {
    const row = keywordRows[i];
    const rank = i + 1;
    const contrib = 1.0 / (kKeyword + rank);
    const existing = acc.get(row.id);
    if (existing) {
      existing.rrf_raw += contrib;
      existing.keyword_rank = rank;
    } else {
      acc.set(row.id, { row, rrf_raw: contrib, keyword_rank: rank });
    }
  }

  for (let i = 0; i < anchorRows.length; i++) {
    const row = anchorRows[i];
    const rank = i + 1;
    const contrib = 1.0 / (kAnchor + rank);
    const existing = acc.get(row.id);
    if (existing) {
      existing.rrf_raw += contrib;
      existing.anchor_rank = rank;
    } else {
      acc.set(row.id, { row, rrf_raw: contrib, anchor_rank: rank });
    }
  }

  if (acc.size === 0) return [];

  let maxRaw = 0;
  for (const entry of acc.values()) {
    if (entry.rrf_raw > maxRaw) maxRaw = entry.rrf_raw;
  }

  const fused: FusedRow[] = [];
  for (const { row, rrf_raw, vector_rank, keyword_rank, anchor_rank } of acc.values()) {
    const rrf_score = maxRaw > 0 ? rrf_raw / maxRaw : 0;
    const { score: _score, ...rest } = row;
    fused.push({
      ...rest,
      rrf_score,
      rrf_raw,
      ...(vector_rank  !== undefined ? { vector_rank }  : {}),
      ...(keyword_rank !== undefined ? { keyword_rank } : {}),
      ...(anchor_rank  !== undefined ? { anchor_rank }  : {}),
    });
  }

  fused.sort((a, b) => b.rrf_score - a.rrf_score);
  return fused;
}

export interface HalfLifeEntry {
  halflife: number;
  coeff: number;
}

export const HALF_LIFE_MAP: Record<string, HalfLifeEntry> = {
  episodic:   { halflife: 14,  coeff: 1.5 },
  semantic:   { halflife: 180, coeff: 0.4 },
  procedural: { halflife: 0,   coeff: 0.0 },
};

export const DEFAULT_HALF_LIFE: HalfLifeEntry = { halflife: 90, coeff: 0.5 };

export function computeRecencyBoostFactor(
  memoryType: string,
  daysOld: number,
  importance: number
): number {
  const { halflife, coeff } = HALF_LIFE_MAP[memoryType] ?? DEFAULT_HALF_LIFE;
  if (halflife === 0) return 1.0;
  const recencyFactor = coeff * halflife / (halflife + Math.max(0, daysOld));
  return 1.0 + Math.max(0, importance) * recencyFactor;
}

export const SOURCE_TIER_FACTOR: Record<string, number> = {
  semantic:   1.2,
  procedural: 1.0,
  episodic:   1.0,
};

export function getSourceTierFactor(memoryType: string): number {
  return SOURCE_TIER_FACTOR[memoryType] ?? 1.0;
}

export const UNREAD_DECAY_AFTER_DAYS = 60;
export const UNREAD_DECAY_FACTOR = 0.8;

export function unreadDecayFactor(
  memoryType: string,
  daysOld: number,
  retrievalCount: number,
  lastRetrievedAt: unknown
): number {
  if (memoryType !== "episodic" && memoryType !== "semantic") return 1.0;
  if (retrievalCount > 0 || lastRetrievedAt != null) return 1.0;
  return daysOld > UNREAD_DECAY_AFTER_DAYS ? UNREAD_DECAY_FACTOR : 1.0;
}

export function salienceBoostFactor(salience: number): number {
  const s = Math.max(0, Number.isFinite(salience) ? salience : 0);
  return 1.0 + 0.15 * Math.log(1 + s);
}
