/**
 * Non-destructive in-thread Markdown search highlighting via the CSS Custom Highlight API.
 * Paints semantic-token match ranges directly across Streamdown and Shiki DOM text nodes without mutating markup,
 * bucketing by block element and skipping code-block chrome so matches never bleed across blocks or language labels.
 */

import {
  MARKDOWN_CODE_CHROME_ATTR,
  MARKDOWN_CONTENT_ATTR,
} from "@/components/markdown/MarkdownContent";

export interface TextRunMatchRange {
  startRun: number;
  startOffset: number;
  endRun: number;
  endOffset: number;
}

export interface MarkdownHighlightResult {
  supported: boolean;
  totalRanges: number;
  activeHighlighted: boolean;
}

interface CssHighlightRegistryLike {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => void;
}

type HighlightConstructorLike = new (...ranges: Range[]) => unknown;

/** Registered CSS Custom Highlight names styled in App.css with --find-highlight tokens. */
export const FIND_HIGHLIGHT_NAME = "pamu-find-match";
export const FIND_HIGHLIGHT_ACTIVE_NAME = "pamu-find-match-active";

const BLOCK_BOUNDARY_SELECTOR =
  "p, li, pre, h1, h2, h3, h4, h5, h6, td, th, blockquote";

// Reads the browser's CSS Custom Highlight registry and constructor when supported.
function getCssHighlightApi(): {
  registry: CssHighlightRegistryLike;
  HighlightCtor: HighlightConstructorLike;
} | null {
  if (typeof globalThis === "undefined") return null;
  const g = globalThis as unknown as {
    CSS?: { highlights?: CssHighlightRegistryLike };
    Highlight?: HighlightConstructorLike;
  };
  if (
    g.CSS?.highlights &&
    typeof g.CSS.highlights.set === "function" &&
    typeof g.CSS.highlights.delete === "function" &&
    typeof g.Highlight === "function"
  ) {
    return { registry: g.CSS.highlights, HighlightCtor: g.Highlight };
  }
  return null;
}

// Maps case-insensitive substring matches across a sequence of contiguous text runs back into run-local offsets.
export function computeTextRunMatchRanges(
  runs: readonly string[],
  rawQuery: string,
): TextRunMatchRange[] {
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0 || runs.length === 0) return [];

  const starts: number[] = [];
  let combined = "";
  for (const run of runs) {
    starts.push(combined.length);
    combined += run;
  }

  const haystack = combined.toLowerCase();
  const ranges: TextRunMatchRange[] = [];

  // Resolves a global character offset into its owning run index and local offset.
  const locate = (
    globalOffset: number,
    isEnd: boolean,
  ): { run: number; offset: number } => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      const start = starts[mid] ?? 0;
      if (isEnd ? start < globalOffset : start <= globalOffset) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    return { run: low, offset: globalOffset - (starts[low] ?? 0) };
  };

  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, cursor);
    if (found === -1) break;
    const end = found + needle.length;
    const startPos = locate(found, false);
    const endPos = locate(end, true);
    ranges.push({
      startRun: startPos.run,
      startOffset: startPos.offset,
      endRun: endPos.run,
      endOffset: endPos.offset,
    });
    cursor = end;
  }

  return ranges;
}

// Collects visible DOM text nodes grouped by nearest Markdown block element, skipping hidden KaTeX and code-block chrome.
function collectVisibleBlockTextGroups(root: Element): Text[][] {
  const groups: Text[][] = [];
  const groupMap = new Map<Element, Text[]>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || node.nodeValue.length === 0) {
        return NodeFilter.FILTER_REJECT;
      }
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") {
        return NodeFilter.FILTER_REJECT;
      }
      if (
        parent.closest(
          `[aria-hidden='true'], .katex-mathml, [${MARKDOWN_CODE_CHROME_ATTR}]`,
        )
      ) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const blockOwner =
      textNode.parentElement?.closest(BLOCK_BOUNDARY_SELECTOR) ?? root;
    const bucket = groupMap.get(blockOwner);
    if (bucket) {
      bucket.push(textNode);
    } else {
      const nextBucket = [textNode];
      groupMap.set(blockOwner, nextBucket);
      groups.push(nextBucket);
    }
    current = walker.nextNode();
  }
  return groups;
}

// Clears all registered Pamu in-thread find highlights from the document registry.
export function clearMarkdownFindHighlights(): void {
  const api = getCssHighlightApi();
  if (!api) return;
  api.registry.delete(FIND_HIGHLIGHT_NAME);
  api.registry.delete(FIND_HIGHLIGHT_ACTIVE_NAME);
}

// Registers non-destructive CSS highlights for all mounted Markdown segments within container.
export function applyMarkdownFindHighlights(
  container: Element | null,
  rawQuery: string,
  activeTarget: {
    rowKey: string;
    targetId: string | null;
    occurrenceInTarget: number;
  } | null,
): MarkdownHighlightResult {
  const api = getCssHighlightApi();
  if (!api || !container || typeof document === "undefined") {
    return { supported: false, totalRanges: 0, activeHighlighted: false };
  }

  const needle = rawQuery.trim();
  if (needle.length === 0) {
    clearMarkdownFindHighlights();
    return { supported: true, totalRanges: 0, activeHighlighted: false };
  }

  const passiveRanges: Range[] = [];
  const activeRanges: Range[] = [];
  const markdownRoots = container.querySelectorAll(
    `[${MARKDOWN_CONTENT_ATTR}]`,
  );

  for (const root of markdownRoots) {
    const blockGroups = collectVisibleBlockTextGroups(root);
    if (blockGroups.length === 0) continue;

    const targetHost = root.closest("[data-search-target-id]");
    const rowHost = root.closest("[data-row-key]");
    const isActiveTarget =
      activeTarget !== null &&
      rowHost?.getAttribute("data-row-key") === activeTarget.rowKey &&
      (activeTarget.targetId === null ||
        targetHost?.getAttribute("data-search-target-id") ===
          activeTarget.targetId);

    let occurrenceIndex = 0;
    for (const textNodes of blockGroups) {
      const runs = textNodes.map((node) => node.nodeValue ?? "");
      const matchRanges = computeTextRunMatchRanges(runs, needle);
      for (const spec of matchRanges) {
        const startNode = textNodes[spec.startRun];
        const endNode = textNodes[spec.endRun];
        if (!startNode || !endNode) continue;
        const range = document.createRange();
        range.setStart(startNode, spec.startOffset);
        range.setEnd(endNode, spec.endOffset);
        if (
          isActiveTarget &&
          occurrenceIndex === activeTarget.occurrenceInTarget
        ) {
          activeRanges.push(range);
        } else {
          passiveRanges.push(range);
        }
        occurrenceIndex += 1;
      }
    }
  }

  if (passiveRanges.length > 0) {
    api.registry.set(
      FIND_HIGHLIGHT_NAME,
      new api.HighlightCtor(...passiveRanges),
    );
  } else {
    api.registry.delete(FIND_HIGHLIGHT_NAME);
  }

  if (activeRanges.length > 0) {
    api.registry.set(
      FIND_HIGHLIGHT_ACTIVE_NAME,
      new api.HighlightCtor(...activeRanges),
    );
  } else {
    api.registry.delete(FIND_HIGHLIGHT_ACTIVE_NAME);
  }

  return {
    supported: true,
    totalRanges: passiveRanges.length + activeRanges.length,
    activeHighlighted: activeRanges.length > 0,
  };
}
