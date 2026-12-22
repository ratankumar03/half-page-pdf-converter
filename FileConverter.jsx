import React, { useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  FileText,
  FileType2,
  Image as ImageIcon,
  Loader2,
  RotateCcw,
  Sparkles,
  UploadCloud,
  X,
} from 'lucide-react';

const MAX_BYTES = 20 * 1024 * 1024;

const OUTPUT_FORMATS = [
  {
    id: 'pdf',
    label: 'PDF',
    ext: '.pdf',
    desc: 'Universal print-ready A4',
    color: 'fmt-red',
    icon: FileText,
  },
  {
    id: 'docx',
    label: 'Word',
    ext: '.docx',
    desc: 'Editable Microsoft Word',
    color: 'fmt-blue',
    icon: FileType2,
  },
  {
    id: 'xlsx',
    label: 'Excel',
    ext: '.xlsx',
    desc: 'Spreadsheet workbook',
    color: 'fmt-emerald',
    icon: FileSpreadsheet,
  },
  {
    id: 'csv',
    label: 'CSV',
    ext: '.csv',
    desc: 'Comma-separated data',
    color: 'fmt-cyan',
    icon: FileSpreadsheet,
  },
  {
    id: 'png',
    label: 'PNG Image',
    ext: '.png',
    desc: 'Sharp lossless image',
    color: 'fmt-violet',
    icon: ImageIcon,
  },
  {
    id: 'jpg',
    label: 'JPG Image',
    ext: '.jpg',
    desc: 'Compact photo image',
    color: 'fmt-amber',
    icon: ImageIcon,
  },
];

function formatBytes(bytes) {
  if (bytes == null || Number.isNaN(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getFileStem(name) {
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(0, idx) : name;
}

function detectKind(file) {
  if (!file) return 'unknown';
  const name = file.name.toLowerCase();
  if (name.endsWith('.pdf')) return 'pdf';
  if (name.endsWith('.docx')) return 'docx';
  if (name.endsWith('.xlsx') || name.endsWith('.xls')) return 'xlsx';
  if (name.endsWith('.csv')) return 'csv';
  if (name.endsWith('.txt')) return 'txt';
  if (name.endsWith('.png') || name.endsWith('.jpg') || name.endsWith('.jpeg') || name.endsWith('.webp')) {
    return 'image';
  }
  return 'unknown';
}

function triggerDownload(url, filename) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function renderPdfBytesToImages(pdfBytes, format = 'png', stem = 'document') {
  const mime = format === 'jpg' ? 'image/jpeg' : 'image/png';
  const doc = await pdfjsLib.getDocument({ data: pdfBytes.slice(0) }).promise;
  const outputs = [];
  try {
    const count = Math.min(doc.numPages, 25);
    for (let i = 1; i <= count; i++) {
      const page = await doc.getPage(i);
      const viewport = page.getViewport({ scale: 2.0 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport }).promise;

      const blob = await new Promise((resolve) =>
        canvas.toBlob(resolve, mime, format === 'jpg' ? 0.92 : undefined)
      );
      if (blob) {
        const url = URL.createObjectURL(blob);
        const name = count === 1 ? `${stem}.${format}` : `${stem}_page_${i}.${format}`;
        outputs.push({ url, filename: name, size: blob.size, page: i });
      }
    }
  } finally {
    doc.destroy().catch(() => {});
  }
  return outputs;
}

async function convertImageFileFormat(file, format = 'png', stem = 'image') {
  const mime = format === 'jpg' ? 'image/jpeg' : 'image/png';
  const imgUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode the selected image.'));
      el.src = imgUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (format === 'jpg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(img, 0, 0);
    const blob = await new Promise((resolve) =>
      canvas.toBlob(resolve, mime, format === 'jpg' ? 0.92 : undefined)
    );
    if (!blob) throw new Error('Failed to export image.');
    return [{ url: URL.createObjectURL(blob), filename: `${stem}.${format}`, size: blob.size, page: 1 }];
  } finally {
    URL.revokeObjectURL(imgUrl);
  }
}

export default function FileConverter() {
  const inputRef = useRef(null);
  const [file, setFile] = useState(null);
  const [targetFormat, setTargetFormat] = useState('docx');
  const [isDragging, setIsDragging] = useState(false);
  const [isConverting, setIsConverting] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [results, setResults] = useState([]);

  const cleanupResults = (items) => {
    for (const it of items) {
      if (it.url && it.url.startsWith('blob:')) {
        URL.revokeObjectURL(it.url);
      }
    }
  };

  const resetAll = () => {
    cleanupResults(results);
    setResults([]);
    setFile(null);
    setError('');
    setNote('');
  };

  const selectFile = (picked) => {
    cleanupResults(results);
    setResults([]);
    setError('');
    setNote('');
    if (!picked) return;
    if (picked.size === 0) {
      setError('The selected file is empty (0 bytes).');
      return;
    }
    if (picked.size > MAX_BYTES) {
      setError(`File is too large (${formatBytes(picked.size)}). Maximum allowed size is 20 MB.`);
      return;
    }
    const kind = detectKind(picked);
    if (kind === 'unknown') {
      setError('Unsupported file format. Supported: PDF, Word (.docx), Excel (.xlsx/.xls), CSV, TXT, PNG, JPG, WebP.');
      return;
    }
    setFile(picked);
    // Smart default output format different from input
    if (kind === 'pdf') setTargetFormat('docx');
    else if (kind === 'docx') setTargetFormat('pdf');
    else if (kind === 'xlsx') setTargetFormat('pdf');
    else if (kind === 'csv') setTargetFormat('xlsx');
    else if (kind === 'image') setTargetFormat('pdf');
    else setTargetFormat('pdf');
  };

  const handleConvert = async () => {
    if (!file || isConverting) return;
    cleanupResults(results);
    setResults([]);
    setError('');
    setNote('');
    setIsConverting(true);

    const kind = detectKind(file);
    const stem = getFileStem(file.name);

    try {
      // Browser-native high-res image conversions
      if (targetFormat === 'png' || targetFormat === 'jpg') {
        if (kind === 'pdf') {
          const buf = new Uint8Array(await file.arrayBuffer());
          const imgs = await renderPdfBytesToImages(buf, targetFormat, stem);
          if (!imgs.length) throw new Error('Could not render any pages from this PDF.');
          setResults(imgs);
          setNote(`Rendered ${imgs.length} high-resolution page(s) as ${targetFormat.toUpperCase()}.`);
          return;
        }
        if (kind === 'image') {
          const imgs = await convertImageFileFormat(file, targetFormat, stem);
          setResults(imgs);
          setNote(`Converted image cleanly to ${targetFormat.toUpperCase()}.`);
          return;
        }
        // For Word / Excel / CSV / TXT -> Image: first convert to crisp A4 PDF on server, then render!
        const fd = new FormData();
        fd.append('file', file);
        fd.append('target_format', 'pdf');
        const res = await fetch('/api/universal-convert', { method: 'POST', body: fd });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || 'Failed to prepare document for image export.');
        }
        const pdfBytes = new Uint8Array(await res.arrayBuffer());
        const imgs = await renderPdfBytesToImages(pdfBytes, targetFormat, stem);
        if (!imgs.length) throw new Error('Could not render image output.');
        setResults(imgs);
        setNote(`Converted ${kind.toUpperCase()} document into ${imgs.length} ${targetFormat.toUpperCase()} image(s).`);
        return;
      }

      // Server-side conversions (PDF, Word .docx, Excel .xlsx, CSV)
      // If WebP image -> PDF or Word, normalize to PNG in browser first so pdf-lib/docx embed cleanly
      let uploadFile = file;
      if (kind === 'image' && file.name.toLowerCase().endsWith('.webp')) {
        const convertedPng = await convertImageFileFormat(file, 'png', stem);
        const pngBlob = await (await fetch(convertedPng[0].url)).blob();
        uploadFile = new File([pngBlob], `${stem}.png`, { type: 'image/png' });
        URL.revokeObjectURL(convertedPng[0].url);
      }

      const fd = new FormData();
      fd.append('file', uploadFile);
      fd.append('target_format', targetFormat);

      const res = await fetch('/api/universal-convert', { method: 'POST', body: fd });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Conversion failed.');
      }

      const serverNote = res.headers.get('X-Converter-Note');
      if (serverNote) setNote(decodeURIComponent(serverNote));

      const blob = await res.blob();
      const outName = `${stem}.${targetFormat}`;
      const url = URL.createObjectURL(blob);
      setResults([{ url, filename: outName, size: blob.size, page: 1 }]);
    } catch (err) {
      setError(err?.message || 'File conversion failed. Please try again.');
    } finally {
      setIsConverting(false);
    }
  };

  const sourceKind = detectKind(file);

  return (
    <section className="section anim-slide-up" style={{ paddingTop: 28, paddingBottom: 56 }}>
      <div className="container">
        <div className="uc-hero">
          <div className="hero-badge">
            <Sparkles size={14} />
            All-in-One Universal Converter
          </div>
          <h2>
            Convert Any File to <span>PDF, Word, Excel, CSV or Image</span>
          </h2>
          <p>
            Upload a PDF, Word (.docx), Excel (.xlsx/.xls), CSV, TXT, or Image — pick your output format and download
            instantly right in your browser.
          </p>
        </div>

        <div className="card">
          <div className="card-header">
            <div>
              <h3 className="card-title">
                <UploadCloud size={21} color="#2563eb" />
                1. Upload Source File
              </h3>
              <p className="card-subtitle">
                Supported: PDF, Word (.docx), Excel (.xlsx/.xls), CSV, TXT, PNG, JPG, WebP (Max 20 MB)
              </p>
            </div>
            {file && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={resetAll} disabled={isConverting}>
                <RotateCcw size={14} />
                Reset
              </button>
            )}
          </div>

          <input
            ref={inputRef}
            type="file"
            accept=".pdf,.docx,.xlsx,.xls,.csv,.txt,.png,.jpg,.jpeg,.webp"
            className="file-input-hidden"
            onChange={(e) => {
              const picked = e.target.files?.[0];
              if (picked) selectFile(picked);
              e.target.value = '';
            }}
          />

          {!file ? (
            <div
              className={`dropzone ${isDragging ? 'dragging' : ''}`}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setIsDragging(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                const picked = e.dataTransfer.files?.[0];
                if (picked) selectFile(picked);
              }}
              onClick={() => inputRef.current?.click()}
              role="button"
              tabIndex={0}
            >
              <div className="dropzone-icon">
                <UploadCloud size={28} />
              </div>
              <p className="dropzone-title">Drag & drop any document or image here</p>
              <p className="dropzone-hint">PDF · Word (.docx) · Excel (.xlsx) · CSV · TXT · PNG / JPG / WebP</p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={(e) => {
                  e.stopPropagation();
                  inputRef.current?.click();
                }}
              >
                <FileText size={16} />
                Choose File
              </button>
            </div>
          ) : (
            <div className="selected-file">
              <div className="selected-file-left">
                <div className="selected-file-icon">
                  <FileText size={22} />
                </div>
                <div className="selected-file-meta">
                  <div className="selected-file-name" title={file.name}>
                    {file.name}
                  </div>
                  <div className="selected-file-size">
                    {formatBytes(file.size)} · Detected: {sourceKind.toUpperCase()}
                  </div>
                </div>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={resetAll} disabled={isConverting}>
                <X size={15} />
                Remove
              </button>
            </div>
          )}

          {/* Output Format Picker */}
          <div style={{ marginTop: 26 }}>
            <div className="adv-label">2. Choose Output Download Format</div>
            <div className="format-grid">
              {OUTPUT_FORMATS.map((fmt) => {
                const Icon = fmt.icon;
                const active = targetFormat === fmt.id;
                return (
                  <button
                    key={fmt.id}
                    type="button"
                    className={`format-card ${fmt.color} ${active ? 'active' : ''}`}
                    onClick={() => {
                      setTargetFormat(fmt.id);
                      cleanupResults(results);
                      setResults([]);
                      setError('');
                      setNote('');
                    }}
                  >
                    <span className="format-card-icon">
                      <Icon size={20} />
                    </span>
                    <span className="format-card-name">
                      {fmt.label} <small>{fmt.ext}</small>
                    </span>
                    <span className="format-card-desc">{fmt.desc}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="convert-bar" style={{ marginTop: 24 }}>
            <div className="option-row">
              <span className="option-tag">
                <CheckCircle2 size={15} color="#059669" />
                {file ? (
                  <>
                    {sourceKind.toUpperCase()} <ArrowRight size={13} /> {targetFormat.toUpperCase()}
                  </>
                ) : (
                  'Select a file & target format'
                )}
              </span>
            </div>

            <button
              type="button"
              className="btn btn-primary btn-lg"
              disabled={!file || isConverting}
              onClick={handleConvert}
            >
              {isConverting ? (
                <>
                  <Loader2 size={18} className="anim-spin" />
                  Converting to {targetFormat.toUpperCase()}…
                </>
              ) : (
                <>
                  <Sparkles size={18} />
                  Convert to {targetFormat.toUpperCase()}
                </>
              )}
            </button>
          </div>

          {error && (
            <div className="alert alert-error" role="alert">
              <AlertCircle size={19} />
              <div>
                <strong>Error:</strong> {error}
              </div>
            </div>
          )}

          {note && results.length > 0 && (
            <div className="alert alert-success">
              <CheckCircle2 size={19} />
              <div>{note}</div>
            </div>
          )}

          {results.length > 0 && (
            <div className="uc-results">
              <div className="uc-results-head">
                <div>
                  <h3>Ready to Download ({results.length} file{results.length > 1 ? 's' : ''})</h3>
                  <p>Click below to save your converted {targetFormat.toUpperCase()} file(s).</p>
                </div>
                {results.length > 1 && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => results.forEach((r, idx) => setTimeout(() => triggerDownload(r.url, r.filename), idx * 250))}
                  >
                    <Download size={15} />
                    Download All ({results.length})
                  </button>
                )}
              </div>

              <div className="uc-file-list">
                {results.map((r) => (
                  <div key={r.filename} className="uc-file-row">
                    <div className="uc-file-meta">
                      {(targetFormat === 'png' || targetFormat === 'jpg') && (
                        <img src={r.url} alt={r.filename} className="uc-thumb" />
                      )}
                      <div>
                        <div className="uc-file-name">{r.filename}</div>
                        <div className="sub-cell">{formatBytes(r.size)}</div>
                      </div>
                    </div>
                    <a href={r.url} download={r.filename} className="btn btn-primary btn-sm">
                      <Download size={15} />
                      Download
                    </a>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
