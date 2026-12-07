import assert from "node:assert/strict";
import test from "node:test";
import { en, type TranslationKey } from "./en.ts";
import { zh } from "./zh.ts";
import { translate } from "./translate.ts";

test("both dictionaries contain the same nonempty keys and interpolation parameters", () => {
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const key of Object.keys(en) as TranslationKey[]) {
    assert.ok(en[key].trim() && zh[key].trim(), key);
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), key);
  }
  assert.equal(translate("zh-CN", "handoverRequest", { name: "$&", channel: "A", count: 8 }),
    "$& 邀请你接任频道 A 的房主（最多 8 人）。");
});
