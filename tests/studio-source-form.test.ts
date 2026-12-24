import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const form = read("src/components/StudioSourceAuthor.astro");
const client = read("src/lib/studio-source-client.ts");
const page = read("src/pages/studio.astro");
const pageClient = read("src/lib/moon-studio-client.ts");

const copyBlocks = /\? \{([\s\S]*?)\} : locale === "zh-hant" \? \{([\s\S]*?)\} : \{([\s\S]*?)\};\n---/.exec(form);
const keys = (block: string) => new Set([...block.matchAll(/\b([A-Za-z]+): "/g)].map((match) => match[1]));

describe("the source form in each language", () => {
  it("says the same things in English, Traditional Chinese and Simplified Chinese", () => {
    if (!copyBlocks) throw new Error("The form no longer holds one copy block per language.");
    const [english, traditional, simplified] = copyBlocks.slice(1).map(keys);
    expect(english).toEqual(simplified);
    expect(traditional).toEqual(simplified);
    for (const key of ["importDone", "importBroken", "originImported", "expectedMismatch", "followUpConfirm", "exported"]) {
      expect(simplified.has(key)).toBe(true);
    }
  });

  it("uses each hole only with a sentence that has it", () => {
    const sentences = [...form.matchAll(/([A-Za-z]+): "([^"]*)"/g)].filter(([, , text]) => text.includes("{"));
    const holes = (name: string) => [...(sentences.find(([key]) => key === name)?.[1] ?? "").matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const [name] of sentences) {
      const filled = [...client.matchAll(new RegExp(`fill\\(copy\\.${name}, \\{([^}]*)\\}`, "g"))].map((m) =>
        [...m[1].matchAll(/(\w+):/g)].map((part) => part[1]).sort());
      if (filled.length > 0) expect(filled, name).toContainEqual(holes(name));
    }
  });
});

describe("bringing a reviewed source pack into the form", () => {
  it("answers under the import control, in the same block as it", () => {
    const block = form.slice(form.indexOf('id="studio-source-archive"'), form.indexOf('id="studio-source-signing"'));
    expect(block).toContain('id="studio-source-import-status"');
    expect(block).toContain("{copy.importHint}");
  });

  it("keeps the name of the file it read and tells why an import did not work", () => {
    expect(client).toContain('setFiles(result.name, result.files, "import", file.name)');
    expect(client).toContain("fill(copy.importDone, {name: file.name, count: Object.keys(result.files).length})");
    expect(client).toContain("say(importStatus, \"error\", problem(error))");
    expect(client).toContain("importStatus.scrollIntoView({block: \"nearest\"})");
  });

  it("names each way an import can fail", () => {
    for (const reason of ["tooLarge", "broken", "notSource", "notOwner"]) {
      expect(client).toContain(`new SourcePackError("${reason}")`);
    }
  });

  it("keeps naming the chosen file on its control, so the same pack can be chosen again", () => {
    expect(client.match(/archive\.value = ""/g)).toHaveLength(2);
    expect(client).toContain('archive.addEventListener("cancel", () => {\n    archive.files = picked;\n  });');
  });

  it("has only one importer for source packs on the page", () => {
    expect(page).not.toContain("studio-import-action");
    expect(pageClient).not.toContain("studio-import-action");
    expect(page).toContain('id="studio-import"');
    expect(page).toContain("用表单里的「导入源码 .spk」");
    expect(page).toContain("用表單裡的「匯入原始碼 .spk」");
    expect(page).toContain("“Import source .spk”");
  });
});

describe("checking and downloading what the form holds", () => {
  it("says where the files came from and what each holds", () => {
    for (const id of ["studio-source-origin", "studio-source-file-rows"]) expect(form).toContain(`id="${id}"`);
    expect(client).toContain("await describeSourceFiles(shown)");
    expect(client).toContain("copy.originEdited");
  });

  it("compares a pasted digest with main.go", () => {
    expect(form).toMatch(/<input id="studio-source-expected"\s+class:list/);
    expect(client).toContain("compareDigest(expectedDigest.value, actual)");
    expect(client).toContain("views.find((view) => view.name === \"main.go\")?.sha256");
  });

  it("asks before the model replaces the current source, and keeps that button out of the primary style", () => {
    expect(client).toContain("if (!window.confirm(copy.followUpConfirm)) return;");
    expect(client).toContain("generate.className = `${production ? buttonClass : primaryClass} justify-self-end`;");
    expect(form).toContain("{copy.followUpHint}");
  });

  it("reports a downloaded pack with its name, size and digest", () => {
    expect(client).toContain('say(exportStatus, "ok", fill(copy.exported, {');
    expect(client).toContain("fill(copy.exportedDigest, {digest: await sha256Bytes(bytes)})");
    expect(form).toContain("{copy.exportedHint}");
  });
});
