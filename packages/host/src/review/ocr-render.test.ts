import { expect, test } from "bun:test";
import { appendUnposted, renderReview } from "./ocr-render.ts";

const report = {
  comments: [
    { path: "src/a.ts", start_line: 3, end_line: 5, content: "Null check is missing." },
    { path: "", content: "No line for this one." },
  ],
};

test("inline findings carry this run and the summary names it", async () => {
  const rendered = renderReview("42", 1, report);
  expect(rendered.comments).toHaveLength(1);
  expect(rendered.comments[0]).toMatchObject({ path: "src/a.ts", line: 5, start_line: 3 });
  expect(rendered.comments[0]?.body.startsWith("<!-- ocr-42-1-")).toBe(true);
  expect(rendered.summary.startsWith("<!-- ocr-summary -->\n<!-- ocr-summary-run:42-1 -->")).toBe(true);
  expect(rendered.summary).toContain("### 📄 `unknown`");
  expect(rendered.summary).not.toContain("<!-- ocr-42-1-");

  const clean = renderReview("99", 1, { comments: [] });
  expect(clean.comments).toEqual([]);
  expect(clean.summary).toBe("<!-- ocr-summary -->\n✅ **OpenCodeReview**: No comments generated. Looks good to me.");
});

test("a line GitHub rejects moves into the summary of the same run", async () => {
  const rendered = renderReview("7", 1, {
    comments: [{ path: "src/a.ts", end_line: 4, content: "Rename this." }],
  });
  const summary = appendUnposted(rendered.summary, rendered.comments);
  expect(summary).toContain("Rename this.");
  expect(summary).toContain("GitHub could not post this as an inline comment.");
});
