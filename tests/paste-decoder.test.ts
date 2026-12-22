import { describe, it, expect } from "vitest";
import { PasteDecoder } from "../src/agent/views/paste-decoder.js";

const START = "\x1b[200~";
const END = "\x1b[201~";

describe("PasteDecoder", () => {
  it("passes a chunk without paste markers through as typed input", () => {
    expect(new PasteDecoder().feed("abc\r")).toEqual([{ type: "typed", text: "abc\r" }]);
  });

  it("returns nothing for an empty chunk", () => {
    expect(new PasteDecoder().feed("")).toEqual([]);
  });

  it("splits typed input around a paste in one chunk", () => {
    expect(new PasteDecoder().feed(`a${START}pasted${END}b`)).toEqual([
      { type: "typed", text: "a" },
      { type: "paste", text: "pasted" },
      { type: "typed", text: "b" },
    ]);
  });

  it("finds more than one paste in a chunk", () => {
    expect(new PasteDecoder().feed(`${START}one${END}${START}two${END}`)).toEqual([
      { type: "paste", text: "one" },
      { type: "paste", text: "two" },
    ]);
  });

  it("joins a paste whose end marker arrives in a later chunk", () => {
    const decoder = new PasteDecoder();
    expect(decoder.feed(`${START}hello `)).toEqual([]);
    expect(decoder.feed("big ")).toEqual([]);
    expect(decoder.feed(`world${END}!`)).toEqual([
      { type: "paste", text: "hello big world" },
      { type: "typed", text: "!" },
    ]);
  });

  it("normalises pasted line endings to \\n", () => {
    expect(new PasteDecoder().feed(`${START}a\r\nb\rc\nd${END}`)).toEqual([
      { type: "paste", text: "a\nb\nc\nd" },
    ]);
  });

  it("reset() drops an unfinished paste", () => {
    const decoder = new PasteDecoder();
    decoder.feed(`${START}half`);
    decoder.reset();
    expect(decoder.feed("x")).toEqual([{ type: "typed", text: "x" }]);
  });
});
