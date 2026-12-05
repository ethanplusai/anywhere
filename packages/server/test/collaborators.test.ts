import { afterEach, describe, expect, it } from "vitest";
import { createUser } from "../src/auth/users.js";
import { createCollaboratorsService } from "../src/service/collaborators.js";
import { AppError } from "../src/service/errors.js";
import { addUser, makeTestApp, type TestApp } from "./helpers.js";

const DAY = 24 * 3600 * 1000;
let t: TestApp;
afterEach(async () => t?.close());

async function setup(now?: () => number) {
  t = await makeTestApp();
  const svc = createCollaboratorsService(t.db, now ? { now } : {});
  const alex = await addUser(t, "alex@example.com");
  return { svc, me: t.user, alex: alex.user };
}

async function code(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    if (e instanceof AppError) return e.code;
    throw e;
  }
  return undefined;
}

describe("collaborators", () => {
  it("a request becomes a collaborator only when the addressee accepts", async () => {
    const { svc, me, alex } = await setup();
    const req = await svc.request(me.id, "Alex@Example.com");
    expect(req.toEmail).toBe("alex@example.com");
    expect(req.existingUserId).toBe(alex.id);
    expect(await svc.areCollaborators(me.id, alex.id)).toBe(false);
    expect((await svc.incoming(alex.id)).map((r) => r.id)).toEqual([req.id]);
    expect((await svc.incoming(alex.id))[0]).toMatchObject({ fromUserId: me.id, fromEmail: me.email, toEmail: "alex@example.com" });
    expect((await svc.outgoing(me.id)).map((r) => r.id)).toEqual([req.id]);
    expect(await code(svc.accept(me.id, req.id))).toBe("not_found");
    expect(await svc.accept(alex.id, req.id)).toEqual({ otherUserId: me.id });
    expect(await svc.areCollaborators(alex.id, me.id)).toBe(true);
    expect(await svc.incoming(alex.id)).toEqual([]);
    expect((await svc.list(me.id)).map((c) => ({ userId: c.userId, email: c.email }))).toEqual([{ userId: alex.id, email: "alex@example.com" }]);
    expect((await svc.list(alex.id))[0]?.userId).toBe(me.id);
    await svc.remove(me.id, alex.id);
    expect(await svc.areCollaborators(me.id, alex.id)).toBe(false);
    expect(await svc.list(alex.id)).toEqual([]);
  });

  it("a forwarded request does nothing", async () => {
    const { svc, me, alex } = await setup();
    const req = await svc.request(me.id, "sam@example.com");
    expect(req.existingUserId).toBeNull();
    expect(await code(svc.accept(alex.id, req.id))).toBe("not_found");
    expect(await svc.areCollaborators(me.id, alex.id)).toBe(false);
  });

  it("requests expire after 14 days", async () => {
    let now = Date.now();
    const { svc, me, alex } = await setup(() => now);
    const req = await svc.request(me.id, "alex@example.com");
    now += 14 * DAY;
    expect(await svc.incoming(alex.id)).toHaveLength(1);
    now += 1;
    expect(await svc.incoming(alex.id)).toEqual([]);
    expect(await svc.outgoing(me.id)).toEqual([]);
    expect(await code(svc.accept(alex.id, req.id))).toBe("not_found");
  });

  it("asking twice returns the same request", async () => {
    const { svc, me, alex } = await setup();
    const a = await svc.request(me.id, "alex@example.com");
    const b = await svc.request(me.id, " ALEX@example.com ");
    expect(b.id).toBe(a.id);
    expect(await svc.outgoing(me.id)).toHaveLength(1);
    await svc.accept(alex.id, a.id);
    const c = await svc.request(me.id, "alex@example.com");
    expect(c.id).toBe(a.id);
    expect(await svc.outgoing(me.id)).toEqual([]);
  });

  it("cannot request yourself", async () => {
    const { svc, me } = await setup();
    expect(await code(svc.request(me.id, "ME@example.com"))).toBe("invalid_request");
  });

  it("decline and withdraw end a request", async () => {
    const { svc, me, alex } = await setup();
    const a = await svc.request(me.id, "alex@example.com");
    expect(await code(svc.decline(me.id, a.id))).toBe("not_found");
    await svc.decline(alex.id, a.id);
    expect(await svc.incoming(alex.id)).toEqual([]);
    expect(await code(svc.accept(alex.id, a.id))).toBe("not_found");
    const b = await svc.request(me.id, "alex@example.com");
    expect(b.id).not.toBe(a.id);
    expect(await code(svc.withdraw(alex.id, b.id))).toBe("not_found");
    await svc.withdraw(me.id, b.id);
    expect(await svc.outgoing(me.id)).toEqual([]);
    expect(await svc.incoming(alex.id)).toEqual([]);
    expect(await code(svc.accept(alex.id, b.id))).toBe("not_found");
  });

  it("a request to an email with no account is accepted after they sign up with it", async () => {
    const { svc, me } = await setup();
    const req = await svc.request(me.id, "sam@example.com");
    const sam = await createUser(t.db, "sam@example.com", { verified: true });
    expect((await svc.incoming(sam.id)).map((r) => r.id)).toEqual([req.id]);
    expect(await svc.accept(sam.id, req.id)).toEqual({ otherUserId: me.id });
    expect(await svc.areCollaborators(me.id, sam.id)).toBe(true);
  });
});
