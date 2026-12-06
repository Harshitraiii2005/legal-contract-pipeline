import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { HighlightedText } from "./DiffViewer";

const html = (text: string, changes: { original: string; replacement: string }[], side: "original" | "revised") =>
  renderToStaticMarkup(<HighlightedText text={text} changes={changes} side={side} />);

describe("HighlightedText", () => {
  it("marks the changed phrase on each side", () => {
    const changes = [{ original: "30 days", replacement: "60 days" }];
    expect(html("Pay within 30 days.", changes, "original")).toBe(
      '<pre class="diff-text">Pay within <mark class="mark--del">30 days</mark>.</pre>'
    );
    expect(html("Pay within 60 days.", changes, "revised")).toContain('<mark class="mark--ins">60 days</mark>');
  });

  it("never turns clause text into markup", () => {
    const out = html('<img src=x onerror="alert(1)"> fee', [{ original: "fee", replacement: "" }], "original");
    expect(out).not.toContain("<img");
    expect(out).toContain("&lt;img");
  });

  it("handles $ patterns, empty phrases and overlaps", () => {
    const changes = [
      { original: "$&", replacement: "" },
      { original: "", replacement: "" },
      { original: "& b", replacement: "" },
    ];
    expect(html("a $& b", changes, "original")).toBe('<pre class="diff-text">a <mark class="mark--del">$&amp;</mark> b</pre>');
  });
});
