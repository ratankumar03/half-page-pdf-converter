import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Download,
  ExternalLink,
  Eye,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  FileType2,
  History,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  RotateCcw,
  Scissors,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Type,
  UploadCloud,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import FileConverter from './FileConverter.jsx';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const PT_TO_MM = 25.4 / 72;
const A4_HEIGHT_MM = 297;

const SIZE_PRESETS = [
  { id: 'half', label: 'Half A4', percent: 50, desc: '148.5 mm' },
  { id: 'compact', label: 'Compact', percent: 42, desc: '124.7 mm' },
  { id: 'small', label: 'Small', percent: 35, desc: '104.0 mm' },
  { id: 'mini', label: 'Mini', percent: 28, desc: '83.2 mm' },
  { id: 'quarter', label: 'Quarter', percent: 25, desc: '74.3 mm' },
];

const SPACING_MODES = [
  { id: 'balanced', label: 'Balanced', hint: 'Clean natural padding' },
  { id: 'compact', label: 'Compact', hint: 'Tighter row gaps' },
  { id: 'tight', label: 'Extra Tight', hint: 'Maximum compaction' },
];

function formatBytes(bytes) {
  if (bytes == null || Number.isNaN(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatPtMm(pt) {
  if (pt == null || Number.isNaN(pt)) return '—';
  return `${(pt * PT_TO_MM).toFixed(1)} mm`;
}

function formatDate(iso) {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    return d.toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function PdfCanvasViewer({
  source,
  pageNumber,
  zoom,
  showHalfGuide,
  guidePercent = 50,
  emptyIcon,
  emptyText,
}) {
  const canvasRef = useRef(null);
  const renderTaskRef = useRef(null);
  const [status, setStatus] = useState('idle');
  const [errorMsg, setErrorMsg] = useState('');
  const [pdfDoc, setPdfDoc] = useState(null);

  useEffect(() => {
    let cancelled = false;
    let loadedDoc = null;

    if (!source) {
      setPdfDoc(null);
      setStatus('idle');
      setErrorMsg('');
      return undefined;
    }

    setStatus('loading');
    setErrorMsg('');

    const load = async () => {
      try {
        const loadingTask =
          typeof source === 'string'
            ? pdfjsLib.getDocument({ url: source })
            : pdfjsLib.getDocument({ data: source.slice(0) });
        loadedDoc = await loadingTask.promise;
        if (cancelled) {
          loadedDoc.destroy();
          return;
        }
        setPdfDoc(loadedDoc);
      } catch (err) {
        if (!cancelled) {
          setPdfDoc(null);
          setStatus('error');
          setErrorMsg(err?.message || 'Unable to render PDF preview.');
        }
      }
    };

    load();
    return () => {
      cancelled = true;
      if (loadedDoc) {
        loadedDoc.destroy().catch(() => {});
      }
    };
  }, [source]);

  useEffect(() => {
    if (!pdfDoc || !canvasRef.current) return undefined;
    let cancelled = false;

    const renderPage = async () => {
      try {
        if (renderTaskRef.current) {
          try {
            renderTaskRef.current.cancel();
          } catch {}
        }

        const safePage = Math.max(1, Math.min(pdfDoc.numPages, pageNumber));
        const page = await pdfDoc.getPage(safePage);
        if (cancelled) return;

        const baseScale = 0.85;
        const cssScale = baseScale * zoom;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: cssScale * dpr });
        const displayViewport = page.getViewport({ scale: cssScale });

        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.floor(displayViewport.width)}px`;
        canvas.style.height = `${Math.floor(displayViewport.height)}px`;

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        const task = page.render({ canvasContext: ctx, viewport });
        renderTaskRef.current = task;
        await task.promise;
        if (!cancelled) setStatus('ready');
      } catch (err) {
        if (err?.name !== 'RenderingCancelledException' && !cancelled) {
          setStatus('error');
          setErrorMsg('Failed to render this PDF page.');
        }
      }
    };

    renderPage();
    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {}
      }
    };
  }, [pdfDoc, pageNumber, zoom]);

  if (!source) {
    return (
      <div className="preview-empty">
        {emptyIcon}
        <span>{emptyText}</span>
      </div>
    );
  }

  if (status === 'error') {
    return (
      <div className="preview-empty">
        <AlertCircle size={36} color="#dc2626" />
        <span style={{ color: '#991b1b', fontWeight: 500 }}>{errorMsg}</span>
      </div>
    );
  }

  return (
    <div style={{ position: 'relative' }}>
      {status === 'loading' && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'grid',
            placeItems: 'center',
            background: 'rgba(255,255,255,0.8)',
            zIndex: 2,
            borderRadius: 4,
          }}
        >
          <Loader2 size={26} className="anim-spin" color="#2563eb" />
        </div>
      )}
      <div className="pdf-canvas-wrapper">
        <canvas ref={canvasRef} />
        {showHalfGuide && (
          <div className="half-page-guide" style={{ top: `${guidePercent}%` }}>
            <span>
              {guidePercent}% A4 ({((A4_HEIGHT_MM * guidePercent) / 100).toFixed(1)} mm)
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

export default function App() {
  const fileInputRef = useRef(null);
  const previewRef = useRef(null);

  const [activeTab, setActiveTab] = useState('half-page');
  const [health, setHealth] = useState({ ok: false, checked: false });
  const [selectedFile, setSelectedFile] = useState(null);
  const [originalBytes, setOriginalBytes] = useState(null);
  const [originalPageCount, setOriginalPageCount] = useState(1);

  const [isDragging, setIsDragging] = useState(false);
  const [isConverting, setIsConverting] = useState(false);
  const [conversionResult, setConversionResult] = useState(null);
  const [convertedUrl, setConvertedUrl] = useState('');
  const [convertedPageCount, setConvertedPageCount] = useState(1);

  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(1);
  const [pageNumber, setPageNumber] = useState(1);
  const [showHalfGuide, setShowHalfGuide] = useState(true);

  // Advanced compaction size controls
  const [showAdvanced, setShowAdvanced] = useState(true);
  const [targetPercent, setTargetPercent] = useState(50);
  const [spacingMode, setSpacingMode] = useState('balanced');
  const [topMarginMm, setTopMarginMm] = useState(4);
  const [allowScaleIfNeeded, setAllowScaleIfNeeded] = useState(true);

  const targetMm = Number(((A4_HEIGHT_MM * targetPercent) / 100).toFixed(1));

  const [history, setHistory] = useState([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historySearch, setHistorySearch] = useState('');
  const [historyLoading, setHistoryLoading] = useState(false);

  const [modalPreview, setModalPreview] = useState(null);

  const fetchHealth = useCallback(async () => {
    try {
      const res = await fetch('/api/health');
      const data = await res.json();
      setHealth({ ok: res.ok && data.status === 'ok', checked: true, info: data });
    } catch {
      setHealth({ ok: false, checked: true });
    }
  }, []);

  const fetchHistory = useCallback(async (search = '') => {
    setHistoryLoading(true);
    try {
      const params = new URLSearchParams({ search, limit: '50' });
      const res = await fetch(`/api/history?${params.toString()}`);
      if (!res.ok) throw new Error('Could not load conversion history.');
      const data = await res.json();
      setHistory(data.rows || []);
      setHistoryTotal(data.total || 0);
    } catch {
      setHistory([]);
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchHealth();
    fetchHistory('');
  }, [fetchHealth, fetchHistory]);

  useEffect(() => {
    const timer = setTimeout(() => {
      fetchHistory(historySearch);
    }, 220);
    return () => clearTimeout(timer);
  }, [historySearch, fetchHistory]);

  const validateAndSelectFile = async (file) => {
    setError('');
    setConversionResult(null);
    setConvertedUrl('');
    setPageNumber(1);
    setZoom(1);

    if (!file) return;

    const looksPdf =
      file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    if (!looksPdf) {
      setSelectedFile(null);
      setOriginalBytes(null);
      setError('Invalid file format. Please upload a PDF (.pdf) document only.');
      return;
    }

    if (file.size === 0) {
      setSelectedFile(null);
      setOriginalBytes(null);
      setError('The selected PDF file is empty (0 bytes).');
      return;
    }

    if (file.size > MAX_FILE_BYTES) {
      setSelectedFile(null);
      setOriginalBytes(null);
      setError(`File is too large (${formatBytes(file.size)}). Maximum allowed size is 20 MB.`);
      return;
    }

    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      // Quick signature check
      const headerSlice = new TextDecoder('latin1').decode(buf.subarray(0, 1024));
      if (!headerSlice.includes('%PDF-')) {
        setSelectedFile(null);
        setOriginalBytes(null);
        setError('This file does not appear to be a valid PDF document.');
        return;
      }

      setSelectedFile(file);
      setOriginalBytes(buf);

      // Peek page count for preview navigation (errors handled gracefully)
      try {
        const doc = await pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
        setOriginalPageCount(doc.numPages);
        doc.destroy().catch(() => {});
      } catch (peekErr) {
        if (peekErr?.name === 'PasswordException') {
          setError('This PDF is password-protected. Please remove the password before converting.');
        } else {
          setError('This PDF could not be previewed — it may be corrupted or encrypted.');
        }
        setOriginalPageCount(1);
      }
    } catch {
      setError('Failed to read the selected PDF file.');
    }
  };

  const handleFileInput = (e) => {
    const file = e.target.files?.[0];
    if (file) validateAndSelectFile(file);
    e.target.value = '';
  };

  const handleDragOver = (e) => {
    e.preventDefault();
    if (!isConverting) setIsDragging(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragging(false);
    if (isConverting) return;
    const file = e.dataTransfer.files?.[0];
    if (file) validateAndSelectFile(file);
  };

  const handleReset = () => {
    setSelectedFile(null);
    setOriginalBytes(null);
    setOriginalPageCount(1);
    setConversionResult(null);
    setConvertedUrl('');
    setConvertedPageCount(1);
    setError('');
    setPageNumber(1);
    setZoom(1);
  };

  const handleConvert = async () => {
    if (!selectedFile || isConverting) return;

    setIsConverting(true);
    setError('');
    setConversionResult(null);
    setConvertedUrl('');

    try {
      const formData = new FormData();
      formData.append('file', selectedFile);
      formData.append('target_height_percent', String(targetPercent));
      formData.append('spacing_mode', spacingMode);
      formData.append('top_margin_mm', String(topMarginMm));
      formData.append('allow_scale_if_needed', allowScaleIfNeeded ? 'true' : 'false');

      const res = await fetch('/api/convert', {
        method: 'POST',
        body: formData,
      });
      const data = await res.json();

      if (!res.ok) {
        setError(data.error || 'PDF conversion failed. Please verify the file and try again.');
        fetchHistory(historySearch);
        return;
      }

      setConversionResult(data);
      setConvertedUrl(`/api/preview/${data.history_id}?t=${Date.now()}`);
      setConvertedPageCount(data.page_count || 1);
      setPageNumber(1);
      fetchHistory(historySearch);

      setTimeout(() => {
        previewRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 150);
    } catch {
      setError('Could not connect to the conversion server. Please try again in a moment.');
    } finally {
      setIsConverting(false);
    }
  };

  const handleDeleteHistory = async (id) => {
    try {
      const res = await fetch(`/api/history/${id}`, { method: 'DELETE' });
      if (res.ok) {
        fetchHistory(historySearch);
      }
    } catch {}
  };

  const handleClearHistory = async () => {
    if (!history.length) return;
    if (!window.confirm('Delete all conversion history records and stored files?')) return;
    try {
      const res = await fetch('/api/history', { method: 'DELETE' });
      if (res.ok) {
        fetchHistory(historySearch);
      }
    } catch {}
  };

  const handleQuickExportPng = async (historyId, baseName) => {
    try {
      const res = await fetch(`/api/preview/${historyId}`);
      if (!res.ok) return;
      const buf = new Uint8Array(await res.arrayBuffer());
      const doc = await pdfjsLib.getDocument({ data: buf }).promise;
      const page = await doc.getPage(1);
      const vp = page.getViewport({ scale: 2 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      doc.destroy().catch(() => {});
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${String(baseName || 'converted').replace(/\.pdf$/i, '')}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {}
  };

  const totalPages = Math.max(originalPageCount, convertedPageCount);
  const firstPageStats = conversionResult?.pages?.[0];

  return (
    <div className="app-shell">
      {/* Navbar */}
      <header className="navbar">
        <div className="container navbar-inner">
          <a
            href="#top"
            className="brand"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab('half-page');
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
          >
            <div className="brand-icon">
              <Scissors size={20} />
            </div>
            <div className="brand-text">
              <span className="brand-name">Half Page PDF Converter</span>
              <span className="brand-sub">Lossless A4 Compactor & Multi-Format Tool</span>
            </div>
          </a>

          <nav className="nav-links">
            <div className="nav-switcher" role="tablist" aria-label="Tool mode">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'half-page'}
                className={`nav-switch-btn ${activeTab === 'half-page' ? 'active' : ''}`}
                onClick={() => setActiveTab('half-page')}
              >
                <Scissors size={14} />
                Half-Page PDF
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'universal'}
                className={`nav-switch-btn universal ${activeTab === 'universal' ? 'active' : ''}`}
                onClick={() => {
                  setActiveTab('universal');
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
              >
                <ArrowLeftRight size={14} />
                File Converter
                <span className="nav-new-tag">PDF·Word·Excel·Img</span>
              </button>
            </div>

            {activeTab === 'half-page' && (
              <>
                <a href="#preview" className="nav-link">Preview</a>
                <a href="#history" className="nav-link">History</a>
              </>
            )}

            <span className={`status-pill ${health.ok ? '' : 'offline'}`}>
              <span className="status-dot" />
              {health.ok ? 'Online' : health.checked ? 'Server Offline' : 'Connecting…'}
            </span>
          </nav>
        </div>
      </header>

      {activeTab === 'universal' ? (
        <main id="top">
          <FileConverter />
        </main>
      ) : (
      <main id="top">
        {/* Hero */}
        <section className="hero">
          <div className="hero-orb hero-orb-1" aria-hidden="true" />
          <div className="hero-orb hero-orb-2" aria-hidden="true" />
          <div className="container anim-slide-up">
            <div className="hero-badge">
              <Sparkles size={14} />
              Zero Font Shrinking · Vector Text Preserved
            </div>
            <h1>
              Compact Full-Page PDFs into <span>Half-Page A4</span>
            </h1>
            <p className="hero-desc">
              Automatically removes oversized blank vertical spaces inside purchase orders, invoices, and tables —
              moving Totals and Signatures up while keeping every original word, number, border, and exact font size
              untouched.
            </p>
            <div className="feature-chips">
              <span className="feature-chip chip-blue">
                <Type size={14} /> Exact Font Size Preserved
              </span>
              <span className="feature-chip chip-emerald">
                <ShieldCheck size={14} /> 100% Original Content
              </span>
              <span className="feature-chip chip-cyan">
                <FileCheck2 size={14} /> Bottom Half Completely Blank
              </span>
              <span className="feature-chip chip-violet">
                <History size={14} /> Conversion History
              </span>
            </div>
          </div>
        </section>

        {/* Upload & Convert Card */}
        <section id="converter" className="section">
          <div className="container">
            <div className="card anim-slide-up anim-delay-1">
              <div className="card-header">
                <div>
                  <h2 className="card-title">
                    <UploadCloud size={21} color="#2563eb" />
                    Upload PDF Document
                  </h2>
                  <p className="card-subtitle">
                    Supported format: PDF only · Maximum file size: 20 MB
                  </p>
                </div>
                {selectedFile && (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={handleReset} disabled={isConverting}>
                    <RotateCcw size={15} />
                    Reset
                  </button>
                )}
              </div>

              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,application/pdf"
                className="file-input-hidden"
                onChange={handleFileInput}
              />

              {!selectedFile ? (
                <div
                  className={`dropzone ${isDragging ? 'dragging' : ''} ${isConverting ? 'disabled' : ''}`}
                  onDragOver={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                  onClick={() => !isConverting && fileInputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      fileInputRef.current?.click();
                    }
                  }}
                >
                  <div className="dropzone-icon">
                    <UploadCloud size={28} />
                  </div>
                  <p className="dropzone-title">Drag & drop your PDF here</p>
                  <p className="dropzone-hint">
                    or click to browse from your computer (Purchase Orders, Invoices, Forms up to 20 MB)
                  </p>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={(e) => {
                      e.stopPropagation();
                      fileInputRef.current?.click();
                    }}
                  >
                    <FileText size={16} />
                    Browse Files
                  </button>
                </div>
              ) : (
                <div className="selected-file">
                  <div className="selected-file-left">
                    <div className="selected-file-icon">
                      <FileText size={22} />
                    </div>
                    <div className="selected-file-meta">
                      <div className="selected-file-name" title={selectedFile.name}>
                        {selectedFile.name}
                      </div>
                      <div className="selected-file-size">
                        {formatBytes(selectedFile.size)} · {originalPageCount}{' '}
                        {originalPageCount === 1 ? 'page' : 'pages'} · Ready to compact
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={handleReset}
                    disabled={isConverting}
                  >
                    <X size={15} />
                    Remove File
                  </button>
                </div>
              )}

              {/* Advanced Size & Compaction Controls */}
              <div className="advanced-box">
                <button
                  type="button"
                  className="advanced-toggle"
                  onClick={() => setShowAdvanced((v) => !v)}
                  aria-expanded={showAdvanced}
                >
                  <span className="advanced-toggle-left">
                    <span className="advanced-icon">
                      <SlidersHorizontal size={16} />
                    </span>
                    <span>
                      <strong>Advanced Size Options</strong>
                      <small>
                        Target: {targetPercent}% of A4 ({targetMm} mm) · Spacing:{' '}
                        {SPACING_MODES.find((m) => m.id === spacingMode)?.label} · Content always 100% same
                      </small>
                    </span>
                  </span>
                  <span className="advanced-chevron">
                    {showAdvanced ? <ChevronUp size={18} /> : <ChevronDown size={18} />}
                  </span>
                </button>

                {showAdvanced && (
                  <div className="advanced-panel">
                    {/* Preset Pills */}
                    <div className="adv-section">
                      <div className="adv-label">Target Size Presets (Half Page or Smaller)</div>
                      <div className="preset-grid">
                        {SIZE_PRESETS.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            className={`preset-pill ${Math.round(targetPercent) === preset.percent ? 'active' : ''}`}
                            onClick={() => {
                              setTargetPercent(preset.percent);
                              if (preset.percent <= 35 && spacingMode === 'balanced') {
                                setSpacingMode('compact');
                              }
                            }}
                          >
                            <span className="preset-name">{preset.label}</span>
                            <span className="preset-meta">
                              {preset.percent}% · {preset.desc}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Custom Height Slider + Exact mm Input */}
                    <div className="adv-controls-grid">
                      <div className="adv-field">
                        <div className="adv-field-head">
                          <span className="adv-label" style={{ marginBottom: 0 }}>
                            Custom Target Height
                          </span>
                          <span className="adv-value-badge">
                            {targetPercent}% · {targetMm} mm
                          </span>
                        </div>
                        <input
                          type="range"
                          className="range-slider"
                          min="20"
                          max="90"
                          step="1"
                          value={targetPercent}
                          onChange={(e) => setTargetPercent(Number(e.target.value))}
                        />
                        <div className="range-bounds">
                          <span>20% (59 mm)</span>
                          <span>50% Half A4</span>
                          <span>90% (267 mm)</span>
                        </div>
                        <div className="mm-input-row">
                          <label htmlFor="target-mm-input">Exact height (mm):</label>
                          <input
                            id="target-mm-input"
                            type="number"
                            min="60"
                            max="267"
                            step="1"
                            className="adv-num-input"
                            value={Math.round(targetMm)}
                            onChange={(e) => {
                              const mm = Number(e.target.value);
                              if (Number.isFinite(mm)) {
                                const clamped = Math.max(60, Math.min(267, mm));
                                setTargetPercent(Number(((clamped / A4_HEIGHT_MM) * 100).toFixed(0)));
                              }
                            }}
                          />
                        </div>
                      </div>

                      <div className="adv-field">
                        <div className="adv-label">Gap & Row Spacing Tightness</div>
                        <div className="spacing-grid">
                          {SPACING_MODES.map((mode) => (
                            <button
                              key={mode.id}
                              type="button"
                              className={`spacing-pill ${spacingMode === mode.id ? 'active' : ''}`}
                              onClick={() => setSpacingMode(mode.id)}
                            >
                              <strong>{mode.label}</strong>
                              <span>{mode.hint}</span>
                            </button>
                          ))}
                        </div>

                        <div className="mm-input-row" style={{ marginTop: 12 }}>
                          <label htmlFor="top-margin-input">Top margin (mm):</label>
                          <input
                            id="top-margin-input"
                            type="number"
                            min="1"
                            max="18"
                            step="1"
                            className="adv-num-input"
                            value={topMarginMm}
                            onChange={(e) => {
                              const v = Number(e.target.value);
                              if (Number.isFinite(v)) setTopMarginMm(Math.max(1, Math.min(18, v)));
                            }}
                          />
                        </div>
                      </div>
                    </div>

                    {/* Content Guarantee Toggle */}
                    <div className="adv-footer-row">
                      <label className="checkbox-label adv-checkbox">
                        <input
                          type="checkbox"
                          checked={allowScaleIfNeeded}
                          onChange={(e) => setAllowScaleIfNeeded(e.target.checked)}
                        />
                        <span>
                          <strong>Auto-fit text only if content overflows</strong> the selected target line (keeps 100%
                          original font size whenever blank-space removal is enough; never changes content)
                        </span>
                      </label>

                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          setTargetPercent(50);
                          setSpacingMode('balanced');
                          setTopMarginMm(4);
                          setAllowScaleIfNeeded(true);
                        }}
                      >
                        <RotateCcw size={14} />
                        Reset Defaults
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="convert-bar">
                <div className="option-row">
                  <span className="option-tag">
                    <CheckCircle2 size={15} color="#059669" />
                    Target: {targetPercent}% of A4 ({targetMm} mm)
                  </span>
                  <span className="option-tag">
                    <CheckCircle2 size={15} color="#059669" />
                    {allowScaleIfNeeded
                      ? 'Auto-fit only if taller than target'
                      : 'Exact font size locked'}
                  </span>
                </div>

                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  disabled={!selectedFile || isConverting}
                  onClick={handleConvert}
                >
                  {isConverting ? (
                    <>
                      <Loader2 size={18} className="anim-spin" />
                      Compacting PDF…
                    </>
                  ) : (
                    <>
                      <Scissors size={18} />
                      {targetPercent === 50 ? 'Convert to Half Page' : `Compact to ${targetPercent}% (${targetMm} mm)`}
                    </>
                  )}
                </button>
              </div>

              {isConverting && (
                <div className="progress-wrap">
                  <div className="progress-label">
                    <span>Analyzing text, table lines & blank spaces…</span>
                    <span>Preserving original font size</span>
                  </div>
                  <div className="progress-track">
                    <div className="progress-fill" />
                  </div>
                </div>
              )}

              {error && (
                <div className="alert alert-error" role="alert">
                  <AlertCircle size={19} />
                  <div>
                    <strong>Error:</strong> {error}
                  </div>
                </div>
              )}

              {conversionResult && conversionResult.conversion_status === 'success' && (
                <div className="alert alert-success">
                  <CheckCircle2 size={19} />
                  <div>
                    <strong>Conversion complete!</strong> All original text, numbers, borders, and exact font sizes
                    were preserved. The document now fits inside{' '}
                    <strong>
                      {firstPageStats?.final_percent_of_a4 ?? targetPercent}% of A4 (
                      {formatPtMm(firstPageStats?.content_height_pt ?? conversionResult.content_height_pt)})
                    </strong>{' '}
                    with the remaining page area completely blank.
                  </div>
                </div>
              )}

              {conversionResult?.warnings?.length > 0 && (
                <div className="alert alert-warning">
                  <AlertTriangle size={19} />
                  <div>
                    <strong>Notes & Warnings:</strong>
                    <ul>
                      {conversionResult.warnings.map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}

              {/* Stats Grid */}
              {conversionResult && (
                <div className="stats-grid anim-fade">
                  <div className="stat-card">
                    <div className="stat-label">Original Height</div>
                    <div className="stat-value">
                      {formatPtMm(firstPageStats?.original_height_pt ?? conversionResult.original_height_pt)}
                    </div>
                    <div className="stat-sub">
                      {(firstPageStats?.original_height_pt ?? conversionResult.original_height_pt ?? 0).toFixed(1)} pt
                    </div>
                  </div>
                  <div className="stat-card">
                    <div className="stat-label">Compacted Height</div>
                    <div className="stat-value accent">
                      {formatPtMm(firstPageStats?.content_height_pt ?? conversionResult.content_height_pt)}
                    </div>
                    <div className="stat-sub">
                      {firstPageStats?.final_percent_of_a4 ?? '—'}% of A4 · Target:{' '}
                      {conversionResult.target_height_percent ?? targetPercent}% (
                      {conversionResult.target_height_mm ?? targetMm} mm)
                    </div>
                  </div>
                  <div className="stat-card">
                    <div className="stat-label">Blank Space Removed</div>
                    <div className="stat-value success">
                      {formatPtMm(firstPageStats?.removed_space_pt ?? conversionResult.removed_space_pt)}
                    </div>
                    <div className="stat-sub">
                      {firstPageStats?.bands_removed ?? 0} empty gap(s) collapsed
                    </div>
                  </div>
                  <div className="stat-card">
                    <div className="stat-label">Content & Scale</div>
                    <div className="stat-value success">
                      {firstPageStats?.scale_factor && firstPageStats.scale_factor < 0.999
                        ? `${Math.round(firstPageStats.scale_factor * 100)}% Fit`
                        : '100% Kept'}
                    </div>
                    <div className="stat-sub">
                      {firstPageStats?.text_chars ?? 0} chars ·{' '}
                      {formatBytes(conversionResult.original_file_size)} →{' '}
                      {formatBytes(conversionResult.converted_file_size)}
                    </div>
                  </div>
                </div>
              )}

              {/* Download Banner */}
              {conversionResult && (
                <div className="download-banner">
                  <div className="download-banner-info">
                    <h3>{conversionResult.converted_filename}</h3>
                    <p>
                      A4 PDF · Upper half compacted · Bottom half completely blank · Saved to history
                    </p>
                  </div>
                  <div className="download-actions">
                    <a
                      href={`/api/download/${conversionResult.history_id}`}
                      className="btn btn-primary"
                      download={conversionResult.converted_filename}
                    >
                      <Download size={16} />
                      Download PDF
                    </a>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() =>
                        setModalPreview({
                          title: conversionResult.converted_filename,
                          url: `/api/preview/${conversionResult.history_id}`,
                          downloadUrl: `/api/download/${conversionResult.history_id}`,
                        })
                      }
                    >
                      <Eye size={16} />
                      Preview PDF
                    </button>
                    <button type="button" className="btn btn-secondary" onClick={handleReset}>
                      <RefreshCw size={15} />
                      Convert Another PDF
                    </button>
                  </div>
                  <div className="quick-export-bar">
                    <span className="quick-export-label">Also download as:</span>
                    <a
                      href={`/api/export/${conversionResult.history_id}/docx`}
                      className="export-chip chip-blue"
                    >
                      <FileType2 size={14} /> Word (.docx)
                    </a>
                    <a
                      href={`/api/export/${conversionResult.history_id}/xlsx`}
                      className="export-chip chip-emerald"
                    >
                      <FileSpreadsheet size={14} /> Excel (.xlsx)
                    </a>
                    <a
                      href={`/api/export/${conversionResult.history_id}/csv`}
                      className="export-chip chip-cyan"
                    >
                      <FileSpreadsheet size={14} /> CSV (.csv)
                    </a>
                    <button
                      type="button"
                      className="export-chip chip-violet"
                      onClick={() =>
                        handleQuickExportPng(conversionResult.history_id, conversionResult.converted_filename)
                      }
                    >
                      <ImageIcon size={14} /> Image (.png)
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Before & After Preview */}
        <section id="preview" className="section-grey">
          <div className="container">
            <div className="card-header">
              <div>
                <h2 className="card-title">
                  <Eye size={21} color="#2563eb" />
                  Before & After Preview
                </h2>
                <p className="card-subtitle">
                  Compare the original PDF side by side with the compacted upper-half A4 output.
                </p>
              </div>
            </div>

            <div className="preview-toolbar">
              <div className="toolbar-group">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}
                  title="Zoom Out"
                >
                  <ZoomOut size={15} />
                </button>
                <span className="zoom-readout">{Math.round(zoom * 100)}%</span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setZoom((z) => Math.min(2.5, Number((z + 0.15).toFixed(2))))}
                  title="Zoom In"
                >
                  <ZoomIn size={15} />
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setZoom(1)}>
                  Reset Zoom
                </button>
              </div>

              <div className="toolbar-group">
                {totalPages > 1 && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={pageNumber <= 1}
                      onClick={() => setPageNumber((p) => Math.max(1, p - 1))}
                    >
                      <ChevronLeft size={15} />
                    </button>
                    <span className="zoom-readout" style={{ minWidth: 84 }}>
                      Page {pageNumber} / {totalPages}
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={pageNumber >= totalPages}
                      onClick={() => setPageNumber((p) => Math.min(totalPages, p + 1))}
                    >
                      <ChevronRight size={15} />
                    </button>
                  </>
                )}

                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={showHalfGuide}
                    onChange={(e) => setShowHalfGuide(e.target.checked)}
                  />
                  Show target line ({targetPercent}% A4)
                </label>
              </div>
            </div>

            <div className="preview-grid">
              <div className="preview-panel">
                <div className="preview-panel-head">
                  <span className="preview-panel-title">Original PDF</span>
                  <span className="preview-tag orig">Before</span>
                </div>
                <div className="preview-canvas-area">
                  <PdfCanvasViewer
                    source={originalBytes}
                    pageNumber={pageNumber}
                    zoom={zoom}
                    showHalfGuide={showHalfGuide && Boolean(originalBytes)}
                    guidePercent={targetPercent}
                    emptyIcon={<FileText size={42} />}
                    emptyText="Upload a PDF above to preview the original document."
                  />
                </div>
              </div>

              <div className="preview-panel">
                <div className="preview-panel-head">
                  <span className="preview-panel-title">Converted Compact PDF</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {conversionResult?.history_id && (
                      <>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          title="Open full preview"
                          onClick={() =>
                            setModalPreview({
                              title: conversionResult.converted_filename,
                              url: `/api/preview/${conversionResult.history_id}`,
                              downloadUrl: `/api/download/${conversionResult.history_id}`,
                            })
                          }
                        >
                          <Eye size={14} />
                          Preview
                        </button>
                        <a
                          href={`/api/download/${conversionResult.history_id}`}
                          className="btn btn-primary btn-sm"
                          download={conversionResult.converted_filename}
                        >
                          <Download size={14} />
                          Download
                        </a>
                      </>
                    )}
                    <span className="preview-tag conv">After</span>
                  </div>
                </div>
                <div className="preview-canvas-area">
                  <PdfCanvasViewer
                    source={convertedUrl}
                    pageNumber={pageNumber}
                    zoom={zoom}
                    showHalfGuide={showHalfGuide && Boolean(convertedUrl)}
                    guidePercent={targetPercent}
                    emptyIcon={<Scissors size={42} />}
                    emptyText={`Click "${targetPercent === 50 ? 'Convert to Half Page' : `Compact to ${targetPercent}%`}" to generate the preview.`}
                  />
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Conversion History */}
        <section id="history" className="section" style={{ paddingTop: 40, paddingBottom: 56 }}>
          <div className="container">
            <div className="card">
              <div className="card-header">
                <div>
                  <h2 className="card-title">
                    <History size={21} color="#2563eb" />
                    Conversion History
                  </h2>
                  <p className="card-subtitle">
                    Recent conversion records ({historyTotal}{' '}
                    {historyTotal === 1 ? 'record' : 'records'})
                  </p>
                </div>

                <div className="history-controls">
                  <div className="search-box">
                    <Search size={15} />
                    <input
                      type="text"
                      className="search-input"
                      placeholder="Search filename…"
                      value={historySearch}
                      onChange={(e) => setHistorySearch(e.target.value)}
                    />
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => fetchHistory(historySearch)}
                    title="Refresh history"
                  >
                    <RefreshCw size={14} className={historyLoading ? 'anim-spin' : ''} />
                    Refresh
                  </button>
                  {history.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-danger-ghost btn-sm"
                      onClick={handleClearHistory}
                    >
                      <Trash2 size={14} />
                      Clear All
                    </button>
                  )}
                </div>
              </div>

              {history.length === 0 ? (
                <div className="empty-history">
                  <Clock size={36} style={{ opacity: 0.4, marginBottom: 8 }} />
                  <p style={{ margin: 0, fontWeight: 600 }}>No conversions yet</p>
                  <p style={{ margin: '4px 0 0', fontSize: '0.85rem' }}>
                    {historySearch
                      ? 'No records matched your search query.'
                      : 'Upload and convert a PDF above to see it logged here.'}
                  </p>
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="history-table">
                    <thead>
                      <tr>
                        <th>Original File</th>
                        <th>Converted File</th>
                        <th>Sizes</th>
                        <th>Space Removed</th>
                        <th>Status</th>
                        <th>Date</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {history.map((row) => (
                        <tr key={row.id}>
                          <td>
                            <div className="filename-cell" title={row.original_filename}>
                              {row.original_filename}
                            </div>
                            <div className="sub-cell">
                              {row.page_count ? `${row.page_count} page(s)` : '—'}
                            </div>
                          </td>
                          <td>
                            <div
                              className="filename-cell"
                              title={row.converted_filename || row.error_message || ''}
                            >
                              {row.converted_filename || '—'}
                            </div>
                            {row.error_message && (
                              <div className="sub-cell" style={{ color: '#dc2626' }}>
                                {row.error_message.slice(0, 48)}
                              </div>
                            )}
                          </td>
                          <td className="sub-cell">
                            {formatBytes(row.original_file_size)} →{' '}
                            {formatBytes(row.converted_file_size)}
                          </td>
                          <td className="sub-cell">
                            {row.removed_space_pt > 0 ? formatPtMm(row.removed_space_pt) : '—'}
                          </td>
                          <td>
                            <span className={`badge badge-${row.conversion_status}`}>
                              {row.conversion_status}
                            </span>
                          </td>
                          <td className="sub-cell">{formatDate(row.conversion_date)}</td>
                          <td>
                            <div className="table-actions">
                              {row.stored_converted_name && (
                                <>
                                  <button
                                    type="button"
                                    className="btn btn-ghost btn-sm"
                                    title="Preview converted PDF"
                                    onClick={() =>
                                      setModalPreview({
                                        title: row.converted_filename,
                                        url: `/api/preview/${row.id}`,
                                        downloadUrl: `/api/download/${row.id}`,
                                      })
                                    }
                                  >
                                    <Eye size={15} />
                                  </button>
                                  <a
                                    href={`/api/download/${row.id}`}
                                    className="btn btn-ghost btn-sm"
                                    title="Download converted PDF"
                                    download={row.converted_filename}
                                  >
                                    <Download size={15} />
                                  </a>
                                </>
                              )}
                              <button
                                type="button"
                                className="btn btn-danger-ghost btn-sm"
                                title="Delete record"
                                onClick={() => handleDeleteHistory(row.id)}
                              >
                                <Trash2 size={15} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        </section>
      </main>
      )}

      {/* PDF Modal Preview */}
      {modalPreview && (
        <div
          className="modal-backdrop"
          onClick={() => setModalPreview(null)}
          role="dialog"
          aria-modal="true"
        >
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h3>{modalPreview.title}</h3>
              <div style={{ display: 'flex', gap: 8 }}>
                <a
                  href={modalPreview.url}
                  target="_blank"
                  rel="noreferrer"
                  className="btn btn-secondary btn-sm"
                >
                  <ExternalLink size={14} />
                  Open Tab
                </a>
                <a
                  href={modalPreview.downloadUrl}
                  className="btn btn-primary btn-sm"
                  download={modalPreview.title}
                >
                  <Download size={14} />
                  Download
                </a>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setModalPreview(null)}
                  aria-label="Close preview"
                >
                  <X size={18} />
                </button>
              </div>
            </div>
            <div className="modal-body">
              <iframe
                src={modalPreview.url}
                title={modalPreview.title}
                className="modal-iframe"
              />
            </div>
          </div>
        </div>
      )}

      {/* Footer */}
      <footer className="footer">
        <div className="container footer-inner">
          <div className="footer-dev">
            Developed by <span>Ratan Kumar Majhi (Leather Junction)</span>
          </div>
          <div className="footer-stack">
            © 2026 Half Page PDF Converter
          </div>
        </div>
      </footer>
    </div>
  );
}
