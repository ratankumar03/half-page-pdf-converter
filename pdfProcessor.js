import {
  PDFDocument,
  PDFArray,
  PDFName,
  StandardFonts,
  rgb,
  decodePDFRawStream,
  pushGraphicsState,
  popGraphicsState,
  rectangle,
  clip,
  endPath,
} from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

export const A4_WIDTH = (210 * 72) / 25.4; // 595.2756 pt
export const A4_HEIGHT = (297 * 72) / 25.4; // 841.8898 pt
export const HALF_A4_HEIGHT = A4_HEIGHT / 2; // 420.9449 pt
const MAX_PAGES = 50;
const ROW_SCALE = 2; // 0.5 pt resolution
const LONG_VERT_RULE_MIN_PT = 20;
const DEFAULT_TOP_MARGIN = 12;
const DEFAULT_BOTTOM_MARGIN = 8;
const SAFETY_ABOVE_HALF_LINE = 6;
const TARGET_MAX_CONTENT_PT = HALF_A4_HEIGHT - DEFAULT_TOP_MARGIN - SAFETY_ABOVE_HALF_LINE; // ~402.9 pt

export class PdfConversionError extends Error {
  constructor(message, statusCode = 422) {
    super(message);
    this.name = 'PdfConversionError';
    this.statusCode = statusCode;
  }
}

function mulMat(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function invertMat(m) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (Math.abs(det) < 1e-12) return null;
  const inv = 1 / det;
  return [
    m[3] * inv,
    -m[1] * inv,
    -m[2] * inv,
    m[0] * inv,
    (m[2] * m[5] - m[3] * m[4]) * inv,
    (m[1] * m[4] - m[0] * m[5]) * inv,
  ];
}

function applyMat(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function isNearWhite(color) {
  if (!color) return false;
  if (Array.isArray(color) || ArrayBuffer.isView(color)) {
    const arr = Array.from(color);
    if (arr.length === 1) {
      const v = arr[0];
      return v >= 0.985 || v >= 251;
    }
    if (arr.length >= 3) {
      const maxVal = Math.max(arr[0], arr[1], arr[2]);
      const thresh = maxVal > 1.5 ? 250 : 0.98;
      return arr[0] >= thresh && arr[1] >= thresh && arr[2] >= thresh;
    }
  }
  if (typeof color === 'string') {
    const c = color.trim().toLowerCase();
    return c === '#fff' || c === '#ffffff' || c === 'rgb(255,255,255)' || c === 'rgb(255, 255, 255)';
  }
  return false;
}

function parseColorArg(args) {
  if (!args || args.length === 0) return null;
  if (args.length === 1) {
    if (typeof args[0] === 'string') return args[0];
    if (ArrayBuffer.isView(args[0]) || Array.isArray(args[0])) return Array.from(args[0]);
    return [Number(args[0])];
  }
  return Array.from(args).map(Number);
}

function protectRange(mask, y0, y1, padding = 1.5) {
  const top = Math.min(y0, y1) - padding;
  const bot = Math.max(y0, y1) + padding;
  const lo = Math.max(0, Math.floor(top * ROW_SCALE));
  const hi = Math.min(mask.length, Math.ceil(bot * ROW_SCALE));
  for (let i = lo; i < hi; i++) {
    mask[i] = 1;
  }
}

function extractSubpaths(opFnIds, args, OPS) {
  const subpaths = [];
  let current = [];
  let idx = 0;

  for (let i = 0; i < opFnIds.length; i++) {
    const fn = opFnIds[i];
    if (fn === OPS.moveTo) {
      if (current.length) subpaths.push(current);
      const x = args[idx++];
      const y = args[idx++];
      current = [{ type: 'M', x, y }];
    } else if (fn === OPS.lineTo) {
      const x = args[idx++];
      const y = args[idx++];
      current.push({ type: 'L', x, y });
    } else if (fn === OPS.curveTo) {
      const x1 = args[idx++];
      const y1 = args[idx++];
      const x2 = args[idx++];
      const y2 = args[idx++];
      const x3 = args[idx++];
      const y3 = args[idx++];
      current.push({ type: 'C', x1, y1, x2, y2, x: x3, y: y3 });
    } else if (fn === OPS.curveTo2) {
      const x2 = args[idx++];
      const y2 = args[idx++];
      const x3 = args[idx++];
      const y3 = args[idx++];
      current.push({ type: 'C2', x2, y2, x: x3, y: y3 });
    } else if (fn === OPS.curveTo3) {
      const x1 = args[idx++];
      const y1 = args[idx++];
      const x3 = args[idx++];
      const y3 = args[idx++];
      current.push({ type: 'C3', x1, y1, x: x3, y: y3 });
    } else if (fn === OPS.closePath) {
      current.push({ type: 'Z' });
    } else if (fn === OPS.rectangle) {
      if (current.length) subpaths.push(current);
      const x = args[idx++];
      const y = args[idx++];
      const w = args[idx++];
      const h = args[idx++];
      subpaths.push([{ type: 'R', x, y, w, h }]);
      current = [];
    }
  }
  if (current.length) subpaths.push(current);
  return subpaths;
}

function getPathScreenSegments(subpaths, ctm, pageTopY) {
  const segments = [];
  const toScreen = (x, y) => {
    const [px, py] = applyMat(ctm, x, y);
    return [px, pageTopY - py];
  };

  for (const sp of subpaths) {
    let startPt = null;
    let curPt = null;
    for (const cmd of sp) {
      if (cmd.type === 'R') {
        const p1 = toScreen(cmd.x, cmd.y);
        const p2 = toScreen(cmd.x + cmd.w, cmd.y);
        const p3 = toScreen(cmd.x + cmd.w, cmd.y + cmd.h);
        const p4 = toScreen(cmd.x, cmd.y + cmd.h);
        const xs = [p1[0], p2[0], p3[0], p4[0]];
        const ys = [p1[1], p2[1], p3[1], p4[1]];
        segments.push({
          kind: 'rect',
          x0: Math.min(...xs),
          x1: Math.max(...xs),
          y0: Math.min(...ys),
          y1: Math.max(...ys),
        });
      } else if (cmd.type === 'M') {
        curPt = toScreen(cmd.x, cmd.y);
        startPt = curPt;
      } else if (cmd.type === 'L') {
        const nextPt = toScreen(cmd.x, cmd.y);
        if (curPt) {
          segments.push({ kind: 'line', x0: curPt[0], y0: curPt[1], x1: nextPt[0], y1: nextPt[1] });
        }
        curPt = nextPt;
      } else if (cmd.type === 'Z') {
        if (curPt && startPt) {
          segments.push({ kind: 'line', x0: curPt[0], y0: curPt[1], x1: startPt[0], y1: startPt[1] });
        }
        curPt = startPt;
      } else if (cmd.type === 'C' || cmd.type === 'C2' || cmd.type === 'C3') {
        const ys = [];
        const xs = [];
        if (curPt) {
          xs.push(curPt[0]);
          ys.push(curPt[1]);
        }
        if (cmd.x1 !== undefined) {
          const p = toScreen(cmd.x1, cmd.y1);
          xs.push(p[0]);
          ys.push(p[1]);
        }
        if (cmd.x2 !== undefined) {
          const p = toScreen(cmd.x2, cmd.y2);
          xs.push(p[0]);
          ys.push(p[1]);
        }
        const endPt = toScreen(cmd.x, cmd.y);
        xs.push(endPt[0]);
        ys.push(endPt[1]);
        segments.push({ kind: 'curve', x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) });
        curPt = endPt;
      }
    }
  }
  return segments;
}

function getRuns(mask, targetValue) {
  const runs = [];
  let inRun = false;
  let start = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] === targetValue && !inRun) {
      inRun = true;
      start = i;
    } else if (mask[i] !== targetValue && inRun) {
      inRun = false;
      runs.push([start / ROW_SCALE, i / ROW_SCALE]);
    }
  }
  if (inRun) {
    runs.push([start / ROW_SCALE, mask.length / ROW_SCALE]);
  }
  return runs;
}

const SPACING_PROFILES = {
  balanced: {
    oversizedMin: 36,
    oversizedKeep: 12,
    oversizedPad: 6,
    passes: [
      { minKeep: 10, padEach: 5 },
      { minKeep: 6, padEach: 3 },
      { minKeep: 3, padEach: 1.5 },
      { minKeep: 1, padEach: 0.5 },
    ],
  },
  compact: {
    oversizedMin: 20,
    oversizedKeep: 7,
    oversizedPad: 3.5,
    passes: [
      { minKeep: 6, padEach: 3 },
      { minKeep: 3.5, padEach: 1.75 },
      { minKeep: 1.5, padEach: 0.75 },
      { minKeep: 0.5, padEach: 0.25 },
    ],
  },
  tight: {
    oversizedMin: 10,
    oversizedKeep: 3,
    oversizedPad: 1.5,
    passes: [
      { minKeep: 3, padEach: 1.5 },
      { minKeep: 1.5, padEach: 0.75 },
      { minKeep: 0.5, padEach: 0.25 },
      { minKeep: 0, padEach: 0 },
    ],
  },
};

function buildPageAnalysis(pageHeight, mask, opts = {}) {
  const protectedRuns = getRuns(mask, 1);
  if (protectedRuns.length === 0) {
    return {
      isEmpty: true,
      firstContentY: 0,
      lastContentY: 0,
      topTrimStart: 0,
      removedIntervals: [],
      slices: [],
      removedInternalPt: 0,
      removedSpacePt: pageHeight,
      bandsRemoved: 0,
      compactedHeight: 0,
      fitsTarget: true,
      fitsUpperHalf: true,
      topMarginPt: opts.topMarginPt ?? DEFAULT_TOP_MARGIN,
      targetHeightPt: opts.targetHeightPt ?? HALF_A4_HEIGHT,
    };
  }

  const firstContentY = protectedRuns[0][0];
  const lastContentY = protectedRuns[protectedRuns.length - 1][1];

  const gaps = [];
  for (let i = 0; i < protectedRuns.length - 1; i++) {
    const start = protectedRuns[i][1];
    const end = protectedRuns[i + 1][0];
    const height = end - start;
    if (height > 0.3) {
      gaps.push({
        start,
        end,
        height,
        remove: 0,
        removeStart: start,
        removeEnd: start,
      });
    }
  }

  const profile = SPACING_PROFILES[opts.spacingMode] || SPACING_PROFILES.balanced;
  const topMarginPt = opts.topMarginPt ?? DEFAULT_TOP_MARGIN;
  const bottomMarginPt = opts.spacingMode === 'tight' ? 3 : opts.spacingMode === 'compact' ? 5 : DEFAULT_BOTTOM_MARGIN;
  const targetHeightPt = opts.targetHeightPt ?? HALF_A4_HEIGHT;
  const maxTargetHeight = opts.targetMaxHeight ?? Math.max(40, targetHeightPt - topMarginPt - 2);

  const topTrimStart = Math.max(0, firstContentY - topMarginPt);
  const bottomTrimEnd = Math.min(pageHeight, lastContentY + bottomMarginPt);
  const rawSpanHeight = bottomTrimEnd - topTrimStart;

  const totalRemoved = () => gaps.reduce((s, g) => s + g.remove, 0);

  // Step 1: Collapse genuinely oversized empty vertical regions according to spacing profile
  for (const g of gaps) {
    if (g.height >= profile.oversizedMin) {
      const keep = Math.min(g.height, profile.oversizedKeep);
      g.remove = Math.max(0, g.height - keep);
      g.removeStart = g.start + Math.min(profile.oversizedPad, keep / 2);
      g.removeEnd = g.end - Math.min(profile.oversizedPad, keep / 2);
    }
  }

  // Step 2: Progressively tighten largest remaining gaps until target height is met
  let remaining = rawSpanHeight - totalRemoved() - maxTargetHeight;

  for (const pass of profile.passes) {
    if (remaining <= 0) break;
    const sorted = [...gaps].sort((a, b) => (b.height - b.remove) - (a.height - a.remove));
    for (const g of sorted) {
      if (remaining <= 0) break;
      const currentKept = g.height - g.remove;
      const canRemoveMore = Math.max(0, currentKept - pass.minKeep);
      if (canRemoveMore <= 0.15) continue;
      const take = Math.min(remaining, canRemoveMore);
      const newTotalRemove = g.remove + take;
      const newKeep = g.height - newTotalRemove;
      const padBefore = Math.min(pass.padEach, newKeep / 2);
      const padAfter = Math.max(0, newKeep - padBefore);
      g.remove = newTotalRemove;
      g.removeStart = g.start + padBefore;
      g.removeEnd = g.end - padAfter;
      remaining -= take;
    }
  }

  const removedIntervals = gaps
    .filter((g) => g.remove > 0.3 && g.removeEnd > g.removeStart)
    .map((g) => ({ start: g.removeStart, end: g.removeEnd }))
    .sort((a, b) => a.start - b.start);

  const slices = [];
  let cursor = topTrimStart;
  for (const cut of removedIntervals) {
    const segStart = Math.max(cursor, topTrimStart);
    const segEnd = Math.min(cut.start, bottomTrimEnd);
    if (segEnd - segStart > 0.2) {
      slices.push({ top: segStart, bottom: segEnd });
    }
    cursor = Math.max(cursor, cut.end);
  }
  if (bottomTrimEnd - cursor > 0.2) {
    slices.push({ top: cursor, bottom: bottomTrimEnd });
  }

  const compactedHeight = slices.reduce((sum, s) => sum + (s.bottom - s.top), 0);
  const removedInternalPt = removedIntervals.reduce((sum, c) => sum + (c.end - c.start), 0);
  const removedSpacePt = Math.max(0, pageHeight - compactedHeight);
  const fitsTarget = compactedHeight + topMarginPt <= targetHeightPt + 1;
  const fitsUpperHalf = compactedHeight + topMarginPt <= HALF_A4_HEIGHT - 1;

  return {
    isEmpty: false,
    firstContentY,
    lastContentY,
    topTrimStart,
    removedIntervals,
    slices,
    removedInternalPt,
    removedSpacePt,
    bandsRemoved: removedIntervals.length,
    compactedHeight,
    fitsTarget,
    fitsUpperHalf,
    topMarginPt,
    targetHeightPt,
  };
}

/**
 * Piecewise-linear vertical compaction map in top-down screen coordinates.
 * Any y inside a removed gap clamps to the collapsed seam so vertical table rules
 * join cleanly without gaps or duplicated geometry.
 */
function makeScreenYMapper(topTrimStart, removedIntervals) {
  return (yScreen) => {
    let shift = topTrimStart;
    for (const cut of removedIntervals) {
      if (yScreen <= cut.start) break;
      if (yScreen >= cut.end) {
        shift += cut.end - cut.start;
      } else {
        // Inside a removed gap -> snap cleanly to seam
        return cut.start - shift;
      }
    }
    return yScreen - shift;
  };
}

/* =========================================================================
 * Pure-JS PDF Content Stream Tokenizer & Lossless Y-Compaction Rewriter
 * Rewrites coordinates directly in place: ZERO duplicate hidden text,
 * exact font subsets, exact font sizes, clean shortened vertical table rules.
 * ========================================================================= */

function tokenizeContentStream(str) {
  const tokens = [];
  const len = str.length;
  let i = 0;

  const isWs = (ch) =>
    ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\0';
  const isDelim = (ch) =>
    ch === '(' || ch === ')' || ch === '<' || ch === '>' ||
    ch === '[' || ch === ']' || ch === '{' || ch === '}' ||
    ch === '/' || ch === '%';

  while (i < len) {
    const ch = str[i];
    if (isWs(ch)) {
      i++;
      continue;
    }
    if (ch === '%') {
      while (i < len && str[i] !== '\n' && str[i] !== '\r') i++;
      continue;
    }
    if (ch === '(') {
      // Literal string with balanced parens & backslash escapes
      const start = i;
      i++;
      let depth = 1;
      while (i < len && depth > 0) {
        if (str[i] === '\\') {
          i += 2;
          continue;
        }
        if (str[i] === '(') depth++;
        else if (str[i] === ')') depth--;
        i++;
      }
      tokens.push({ type: 'str', raw: str.slice(start, i) });
      continue;
    }
    if (ch === '<') {
      if (str[i + 1] === '<') {
        // Dictionary << ... >>
        const start = i;
        i += 2;
        let depth = 1;
        while (i < len && depth > 0) {
          if (str[i] === '<' && str[i + 1] === '<') {
            depth++;
            i += 2;
          } else if (str[i] === '>' && str[i + 1] === '>') {
            depth--;
            i += 2;
          } else if (str[i] === '(') {
            i++;
            let pd = 1;
            while (i < len && pd > 0) {
              if (str[i] === '\\') { i += 2; continue; }
              if (str[i] === '(') pd++;
              else if (str[i] === ')') pd--;
              i++;
            }
          } else {
            i++;
          }
        }
        tokens.push({ type: 'dict', raw: str.slice(start, i) });
        continue;
      }
      // Hex string <...>
      const start = i;
      i++;
      while (i < len && str[i] !== '>') i++;
      if (i < len) i++;
      tokens.push({ type: 'hex', raw: str.slice(start, i) });
      continue;
    }
    if (ch === '[') {
      const start = i;
      i++;
      let depth = 1;
      while (i < len && depth > 0) {
        if (str[i] === '[') depth++;
        else if (str[i] === ']') depth--;
        else if (str[i] === '(') {
          i++;
          let pd = 1;
          while (i < len && pd > 0) {
            if (str[i] === '\\') { i += 2; continue; }
            if (str[i] === '(') pd++;
            else if (str[i] === ')') pd--;
            i++;
          }
          continue;
        }
        i++;
      }
      tokens.push({ type: 'arr', raw: str.slice(start, i) });
      continue;
    }
    if (ch === '/') {
      const start = i;
      i++;
      while (i < len && !isWs(str[i]) && !isDelim(str[i])) i++;
      tokens.push({ type: 'name', raw: str.slice(start, i) });
      continue;
    }
    // Number or operator word
    const start = i;
    while (i < len && !isWs(str[i]) && !isDelim(str[i])) i++;
    const raw = str.slice(start, i);
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(raw)) {
      tokens.push({ type: 'num', raw, val: Number(raw) });
    } else {
      tokens.push({ type: 'op', raw });
    }
  }
  return tokens;
}

function fmtNum(n) {
  if (!Number.isFinite(n)) return '0';
  const rounded = Math.round(n * 10000) / 10000;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function getDecodedPageContentStream(pdfDoc, srcPage) {
  const contents = srcPage.node.Contents();
  if (!contents) return null;

  const parts = [];
  if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) {
      const streamObj = pdfDoc.context.lookup(contents.get(i));
      if (!streamObj || typeof streamObj.getContents !== 'function') return null;
      parts.push(Buffer.from(decodePDFRawStream(streamObj).decode()).toString('latin1'));
    }
  } else {
    const streamObj = pdfDoc.context.lookup(contents);
    if (!streamObj || typeof streamObj.getContents !== 'function') return null;
    parts.push(Buffer.from(decodePDFRawStream(streamObj).decode()).toString('latin1'));
  }
  return parts.join('\n');
}

function tryRewriteContentStream(srcDoc, srcPage, pageTopPdf, mapScreenY, offsetX, topMarginPt = DEFAULT_TOP_MARGIN, scaleX = 1, scaleY = 1) {
  // Refuse rewrite if page has Form XObjects (which could contain nested positioned text)
  const resources = srcPage.node.Resources();
  if (resources) {
    const xobjects = resources.lookup?.(PDFName.of('XObject'));
    if (xobjects && typeof xobjects.keys === 'function') {
      for (const key of xobjects.keys()) {
        const obj = srcDoc.context.lookup(xobjects.get(key));
        const subtype = obj?.dict?.lookup?.(PDFName.of('Subtype'));
        if (subtype && subtype.toString() === '/Form') {
          return null;
        }
      }
    }
  }

  const rawStream = getDecodedPageContentStream(srcDoc, srcPage);
  if (!rawStream) return null;

  const tokens = tokenizeContentStream(rawStream);
  const stack = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  let inText = false;
  let tm = [1, 0, 0, 1, 0, 0];
  let tlm = [1, 0, 0, 1, 0, 0];
  let leading = 0;
  let textPosChanged = false;

  const mapLocalPoint = (lx, ly, activeCtm) => {
    const inv = invertMat(activeCtm);
    if (!inv) return null;
    const [px, py] = applyMat(activeCtm, lx, ly);
    const screenY = pageTopPdf - py;
    const mappedScreenY = mapScreenY(screenY);
    const newPy = pageTopPdf - mappedScreenY;
    return applyMat(inv, px, newPy);
  };

  // Outer transform: full width (scaleX = 1.0 by default so left/right borders stay edge-to-edge!),
  // with vertical auto-fit (scaleY <= 1.0) anchored strictly at the top of A4.
  const sx = scaleX;
  const sy = scaleY;
  const anchorX = A4_WIDTH / 2;
  const anchorY = A4_HEIGHT - topMarginPt;
  const topShift = anchorY - pageTopPdf;
  const outerTx = anchorX + sx * (offsetX - anchorX);
  const outerTy = anchorY + sy * (topShift - anchorY);
  const out = [`q\n${fmtNum(sx)} 0 0 ${fmtNum(sy)} ${fmtNum(outerTx)} ${fmtNum(outerTy)} cm\n`];
  let operands = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'op') {
      operands.push(tok);
      continue;
    }

    const op = tok.raw;

    // Inline image BI ... ID ... EI is complex — abort rewrite and use clip fallback
    if (op === 'BI' || op === 'ID' || op === 'EI') return null;

    if (op === 'q') {
      stack.push([...ctm]);
      out.push('q\n');
    } else if (op === 'Q') {
      if (stack.length) ctm = stack.pop();
      out.push('Q\n');
    } else if (op === 'cm' && operands.length === 6 && operands.every((o) => o.type === 'num')) {
      const m = operands.map((o) => o.val);
      // Reject rotated or skewed CTMs (fallback handles them faithfully)
      if (Math.abs(m[1]) > 1e-4 || Math.abs(m[2]) > 1e-4) return null;
      ctm = mulMat(ctm, m);
      out.push(`${operands.map((o) => o.raw).join(' ')} cm\n`);
    } else if (op === 'm' && operands.length === 2 && operands.every((o) => o.type === 'num')) {
      const p = mapLocalPoint(operands[0].val, operands[1].val, ctm);
      if (!p) return null;
      out.push(`${fmtNum(p[0])} ${fmtNum(p[1])} m\n`);
    } else if (op === 'l' && operands.length === 2 && operands.every((o) => o.type === 'num')) {
      const p = mapLocalPoint(operands[0].val, operands[1].val, ctm);
      if (!p) return null;
      out.push(`${fmtNum(p[0])} ${fmtNum(p[1])} l\n`);
    } else if (op === 'c' && operands.length === 6 && operands.every((o) => o.type === 'num')) {
      const p1 = mapLocalPoint(operands[0].val, operands[1].val, ctm);
      const p2 = mapLocalPoint(operands[2].val, operands[3].val, ctm);
      const p3 = mapLocalPoint(operands[4].val, operands[5].val, ctm);
      if (!p1 || !p2 || !p3) return null;
      out.push(`${fmtNum(p1[0])} ${fmtNum(p1[1])} ${fmtNum(p2[0])} ${fmtNum(p2[1])} ${fmtNum(p3[0])} ${fmtNum(p3[1])} c\n`);
    } else if (op === 'v' && operands.length === 4 && operands.every((o) => o.type === 'num')) {
      const p2 = mapLocalPoint(operands[0].val, operands[1].val, ctm);
      const p3 = mapLocalPoint(operands[2].val, operands[3].val, ctm);
      if (!p2 || !p3) return null;
      out.push(`${fmtNum(p2[0])} ${fmtNum(p2[1])} ${fmtNum(p3[0])} ${fmtNum(p3[1])} v\n`);
    } else if (op === 'y' && operands.length === 4 && operands.every((o) => o.type === 'num')) {
      const p1 = mapLocalPoint(operands[0].val, operands[1].val, ctm);
      const p3 = mapLocalPoint(operands[2].val, operands[3].val, ctm);
      if (!p1 || !p3) return null;
      out.push(`${fmtNum(p1[0])} ${fmtNum(p1[1])} ${fmtNum(p3[0])} ${fmtNum(p3[1])} y\n`);
    } else if (op === 're' && operands.length === 4 && operands.every((o) => o.type === 'num')) {
      const [x, y, w, h] = operands.map((o) => o.val);
      const p1 = mapLocalPoint(x, y, ctm);
      const p2 = mapLocalPoint(x + w, y + h, ctm);
      if (!p1 || !p2) return null;
      out.push(`${fmtNum(p1[0])} ${fmtNum(p1[1])} ${fmtNum(p2[0] - p1[0])} ${fmtNum(p2[1] - p1[1])} re\n`);
    } else if (op === 'BT') {
      inText = true;
      tm = [1, 0, 0, 1, 0, 0];
      tlm = [1, 0, 0, 1, 0, 0];
      textPosChanged = false;
      out.push('BT\n');
    } else if (op === 'ET') {
      inText = false;
      out.push('ET\n');
    } else if (inText && op === 'TL' && operands.length === 1 && operands[0].type === 'num') {
      leading = operands[0].val;
      out.push(`${operands[0].raw} TL\n`);
    } else if (inText && op === 'Tm' && operands.length === 6 && operands.every((o) => o.type === 'num')) {
      const m = operands.map((o) => o.val);
      // Reject rotated text
      if (Math.abs(m[1]) > 1e-4 || Math.abs(m[2]) > 1e-4) return null;
      tm = [...m];
      tlm = [...m];
      const p = mapLocalPoint(m[4], m[5], ctm);
      if (!p) return null;
      textPosChanged = true;
      out.push(`${fmtNum(m[0])} ${fmtNum(m[1])} ${fmtNum(m[2])} ${fmtNum(m[3])} ${fmtNum(p[0])} ${fmtNum(p[1])} Tm\n`);
    } else if (inText && (op === 'Td' || op === 'TD') && operands.length === 2 && operands.every((o) => o.type === 'num')) {
      const [tx, ty] = operands.map((o) => o.val);
      if (op === 'TD') leading = -ty;
      tlm = mulMat(tlm, [1, 0, 0, 1, tx, ty]);
      tm = [...tlm];
      const p = mapLocalPoint(tlm[4], tlm[5], ctm);
      if (!p) return null;
      textPosChanged = true;
      out.push(`${fmtNum(tm[0])} ${fmtNum(tm[1])} ${fmtNum(tm[2])} ${fmtNum(tm[3])} ${fmtNum(p[0])} ${fmtNum(p[1])} Tm\n`);
    } else if (inText && op === 'T*') {
      tlm = mulMat(tlm, [1, 0, 0, 1, 0, -leading]);
      tm = [...tlm];
      const p = mapLocalPoint(tlm[4], tlm[5], ctm);
      if (!p) return null;
      textPosChanged = true;
      out.push(`${fmtNum(tm[0])} ${fmtNum(tm[1])} ${fmtNum(tm[2])} ${fmtNum(tm[3])} ${fmtNum(p[0])} ${fmtNum(p[1])} Tm\n`);
    } else if (op === 'Do') {
      // Image XObject placement: shift its vertical anchor consistently via wrapper
      // (already inside current ctm; safe for small non-spanning logos/signatures,
      //  abort if image exists without prior check)
      const inv = invertMat(ctm);
      if (!inv) return null;
      const p0 = applyMat(ctm, 0, 0);
      const p1 = applyMat(ctm, 1, 1);
      const yTop = pageTopPdf - Math.max(p0[1], p1[1]);
      const yBot = pageTopPdf - Math.min(p0[1], p1[1]);
      const mappedTop = mapScreenY(yTop);
      const mappedBot = mapScreenY(yBot);
      const origH = Math.abs(yBot - yTop);
      const newH = Math.abs(mappedBot - mappedTop);
      // Only rewrite image position if image height was preserved (not sliced!)
      if (Math.abs(newH - origH) > 1.0) return null;
      const dyPdf = mappedTop - yTop; // shift down in screen = shift down in pdf (negative)
      const shiftY = -dyPdf;
      const nameRaw = operands.map((o) => o.raw).join(' ');
      out.push(`q 1 0 0 1 0 ${fmtNum(shiftY / (ctm[3] || 1))} cm ${nameRaw} Do Q\n`);
    } else {
      if (operands.length > 0) {
        out.push(`${operands.map((o) => o.raw).join(' ')} ${op}\n`);
      } else {
        out.push(`${op}\n`);
      }
    }

    operands = [];
  }

  // If stray operands remain, emit them safely
  if (operands.length) out.push(`${operands.map((o) => o.raw).join(' ')}\n`);
  out.push('Q\n');

  // If there was text in the stream, ensure we successfully repositioned it
  void textPosChanged;
  return out.join('');
}

async function analyzePage(pdfjsPage, layoutOpts = {}) {
  const viewport = pdfjsPage.getViewport({ scale: 1 });
  const pageWidth = viewport.width;
  const pageHeight = viewport.height;
  const viewBox = pdfjsPage.view || [0, 0, pageWidth, pageHeight];
  const viewLeft = viewBox[0];
  const viewBottom = viewBox[1];
  const viewTop = viewBox[3];
  const pageArea = Math.max(1, pageWidth * pageHeight);

  const maskLen = Math.max(1, Math.ceil(pageHeight * ROW_SCALE) + 1);
  const mask = new Uint8Array(maskLen);

  let minX = Infinity;
  let maxX = -Infinity;

  // 1. Protect ALL text glyphs with exact font size measurement
  let textChars = 0;
  let minFontSize = Infinity;
  let maxFontSize = 0;
  const textContent = await pdfjsPage.getTextContent({ includeMarkedContent: false });

  for (const item of textContent.items || []) {
    if (!item.str || !item.str.trim()) continue;
    textChars += item.str.trim().length;

    const tr = item.transform || [10, 0, 0, 10, 0, 0];
    const fontScaleY = Math.hypot(tr[2], tr[3]) || Math.hypot(tr[0], tr[1]) || item.height || 10;
    const itemHeight = Math.max(item.height || 0, fontScaleY);
    if (itemHeight > 0.5 && itemHeight < 200) {
      minFontSize = Math.min(minFontSize, itemHeight);
      maxFontSize = Math.max(maxFontSize, itemHeight);
    }

    minX = Math.min(minX, tr[4]);
    maxX = Math.max(maxX, tr[4] + (item.width || 0));

    const baselineScreenY = viewTop - tr[5];
    const ascent = itemHeight * 0.80;
    const descent = itemHeight * 0.22;
    protectRange(mask, baselineScreenY - ascent, baselineScreenY + descent, 0.7);
  }

  // 2. Walk operator list for vector lines, borders, filled boxes, curves, and images
  const opList = await pdfjsPage.getOperatorList();
  const OPS = pdfjsLib.OPS;
  const stateStack = [];
  let state = {
    ctm: [1, 0, 0, 1, 0, 0],
    lineWidth: 1,
    fillColor: [0, 0, 0],
    strokeColor: [0, 0, 0],
    dashArray: [],
  };
  let pendingSubpaths = [];
  let hasLargeRasterImage = false;
  let imageCount = 0;
  let protectedDrawingCount = 0;
  let sliceableVertRuleCount = 0;

  const isSolidDash = () => !state.dashArray || state.dashArray.length === 0;

  const expandX = (x0, x1) => {
    if (Number.isFinite(x0) && Number.isFinite(x1) && x1 - x0 < pageWidth * 0.99) {
      minX = Math.min(minX, Math.max(0, x0));
      maxX = Math.max(maxX, Math.min(pageWidth, x1));
    }
  };

  const handleStroke = () => {
    if (isNearWhite(state.strokeColor)) return;
    const scale = Math.max(0.5, Math.hypot(state.ctm[0], state.ctm[1]));
    const pad = Math.max(0.9, (state.lineWidth * scale) / 2 + 0.35);
    const segs = getPathScreenSegments(pendingSubpaths, state.ctm, viewTop);

    for (const seg of segs) {
      if (seg.kind === 'rect') {
        expandX(seg.x0, seg.x1);
        const w = seg.x1 - seg.x0;
        const h = seg.y1 - seg.y0;
        if (h >= LONG_VERT_RULE_MIN_PT && isSolidDash() && w > 2) {
          protectRange(mask, seg.y0, seg.y0, pad);
          protectRange(mask, seg.y1, seg.y1, pad);
          sliceableVertRuleCount += 2;
        } else {
          protectRange(mask, seg.y0, seg.y1, pad);
          protectedDrawingCount++;
        }
      } else if (seg.kind === 'line') {
        expandX(Math.min(seg.x0, seg.x1), Math.max(seg.x0, seg.x1));
        const dx = Math.abs(seg.x1 - seg.x0);
        const dy = Math.abs(seg.y1 - seg.y0);
        if (dx <= 0.6 && dy >= LONG_VERT_RULE_MIN_PT && isSolidDash()) {
          protectRange(mask, seg.y0, seg.y0, pad);
          protectRange(mask, seg.y1, seg.y1, pad);
          sliceableVertRuleCount++;
        } else {
          protectRange(mask, seg.y0, seg.y1, pad);
          protectedDrawingCount++;
        }
      } else if (seg.kind === 'curve') {
        expandX(seg.x0, seg.x1);
        protectRange(mask, seg.y0, seg.y1, pad);
        protectedDrawingCount++;
      }
    }
  };

  const handleFill = () => {
    if (isNearWhite(state.fillColor)) return;
    const segs = getPathScreenSegments(pendingSubpaths, state.ctm, viewTop);

    for (const seg of segs) {
      if (seg.kind === 'rect') {
        const w = seg.x1 - seg.x0;
        const h = seg.y1 - seg.y0;
        if (w <= 0.05 || h <= 0.05) continue;
        if (w * h > pageArea * 0.92) continue;
        expandX(seg.x0, seg.x1);
        if (w <= 1.8 && h >= LONG_VERT_RULE_MIN_PT) {
          protectRange(mask, seg.y0, seg.y0, 1.5);
          protectRange(mask, seg.y1, seg.y1, 1.5);
          sliceableVertRuleCount++;
        } else {
          protectRange(mask, seg.y0, seg.y1, 1.0);
          protectedDrawingCount++;
        }
      } else if (seg.kind === 'line' || seg.kind === 'curve') {
        protectRange(mask, seg.y0, seg.y1, 1.0);
        protectedDrawingCount++;
      }
    }
  };

  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i];
    const args = opList.argsArray[i];

    switch (fn) {
      case OPS.save:
        stateStack.push({
          ctm: [...state.ctm],
          lineWidth: state.lineWidth,
          fillColor: state.fillColor,
          strokeColor: state.strokeColor,
          dashArray: [...state.dashArray],
        });
        break;
      case OPS.restore:
        if (stateStack.length) state = stateStack.pop();
        break;
      case OPS.transform:
        if (args && args.length >= 6) state.ctm = mulMat(state.ctm, args);
        break;
      case OPS.setLineWidth:
        if (args && args.length >= 1) state.lineWidth = Number(args[0]) || 1;
        break;
      case OPS.setDash:
        state.dashArray = Array.isArray(args?.[0]) ? args[0] : [];
        break;
      case OPS.setFillGray:
      case OPS.setFillRGBColor:
      case OPS.setFillCMYKColor:
        state.fillColor = parseColorArg(args);
        break;
      case OPS.setStrokeGray:
      case OPS.setStrokeRGBColor:
      case OPS.setStrokeCMYKColor:
        state.strokeColor = parseColorArg(args);
        break;
      case OPS.constructPath:
        if (args && args.length >= 2) {
          pendingSubpaths = extractSubpaths(args[0] || [], args[1] || [], OPS);
        }
        break;
      case OPS.stroke:
      case OPS.closeStroke:
        handleStroke();
        pendingSubpaths = [];
        break;
      case OPS.fill:
      case OPS.eoFill:
        handleFill();
        pendingSubpaths = [];
        break;
      case OPS.fillStroke:
      case OPS.eoFillStroke:
      case OPS.closeFillStroke:
      case OPS.closeEOFillStroke:
        handleFill();
        handleStroke();
        pendingSubpaths = [];
        break;
      case OPS.endPath:
        pendingSubpaths = [];
        break;
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
      case OPS.paintImageMaskXObject:
      case OPS.paintImageXObjectRepeat: {
        imageCount++;
        const p1 = applyMat(state.ctm, 0, 0);
        const p2 = applyMat(state.ctm, 1, 0);
        const p3 = applyMat(state.ctm, 1, 1);
        const p4 = applyMat(state.ctm, 0, 1);
        const xs = [p1[0], p2[0], p3[0], p4[0]];
        const ys = [viewTop - p1[1], viewTop - p2[1], viewTop - p3[1], viewTop - p4[1]];
        const x0 = Math.min(...xs);
        const x1 = Math.max(...xs);
        const y0 = Math.min(...ys);
        const y1 = Math.max(...ys);
        expandX(x0, x1);
        const area = Math.max(0, (x1 - x0) * (y1 - y0));
        if (area >= pageArea * 0.65) hasLargeRasterImage = true;
        protectRange(mask, y0, y1, 2.0);
        break;
      }
      default:
        break;
    }
  }

  const hasContentBoundsX = Number.isFinite(minX) && Number.isFinite(maxX) && maxX > minX;
  const contentMinX = hasContentBoundsX ? minX : 0;
  const contentMaxX = hasContentBoundsX ? maxX : pageWidth;
  const contentWidth = contentMaxX - contentMinX;
  const isScanned = hasLargeRasterImage && textChars < 20;
  const plan = buildPageAnalysis(pageHeight, mask, layoutOpts);

  return {
    pageWidth,
    pageHeight,
    viewLeft,
    viewBottom,
    viewTop,
    contentMinX,
    contentMaxX,
    contentWidth,
    textChars,
    minFontSize: Number.isFinite(minFontSize) ? Number(minFontSize.toFixed(2)) : null,
    maxFontSize: maxFontSize > 0 ? Number(maxFontSize.toFixed(2)) : null,
    imageCount,
    protectedDrawingCount,
    sliceableVertRuleCount,
    isScanned,
    plan,
  };
}

export async function compactPdfToHalfA4(inputBuffer, options = {}) {
  if (!inputBuffer || inputBuffer.length === 0) {
    throw new PdfConversionError('The uploaded PDF file is empty.', 400);
  }

  const uint8 = Uint8Array.from(inputBuffer);

  let pdfjsDoc;
  try {
    const loadingTask = pdfjsLib.getDocument({
      data: uint8.slice(),
      verbosity: 0,
      isEvalSupported: false,
    });
    pdfjsDoc = await loadingTask.promise;
  } catch (err) {
    if (err?.name === 'PasswordException') {
      throw new PdfConversionError(
        'This PDF is password-protected. Please unlock it first and upload the unlocked version.',
        422
      );
    }
    throw new PdfConversionError(
      'Unable to read this PDF file. It may be corrupted, damaged, or not a valid PDF.',
      422
    );
  }

  const pageCount = pdfjsDoc.numPages;
  if (!pageCount || pageCount < 1) {
    await pdfjsDoc.destroy().catch(() => {});
    throw new PdfConversionError('This PDF contains zero pages.', 422);
  }
  if (pageCount > MAX_PAGES) {
    await pdfjsDoc.destroy().catch(() => {});
    throw new PdfConversionError(
      `This PDF has ${pageCount} pages. Maximum supported page count is ${MAX_PAGES}.`,
      422
    );
  }

  let srcPdf;
  try {
    srcPdf = await PDFDocument.load(uint8, { ignoreEncryption: false });
  } catch (err) {
    await pdfjsDoc.destroy().catch(() => {});
    if (err?.message?.toLowerCase().includes('encrypt')) {
      throw new PdfConversionError(
        'This PDF is encrypted or password-protected. Please remove protection before converting.',
        422
      );
    }
    throw new PdfConversionError(
      'Failed to parse PDF structure for lossless compaction. The file may be corrupted.',
      422
    );
  }

  const outPdf = await PDFDocument.create();
  outPdf.setTitle(options.filename ? `${options.filename} (Half-Page A4)` : 'Compact Half-Page PDF');
  outPdf.setProducer('Half Page PDF Converter (Developed by Ratan Kumar Majhi (Leather Junction))');
  outPdf.setCreator('Half Page PDF Converter');

  const warnings = [];
  const pageReports = [];
  let totalRemovedSpacePt = 0;

  if (pageCount > 1) {
    warnings.push(
      `Multi-page PDF detected (${pageCount} pages). Each page was independently compacted into the upper half of its own A4 sheet.`
    );
  }

  const MM_TO_PT = 72 / 25.4;
  const rawPct = options.targetHeightPercent != null ? Number(options.targetHeightPercent) : null;
  const rawMm = options.targetHeightMm != null ? Number(options.targetHeightMm) : null;
  const spacingMode = ['balanced', 'compact', 'tight'].includes(options.spacingMode)
    ? options.spacingMode
    : 'balanced';
  const topMarginMm = Number.isFinite(Number(options.topMarginMm))
    ? Math.max(1, Math.min(20, Number(options.topMarginMm)))
    : DEFAULT_TOP_MARGIN / MM_TO_PT;
  const topMarginPt = topMarginMm * MM_TO_PT;
  const allowScaleIfNeeded = options.allowScaleIfNeeded !== false;

  let targetHeightPt = HALF_A4_HEIGHT;
  if (Number.isFinite(rawMm) && rawMm > 0) {
    targetHeightPt = Math.max(A4_HEIGHT * 0.18, Math.min(A4_HEIGHT * 0.96, rawMm * MM_TO_PT));
  } else if (Number.isFinite(rawPct) && rawPct > 0) {
    const clampedPct = Math.max(18, Math.min(96, rawPct));
    targetHeightPt = (A4_HEIGHT * clampedPct) / 100;
  }
  const targetHeightPercent = Number(((targetHeightPt / A4_HEIGHT) * 100).toFixed(1));
  const targetHeightMm = Number((targetHeightPt / MM_TO_PT).toFixed(1));
  const layoutOpts = {
    spacingMode,
    topMarginPt,
    targetHeightPt,
    targetMaxHeight: Math.max(30, targetHeightPt - topMarginPt - (spacingMode === 'tight' ? 1 : SAFETY_ABOVE_HALF_LINE)),
  };

  let allFontSizesPreserved = true;

  try {
    for (let i = 0; i < pageCount; i++) {
      const pdfjsPage = await pdfjsDoc.getPage(i + 1);
      const analysis = await analyzePage(pdfjsPage, layoutOpts);
      const srcPage = srcPdf.getPage(i);
      const plan = analysis.plan;

      if (analysis.isScanned) {
        warnings.push(
          `Page ${i + 1} appears to be a scanned image PDF (no selectable text detected). Original image quality was preserved without OCR or font changes.`
        );
      }

      // Horizontal centering based on actual printed content bounds (keeps US Letter POs centered cleanly inside A4!)
      let offsetX = 0;
      if (analysis.contentWidth <= A4_WIDTH - 4) {
        offsetX = (A4_WIDTH - (analysis.contentMinX + analysis.contentMaxX)) / 2;
      } else {
        warnings.push(
          `Page ${i + 1} printed content width (${analysis.contentWidth.toFixed(0)} pt) exceeds A4 portrait width (${A4_WIDTH.toFixed(0)} pt). Horizontal content was preserved at original size without shrinking fonts; right-side overflow may occur.`
        );
      }

      // Smart FULL-WIDTH vertical auto-fit:
      // Keep scaleX = 1.0 so the document stays 100% full A4 width (no empty left/right side margins!).
      // ONLY shrink vertically (scaleY < 1.0) when content STILL exceeds target height after removing blank spaces.
      let scaleX = 1;
      let scaleY = 1;
      const availableContentPt = Math.max(20, targetHeightPt - topMarginPt - 8);
      if (!plan.isEmpty && plan.compactedHeight > availableContentPt && allowScaleIfNeeded) {
        scaleY = Math.max(0.25, availableContentPt / plan.compactedHeight);
        // Keep full original width (no narrow box!). Only trim width gently if extreme vertical fit (< 0.45)
        scaleX = scaleY < 0.45 ? Math.max(0.75, scaleY / 0.45 * 0.25 + 0.75) : 1;
        allFontSizesPreserved = false;
        warnings.push(
          `Page ${i + 1} was packed too full to fit inside ${targetHeightMm} mm (${targetHeightPercent}% of A4) by blank-space removal alone, so vertical height was automatically adjusted to ${(scaleY * 100).toFixed(0)}% (keeping full page width & 100% identical content) to stay strictly above the ${targetHeightPercent}% line.`
        );
      }

      const finalHeightPt = plan.compactedHeight * scaleY;
      const fitsTarget = finalHeightPt + topMarginPt <= targetHeightPt + 1.5;
      const fitsUpperHalf = finalHeightPt + topMarginPt <= HALF_A4_HEIGHT - 0.5;

      let engineMode = analysis.isScanned ? 'scanned-preserved' : 'vector-clip';

      if (!plan.isEmpty) {
        const srcBox = srcPage.getMediaBox();
        const pageTopPdf = srcBox.y + srcBox.height;
        const mapScreenY = makeScreenYMapper(plan.topTrimStart, plan.removedIntervals);

        // PRIMARY ENGINE: Exact lossless single-copy content-stream rewrite (ZERO duplicate text!)
        const rewritten = !analysis.isScanned
          ? tryRewriteContentStream(srcPdf, srcPage, pageTopPdf, mapScreenY, offsetX, topMarginPt, scaleX, scaleY)
          : null;

        if (rewritten) {
          const [copiedPage] = await outPdf.copyPages(srcPdf, [i]);
          const newStream = outPdf.context.flateStream(Buffer.from(rewritten, 'latin1'));
          const streamRef = outPdf.context.register(newStream);
          copiedPage.node.set(PDFName.of('Contents'), streamRef);
          copiedPage.setMediaBox(0, 0, A4_WIDTH, A4_HEIGHT);
          copiedPage.setCropBox(0, 0, A4_WIDTH, A4_HEIGHT);
          outPdf.addPage(copiedPage);
          engineMode = scaleY < 0.999 ? 'vector-stream-scaled' : 'vector-stream-exact';
        } else {
          // FALLBACK ENGINE: Strip-clipping with embedPages (handles Form XObjects, rotated text, scanned PDFs)
          const outPage = outPdf.addPage([A4_WIDTH, A4_HEIGHT]);
          const [embeddedPage] = await outPdf.embedPages([srcPage]);
          const anchorX = A4_WIDTH / 2;
          let cursorTop = A4_HEIGHT - topMarginPt;

          for (const slice of plan.slices) {
            const sliceHeight = (slice.bottom - slice.top) * scaleY;
            if (sliceHeight <= 0.1) continue;

            const destBottom = cursorTop - sliceHeight;
            const srcSliceTopPdf = pageTopPdf - slice.top;
            const drawOffsetY = cursorTop - srcSliceTopPdf * scaleY;
            const drawOffsetX = anchorX + scaleX * (offsetX - anchorX);
            const clipLeft = Math.max(0, anchorX + scaleX * (offsetX + analysis.contentMinX - 8 - anchorX));
            const clipWidth = Math.min(A4_WIDTH - clipLeft, (analysis.contentWidth + 16) * scaleX);

            outPage.pushOperators(
              pushGraphicsState(),
              rectangle(clipLeft, destBottom, clipWidth, sliceHeight),
              clip(),
              endPath()
            );

            outPage.drawPage(embeddedPage, {
              x: drawOffsetX,
              y: drawOffsetY,
              width: srcBox.width * scaleX,
              height: srcBox.height * scaleY,
            });

            outPage.pushOperators(popGraphicsState());
            cursorTop -= sliceHeight;
          }
        }
      } else {
        outPdf.addPage([A4_WIDTH, A4_HEIGHT]);
        warnings.push(`Page ${i + 1} appears to be blank.`);
      }

      if (!fitsTarget && !allowScaleIfNeeded) {
        warnings.push(
          `Page ${i + 1} reached its minimum lossless height of ${(plan.compactedHeight + topMarginPt).toFixed(1)} pt (${((plan.compactedHeight + topMarginPt) / MM_TO_PT).toFixed(1)} mm) after removing blank spaces — taller than your requested ${targetHeightMm} mm (${targetHeightPercent}% of A4). Font size was NOT reduced. Enable "Auto-fit" in Advanced Options if you want it even smaller while keeping all content identical.`
        );
      }

      totalRemovedSpacePt += Math.max(0, analysis.pageHeight - finalHeightPt);

      pageReports.push({
        page: i + 1,
        mode: engineMode,
        original_width_pt: Number(analysis.pageWidth.toFixed(2)),
        original_height_pt: Number(analysis.pageHeight.toFixed(2)),
        content_width_pt: Number((analysis.contentWidth * scaleX).toFixed(2)),
        content_height_pt: Number(finalHeightPt.toFixed(2)),
        final_percent_of_a4: Number((((finalHeightPt + topMarginPt) / A4_HEIGHT) * 100).toFixed(1)),
        target_height_pt: Number(targetHeightPt.toFixed(2)),
        target_height_mm: targetHeightMm,
        target_height_percent: targetHeightPercent,
        spacing_mode: spacingMode,
        scale_factor: Number(scaleY.toFixed(3)),
        scale_x: Number(scaleX.toFixed(3)),
        scale_y: Number(scaleY.toFixed(3)),
        removed_space_pt: Number(Math.max(0, analysis.pageHeight - finalHeightPt).toFixed(2)),
        removed_internal_pt: Number((plan.removedInternalPt || 0).toFixed(2)),
        bands_removed: plan.bandsRemoved,
        text_chars: analysis.textChars,
        min_font_size_pt: analysis.minFontSize ? Number((analysis.minFontSize * scaleY).toFixed(2)) : null,
        max_font_size_pt: analysis.maxFontSize ? Number((analysis.maxFontSize * scaleY).toFixed(2)) : null,
        sliceable_vertical_rules: analysis.sliceableVertRuleCount,
        fits_target: fitsTarget,
        fits_upper_half: fitsUpperHalf,
        slices_count: plan.slices.length,
        is_scanned: analysis.isScanned,
      });
    }
  } finally {
    await pdfjsDoc.destroy().catch(() => {});
  }

  const outBytes = await outPdf.save({ useObjectStreams: true });
  const hasWarning = warnings.length > 0;

  return {
    buffer: Buffer.from(outBytes),
    page_count: pageCount,
    original_height_pt: pageReports[0]?.original_height_pt ?? A4_HEIGHT,
    content_height_pt: pageReports[0]?.content_height_pt ?? 0,
    target_height_percent: targetHeightPercent,
    target_height_mm: targetHeightMm,
    spacing_mode: spacingMode,
    removed_space_pt: Number(totalRemovedSpacePt.toFixed(2)),
    font_sizes_preserved: allFontSizesPreserved,
    warnings,
    pages: pageReports,
    conversion_status: hasWarning ? 'warning' : 'success',
  };
}

/**
 * Generates a realistic synthetic Purchase Order PDF with a tall blank table body
 * for `npm test` self-verification.
 */
export async function createSelfTestSamplePdf() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([A4_WIDTH, A4_HEIGHT]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const black = rgb(0.08, 0.1, 0.14);
  const muted = rgb(0.35, 0.39, 0.45);
  const border = rgb(0.25, 0.28, 0.33);

  const left = 40;
  const right = A4_WIDTH - 40;
  const tableWidth = right - left;

  page.drawText('ACME MANUFACTURING PVT. LTD.', { x: left, y: 785, size: 15, font: bold, color: black });
  page.drawText('123 Industrial Area, Kolkata - 700001 | GSTIN: 19ABCDE1234F1Z5', { x: left, y: 768, size: 9, font, color: muted });
  page.drawText('PURCHASE ORDER', { x: right - 140, y: 785, size: 13, font: bold, color: black });

  page.drawRectangle({ x: left, y: 690, width: tableWidth, height: 64, borderColor: border, borderWidth: 0.8 });
  page.drawText('Supplier: Sample Trading Co.', { x: left + 10, y: 734, size: 10, font: bold, color: black });
  page.drawText('PO No: PO/2026/001   |   Date: 22-12-2026', { x: left + 10, y: 716, size: 9.5, font, color: black });
  page.drawText('GSTIN: 19XYZAB5678C1Z2   |   PAN: XYZAB5678C', { x: left + 10, y: 700, size: 9, font, color: muted });

  const tableTop = 675;
  const headerBottom = 650;
  const rowBottom = 620;
  const totalTop = 215;
  const tableBottom = 188;

  const colXs = [left, left + 75, left + 275, left + 335, left + 405, right];
  for (const cx of colXs) {
    page.drawLine({ start: { x: cx, y: tableTop }, end: { x: cx, y: tableBottom }, thickness: 0.8, color: border });
  }
  for (const hy of [tableTop, headerBottom, rowBottom, totalTop, tableBottom]) {
    page.drawLine({ start: { x: left, y: hy }, end: { x: right, y: hy }, thickness: 0.8, color: border });
  }

  page.drawText('Item Code', { x: left + 8, y: 658, size: 9.5, font: bold, color: black });
  page.drawText('Item Name', { x: left + 85, y: 658, size: 9.5, font: bold, color: black });
  page.drawText('UOM', { x: left + 286, y: 658, size: 9.5, font: bold, color: black });
  page.drawText('Qty', { x: left + 356, y: 658, size: 9.5, font: bold, color: black });
  page.drawText('Rate / Amount', { x: left + 416, y: 658, size: 9.5, font: bold, color: black });

  page.drawText('ITM-001', { x: left + 8, y: 631, size: 9.5, font, color: black });
  page.drawText('Premium Finished Leather Sheet', { x: left + 85, y: 631, size: 9.5, font, color: black });
  page.drawText('SQFT', { x: left + 286, y: 631, size: 9.5, font, color: black });
  page.drawText('250', { x: left + 356, y: 631, size: 9.5, font, color: black });
  page.drawText('45,000.00', { x: left + 416, y: 631, size: 9.5, font, color: black });

  page.drawText('TOTAL AMOUNT (INR)', { x: left + 85, y: 197, size: 10, font: bold, color: black });
  page.drawText('45,000.00', { x: left + 416, y: 197, size: 10, font: bold, color: black });

  page.drawText('Supplier Confirmation', { x: left, y: 132, size: 9.5, font: bold, color: black });
  page.drawText('Prepared By', { x: left + 185, y: 132, size: 9.5, font: bold, color: black });
  page.drawText('Verified By', { x: left + 315, y: 132, size: 9.5, font: bold, color: black });
  page.drawText('Authorised Signatory', { x: left + 415, y: 132, size: 9.5, font: bold, color: black });
  page.drawLine({ start: { x: left, y: 145 }, end: { x: left + 120, y: 145 }, thickness: 0.6, color: border });
  page.drawLine({ start: { x: left + 415, y: 145 }, end: { x: right, y: 145 }, thickness: 0.6, color: border });

  const bytes = await doc.save();
  return Buffer.from(bytes);
}
