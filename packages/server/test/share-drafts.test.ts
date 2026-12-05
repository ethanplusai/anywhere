import { afterEach, describe, expect, it } from "vitest";
import type { User } from "../src/auth/users.js";
import { loadLayout } from "../src/content/layout.js";
import { createCollaboratorsService } from "../src/service/collaborators.js";
import { createService } from "../src/service/projects.js";
import { createShareDraftsService, DRAFT_DAYS } from "../src/service/share-drafts.js";
import { addUser, makeTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
afterEach(async () => t?.close());

const DAY = 86_400_000;

/** Ethan owns acme and beta; Sam is his collaborator; Zoe is a stranger with a project of her own. */
async function setup(): Promise<{ owner: User; sam: User; zoe: User; clock: { at: number } }> {
  t = await makeTestApp({ ANYWHERE_SHARING: "on" });
  const svc = createService(t.db, loadLayout(), t.config.limits, { sharing: true });
  const sam = (await addUser(t, "sam@example.com")).user;
  const zoe = (await addUser(t, "zoe@example.com")).user;
  const collab = createCollaboratorsService(t.db);
  const { id } = await collab.request(t.user.id, sam.email);
  await collab.accept(sam.id, id);
  await svc.createProject(t.user.id, { name: "Acme", slug: "acme" });
  await svc.createProject(t.user.id, { name: "Beta", slug: "beta" });
  await svc.createProject(zoe.id, { name: "Zed", slug: "zed" });
  return { owner: t.user, sam, zoe, clock: { at: Date.now() } };
}

describe("share drafts", () => {
  it("a draft lasts seven days, and then is not found", async () => {
    const { owner, sam, clock } = await setup();
    const drafts = createShareDraftsService(t.db, { now: () => clock.at });
    const d = await drafts.create(owner.id, ["acme", "beta", "acme"], sam.id, "app:Test");
    expect(d.projects.map((p) => p.slug)).toEqual(["acme", "beta"]);
    expect(Date.parse(d.expiresAt) - Date.parse(d.createdAt)).toBe(DRAFT_DAYS * DAY);
    clock.at += DRAFT_DAYS * DAY - 1000;
    expect((await drafts.get(owner.id, d.id)).id).toBe(d.id);
    clock.at += 2000;
    await expect(drafts.get(owner.id, d.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(drafts.markApproved(owner.id, d.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(drafts.dismiss(owner.id, d.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await drafts.listPending(owner.id)).toEqual([]);
  });

  it("another person's draft id is not found, for every action", async () => {
    const { owner, sam, zoe } = await setup();
    const drafts = createShareDraftsService(t.db);
    const d = await drafts.create(owner.id, ["acme"], sam.id, null);
    for (const who of [sam.id, zoe.id]) {
      await expect(drafts.get(who, d.id)).rejects.toMatchObject({ code: "not_found" });
      await expect(drafts.markApproved(who, d.id)).rejects.toMatchObject({ code: "not_found" });
      await expect(drafts.dismiss(who, d.id)).rejects.toMatchObject({ code: "not_found" });
      expect(await drafts.listPending(who)).toEqual([]);
    }
    await expect(drafts.get(owner.id, "nope")).rejects.toMatchObject({ code: "not_found" });
    expect((await drafts.get(owner.id, d.id)).collaboratorId).toBe(sam.id);
  });

  it("approves once, dismisses once, and lists what is waiting", async () => {
    const { owner, sam, clock } = await setup();
    const drafts = createShareDraftsService(t.db, { now: () => clock.at });
    const a = await drafts.create(owner.id, ["acme"], sam.id, null);
    clock.at += 1000;
    const b = await drafts.create(owner.id, ["beta"], sam.id, null);
    expect((await drafts.listPending(owner.id)).map((x) => x.id)).toEqual([b.id, a.id]);
    expect((await drafts.markApproved(owner.id, a.id)).projects.map((p) => p.slug)).toEqual(["acme"]);
    await expect(drafts.markApproved(owner.id, a.id)).rejects.toMatchObject({ code: "not_found" });
    await expect(drafts.dismiss(owner.id, a.id)).rejects.toMatchObject({ code: "not_found" });
    await drafts.dismiss(owner.id, b.id);
    await expect(drafts.markApproved(owner.id, b.id)).rejects.toMatchObject({ code: "not_found" });
    expect(await drafts.listPending(owner.id)).toEqual([]);
    const rows = await t.db.query<{ id: string; status: string }>("SELECT id, status FROM share_drafts ORDER BY created_at");
    expect(rows).toEqual([
      { id: a.id, status: "approved" },
      { id: b.id, status: "dismissed" },
    ]);
  });

  it("drafts only the owner's projects, only for a collaborator", async () => {
    const { owner, sam, zoe } = await setup();
    const drafts = createShareDraftsService(t.db);
    await expect(drafts.create(owner.id, ["acme"], zoe.id, null)).rejects.toMatchObject({ code: "not_collaborator" });
    await expect(drafts.create(owner.id, ["acme"], owner.id, null)).rejects.toMatchObject({ code: "not_collaborator" });
    await expect(drafts.create(owner.id, ["acme", "zed"], sam.id, null)).rejects.toMatchObject({ code: "not_found" });
    await expect(drafts.create(sam.id, ["acme"], owner.id, null)).rejects.toMatchObject({ code: "not_found" });
    await expect(drafts.create(owner.id, [], sam.id, null)).rejects.toMatchObject({ code: "invalid_body" });
    expect(await t.db.query("SELECT 1 FROM share_drafts")).toEqual([]);
  });
});
