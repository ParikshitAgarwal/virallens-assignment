import { extractTextItems, getDocumentProxy, type StructuredTextItem } from "unpdf";

/**
 * Reads a PDF into ordered blocks (headings, paragraphs, tables), each with its page number.
 *
 * A PDF has no paragraphs or tables, only text pieces drawn at positions. We rebuild them:
 *   pieces at the same height        → a line
 *   big gaps inside a line           → separate cells
 *   3+ lines whose cells line up     → a table
 *   larger-font short lines          → headings
 *   everything else                  → paragraphs
 * No LLM is involved: the document never leaves our server.
 */

export const MAX_PAGES = 300;

export type Block =
  | { type: "heading"; page: number; level: 1 | 2; text: string }
  | { type: "paragraph"; page: number; text: string }
  | { type: "table"; page: number; rows: string[][] };

export interface ParsedPdf {
  pageCount: number;
  blocks: Block[];
  /** Pages with no text layer (e.g. a scanned page inside a normal PDF). Their content is missing. */
  pagesWithoutText: number[];
}

/** A problem with the file itself: retrying won't help. The message is shown to the user. */
export class PdfParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PdfParseError";
  }
}

interface Segment {
  x: number;
  xEnd: number;
  text: string;
}

interface Line {
  page: number;
  y: number;
  fontSize: number;
  segments: Segment[];
  text: string;
}

export async function parsePdf(data: Uint8Array): Promise<ParsedPdf> {
  let pdf;
  try {
    // pdf.js may take over the buffer it is given, so it gets a copy.
    pdf = await getDocumentProxy(new Uint8Array(data), { verbosity: 0 });
  } catch (err) {
    if (err instanceof Error && err.name === "PasswordException") {
      throw new PdfParseError("This PDF is password-protected. Remove the password and upload it again.");
    }
    throw new PdfParseError("This file could not be read as a PDF. It may be damaged.");
  }

  try {
    const pageCount = pdf.numPages;
    if (pageCount > MAX_PAGES) {
      throw new PdfParseError(`This PDF has ${pageCount} pages. The limit is ${MAX_PAGES}.`);
    }

    const { items } = await extractTextItems(pdf);
    const pages = items.map((pageItems, i) => groupIntoLines(pageItems, i + 1));

    const pagesWithoutText = pages.flatMap((lines, i) => (lines.length === 0 ? [i + 1] : []));
    const textChars = pages.flat().reduce((n, l) => n + l.text.length, 0);
    if (textChars < 50 || pageCount - pagesWithoutText.length < Math.ceil(pageCount * 0.1)) {
      throw new PdfParseError(
        "This PDF has no readable text. It looks like a scanned document, and scanned PDFs aren't supported yet.",
      );
    }

    removeRepeatedHeadersAndFooters(pages);
    const bodySize = bodyFontSize(pages.flat());
    const blocks = pages.flatMap((lines) => linesToBlocks(lines, bodySize));

    return { pageCount, blocks, pagesWithoutText };
  } finally {
    await pdf.loadingTask.destroy();
  }
}

// ---------- Lines and cells ----------

function groupIntoLines(items: StructuredTextItem[], page: number): Line[] {
  const pieces = items
    .filter((it) => it.str.trim() !== "")
    // Top of the page first (PDF y grows upwards), then left to right.
    .sort((a, b) => b.y - a.y || a.x - b.x);

  const groups: StructuredTextItem[][] = [];
  for (const piece of pieces) {
    const current = groups.at(-1);
    const anchor = current?.[0];
    const tolerance = Math.max(1, 0.4 * Math.min(piece.fontSize, anchor?.fontSize ?? piece.fontSize));
    if (current && anchor && Math.abs(anchor.y - piece.y) <= tolerance) current.push(piece);
    else groups.push([piece]);
  }

  return groups.map((group) => {
    group.sort((a, b) => a.x - b.x);
    const fontSize = Math.max(...group.map((p) => p.fontSize));
    const segments: Segment[] = [];
    for (const piece of group) {
      const text = piece.str;
      const last = segments.at(-1);
      const gap = last ? piece.x - last.xEnd : Infinity;
      if (last && gap <= fontSize) {
        // Same cell. Add a space when the pieces are apart and neither carries one already.
        const needsSpace = gap > 0.15 * fontSize && !/\s$/.test(last.text) && !/^\s/.test(text);
        last.text += (needsSpace ? " " : "") + text;
        last.xEnd = Math.max(last.xEnd, piece.x + piece.width);
      } else {
        segments.push({ x: piece.x, xEnd: piece.x + piece.width, text });
      }
    }
    for (const s of segments) s.text = s.text.replace(/\s+/g, " ").trim();
    const anchor = group[0]!;
    return {
      page,
      y: anchor.y,
      fontSize,
      segments,
      text: segments.map((s) => s.text).join(" "),
    };
  });
}

/** The most common font size, weighted by characters: the size of normal body text. */
function bodyFontSize(lines: Line[]): number {
  const weight = new Map<number, number>();
  for (const l of lines) {
    const size = Math.round(l.fontSize * 2) / 2;
    weight.set(size, (weight.get(size) ?? 0) + l.text.length);
  }
  let best = 0;
  let bestWeight = -1;
  for (const [size, w] of weight) {
    if (w > bestWeight) [best, bestWeight] = [size, w];
  }
  return best || 10;
}

/**
 * Running headers, footers and page numbers repeat on most pages and would pollute every chunk.
 * A line at the top or bottom of a page is dropped when the same text (ignoring numbers) appears
 * there on at least half of the pages, or when it is just a page number.
 */
function removeRepeatedHeadersAndFooters(pages: Line[][]): void {
  const normalize = (t: string) => t.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
  const edges = (lines: Line[]) => [...new Set([...lines.slice(0, 2), ...lines.slice(-2)])];
  const pageNumber = /^(page\s*)?\d+(\s*(of|\/)\s*\d+)?$/i;

  const pagesWith = new Map<string, number>();
  for (const lines of pages) {
    for (const key of new Set(edges(lines).map((l) => normalize(l.text)))) {
      pagesWith.set(key, (pagesWith.get(key) ?? 0) + 1);
    }
  }
  const pagesWithText = pages.filter((p) => p.length > 0).length;
  const threshold = Math.max(3, Math.ceil(pagesWithText * 0.5));

  pages.forEach((lines, i) => {
    const drop = new Set(
      edges(lines).filter(
        (l) => pageNumber.test(l.text.trim()) || (pagesWith.get(normalize(l.text)) ?? 0) >= threshold,
      ),
    );
    pages[i] = lines.filter((l) => !drop.has(l));
  });
}

// ---------- Blocks ----------

function linesToBlocks(lines: Line[], bodySize: number): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    // A run of consecutive multi-cell lines, close together vertically, may be a table.
    let j = i;
    while (
      j < lines.length &&
      lines[j]!.segments.length >= 2 &&
      (j === i || lines[j - 1]!.y - lines[j]!.y <= 3 * lines[j - 1]!.fontSize)
    ) {
      j++;
    }
    const rows = j > i ? detectTable(lines.slice(i, j)) : null;
    if (rows) {
      blocks.push({ type: "table", page: lines[i]!.page, rows });
      i = j;
    } else {
      appendTextLine(blocks, lines[i]!, lines[i - 1], bodySize);
      i++;
    }
  }
  return blocks;
}

/** Returns the table's rows, or null when the lines don't look like a table. */
function detectTable(run: Line[]): string[][] | null {
  // Columns come from the lines with the most common cell count, so that a header cell
  // spanning two columns doesn't merge them.
  const counts = new Map<number, number>();
  for (const l of run) counts.set(l.segments.length, (counts.get(l.segments.length) ?? 0) + 1);
  const [modeCount] = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]!;

  const intervals = run
    .filter((l) => l.segments.length === modeCount)
    .flatMap((l) => l.segments.map((s) => [s.x, s.xEnd] as [number, number]))
    .sort((a, b) => a[0] - b[0]);
  const columns: [number, number][] = [];
  for (const [start, end] of intervals) {
    const last = columns.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else columns.push([start, end]);
  }

  if (columns.length < 2 || columns.length > 20) return null;
  if (run.length < 3 && !(run.length === 2 && columns.length >= 3)) return null;

  const rows = run.map((line) => {
    const cells: string[] = Array.from({ length: columns.length }, () => "");
    for (const seg of line.segments) {
      const col = bestColumn(seg, columns);
      cells[col] = cells[col] ? `${cells[col]} ${seg.text}` : seg.text;
    }
    return cells;
  });

  const filled = rows.flat().filter((c) => c !== "");
  const fillRatio = filled.length / (rows.length * columns.length);
  const avgCellLength = filled.reduce((n, c) => n + c.length, 0) / filled.length;
  // Two columns of long text is a two-column page layout, not a table.
  const looksLikeProse = columns.length === 2 ? avgCellLength > 30 : avgCellLength > 60;
  if (fillRatio < 0.5 || looksLikeProse) return null;

  return rows;
}

function bestColumn(seg: Segment, columns: [number, number][]): number {
  let best = 0;
  let bestScore = -Infinity;
  columns.forEach(([start, end], i) => {
    const overlap = Math.min(seg.xEnd, end) - Math.max(seg.x, start);
    // Overlap wins; with none, the nearest column (negative distance).
    const score = overlap > 0 ? overlap : -Math.abs((seg.x + seg.xEnd) / 2 - (start + end) / 2);
    if (score > bestScore) [best, bestScore] = [i, score];
  });
  return best;
}

function headingLevel(line: Line, bodySize: number): 1 | 2 | null {
  const text = line.text;
  if (text.length > 150 || /[.,;]$/.test(text)) return null;
  if (line.fontSize >= bodySize * 1.5) return 1;
  if (line.fontSize >= bodySize * 1.15) return 2;
  // A short ALL-CAPS line at body size, like "TERMS AND CONDITIONS".
  const letters = text.replace(/[^\p{L}]/gu, "");
  if (
    line.segments.length === 1 &&
    letters.length >= 4 &&
    text.length <= 80 &&
    letters === letters.toUpperCase() &&
    letters !== letters.toLowerCase()
  ) {
    return 2;
  }
  return null;
}

function appendTextLine(blocks: Block[], line: Line, prev: Line | undefined, bodySize: number): void {
  const last = blocks.at(-1);
  const gap = prev ? prev.y - line.y : Infinity;
  const level = headingLevel(line, bodySize);

  if (level) {
    // A heading wrapped over two lines stays one heading.
    if (last?.type === "heading" && last.level === level && prev && gap <= 1.6 * prev.fontSize) {
      last.text += ` ${line.text}`;
    } else {
      blocks.push({ type: "heading", page: line.page, level, text: line.text });
    }
    return;
  }

  const sameParagraph =
    last?.type === "paragraph" &&
    prev !== undefined &&
    gap <= 1.6 * prev.fontSize &&
    Math.abs(prev.fontSize - line.fontSize) < 1;
  if (sameParagraph) {
    // Rejoin a word split across lines ("docu-" + "ment"), only between lowercase letters.
    last.text =
      /\p{Ll}-$/u.test(last.text) && /^\p{Ll}/u.test(line.text)
        ? last.text.slice(0, -1) + line.text
        : `${last.text} ${line.text}`;
  } else {
    blocks.push({ type: "paragraph", page: line.page, text: line.text });
  }
}
