import { describe, expect, it } from "vitest";
import { CommaApi, Unauthorized, searchQuery } from "../api";
import { loadTaskPage } from "../search";
import { CommaStore } from "../store";
import { fakeServer, memoryStore } from "./support";

const ORIGIN = "https://comma.test";
const session = {
  token: "tok",
  email: "ada@example.test",
  expiresAt: 99,
};

describe("Search Tasks", () => {
  it("asks the server for the Tasks that match, with the extension's session", async () => {
    const server = fakeServer(ORIGIN, {
      "GET /v1/comma/groups/grp_1/conversations/search": () => ({
        status: 200,
        body: {
          data: [
            {
              conversation_id: "cnv_1",
              title: "Book a table",
              snippet: "a table\n  for two\tat eight ",
              matched_field: "content",
              highlights: [{ start: 2, end: 7 }],
            },
            {
              conversation_id: "cnv_2",
              title: "",
              snippet: "",
              matched_field: "title",
            },
          ],
        },
      }),
    });

    const hits = await new CommaApi(ORIGIN, server.fetch, "tok").search(
      "grp_1",
      searchQuery("  table & chairs "),
    );

    const request = server.seen[0]!;
    expect(new URLSearchParams(request.path.split("?")[1]).get("q")).toBe(
      "table & chairs",
    );
    expect(new URLSearchParams(request.path.split("?")[1]).get("limit")).toBe(
      "20",
    );
    expect(request.headers["authorization"]).toBe("Bearer tok");
    expect(hits).toEqual([
      {
        conversationId: "cnv_1",
        groupId: "grp_1",
        title: "Book a table",
        snippet: "a table for two at eight",
        matchedField: "content",
      },
      {
        conversationId: "cnv_2",
        groupId: "grp_1",
        title: "Untitled Task",
        snippet: "",
        matchedField: "title",
      },
    ]);
  });

  it("sends no more of a long query than the server takes", () => {
    expect(Array.from(searchQuery("好".repeat(300)))).toHaveLength(128);
    expect(searchQuery("   ")).toBe("");
  });

  it("normalizes a query as the server does before it cuts it to the limit", () => {
    // NFKC makes each "ﬁ" two code points: the limit counts the normalized query.
    expect(searchQuery("ﬁ".repeat(128))).toBe("fi".repeat(64));
    expect(searchQuery(" \0 ta\0ble\0 ")).toBe("table");
    // A cut that ends in blank space leaves no blank space at the end.
    expect(searchQuery(`${"a".repeat(127)} b`)).toBe("a".repeat(127));
  });

  it("loads paged Tasks and carries the next cursor for the same Workspace", async () => {
    const server = fakeServer(ORIGIN, {
      "GET /v1/comma/workspaces": () => ({
        status: 200,
        body: { data: [{ id: "wsp_1", group_id: "grp_1", name: "Ada" }] },
      }),
      "GET /v1/comma/groups/grp_1/conversations": (seen) => {
        const cursor = new URLSearchParams(seen.path.split("?")[1]).get(
          "cursor",
        );
        if (!cursor) {
          return {
            status: 200,
            body: {
              data: [{ id: "cnv_1", title: "First", status: "running" }],
              has_more: true,
              next_cursor: "cur_2",
            },
          };
        }
        return {
          status: 200,
          body: {
            data: [{ id: "cnv_2", title: "Second", status: "done" }],
            has_more: false,
          },
        };
      },
    });
    const store = new CommaStore(memoryStore(), "production");
    await store.setSession(session);
    const deps = {
      store,
      api: (token: string) => new CommaApi(ORIGIN, server.fetch, token),
    };

    const page1 = await loadTaskPage(deps, "");
    expect(page1).toMatchObject({
      kind: "ready",
      hasMore: true,
      cursor: { workspaceId: "wsp_1", next: "cur_2" },
    });
    if (page1.kind !== "ready") throw new Error("expected ready");

    const page2 = await loadTaskPage(deps, "", page1.cursor);
    expect(page2).toMatchObject({
      kind: "ready",
      hasMore: false,
      rows: [{ kind: "task", task: { conversationId: "cnv_2" } }],
    });
  });

  it("returns search hits when a query is present", async () => {
    const server = fakeServer(ORIGIN, {
      "GET /v1/comma/groups/grp_1/conversations/search": () => ({
        status: 200,
        body: {
          data: [
            {
              conversation_id: "cnv_9",
              title: "Dinner",
              snippet: "book table",
              matched_field: "content",
            },
          ],
        },
      }),
    });
    const store = new CommaStore(memoryStore(), "production");
    await store.setSession(session);
    await store.setWorkspace({ id: "wsp_1", groupId: "grp_1", name: "Ada" });
    const result = await loadTaskPage(
      {
        store,
        api: (token) => new CommaApi(ORIGIN, server.fetch, token),
      },
      "table",
    );
    expect(result).toEqual({
      kind: "ready",
      hasMore: false,
      rows: [
        {
          kind: "hit",
          workspace: { id: "wsp_1", groupId: "grp_1", name: "Ada" },
          hit: {
            conversationId: "cnv_9",
            groupId: "grp_1",
            title: "Dinner",
            snippet: "book table",
            matchedField: "content",
          },
        },
      ],
    });
  });

  it("clears the matching session on 401, and preserves a replacement session", async () => {
    const store = new CommaStore(memoryStore(), "production");
    await store.setSession(session);
    const expiredServer = fakeServer(ORIGIN, {
      "GET /v1/comma/workspaces": () => ({ status: 401 }),
    });
    expect(
      await loadTaskPage(
        {
          store,
          api: (token) => new CommaApi(ORIGIN, expiredServer.fetch, token),
        },
        "",
      ),
    ).toEqual({ kind: "signed_out" });
    expect(await store.session()).toBeUndefined();

    // Now simulate a concurrent reconnect saving a replacement session before 401 returns.
    await store.setSession(session);
    const replacement = {
      token: "tok_new",
      email: "new@example.test",
      expiresAt: 199,
    };
    const racingFetch = async () => {
      await store.setSession(replacement);
      return { status: 401, json: () => Promise.resolve({}) };
    };
    await expect(
      loadTaskPage(
        {
          store,
          api: (token) => new CommaApi(ORIGIN, racingFetch, token),
        },
        "",
      ),
    ).rejects.toBeInstanceOf(Unauthorized);
    expect(await store.session()).toEqual(replacement);
  });

  it("signals workspace_changed instead of mixing pages when a workspace disappears mid-pagination", async () => {
    const server = fakeServer(ORIGIN, {
      "GET /v1/comma/groups/grp_gone/conversations": () => ({ status: 404 }),
      "GET /v1/comma/workspaces": () => ({
        status: 200,
        body: { data: [{ id: "wsp_2", group_id: "grp_2", name: "Only" }] },
      }),
      "GET /v1/comma/groups/grp_2/conversations": () => ({
        status: 200,
        body: {
          data: [{ id: "cnv_other", title: "Other WS", status: "running" }],
          has_more: false,
        },
      }),
    });
    const store = new CommaStore(memoryStore(), "production");
    await store.setSession(session);
    await store.setWorkspace({
      id: "wsp_gone",
      groupId: "grp_gone",
      name: "Gone",
    });

    const result = await loadTaskPage(
      {
        store,
        api: (token) => new CommaApi(ORIGIN, server.fetch, token),
      },
      "",
      { workspaceId: "wsp_gone", next: "cur_2" },
    );
    expect(result).toEqual({
      kind: "workspace_changed",
      workspace: { id: "wsp_2", groupId: "grp_2", name: "Only" },
    });
    expect(await store.workspace()).toEqual({
      id: "wsp_2",
      groupId: "grp_2",
      name: "Only",
    });
  });
});
