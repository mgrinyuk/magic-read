import test from "node:test";
import assert from "node:assert/strict";
import { segmentWords } from "../services/segmentWords.js";

for (const [lang, sentence] of [["zh", "今天我们学习汉语。政治学家参加会议！"], ["ja", "日本語の文章を読みます。東京都に行きました。"]]) {
  test(lang + " preserves word boundaries and Unicode", () => {
    const reference = new Intl.Segmenter(lang, {granularity:"word"});
    for (const text of ["", "  \n ", sentence.repeat(285), " ".repeat(2047) + "👩‍🏫" + sentence, "abc".repeat(2200) + " 42.55", sentence.repeat(150) + " hello-world"]) {
      const expected = Array.from(reference.segment(text), item => item.segment).filter(s => s.trim());
      assert.deepEqual(segmentWords(text, lang), expected);
    }
  });
  test(lang + " long text preserves all content", () => {
    const text = sentence.repeat(5000);
    assert.equal(segmentWords(text, lang).join(""), text);
  });
}
