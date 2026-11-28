import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assertSkillName, assertTag, bundleDigest, checkBundle, parseSkillFrontmatter, type SkillFileInput } from "../src/skills/bundle.js";
import { AppError } from "../src/service/errors.js";

/*
 * A person's own skill: SKILL.md and the files next to it, checked before it is stored or served.
 */

const SKILL = "---\nname: deploy\ndescription: Ships it\n---\nRun the deploy.\n";
const skill = (content = SKILL): SkillFileInput => ({ path: "SKILL.md", content });

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof AppError) return err.code;
    throw err;
  }
  return "no error";
}

describe("parseSkillFrontmatter", () => {
  it("reads key: value lines", () => {
    expect(parseSkillFrontmatter(SKILL)).toEqual({ name: "deploy", description: "Ships it" });
  });

  it("reads CRLF line endings and quoted values", () => {
    expect(parseSkillFrontmatter(SKILL.replaceAll("\n", "\r\n"))).toEqual({ name: "deploy", description: "Ships it" });
    expect(parseSkillFrontmatter('---\nname: deploy\ndescription: "Ships it"\n---\n').description).toBe("Ships it");
    expect(parseSkillFrontmatter("---\nname: deploy\ndescription: 'Ships it'\n---\n").description).toBe("Ships it");
  });

  it("reads folded and literal blocks", () => {
    expect(parseSkillFrontmatter("---\nname: deploy\ndescription: >\n  Ships it\n  to prod\n---\n").description).toBe("Ships it to prod");
    expect(parseSkillFrontmatter("---\nname: deploy\ndescription: |\n  Ships it\n  to prod\n---\n").description).toBe("Ships it\nto prod");
  });

  it("leaves nested keys out without refusing the file", () => {
    const fm = parseSkillFrontmatter("---\nname: deploy\nmetadata:\n  owner: me\nallowed-tools:\n  - Bash\ndescription: Ships it\n---\n");
    expect(fm).toEqual({ name: "deploy", description: "Ships it" });
  });

  it("refuses a file without frontmatter", () => {
    expect(codeOf(() => parseSkillFrontmatter("# Deploy\n"))).toBe("invalid_skill");
  });
});

describe("checkBundle", () => {
  it("measures and hashes each file as served", () => {
    const content = SKILL + "é";
    const b = checkBundle("deploy", [skill(content)]);
    const bytes = Buffer.from(content, "utf8");
    expect(b.name).toBe("deploy");
    expect(b.frontmatter).toEqual({ name: "deploy", description: "Ships it" });
    expect(b.files[0]).toMatchObject({ path: "SKILL.md", size: bytes.length, mimeType: "text/markdown", content });
    expect(b.files[0]!.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(b.size).toBe(bytes.length);
    expect(b.containsCode).toBe(false);
  });

  it("marks code and orders files with SKILL.md first", () => {
    const b = checkBundle("deploy", [
      { path: "scripts/run.py", content: "print(1)\n" },
      { path: "references/a.md", content: "A\n" },
      skill(),
    ]);
    expect(b.files.map((f) => f.path)).toEqual(["SKILL.md", "references/a.md", "scripts/run.py"]);
    expect(b.containsCode).toBe(true);
    expect(b.files[2]!.mimeType).toBe("text/x-python");
  });

  it("refuses bundles that are not a valid skill", () => {
    const bad: SkillFileInput[][] = [
      [{ path: "README.md", content: "x" }],
      [skill("---\nname: other\ndescription: x\n---\n")],
      [skill("---\nname: deploy\n---\n")],
      [skill("---\nname: deploy\ndescription: \n---\n")],
      [skill(`---\nname: deploy\ndescription: ${"d".repeat(1025)}\n---\n`)],
      [skill(), { path: "../x.md", content: "x" }],
      [skill(), { path: "a/b/c/d/e.md", content: "x" }],
      [skill(), { path: ".hidden", content: "x" }],
      [skill(), { path: "tool.exe", content: "x" }],
      [skill(), skill()],
      [skill(), ...Array.from({ length: 100 }, (_, i) => ({ path: `f${i}.md`, content: "x" }))],
    ];
    for (const files of bad) expect(codeOf(() => checkBundle("deploy", files)), JSON.stringify(files).slice(0, 120)).toBe("invalid_skill");
  });

  it("refuses files and bundles over the size limits", () => {
    expect(codeOf(() => checkBundle("deploy", [skill(), { path: "big.md", content: "x".repeat(524289) }]))).toBe("too_large");
    const parts = Array.from({ length: 9 }, (_, i) => ({ path: `p${i}.md`, content: "x".repeat(500000) }));
    expect(codeOf(() => checkBundle("deploy", [skill(), ...parts]))).toBe("too_large");
  });

  it("refuses a secret and names the file", () => {
    const key = `ghp_${"a1B2".repeat(9)}`;
    let message = "";
    try {
      checkBundle("deploy", [skill(), { path: "references/setup.md", content: `token ${key}` }]);
    } catch (err) {
      expect((err as AppError).code).toBe("contains_secret");
      message = (err as AppError).message;
    }
    expect(message).toContain("references/setup.md");
    expect(message).not.toContain(key);
  });
});

describe("assertSkillName", () => {
  it("accepts lowercase names and refuses others and the reserved ones", () => {
    expect(() => assertSkillName("deploy-prod")).not.toThrow();
    for (const n of ["Deploy", "-x", "anywhere", "personal", "", "a".repeat(65), 3]) {
      expect(codeOf(() => assertSkillName(n))).toBe("invalid_body");
    }
  });
});

/** The same value is pinned in the CLI's tests: both sides must compute a skill's digest alike. */
const DIGEST_FIXTURE = {
  files: [
    { path: "b.md", content: "B\n" },
    { path: "SKILL.md", content: "hi \u00e9\n" },
  ],
  digest: "16f81d5616d820fc638d5f624c953c11ca524a196378e7deac4340bc94020c1b",
};

describe("bundleDigest", () => {
  it("matches the documented construction and ignores file order", () => {
    expect(bundleDigest(DIGEST_FIXTURE.files)).toBe(DIGEST_FIXTURE.digest);
    expect(bundleDigest([...DIGEST_FIXTURE.files].reverse())).toBe(DIGEST_FIXTURE.digest);
    const one = [{ path: "SKILL.md", content: "x" }];
    const inner = createHash("sha256").update(Buffer.from("x")).digest("hex");
    expect(bundleDigest(one)).toBe(createHash("sha256").update(`SKILL.md\0${inner}\n`).digest("hex"));
  });
});

describe("room for real-world skills", () => {
  it("accepts html, xsd and cjs files, and marks cjs as code", () => {
    const b = checkBundle("deploy", [skill(), { path: "t/page.html", content: "<p>" }, { path: "schemas/a.xsd", content: "<x/>" }, { path: "run.cjs", content: "1" }]);
    expect(b.containsCode).toBe(true);
    expect(b.files.map((f) => f.path)).toContain("schemas/a.xsd");
  });

  it("holds up to 100 files and refuses a file over 512 KB", () => {
    const many = Array.from({ length: 99 }, (_, i) => ({ path: `f${i}.md`, content: "x" }));
    expect(checkBundle("deploy", [skill(), ...many]).files.length).toBe(100);
    expect(codeOf(() => checkBundle("deploy", [skill(), ...many, { path: "g.md", content: "x" }]))).toBe("invalid_skill");
    expect(codeOf(() => checkBundle("deploy", [skill(), { path: "big.md", content: "x".repeat(524289) }]))).toBe("too_large");
    expect(checkBundle("deploy", [skill(), { path: "big.md", content: "x".repeat(524288) }]).files.length).toBe(2);
  });
});

describe("assertTag", () => {
  it("accepts lowercase tags and refuses others", () => {
    expect(() => assertTag("web-design")).not.toThrow();
    for (const t of ["Web Design", "", "-x", 3]) expect(codeOf(() => assertTag(t))).toBe("invalid_body");
  });
});
