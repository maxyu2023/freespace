// Directory scanner — walks a path asynchronously, returns size + child breakdown.
// Designed to be non-blocking and to skip unreadable / symlink-loop directories.

import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";

const DEFAULT_TOP = 200;   // cap children returned per level
const DEFAULT_DEPTH = 2;   // default recursion depth
const HARD_DEPTH = 6;      // absolute max depth we'll ever walk

/**
 * Walk a directory and return a tree of { name, path, size, type, children }.
 *
 * @param {string} root       absolute path to scan
 * @param {object} opts
 * @param {number} opts.depth  recursion depth (0 = just this dir's direct children)
 * @param {number} opts.top    how many top children to return
 * @param {number} opts.maxDepth
 * @param {number} opts.symlinkDepth  how deep symlink recursion is allowed
 */
export async function scanDir(root, opts = {}) {
  const depth = Math.min(Math.max(opts.depth ?? DEFAULT_DEPTH, 0), HARD_DEPTH);
  const top = Math.min(Math.max(opts.top ?? DEFAULT_TOP, 1), 2000);
  const maxDepth = Math.min(opts.maxDepth ?? depth, HARD_DEPTH);
  const symlinkDepth = Math.max(opts.symlinkDepth ?? 0, 0);

  // Validate the root exists and is a directory.
  let rootStat;
  try {
    rootStat = await fs.stat(root);
  } catch (err) {
    const e = new Error(`Cannot access path: ${root}`);
    e.code = err.code || "EACCES";
    throw e;
  }
  if (!rootStat.isDirectory()) {
    const e = new Error(`Not a directory: ${root}`);
    e.code = "ENOTDIR";
    throw e;
  }

  // Build the root node first (size = sum of its children).
  const rootNode = {
    name: path.basename(root) || root,
    path: root,
    type: "directory",
    size: 0,
    fileCount: 0,
    dirCount: 0,
    children: [],
  };

  // Walk asynchronously; yield to the event loop periodically so the HTTP
  // response can flush progress headers / keep the server responsive.
  await walk(root, rootNode, { depth: 0, maxDepth, symlinkBudget: symlinkDepth, asyncYieldEvery: 250 });
  // Sort children by size desc, trim to `top`.
  sortAndTrim(rootNode, top);
  return rootNode;
}

// Concurrency limiter — runs `worker` over `items` with at most `limit`
// in flight at a time. Prevents "EMFILE" / handle exhaustion when fanning
// out thousands of fs.stat calls on Windows.
async function pLimit(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  async function run() {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await worker(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return out;
}

const FILE_CONCURRENCY = 256;
const DIR_CONCURRENCY = 32;

async function walk(absPath, parentNode, ctx) {
  let entries;
  try {
    entries = await fs.readdir(absPath, { withFileTypes: true });
  } catch (err) {
    parentNode.error = err.code || "EREAD";
    if (err.code === "EACCES" || err.code === "EPERM") {
      parentNode.children.push({
        name: "🔒 inaccessible (needs admin)",
        path: absPath,
        type: "inaccessible",
        size: 0,
        error: err.code,
        synthetic: true,
      });
      parentNode.dirCount += 1;
    }
    return;
  }

  // Split work into files (need stat for size) and directories (need recursion).
  const fileEntries = [];
  const dirEntries = [];
  const linkEntries = [];
  for (const e of entries) {
    if (e.isSymbolicLink()) linkEntries.push(e);
    else if (e.isDirectory()) dirEntries.push(e);
    else if (e.isFile()) fileEntries.push(e);
  }

  // 1) Stat all files in parallel (bottleneck on big dirs).
  const fileResults = await pLimit(fileEntries, FILE_CONCURRENCY, async (e) => {
    const p = path.join(absPath, e.name);
    try {
      return { entry: e, path: p, stat: await fs.stat(p) };
    } catch {
      return { entry: e, path: p, stat: null };
    }
  });

  // 2) Stat symlinks in parallel, then either recurse or treat as file.
  const linkResults = await pLimit(linkEntries, FILE_CONCURRENCY, async (e) => {
    const p = path.join(absPath, e.name);
    try {
      return { entry: e, path: p, stat: await fs.stat(p) };
    } catch {
      return { entry: e, path: p, stat: null };
    }
  });

  // 3) Pre-allocate child slots so we can fill them concurrently.
  const children = new Array(entries.length);
  const slotByKey = new Map();
  for (let i = 0; i < entries.length; i++) slotByKey.set(entries[i], i);

  let fileCount = 0;
  let dirCount = 0;

  // Fill file slots.
  for (const r of fileResults) {
    const slot = slotByKey.get(r.entry);
    children[slot] = {
      name: r.entry.name,
      path: r.path,
      type: "file",
      size: r.stat ? r.stat.size : 0,
    };
    if (!r.stat) children[slot].error = "ESTAT";
    fileCount++;
  }

  // Fill symlink slots.
  for (const r of linkResults) {
    const slot = slotByKey.get(r.entry);
    if (r.stat && r.stat.isDirectory() && ctx.symlinkBudget > 0) {
      children[slot] = { name: r.entry.name, path: r.path, type: "directory", children: [] };
      dirCount++;
    } else if (r.stat && r.stat.isFile()) {
      children[slot] = { name: r.entry.name, path: r.path, type: "file", size: r.stat.size };
      fileCount++;
    } else {
      children[slot] = { name: r.entry.name, path: r.path, type: "symlink", size: 0, error: "ELOOP" };
    }
  }

  // 4) Recurse into directories IN PARALLEL (limited concurrency to keep the
  // event loop responsive and not blow out the file-handle table).
  await pLimit(dirEntries, DIR_CONCURRENCY, async (e) => {
    const p = path.join(absPath, e.name);
    const slot = slotByKey.get(e);
    const child = { name: e.name, path: p, type: "directory", children: [] };
    children[slot] = child;
    dirCount++;
    await walk(p, child, {
      depth: ctx.depth + 1,
      maxDepth: ctx.maxDepth,
      symlinkBudget: ctx.symlinkBudget,
      asyncYieldEvery: ctx.asyncYieldEvery,
    });
  });

  // Also recurse into symlink-targeted dirs.
  for (const r of linkResults) {
    if (!r.stat || !r.stat.isDirectory() || ctx.symlinkBudget <= 0) continue;
    if (r.stat.isDirectory() && ctx.symlinkBudget > 0) {
      // Already counted as a "directory" above; recurse with decremented budget.
      const slot = slotByKey.get(r.entry);
      await walk(r.path, children[slot], {
        depth: ctx.depth + 1,
        maxDepth: ctx.maxDepth,
        symlinkBudget: ctx.symlinkBudget - 1,
        asyncYieldEvery: ctx.asyncYieldEvery,
      });
    }
  }

  // Roll up size.
  let totalSize = 0;
  for (const c of children) if (c) totalSize += c.size || 0;
  parentNode.size = totalSize;
  parentNode.fileCount = fileCount;
  parentNode.dirCount = dirCount;

  // Yield occasionally to the event loop so the HTTP request can flush
  // progress / stay alive.
  await new Promise((r) => setImmediate(r));

  // Surface children only up to the requested expand depth; below that,
  // collapse this layer into a synthetic summary so the response stays
  // small.
  const showMyChildren = ctx.depth < ctx.maxDepth;
  if (showMyChildren) {
    parentNode.children = children;
  } else {
    const fSum = children.filter((c) => c && c.type === "file").reduce((a, c) => a + (c.size || 0), 0);
    const dCount = children.filter((c) => c && c.type === "directory").length;
    const fCount = children.filter((c) => c && c.type === "file").length;
    parentNode.children = [
      {
        name: `… ${dCount} folder${dCount === 1 ? "" : "s"} + ${fCount} file${fCount === 1 ? "" : "s"} (${formatSize(fSum)})`,
        path: absPath,
        type: "collapsed",
        size: fSum,
        synthetic: true,
      },
    ];
  }
}

function sortAndTrim(node, top) {
  if (!node.children || node.children.length === 0) return;
  // Carve out "inaccessible" placeholders so they always survive the top-N
  // trim — otherwise their size=0 would push them off the end and they'd
  // disappear entirely.
  const inacc = node.children.filter((c) => c.type === "inaccessible");
  const sortable = node.children.filter((c) => c.type !== "inaccessible");
  sortable.sort((a, b) => (b.size || 0) - (a.size || 0));
  let kept = sortable;
  if (sortable.length > top) {
    const head = sortable.slice(0, top);
    const dropped = sortable.slice(top);
    let otherSize = 0;
    for (const d of dropped) otherSize += d.size || 0;
    if (dropped.length > 0 && otherSize > 0) {
      head.push({
        name: `… (${dropped.length} more items, ${formatSize(otherSize)})`,
        path: node.path,
        type: "overflow",
        size: otherSize,
        synthetic: true,
      });
    }
    kept = head;
  }
  node.children = [...kept, ...inacc];
  for (const c of node.children) {
    if (c.type === "directory" && c.children) sortAndTrim(c, top);
  }
}

export function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 && i > 0 ? 2 : v < 100 && i > 0 ? 1 : 0)} ${units[i]}`;
}

/**
 * List available drives (Windows) or mount points (Unix).
 * On Windows returns [{ name: "C:", label: "System", ... }].
 * On macOS/Linux returns the single root mount.
 */
export async function listDrives() {
  if (process.platform === "win32") {
    return listWindowsDrives();
  }
  // Unix-like: just return "/".
  return [
    {
      name: "/",
      path: "/",
      label: "Root",
      size: 0,
      used: 0,
      available: 0,
    },
  ];
}

async function listWindowsDrives() {
  // powershell -NoProfile -Command "Get-PSDrive -PSProvider FileSystem"
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const pexec = promisify(execFile);
  let stdout;
  try {
    ({ stdout } = await pexec(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "Get-PSDrive -PSProvider FileSystem | Select-Object Name,Used,Free,Description,Root | ConvertTo-Json -Compress",
      ],
      { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }
    ));
  } catch (err) {
    // Fallback: enumerate A:..Z:
    return fallbackDriveList();
  }
  let rows;
  try {
    rows = JSON.parse(stdout);
  } catch {
    return fallbackDriveList();
  }
  if (!Array.isArray(rows)) rows = [rows];
  return rows.map((r) => ({
    name: `${r.Name}:`,
    path: `${r.Name}:\\`,
    label: (r.Description || r.Root || "").toString().trim() || r.Name,
    size: (r.Used || 0) + (r.Free || 0),
    used: r.Used || 0,
    available: r.Free || 0,
  }));
}

function fallbackDriveList() {
  const out = [];
  for (let c = 65; c <= 90; c++) {
    const letter = String.fromCharCode(c);
    out.push({ name: `${letter}:`, path: `${letter}:\\`, label: letter, size: 0, used: 0, available: 0 });
  }
  return out;
}
