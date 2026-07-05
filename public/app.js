// FreeSpace frontend — treemap + sidebar navigation.
// d3 is loaded as a UMD bundle via <script> in index.html and lives on window.d3.
const d3 = window.d3;
if (!d3) {
  document.body.innerHTML = '<div style="padding:40px;color:#f44;font-family:monospace">Failed to load d3 from /vendor/d3.min.js</div>';
  throw new Error("d3 not loaded");
}

// ---------- State ----------
const state = {
  drives: [],
  currentPath: null,        // absolute path of currently displayed directory
  history: [],              // [..., {path, depth, top}] — for "back" nav
  tree: null,               // last scan result
  selected: null,           // currently hovered/selected cell data
  palette: "tableau10",
  depth: 1,
  top: 200,
  isAdmin: false,           // true if server is elevated (can read Program Files etc.)
};

// ---------- DOM helpers ----------
const $ = (id) => document.getElementById(id);
const svg = d3.select("#treemap");

function setStatus(text, kind = "") {
  const el = $("status");
  el.textContent = text;
  el.className = "status" + (kind ? " " + kind : "");
}

function toast(msg, kind = "") {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast" + (kind ? " " + kind : "");
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), 3000);
}

function fmtSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0, v = bytes;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 && i > 0 ? 2 : v < 100 && i > 0 ? 1 : 0)} ${units[i]}`;
}

// ---------- Init ----------
init();

async function init() {
  await loadDrives();
  bindControls();
  $("hostname").textContent = "loading…";
  try {
    const meta = await fetch("/api/drives").then((r) => r.json());
    $("hostname").textContent = meta.hostname || "";
    state.isAdmin = !!meta.isAdmin;
    const banner = $("admin-banner");
    if (!state.isAdmin && process.platform === "win32") {
      banner.hidden = false;
      $("admin-cmd").textContent = `cd /d ${(meta.cwd || "E:\\\\freespace").replace(/\\\\/g, "\\")} && npm start`;
    } else {
      banner.hidden = true;
    }
  } catch {}
  resize();
  window.addEventListener("resize", resize);
}

async function loadDrives() {
  try {
    const { drives } = await fetch("/api/drives").then((r) => r.json());
    state.drives = drives;
    renderDrives();
  } catch (err) {
    toast("Failed to load drives: " + err.message, "err");
  }
}

function renderDrives() {
  const list = $("drive-list");
  list.innerHTML = "";
  for (const d of state.drives) {
    const li = document.createElement("li");
    li.className = "drive-item";
    li.dataset.path = d.path;
    const pct = d.size > 0 ? Math.min(100, (d.used / d.size) * 100) : 0;
    li.innerHTML = `
      <div class="drive-row1">
        <span class="drive-letter">${escapeHtml(d.name)}</span>
        <span class="drive-meta">${fmtSize(d.used)} / ${fmtSize(d.size)}</span>
      </div>
      <div class="drive-label">${escapeHtml(d.label || "")}</div>
      <div class="drive-bar"><div class="drive-bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
    `;
    li.addEventListener("click", () => selectDrive(d));
    list.appendChild(li);
  }
}

function selectDrive(d) {
  document.querySelectorAll(".drive-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.path === d.path);
  });
  state.history = [];
  scanPath(d.path);
}

function bindControls() {
  $("btn-refresh").addEventListener("click", () => {
    if (state.currentPath) scanPath(state.currentPath);
  });
  $("btn-copy-cmd")?.addEventListener("click", async () => {
    const cmd = $("admin-cmd").textContent;
    try { await navigator.clipboard.writeText(cmd); toast("Copied: " + cmd); }
    catch { toast("Copy failed — select the text manually", "err"); }
  });
  $("btn-up").addEventListener("click", goUp);
  $("btn-home").addEventListener("click", () => {
    const drive = state.drives.find((d) => state.currentPath?.toUpperCase().startsWith(d.name.toUpperCase()));
    if (drive) scanPath(drive.path);
  });
  $("depth").addEventListener("change", (e) => {
    state.depth = clampInt(e.target.value, 0, 6, 2);
    if (state.currentPath) scanPath(state.currentPath);
  });
  $("topn").addEventListener("change", (e) => {
    state.top = clampInt(e.target.value, 10, 2000, 200);
    if (state.currentPath) scanPath(state.currentPath);
  });
  $("palette").addEventListener("change", (e) => {
    state.palette = e.target.value;
    if (state.tree) renderTree(state.tree);
  });

  // Keyboard: Esc = go up
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") goUp();
    if (e.key === "F5" && state.currentPath) {
      e.preventDefault();
      scanPath(state.currentPath);
    }
  });
}

function clampInt(v, lo, hi, fallback) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, lo), hi);
}

// ---------- Scanning ----------
async function scanPath(p) {
  setStatus(`Scanning ${p}…`);
  $("empty").hidden = true;
  const ctrl = new AbortController();
  // Auto-cancel previous request to avoid race conditions on rapid clicks.
  if (scanPath._abort) scanPath._abort.abort();
  scanPath._abort = ctrl;

  const url = `/api/scan?path=${encodeURIComponent(p)}&depth=${state.depth}&top=${state.top}`;
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || `HTTP ${res.status}`);
    }
    const data = await res.json();
    state.currentPath = data.path;
    state.tree = data.tree;
    state.selected = null;
    const inacc = countInaccessible(data.tree);
    const inaccNote = inacc > 0
      ? ` — ⚠ ${inacc} inaccessible${state.isAdmin ? "" : ' (run as admin to see them)'}`
      : "";
    setStatus(
      `Showing ${p} — ${fmtSize(data.tree.size)} across ${data.tree.dirCount} folders, ${data.tree.fileCount} files (scanned in ${data.elapsedMs} ms)${inaccNote}`,
      inacc > 0 ? "warn" : "ok"
    );
    renderBreadcrumb();
    renderTree(data.tree);
    renderSelection(null);
  } catch (err) {
    if (err.name === "AbortError") return;
    setStatus(`Error: ${err.message}`, "err");
    toast(err.message, "err");
  }
}

function renderBreadcrumb() {
  const el = $("breadcrumb");
  el.innerHTML = "";
  if (!state.currentPath) return;
  const segs = splitPath(state.currentPath);
  segs.forEach((seg, i) => {
    const span = document.createElement("span");
    span.className = "crumb" + (i === segs.length - 1 ? " current" : "");
    span.textContent = seg.label;
    span.title = seg.path;
    span.addEventListener("click", () => scanPath(seg.path));
    el.appendChild(span);
    if (i < segs.length - 1) {
      const sep = document.createElement("span");
      sep.className = "muted";
      sep.textContent = "›";
      el.appendChild(sep);
    }
  });
  $("btn-up").disabled = segs.length <= 1;
  $("btn-home").disabled = false;
}

function splitPath(p) {
  // Windows-aware path splitter that walks the segments.
  const out = [];
  const isWin = /^[A-Za-z]:[\\/]/.test(p);
  if (isWin) {
    const drive = p.slice(0, 3); // "C:\\"
    out.push({ label: drive.replace(/\\$/, ""), path: drive });
    const rest = p.slice(3).replace(/[\\/]+$/, "");
    if (rest) {
      for (const part of rest.split(/[\\/]/)) {
        const prev = out[out.length - 1].path;
        const next = prev.replace(/[\\/]+$/, "") + "\\" + part;
        out.push({ label: part, path: next });
      }
    }
  } else {
    const parts = p.split("/").filter(Boolean);
    let acc = p.startsWith("/") ? "/" : "";
    out.push({ label: "/", path: "/" });
    for (const part of parts) {
      acc = acc === "/" ? "/" + part : acc + "/" + part;
      out.push({ label: part, path: acc });
    }
  }
  return out;
}

function goUp() {
  if (!state.currentPath) return;
  const segs = splitPath(state.currentPath);
  if (segs.length <= 1) return;
  scanPath(segs[segs.length - 2].path);
}

// ---------- Treemap rendering ----------
function getColorScale(palette) {
  switch (palette) {
    case "turbo": return d3.scaleSequential(d3.interpolateTurbo);
    case "magma": return d3.scaleSequential(d3.interpolateMagma);
    case "tableau10": return d3.scaleOrdinal(d3.schemeTableau10);
    case "viridis":
    default: return d3.scaleSequential(d3.interpolateViridis);
  }
}

function resize() {
  const wrap = $("treemap-wrap");
  svg.attr("viewBox", `0 0 ${wrap.clientWidth} ${wrap.clientHeight}`);
  svg.attr("width", wrap.clientWidth).attr("height", wrap.clientHeight);
  if (state.tree) renderTree(state.tree);
}

function renderTree(rootData) {
  const wrap = $("treemap-wrap");
  const width = wrap.clientWidth || 800;
  const height = wrap.clientHeight || 600;

  // Build d3 hierarchy. The scanner already computed each node's size
  // correctly: files = their own size, directories = grand-total of all
  // files beneath them. So we just feed d.size directly — d3 will NOT
  // re-aggregate because the value accessor always returns a value
  // (never undefined).
  const hier = d3.hierarchy(rootData)
    .sum((d) => Number(d.size) || 0)
    .sort((a, b) => (b.value || 0) - (a.value || 0));

  d3.treemap()
    .tile(d3.treemapSquarify)
    .size([width, height])
    .paddingInner(2)
    .paddingTop(18)
    .paddingRight(2)
    .paddingBottom(2)
    .paddingLeft(2)
    .round(true)(hier);

  // Collapse cells that the layout gave less than 4px on either axis.
  // When many children vary wildly in size (e.g. a drive root with 60
  // folders of which 5 are huge), squarify squeezes the small ones into
  // pixel-wide slivers that look like missing data. We replace them
  // with a single synthetic "… N tiny items (X MB)" so the treemap reads
  // cleanly.
  collapseSlivers(hier, 4);

  const color = getColorScale(state.palette);
  const maxDepth = Math.max(0, ...hier.descendants().map((d) => d.depth));
  // Size-based color: log scale so a 1MB cell and a 1TB cell don't both
  // land at the same extreme end of the gradient.
  const maxValue = hier.value || 1;
  const sizeColor = d3.scaleSequential((t) => d3.interpolatePlasma(t)).domain([0, 1]);
  function sizeToT(v) {
    if (!v || v <= 0) return 0;
    return Math.min(1, Math.log10(v + 1) / Math.log10(maxValue + 1));
  }

  // Clear previous content.
  svg.selectAll("*").remove();

  const g = svg.append("g").attr("class", "treemap-root");

  const all = hier.descendants();
  const internal = all.filter((d) => d.children);
  const leaves = all.filter((d) => !d.children);

  // Heuristic: a cell is too small to show any text if it's narrower than
  // ~50px or shorter than ~22px. Below that, label text becomes noise.
  const MIN_W = 50;
  const MIN_H = 22;

  // -------- Internal (directory) cells --------
  // A directory is its own visible block: a translucent colored rect for
  // the whole area, name+size text in the top padding strip. Children
  // (file leaves, collapsed badges) are drawn on top, brighter.
  const internalSel = g.selectAll("g.internal")
    .data(internal)
    .join("g")
    .attr("class", "cell internal")
    .attr("transform", (d) => `translate(${d.x0},${d.y0})`);

  internalSel.append("rect")
    .attr("class", "dir-bg")
    .attr("width", (d) => Math.max(0, d.x1 - d.x0))
    .attr("height", (d) => Math.max(0, d.y1 - d.y0))
    .attr("fill", (d) => sizeColor(sizeToT(d.value)))
    .attr("fill-opacity", 0.35)
    .attr("stroke", (d) => sizeColor(sizeToT(d.value)))
    .attr("stroke-opacity", 0.5)
    .attr("stroke-width", 1)
    .style("cursor", "pointer")
    .on("click", (event, d) => onCellClick(event, d))
    .on("contextmenu", (event, d) => { event.preventDefault(); showContextMenu(event, d); })
    .on("mousemove", (event, d) => onCellHover(event, d))
    .on("mouseleave", () => onCellLeave());

  internalSel.append("text")
    .attr("class", "name")
    .attr("x", 6)
    .attr("y", 14)
    .text((d) => {
      const w = d.x1 - d.x0;
      if (w < MIN_W) return "";
      return truncate(d.data.name, (w * 0.55) / 7);
    });

  internalSel.append("text")
    .attr("class", "size")
    .attr("x", (d) => d.x1 - d.x0 - 6)
    .attr("y", 14)
    .attr("text-anchor", "end")
    .text((d) => {
      if (d.x1 - d.x0 < MIN_W) return "";
      return fmtSize(d.value);
    });

  // -------- Leaves (files + collapsed summaries) --------
  const leaf = g.selectAll("g.leaf")
    .data(leaves)
    .join("g")
    .attr("class", (d) => `cell leaf ${d.data.type === "file" ? "file" : d.data.type === "collapsed" ? "collapsed" : "directory"}`)
    .attr("transform", (d) => `translate(${d.x0},${d.y0})`);

  leaf.append("rect")
    .attr("width", (d) => Math.max(0, d.x1 - d.x0))
    .attr("height", (d) => Math.max(0, d.y1 - d.y0))
    .attr("fill", (d) => sizeColor(sizeToT(d.value || 0)))
    .attr("fill-opacity", (d) => {
      if (d.data.type === "collapsed") return 0.55;
      if (d.data.type === "inaccessible") return 0.7;
      return 1;
    })
    .attr("stroke", (d) => d.data.type === "inaccessible" ? "#ef476f" : "rgba(0,0,0,0.4)")
    .attr("stroke-width", (d) => d.data.type === "inaccessible" ? 1.5 : 1)
    .on("click", (event, d) => onCellClick(event, d))
    .on("contextmenu", (event, d) => { event.preventDefault(); showContextMenu(event, d); })
    .on("mousemove", (event, d) => onCellHover(event, d))
    .on("mouseleave", () => onCellLeave());

  // Name (line 1) — for collapsed leaves, the synthetic name already
  // includes the summary text "… N folders + M files (X GB)", so we do NOT
  // draw a second size line on top of it (was causing visual duplication).
  leaf.append("text")
    .attr("class", "name")
    .attr("x", 6)
    .attr("y", (d) => {
      const tall = (d.y1 - d.y0) >= 44;
      const hasSize = d.data.type !== "collapsed" && (d.y1 - d.y0) >= 28;
      return tall ? (hasSize ? 14 : 18) : 14;
    })
    .text((d) => {
      const w = d.x1 - d.x0;
      const h = d.y1 - d.y0;
      if (w < MIN_W || h < 18) return "";
      return truncate(d.data.name, (w - 12) / 7);
    });

  // Size (line 2) — only on real file leaves, only if the cell is tall
  // enough to fit a second line without overlap.
  leaf.append("text")
    .attr("class", "size")
    .attr("x", 6)
    .attr("y", 30)
    .text((d) => {
      if (d.data.type === "collapsed") return "";
      if ((d.y1 - d.y0) < 36) return "";
      if ((d.x1 - d.x0) < MIN_W) return "";
      return fmtSize(d.value);
    });

  // Render legend
  renderLegend(sizeColor, maxDepth);
}

/**
 * Walk the laid-out tree and replace any cell with width<minPx OR
 * height<minPx with a synthetic overflow node. Aggregates size and
 * count so the user can still tell "there are N hidden tiny items
 * totalling X MB" in the corner of their parent.
 */
function collapseSlivers(root, minPx) {
  function visit(node) {
    if (!node.children || node.children.length === 0) return;
    // Visit depth-first so children get collapsed before their parent.
    for (const c of node.children) visit(c);
    // Now sweep: collect slivers and merge into a synthetic node.
    const slivers = [];
    const real = [];
    for (const c of node.children) {
      const w = c.x1 - c.x0;
      const h = c.y1 - c.y0;
      if (w < minPx || h < minPx) slivers.push(c);
      else real.push(c);
    }
    if (slivers.length === 0) return;
    let total = 0;
    for (const s of slivers) total += s.value || 0;
    // Place the synthetic in the bottom-right corner of the parent — a
    // small fixed-size badge that doesn't fight with the real children
    // for layout space. (Earlier we used slivers[0]'s own tiny rect,
    // which made the badge 1-2px wide and effectively invisible.)
    const parentW = node.x1 - node.x0;
    const parentH = node.y1 - node.y0;
    const badgeW = Math.min(120, Math.max(40, parentW * 0.3));
    const badgeH = 18;
    const bx0 = node.x1 - badgeW - 2;
    const by0 = Math.max(node.y0 + 2, node.y1 - badgeH - 2);
    real.push({
      data: {
        name: `… ${slivers.length} tiny (${fmtSize(total)})`,
        path: node.data?.path || "",
        type: "collapsed",
        size: total,
        synthetic: true,
      },
      value: total,
      x0: bx0, y0: by0, x1: bx0 + badgeW, y1: by0 + badgeH,
      depth: node.depth + 1,
    });
    node.children = real;
  }
  visit(root);
}

function colorForNode(d, color, maxDepth) {
  if (state.palette === "tableau10") {
    // Tableau maps by top-level folder name (stable across zooms).
    const key = (d.parent?.data?.name || d.data.name || "");
    return color(key);
  }
  // Sequential palettes: shade by depth (deeper = brighter), with a bit
  // of randomness seeded by name so colors don't pulse when re-rendering.
  const t = maxDepth > 0 ? d.depth / Math.max(maxDepth, 1) : 0;
  const jitter = (hashStr(d.data.name) % 100) / 1000; // ±0.05
  return color(Math.max(0, Math.min(1, t + jitter - 0.025)));
}

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function truncate(s, maxChars) {
  if (!s) return "";
  if (maxChars <= 2) return "…";
  return s.length > maxChars ? s.slice(0, Math.max(0, maxChars - 1)) + "…" : s;
}

function onCellClick(event, d) {
  if (d.data.type === "directory" && d.data.path) {
    scanPath(d.data.path);
  } else {
    // File — open the containing folder instead.
    if (d.parent?.data?.path) scanPath(d.parent.data.path);
  }
}

function onCellHover(event, d) {
  // Dim siblings visually.
  d3.selectAll("g.cell").classed("dim", (other) => other !== d && other.parent === d.parent);
  renderSelection(d.data);
}

function onCellLeave() {
  d3.selectAll("g.cell").classed("dim", false);
  renderSelection(state.selected || null);
}

function renderSelection(data) {
  state.selected = data;
  const el = $("selection");
  if (!data) {
    el.innerHTML = `<div class="muted">Click a block to inspect</div>`;
    return;
  }
  const parentPath = data.path ? parentDir(data.path) : "";
  el.innerHTML = `
    <div class="kv"><span class="k">Name</span><span class="v">${escapeHtml(data.name)}</span></div>
    <div class="kv"><span class="k">Type</span><span class="v">${data.type}</span></div>
    <div class="kv"><span class="k">Size</span><span class="v">${fmtSize(data.size || 0)}</span></div>
    <div class="kv"><span class="k">Files</span><span class="v">${data.fileCount ?? "—"}</span></div>
    <div class="kv"><span class="k">Folders</span><span class="v">${data.dirCount ?? "—"}</span></div>
    ${data.error ? `<div class="kv"><span class="k">Note</span><span class="v">${escapeHtml(data.error)}</span></div>` : ""}
    <div class="kv"><span class="k">Path</span></div>
    <div style="font-size:11px;color:var(--text);word-break:break-all;margin-top:4px">${escapeHtml(data.path || parentPath)}</div>
  `;
}

function renderLegend(color, maxDepth) {
  const el = $("legend");
  el.innerHTML = "";
  if (state.palette === "tableau10") {
    // Show top 8 colors in palette.
    const keys = d3.schemeTableau10.slice(0, 8);
    for (const c of keys) {
      const item = document.createElement("div");
      item.className = "item";
      item.innerHTML = `<span class="sw" style="background:${c}"></span><span>${c}</span>`;
      el.appendChild(item);
    }
  } else {
    // Gradient legend for sequential palettes.
    const stops = 12;
    for (let i = 0; i < stops; i++) {
      const t = i / (stops - 1);
      const item = document.createElement("div");
      item.className = "item";
      item.innerHTML = `<span class="sw" style="background:${color(t)}"></span><span>${(t * 100).toFixed(0)}%</span>`;
      el.appendChild(item);
    }
    const note = document.createElement("div");
    note.className = "item";
    note.innerHTML = `<span>${state.palette} · ${maxDepth + 1} depth levels · click block to drill in · right-click to go up</span>`;
    el.appendChild(note);
  }
}

// ---------- Utilities ----------
function parentDir(p) {
  if (!p) return "";
  const isWin = /^[A-Za-z]:[\\/]/.test(p);
  if (isWin) {
    if (p.length <= 3) return p;
    return p.replace(/[\\/][^\\/]*$/, "");
  }
  const idx = p.lastIndexOf("/");
  return idx <= 0 ? "/" : p.slice(0, idx);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
  }[c]));
}

// Count "inaccessible" placeholders anywhere in the tree.
function countInaccessible(node) {
  if (!node) return 0;
  if (node.type === "inaccessible") return 1;
  if (!node.children) return 0;
  let n = 0;
  for (const c of node.children) n += countInaccessible(c);
  return n;
}

function isWindowsRootPath(p) {
  return /^[A-Za-z]:[\\/]?$/.test(p);
}

function isPosixRootPath(p) {
  return p === "/" || p === "";
}

// ---------- Context menu ----------
let contextMenuTarget = null; // d3 node data the menu is currently acting on

function showContextMenu(event, d) {
  hideContextMenu();
  contextMenuTarget = d;

  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.id = "context-menu";

  // Header — what we're hovering over
  const header = document.createElement("div");
  header.className = "ctx-header";
  header.innerHTML = `
    <div class="ctx-name">${escapeHtml(d.data.name)}</div>
    <div class="ctx-meta">${d.data.type} · ${fmtSize(d.data.size || 0)}</div>
  `;
  menu.appendChild(header);

  // Up one level — only if not at drive root
  if (state.currentPath && splitPath(state.currentPath).length > 1) {
    menu.appendChild(ctxItem("↑  Up one level", () => { hideContextMenu(); goUp(); }));
  }
  // Drill in (directory)
  if (d.data.type === "directory" && d.data.path && d.depth < maxCellDepth(d)) {
    menu.appendChild(ctxItem("→  Drill in", () => { hideContextMenu(); scanPath(d.data.path); }));
  }
  // Refresh
  menu.appendChild(ctxItem("↻  Refresh scan", () => { hideContextMenu(); scanPath(state.currentPath); }));

  // Divider + dangerous action
  const divider = document.createElement("div");
  divider.className = "ctx-divider";
  menu.appendChild(divider);

  const del = ctxItem("🗑  Delete…", () => { hideContextMenu(); openDeleteModal(d.data); }, "danger");
  menu.appendChild(del);

  // Position near the cursor, but clamp to viewport.
  const x = event.clientX;
  const y = event.clientY;
  document.body.appendChild(menu);
  const r = menu.getBoundingClientRect();
  const px = Math.min(x, window.innerWidth - r.width - 8);
  const py = Math.min(y, window.innerHeight - r.height - 8);
  menu.style.left = px + "px";
  menu.style.top = py + "px";

  // Click outside / Esc to dismiss.
  setTimeout(() => {
    document.addEventListener("click", hideContextMenu, { once: true });
  }, 0);
  document.addEventListener("keydown", ctxEscHandler);
}

function ctxEscHandler(e) {
  if (e.key === "Escape") hideContextMenu();
}

function hideContextMenu() {
  const m = document.getElementById("context-menu");
  if (m) m.remove();
  document.removeEventListener("keydown", ctxEscHandler);
  contextMenuTarget = null;
}

function ctxItem(label, onClick, kind = "") {
  const item = document.createElement("button");
  item.className = "ctx-item" + (kind ? " " + kind : "");
  item.textContent = label;
  item.addEventListener("click", onClick);
  return item;
}

function maxCellDepth(d) {
  // The leaf's `d.depth` can go up to depth+topN. We don't pre-render beyond
  // what the server returned; this is just a safety check.
  return Infinity;
}

// ---------- Delete confirmation modal ----------
let pendingDelete = null; // { path, name, type, size }

function openDeleteModal(data) {
  // Reject synthetic overflow nodes (the "… (N more items)" block).
  if (data.synthetic || data.type === "overflow") {
    toast("This is a grouped placeholder, not a real path", "err");
    return;
  }
  if (!data.path) {
    toast("No path to delete", "err");
    return;
  }
  // Only block deleting the drive root itself (e.g. "E:\", "C:\", "C:").
  // Any other path — including immediate children of the root — is allowed.
  if (isWindowsRootPath(data.path) || isPosixRootPath(data.path)) {
    toast("Refusing to delete a drive root (e.g. C:\\, E:\\)", "err");
    return;
  }
  pendingDelete = {
    path: data.path,
    name: data.name,
    type: data.type,
    size: data.size || 0,
    fileCount: data.fileCount || 0,
    dirCount: data.dirCount || 0,
  };
  const m = document.createElement("div");
  m.className = "modal-backdrop";
  m.id = "delete-modal";
  m.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="dm-title">
      <div class="modal-header danger">
        <div class="modal-title" id="dm-title">Delete ${pendingDelete.type}</div>
        <button class="modal-x" id="dm-x" aria-label="Close">×</button>
      </div>
      <div class="modal-body">
        <p>This action <strong>cannot be undone</strong>. The item will be permanently removed from disk.</p>
        <div class="dm-grid">
          <div class="dm-k">Name</div><div class="dm-v">${escapeHtml(pendingDelete.name)}</div>
          <div class="dm-k">Type</div><div class="dm-v">${pendingDelete.type}</div>
          <div class="dm-k">Size</div><div class="dm-v">${fmtSize(pendingDelete.size)}</div>
          <div class="dm-k">Files</div><div class="dm-v">${pendingDelete.fileCount || "—"}</div>
          <div class="dm-k">Folders</div><div class="dm-v">${pendingDelete.dirCount || "—"}</div>
          <div class="dm-k">Path</div><div class="dm-v mono">${escapeHtml(pendingDelete.path)}</div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn" id="dm-cancel">Cancel</button>
        <button class="btn danger" id="dm-confirm">Delete</button>
      </div>
    </div>
  `;
  document.body.appendChild(m);
  const confirmBtn = m.querySelector("#dm-confirm");
  const close = () => closeDeleteModal();
  m.querySelector("#dm-x").addEventListener("click", close);
  m.querySelector("#dm-cancel").addEventListener("click", close);
  m.addEventListener("click", (e) => { if (e.target === m) close(); });
  confirmBtn.addEventListener("click", doDelete);
  setTimeout(() => confirmBtn.focus(), 0);
}

function closeDeleteModal() {
  const m = document.getElementById("delete-modal");
  if (m) m.remove();
  pendingDelete = null;
}

async function doDelete() {
  if (!pendingDelete) return;
  const btn = document.querySelector("#dm-confirm");
  if (btn) { btn.disabled = true; btn.textContent = "Deleting…"; }
  try {
    const res = await fetch(`/api/delete?path=${encodeURIComponent(pendingDelete.path)}`, {
      method: "DELETE",
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
    toast(`Deleted: ${pendingDelete.name}`);
    closeDeleteModal();
    // Refresh the current view to reflect the change.
    if (state.currentPath) scanPath(state.currentPath);
  } catch (err) {
    if (btn) { btn.disabled = false; btn.textContent = "Delete"; }
    toast("Delete failed: " + err.message, "err");
  }
}
