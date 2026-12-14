import {
  DEFAULT_PREFERENCES_MARKDOWN
} from "./guide.js";
import {
  BxOperations,
  deriveBxHeadline,
  extractBxInlineNote
} from "./store-bx.js";
import { CsteixOperations } from "./store-csteix.js";
import { XyzOperations } from "./store-xyz.js";
import {
  AppDatasetChunkRow,
  AppDatasetRow,
  AppStateRow,
  calendarDaysInclusive,
  ChunkedDatasetManifest,
  DEFAULT_DATASET_CHUNK_MAX_BYTES,
  InboxRow,
  localDateKey,
  localDateTimeParts,
  mapInboxRow,
  mapReceiptRow,
  matchesSxPeriod,
  parseChunkedDatasetManifest,
  parsePolicyFromRow,
  ReceiptRow,
  requireNonEmptyString,
  safeJsonParse,
  splitUtf8Chunks,
  VALID_APPS,
  VALID_PERMISSIONS,
  validateCalendarDateKey
} from "./store-helpers.js";
import { findPendingProjectNameDependents, SxOperations } from "./store-sx.js";
import {
  AgentAppID,
  BxCatalog,
  BxDaySummary,
  BxFoodRecord,
  BxSkinRecord,
  BxSummaryBundle,
  BxToiletRecord,
  InboxEnvelope,
  PermissionAction,
  PermissionPolicy,
  Receipt,
  SCHEMA_VERSION,
  SnapshotUploadBody,
  SqlDatabase,
  SqlPreparedStatement,
  SxCatalog,
  SxExpenseRecord,
  SxIncomeRecord,
  SxSummaryBundle
} from "./types.js";

const OP_DOMAIN_MAP: Record<string, string> = {
  record_expense: "expenses",
  update_expense: "expenses",
  delete_expense: "expenses",
  record_refund: "expenses",
  update_refund: "expenses",
  delete_refund: "expenses",
  record_income: "incomes",
  update_income: "incomes",
  delete_income: "incomes",
  record_income_reversal: "incomes",
  update_income_reversal: "incomes",
  delete_income_reversal: "incomes",
  create_project: "projects",
  update_project: "projects",
  delete_project: "projects",
  create_tag: "tags",
  rename_tag: "tags",
  delete_tag: "tags",
  create_slogan: "slogans",
  update_slogan: "slogans",
  delete_slogan: "slogans",
  create_credential: "credentials",
  update_credential: "credentials",
  delete_credential: "credentials",
  link_credential: "credentials",
  update_credential_link: "credentials",
  unlink_credential: "credentials",
  record_food: "food",
  update_food: "food",
  delete_food: "food",
  record_skin: "skin",
  update_skin: "skin",
  delete_skin: "skin",
  record_toilet: "toilet",
  update_toilet: "toilet",
  delete_toilet: "toilet",
  add_workout_exercise: "workouts",
  set_workout_exercises: "workouts",
  record_workout_exercises: "workouts",
  update_workout_exercise: "workouts",
  delete_workout_exercise: "workouts",
  reorder_workout_exercises: "workouts",
  update_workout_type: "workouts",
  create_wuxu: "wuxu",
  update_wuxu: "wuxu",
  delete_wuxu: "wuxu",
  restore_wuxu: "wuxu",
  update_book: "books",
  delete_book: "books",
  create_highlight: "highlights",
  update_highlight: "highlights",
  delete_highlight: "highlights",
  create_bookmark: "bookmarks",
  update_bookmark: "bookmarks",
  delete_bookmark: "bookmarks"
};

function opKindForPermission(op: string): "create" | "update" | "delete" {
  if (op.startsWith("delete_") || op.startsWith("unlink_")) return "delete";
  if (op.startsWith("update_") || op.startsWith("rename_") || op.startsWith("reorder_") || op.startsWith("set_")) return "update";
  return "create";
}

export const MAX_PREFERENCES_CHARS = 32_768;

function isAppRecordReadable(state: AppStateRow | undefined, op?: string): boolean {
  if (!state) return true;
  const policy = parsePolicyFromRow(state);
  if (state.permission === "disabled" || !policy.allowRead) {
    return false;
  }
  if (op) {
    const domain = OP_DOMAIN_MAP[op];
    if (domain && !policy.allowedDomains.includes(domain)) {
      return false;
    }
  }
  return true;
}

function isSxCredentialsAllowed(state: AppStateRow | null | undefined): boolean {
  if (!state) return false;
  const policy = parsePolicyFromRow(state);
  return state.permission !== "disabled" && policy.allowRead && policy.allowedDomains.includes("credentials");
}

function sanitizeSxPendingPayload(
  payload: Record<string, unknown>,
  allowCredentials: boolean
): Record<string, unknown> {
  if (allowCredentials || (!("credentialId" in payload) && !("credentialName" in payload))) {
    return payload;
  }
  const { credentialId: _cid, credentialName: _cname, ...rest } = payload;
  return rest;
}

const STALE_SYNC_THRESHOLD_HOURS = 24;
const ACTIVE_CHAOX_APPS: readonly AgentAppID[] = ["sx", "bx", "csteix", "xyz"];

const APP_PILLAR_META: Record<string, { pillar: string; label: string; displayName: string }> = {
  bx: { pillar: "body", label: "Body (BX)", displayName: "BX" },
  csteix: { pillar: "innerCore", label: "Inner Core (CSTEIX)", displayName: "CSTEIX" },
  sx: { pillar: "cashFlow", label: "Cash Flow (SX)", displayName: "SX" },
  xyz: { pillar: "reading", label: "Reading (XYZ)", displayName: "XYZ" }
};

function computeSyncStaleness(
  lastSyncAt: string | null | undefined,
  nowMs: number
): { staleHours: number | null; isStale: boolean } {
  if (!lastSyncAt) return { staleHours: null, isStale: false };
  const syncMs = Date.parse(lastSyncAt);
  if (Number.isNaN(syncMs)) return { staleHours: null, isStale: false };
  const diffHours = Math.max(0, Math.round(((nowMs - syncMs) / 3_600_000) * 10) / 10);
  return { staleHours: diffHours, isStale: diffHours >= STALE_SYNC_THRESHOLD_HOURS };
}

function extractTimeZoneFromAppRow(row: AppStateRow | undefined): string | undefined {
  if (!row) return undefined;
  const catalog = safeJsonParse<{ timeZoneIdentifier?: unknown }>(row.catalog_json);
  if (typeof catalog?.timeZoneIdentifier === "string" && catalog.timeZoneIdentifier.trim()) {
    return catalog.timeZoneIdentifier.trim();
  }
  const summary = safeJsonParse<{ timeZoneIdentifier?: unknown }>(row.summary_json);
  if (typeof summary?.timeZoneIdentifier === "string" && summary.timeZoneIdentifier.trim()) {
    return summary.timeZoneIdentifier.trim();
  }
  return undefined;
}

function buildAppActionGuidance(
  app: AgentAppID,
  reason: "not_connected" | "paused" | "read_disabled" | "stale_sync",
  anyVisibleAppConnected: boolean,
  staleHours?: number | null
): string {
  const name = APP_PILLAR_META[app]?.displayName ?? app.toUpperCase();
  switch (reason) {
    case "not_connected":
      return anyVisibleAppConnected
        ? `Open an already-connected CHAOX app -> Settings -> AI Assistant -> Copy App Client Config, then open ${name} -> Settings -> AI Assistant -> Paste Config.`
        : `Open ${name} -> Settings -> AI Assistant and connect it to this CHAOX Agent server.`;
    case "paused":
      return `Open ${name} -> Settings -> AI Assistant and enable access (currently paused/disabled).`;
    case "read_disabled":
      return `Open ${name} -> Settings -> AI Assistant and enable Read permission.`;
    case "stale_sync":
      return `${name} last synced ${staleHours ?? "24+"}h ago. Open ${name} on your device to refresh snapshots and apply pending changes.`;
  }
}

export class ExchangeStore {
  readonly bx: BxOperations;
  readonly sx: SxOperations;
  readonly csteix: CsteixOperations;
  readonly xyz: XyzOperations;
  private readonly backendMode: string;
  private readonly defaultClient: string;
  private readonly datasetChunkMaxBytes: number;
  private readonly appStateCache = new Map<AgentAppID, AppStateRow | null>();

  constructor(
    private readonly db: SqlDatabase,
    options: { backendMode?: string; defaultClient?: string; datasetChunkMaxBytes?: number } = {}
  ) {
    if (
      options.datasetChunkMaxBytes !== undefined &&
      (!Number.isInteger(options.datasetChunkMaxBytes) || options.datasetChunkMaxBytes < 4)
    ) {
      throw new Error(
        `datasetChunkMaxBytes must be an integer >= 4 (received ${options.datasetChunkMaxBytes}).`
      );
    }
    this.backendMode = options.backendMode?.trim() || "sqlite";
    this.defaultClient = options.defaultClient?.trim() || "chaox-agent-server";
    this.datasetChunkMaxBytes = options.datasetChunkMaxBytes ?? DEFAULT_DATASET_CHUNK_MAX_BYTES;
    this.bx = new BxOperations(this);
    this.sx = new SxOperations(this);
    this.csteix = new CsteixOperations(this);
    this.xyz = new XyzOperations(this);
  }

  getDatabase(): SqlDatabase {
    return this.db;
  }

  getBackendMode(): string {
    return this.backendMode;
  }

  getServerName(): string {
    return this.defaultClient;
  }

  private async getAppState(app: AgentAppID): Promise<AppStateRow | null> {
    if (this.appStateCache.has(app)) {
      return this.appStateCache.get(app) ?? null;
    }
    const row = await this.db.prepare("SELECT * FROM app_state WHERE app = ?").bind(app).first<AppStateRow>();
    this.appStateCache.set(app, row);
    return row;
  }

  async lookupReceiptByRequestId(app: AgentAppID, requestId: string): Promise<Receipt | null> {
    const row = await this.db
      .prepare("SELECT * FROM receipts WHERE app = ? AND request_id = ?")
      .bind(app, requestId)
      .first<ReceiptRow>();
    return row ? mapReceiptRow(row) : null;
  }

  async findPendingEnvelope(app: AgentAppID, requestId: string): Promise<InboxEnvelope | null> {
    const row = await this.db
      .prepare("SELECT * FROM inbox WHERE app = ? AND request_id = ?")
      .bind(app, requestId)
      .first<InboxRow>();
    return row ? mapInboxRow(row) : null;
  }

  async updatePendingEnvelopePayload(
    app: AgentAppID,
    requestId: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    await this.db
      .prepare("UPDATE inbox SET payload_json = ? WHERE app = ? AND request_id = ?")
      .bind(JSON.stringify(payload), app, requestId)
      .run();
  }

  async deletePendingEnvelope(app: AgentAppID, requestId: string): Promise<boolean> {
    const existing = await this.findPendingEnvelope(app, requestId);
    if (!existing) return false;
    await this.db
      .prepare("DELETE FROM inbox WHERE app = ? AND request_id = ?")
      .bind(app, requestId)
      .run();
    return true;
  }

  async assertReadAccess(app: AgentAppID): Promise<{ row: AppStateRow | null; policy: PermissionPolicy | null }> {
    const state = await this.getAppState(app);
    if (!state) return { row: null, policy: null };
    const policy = parsePolicyFromRow(state);
    if (state.permission === "disabled" || !policy.allowRead) {
      throw new Error(
        `App '${app}' read access is disabled. Enable Read permission in ${app.toUpperCase()} Settings -> AI Assistant.`
      );
    }
    return { row: state, policy };
  }

  async assertDomainReadAllowed(app: AgentAppID, domain: string): Promise<void> {
    const { row, policy } = await this.assertReadAccess(app);
    if (!row) {
      throw new Error(
        `App '${app}' has not synced to this CHAOX Agent server yet. Open ${app.toUpperCase()} Settings -> AI Assistant and connect first.`
      );
    }
    if (policy && !policy.allowedDomains.includes(domain)) {
      throw new Error(
        `Domain '${domain}' is disabled by user policy in ${app.toUpperCase()}. Enable it in ${app.toUpperCase()} Settings -> AI Assistant.`
      );
    }
  }

  async assertActionDomainAllowed(app: AgentAppID, domain: string): Promise<void> {
    const state = await this.getAppState(app);
    if (!state) return;
    const policy = parsePolicyFromRow(state);
    if (!policy.allowedDomains.includes(domain)) {
      throw new Error(
        `Domain '${domain}' is disabled by user policy in ${app.toUpperCase()}. Enable it in ${app.toUpperCase()} Settings -> AI Assistant.`
      );
    }
  }

  async assertActionAllowed(
    app: AgentAppID,
    action: PermissionAction,
    domain: string
  ): Promise<AppStateRow> {
    const state = await this.getAppState(app);
    if (!state) {
      throw new Error(
        `App '${app}' has not synced to this CHAOX Agent server yet. Open ${app.toUpperCase()} Settings -> AI Assistant and connect first.`
      );
    }
    const policy = parsePolicyFromRow(state);
    if (state.permission === "disabled") {
      throw new Error(
        `App '${app}' is paused ('disabled'). Enable permissions in ${app.toUpperCase()} Settings -> AI Assistant.`
      );
    }
    if (!policy.allowedDomains.includes(domain)) {
      throw new Error(
        `Category '${domain}' is turned off by user policy in ${app.toUpperCase()}. Enable it in ${app.toUpperCase()} Settings -> AI Assistant.`
      );
    }
    if (action === "create" && !policy.allowCreate) {
      throw new Error(
        `App '${app}' does not allow adding records ('allowCreate' is off). Enable Add/Create in ${app.toUpperCase()} Settings.`
      );
    }
    if (action === "update" && !policy.allowUpdate) {
      throw new Error(
        `App '${app}' does not allow editing records ('allowUpdate' is off). Enable Edit/Update in ${app.toUpperCase()} Settings.`
      );
    }
    if (action === "delete" && !policy.allowDelete) {
      throw new Error(
        `App '${app}' does not allow deleting records ('allowDelete' is off). Enable Delete in ${app.toUpperCase()} Settings.`
      );
    }
    return state;
  }

  async readDataset<T>(app: AgentAppID, domain: string): Promise<T[] | null> {
    const row = await this.db
      .prepare("SELECT payload_json FROM app_dataset WHERE app = ? AND domain = ?")
      .bind(app, domain)
      .first<{ payload_json: string }>();
    if (!row) return null;

    const manifest = parseChunkedDatasetManifest(row.payload_json);
    if (!manifest) {
      return safeJsonParse<T[]>(row.payload_json) ?? [];
    }

    const { results } = await this.db
      .prepare(
        "SELECT chunk_index, chunk_data FROM app_dataset_chunks WHERE app = ? AND domain = ? ORDER BY chunk_index ASC"
      )
      .bind(app, domain)
      .all<Pick<AppDatasetChunkRow, "chunk_index" | "chunk_data">>();

    if (
      results.length !== manifest.chunkCount ||
      results.some((chunk, idx) => chunk.chunk_index !== idx)
    ) {
      throw new Error(
        `Dataset '${app}/${domain}' is incomplete (expected ${manifest.chunkCount} chunks, found ${results.length}). Re-sync from ${app.toUpperCase()} Settings -> AI Assistant.`
      );
    }

    const fullJson = results.map((chunk) => chunk.chunk_data).join("");
    return safeJsonParse<T[]>(fullJson) ?? [];
  }

  private buildDatasetWriteStatements(
    app: AgentAppID,
    domain: string,
    value: unknown,
    now: string
  ): SqlPreparedStatement[] {
    const payloadJson = JSON.stringify(value);
    const count = Array.isArray(value) ? value.length : 1;
    const split = splitUtf8Chunks(payloadJson, this.datasetChunkMaxBytes);
    const statements: SqlPreparedStatement[] = [
      this.db.prepare("DELETE FROM app_dataset_chunks WHERE app = ? AND domain = ?").bind(app, domain)
    ];

    if (!split.chunked) {
      statements.push(
        this.db
          .prepare(
            `INSERT OR REPLACE INTO app_dataset (app, domain, payload_json, record_count, updated_at)
             VALUES (?, ?, ?, ?, ?)`
          )
          .bind(app, domain, payloadJson, count, now)
      );
      return statements;
    }

    const manifest: ChunkedDatasetManifest = {
      __chaoxDatasetStorage: "chunked_v1",
      chunkCount: split.chunks.length,
      byteLength: split.totalBytes
    };

    statements.push(
      this.db
        .prepare(
          `INSERT OR REPLACE INTO app_dataset (app, domain, payload_json, record_count, updated_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .bind(app, domain, JSON.stringify(manifest), count, now)
    );

    for (let chunkIndex = 0; chunkIndex < split.chunks.length; chunkIndex += 1) {
      statements.push(
        this.db
          .prepare(
            `INSERT INTO app_dataset_chunks (app, domain, chunk_index, chunk_data, updated_at)
             VALUES (?, ?, ?, ?, ?)`
          )
          .bind(app, domain, chunkIndex, split.chunks[chunkIndex], now)
      );
    }

    return statements;
  }

  async readAppTimeZone(app: AgentAppID): Promise<string | undefined> {
    const state = await this.getAppState(app);
    if (!state) return undefined;
    const catalog = safeJsonParse<{ timeZoneIdentifier?: unknown }>(state.catalog_json);
    if (typeof catalog?.timeZoneIdentifier === "string" && catalog.timeZoneIdentifier.trim()) {
      return catalog.timeZoneIdentifier.trim();
    }
    const summary = safeJsonParse<{ timeZoneIdentifier?: unknown }>(state.summary_json);
    if (typeof summary?.timeZoneIdentifier === "string" && summary.timeZoneIdentifier.trim()) {
      return summary.timeZoneIdentifier.trim();
    }
    return undefined;
  }

  async readAppCatalog<T>(app: AgentAppID): Promise<T | null> {
    const state = await this.getAppState(app);
    if (!state?.catalog_json) return null;
    return safeJsonParse<T>(state.catalog_json);
  }

  async listPendingEnvelopes(app: AgentAppID): Promise<InboxEnvelope[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM inbox WHERE app = ? ORDER BY created_at ASC, rowid ASC")
      .bind(app)
      .all<InboxRow>();
    return results.map(mapInboxRow);
  }

  async checkReceipts(options: {
    app?: AgentAppID;
    requestId?: string;
    limit?: number;
  } = {}): Promise<{ receipts: Receipt[]; pending: InboxEnvelope[] }> {
    const limit = Math.max(1, Math.min(options.limit ?? 10, 50));

    let pendingRows: InboxRow[];
    if (options.requestId) {
      const q = options.app
        ? this.db
            .prepare("SELECT * FROM inbox WHERE app = ? AND request_id = ?")
            .bind(options.app, options.requestId)
        : this.db.prepare("SELECT * FROM inbox WHERE request_id = ?").bind(options.requestId);
      pendingRows = (await q.all<InboxRow>()).results;
    } else if (options.app) {
      pendingRows = (
        await this.db
          .prepare("SELECT * FROM inbox WHERE app = ? ORDER BY created_at ASC")
          .bind(options.app)
          .all<InboxRow>()
      ).results;
    } else {
      pendingRows = (
        await this.db.prepare("SELECT * FROM inbox ORDER BY created_at ASC").all<InboxRow>()
      ).results;
    }

    let receiptRows: ReceiptRow[];
    if (options.requestId) {
      const q = options.app
        ? this.db
            .prepare("SELECT * FROM receipts WHERE app = ? AND request_id = ?")
            .bind(options.app, options.requestId)
        : this.db.prepare("SELECT * FROM receipts WHERE request_id = ?").bind(options.requestId);
      receiptRows = (await q.all<ReceiptRow>()).results;
    } else if (options.app) {
      receiptRows = (
        await this.db
          .prepare("SELECT * FROM receipts WHERE app = ? ORDER BY processed_at DESC LIMIT ?")
          .bind(options.app, limit)
          .all<ReceiptRow>()
      ).results;
    } else {
      receiptRows = (
        await this.db
          .prepare("SELECT * FROM receipts ORDER BY processed_at DESC LIMIT ?")
          .bind(limit)
          .all<ReceiptRow>()
      ).results;
    }

    return {
      receipts: receiptRows.map(mapReceiptRow),
      pending: pendingRows.map(mapInboxRow)
    };
  }

  async getStatus(options: {
    app?: AgentAppID;
    requestId?: string;
    receiptLimit?: number;
    allowedApps?: AgentAppID[];
  } = {}): Promise<Record<string, unknown>> {
    const allowedAppSet = options.allowedApps?.length ? new Set(options.allowedApps) : null;
    if (options.app) {
      const requestedApp = ExchangeStore.parseAppId(options.app);
      if (allowedAppSet && !allowedAppSet.has(requestedApp)) {
        throw new Error(`App '${requestedApp}' is excluded by this endpoint's 'apps' scope.`);
      }
    }

    const [appStateRes, datasetRes, inboxCountsRes, activeWuxuCount, prefs, receiptInfo] = await Promise.all([
      this.db
        .prepare(
          "SELECT app, bundle_id, app_version, permission, policy_json, capabilities_json, last_sync_at, updated_at FROM app_state"
        )
        .all<Omit<AppStateRow, "catalog_json" | "summary_json">>(),
      this.db
        .prepare("SELECT app, domain, record_count, updated_at FROM app_dataset")
        .all<Omit<AppDatasetRow, "payload_json">>(),
      this.db
        .prepare("SELECT app, COUNT(*) AS cnt FROM inbox GROUP BY app")
        .all<{ app: string; cnt: number }>(),
      this.csteix.countActiveWuxu(),
      this.getPreferences(),
      this.checkReceipts({
        app: options.app,
        requestId: options.requestId,
        limit: options.receiptLimit ?? 10
      })
    ]);

    const pendingCounts: Record<string, number> = { sx: 0, bx: 0, csteix: 0, xyz: 0 };
    for (const row of inboxCountsRes.results) {
      pendingCounts[row.app] = Number(row.cnt ?? 0);
    }

    const countsByApp: Record<string, Record<string, number>> = {};
    for (const ds of datasetRes.results) {
      if (!countsByApp[ds.app]) countsByApp[ds.app] = {};
      countsByApp[ds.app][ds.domain] = ds.record_count;
    }

    const nowMs = Date.now();
    const visibleScopeApps: AgentAppID[] = allowedAppSet
      ? ACTIVE_CHAOX_APPS.filter((app) => allowedAppSet.has(app))
      : [...ACTIVE_CHAOX_APPS];

    const stateByApp = new Map<AgentAppID, AppStateRow>();
    const apps: Record<string, unknown> = {};
    let latestUpdate: string | null = null;
    for (const row of appStateRes.results) {
      const fullRow: AppStateRow = { ...row, catalog_json: null, summary_json: null };
      stateByApp.set(row.app as AgentAppID, fullRow);
      if (allowedAppSet && !allowedAppSet.has(row.app as AgentAppID)) {
        continue;
      }
      if (!latestUpdate || row.updated_at > latestUpdate) {
        latestUpdate = row.updated_at;
      }
      const policy = parsePolicyFromRow(fullRow);
      const datasetCounts: Record<string, number> = { ...(countsByApp[row.app] ?? {}) };
      if (
        row.app === "csteix" &&
        row.permission !== "disabled" &&
        policy.allowRead &&
        policy.allowedDomains.includes("wuxu")
      ) {
        datasetCounts.wuxu = activeWuxuCount;
      }
      const lastSyncAt = row.last_sync_at ?? row.updated_at;
      const { staleHours, isStale } = computeSyncStaleness(lastSyncAt, nowMs);
      apps[row.app] = {
        app: row.app,
        pillar: APP_PILLAR_META[row.app]?.pillar ?? "other",
        bundleId: row.bundle_id,
        appVersion: row.app_version,
        permission: row.permission,
        policy,
        datasetCounts,
        capabilities: safeJsonParse<string[]>(row.capabilities_json) ?? [],
        lastSyncAt,
        staleHours,
        isStale,
        pendingInboxCount: pendingCounts[row.app] ?? 0
      };
    }

    const unconnectedApps = visibleScopeApps.filter((app) => !stateByApp.has(app));
    const anyVisibleAppConnected = visibleScopeApps.some((app) => stateByApp.has(app));
    const guidance: Array<{ app: AgentAppID; pillar: string; reason: string; action: string }> = [];
    for (const app of visibleScopeApps) {
      const pillar = APP_PILLAR_META[app]?.pillar ?? "other";
      const row = stateByApp.get(app);
      if (!row) {
        guidance.push({
          app,
          pillar,
          reason: "not_connected",
          action: buildAppActionGuidance(app, "not_connected", anyVisibleAppConnected)
        });
        continue;
      }
      const policy = parsePolicyFromRow(row);
      if (row.permission === "disabled") {
        guidance.push({
          app,
          pillar,
          reason: "paused",
          action: buildAppActionGuidance(app, "paused", anyVisibleAppConnected)
        });
      } else if (!policy.allowRead) {
        guidance.push({
          app,
          pillar,
          reason: "read_disabled",
          action: buildAppActionGuidance(app, "read_disabled", anyVisibleAppConnected)
        });
      } else {
        const { staleHours, isStale } = computeSyncStaleness(row.last_sync_at ?? row.updated_at, nowMs);
        if (isStale) {
          guidance.push({
            app,
            pillar,
            reason: "stale_sync",
            action: buildAppActionGuidance(app, "stale_sync", anyVisibleAppConnected, staleHours)
          });
        }
      }
    }

    const filterAllowedReadable = <T extends { app: AgentAppID; op: string }>(items: T[]): T[] =>
      items.filter(
        (item) =>
          (!allowedAppSet || allowedAppSet.has(item.app)) &&
          isAppRecordReadable(stateByApp.get(item.app), item.op)
      );

    const visiblePendingInbox: Record<string, number> = allowedAppSet
      ? Object.fromEntries(
          (["sx", "bx", "csteix", "xyz"] as const)
            .filter((app) => allowedAppSet.has(app))
            .map((app) => [app, pendingCounts[app]])
        )
      : {
          sx: pendingCounts.sx,
          bx: pendingCounts.bx,
          csteix: pendingCounts.csteix,
          xyz: pendingCounts.xyz
        };

    const hasCustomPreferences = prefs.updatedAt !== null;
    const truncatedPrefs =
      hasCustomPreferences && prefs.content.length > 2000
        ? `${prefs.content.slice(0, 2000)}...`
        : prefs.content;

    const sxCredentialsAllowed = isSxCredentialsAllowed(stateByApp.get("sx"));
    const matchedPending = options.requestId
      ? filterAllowedReadable(receiptInfo.pending).map((env) =>
          env.app === "sx"
            ? { ...env, payload: sanitizeSxPendingPayload(env.payload, sxCredentialsAllowed) }
            : env
        )
      : undefined;

    return {
      backend: this.backendMode,
      schemaVersion: SCHEMA_VERSION,
      instructions:
        "See initialize instructions or chaox://guide/skill for full workflow rules. Call chaox_get_briefing for a one-shot 3-pillar daily or periodic overview.",
      updatedAt: latestUpdate,
      hasCustomPreferences,
      ...(hasCustomPreferences ? { preferences: truncatedPrefs } : {}),
      apps,
      unconnectedApps,
      guidance,
      pendingInbox: visiblePendingInbox,
      matchedPending,
      recentReceipts: filterAllowedReadable(receiptInfo.receipts)
    };
  }

  async readSxCatalog(): Promise<SxCatalog> {
    const { row, policy } = await this.assertReadAccess("sx");
    const catalog = safeJsonParse<SxCatalog>(row?.catalog_json);
    if (!catalog) {
      throw new Error("SX catalog is not uploaded yet. Sync SX with this server first.");
    }
    const filtered: SxCatalog = { ...catalog };
    if (policy && !policy.allowedDomains.includes("projects")) {
      filtered.projects = [];
    }
    if (policy && !policy.allowedDomains.includes("tags")) {
      filtered.tags = [];
    }
    if (Array.isArray(catalog.rules)) {
      filtered.rules = catalog.rules.map((rule) =>
        typeof rule === "string"
          ? rule.replace("00 means midnight or hour unknown", "use 00 only for a known payment in the midnight hour")
          : rule
      );
    }
    filtered.fieldGuide = {
      timeZone: filtered.timeZoneIdentifier ?? "UTC",
      expenseDisplayDateFormat:
        "YYYY-MM-DD-HH displays the 24-hour local payment hour (00-23) in timeZoneIdentifier. A historical -00 can also come from a date-only write.",
      incomeDisplayDateFormat:
        "YYYY-MM-DD (local calendar date; SX UI shows day precision without -HH).",
      expenseWriteFields: {
        amount: "Required number > 0: gross original payment before any refunds (never negative; use sx_record_refund for refunds).",
        projectName:
          "Required string: existing SX project/category name from catalog.projects with supportsExpense: true (never invent one-off merchants/items as projects; put those in note).",
        currency: "Optional 3-letter ISO-4217 code (e.g. CNY, USD); omit to inherit the project's default currency.",
        date:
          "Payment time as ISO-8601 with offset, SX format ('2026-11-22-12'), local date and time, or a calendar date plus a known hour. A bare date becomes local midnight. Omitting date and hour on create uses the device's current time.",
        hour: "Known 24-hour payment hour (0..23) in timeZoneIdentifier. Use 0 for the midnight hour. On create without a date, applies to today.",
        tags: "Optional string[]: OMIT to inherit the project's recentExpenseTags; pass [] to clear all tags; pass array to set exact tags (missing tags auto-create on device).",
        note: "Optional string (singular 'note' on write): merchant, dish, item, or order memo shown as one line on cards; put key details first.",
        credentialId:
          "Optional integer >= 1 (requires 'credentials' scope opt-in, must be linked to projectName). When omitted with 'credentials' enabled: auto-binds if the project has 1 linked credential; returns queued=false + credentialSelectionRequired=true + credentialCandidates if multiple exist so you MUST ask the user to choose; leaves unbound if 0 exist. Never auto-create credentials. Responses always return the bound credentialId (or null).",
        skipCredential:
          "Optional boolean: set true to explicitly leave the expense/income unbound without a credential (bypasses auto-bind and multi-credential selection prompt; cannot combine with credentialId).",
        requestId: "Optional idempotency key so retries never duplicate records.",
        client: "Optional short calling AI client label (e.g. 'claude', 'cursor')."
      },
      expenseReadFields: {
        id: "Positive integer record ID (-1 for items still queued in server inbox; use pendingRequestId to edit/cancel before sync).",
        projectId: "Owning project ID.",
        projectName: "Owning project/category name.",
        amount: "Gross payment amount before refunds.",
        refundTotal: "Sum of non-deleted refunds linked to this expense.",
        netAmount: "amount - refundTotal (primary figure shown in SX UI).",
        currency: "3-letter ISO-4217 currency code.",
        tags: "Applied tag names in pick order.",
        notes: "Expense memo (plural 'notes' on read; write tools use singular 'note').",
        paidAt: "UTC ISO-8601 timestamp stored by SX.",
        localDate: "YYYY-MM-DD calendar date in timeZoneIdentifier.",
        localHour: "Integer 0..23 24-hour clock hour in timeZoneIdentifier (the HH in YYYY-MM-DD-HH).",
        displayDate: "YYYY-MM-DD-HH exact timestamp string displayed in SX UI.",
        isAutoRecorded: "True if auto-generated by a scheduled recurring credential link.",
        credentialId: "Optional linked credential ID (present only when 'credentials' scope is enabled).",
        credentialName: "Optional linked credential username snapshot.",
        refunds: "Optional nested array of refunds on this expense."
      },
      commonPitfalls: [
        "The trailing -HH in SX dates like 2026-11-22-12 is the 24-hour local hour (00-23), NEVER minutes and NEVER a counter.",
        "projectName is an existing category/service bucket; put specific restaurant, dish, vendor, or item details in note.",
        "Omitting tags on create inherits the project's latest tags; passing [] explicitly clears tags.",
        "Write tools use 'note' (singular) for expense/income/refund memos, while list responses return 'notes' (plural).",
        "Ask for the payment time or defer the write when the hour is unknown. A bare date records local midnight.",
        "sx_update_expense, sx_update_income, sx_update_project, and sx_update_credential (and their delete tools) apply partial patches in FIFO order on device: omitted fields stay unchanged, and queued creates (id: -1) must be edited/cancelled via pendingRequestId — never pass id: -1 (non-positive IDs are strictly rejected).",
        "Credential binding rule (when 'credentials' scope is enabled): 1 linked credential -> server auto-binds; multiple -> server returns queued=false with credentialSelectionRequired=true and credentialCandidates so you MUST ask the user to choose (or pass skipCredential=true); 0 -> leaves blank and NEVER auto-creates a credential. Responses always include credentialId (or null)."
      ]
    };
    return filtered;
  }

  async readSxSummary(options: {
    period?: "today" | "week" | "month" | "year" | "allTime";
    mode?: "expense" | "income";
  } = {}): Promise<Record<string, unknown>> {
    const mode = options.mode ?? "expense";
    const domain = mode === "income" ? "incomes" : "expenses";
    await this.assertDomainReadAllowed("sx", domain);
    const row = await this.getAppState("sx");
    const summary = safeJsonParse<SxSummaryBundle>(row?.summary_json);
    if (!summary) {
      throw new Error("SX summary is not uploaded yet. Sync SX with this server first.");
    }
    const catalog = safeJsonParse<SxCatalog>(row?.catalog_json);
    const timeZone = catalog?.timeZoneIdentifier?.trim() || summary.timeZoneIdentifier?.trim() || "UTC";
    const todayLocalDate = localDateKey(new Date().toISOString(), timeZone);
    const summaryCurrency =
      summary.summaryCurrency ??
      catalog?.summaryCurrency ??
      "CNY";

    const period = options.period ?? "month";
    const committedBucket =
      summary[mode]?.[period] ??
      summary.periods?.[`${mode}.${period}`] ??
      summary.periods?.[period] ??
      null;

    const [dataset, pending] = await Promise.all([
      mode === "income"
        ? this.readDataset<SxIncomeRecord>("sx", "incomes")
        : this.readDataset<SxExpenseRecord>("sx", "expenses"),
      this.listPendingEnvelopes("sx")
    ]);

    const projectCurrencyMap = new Map<string, string>();
    for (const proj of catalog?.projects ?? []) {
      if (proj.name && proj.currency) {
        projectCurrencyMap.set(proj.name.trim().toLowerCase(), proj.currency.trim().toUpperCase());
      }
    }

    const resolveEnvelopeCurrency = (rawCurrency: unknown, rawProjectName: unknown): string => {
      if (typeof rawCurrency === "string" && rawCurrency.trim()) {
        return rawCurrency.trim().toUpperCase();
      }
      if (typeof rawProjectName === "string" && rawProjectName.trim()) {
        const projCur = projectCurrencyMap.get(rawProjectName.trim().toLowerCase());
        if (projCur) return projCur;
      }
      return summaryCurrency;
    };

    // Track committed records and overlay FIFO updates/deletes/refunds to compute exact period deltas.
    interface TrackedRecord {
      committedNet: number;
      committedCurrency: string;
      committedInPeriod: boolean;
      currentAmount: number;
      currentRefundOrReversal: number;
      currentCurrency: string;
      currentInPeriod: boolean;
      deleted: boolean;
    }
    const trackedById = new Map<number, TrackedRecord>();
    const parentInfoByChildId = new Map<number, { parentId: number; amount: number }>();

    for (const rec of dataset ?? []) {
      const iso = mode === "income" ? (rec as SxIncomeRecord).receivedAt : (rec as SxExpenseRecord).paidAt;
      const recLocalDate = rec.localDate?.trim() || localDateKey(iso, timeZone);
      const inPeriod = matchesSxPeriod(recLocalDate, period, todayLocalDate);
      const cur = (rec.currency || summaryCurrency).toUpperCase();
      const refundOrRev =
        mode === "income"
          ? Number((rec as SxIncomeRecord).reversalTotal ?? 0)
          : Number((rec as SxExpenseRecord).refundTotal ?? 0);
      trackedById.set(rec.id, {
        committedNet: Number(rec.netAmount ?? rec.amount - refundOrRev),
        committedCurrency: cur,
        committedInPeriod: inPeriod,
        currentAmount: Number(rec.amount),
        currentRefundOrReversal: refundOrRev,
        currentCurrency: cur,
        currentInPeriod: inPeriod,
        deleted: false
      });
      if (mode === "expense" && Array.isArray((rec as SxExpenseRecord).refunds)) {
        for (const r of (rec as SxExpenseRecord).refunds ?? []) {
          parentInfoByChildId.set(r.id, { parentId: rec.id, amount: Number(r.amount) });
        }
      } else if (mode === "income" && Array.isArray((rec as SxIncomeRecord).reversals)) {
        for (const rev of (rec as SxIncomeRecord).reversals ?? []) {
          parentInfoByChildId.set(rev.id, { parentId: rec.id, amount: Number(rev.amount) });
        }
      }
    }

    const createOp = mode === "income" ? "record_income" : "record_expense";
    const updateOp = mode === "income" ? "update_income" : "update_expense";
    const deleteOp = mode === "income" ? "delete_income" : "delete_expense";
    const childCreateOp = mode === "income" ? "record_income_reversal" : "record_refund";
    const childUpdateOp = mode === "income" ? "update_income_reversal" : "update_refund";
    const childDeleteOp = mode === "income" ? "delete_income_reversal" : "delete_refund";

    const pendingTotalsByCurrency: Record<string, number> = {};
    const addCurrencyDelta = (currency: string, delta: number) => {
      if (!Number.isFinite(delta) || delta === 0) return;
      pendingTotalsByCurrency[currency] =
        Math.round(((pendingTotalsByCurrency[currency] ?? 0) + delta) * 100) / 100;
    };

    const matchedPending: InboxEnvelope[] = [];
    let excludedOutOfPeriodCount = 0;

    for (const env of pending) {
      if (env.op === createOp) {
        const amount = Number(env.payload.amount);
        if (!Number.isFinite(amount) || amount <= 0) continue;
        const itemDateIso = typeof env.payload.date === "string" ? env.payload.date : env.createdAt;
        const itemLocalDate = localDateKey(itemDateIso, timeZone);
        if (!matchesSxPeriod(itemLocalDate, period, todayLocalDate)) {
          excludedOutOfPeriodCount += 1;
          continue;
        }
        const currency = resolveEnvelopeCurrency(env.payload.currency, env.payload.projectName);
        addCurrencyDelta(currency, amount);
        matchedPending.push(env);
      } else if (env.op === updateOp) {
        const target = trackedById.get(Number(env.payload.id));
        if (target && !target.deleted) {
          if (typeof env.payload.amount === "number" && Number.isFinite(env.payload.amount)) {
            target.currentAmount = env.payload.amount;
          }
          if (typeof env.payload.currency === "string" && env.payload.currency.trim()) {
            target.currentCurrency = env.payload.currency.trim().toUpperCase();
          }
          if (typeof env.payload.date === "string") {
            const newLocalDate = localDateKey(env.payload.date, timeZone);
            target.currentInPeriod = matchesSxPeriod(newLocalDate, period, todayLocalDate);
          }
          if (target.committedInPeriod || target.currentInPeriod) {
            matchedPending.push(env);
          } else {
            excludedOutOfPeriodCount += 1;
          }
        } else {
          matchedPending.push(env);
        }
      } else if (env.op === deleteOp) {
        const target = trackedById.get(Number(env.payload.id));
        if (target) {
          target.deleted = true;
          if (target.committedInPeriod) {
            matchedPending.push(env);
          } else {
            excludedOutOfPeriodCount += 1;
          }
        } else {
          matchedPending.push(env);
        }
      } else if (env.op === childCreateOp) {
        const parentId = Number(mode === "income" ? env.payload.incomeId : env.payload.paymentId);
        const target = trackedById.get(parentId);
        const amount = Number(env.payload.amount);
        if (target && Number.isFinite(amount) && amount > 0) {
          target.currentRefundOrReversal += amount;
          if (target.currentInPeriod || target.committedInPeriod) {
            matchedPending.push(env);
          } else {
            excludedOutOfPeriodCount += 1;
          }
        } else if (!target && Number.isFinite(amount) && amount > 0) {
          const itemLocalDate = localDateKey(
            typeof env.payload.date === "string" ? env.payload.date : env.createdAt,
            timeZone
          );
          if (matchesSxPeriod(itemLocalDate, period, todayLocalDate)) {
            addCurrencyDelta(summaryCurrency, -amount);
            matchedPending.push(env);
          } else {
            excludedOutOfPeriodCount += 1;
          }
        }
      } else if (env.op === childUpdateOp || env.op === childDeleteOp) {
        const childId = Number(env.payload.id);
        const parentInfo = parentInfoByChildId.get(childId);
        const target = parentInfo ? trackedById.get(parentInfo.parentId) : undefined;
        if (parentInfo && target) {
          if (env.op === childDeleteOp) {
            target.currentRefundOrReversal = Math.max(0, target.currentRefundOrReversal - parentInfo.amount);
            parentInfo.amount = 0;
          } else if (typeof env.payload.amount === "number" && Number.isFinite(env.payload.amount)) {
            const diff = env.payload.amount - parentInfo.amount;
            target.currentRefundOrReversal = Math.max(0, target.currentRefundOrReversal + diff);
            parentInfo.amount = env.payload.amount;
          }
          if (target.currentInPeriod || target.committedInPeriod) {
            matchedPending.push(env);
          } else {
            excludedOutOfPeriodCount += 1;
          }
        }
      } else if (env.op === "create_project") {
        if (typeof env.payload.name === "string" && typeof env.payload.currency === "string") {
          projectCurrencyMap.set(env.payload.name.trim().toLowerCase(), env.payload.currency.trim().toUpperCase());
        }
      }
    }

    for (const tracked of trackedById.values()) {
      const oldContribution = tracked.committedInPeriod ? tracked.committedNet : 0;
      const newNet = tracked.deleted ? 0 : Math.round((tracked.currentAmount - tracked.currentRefundOrReversal) * 100) / 100;
      const newContribution = tracked.currentInPeriod && !tracked.deleted ? newNet : 0;
      if (tracked.committedCurrency === tracked.currentCurrency) {
        addCurrencyDelta(tracked.currentCurrency, newContribution - oldContribution);
      } else {
        addCurrencyDelta(tracked.committedCurrency, -oldContribution);
        addCurrencyDelta(tracked.currentCurrency, newContribution);
      }
    }

    // Remove zero-delta entries so pendingTotalsByCurrency stays clean.
    for (const [cur, val] of Object.entries(pendingTotalsByCurrency)) {
      if (val === 0) delete pendingTotalsByCurrency[cur];
    }

    const effectiveSummaryCurrency = committedBucket?.currency ?? summaryCurrency;
    const committedTotal = typeof committedBucket?.netTotal === "number" ? committedBucket.netTotal : null;
    const sameCurrencyPending = pendingTotalsByCurrency[effectiveSummaryCurrency] ?? 0;
    const optimisticSameCurrencyTotal =
      committedTotal !== null ? Math.round((committedTotal + sameCurrencyPending) * 100) / 100 : null;

    const sxCredentialsAllowed = isSxCredentialsAllowed(row);

    return {
      generatedAt: summary.generatedAt ?? null,
      timeZoneIdentifier: timeZone,
      mode,
      period,
      summaryCurrency: effectiveSummaryCurrency,
      committedBucket,
      allBuckets: summary,
      optimisticOverlay: {
        pendingInboxCount: matchedPending.length,
        excludedOutOfPeriodCount,
        pendingTotalsByCurrency,
        optimisticSameCurrencyTotal,
        pendingRequests: matchedPending.map((env) => ({
          requestId: env.requestId,
          op: env.op,
          createdAt: env.createdAt,
          payload: sanitizeSxPendingPayload(env.payload, sxCredentialsAllowed)
        }))
      }
    };
  }

  async readBxSummary(options: { date?: string } = {}): Promise<Record<string, unknown>> {
    const { row, policy } = await this.assertReadAccess("bx");
    const summary = safeJsonParse<BxSummaryBundle>(row?.summary_json);
    const catalog = safeJsonParse<BxCatalog>(row?.catalog_json);
    if (!summary) {
      throw new Error("BX summary is not uploaded yet. Sync BX with this server first.");
    }

    const bxTimeZone = summary.timeZoneIdentifier?.trim() || catalog?.timeZoneIdentifier?.trim() || undefined;
    const allowFood = !policy || policy.allowedDomains.includes("food");
    const allowSkin = !policy || policy.allowedDomains.includes("skin");
    const allowToilet = !policy || policy.allowedDomains.includes("toilet");
    const allowWorkouts = !policy || policy.allowedDomains.includes("workouts");
    const allowSleep = !policy || policy.allowedDomains.includes("sleep");

    const requestedDate = validateCalendarDateKey(options.date, "date");
    const todayLocalDate = localDateKey(new Date().toISOString(), bxTimeZone);
    const targetDate = requestedDate || todayLocalDate;
    const summaryDate =
      summary.today?.date ?? (summary.generatedAt ? localDateKey(summary.generatedAt, bxTimeZone) : null);
    const summaryStale = Boolean(summaryDate && summaryDate !== todayLocalDate);
    const rawDay: BxDaySummary | null =
      summary.days?.find((day) => day.date === targetDate) ??
      (summary.today?.date === targetDate ? summary.today : null);

    const committedDay: BxDaySummary | null = rawDay
      ? {
          ...rawDay,
          ...(allowFood
            ? Array.isArray(rawDay.meals)
              ? {
                  meals: rawDay.meals.map((meal) => {
                    const name = typeof meal.name === "string" ? meal.name : "";
                    const rawNote = typeof meal.note === "string" ? meal.note : null;
                    const headline =
                      typeof meal.headline === "string" && meal.headline.trim()
                        ? meal.headline.trim()
                        : deriveBxHeadline(name, rawNote);
                    return {
                      ...meal,
                      headline,
                      note: extractBxInlineNote(name, rawNote)
                    };
                  })
                }
              : {}
            : {
                totalCalories: 0,
                unknownCaloriesCount: 0,
                mealCount: 0,
                meals: [],
                activeEnergyKcal: null,
                restingEnergyKcal: null,
                totalBurnedKcal: null,
                netEnergyKcal: null
              }),
          ...(allowSkin ? {} : { skinCount: 0 }),
          ...(allowToilet ? {} : { bowelCount: 0, urinationCount: 0, toiletCount: 0 })
        }
      : null;

    const pending = await this.listPendingEnvelopes("bx");
    const needsFoodDataset = allowFood && pending.some((e) => e.op === "update_food" || e.op === "delete_food");
    const needsSkinDataset = allowSkin && pending.some((e) => e.op === "update_skin" || e.op === "delete_skin");
    const needsToiletDataset = allowToilet && pending.some((e) => e.op === "update_toilet" || e.op === "delete_toilet");

    const [foodDataset, skinDataset, toiletDataset] = await Promise.all([
      needsFoodDataset ? this.readDataset<BxFoodRecord>("bx", "food") : Promise.resolve(null),
      needsSkinDataset ? this.readDataset<BxSkinRecord>("bx", "skin") : Promise.resolve(null),
      needsToiletDataset ? this.readDataset<BxToiletRecord>("bx", "toilet") : Promise.resolve(null)
    ]);

    const foodById = new Map((foodDataset ?? []).map((item) => [item.id, { ...item }]));
    const skinById = new Map((skinDataset ?? []).map((item) => [item.id, { ...item }]));
    const toiletById = new Map((toiletDataset ?? []).map((item) => [item.id, { ...item }]));

    const pendingMatched: InboxEnvelope[] = [];
    let pendingCaloriesDelta = 0;
    let pendingUnknownCaloriesDelta = 0;
    let pendingMealCountDelta = 0;
    let pendingSkinCountDelta = 0;
    let pendingBowelCountDelta = 0;
    let pendingUrinationCountDelta = 0;

    for (const env of pending) {
      if (allowFood && env.op === "record_food") {
        const recordedAt = typeof env.payload.recordedAt === "string" ? env.payload.recordedAt : env.createdAt;
        if (localDateKey(recordedAt, bxTimeZone) !== targetDate) continue;
        pendingMatched.push(env);
        pendingMealCountDelta += 1;
        const cal = env.payload.calories ?? env.payload.kilocalories;
        if (typeof cal === "number" && Number.isFinite(cal)) {
          pendingCaloriesDelta += cal;
        } else {
          pendingUnknownCaloriesDelta += 1;
        }
      } else if (allowFood && (env.op === "update_food" || env.op === "delete_food")) {
        const id = String(env.payload.id ?? "");
        const rec = foodById.get(id);
        if (!rec) continue;
        const oldInDay = localDateKey(rec.eatenAt, bxTimeZone) === targetDate;
        const oldCal = typeof rec.calories === "number" && Number.isFinite(rec.calories) ? rec.calories : null;
        if (env.op === "delete_food") {
          if (oldInDay) {
            pendingMatched.push(env);
            pendingMealCountDelta -= 1;
            if (oldCal !== null) pendingCaloriesDelta -= oldCal;
            else pendingUnknownCaloriesDelta -= 1;
          }
          foodById.delete(id);
        } else {
          const nextIso = typeof env.payload.recordedAt === "string" ? env.payload.recordedAt : rec.eatenAt;
          const nextCal =
            env.payload.clearCalories === true
              ? null
              : typeof env.payload.calories === "number"
                ? env.payload.calories
                : oldCal;
          const newInDay = localDateKey(nextIso, bxTimeZone) === targetDate;
          if (oldInDay || newInDay) {
            pendingMatched.push(env);
            if (oldInDay && !newInDay) {
              pendingMealCountDelta -= 1;
              if (oldCal !== null) pendingCaloriesDelta -= oldCal;
              else pendingUnknownCaloriesDelta -= 1;
            } else if (!oldInDay && newInDay) {
              pendingMealCountDelta += 1;
              if (nextCal !== null) pendingCaloriesDelta += nextCal;
              else pendingUnknownCaloriesDelta += 1;
            } else if (oldInDay && newInDay) {
              pendingCaloriesDelta += (nextCal ?? 0) - (oldCal ?? 0);
              pendingUnknownCaloriesDelta += (nextCal === null ? 1 : 0) - (oldCal === null ? 1 : 0);
            }
          }
          rec.eatenAt = nextIso;
          rec.calories = nextCal;
        }
      } else if (allowSkin && env.op === "record_skin") {
        const recordedAt = typeof env.payload.recordedAt === "string" ? env.payload.recordedAt : env.createdAt;
        if (localDateKey(recordedAt, bxTimeZone) !== targetDate) continue;
        pendingMatched.push(env);
        pendingSkinCountDelta += 1;
      } else if (allowSkin && (env.op === "update_skin" || env.op === "delete_skin")) {
        const id = String(env.payload.id ?? "");
        const rec = skinById.get(id);
        if (!rec) continue;
        const oldInDay = localDateKey(rec.appliedAt, bxTimeZone) === targetDate;
        if (env.op === "delete_skin") {
          if (oldInDay) {
            pendingMatched.push(env);
            pendingSkinCountDelta -= 1;
          }
          skinById.delete(id);
        } else {
          const nextIso = typeof env.payload.recordedAt === "string" ? env.payload.recordedAt : rec.appliedAt;
          const newInDay = localDateKey(nextIso, bxTimeZone) === targetDate;
          if (oldInDay !== newInDay) {
            pendingMatched.push(env);
            pendingSkinCountDelta += newInDay ? 1 : -1;
          } else if (oldInDay) {
            pendingMatched.push(env);
          }
          rec.appliedAt = nextIso;
        }
      } else if (allowToilet && env.op === "record_toilet") {
        const recordedAt = typeof env.payload.recordedAt === "string" ? env.payload.recordedAt : env.createdAt;
        if (localDateKey(recordedAt, bxTimeZone) !== targetDate) continue;
        pendingMatched.push(env);
        if (env.payload.kind === "urination") {
          pendingUrinationCountDelta += 1;
        } else {
          pendingBowelCountDelta += 1;
        }
      } else if (allowToilet && (env.op === "update_toilet" || env.op === "delete_toilet")) {
        const id = String(env.payload.id ?? "");
        const rec = toiletById.get(id);
        if (!rec) continue;
        const oldInDay = localDateKey(rec.occurredAt, bxTimeZone) === targetDate;
        const oldKind = rec.kind;
        if (env.op === "delete_toilet") {
          if (oldInDay) {
            pendingMatched.push(env);
            if (oldKind === "urination") pendingUrinationCountDelta -= 1;
            else pendingBowelCountDelta -= 1;
          }
          toiletById.delete(id);
        } else {
          const nextIso = typeof env.payload.recordedAt === "string" ? env.payload.recordedAt : rec.occurredAt;
          const nextKind = (typeof env.payload.kind === "string" ? env.payload.kind : oldKind) as BxToiletRecord["kind"];
          const newInDay = localDateKey(nextIso, bxTimeZone) === targetDate;
          if (oldInDay || newInDay) {
            pendingMatched.push(env);
            if (oldInDay) {
              if (oldKind === "urination") pendingUrinationCountDelta -= 1;
              else pendingBowelCountDelta -= 1;
            }
            if (newInDay) {
              if (nextKind === "urination") pendingUrinationCountDelta += 1;
              else pendingBowelCountDelta += 1;
            }
          }
          rec.occurredAt = nextIso;
          rec.kind = nextKind;
        }
      }
    }

    const committedBowel = committedDay?.bowelCount ?? 0;
    const committedUrination = committedDay?.urinationCount ?? 0;
    const committedToilet = committedDay?.toiletCount ?? committedBowel + committedUrination;
    const optimisticTotalCalories = Math.max(
      0,
      Math.round(((committedDay?.totalCalories ?? 0) + pendingCaloriesDelta) * 10) / 10
    );
    const hasCommittedBurned =
      allowFood &&
      typeof committedDay?.totalBurnedKcal === "number" &&
      Number.isFinite(committedDay.totalBurnedKcal);

    return {
      generatedAt: summary.generatedAt ?? null,
      timeZoneIdentifier: bxTimeZone ?? null,
      targetDate,
      summaryStale,
      committedDay,
      availableDays: summary.days?.map((day) => day.date) ?? [],
      catalog,
      ...(allowWorkouts && summary.muscleRecovery ? { muscleRecovery: summary.muscleRecovery } : {}),
      ...(allowSleep && summary.sleep ? { sleep: summary.sleep } : {}),
      optimisticOverlay: {
        pendingInboxCount: pendingMatched.length,
        optimisticTotals: {
          totalCalories: optimisticTotalCalories,
          unknownCaloriesCount: Math.max(0, (committedDay?.unknownCaloriesCount ?? 0) + pendingUnknownCaloriesDelta),
          mealCount: Math.max(0, (committedDay?.mealCount ?? 0) + pendingMealCountDelta),
          skinCount: Math.max(0, (committedDay?.skinCount ?? 0) + pendingSkinCountDelta),
          bowelCount: Math.max(0, committedBowel + pendingBowelCountDelta),
          urinationCount: Math.max(0, committedUrination + pendingUrinationCountDelta),
          toiletCount: Math.max(0, committedToilet + pendingBowelCountDelta + pendingUrinationCountDelta),
          ...(hasCommittedBurned
            ? {
                activeEnergyKcal: committedDay?.activeEnergyKcal ?? null,
                restingEnergyKcal: committedDay?.restingEnergyKcal ?? null,
                totalBurnedKcal: committedDay!.totalBurnedKcal!,
                netEnergyKcal: Math.round((optimisticTotalCalories - committedDay!.totalBurnedKcal!) * 10) / 10
              }
            : {})
        },
        pendingRequests: pendingMatched.map((env) => ({
          requestId: env.requestId,
          op: env.op,
          createdAt: env.createdAt,
          payload: env.payload
        }))
      }
    };
  }

  async listPending(options: { app?: AgentAppID; allowedApps?: AgentAppID[] } = {}): Promise<Record<string, unknown>> {
    const allowedAppSet = options.allowedApps?.length ? new Set(options.allowedApps) : null;
    let parsedApp: AgentAppID | undefined;
    if (options.app) {
      parsedApp = ExchangeStore.parseAppId(options.app);
      if (allowedAppSet && !allowedAppSet.has(parsedApp)) {
        throw new Error(`App '${parsedApp}' is excluded by this endpoint's 'apps' scope.`);
      }
      await this.assertReadAccess(parsedApp);
    }

    const rows = parsedApp
      ? (
          await this.db
            .prepare("SELECT * FROM inbox WHERE app = ? ORDER BY created_at ASC, rowid ASC")
            .bind(parsedApp)
            .all<InboxRow>()
        ).results
      : (
          await this.db
            .prepare("SELECT * FROM inbox ORDER BY created_at ASC, rowid ASC")
            .all<InboxRow>()
        ).results;

    const distinctApps = Array.from(new Set(rows.map((r) => r.app as AgentAppID)));
    const statePairs = await Promise.all(
      distinctApps.map(async (app) => [app, await this.getAppState(app)] as const)
    );
    const stateByApp = new Map<AgentAppID, AppStateRow | null>(statePairs);

    const visibleRows = rows.filter((row) => {
      const rowApp = row.app as AgentAppID;
      if (allowedAppSet && !allowedAppSet.has(rowApp)) return false;
      return isAppRecordReadable(stateByApp.get(rowApp) ?? undefined, row.op);
    });

    const [sxTz, bxTz] = await Promise.all([
      visibleRows.some((r) => r.app === "sx") ? this.readAppTimeZone("sx") : Promise.resolve(undefined),
      visibleRows.some((r) => r.app === "bx") ? this.readAppTimeZone("bx") : Promise.resolve(undefined)
    ]);

    const sxCredentialsAllowed = isSxCredentialsAllowed(stateByApp.get("sx"));

    const items = visibleRows.map((row) => {
      const env = mapInboxRow(row);
      const visiblePayload =
        env.app === "sx" ? sanitizeSxPendingPayload(env.payload, sxCredentialsAllowed) : env.payload;
      let resolvedLocalTime: Record<string, unknown> | undefined;
      if (env.app === "sx" && typeof visiblePayload.date === "string") {
        const meta = localDateTimeParts(visiblePayload.date, sxTz);
        if (meta) {
          resolvedLocalTime = {
            ...meta,
            timeZoneIdentifier: sxTz ?? "UTC"
          };
        }
      } else if (env.app === "bx" && typeof visiblePayload.recordedAt === "string") {
        const meta = localDateTimeParts(visiblePayload.recordedAt, bxTz);
        if (meta) {
          resolvedLocalTime = {
            localDate: meta.localDate,
            localTime: meta.localTime,
            timeZoneIdentifier: bxTz ?? "UTC"
          };
        }
      }
      return {
        requestId: env.requestId,
        app: env.app,
        op: env.op,
        createdAt: env.createdAt,
        source: env.source,
        payload: visiblePayload,
        ...(resolvedLocalTime ? { resolvedLocalTime } : {})
      };
    });

    return {
      totalCount: items.length,
      items
    };
  }

  async cancelPending(
    requestIdInput: string,
    options: { allowedApps?: AgentAppID[] } = {}
  ): Promise<Record<string, unknown>> {
    const cleanId = requireNonEmptyString(requestIdInput, "requestId");
    const allowedAppSet = options.allowedApps?.length ? new Set(options.allowedApps) : null;
    const row = await this.db
      .prepare("SELECT * FROM inbox WHERE request_id = ?")
      .bind(cleanId)
      .first<InboxRow>();

    if (!row) {
      const receiptRow = await this.db
        .prepare("SELECT * FROM receipts WHERE request_id = ?")
        .bind(cleanId)
        .first<ReceiptRow>();
      if (receiptRow) {
        if (allowedAppSet && !allowedAppSet.has(receiptRow.app as AgentAppID)) {
          throw new Error(`Pending request '${cleanId}' was not found in inbox.`);
        }
        const receiptState = await this.getAppState(receiptRow.app as AgentAppID);
        if (!isAppRecordReadable(receiptState ?? undefined, receiptRow.op)) {
          throw new Error(`Pending request '${cleanId}' was not found in inbox.`);
        }
        const receipt = mapReceiptRow(receiptRow);
        const recordHint = receipt.recordId ? ` (recordId: ${receipt.recordId})` : "";
        throw new Error(
          `Request '${cleanId}' already left the pending inbox and has receipt status '${receipt.status}'${recordHint}. Use the app's update or delete tool on that record instead.`
        );
      }
      throw new Error(`Pending request '${cleanId}' was not found in inbox.`);
    }

    const app = ExchangeStore.parseAppId(row.app);
    if (allowedAppSet && !allowedAppSet.has(app)) {
      throw new Error(`App '${app}' is excluded by this endpoint's 'apps' scope.`);
    }
    const state = await this.getAppState(app);
    if (state) {
      const policy = parsePolicyFromRow(state);
      if (state.permission === "disabled") {
        throw new Error(`App '${app}' is disabled. Enable permissions in ${app.toUpperCase()} Settings -> AI Assistant.`);
      }
      const domain = OP_DOMAIN_MAP[row.op];
      if (domain && !policy.allowedDomains.includes(domain)) {
        throw new Error(`Category '${domain}' is disabled by user policy in ${app.toUpperCase()}.`);
      }
      const opKind = opKindForPermission(row.op);
      if (opKind === "create" && !policy.allowCreate && !policy.allowDelete) {
        throw new Error(`App '${app}' permission policy does not allow cancelling queued create '${row.op}'.`);
      }
      if (opKind === "update" && !policy.allowUpdate && !policy.allowDelete) {
        throw new Error(`App '${app}' permission policy does not allow cancelling queued update '${row.op}'.`);
      }
      if (opKind === "delete" && !policy.allowDelete) {
        throw new Error(`App '${app}' permission policy does not allow cancelling queued delete '${row.op}'.`);
      }
    }

    await this.db.prepare("DELETE FROM inbox WHERE request_id = ?").bind(cleanId).run();
    const rawCancelledPayload = safeJsonParse<Record<string, unknown>>(row.payload_json) ?? {};
    const cancelledPayload =
      app === "sx"
        ? sanitizeSxPendingPayload(rawCancelledPayload, isSxCredentialsAllowed(state))
        : rawCancelledPayload;

    let warnings: string[] | undefined;
    let dependentPendingRequestIds: string[] | undefined;
    if (app === "sx" && row.op === "create_project") {
      const cancelledProjectName =
        typeof rawCancelledPayload.name === "string" ? rawCancelledPayload.name.trim() : "";
      if (cancelledProjectName) {
        const remainingPending = await this.listPendingEnvelopes("sx");
        const allowedDomains = state ? parsePolicyFromRow(state).allowedDomains : null;
        const dependents = findPendingProjectNameDependents(
          remainingPending,
          cancelledProjectName,
          cleanId
        ).filter((env) => {
          if (!allowedDomains) return true;
          const domain = OP_DOMAIN_MAP[env.op];
          return !domain || allowedDomains.includes(domain);
        });
        if (dependents.length > 0) {
          dependentPendingRequestIds = dependents.map((env) => env.requestId);
          const depSummary = dependents.map((env) => `${env.requestId} (${env.op})`).join(", ");
          warnings = [
            `Cancelled queued SX project '${cancelledProjectName}', but ${dependents.length} remaining pending request(s) still reference it: ${depSummary}. Those queued requests will fail on iOS sync unless also cancelled or updated.`
          ];
        }
      }
    }

    return {
      cancelled: true,
      app,
      op: row.op,
      requestId: cleanId,
      cancelledPayload,
      ...(warnings ? { warnings, dependentPendingRequestIds } : {})
    };
  }

  async updatePreferences(options: { content?: string; append?: string }): Promise<{ content: string; updatedAt: string }> {
    const hasContent = options.content !== undefined;
    const hasAppend = options.append !== undefined;
    if (!hasContent && !hasAppend) {
      throw new Error("Provide either 'content' (full Markdown replacement) or 'append' (note line/section to append).");
    }
    if (hasContent && hasAppend) {
      throw new Error("Provide either 'content' or 'append', not both.");
    }

    if (hasContent) {
      const { updatedAt } = await this.setPreferences(options.content ?? "");
      return { content: options.content ?? "", updatedAt };
    }

    const addition = requireNonEmptyString(options.append, "append");
    const existing = await this.getPreferences();
    const base =
      existing.updatedAt === null
        ? "# Personal CHAOX Assistant Preferences"
        : existing.content.trimEnd();
    const nextContent = base ? `${base}\n\n${addition}` : addition;
    const { updatedAt } = await this.setPreferences(nextContent);
    return { content: nextContent, updatedAt };
  }

  async getBriefing(options: {
    date?: string;
    from?: string;
    to?: string;
    apps?: string[];
  } = {}): Promise<Record<string, unknown>> {
    const requestedApps: AgentAppID[] = options.apps?.length
      ? Array.from(new Set(options.apps.map((a) => ExchangeStore.parseAppId(a))))
      : ["sx", "bx", "csteix", "xyz"];

    const dateParam = validateCalendarDateKey(options.date, "date");
    const fromParam = validateCalendarDateKey(options.from, "from");
    const toParam = validateCalendarDateKey(options.to, "to");
    if (dateParam && (fromParam || toParam)) {
      throw new Error("Pass either 'date' (single day) or 'from'/'to' (date range), not both.");
    }

    const [stateRowsRes, inboxCountsRes, prefs] = await Promise.all([
      this.db.prepare("SELECT * FROM app_state").all<AppStateRow>(),
      this.db
        .prepare("SELECT app, COUNT(*) AS cnt FROM inbox GROUP BY app")
        .all<{ app: string; cnt: number }>(),
      this.getPreferences()
    ]);

    for (const row of stateRowsRes.results) {
      this.appStateCache.set(row.app as AgentAppID, row);
    }
    const pendingCounts: Record<string, number> = { sx: 0, bx: 0, csteix: 0, xyz: 0 };
    for (const row of inboxCountsRes.results) {
      pendingCounts[row.app] = Number(row.cnt ?? 0);
    }

    const stateByApp = new Map(stateRowsRes.results.map((r) => [r.app as AgentAppID, r]));
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    let unifiedTimeZone = "UTC";
    for (const candidate of ACTIVE_CHAOX_APPS) {
      if (!requestedApps.includes(candidate)) continue;
      const tz = extractTimeZoneFromAppRow(stateByApp.get(candidate));
      if (tz) {
        unifiedTimeZone = tz;
        break;
      }
    }

    const todayInUnifiedTz = localDateKey(nowIso, unifiedTimeZone);
    let rangeFrom: string;
    let rangeTo: string;
    let effectiveDate: string;
    if (dateParam) {
      rangeFrom = dateParam;
      rangeTo = dateParam;
      effectiveDate = dateParam;
    } else if (fromParam || toParam) {
      rangeTo = toParam ?? todayInUnifiedTz;
      rangeFrom = fromParam ?? rangeTo;
      effectiveDate = rangeTo;
    } else {
      effectiveDate = todayInUnifiedTz;
      rangeFrom = effectiveDate;
      rangeTo = effectiveDate;
    }
    if (rangeFrom > rangeTo) {
      throw new Error(`Invalid date range: 'from' (${rangeFrom}) must be on or before 'to' (${rangeTo}).`);
    }
    const rangeDays = calendarDaysInclusive(rangeFrom, rangeTo);
    const rangeMode: "day" | "range" = rangeFrom === rangeTo ? "day" : "range";
    const briefingRange = { from: rangeFrom, to: rangeTo, days: rangeDays, mode: rangeMode };

    const anyVisibleAppConnected = requestedApps.some((app) => stateByApp.has(app));
    const appsStatus: Record<string, unknown> = {};
    const missingApps: Array<{ app: AgentAppID; pillar: string; status: string; action: string }> = [];
    const attention: Array<{ app: AgentAppID; pillar: string; kind: string; message: string }> = [];

    for (const app of requestedApps) {
      const pillar = APP_PILLAR_META[app]?.pillar ?? "other";
      const displayName = APP_PILLAR_META[app]?.displayName ?? app.toUpperCase();
      const row = stateByApp.get(app);
      if (!row) {
        const action = buildAppActionGuidance(app, "not_connected", anyVisibleAppConnected);
        appsStatus[app] = {
          connected: false,
          pillar,
          permission: "disabled",
          pendingInboxCount: pendingCounts[app] ?? 0
        };
        missingApps.push({ app, pillar, status: "not_connected", action });
        attention.push({ app, pillar, kind: "not_connected", message: action });
      } else {
        const policy = parsePolicyFromRow(row);
        const lastSyncAt = row.last_sync_at ?? row.updated_at;
        const { staleHours, isStale } = computeSyncStaleness(lastSyncAt, nowMs);
        const pendingInboxCount = pendingCounts[app] ?? 0;
        appsStatus[app] = {
          connected: true,
          pillar,
          permission: row.permission,
          allowRead: policy.allowRead,
          allowedDomains: policy.allowedDomains,
          lastSyncAt,
          staleHours,
          isStale,
          pendingInboxCount
        };
        if (row.permission === "disabled") {
          const action = buildAppActionGuidance(app, "paused", anyVisibleAppConnected);
          missingApps.push({ app, pillar, status: "paused", action });
          attention.push({ app, pillar, kind: "paused", message: action });
        } else if (!policy.allowRead) {
          const action = buildAppActionGuidance(app, "read_disabled", anyVisibleAppConnected);
          missingApps.push({ app, pillar, status: "read_disabled", action });
          attention.push({ app, pillar, kind: "read_disabled", message: action });
        } else {
          if (isStale) {
            attention.push({
              app,
              pillar,
              kind: "stale_sync",
              message: buildAppActionGuidance(app, "stale_sync", anyVisibleAppConnected, staleHours)
            });
          }
          if (pendingInboxCount > 0) {
            attention.push({
              app,
              pillar,
              kind: "pending_inbox",
              message: `${pendingInboxCount} queued write(s) waiting in ${displayName} inbox for device sync.`
            });
          }
        }
      }
    }

    const compactBucket = (res: Record<string, unknown> | null) => {
      if (!res) return null;
      const committed = res.committedBucket as Record<string, unknown> | null;
      const overlay = res.optimisticOverlay as Record<string, unknown>;
      return {
        summaryCurrency: res.summaryCurrency,
        committedNetTotal: committed?.netTotal ?? null,
        committedRecordCount: committed?.recordCount ?? null,
        pendingInboxCount: overlay?.pendingInboxCount ?? 0,
        pendingTotalsByCurrency: overlay?.pendingTotalsByCurrency ?? {},
        optimisticSameCurrencyTotal: overlay?.optimisticSameCurrencyTotal ?? null
      };
    };

    const compactCashFlowRange = (res: Record<string, unknown> | null) => {
      if (!res) return null;
      const agg = (res.aggregates ?? {}) as {
        recordCount?: number;
        pendingDeleteCount?: number;
        totalsByCurrency?: Record<string, Record<string, number>>;
        byProject?: Array<Record<string, unknown>>;
        byTag?: Array<Record<string, unknown>>;
      };
      return {
        from: rangeFrom,
        to: rangeTo,
        datasetUploaded: Boolean(res.datasetUploaded),
        recordCount: agg.recordCount ?? 0,
        pendingDeleteCount: agg.pendingDeleteCount ?? 0,
        totalsByCurrency: agg.totalsByCurrency ?? {},
        topProjects: (agg.byProject ?? []).slice(0, 5),
        topTags: (agg.byTag ?? []).slice(0, 5)
      };
    };

    const buildSxBriefing = async () => {
      const row = stateByApp.get("sx");
      if (!row) return null;
      const policy = parsePolicyFromRow(row);
      if (row.permission === "disabled" || !policy.allowRead) {
        return { enabled: false, reason: "read_disabled", paused: row.permission === "disabled" };
      }
      const allowed = new Set(policy.allowedDomains);
      const catalog = safeJsonParse<SxCatalog>(row.catalog_json);
      const summaryBundle = safeJsonParse<SxSummaryBundle>(row.summary_json);
      const sxTz = catalog?.timeZoneIdentifier?.trim() || summaryBundle?.timeZoneIdentifier?.trim() || undefined;
      const sxToday = localDateKey(nowIso, sxTz ?? unifiedTimeZone);
      const summaryGeneratedDate = summaryBundle?.generatedAt
        ? localDateKey(summaryBundle.generatedAt, sxTz ?? unifiedTimeZone)
        : null;
      const summaryStale = Boolean(summaryGeneratedDate && summaryGeneratedDate !== sxToday);

      const [todayExp, monthExp, todayInc, monthInc, rangeExpPage, rangeIncPage] = await Promise.all([
        allowed.has("expenses") && row.summary_json
          ? this.readSxSummary({ period: "today", mode: "expense" }).catch(() => null)
          : Promise.resolve(null),
        allowed.has("expenses") && row.summary_json
          ? this.readSxSummary({ period: "month", mode: "expense" }).catch(() => null)
          : Promise.resolve(null),
        allowed.has("incomes") && row.summary_json
          ? this.readSxSummary({ period: "today", mode: "income" }).catch(() => null)
          : Promise.resolve(null),
        allowed.has("incomes") && row.summary_json
          ? this.readSxSummary({ period: "month", mode: "income" }).catch(() => null)
          : Promise.resolve(null),
        allowed.has("expenses")
          ? this.sx.listExpenses({ from: rangeFrom, to: rangeTo, limit: 1 }).catch(() => null)
          : Promise.resolve(null),
        allowed.has("incomes")
          ? this.sx.listIncomes({ from: rangeFrom, to: rangeTo, limit: 1 }).catch(() => null)
          : Promise.resolve(null)
      ]);

      if (summaryStale && rangeMode === "day" && rangeFrom === sxToday) {
        attention.push({
          app: "sx",
          pillar: "cashFlow",
          kind: "summary_stale",
          message: `SX cached summary was generated on ${summaryGeneratedDate} (behind ${sxToday}); prefer 'inRange' dataset aggregates or sync SX.`
        });
      }

      const allProjects = allowed.has("projects") ? catalog?.projects ?? [] : [];
      return {
        enabled: true,
        timeZoneIdentifier: sxTz ?? null,
        summaryCurrency: catalog?.summaryCurrency ?? summaryBundle?.summaryCurrency ?? null,
        supportedCurrencies: catalog?.supportedCurrencies ?? [],
        summaryGeneratedAt: summaryBundle?.generatedAt ?? null,
        summaryStale,
        range: briefingRange,
        expense: {
          today: compactBucket(todayExp),
          month: compactBucket(monthExp),
          ...(allowed.has("expenses") ? { inRange: compactCashFlowRange(rangeExpPage) } : {})
        },
        income: {
          today: compactBucket(todayInc),
          month: compactBucket(monthInc),
          ...(allowed.has("incomes") ? { inRange: compactCashFlowRange(rangeIncPage) } : {})
        },
        ...(allowed.has("projects")
          ? {
              expenseProjects: allProjects
                .filter((p) => p.supportsExpense !== false)
                .map((p) => ({ name: p.name, currency: p.currency, recentTags: p.recentExpenseTags ?? [] })),
              incomeProjects: allProjects
                .filter((p) => p.supportsIncome)
                .map((p) => ({ name: p.name, currency: p.currency, recentTags: p.recentIncomeTags ?? [] }))
            }
          : {}),
        ...(allowed.has("tags") && catalog?.tags ? { tags: catalog.tags } : {})
      };
    };

    const buildBxBriefing = async () => {
      const row = stateByApp.get("bx");
      if (!row) return null;
      const policy = parsePolicyFromRow(row);
      if (row.permission === "disabled" || !policy.allowRead) {
        return { enabled: false, reason: "read_disabled", paused: row.permission === "disabled" };
      }
      const allowed = new Set(policy.allowedDomains);
      const summaryBundle = safeJsonParse<BxSummaryBundle>(row.summary_json);
      const catalog = safeJsonParse<BxCatalog>(row.catalog_json);
      const bxTz = summaryBundle?.timeZoneIdentifier?.trim() || catalog?.timeZoneIdentifier?.trim() || undefined;
      const targetDate = rangeTo;

      const [bxSummary, sleepLatestPage, sleepRangePage, workoutsPage] = await Promise.all([
        summaryBundle ? this.readBxSummary({ date: targetDate }).catch(() => null) : Promise.resolve(null),
        allowed.has("sleep") ? this.bx.listSleep({ to: rangeTo, limit: 1 }).catch(() => null) : Promise.resolve(null),
        allowed.has("sleep") && rangeMode === "range"
          ? this.bx.listSleep({ from: rangeFrom, to: rangeTo, limit: 31 }).catch(() => null)
          : Promise.resolve(null),
        allowed.has("workouts")
          ? this.bx.listWorkouts({ from: rangeFrom, to: rangeTo, limit: 20 }).catch(() => null)
          : Promise.resolve(null)
      ]);

      const needsFoodRange = allowed.has("food") && (rangeMode === "range" || !bxSummary?.committedDay);
      const foodRangePage = needsFoodRange
        ? await this.bx.listFood({ from: rangeFrom, to: rangeTo, limit: 1 }).catch(() => null)
        : null;

      const summaryStale = Boolean(bxSummary?.summaryStale);
      const bxToday = localDateKey(nowIso, bxTz ?? unifiedTimeZone);
      if (summaryStale && rangeMode === "day" && targetDate === bxToday) {
        attention.push({
          app: "bx",
          pillar: "body",
          kind: "summary_stale",
          message: `BX cached summary is from ${summaryBundle?.today?.date ?? "an earlier day"} (behind ${bxToday}); open BX to sync fresh daily energy and recovery metrics.`
        });
      }

      const sleepItems = (sleepLatestPage?.items as Array<Record<string, unknown>> | undefined) ?? [];
      const fallbackSummarySleep =
        summaryBundle?.sleep?.latestNight && summaryBundle.sleep.latestNight.day <= rangeTo
          ? summaryBundle.sleep.latestNight
          : null;
      const latestSleepRaw = sleepItems[0] ?? fallbackSummarySleep;
      const latestSleep = latestSleepRaw
        ? {
            day: latestSleepRaw.day,
            asleepMinutes: latestSleepRaw.asleepMinutes,
            inBedMinutes: latestSleepRaw.inBedMinutes ?? null,
            stagesMinutes: latestSleepRaw.stagesMinutes
          }
        : null;

      const sleepVitals =
        allowed.has("sleep") && summaryBundle?.sleep
          ? {
              averageAsleepMinutes7d: summaryBundle.sleep.averageAsleepMinutes7d ?? null,
              nightsCount7d: summaryBundle.sleep.nightsCount7d ?? 0,
              latestRestingHeartRateBpm: summaryBundle.sleep.latestRestingHeartRateBpm ?? null,
              latestRestingHeartRateAt: summaryBundle.sleep.latestRestingHeartRateAt ?? null,
              latestHeartRateVariabilityMs: summaryBundle.sleep.latestHeartRateVariabilityMs ?? null,
              latestHeartRateVariabilityAt: summaryBundle.sleep.latestHeartRateVariabilityAt ?? null
            }
          : null;

      const sleepInRange =
        allowed.has("sleep") && sleepRangePage
          ? {
              from: rangeFrom,
              to: rangeTo,
              nightsCount: Number(sleepRangePage.totalCount ?? 0),
              averageAsleepMinutes: (sleepRangePage.averageAsleepMinutes as number | null) ?? null
            }
          : null;

      const workoutItems = (workoutsPage?.items as Array<Record<string, unknown>> | undefined) ?? [];
      return {
        enabled: true,
        targetDate,
        range: briefingRange,
        timeZoneIdentifier: bxTz ?? null,
        summaryStale,
        summary: bxSummary
          ? {
              committedDay: bxSummary.committedDay,
              optimisticOverlay: bxSummary.optimisticOverlay,
              recentSkinNames: (bxSummary.catalog as BxCatalog | null)?.recentSkinNames ?? {}
            }
          : null,
        ...(allowed.has("food") && foodRangePage
          ? {
              foodInRange: {
                from: rangeFrom,
                to: rangeTo,
                datasetUploaded: Boolean(foodRangePage.datasetUploaded),
                ...((foodRangePage.aggregates as Record<string, unknown> | undefined) ?? {})
              }
            }
          : {}),
        ...(allowed.has("sleep")
          ? {
              latestSleep,
              ...(sleepVitals ? { sleepVitals } : {}),
              ...(sleepInRange ? { sleepInRange } : {})
            }
          : {}),
        ...(allowed.has("workouts")
          ? {
              workoutsOnDate: workoutItems.map((w) => ({
                id: w.id,
                date: typeof w.start === "string" ? localDateKey(w.start, bxTz) : targetDate,
                effectiveActivityName: w.effectiveActivityName,
                durationMinutes: w.durationMinutes,
                activeEnergyKcal: w.activeEnergyKcal ?? null,
                exerciseCount: Array.isArray(w.exercises) ? w.exercises.length : 0
              })),
              workoutAggregates: (workoutsPage?.aggregates as Record<string, unknown> | undefined) ?? null,
              ...(summaryBundle?.muscleRecovery ? { muscleRecovery: summaryBundle.muscleRecovery } : {})
            }
          : {})
      };
    };

    const buildCsteixBriefing = async () => {
      const row = stateByApp.get("csteix");
      if (!row) return null;
      const policy = parsePolicyFromRow(row);
      if (row.permission === "disabled" || !policy.allowRead) {
        return { enabled: false, reason: "read_disabled", paused: row.permission === "disabled" };
      }
      return {
        enabled: true,
        ...(await this.csteix.getSummary({ from: rangeFrom, to: rangeTo }))
      };
    };

    const buildXyzBriefing = async () => {
      const row = stateByApp.get("xyz");
      if (!row) return null;
      const policy = parsePolicyFromRow(row);
      if (row.permission === "disabled" || !policy.allowRead) {
        return { enabled: false, reason: "read_disabled", paused: row.permission === "disabled" };
      }
      return {
        enabled: true,
        ...(await this.xyz.getSummary())
      };
    };

    const [sxData, bxData, csteixData, xyzData] = await Promise.all([
      requestedApps.includes("sx") ? buildSxBriefing() : Promise.resolve(null),
      requestedApps.includes("bx") ? buildBxBriefing() : Promise.resolve(null),
      requestedApps.includes("csteix") ? buildCsteixBriefing() : Promise.resolve(null),
      requestedApps.includes("xyz") ? buildXyzBriefing() : Promise.resolve(null)
    ]);

    const resolvePillarStatus = (app: AgentAppID): "connected" | "not_connected" | "paused" | "read_disabled" => {
      const row = stateByApp.get(app);
      if (!row) return "not_connected";
      if (row.permission === "disabled") return "paused";
      if (!parsePolicyFromRow(row).allowRead) return "read_disabled";
      return "connected";
    };

    const pillars: Record<string, unknown> = {};

    if (requestedApps.includes("bx")) {
      const status = resolvePillarStatus("bx");
      const bxTyped = bxData as Record<string, unknown> | null;
      if (status !== "connected" || !bxTyped?.enabled) {
        pillars.body = { app: "bx", label: APP_PILLAR_META.bx.label, status };
      } else {
        const bxSummaryObj = bxTyped.summary as {
          committedDay?: BxDaySummary | null;
          optimisticOverlay?: { optimisticTotals?: Record<string, unknown> };
        } | null;
        const optTotals = bxSummaryObj?.optimisticOverlay?.optimisticTotals;
        const foodInRange = bxTyped.foodInRange as Record<string, unknown> | undefined;
        const latestSleep = bxTyped.latestSleep as { day?: string; asleepMinutes?: number } | null | undefined;
        const sleepVitals = bxTyped.sleepVitals as Record<string, unknown> | undefined;
        const sleepInRange = bxTyped.sleepInRange as { nightsCount?: number; averageAsleepMinutes?: number | null } | undefined;
        const workoutAgg = bxTyped.workoutAggregates as {
          workoutCount?: number;
          totalDurationMinutes?: number;
          totalVolumeKg?: number;
        } | null | undefined;
        const muscleRecovery = bxTyped.muscleRecovery as {
          suggestedAreas?: string[];
          restingMuscles?: unknown[];
        } | undefined;
        const useFoodRange = rangeMode === "range" || (!bxSummaryObj?.committedDay && Boolean(foodInRange?.datasetUploaded));
        const bxRowPolicy = parsePolicyFromRow(stateByApp.get("bx")!);
        const bxAllowed = new Set(bxRowPolicy.allowedDomains);

        pillars.body = {
          app: "bx",
          label: APP_PILLAR_META.bx.label,
          status,
          ...(bxAllowed.has("food")
            ? {
                calories: useFoodRange
                  ? (foodInRange?.totalCalories ?? 0)
                  : (optTotals?.totalCalories ?? 0),
                mealCount: useFoodRange
                  ? (foodInRange?.recordCount ?? 0)
                  : (optTotals?.mealCount ?? 0),
                ...(rangeMode === "day" && optTotals?.totalBurnedKcal !== undefined
                  ? {
                      totalBurnedKcal: optTotals.totalBurnedKcal,
                      netEnergyKcal: optTotals.netEnergyKcal ?? null
                    }
                  : {})
              }
            : {}),
          ...(bxAllowed.has("sleep")
            ? {
                latestSleepDay: latestSleep?.day ?? null,
                latestSleepMinutes: latestSleep?.asleepMinutes ?? null,
                ...(sleepInRange
                  ? {
                      sleepNightsInRange: sleepInRange.nightsCount ?? 0,
                      averageAsleepMinutesInRange: sleepInRange.averageAsleepMinutes ?? null
                    }
                  : {}),
                ...(sleepVitals
                  ? {
                      averageAsleepMinutes7d: sleepVitals.averageAsleepMinutes7d ?? null,
                      restingHeartRateBpm: sleepVitals.latestRestingHeartRateBpm ?? null,
                      hrvMs: sleepVitals.latestHeartRateVariabilityMs ?? null
                    }
                  : {})
              }
            : {}),
          ...(bxAllowed.has("workouts")
            ? {
                workoutCount: workoutAgg?.workoutCount ?? 0,
                workoutMinutes: workoutAgg?.totalDurationMinutes ?? 0,
                workoutVolumeKg: workoutAgg?.totalVolumeKg ?? 0,
                ...(muscleRecovery
                  ? {
                      suggestedAreas: muscleRecovery.suggestedAreas ?? [],
                      restingMuscleCount: Array.isArray(muscleRecovery.restingMuscles)
                        ? muscleRecovery.restingMuscles.length
                        : 0
                    }
                  : {})
              }
            : {}),
          pendingInboxCount: pendingCounts.bx ?? 0
        };
      }
    }

    if (requestedApps.includes("csteix")) {
      const status = resolvePillarStatus("csteix");
      const csteixTyped = csteixData as Record<string, unknown> | null;
      if (status !== "connected" || !csteixTyped?.enabled) {
        pillars.innerCore = { app: "csteix", label: APP_PILLAR_META.csteix.label, status };
      } else {
        const dwell = csteixTyped.dwell as { enabled?: boolean; totalSeconds?: number; recordCount?: number } | undefined;
        const meditation = csteixTyped.meditation as { enabled?: boolean; totalSeconds?: number; recordCount?: number } | undefined;
        const marks = csteixTyped.marks as { enabled?: boolean; totalCount?: number } | undefined;
        const wuxu = csteixTyped.wuxu as {
          enabled?: boolean;
          totalCount?: number;
          allTimeCount?: number;
          latestArticle?: { slug: string; title: string; localDate: string } | null;
          latestOverallArticle?: { slug: string; title: string; localDate: string } | null;
        } | undefined;
        const latestWuxuRef = wuxu?.latestArticle ?? wuxu?.latestOverallArticle ?? null;
        pillars.innerCore = {
          app: "csteix",
          label: APP_PILLAR_META.csteix.label,
          status,
          ...(dwell?.enabled ? { dwellSeconds: dwell.totalSeconds ?? 0 } : {}),
          ...(meditation?.enabled ? { meditationSeconds: meditation.totalSeconds ?? 0 } : {}),
          ...(marks?.enabled ? { marksCount: marks.totalCount ?? 0 } : {}),
          ...(wuxu?.enabled
            ? {
                wuxuCountInRange: wuxu.totalCount ?? 0,
                wuxuAllTimeCount: wuxu.allTimeCount ?? 0,
                latestWuxu: latestWuxuRef
                  ? {
                      slug: latestWuxuRef.slug,
                      title: latestWuxuRef.title,
                      localDate: latestWuxuRef.localDate
                    }
                  : null
              }
            : {})
        };
      }
    }

    if (requestedApps.includes("sx")) {
      const status = resolvePillarStatus("sx");
      const sxTyped = sxData as Record<string, unknown> | null;
      if (status !== "connected" || !sxTyped?.enabled) {
        pillars.cashFlow = { app: "sx", label: APP_PILLAR_META.sx.label, status };
      } else {
        const summaryCurrency = (sxTyped.summaryCurrency as string | null) ?? null;
        const sxTz = (sxTyped.timeZoneIdentifier as string | null) ?? unifiedTimeZone;
        const sxToday = localDateKey(nowIso, sxTz);
        const sxSummaryStale = Boolean(sxTyped.summaryStale);
        const expGroup = sxTyped.expense as {
          today?: { optimisticSameCurrencyTotal?: number | null; committedRecordCount?: number | null; summaryCurrency?: string | null } | null;
          month?: { optimisticSameCurrencyTotal?: number | null } | null;
          inRange?: { datasetUploaded?: boolean; recordCount?: number; totalsByCurrency?: Record<string, { net?: number }> } | null;
        } | undefined;
        const incGroup = sxTyped.income as {
          today?: { optimisticSameCurrencyTotal?: number | null; committedRecordCount?: number | null; summaryCurrency?: string | null } | null;
          month?: { optimisticSameCurrencyTotal?: number | null } | null;
          inRange?: { datasetUploaded?: boolean; recordCount?: number; totalsByCurrency?: Record<string, { net?: number }> } | null;
        } | undefined;

        const summarizeSide = (
          group: typeof expGroup
        ): { count: number; netByCurrency: Record<string, number> } | undefined => {
          if (!group?.inRange) return undefined;
          if (group.inRange.datasetUploaded || (group.inRange.recordCount ?? 0) > 0) {
            const netByCurrency: Record<string, number> = {};
            for (const [cur, bucket] of Object.entries(group.inRange.totalsByCurrency ?? {})) {
              if (typeof bucket?.net === "number") netByCurrency[cur] = bucket.net;
            }
            return { count: group.inRange.recordCount ?? 0, netByCurrency };
          }
          if (
            rangeMode === "day" &&
            rangeFrom === sxToday &&
            !sxSummaryStale &&
            group.today &&
            typeof group.today.optimisticSameCurrencyTotal === "number"
          ) {
            const cur = group.today.summaryCurrency ?? summaryCurrency ?? "CNY";
            return {
              count: Number(group.today.committedRecordCount ?? 0),
              netByCurrency: { [cur]: group.today.optimisticSameCurrencyTotal }
            };
          }
          return { count: 0, netByCurrency: {} };
        };

        const expSummary = summarizeSide(expGroup);
        const incSummary = summarizeSide(incGroup);
        pillars.cashFlow = {
          app: "sx",
          label: APP_PILLAR_META.sx.label,
          status,
          summaryCurrency,
          ...(expSummary
            ? {
                expenseCountInRange: expSummary.count,
                expenseNetByCurrency: expSummary.netByCurrency,
                monthExpenseTotal: expGroup?.month?.optimisticSameCurrencyTotal ?? null
              }
            : {}),
          ...(incSummary
            ? {
                incomeCountInRange: incSummary.count,
                incomeNetByCurrency: incSummary.netByCurrency,
                monthIncomeTotal: incGroup?.month?.optimisticSameCurrencyTotal ?? null
              }
            : {}),
          pendingInboxCount: pendingCounts.sx ?? 0
        };
      }
    }

    return {
      generatedAt: nowIso,
      requestedDate: dateParam ?? null,
      effectiveDate,
      range: briefingRange,
      timeZoneIdentifier: unifiedTimeZone,
      hasCustomPreferences: prefs.updatedAt !== null,
      ...(prefs.updatedAt !== null ? { preferences: prefs.content } : {}),
      pillars,
      missingApps,
      attention,
      apps: appsStatus,
      ...(requestedApps.includes("sx") ? { sx: sxData } : {}),
      ...(requestedApps.includes("bx") ? { bx: bxData } : {}),
      ...(requestedApps.includes("csteix") ? { csteix: csteixData } : {}),
      ...(requestedApps.includes("xyz") ? { xyz: xyzData } : {})
    };
  }

  async enqueueInbox(
    app: AgentAppID,
    op: string,
    requestId: string,
    client: string | undefined,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const existingReceipt = await this.db
      .prepare("SELECT * FROM receipts WHERE request_id = ?")
      .bind(requestId)
      .first<ReceiptRow>();
    if (existingReceipt) {
      return {
        queued: false,
        alreadyProcessed: true,
        receipt: mapReceiptRow(existingReceipt)
      };
    }

    const existingInbox = await this.db
      .prepare("SELECT * FROM inbox WHERE request_id = ?")
      .bind(requestId)
      .first<InboxRow>();
    if (existingInbox) {
      return {
        queued: true,
        duplicateInInbox: true,
        app,
        op,
        requestId,
        createdAt: existingInbox.created_at,
        normalizedPayload: safeJsonParse(existingInbox.payload_json) ?? payload
      };
    }

    const createdAt = new Date().toISOString();
    const source = { client: client ?? this.defaultClient };

    await this.db
      .prepare(
        "INSERT INTO inbox (request_id, app, op, schema_version, created_at, source_json, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .bind(requestId, app, op, SCHEMA_VERSION, createdAt, JSON.stringify(source), JSON.stringify(payload))
      .run();

    return {
      queued: true,
      app,
      op,
      requestId,
      createdAt,
      normalizedPayload: payload,
      note: `Queued in server inbox for ${app.toUpperCase()}. It will apply automatically when the app opens or syncs.`
    };
  }

  // MARK: - Device Sync API

  static parseAppId(raw: string): AgentAppID {
    if (!VALID_APPS.has(raw as AgentAppID)) {
      throw new Error(`Unsupported app '${raw}'.`);
    }
    return raw as AgentAppID;
  }

  async getAppSyncStatus(app: AgentAppID, receiptLimit = 10): Promise<Record<string, unknown>> {
    const state = await this.getAppState(app);
    const pendingCount =
      (
        await this.db
          .prepare("SELECT COUNT(*) AS cnt FROM inbox WHERE app = ?")
          .bind(app)
          .first<{ cnt: number }>()
      )?.cnt ?? 0;

    const { receipts } = await this.checkReceipts({ app, limit: receiptLimit });

    return {
      schemaVersion: SCHEMA_VERSION,
      app,
      configured: state !== null,
      permission: state?.permission ?? "disabled",
      lastSyncAt: state?.last_sync_at ?? null,
      pendingInboxCount: pendingCount,
      recentReceipts: receipts
    };
  }

  async dismissReceipts(options: {
    app?: AgentAppID;
    allowedApps?: ReadonlySet<AgentAppID> | null;
    requestId?: string;
    onlyIssues?: boolean;
    enforceReadablePolicy?: boolean;
  } = {}): Promise<{ deletedCount: number; deletedRequestIds: string[] }> {
    const onlyIssues = options.onlyIssues ?? true;
    const enforceReadablePolicy = options.enforceReadablePolicy ?? false;
    const allowedAppSet = options.allowedApps && options.allowedApps.size > 0 ? options.allowedApps : null;

    let targetApp: AgentAppID | undefined;
    if (options.app) {
      targetApp = ExchangeStore.parseAppId(options.app);
      if (allowedAppSet && !allowedAppSet.has(targetApp)) {
        throw new Error(`App '${targetApp}' is excluded by this endpoint's 'apps' scope.`);
      }
    }

    const cleanRequestId = options.requestId?.trim() || undefined;
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (targetApp) {
      clauses.push("app = ?");
      params.push(targetApp);
    }
    if (cleanRequestId) {
      clauses.push("request_id = ?");
      params.push(cleanRequestId);
    }
    if (onlyIssues) {
      clauses.push("status IN ('rejected', 'failed')");
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const selectRes = await this.db
      .prepare(`SELECT request_id, app, op FROM receipts ${whereSql} ORDER BY processed_at DESC, rowid DESC`)
      .bind(...params)
      .all<{ request_id: string; app: string; op: string }>();

    let candidates = selectRes.results;
    if (allowedAppSet) {
      candidates = candidates.filter((row) => allowedAppSet.has(row.app as AgentAppID));
    }

    if (enforceReadablePolicy && candidates.length > 0) {
      const stateRes = await this.db
        .prepare("SELECT app, bundle_id, app_version, permission, policy_json, capabilities_json, last_sync_at, updated_at FROM app_state")
        .all<Omit<AppStateRow, "catalog_json" | "summary_json">>();
      const stateByApp = new Map<AgentAppID, AppStateRow>();
      for (const row of stateRes.results) {
        stateByApp.set(row.app as AgentAppID, { ...row, catalog_json: null, summary_json: null });
      }
      candidates = candidates.filter((row) =>
        isAppRecordReadable(stateByApp.get(row.app as AgentAppID), row.op)
      );
    }

    if (candidates.length === 0) {
      return { deletedCount: 0, deletedRequestIds: [] };
    }

    const deleteSql = onlyIssues
      ? "DELETE FROM receipts WHERE request_id = ? AND app = ? AND status IN ('rejected', 'failed')"
      : "DELETE FROM receipts WHERE request_id = ? AND app = ?";

    const statements: SqlPreparedStatement[] = candidates.map((row) =>
      this.db.prepare(deleteSql).bind(row.request_id, row.app)
    );
    const BATCH_SIZE = 80;
    for (let i = 0; i < statements.length; i += BATCH_SIZE) {
      await this.db.batch(statements.slice(i, i + BATCH_SIZE));
    }

    const deletedRequestIds = candidates.map((row) => row.request_id);
    return {
      deletedCount: deletedRequestIds.length,
      deletedRequestIds
    };
  }

  async listAppInbox(app: AgentAppID): Promise<Record<string, unknown>> {
    const [state, envelopes, receiptInfo] = await Promise.all([
      this.getAppState(app),
      this.listPendingEnvelopes(app),
      this.checkReceipts({ app, limit: 50 })
    ]);
    return {
      schemaVersion: SCHEMA_VERSION,
      app,
      permission: state?.permission ?? "disabled",
      envelopes,
      recentReceipts: receiptInfo.receipts
    };
  }

  async ackAppReceipts(app: AgentAppID, receipts: Receipt[]): Promise<{ ackedCount: number }> {
    if (!receipts.length) {
      return { ackedCount: 0 };
    }

    const statements: SqlPreparedStatement[] = [];
    for (const receipt of receipts) {
      if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
        throw new Error("Each receipt in 'receipts' must be a JSON object.");
      }
      const requestId = requireNonEmptyString(receipt.requestId, "receipt.requestId");
      const op = requireNonEmptyString(receipt.op, "receipt.op");
      const status = requireNonEmptyString(receipt.status, "receipt.status");
      statements.push(
        this.db
          .prepare(
            `INSERT OR REPLACE INTO receipts (
              request_id, app, op, schema_version, status, processed_at,
              record_id, stable_id, summary, details_json, error_code, error_message
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            requestId,
            app,
            op,
            receipt.schemaVersion || SCHEMA_VERSION,
            status,
            receipt.processedAt || new Date().toISOString(),
            receipt.recordId ?? null,
            receipt.stableId ?? null,
            receipt.summary ?? null,
            receipt.details ? JSON.stringify(receipt.details) : null,
            receipt.errorCode ?? null,
            receipt.errorMessage ?? null
          )
      );
      statements.push(
        this.db.prepare("DELETE FROM inbox WHERE request_id = ? AND app = ?").bind(requestId, app)
      );
    }

    await this.db.batch(statements);
    return { ackedCount: receipts.length };
  }

  async putAppSnapshot(app: AgentAppID, body: SnapshotUploadBody): Promise<Record<string, unknown>> {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("Snapshot body must be a JSON object.");
    }
    const bundleId = requireNonEmptyString(body.bundleId, "bundleId");
    const appVersion = requireNonEmptyString(body.appVersion, "appVersion");
    if (!VALID_PERMISSIONS.has(body.permission)) {
      throw new Error(`Invalid permission tier '${body.permission}'.`);
    }
    if (body.policy !== undefined) {
      if (!body.policy || typeof body.policy !== "object" || Array.isArray(body.policy)) {
        throw new Error("'policy' must be a JSON object.");
      }
      if (!Array.isArray(body.policy.allowedDomains)) {
        throw new Error("'policy.allowedDomains' must be an array of domain names.");
      }
    }

    const existing = await this.getAppState(app);
    const now = new Date().toISOString();
    const lastSyncAt = body.lastSyncAt ?? now;
    const resolvedPolicy = body.policy ?? (existing?.policy_json ? safeJsonParse<PermissionPolicy>(existing.policy_json) : null);
    const readRevoked = resolvedPolicy ? !resolvedPolicy.allowRead : body.permission === "disabled";

    const catalogJson = readRevoked
      ? null
      : body.catalog !== undefined
        ? JSON.stringify(body.catalog)
        : existing?.catalog_json ?? null;
    const summaryJson = readRevoked
      ? null
      : body.summary !== undefined
        ? JSON.stringify(body.summary)
        : existing?.summary_json ?? null;
    const policyJson = body.policy !== undefined ? JSON.stringify(body.policy) : existing?.policy_json ?? null;

    const statements: SqlPreparedStatement[] = [
      this.db
        .prepare(
          `INSERT OR REPLACE INTO app_state (
            app, bundle_id, app_version, permission, policy_json, capabilities_json,
            catalog_json, summary_json, last_sync_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          app,
          bundleId,
          appVersion,
          body.permission,
          policyJson,
          JSON.stringify(body.capabilities ?? []),
          catalogJson,
          summaryJson,
          lastSyncAt,
          now
        )
    ];

    if (readRevoked) {
      // Clears read-only snapshot datasets in app_dataset and app_dataset_chunks while preserving csteix_wuxu rows.
      statements.push(
        this.db.prepare("DELETE FROM app_dataset WHERE app = ?").bind(app),
        this.db.prepare("DELETE FROM app_dataset_chunks WHERE app = ?").bind(app)
      );
    } else if (body.datasets && typeof body.datasets === "object") {
      for (const [domain, value] of Object.entries(body.datasets)) {
        // Wuxu articles live in dedicated csteix_wuxu table, never in app_dataset.
        if (app === "csteix" && domain === "wuxu") continue;
        const domainAllowed =
          !resolvedPolicy ||
          resolvedPolicy.allowedDomains.includes(domain) ||
          (domain === "exercises" && resolvedPolicy.allowedDomains.includes("workouts"));
        if (value === null || value === undefined || !domainAllowed) {
          statements.push(
            this.db.prepare("DELETE FROM app_dataset WHERE app = ? AND domain = ?").bind(app, domain),
            this.db.prepare("DELETE FROM app_dataset_chunks WHERE app = ? AND domain = ?").bind(app, domain)
          );
        } else {
          statements.push(...this.buildDatasetWriteStatements(app, domain, value, now));
        }
      }
    }

    // Prune any previously uploaded dataset domains removed from allowedDomains.
    if (!readRevoked && resolvedPolicy) {
      const allowedSet = new Set(resolvedPolicy.allowedDomains);
      if (allowedSet.has("workouts")) allowedSet.add("exercises");
      const existingDomains = (
        await this.db.prepare("SELECT domain FROM app_dataset WHERE app = ?").bind(app).all<{ domain: string }>()
      ).results;
      for (const row of existingDomains) {
        if (!allowedSet.has(row.domain)) {
          statements.push(
            this.db.prepare("DELETE FROM app_dataset WHERE app = ? AND domain = ?").bind(app, row.domain),
            this.db.prepare("DELETE FROM app_dataset_chunks WHERE app = ? AND domain = ?").bind(app, row.domain)
          );
        }
      }
    }

    await this.db.batch(statements);
    this.appStateCache.delete(app);

    const { receipts: recentReceipts } = await this.checkReceipts({ app, limit: 50 });

    return {
      schemaVersion: SCHEMA_VERSION,
      app,
      permission: body.permission,
      policy: resolvedPolicy,
      lastSyncAt,
      updatedAt: now,
      recentReceipts
    };
  }

  async putAppDatasetDomain(app: AgentAppID, domain: string, data: unknown | null): Promise<Record<string, unknown>> {
    if (app === "csteix" && domain === "wuxu") {
      throw new Error(
        "Domain 'wuxu' for 'csteix' is stored in the dedicated csteix_wuxu table; use /sync/csteix/wuxu or /sync/csteix/wuxu/import instead."
      );
    }

    const now = new Date().toISOString();
    const state = await this.getAppState(app);
    if (state) {
      const policy = parsePolicyFromRow(state);
      const readRevoked = state.permission === "disabled" || !policy.allowRead;
      const domainAllowed =
        !readRevoked &&
        (policy.allowedDomains.includes(domain) ||
          (domain === "exercises" && policy.allowedDomains.includes("workouts")));
      if (!domainAllowed) {
        await this.db.batch([
          this.db.prepare("DELETE FROM app_dataset WHERE app = ? AND domain = ?").bind(app, domain),
          this.db.prepare("DELETE FROM app_dataset_chunks WHERE app = ? AND domain = ?").bind(app, domain)
        ]);
        if (data === null || data === undefined) {
          return { schemaVersion: SCHEMA_VERSION, app, domain, deleted: true, updatedAt: now };
        }
        throw new Error(
          readRevoked
            ? `App '${app}' read access is disabled; refusing to store dataset '${domain}'.`
            : `Domain '${domain}' is disabled by user policy in ${app.toUpperCase()}; refusing to store dataset.`
        );
      }
    }

    if (data === null || data === undefined) {
      await this.db.batch([
        this.db.prepare("DELETE FROM app_dataset WHERE app = ? AND domain = ?").bind(app, domain),
        this.db.prepare("DELETE FROM app_dataset_chunks WHERE app = ? AND domain = ?").bind(app, domain)
      ]);
      return { schemaVersion: SCHEMA_VERSION, app, domain, deleted: true, updatedAt: now };
    }
    const count = Array.isArray(data) ? data.length : 1;
    await this.db.batch(this.buildDatasetWriteStatements(app, domain, data, now));
    return { schemaVersion: SCHEMA_VERSION, app, domain, recordCount: count, updatedAt: now };
  }

  async wipeAppData(app: AgentAppID): Promise<Record<string, unknown>> {
    const wipedAt = new Date().toISOString();
    const statements: SqlPreparedStatement[] = [
      this.db.prepare("DELETE FROM app_dataset_chunks WHERE app = ?").bind(app),
      this.db.prepare("DELETE FROM app_dataset WHERE app = ?").bind(app),
      this.db.prepare("DELETE FROM inbox WHERE app = ?").bind(app),
      this.db.prepare("DELETE FROM receipts WHERE app = ?").bind(app),
      this.db.prepare("DELETE FROM app_state WHERE app = ?").bind(app)
    ];
    if (app === "csteix") {
      statements.push(this.db.prepare("DELETE FROM csteix_wuxu"));
    }
    await this.db.batch(statements);
    this.appStateCache.delete(app);
    return {
      schemaVersion: SCHEMA_VERSION,
      app,
      wiped: true,
      wipedAt
    };
  }

  async getPreferences(): Promise<{ content: string; updatedAt: string | null }> {
    const row = await this.db
      .prepare("SELECT value, updated_at FROM preferences WHERE key = 'user_preferences'")
      .first<{ value: string; updated_at: string }>();
    return {
      content: row?.value ?? DEFAULT_PREFERENCES_MARKDOWN,
      updatedAt: row?.updated_at ?? null
    };
  }

  async setPreferences(content: string): Promise<{ updatedAt: string }> {
    if (content.length > MAX_PREFERENCES_CHARS) {
      throw new Error(
        `Preferences content exceeds maximum length of ${MAX_PREFERENCES_CHARS} characters.`
      );
    }
    const updatedAt = new Date().toISOString();
    await this.db
      .prepare("INSERT OR REPLACE INTO preferences (key, value, updated_at) VALUES ('user_preferences', ?, ?)")
      .bind(content, updatedAt)
      .run();
    return { updatedAt };
  }
}

export { ExchangeStore as D1ExchangeStore };
