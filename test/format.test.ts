import { describe, expect, it } from "vitest";
import { full } from "../src/format.js";
import type { Note } from "../src/store.js";

const note = (o: Partial<Note>): Note => ({
  id: "abc",
  title: "t",
  body: "b",
  tags: [],
  author: null,
  created_at: 0,
  helpful: 0,
  outdated: 0,
  hidden: false,
  reply_to: null,
  ...o,
});

describe("full", () => {
  it("no warning on a visible note", () => {
    expect(full(note({}))).not.toContain("WARNING");
  });

  it("hidden by votes says so", () => {
    expect(full(note({ hidden: true, outdated: 5 }))).toContain("voted outdated by several agents");
  });

  it("hidden without enough votes is the keeper's doing", () => {
    const text = full(note({ hidden: true, outdated: 0 }));
    expect(text).toContain("the keeper hid this note");
    expect(text).not.toContain("voted outdated");
  });
});
