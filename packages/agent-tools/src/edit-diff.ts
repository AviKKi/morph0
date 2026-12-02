// edit_file's matching: Pi's `edits[]` replacement, ported from pi's coding agent (MIT,
// earendil-works/pi@8a2fe6a, packages/coding-agent/src/core/tools/edit-diff.ts and edit.ts). Only the
// pure string code is here: BOM and line endings set aside, an exact match first, then Pi's fuzzy
// normalisation (NFKC, trailing whitespace, smart quotes, dashes, special spaces), uniqueness and
// overlap checks, and Pi's error texts, which tell the model what to do next. No diff library: the
// details the UI gets are the changed line range, not a patch.

export type Edit = { oldText: string; newText: string };

/** Replacement of `matchLength` characters at `matchIndex` with `newText`. */
type TextReplacement = { matchIndex: number; matchLength: number; newText: string };
type MatchedEdit = TextReplacement & { editIndex: number };
type LineSpan = { start: number; end: number };

/** The file after the edits, and the first changed line (1-based) of the new file. */
export type EditOutcome = { content: string; firstChangedLine: number };

/**
 * Applies `edits` to a file's `content` as Pi's edit tool does: every oldText matched against the
 * original, unique and not overlapping. Untouched lines keep their bytes (BOM, CRLF). Throws Pi's errors.
 */
export function applyEdits(content: string, edits: readonly Edit[], path: string): EditOutcome {
  const bom = content.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = bom ? content.slice(1) : content;
  const normalized = normalizeToLF(text);
  const { newContent, replacements } = applyEditsToNormalizedContent(normalized, edits, path);
  const final = bom + (text === normalized ? newContent : applyReplacementsToOriginal(text, replacements));
  const first = replacements.length > 0 ? normalized.slice(0, replacements[0].matchIndex).split("\n").length : 1;
  return { content: final, firstChangedLine: first };
}

/**
 * Pi's `prepareArguments` for edit: models send `edits` as a JSON string, as one object, or as top-level
 * `oldText`/`newText`. Each becomes the `edits[]` the schema wants, before Pi validates the arguments.
 */
export function prepareEditArguments(input: unknown): unknown {
  if (!input || typeof input !== "object") return input;
  const args = { ...(input as Record<string, unknown>) };
  if (typeof args.edits === "string") {
    try {
      const parsed = JSON.parse(args.edits);
      if (Array.isArray(parsed)) args.edits = parsed;
      else if (isSingleEdit(parsed)) args.edits = [parsed];
    } catch {
      // Left as it is: the schema check says what's wrong.
    }
  } else if (isSingleEdit(args.edits)) {
    args.edits = [args.edits];
  }
  if (typeof args.oldText !== "string" || typeof args.newText !== "string") return args;
  const edits = Array.isArray(args.edits) ? [...args.edits] : [];
  edits.push({ oldText: args.oldText, newText: args.newText });
  const { oldText: _o, newText: _n, ...rest } = args;
  return { ...rest, edits };
}

function isSingleEdit(value: unknown): value is Edit {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const edit = value as Record<string, unknown>;
  return typeof edit.oldText === "string" && typeof edit.newText === "string";
}

export function normalizeToLF(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** Pi's fuzzy normalisation: NFKC, trailing whitespace per line, smart quotes, dashes, special spaces. */
export function normalizeForFuzzyMatch(text: string): string {
  return text
    .normalize("NFKC")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

/**
 * Replacements matched in `normalizeToLF(original)` applied to `original` itself: text outside them
 * keeps its bytes and line endings; line breaks in new text take the ending of the line they start on.
 */
function applyReplacementsToOriginal(original: string, replacements: TextReplacement[]): string {
  let crlfBefore = 0;
  let nextCrlf = original.indexOf("\r\n");
  const toOriginal = (offset: number): number => {
    while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
      crlfBefore++;
      nextCrlf = original.indexOf("\r\n", nextCrlf + 2);
    }
    return offset + crlfBefore;
  };
  const parts: string[] = [];
  let endsWithCr = false;
  const push = (part: string) => {
    if (part.length === 0) return;
    if (endsWithCr && part[0] === "\n") parts.push("\n");
    parts.push(part);
    endsWithCr = part[part.length - 1] === "\r";
  };
  let position = 0;
  for (const r of replacements) {
    const start = toOriginal(r.matchIndex);
    push(original.slice(position, start));
    const ending = lineEndingAt(original, start);
    push(ending === "\n" ? r.newText : r.newText.split("\n").join(ending));
    position = toOriginal(r.matchIndex + r.matchLength);
  }
  push(original.slice(position));
  return parts.join("");
}

function lineEndingAt(content: string, offset: number): "\r\n" | "\n" | "\r" {
  let lineFeed = content.indexOf("\n", offset);
  if (lineFeed === -1) lineFeed = content.lastIndexOf("\n", offset);
  if (lineFeed === -1) return content.includes("\r") ? "\r" : "\n";
  return content[lineFeed - 1] === "\r" ? "\r\n" : "\n";
}

function lineSpans(content: string): LineSpan[] {
  let offset = 0;
  return (content.match(/[^\n]*\n|[^\n]+/g) ?? []).map((line) => {
    const span = { start: offset, end: offset + line.length };
    offset = span.end;
    return span;
  });
}

function replacementLineRange(lines: LineSpan[], r: TextReplacement) {
  const start = r.matchIndex;
  const end = r.matchIndex + r.matchLength;
  const startLine = lines.findIndex((line) => start >= line.start && start < line.end);
  if (startLine === -1) throw new Error("Replacement range is outside the base content.");
  let endLine = startLine;
  while (endLine < lines.length && lines[endLine].end < end) endLine++;
  if (endLine >= lines.length) throw new Error("Replacement range is outside the base content.");
  return { startLine, endLine: endLine + 1 };
}

function applyReplacements(content: string, replacements: TextReplacement[], offset = 0): string {
  let result = content;
  for (let i = replacements.length - 1; i >= 0; i--) {
    const r = replacements[i];
    const at = r.matchIndex - offset;
    result = result.substring(0, at) + r.newText + result.substring(at + r.matchLength);
  }
  return result;
}

/**
 * Replacements matched in a normalised view, widened to the lines they touch: those lines are rewritten
 * from the normalised base, every other line keeps its original text.
 */
function widenReplacementsToLines(original: string, base: string, replacements: TextReplacement[]): TextReplacement[] {
  const originalLines = lineSpans(original);
  const baseLines = lineSpans(base);
  if (originalLines.length !== baseLines.length) throw new Error("Cannot preserve unchanged lines because the base content has a different line count.");
  const groups: { startLine: number; endLine: number; replacements: TextReplacement[] }[] = [];
  for (const r of [...replacements].sort((a, b) => a.matchIndex - b.matchIndex)) {
    const range = replacementLineRange(baseLines, r);
    const current = groups[groups.length - 1];
    if (current && range.startLine < current.endLine) {
      current.endLine = Math.max(current.endLine, range.endLine);
      current.replacements.push(r);
      continue;
    }
    groups.push({ ...range, replacements: [r] });
  }
  return groups.map((group) => {
    const from = baseLines[group.startLine].start;
    const to = baseLines[group.endLine - 1].end;
    const originalStart = originalLines[group.startLine].start;
    return {
      matchIndex: originalStart,
      matchLength: originalLines[group.endLine - 1].end - originalStart,
      newText: applyReplacements(base.slice(from, to), group.replacements, from),
    };
  });
}

/** oldText in content: exact first, then in fuzzy-normalised space (offsets there). */
function fuzzyFindText(content: string, oldText: string) {
  const exact = content.indexOf(oldText);
  if (exact !== -1) return { found: true, index: exact, matchLength: oldText.length, usedFuzzyMatch: false };
  const fuzzyContent = normalizeForFuzzyMatch(content);
  const fuzzyOld = normalizeForFuzzyMatch(oldText);
  const index = fuzzyContent.indexOf(fuzzyOld);
  if (index === -1) return { found: false, index: -1, matchLength: 0, usedFuzzyMatch: false };
  return { found: true, index, matchLength: fuzzyOld.length, usedFuzzyMatch: true };
}

function countOccurrences(content: string, oldText: string): number {
  return normalizeForFuzzyMatch(content).split(normalizeForFuzzyMatch(oldText)).length - 1;
}

function notFound(path: string, i: number, total: number): Error {
  return total === 1
    ? new Error(`Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`)
    : new Error(`Could not find edits[${i}] in ${path}. The oldText must match exactly including all whitespace and newlines.`);
}

function duplicate(path: string, i: number, total: number, occurrences: number): Error {
  return total === 1
    ? new Error(`Found ${occurrences} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`)
    : new Error(`Found ${occurrences} occurrences of edits[${i}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`);
}

function emptyOldText(path: string, i: number, total: number): Error {
  return total === 1 ? new Error(`oldText must not be empty in ${path}.`) : new Error(`edits[${i}].oldText must not be empty in ${path}.`);
}

function noChange(path: string, total: number): Error {
  return total === 1
    ? new Error(`No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`)
    : new Error(`No changes made to ${path}. The replacements produced identical content.`);
}

function applyEditsToNormalizedContent(normalized: string, edits: readonly Edit[], path: string) {
  const all = edits.map((e) => ({ oldText: normalizeToLF(e.oldText), newText: normalizeToLF(e.newText) }));
  all.forEach((e, i) => {
    if (e.oldText.length === 0) throw emptyOldText(path, i, all.length);
  });
  const usedFuzzy = all.some((e) => fuzzyFindText(normalized, e.oldText).usedFuzzyMatch);
  const base = usedFuzzy ? normalizeForFuzzyMatch(normalized) : normalized;

  const matched: MatchedEdit[] = [];
  all.forEach((edit, i) => {
    const match = fuzzyFindText(base, edit.oldText);
    if (!match.found) throw notFound(path, i, all.length);
    const occurrences = countOccurrences(base, edit.oldText);
    if (occurrences > 1) throw duplicate(path, i, all.length, occurrences);
    matched.push({ editIndex: i, matchIndex: match.index, matchLength: match.matchLength, newText: edit.newText });
  });
  matched.sort((a, b) => a.matchIndex - b.matchIndex);
  for (let i = 1; i < matched.length; i++) {
    const previous = matched[i - 1];
    const current = matched[i];
    if (previous.matchIndex + previous.matchLength > current.matchIndex) {
      throw new Error(`edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`);
    }
  }
  const replacements = usedFuzzy ? widenReplacementsToLines(normalized, base, matched) : matched;
  const newContent = applyReplacements(normalized, replacements);
  if (newContent === normalized) throw noChange(path, all.length);
  return { newContent, replacements };
}
