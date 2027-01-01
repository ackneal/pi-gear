import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeDisplayText, visibleWidth, wrapDisplayText } from "./display.ts";

test("sanitized plan text stays on one terminal line", () => {
  const value = "確認\n\t\x1b[31m長文字顯示正常\x1b[0m";
  assert.equal(sanitizeDisplayText(value), "確認 長文字顯示正常");
});

test("display wrapping preserves indentation while splitting unbroken CJK text", () => {
  const lines = wrapDisplayText("確認長文字顯示正常並且在非常窄的終端視窗中仍然保持清楚可讀", "    ● ", "      ", 20);
  assert.ok(lines.length > 1);
  assert.ok(lines.every((line) => visibleWidth(line) <= 20));
  assert.match(lines[0] ?? "", /^    ● /);
  assert.match(lines[1] ?? "", /^      /);
});
