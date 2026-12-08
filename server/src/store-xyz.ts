import {
  AppStateRow,
  generateRequestId,
  localDateKey,
  matchesDateRange,
  matchesQuery,
  normalizePagination,
  paginate,
  parsePolicyFromRow,
  rankFuzzyMatches,
  requireNonEmptyString
} from "./store-helpers.js";
import {
  AgentAppID,
  InboxEnvelope,
  PermissionAction,
  PermissionPolicy,
  Receipt,
  XyzBookFormat,
  XyzBookRecord,
  XyzBookmarkRecord,
  XyzBookStatus,
  XyzCatalog,
  XyzHighlightColor,
  XyzHighlightRecord,
  XyzHighlightStyle,
  XyzRecentRecord
} from "./types.js";

export const VALID_XYZ_STATUSES = new Set<XyzBookStatus>(["wantToRead", "reading", "finished"]);
export const VALID_XYZ_FORMATS = new Set<XyzBookFormat>(["epub", "pdf", "mobi", "fb2", "txt", "markdown"]);
export const VALID_XYZ_HIGHLIGHT_COLORS = new Set<XyzHighlightColor>(["yellow", "blue", "green", "pink", "purple"]);
export const VALID_XYZ_HIGHLIGHT_STYLES = new Set<XyzHighlightStyle>(["marker", "underline", "wave"]);

export const XYZ_MAX_TITLE_LENGTH = 500;
export const XYZ_MAX_QUOTE_LENGTH = 4000;
export const XYZ_MAX_NOTE_LENGTH = 8000;
export const XYZ_MAX_SNIPPET_LENGTH = 1000;
export const XYZ_MAX_TAGS = 50;

export interface XyzStoreContext {
  assertReadAccess(app: AgentAppID): Promise<{ row: AppStateRow | null; policy: PermissionPolicy | null }>;
  assertDomainReadAllowed(app: AgentAppID, domain: string): Promise<void>;
  assertActionAllowed(app: AgentAppID, action: PermissionAction, domain: string): Promise<AppStateRow>;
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

export function normalizeXyzTags(raw: unknown, fieldName = "tags"): string[] {
  if (!Array.isArray(raw)) {
    throw new Error(`'${fieldName}' must be an array of strings.`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new Error(`Every entry in '${fieldName}' must be a string.`);
    }
    let cleaned = item.trim();
    while (cleaned.startsWith("#")) {
      cleaned = cleaned.slice(1).trim();
    }
    if (!cleaned) continue;
    if (cleaned.length > 80) {
      throw new Error(`Tag '${cleaned.slice(0, 32)}...' exceeds 80 characters.`);
    }
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
    }
  }
  if (out.length > XYZ_MAX_TAGS) {
    throw new Error(`'${fieldName}' exceeds maximum of ${XYZ_MAX_TAGS} tags.`);
  }
  return out;
}

function validateStatus(raw: unknown): XyzBookStatus {
  const value = requireNonEmptyString(raw, "status") as XyzBookStatus;
  if (!VALID_XYZ_STATUSES.has(value)) {
    throw new Error(`Invalid status '${value}'. Allowed: wantToRead, reading, finished.`);
  }
  return value;
}

function validateColor(raw: unknown): XyzHighlightColor {
  const value = requireNonEmptyString(raw, "color") as XyzHighlightColor;
  if (!VALID_XYZ_HIGHLIGHT_COLORS.has(value)) {
    throw new Error(`Invalid highlight color '${value}'. Allowed: yellow, blue, green, pink, purple.`);
  }
  return value;
}

function validateStyle(raw: unknown): XyzHighlightStyle {
  const value = requireNonEmptyString(raw, "style") as XyzHighlightStyle;
  if (!VALID_XYZ_HIGHLIGHT_STYLES.has(value)) {
    throw new Error(`Invalid highlight style '${value}'. Allowed: marker, underline, wave.`);
  }
  return value;
}

function validateBoundedText(raw: unknown, fieldName: string, maxLen: number, allowEmpty = false): string {
  if (typeof raw !== "string") {
    throw new Error(`'${fieldName}' must be a string.`);
  }
  const trimmed = raw.trim();
  if (!allowEmpty && !trimmed) {
    throw new Error(`Missing required '${fieldName}'.`);
  }
  if (trimmed.length > maxLen) {
    throw new Error(`'${fieldName}' exceeds maximum length of ${maxLen} characters.`);
  }
  return trimmed;
}

function parsePendingId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("pending:")) return null;
  const reqId = trimmed.slice("pending:".length).trim();
  return reqId || null;
}

function clampNonNegativeInt(raw: unknown, fieldName: string, fallback = 0): number {
  if (raw === undefined || raw === null) return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`'${fieldName}' must be a non-negative integer.`);
  }
  return num;
}

function clampUnitFraction(raw: unknown, fieldName: string, fallback = 0): number {
  if (raw === undefined || raw === null) return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 1) {
    throw new Error(`'${fieldName}' must be a number between 0 and 1.`);
  }
  return num;
}

function hasNonEmptyNote(note: string | undefined | null): boolean {
  return typeof note === "string" && note.trim().length > 0;
}

function formatReadingDuration(seconds: number): string {
  const totalMinutes = Math.floor(Math.max(0, seconds) / 60);
  if (totalMinutes < 1) {
    return seconds > 0 ? "1m" : "0m";
  }
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours === 0) return `${mins}m`;
  return mins === 0 ? `${hours}h` : `${hours}h ${mins}m`;
}

export function renderXyzBookNotesMarkdown(
  book: XyzBookRecord,
  highlights: XyzHighlightRecord[],
  bookmarks: XyzBookmarkRecord[]
): string {
  const lines: string[] = [`# ${book.title}`, ""];
  if (book.author?.trim()) {
    lines.push(`- **Author**: ${book.author.trim()}`);
  }
  lines.push(`- **Format**: ${String(book.format).toUpperCase()}`);
  lines.push(`- **Status**: ${book.status}`);
  const pct =
    typeof book.progress?.percentInt === "number"
      ? book.progress.percentInt
      : Math.round((book.progress?.overallProgress ?? 0) * 100);
  lines.push(`- **Progress**: ${pct}%`);
  if (book.readingSeconds >= 60) {
    lines.push(`- **Reading Time**: ${formatReadingDuration(book.readingSeconds)}`);
  }
  if (book.tags.length > 0) {
    lines.push(`- **Tags**: ${book.tags.map((t) => `#${t}`).join(" ")}`);
  }
  lines.push("");

  const orderedHighlights = [...highlights].sort((a, b) => {
    if (a.chapterIndex !== b.chapterIndex) return a.chapterIndex - b.chapterIndex;
    if (a.startOffset !== b.startOffset) return a.startOffset - b.startOffset;
    return a.createdAt.localeCompare(b.createdAt);
  });

  if (orderedHighlights.length > 0) {
    lines.push(`## Highlights & Thoughts (${orderedHighlights.length})`, "");
    let currentChapter: number | null = null;
    for (const item of orderedHighlights) {
      if (currentChapter !== item.chapterIndex) {
        currentChapter = item.chapterIndex;
        const chapterLabel = item.chapterTitle?.trim() || `Chapter ${item.chapterIndex + 1}`;
        lines.push(`### ${chapterLabel}`, "");
      }
      for (const quoteLine of item.selectedText.split(/\r?\n/)) {
        const trimmed = quoteLine.trim();
        if (trimmed) {
          lines.push(`> ${trimmed}`);
        }
      }
      lines.push("");
      if (hasNonEmptyNote(item.note)) {
        lines.push(item.note.trim(), "");
      }
      if (item.tags.length > 0) {
        lines.push(item.tags.map((t) => `#${t}`).join(" "), "");
      }
    }
  }

  const orderedBookmarks = [...bookmarks].sort((a, b) => {
    if (a.chapterIndex !== b.chapterIndex) return a.chapterIndex - b.chapterIndex;
    return a.fraction - b.fraction;
  });

  if (orderedBookmarks.length > 0) {
    lines.push(`## Bookmarks (${orderedBookmarks.length})`, "");
    for (const bm of orderedBookmarks) {
      const bmPct = Math.round((bm.fraction ?? 0) * 100);
      const label = bm.label?.trim() || bm.chapterTitle?.trim() || `Chapter ${bm.chapterIndex + 1}`;
      if (bm.snippet?.trim()) {
        lines.push(`- **${label}** (${bmPct}%): ${bm.snippet.trim()}`);
      } else {
        lines.push(`- **${label}** (${bmPct}%)`);
      }
    }
    lines.push("");
  }

  return `${lines.join("\n").trim()}\n`;
}

export class XyzOperations {
  constructor(private readonly store: XyzStoreContext) {}

  private async loadOverlaidState(allowedDomains: Set<string>): Promise<{
    books: XyzBookRecord[];
    highlights: XyzHighlightRecord[];
    bookmarks: XyzBookmarkRecord[];
    recents: XyzRecentRecord[];
    pending: InboxEnvelope[];
  }> {
    const [rawBooks, rawHighlights, rawBookmarks, rawRecents, pending] = await Promise.all([
      allowedDomains.has("books") ? this.store.readDataset<XyzBookRecord>("xyz", "books") : Promise.resolve(null),
      allowedDomains.has("highlights")
        ? this.store.readDataset<XyzHighlightRecord>("xyz", "highlights")
        : Promise.resolve(null),
      allowedDomains.has("bookmarks")
        ? this.store.readDataset<XyzBookmarkRecord>("xyz", "bookmarks")
        : Promise.resolve(null),
      allowedDomains.has("recents") ? this.store.readDataset<XyzRecentRecord>("xyz", "recents") : Promise.resolve(null),
      this.store.listPendingEnvelopes("xyz")
    ]);

    const booksMap = new Map<string, XyzBookRecord>();
    for (const b of rawBooks ?? []) {
      booksMap.set(b.bookID, {
        ...b,
        tags: [...(b.tags ?? [])],
        progress: b.progress ? { ...b.progress } : { chapterIndex: 0, chapterFraction: 0, overallProgress: 0 }
      });
    }

    const highlightsList: XyzHighlightRecord[] = (rawHighlights ?? []).map((h) => ({
      ...h,
      tags: [...(h.tags ?? [])]
    }));

    const bookmarksList: XyzBookmarkRecord[] = (rawBookmarks ?? []).map((bm) => ({ ...bm }));

    const deletedBookIds = new Set<string>();

    for (const env of pending) {
      const payload = env.payload ?? {};
      switch (env.op) {
        case "update_book": {
          const bookId = typeof payload.bookId === "string" ? payload.bookId : "";
          const target = booksMap.get(bookId);
          if (!target) break;
          if (typeof payload.status === "string" && VALID_XYZ_STATUSES.has(payload.status as XyzBookStatus)) {
            target.status = payload.status;
          }
          if (typeof payload.title === "string" && payload.title.trim()) {
            target.title = payload.title.trim();
          }
          if (typeof payload.author === "string") {
            target.author = payload.author.trim();
          }
          if (Array.isArray(payload.tags)) {
            target.tags = normalizeXyzTags(payload.tags);
          } else {
            let nextTags = [...target.tags];
            if (Array.isArray(payload.addTags)) {
              nextTags = normalizeXyzTags([...nextTags, ...payload.addTags]);
            }
            if (Array.isArray(payload.removeTags)) {
              const removeSet = new Set(normalizeXyzTags(payload.removeTags).map((t) => t.toLowerCase()));
              nextTags = nextTags.filter((t) => !removeSet.has(t.toLowerCase()));
            }
            target.tags = nextTags;
          }
          target.pendingStatus = "pending_update";
          target.pendingRequestId = env.requestId;
          break;
        }
        case "delete_book": {
          const bookId = typeof payload.bookId === "string" ? payload.bookId : "";
          if (bookId) {
            deletedBookIds.add(bookId);
            booksMap.delete(bookId);
          }
          break;
        }
        case "create_highlight": {
          const bookId = typeof payload.bookId === "string" ? payload.bookId : "";
          if (!bookId || deletedBookIds.has(bookId)) break;
          const book = booksMap.get(bookId);
          const id = `pending:${env.requestId}`;
          const created: XyzHighlightRecord = {
            id,
            bookID: bookId,
            bookTitle: book?.title ?? (typeof payload.bookTitle === "string" ? payload.bookTitle : ""),
            bookFormat: book?.format ?? undefined,
            chapterIndex: typeof payload.chapterIndex === "number" ? payload.chapterIndex : 0,
            chapterTitle: typeof payload.chapterTitle === "string" ? payload.chapterTitle : "",
            startOffset: typeof payload.startOffset === "number" ? payload.startOffset : 0,
            endOffset: typeof payload.endOffset === "number" ? payload.endOffset : 0,
            selectedText: typeof payload.selectedText === "string" ? payload.selectedText : "",
            note: typeof payload.note === "string" ? payload.note : "",
            color: typeof payload.color === "string" ? payload.color : "yellow",
            style: typeof payload.style === "string" ? payload.style : "marker",
            tags: Array.isArray(payload.tags) ? normalizeXyzTags(payload.tags) : [],
            createdAt: env.createdAt,
            updatedAt: env.createdAt,
            pendingStatus: "pending_create",
            pendingRequestId: env.requestId
          };
          highlightsList.push(created);
          break;
        }
        case "update_highlight": {
          const id = typeof payload.id === "string" ? payload.id : "";
          const target = highlightsList.find((h) => h.id === id);
          if (!target) break;
          if (payload.clearNote === true) {
            target.note = "";
          } else if (typeof payload.note === "string") {
            target.note = payload.note;
          }
          if (typeof payload.selectedText === "string" && payload.selectedText.trim()) {
            target.selectedText = payload.selectedText.trim();
          }
          if (typeof payload.color === "string" && VALID_XYZ_HIGHLIGHT_COLORS.has(payload.color as XyzHighlightColor)) {
            target.color = payload.color;
          }
          if (typeof payload.style === "string" && VALID_XYZ_HIGHLIGHT_STYLES.has(payload.style as XyzHighlightStyle)) {
            target.style = payload.style;
          }
          if (Array.isArray(payload.tags)) {
            target.tags = normalizeXyzTags(payload.tags);
          }
          target.updatedAt = env.createdAt;
          target.pendingStatus = "pending_update";
          target.pendingRequestId = env.requestId;
          break;
        }
        case "delete_highlight": {
          const id = typeof payload.id === "string" ? payload.id : "";
          const idx = highlightsList.findIndex((h) => h.id === id);
          if (idx >= 0) {
            highlightsList.splice(idx, 1);
          }
          break;
        }
        case "create_bookmark": {
          const bookId = typeof payload.bookId === "string" ? payload.bookId : "";
          if (!bookId || deletedBookIds.has(bookId)) break;
          const book = booksMap.get(bookId);
          const id = `pending:${env.requestId}`;
          bookmarksList.push({
            id,
            bookID: bookId,
            bookTitle: book?.title ?? (typeof payload.bookTitle === "string" ? payload.bookTitle : ""),
            chapterIndex: typeof payload.chapterIndex === "number" ? payload.chapterIndex : 0,
            chapterTitle: typeof payload.chapterTitle === "string" ? payload.chapterTitle : "",
            fraction: typeof payload.fraction === "number" ? payload.fraction : 0,
            snippet: typeof payload.snippet === "string" ? payload.snippet : "",
            label: typeof payload.label === "string" ? payload.label : "",
            createdAt: env.createdAt,
            pendingStatus: "pending_create",
            pendingRequestId: env.requestId
          });
          break;
        }
        case "update_bookmark": {
          const id = typeof payload.id === "string" ? payload.id : "";
          const target = bookmarksList.find((bm) => bm.id === id);
          if (!target) break;
          if (typeof payload.label === "string") {
            target.label = payload.label;
          }
          if (typeof payload.snippet === "string") {
            target.snippet = payload.snippet;
          }
          target.pendingStatus = "pending_update";
          target.pendingRequestId = env.requestId;
          break;
        }
        case "delete_bookmark": {
          const id = typeof payload.id === "string" ? payload.id : "";
          const idx = bookmarksList.findIndex((bm) => bm.id === id);
          if (idx >= 0) {
            bookmarksList.splice(idx, 1);
          }
          break;
        }
      }
    }

    const filteredHighlights = highlightsList.filter((h) => !deletedBookIds.has(h.bookID));
    const filteredBookmarks = bookmarksList.filter((bm) => !deletedBookIds.has(bm.bookID));

    // Recompute derived highlight/thought/bookmark counts on books when those datasets are loaded.
    if (allowedDomains.has("highlights")) {
      const hlByBook = new Map<string, { total: number; thoughts: number }>();
      for (const h of filteredHighlights) {
        const entry = hlByBook.get(h.bookID) ?? { total: 0, thoughts: 0 };
        entry.total += 1;
        if (hasNonEmptyNote(h.note)) entry.thoughts += 1;
        hlByBook.set(h.bookID, entry);
      }
      for (const book of booksMap.values()) {
        const counts = hlByBook.get(book.bookID);
        book.highlightCount = counts?.total ?? 0;
        book.thoughtCount = counts?.thoughts ?? 0;
      }
    }
    if (allowedDomains.has("bookmarks")) {
      const bmByBook = new Map<string, number>();
      for (const bm of filteredBookmarks) {
        bmByBook.set(bm.bookID, (bmByBook.get(bm.bookID) ?? 0) + 1);
      }
      for (const book of booksMap.values()) {
        book.bookmarkCount = bmByBook.get(book.bookID) ?? 0;
      }
    }

    const books = [...booksMap.values()].sort((a, b) => (b.lastOpenedAt ?? "").localeCompare(a.lastOpenedAt ?? ""));
    const recents = [...(rawRecents ?? [])].sort((a, b) => (b.openedAt ?? "").localeCompare(a.openedAt ?? ""));

    return {
      books,
      highlights: filteredHighlights,
      bookmarks: filteredBookmarks,
      recents,
      pending
    };
  }

  private resolveTargetBook(
    books: XyzBookRecord[],
    options: { bookId?: string; bookTitle?: string }
  ): XyzBookRecord {
    const idTrimmed = options.bookId?.trim();
    if (idTrimmed) {
      const exact = books.find((b) => b.bookID === idTrimmed);
      if (exact) return exact;
      throw new Error(`No XYZ book or document found with bookId '${idTrimmed}'. Call xyz_list_books first.`);
    }
    const titleTrimmed = options.bookTitle?.trim();
    if (!titleTrimmed) {
      throw new Error("Provide 'bookId' (or 'bookTitle') to identify the target book or document.");
    }
    const exactLower = titleTrimmed.toLowerCase();
    const exactMatches = books.filter((b) => b.title.trim().toLowerCase() === exactLower);
    if (exactMatches.length === 1) return exactMatches[0];
    if (exactMatches.length > 1) {
      throw new Error(
        `Multiple XYZ books match title '${titleTrimmed}'. Pass explicit 'bookId': ${exactMatches.map((b) => b.bookID).join(", ")}.`
      );
    }
    const partialMatches = books.filter((b) => b.title.toLowerCase().includes(exactLower));
    if (partialMatches.length === 1) return partialMatches[0];
    const suggestions = rankFuzzyMatches(
      titleTrimmed,
      books.map((b) => b.title),
      5
    );
    const hint = suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : "";
    throw new Error(`No XYZ book or document matched '${titleTrimmed}'.${hint}`);
  }

  // MARK: - Read Tools

  async getSummary(): Promise<Record<string, unknown>> {
    const { row, policy } = await this.store.assertReadAccess("xyz");
    const allowed = new Set(policy?.allowedDomains ?? (row ? parsePolicyFromRow(row).allowedDomains : []));
    const [state, catalog] = await Promise.all([
      this.loadOverlaidState(allowed),
      this.store.readAppCatalog ? this.store.readAppCatalog<XyzCatalog>("xyz") : Promise.resolve(null)
    ]);

    const byStatus: Record<string, number> = { wantToRead: 0, reading: 0, finished: 0 };
    const byFormat: Record<string, number> = {};
    let totalReadingSeconds = 0;
    const tagMap = new Map<string, { tag: string; bookCount: number; highlightCount: number }>();

    for (const b of state.books) {
      byStatus[b.status] = (byStatus[b.status] ?? 0) + 1;
      byFormat[b.format] = (byFormat[b.format] ?? 0) + 1;
      totalReadingSeconds += Math.max(0, b.readingSeconds ?? 0);
      for (const tag of b.tags) {
        const key = tag.toLowerCase();
        const entry = tagMap.get(key) ?? { tag, bookCount: 0, highlightCount: 0 };
        entry.bookCount += 1;
        tagMap.set(key, entry);
      }
    }
    for (const h of state.highlights) {
      for (const tag of h.tags) {
        const key = tag.toLowerCase();
        const entry = tagMap.get(key) ?? { tag, bookCount: 0, highlightCount: 0 };
        entry.highlightCount += 1;
        tagMap.set(key, entry);
      }
    }

    const topTags = [...tagMap.values()]
      .sort((a, b) => b.bookCount + b.highlightCount - (a.bookCount + a.highlightCount) || a.tag.localeCompare(b.tag))
      .slice(0, 12);

    const activeReading = state.books
      .filter((b) => b.status === "reading")
      .slice(0, 8)
      .map((b) => ({
        bookID: b.bookID,
        title: b.title,
        author: b.author,
        format: b.format,
        progressPercent:
          typeof b.progress?.percentInt === "number"
            ? b.progress.percentInt
            : Math.round((b.progress?.overallProgress ?? 0) * 100),
        highlightCount: b.highlightCount,
        thoughtCount: b.thoughtCount,
        bookmarkCount: b.bookmarkCount,
        lastOpenedAt: b.lastOpenedAt
      }));

    return {
      app: "xyz",
      allowedDomains: [...allowed],
      timeZoneIdentifier: catalog?.timeZoneIdentifier ?? null,
      lastSyncAt: row?.last_sync_at ?? row?.updated_at ?? null,
      pendingInboxCount: state.pending.length,
      ...(allowed.has("books")
        ? {
            books: {
              total: state.books.length,
              byStatus,
              byFormat,
              totalReadingMinutes: Math.round(totalReadingSeconds / 60),
              currentlyReading: activeReading
            }
          }
        : {}),
      ...(allowed.has("highlights")
        ? {
            highlights: {
              total: state.highlights.length,
              withNotes: state.highlights.filter((h) => hasNonEmptyNote(h.note)).length
            }
          }
        : {}),
      ...(allowed.has("bookmarks")
        ? {
            bookmarks: {
              total: state.bookmarks.length
            }
          }
        : {}),
      ...(allowed.has("recents")
        ? {
            recents: {
              total: state.recents.length,
              latest: state.recents.slice(0, 8)
            }
          }
        : {}),
      topTags
    };
  }

  async listBooks(
    options: {
      status?: string;
      format?: string;
      tag?: string;
      query?: string;
      hasHighlights?: boolean;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<Record<string, unknown>> {
    await this.store.assertDomainReadAllowed("xyz", "books");
    const { row, policy } = await this.store.assertReadAccess("xyz");
    const allowed = new Set(policy?.allowedDomains ?? (row ? parsePolicyFromRow(row).allowedDomains : ["books"]));
    const state = await this.loadOverlaidState(allowed);

    const statusFilter = options.status?.trim();
    if (statusFilter && !VALID_XYZ_STATUSES.has(statusFilter as XyzBookStatus)) {
      throw new Error(`Invalid status '${statusFilter}'. Allowed: wantToRead, reading, finished.`);
    }
    const formatFilter = options.format?.trim().toLowerCase();
    if (formatFilter && !VALID_XYZ_FORMATS.has(formatFilter as XyzBookFormat)) {
      throw new Error(`Invalid format '${formatFilter}'. Allowed: epub, pdf, mobi, fb2, txt, markdown.`);
    }
    const tagFilter = options.tag?.trim().replace(/^#+/, "").toLowerCase();

    const filtered = state.books.filter((b) => {
      if (statusFilter && b.status !== statusFilter) return false;
      if (formatFilter && String(b.format).toLowerCase() !== formatFilter) return false;
      if (tagFilter && !b.tags.some((t) => t.toLowerCase() === tagFilter)) return false;
      if (options.hasHighlights === true && (b.highlightCount ?? 0) <= 0) return false;
      if (options.hasHighlights === false && (b.highlightCount ?? 0) > 0) return false;
      if (!matchesQuery(options.query, [b.title, b.author, b.lastKnownPath, ...b.tags])) return false;
      return true;
    });

    const byStatus: Record<string, number> = { wantToRead: 0, reading: 0, finished: 0 };
    const byFormat: Record<string, number> = {};
    let totalReadingSeconds = 0;
    let totalHighlights = 0;
    let totalThoughts = 0;
    let totalBookmarks = 0;
    for (const b of filtered) {
      byStatus[b.status] = (byStatus[b.status] ?? 0) + 1;
      byFormat[b.format] = (byFormat[b.format] ?? 0) + 1;
      totalReadingSeconds += Math.max(0, b.readingSeconds ?? 0);
      totalHighlights += b.highlightCount ?? 0;
      totalThoughts += b.thoughtCount ?? 0;
      totalBookmarks += b.bookmarkCount ?? 0;
    }

    const { limit, offset } = normalizePagination(options);
    const page = paginate(filtered, limit, offset);

    return {
      app: "xyz",
      ...page,
      aggregates: {
        totalBooks: filtered.length,
        byStatus,
        byFormat,
        totalReadingMinutes: Math.round(totalReadingSeconds / 60),
        totalHighlights,
        totalThoughts,
        totalBookmarks
      }
    };
  }

  async getBook(
    options: {
      bookId?: string;
      title?: string;
      includeHighlights?: boolean;
      includeBookmarks?: boolean;
      includeMarkdown?: boolean;
    } = {}
  ): Promise<Record<string, unknown>> {
    await this.store.assertDomainReadAllowed("xyz", "books");
    const { row, policy } = await this.store.assertReadAccess("xyz");
    const allowed = new Set(policy?.allowedDomains ?? (row ? parsePolicyFromRow(row).allowedDomains : ["books"]));
    const state = await this.loadOverlaidState(allowed);
    const book = this.resolveTargetBook(state.books, { bookId: options.bookId, bookTitle: options.title });

    const includeHighlights = options.includeHighlights !== false && allowed.has("highlights");
    const includeBookmarks = options.includeBookmarks !== false && allowed.has("bookmarks");
    const includeMarkdown = options.includeMarkdown !== false;

    const bookHighlights = includeHighlights
      ? state.highlights
          .filter((h) => h.bookID === book.bookID)
          .sort((a, b) => a.chapterIndex - b.chapterIndex || a.startOffset - b.startOffset || a.createdAt.localeCompare(b.createdAt))
      : [];
    const bookBookmarks = includeBookmarks
      ? state.bookmarks
          .filter((bm) => bm.bookID === book.bookID)
          .sort((a, b) => a.chapterIndex - b.chapterIndex || a.fraction - b.fraction)
      : [];

    return {
      app: "xyz",
      book,
      ...(includeHighlights ? { highlights: bookHighlights } : {}),
      ...(includeBookmarks ? { bookmarks: bookBookmarks } : {}),
      ...(includeMarkdown ? { notesMarkdown: renderXyzBookNotesMarkdown(book, bookHighlights, bookBookmarks) } : {})
    };
  }

  async listHighlights(
    options: {
      bookId?: string;
      bookTitle?: string;
      color?: string;
      style?: string;
      tag?: string;
      hasNote?: boolean;
      from?: string;
      to?: string;
      query?: string;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<Record<string, unknown>> {
    await this.store.assertDomainReadAllowed("xyz", "highlights");
    const { row, policy } = await this.store.assertReadAccess("xyz");
    const allowed = new Set(policy?.allowedDomains ?? (row ? parsePolicyFromRow(row).allowedDomains : ["highlights"]));
    const [state, tz] = await Promise.all([
      this.loadOverlaidState(allowed),
      this.store.readAppTimeZone ? this.store.readAppTimeZone("xyz") : Promise.resolve(undefined)
    ]);

    const colorFilter = options.color?.trim();
    if (colorFilter && !VALID_XYZ_HIGHLIGHT_COLORS.has(colorFilter as XyzHighlightColor)) {
      throw new Error(`Invalid highlight color '${colorFilter}'. Allowed: yellow, blue, green, pink, purple.`);
    }
    const styleFilter = options.style?.trim();
    if (styleFilter && !VALID_XYZ_HIGHLIGHT_STYLES.has(styleFilter as XyzHighlightStyle)) {
      throw new Error(`Invalid highlight style '${styleFilter}'. Allowed: marker, underline, wave.`);
    }
    const bookIdFilter = options.bookId?.trim();
    const bookTitleFilter = options.bookTitle?.trim().toLowerCase();
    const tagFilter = options.tag?.trim().replace(/^#+/, "").toLowerCase();

    const filtered = state.highlights
      .filter((h) => {
        if (bookIdFilter && h.bookID !== bookIdFilter) return false;
        if (bookTitleFilter && !(h.bookTitle ?? "").toLowerCase().includes(bookTitleFilter)) return false;
        if (colorFilter && h.color !== colorFilter) return false;
        if (styleFilter && h.style !== styleFilter) return false;
        if (tagFilter && !h.tags.some((t) => t.toLowerCase() === tagFilter)) return false;
        if (options.hasNote === true && !hasNonEmptyNote(h.note)) return false;
        if (options.hasNote === false && hasNonEmptyNote(h.note)) return false;
        if (options.from || options.to) {
          const dayKey = localDateKey(h.createdAt, tz);
          if (!matchesDateRange(dayKey, options.from, options.to)) return false;
        }
        if (!matchesQuery(options.query, [h.selectedText, h.note, h.chapterTitle, h.bookTitle, ...h.tags])) {
          return false;
        }
        return true;
      })
      .sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""));

    const byColor: Record<string, number> = {};
    const byBook: Record<string, { bookID: string; bookTitle: string; count: number }> = {};
    let withNotes = 0;
    for (const h of filtered) {
      byColor[h.color] = (byColor[h.color] ?? 0) + 1;
      if (hasNonEmptyNote(h.note)) withNotes += 1;
      const existing = byBook[h.bookID] ?? { bookID: h.bookID, bookTitle: h.bookTitle ?? "", count: 0 };
      existing.count += 1;
      byBook[h.bookID] = existing;
    }

    const { limit, offset } = normalizePagination(options);
    const page = paginate(filtered, limit, offset);

    return {
      app: "xyz",
      ...page,
      aggregates: {
        totalHighlights: filtered.length,
        withNotes,
        byColor,
        byBook: Object.values(byBook).sort((a, b) => b.count - a.count)
      }
    };
  }

  async listBookmarks(
    options: {
      bookId?: string;
      bookTitle?: string;
      query?: string;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<Record<string, unknown>> {
    await this.store.assertDomainReadAllowed("xyz", "bookmarks");
    const { row, policy } = await this.store.assertReadAccess("xyz");
    const allowed = new Set(policy?.allowedDomains ?? (row ? parsePolicyFromRow(row).allowedDomains : ["bookmarks"]));
    const state = await this.loadOverlaidState(allowed);

    const bookIdFilter = options.bookId?.trim();
    const bookTitleFilter = options.bookTitle?.trim().toLowerCase();

    const filtered = state.bookmarks
      .filter((bm) => {
        if (bookIdFilter && bm.bookID !== bookIdFilter) return false;
        if (bookTitleFilter && !(bm.bookTitle ?? "").toLowerCase().includes(bookTitleFilter)) return false;
        if (!matchesQuery(options.query, [bm.label, bm.snippet, bm.chapterTitle, bm.bookTitle])) return false;
        return true;
      })
      .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));

    const { limit, offset } = normalizePagination(options);
    return {
      app: "xyz",
      ...paginate(filtered, limit, offset)
    };
  }

  async listTags(options: { query?: string } = {}): Promise<Record<string, unknown>> {
    const { row, policy } = await this.store.assertReadAccess("xyz");
    const allowed = new Set(policy?.allowedDomains ?? (row ? parsePolicyFromRow(row).allowedDomains : []));
    if (!allowed.has("books") && !allowed.has("highlights")) {
      throw new Error("Neither 'books' nor 'highlights' domain is enabled for XYZ.");
    }
    const state = await this.loadOverlaidState(allowed);
    const map = new Map<string, { tag: string; bookCount: number; highlightCount: number }>();

    for (const b of state.books) {
      for (const tag of b.tags) {
        const key = tag.toLowerCase();
        const entry = map.get(key) ?? { tag, bookCount: 0, highlightCount: 0 };
        entry.bookCount += 1;
        map.set(key, entry);
      }
    }
    for (const h of state.highlights) {
      for (const tag of h.tags) {
        const key = tag.toLowerCase();
        const entry = map.get(key) ?? { tag, bookCount: 0, highlightCount: 0 };
        entry.highlightCount += 1;
        map.set(key, entry);
      }
    }

    const items = [...map.values()]
      .filter((item) => matchesQuery(options.query, [item.tag]))
      .sort((a, b) => b.bookCount + b.highlightCount - (a.bookCount + a.highlightCount) || a.tag.localeCompare(b.tag));

    return {
      app: "xyz",
      total: items.length,
      items
    };
  }

  async listRecents(
    options: {
      kind?: string;
      query?: string;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<Record<string, unknown>> {
    await this.store.assertDomainReadAllowed("xyz", "recents");
    const rawRecents = (await this.store.readDataset<XyzRecentRecord>("xyz", "recents")) ?? [];
    const kindFilter = options.kind?.trim().toLowerCase();

    const filtered = [...rawRecents]
      .filter((r) => {
        if (kindFilter && String(r.kind).toLowerCase() !== kindFilter) return false;
        if (!matchesQuery(options.query, [r.name, r.format, r.relativePath])) return false;
        return true;
      })
      .sort((a, b) => (b.openedAt ?? "").localeCompare(a.openedAt ?? ""));

    const { limit, offset } = normalizePagination(options);
    return {
      app: "xyz",
      ...paginate(filtered, limit, offset)
    };
  }

  // MARK: - Write Tools (Queued Inbox + Optimistic Overlay)

  async updateBook(options: {
    bookId?: string;
    bookTitle?: string;
    status?: string;
    tags?: string[];
    addTags?: string[];
    removeTags?: string[];
    title?: string;
    author?: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    await this.store.assertActionAllowed("xyz", "update", "books");
    const requestId = options.requestId?.trim() || generateRequestId("xyz-book-upd");
    if (this.store.lookupReceiptByRequestId) {
      const existing = await this.store.lookupReceiptByRequestId("xyz", requestId);
      if (existing) {
        return { queued: false, alreadyProcessed: true, receipt: existing };
      }
    }

    const state = await this.loadOverlaidState(new Set(["books"]));
    const target = this.resolveTargetBook(state.books, {
      bookId: options.bookId,
      bookTitle: options.bookTitle
    });

    if (options.tags !== undefined && (options.addTags !== undefined || options.removeTags !== undefined)) {
      throw new Error("Specify either 'tags' (replace all) OR 'addTags'/'removeTags', not both.");
    }

    const payload: Record<string, unknown> = { bookId: target.bookID };
    let hasMutation = false;

    if (options.status !== undefined) {
      payload.status = validateStatus(options.status);
      hasMutation = true;
    }
    if (options.title !== undefined) {
      payload.title = validateBoundedText(options.title, "title", XYZ_MAX_TITLE_LENGTH);
      hasMutation = true;
    }
    if (options.author !== undefined) {
      payload.author = validateBoundedText(options.author, "author", XYZ_MAX_TITLE_LENGTH, true);
      hasMutation = true;
    }
    if (options.tags !== undefined) {
      payload.tags = normalizeXyzTags(options.tags, "tags");
      hasMutation = true;
    }
    if (options.addTags !== undefined) {
      payload.addTags = normalizeXyzTags(options.addTags, "addTags");
      hasMutation = true;
    }
    if (options.removeTags !== undefined) {
      payload.removeTags = normalizeXyzTags(options.removeTags, "removeTags");
      hasMutation = true;
    }

    if (!hasMutation) {
      throw new Error("Provide at least one field to update: status, tags, addTags, removeTags, title, or author.");
    }

    return this.store.enqueueInbox("xyz", "update_book", requestId, options.client, payload);
  }

  async deleteBook(options: {
    bookId?: string;
    bookTitle?: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    await this.store.assertActionAllowed("xyz", "delete", "books");
    const requestId = options.requestId?.trim() || generateRequestId("xyz-book-del");
    if (this.store.lookupReceiptByRequestId) {
      const existing = await this.store.lookupReceiptByRequestId("xyz", requestId);
      if (existing) {
        return { queued: false, alreadyProcessed: true, receipt: existing };
      }
    }

    const state = await this.loadOverlaidState(new Set(["books"]));
    const target = this.resolveTargetBook(state.books, {
      bookId: options.bookId,
      bookTitle: options.bookTitle
    });

    return this.store.enqueueInbox("xyz", "delete_book", requestId, options.client, {
      bookId: target.bookID,
      bookTitle: target.title
    });
  }

  async createHighlight(options: {
    bookId?: string;
    bookTitle?: string;
    selectedText: string;
    note?: string;
    color?: string;
    style?: string;
    tags?: string[];
    chapterIndex?: number;
    chapterTitle?: string;
    startOffset?: number;
    endOffset?: number;
    stableId?: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    await this.store.assertActionAllowed("xyz", "create", "highlights");
    const requestId = options.requestId?.trim() || generateRequestId("xyz-hl-add");
    if (this.store.lookupReceiptByRequestId) {
      const existing = await this.store.lookupReceiptByRequestId("xyz", requestId);
      if (existing) {
        return { queued: false, alreadyProcessed: true, receipt: existing };
      }
    }

    const state = await this.loadOverlaidState(new Set(["books"]));
    const book = this.resolveTargetBook(state.books, {
      bookId: options.bookId,
      bookTitle: options.bookTitle
    });

    const selectedText = validateBoundedText(options.selectedText, "selectedText", XYZ_MAX_QUOTE_LENGTH);
    const note = options.note !== undefined ? validateBoundedText(options.note, "note", XYZ_MAX_NOTE_LENGTH, true) : "";
    const color = options.color !== undefined ? validateColor(options.color) : "yellow";
    const style = options.style !== undefined ? validateStyle(options.style) : "marker";
    const tags = options.tags !== undefined ? normalizeXyzTags(options.tags, "tags") : [];
    const chapterIndex = clampNonNegativeInt(options.chapterIndex, "chapterIndex", 0);
    const chapterTitle =
      options.chapterTitle !== undefined
        ? validateBoundedText(options.chapterTitle, "chapterTitle", XYZ_MAX_TITLE_LENGTH, true)
        : "";
    const startOffset = clampNonNegativeInt(options.startOffset, "startOffset", 0);
    const endOffset = Math.max(startOffset, clampNonNegativeInt(options.endOffset, "endOffset", startOffset));

    const payload: Record<string, unknown> = {
      bookId: book.bookID,
      bookTitle: book.title,
      selectedText,
      note,
      color,
      style,
      tags,
      chapterIndex,
      chapterTitle,
      startOffset,
      endOffset
    };
    if (options.stableId?.trim()) {
      payload.stableId = options.stableId.trim();
    }

    return this.store.enqueueInbox("xyz", "create_highlight", requestId, options.client, payload);
  }

  async updateHighlight(options: {
    id: string;
    note?: string;
    clearNote?: boolean;
    color?: string;
    style?: string;
    tags?: string[];
    selectedText?: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    await this.store.assertActionAllowed("xyz", "update", "highlights");
    const id = requireNonEmptyString(options.id, "id");
    if (options.clearNote === true && options.note !== undefined) {
      throw new Error("Cannot pass both 'note' and 'clearNote: true'.");
    }

    const patch: Record<string, unknown> = {};
    let hasMutation = false;
    if (options.clearNote === true) {
      patch.clearNote = true;
      patch.note = "";
      hasMutation = true;
    } else if (options.note !== undefined) {
      patch.note = validateBoundedText(options.note, "note", XYZ_MAX_NOTE_LENGTH, true);
      hasMutation = true;
    }
    if (options.selectedText !== undefined) {
      patch.selectedText = validateBoundedText(options.selectedText, "selectedText", XYZ_MAX_QUOTE_LENGTH);
      hasMutation = true;
    }
    if (options.color !== undefined) {
      patch.color = validateColor(options.color);
      hasMutation = true;
    }
    if (options.style !== undefined) {
      patch.style = validateStyle(options.style);
      hasMutation = true;
    }
    if (options.tags !== undefined) {
      patch.tags = normalizeXyzTags(options.tags, "tags");
      hasMutation = true;
    }
    if (!hasMutation) {
      throw new Error("Provide at least one field to update: note, clearNote, color, style, tags, or selectedText.");
    }

    const pendingReqId = parsePendingId(id);
    if (pendingReqId && this.store.findPendingEnvelope && this.store.updatePendingEnvelopePayload) {
      const env = await this.store.findPendingEnvelope("xyz", pendingReqId);
      if (!env || env.op !== "create_highlight") {
        throw new Error(`No queued create_highlight found for '${id}'.`);
      }
      const nextPayload: Record<string, unknown> = { ...env.payload, ...patch };
      delete nextPayload.clearNote;
      await this.store.updatePendingEnvelopePayload("xyz", pendingReqId, nextPayload);
      return {
        updatedPending: true,
        app: "xyz",
        requestId: pendingReqId,
        id,
        normalizedPayload: nextPayload
      };
    }

    const requestId = options.requestId?.trim() || generateRequestId("xyz-hl-upd");
    if (this.store.lookupReceiptByRequestId) {
      const existing = await this.store.lookupReceiptByRequestId("xyz", requestId);
      if (existing) {
        return { queued: false, alreadyProcessed: true, receipt: existing };
      }
    }

    const state = await this.loadOverlaidState(new Set(["highlights"]));
    const match = state.highlights.find((h) => h.id === id);
    if (!match) {
      throw new Error(`No XYZ highlight found with id '${id}'. Call xyz_list_highlights first.`);
    }

    return this.store.enqueueInbox("xyz", "update_highlight", requestId, options.client, {
      id,
      bookId: match.bookID,
      ...patch
    });
  }

  async deleteHighlight(options: {
    id: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    await this.store.assertActionAllowed("xyz", "delete", "highlights");
    const id = requireNonEmptyString(options.id, "id");

    const pendingReqId = parsePendingId(id);
    if (pendingReqId && this.store.findPendingEnvelope && this.store.deletePendingEnvelope) {
      const env = await this.store.findPendingEnvelope("xyz", pendingReqId);
      if (!env || env.op !== "create_highlight") {
        throw new Error(`No queued create_highlight found for '${id}'.`);
      }
      await this.store.deletePendingEnvelope("xyz", pendingReqId);
      return { cancelledPending: true, app: "xyz", requestId: pendingReqId, id };
    }

    const requestId = options.requestId?.trim() || generateRequestId("xyz-hl-del");
    if (this.store.lookupReceiptByRequestId) {
      const existing = await this.store.lookupReceiptByRequestId("xyz", requestId);
      if (existing) {
        return { queued: false, alreadyProcessed: true, receipt: existing };
      }
    }

    const state = await this.loadOverlaidState(new Set(["highlights"]));
    const match = state.highlights.find((h) => h.id === id);
    if (!match) {
      throw new Error(`No XYZ highlight found with id '${id}'. Call xyz_list_highlights first.`);
    }

    return this.store.enqueueInbox("xyz", "delete_highlight", requestId, options.client, {
      id,
      bookId: match.bookID
    });
  }

  async createBookmark(options: {
    bookId?: string;
    bookTitle?: string;
    label?: string;
    snippet?: string;
    chapterIndex?: number;
    chapterTitle?: string;
    fraction?: number;
    stableId?: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    await this.store.assertActionAllowed("xyz", "create", "bookmarks");
    const requestId = options.requestId?.trim() || generateRequestId("xyz-bm-add");
    if (this.store.lookupReceiptByRequestId) {
      const existing = await this.store.lookupReceiptByRequestId("xyz", requestId);
      if (existing) {
        return { queued: false, alreadyProcessed: true, receipt: existing };
      }
    }

    const state = await this.loadOverlaidState(new Set(["books"]));
    const book = this.resolveTargetBook(state.books, {
      bookId: options.bookId,
      bookTitle: options.bookTitle
    });

    const chapterIndex = clampNonNegativeInt(options.chapterIndex, "chapterIndex", 0);
    const chapterTitle =
      options.chapterTitle !== undefined
        ? validateBoundedText(options.chapterTitle, "chapterTitle", XYZ_MAX_TITLE_LENGTH, true)
        : "";
    const fraction = clampUnitFraction(options.fraction, "fraction", 0);
    const label =
      options.label !== undefined ? validateBoundedText(options.label, "label", XYZ_MAX_TITLE_LENGTH, true) : "";
    const snippet =
      options.snippet !== undefined
        ? validateBoundedText(options.snippet, "snippet", XYZ_MAX_SNIPPET_LENGTH, true)
        : "";

    const payload: Record<string, unknown> = {
      bookId: book.bookID,
      bookTitle: book.title,
      chapterIndex,
      chapterTitle,
      fraction,
      label,
      snippet
    };
    if (options.stableId?.trim()) {
      payload.stableId = options.stableId.trim();
    }

    return this.store.enqueueInbox("xyz", "create_bookmark", requestId, options.client, payload);
  }

  async updateBookmark(options: {
    id: string;
    label?: string;
    snippet?: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    await this.store.assertActionAllowed("xyz", "update", "bookmarks");
    const id = requireNonEmptyString(options.id, "id");

    const patch: Record<string, unknown> = {};
    let hasMutation = false;
    if (options.label !== undefined) {
      patch.label = validateBoundedText(options.label, "label", XYZ_MAX_TITLE_LENGTH, true);
      hasMutation = true;
    }
    if (options.snippet !== undefined) {
      patch.snippet = validateBoundedText(options.snippet, "snippet", XYZ_MAX_SNIPPET_LENGTH, true);
      hasMutation = true;
    }
    if (!hasMutation) {
      throw new Error("Provide at least one field to update: label or snippet.");
    }

    const pendingReqId = parsePendingId(id);
    if (pendingReqId && this.store.findPendingEnvelope && this.store.updatePendingEnvelopePayload) {
      const env = await this.store.findPendingEnvelope("xyz", pendingReqId);
      if (!env || env.op !== "create_bookmark") {
        throw new Error(`No queued create_bookmark found for '${id}'.`);
      }
      const nextPayload = { ...env.payload, ...patch };
      await this.store.updatePendingEnvelopePayload("xyz", pendingReqId, nextPayload);
      return {
        updatedPending: true,
        app: "xyz",
        requestId: pendingReqId,
        id,
        normalizedPayload: nextPayload
      };
    }

    const requestId = options.requestId?.trim() || generateRequestId("xyz-bm-upd");
    if (this.store.lookupReceiptByRequestId) {
      const existing = await this.store.lookupReceiptByRequestId("xyz", requestId);
      if (existing) {
        return { queued: false, alreadyProcessed: true, receipt: existing };
      }
    }

    const state = await this.loadOverlaidState(new Set(["bookmarks"]));
    const match = state.bookmarks.find((bm) => bm.id === id);
    if (!match) {
      throw new Error(`No XYZ bookmark found with id '${id}'. Call xyz_list_bookmarks first.`);
    }

    return this.store.enqueueInbox("xyz", "update_bookmark", requestId, options.client, {
      id,
      bookId: match.bookID,
      ...patch
    });
  }

  async deleteBookmark(options: {
    id: string;
    requestId?: string;
    client?: string;
  }): Promise<Record<string, unknown>> {
    await this.store.assertActionAllowed("xyz", "delete", "bookmarks");
    const id = requireNonEmptyString(options.id, "id");

    const pendingReqId = parsePendingId(id);
    if (pendingReqId && this.store.findPendingEnvelope && this.store.deletePendingEnvelope) {
      const env = await this.store.findPendingEnvelope("xyz", pendingReqId);
      if (!env || env.op !== "create_bookmark") {
        throw new Error(`No queued create_bookmark found for '${id}'.`);
      }
      await this.store.deletePendingEnvelope("xyz", pendingReqId);
      return { cancelledPending: true, app: "xyz", requestId: pendingReqId, id };
    }

    const requestId = options.requestId?.trim() || generateRequestId("xyz-bm-del");
    if (this.store.lookupReceiptByRequestId) {
      const existing = await this.store.lookupReceiptByRequestId("xyz", requestId);
      if (existing) {
        return { queued: false, alreadyProcessed: true, receipt: existing };
      }
    }

    const state = await this.loadOverlaidState(new Set(["bookmarks"]));
    const match = state.bookmarks.find((bm) => bm.id === id);
    if (!match) {
      throw new Error(`No XYZ bookmark found with id '${id}'. Call xyz_list_bookmarks first.`);
    }

    return this.store.enqueueInbox("xyz", "delete_bookmark", requestId, options.client, {
      id,
      bookId: match.bookID
    });
  }
}
