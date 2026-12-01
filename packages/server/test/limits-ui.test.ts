import { afterEach, describe, expect, it } from "vitest";
import { pressure } from "../src/web/limits.js";
import { csrfFrom, makeTestApp, signIn, type TestApp } from "./helpers.js";

describe("pressure", () => {
  it("stays quiet until 80 percent, then says close, then full", () => {
    expect(pressure(79, 100)).toBe("ok");
    expect(pressure(80, 100)).toBe("close");
    expect(pressure(100, 100)).toBe("full");
    expect(pressure(3, Number.MAX_SAFE_INTEGER)).toBe("ok");
  });
});

function form(body: Record<string, string>, cookie: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://anywr.test", cookie },
    body: new URLSearchParams(body).toString(),
    redirect: "manual",
  };
}

describe("limit warnings and problem reports", () => {
  let t: TestApp;
  afterEach(async () => {
    await t?.close();
  });

  it("warns as the project limit gets close, and a refused save says to delete", async () => {
    t = await makeTestApp({ ANYWHERE_MAX_PROJECTS: "5", ANYWHERE_SUPPORT_EMAIL: "owner@anywr.example" });
    for (let i = 0; i < 4; i++) expect((await t.api("POST", "/projects", { name: `Project ${i}` })).status).toBe(200);
    const cookie = await signIn(t);
    const close = await (await t.fetch("/projects", { headers: { cookie } })).text();
    expect(close).toContain("This account is getting full");
    expect(close).toContain("Delete one you no longer need");
    expect(close).toContain("Report a problem");

    expect((await t.api("POST", "/projects", { name: "Project 4" })).status).toBe(200);
    const full = await (await t.fetch("/account", { headers: { cookie } })).text();
    expect(full).toContain("This account is full");
    expect(full).toContain("Delete one you no longer need");

    const page = await (await t.fetch("/projects/new", { headers: { cookie } })).text();
    const refused = await t.fetch("/projects", form({ _csrf: csrfFrom(page), name: "One more", description: "" }, cookie));
    expect(refused.status).toBe(422);
    const body = await refused.text();
    expect(body).toContain("This was not saved");
    expect(body).toContain("Delete a project you no longer need, or delete pages");
  });

  it("emails a problem report to the operator and to nobody else", async () => {
    t = await makeTestApp({ ANYWHERE_SUPPORT_EMAIL: "owner@anywr.example" });
    const cookie = await signIn(t);
    const page = await (await t.fetch("/report?from=/projects", { headers: { cookie } })).text();
    expect(page).toContain("not posted anywhere public");
    expect(page).toContain('value="/projects"');
    const sent = await t.fetch(
      "/report",
      form({ _csrf: csrfFrom(page), message: "The save button did nothing at all.", where: "/projects" }, cookie),
    );
    expect(sent.status).toBe(303);
    expect(sent.headers.get("location")).toBe("/report?done=sent");
    const reports = t.mailer.sent.filter((m) => m.tag === "problem-report");
    expect(reports.map((m) => m.to)).toEqual(["owner@anywr.example"]);
    expect(reports[0]?.replyTo).toBe("me@example.com");
    expect(reports[0]?.text).toContain("The save button did nothing at all.");
    expect(reports[0]?.text).toContain("Their pages were not included");
    const thanks = await (await t.fetch("/report?done=sent", { headers: { cookie } })).text();
    expect(thanks).toContain("A reply comes back to the email on this account");
  });

  it("hides problem reports when the server has no address for them", async () => {
    t = await makeTestApp();
    const cookie = await signIn(t);
    expect((await t.fetch("/report", { headers: { cookie } })).status).toBe(404);
    const projects = await (await t.fetch("/projects", { headers: { cookie } })).text();
    expect(projects).not.toContain("Report a problem");
  });
});
