import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_DB_DIR = path.join(__dirname, 'database');
const DEFAULT_DB_PATH = process.env.DB_PATH || path.join(DEFAULT_DB_DIR, 'app.sqlite');

export function initDatabase(dbPath = DEFAULT_DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS conversion_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      original_filename TEXT NOT NULL,
      converted_filename TEXT,
      stored_original_name TEXT,
      stored_converted_name TEXT,
      original_file_size INTEGER NOT NULL,
      converted_file_size INTEGER,
      page_count INTEGER,
      removed_space_pt REAL DEFAULT 0,
      content_height_pt REAL,
      original_height_pt REAL,
      font_sizes_preserved INTEGER DEFAULT 1,
      warnings_json TEXT DEFAULT '[]',
      pages_json TEXT DEFAULT '[]',
      error_message TEXT,
      conversion_date DATETIME DEFAULT (datetime('now')),
      conversion_status TEXT NOT NULL CHECK(conversion_status IN ('success', 'warning', 'failed'))
    );

    CREATE INDEX IF NOT EXISTS idx_conversion_history_date
      ON conversion_history(conversion_date DESC);
    CREATE INDEX IF NOT EXISTS idx_conversion_history_status
      ON conversion_history(conversion_status);
  `);

  return db;
}

export function createHistoryRepository(db) {
  const insertStmt = db.prepare(`
    INSERT INTO conversion_history (
      original_filename,
      converted_filename,
      stored_original_name,
      stored_converted_name,
      original_file_size,
      converted_file_size,
      page_count,
      removed_space_pt,
      content_height_pt,
      original_height_pt,
      font_sizes_preserved,
      warnings_json,
      pages_json,
      error_message,
      conversion_date,
      conversion_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listStmt = db.prepare(`
    SELECT *
    FROM conversion_history
    WHERE instr(lower(original_filename), lower(?)) > 0
       OR instr(lower(COALESCE(converted_filename, '')), lower(?)) > 0
    ORDER BY id DESC
    LIMIT ? OFFSET ?
  `);

  const countStmt = db.prepare(`
    SELECT COUNT(*) AS total
    FROM conversion_history
    WHERE instr(lower(original_filename), lower(?)) > 0
       OR instr(lower(COALESCE(converted_filename, '')), lower(?)) > 0
  `);

  const getByIdStmt = db.prepare(`
    SELECT * FROM conversion_history WHERE id = ?
  `);

  const deleteByIdStmt = db.prepare(`
    DELETE FROM conversion_history WHERE id = ?
  `);

  const clearStmt = db.prepare(`
    DELETE FROM conversion_history
  `);

  const listAllFilesStmt = db.prepare(`
    SELECT id, stored_original_name, stored_converted_name FROM conversion_history
  `);

  const oldestStmt = db.prepare(`
    SELECT id, stored_original_name, stored_converted_name
    FROM conversion_history
    ORDER BY id DESC
    LIMIT -1 OFFSET ?
  `);

  function hydrate(row) {
    if (!row) return null;
    let warnings = [];
    let pages = [];
    try {
      warnings = JSON.parse(row.warnings_json || '[]');
    } catch {
      warnings = [];
    }
    try {
      pages = JSON.parse(row.pages_json || '[]');
    } catch {
      pages = [];
    }
    return {
      id: row.id,
      original_filename: row.original_filename,
      converted_filename: row.converted_filename,
      stored_original_name: row.stored_original_name,
      stored_converted_name: row.stored_converted_name,
      original_file_size: row.original_file_size,
      converted_file_size: row.converted_file_size,
      page_count: row.page_count,
      removed_space_pt: row.removed_space_pt,
      content_height_pt: row.content_height_pt,
      original_height_pt: row.original_height_pt,
      font_sizes_preserved: Boolean(row.font_sizes_preserved),
      warnings,
      pages,
      error_message: row.error_message,
      conversion_date: row.conversion_date,
      conversion_status: row.conversion_status,
    };
  }

  return {
    addRecord(entry) {
      const nowIso = new Date().toISOString();
      const result = insertStmt.run(
        entry.original_filename,
        entry.converted_filename ?? null,
        entry.stored_original_name ?? null,
        entry.stored_converted_name ?? null,
        entry.original_file_size,
        entry.converted_file_size ?? null,
        entry.page_count ?? null,
        entry.removed_space_pt ?? 0,
        entry.content_height_pt ?? null,
        entry.original_height_pt ?? null,
        entry.font_sizes_preserved === false ? 0 : 1,
        JSON.stringify(entry.warnings || []),
        JSON.stringify(entry.pages || []),
        entry.error_message ?? null,
        nowIso,
        entry.conversion_status
      );
      return Number(result.lastInsertRowid);
    },

    list({ search = '', limit = 25, offset = 0 } = {}) {
      const q = String(search || '').slice(0, 200);
      const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25));
      const safeOffset = Math.max(0, Number(offset) || 0);
      const total = Number(countStmt.get(q, q).total);
      const rows = listStmt.all(q, q, safeLimit, safeOffset).map(hydrate);
      return { total, rows };
    },

    getById(id) {
      return hydrate(getByIdStmt.get(Number(id)));
    },

    deleteById(id) {
      const existing = this.getById(id);
      if (!existing) return null;
      deleteByIdStmt.run(Number(id));
      return existing;
    },

    clearAll() {
      const files = listAllFilesStmt.all();
      clearStmt.run();
      return files;
    },

    pruneExcess(maxRecords = 100) {
      const rows = oldestStmt.all(maxRecords);
      for (const row of rows) {
        deleteByIdStmt.run(row.id);
      }
      return rows;
    },
  };
}
