import {
  MCP_PROMPTS,
  MCP_SERVER_INSTRUCTIONS,
  SKILL_GUIDE_MARKDOWN,
  WUXU_COUPLETS_GUIDE_MARKDOWN
} from "./guide.js";
import { HttpError, isInternalError, readJsonBody } from "./app.js";
import { McpToolDefinition, TOOL_DEFINITIONS } from "./mcp-tools.js";
import { ExchangeStore } from "./store.js";
import { AgentAppID, CsteixWuxuCouplet } from "./types.js";

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
];
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const MAX_JSON_RPC_BATCH = 25;
const DEFAULT_MCP_MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface McpScope {
  apps?: Set<AgentAppID>;
  readOnly: boolean;
  allowPreferencesWrite: boolean;
}

export interface McpRequestOptions {
  forceReadOnly?: boolean;
  allowPreferencesWrite?: boolean;
  maxBodyBytes?: number;
}

const TOOL_BY_NAME = new Map<string, McpToolDefinition>(
  TOOL_DEFINITIONS.map((tool) => [tool.name, tool])
);

function parseMcpScope(url: URL, options: McpRequestOptions = {}): McpScope {
  const rawApps = url.searchParams.get("apps")?.trim();
  let apps: Set<AgentAppID> | undefined;
  if (rawApps) {
    apps = new Set<AgentAppID>();
    for (const part of rawApps.split(",")) {
      const cleaned = part.trim().toLowerCase();
      if (!cleaned) continue;
      if (cleaned !== "sx" && cleaned !== "bx" && cleaned !== "csteix" && cleaned !== "xyz") {
        throw new HttpError(
          400,
          `Invalid MCP 'apps' filter '${part}'. Allowed values: sx, bx, csteix, xyz.`
        );
      }
      apps.add(cleaned);
    }
    if (apps.size === 0) apps = undefined;
  }

  const rawReadOnly = url.searchParams.get("readonly")?.trim().toLowerCase() ?? "";
  const readOnly =
    Boolean(options.forceReadOnly) || rawReadOnly === "1" || rawReadOnly === "true" || rawReadOnly === "yes";
  const allowPreferencesWrite = !readOnly && options.allowPreferencesWrite !== false;
  return { apps, readOnly, allowPreferencesWrite };
}

function isToolAllowedInScope(tool: McpToolDefinition, scope: McpScope): boolean {
  if (tool.name === "chaox_update_preferences" && !scope.allowPreferencesWrite) {
    return false;
  }
  if (scope.readOnly && tool.annotations?.readOnlyHint !== true) {
    return false;
  }
  if (scope.apps) {
    if (tool.name.startsWith("sx_")) return scope.apps.has("sx");
    if (tool.name.startsWith("bx_")) return scope.apps.has("bx");
    if (tool.name.startsWith("csteix_")) return scope.apps.has("csteix");
    if (tool.name.startsWith("xyz_")) return scope.apps.has("xyz");
  }
  return true;
}

function toolsForScope(scope: McpScope): McpToolDefinition[] {
  if (!scope.apps && !scope.readOnly && scope.allowPreferencesWrite) {
    return TOOL_DEFINITIONS;
  }
  return TOOL_DEFINITIONS.filter((tool) => isToolAllowedInScope(tool, scope));
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

function rpcResult(id: string | number | null, result: unknown): Response {
  return jsonResponse({ jsonrpc: "2.0", id, result });
}

function rpcError(id: string | number | null, code: number, message: string): Response {
  return jsonResponse({ jsonrpc: "2.0", id, error: { code, message } });
}

function toolJson(value: unknown) {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }]
  };
}

function toolError(error: unknown) {
  let message: string;
  if (isInternalError(error)) {
    console.error("[chaox-agent] Internal MCP error:", error);
    message = "Internal server error";
  } else {
    message = error instanceof Error ? error.message : String(error);
  }
  return {
    isError: true,
    content: [{ type: "text", text: message }]
  };
}

function optStr(args: Record<string, unknown>, key: string): string | undefined {
  return typeof args[key] === "string" ? (args[key] as string) : undefined;
}

function optNum(args: Record<string, unknown>, key: string): number | undefined {
  return typeof args[key] === "number" ? (args[key] as number) : undefined;
}

function strictReqId(args: Record<string, unknown>, key: string): number {
  return typeof args[key] === "number" ? (args[key] as number) : Number.NaN;
}

function strictOptId(args: Record<string, unknown>, key: string): number | undefined {
  if (args[key] === undefined) return undefined;
  return typeof args[key] === "number" ? (args[key] as number) : Number.NaN;
}

function optRawValue(args: Record<string, unknown>, key: string): unknown {
  return args[key] === undefined ? undefined : args[key];
}

function optBool(args: Record<string, unknown>, key: string): boolean | undefined {
  return typeof args[key] === "boolean" ? (args[key] as boolean) : undefined;
}

function optStrArr(args: Record<string, unknown>, key: string): string[] | undefined {
  return Array.isArray(args[key]) ? (args[key] as unknown[]).map(String) : undefined;
}

const FORBIDDEN_CREDENTIAL_SECRET_FIELDS = [
  "password",
  "authenticator",
  "recoveryCodes",
  "notes",
  "customFields"
] as const;

function assertNoCredentialSecrets(args: Record<string, unknown>): void {
  const present = FORBIDDEN_CREDENTIAL_SECRET_FIELDS.filter((field) => args[field] !== undefined);
  if (present.length > 0) {
    throw new Error(
      `Vault secret field(s) [${present.join(", ")}] are strictly local to SX Credential Vault and cannot be sent over MCP.`
    );
  }
}

async function dispatchTool(
  store: ExchangeStore,
  name: string,
  args: Record<string, unknown>,
  scope: McpScope
): Promise<unknown> {
  const allowedApps = scope.apps ? Array.from(scope.apps) : undefined;
  switch (name) {
    case "chaox_get_status":
      return store.getStatus({
        app: args.app as AgentAppID | undefined,
        requestId: optStr(args, "requestId"),
        receiptLimit: optNum(args, "receiptLimit"),
        allowedApps
      });
    case "chaox_get_briefing": {
      const requestedApps = optStrArr(args, "apps");
      if (requestedApps && scope.apps) {
        const disallowed = requestedApps.filter((a) => !scope.apps!.has(a as AgentAppID));
        if (disallowed.length > 0) {
          throw new Error(`App(s) '${disallowed.join(", ")}' are excluded by this endpoint's 'apps' scope.`);
        }
      }
      return store.getBriefing({
        date: optStr(args, "date"),
        from: optStr(args, "from"),
        to: optStr(args, "to"),
        apps: requestedApps ?? allowedApps
      });
    }
    case "chaox_list_pending":
      return store.listPending({
        app: optStr(args, "app") as AgentAppID | undefined,
        allowedApps
      });
    case "chaox_cancel_pending":
      return store.cancelPending(String(args.requestId ?? ""), { allowedApps });
    case "chaox_dismiss_receipts": {
      if (scope.readOnly) {
        throw new Error("Tool 'chaox_dismiss_receipts' is not available on this read-only MCP endpoint.");
      }
      const appArg = optStr(args, "app") as AgentAppID | undefined;
      if (appArg) {
        const parsedApp = ExchangeStore.parseAppId(appArg);
        if (scope.apps && !scope.apps.has(parsedApp)) {
          throw new Error(`App '${parsedApp}' is excluded by this endpoint's 'apps' scope.`);
        }
      }
      return store.dismissReceipts({
        app: appArg,
        allowedApps: scope.apps ?? null,
        requestId: optStr(args, "requestId"),
        onlyIssues: true,
        enforceReadablePolicy: true
      });
    }
    case "chaox_get_preferences":
      return store.getPreferences();
    case "chaox_update_preferences":
      return store.updatePreferences({
        content: optStr(args, "content"),
        append: optStr(args, "append")
      });

    // SX Reads
    case "sx_get_catalog":
      return store.readSxCatalog();
    case "sx_get_summary":
      return store.readSxSummary({
        period: args.period as "today" | "week" | "month" | "year" | "allTime" | undefined,
        mode: args.mode as "expense" | "income" | undefined
      });
    case "sx_list_projects":
      return store.sx.listProjects({
        query: optStr(args, "query"),
        projectType: optStr(args, "projectType"),
        cashFlow: optStr(args, "cashFlow"),
        currency: optStr(args, "currency"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });
    case "sx_list_expenses":
      return store.sx.listExpenses({
        from: optStr(args, "from"),
        to: optStr(args, "to"),
        projectId: optNum(args, "projectId"),
        projectName: optStr(args, "projectName"),
        tag: optStr(args, "tag"),
        currency: optStr(args, "currency"),
        query: optStr(args, "query"),
        includeRefunds: optBool(args, "includeRefunds"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });
    case "sx_list_incomes":
      return store.sx.listIncomes({
        from: optStr(args, "from"),
        to: optStr(args, "to"),
        projectId: optNum(args, "projectId"),
        projectName: optStr(args, "projectName"),
        tag: optStr(args, "tag"),
        currency: optStr(args, "currency"),
        query: optStr(args, "query"),
        includeReversals: optBool(args, "includeReversals"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });
    case "sx_list_tags":
      return store.sx.listTags({ query: optStr(args, "query") });
    case "sx_list_slogans":
      return store.sx.listSlogans({
        language: optStr(args, "language"),
        enabledOnly: optBool(args, "enabledOnly"),
        query: optStr(args, "query"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });

    // SX CRUD
    case "sx_record_expense":
      return store.sx.recordExpense({
        amount: Number(args.amount),
        projectName: String(args.projectName ?? ""),
        credentialId:
          args.credentialId === undefined
            ? undefined
            : args.credentialId === null
              ? null
              : typeof args.credentialId === "number"
                ? args.credentialId
                : Number.NaN,
        skipCredential: optBool(args, "skipCredential"),
        currency: optStr(args, "currency"),
        tags: optStrArr(args, "tags"),
        note: optStr(args, "note") ?? optStr(args, "notes"),
        date: optStr(args, "date"),
        hour: optRawValue(args, "hour"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_update_expense":
      return store.sx.updateExpense({
        id: strictOptId(args, "id"),
        pendingRequestId: optStr(args, "pendingRequestId"),
        amount: optNum(args, "amount"),
        projectName: optStr(args, "projectName"),
        credentialId: strictOptId(args, "credentialId"),
        clearCredential: optBool(args, "clearCredential"),
        currency: optStr(args, "currency"),
        tags: optStrArr(args, "tags"),
        note: optStr(args, "note") ?? optStr(args, "notes"),
        date: optStr(args, "date"),
        hour: optRawValue(args, "hour"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_delete_expense":
      return store.sx.deleteExpense({
        id: strictOptId(args, "id"),
        pendingRequestId: optStr(args, "pendingRequestId"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_record_refund":
      return store.sx.recordRefund({
        paymentId: strictReqId(args, "paymentId"),
        amount: Number(args.amount),
        note: optStr(args, "note") ?? optStr(args, "notes"),
        date: optStr(args, "date"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_update_refund":
      return store.sx.updateRefund({
        id: strictReqId(args, "id"),
        amount: optNum(args, "amount"),
        note: optStr(args, "note") ?? optStr(args, "notes"),
        date: optStr(args, "date"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_delete_refund":
      return store.sx.deleteRefund({
        id: strictReqId(args, "id"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_record_income":
      return store.sx.recordIncome({
        amount: Number(args.amount),
        projectName: String(args.projectName ?? ""),
        credentialId:
          args.credentialId === undefined
            ? undefined
            : args.credentialId === null
              ? null
              : typeof args.credentialId === "number"
                ? args.credentialId
                : Number.NaN,
        skipCredential: optBool(args, "skipCredential"),
        currency: optStr(args, "currency"),
        tags: optStrArr(args, "tags"),
        note: optStr(args, "note") ?? optStr(args, "notes"),
        date: optStr(args, "date"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_update_income":
      return store.sx.updateIncome({
        id: strictOptId(args, "id"),
        pendingRequestId: optStr(args, "pendingRequestId"),
        amount: optNum(args, "amount"),
        projectName: optStr(args, "projectName"),
        credentialId: strictOptId(args, "credentialId"),
        clearCredential: optBool(args, "clearCredential"),
        currency: optStr(args, "currency"),
        tags: optStrArr(args, "tags"),
        note: optStr(args, "note") ?? optStr(args, "notes"),
        date: optStr(args, "date"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_delete_income":
      return store.sx.deleteIncome({
        id: strictOptId(args, "id"),
        pendingRequestId: optStr(args, "pendingRequestId"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_record_income_reversal":
      return store.sx.recordIncomeReversal({
        incomeId: strictReqId(args, "incomeId"),
        amount: Number(args.amount),
        note: optStr(args, "note") ?? optStr(args, "notes"),
        date: optStr(args, "date"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_update_income_reversal":
      return store.sx.updateIncomeReversal({
        id: strictReqId(args, "id"),
        amount: optNum(args, "amount"),
        note: optStr(args, "note") ?? optStr(args, "notes"),
        date: optStr(args, "date"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_delete_income_reversal":
      return store.sx.deleteIncomeReversal({
        id: strictReqId(args, "id"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_create_project":
      return store.sx.createProject({
        name: String(args.name ?? ""),
        price: optNum(args, "price"),
        currency: optStr(args, "currency"),
        cycle: optStr(args, "cycle"),
        priceType: optStr(args, "priceType"),
        projectType: optStr(args, "projectType"),
        cashFlowSides: optStr(args, "cashFlowSides"),
        startDate: optStr(args, "startDate"),
        endDate: optStr(args, "endDate"),
        isAutoRenew: optBool(args, "isAutoRenew"),
        notes: optStr(args, "notes") ?? optStr(args, "note"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_update_project":
      return store.sx.updateProject({
        id: strictOptId(args, "id"),
        pendingRequestId: optStr(args, "pendingRequestId"),
        name: optStr(args, "name"),
        price: optNum(args, "price"),
        currency: optStr(args, "currency"),
        cycle: optStr(args, "cycle"),
        priceType: optStr(args, "priceType"),
        projectType: optStr(args, "projectType"),
        cashFlowSides: optStr(args, "cashFlowSides"),
        notes: optStr(args, "notes") ?? optStr(args, "note"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_delete_project":
      return store.sx.deleteProject({
        id: strictOptId(args, "id"),
        pendingRequestId: optStr(args, "pendingRequestId"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_create_tag":
      return store.sx.createTag({
        name: String(args.name ?? ""),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_rename_tag":
      return store.sx.renameTag({
        id: strictReqId(args, "id"),
        name: String(args.name ?? ""),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_delete_tag":
      return store.sx.deleteTag({
        id: strictReqId(args, "id"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_create_slogan":
      return store.sx.createSlogan({
        text: String(args.text ?? ""),
        textEn: optStr(args, "textEn"),
        language: optStr(args, "language"),
        emoji: optStr(args, "emoji"),
        ruleType: optStr(args, "ruleType"),
        ruleValue: optStr(args, "ruleValue"),
        priority: optNum(args, "priority"),
        isEnabled: optBool(args, "isEnabled"),
        pairId: optStr(args, "pairId") ?? optStr(args, "pairID"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_update_slogan":
      return store.sx.updateSlogan({
        id: strictReqId(args, "id"),
        text: optStr(args, "text"),
        textZh: optStr(args, "textZh"),
        textEn: optStr(args, "textEn"),
        language: optStr(args, "language"),
        emoji: args.emoji === null ? null : optStr(args, "emoji"),
        ruleType: optStr(args, "ruleType"),
        ruleValue: optStr(args, "ruleValue"),
        priority: optNum(args, "priority"),
        isEnabled: optBool(args, "isEnabled"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_delete_slogan":
      return store.sx.deleteSlogan({
        id: strictReqId(args, "id"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_list_credentials":
      return store.sx.listCredentials({
        query: optStr(args, "query"),
        type: optStr(args, "type"),
        category: optStr(args, "category"),
        pinned: optBool(args, "pinned"),
        expiringOnly: optBool(args, "expiringOnly"),
        unlinkedOnly: optBool(args, "unlinkedOnly"),
        projectId: optNum(args, "projectId"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });
    case "sx_create_credential":
      assertNoCredentialSecrets(args);
      return store.sx.createCredential({
        username: String(args.username ?? ""),
        website: optStr(args, "website"),
        type: optStr(args, "type"),
        issuer: optStr(args, "issuer"),
        category: optStr(args, "category"),
        email: optStr(args, "email"),
        phone: optStr(args, "phone"),
        additionalWebsites: optStrArr(args, "additionalWebsites"),
        isPinned: optBool(args, "isPinned"),
        expiresAt: optStr(args, "expiresAt"),
        projectId: strictOptId(args, "projectId"),
        projectName: optStr(args, "projectName"),
        isAutoRenew: optBool(args, "isAutoRenew"),
        startDate: optStr(args, "startDate"),
        hasStartDate: optBool(args, "hasStartDate"),
        endDate: optStr(args, "endDate"),
        nextRenewalDate: optStr(args, "nextRenewalDate"),
        renewalHour: optNum(args, "renewalHour"),
        renewalWeekdays: optNum(args, "renewalWeekdays"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_update_credential":
      assertNoCredentialSecrets(args);
      return store.sx.updateCredential({
        id: strictOptId(args, "id"),
        pendingRequestId: optStr(args, "pendingRequestId"),
        username: optStr(args, "username"),
        website: optStr(args, "website"),
        type: optStr(args, "type"),
        issuer: optStr(args, "issuer"),
        category: optStr(args, "category"),
        email: optStr(args, "email"),
        phone: optStr(args, "phone"),
        additionalWebsites: optStrArr(args, "additionalWebsites"),
        isPinned: optBool(args, "isPinned"),
        expiresAt: optStr(args, "expiresAt"),
        clearExpiresAt: optBool(args, "clearExpiresAt"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_delete_credential":
      return store.sx.deleteCredential({
        id: strictOptId(args, "id"),
        pendingRequestId: optStr(args, "pendingRequestId"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_link_credential":
      return store.sx.linkCredential({
        credentialId: strictReqId(args, "credentialId"),
        projectId: strictReqId(args, "projectId"),
        isAutoRenew: optBool(args, "isAutoRenew"),
        startDate: optStr(args, "startDate"),
        hasStartDate: optBool(args, "hasStartDate"),
        endDate: optStr(args, "endDate"),
        nextRenewalDate: optStr(args, "nextRenewalDate"),
        renewalHour: optNum(args, "renewalHour"),
        renewalWeekdays: optNum(args, "renewalWeekdays"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_update_credential_link":
      return store.sx.updateCredentialLink({
        credentialId: strictReqId(args, "credentialId"),
        projectId: strictReqId(args, "projectId"),
        isAutoRenew: optBool(args, "isAutoRenew"),
        startDate: optStr(args, "startDate"),
        hasStartDate: optBool(args, "hasStartDate"),
        endDate: optStr(args, "endDate"),
        clearEndDate: optBool(args, "clearEndDate"),
        nextRenewalDate: optStr(args, "nextRenewalDate"),
        clearNextRenewalDate: optBool(args, "clearNextRenewalDate"),
        renewalHour: optNum(args, "renewalHour"),
        renewalWeekdays: optNum(args, "renewalWeekdays"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "sx_unlink_credential":
      return store.sx.unlinkCredential({
        credentialId: strictReqId(args, "credentialId"),
        projectId: strictReqId(args, "projectId"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });

    // BX Reads
    case "bx_get_summary":
      return store.readBxSummary({ date: optStr(args, "date") });
    case "bx_list_sleep":
      return store.bx.listSleep({
        from: optStr(args, "from"),
        to: optStr(args, "to"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });
    case "bx_list_workouts":
      return store.bx.listWorkouts({
        from: optStr(args, "from"),
        to: optStr(args, "to"),
        activityType: optStr(args, "activityType"),
        exerciseQuery: optStr(args, "exerciseQuery"),
        equipment: optStr(args, "equipment"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });
    case "bx_list_exercises":
      return store.bx.listExercises({
        query: optStr(args, "query"),
        group: optStr(args, "group"),
        equipment: optStr(args, "equipment"),
        limit: optNum(args, "limit")
      });
    case "bx_list_food":
      return store.bx.listFood({
        from: optStr(args, "from"),
        to: optStr(args, "to"),
        mealType: optStr(args, "mealType"),
        query: optStr(args, "query"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });
    case "bx_list_skin":
      return store.bx.listSkin({
        from: optStr(args, "from"),
        to: optStr(args, "to"),
        product: optStr(args, "product"),
        query: optStr(args, "query"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });
    case "bx_list_toilet":
      return store.bx.listToilet({
        from: optStr(args, "from"),
        to: optStr(args, "to"),
        kind: optStr(args, "kind"),
        stoolType: optNum(args, "stoolType"),
        query: optStr(args, "query"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });

    // BX CRUD
    case "bx_record_food":
      return store.bx.recordFood({
        name: String(args.name ?? ""),
        note: optStr(args, "note"),
        mealType: optStr(args, "mealType"),
        calories: optNum(args, "calories"),
        recordedAt: optStr(args, "recordedAt"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "bx_update_food":
      return store.bx.updateFood({
        id: String(args.id ?? ""),
        name: optStr(args, "name"),
        note: optStr(args, "note"),
        clearNote: optBool(args, "clearNote"),
        mealType: optStr(args, "mealType"),
        calories: optNum(args, "calories"),
        clearCalories: optBool(args, "clearCalories"),
        recordedAt: optStr(args, "recordedAt"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "bx_delete_food":
      return store.bx.deleteFood({
        id: String(args.id ?? ""),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "bx_record_skin":
      return store.bx.recordSkin({
        product: String(args.product ?? ""),
        name: optStr(args, "name"),
        brand: optStr(args, "brand"),
        note: optStr(args, "note"),
        recordedAt: optStr(args, "recordedAt"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "bx_update_skin":
      return store.bx.updateSkin({
        id: String(args.id ?? ""),
        product: optStr(args, "product"),
        name: optStr(args, "name"),
        note: optStr(args, "note"),
        clearNote: optBool(args, "clearNote"),
        recordedAt: optStr(args, "recordedAt"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "bx_delete_skin":
      return store.bx.deleteSkin({
        id: String(args.id ?? ""),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "bx_record_toilet":
      return store.bx.recordToilet({
        kind: optStr(args, "kind"),
        stoolType: optNum(args, "stoolType"),
        bristol: optNum(args, "bristol"),
        note: optStr(args, "note"),
        recordedAt: optStr(args, "recordedAt"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "bx_update_toilet":
      return store.bx.updateToilet({
        id: String(args.id ?? ""),
        kind: optStr(args, "kind"),
        stoolType: optNum(args, "stoolType"),
        bristol: optNum(args, "bristol"),
        note: optStr(args, "note"),
        recordedAt: optStr(args, "recordedAt"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "bx_delete_toilet":
      return store.bx.deleteToilet({
        id: String(args.id ?? ""),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "bx_add_workout_exercise":
      return store.bx.addWorkoutExercise({
        workoutId: optStr(args, "workoutId"),
        workoutDate: optStr(args, "workoutDate"),
        exercise: String(args.exercise ?? ""),
        setGroups: args.setGroups,
        setsText: optStr(args, "setsText"),
        sets: args.sets,
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "bx_set_workout_exercises":
      return store.bx.setWorkoutExercises({
        workoutId: optStr(args, "workoutId"),
        workoutDate: optStr(args, "workoutDate"),
        replace: optBool(args, "replace"),
        text: optStr(args, "text"),
        exercises: args.exercises,
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "bx_update_workout_exercise":
      return store.bx.updateWorkoutExercise({
        entryId: optStr(args, "entryId"),
        workoutId: optStr(args, "workoutId"),
        workoutDate: optStr(args, "workoutDate"),
        targetExercise: optStr(args, "targetExercise"),
        exercise: optStr(args, "exercise"),
        setGroups: args.setGroups,
        setsText: optStr(args, "setsText"),
        sets: args.sets,
        clearSets: optBool(args, "clearSets"),
        position: optNum(args, "position"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "bx_delete_workout_exercise":
      return store.bx.deleteWorkoutExercise({
        entryId: String(args.entryId ?? ""),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "bx_reorder_workout_exercises":
      return store.bx.reorderWorkoutExercises({
        workoutId: String(args.workoutId ?? ""),
        entryIds: optStrArr(args, "entryIds") ?? [],
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "bx_update_workout_type":
      return store.bx.updateWorkoutType({
        workoutId: optStr(args, "workoutId"),
        workoutDate: optStr(args, "workoutDate"),
        activityType: args.activityType === null ? null : optStr(args, "activityType"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });

    // CSTEIX Read-Only Domains
    case "csteix_get_summary":
      return store.csteix.getSummary({
        from: optStr(args, "from"),
        to: optStr(args, "to")
      });
    case "csteix_list_dwell":
      return store.csteix.listDwell({
        from: optStr(args, "from"),
        to: optStr(args, "to"),
        pillar: optStr(args, "pillar"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });
    case "csteix_list_meditation":
      return store.csteix.listMeditation({
        from: optStr(args, "from"),
        to: optStr(args, "to"),
        pillar: optStr(args, "pillar"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });
    case "csteix_list_marks":
      return store.csteix.listMarks({
        from: optStr(args, "from"),
        to: optStr(args, "to"),
        kind: optStr(args, "kind"),
        pillar: optStr(args, "pillar"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });

    // CSTEIX Wuxu Articles (Immediate Server Database CRUD)
    case "csteix_list_wuxu":
      return store.csteix.listWuxu({
        from: optStr(args, "from"),
        to: optStr(args, "to"),
        dimension: optStr(args, "dimension"),
        query: optStr(args, "query"),
        hasRaw: optBool(args, "hasRaw"),
        hasEn: optBool(args, "hasEn"),
        hasCouplets: optBool(args, "hasCouplets"),
        includeDeleted: optBool(args, "includeDeleted"),
        includeBody: optBool(args, "includeBody"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });
    case "csteix_get_wuxu":
      return store.csteix.getWuxu({
        id: optStr(args, "id"),
        slug: optStr(args, "slug")
      });
    case "csteix_create_wuxu":
      return store.csteix.createWuxu({
        slug: String(args.slug ?? ""),
        title: String(args.title ?? ""),
        titleEn: args.titleEn === null ? null : optStr(args, "titleEn"),
        dimensions: optStrArr(args, "dimensions") ?? [],
        writtenAt: optStr(args, "writtenAt"),
        timezone: optStr(args, "timezone"),
        bodyZh: String(args.bodyZh ?? ""),
        bodyEn: args.bodyEn === null ? null : optStr(args, "bodyEn"),
        rawNotes: args.rawNotes === null ? null : optStr(args, "rawNotes"),
        couplets: optRawValue(args, "couplets"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "csteix_update_wuxu":
      return store.csteix.updateWuxu({
        id: optStr(args, "id"),
        slug: optStr(args, "slug"),
        expectedRevision: optNum(args, "expectedRevision"),
        title: optStr(args, "title"),
        titleEn: args.titleEn === null ? null : optStr(args, "titleEn"),
        dimensions: optStrArr(args, "dimensions"),
        writtenAt: optStr(args, "writtenAt"),
        timezone: optStr(args, "timezone"),
        bodyZh: optStr(args, "bodyZh"),
        bodyEn: args.bodyEn === null ? null : optStr(args, "bodyEn"),
        rawNotes: args.rawNotes === null ? null : optStr(args, "rawNotes"),
        appendBodyZh: optStr(args, "appendBodyZh"),
        appendBodyEn: optStr(args, "appendBodyEn"),
        appendRawNotes: optStr(args, "appendRawNotes"),
        couplets: optRawValue(args, "couplets"),
        appendCouplets: optRawValue(args, "appendCouplets"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "csteix_delete_wuxu":
      return store.csteix.deleteWuxu({
        id: optStr(args, "id"),
        slug: optStr(args, "slug"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "csteix_restore_wuxu":
      return store.csteix.restoreWuxu({
        id: optStr(args, "id"),
        slug: optStr(args, "slug"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });

    // XYZ Reads
    case "xyz_get_summary":
      return store.xyz.getSummary();
    case "xyz_list_books":
      return store.xyz.listBooks({
        status: optStr(args, "status"),
        format: optStr(args, "format"),
        tag: optStr(args, "tag"),
        query: optStr(args, "query"),
        hasHighlights: optBool(args, "hasHighlights"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });
    case "xyz_get_book":
      return store.xyz.getBook({
        bookId: optStr(args, "bookId"),
        title: optStr(args, "title"),
        includeHighlights: optBool(args, "includeHighlights"),
        includeBookmarks: optBool(args, "includeBookmarks"),
        includeMarkdown: optBool(args, "includeMarkdown")
      });
    case "xyz_list_highlights":
      return store.xyz.listHighlights({
        bookId: optStr(args, "bookId"),
        bookTitle: optStr(args, "bookTitle"),
        color: optStr(args, "color"),
        style: optStr(args, "style"),
        tag: optStr(args, "tag"),
        hasNote: optBool(args, "hasNote"),
        from: optStr(args, "from"),
        to: optStr(args, "to"),
        query: optStr(args, "query"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });
    case "xyz_list_bookmarks":
      return store.xyz.listBookmarks({
        bookId: optStr(args, "bookId"),
        bookTitle: optStr(args, "bookTitle"),
        query: optStr(args, "query"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });
    case "xyz_list_tags":
      return store.xyz.listTags({
        query: optStr(args, "query")
      });
    case "xyz_list_recents":
      return store.xyz.listRecents({
        kind: optStr(args, "kind"),
        query: optStr(args, "query"),
        limit: optNum(args, "limit"),
        offset: optNum(args, "offset")
      });

    // XYZ CRUD
    case "xyz_update_book":
      return store.xyz.updateBook({
        bookId: optStr(args, "bookId"),
        bookTitle: optStr(args, "bookTitle"),
        status: optStr(args, "status"),
        tags: optStrArr(args, "tags"),
        addTags: optStrArr(args, "addTags"),
        removeTags: optStrArr(args, "removeTags"),
        title: optStr(args, "title"),
        author: optStr(args, "author"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "xyz_delete_book":
      return store.xyz.deleteBook({
        bookId: optStr(args, "bookId"),
        bookTitle: optStr(args, "bookTitle"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "xyz_create_highlight":
      return store.xyz.createHighlight({
        bookId: optStr(args, "bookId"),
        bookTitle: optStr(args, "bookTitle"),
        selectedText: String(args.selectedText ?? ""),
        note: optStr(args, "note"),
        color: optStr(args, "color"),
        style: optStr(args, "style"),
        tags: optStrArr(args, "tags"),
        chapterIndex: optNum(args, "chapterIndex"),
        chapterTitle: optStr(args, "chapterTitle"),
        startOffset: optNum(args, "startOffset"),
        endOffset: optNum(args, "endOffset"),
        stableId: optStr(args, "stableId"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "xyz_update_highlight":
      return store.xyz.updateHighlight({
        id: String(args.id ?? ""),
        note: optStr(args, "note"),
        clearNote: optBool(args, "clearNote"),
        color: optStr(args, "color"),
        style: optStr(args, "style"),
        tags: optStrArr(args, "tags"),
        selectedText: optStr(args, "selectedText"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "xyz_delete_highlight":
      return store.xyz.deleteHighlight({
        id: String(args.id ?? ""),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "xyz_create_bookmark":
      return store.xyz.createBookmark({
        bookId: optStr(args, "bookId"),
        bookTitle: optStr(args, "bookTitle"),
        label: optStr(args, "label"),
        snippet: optStr(args, "snippet"),
        chapterIndex: optNum(args, "chapterIndex"),
        chapterTitle: optStr(args, "chapterTitle"),
        fraction: optNum(args, "fraction"),
        stableId: optStr(args, "stableId"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "xyz_update_bookmark":
      return store.xyz.updateBookmark({
        id: String(args.id ?? ""),
        label: optStr(args, "label"),
        snippet: optStr(args, "snippet"),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });
    case "xyz_delete_bookmark":
      return store.xyz.deleteBookmark({
        id: String(args.id ?? ""),
        requestId: optStr(args, "requestId"),
        client: optStr(args, "client")
      });

    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

async function handleSingleRpc(
  msg: JsonRpcRequest,
  store: ExchangeStore,
  scope: McpScope
): Promise<Response> {
  const id = msg.id ?? null;

  if (msg.method.startsWith("notifications/")) {
    return new Response(null, { status: 202 });
  }

  switch (msg.method) {
    case "initialize": {
      const requested = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;
      return rpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: {},
          resources: {},
          prompts: {}
        },
        serverInfo: {
          name: store.getServerName(),
          version: "1.2.0"
        },
        instructions: MCP_SERVER_INSTRUCTIONS
      });
    }

    case "ping":
      return rpcResult(id, {});

    case "tools/list":
      return rpcResult(id, { tools: toolsForScope(scope) });

    case "tools/call": {
      const params = msg.params ?? {};
      const toolName = typeof params.name === "string" ? params.name : "";
      const toolDef = TOOL_BY_NAME.get(toolName);
      if (toolDef && !isToolAllowedInScope(toolDef, scope)) {
        return rpcResult(
          id,
          toolError(new Error(`Tool '${toolName}' is not available on this scoped MCP endpoint.`))
        );
      }
      const args =
        params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Record<string, unknown>)
          : {};
      try {
        const result = await dispatchTool(store, toolName, args, scope);
        return rpcResult(id, toolJson(result));
      } catch (error) {
        return rpcResult(id, toolError(error));
      }
    }

    case "resources/list":
      return rpcResult(id, {
        resources: [
          {
            uri: "chaox://guide/skill",
            name: "CHAOX Agent Skill Guide",
            description: "Usage workflow, privacy rules, and cross-app conventions for SX, BX, and CSTEIX",
            mimeType: "text/markdown"
          },
          {
            uri: "chaox://guide/preferences",
            name: "Personal Assistant Preferences",
            description: "User-defined routing rules and personal accounting/nutrition notes",
            mimeType: "text/markdown"
          },
          ...(!scope.apps || scope.apps.has("csteix")
            ? [
                {
                  uri: "chaox://guide/wuxu-couplets",
                  name: "CSTEIX Wuxu Stage Couplets Guide",
                  description:
                    "Selectivity rules, PivotText symmetry math, CSTEIX glossary (IX/DAO/VESSEL/WEIGHT/STANDING), and worked examples for Stage Couplets",
                  mimeType: "text/markdown"
                }
              ]
            : [])
        ]
      });

    case "resources/templates/list":
      return rpcResult(id, {
        resourceTemplates: [
          ...(!scope.apps || scope.apps.has("csteix")
            ? [
                {
                  uriTemplate: "chaox://wuxu/{slug}",
                  name: "CSTEIX Wuxu Article",
                  description: "Read a private CSTEIX Wuxu article as Markdown by lowercase kebab-case slug",
                  mimeType: "text/markdown"
                }
              ]
            : []),
          ...(!scope.apps || scope.apps.has("xyz")
            ? [
                {
                  uriTemplate: "chaox://xyz/book/{bookId}",
                  name: "XYZ Book & Document Notes",
                  description: "Read an XYZ book or annotated Markdown document's highlights, thoughts, and bookmarks as Markdown",
                  mimeType: "text/markdown"
                }
              ]
            : [])
        ]
      });

    case "resources/read": {
      const uri = typeof msg.params?.uri === "string" ? msg.params.uri : "";
      if (uri === "chaox://guide/skill") {
        return rpcResult(id, {
          contents: [{ uri, mimeType: "text/markdown", text: SKILL_GUIDE_MARKDOWN }]
        });
      }
      if (uri === "chaox://guide/preferences") {
        const prefs = await store.getPreferences();
        return rpcResult(id, {
          contents: [{ uri, mimeType: "text/markdown", text: prefs.content }]
        });
      }
      if (uri === "chaox://guide/wuxu-couplets") {
        if (scope.apps && !scope.apps.has("csteix")) {
          return rpcError(
            id,
            -32602,
            "Resource 'chaox://guide/wuxu-couplets' is excluded by this endpoint's 'apps' scope."
          );
        }
        return rpcResult(id, {
          contents: [{ uri, mimeType: "text/markdown", text: WUXU_COUPLETS_GUIDE_MARKDOWN }]
        });
      }
      if (uri.startsWith("chaox://wuxu/")) {
        if (scope.apps && !scope.apps.has("csteix")) {
          return rpcError(
            id,
            -32602,
            "Resource 'chaox://wuxu/...' is excluded by this endpoint's 'apps' scope."
          );
        }
        let slug: string;
        try {
          slug = decodeURIComponent(uri.slice("chaox://wuxu/".length).trim());
        } catch {
          return rpcError(id, -32602, "Invalid percent-encoding in Wuxu resource URI.");
        }
        if (!slug) {
          return rpcError(id, -32602, "Missing Wuxu slug in resource URI.");
        }
        try {
          const article = (await store.csteix.getWuxu({ slug })) as {
            slug: string;
            title: string;
            titleEn?: string | null;
            dimensions: string[];
            localDate: string;
            timezone: string;
            revision: number;
            bodyZh: string;
            bodyEn?: string | null;
            rawNotes?: string | null;
            couplets?: CsteixWuxuCouplet[];
          };
          const coupletLines =
            article.couplets && article.couplets.length > 0
              ? [
                  "",
                  "## Stage Couplets",
                  "",
                  ...article.couplets.map(
                    (c) =>
                      `- **[${c.dimension}]** \`${c.zh}\` — \`${c.en}\`${c.sourceLine ? ` (source: "${c.sourceLine}")` : ""}`
                  )
                ]
              : [];
          const lines = [
            `# ${article.title}`,
            ...(article.titleEn ? [`_${article.titleEn}_`] : []),
            "",
            `- **Slug**: \`${article.slug}\``,
            `- **Dimensions**: ${article.dimensions.join(", ")}`,
            `- **Date**: ${article.localDate} (${article.timezone})`,
            `- **Revision**: ${article.revision}`,
            "",
            article.bodyZh,
            ...(article.bodyEn ? ["", "---", "", article.bodyEn] : []),
            ...(article.rawNotes ? ["", "## Raw Notes", "", article.rawNotes] : []),
            ...coupletLines
          ];
          return rpcResult(id, {
            contents: [{ uri, mimeType: "text/markdown", text: lines.join("\n") }]
          });
        } catch (error) {
          if (isInternalError(error)) {
            console.error("[chaox-agent] Internal MCP resource error:", error);
            return rpcError(id, -32603, "Internal server error");
          }
          return rpcError(id, -32602, error instanceof Error ? error.message : String(error));
        }
      }
      if (uri.startsWith("chaox://xyz/book/")) {
        if (scope.apps && !scope.apps.has("xyz")) {
          return rpcError(
            id,
            -32602,
            "Resource 'chaox://xyz/book/...' is excluded by this endpoint's 'apps' scope."
          );
        }
        let bookId: string;
        try {
          bookId = decodeURIComponent(uri.slice("chaox://xyz/book/".length).trim());
        } catch {
          return rpcError(id, -32602, "Invalid percent-encoding in XYZ book resource URI.");
        }
        if (!bookId) {
          return rpcError(id, -32602, "Missing XYZ bookId in resource URI.");
        }
        try {
          const result = (await store.xyz.getBook({ bookId, includeMarkdown: true })) as {
            notesMarkdown?: string;
          };
          return rpcResult(id, {
            contents: [{ uri, mimeType: "text/markdown", text: result.notesMarkdown ?? "" }]
          });
        } catch (error) {
          if (isInternalError(error)) {
            console.error("[chaox-agent] Internal MCP resource error:", error);
            return rpcError(id, -32603, "Internal server error");
          }
          return rpcError(id, -32602, error instanceof Error ? error.message : String(error));
        }
      }
      return rpcError(id, -32602, `Unknown resource URI: ${uri}`);
    }

    case "prompts/list":
      return rpcResult(id, { prompts: MCP_PROMPTS });

    case "prompts/get": {
      const promptName = typeof msg.params?.name === "string" ? msg.params.name : "";
      const promptArgs =
        msg.params?.arguments && typeof msg.params.arguments === "object"
          ? (msg.params.arguments as Record<string, unknown>)
          : {};
      if (promptName === "log_meal_photo") {
        const text =
          `Log this meal across SX and BX using chaox-agent:\n` +
          `1. Call chaox_get_briefing (or chaox_get_status + sx_get_catalog + bx_get_summary) to inspect permitted apps, timezones, and active meal project names.\n` +
          `2. Expense hint: amount=${promptArgs.amount ?? "infer"}, currency=${promptArgs.currency ?? "default"}. Pass the payment time to sx_record_expense and put dish/merchant details in 'note'.\n` +
          `3. Meal hint: ${promptArgs.meal_description ?? "analyze photo ingredients and state estimated kcal transparently"}. Pass the eating time to bx_record_food with a concise one-line title in 'name' (max 2000 chars for dashboard glanceability) and place multimodal scene details, ingredient weights, order provenance, estimated calorie range (e.g. '区间 520-680 kcal'), and eating/timing notes in 'note' (max 4000 chars). Verify payment and eating times independently. Keep order and message times separate.\n` +
          `4. Ask for missing event times or defer the affected write. Use an ISO-8601 timestamp with offset for a known clock time, or 'date' plus a known 'hour' for an SX payment known to hour precision. Use a shared requestId prefix for related writes.\n` +
          `5. Report the time and known precision in Beijing time (Asia/Shanghai) for each queued write and label it pending. Check chaox_get_status with app and requestId for the device receipt, then read the synced record to confirm the stored time.`;
        return rpcResult(id, {
          description: "Cross-app meal photo logging workflow",
          messages: [{ role: "user", content: { type: "text", text } }]
        });
      }
      if (promptName === "daily_review") {
        const dateHint = typeof promptArgs.date === "string" ? promptArgs.date : "today";
        const dateArg = typeof promptArgs.date === "string" ? `date='${promptArgs.date}'` : "";
        const text =
          `Review my ${dateHint} across the three personal pillars — Body (BX), Inner Core (CSTEIX), and Cash Flow (SX):\n` +
          `1. Start with chaox_get_briefing(${dateArg}) for a timezone-aligned 3-pillar snapshot ('pillars', 'missingApps', 'attention', and per-app details).\n` +
          `2. Synthesize each connected pillar concisely: Body (calories & net energy balance, bounded latest sleep + 7d RHR/HRV vitals, workouts & muscle recovery), Inner Core (dwell, meditation, marks, and Wuxu), and Cash Flow (exact 'inRange' optimistic spending/income + month progress).\n` +
          `3. Drill into details only where helpful using sx_list_expenses / sx_list_incomes, bx_list_sleep / bx_list_workouts / bx_list_food / bx_list_skin / bx_list_toilet, and csteix_get_wuxu.\n` +
          `4. Surface any 'attention' items (pending inbox writes, stale syncs, or unconnected sibling apps via Copy App Client Config -> Paste Config) clearly.`;
        return rpcResult(id, {
          description: "Daily 3-pillar check-in across Body (BX), Inner Core (CSTEIX), and Cash Flow (SX)",
          messages: [{ role: "user", content: { type: "text", text } }]
        });
      }
      if (promptName === "weekly_review") {
        const hasRange = typeof promptArgs.from === "string" && typeof promptArgs.to === "string";
        const weekRangeHint = hasRange
          ? `from ${promptArgs.from} to ${promptArgs.to}`
          : "for the past 7 days";
        const briefingCall = hasRange
          ? `chaox_get_briefing(from='${promptArgs.from}', to='${promptArgs.to}')`
          : `chaox_get_briefing(from='<7-days-ago YYYY-MM-DD>', to='<today YYYY-MM-DD>')`;
        const text =
          `Perform a periodic 3-pillar review ${weekRangeHint} across Body (BX), Inner Core (CSTEIX), and Cash Flow (SX):\n` +
          `1. Call ${briefingCall} for a one-shot multi-day snapshot across all connected pillars (SX 'inRange' cash flow, BX 'foodInRange' / 'sleepInRange' / 'sleepVitals' / 'workoutAggregates' / 'muscleRecovery', CSTEIX range-scoped dwell/meditation/marks/Wuxu, plus 'pillars' and 'attention').\n` +
          `2. Drill into breakdowns as needed with sx_list_expenses / sx_list_incomes ('aggregates.byProject', 'byTag'), bx_list_sleep / bx_list_workouts / bx_list_food, and csteix_list_wuxu for the same window.\n` +
          `3. Synthesize cross-pillar patterns across Body (training load, recovery, sleep, nutrition), Inner Core (stillness, marks, Wuxu reflections), and Cash Flow (spending/income pace and top categories), noting any missing or stale pillars.`;
        return rpcResult(id, {
          description: "Periodic 3-pillar trend & aggregate review across BX, CSTEIX, and SX",
          messages: [{ role: "user", content: { type: "text", text } }]
        });
      }
      if (promptName === "log_workout_session") {
        const dateArg = typeof promptArgs.date === "string" ? `from='${promptArgs.date}', to='${promptArgs.date}'` : "";
        const notesHint = typeof promptArgs.notes === "string" ? promptArgs.notes : "ask or inspect user workout notes";
        const text =
          `Log exercise/set annotations onto a BX workout:\n` +
          `1. Call bx_list_workouts(${dateArg}) to find the target Apple Health workoutId (or target directly with workoutId='latest' / workoutDate='YYYY-MM-DD').\n` +
          `2. For each movement mentioned (${notesHint}), call bx_list_exercises(query=...) to resolve exact exercise key & equipment.\n` +
          `3. Use bx_set_workout_exercises (multiline 'text' or 'exercises' array with optional 'replace') for a full session batch, or bx_add_workout_exercise / bx_update_workout_exercise with 'setsText' shorthand (e.g. '60kg 8x3') or grouped sets [{reps, sets, weightKg}] (and bx_update_workout_type if canChooseType=true).\n` +
          `4. Never try to modify HealthKit start/end/duration/HR frames.`;
        return rpcResult(id, {
          description: "Annotate BX Apple Health workout with exercises & sets",
          messages: [{ role: "user", content: { type: "text", text } }]
        });
      }
      if (promptName === "write_wuxu") {
        const topicHint = typeof promptArgs.topic === "string" ? promptArgs.topic : "today's entry";
        const text =
          `Draft or continue a private CSTEIX Wuxu article (${topicHint}):\n` +
          `1. Call csteix_list_wuxu to inspect existing pieces on today's date or matching topic.\n` +
          `2. If continuing a same-day article, call csteix_get_wuxu to read full text and current revision, then call csteix_update_wuxu with expectedRevision and appendBodyZh/appendRawNotes.\n` +
          `3. If creating a new piece, use a lowercase kebab-case slug, dimensions from ['chaos','spacetime','existence','ix'], pure body Markdown in bodyZh (no leading # Title header block), and verbatim user utterances in rawNotes.\n` +
          `4. Optionally distill 0-2 timeless bilingual Stage Couplets in 'couplets' (or 'appendCouplets') ONLY when the piece yields aphorisms worthy of the meditation stage (default [] / 0; never force onto routine logs). Read chaox://guide/wuxu-couplets first for PivotText symmetry math and CSTEIX terminology ('我求' must be 'IX', never SEEKING/EXPLORE).`;
        return rpcResult(id, {
          description: "Draft or continue a private CSTEIX Wuxu article",
          messages: [{ role: "user", content: { type: "text", text } }]
        });
      }
      return rpcError(id, -32602, `Unknown prompt: ${promptName}`);
    }

    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

export async function handleMcpRequest(
  request: Request,
  store: ExchangeStore,
  options: McpRequestOptions = {}
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(
      { error: "Method not allowed. Send JSON-RPC requests with POST /mcp." },
      405
    );
  }

  const scope = parseMcpScope(new URL(request.url), options);

  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MCP_MAX_BODY_BYTES;
  let parsed: unknown;
  try {
    parsed = await readJsonBody(request, maxBodyBytes);
  } catch (error) {
    if (error instanceof HttpError) {
      return jsonResponse({ error: error.message }, error.status);
    }
    return rpcError(null, -32700, "Invalid JSON payload");
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return rpcError(null, -32600, "Invalid Request: empty JSON-RPC batch");
    }
    if (parsed.length > MAX_JSON_RPC_BATCH) {
      return rpcError(
        null,
        -32600,
        `JSON-RPC batch size exceeds maximum of ${MAX_JSON_RPC_BATCH}.`
      );
    }
    const responses: unknown[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || typeof (item as JsonRpcRequest).method !== "string") {
        responses.push({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
        continue;
      }
      const res = await handleSingleRpc(item as JsonRpcRequest, store, scope);
      if (res.status !== 202) {
        responses.push(await res.json());
      }
    }
    if (responses.length === 0) {
      return new Response(null, { status: 202 });
    }
    return jsonResponse(responses);
  }

  if (!parsed || typeof parsed !== "object" || typeof (parsed as JsonRpcRequest).method !== "string") {
    return rpcError(null, -32600, "Invalid JSON-RPC Request");
  }

  return handleSingleRpc(parsed as JsonRpcRequest, store, scope);
}
