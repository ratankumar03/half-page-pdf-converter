import path from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as XLSX from 'xlsx';
import mammoth from 'mammoth';
import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  Table,
  TableRow,
  TableCell,
  WidthType,
  BorderStyle,
  HeadingLevel,
  ImageRun,
  ShadingType,
} from 'docx';

const A4_WIDTH = (210 * 72) / 25.4;
const A4_HEIGHT = (297 * 72) / 25.4;

export class FileConversionError extends Error {
  constructor(message, statusCode = 422) {
    super(message);
    this.name = 'FileConversionError';
    this.statusCode = statusCode;
  }
}

export function detectFileKind(filename = '', mime = '') {
  const ext = path.extname(String(filename)).toLowerCase().replace('.', '');
  const m = String(mime).toLowerCase();
  if (ext === 'pdf' || m === 'application/pdf') return 'pdf';
  if (ext === 'docx' || m.includes('wordprocessingml')) return 'docx';
  if (ext === 'xlsx' || ext === 'xls' || m.includes('spreadsheetml') || m.includes('ms-excel')) return 'xlsx';
  if (ext === 'csv' || m === 'text/csv') return 'csv';
  if (ext === 'txt' || m === 'text/plain') return 'txt';
  if (['png', 'jpg', 'jpeg', 'webp'].includes(ext) || m.startsWith('image/')) return 'image';
  return 'unknown';
}

function makeSafeWinAnsi(text) {
  return String(text ?? '')
    .replace(/\u20B9/g, 'Rs.')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .replace(/\t/g, '    ')
    .replace(/[^\x20-\x7E\xA1-\xFF]/g, ' ');
}

function wrapTextToWidth(text, font, size, maxWidth) {
  const safe = makeSafeWinAnsi(text);
  if (!safe.trim()) return [''];
  const words = safe.split(/\s+/);
  const lines = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      // Hard-split very long words
      let rest = word;
      while (font.widthOfTextAtSize(rest, size) > maxWidth && rest.length > 1) {
        let cut = rest.length - 1;
        while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > maxWidth) cut--;
        lines.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      current = rest;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Extract row-grouped text lines and column arrays from a PDF buffer using pdfjs-dist.
 */
async function extractFromPdf(buffer) {
  let doc;
  try {
    doc = await pdfjsLib.getDocument({
      data: Uint8Array.from(buffer),
      verbosity: 0,
      isEvalSupported: false,
    }).promise;
  } catch (err) {
    if (err?.name === 'PasswordException') {
      throw new FileConversionError('This PDF is password-protected. Please unlock it first.', 422);
    }
    throw new FileConversionError('Unable to read this PDF file. It may be corrupted.', 422);
  }

  const allRows = [];
  const allLines = [];
  const pageCount = doc.numPages;

  try {
    for (let p = 1; p <= pageCount; p++) {
      const page = await doc.getPage(p);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      const items = [];

      for (const it of tc.items || []) {
        if (!it.str || !it.str.trim()) continue;
        const x = it.transform[4];
        const y = vp.height - it.transform[5];
        items.push({ x, y, w: it.width || 0, str: it.str.trim() });
      }

      // Group items by similar Y baseline
      items.sort((a, b) => a.y - b.y || a.x - b.x);
      const yGroups = [];
      for (const item of items) {
        const lastGroup = yGroups[yGroups.length - 1];
        if (lastGroup && Math.abs(lastGroup.y - item.y) <= 4.5) {
          lastGroup.items.push(item);
          lastGroup.y = (lastGroup.y * (lastGroup.items.length - 1) + item.y) / lastGroup.items.length;
        } else {
          yGroups.push({ y: item.y, items: [item] });
        }
      }

      if (pageCount > 1) {
        allRows.push([`--- Page ${p} ---`]);
        allLines.push(`--- Page ${p} ---`);
      }

      for (const group of yGroups) {
        group.items.sort((a, b) => a.x - b.x);
        // Merge items that are very close horizontally into one cell
        const cells = [];
        for (const it of group.items) {
          const prev = cells[cells.length - 1];
          if (prev && it.x - (prev.x + prev.w) < 10) {
            prev.str += ' ' + it.str;
            prev.w = Math.max(prev.w, it.x + it.w - prev.x);
          } else {
            cells.push({ x: it.x, w: it.w, str: it.str });
          }
        }
        allRows.push(cells.map((c) => c.str));
        allLines.push(cells.map((c) => c.str).join('   '));
      }
    }
  } finally {
    await doc.destroy().catch(() => {});
  }

  return {
    kind: 'pdf',
    rows: allRows.length ? allRows : [['']],
    lines: allLines,
    isTabular: allRows.some((r) => r.length >= 2),
    text: allLines.join('\n'),
  };
}

function stripHtmlTags(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/<[^>]+>/g, '')
    .trim();
}

async function extractFromDocx(buffer) {
  try {
    const htmlRes = await mammoth.convertToHtml({ buffer });
    const html = htmlRes.value || '';
    const rows = [];
    const lines = [];

    // Pull tables and paragraphs cleanly in document order
    const blockRegex = /<(table|p|h[1-6]|li)[^>]*>([\s\S]*?)<\/\1>/gi;
    let match;
    while ((match = blockRegex.exec(html)) !== null) {
      const tag = match[1].toLowerCase();
      const inner = match[2];
      if (tag === 'table') {
        const trRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
        let tr;
        while ((tr = trRegex.exec(inner)) !== null) {
          const cells = [];
          const tdRegex = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
          let td;
          while ((td = tdRegex.exec(tr[1])) !== null) {
            cells.push(stripHtmlTags(td[1]).replace(/\s+/g, ' '));
          }
          if (cells.length) {
            rows.push(cells);
            lines.push(cells.join('   '));
          }
        }
      } else {
        const text = stripHtmlTags(inner);
        if (text) {
          for (const sub of text.split(/\r?\n/)) {
            const clean = sub.trim();
            if (clean) {
              rows.push([clean]);
              lines.push(clean);
            }
          }
        }
      }
    }

    if (rows.length === 0) {
      const raw = await mammoth.extractRawText({ buffer });
      for (const line of String(raw.value || '').split(/\r?\n/)) {
        const clean = line.trim();
        if (clean) {
          rows.push([clean]);
          lines.push(clean);
        }
      }
    }

    return {
      kind: 'docx',
      rows: rows.length ? rows : [['']],
      lines,
      isTabular: rows.some((r) => r.length >= 2),
      text: lines.join('\n'),
    };
  } catch {
    throw new FileConversionError('Unable to read this Word (.docx) file. Ensure it is a valid .docx document.', 422);
  }
}

function extractFromSpreadsheet(buffer, kind) {
  try {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const firstSheetName = wb.SheetNames[0];
    if (!firstSheetName) {
      throw new FileConversionError('This spreadsheet contains no sheets.', 422);
    }

    const sheets = [];
    let primaryRows = [];
    const lines = [];

    for (const sheetName of wb.SheetNames) {
      const ws = wb.Sheets[sheetName];
      const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', blankrows: false });
      const cleanRows = aoa.map((r) => r.map((v) => String(v ?? '').trim()));
      sheets.push({ name: sheetName, rows: cleanRows });
      if (primaryRows.length === 0) primaryRows = cleanRows;
      if (wb.SheetNames.length > 1) lines.push(`--- Sheet: ${sheetName} ---`);
      for (const r of cleanRows) lines.push(r.join('   '));
    }

    return {
      kind,
      sheets,
      rows: primaryRows.length ? primaryRows : [['']],
      lines,
      isTabular: true,
      text: lines.join('\n'),
    };
  } catch (err) {
    if (err instanceof FileConversionError) throw err;
    throw new FileConversionError('Unable to read this spreadsheet file. Please check the file format.', 422);
  }
}

function extractFromText(buffer) {
  const text = buffer.toString('utf8');
  const lines = text.split(/\r?\n/);
  const rows = lines.map((line) => {
    if (line.includes('\t')) return line.split('\t').map((c) => c.trim());
    return [line];
  });
  return {
    kind: 'txt',
    rows: rows.length ? rows : [['']],
    lines,
    isTabular: rows.some((r) => r.length >= 2),
    text,
  };
}

function normalizeRows(rows) {
  const maxCols = Math.max(1, ...rows.map((r) => r.length));
  return {
    maxCols,
    rows: rows.map((r) => {
      const copy = [...r];
      while (copy.length < maxCols) copy.push('');
      return copy;
    }),
  };
}

async function generatePdfFromImage(buffer, filename) {
  const doc = await PDFDocument.create();
  const ext = path.extname(filename).toLowerCase();
  let img;
  try {
    if (ext === '.png') {
      img = await doc.embedPng(buffer);
    } else if (ext === '.jpg' || ext === '.jpeg') {
      img = await doc.embedJpg(buffer);
    } else {
      throw new FileConversionError(
        'For WebP images, please convert via the browser image mode or upload PNG/JPG.',
        422
      );
    }
  } catch (err) {
    if (err instanceof FileConversionError) throw err;
    throw new FileConversionError('Unable to embed image into PDF. Ensure it is a valid PNG or JPG file.', 422);
  }

  const margin = 24;
  const maxW = A4_WIDTH - margin * 2;
  const maxH = A4_HEIGHT - margin * 2;
  const scale = Math.min(maxW / img.width, maxH / img.height, 1);
  const drawW = img.width * scale;
  const drawH = img.height * scale;

  const page = doc.addPage([A4_WIDTH, A4_HEIGHT]);
  page.drawImage(img, {
    x: (A4_WIDTH - drawW) / 2,
    y: A4_HEIGHT - margin - drawH,
    width: drawW,
    height: drawH,
  });

  return Buffer.from(await doc.save());
}

async function generatePdfFromStructured(data, title) {
  const doc = await PDFDocument.create();
  doc.setTitle(title || 'Converted Document');
  doc.setProducer('Half Page PDF Converter (Developed by Ratan Kumar Majhi (Leather Junction))');

  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const margin = 32;
  const contentW = A4_WIDTH - margin * 2;
  let page = doc.addPage([A4_WIDTH, A4_HEIGHT]);
  let y = A4_HEIGHT - margin;

  const ensureSpace = (needed) => {
    if (y - needed < margin) {
      page = doc.addPage([A4_WIDTH, A4_HEIGHT]);
      y = A4_HEIGHT - margin;
    }
  };

  if (data.isTabular && data.rows.length > 0) {
    const { maxCols, rows } = normalizeRows(data.rows);
    const cols = Math.min(maxCols, 14);
    const colW = contentW / cols;
    const fontSize = cols > 8 ? 7 : cols > 5 ? 8 : 9;
    const lineH = fontSize + 3.5;

    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const row = rows[rIdx].slice(0, cols);
      const cellLines = row.map((cell) =>
        wrapTextToWidth(cell, rIdx === 0 ? bold : font, fontSize, colW - 8)
      );
      const maxLines = Math.max(1, ...cellLines.map((l) => l.length));
      const rowH = Math.max(18, maxLines * lineH + 7);

      ensureSpace(rowH);

      const rowBottom = y - rowH;
      if (rIdx === 0) {
        page.drawRectangle({
          x: margin,
          y: rowBottom,
          width: contentW,
          height: rowH,
          color: rgb(0.93, 0.96, 1),
          borderColor: rgb(0.75, 0.82, 0.93),
          borderWidth: 0.6,
        });
      } else {
        page.drawRectangle({
          x: margin,
          y: rowBottom,
          width: contentW,
          height: rowH,
          color: rIdx % 2 === 0 ? rgb(0.985, 0.99, 1) : rgb(1, 1, 1),
          borderColor: rgb(0.82, 0.86, 0.92),
          borderWidth: 0.5,
        });
      }

      for (let c = 0; c < cols; c++) {
        const cellX = margin + c * colW;
        if (c > 0) {
          page.drawLine({
            start: { x: cellX, y },
            end: { x: cellX, y: rowBottom },
            thickness: 0.4,
            color: rgb(0.82, 0.86, 0.92),
          });
        }
        const activeFont = rIdx === 0 ? bold : font;
        let ty = y - fontSize - 4;
        for (const ln of cellLines[c]) {
          page.drawText(ln, {
            x: cellX + 4,
            y: ty,
            size: fontSize,
            font: activeFont,
            color: rIdx === 0 ? rgb(0.11, 0.22, 0.48) : rgb(0.08, 0.11, 0.16),
          });
          ty -= lineH;
        }
      }

      y = rowBottom;
    }
  } else {
    const fontSize = 10;
    const lineH = 14.5;
    for (const line of data.lines || []) {
      const wrapped = wrapTextToWidth(line, font, fontSize, contentW);
      for (const wl of wrapped) {
        ensureSpace(lineH);
        page.drawText(wl, {
          x: margin,
          y: y - fontSize,
          size: fontSize,
          font,
          color: rgb(0.08, 0.11, 0.16),
        });
        y -= lineH;
      }
    }
  }

  return Buffer.from(await doc.save());
}

async function generateDocxFromImage(buffer, filename) {
  const ext = path.extname(filename).toLowerCase().replace('.', '');
  const type = ext === 'png' ? 'png' : 'jpg';
  const doc = new Document({
    sections: [
      {
        children: [
          new Paragraph({
            children: [
              new ImageRun({
                data: buffer,
                type,
                transformation: {
                  width: 580,
                  height: 420,
                },
              }),
            ],
          }),
        ],
      },
    ],
  });
  return Packer.toBuffer(doc);
}

async function generateDocxFromStructured(data, title) {
  const children = [];

  if (title) {
    children.push(
      new Paragraph({
        text: title,
        heading: HeadingLevel.HEADING_2,
        spacing: { after: 180 },
      })
    );
  }

  if (data.isTabular && data.rows.length > 0) {
    const { maxCols, rows } = normalizeRows(data.rows);
    const cols = Math.min(maxCols, 15);
    const tableBorder = {
      top: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
      left: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
      right: { style: BorderStyle.SINGLE, size: 4, color: 'CBD5E1' },
    };

    const tableRows = rows.map((r, rIdx) =>
      new TableRow({
        children: r.slice(0, cols).map(
          (cellText) =>
            new TableCell({
              borders: tableBorder,
              shading:
                rIdx === 0
                  ? { type: ShadingType.CLEAR, color: 'auto', fill: 'EFF6FF' }
                  : undefined,
              children: [
                new Paragraph({
                  children: [
                    new TextRun({
                      text: String(cellText ?? ''),
                      bold: rIdx === 0,
                      size: 18,
                      font: 'Calibri',
                    }),
                  ],
                }),
              ],
            })
        ),
      })
    );

    children.push(
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: tableRows,
      })
    );
  } else {
    for (const line of data.lines || []) {
      children.push(
        new Paragraph({
          children: [new TextRun({ text: line, size: 20, font: 'Calibri' })],
          spacing: { after: 80 },
        })
      );
    }
  }

  const doc = new Document({
    sections: [{ children }],
  });

  return Packer.toBuffer(doc);
}

function generateExcelOrCsv(data, targetFormat) {
  const wb = XLSX.utils.book_new();
  const sheetData = data.sheets?.length
    ? data.sheets
    : [{ name: 'Sheet1', rows: data.rows?.length ? data.rows : [['']] }];

  for (const s of sheetData) {
    const safeName = String(s.name || 'Sheet1').replace(/[\\/?*[\]:]/g, '_').slice(0, 31) || 'Sheet1';
    const ws = XLSX.utils.aoa_to_sheet(s.rows.length ? s.rows : [['']]);
    // Set reasonable auto column widths
    const colWidths = [];
    for (const row of s.rows) {
      row.forEach((cell, i) => {
        const len = String(cell ?? '').length;
        colWidths[i] = Math.min(50, Math.max(colWidths[i] || 10, len + 3));
      });
    }
    ws['!cols'] = colWidths.map((wch) => ({ wch }));
    XLSX.utils.book_append_sheet(wb, ws, safeName);
  }

  if (targetFormat === 'csv') {
    const firstWs = wb.Sheets[wb.SheetNames[0]];
    const csv = XLSX.utils.sheet_to_csv(firstWs);
    return Buffer.from('\uFEFF' + csv, 'utf8');
  }
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

export async function convertAnyFile(buffer, originalFilename, mimeType, targetFormat) {
  if (!buffer || buffer.length === 0) {
    throw new FileConversionError('Uploaded file is empty.', 400);
  }

  const target = String(targetFormat || '').toLowerCase();
  if (!['pdf', 'docx', 'xlsx', 'csv'].includes(target)) {
    throw new FileConversionError(`Unsupported target format: ${targetFormat}`, 400);
  }

  const sourceKind = detectFileKind(originalFilename, mimeType);
  if (sourceKind === 'unknown') {
    throw new FileConversionError(
      'Unsupported input file type. Supported: PDF, Word (.docx), Excel (.xlsx/.xls), CSV, TXT, PNG, JPG, WebP.',
      400
    );
  }

  const stem = path.parse(path.basename(originalFilename || 'document')).name.slice(0, 140) || 'document';
  const extMap = { pdf: 'pdf', docx: 'docx', xlsx: 'xlsx', csv: 'csv' };
  const mimeMap = {
    pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    csv: 'text/csv; charset=utf-8',
  };

  let outputBuffer;
  let notes = [];

  if (sourceKind === 'image') {
    if (target === 'pdf') {
      outputBuffer = await generatePdfFromImage(buffer, originalFilename);
    } else if (target === 'docx') {
      outputBuffer = await generateDocxFromImage(buffer, originalFilename);
    } else {
      throw new FileConversionError(
        'Direct Image → Excel/CSV requires OCR text recognition. Please upload a PDF, Word, Excel, CSV, or TXT file for spreadsheet export.',
        422
      );
    }
  } else {
    let structured;
    if (sourceKind === 'pdf') structured = await extractFromPdf(buffer);
    else if (sourceKind === 'docx') structured = await extractFromDocx(buffer);
    else if (sourceKind === 'xlsx' || sourceKind === 'csv') structured = extractFromSpreadsheet(buffer, sourceKind);
    else structured = extractFromText(buffer);

    if (target === 'pdf') {
      outputBuffer = await generatePdfFromStructured(structured, stem);
    } else if (target === 'docx') {
      outputBuffer = await generateDocxFromStructured(structured, stem);
    } else {
      outputBuffer = generateExcelOrCsv(structured, target);
    }

    if (sourceKind === 'pdf' && structured.text.trim().length === 0) {
      notes.push('No selectable text was found in this PDF (it may be a scanned image). Try exporting as PNG/JPG instead.');
    }
  }

  return {
    buffer: outputBuffer,
    filename: `${stem}.${extMap[target]}`,
    contentType: mimeMap[target],
    sourceKind,
    targetFormat: target,
    notes,
  };
}
