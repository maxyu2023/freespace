// FreeSpace — disk usage analyzer with treemap visualization.
// Run: node src/server.js
// Then open http://localhost:5173

import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { promises as fs } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
const pexec = promisify(execFile);
import { scanDir, listDrives, formatSize } from "./scanner.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 5173;
const HOST = process.env.HOST || "127.0.0.1";

const app = express();
app.disable("x-powered-by");

// ---------- API ----------

// List all available drives.
app.get("/api/drives", async (_req, res) => {
  try {
    const drives = await listDrives();
    res.json({
      drives,
      platform: process.platform,
      hostname: os.hostname(),
      isAdmin: await checkIsAdmin(),
      cwd: process.cwd(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// (Removed: auto-elevate endpoint. UAC + Start-Process with hidden window
// is unreliable on Windows — easier to ask the user to relaunch the server
// themselves from an elevated shell. See the sidebar banner.)

// Detect whether this process is running elevated (admin on Windows, root on Unix).
let _isAdminCache = null;
function checkIsAdmin() {
  if (_isAdminCache !== null) return Promise.resolve(_isAdminCache);
  if (process.platform !== "win32") {
    _isAdminCache = process.getuid ? process.getuid() === 0 : false;
    return Promise.resolve(_isAdminCache);
  }
  return pexec("powershell", [
    "-NoProfile",
    "-Command",
    "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
  ], { windowsHide: true })
    .then((r) => { _isAdminCache = /true/i.test(r.stdout || ""); return _isAdminCache; })
    .catch(() => { _isAdminCache = false; return false; });
}

// Scan a directory and return its child breakdown as JSON.
app.get("/api/scan", async (req, res) => {
  const target = String(req.query.path || "").trim();
  if (!target) {
    return res.status(400).json({ error: "Missing ?path=" });
  }
  // Sanity: must be absolute. Refuse anything else to avoid cwd surprises.
  if (!path.isAbsolute(target)) {
    return res.status(400).json({ error: "Path must be absolute" });
  }
  const depth = clampInt(req.query.depth, 0, 6, 2);
  const top = clampInt(req.query.top, 1, 2000, 200);

  const t0 = Date.now();
  try {
    const tree = await scanDir(target, { depth, top });
    res.json({
      path: target,
      depth,
      top,
      elapsedMs: Date.now() - t0,
      tree,
    });
  } catch (err) {
    const code = err.code === "ENOENT" ? 404 : err.code === "EACCES" ? 403 : 500;
    res.status(code).json({ error: err.message, code: err.code });
  }
});

// ---------- Delete API ----------
// Delete a file or directory. Requires explicit path; rejects drive roots.
app.delete("/api/delete", async (req, res) => {
  const target = String(req.query.path || "").trim();
  if (!target) return res.status(400).json({ error: "Missing ?path=" });
  if (!path.isAbsolute(target)) return res.status(400).json({ error: "Path must be absolute" });

  // Refuse path traversal (.. segments).
  const norm = path.normalize(target);
  if (norm !== target && process.platform === "win32") {
    // On Windows, normalize is mostly idempotent; we still double-check no .. remains.
    const parts = norm.split(/[\\/]/).filter(Boolean);
    if (parts.includes("..")) return res.status(400).json({ error: "Path traversal not allowed" });
  }
  if (process.platform !== "win32" && norm.split("/").includes("..")) {
    return res.status(400).json({ error: "Path traversal not allowed" });
  }

  // Refuse drive roots like C:\, C:/, /, etc.
  if (isRootPath(norm)) {
    return res.status(400).json({ error: "Refusing to delete a drive/root path" });
  }

  // Refuse well-known critical Windows directories.
  if (process.platform === "win32") {
    const upper = norm.toUpperCase();
    const blocked = ["C:\\WINDOWS", "C:\\PROGRAM FILES", "C:\\PROGRAM FILES (X86)", "C:\\PROGRAMDATA"];
    if (blocked.some((b) => upper === b || upper.startsWith(b + "\\"))) {
      return res.status(400).json({ error: "Refusing to delete a protected system directory" });
    }
  }

  let st;
  try {
    st = await fs.stat(norm); // follows symlinks
  } catch (err) {
    const code = err.code === "ENOENT" ? 404 : err.code === "EACCES" ? 403 : 500;
    return res.status(code).json({ error: err.message, code: err.code });
  }
  if (st.isDirectory()) {
    try {
      await fs.rm(norm, { recursive: true, force: false, maxRetries: 3, retryDelay: 200 });
    } catch (err) {
      const code = err.code === "EACCES" || err.code === "EPERM" ? 403 : 500;
      return res.status(code).json({ error: err.message, code: err.code });
    }
  } else if (st.isFile()) {
    try {
      await fs.unlink(norm);
    } catch (err) {
      const code = err.code === "EACCES" || err.code === "EPERM" ? 403 : 500;
      return res.status(code).json({ error: err.message, code: err.code });
    }
  } else {
    return res.status(400).json({ error: "Unsupported path type" });
  }

  res.json({ ok: true, path: norm, type: st.isDirectory() ? "directory" : "file" });
});

function isRootPath(p) {
  if (process.platform === "win32") {
    // e.g. "C:\", "C:/", "C:"
    if (/^[A-Za-z]:[\\/]?$/.test(p)) return true;
  } else {
    if (p === "/") return true;
  }
  return false;
}
// We don't use it in the UI yet but it's wired up for future use.
app.get("/api/scan/stream", async (req, res) => {
  const target = String(req.query.path || "").trim();
  if (!target || !path.isAbsolute(target)) {
    return res.status(400).end();
  }
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write(`event: start\ndata: ${JSON.stringify({ path: target })}\n\n`);
  // Simple sync wrapper just emits final result; per-dir progress is future work.
  try {
    const tree = await scanDir(target, { depth: 1, top: 100 });
    res.write(`event: done\ndata: ${JSON.stringify({ tree })}\n\n`);
  } catch (err) {
    res.write(`event: error\ndata: ${JSON.stringify({ error: err.message })}\n\n`);
  } finally {
    res.end();
  }
});

function clampInt(v, lo, hi, fallback) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, lo), hi);
}

// ---------- Static frontend ----------
const publicDir = path.join(__dirname, "..", "public");
app.use(
  express.static(publicDir, {
    extensions: ["html"],
    setHeaders: (res) => res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate"),
  })
);

// Expose d3 (installed in node_modules) as a vendored asset.
app.use(
  "/vendor",
  express.static(path.join(__dirname, "..", "node_modules", "d3", "dist"), {
    setHeaders: (res) => res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate"),
  })
);

// SPA-style fallback for client-side routing — anything not /api/* serves index.html.
app.get(/^\/(?!api\/).*/, (_req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "index.html"));
});

app.listen(PORT, HOST, () => {
  console.log(`FreeSpace running at http://${HOST}:${PORT}`);
  console.log(`Open in your browser. Press Ctrl+C to stop.`);
});
