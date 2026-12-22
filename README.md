# Half Page PDF Converter

A modern single-folder web application that automatically compacts full-page PDF documents (such as purchase orders and invoices) into the **upper half of an A4 page** — or any custom smaller target size — while leaving the remaining area blank and preserving all original content.

Also includes a built-in **Universal File Converter** (accessible right from the header) to convert between **PDF, Word (.docx), Excel (.xlsx), CSV (.csv), and Images (.png / .jpg)**.

**Developed by Ratan Kumar Majhi (Leather Junction)**

## Tech Stack

- **Frontend:** React.js + CSS3 + Lucide React
- **Runtime & Server:** Node.js (22.13+ / 24 LTS) + Express
- **Database:** SQLite (`node:sqlite`, stored in `database/app.sqlite`)
- **PDF & Document Engine:** `pdf-lib`, `pdfjs-dist`, `docx`, `mammoth`, `xlsx` (100% pure Node.js — no Python or external services)

## Folder Structure

```text
half-page-pdf-converter/
├── package.json
├── vite.config.js
├── render.yaml
├── Dockerfile
├── server.js
├── database.js
├── pdfProcessor.js
├── fileConverter.js
├── App.jsx
├── FileConverter.jsx
├── main.jsx
├── index.html
├── style.css
├── uploads/
├── converted/
└── database/
    └── app.sqlite
```

## Run Locally

```bash
npm install
npm run dev
```

Open `http://localhost:3000` in your browser.

### Build & Self-Test

```bash
npm test
npm run build
npm start
```

## Deploy on Render

### Option 1: Docker (Recommended)
1. Push this folder (`half-page-pdf-converter`) to a new GitHub repository.
2. Go to [render.com](https://render.com) → **New +** → **Web Service** (or **Blueprint** to auto-read `render.yaml`).
3. Connect your GitHub repository.
4. Choose **Docker** runtime (Render detects `Dockerfile` automatically).
5. Health Check Path: `/api/health`
6. Click **Create Web Service**!

### Option 2: Native Node Runtime
If you select **Node** instead of Docker on Render:
- **Build Command:** `npm run render-build`
- **Start Command:** `npm start`
- **Environment Variables:**
  - `NODE_VERSION` = `24`
  - `NODE_ENV` = `production`
  - `HOST` = `0.0.0.0`
- **Health Check Path:** `/api/health`

> **Note:** On Render's Free plan, the filesystem is ephemeral, so SQLite history resets after restarts. On a paid Render plan, mount a Persistent Disk at `/data` and set environment variable `DATA_DIR=/data` to keep history and files permanently.
