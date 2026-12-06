import { expect, it } from "vitest";
import { LOCALES } from "../src/lib/i18n";
import { studioExamples } from "../src/lib/studio-examples";
import { readStudioDraft } from "../src/lib/studio-pack";

it.each(LOCALES)("provides three runnable Studio drafts in %s", (locale) => {
  const examples = studioExamples[locale];
  expect(examples.map(({ name }) => name)).toEqual(["quick-summary", "action-items", "email-rewrite"]);
  for (const { name, description, prompt, title, sample } of examples) {
    expect(readStudioDraft({name, description, prompt})).toEqual({name, description, prompt});
    expect(title.trim()).not.toBe("");
    expect(sample.trim()).not.toBe("");
    expect(new TextEncoder().encode(sample).length).toBeLessThanOrEqual(8192);
  }
});
