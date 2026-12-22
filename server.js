import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import { initDatabase, createHistoryRepository } from './database.js';
import { compactPdfToHalfA4, createSelfTestSamplePdf, PdfConversionError } from './pdfProcessor.js';
import { convertAnyFile, FileConversionError } from './fileConverter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = process.env.DATA_DIR || __dirname;
const UPLOADS_DIR = process.env.UPLOADS_DIR || path.join(DATA_DIR, 'uploads');
const CONVERTED_DIR = process.env.CONVERTED_DIR || path.join(DATA_DIR, 'converted');
const DIST_DIR = path.join(__dirname, 'dist');
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB
const MAX_HISTORY_RECORDS = 100;

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(CONVERTED_DIR, { recursive: true });

const args = process.argv.slice(2);
const isDev = args.includes('--dev');
const isSelfTest = args.includes('--self-test');
const portArgIdx = args.indexOf('--port');
const PORT = Number(
  (portArgIdx !== -1 && args[portArgIdx + 1]) || process.env.PORT || 3000
);
const HOST = process.env.HOST || (isDev ? '127.0.0.1' : '0.0.0.0');

function sanitizeFilename(name) {
  const base = path.basename(String(name || 'document.pdf'));
  return base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 180) || 'document.pdf';
}

function makeConvertedDisplayName(originalName) {
  const clean = sanitizeFilename(originalName);
  const parsed = path.parse(clean);
  const stem = (parsed.name || 'document').slice(0, 150);
  return `${stem}_half_page.pdf`;
}

function safeUnlink(dir, filename) {
  if (!filename) return;
  const resolved = path.resolve(dir, path.basename(filename));
  if (!resolved.startsWith(path.resolve(dir) + path.sep)) return;
  try {
    if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
  } catch {}
}

function resolveSafeFile(dir, filename) {
  if (!filename) return null;
  const resolved = path.resolve(dir, path.basename(filename));
  if (!resolved.startsWith(path.resolve(dir) + path.sep)) return null;
  return fs.existsSync(resolved) ? resolved : null;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
  },
});

async function runSelfTest() {
  console.log('Running Half Page PDF Converter self-test…');
  const samplePdf = await createSelfTestSamplePdf();
  const result = await compactPdfToHalfA4(samplePdf, { filename: 'sample-purchase-order.pdf' });

  if (!result.buffer || result.buffer.length === 0) {
    throw new Error('Self-test failed: output PDF buffer is empty.');
  }
  const page = result.pages[0];
  if (!page || page.removed_space_pt < 200) {
    throw new Error(`Self-test failed: expected >=200pt blank space removed, got ${page?.removed_space_pt}`);
  }
  if (!page.fits_upper_half) {
    throw new Error(`Self-test failed: compacted height ${page.content_height_pt}pt exceeded upper half of A4.`);
  }
  if (!result.font_sizes_preserved) {
    throw new Error('Self-test failed: font sizes were not marked preserved.');
  }

  const db = initDatabase(':memory:');
  const repo = createHistoryRepository(db);
  const id = repo.addRecord({
    original_filename: 'sample-purchase-order.pdf',
    converted_filename: 'sample-purchase-order_half_page.pdf',
    stored_original_name: null,
    stored_converted_name: null,
    original_file_size: samplePdf.length,
    converted_file_size: result.buffer.length,
    page_count: result.page_count,
    removed_space_pt: result.removed_space_pt,
    content_height_pt: result.content_height_pt,
    original_height_pt: result.original_height_pt,
    font_sizes_preserved: result.font_sizes_preserved,
    warnings: result.warnings,
    pages: result.pages,
    conversion_status: result.conversion_status,
  });

  const list = repo.list({ search: 'purchase-order' });
  if (list.total !== 1 || list.rows[0].id !== id) {
    throw new Error('Self-test failed: SQLite history insert/search mismatch.');
  }
  repo.deleteById(id);
  if (repo.list().total !== 0) {
    throw new Error('Self-test failed: SQLite history delete mismatch.');
  }
  db.close();

  console.log('PASS: Vector PDF compaction, blank table space removal, font preservation, A4 upper-half layout, SQLite CRUD.');
  console.log(`Sample stats: ${page.original_height_pt.toFixed(1)}pt -> ${page.content_height_pt.toFixed(1)}pt (removed ${page.removed_space_pt.toFixed(1)}pt, ${page.bands_removed} gap(s))`);
}

async function startServer() {
  if (isSelfTest) {
    await runSelfTest();
    return;
  }

  const db = initDatabase(
    process.env.DB_PATH || path.join(DATA_DIR, 'database', 'app.sqlite')
  );
  const historyRepo = createHistoryRepository(db);
  const app = express();

  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  const healthHandler = (_req, res) => {
    res.json({
      status: 'ok',
      engine: 'Node.js + pdf-lib + pdfjs-dist + SQLite',
      database: 'SQLite',
      max_upload_bytes: MAX_UPLOAD_BYTES,
    });
  };
  app.get('/api/health', healthHandler);
  app.get('/healthz', healthHandler);

  app.get('/api/history', (req, res) => {
    try {
      const search = String(req.query.search || '');
      const limit = Number(req.query.limit || 50);
      const offset = Number(req.query.offset || 0);
      res.json(historyRepo.list({ search, limit, offset }));
    } catch (err) {
      console.error('History list error:', err);
      res.status(500).json({ error: 'Failed to read conversion history from SQLite.' });
    }
  });

  app.post('/api/convert', (req, res) => {
    upload.single('file')(req, res, async (uploadErr) => {
      if (uploadErr) {
        if (uploadErr.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({
            error: 'File is too large. Maximum allowed PDF size is 20 MB.',
          });
        }
        return res.status(400).json({
          error: uploadErr.message || 'Invalid file upload.',
        });
      }

      if (!req.file) {
        return res.status(400).json({ error: 'Please select a PDF file to upload.' });
      }

      const originalName = sanitizeFilename(req.file.originalname);
      const inputBuffer = req.file.buffer;

      if (!inputBuffer || inputBuffer.length === 0) {
        return res.status(400).json({ error: 'The uploaded PDF file is empty (0 bytes).' });
      }

      if (!inputBuffer.subarray(0, 1024).includes(Buffer.from('%PDF-'))) {
        return res.status(400).json({ error: 'Invalid PDF file. Please upload a genuine PDF document.' });
      }

      const token = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
      const storedOriginalName = `${token}-original.pdf`;
      const storedConvertedName = `${token}-half-page.pdf`;
      const convertedDisplayName = makeConvertedDisplayName(originalName);

      try {
        fs.writeFileSync(path.join(UPLOADS_DIR, storedOriginalName), inputBuffer);

        const convertOpts = {
          filename: originalName,
          targetHeightPercent: req.body?.target_height_percent ? Number(req.body.target_height_percent) : undefined,
          targetHeightMm: req.body?.target_height_mm ? Number(req.body.target_height_mm) : undefined,
          spacingMode: ['balanced', 'compact', 'tight'].includes(req.body?.spacing_mode)
            ? req.body.spacing_mode
            : 'balanced',
          topMarginMm: req.body?.top_margin_mm ? Number(req.body.top_margin_mm) : undefined,
          allowScaleIfNeeded: req.body?.allow_scale_if_needed !== 'false',
        };

        const result = await compactPdfToHalfA4(inputBuffer, convertOpts);

        fs.writeFileSync(path.join(CONVERTED_DIR, storedConvertedName), result.buffer);

        const historyId = historyRepo.addRecord({
          original_filename: originalName,
          converted_filename: convertedDisplayName,
          stored_original_name: storedOriginalName,
          stored_converted_name: storedConvertedName,
          original_file_size: inputBuffer.length,
          converted_file_size: result.buffer.length,
          page_count: result.page_count,
          removed_space_pt: result.removed_space_pt,
          content_height_pt: result.content_height_pt,
          original_height_pt: result.original_height_pt,
          font_sizes_preserved: result.font_sizes_preserved,
          warnings: result.warnings,
          pages: result.pages,
          error_message: null,
          conversion_status: result.conversion_status,
        });

        // Clean up oldest files beyond MAX_HISTORY_RECORDS
        const pruned = historyRepo.pruneExcess(MAX_HISTORY_RECORDS);
        for (const item of pruned) {
          safeUnlink(UPLOADS_DIR, item.stored_original_name);
          safeUnlink(CONVERTED_DIR, item.stored_converted_name);
        }

        return res.json({
          history_id: historyId,
          original_filename: originalName,
          converted_filename: convertedDisplayName,
          original_file_size: inputBuffer.length,
          converted_file_size: result.buffer.length,
          page_count: result.page_count,
          removed_space_pt: result.removed_space_pt,
          content_height_pt: result.content_height_pt,
          original_height_pt: result.original_height_pt,
          target_height_percent: result.target_height_percent,
          target_height_mm: result.target_height_mm,
          spacing_mode: result.spacing_mode,
          font_sizes_preserved: result.font_sizes_preserved,
          warnings: result.warnings,
          pages: result.pages,
          conversion_status: result.conversion_status,
        });
      } catch (err) {
        safeUnlink(UPLOADS_DIR, storedOriginalName);
        safeUnlink(CONVERTED_DIR, storedConvertedName);

        const statusCode = err instanceof PdfConversionError ? err.statusCode : 500;
        const message =
          err instanceof PdfConversionError
            ? err.message
            : 'PDF conversion failed due to an unexpected processing error.';

        if (!(err instanceof PdfConversionError)) {
          console.error('Conversion error:', err);
        }

        try {
          historyRepo.addRecord({
            original_filename: originalName,
            converted_filename: null,
            stored_original_name: null,
            stored_converted_name: null,
            original_file_size: inputBuffer.length,
            converted_file_size: null,
            page_count: null,
            removed_space_pt: 0,
            content_height_pt: null,
            original_height_pt: null,
            font_sizes_preserved: true,
            warnings: [],
            pages: [],
            error_message: message,
            conversion_status: 'failed',
          });
        } catch (dbErr) {
          console.error('Failed to record failed conversion:', dbErr);
        }

        return res.status(statusCode).json({ error: message });
      }
    });
  });

  app.get('/api/preview/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ error: 'Invalid record ID.' });
    }
    const row = historyRepo.getById(id);
    if (!row || !row.stored_converted_name) {
      return res.status(404).json({ error: 'Converted PDF not found.' });
    }
    const filePath = resolveSafeFile(CONVERTED_DIR, row.stored_converted_name);
    if (!filePath) {
      return res.status(404).json({ error: 'Stored PDF file is no longer available on disk.' });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${encodeURIComponent(row.converted_filename || 'converted.pdf')}"`
    );
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(filePath);
  });

  app.get('/api/download/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ error: 'Invalid record ID.' });
    }
    const row = historyRepo.getById(id);
    if (!row || !row.stored_converted_name) {
      return res.status(404).json({ error: 'Converted PDF not found.' });
    }
    const filePath = resolveSafeFile(CONVERTED_DIR, row.stored_converted_name);
    if (!filePath) {
      return res.status(404).json({ error: 'Stored PDF file is no longer available on disk.' });
    }
    res.download(filePath, row.converted_filename || 'converted_half_page.pdf');
  });

  // Export any converted PDF from history directly to Word (.docx), Excel (.xlsx), or CSV (.csv)
  app.get('/api/export/:id/:format', async (req, res) => {
    const id = Number(req.params.id);
    const format = String(req.params.format || '').toLowerCase();
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ error: 'Invalid record ID.' });
    }
    if (!['docx', 'xlsx', 'csv'].includes(format)) {
      return res.status(400).json({ error: 'Supported export formats: docx, xlsx, csv.' });
    }
    const row = historyRepo.getById(id);
    if (!row || !row.stored_converted_name) {
      return res.status(404).json({ error: 'Converted PDF not found.' });
    }
    const filePath = resolveSafeFile(CONVERTED_DIR, row.stored_converted_name);
    if (!filePath) {
      return res.status(404).json({ error: 'Stored PDF file is no longer available on disk.' });
    }
    try {
      const pdfBuffer = fs.readFileSync(filePath);
      const out = await convertAnyFile(
        pdfBuffer,
        row.converted_filename || 'converted.pdf',
        'application/pdf',
        format
      );
      res.setHeader('Content-Type', out.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(out.filename)}"`);
      if (out.notes?.length) {
        res.setHeader('X-Converter-Note', encodeURIComponent(out.notes.join(' ')));
      }
      res.send(out.buffer);
    } catch (err) {
      const code = err instanceof FileConversionError ? err.statusCode : 500;
      res.status(code).json({ error: err.message || 'Export failed.' });
    }
  });

  // Universal file converter: PDF, Word (.docx), Excel (.xlsx/.xls), CSV, TXT, PNG/JPG -> PDF / DOCX / XLSX / CSV
  app.post('/api/universal-convert', (req, res) => {
    upload.single('file')(req, res, async (uploadErr) => {
      if (uploadErr) {
        if (uploadErr.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({ error: 'File is too large. Maximum allowed size is 20 MB.' });
        }
        return res.status(400).json({ error: uploadErr.message || 'Invalid file upload.' });
      }
      if (!req.file) {
        return res.status(400).json({ error: 'Please select a file to convert.' });
      }
      const targetFormat = String(req.body?.target_format || '').toLowerCase();
      try {
        const out = await convertAnyFile(
          req.file.buffer,
          sanitizeFilename(req.file.originalname),
          req.file.mimetype,
          targetFormat
        );
        res.setHeader('Content-Type', out.contentType);
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(out.filename)}"`);
        if (out.notes?.length) {
          res.setHeader('X-Converter-Note', encodeURIComponent(out.notes.join(' ')));
        }
        res.send(out.buffer);
      } catch (err) {
        const code = err instanceof FileConversionError ? err.statusCode : 500;
        if (!(err instanceof FileConversionError)) console.error('Universal convert error:', err);
        res.status(code).json({ error: err.message || 'File conversion failed.' });
      }
    });
  });

  app.delete('/api/history/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ error: 'Invalid record ID.' });
    }
    const deleted = historyRepo.deleteById(id);
    if (!deleted) {
      return res.status(404).json({ error: 'History record not found.' });
    }
    safeUnlink(UPLOADS_DIR, deleted.stored_original_name);
    safeUnlink(CONVERTED_DIR, deleted.stored_converted_name);
    res.json({ ok: true });
  });

  app.delete('/api/history', (_req, res) => {
    const files = historyRepo.clearAll();
    for (const f of files) {
      safeUnlink(UPLOADS_DIR, f.stored_original_name);
      safeUnlink(CONVERTED_DIR, f.stored_converted_name);
    }
    res.json({ ok: true });
  });

  // Serve React app (Vite dev middleware in dev mode, static dist/ in production)
  if (isDev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      root: __dirname,
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(DIST_DIR)) {
    app.use(express.static(DIST_DIR));
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      res.sendFile(path.join(DIST_DIR, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => {
      res.type('text/plain').send('Frontend not built yet. Run "npm run build" or start with "npm run dev".');
    });
  }

  const server = app.listen(PORT, HOST, () => {
    const displayHost = HOST === '0.0.0.0' ? 'localhost' : HOST;
    console.log('');
    console.log('====================================================');
    console.log('  Half Page PDF Converter (Developed by Ratan Kumar Majhi (Leather Junction))');
    console.log(`  URL: http://${displayHost}:${PORT}`);
    console.log(`  Mode: ${isDev ? 'Development (Vite HMR)' : 'Production'}`);
    console.log('  Database: SQLite (database/app.sqlite)');
    console.log('  PDF Engine: pdf-lib + pdfjs-dist (pure Node.js)');
    console.log('====================================================');
    console.log('');
  });

  // Recommended timeouts for Node.js behind Render's reverse proxy (prevents 502 errors)
  server.keepAliveTimeout = 120000;
  server.headersTimeout = 121000;

  const shutdown = () => {
    server.close(() => {
      try {
        db.close();
      } catch {}
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2500).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer().catch((err) => {
  console.error('Fatal server error:', err);
  process.exit(1);
});
