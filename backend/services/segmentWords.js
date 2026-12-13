// Some Node/ICU versions retain a copy of the input on each segment record.
// Limit the input window and keep only the output strings.
const WINDOW = 2048;
const LOOKAHEAD = 128;

export function segmentWords(text, lang) {
  const words = [];
  try {
    const segmenter = new Intl.Segmenter(lang, { granularity: "word" });
    let start = 0;
    while (start < text.length) {
      let end = Math.min(start + WINDOW, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      const chunk = text.slice(start, end);
      let consumed = 0;
      for (const {segment} of segmenter.segment(chunk)) {
        // Resume at a word boundary, leaving context for dictionary matching.
        if (end < text.length && consumed >= chunk.length - LOOKAHEAD) break;
        if (end < text.length && consumed + segment.length === chunk.length) {
          if (consumed) break;
          // A single long token (e.g. a URL component) spans the window.
          const whole = segmenter.segment(text).containing(start);
          const token = text.slice(start, whole.index + whole.segment.length);
          if (token.trim()) words.push(token);
          consumed = token.length;
          break;
        }
        if (segment.trim()) words.push(segment);
        consumed += segment.length;
      }
      if (!consumed) throw new Error("Segmenter made no progress");
      start += consumed;
    }
    return words;
  } catch (error) {
    console.error("Intl.Segmenter failed:", lang, error);
    return Array.from(text).filter(char => char.trim());
  }
}
