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

  describe("a marker split across chunks", () => {
    for (let at = 1; at < END.length; at++) {
      it(`finds an end marker split after byte ${at}`, () => {
        const decoder = new PasteDecoder();
        expect(decoder.feed(`${START}abc${END.slice(0, at)}`)).toEqual([]);
        expect(decoder.feed(`${END.slice(at)}typed\r`)).toEqual([
          { type: "paste", text: "abc" },
          { type: "typed", text: "typed\r" },
        ]);
      });
    }

    for (let at = 1; at < START.length; at++) {
      it(`finds a start marker split after byte ${at}`, () => {
        const decoder = new PasteDecoder();
        expect(decoder.feed(`x${START.slice(0, at)}`)).toEqual([{ type: "typed", text: "x" }]);
        expect(decoder.feed(`${START.slice(at)}abc${END}y`)).toEqual([
          { type: "paste", text: "abc" },
          { type: "typed", text: "y" },
        ]);
      });
    }

    it("finds a start marker split across three chunks", () => {
      const decoder = new PasteDecoder();
      expect(decoder.feed("\x1b[")).toEqual([]);
      expect(decoder.feed("20")).toEqual([]);
      expect(decoder.feed(`0~abc${END}`)).toEqual([{ type: "paste", text: "abc" }]);
    });

    it("releases a held fragment as typed input when the next chunk doesn't complete a marker", () => {
      const decoder = new PasteDecoder();
      expect(decoder.feed("x\x1b[2")).toEqual([{ type: "typed", text: "x" }]);
      expect(decoder.feed("~")).toEqual([{ type: "typed", text: "\x1b[2~" }]);
    });

    it("passes a lone ESC straight through, since it is the Escape key", () => {
      const decoder = new PasteDecoder();
      expect(decoder.feed("\x1b")).toEqual([{ type: "typed", text: "\x1b" }]);
      expect(decoder.feed("\x1b")).toEqual([{ type: "typed", text: "\x1b" }]);
    });

    it("passes complete escape sequences straight through", () => {
      expect(new PasteDecoder().feed("\x1b[A")).toEqual([{ type: "typed", text: "\x1b[A" }]);
    });

    it("reset() drops a held fragment", () => {
      const decoder = new PasteDecoder();
      decoder.feed("\x1b[20");
      decoder.reset();
      expect(decoder.feed("0~x")).toEqual([{ type: "typed", text: "0~x" }]);
    });
  });

  describe("^C in an unfinished paste", () => {
    it("abandons the paste and passes the ^C on as typed input", () => {
      const decoder = new PasteDecoder();
      expect(decoder.feed(`${START}abc`)).toEqual([]);
      expect(decoder.feed("typed\r")).toEqual([]);
      expect(decoder.feed("\x03")).toEqual([{ type: "typed", text: "\x03" }]);
      expect(decoder.feed("x")).toEqual([{ type: "typed", text: "x" }]);
    });

    it("keeps a ^C that is inside a complete paste as pasted text", () => {
      expect(new PasteDecoder().feed(`${START}a\x03b${END}`)).toEqual([
        { type: "paste", text: "a\x03b" },
      ]);
    });
  });
});
