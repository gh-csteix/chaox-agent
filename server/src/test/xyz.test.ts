import assert from "node:assert/strict";
import test from "node:test";
import { handleRequest } from "../app.js";
import { createMemoryDatabase } from "../sqlite.js";
import { ServerEnv } from "../types.js";

function makeEnv(token = "secret-xyz-token"): ServerEnv {
  return {
    DB: createMemoryDatabase(),
    CHAOX_AUTH_TOKEN: token
  };
}

async function callJson(
  env: ServerEnv,
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {}
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  const token = options.token ?? env.CHAOX_AUTH_TOKEN;
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const response = await handleRequest(
    new Request(`https://chaox.local${path}`, {
      method: options.method ?? "GET",
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined
    }),
    env
  );
  const text = await response.text();
  return {
    status: response.status,
    data: text ? (JSON.parse(text) as Record<string, unknown>) : {}
  };
}

async function callTool(
  env: ServerEnv,
  name: string,
  args: Record<string, unknown> = {},
  query = ""
): Promise<{ isError: boolean; text: string; json: Record<string, unknown> | null }> {
  const res = await callJson(env, `/mcp${query}`, {
    method: "POST",
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args }
    }
  });
  assert.equal(res.status, 200);
  const result = res.data.result as { isError?: boolean; content: Array<{ text: string }> };
  const text = result.content[0]?.text ?? "";
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = null;
  }
  return { isError: Boolean(result.isError), text, json: parsed };
}

function makeSampleSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    bundleId: "com.lizhichao.XYZ",
    appVersion: "0.5.39",
    permission: "readWrite",
    policy: {
      allowRead: true,
      allowCreate: true,
      allowUpdate: true,
      allowDelete: true,
      allowedDomains: ["books", "highlights", "bookmarks", "recents"],
      consentAcknowledged: true
    },
    capabilities: [
      "books",
      "highlights",
      "bookmarks",
      "recents",
      "update_book",
      "delete_book",
      "create_highlight",
      "update_highlight",
      "delete_highlight",
      "create_bookmark",
      "update_bookmark",
      "delete_bookmark"
    ],
    catalog: {
      generatedAt: "2026-12-08T07:00:00Z",
      timeZoneIdentifier: "Asia/Shanghai",
      formats: ["epub", "pdf", "mobi", "fb2", "txt", "markdown"],
      statuses: ["wantToRead", "reading", "finished"],
      highlightColors: ["yellow", "blue", "green", "pink", "purple"],
      highlightStyles: ["marker", "underline", "wave"]
    },
    datasets: {
      books: [
        {
          bookID: "book-tao-001",
          title: "Tao Te Ching",
          author: "Laozi",
          format: "epub",
          status: "reading",
          tags: ["philosophy", "classic"],
          progress: {
            chapterIndex: 2,
            chapterFraction: 0.4,
            overallProgress: 0.35,
            percentInt: 35,
            updatedAt: "2026-12-08T06:00:00Z"
          },
          readingSeconds: 2400,
          highlightCount: 1,
          thoughtCount: 1,
          bookmarkCount: 1,
          lastOpenedAt: "2026-12-08T06:30:00Z",
          lastKnownPath: "Books/TaoTeChing.epub"
        },
        {
          bookID: "md-notes-002",
          title: "Design Notes",
          author: "",
          format: "markdown",
          status: "reading",
          tags: ["design"],
          progress: {
            chapterIndex: 0,
            chapterFraction: 0.5,
            overallProgress: 0.5,
            percentInt: 50,
            updatedAt: "2026-12-08T06:45:00Z"
          },
          readingSeconds: 600,
          highlightCount: 1,
          thoughtCount: 0,
          bookmarkCount: 0,
          lastOpenedAt: "2026-12-08T06:45:00Z",
          lastKnownPath: "Notes/Design Notes.md"
        }
      ],
      highlights: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          bookID: "book-tao-001",
          bookTitle: "Tao Te Ching",
          bookFormat: "epub",
          chapterIndex: 0,
          chapterTitle: "Chapter 1",
          startOffset: 0,
          endOffset: 24,
          selectedText: "The Tao that can be told",
          note: "Foundational opening line.",
          color: "yellow",
          style: "marker",
          tags: ["dao", "opening"],
          createdAt: "2026-12-08T05:00:00Z",
          updatedAt: "2026-12-08T05:00:00Z"
        },
        {
          id: "22222222-2222-4222-8222-222222222222",
          bookID: "md-notes-002",
          bookTitle: "Design Notes",
          bookFormat: "markdown",
          chapterIndex: 0,
          chapterTitle: "Typography",
          startOffset: 10,
          endOffset: 42,
          selectedText: "Line spacing stays generous.",
          note: "",
          color: "blue",
          style: "underline",
          tags: ["typography"],
          createdAt: "2026-12-08T06:40:00Z",
          updatedAt: "2026-12-08T06:40:00Z"
        }
      ],
      bookmarks: [
        {
          id: "33333333-3333-4333-8333-333333333333",
          bookID: "book-tao-001",
          bookTitle: "Tao Te Ching",
          chapterIndex: 2,
          chapterTitle: "Chapter 3",
          fraction: 0.4,
          snippet: "Not exalting the gifted...",
          label: "Chapter 3",
          createdAt: "2026-12-08T06:10:00Z"
        }
      ],
      recents: [
        {
          id: "recent-1",
          name: "Design Notes.md",
          kind: "markdown",
          format: "markdown",
          openedAt: "2026-12-08T06:45:00Z",
          bookID: "md-notes-002",
          relativePath: "Notes/Design Notes.md"
        },
        {
          id: "recent-2",
          name: "TaoTeChing.epub",
          kind: "book",
          format: "epub",
          openedAt: "2026-12-08T06:30:00Z",
          bookID: "book-tao-001",
          relativePath: "Books/TaoTeChing.epub"
        }
      ]
    },
    ...overrides
  };
}

test("XYZ full snapshot reads, briefing, MCP resource, ?apps=xyz scope, and Markdown notes export", async () => {
  const env = makeEnv();
  const putRes = await callJson(env, "/sync/xyz/snapshot", {
    method: "PUT",
    body: makeSampleSnapshot()
  });
  assert.equal(putRes.status, 200);

  const status = await callTool(env, "chaox_get_status");
  assert.equal(status.isError, false);
  const apps = status.json?.apps as Record<string, { datasetCounts: Record<string, number> }>;
  assert.equal(apps.xyz.datasetCounts.books, 2);
  assert.equal(apps.xyz.datasetCounts.highlights, 2);
  assert.equal(apps.xyz.datasetCounts.bookmarks, 1);
  assert.equal(apps.xyz.datasetCounts.recents, 2);

  const briefing = await callTool(env, "chaox_get_briefing");
  assert.equal(briefing.isError, false);
  const xyzBrief = briefing.json?.xyz as { enabled: boolean; books: { total: number }; highlights: { total: number } };
  assert.equal(xyzBrief.enabled, true);
  assert.equal(xyzBrief.books.total, 2);
  assert.equal(xyzBrief.highlights.total, 2);

  const summary = await callTool(env, "xyz_get_summary");
  assert.equal(summary.isError, false);
  assert.equal((summary.json?.books as { totalReadingMinutes: number }).totalReadingMinutes, 50);

  const booksRes = await callTool(env, "xyz_list_books", { format: "markdown" });
  assert.equal(booksRes.isError, false);
  assert.equal((booksRes.json?.items as unknown[]).length, 1);
  assert.equal((booksRes.json?.aggregates as { totalBooks: number }).totalBooks, 1);

  const getBookRes = await callTool(env, "xyz_get_book", { title: "Tao Te Ching" });
  assert.equal(getBookRes.isError, false);
  assert.match(String(getBookRes.json?.notesMarkdown), /# Tao Te Ching/);
  assert.match(String(getBookRes.json?.notesMarkdown), /The Tao that can be told/);

  const hlRes = await callTool(env, "xyz_list_highlights", { hasNote: true });
  assert.equal(hlRes.isError, false);
  assert.equal((hlRes.json?.items as unknown[]).length, 1);
  assert.equal((hlRes.json?.aggregates as { withNotes: number }).withNotes, 1);

  const bmRes = await callTool(env, "xyz_list_bookmarks", { bookId: "book-tao-001" });
  assert.equal(bmRes.isError, false);
  assert.equal((bmRes.json?.items as unknown[]).length, 1);

  const tagsRes = await callTool(env, "xyz_list_tags");
  assert.equal(tagsRes.isError, false);
  assert.ok((tagsRes.json?.total as number) >= 5);

  const recentsRes = await callTool(env, "xyz_list_recents", { kind: "markdown" });
  assert.equal(recentsRes.isError, false);
  assert.equal((recentsRes.json?.items as unknown[]).length, 1);

  // MCP resource template chaox://xyz/book/{bookId}
  const tmplRes = await callJson(env, "/mcp?apps=xyz", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 2, method: "resources/templates/list" }
  });
  const templates = (tmplRes.data.result as { resourceTemplates: Array<{ uriTemplate: string }> }).resourceTemplates;
  assert.equal(templates.length, 1);
  assert.equal(templates[0].uriTemplate, "chaox://xyz/book/{bookId}");

  const readRes = await callJson(env, "/mcp?apps=xyz", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "chaox://xyz/book/md-notes-002" } }
  });
  const mdText = ((readRes.data.result as { contents: Array<{ text: string }> }).contents[0]?.text) ?? "";
  assert.match(mdText, /# Design Notes/);
  assert.match(mdText, /Line spacing stays generous\./);

  // Scoped ?apps=xyz exposes only global + xyz tools
  const scopedToolsRes = await callJson(env, "/mcp?apps=xyz", {
    method: "POST",
    body: { jsonrpc: "2.0", id: 4, method: "tools/list" }
  });
  const scopedTools = (scopedToolsRes.data.result as { tools: Array<{ name: string }> }).tools;
  assert.ok(scopedTools.some((t) => t.name === "xyz_list_books"));
  assert.ok(!scopedTools.some((t) => t.name === "sx_list_expenses"));
  assert.ok(!scopedTools.some((t) => t.name === "bx_list_sleep"));
  assert.ok(!scopedTools.some((t) => t.name === "csteix_list_wuxu"));
});

test("XYZ queued CRUD, optimistic overlay, pending:<requestId> edit/cancel, ack drain, and permission gating", async () => {
  const env = makeEnv();
  await callJson(env, "/sync/xyz/snapshot", {
    method: "PUT",
    body: makeSampleSnapshot()
  });

  // Update book status + addTags
  const updBook = await callTool(env, "xyz_update_book", {
    bookId: "book-tao-001",
    status: "finished",
    addTags: ["#completed"],
    requestId: "req-book-1"
  });
  assert.equal(updBook.isError, false);
  assert.equal(updBook.json?.queued, true);

  // Create highlight + optimistic overlay
  const addHl = await callTool(env, "xyz_create_highlight", {
    bookTitle: "Design Notes",
    selectedText: "Color roles follow XYZTheme.",
    note: "Initial draft thought",
    color: "green",
    style: "wave",
    tags: ["#theme"],
    requestId: "req-hl-1"
  });
  assert.equal(addHl.isError, false);
  assert.equal(addHl.json?.queued, true);

  // Edit pending highlight directly via pending:<requestId>
  const editPendingHl = await callTool(env, "xyz_update_highlight", {
    id: "pending:req-hl-1",
    note: "Refined thought before sync",
    color: "purple"
  });
  assert.equal(editPendingHl.isError, false);
  assert.equal(editPendingHl.json?.updatedPending, true);

  // Create bookmark + cancel via pending:<requestId>
  const addBm = await callTool(env, "xyz_create_bookmark", {
    bookId: "md-notes-002",
    label: "Palette Table",
    fraction: 0.75,
    requestId: "req-bm-1"
  });
  assert.equal(addBm.isError, false);

  const listBooks = await callTool(env, "xyz_list_books");
  const books = listBooks.json?.items as Array<{ bookID: string; status: string; tags: string[]; highlightCount: number; bookmarkCount: number }>;
  const tao = books.find((b) => b.bookID === "book-tao-001")!;
  const md = books.find((b) => b.bookID === "md-notes-002")!;
  assert.equal(tao.status, "finished");
  assert.ok(tao.tags.includes("completed"));
  assert.equal(md.highlightCount, 2);
  assert.equal(md.bookmarkCount, 1);

  const listHls = await callTool(env, "xyz_list_highlights", { bookId: "md-notes-002" });
  const pendingHl = (listHls.json?.items as Array<{ id: string; note: string; color: string }>).find(
    (h) => h.id === "pending:req-hl-1"
  );
  assert.ok(pendingHl);
  assert.equal(pendingHl.note, "Refined thought before sync");
  assert.equal(pendingHl.color, "purple");

  // Cancel queued bookmark before sync
  const delPendingBm = await callTool(env, "xyz_delete_bookmark", { id: "pending:req-bm-1" });
  assert.equal(delPendingBm.isError, false);
  assert.equal(delPendingBm.json?.cancelledPending, true);

  // Device polls inbox & acknowledges
  const inboxRes = await callJson(env, "/sync/xyz/inbox");
  const envelopes = inboxRes.data.envelopes as Array<{ requestId: string; op: string }>;
  assert.deepEqual(
    envelopes.map((e) => e.requestId),
    ["req-book-1", "req-hl-1"]
  );

  const ackRes = await callJson(env, "/sync/xyz/ack", {
    method: "POST",
    body: {
      receipts: envelopes.map((e) => ({
        requestId: e.requestId,
        app: "xyz",
        op: e.op,
        status: "applied",
        processedAt: "2026-12-08T07:30:00Z",
        summary: `Applied ${e.op}`
      }))
    }
  });
  assert.equal(ackRes.status, 200);
  assert.equal(ackRes.data.ackedCount, 2);

  // Re-submitting same requestId returns alreadyProcessed
  const dupHl = await callTool(env, "xyz_create_highlight", {
    bookId: "md-notes-002",
    selectedText: "Color roles follow XYZTheme.",
    requestId: "req-hl-1"
  });
  assert.equal(dupHl.isError, false);
  assert.equal(dupHl.json?.alreadyProcessed, true);

  // Permission enforcement: disable delete & recents domain
  await callJson(env, "/sync/xyz/snapshot", {
    method: "PUT",
    body: makeSampleSnapshot({
      permission: "appendOnly",
      policy: {
        allowRead: true,
        allowCreate: true,
        allowUpdate: false,
        allowDelete: false,
        allowedDomains: ["books", "highlights"],
        consentAcknowledged: true
      }
    })
  });

  const deniedUpdate = await callTool(env, "xyz_update_book", { bookId: "book-tao-001", status: "reading" });
  assert.equal(deniedUpdate.isError, true);

  const deniedDelete = await callTool(env, "xyz_delete_highlight", {
    id: "11111111-1111-4111-8111-111111111111"
  });
  assert.equal(deniedDelete.isError, true);

  const deniedRecents = await callTool(env, "xyz_list_recents");
  assert.equal(deniedRecents.isError, true);

  // Wipe cloud data
  const wipeRes = await callJson(env, "/sync/xyz/data", { method: "DELETE" });
  assert.equal(wipeRes.status, 200);
  assert.equal(wipeRes.data.wiped, true);
});
