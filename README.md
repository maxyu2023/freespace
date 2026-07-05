# FreeSpace

A disk usage analyzer with **treemap visualization** and **click-to-drill navigation**.
Pick a drive on the left → see colored blocks sized by usage → click any block to dive
into that directory → click breadcrumbs on the left to come back up.

![concept](https://img.shields.io/badge/license-MIT-blue) ![node](https://img.shields.io/badge/node-%3E%3D18-green)

## Features

- **Treemap view** powered by `d3-hierarchy` (`treemapSquarify` algorithm) — block size
  proportional to size, color encodes depth or category.
- **Sidebar with three things in one place**:
  1. Drive list with usage bar (uses PowerShell `Get-PSDrive` on Windows).
  2. Breadcrumb path — every segment is clickable.
  3. Live selection inspector (name, type, size, file/folder counts).
- **Click any block to drill in**, right-click or press `Esc` to go up, `F5` to refresh.
- **Configurable depth & top-N cap** — avoids hanging on huge directory trees.
- **Four color palettes**: Viridis, Turbo, Magma, Tableau10.
- **Zero build step** — pure ES modules + native Express, no bundler needed.

## Quick start

```bash
cd E:\freespace
npm install
npm start
```

Then open **http://localhost:5173** in your browser.

To change the port: `PORT=8080 npm start`.

## Project layout

```
freespace/
├── package.json
├── README.md
├── public/                 # static frontend (served as-is)
│   ├── index.html
│   ├── styles.css
│   └── app.js              # treemap + state
└── src/
    ├── server.js           # Express + API
    └── scanner.js          # async directory walker
```

## API

| Endpoint                        | Description                                            |
| ------------------------------- | ------------------------------------------------------ |
| `GET /api/drives`               | List available drives (Windows: `Get-PSDrive`).        |
| `GET /api/scan?path=&depth=&top=` | Scan a directory and return its tree as JSON.        |
| `GET /api/scan/stream?path=…`   | SSE variant (emits `start` → `done`).                  |
| `GET /`                         | The web UI.                                            |

### Scan response shape

```json
{
  "path": "E:\\freespace",
  "depth": 2,
  "top": 200,
  "elapsedMs": 84,
  "tree": {
    "name": "freespace",
    "path": "E:\\freespace",
    "type": "directory",
    "size": 12345,
    "fileCount": 12,
    "dirCount": 3,
    "children": [
      { "name": "src", "path": "...", "type": "directory", "size": 9000, "fileCount": 2, "dirCount": 0, "children": [ ... ] },
      { "name": "package.json", "path": "...", "type": "file", "size": 512 }
    ]
  }
}
```

When a directory has more than `top` entries, the rest are collapsed into a
synthetic `… (N more items, …)` block so the treemap stays responsive.

## Keyboard shortcuts

| Key      | Action                       |
| -------- | ---------------------------- |
| `Esc`    | Go to parent directory       |
| `F5`     | Re-scan current path         |

## Notes

- On Windows, `Get-PSDrive` runs synchronously through `powershell -NoProfile` to
  gather drive sizes for the sidebar. The scanner itself uses Node's `fs` so
  permissions mirror the user account running the server.
- Directories you can't read are skipped silently with an `error` field on the
  parent; the scan never aborts because of a single inaccessible folder.
- Symlinks are followed at most once per path to avoid loops.
