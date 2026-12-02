// Split a document into overlapping chunks of roughly `size` characters,
// breaking on paragraph and sentence boundaries where possible.

export function chunkText(text, { size = 900, overlap = 150 } = {}) {
  const clean = String(text || '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim();
  if (!clean) return [];
  const paragraphs = clean.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);

  // Break very long paragraphs into sentences.
  const pieces = [];
  for (const p of paragraphs) {
    if (p.length <= size) pieces.push(p);
    else pieces.push(...(p.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [p]).map((s) => s.trim()).filter(Boolean));
  }

  const chunks = [];
  let current = '';
  for (const piece of pieces) {
    if (current && current.length + piece.length + 1 > size) {
      chunks.push(current.trim());
      // carry a little context into the next chunk
      current = overlap > 0 ? current.slice(-overlap).replace(/^\S*\s/, '') + ' ' : '';
    }
    // A single sentence longer than `size` is hard-split.
    if (piece.length > size) {
      for (let i = 0; i < piece.length; i += size - overlap) chunks.push(piece.slice(i, i + size));
      current = '';
      continue;
    }
    current += (current ? '\n' : '') + piece;
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}
