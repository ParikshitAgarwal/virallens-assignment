import type { Block } from "./parse-pdf";

/**
 * Turns parsed blocks into searchable chunks.
 *
 *   Text   ~500 tokens, split at sentence boundaries, ~80 tokens of overlap with the previous
 *          chunk so a fact on the boundary is whole in at least one chunk.
 *          A new heading always starts a new chunk, so a chunk never mixes two sections.
 *   Tables kept whole up to 2,000 tokens; bigger ones split by rows, the header row repeated
 *          in every piece (a cell is useless without its column name). A table cut by a page
 *          break is joined back into one.
 *
 * Every chunk records its first and last page, for citations.
 */

export const TEXT_TARGET_TOKENS = 500;
export const TEXT_OVERLAP_TOKENS = 80;
export const TABLE_MAX_TOKENS = 2000;

export interface ChunkInput {
  chunkIndex: number;
  kind: "text" | "table";
  /** Heading path, e.g. "Leave Policy › Resignation". */
  heading: string | null;
  /** Shown as the citation. Tables are markdown. */
  content: string;
  pageStart: number;
  pageEnd: number;
  tokenCount: number;
  /** What gets embedded: title and heading add context the chunk text alone may lack. */
  embedText: string;
}

export type TokenCounter = (text: string) => number;

interface Unit {
  text: string;
  page: number;
  tokens: number;
  /** Starts a paragraph (joined with a blank line instead of a space). */
  paragraphStart: boolean;
}

interface TableRow {
  cells: string[];
  page: number;
}

export function chunkBlocks(blocks: Block[], title: string, countTokens: TokenCounter): ChunkInput[] {
  const chunks: Omit<ChunkInput, "chunkIndex" | "embedText">[] = [];
  const headings: { level: 1 | 2; text: string }[] = [];
  const headingPath = () => (headings.length ? headings.map((h) => h.text).join(" › ") : null);

  // ----- text -----
  let units: Unit[] = [];
  let newUnits = 0; // units added since the last chunk (the rest is overlap)

  const emitText = () => {
    if (newUnits === 0 || units.length === 0) return;
    const content = units
      .map((u, i) => (i === 0 ? u.text : (u.paragraphStart ? "\n\n" : " ") + u.text))
      .join("");
    chunks.push({
      kind: "text",
      heading: headingPath(),
      content,
      pageStart: Math.min(...units.map((u) => u.page)),
      pageEnd: Math.max(...units.map((u) => u.page)),
      tokenCount: countTokens(content),
    });
    newUnits = 0;
  };

  const closeSection = () => {
    emitText();
    units = [];
  };

  const addUnit = (unit: Unit) => {
    const bufferTokens = units.reduce((n, u) => n + u.tokens, 0);
    if (newUnits > 0 && bufferTokens + unit.tokens > TEXT_TARGET_TOKENS) {
      emitText();
      units = overlapTail(units);
    }
    units.push(unit);
    newUnits++;
  };

  // ----- tables -----
  let table: { rows: TableRow[]; columns: number } | null = null;

  const emitTable = () => {
    if (!table) return;
    for (const piece of splitTable(table.rows, countTokens)) {
      chunks.push({
        kind: "table",
        heading: headingPath(),
        content: piece.content,
        pageStart: piece.pageStart,
        pageEnd: piece.pageEnd,
        tokenCount: countTokens(piece.content),
      });
    }
    table = null;
  };

  for (const block of blocks) {
    if (block.type === "table") {
      const columns = block.rows[0]?.length ?? 0;
      const lastRow = table?.rows.at(-1);
      // Continues the previous table: next page, same columns, nothing in between.
      if (table && lastRow && table.columns === columns && block.page === lastRow.page + 1) {
        const header = table.rows[0]!.cells;
        const rows = block.rows.filter((r, i) => !(i === 0 && sameRow(r, header)));
        table.rows.push(...rows.map((cells) => ({ cells, page: block.page })));
        continue;
      }
      emitTable();
      closeSection();
      table = { rows: block.rows.map((cells) => ({ cells, page: block.page })), columns };
      continue;
    }

    emitTable();

    if (block.type === "heading") {
      closeSection();
      if (block.level === 1) headings.length = 0;
      else while (headings.length && headings.at(-1)!.level >= block.level) headings.pop();
      headings.push({ level: block.level, text: block.text });
      continue;
    }

    splitParagraph(block.text, TEXT_TARGET_TOKENS, countTokens).forEach((text, i) =>
      addUnit({ text, page: block.page, tokens: countTokens(text), paragraphStart: i === 0 }),
    );
  }
  emitTable();
  closeSection();

  return chunks.map((c, chunkIndex) => ({
    ...c,
    chunkIndex,
    embedText: [title, c.heading, c.content].filter(Boolean).join("\n\n"),
  }));
}

/** The last few sentences of a chunk, carried into the next one. */
function overlapTail(units: Unit[]): Unit[] {
  const tail: Unit[] = [];
  let tokens = 0;
  for (let i = units.length - 1; i > 0; i--) {
    const unit = units[i]!;
    if (tokens + unit.tokens > TEXT_OVERLAP_TOKENS) break;
    tail.unshift(unit);
    tokens += unit.tokens;
  }
  if (tail[0]) tail[0] = { ...tail[0], paragraphStart: true };
  return tail;
}

/** Sentences; a sentence longer than the limit is cut into word windows. */
function splitParagraph(text: string, maxTokens: number, countTokens: TokenCounter): string[] {
  const sentences = text.split(/(?<=[.!?])\s+(?=[\p{Lu}\d"“(])/u).filter((s) => s.trim() !== "");
  return sentences.flatMap((sentence) => {
    if (countTokens(sentence) <= maxTokens) return [sentence];
    const words = sentence.split(/\s+/);
    const pieces: string[] = [];
    let current: string[] = [];
    for (const word of words) {
      if (current.length && countTokens([...current, word].join(" ")) > maxTokens) {
        pieces.push(current.join(" "));
        current = [];
      }
      current.push(word);
    }
    if (current.length) pieces.push(current.join(" "));
    return pieces;
  });
}

function sameRow(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((cell, i) => cell === b[i]);
}

function markdownRow(cells: string[]): string {
  return `| ${cells.map((c) => c.replace(/\|/g, "\\|") || " ").join(" | ")} |`;
}

/** One piece if it fits, otherwise row groups that each repeat the header. */
function splitTable(rows: TableRow[], countTokens: TokenCounter) {
  const [header, ...body] = rows;
  const headerLines = [markdownRow(header!.cells), markdownRow(header!.cells.map(() => "---"))].join("\n");
  const headerTokens = countTokens(headerLines);

  const pieces: { content: string; pageStart: number; pageEnd: number }[] = [];
  let group: TableRow[] = [];
  let groupTokens = headerTokens;

  const flush = () => {
    const pageRows = group.length ? group : [header!];
    pieces.push({
      content: [headerLines, ...group.map((r) => markdownRow(r.cells))].join("\n"),
      // The first piece also covers the header's page.
      pageStart: Math.min(...pageRows.map((r) => r.page), pieces.length === 0 ? header!.page : Infinity),
      pageEnd: Math.max(...pageRows.map((r) => r.page)),
    });
    group = [];
    groupTokens = headerTokens;
  };

  for (const row of body) {
    const rowTokens = countTokens(markdownRow(row.cells)) + 1;
    if (group.length && groupTokens + rowTokens > TABLE_MAX_TOKENS) flush();
    group.push(row);
    groupTokens += rowTokens;
  }
  if (group.length || pieces.length === 0) flush();
  return pieces;
}
