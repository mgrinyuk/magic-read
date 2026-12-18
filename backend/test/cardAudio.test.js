import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs/promises";

const source = await fs.readFile(new URL("../../frontend/app.js", import.meta.url), "utf8");
function section(start, end) {
  const pos = source.indexOf(start);
  const last = source.indexOf(end, pos);
  assert.ok(pos >= 0 && last > pos);
  return source.slice(pos, last);
}

test("Both plays the term then the definition and cancels outdated audio", async () => {
  const clips = [];
  const cards = [
    {word: "会议", pinyin: "huì yì", translation: "meeting; conference"},
    {word: "политолог", translation: "政治学家 (zhèngzhìxuéjiā)"},
    {word: "gift", translation: "подарок"}
  ];
  const audio = {play() { clips.push(this.src); }, pause() {}};
  const ctx = vm.createContext({
    window: {}, flashcardDecks: [{cards}], localStorage: {getItem: () => null}, cleanTranslation: x => x,
    document: {getElementById: () => ({classList: {contains: () => true}})},
    getCurrentCards: () => cards, currentFlashcardIndex: 0, flashcardSpeakingMode: null,
    renderFlashcards() {}, unlockAudioForMobile() {}, clearWordHighlights() {},
    getTtsRate: () => 1, ttsAudioEl: audio, currentAudio: null, flashcardFlipped: false,
    fetchTtsUrl: async (text, lang) => lang + "/" + text
  });
  vm.runInContext("let sidePlaybackSequence = 0;" +
    section("async function playGoogleTTS(", "function playBrowserTTS(") +
    section("function stopAllTTS()", "function stopRecognition()") +
    section("const sideNames =", "async function renderFlashcards()") +
    section("function speakCurrentFlashcard()", "async function deleteCurrentFlashcard()"), ctx);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  ctx.speakCurrentFlashcard();
  await tick();
  assert.deepEqual(clips, ["zh/会议"]);
  audio.onended();
  await tick();
  assert.equal(clips[1], "en/meeting; conference");
  ctx.goToNextFlashcard();
  await tick();
  assert.equal(clips[2], "ru/политолог");
  audio.onended();
  await tick();
  assert.equal(clips[3], "zh/政治学家");
  ctx.goToPrevFlashcard();
  await tick();
  const oldEnd = audio.onended;
  ctx.goToNextFlashcard();
  oldEnd();
  await tick();
  assert.deepEqual(clips.slice(4), ["zh/会议", "ru/политолог"]);
  ctx.goToNextFlashcard();
  await tick();
  assert.equal(clips.at(-1), "ru/подарок");
  let finish;
  ctx.fetchTtsUrl = () => new Promise(resolve => { finish = resolve; });
  ctx.goToNextFlashcard();
  await tick();
  ctx.stopAllTTS();
  finish("stale");
  await tick();
  assert.equal(clips.length, 7);
});

test("Short terms use script and same-side deck evidence without a browser detector", async () => {
  const saved = new Map();
  const cards = [{word:"种", translation:"zhǒng — виды, сорта"}, {word:"水"}];
  const japanese = [{word:"山"}, {word:"ありがとう"}, {word:"食べる"}];
  const ctx = vm.createContext({
    flashcardDecks: [{cards}, {cards:japanese}], window:{}, localStorage:saved,
    cleanTranslation:x=>x
  });
  saved.getItem = key => saved.get(key);
  vm.runInContext(section("const sideNames =", "async function renderFlashcards()"), ctx);
  assert.equal(await ctx.sideLanguage(cards[0], "term"), "zh");
  assert.equal(await ctx.sideLanguage(cards[0], "definition"), "ru");
  assert.equal(ctx.cardSpeechText(cards[0], "definition"), "виды, сорта");
  assert.equal(await ctx.sideLanguage(cards[1], "term"), "zh");
  assert.equal(await ctx.sideLanguage(japanese[0], "term"), "ja");
  saved.set(ctx.sideKey(cards[1], "term"), "ja");
  assert.equal(await ctx.sideLanguage(cards[1], "term"), "ja");
});
