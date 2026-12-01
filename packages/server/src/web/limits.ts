import { html } from "hono/html";
import { unlimited } from "../config.js";
import { AppError } from "../service/errors.js";
import type { Usage } from "../service/projects.js";
import { bytes, flash, type Html } from "./render.js";

/** A limit starts to be mentioned once this much of it is used. */
const CLOSE = 0.8;

export type Pressure = "ok" | "close" | "full";

/** How close `used` is to `max`. An unlimited quota is never close. */
export function pressure(used: number, max: number): Pressure {
  if (!Number.isFinite(max) || max >= Number.MAX_SAFE_INTEGER || max <= 0) return "ok";
  if (used >= max) return "full";
  if (used / max >= CLOSE) return "close";
  return "ok";
}

function worse(a: Pressure, b: Pressure): Pressure {
  if (a === "full" || b === "full") return "full";
  if (a === "close" || b === "close") return "close";
  return "ok";
}

/**
 * The warning shown as an account fills up, and again once it is full. Null while there is room.
 * Local mode has no quotas, so it stays quiet.
 */
export function usageBanner(usage: Usage): Html | null {
  if (unlimited(usage.limits.maxBytesPerUser)) return null;
  const storage = pressure(usage.bytes, usage.limits.maxBytesPerUser);
  const projects = pressure(usage.projects, usage.limits.maxProjectsPerUser);
  const level = worse(storage, projects);
  if (level === "ok") return null;
  const lines: string[] = [];
  if (storage === "full") {
    lines.push(`Storage is at its limit (${bytes(usage.limits.maxBytesPerUser)}). Delete a project, or delete pages, before anything else can be saved.`);
  } else if (storage === "close") {
    lines.push(`Storage is at ${bytes(usage.bytes)} of ${bytes(usage.limits.maxBytesPerUser)}. Delete a project, or delete pages, before a save is refused.`);
  }
  if (projects === "full") {
    lines.push(`All ${usage.limits.maxProjectsPerUser} projects are in use. Delete one you no longer need before a new project can be created.`);
  } else if (projects === "close") {
    lines.push(`${usage.projects} of ${usage.limits.maxProjectsPerUser} projects are in use. Delete one you no longer need before a new project is refused.`);
  }
  const title = level === "full" ? "This account is full" : "This account is getting full";
  return flash({
    kind: level === "full" ? "error" : "notice",
    text: html`<strong>${title}.</strong>${lines.map((line) => html`<span class="small">${line}</span>`)} <a href="/account">See what this account is keeping</a>`,
  }) as Html;
}

/** The class for the storage meter: plain, close, or full. */
export function meterClass(usage: Usage): string {
  const level = pressure(usage.bytes, usage.limits.maxBytesPerUser);
  return level === "ok" ? "meter" : `meter ${level}`;
}

/**
 * What a person sees when a save in the browser is refused for a quota. The write did not happen.
 * Other errors keep their own sentence.
 */
export function writeFailure(err: AppError): string | Html {
  if (err.code !== "quota_exceeded") return err.message;
  return html`<strong>This was not saved.</strong> Delete a project you no longer need, or delete pages, to free storage. Then try again.<span class="small muted">${err.message}</span>`;
}
