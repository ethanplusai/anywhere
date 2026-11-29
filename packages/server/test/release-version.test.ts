import { describe, expect, it } from "vitest";
import { BASE_VERSION, releaseVersion, SERVER_VERSION } from "../src/mcp/server.js";

/*
 * The version the server reports to MCP clients. Apps keep a server's tool list; a version that
 * changes with every release tells them the tools may have changed.
 */

describe("releaseVersion", () => {
  it("adds the release a build names, so every release reports a new version", () => {
    expect(releaseVersion("0.2.0", "62feec3")).toBe("0.2.0+62feec3");
    expect(releaseVersion("0.2.0", "e73fc79")).not.toBe(releaseVersion("0.2.0", "62feec3"));
  });

  it("is the base version when no release is named", () => {
    expect(releaseVersion("0.2.0", undefined)).toBe("0.2.0");
    expect(releaseVersion("0.2.0", "  ")).toBe("0.2.0");
  });

  it("keeps only characters a version may hold, and stays short", () => {
    expect(releaseVersion("0.2.0", "abc 12/3\n<x>")).toBe("0.2.0+abc123x");
    expect(releaseVersion("0.2.0", "a".repeat(100)).length).toBe("0.2.0+".length + 40);
  });

  it("the server's version starts with the base version", () => {
    expect(BASE_VERSION).toBe("0.2.0");
    expect(SERVER_VERSION.startsWith(BASE_VERSION)).toBe(true);
  });
});
