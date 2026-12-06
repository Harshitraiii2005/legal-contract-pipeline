import { describe, expect, it } from "vitest";
import { wordDiff } from "./wordDiff";
import { parseSse } from "../api/negotiations";

describe("wordDiff", () => {
  it("marks replaced words and rebuilds both texts", () => {
    const before = "liability shall not exceed one hundred dollars";
    const after = "liability shall not exceed twelve months of fees";
    const parts = wordDiff(before, after);
    expect(parts.filter((p) => p.type !== "ins").map((p) => p.text).join("")).toBe(before);
    expect(parts.filter((p) => p.type !== "del").map((p) => p.text).join("")).toBe(after);
    expect(parts[0]).toEqual({ type: "same", text: "liability shall not exceed " });
  });

  it("renders a rewritten phrase as one deletion then one insertion", () => {
    const parts = wordDiff("cap of one hundred dollars total", "cap of twelve months fees total");
    expect(parts).toEqual([
      { type: "same", text: "cap of " },
      { type: "del", text: "one hundred dollars" },
      { type: "ins", text: "twelve months fees" },
      { type: "same", text: " total" },
    ]);
  });

  it("returns one unchanged part for identical text", () => {
    expect(wordDiff("same text", "same text")).toEqual([{ type: "same", text: "same text" }]);
  });
});

describe("parseSse", () => {
  it("returns complete events, drops pings and keeps the partial tail", () => {
    const { events, rest } = parseSse('data: {"type":"status"}\n\n: ping\n\ndata: {"type":"ro');
    expect(events).toEqual(['{"type":"status"}']);
    expect(rest).toBe('data: {"type":"ro');
  });

  it("joins multi-line data and handles CRLF", () => {
    expect(parseSse("data: a\r\ndata: b\r\n\r\n").events).toEqual(["a\nb"]);
  });
});
