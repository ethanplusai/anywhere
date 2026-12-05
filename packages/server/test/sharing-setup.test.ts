import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createUser, getDisplayName, nameOrEmail, setDisplayName } from "../src/auth/users.js";
import { newId } from "../src/auth/crypto.js";
import type { Db } from "../src/db/db.js";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pgliteDb } from "../src/db/db.js";
import { migrate } from "../src/db/migrate.js";
import { freshDb } from "./helpers.js";

describe("sharing setting", () => {
  it("is off by default, on with ANYWHERE_SHARING=on, and always off in local mode", () => {
    const base = {};
    expect(loadConfig({ ...base }).sharing).toBe(false);
    expect(loadConfig({ ...base, ANYWHERE_SHARING: "on" }).sharing).toBe(true);
    expect(loadConfig({ ...base, ANYWHERE_LOCAL: "1", ANYWHERE_SHARING: "on" }).sharing).toBe(false);
  });
});

async function columns(db: Db, table: string): Promise<string[]> {
  const rows = await db.query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name = $1", [table]);
  return rows.map((r) => r.column_name).sort();
}

describe("migration 012", () => {
  it("creates the sharing tables", async () => {
    const db = await freshDb();
    expect(await columns(db, "users")).toContain("display_name");
    expect(await columns(db, "collaborator_requests")).toEqual(["created_at", "expires_at", "from_user", "id", "status", "to_email"]);
    expect(await columns(db, "collaborators")).toEqual(["created_at", "user_a", "user_b"]);
    expect(await columns(db, "project_members")).toEqual(["added_at", "project_id", "removed_at", "slug", "user_id"]);
    expect(await columns(db, "pages")).toContain("private_to");
    expect(await columns(db, "revisions")).toContain("user_id");
    expect(await columns(db, "revisions")).toContain("person_name");
    expect(await columns(db, "project_events")).toEqual(["created_at", "id", "kind", "other_user_id", "path", "person_name", "project_id", "user_id"]);
    expect(await columns(db, "project_views")).toEqual(["project_id", "seen_at", "user_id"]);
    expect(await columns(db, "share_drafts")).toEqual(["actor", "collaborator_id", "created_at", "expires_at", "id", "owner_id", "project_ids", "status"]);
  });

  it("lets two people each have a private me/plan.md in one project", async () => {
    const db = await freshDb();
    const a = await createUser(db, "a@example.com");
    const b = await createUser(db, "b@example.com");
    const pid = newId();
    await db.query("INSERT INTO projects (id, user_id, slug, name) VALUES ($1, $2, 'p', 'P')", [pid, a.id]);
    const page = (path: string, privateTo: string | null) =>
      db.query(
        `INSERT INTO pages (id, project_id, path, content, search_text, search, version, sha256, size, private_to)
         VALUES ($1, $2, $3, ''::bytea, '', to_tsvector(''), 1, 'x', 0, $4)`,
        [newId(), pid, path, privateTo],
      );
    await page("me/plan.md", a.id);
    await page("me/plan.md", b.id);
    await page("plan.md", null);
    await expect(page("plan.md", null)).rejects.toThrow();
    await expect(page("me/plan.md", a.id)).rejects.toThrow();
  });
});

describe("migration 012 and pages already under me/", () => {
  it("renames shared me/ pages to me-notes/, numbering around paths already taken", async () => {
    // Migrate to 011 from a copy of the earlier files, add pages, then run the real folder for 012.
    const real = fileURLToPath(new URL("../migrations/", import.meta.url));
    const early = mkdtempSync(join(tmpdir(), "anywhere-migrations-"));
    for (const f of readdirSync(real).filter((f) => f.endsWith(".sql") && f < "012")) copyFileSync(join(real, f), join(early, f));
    const db = await pgliteDb();
    try {
      await migrate(db, early + "/");
      const user = await createUser(db, "a@example.com");
      const pid = newId();
      const other = newId();
      await db.query("INSERT INTO projects (id, user_id, slug, name) VALUES ($1, $2, 'p', 'P'), ($3, $2, 'q', 'Q')", [pid, user.id, other]);
      const page = async (project: string, path: string): Promise<string> => {
        const id = newId();
        await db.query(
          `INSERT INTO pages (id, project_id, path, content, search_text, search, version, sha256, size)
           VALUES ($1, $2, $3, 'x'::bytea, 'x', to_tsvector('x'), 1, 'x', 1)`,
          [id, project, path],
        );
        await db.query("INSERT INTO revisions (page_id, version, content, sha256, size, via) VALUES ($1, 1, 'x'::bytea, 'x', 1, 'write')", [id]);
        return id;
      };
      const x = await page(pid, "me/x.md");
      await page(pid, "me-notes/x.md");
      const y = await page(pid, "me/y.md");
      await page(pid, "me-notes/y.md");
      await page(pid, "me-notes/y-2.md");
      const z = await page(pid, "me/z.md");
      const elsewhere = await page(other, "me/x.md");
      await page(pid, "plan.md");

      expect(await migrate(db, real)).toEqual(["012_sharing.sql"]);
      const paths = await db.query<{ id: string; path: string }>("SELECT id, path FROM pages ORDER BY project_id, path");
      const byId = new Map(paths.map((r) => [r.id, r.path]));
      expect([byId.get(x), byId.get(y), byId.get(z), byId.get(elsewhere)]).toEqual([
        "me-notes/x-2.md",
        "me-notes/y-3.md",
        "me-notes/z.md",
        "me-notes/x.md",
      ]);
      expect(paths.filter((r) => r.path.startsWith("me/"))).toEqual([]);
      // History stays with the page.
      expect(await db.query("SELECT 1 FROM revisions WHERE page_id = $1", [x])).toHaveLength(1);
    } finally {
      await db.close();
      rmSync(early, { recursive: true, force: true });
    }
  });
});

describe("migration 012 constraints and indexes", () => {
  const insert = (db: Db, project: string, path: string, privateTo: string | null) =>
    db.query(
      `INSERT INTO pages (id, project_id, path, content, search_text, search, version, sha256, size, private_to)
       VALUES ($1, $2, $3, 'x'::bytea, 'x', to_tsvector('x'), 1, 'x', 1, $4)`,
      [newId(), project, path, privateTo],
    );

  it("a me/ path is always private and a private page always under me/", async () => {
    const db = await freshDb();
    try {
      const user = await createUser(db, "a@example.com");
      const pid = newId();
      await db.query("INSERT INTO projects (id, user_id, slug, name) VALUES ($1, $2, 'p', 'P')", [pid, user.id]);
      await insert(db, pid, "me/ok.md", user.id);
      await insert(db, pid, "topics/ok.md", null);
      await expect(insert(db, pid, "me/shared.md", null)).rejects.toThrow(/pages_private_path/);
      await expect(insert(db, pid, "topics/private.md", user.id)).rejects.toThrow(/pages_private_path/);
    } finally {
      await db.close();
    }
  });

  it("indexes the columns deleting a person looks up", async () => {
    const db = await freshDb();
    try {
      const rows = await db.query<{ indexname: string; indexdef: string }>(
        "SELECT indexname, indexdef FROM pg_indexes WHERE indexname IN ('revisions_user', 'pages_private_to', 'project_members_user')",
      );
      const defs = Object.fromEntries(rows.map((r) => [r.indexname, r.indexdef]));
      expect(defs.revisions_user).toMatch(/ON public\.revisions USING btree \(user_id\) WHERE \(user_id IS NOT NULL\)/);
      expect(defs.pages_private_to).toMatch(/ON public\.pages USING btree \(private_to\) WHERE \(private_to IS NOT NULL\)/);
      expect(defs.project_members_user).toMatch(/ON public\.project_members USING btree \(user_id, slug\)$/);
    } finally {
      await db.close();
    }
  });
});

describe("display names", () => {
  it("are trimmed, limited and refuse control characters", async () => {
    const db = await freshDb();
    const u = await createUser(db, "sam@example.com");
    expect(await getDisplayName(db, u.id)).toBe("");
    expect(await nameOrEmail(db, u.id)).toBe("sam@example.com");
    await setDisplayName(db, u.id, "  Sam  ");
    expect(await getDisplayName(db, u.id)).toBe("Sam");
    expect(await nameOrEmail(db, u.id)).toBe("Sam");
    await expect(setDisplayName(db, u.id, "a".repeat(61))).rejects.toMatchObject({ code: "invalid_name", status: 422 });
    await expect(setDisplayName(db, u.id, "a\u0007")).rejects.toMatchObject({ code: "invalid_name" });
    await expect(setDisplayName(db, u.id, "   ")).rejects.toMatchObject({ code: "invalid_name" });
    await setDisplayName(db, u.id, "a".repeat(60));
  });

  it("refuse an email address, so nobody saves the person they meant to invite as their own name", async () => {
    const db = await freshDb();
    const u = await createUser(db, "sam@example.com");
    for (const bad of ["lee@example.com", "  Lee <lee@example.com> ", "redes@agency.com.br"]) {
      await expect(setDisplayName(db, u.id, bad)).rejects.toMatchObject({ code: "invalid_name", status: 422 });
    }
    expect(await getDisplayName(db, u.id)).toBe("");
    // An @ that is not an address is still a name.
    await setDisplayName(db, u.id, "Sam @ Acme");
    expect(await getDisplayName(db, u.id)).toBe("Sam @ Acme");
  });
});
