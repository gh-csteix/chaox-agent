import {
  dateKeyInUtcCalendar,
  generateRequestId,
  localDateKey,
  localDateTimeParts,
  matchesDateRange,
  matchesQuery,
  normalizePagination,
  paginate,
  rankFuzzyMatches,
  requireNonEmptyString,
  resolveBxTimestamp,
  safeJsonParse
} from "./store-helpers.js";
import { AppStateRow, parsePolicyFromRow } from "./store-helpers.js";
import {
  AgentAppID,
  BxCatalog,
  BxExerciseInfo,
  BxFoodRecord,
  BxSetGroup,
  BxSetRecord,
  BxSkinProduct,
  BxSkinRecord,
  BxSleepNight,
  BxToiletKind,
  BxToiletRecord,
  BxWorkoutRecord,
  InboxEnvelope,
  PermissionAction,
  PermissionPolicy,
  Receipt
} from "./types.js";

export const VALID_MEAL_TYPES = new Set(["breakfast", "lunch", "dinner", "snack"]);
export const VALID_SKIN_PRODUCTS = new Set(["sunscreen", "moisturizer", "bodyLotion", "medicine", "other"]);
export const VALID_TOILET_KINDS = new Set(["bowel", "urination"]);
export const BX_MAX_NAME_LENGTH = 2000;
export const BX_MAX_NOTE_LENGTH = 4000;
export const BX_MAX_PAYLOAD_ITEMS = 50;

export interface BxStoreContext {
  assertReadAccess?(app: AgentAppID): Promise<{ row: AppStateRow | null; policy: PermissionPolicy | null }>;
  assertDomainReadAllowed(app: AgentAppID, domain: string): Promise<void>;
  assertActionAllowed(app: AgentAppID, action: PermissionAction, domain: string): Promise<AppStateRow>;
  assertActionDomainAllowed?(app: AgentAppID, domain: string): Promise<void>;
  readDataset<T>(app: AgentAppID, domain: string): Promise<T[] | null>;
  readAppTimeZone?(app: AgentAppID): Promise<string | undefined>;
  readAppCatalog?<T>(app: AgentAppID): Promise<T | null>;
  listPendingEnvelopes(app: AgentAppID): Promise<InboxEnvelope[]>;
  lookupReceiptByRequestId?(app: AgentAppID, requestId: string): Promise<Receipt | null>;
  findPendingEnvelope?(app: AgentAppID, requestId: string): Promise<InboxEnvelope | null>;
  updatePendingEnvelopePayload?(app: AgentAppID, requestId: string, payload: Record<string, unknown>): Promise<void>;
  deletePendingEnvelope?(app: AgentAppID, requestId: string): Promise<boolean>;
  enqueueInbox(
    app: AgentAppID,
    op: string,
    requestId: string,
    client: string | undefined,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
}

function validateSetGroups(raw: unknown): BxSetGroup[] {
  if (!Array.isArray(raw)) {
    throw new Error("'setGroups' must be an array of { reps, sets, weightKg? }.");
  }
  if (raw.length > BX_MAX_PAYLOAD_ITEMS) {
    throw new Error(`'setGroups' exceeds maximum of ${BX_MAX_PAYLOAD_ITEMS} items.`);
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object") {
      throw new Error(`setGroups[${idx}] must be an object.`);
    }
    const obj = item as Record<string, unknown>;
    const reps = Number(obj.reps);
    const sets = Number(obj.sets);
    if (!Number.isInteger(reps) || reps < 1 || reps > 100) {
      throw new Error(`setGroups[${idx}].reps must be an integer between 1 and 100.`);
    }
    if (!Number.isInteger(sets) || sets < 1 || sets > 20) {
      throw new Error(`setGroups[${idx}].sets must be an integer between 1 and 20.`);
    }
    const out: BxSetGroup = { reps, sets };
    const weightRaw = obj.weightKg ?? obj.weight;
    if (weightRaw !== undefined && weightRaw !== null) {
      const weightKg = Number(weightRaw);
      if (!Number.isFinite(weightKg) || weightKg < 0.01 || weightKg > 999) {
        throw new Error(`setGroups[${idx}].weightKg must be between 0.01 and 999.`);
      }
      out.weightKg = Math.round(weightKg * 100) / 100;
    }
    return out;
  });
}

function validateRawSets(raw: unknown): BxSetRecord[] {
  if (!Array.isArray(raw)) {
    throw new Error("'sets' must be an array of set records.");
  }
  if (raw.length > BX_MAX_PAYLOAD_ITEMS) {
    throw new Error(`'sets' exceeds maximum of ${BX_MAX_PAYLOAD_ITEMS} items.`);
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object") {
      throw new Error(`sets[${idx}] must be an object.`);
    }
    const obj = item as Record<string, unknown>;
    const out: BxSetRecord = {};
    if (obj.reps !== undefined && obj.reps !== null) {
      const reps = Number(obj.reps);
      if (!Number.isInteger(reps) || reps < 1 || reps > 100) {
        throw new Error(`sets[${idx}].reps must be an integer 1..100.`);
      }
      out.reps = reps;
    }
    const weightRaw = obj.weightKg ?? obj.weight;
    if (weightRaw !== undefined && weightRaw !== null) {
      const weightKg = Number(weightRaw);
      if (!Number.isFinite(weightKg) || weightKg < 0.01 || weightKg > 999) {
        throw new Error(`sets[${idx}].weightKg must be 0.01..999.`);
      }
      out.weightKg = Math.round(weightKg * 100) / 100;
    }
    if (obj.rpe !== undefined && obj.rpe !== null) {
      const rpe = Number(obj.rpe);
      if (!Number.isFinite(rpe) || rpe < 1 || rpe > 10) {
        throw new Error(`sets[${idx}].rpe must be between 1 and 10.`);
      }
      out.rpe = Math.round(rpe * 10) / 10;
    }
    if (obj.durationSeconds !== undefined && obj.durationSeconds !== null) {
      const duration = Number(obj.durationSeconds);
      if (!Number.isFinite(duration) || duration <= 0) {
        throw new Error(`sets[${idx}].durationSeconds must be > 0.`);
      }
      out.durationSeconds = Math.round(duration * 10) / 10;
    }
    return out;
  });
}

function resolveExerciseHint(
  query: string,
  exercises: BxExerciseInfo[] | null
): BxExerciseInfo | undefined {
  const norm = query.trim().toLowerCase();
  if (!norm || !exercises?.length) return undefined;
  return (
    exercises.find((ex) => ex.id.toLowerCase() === norm || ex.key.toLowerCase() === norm) ??
    exercises.find(
      (ex) =>
        ex.nameZh.toLowerCase() === norm ||
        ex.nameEn.toLowerCase() === norm ||
        (ex.aliases ?? []).some((a) => a.toLowerCase() === norm)
    )
  );
}

function suggestExercises(
  query: string,
  exercises: BxExerciseInfo[] | null,
  maxResults = 5
): Array<{ key: string; nameZh: string; nameEn: string; equipment: string[] }> {
  if (!exercises?.length) return [];
  const labelToEx = new Map<string, BxExerciseInfo>();
  const labels: string[] = [];
  for (const ex of exercises) {
    const label = [ex.key, ex.nameZh, ex.nameEn, ...(ex.aliases ?? [])].join(" | ");
    labelToEx.set(label, ex);
    labels.push(label);
  }
  return rankFuzzyMatches(query, labels, maxResults)
    .map((label) => labelToEx.get(label))
    .filter((ex): ex is BxExerciseInfo => ex !== undefined)
    .map((ex) => ({
      key: ex.key,
      nameZh: ex.nameZh,
      nameEn: ex.nameEn,
      equipment: ex.equipment
    }));
}

function computeExerciseSetStats(ex: {
  setGroups?: BxSetGroup[];
  totalSets?: number;
  totalVolumeKg?: number;
}): { sets: number; volumeKg: number } {
  if (Array.isArray(ex.setGroups) && ex.setGroups.length > 0) {
    let sets = 0;
    let volumeKg = 0;
    for (const g of ex.setGroups) {
      const s = Number(g.sets ?? 0);
      const r = Number(g.reps ?? 0);
      const w = Number(g.weightKg ?? 0);
      sets += s;
      if (w > 0 && r > 0 && s > 0) {
        volumeKg += s * r * w;
      }
    }
    return { sets, volumeKg };
  }
  return {
    sets: Number(ex.totalSets ?? 0),
    volumeKg: Number(ex.totalVolumeKg ?? 0)
  };
}

function attachBxLocalTime(
  result: Record<string, unknown>,
  recordedAt: string | undefined,
  timeZone: string | undefined
): Record<string, unknown> {
  if (!recordedAt) return result;
  const meta = localDateTimeParts(recordedAt, timeZone);
  if (!meta) return result;
  return {
    ...result,
    resolvedLocalTime: {
      recordedAt,
      localDate: meta.localDate,
      localTime: meta.localTime,
      timeZoneIdentifier: timeZone ?? "UTC"
    }
  };
}

function validateBxRequiredText(raw: unknown, field: string, maxLength: number): string {
  const trimmed = requireNonEmptyString(raw, field);
  if (Array.from(trimmed).length > maxLength) {
    throw new Error(`BX '${field}' exceeds maximum length of ${maxLength} characters.`);
  }
  return trimmed;
}

function validateBxOptionalText(raw: unknown, field: string, maxLength: number): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new Error(`BX '${field}' must be a string.`);
  }
  const trimmed = raw.trim();
  if (Array.from(trimmed).length > maxLength) {
    throw new Error(`BX '${field}' exceeds maximum length of ${maxLength} characters.`);
  }
  return trimmed;
}

function validateWorkoutDate(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new Error("BX 'workoutDate' must be a YYYY-MM-DD string.");
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid 'workoutDate' '${trimmed}'. Expected YYYY-MM-DD.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date for 'workoutDate': '${trimmed}'.`);
  }
  return trimmed;
}

const BX_MEAL_PREFIXES = [
  "早餐：", "早餐:", "午餐：", "午餐:", "晚餐：", "晚餐:",
  "加餐：", "加餐:", "宵夜：", "宵夜:",
  "Breakfast:", "Lunch:", "Dinner:", "Snack:"
];
const BX_SCENE_MARKERS = ["桌垫", "机械键盘", "办公桌", "一次性浅色"];
const BX_META_MARKERS = [
  "视觉估算", "热量估算", "据转述", "非官方营养",
  "非称重", "热量中位", "visual estimate", "rough estimate"
];

function stripBxMealPrefix(text: string): string {
  const lower = text.toLowerCase();
  for (const prefix of BX_MEAL_PREFIXES) {
    if (lower.startsWith(prefix.toLowerCase())) {
      return text.slice(prefix.length).trim();
    }
  }
  return text;
}

function splitBxClauses(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  for (const ch of text) {
    if (ch === "(" || ch === "（" || ch === "【" || ch === "「") {
      depth += 1;
      current += ch;
    } else if (ch === ")" || ch === "）" || ch === "】" || ch === "」") {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === "\n") {
      const t = current.trim();
      if (t) parts.push(t);
      current = "";
      depth = 0;
    } else if (depth === 0 && (ch === "。" || ch === "；" || ch === ";")) {
      const t = current.trim();
      if (t) parts.push(t);
      current = "";
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) parts.push(tail);
  return parts;
}

function stripTrailingMetaParenthetical(text: string): string {
  const pairs: Array<[string, string]> = [["（", "）"], ["(", ")"]];
  for (const [open, close] of pairs) {
    if (!text.endsWith(close)) continue;
    let depth = 0;
    let startIdx = -1;
    for (let i = text.length - 1; i >= 0; i -= 1) {
      if (text[i] === close) depth += 1;
      else if (text[i] === open) {
        depth -= 1;
        if (depth === 0) {
          startIdx = i;
          break;
        }
      }
    }
    if (startIdx >= 0) {
      const inner = text.slice(startIdx + 1, text.length - 1).toLowerCase();
      if (BX_META_MARKERS.some((marker) => inner.includes(marker.toLowerCase()))) {
        return text.slice(0, startIdx).trim();
      }
    }
  }
  return text;
}

function stripLongParentheticals(text: string, minInnerLength: number): string {
  let output = "";
  let buffer = "";
  let depth = 0;
  for (const ch of text) {
    if (ch === "(" || ch === "（") {
      buffer = depth === 0 ? ch : buffer + ch;
      depth += 1;
    } else if ((ch === ")" || ch === "）") && depth > 0) {
      depth -= 1;
      buffer += ch;
      if (depth === 0) {
        if (Array.from(buffer).length - 2 < minInnerLength) {
          output += buffer;
        }
        buffer = "";
      }
    } else if (depth > 0) {
      buffer += ch;
    } else {
      output += ch;
    }
  }
  if (buffer) output += buffer;
  return output;
}

function cleanBxHeadline(raw: string): string {
  let result = stripTrailingMetaParenthetical(raw);
  if (Array.from(result).length > 26) {
    result = stripLongParentheticals(result, 6);
  }
  result = result.replace(/^[\s。；;,，]+|[\s。；;,，]+$/g, "");
  const chars = Array.from(result);
  if (chars.length > 56) {
    return `${chars.slice(0, 54).join("").trim()}…`;
  }
  return result;
}

function extractBxOrderTitle(text: string): string | undefined {
  for (const marker of ["品名是「", "订单为「"]) {
    const start = text.indexOf(marker);
    if (start !== -1) {
      const rest = text.slice(start + marker.length);
      const end = rest.indexOf("」");
      if (end !== -1) {
        const candidate = rest.slice(0, end).trim();
        if (candidate) return candidate;
      }
    }
  }
  const orderIdx = text.indexOf("订单为");
  if (orderIdx !== -1) {
    const rest = text.slice(orderIdx + "订单为".length);
    const firstClause = splitBxClauses(rest)[0] ?? rest;
    const cleaned = firstClause.replace(/【热销】/g, "").trim();
    if (cleaned) return cleanBxHeadline(cleaned);
  }
  return undefined;
}

function pickNonSceneClause(stripped: string): string | undefined {
  const clauses = splitBxClauses(stripped);
  const first = clauses[0] ?? stripped;
  if (!BX_SCENE_MARKERS.some((marker) => first.includes(marker))) {
    return first;
  }
  const orderTitle = extractBxOrderTitle(stripped);
  if (orderTitle) return orderTitle;
  const nonScene = clauses.slice(1).filter((clause) => !BX_SCENE_MARKERS.some((m) => clause.includes(m)));
  return (
    nonScene.find((clause) => {
      const bare = stripTrailingMetaParenthetical(clause).toLowerCase();
      return !BX_META_MARKERS.some((m) => bare.includes(m.toLowerCase()));
    }) ??
    nonScene[0] ??
    first
  );
}

export function deriveBxHeadline(name: string, note?: string | null, fallback = ""): string {
  const rawName = name.trim();
  const rawNote = note?.trim() ?? "";
  if (!rawNote) {
    const sep = rawName.indexOf("\n\n");
    if (sep !== -1) {
      const head = rawName.slice(0, sep).trim();
      const tail = rawName.slice(sep + 2).trim();
      if (head && tail) {
        return deriveBxHeadline(head, tail, fallback);
      }
    }
  }
  const stripped = stripBxMealPrefix(rawName);
  if (!stripped) return fallback;
  const chosen = pickNonSceneClause(stripped) ?? stripped;
  return cleanBxHeadline(chosen) || fallback;
}

export function extractBxInlineNote(name: string, explicitNote?: string | null): string | null {
  const trimmedNote = explicitNote?.trim() ?? "";
  if (trimmedNote) return trimmedNote;
  const trimmedName = name.trim();
  const sep = trimmedName.indexOf("\n\n");
  if (sep !== -1) {
    const head = trimmedName.slice(0, sep).trim();
    const tail = trimmedName.slice(sep + 2).trim();
    if (head && tail) return tail;
  }
  return null;
}

function normalizeBxFoodRecord(item: BxFoodRecord): BxFoodRecord {
  const headline = item.headline?.trim() ? item.headline.trim() : deriveBxHeadline(item.name, item.note);
  const note = extractBxInlineNote(item.name, item.note);
  return {
    ...item,
    headline,
    note
  };
}

function normalizeBxSkinRecord(item: BxSkinRecord): BxSkinRecord {
  const fallback = item.product || "";
  const headline = item.headline?.trim() ? item.headline.trim() : deriveBxHeadline(item.name, item.note, fallback);
  const note = extractBxInlineNote(item.name, item.note);
  return {
    ...item,
    headline,
    note
  };
}

type SetsToken =
  | { kind: "number"; value: number; start: number }
  | { kind: "weight"; kg: number; start: number }
  | { kind: "times"; start: number }
  | { kind: "sets"; start: number }
  | { kind: "reps"; start: number }
  | { kind: "other"; start: number };

const WEIGHT_UNITS: Array<[string, number]> = [
  ["kgs", 1],
  ["kg", 1],
  ["公斤", 1],
  ["千克", 1],
  ["lbs", 0.45359237],
  ["lb", 0.45359237],
  ["磅", 0.45359237]
];

function toHalfWidthAscii(input: string): string {
  let out = "";
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCharCode(code - 0xfee0);
    } else if (code === 0x3000) {
      out += " ";
    } else {
      out += ch;
    }
  }
  return out;
}

function matchWeightUnit(chars: string[], pos: number): { kgPerUnit: number; end: number } | undefined {
  let start = pos;
  while (start < chars.length && chars[start] === " ") start += 1;
  for (const [unitName, factor] of WEIGHT_UNITS) {
    const end = start + unitName.length;
    if (end > chars.length) continue;
    if (chars.slice(start, end).join("").toLowerCase() !== unitName) continue;
    if (end < chars.length && /^[A-Za-z]$/.test(chars[end]) && chars[end] !== "x" && chars[end] !== "X") {
      continue;
    }
    return { kgPerUnit: factor, end };
  }
  return undefined;
}

function tokenizeSetsCharacters(chars: string[], strictWeightBounds: boolean): SetsToken[] {
  const tokens: SetsToken[] = [];
  let i = 0;
  const readDigits = (start: number): number => {
    let end = start;
    while (end < chars.length && /^[0-9]$/.test(chars[end])) end += 1;
    return end;
  };
  while (i < chars.length) {
    const ch = chars[i];
    if (/^[0-9]$/.test(ch)) {
      const end = readDigits(i);
      let fractionEnd = end;
      const hasDot = end + 1 < chars.length && chars[end] === "." && /^[0-9]$/.test(chars[end + 1]);
      if (end + 1 < chars.length && (chars[end] === "." || chars[end] === ",") && /^[0-9]$/.test(chars[end + 1])) {
        fractionEnd = readDigits(end + 1);
      }
      const numText = chars.slice(i, fractionEnd).join("").replace(",", ".");
      const unit = matchWeightUnit(chars, fractionEnd);
      if (unit) {
        const val = Math.round(Number(numText) * unit.kgPerUnit * 100) / 100;
        if (Number.isFinite(val) && val >= 0.01 && val <= 999) {
          tokens.push({ kind: "weight", kg: val, start: i });
          i = unit.end;
          continue;
        }
        if (strictWeightBounds) {
          throw new Error(`Sets weight '${numText}kg' must be between 0.01 and 999 kg.`);
        }
      }
      if (hasDot) {
        tokens.push({ kind: "other", start: i });
        i = fractionEnd;
        continue;
      }
      tokens.push({ kind: "number", value: Number(chars.slice(i, end).join("").slice(0, 4)), start: i });
      i = end;
      continue;
    }
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if ("xX×*✕✖".includes(ch)) tokens.push({ kind: "times", start: i });
    else if (ch === "组") tokens.push({ kind: "sets", start: i });
    else if ("次个下".includes(ch)) tokens.push({ kind: "reps", start: i });
    else tokens.push({ kind: "other", start: i });
    i += 1;
  }
  return tokens;
}

function readSetGroupToken(
  tokens: SetsToken[],
  index: number
): { reps: number; sets: number; next: number } | undefined {
  const at = (pos: number): SetsToken | undefined => (pos < tokens.length ? tokens[pos] : undefined);
  const num = (pos: number): number | undefined => {
    const t = at(pos);
    return t?.kind === "number" ? t.value : undefined;
  };
  const first = num(index);
  if (first === undefined) return undefined;
  let next = index + 1;
  if (at(next)?.kind === "sets") {
    next += 1;
    if (at(next)?.kind === "times") next += 1;
    const reps = num(next);
    if (reps === undefined) return undefined;
    next += 1;
    if (at(next)?.kind === "reps") next += 1;
    return { reps, sets: first, next };
  }
  const saysReps = at(next)?.kind === "reps";
  if (saysReps) next += 1;
  const setsAfterTimes = num(next + 1);
  if (at(next)?.kind === "times" && setsAfterTimes !== undefined) {
    next += 2;
    if (at(next)?.kind === "sets") next += 1;
    return { reps: first, sets: setsAfterTimes, next };
  }
  const directSets = num(next);
  if (saysReps && directSets !== undefined && at(next + 1)?.kind === "sets") {
    return { reps: first, sets: directSets, next: next + 2 };
  }
  return undefined;
}

function splitAtSets(line: string, strictMode: boolean): { name: string; groups: BxSetGroup[] } {
  const chars = Array.from(line);
  const tokens = tokenizeSetsCharacters(chars, strictMode);
  const items: Array<{ group?: BxSetGroup; weightKg?: number; start: number }> = [];
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok.kind === "weight") {
      items.push({ weightKg: tok.kg, start: tok.start });
      idx += 1;
      if (idx < tokens.length && tokens[idx].kind === "times") idx += 1;
    } else {
      const found = readSetGroupToken(tokens, idx);
      if (found) {
        const inRange =
          Number.isInteger(found.reps) &&
          found.reps >= 1 &&
          found.reps <= 100 &&
          Number.isInteger(found.sets) &&
          found.sets >= 1 &&
          found.sets <= 20;
        if (!inRange && strictMode) {
          throw new Error(
            `Invalid set group '${found.reps}x${found.sets}': reps must be 1..100 and sets must be 1..20.`
          );
        }
        if (inRange) {
          items.push({ group: { reps: found.reps, sets: found.sets }, start: tok.start });
          idx = found.next;
          continue;
        }
      }
      idx += 1;
    }
  }
  const firstGroupIdx = items.findIndex((item) => item.group !== undefined);
  if (firstGroupIdx === -1) {
    return { name: line, groups: [] };
  }
  let leadingWeightStart: number | undefined;
  for (let p = firstGroupIdx - 1; p >= 0; p -= 1) {
    if (items[p].weightKg !== undefined) {
      leadingWeightStart = items[p].start;
    }
  }
  const hasLeading = leadingWeightStart !== undefined;
  const nameEnd = leadingWeightStart ?? items[firstGroupIdx].start;
  const lastNonEmpty = items[items.length - 1];
  const trailing = !hasLeading && lastNonEmpty?.weightKg !== undefined;

  const groups: BxSetGroup[] = [];
  if (!trailing) {
    let currentWeight: number | undefined;
    for (const item of items) {
      if (item.weightKg !== undefined) currentWeight = item.weightKg;
      else if (item.group) {
        groups.push(currentWeight !== undefined ? { ...item.group, weightKg: currentWeight } : { ...item.group });
      }
    }
  } else {
    let unweighedIndices: number[] = [];
    for (const item of items) {
      if (item.weightKg !== undefined) {
        for (const gIdx of unweighedIndices) {
          groups[gIdx].weightKg = item.weightKg;
        }
        unweighedIndices = [];
      } else if (item.group) {
        unweighedIndices.push(groups.length);
        groups.push({ ...item.group });
      }
    }
  }

  return { name: chars.slice(0, nameEnd).join(""), groups };
}

export function parseBxSetsShorthand(raw: string): BxSetGroup[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const normalized = toHalfWidthAscii(trimmed);
  const { groups } = splitAtSets(normalized, true);
  if (groups.length === 0) {
    throw new Error(`Unable to parse sets shorthand '${trimmed}'. Expected formats like '60kg 8x3', '15x3', or '12次3组'.`);
  }
  return validateSetGroups(groups);
}

function stripWorkoutListMarker(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed) return "";
  if ("-•·*".includes(trimmed[0])) {
    return trimmed.slice(1).trim();
  }
  const numbered = /^(\d+)[.)、:](.*)$/.exec(trimmed);
  if (numbered) {
    return numbered[2].trim();
  }
  return trimmed;
}

function splitBracketedExerciseNames(raw: string): { main: string; notes: string[] } {
  let main = "";
  const notes: string[] = [];
  let buf = "";
  let depth = 0;
  for (const ch of raw) {
    if ("([【".includes(ch)) {
      if (depth === 0) buf = "";
      else buf += ch;
      depth += 1;
    } else if (")]】".includes(ch) && depth > 0) {
      depth -= 1;
      if (depth === 0) {
        const cleaned = buf.trim();
        if (cleaned) notes.push(cleaned);
        buf = "";
      } else {
        buf += ch;
      }
    } else if (depth > 0) {
      buf += ch;
    } else {
      main += ch;
    }
  }
  return { main: main.trim(), notes };
}

function parseBxWorkoutTextLines(
  text: string,
  catalog: BxExerciseInfo[] | null
): { entries: Array<{ exercise: string; resolved?: BxExerciseInfo; setGroups: BxSetGroup[] }>; unmatched: string[] } {
  const entries: Array<{ exercise: string; resolved?: BxExerciseInfo; setGroups: BxSetGroup[] }> = [];
  const unmatched: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const normalized = toHalfWidthAscii(rawLine).trim();
    if (!normalized) continue;
    if (/^bx-workout$/i.test(normalized) || normalized.startsWith("```")) continue;
    if (/^\|?[\s:-]+(?:\|[\s:-]+)*\|?$/.test(normalized)) continue;

    let namePart: string;
    let groups: BxSetGroup[];
    if (normalized.includes("|")) {
      const parts = normalized.split("|").map((p) => p.trim());
      if (parts[0] === "") parts.shift();
      if (parts[parts.length - 1] === "") parts.pop();
      namePart = parts[0] ?? "";
      const rest = parts.slice(1).join(" ").trim();
      groups = rest ? splitAtSets(rest, false).groups : [];
    } else {
      const split = splitAtSets(normalized, false);
      namePart = split.name;
      groups = split.groups;
    }

    const cleaned = stripWorkoutListMarker(namePart);
    if (Array.from(cleaned.replace(/\s+/g, "")).length < 2) continue;

    const { main, notes } = splitBracketedExerciseNames(cleaned);
    let resolved: BxExerciseInfo | undefined;
    for (const n of notes) {
      resolved = resolveExerciseHint(n, catalog);
      if (resolved) break;
    }
    if (!resolved) {
      resolved = resolveExerciseHint(main || cleaned, catalog) ?? resolveExerciseHint(cleaned, catalog);
    }

    if (groups.length === 0 && !resolved) {
      continue;
    }

    const exerciseKey = resolved?.key ?? cleaned;
    const existing = resolved
      ? entries.find((entry) => entry.resolved?.id === resolved.id)
      : undefined;
    if (existing) {
      existing.setGroups.push(...groups);
    } else {
      entries.push({ exercise: exerciseKey, resolved, setGroups: groups });
      if (!resolved) unmatched.push(cleaned);
    }
  }
  return { entries, unmatched };
}

function isStrengthWorkoutName(name?: string | null): boolean {
  return typeof name === "string" && /(traditional|functional)strengthtraining/i.test(name);
}

function findTargetWorkout(
  workouts: BxWorkoutRecord[],
  target: { workoutId?: string; workoutDate?: string },
  timeZone?: string
): BxWorkoutRecord | undefined {
  const rawId = target.workoutId?.trim();
  if (rawId && rawId.toLowerCase() !== "latest") {
    return workouts.find((w) => w.id.toLowerCase() === rawId.toLowerCase());
  }
  const dateFilter = target.workoutDate?.trim();
  const candidates = workouts
    .filter((w) => !dateFilter || localDateKey(w.start, timeZone) === dateFilter)
    .sort((a, b) => b.start.localeCompare(a.start));
  return (
    candidates.find((w) => isStrengthWorkoutName(w.effectiveActivityName) || isStrengthWorkoutName(w.healthActivityName)) ??
    candidates[0]
  );
}

function resolveFlexibleSetsPayload(
  input: { setGroups?: unknown; setsText?: unknown; sets?: unknown }
): { setGroups?: BxSetGroup[]; setsText?: string; sets?: BxSetRecord[] } {
  if (input.setGroups !== undefined) {
    return { setGroups: validateSetGroups(input.setGroups) };
  }
  if (typeof input.setsText === "string") {
    const trimmed = input.setsText.trim();
    if (trimmed) {
      return { setGroups: parseBxSetsShorthand(trimmed), setsText: trimmed };
    }
    return {};
  }
  if (typeof input.sets === "string") {
    const trimmed = input.sets.trim();
    if (trimmed) {
      return { setGroups: parseBxSetsShorthand(trimmed), setsText: trimmed };
    }
    return {};
  }
  if (input.sets !== undefined) {
    return { sets: validateRawSets(input.sets) };
  }
  return {};
}

function resolveOverlaySetGroups(
  payload: Record<string, unknown>
): BxSetGroup[] {
  if (Array.isArray(payload.setGroups)) return payload.setGroups as BxSetGroup[];
  const rawText =
    typeof payload.setsText === "string"
      ? payload.setsText
      : typeof payload.setsSummary === "string"
        ? payload.setsSummary
        : typeof payload.sets === "string"
          ? payload.sets
          : undefined;
  if (rawText?.trim()) {
    try {
      return parseBxSetsShorthand(rawText);
    } catch {
      return [];
    }
  }
  return [];
}

export class BxOperations {
  constructor(private readonly ctx: BxStoreContext) {}

  // MARK: - Reads

  async listSleep(options: {
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<Record<string, unknown>> {
    await this.ctx.assertDomainReadAllowed("bx", "sleep");
    const dataset = await this.ctx.readDataset<BxSleepNight>("bx", "sleep");
    const all = dataset ?? [];
    const filtered = all.filter((night) => matchesDateRange(night.end ?? night.day, options.from, options.to, night.day));
    const { limit, offset } = normalizePagination(options);
    const page = paginate(filtered, limit, offset);
    const avgAsleep =
      filtered.length > 0
        ? Math.round((filtered.reduce((sum, n) => sum + n.asleepMinutes, 0) / filtered.length) * 10) / 10
        : null;

    return {
      source: "apple_health",
      readOnly: true,
      datasetUploaded: dataset !== null,
      averageAsleepMinutes: avgAsleep,
      ...page
    };
  }

  async listExercises(options: {
    query?: string;
    group?: string;
    equipment?: string;
    limit?: number;
  } = {}): Promise<Record<string, unknown>> {
    await this.ctx.assertDomainReadAllowed("bx", "workouts");
    const dataset = await this.ctx.readDataset<BxExerciseInfo>("bx", "exercises");
    let items = dataset ?? [];
    if (options.group?.trim()) {
      const grp = options.group.trim().toLowerCase();
      items = items.filter((ex) => ex.group.toLowerCase() === grp);
    }
    if (options.equipment?.trim()) {
      const eq = options.equipment.trim().toLowerCase();
      items = items.filter((ex) => ex.equipment.some((e) => e.toLowerCase().includes(eq)));
    }
    if (options.query?.trim()) {
      items = items.filter((ex) =>
        matchesQuery(options.query, [ex.key, ex.nameZh, ex.nameEn, ...(ex.aliases ?? []), ...ex.equipment])
      );
    }
    const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 50), 250));
    const page = paginate(items, limit, 0);
    return {
      datasetUploaded: dataset !== null,
      ...page
    };
  }

  async listFood(options: {
    from?: string;
    to?: string;
    mealType?: string;
    query?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<Record<string, unknown>> {
    await this.ctx.assertDomainReadAllowed("bx", "food");
    const [dataset, pending, timeZone] = await Promise.all([
      this.ctx.readDataset<BxFoodRecord>("bx", "food"),
      this.ctx.listPendingEnvelopes("bx"),
      this.ctx.readAppTimeZone?.("bx") ?? Promise.resolve(undefined)
    ]);
    const items: BxFoodRecord[] = dataset ? dataset.map((item) => ({ ...item })) : [];
    const byId = new Map(items.map((item) => [item.id, item]));

    for (const env of pending) {
      if (env.op === "record_food") {
        const eatenAt = typeof env.payload.recordedAt === "string" ? env.payload.recordedAt : env.createdAt;
        const name = String(env.payload.name ?? "");
        const created: BxFoodRecord = {
          id: `pending:${env.requestId}`,
          eatenAt,
          meal: (env.payload.mealType as BxFoodRecord["meal"]) ?? "snack",
          name,
          note: extractBxInlineNote(name, typeof env.payload.note === "string" ? env.payload.note : null),
          calories: typeof env.payload.calories === "number" ? env.payload.calories : null,
          pendingStatus: "queued_create",
          pendingRequestId: env.requestId
        };
        items.unshift(created);
        byId.set(created.id, created);
      } else if (env.op === "update_food") {
        const target = byId.get(String(env.payload.id ?? ""));
        if (target) {
          if (typeof env.payload.name === "string") target.name = env.payload.name;
          if (env.payload.clearNote === true) target.note = null;
          else if (typeof env.payload.note === "string") target.note = env.payload.note;
          target.headline = undefined;
          if (typeof env.payload.mealType === "string") target.meal = env.payload.mealType as BxFoodRecord["meal"];
          if (env.payload.clearCalories === true) target.calories = null;
          else if (typeof env.payload.calories === "number") target.calories = env.payload.calories;
          if (typeof env.payload.recordedAt === "string") target.eatenAt = env.payload.recordedAt;
          target.pendingStatus = "queued_update";
          target.pendingRequestId = env.requestId;
        }
      } else if (env.op === "delete_food") {
        const target = byId.get(String(env.payload.id ?? ""));
        if (target) {
          target.pendingStatus = "queued_delete";
          target.pendingRequestId = env.requestId;
        }
      }
    }

    const normalized = items.map(normalizeBxFoodRecord);
    let filtered = normalized.filter((item) => matchesDateRange(item.eatenAt, options.from, options.to, undefined, timeZone));
    if (options.mealType?.trim()) {
      const m = options.mealType.trim().toLowerCase();
      filtered = filtered.filter((item) => item.meal.toLowerCase() === m);
    }
    if (options.query?.trim()) {
      filtered = filtered.filter((item) => matchesQuery(options.query, [item.name, item.headline, item.note]));
    }
    filtered.sort((a, b) => b.eatenAt.localeCompare(a.eatenAt));

    let pendingDeleteCount = 0;
    let recordCount = 0;
    let totalCalories = 0;
    let unknownCaloriesCount = 0;
    const byMealType: Record<string, { count: number; totalCalories: number; unknownCaloriesCount: number }> = {};
    const byDate: Record<string, { count: number; totalCalories: number; unknownCaloriesCount: number }> = {};

    for (const item of filtered) {
      if (item.pendingStatus === "queued_delete") {
        pendingDeleteCount += 1;
        continue;
      }
      recordCount += 1;
      const hasCal = typeof item.calories === "number" && Number.isFinite(item.calories);
      const cal = hasCal ? Number(item.calories) : 0;
      if (hasCal) totalCalories += cal;
      else unknownCaloriesCount += 1;

      const mealKey = item.meal || "snack";
      const mealBucket = byMealType[mealKey] ?? { count: 0, totalCalories: 0, unknownCaloriesCount: 0 };
      mealBucket.count += 1;
      if (hasCal) mealBucket.totalCalories = Math.round((mealBucket.totalCalories + cal) * 10) / 10;
      else mealBucket.unknownCaloriesCount += 1;
      byMealType[mealKey] = mealBucket;

      const dateKey = localDateKey(item.eatenAt, timeZone) || item.eatenAt.slice(0, 10);
      if (dateKey) {
        const dateBucket = byDate[dateKey] ?? { count: 0, totalCalories: 0, unknownCaloriesCount: 0 };
        dateBucket.count += 1;
        if (hasCal) dateBucket.totalCalories = Math.round((dateBucket.totalCalories + cal) * 10) / 10;
        else dateBucket.unknownCaloriesCount += 1;
        byDate[dateKey] = dateBucket;
      }
    }

    const { limit, offset } = normalizePagination(options);
    return {
      datasetUploaded: dataset !== null,
      timeZoneIdentifier: timeZone ?? null,
      aggregates: {
        recordCount,
        pendingDeleteCount,
        totalCalories: Math.round(totalCalories * 10) / 10,
        unknownCaloriesCount,
        byMealType,
        byDate
      },
      ...paginate(filtered, limit, offset)
    };
  }

  async listSkin(options: {
    from?: string;
    to?: string;
    product?: string;
    query?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<Record<string, unknown>> {
    await this.ctx.assertDomainReadAllowed("bx", "skin");
    const [dataset, pending, timeZone] = await Promise.all([
      this.ctx.readDataset<BxSkinRecord>("bx", "skin"),
      this.ctx.listPendingEnvelopes("bx"),
      this.ctx.readAppTimeZone?.("bx") ?? Promise.resolve(undefined)
    ]);
    const items: BxSkinRecord[] = dataset ? dataset.map((item) => ({ ...item })) : [];
    const byId = new Map(items.map((item) => [item.id, item]));

    for (const env of pending) {
      if (env.op === "record_skin") {
        const appliedAt = typeof env.payload.recordedAt === "string" ? env.payload.recordedAt : env.createdAt;
        const name = String(env.payload.name ?? "");
        const created: BxSkinRecord = {
          id: `pending:${env.requestId}`,
          appliedAt,
          product: (env.payload.product as BxSkinProduct) ?? "other",
          name,
          note: extractBxInlineNote(name, typeof env.payload.note === "string" ? env.payload.note : null),
          pendingStatus: "queued_create",
          pendingRequestId: env.requestId
        };
        items.unshift(created);
        byId.set(created.id, created);
      } else if (env.op === "update_skin") {
        const target = byId.get(String(env.payload.id ?? ""));
        if (target) {
          if (typeof env.payload.product === "string") target.product = env.payload.product as BxSkinProduct;
          if (typeof env.payload.name === "string") target.name = env.payload.name;
          if (env.payload.clearNote === true) target.note = null;
          else if (typeof env.payload.note === "string") target.note = env.payload.note;
          target.headline = undefined;
          if (typeof env.payload.recordedAt === "string") target.appliedAt = env.payload.recordedAt;
          target.pendingStatus = "queued_update";
          target.pendingRequestId = env.requestId;
        }
      } else if (env.op === "delete_skin") {
        const target = byId.get(String(env.payload.id ?? ""));
        if (target) {
          target.pendingStatus = "queued_delete";
          target.pendingRequestId = env.requestId;
        }
      }
    }

    const normalized = items.map(normalizeBxSkinRecord);
    let filtered = normalized.filter((item) => matchesDateRange(item.appliedAt, options.from, options.to, undefined, timeZone));
    if (options.product?.trim()) {
      const prod = options.product.trim().toLowerCase();
      filtered = filtered.filter((item) => item.product.toLowerCase() === prod);
    }
    if (options.query?.trim()) {
      filtered = filtered.filter((item) => matchesQuery(options.query, [item.name, item.headline, item.note, item.product]));
    }
    filtered.sort((a, b) => b.appliedAt.localeCompare(a.appliedAt));

    const { limit, offset } = normalizePagination(options);
    return {
      datasetUploaded: dataset !== null,
      timeZoneIdentifier: timeZone ?? null,
      ...paginate(filtered, limit, offset)
    };
  }

  async listToilet(options: {
    from?: string;
    to?: string;
    kind?: string;
    stoolType?: number;
    query?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<Record<string, unknown>> {
    await this.ctx.assertDomainReadAllowed("bx", "toilet");
    const [dataset, pending, timeZone] = await Promise.all([
      this.ctx.readDataset<BxToiletRecord>("bx", "toilet"),
      this.ctx.listPendingEnvelopes("bx"),
      this.ctx.readAppTimeZone?.("bx") ?? Promise.resolve(undefined)
    ]);
    const items: BxToiletRecord[] = dataset ? dataset.map((item) => ({ ...item })) : [];
    const byId = new Map(items.map((item) => [item.id, item]));

    for (const env of pending) {
      if (env.op === "record_toilet") {
        const occurredAt = typeof env.payload.recordedAt === "string" ? env.payload.recordedAt : env.createdAt;
        const created: BxToiletRecord = {
          id: `pending:${env.requestId}`,
          occurredAt,
          kind: (env.payload.kind as BxToiletKind) ?? "bowel",
          stoolType: typeof env.payload.stoolType === "number" ? env.payload.stoolType : null,
          note: String(env.payload.note ?? ""),
          pendingStatus: "queued_create",
          pendingRequestId: env.requestId
        };
        items.unshift(created);
        byId.set(created.id, created);
      } else if (env.op === "update_toilet") {
        const target = byId.get(String(env.payload.id ?? ""));
        if (target) {
          if (typeof env.payload.kind === "string") target.kind = env.payload.kind as BxToiletKind;
          if (typeof env.payload.stoolType === "number") target.stoolType = env.payload.stoolType;
          if (target.kind === "urination") target.stoolType = null;
          if (typeof env.payload.note === "string") target.note = env.payload.note;
          if (typeof env.payload.recordedAt === "string") target.occurredAt = env.payload.recordedAt;
          target.pendingStatus = "queued_update";
          target.pendingRequestId = env.requestId;
        }
      } else if (env.op === "delete_toilet") {
        const target = byId.get(String(env.payload.id ?? ""));
        if (target) {
          target.pendingStatus = "queued_delete";
          target.pendingRequestId = env.requestId;
        }
      }
    }

    let filtered = items.filter((item) => matchesDateRange(item.occurredAt, options.from, options.to, undefined, timeZone));
    if (options.kind?.trim()) {
      const k = options.kind.trim().toLowerCase();
      filtered = filtered.filter((item) => item.kind.toLowerCase() === k);
    }
    if (typeof options.stoolType === "number") {
      filtered = filtered.filter((item) => item.stoolType === options.stoolType);
    }
    if (options.query?.trim()) {
      filtered = filtered.filter((item) => matchesQuery(options.query, [item.note]));
    }
    filtered.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));

    const { limit, offset } = normalizePagination(options);
    return {
      datasetUploaded: dataset !== null,
      timeZoneIdentifier: timeZone ?? null,
      ...paginate(filtered, limit, offset)
    };
  }

  private async loadWorkoutsWithOverlay(): Promise<{
    dataset: BxWorkoutRecord[] | null;
    exerciseCatalog: BxExerciseInfo[] | null;
    timeZone: string | undefined;
    workouts: BxWorkoutRecord[];
  }> {
    const [dataset, exerciseCatalog, pending, timeZone] = await Promise.all([
      this.ctx.readDataset<BxWorkoutRecord>("bx", "workouts"),
      this.ctx.readDataset<BxExerciseInfo>("bx", "exercises"),
      this.ctx.listPendingEnvelopes("bx"),
      this.ctx.readAppTimeZone?.("bx") ?? Promise.resolve(undefined)
    ]);
    const workouts: BxWorkoutRecord[] = dataset
      ? dataset.map((w) => ({ ...w, exercises: w.exercises.map((e) => ({ ...e })) }))
      : [];

    const makeOverlayExercise = (
      entryId: string,
      workoutId: string,
      exQuery: string,
      position: number,
      setGroups: BxSetGroup[],
      rawSets?: BxSetRecord[]
    ) => {
      const resolved = resolveExerciseHint(exQuery, exerciseCatalog);
      return {
        entryId,
        workoutId,
        exerciseId: resolved?.id ?? "",
        exerciseKey: resolved?.key ?? exQuery,
        nameZh: resolved?.nameZh ?? exQuery,
        nameEn: resolved?.nameEn ?? exQuery,
        muscleGroup: resolved?.group,
        equipment: resolved?.equipment ?? [],
        position,
        setGroups,
        ...(rawSets ? { sets: rawSets } : {}),
        pendingStatus: "queued_create"
      };
    };

    for (const env of pending) {
      const workoutTarget = {
        workoutId: typeof env.payload.workoutId === "string" ? env.payload.workoutId : undefined,
        workoutDate:
          typeof env.payload.workoutDate === "string"
            ? env.payload.workoutDate
            : typeof env.payload.date === "string"
              ? env.payload.date
              : undefined
      };

      if (env.op === "update_workout_type") {
        const target = findTargetWorkout(workouts, workoutTarget, timeZone);
        if (target) {
          if (env.payload.clearType === true) {
            target.chosenActivityName = null;
            target.effectiveActivityName = target.healthActivityName ?? "Other";
            target.pendingStatus = "queued_update";
          } else if (typeof env.payload.activityType === "string") {
            target.chosenActivityName = env.payload.activityType;
            target.effectiveActivityName = env.payload.activityType;
            target.pendingStatus = "queued_update";
          }
        }
      } else if (env.op === "add_workout_exercise") {
        const target = findTargetWorkout(workouts, workoutTarget, timeZone);
        if (target) {
          const exQuery = String(env.payload.exercise ?? "");
          const groups = resolveOverlaySetGroups(env.payload);
          const rawSets = Array.isArray(env.payload.sets) ? (env.payload.sets as BxSetRecord[]) : undefined;
          target.exercises.push(
            makeOverlayExercise(`pending:${env.requestId}`, target.id, exQuery, target.exercises.length, groups, rawSets)
          );
        }
      } else if (env.op === "set_workout_exercises" || env.op === "record_workout_exercises") {
        const target = findTargetWorkout(workouts, workoutTarget, timeZone);
        if (target) {
          let batchItems: Array<{ exercise: string; setGroups: BxSetGroup[]; rawSets?: BxSetRecord[] }> = [];
          if (typeof env.payload.text === "string" && env.payload.text.trim()) {
            batchItems = parseBxWorkoutTextLines(env.payload.text, exerciseCatalog).entries.map((item) => ({
              exercise: item.exercise,
              setGroups: item.setGroups
            }));
          } else if (Array.isArray(env.payload.exercises)) {
            batchItems = env.payload.exercises
              .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
              .map((item) => ({
                exercise: String(item.exercise ?? ""),
                setGroups: resolveOverlaySetGroups(item),
                rawSets: Array.isArray(item.sets) ? (item.sets as BxSetRecord[]) : undefined
              }))
              .filter((item) => item.exercise.trim().length > 0);
          }
          if (batchItems.length > 0) {
            if (env.payload.replace === true) {
              target.exercises = batchItems.map((item, idx) =>
                makeOverlayExercise(
                  `pending:${env.requestId}:${idx}`,
                  target.id,
                  item.exercise,
                  idx,
                  item.setGroups,
                  item.rawSets
                )
              );
            } else {
              const startPos = target.exercises.length;
              batchItems.forEach((item, idx) => {
                target.exercises.push(
                  makeOverlayExercise(
                    `pending:${env.requestId}:${idx}`,
                    target.id,
                    item.exercise,
                    startPos + idx,
                    item.setGroups,
                    item.rawSets
                  )
                );
              });
            }
            target.pendingStatus = "queued_update";
          }
        }
      } else if (env.op === "update_workout_exercise" || env.op === "delete_workout_exercise") {
        const entryId = String(env.payload.entryId ?? "");
        for (const workout of workouts) {
          const entry = workout.exercises.find((e) => e.entryId === entryId);
          if (entry) {
            if (env.op === "delete_workout_exercise") {
              entry.pendingStatus = "queued_delete";
            } else {
              if (typeof env.payload.exercise === "string") {
                const resolved = resolveExerciseHint(env.payload.exercise, exerciseCatalog);
                entry.exerciseId = resolved?.id ?? entry.exerciseId;
                entry.exerciseKey = resolved?.key ?? env.payload.exercise;
                entry.nameZh = resolved?.nameZh ?? env.payload.exercise;
                entry.nameEn = resolved?.nameEn ?? env.payload.exercise;
                entry.muscleGroup = resolved?.group ?? entry.muscleGroup;
                entry.equipment = resolved?.equipment ?? entry.equipment;
              }
              const overlaidGroups = resolveOverlaySetGroups(env.payload);
              if (Array.isArray(env.payload.setGroups) || typeof env.payload.setsText === "string" || typeof env.payload.sets === "string") {
                entry.setGroups = overlaidGroups;
              }
              if (Array.isArray(env.payload.sets)) entry.sets = env.payload.sets as BxSetRecord[];
              if (env.payload.clearSets === true) {
                entry.setGroups = [];
                entry.sets = [];
              }
              if (typeof env.payload.position === "number") {
                entry.position = env.payload.position;
              }
              entry.pendingStatus = "queued_update";
            }
          }
        }
      } else if (env.op === "reorder_workout_exercises") {
        const target = findTargetWorkout(workouts, workoutTarget, timeZone);
        const orderedIds = Array.isArray(env.payload.entryIds) ? env.payload.entryIds.map(String) : [];
        if (target && orderedIds.length > 0) {
          const rankMap = new Map(orderedIds.map((id, idx) => [id, idx]));
          target.exercises.sort((a, b) => {
            const ra = rankMap.get(a.entryId) ?? Number.MAX_SAFE_INTEGER;
            const rb = rankMap.get(b.entryId) ?? Number.MAX_SAFE_INTEGER;
            return ra - rb || a.position - b.position;
          });
          target.exercises.forEach((ex, idx) => {
            ex.position = idx;
          });
          target.pendingStatus = "queued_update";
        }
      }
    }

    for (const workout of workouts) {
      workout.exercises.sort((a, b) => a.position - b.position);
    }

    return { dataset, exerciseCatalog, timeZone, workouts };
  }

  async listWorkouts(options: {
    from?: string;
    to?: string;
    activityType?: string;
    exerciseQuery?: string;
    equipment?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<Record<string, unknown>> {
    await this.ctx.assertDomainReadAllowed("bx", "workouts");
    const { dataset, timeZone, workouts } = await this.loadWorkoutsWithOverlay();

    let filtered = workouts.filter((w) => matchesDateRange(w.start, options.from, options.to, undefined, timeZone));
    if (options.activityType?.trim()) {
      const act = options.activityType.trim().toLowerCase();
      filtered = filtered.filter((w) =>
        matchesQuery(act, [w.effectiveActivityName, w.chosenActivityName, w.healthActivityName])
      );
    }
    if (options.exerciseQuery?.trim()) {
      filtered = filtered.filter((w) =>
        w.exercises.some((ex) => matchesQuery(options.exerciseQuery, [ex.exerciseKey, ex.nameZh, ex.nameEn]))
      );
    }
    if (options.equipment?.trim()) {
      const eq = options.equipment.trim().toLowerCase();
      filtered = filtered.filter((w) =>
        w.exercises.some((ex) => (ex.equipment ?? []).some((item) => item.toLowerCase().includes(eq)))
      );
    }
    filtered.sort((a, b) => b.start.localeCompare(a.start));

    let totalDurationMinutes = 0;
    let totalActiveEnergyKcal = 0;
    let totalSets = 0;
    let totalVolumeKg = 0;
    const byActivityType: Record<string, { count: number; durationMinutes: number }> = {};

    for (const w of filtered) {
      totalDurationMinutes += Number(w.durationMinutes ?? 0);
      if (typeof w.activeEnergyKcal === "number" && Number.isFinite(w.activeEnergyKcal)) {
        totalActiveEnergyKcal += w.activeEnergyKcal;
      }
      for (const ex of w.exercises) {
        if (ex.pendingStatus === "queued_delete") continue;
        const stats = computeExerciseSetStats(ex);
        totalSets += stats.sets;
        totalVolumeKg += stats.volumeKg;
      }
      const actKey = w.effectiveActivityName || w.healthActivityName || "Other";
      const actBucket = byActivityType[actKey] ?? { count: 0, durationMinutes: 0 };
      actBucket.count += 1;
      actBucket.durationMinutes = Math.round((actBucket.durationMinutes + Number(w.durationMinutes ?? 0)) * 10) / 10;
      byActivityType[actKey] = actBucket;
    }

    const { limit, offset } = normalizePagination(options);
    return {
      frameReadOnlyNote: "Apple Health workout timing, energy, and heart rate are read-only. Only chosenType (for 'other') and exercise/set annotations are mutable.",
      datasetUploaded: dataset !== null,
      timeZoneIdentifier: timeZone ?? null,
      aggregates: {
        workoutCount: filtered.length,
        totalDurationMinutes: Math.round(totalDurationMinutes * 10) / 10,
        totalActiveEnergyKcal: Math.round(totalActiveEnergyKcal * 10) / 10,
        totalSets,
        totalVolumeKg: Math.round(totalVolumeKg * 10) / 10,
        byActivityType
      },
      ...paginate(filtered, limit, offset)
    };
  }

  private async resolvePendingBxTarget(
    rawId: string,
    domain: string,
    mode: "update" | "delete",
    expectedCreateOp: string
  ): Promise<
    | { kind: "committed"; id: string; resolvedFromSyncedReceipt?: boolean }
    | { kind: "pending"; requestId: string; envelope: InboxEnvelope }
  > {
    if (!rawId.startsWith("pending:")) {
      return { kind: "committed", id: rawId };
    }
    const reqId = rawId.slice("pending:".length).trim();
    if (!reqId) {
      throw new Error("Invalid pending id. Expected 'pending:<requestId>'.");
    }
    const pending = await this.ctx.findPendingEnvelope?.("bx", reqId);
    if (pending) {
      if (pending.op !== expectedCreateOp) {
        throw new Error(
          `Pending request '${reqId}' is '${pending.op}', expected '${expectedCreateOp}'.`
        );
      }
      if (this.ctx.assertReadAccess) {
        const { row, policy } = await this.ctx.assertReadAccess("bx");
        if (row && policy) {
          if (row.permission === "disabled") {
            throw new Error("App 'bx' is paused ('disabled'). Enable permissions in BX Settings -> AI Assistant.");
          }
          if (!policy.allowedDomains.includes(domain)) {
            throw new Error(`Category '${domain}' is turned off by user policy in BX.`);
          }
          if (mode === "update" && !policy.allowUpdate && !policy.allowCreate) {
            throw new Error("BX permission policy does not allow updating this queued entry.");
          }
          if (mode === "delete" && !policy.allowDelete && !policy.allowCreate) {
            throw new Error("BX permission policy does not allow cancelling this queued entry.");
          }
        }
      }
      return { kind: "pending", requestId: reqId, envelope: pending };
    }
    const receipt = await this.ctx.lookupReceiptByRequestId?.("bx", reqId);
    if (receipt?.status === "applied" && receipt.recordId) {
      await this.ctx.assertActionAllowed("bx", mode, domain);
      return { kind: "committed", id: receipt.recordId, resolvedFromSyncedReceipt: true };
    }
    if (receipt) {
      throw new Error(
        `Request '${reqId}' already processed with status '${receipt.status}'${receipt.errorMessage ? `: ${receipt.errorMessage}` : ""}.`
      );
    }
    throw new Error(`Pending BX request '${reqId}' was not found in inbox or synced receipts.`);
  }

  // MARK: - Food CRUD

  async recordFood(input: {
    name: string;
    note?: string;
    mealType?: string;
    calories?: number;
    recordedAt?: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    const [state, timeZone] = await Promise.all([
      this.ctx.assertActionAllowed("bx", "create", "food"),
      this.ctx.readAppTimeZone?.("bx") ?? Promise.resolve(undefined)
    ]);
    const name = validateBxRequiredText(input.name, "name", BX_MAX_NAME_LENGTH);
    const note = validateBxOptionalText(input.note, "note", BX_MAX_NOTE_LENGTH);
    if (input.calories !== undefined && (!Number.isFinite(input.calories) || input.calories < 0)) {
      throw new Error("BX food 'calories' must be >= 0 when provided.");
    }
    if (input.mealType !== undefined && !VALID_MEAL_TYPES.has(input.mealType)) {
      throw new Error(`Invalid mealType '${input.mealType}'. Allowed: breakfast, lunch, dinner, snack.`);
    }
    const catalog = safeJsonParse<BxCatalog>(state.catalog_json);
    const effectiveTz = timeZone || catalog?.timeZoneIdentifier?.trim() || undefined;
    if (input.mealType !== undefined && catalog?.mealTypes?.length && !catalog.mealTypes.includes(input.mealType)) {
      throw new Error(`mealType '${input.mealType}' is not listed in BX catalog.`);
    }

    const payload: Record<string, unknown> = { name };
    if (note) payload.note = note;
    if (input.mealType !== undefined) payload.mealType = input.mealType;
    if (input.calories !== undefined) payload.calories = Math.round(input.calories * 10) / 10;
    const recordedAt = resolveBxTimestamp(input.recordedAt, "recordedAt", effectiveTz);
    if (recordedAt) payload.recordedAt = recordedAt;

    const requestId = input.requestId?.trim() || generateRequestId("bx-food");
    payload.stableID = `bx:remote:${requestId}`;
    const res = await this.ctx.enqueueInbox("bx", "record_food", requestId, input.client, payload);
    const normPayload = res.normalizedPayload as Record<string, unknown> | undefined;
    const effTs = typeof normPayload?.recordedAt === "string" ? normPayload.recordedAt : undefined;
    return res.queued === true ? attachBxLocalTime(res, effTs, effectiveTz) : res;
  }

  async updateFood(input: {
    id: string;
    name?: string;
    note?: string;
    clearNote?: boolean;
    mealType?: string;
    calories?: number;
    clearCalories?: boolean;
    recordedAt?: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    const rawId = requireNonEmptyString(input.id, "id");
    const target = await this.resolvePendingBxTarget(rawId, "food", "update", "record_food");
    const timeZone = await this.ctx.readAppTimeZone?.("bx");

    if (target.kind === "committed") {
      await this.ctx.assertActionAllowed("bx", "update", "food");
    }

    const updates: Record<string, unknown> = {};
    if (input.name !== undefined) {
      updates.name = validateBxRequiredText(input.name, "name", BX_MAX_NAME_LENGTH);
    }
    const note = validateBxOptionalText(input.note, "note", BX_MAX_NOTE_LENGTH);
    if (input.clearNote === true || (note !== undefined && note === "")) {
      updates.clearNote = true;
    } else if (note) {
      updates.note = note;
    }
    if (input.mealType !== undefined) {
      if (!VALID_MEAL_TYPES.has(input.mealType)) {
        throw new Error(`Invalid mealType '${input.mealType}'. Allowed: breakfast, lunch, dinner, snack.`);
      }
      updates.mealType = input.mealType;
    }
    if (input.clearCalories === true) {
      updates.clearCalories = true;
    } else if (input.calories !== undefined) {
      if (!Number.isFinite(input.calories) || input.calories < 0) {
        throw new Error("BX food 'calories' must be >= 0 (or pass clearCalories: true to clear).");
      }
      updates.calories = Math.round(input.calories * 10) / 10;
    }
    const recordedAt = resolveBxTimestamp(input.recordedAt, "recordedAt", timeZone);
    if (recordedAt) updates.recordedAt = recordedAt;

    if (Object.keys(updates).length === 0) {
      throw new Error(
        "update_food requires at least one field to update (name, note, clearNote, mealType, calories, clearCalories, recordedAt)."
      );
    }

    if (target.kind === "pending" && this.ctx.updatePendingEnvelopePayload) {
      const nextPayload: Record<string, unknown> = { ...target.envelope.payload, ...updates };
      if (updates.clearCalories === true) {
        delete nextPayload.calories;
        delete nextPayload.clearCalories;
      }
      if (updates.clearNote === true) {
        delete nextPayload.note;
        delete nextPayload.clearNote;
      }
      await this.ctx.updatePendingEnvelopePayload("bx", target.requestId, nextPayload);
      const effTs = typeof nextPayload.recordedAt === "string" ? nextPayload.recordedAt : undefined;
      return attachBxLocalTime(
        {
          queued: true,
          updatedPending: true,
          app: "bx",
          op: "update_food",
          requestId: target.requestId,
          normalizedPayload: nextPayload
        },
        effTs,
        timeZone
      );
    }

    const resolvedId = target.kind === "committed" ? target.id : rawId;
    const payload: Record<string, unknown> = { id: resolvedId, ...updates };
    const requestId = input.requestId?.trim() || generateRequestId("bx-food-upd");
    const res = await this.ctx.enqueueInbox("bx", "update_food", requestId, input.client, payload);
    const enriched = res.queued === true ? attachBxLocalTime(res, recordedAt, timeZone) : res;
    return target.kind === "committed" && target.resolvedFromSyncedReceipt
      ? { ...enriched, resolvedFromSyncedReceipt: true }
      : enriched;
  }

  async deleteFood(input: { id: string; requestId?: string; client?: string }): Promise<Record<string, unknown>> {
    const rawId = requireNonEmptyString(input.id, "id");
    const target = await this.resolvePendingBxTarget(rawId, "food", "delete", "record_food");
    if (target.kind === "pending" && this.ctx.deletePendingEnvelope) {
      await this.ctx.deletePendingEnvelope("bx", target.requestId);
      return { queued: false, cancelledPending: true, app: "bx", op: "record_food", requestId: target.requestId };
    }
    await this.ctx.assertActionAllowed("bx", "delete", "food");
    const resolvedId = target.kind === "committed" ? target.id : rawId;
    const requestId = input.requestId?.trim() || generateRequestId("bx-food-del");
    const res = await this.ctx.enqueueInbox("bx", "delete_food", requestId, input.client, { id: resolvedId });
    return target.kind === "committed" && target.resolvedFromSyncedReceipt
      ? { ...res, resolvedFromSyncedReceipt: true }
      : res;
  }

  // MARK: - Skin / Medication CRUD

  async recordSkin(input: {
    product: string;
    name?: string;
    brand?: string;
    note?: string;
    recordedAt?: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    const [state, timeZone] = await Promise.all([
      this.ctx.assertActionAllowed("bx", "create", "skin"),
      this.ctx.readAppTimeZone?.("bx") ?? Promise.resolve(undefined)
    ]);
    if (!VALID_SKIN_PRODUCTS.has(input.product)) {
      throw new Error(
        `Invalid product '${input.product}'. Allowed: sunscreen, moisturizer, bodyLotion, medicine, other.`
      );
    }
    const catalog = safeJsonParse<BxCatalog>(state.catalog_json);
    const effectiveTz = timeZone || catalog?.timeZoneIdentifier?.trim() || undefined;
    if (catalog?.skinProducts?.length && !catalog.skinProducts.includes(input.product)) {
      throw new Error(`product '${input.product}' is not listed in BX catalog.`);
    }

    const payload: Record<string, unknown> = { product: input.product };
    const validatedName = validateBxOptionalText(input.name, "name", BX_MAX_NAME_LENGTH);
    const validatedBrand = validateBxOptionalText(input.brand, "brand", BX_MAX_NAME_LENGTH);
    const resolvedName = validatedName || validatedBrand;
    if (resolvedName) payload.name = resolvedName;
    const note = validateBxOptionalText(input.note, "note", BX_MAX_NOTE_LENGTH);
    if (note) payload.note = note;
    const recordedAt = resolveBxTimestamp(input.recordedAt, "recordedAt", effectiveTz);
    if (recordedAt) payload.recordedAt = recordedAt;

    const requestId = input.requestId?.trim() || generateRequestId("bx-skin");
    payload.stableID = `bx:remote:${requestId}`;
    const res = await this.ctx.enqueueInbox("bx", "record_skin", requestId, input.client, payload);
    const normPayload = res.normalizedPayload as Record<string, unknown> | undefined;
    const effTs = typeof normPayload?.recordedAt === "string" ? normPayload.recordedAt : undefined;
    return res.queued === true ? attachBxLocalTime(res, effTs, effectiveTz) : res;
  }

  async updateSkin(input: {
    id: string;
    product?: string;
    name?: string;
    note?: string;
    clearNote?: boolean;
    recordedAt?: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    const rawId = requireNonEmptyString(input.id, "id");
    const target = await this.resolvePendingBxTarget(rawId, "skin", "update", "record_skin");
    const timeZone = await this.ctx.readAppTimeZone?.("bx");
    if (target.kind === "committed") {
      await this.ctx.assertActionAllowed("bx", "update", "skin");
    }

    const updates: Record<string, unknown> = {};
    if (input.product !== undefined) {
      if (!VALID_SKIN_PRODUCTS.has(input.product)) {
        throw new Error(
          `Invalid product '${input.product}'. Allowed: sunscreen, moisturizer, bodyLotion, medicine, other.`
        );
      }
      updates.product = input.product;
    }
    const name = validateBxOptionalText(input.name, "name", BX_MAX_NAME_LENGTH);
    if (name !== undefined) updates.name = name;
    const note = validateBxOptionalText(input.note, "note", BX_MAX_NOTE_LENGTH);
    if (input.clearNote === true || (note !== undefined && note === "")) {
      updates.clearNote = true;
    } else if (note) {
      updates.note = note;
    }
    const recordedAt = resolveBxTimestamp(input.recordedAt, "recordedAt", timeZone);
    if (recordedAt) updates.recordedAt = recordedAt;

    if (Object.keys(updates).length === 0) {
      throw new Error("update_skin requires at least one field to update (product, name, note, clearNote, recordedAt).");
    }

    if (target.kind === "pending" && this.ctx.updatePendingEnvelopePayload) {
      const nextPayload: Record<string, unknown> = { ...target.envelope.payload, ...updates };
      if (nextPayload.name === "") delete nextPayload.name;
      if (updates.clearNote === true) {
        delete nextPayload.note;
        delete nextPayload.clearNote;
      }
      await this.ctx.updatePendingEnvelopePayload("bx", target.requestId, nextPayload);
      const effTs = typeof nextPayload.recordedAt === "string" ? nextPayload.recordedAt : undefined;
      return attachBxLocalTime(
        {
          queued: true,
          updatedPending: true,
          app: "bx",
          op: "update_skin",
          requestId: target.requestId,
          normalizedPayload: nextPayload
        },
        effTs,
        timeZone
      );
    }

    const resolvedId = target.kind === "committed" ? target.id : rawId;
    const payload: Record<string, unknown> = { id: resolvedId, ...updates };
    const requestId = input.requestId?.trim() || generateRequestId("bx-skin-upd");
    const res = await this.ctx.enqueueInbox("bx", "update_skin", requestId, input.client, payload);
    const enriched = res.queued === true ? attachBxLocalTime(res, recordedAt, timeZone) : res;
    return target.kind === "committed" && target.resolvedFromSyncedReceipt
      ? { ...enriched, resolvedFromSyncedReceipt: true }
      : enriched;
  }

  async deleteSkin(input: { id: string; requestId?: string; client?: string }): Promise<Record<string, unknown>> {
    const rawId = requireNonEmptyString(input.id, "id");
    const target = await this.resolvePendingBxTarget(rawId, "skin", "delete", "record_skin");
    if (target.kind === "pending" && this.ctx.deletePendingEnvelope) {
      await this.ctx.deletePendingEnvelope("bx", target.requestId);
      return { queued: false, cancelledPending: true, app: "bx", op: "record_skin", requestId: target.requestId };
    }
    await this.ctx.assertActionAllowed("bx", "delete", "skin");
    const resolvedId = target.kind === "committed" ? target.id : rawId;
    const requestId = input.requestId?.trim() || generateRequestId("bx-skin-del");
    const res = await this.ctx.enqueueInbox("bx", "delete_skin", requestId, input.client, { id: resolvedId });
    return target.kind === "committed" && target.resolvedFromSyncedReceipt
      ? { ...res, resolvedFromSyncedReceipt: true }
      : res;
  }

  // MARK: - Toilet CRUD

  async recordToilet(input: {
    kind?: string;
    stoolType?: number;
    bristol?: number;
    note?: string;
    recordedAt?: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    const [state, timeZone] = await Promise.all([
      this.ctx.assertActionAllowed("bx", "create", "toilet"),
      this.ctx.readAppTimeZone?.("bx") ?? Promise.resolve(undefined)
    ]);
    const catalog = safeJsonParse<BxCatalog>(state.catalog_json);
    const effectiveTz = timeZone || catalog?.timeZoneIdentifier?.trim() || undefined;
    const kind = input.kind ?? "bowel";
    if (!VALID_TOILET_KINDS.has(kind)) {
      throw new Error(`Invalid BX toilet 'kind': ${kind}. Allowed: bowel, urination.`);
    }

    const rawStoolType = input.stoolType ?? input.bristol;
    if (kind === "bowel") {
      if (rawStoolType === undefined || !Number.isInteger(rawStoolType) || rawStoolType < 1 || rawStoolType > 7) {
        throw new Error("BX bowel events require 'stoolType' (integer Bristol scale 1..7).");
      }
    } else if (rawStoolType !== undefined) {
      throw new Error("BX urination events must not specify 'stoolType'.");
    }

    const payload: Record<string, unknown> = { kind };
    if (rawStoolType !== undefined) payload.stoolType = rawStoolType;
    const note = validateBxOptionalText(input.note, "note", BX_MAX_NOTE_LENGTH);
    if (note) payload.note = note;
    const recordedAt = resolveBxTimestamp(input.recordedAt, "recordedAt", effectiveTz);
    if (recordedAt) payload.recordedAt = recordedAt;

    const requestId = input.requestId?.trim() || generateRequestId("bx-toilet");
    payload.stableID = `bx:remote:${requestId}`;
    const res = await this.ctx.enqueueInbox("bx", "record_toilet", requestId, input.client, payload);
    const normPayload = res.normalizedPayload as Record<string, unknown> | undefined;
    const effTs = typeof normPayload?.recordedAt === "string" ? normPayload.recordedAt : undefined;
    return res.queued === true ? attachBxLocalTime(res, effTs, effectiveTz) : res;
  }

  async updateToilet(input: {
    id: string;
    kind?: string;
    stoolType?: number;
    bristol?: number;
    note?: string;
    recordedAt?: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    const rawId = requireNonEmptyString(input.id, "id");
    const target = await this.resolvePendingBxTarget(rawId, "toilet", "update", "record_toilet");
    const timeZone = await this.ctx.readAppTimeZone?.("bx");
    if (target.kind === "committed") {
      await this.ctx.assertActionAllowed("bx", "update", "toilet");
    }

    const updates: Record<string, unknown> = {};
    if (input.kind !== undefined) {
      if (!VALID_TOILET_KINDS.has(input.kind)) {
        throw new Error(`Invalid BX toilet 'kind': ${input.kind}. Allowed: bowel, urination.`);
      }
      updates.kind = input.kind;
    }
    const rawStool = input.stoolType ?? input.bristol;
    if (rawStool !== undefined) {
      if (!Number.isInteger(rawStool) || rawStool < 1 || rawStool > 7) {
        throw new Error("Bristol 'stoolType' must be an integer 1..7.");
      }
      if (input.kind === "urination") {
        throw new Error("BX urination events must not specify 'stoolType'.");
      }
      updates.stoolType = rawStool;
    }
    const note = validateBxOptionalText(input.note, "note", BX_MAX_NOTE_LENGTH);
    if (note !== undefined) updates.note = note;
    const recordedAt = resolveBxTimestamp(input.recordedAt, "recordedAt", timeZone);
    if (recordedAt) updates.recordedAt = recordedAt;

    if (Object.keys(updates).length === 0) {
      throw new Error("update_toilet requires at least one field to update.");
    }

    if (target.kind === "pending" && this.ctx.updatePendingEnvelopePayload) {
      const nextPayload: Record<string, unknown> = { ...target.envelope.payload, ...updates };
      if (nextPayload.kind === "urination") {
        delete nextPayload.stoolType;
      }
      await this.ctx.updatePendingEnvelopePayload("bx", target.requestId, nextPayload);
      const effTs = typeof nextPayload.recordedAt === "string" ? nextPayload.recordedAt : undefined;
      return attachBxLocalTime(
        {
          queued: true,
          updatedPending: true,
          app: "bx",
          op: "update_toilet",
          requestId: target.requestId,
          normalizedPayload: nextPayload
        },
        effTs,
        timeZone
      );
    }

    const resolvedId = target.kind === "committed" ? target.id : rawId;
    const payload: Record<string, unknown> = { id: resolvedId, ...updates };
    const requestId = input.requestId?.trim() || generateRequestId("bx-toilet-upd");
    const res = await this.ctx.enqueueInbox("bx", "update_toilet", requestId, input.client, payload);
    const enriched = res.queued === true ? attachBxLocalTime(res, recordedAt, timeZone) : res;
    return target.kind === "committed" && target.resolvedFromSyncedReceipt
      ? { ...enriched, resolvedFromSyncedReceipt: true }
      : enriched;
  }

  async deleteToilet(input: { id: string; requestId?: string; client?: string }): Promise<Record<string, unknown>> {
    const rawId = requireNonEmptyString(input.id, "id");
    const target = await this.resolvePendingBxTarget(rawId, "toilet", "delete", "record_toilet");
    if (target.kind === "pending" && this.ctx.deletePendingEnvelope) {
      await this.ctx.deletePendingEnvelope("bx", target.requestId);
      return { queued: false, cancelledPending: true, app: "bx", op: "record_toilet", requestId: target.requestId };
    }
    await this.ctx.assertActionAllowed("bx", "delete", "toilet");
    const resolvedId = target.kind === "committed" ? target.id : rawId;
    const requestId = input.requestId?.trim() || generateRequestId("bx-toilet-del");
    const res = await this.ctx.enqueueInbox("bx", "delete_toilet", requestId, input.client, { id: resolvedId });
    return target.kind === "committed" && target.resolvedFromSyncedReceipt
      ? { ...res, resolvedFromSyncedReceipt: true }
      : res;
  }

  // MARK: - Workout Annotations CRUD (Health Frames Remain Read-Only)

  async addWorkoutExercise(input: {
    workoutId?: string;
    workoutDate?: string;
    exercise: string;
    setGroups?: unknown;
    setsText?: string;
    sets?: unknown;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    await this.ctx.assertActionAllowed("bx", "create", "workouts");
    const workoutId = input.workoutId?.trim() || undefined;
    const workoutDate = validateWorkoutDate(input.workoutDate);
    if (!workoutId && !workoutDate) {
      throw new Error("add_workout_exercise requires either 'workoutId' (UUID or 'latest') or 'workoutDate' (YYYY-MM-DD).");
    }
    const exercise = validateBxRequiredText(input.exercise, "exercise", BX_MAX_NAME_LENGTH);

    const catalog = await this.ctx.readDataset<BxExerciseInfo>("bx", "exercises");
    const resolved = resolveExerciseHint(exercise, catalog);

    const setsPayload = resolveFlexibleSetsPayload(input);
    const payload: Record<string, unknown> = {
      ...(workoutId ? { workoutId } : {}),
      ...(workoutDate ? { workoutDate } : {}),
      exercise: resolved?.key ?? exercise,
      ...setsPayload
    };
    const requestId = input.requestId?.trim() || generateRequestId("bx-ex-add");
    payload.stableID = `bx:remote:${requestId}`;
    const res = await this.ctx.enqueueInbox("bx", "add_workout_exercise", requestId, input.client, payload);
    if (!resolved && catalog && catalog.length > 0 && res.queued === true) {
      const suggestions = suggestExercises(exercise, catalog, 5);
      return {
        ...res,
        exerciseWarning: `Exercise '${exercise}' did not match an exact entry in BX's ${catalog.length}-exercise library; verify spelling with bx_list_exercises before syncing.`,
        suggestedExercises: suggestions
      };
    }
    return res;
  }

  async setWorkoutExercises(input: {
    workoutId?: string;
    workoutDate?: string;
    replace?: boolean;
    text?: string;
    exercises?: unknown;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    await this.ctx.assertActionAllowed("bx", "update", "workouts");
    const workoutId = input.workoutId?.trim() || undefined;
    const workoutDate = validateWorkoutDate(input.workoutDate);
    if (!workoutId && !workoutDate) {
      throw new Error("set_workout_exercises requires either 'workoutId' (UUID or 'latest') or 'workoutDate' (YYYY-MM-DD).");
    }

    const rawText = validateBxOptionalText(input.text, "text", BX_MAX_NOTE_LENGTH);
    const hasText = Boolean(rawText);
    const hasExercises = input.exercises !== undefined;
    if (hasText && hasExercises) {
      throw new Error("set_workout_exercises accepts either 'text' or 'exercises', not both.");
    }
    if (!hasText && !hasExercises) {
      throw new Error("set_workout_exercises requires either non-empty 'text' or a non-empty 'exercises' array.");
    }

    const catalog = await this.ctx.readDataset<BxExerciseInfo>("bx", "exercises");
    const payload: Record<string, unknown> = {
      ...(workoutId ? { workoutId } : {}),
      ...(workoutDate ? { workoutDate } : {}),
      replace: Boolean(input.replace)
    };
    const warnings: Array<{ exercise: string; suggestedExercises: Array<{ key: string; nameZh: string; nameEn: string; equipment: string[] }> }> = [];

    if (rawText) {
      const parsed = parseBxWorkoutTextLines(rawText, catalog);
      if (parsed.entries.length === 0) {
        throw new Error(
          "Could not parse any exercises from 'text'. Provide lines like 'Bench Press 60kg 8x3' or 'Lat Pulldown | 45kg 12x3'."
        );
      }
      if (parsed.entries.length > BX_MAX_PAYLOAD_ITEMS) {
        throw new Error(`set_workout_exercises allows at most ${BX_MAX_PAYLOAD_ITEMS} exercises per batch.`);
      }
      for (const entry of parsed.entries) {
        if (entry.setGroups.length > 0) {
          validateSetGroups(entry.setGroups);
        }
      }
      for (const unmatched of parsed.unmatched) {
        if (catalog && catalog.length > 0) {
          warnings.push({
            exercise: unmatched,
            suggestedExercises: suggestExercises(unmatched, catalog, 5)
          });
        }
      }
      payload.text = rawText;
    } else {
      if (!Array.isArray(input.exercises) || input.exercises.length === 0) {
        throw new Error("set_workout_exercises 'exercises' must be a non-empty array.");
      }
      if (input.exercises.length > BX_MAX_PAYLOAD_ITEMS) {
        throw new Error(`set_workout_exercises allows at most ${BX_MAX_PAYLOAD_ITEMS} exercises per batch.`);
      }
      payload.exercises = input.exercises.map((item, idx) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new Error(`exercises[${idx}] must be an object with 'exercise'.`);
        }
        const obj = item as Record<string, unknown>;
        const exercise = validateBxRequiredText(obj.exercise, `exercises[${idx}].exercise`, BX_MAX_NAME_LENGTH);
        const resolved = resolveExerciseHint(exercise, catalog);
        if (!resolved && catalog && catalog.length > 0) {
          warnings.push({
            exercise,
            suggestedExercises: suggestExercises(exercise, catalog, 5)
          });
        }
        const setsPayload = resolveFlexibleSetsPayload({
          setGroups: obj.setGroups,
          setsText: obj.setsText,
          sets: obj.sets
        });
        return {
          exercise: resolved?.key ?? exercise,
          ...setsPayload
        };
      });
    }

    const requestId = input.requestId?.trim() || generateRequestId("bx-ex-set");
    payload.stableID = `bx:remote:${requestId}`;
    const res = await this.ctx.enqueueInbox("bx", "set_workout_exercises", requestId, input.client, payload);
    if (warnings.length > 0 && res.queued === true) {
      return {
        ...res,
        exerciseWarnings: warnings.map((w) => ({
          ...w,
          warning: `Exercise '${w.exercise}' did not match an exact entry in BX's library.`
        }))
      };
    }
    return res;
  }

  async updateWorkoutExercise(input: {
    entryId?: string;
    workoutId?: string;
    workoutDate?: string;
    targetExercise?: string;
    exercise?: string;
    setGroups?: unknown;
    setsText?: string;
    sets?: unknown;
    clearSets?: boolean;
    position?: number;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    const workoutId = input.workoutId?.trim() || undefined;
    const workoutDate = validateWorkoutDate(input.workoutDate);
    const targetExercise = validateBxOptionalText(input.targetExercise, "targetExercise", BX_MAX_NAME_LENGTH);
    const exerciseInput = validateBxOptionalText(input.exercise, "exercise", BX_MAX_NAME_LENGTH);
    if (input.exercise !== undefined && !exerciseInput) {
      throw new Error("BX 'exercise' must be a non-empty string when provided.");
    }

    let rawEntryId = input.entryId?.trim() || "";
    let resolvedWorkoutId: string | undefined;
    let resolvedViaWorkoutLookup = false;
    let lookupOnlyExercise = false;

    if (!rawEntryId) {
      if (!workoutId && !workoutDate) {
        throw new Error(
          "update_workout_exercise requires 'entryId' or workout target ('workoutId' / 'workoutDate')."
        );
      }
      resolvedViaWorkoutLookup = true;
      await this.ctx.assertDomainReadAllowed("bx", "workouts");
      const { exerciseCatalog, timeZone, workouts } = await this.loadWorkoutsWithOverlay();
      const targetWorkout = findTargetWorkout(workouts, { workoutId, workoutDate }, timeZone);
      if (!targetWorkout) {
        throw new Error(
          `No synced workout matched ${workoutId ? `workoutId '${workoutId}'` : `workoutDate '${workoutDate}'`}.`
        );
      }
      resolvedWorkoutId = targetWorkout.id;
      const activeEntries = targetWorkout.exercises.filter((entry) => entry.pendingStatus !== "queued_delete");
      const lookupQuery = targetExercise || exerciseInput;
      lookupOnlyExercise = !targetExercise && Boolean(exerciseInput);

      if (lookupQuery) {
        const qNorm = lookupQuery.toLowerCase();
        const hinted = resolveExerciseHint(lookupQuery, exerciseCatalog);
        const matches = activeEntries.filter((entry) => {
          if (
            entry.entryId.toLowerCase() === qNorm ||
            entry.exerciseId.toLowerCase() === qNorm ||
            (entry.exerciseKey ?? "").toLowerCase() === qNorm ||
            (entry.nameZh ?? "").toLowerCase() === qNorm ||
            (entry.nameEn ?? "").toLowerCase() === qNorm
          ) {
            return true;
          }
          return hinted ? (entry.exerciseKey ?? "").toLowerCase() === hinted.key.toLowerCase() : false;
        });
        if (matches.length === 0) {
          throw new Error(`No exercise matching '${lookupQuery}' was found in workout '${targetWorkout.id}'.`);
        }
        if (matches.length > 1) {
          throw new Error(
            `Multiple entries matched '${lookupQuery}' in workout '${targetWorkout.id}'; specify 'entryId' directly.`
          );
        }
        rawEntryId = matches[0].entryId;
      } else if (input.position !== undefined) {
        const atPos = activeEntries.find((entry) => entry.position === input.position);
        if (!atPos) {
          throw new Error(`No exercise at position ${input.position} in workout '${targetWorkout.id}'.`);
        }
        rawEntryId = atPos.entryId;
      } else if (activeEntries.length === 1) {
        rawEntryId = activeEntries[0].entryId;
      } else {
        throw new Error(
          `Workout '${targetWorkout.id}' has ${activeEntries.length} exercises; pass 'targetExercise' or 'entryId' to select one.`
        );
      }
    }

    const target = await this.resolvePendingBxTarget(rawEntryId, "workouts", "update", "add_workout_exercise");
    if (target.kind === "committed") {
      await this.ctx.assertActionAllowed("bx", "update", "workouts");
    }

    const updates: Record<string, unknown> = {};
    let unmatchedWarning:
      | { exerciseWarning: string; suggestedExercises: Array<{ key: string; nameZh: string; nameEn: string; equipment: string[] }> }
      | undefined;

    if (exerciseInput && !lookupOnlyExercise) {
      const catalog = await this.ctx.readDataset<BxExerciseInfo>("bx", "exercises");
      const resolved = resolveExerciseHint(exerciseInput, catalog);
      updates.exercise = resolved?.key ?? exerciseInput;
      if (!resolved && catalog && catalog.length > 0) {
        unmatchedWarning = {
          exerciseWarning: `Exercise '${exerciseInput}' did not match an exact entry in BX's ${catalog.length}-exercise library; verify spelling with bx_list_exercises before syncing.`,
          suggestedExercises: suggestExercises(exerciseInput, catalog, 5)
        };
      }
    }
    if (input.clearSets === true) {
      updates.clearSets = true;
    } else {
      const setsPayload = resolveFlexibleSetsPayload(input);
      if (setsPayload.setGroups !== undefined) {
        updates.setGroups = setsPayload.setGroups;
        if (setsPayload.setsText) updates.setsText = setsPayload.setsText;
      } else if (setsPayload.sets !== undefined) {
        updates.sets = setsPayload.sets;
      }
    }
    if (input.position !== undefined) {
      if (!Number.isInteger(input.position) || input.position < 0) {
        throw new Error("'position' must be a non-negative integer.");
      }
      updates.position = input.position;
    }

    if (Object.keys(updates).length === 0) {
      throw new Error(
        "update_workout_exercise requires at least one field to update (exercise, setGroups, setsText, sets, clearSets, position)."
      );
    }

    const resolutionMeta = resolvedViaWorkoutLookup
      ? { resolvedWorkoutId, resolvedEntryId: rawEntryId }
      : {};

    if (target.kind === "pending" && this.ctx.updatePendingEnvelopePayload) {
      const nextPayload: Record<string, unknown> = { ...target.envelope.payload, ...updates };
      if (updates.clearSets === true) {
        delete nextPayload.setGroups;
        delete nextPayload.sets;
        delete nextPayload.setsText;
        delete nextPayload.clearSets;
      } else if (updates.setGroups !== undefined) {
        delete nextPayload.sets;
        if (!updates.setsText) delete nextPayload.setsText;
      } else if (updates.sets !== undefined) {
        delete nextPayload.setGroups;
        delete nextPayload.setsText;
      }
      await this.ctx.updatePendingEnvelopePayload("bx", target.requestId, nextPayload);
      return {
        queued: true,
        updatedPending: true,
        app: "bx",
        op: "update_workout_exercise",
        requestId: target.requestId,
        normalizedPayload: nextPayload,
        ...resolutionMeta,
        ...unmatchedWarning
      };
    }

    const resolvedEntryId = target.kind === "committed" ? target.id : rawEntryId;
    const payload: Record<string, unknown> = { entryId: resolvedEntryId, ...updates };
    const requestId = input.requestId?.trim() || generateRequestId("bx-ex-upd");
    const res = await this.ctx.enqueueInbox("bx", "update_workout_exercise", requestId, input.client, payload);
    return {
      ...res,
      ...resolutionMeta,
      ...(target.kind === "committed" && target.resolvedFromSyncedReceipt ? { resolvedFromSyncedReceipt: true } : {}),
      ...(res.queued === true ? unmatchedWarning : {})
    };
  }

  async deleteWorkoutExercise(input: {
    entryId: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    const rawEntryId = requireNonEmptyString(input.entryId, "entryId");
    const target = await this.resolvePendingBxTarget(rawEntryId, "workouts", "delete", "add_workout_exercise");
    if (target.kind === "pending" && this.ctx.deletePendingEnvelope) {
      await this.ctx.deletePendingEnvelope("bx", target.requestId);
      return {
        queued: false,
        cancelledPending: true,
        app: "bx",
        op: "add_workout_exercise",
        requestId: target.requestId
      };
    }
    await this.ctx.assertActionAllowed("bx", "delete", "workouts");
    const resolvedEntryId = target.kind === "committed" ? target.id : rawEntryId;
    const requestId = input.requestId?.trim() || generateRequestId("bx-ex-del");
    const res = await this.ctx.enqueueInbox("bx", "delete_workout_exercise", requestId, input.client, {
      entryId: resolvedEntryId
    });
    return target.kind === "committed" && target.resolvedFromSyncedReceipt
      ? { ...res, resolvedFromSyncedReceipt: true }
      : res;
  }

  async reorderWorkoutExercises(input: {
    workoutId: string;
    entryIds: string[];
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    await this.ctx.assertActionAllowed("bx", "update", "workouts");
    const workoutId = requireNonEmptyString(input.workoutId, "workoutId");
    if (!Array.isArray(input.entryIds) || input.entryIds.length === 0) {
      throw new Error("'entryIds' must be a non-empty array of workout exercise UUID strings.");
    }
    const cleaned = input.entryIds.map((id) => requireNonEmptyString(id, "entryIds[]"));
    const requestId = input.requestId?.trim() || generateRequestId("bx-ex-ord");
    return this.ctx.enqueueInbox("bx", "reorder_workout_exercises", requestId, input.client, {
      workoutId,
      entryIds: cleaned
    });
  }

  async updateWorkoutType(input: {
    workoutId?: string;
    workoutDate?: string;
    activityType?: string | null;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    await this.ctx.assertActionAllowed("bx", "update", "workouts");
    const workoutId = input.workoutId?.trim() || undefined;
    const workoutDate = validateWorkoutDate(input.workoutDate);
    if (!workoutId && !workoutDate) {
      throw new Error("update_workout_type requires either 'workoutId' (UUID or 'latest') or 'workoutDate' (YYYY-MM-DD).");
    }

    const [workouts, timeZone] = await Promise.all([
      this.ctx.readDataset<BxWorkoutRecord>("bx", "workouts"),
      this.ctx.readAppTimeZone?.("bx") ?? Promise.resolve(undefined)
    ]);
    const match = workouts ? findTargetWorkout(workouts, { workoutId, workoutDate }, timeZone) : undefined;
    if (match && !match.canChooseType) {
      throw new Error(
        `Workout '${match.id}' has Health activity '${match.healthActivityName ?? "unknown"}', which is read-only. Only 'other' workouts allow choosing a type.`
      );
    }

    const payload: Record<string, unknown> = {
      ...(workoutId ? { workoutId } : {}),
      ...(workoutDate ? { workoutDate } : {})
    };
    if (input.activityType === null || input.activityType === "") {
      payload.clearType = true;
    } else if (typeof input.activityType === "string") {
      payload.activityType = input.activityType.trim();
    } else {
      throw new Error("'activityType' (WorkoutActivity raw name, or null to clear) is required.");
    }

    const requestId = input.requestId?.trim() || generateRequestId("bx-wk-type");
    return this.ctx.enqueueInbox("bx", "update_workout_type", requestId, input.client, payload);
  }
}

export function applyBxSummaryDateKey(dateInput: Date): string {
  return dateKeyInUtcCalendar(dateInput);
}
