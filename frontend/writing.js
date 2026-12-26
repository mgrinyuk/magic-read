const labels = {
  en: ["Write","Watch","Trace","Write","Next","Listen","Previous","Restart","Unavailable","Try again"],
  ru: ["Письмо","Показ","Обводка","По памяти","Далее","Слушать","Назад","Заново","Недоступно","Попробуй ещё"],
  zh: ["写字","演示","描红","默写","下一个","朗读","上一个","重来","暂无数据","再试一次"],
  tr: ["Yaz","İzle","Üzerinden geç","Yaz","İleri","Dinle","Geri","Yenile","Veri yok","Tekrar dene"],
  de: ["Schreiben","Ansehen","Nachziehen","Schreiben","Weiter","Hören","Zurück","Neustart","Nicht verfügbar","Nochmal"],
  es: ["Escribir","Ver","Repasar","Escribir","Siguiente","Escuchar","Atrás","Reiniciar","No disponible","Inténtalo de nuevo"],
  fr: ["Écrire","Voir","Tracer","Écrire","Suivant","Écouter","Retour","Recommencer","Indisponible","Réessaie"],
  ja: ["書く","見る","なぞる","書く","次へ","聞く","前へ","やり直す","データなし","もう一度"]
};
export const writingLabels = () => labels[localStorage.getItem("magicread_ui_lang")] || labels.en;
const el = id => document.getElementById("hw" + id);
let writer, data, block, blockId, revision = 0, mode = 1, position = 0, lastCard;

export function hanSide(card, api) {
  for (const side of ["term", "definition"]) {
    const text = api.sideText(card, side);
    if (/\p{Script=Han}/u.test(text) && !/[ぁ-ヿ]/u.test(text)
        && localStorage.getItem(api.sideKey(card, side)) !== "ja") return side;
  }
}

async function draw(char, t) {
  const ticket = ++revision;
  writer?.cancelQuiz();
  const canvas = el("Canvas");
  canvas.style.visibility = "hidden";
  el("Status").textContent = "…";
  try {
    const id = Math.floor(char.codePointAt(0) / 128);
    if (id !== blockId) {
      const response = await fetch(new URL('./hanzi/data/' + id + '.json', import.meta.url));
      if (!response.ok) throw Error("Missing stroke data");
      const json = await response.json();
      if (ticket !== revision) return;
      block = json;
      blockId = id;
    }
    const {default: HanziWriter} = await import("./hanzi/index.esm.js");
    if (ticket !== revision) return;
    data = block[char];
    if (!data) throw Error("Unsupported character");
    // Reuse the SVG target and its document-level touch listeners.
    writer ??= new HanziWriter(canvas, {
      width:400, height:400, padding:24, charDataLoader: () => data,
      showCharacter:false, showOutline:false, strokeColor:"#1C1233",
      outlineColor:"#D7D7DF", drawingColor:"#087F96", highlightColor:"#089CB0",
      showHintAfterMisses:2, highlightOnComplete:true
    });
    await writer.setCharacter(char);
    if (ticket !== revision) return;
    canvas.style.visibility = "visible";
    const status = message => { if (ticket === revision) el("Status").textContent = message; };
    status("");
    if (mode === 0) {
      await writer.animateCharacter();
      status("✓");
    } else {
      if (mode === 1) writer.showOutline({duration:0});
      else writer.hideOutline({duration:0});
      writer.quiz({
        onMistake: () => status(t[9]),
        onCorrectStroke: e => status((e.strokeNum + 1) + " / " + data.strokes.length),
        onComplete: () => status("✓")
      });
    }
  } catch (error) {
    if (ticket === revision) {
      el("Status").textContent = t[8];
      console.warn("Writing practice", error);
    }
  }
}

function choice(text, selected, action) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = text;
  b.setAttribute("aria-pressed", String(selected));
  b.onclick = action;
  return b;
}

export function writingPanel(cards, active, index, api, sharedTab = null) {
  const tab = sharedTab || document.querySelector('[data-fc-mode="write"]');
  const panel = document.getElementById("fcWritePanel");
  if (!sharedTab && panel.closest("dialog.pro-deck")) return active === "write";
  const t = writingLabels();
  tab.textContent = t[0];
  tab.hidden = !cards.some(card => hanSide(card, api));
  if (active !== "write" || tab.hidden) {
    if (!panel.hidden) {
      revision++;
      writer?.cancelQuiz();
      api.stop();
      panel.hidden = true;
    }
    return false;
  }
  panel.hidden = false;
  const list = cards.map((card,i) => ({card,i,side:hanSide(card,api)})).filter(x => x.side);
  let cursor = Math.max(0,list.findIndex(x => x.i >= index));
  function render() {
    const {card,i,side} = list[cursor];
    api.select(i);
    const word = api.spokenSideText(api.sideText(card,side),"zh");
    const chars = word.match(/\p{Script=Han}/gu);
    if (lastCard !== card || position >= chars.length) position = 0;
    lastCard = card;
    el("Count").textContent = (cursor+1) + " / " + list.length;
    el("Word").textContent = mode === 2 ? "?" : word;
    el("Pinyin").textContent = card.pinyin || "";
    el("Meaning").textContent = api.cardSpeechText(card,side === "term" ? "definition" : "term");
    el("Audio").ariaLabel = t[5];
    el("Audio").onclick = () => api.speak(chars.join(""), card, side);
    el("Chars").replaceChildren(...chars.map((c,j) => choice(mode === 2 ? j+1 : c,j === position,() => {
      position = j; render();
    })));
    el("Modes").replaceChildren(...t.slice(1,4).map((name,j) => choice(name,j === mode,() => {
      mode = j; render();
    })));
    el("Reset").ariaLabel = t[7];
    el("Reset").onclick = () => draw(chars[position],t);
    el("Prev").ariaLabel = t[6];
    el("Prev").onclick = () => {
      if (position) position--;
      else {
        cursor = (cursor + list.length - 1) % list.length;
        const prev = list[cursor];
        lastCard = prev.card;
        position = api.sideText(prev.card,prev.side).match(/\p{Script=Han}/gu).length - 1;
      }
      render();
    };
    el("Next").textContent = t[4] + " →";
    el("Next").onclick = () => {
      if (++position === chars.length) { position = 0; cursor = (cursor+1)%list.length; }
      render();
    };
    draw(chars[position],t);
  }
  api.stop();
  render();
  return true;
}
