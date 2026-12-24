import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  clockTime, compareDigest, countLines, describeSourceFiles, failureText, fill, sha256, SourcePackError,
} from "../src/lib/studio-source-review";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const MAIN = "package main\n\nfunc main() {}\n";
const TEXTS = {tooLarge: "too large", broken: "broken", notSource: "not a source pack", notOwner: "not an owner", unknown: "unknown"};

describe("source files as the form lists them", () => {
  it("counts lines as wc does, and nothing for empty text", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a")).toBe(1);
    expect(countLines("a\n")).toBe(1);
    expect(countLines("a\nb")).toBe(2);
    expect(countLines("a\nb\n")).toBe(2);
    expect(countLines("\n\n")).toBe(2);
  });

  it("names each file in name order with its bytes, lines and SHA-256", async () => {
    const files = {"soyapack.yaml": "name: a\n", "main.go": MAIN, "go.mod": "module x\n\ngo 1.23\n"};
    expect(await describeSourceFiles(files)).toEqual([
      {name: "go.mod", bytes: 18, lines: 3, sha256: digest("module x\n\ngo 1.23\n")},
      {name: "main.go", bytes: Buffer.byteLength(MAIN), lines: 3, sha256: digest(MAIN)},
      {name: "soyapack.yaml", bytes: 8, lines: 1, sha256: digest("name: a\n")},
    ]);
  });

  it("measures text that is not ASCII in bytes, not in characters", async () => {
    const [view] = await describeSourceFiles({"main.go": "中文\n"});
    expect(view).toEqual({name: "main.go", bytes: 7, lines: 1, sha256: digest("中文\n")});
  });

  it("gives the same digest as shasum for the reviewed hanzi-crawlers source", async () => {
    expect(await sha256(MAIN)).toBe(digest(MAIN));
    expect(await sha256("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});

describe("a digest typed into the form", () => {
  const actual = "39d499e1004978fe1e66591a3870838b3f0c1d37de6d22c497edf17b1b315f22";

  it("says nothing while the field is empty", () => {
    expect(compareDigest("", actual)).toEqual({kind: "empty"});
    expect(compareDigest("   ", actual)).toEqual({kind: "empty"});
  });

  it("accepts the whole digest in either case, with the marks a report leaves around it", () => {
    expect(compareDigest(actual, actual)).toEqual({kind: "match"});
    expect(compareDigest(actual.toUpperCase(), actual)).toEqual({kind: "match"});
    expect(compareDigest(`sha256  ${actual}  main.go`, actual)).toEqual({kind: "match"});
  });

  it("accepts a leading part of eight characters or more, and says how far it checked", () => {
    expect(compareDigest("39d499e1", actual)).toEqual({kind: "prefix", digits: 8});
    expect(compareDigest("39D499E1…", actual)).toEqual({kind: "prefix", digits: 8});
    expect(compareDigest("39d499e1004978fe b315f22", actual)).toEqual({kind: "prefix", digits: 16});
  });

  it("refuses anything that is not hexadecimal or is too short to tell", () => {
    expect(compareDigest("not a digest", actual)).toEqual({kind: "invalid"});
    expect(compareDigest("39d499e", actual)).toEqual({kind: "invalid"});
    expect(compareDigest("zzzzzzzz", actual)).toEqual({kind: "invalid"});
  });

  it("tells a digest of another version apart", () => {
    expect(compareDigest(actual.slice(0, 63) + "0", actual)).toEqual({kind: "mismatch"});
    expect(compareDigest("0".repeat(64), actual)).toEqual({kind: "mismatch"});
    expect(compareDigest("9d499e1004978fe", actual)).toEqual({kind: "mismatch"});
  });
});

describe("what the form says", () => {
  it("fills the holes of its sentences and leaves a hole it has no value for", () => {
    expect(fill("已导入 {name}，共 {count} 个文件。", {name: "a.spk", count: 3})).toBe("已导入 a.spk，共 3 个文件。");
    expect(fill("{missing} and {name}", {name: "x"})).toBe("{missing} and x");
    expect(fill("{name}", {name: "$& $1"})).toBe("$& $1");
  });

  it("names an import that did not work by its reason, and anything else as unknown", () => {
    for (const reason of ["tooLarge", "broken", "notSource", "notOwner", "unknown"] as const) {
      expect(failureText(new SourcePackError(reason), TEXTS)).toBe(TEXTS[reason]);
    }
    expect(failureText(new Error("Invalid SoyaPack archive."), TEXTS)).toBe("unknown");
    expect(failureText("broken", TEXTS)).toBe("unknown");
  });

  it("shows the time of a source with two digits each", () => {
    expect(clockTime(new Date(2026, 11, 24, 9, 5))).toBe("09:05");
    expect(clockTime(new Date(2026, 11, 24, 18, 45))).toBe("18:45");
  });
});
