/* ===================================================================
   SfRD OBB Annotator
   Pure client-side (file://-safe, no ES modules, no server).
   =================================================================== */
(function () {
"use strict";

/* ----------------------------------------------------------------- *
 *  Small utilities
 * ----------------------------------------------------------------- */
function $(sel) { return document.querySelector(sel); }
function el(tag, cls, text) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
function uid() { return (uid._n = (uid._n || 0) + 1); }

function classColor(index) {
  var hue = (index * 137.508) % 360; // golden-angle spacing
  return "hsl(" + hue.toFixed(1) + " 78% 58%)";
}

function fmt(n) { return (Math.round(n * 1e6) / 1e6).toString(); }

function toast(msg, kind) {
  var host = $("#toastHost");
  var t = el("div", "toast" + (kind ? " " + kind : ""), msg);
  host.appendChild(t);
  setTimeout(function () {
    t.style.opacity = "0";
    t.style.transition = "opacity .25s";
    setTimeout(function () { t.remove(); }, 260);
  }, 2600);
}

function showLoading(text, sub) {
  $("#loadingOverlay").hidden = false;
  $("#loadingText").textContent = text || "Loading\u2026";
  $("#loadingSub").textContent = sub || "";
}
function updateLoading(text, sub) {
  if (text !== undefined) $("#loadingText").textContent = text;
  if (sub !== undefined) $("#loadingSub").textContent = sub;
}
function hideLoading() { $("#loadingOverlay").hidden = true; }

window.addEventListener("error", function (e) {
  console.error("[sfrd-obb-annotator] uncaught error:", e.error || e.message);
  hideLoading();
  toast("Unexpected error: " + (e.message || (e.error && e.error.message) || "see console (F12) for details"), "err");
});
window.addEventListener("unhandledrejection", function (e) {
  console.error("[sfrd-obb-annotator] unhandled promise rejection:", e.reason);
  hideLoading();
  var msg = (e.reason && (e.reason.message || e.reason)) || "see console (F12) for details";
  toast("Unexpected error: " + msg, "err");
});

/* ----------------------------------------------------------------- *
 *  Global state
 * ----------------------------------------------------------------- */
var state = {
  projectName: "annotations",
  classes: [],          // [{cid, name}]  (cid = permanent id, position = export index)
  classVisible: {},     // cid -> bool
  images: [],           // [{name, path, width, height, blob, url, boxes:[Box], nextBoxId}]
  currentImageIndex: -1,

  selection: new Set(), // set of box.id for the CURRENT image only
  tool: "select",       // 'select' | 'draw'
  view: { panX: 0, panY: 0, zoom: 1 },

  history: [],
  future: [],

  shadeOverlaps: true,  // darken areas where boxes overlap
  colorByLabels: false, // tint boxes with their label colors (diagonal stripes when multi-labeled)
  showLineItems: true,  // outline + number each line item on the canvas

  saveFormat: "json",   // 'json' (SfRD JSON, annotations.json) | 'sfrd' (SfRD-OBB txt labels, YOLO-OBB compatible)
  templateGroups: [],   // ordered template group names (SfRD template suggestion "components")

  loaded: false,
  dirty: false
};

// Box = {
//   id, pts: Float64Array(8) normalized [x1,y1,x2,y2,x3,y3,x4,y4], labels: number[] (cids),
//   bbox: [minX,minY,maxX,maxY] normalized (derived),
//   li: number|null   -- id of the line item (in this image) the box belongs to; null = regular field
//   empty: boolean    -- the field is present in the layout but has no value
//   text: string      -- transcribed value (exported as the VRDU mention text)
// }
// Image additionally has lineItems: number[] (ordered line item ids -- the order IS the line item
// index used on export) and nextLiId. A line item exists as long as at least one box refers to it;
// ids in lineItems with no boxes are simply skipped (see effectiveLineItems), so undoing a delete
// brings a line item back at its original position.

function makeBox(im, pts, labels, props) {
  var b = {
    id: im.nextBoxId++,
    pts: pts instanceof Float64Array ? pts : new Float64Array(pts),
    labels: labels,
    li: (props && props.li != null) ? props.li : null,
    empty: !!(props && props.empty),
    text: (props && typeof props.text === "string") ? props.text : ""
  };
  recomputeBBox(b);
  return b;
}

function ensureImageLineItemFields(im) {
  if (!Array.isArray(im.lineItems)) im.lineItems = [];
  if (!(im.nextLiId > 0)) im.nextLiId = 1;
  (im.boxes || []).forEach(function (b) {
    if (b.li === undefined) b.li = null;
    if (b.empty === undefined) b.empty = false;
    if (typeof b.text !== "string") b.text = "";
    if (b.li != null && b.li >= im.nextLiId) im.nextLiId = b.li + 1;
  });
}

// Ordered, non-empty line items of an image: [{id, index, boxes:[Box]}].
function effectiveLineItems(im) {
  var byId = new Map();
  (im.boxes || []).forEach(function (b) {
    if (b.li == null || !b.labels.length) return;
    var arr = byId.get(b.li);
    if (!arr) { arr = []; byId.set(b.li, arr); }
    arr.push(b);
  });
  var out = [], seen = new Set();
  (im.lineItems || []).forEach(function (id) {
    if (seen.has(id) || !byId.has(id)) return;
    seen.add(id);
    out.push({ id: id, boxes: byId.get(id) });
  });
  // ids referenced by boxes but missing from the order list go last (defensive)
  Array.from(byId.keys()).sort(function (a, z) { return a - z; }).forEach(function (id) {
    if (!seen.has(id)) { seen.add(id); out.push({ id: id, boxes: byId.get(id) }); }
  });
  out.forEach(function (li, i) { li.index = i; });
  return out;
}
function lineItemIndexMap(im) {
  var m = new Map();
  effectiveLineItems(im).forEach(function (li) { m.set(li.id, li.index); });
  return m;
}

// A box is shown unless ALL of its labels belong to hidden classes. Boxes with no labels at all
// ("unlabeled", e.g. after unticking their last label) are always shown, in UNLABELED_COLOR, so
// they can still be selected and given a label again.
var UNLABELED_COLOR = "#6e7480"; // mid grey: readable on white pages and on the dark canvas
function boxIsVisible(b) {
  if (!b.labels.length) return true;
  for (var i = 0; i < b.labels.length; i++) if (state.classVisible[b.labels[i]] !== false) return true;
  return false;
}

var LI_COLORS = ["#7fd1ff", "#ffb454", "#c38fff", "#48d597", "#ff7eb6", "#e6e86b"];
function lineItemColor(index) { return LI_COLORS[index % LI_COLORS.length]; }

function classPos(cid) {
  for (var i = 0; i < state.classes.length; i++) if (state.classes[i].cid === cid) return i;
  return -1;
}
function classByCid(cid) {
  for (var i = 0; i < state.classes.length; i++) if (state.classes[i].cid === cid) return state.classes[i];
  return null;
}
function currentImage() {
  return state.currentImageIndex >= 0 ? state.images[state.currentImageIndex] : null;
}

function recomputeBBox(box) {
  var p = box.pts, minX = p[0], maxX = p[0], minY = p[1], maxY = p[1];
  for (var i = 2; i < 8; i += 2) {
    if (p[i] < minX) minX = p[i]; if (p[i] > maxX) maxX = p[i];
    if (p[i + 1] < minY) minY = p[i + 1]; if (p[i + 1] > maxY) maxY = p[i + 1];
  }
  box.bbox = [minX, minY, maxX, maxY];
}

/* ----------------------------------------------------------------- *
 *  DOM refs (populated on DOMContentLoaded)
 * ----------------------------------------------------------------- */
var dom = {};

/* ----------------------------------------------------------------- *
 *  ZIP LOADING
 * ----------------------------------------------------------------- */
function pickBaseName(path) {
  var parts = path.split("/");
  return parts[parts.length - 1];
}

function guessMime(name) {
  var n = name.toLowerCase();
  if (n.endsWith(".png")) return "image/png";
  if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
  if (n.endsWith(".bmp")) return "image/bmp";
  if (n.endsWith(".webp")) return "image/webp";
  if (n.endsWith(".gif")) return "image/gif";
  return "application/octet-stream";
}

function roundCoord(x) {
  // collapse floating-point serialization noise while staying far below any
  // meaningful precision loss (1e-7 normalized ~ 0.001px on a 10000px image)
  return Math.round(x * 1e7) / 1e7;
}

function canonicalPolyKey(coordsArr) {
  // Returns a key that is identical for the same quadrilateral regardless of
  // which vertex it starts at or which winding direction it was written in.
  // This matters because duplicate coordinate lines for a multi-labeled box
  // are only guaranteed to describe the same geometry -- some exporters
  // (including patched ones) may re-emit the vertex list starting at a
  // different corner or in the opposite winding order for each label copy,
  // which would otherwise make each copy look like a distinct box.
  var pts = [];
  for (var i = 0; i < 8; i += 2) pts.push(roundCoord(coordsArr[i]) + "," + roundCoord(coordsArr[i + 1]));
  var best = null;
  for (var reflect = 0; reflect < 2; reflect++) {
    var base = reflect ? pts.slice().reverse() : pts;
    for (var rot = 0; rot < 4; rot++) {
      var s = base.slice(rot).concat(base.slice(0, rot)).join("|");
      if (best === null || s < best) best = s;
    }
  }
  return best;
}

// posInfo(pos) -> { base: index into the project's base class names, li: line-item index | null }.
// Returns { boxes: [{pts, labels:[base idx], li, lines:[raw line numbers]}], nonExactMerges }
function parseLabelText(text, posInfo) {
  var lines = text.split(/\r\n|\n|\r/);
  var groups = new Map(); // canonicalKey#li -> {pts, labels:[], firstRaw, li, lines}
  var nonExactMerges = 0;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    var toks = line.split(/\s+/);
    if (toks.length < 9) continue;
    var cls = parseInt(toks[0], 10);
    if (!isFinite(cls) || cls < 0) continue;
    var coordsArr = new Array(8);
    for (var k = 0; k < 8; k++) coordsArr[k] = parseFloat(toks[k + 1]);
    var info = posInfo(cls);
    var rawKey = toks.slice(1, 9).join(",");
    // the line item is part of the key: the same rectangle used as a regular field and as a
    // line-item field (or in two different line items) stays two separate boxes
    var key = canonicalPolyKey(coordsArr) + "#" + (info.li == null ? "-" : info.li);
    var g = groups.get(key);
    if (!g) {
      g = { pts: new Float64Array(coordsArr), labels: [], firstRaw: rawKey, li: info.li, lines: [] };
      groups.set(key, g);
    } else if (rawKey !== g.firstRaw) {
      nonExactMerges++;
    }
    if (g.labels.indexOf(info.base) === -1) g.labels.push(info.base);
    g.lines.push(i);
  }
  var boxes = [];
  groups.forEach(function (g) { boxes.push({ pts: g.pts, labels: g.labels, li: g.li, lines: g.lines }); });
  return { boxes: boxes, nonExactMerges: nonExactMerges };
}

/* ---- Template groups ----------------------------------------------------------------------
 * SfRD's template suggestion (structuralizer --suggest_templates) writes
 *   suggested_templates/component<i>/p<rank>_<original file name>
 * one folder per connected component of the alignment graph (= one template), p0 being the most
 * central page. Any image found in a "component<i>" folder joins template group "component<i>",
 * with the rank taken from its "p<rank>_" prefix. */
function templateInfoFromPath(path) {
  var parts = String(path || "").split("/");
  var group = null;
  for (var i = parts.length - 2; i >= 0; i--) {
    if (/^component\d+$/i.test(parts[i])) { group = parts[i]; break; }
  }
  var m = /^p(\d+)_/i.exec(parts[parts.length - 1] || "");
  return { group: group, rank: group && m ? parseInt(m[1], 10) : null };
}
function compareTemplateGroupNames(a, b) {
  var na = /(\d+)$/.exec(a), nb = /(\d+)$/.exec(b);
  if (na && nb && a.replace(/\d+$/, "") === b.replace(/\d+$/, "")) return parseInt(na[1], 10) - parseInt(nb[1], 10);
  return a < b ? -1 : a > b ? 1 : 0;
}
// image order: by template group (in the given order, ungrouped last), then rank, then name
function sortImagesByGroup(images, groupOrder) {
  function gi(im) { var k = im.group == null ? -1 : groupOrder.indexOf(im.group); return k < 0 ? 1e9 : k; }
  return images.slice().sort(function (a, b) {
    return (gi(a) - gi(b)) ||
      ((a.rank == null ? 1e9 : a.rank) - (b.rank == null ? 1e9 : b.rank)) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  });
}
function collectGroupOrder(images, preferred) {
  var order = (preferred || []).filter(function (g, i, arr) { return typeof g === "string" && g && arr.indexOf(g) === i; });
  var extra = [];
  images.forEach(function (im) { if (im.group && order.indexOf(im.group) < 0 && extra.indexOf(im.group) < 0) extra.push(im.group); });
  extra.sort(compareTemplateGroupNames);
  return order.concat(extra);
}

/* ---- Images only (e.g. an SfRD template suggestion folder/zip) ----------------------------- */
async function parseImagesOnlyProject(ctx) {
  if (!ctx.allImageEntries.length) throw new Error("No images found.");
  var images = ctx.allImageEntries.map(function (ie) {
    var t = templateInfoFromPath(ie.path);
    return { name: ie.name, path: ie.path, _entry: ie.entry, boxesRaw: [], group: t.group, rank: t.rank };
  });
  dedupeImageNames(images);
  var nGrouped = images.filter(function (im) { return im.group; }).length;
  var groups = collectGroupOrder(images, []);
  var top = ctx.allImageEntries[0].path.split("/");
  var name = top.length > 1 ? top[0] : "annotations";
  if (/^component\d+$/i.test(name)) name = "suggested_templates";
  return {
    projectName: name, classNames: ["object"], classFlags: [], images: images, templateGroups: groups,
    notes: nGrouped ? ["Template suggestions: " + nGrouped + " image(s) in " + groups.length + " template group(s)."] : []
  };
}
// image names must be unique (they key labels/<stem>.txt); suffix duplicates from different folders
function dedupeImageNames(images) {
  var seen = {};
  images.forEach(function (im) {
    var name = im.name, base = name.replace(/\.[^.]+$/, ""), ext = (name.match(/\.[^.]+$/) || [""])[0], n = 1;
    while (seen[name.replace(/\.[^.]+$/, "").toLowerCase()]) name = base + "_" + (n++) + ext;
    seen[name.replace(/\.[^.]+$/, "").toLowerCase()] = true;
    im.name = name;
  });
}

/* ---- SfRD JSON (annotations.json + images/) ------------------------------------------------
 * The editor's own format; see saveSfrdJsonZip and README for the layout. Coordinates in the file
 * are pixels of the image size stored next to them, converted to normalized ones after decoding. */
async function parseSfrdJsonProject(ctx) {
  var doc;
  try { doc = JSON.parse(await ctx.jsonEntry.entry.async("string")); }
  catch (e) { throw new Error(pickBaseName(ctx.jsonEntry.path) + " is not valid JSON: " + e.message); }
  if (!doc || doc.format !== "sfrd-annotations") throw new Error(pickBaseName(ctx.jsonEntry.path) + " is not an SfRD JSON annotation file (\"format\" must be \"sfrd-annotations\").");
  var notes = [];
  if (doc.version > 2) notes.push("annotations.json is format version " + doc.version + "; this editor knows up to version 2 \u2014 unknown fields were ignored.");

  // version 1 marked choice options in-band (name prefix __ / ||); from version 2 on they are
  // flags on the class: {"name", "blackout": "underline"|"crossout", "choice_group": "..."}
  var inband = !(doc.version >= 2);
  var classNames = [], classFlags = [];
  function classIdx(name) {
    var i = classNames.indexOf(name);
    if (i < 0) { classNames.push(name); classFlags.push(inband ? inbandBlackout(name) : null); i = classNames.length - 1; }
    return i;
  }
  (doc.classes || []).forEach(function (c) {
    var n = typeof c === "string" ? c : (c && c.name);
    if (typeof n !== "string" || !n) return;
    var k = classIdx(n);
    if (!inband && c && typeof c === "object") classFlags[k] = normBlackout(c.blackout, c.choice_group);
  });

  var baseDir = ctx.jsonEntry.path.indexOf("/") >= 0 ? ctx.jsonEntry.path.replace(/[^/]*$/, "") : "";
  var byPath = {}, byName = {};
  ctx.allImageEntries.forEach(function (ie) { byPath[ie.path] = ie; if (!byName[ie.name]) byName[ie.name] = ie; });

  var images = [], missing = [], bad = 0, used = new Set();
  (doc.images || []).forEach(function (rec) {
    if (!rec || typeof rec.file !== "string") { bad++; return; }
    var ie = byPath[baseDir + rec.file] || byPath[rec.file] || byName[pickBaseName(rec.file)];
    if (!ie || used.has(ie)) { missing.push(rec.file); return; }
    used.add(ie);
    var boxesRaw = [];
    (rec.boxes || []).forEach(function (b) {
      var pts = null;
      if (b && Array.isArray(b.obb) && b.obb.length === 4) {
        pts = [];
        b.obb.forEach(function (p) { pts.push(Number(p && p[0]), Number(p && p[1])); });
      } else if (b && Array.isArray(b.rect) && b.rect.length === 4) { // [x0, y0, x1, y1], handy when writing by hand
        var r = b.rect.map(Number);
        pts = [r[0], r[1], r[2], r[1], r[2], r[3], r[0], r[3]];
      }
      if (!pts || pts.some(function (v) { return !isFinite(v); })) { bad++; return; }
      var labels = [];
      (Array.isArray(b.labels) ? b.labels : (typeof b.label === "string" ? [b.label] : [])).forEach(function (n) {
        if (typeof n !== "string" || !n) return;
        var k = classIdx(n);
        if (labels.indexOf(k) < 0) labels.push(k);
      });
      boxesRaw.push({
        pts: pts, labels: labels,
        li: (Number.isInteger(b.line_item) && b.line_item >= 0) ? b.line_item : null,
        empty: b.empty === true, text: typeof b.text === "string" ? b.text : ""
      });
    });
    var t = templateInfoFromPath(ie.path);
    images.push({
      name: ie.name, path: ie.path, _entry: ie.entry, boxesRaw: boxesRaw,
      pxRef: { w: Number(rec.width) || 0, h: Number(rec.height) || 0 },
      group: typeof rec.template_group === "string" && rec.template_group ? rec.template_group : t.group,
      rank: Number.isInteger(rec.template_rank) ? rec.template_rank : t.rank
    });
  });
  if (missing.length) notes.push(missing.length + " image(s) listed in annotations.json were not found and were skipped: " + missing.slice(0, 3).join(", ") + (missing.length > 3 ? ", \u2026" : ""));
  if (bad) notes.push(bad + " malformed box(es)/image entries were skipped.");
  if (!images.length) throw new Error("None of the images listed in annotations.json were found in the zip/folder.");
  if (!classNames.length) classNames.push("object");
  var tg = (doc.template_groups || []).map(function (g) { return typeof g === "string" ? g : (g && g.name); });
  return {
    projectName: (typeof doc.project === "string" && doc.project) || ctx.jsonEntry.path.split("/")[0] || "annotations",
    classNames: classNames, classFlags: classFlags, images: images, templateGroups: collectGroupOrder(images, tg), notes: notes
  };
}

/* ---- SfRD-OBB zip (classes.txt + labels/*.txt [+ notes.json]) ------------------------------
 * Line items are collapsed into numbered classes (<field>_<lineItemIndex>) on save. notes.json
 * carries an "sfrd" section mapping those collapsed class positions back to their base class and
 * line-item index (plus per-line empty flags / texts), so a saved zip re-opens losslessly. Without
 * that section every class is taken literally (a class named "class_0" is never second-guessed). */
async function parseSfrdObbProject(ctx) {
  var rawNames = [];
  if (ctx.classesEntry) {
    var txt = await ctx.classesEntry.async("string");
    rawNames = txt.split(/\r\n|\n|\r/).filter(function (l, idx, arr) { return !(l === "" && idx === arr.length - 1); });
  }
  var sfrd = null;
  if (ctx.notesEntry) {
    try {
      var notes = JSON.parse(await ctx.notesEntry.async("string"));
      if (notes && notes.sfrd && typeof notes.sfrd === "object") sfrd = notes.sfrd;
    } catch (e) { console.warn("[sfrd-obb-annotator] notes.json is not valid JSON -- ignored", e); }
  }
  var liMap = (sfrd && sfrd.line_item_classes) || {};
  // choice options: our notes.json records the original names and groups behind SfRD's in-band
  // "__<n>_" / "||<n>_" names; plain SfRD-OBB files (no sfrd section) are read the in-band way
  var choiceMap = (sfrd && sfrd.choice_classes) || {};

  var baseNames = [], baseFlags = [], rawToBase = {};
  rawNames.forEach(function (name, pos) {
    if (liMap[pos]) return;
    rawToBase[pos] = baseNames.length;
    var ch = choiceMap[pos];
    if (ch && typeof ch.name === "string") { baseNames.push(ch.name); baseFlags.push(normBlackout(ch.blackout, ch.choice_group)); }
    else { baseNames.push(name); baseFlags.push(sfrd ? null : inbandBlackout(name)); }
  });
  function baseByName(name) {
    var i = baseNames.indexOf(name);
    if (i < 0) { baseNames.push(name); baseFlags.push(sfrd ? null : inbandBlackout(name)); i = baseNames.length - 1; }
    return i;
  }
  var posCache = {};
  function posInfo(pos) {
    if (posCache[pos]) return posCache[pos];
    var info;
    var m = liMap[pos];
    if (m && typeof m.base === "string" && m.line_item >= 0) {
      info = { base: baseByName(m.base), li: m.line_item | 0 };
    } else {
      if (rawToBase[pos] === undefined) { // class id beyond classes.txt
        rawToBase[pos] = baseNames.length;
        baseNames.push(rawNames[pos] !== undefined ? rawNames[pos] : "class_" + pos);
        baseFlags.push(sfrd ? null : inbandBlackout(baseNames[baseNames.length - 1]));
      }
      info = { base: rawToBase[pos], li: null };
    }
    posCache[pos] = info;
    return info;
  }

  var labelByStem = {};
  ctx.labelEntries.forEach(function (le) { labelByStem[le.name] = le; });
  var images = [], totalNonExactMerges = 0;
  var sfrdImages = (sfrd && sfrd.images) || {};
  for (var i = 0; i < ctx.imageEntries.length; i++) {
    var ie = ctx.imageEntries[i];
    var stem = ie.name.replace(/\.[^.]+$/, "");
    var boxesRaw = [];
    var le = labelByStem[stem];
    if (le) {
      var parsed = parseLabelText(await le.entry.async("string"), posInfo);
      totalNonExactMerges += parsed.nonExactMerges;
      var extra = sfrdImages[ie.name] || sfrdImages[stem] || {};
      var emptySet = new Set(extra.empty_lines || []);
      var texts = extra.text || {};
      boxesRaw = parsed.boxes.map(function (b) {
        var empty = false, text = "";
        b.lines.forEach(function (ln) {
          if (emptySet.has(ln)) empty = true;
          if (!text && typeof texts[ln] === "string") text = texts[ln];
        });
        return { pts: b.pts, labels: b.labels, li: b.li, empty: empty, text: text };
      });
    }
    var ex = sfrdImages[ie.name] || sfrdImages[stem] || {};
    var tp = templateInfoFromPath(ie.path);
    images.push({
      name: ie.name, path: ie.path, _entry: ie.entry, boxesRaw: boxesRaw,
      group: typeof ex.template_group === "string" ? ex.template_group : tp.group,
      rank: Number.isInteger(ex.template_rank) ? ex.template_rank : tp.rank
    });
  }
  var notesOut = [];
  if (totalNonExactMerges > 0) {
    console.warn("[sfrd-obb-annotator] " + totalNonExactMerges + " multi-label line(s) shared a box only after rounding/reordering, not as exact text -- saving will normalize these.");
    notesOut.push(totalNonExactMerges + " multi-label box(es) had reordered/rounded duplicate coordinates — merged and will be written back out consistently on save.");
  }
  if (!baseNames.length) baseNames.push("object");
  var refPath = ctx.classesEntry ? ctx.classesEntry.name : ctx.imageEntries[0].path;
  return { projectName: refPath.split("/")[0], classNames: baseNames, classFlags: baseFlags, images: images,
           templateGroups: collectGroupOrder(images, (sfrd && sfrd.template_groups) || []), notes: notesOut };
}

/* ---- VRDU zip (main/dataset.jsonl + main/meta.json + images) --------------------------------
 * Import only. Reads the extended mentions of earlier versions of this editor ([text, bbox, segments, obb, empty]) as well
 * as plain VRDU ones ([text, bbox, segments]). Every dataset record needs a matching image file
 * (same file name, or same name stem) somewhere in the zip; records without one are skipped,
 * since the original corpus ships PDFs, which this tool cannot render. */
async function readMaybeGzipText(entry, path) {
  if (!/\.gz$/i.test(path)) return entry.async("string");
  if (typeof DecompressionStream === "undefined") throw new Error(pickBaseName(path) + " is gzipped and this browser cannot decompress it — run `gzip -d` on it first.");
  var buf = await entry.async("uint8array");
  var stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}

async function parseVrduProject(ctx) {
  var classNames = [];
  function classIdx(name) {
    var i = classNames.indexOf(name);
    if (i < 0) { classNames.push(name); i = classNames.length - 1; }
    return i;
  }
  if (ctx.metaEntry) {
    try {
      var meta = JSON.parse(await ctx.metaEntry.async("string"));
      var mf = (meta && meta.entity_name_to_match_func) || {};
      Object.keys(mf).forEach(classIdx);
      Object.keys((meta && meta.entity_appearance_pattern) || {}).forEach(classIdx);
    } catch (e) { console.warn("[sfrd-obb-annotator] meta.json is not valid JSON -- ignored", e); }
  }

  var imgByName = {}, imgByStem = {};
  ctx.allImageEntries.forEach(function (ie) {
    if (!imgByName[ie.name]) imgByName[ie.name] = ie;
    var st = ie.name.replace(/\.[^.]+$/, "");
    if (!imgByStem[st]) imgByStem[st] = ie;
  });

  var text = await readMaybeGzipText(ctx.datasetEntry.entry, ctx.datasetEntry.path);
  var lines = text.split(/\r\n|\n|\r/);
  var images = [], noImage = 0, otherPage = 0, badMentions = 0, used = new Set();

  function mentionToRaw(m, labelIdx, liIdx) {
    if (!Array.isArray(m)) { badMentions++; return null; }
    var quad = null;
    if (Array.isArray(m[3]) && m[3].length === 9) quad = m[3];          // extended: obb field
    else if (Array.isArray(m[1]) && m[1].length === 9) quad = m[1];     // obb given in place of bbox
    var page, pts;
    if (quad) {
      page = quad[0];
      pts = quad.slice(1, 9).map(Number);
    } else if (Array.isArray(m[1]) && m[1].length === 5) {
      var b = m[1].map(Number);
      page = b[0];
      pts = [b[1], b[2], b[3], b[2], b[3], b[4], b[1], b[4]];
    } else { badMentions++; return null; }
    if (pts.some(function (v) { return !isFinite(v); })) { badMentions++; return null; }
    if (page !== 0) { otherPage++; return null; }
    return {
      pts: pts, label: labelIdx, li: liIdx,
      empty: m[4] === true,
      text: typeof m[0] === "string" ? m[0] : ""
    };
  }

  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    var rec;
    try { rec = JSON.parse(line); } catch (e) { console.warn("[sfrd-obb-annotator] dataset line " + (i + 1) + " is not valid JSON -- skipped"); continue; }
    if (!rec || typeof rec.filename !== "string") continue;
    var base = pickBaseName(rec.filename);
    var ie = imgByName[base] || imgByStem[base.replace(/\.[^.]+$/, "")];
    if (!ie || used.has(ie)) { noImage++; continue; }
    used.add(ie);

    var raws = [], liCounter = 0;
    (rec.annotations || []).forEach(function (a) {
      if (!Array.isArray(a) || a.length < 2 || !Array.isArray(a[1])) return;
      if (typeof a[0] === "string") {
        var ci = classIdx(a[0]);
        a[1].forEach(function (m) { var r = mentionToRaw(m, ci, null); if (r) raws.push(r); });
      } else if (Array.isArray(a[0])) {
        var names = a[0], liIdx = liCounter++;
        a[1].forEach(function (group) {
          if (!Array.isArray(group)) return;
          group.forEach(function (m, j) {
            if (typeof names[j] !== "string") { badMentions++; return; }
            var r = mentionToRaw(m, classIdx(names[j]), liIdx);
            if (r) raws.push(r);
          });
        });
      }
    });

    // a multi-labeled box is written as one mention per label: merge identical geometry back
    var groups = new Map(), boxesRaw = [];
    raws.forEach(function (r) {
      var key = canonicalPolyKey(r.pts) + "#" + (r.li == null ? "-" : r.li) + "#" + (r.empty ? 1 : 0);
      var g = groups.get(key);
      if (!g) {
        g = { pts: new Float64Array(r.pts), labels: [], li: r.li, empty: r.empty, text: r.text };
        groups.set(key, g);
        boxesRaw.push(g);
      }
      if (g.labels.indexOf(r.label) === -1) g.labels.push(r.label);
      if (!g.text && r.text) g.text = r.text;
    });
    var tv = templateInfoFromPath(ie.path);
    images.push({ name: ie.name, path: ie.path, _entry: ie.entry, boxesRaw: boxesRaw, group: tv.group, rank: tv.rank });
  }

  var notesOut = [];
  if (noImage) notesOut.push(noImage + " document(s) in dataset.jsonl had no matching image file in the zip and were skipped (PDFs are not supported — add page images).");
  if (otherPage) notesOut.push(otherPage + " annotation(s) on pages other than the first were skipped (one image per document).");
  if (badMentions) notesOut.push(badMentions + " malformed annotation(s) were skipped.");
  if (!images.length) throw new Error("dataset.jsonl has no documents with a matching image file in the zip.");
  if (!classNames.length) classNames.push("object");
  return {
    projectName: ctx.datasetEntry.path.split("/")[0] || "annotations",
    classNames: classNames, classFlags: classNames.map(inbandBlackout), images: images, templateGroups: collectGroupOrder(images, []), notes: notesOut
  };
}

async function loadZipFile(file) {
  console.log("[sfrd-obb-annotator] loadZipFile start:", file.name, file.size, "bytes");
  showLoading("Reading zip\u2026", file.name);
  var zip;
  try { zip = await JSZip.loadAsync(file); }
  catch (err) { hideLoading(); console.error(err); toast("Failed to read zip: " + err.message, "err"); return; }
  return loadProjectFromZip(zip, file.name);
}

// A dropped/picked folder is wrapped in an in-memory JSZip (files are referenced, not copied),
// so folders and zips go through exactly the same loader.
// files: [{file: File, path: "folder/sub/name.ext"}]
async function loadFolderFiles(files, label) {
  var zip = new JSZip();
  files.forEach(function (f) { zip.file(f.path, f.file, { binary: true }); });
  return loadProjectFromZip(zip, label || "folder");
}

async function loadProjectFromZip(zip, sourceName) {
  showLoading("Reading\u2026", sourceName);
  try {
    console.log("[sfrd-obb-annotator] project source opened, entry count:", Object.keys(zip.files).length);
    var files = zip.files;
    var ctx = {
      jsonEntry: null,
      classesEntry: null, notesEntry: null, datasetEntry: null, metaEntry: null,
      labelEntries: [],    // {path, name, entry}
      imageEntries: [],    // {path, name, entry}   images under images/
      allImageEntries: []  // {path, name, entry}   images anywhere
    };

    Object.keys(files).forEach(function (path) {
      var f = files[path];
      if (f.dir || /(^|\/)__MACOSX\//.test(path)) return;
      var base = pickBaseName(path);
      if (base === "annotations.json") {
        if (!ctx.jsonEntry || path.split("/").length < ctx.jsonEntry.path.split("/").length) ctx.jsonEntry = { path: path, entry: f };
      }
      else if (base === "classes.txt") ctx.classesEntry = f;
      else if (base === "notes.json") ctx.notesEntry = f;
      else if (base === "meta.json") ctx.metaEntry = f;
      else if (base === "dataset.jsonl" || base === "dataset.jsonl.gz") {
        if (!ctx.datasetEntry || /\.gz$/.test(ctx.datasetEntry.path)) ctx.datasetEntry = { path: path, entry: f };
      } else if (/\/labels\//.test("/" + path) && base.toLowerCase().endsWith(".txt")) {
        ctx.labelEntries.push({ path: path, name: base.replace(/\.txt$/i, ""), entry: f });
      } else if (/\.(jpe?g|png|bmp|webp|gif)$/i.test(base)) {
        var rec = { path: path, name: base, entry: f };
        ctx.allImageEntries.push(rec);
        if (/\/images\//.test("/" + path)) ctx.imageEntries.push(rec);
      }
    });

    // which format: SfRD JSON > VRDU > SfRD-OBB > plain images (e.g. SfRD template suggestions)
    var kind = ctx.jsonEntry ? "SfRD JSON" : ctx.datasetEntry ? "VRDU" :
      ((ctx.classesEntry || ctx.labelEntries.length) && ctx.imageEntries.length) ? "SfRD-OBB" : "images";
    if (!ctx.allImageEntries.length) throw new Error("No images found (expected an SfRD JSON, SfRD-OBB or VRDU project, or a folder of images).");
    console.log("[sfrd-obb-annotator] format:", kind, "| images:", ctx.allImageEntries.length, "| label files:", ctx.labelEntries.length);

    if (kind === "images" && state.loaded && state.images.length) {
      hideLoading();
      var nGroups = collectGroupOrder(ctx.allImageEntries.map(function (ie) { return templateInfoFromPath(ie.path); }), []).length;
      if (confirm(sourceName + " contains only images (" + ctx.allImageEntries.length + (nGroups ? ", in " + nGroups + " template group(s)" : "") + ").\n\n" +
          "OK: add them to the current project\nCancel: open them as a new project (the current one is closed)")) {
        await addImagesFromFiles(await zipImageItems(zip));
        return;
      }
      showLoading("Reading\u2026", sourceName);
    }

    updateLoading("Parsing labels\u2026");
    var parsed = kind === "SfRD JSON" ? await parseSfrdJsonProject(ctx) :
                 kind === "VRDU" ? await parseVrduProject(ctx) :
                 kind === "SfRD-OBB" ? await parseSfrdObbProject(ctx) : await parseImagesOnlyProject(ctx);
    var groupOrder = parsed.templateGroups || collectGroupOrder(parsed.images, []);
    var images = sortImagesByGroup(parsed.images, groupOrder).map(function (p) {
      return { name: p.name, path: p.path, width: 0, height: 0, blob: null, url: null,
               boxesRaw: p.boxesRaw, pxRef: p.pxRef || null, boxes: null, nextBoxId: 1, lineItems: [], nextLiId: 1,
               group: p.group || null, rank: p.rank != null ? p.rank : null, _entry: p._entry };
    });
    state.projectName = parsed.projectName || "annotations";
    var classNames = parsed.classNames;
    console.log("[sfrd-obb-annotator] labels parsed for all images, class count:", classNames.length);

    // load image blobs + dimensions (need dims to convert normalized coords)
    updateLoading("Decoding images…", "0 / " + images.length);
    var CONC = 4;
    var idx = 0;
    var IMG_DECODE_TIMEOUT_MS = 20000;
    async function decodeOneImage(im) {
      var blob = await im._entry.async("blob");
      var typedBlob = blob.slice(0, blob.size, guessMime(im.name));
      im.blob = typedBlob;
      im.url = URL.createObjectURL(typedBlob);
      var dims = await new Promise(function (resolve) {
        var settled = false;
        var timer = setTimeout(function () {
          if (settled) return;
          settled = true;
          console.warn("[sfrd-obb-annotator] Timed out waiting for browser to decode image dimensions:", im.name, "- falling back to 1000x1000. The image will likely still display, but coordinate scaling may be off until this is investigated.");
          resolve({ w: 1000, h: 1000, failed: true });
        }, IMG_DECODE_TIMEOUT_MS);
        var img = new Image();
        img.onload = function () {
          if (settled) return;
          settled = true; clearTimeout(timer);
          resolve({ w: img.naturalWidth || 1000, h: img.naturalHeight || 1000 });
        };
        img.onerror = function (e) {
          if (settled) return;
          settled = true; clearTimeout(timer);
          console.warn("[sfrd-obb-annotator] Browser could not decode image:", im.name, e);
          resolve({ w: 1000, h: 1000, failed: true });
        };
        img.src = im.url;
      });
      im.width = dims.w; im.height = dims.h;
      if (dims.failed) im._decodeFailed = true;
    }
    async function worker() {
      while (idx < images.length) {
        var myIdx = idx++;
        var im = images[myIdx];
        await decodeOneImage(im);
        updateLoading("Decoding images…", (myIdx + 1) + " / " + images.length + "  (" + im.name + ")");
      }
    }
    var workers = [];
    for (var w = 0; w < CONC; w++) workers.push(worker());
    await Promise.all(workers);
    console.log("[sfrd-obb-annotator] all images decoded");
    var failedImgs = images.filter(function (im) { return im._decodeFailed; }).map(function (im) { return im.name; });
    if (failedImgs.length) {
      toast("Could not read pixel dimensions for: " + failedImgs.join(", ") + ". Boxes may be misaligned on those images.", "err");
    }

    // Build the class list FIRST, so we have a parsed-class-index -> internal cid mapping ready
    // before we touch any box. (Parsed box labels are 0-based positions in classNames -- NOT the
    // same id-space as our internal `cid`s, which are an arbitrary incrementing counter used so
    // class renames/reorders/deletes never require rewriting every box. Every box label must be
    // translated through this table exactly once, right here.)
    var flags = parsed.classFlags || [];
    state.classes = classNames.map(function (name, i) { return { cid: uid(), name: name, blackout: flags[i] || null }; });
    var posToCid = state.classes.map(function (c) { return c.cid; });

    // finalize boxes with ids, translating positions -> cids and line-item indices -> line item ids
    images.forEach(function (im) {
      var liIdxToId = new Map();
      im.boxesRaw.forEach(function (b) { if (b.li != null) liIdxToId.set(b.li, null); });
      Array.from(liIdxToId.keys()).sort(function (a, z) { return a - z; }).forEach(function (k) {
        var id = im.nextLiId++;
        liIdxToId.set(k, id);
        im.lineItems.push(id);
      });
      var boxes = [];
      // SfRD JSON stores pixels of the image size written next to them -> normalize
      var sx = im.pxRef ? 1 / (im.pxRef.w || im.width || 1) : 1, sy = im.pxRef ? 1 / (im.pxRef.h || im.height || 1) : 1;
      im.boxesRaw.forEach(function (b) {
        if (im.pxRef) b.pts = b.pts.map(function (v, k) { return v * (k % 2 ? sy : sx); });
        var mappedLabels = [];
        b.labels.forEach(function (pos) {
          var cid = posToCid[pos];
          if (cid !== undefined) mappedLabels.push(cid);
          else console.warn("[sfrd-obb-annotator] label references unknown class position " + pos + " in " + im.name + " -- dropped");
        });
        mappedLabels.sort(function (a, z) { return a - z; }); // cid order == class position order (see posToCid)
        boxes.push(makeBox(im, b.pts, mappedLabels, {
          li: b.li != null ? liIdxToId.get(b.li) : null, empty: b.empty, text: b.text
        }));
      });
      im.boxes = boxes;
      delete im.boxesRaw;
      delete im._entry;
      delete im.pxRef;
    });

    // commit to state
    state.classVisible = {};
    state.classes.forEach(function (c) { state.classVisible[c.cid] = true; });
    state.templateGroups = groupOrder.slice();
    state.images = images;
    state.currentImageIndex = -1; // switchToImage(0) below (via onProjectLoaded) performs the real init
    state.selection = new Set();
    state.history = []; state.future = [];
    state.loaded = true;
    state.dirty = false;
    setSaveFormat(kind === "SfRD-OBB" ? "sfrd" : "json");

    hideLoading();
    var nLi = images.reduce(function (s, im) { return s + im.lineItems.length; }, 0);
    toast((kind === "images" ? "Opened " + images.length + " image(s) as a new project" :
      "Loaded " + kind + " project: " + images.length + " image(s), " + state.classes.length + " classes") +
      (nLi ? ", " + nLi + " line item(s)" : "") +
      (state.templateGroups.length ? ", " + state.templateGroups.length + " template group(s)" : "") + ".", "ok");
    parsed.notes.forEach(function (n) { toast(n, /skipped/.test(n) ? "err" : "ok"); });
    onProjectLoaded();
  } catch (err) {
    hideLoading();
    console.error(err);
    toast("Failed to load project: " + err.message, "err");
  }
}

/* ----------------------------------------------------------------- *
 *  ZIP EXPORT
 * ----------------------------------------------------------------- */
function setSaveFormat(fmtName) {
  state.saveFormat = fmtName === "sfrd" ? "sfrd" : "json";
  if (dom.saveFormat) dom.saveFormat.value = state.saveFormat;
}

async function saveZip() {
  if (!state.loaded) return;
  var nUnlabeled = 0;
  state.images.forEach(function (im) { im.boxes.forEach(function (b) { if (!b.labels.length) nUnlabeled++; }); });
  if (state.saveFormat === "json") return saveSfrdJsonZip();
  if (nUnlabeled) toast(nUnlabeled + " unlabeled box(es) are not exported \u2014 SfRD-OBB needs a class per box (SfRD JSON keeps them).", "err");
  return saveSfrdObbZip();
}

async function finishZipDownload(zip, filename) {
  var blob = await zip.generateAsync({ type: "blob" }, function (meta) {
    updateLoading("Compressing…", meta.percent.toFixed(0) + "%");
  });
  var a = document.createElement("a");
  var url = URL.createObjectURL(blob);
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  state.dirty = false;
  hideLoading();
  toast("Saved " + filename, "ok");
}

function numR(x) { return Math.round(x * 1e8) / 1e8; }

async function saveSfrdObbZip() {
  showLoading("Building SfRD-OBB zip…");
  try {
    var zip = new JSZip();
    var root = zip.folder(state.projectName || "annotations");
    var imgFolder = root.folder("images");
    var lblFolder = root.folder("labels");

    // Collapsed line-item classes are appended after the regular classes (whose positions stay
    // exactly as in the class list): for every class used inside a line item anywhere in the
    // project, <name>_0 .. <name>_<N-1>, N = the most line items on any one image.
    var maxLi = 0, liCids = new Set();
    state.images.forEach(function (im) {
      var eff = effectiveLineItems(im);
      if (eff.length > maxLi) maxLi = eff.length;
      eff.forEach(function (li) { li.boxes.forEach(function (b) { b.labels.forEach(function (cid) { liCids.add(cid); }); }); });
    });
    // choice options get SfRD's in-band names (__<n>_name / ||<n>_name); originals go to notes.json
    var enc = sfrdObbClassNames();
    var names = enc.names.slice();
    if (enc.regularLookingLikeChoice.length) toast("Regular class(es) starting with __ or || will be read as choice options by SfRD: " + enc.regularLookingLikeChoice.slice(0, 3).join(", "), "err");
    var collapsedPos = {}, liClassMeta = {};
    state.classes.forEach(function (c, ci) {
      if (!liCids.has(c.cid)) return;
      for (var k = 0; k < maxLi; k++) {
        var pos = names.length;
        names.push(enc.names[ci] + "_" + k);
        collapsedPos[c.cid + ":" + k] = pos;
        liClassMeta[pos] = { base: c.name, base_index: ci, line_item: k };
      }
    });
    var clash = names.filter(function (n, i) { return names.indexOf(n) !== i; });
    if (clash.length) toast("Class name clash after numbering line items: " + clash.slice(0, 4).join(", ") + " — notes.json still tells them apart.", "err");

    root.file("classes.txt", names.join("\n") + "\n");

    var perImage = {};
    for (var i = 0; i < state.images.length; i++) {
      var im = state.images[i];
      updateLoading("Building SfRD-OBB zip…", "image " + (i + 1) + " / " + state.images.length);
      if (im.blob) imgFolder.file(im.name, im.blob, { compression: "STORE" });
      var idxMap = lineItemIndexMap(im);
      var lines = [], emptyLines = [], texts = {};
      im.boxes.forEach(function (box) {
        if (!box.labels.length) return;
        var coordStr = "";
        for (var k = 0; k < 8; k++) coordStr += " " + fmt(box.pts[k]);
        var liIdx = box.li != null ? idxMap.get(box.li) : undefined;
        var first = true;
        box.labels.forEach(function (cid) {
          var pos = liIdx !== undefined ? collapsedPos[cid + ":" + liIdx] : classPos(cid);
          if (pos === undefined || pos < 0) return;
          var ln = lines.length;
          lines.push(pos + coordStr);
          if (box.empty) emptyLines.push(ln);
          if (first && box.text) texts[ln] = box.text;
          first = false;
        });
      });
      lblFolder.file(im.name.replace(/\.[^.]+$/, "") + ".txt", lines.join("\n") + (lines.length ? "\n" : ""));
      if (emptyLines.length || Object.keys(texts).length || im.group) {
        var rec = {};
        if (im.group) { rec.template_group = im.group; if (im.rank != null) rec.template_rank = im.rank; }
        if (emptyLines.length) rec.empty_lines = emptyLines;
        if (Object.keys(texts).length) rec.text = texts;
        perImage[im.name] = rec;
      }
    }

    var notes = {
      categories: names.map(function (n, idx) { return { id: String(idx), name: n }; }),
      info: { year: new Date().getFullYear(), version: "1.0", contributor: "SfRD OBB Annotator" },
      sfrd: {
        format: "sfrd-obb", version: 1,
        // collapsed class position -> {base class name, its position, line-item index}
        line_item_classes: liClassMeta,
        // choice option classes: position -> original name, mode and choice group (their names in
        // classes.txt carry SfRD's in-band "__<n>_" / "||<n>_" form)
        choice_classes: enc.choiceMeta,
        // template groups (SfRD template suggestion components), in order
        template_groups: usedTemplateGroups(),
        // per image: template group/rank, label-file line numbers (0-based) of empty fields, box texts by line number
        images: perImage
      }
    };
    root.file("notes.json", JSON.stringify(notes, null, 2));

    await finishZipDownload(zip, (state.projectName || "annotations") + "_sfrd-obb.zip");
  } catch (err) {
    hideLoading();
    console.error(err);
    toast("Failed to save zip: " + err.message, "err");
  }
}

// Template groups that are in use (or explicitly created), in display order.
function usedTemplateGroups() {
  return collectGroupOrder(state.images, state.templateGroups);
}

/* ---- SfRD JSON export -------------------------------------------------------------------
 * One human-readable annotations.json next to images/. Everything is named, nothing positional:
 *   classes          class names in order (order = SfRD label-path order, see "labels")
 *   template_groups  template group names in order
 *   images[]         file, width, height, template_group, template_rank, boxes[]
 *   boxes[]          labels (class names), line_item (0-based index on this image), empty, text,
 *                    obb: four [x, y] corners in pixels of this image (x right, y down)
 * Written with one box per line so the file reads (and diffs) like a table. */
function jsonInline(v) {
  if (Array.isArray(v)) return "[" + v.map(jsonInline).join(", ") + "]";
  if (v && typeof v === "object") {
    return "{" + Object.keys(v).map(function (k) { return JSON.stringify(k) + ": " + jsonInline(v[k]); }).join(", ") + "}";
  }
  return JSON.stringify(v);
}
function jsonReadable(v, ind, key) {
  ind = ind || "";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  var inner = ind + "  ";
  if (Array.isArray(v)) {
    if (!v.length) return "[]";
    var flat = v.every(function (x) { return x === null || typeof x !== "object"; });
    if (flat && jsonInline(v).length <= 100) return jsonInline(v);
    if (key === "boxes") return "[\n" + v.map(function (x) { return inner + jsonInline(x); }).join(",\n") + "\n" + ind + "]";
    return "[\n" + v.map(function (x) { return inner + jsonReadable(x, inner); }).join(",\n") + "\n" + ind + "]";
  }
  var keys = Object.keys(v);
  if (!keys.length) return "{}";
  var simple = keys.every(function (k) { return v[k] === null || typeof v[k] !== "object"; });
  if (simple && jsonInline(v).length <= 100) return jsonInline(v);
  return "{\n" + keys.map(function (k) { return inner + JSON.stringify(k) + ": " + jsonReadable(v[k], inner, k); }).join(",\n") + "\n" + ind + "}";
}
function px2(x) { return Math.round(x * 100) / 100; }

function buildSfrdJsonDoc() {
  var names = state.classes.map(function (c) { return c.name; });
  var dup = names.filter(function (n, i) { return names.indexOf(n) !== i; });
  if (dup.length) throw new Error("Class names must be unique in SfRD JSON (labels are stored by name): " + dup.slice(0, 4).join(", "));
  var doc = {
    format: "sfrd-annotations",
    version: 2,
    about: "Boxes: obb = 4 corners [x, y] in pixels of the image (x right, y down from the top-left), " +
      "labels = class names (SfRD label = labels joined by '->'), line_item = 0-based line item index on the image, " +
      "empty = field present but blank. Classes with blackout = underline/crossout are options of the choice_group.",
    project: state.projectName || "annotations",
    classes: state.classes.map(function (c) {
      var bo = classBlackout(c), o = { name: c.name };
      if (bo) { o.blackout = bo.mode; o.choice_group = bo.group; }
      return o;
    }),
    template_groups: usedTemplateGroups(),
    images: []
  };
  state.images.forEach(function (im) {
    var idxMap = lineItemIndexMap(im);
    var W = im.width || 1, H = im.height || 1;
    var rec = { file: "images/" + im.name, width: im.width, height: im.height };
    if (im.group) { rec.template_group = im.group; if (im.rank != null) rec.template_rank = im.rank; }
    rec.boxes = im.boxes.map(function (b) {
      var o = { labels: state.classes.filter(function (c) { return b.labels.indexOf(c.cid) !== -1; }).map(function (c) { return c.name; }) };
      var k = b.li != null ? idxMap.get(b.li) : undefined;
      if (k !== undefined) o.line_item = k;
      if (b.empty) o.empty = true;
      if (b.text) o.text = b.text;
      o.obb = [];
      for (var q = 0; q < 8; q += 2) o.obb.push([px2(b.pts[q] * W), px2(b.pts[q + 1] * H)]);
      return o;
    });
    doc.images.push(rec);
  });
  return doc;
}

async function saveSfrdJsonZip() {
  showLoading("Building SfRD JSON zip…");
  try {
    var doc = buildSfrdJsonDoc();
    var zip = new JSZip();
    var root = zip.folder(state.projectName || "annotations");
    var imgFolder = root.folder("images");
    state.images.forEach(function (im) { if (im.blob) imgFolder.file(im.name, im.blob, { compression: "STORE" }); });
    root.file("annotations.json", jsonReadable(doc) + "\n");
    await finishZipDownload(zip, (state.projectName || "annotations") + "_sfrd.zip");
  } catch (err) {
    hideLoading();
    console.error(err);
    toast("Failed to save: " + err.message, "err");
  }
}

/* ----------------------------------------------------------------- *
 *  BROWSER LOCAL STORAGE (autosave via IndexedDB)
 *
 *  localStorage itself is capped at a few MB and can't hold binary
 *  image data, so the actual project (including image bytes) is kept
 *  in IndexedDB -- this is what browsers use under the hood for any
 *  "save to this browser" feature that involves files. Two object
 *  stores are used: "images" (rarely-changing blobs, keyed by image
 *  name) and "meta" (everything else -- classes, boxes, project name,
 *  current image -- written frequently but cheaply since it carries
 *  no binary data). Zip import/export remains the portable, primary
 *  save mechanism; this is purely a local crash/reload safety net.
 * ----------------------------------------------------------------- */
var IDB_NAME = "sfrd_obb_annotator_db";
// backups written by earlier versions of the app (before the rename) are moved over on first open
var LEGACY_IDB_NAME = "yolo_obb_editor_db";
var IDB_VERSION = 1;
var idbOpenPromise = null;
var AUTOSAVE_ENABLED = !!(typeof window !== "undefined" && window.indexedDB);

function openIDB() {
  if (idbOpenPromise) return idbOpenPromise;
  idbOpenPromise = new Promise(function (resolve, reject) {
    if (!window.indexedDB) { reject(new Error("IndexedDB is not available in this browser/context")); return; }
    var req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = function (e) {
      var db = e.target.result;
      if (!db.objectStoreNames.contains("images")) db.createObjectStore("images", { keyPath: "name" });
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
    };
    req.onsuccess = function (e) {
      var db = e.target.result;
      var mig = window.SfrdIdbMigrate ? window.SfrdIdbMigrate.migrateInto(LEGACY_IDB_NAME, db) : Promise.resolve();
      mig.catch(function (err) { console.warn("[sfrd-obb-annotator] legacy backup migration failed:", err); })
        .then(function () { resolve(db); });
    };
    req.onerror = function (e) { reject((e.target && e.target.error) || new Error("IndexedDB open failed")); };
  });
  return idbOpenPromise;
}
function idbPut(storeName, value) {
  return openIDB().then(function (db) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).put(value);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
    });
  });
}
function idbGet(storeName, key) {
  return openIDB().then(function (db) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, "readonly");
      var req = tx.objectStore(storeName).get(key);
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  });
}
function idbGetAllKeys(storeName) {
  return openIDB().then(function (db) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, "readonly");
      var req = tx.objectStore(storeName).getAllKeys();
      req.onsuccess = function () { resolve(req.result || []); };
      req.onerror = function () { reject(req.error); };
    });
  });
}
function idbDelete(storeName, key) {
  return openIDB().then(function (db) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
    });
  });
}
function idbClear(storeName) {
  return openIDB().then(function (db) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).clear();
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
    });
  });
}

function setAutosaveStatus(text) {
  if (dom.autosaveStatus) dom.autosaveStatus.textContent = text;
}

var autosaveTimer = null;
var autosavePendingFull = false;
function scheduleAutosave(full) {
  if (!AUTOSAVE_ENABLED || !state.loaded) return;
  autosavePendingFull = autosavePendingFull || !!full;
  if (autosaveTimer) clearTimeout(autosaveTimer);
  setAutosaveStatus("Backup pending\u2026");
  autosaveTimer = setTimeout(function () {
    var doFull = autosavePendingFull;
    autosavePendingFull = false;
    runAutosave(doFull);
  }, 1500);
}

async function runAutosave(full) {
  if (!AUTOSAVE_ENABLED || !state.loaded) return;
  try {
    setAutosaveStatus("Saving to browser\u2026");
    if (full) {
      for (var i = 0; i < state.images.length; i++) {
        var im = state.images[i];
        if (im.blob) await idbPut("images", { name: im.name, blob: im.blob, width: im.width, height: im.height });
      }
      var currentNames = {};
      state.images.forEach(function (imm) { currentNames[imm.name] = true; });
      var storedKeys = await idbGetAllKeys("images");
      for (var s = 0; s < storedKeys.length; s++) {
        if (!currentNames[storedKeys[s]]) await idbDelete("images", storedKeys[s]);
      }
    }
    var perImageBoxes = {}, perImageNextBoxId = {}, perImageLineItems = {}, perImageNextLiId = {}, imageOrder = [];
    var perImageTemplate = {};
    state.images.forEach(function (imm) {
      imageOrder.push(imm.name);
      if (imm.group) perImageTemplate[imm.name] = { group: imm.group, rank: imm.rank };
      perImageNextBoxId[imm.name] = imm.nextBoxId;
      perImageNextLiId[imm.name] = imm.nextLiId || 1;
      // keep only line items that still have boxes (stale ids only matter for in-session undo)
      perImageLineItems[imm.name] = effectiveLineItems(imm).map(function (li) { return li.id; });
      perImageBoxes[imm.name] = imm.boxes.map(function (b) {
        var r = { id: b.id, pts: Array.prototype.slice.call(b.pts), labels: b.labels.slice() };
        if (b.li != null) r.li = b.li;
        if (b.empty) r.empty = true;
        if (b.text) r.text = b.text;
        return r;
      });
    });
    await idbPut("meta", {
      key: "current",
      projectName: state.projectName,
      classes: state.classes.map(function (c) { return { cid: c.cid, name: c.name, blackout: c.blackout || null }; }),
      classVisible: state.classVisible,
      uidCounter: uid._n || 0,
      currentImageIndex: state.currentImageIndex,
      imageOrder: imageOrder,
      perImageBoxes: perImageBoxes,
      perImageNextBoxId: perImageNextBoxId,
      perImageLineItems: perImageLineItems,
      perImageNextLiId: perImageNextLiId,
      saveFormat: state.saveFormat,
      templateGroups: state.templateGroups,
      perImageTemplate: perImageTemplate,
      schema: 4,
      savedAt: Date.now()
    });
    setAutosaveStatus("Backed up " + new Date().toLocaleTimeString());
  } catch (err) {
    console.warn("[sfrd-obb-annotator] autosave failed:", err);
    var quota = err && (err.name === "QuotaExceededError" || /quota/i.test(err.message || ""));
    setAutosaveStatus(quota ? "Browser storage full" : "Backup unavailable");
    if (!quota) AUTOSAVE_ENABLED = false; // don't keep retrying a broken environment forever
  }
}

async function clearAllPersistence() {
  try {
    await idbClear("images");
    await idbClear("meta");
    setAutosaveStatus("");
  } catch (err) {
    console.warn("[sfrd-obb-annotator] failed to clear browser storage:", err);
  }
}

var pendingRestoreMeta = null;
async function checkForAutosavedProject() {
  if (!AUTOSAVE_ENABLED) return;
  try {
    var meta = await idbGet("meta", "current");
    if (meta && meta.imageOrder) showRestoreBanner(meta);
  } catch (err) {
    console.warn("[sfrd-obb-annotator] could not check for an autosaved project:", err);
    AUTOSAVE_ENABLED = false;
  }
}

function showRestoreBanner(meta) {
  pendingRestoreMeta = meta;
  var when = meta.savedAt ? new Date(meta.savedAt).toLocaleString() : "an earlier session";
  dom.restoreBannerText.textContent =
    "Found a browser backup of \u201c" + (meta.projectName || "annotations") + "\u201d (" +
    (meta.imageOrder || []).length + " image(s)), saved " + when + ".";
  dom.restoreBanner.hidden = false;
}

async function restoreAutosavedProject() {
  var meta = pendingRestoreMeta;
  if (!meta) return;
  dom.restoreBanner.hidden = true;
  showLoading("Restoring browser backup\u2026");
  try {
    var images = [];
    for (var i = 0; i < meta.imageOrder.length; i++) {
      var name = meta.imageOrder[i];
      var rec = await idbGet("images", name);
      if (!rec) { console.warn("[sfrd-obb-annotator] missing stored image data for", name, "-- skipped"); continue; }
      var url = URL.createObjectURL(rec.blob);
      var boxesRaw = meta.perImageBoxes[name] || [];
      // older backups (schema 1) have no li/empty/text -- they default to regular, non-empty boxes
      var boxes = boxesRaw.map(function (b) {
        return {
          id: b.id, pts: new Float64Array(b.pts), labels: b.labels.slice(),
          li: b.li != null ? b.li : null, empty: !!b.empty, text: typeof b.text === "string" ? b.text : ""
        };
      });
      boxes.forEach(recomputeBBox);
      var rimg = {
        name: name, path: name, width: rec.width, height: rec.height,
        blob: rec.blob, url: url, boxes: boxes,
        nextBoxId: (meta.perImageNextBoxId && meta.perImageNextBoxId[name]) || 1,
        lineItems: ((meta.perImageLineItems && meta.perImageLineItems[name]) || []).slice(),
        nextLiId: (meta.perImageNextLiId && meta.perImageNextLiId[name]) || 1,
        group: (meta.perImageTemplate && meta.perImageTemplate[name] && meta.perImageTemplate[name].group) || null,
        rank: (meta.perImageTemplate && meta.perImageTemplate[name] && meta.perImageTemplate[name].rank != null) ? meta.perImageTemplate[name].rank : null
      };
      ensureImageLineItemFields(rimg);
      images.push(rimg);
    }
    // backups before schema 4 had no blackout flags: read those the in-band way
    state.classes = (meta.classes || []).map(function (c) {
      var bo = (meta.schema || 0) >= 4 ? (c.blackout ? normBlackout(c.blackout.mode, c.blackout.group) : null) : inbandBlackout(c.name);
      return { cid: c.cid, name: c.name, blackout: bo };
    });
    if (!state.classes.length) state.classes = [{ cid: uid(), name: "object", blackout: null }];
    state.classVisible = meta.classVisible || {};
    state.classes.forEach(function (c) { if (state.classVisible[c.cid] === undefined) state.classVisible[c.cid] = true; });
    uid._n = Math.max(uid._n || 0, meta.uidCounter || 0);
    state.images = images;
    state.projectName = meta.projectName || "annotations";
    state.templateGroups = Array.isArray(meta.templateGroups) ? meta.templateGroups.slice() : [];
    setSaveFormat(meta.saveFormat === "sfrd" ? "sfrd" : "json");
    state.currentImageIndex = -1;
    state.selection = new Set();
    state.history = []; state.future = [];
    state.loaded = true; state.dirty = false;
    invalidateColorCache();
    hideLoading();
    finishProjectInit();
    if (images.length) switchToImage(clamp(meta.currentImageIndex != null ? meta.currentImageIndex : 0, 0, images.length - 1));
    toast("Restored browser backup.", "ok");
  } catch (err) {
    hideLoading();
    console.error(err);
    toast("Failed to restore browser backup: " + err.message, "err");
  }
}

async function discardAutosavedProject() {
  dom.restoreBanner.hidden = true;
  pendingRestoreMeta = null;
  await clearAllPersistence();
  toast("Cleared browser backup.", "ok");
}


var HISTORY_LIMIT = 150;
function pushHistory(cmd) {
  state.history.push(cmd);
  if (state.history.length > HISTORY_LIMIT) state.history.shift();
  state.future.length = 0;
  syncHistoryButtons();
}
function undo() {
  var cmd = state.history.pop();
  if (!cmd) return;
  cmd.undo();
  state.future.push(cmd);
  syncHistoryButtons();
  afterDataChange();
}
function redo() {
  var cmd = state.future.pop();
  if (!cmd) return;
  cmd.redo();
  state.history.push(cmd);
  syncHistoryButtons();
  afterDataChange();
}
function syncHistoryButtons() {
  dom.btnUndo.disabled = state.history.length === 0;
  dom.btnRedo.disabled = state.future.length === 0;
}
function afterDataChange() {
  state.dirty = true;
  // drop selected ids whose boxes no longer exist (e.g. after undoing an add/duplicate)
  var cur = currentImage();
  if (cur && state.selection.size) {
    var alive = new Set(cur.boxes.map(function (b) { return b.id; }));
    state.selection.forEach(function (id) { if (!alive.has(id)) state.selection.delete(id); });
  }
  rebuildBoxIndexCache();
  requestRedraw();
  syncSelectionPanels();
  renderClassList();
  renderImageList();
  renderBlackoutPanel();
  scheduleBlackoutPreview();
  scheduleAutosave(false);
}

/* ----------------------------------------------------------------- *
 *  VIEWPORT / RENDERING
 * ----------------------------------------------------------------- */
var rafPending = false;
function requestRedraw() {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(function () { rafPending = false; drawOverlay(); });
}

function sizeCanvasToViewport() {
  var canvas = dom.overlayCanvas;
  var rect = dom.viewport.getBoundingClientRect();
  var dpr = window.devicePixelRatio || 1;
  var w = Math.max(1, Math.round(rect.width * dpr));
  var h = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w; canvas.height = h;
  }
  canvas._dpr = dpr;
  canvas._cssW = rect.width; canvas._cssH = rect.height;
}

function applyStageTransform() {
  var v = state.view;
  dom.stage.style.transform = "translate(" + v.panX + "px," + v.panY + "px) scale(" + v.zoom + ")";
  dom.zoomLabel.textContent = Math.round(v.zoom * 100) + "%";
}

function worldToScreen(nx, ny, im) {
  var v = state.view;
  return [v.panX + nx * im.width * v.zoom, v.panY + ny * im.height * v.zoom];
}
function screenToWorldNorm(sx, sy, im) {
  var v = state.view;
  return [(sx - v.panX) / v.zoom / im.width, (sy - v.panY) / v.zoom / im.height];
}

function fitToWindow() {
  var im = currentImage();
  if (!im || !im.width) return;
  var rect = dom.viewport.getBoundingClientRect();
  var margin = 40;
  var zx = (rect.width - margin) / im.width;
  var zy = (rect.height - margin) / im.height;
  var z = Math.min(zx, zy);
  if (!isFinite(z) || z <= 0) z = 1;
  state.view.zoom = z;
  state.view.panX = (rect.width - im.width * z) / 2;
  state.view.panY = (rect.height - im.height * z) / 2;
  applyStageTransform();
  requestRedraw();
}

// interactive state used while dragging (module scoped)
var drag = null; // set during pointer interactions
var rubberRect = null; // {x0,y0,x1,y1} screen coords, while rubber-band selecting
var newBoxPreview = null; // {x0,y0,x1,y1} world-norm, while drawing

/* ---- overlap detection --------------------------------------------------
 * A box "overlaps" another when their areas intersect by more than ~0.5 image px.
 * Cheap AABB sweep first; exact convex-quad SAT only when a rotated box is involved.
 * Work is budgeted per frame so pathological layouts can't stall panning/zooming.   */
var OVERLAP_EPS_PX = 0.5;
var OVERLAP_FILL = "rgba(255,59,107,0.20)";   // stacked per box => overlaps render darker
var OVERLAP_MAX_BOXES = 40000, OVERLAP_BUDGET = 4000000;

function isAxisAligned(b) {
  var p = b.pts, t = 1e-9;
  return Math.abs(p[1] - p[3]) < t && Math.abs(p[2] - p[4]) < t && Math.abs(p[5] - p[7]) < t && Math.abs(p[6] - p[0]) < t;
}
function quadsOverlap(a, b, W, H) {
  var polys = [a.pts, b.pts], k, e, i;
  for (var pi = 0; pi < 2; pi++) {
    var p = polys[pi];
    for (e = 0; e < 4; e++) {
      var x0 = p[e * 2] * W, y0 = p[e * 2 + 1] * H;
      var x1 = p[((e + 1) % 4) * 2] * W, y1 = p[((e + 1) % 4) * 2 + 1] * H;
      var ax = -(y1 - y0), ay = x1 - x0, len = Math.hypot(ax, ay);
      if (len < 1e-9) continue;
      ax /= len; ay /= len;
      var minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity, d;
      for (i = 0; i < 8; i += 2) {
        d = a.pts[i] * W * ax + a.pts[i + 1] * H * ay; if (d < minA) minA = d; if (d > maxA) maxA = d;
        d = b.pts[i] * W * ax + b.pts[i + 1] * H * ay; if (d < minB) minB = d; if (d > maxB) maxB = d;
      }
      if (Math.min(maxA, maxB) - Math.max(minA, minB) <= OVERLAP_EPS_PX) return false; // separating axis
    }
  }
  return true;
}
function findOverlappingBoxes(list, im) {
  var marked = new Set();
  var epsX = OVERLAP_EPS_PX / im.width, epsY = OVERLAP_EPS_PX / im.height;
  var arr = list.slice().sort(function (a, b) { return a.bbox[0] - b.bbox[0]; });
  var budget = OVERLAP_BUDGET;
  for (var i = 0; i < arr.length && budget > 0; i++) {
    var a = arr[i], limit = a.bbox[2] - epsX, aAA = null;
    for (var j = i + 1; j < arr.length && arr[j].bbox[0] < limit; j++) {
      budget--;
      var b = arr[j];
      if (Math.min(a.bbox[3], b.bbox[3]) - Math.max(a.bbox[1], b.bbox[1]) <= epsY) continue;
      if (aAA === null) aAA = isAxisAligned(a);
      if (!(aAA && isAxisAligned(b)) && !quadsOverlap(a, b, im.width, im.height)) continue;
      marked.add(a); marked.add(b);
    }
  }
  return marked;
}

function drawOverlay() {
  sizeCanvasToViewport();
  var canvas = dom.overlayCanvas;
  var ctx = canvas.getContext("2d");
  var dpr = canvas._dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, canvas._cssW, canvas._cssH);

  var im = currentImage();
  if (!im) return;

  var v = state.view;
  // visible world-normalized rect (with small margin) for culling
  var vx0 = (-v.panX) / v.zoom / im.width;
  var vy0 = (-v.panY) / v.zoom / im.height;
  var vx1 = (canvas._cssW - v.panX) / v.zoom / im.width;
  var vy1 = (canvas._cssH - v.panY) / v.zoom / im.height;
  var m = 0.02;
  vx0 -= m; vy0 -= m; vx1 += m; vy1 += m;

  var boxes = im.boxes;
  var sel = state.selection;

  // group by color (first visible label's color, or grey if all-hidden-but-shown-anyway)
  var byColor = new Map(); // colorHex -> array of box
  var emptyByColor = new Map(); // same, for boxes flagged "empty" (drawn dashed)
  var visibleCount = 0, culledCount = 0, hiddenCount = 0;
  var visList = [];
  var unlabeledList = [];
  var byCombo = new Map(); // label-combo key -> { cids, boxes } (only when colorByLabels)

  for (var i = 0; i < boxes.length; i++) {
    var box = boxes[i];
    if (!boxIsVisible(box)) { hiddenCount++; continue; }
    var bb = box.bbox;
    if (bb[2] < vx0 || bb[0] > vx1 || bb[3] < vy0 || bb[1] > vy1) { culledCount++; continue; }
    visibleCount++;
    visList.push(box);
    var color;
    if (!box.labels.length) { color = UNLABELED_COLOR; unlabeledList.push(box); }
    else {
      var primaryCid = box.labels[0];
      color = classByCid(primaryCid) ? classColorCache(primaryCid) : "#888";
    }
    var arr = byColor.get(color);
    if (!arr) { arr = []; byColor.set(color, arr); }
    if (state.colorByLabels) {
      var vl = visibleLabelCids(box);
      var ckey = vl.join(",");
      var carr = byCombo.get(ckey);
      if (!carr) { carr = { cids: vl, boxes: [] }; byCombo.set(ckey, carr); }
      carr.boxes.push(box);
      if (vl.length > 1 && !box.empty) continue; // striped outline is drawn in its own pass
    }
    if (box.empty) {
      var earr = emptyByColor.get(color);
      if (!earr) { earr = []; emptyByColor.set(color, earr); }
      earr.push(box);
      continue;
    }
    arr.push(box);
  }

  // overlap shading: each overlapping box is filled translucently, so where boxes stack the fills
  // accumulate and the intersection shows up darker
  var overlapCount = 0;
  if (state.shadeOverlaps && visList.length > 1 && visList.length <= OVERLAP_MAX_BOXES) {
    var overlapSet = findOverlappingBoxes(visList, im);
    overlapCount = overlapSet.size;
    if (overlapCount) {
      ctx.fillStyle = OVERLAP_FILL;
      overlapSet.forEach(function (b) {
        ctx.beginPath();
        addBoxPath(ctx, b, im, v);
        ctx.fill();
      });
    }
  }

  // label-color mode: translucent tint per label combination (diagonal stripes when multi-labeled)
  if (state.colorByLabels) {
    byCombo.forEach(function (g) {
      if (!g.cids.length) return;
      var fillStyle = g.cids.length === 1 ? classColorCache(g.cids[0]) : labelStripePattern(ctx, g.cids, dpr);
      if (!fillStyle) return;
      ctx.beginPath();
      for (var q = 0; q < g.boxes.length; q++) addBoxPath(ctx, g.boxes[q], im, v);
      ctx.globalAlpha = g.cids.length === 1 ? 0.22 : 0.38;
      ctx.fillStyle = fillStyle;
      ctx.fill();
      ctx.globalAlpha = 1;
      if (g.cids.length > 1) {
        // striped outline for non-selected multi-label boxes
        ctx.beginPath();
        var any = false;
        for (var q2 = 0; q2 < g.boxes.length; q2++) {
          if (sel.has(g.boxes[q2].id)) continue;
          addBoxPath(ctx, g.boxes[q2], im, v);
          any = true;
        }
        if (any) {
          ctx.lineWidth = 3;
          ctx.strokeStyle = fillStyle;
          ctx.stroke();
        }
      }
    });
  }

  // draw non-selected boxes, batched by color
  byColor.forEach(function (arr, color) {
    ctx.beginPath();
    for (var i2 = 0; i2 < arr.length; i2++) {
      var b = arr[i2];
      var isSel = sel.has(b.id);
      if (isSel) continue; // drawn in a separate pass on top
      addBoxPath(ctx, b, im, v);
    }
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = color;
    ctx.stroke();
    // subtle fill for multi-label boxes so they read differently at a glance
  });

  // "empty" fields: dashed outline, plus an empty-set mark when the box is big enough on screen
  if (emptyByColor.size) {
    ctx.setLineDash([5, 4]);
    emptyByColor.forEach(function (arr, color) {
      ctx.beginPath();
      for (var ie = 0; ie < arr.length; ie++) if (!sel.has(arr[ie].id)) addBoxPath(ctx, arr[ie], im, v);
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = color;
      ctx.stroke();
    });
    ctx.setLineDash([]);
    ctx.font = "bold 15px system-ui, sans-serif";
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    emptyByColor.forEach(function (arr, color) {
      ctx.fillStyle = color;
      for (var ie2 = 0; ie2 < arr.length; ie2++) {
        var eb = arr[ie2].bbox;
        var ea = worldToScreen(eb[0], eb[1], im), ez = worldToScreen(eb[2], eb[3], im);
        if (ez[0] - ea[0] < 16 || ez[1] - ea[1] < 12) continue;
        ctx.fillText("\u2205", (ea[0] + ez[0]) / 2, (ea[1] + ez[1]) / 2);
      }
    });
    ctx.textAlign = "start"; ctx.textBaseline = "alphabetic";
  }

  // unlabeled boxes: a "?" in the middle when the box is big enough on screen
  if (unlabeledList.length) {
    ctx.font = "bold 14px system-ui, sans-serif";
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillStyle = UNLABELED_COLOR;
    unlabeledList.forEach(function (ub) {
      var a = worldToScreen(ub.bbox[0], ub.bbox[1], im), z = worldToScreen(ub.bbox[2], ub.bbox[3], im);
      if (z[0] - a[0] < 14 || z[1] - a[1] < 12) return;
      ctx.fillText("?", (a[0] + z[0]) / 2, (a[1] + z[1]) / 2);
    });
    ctx.textAlign = "start"; ctx.textBaseline = "alphabetic";
  }

  // line items: dashed outline around each line item's boxes, numbered with its export index
  var liList = effectiveLineItems(im);
  if (state.showLineItems && liList.length) drawLineItemHulls(ctx, im, v, liList, vx0, vy0, vx1, vy1);
  drawBlackoutPreview(ctx, im);

  // multi-label hatch marker (small corner dot) -- only when reasonably zoomed in, and only for non-selected
  if (v.zoom > 0.35) {
    ctx.fillStyle = "rgba(255,255,255,0.85)";
    byColor.forEach(function (arr) {
      for (var i3 = 0; i3 < arr.length; i3++) {
        var b = arr[i3];
        if (sel.has(b.id)) continue;
        if (b.labels.length < 2) continue;
        var p0 = worldToScreen(b.pts[0], b.pts[1], im);
        ctx.beginPath();
        ctx.arc(p0[0], p0[1], 2.4, 0, Math.PI * 2);
        ctx.fill();
      }
    });
  }

  // selected boxes on top, highlighted
  if (sel.size) {
    ctx.beginPath();
    boxes.forEach(function (b) {
      if (!sel.has(b.id)) return;
      addBoxPath(ctx, b, im, v);
    });
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = "#ffd23f";
    ctx.stroke();
    ctx.fillStyle = "rgba(255,210,63,0.14)";
    ctx.fill();

    // handles only when exactly one selected (avoid clutter / cost for big multi-select)
    if (sel.size === 1) {
      var only = null;
      boxes.forEach(function (b) { if (sel.has(b.id)) only = b; });
      if (only) drawHandles(ctx, only, im, v);
    }
  }

  // rubber band
  if (rubberRect) {
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = "#7fd1ff";
    ctx.fillStyle = "rgba(127,209,255,0.10)";
    var rx = Math.min(rubberRect.x0, rubberRect.x1), ry = Math.min(rubberRect.y0, rubberRect.y1);
    var rw = Math.abs(rubberRect.x1 - rubberRect.x0), rh = Math.abs(rubberRect.y1 - rubberRect.y0);
    ctx.fillRect(rx, ry, rw, rh);
    ctx.strokeRect(rx, ry, rw, rh);
    ctx.setLineDash([]);
  }

  // new-box preview
  if (newBoxPreview) {
    var p0s = worldToScreen(newBoxPreview.x0, newBoxPreview.y0, im);
    var p1s = worldToScreen(newBoxPreview.x1, newBoxPreview.y1, im);
    ctx.setLineDash([5, 3]);
    ctx.strokeStyle = "#48d597";
    ctx.lineWidth = 1.6;
    ctx.strokeRect(Math.min(p0s[0], p1s[0]), Math.min(p0s[1], p1s[1]), Math.abs(p1s[0] - p0s[0]), Math.abs(p1s[1] - p0s[1]));
    ctx.setLineDash([]);
  }

  dom.statusText.textContent =
    boxes.length + " boxes on image \u00b7 " + visibleCount + " shown" +
    (hiddenCount ? " \u00b7 " + hiddenCount + " class-hidden" : "") +
    (unlabeledList.length ? " \u00b7 " + unlabeledList.length + " unlabeled" : "") +
    (overlapCount ? " \u00b7 " + overlapCount + " overlapping" : "") +
    (liList.length ? " \u00b7 " + liList.length + " line item" + (liList.length === 1 ? "" : "s") : "") +
    (sel.size ? " \u00b7 " + sel.size + " selected" : "") +
    cycleStatusText();
}

function drawLineItemHulls(ctx, im, v, liList, vx0, vy0, vx1, vy1) {
  var pad = 3;
  ctx.font = "600 11px system-ui, sans-serif";
  ctx.textBaseline = "middle";
  liList.forEach(function (li) {
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    li.boxes.forEach(function (b) {
      var bb = b.bbox;
      if (bb[0] < minX) minX = bb[0]; if (bb[1] < minY) minY = bb[1];
      if (bb[2] > maxX) maxX = bb[2]; if (bb[3] > maxY) maxY = bb[3];
    });
    if (maxX < vx0 || minX > vx1 || maxY < vy0 || minY > vy1) return;
    var a = worldToScreen(minX, minY, im), z = worldToScreen(maxX, maxY, im);
    var color = lineItemColor(li.index);
    var x = a[0] - pad, y = a[1] - pad, w = z[0] - a[0] + pad * 2, h = z[1] - a[1] + pad * 2;
    ctx.setLineDash([6, 4]);
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = color;
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);
    var label = "#" + li.index;
    var tw = ctx.measureText(label).width + 8;
    var ly = y - 15 >= 0 ? y - 15 : y; // tag above the outline, or just inside when at the top edge
    ctx.fillStyle = color;
    ctx.fillRect(x, ly, tw, 15);
    ctx.fillStyle = "#14161a";
    ctx.fillText(label, x + 4, ly + 7.5);
  });
  ctx.textBaseline = "alphabetic";
}

var _colorCache = new Map();
function classColorCache(cid) {
  var c = _colorCache.get(cid);
  if (c) return c;
  var pos = classPos(cid);
  c = classColor(pos < 0 ? cid : pos);
  _colorCache.set(cid, c);
  return c;
}
function invalidateColorCache() { _colorCache.clear(); _stripeCache.clear(); }

/* Label cids of a box whose class is currently visible (and still exists). */
function visibleLabelCids(box) {
  var out = [];
  for (var i = 0; i < box.labels.length; i++) {
    var cid = box.labels[i];
    if (state.classVisible[cid] === false) continue;
    if (!classByCid(cid)) continue;
    out.push(cid);
  }
  return out;
}

/* Diagonal-stripe pattern cycling through the given classes' colors. Cached per combo + dpr. */
var _stripeCache = new Map();
var STRIPE_W = 5; // css px per color band
function labelStripePattern(ctx, cids, dpr) {
  var key = cids.join(",") + "@" + dpr;
  var p = _stripeCache.get(key);
  if (p) return p;
  var n = cids.length;
  var w = STRIPE_W * dpr;
  var T = Math.round(w * n);
  var tile = document.createElement("canvas");
  tile.width = tile.height = T;
  var t = tile.getContext("2d");
  for (var j = 0; j < n; j++) {
    t.fillStyle = classColorCache(cids[j]);
    for (var m = 0; m < 3; m++) {
      var c = j * w + m * T;
      t.beginPath();
      t.moveTo(c, 0); t.lineTo(c + w, 0); t.lineTo(c + w - T, T); t.lineTo(c - T, T);
      t.closePath();
      t.fill();
    }
  }
  p = ctx.createPattern(tile, "repeat");
  if (p && p.setTransform && typeof DOMMatrix !== "undefined") p.setTransform(new DOMMatrix().scale(1 / dpr));
  _stripeCache.set(key, p);
  return p;
}


function addBoxPath(ctx, box, im, v) {
  var p = box.pts;
  var x0 = v.panX + p[0] * im.width * v.zoom, y0 = v.panY + p[1] * im.height * v.zoom;
  ctx.moveTo(x0, y0);
  for (var k = 2; k < 8; k += 2) {
    ctx.lineTo(v.panX + p[k] * im.width * v.zoom, v.panY + p[k + 1] * im.height * v.zoom);
  }
  ctx.closePath();
}

var HANDLE_R = 5;
var EDGE_HANDLE_MIN_LEN = 28; // px on screen; shorter edges get no edge handle (corners are close enough)
function getHandlePositions(box, im, v) {
  var p = box.pts;
  var pts = [];
  for (var k = 0; k < 8; k += 2) {
    pts.push(worldToScreen(p[k], p[k + 1], im));
  }
  var cx = (pts[0][0] + pts[1][0] + pts[2][0] + pts[3][0]) / 4;
  var cy = (pts[0][1] + pts[1][1] + pts[2][1] + pts[3][1]) / 4;
  var midTopX = (pts[0][0] + pts[1][0]) / 2, midTopY = (pts[0][1] + pts[1][1]) / 2;
  var vx = midTopX - cx, vy = midTopY - cy;
  var len = Math.hypot(vx, vy) || 1;
  var rot = [midTopX + (vx / len) * 26, midTopY + (vy / len) * 26];
  var edges = [];
  for (var e = 0; e < 4; e++) {
    var pa = pts[e], pb = pts[(e + 1) % 4];
    edges.push({
      x: (pa[0] + pb[0]) / 2, y: (pa[1] + pb[1]) / 2,
      angle: Math.atan2(pb[1] - pa[1], pb[0] - pa[0]),
      len: Math.hypot(pb[0] - pa[0], pb[1] - pa[1])
    });
  }
  return { corners: pts, center: [cx, cy], rotate: rot, edges: edges };
}

function drawHandles(ctx, box, im, v) {
  var h = getHandlePositions(box, im, v);
  ctx.lineWidth = 1.4;
  ctx.strokeStyle = "#ffd23f";
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo((h.corners[0][0] + h.corners[1][0]) / 2, (h.corners[0][1] + h.corners[1][1]) / 2);
  ctx.lineTo(h.rotate[0], h.rotate[1]);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = "#1b1d22";
  h.corners.forEach(function (c) {
    ctx.beginPath();
    ctx.rect(c[0] - HANDLE_R, c[1] - HANDLE_R, HANDLE_R * 2, HANDLE_R * 2);
    ctx.fill(); ctx.stroke();
  });
  // edge handles: small bars lying along each edge (drag = move just that edge)
  ctx.fillStyle = "#1b1d22";
  h.edges.forEach(function (e) {
    if (e.len < EDGE_HANDLE_MIN_LEN) return;
    ctx.save();
    ctx.translate(e.x, e.y);
    ctx.rotate(e.angle);
    ctx.beginPath();
    ctx.rect(-7, -3.5, 14, 7);
    ctx.fill(); ctx.stroke();
    ctx.restore();
  });
  ctx.beginPath();
  ctx.arc(h.rotate[0], h.rotate[1], HANDLE_R, 0, Math.PI * 2);
  ctx.fillStyle = "#48d597";
  ctx.fill(); ctx.stroke();
}

/* ----------------------------------------------------------------- *
 *  HIT TESTING
 * ----------------------------------------------------------------- */
function pointInPolygonNorm(px, py, pts) {
  var inside = false;
  for (var i = 0, j = 6; i < 8; j = i, i += 2) {
    var xi = pts[i], yi = pts[i + 1], xj = pts[j], yj = pts[j + 1];
    var intersect = ((yi > py) !== (yj > py)) &&
      (px < (xj - xi) * (py - yi) / ((yj - yi) || 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function findHandleAt(sx, sy, box, im, v) {
  if (!box) return null;
  var h = getHandlePositions(box, im, v);
  var rr = (HANDLE_R + 4);
  for (var i = 0; i < 4; i++) {
    var c = h.corners[i];
    if (Math.abs(sx - c[0]) <= rr && Math.abs(sy - c[1]) <= rr) return { type: "corner", index: i };
  }
  if (Math.hypot(sx - h.rotate[0], sy - h.rotate[1]) <= rr) return { type: "rotate" };
  for (var e = 0; e < 4; e++) {
    var eg = h.edges[e];
    if (eg.len < EDGE_HANDLE_MIN_LEN) continue;
    if (Math.hypot(sx - eg.x, sy - eg.y) <= rr) return { type: "edge", index: e };
  }
  return null;
}

// All visible boxes containing the screen point, topmost (last in list) first.
function findBoxesAtScreen(sx, sy) {
  var im = currentImage();
  if (!im) return [];
  var nx = (sx - state.view.panX) / state.view.zoom / im.width;
  var ny = (sy - state.view.panY) / state.view.zoom / im.height;
  var boxes = im.boxes, out = [];
  for (var i = boxes.length - 1; i >= 0; i--) {
    var b = boxes[i];
    if (!boxIsVisible(b)) continue;
    var bb = b.bbox;
    if (nx < bb[0] || nx > bb[2] || ny < bb[1] || ny > bb[3]) continue;
    if (pointInPolygonNorm(nx, ny, b.pts)) out.push(b);
  }
  return out;
}
function findBoxAtScreen(sx, sy) {
  var hits = findBoxesAtScreen(sx, sy);
  return hits.length ? hits[0] : null;
}

// Click-cycling state: repeated clicks on the same spot step through the boxes stacked there.
var lastClick = null; // {x, y, sig, pickedId, idx, n}
var CLICK_SLOP_PX = 4, DRAG_START_PX = 3;
function hitsSignature(hits) { return hits.map(function (b) { return b.id; }).join(","); }
function cycleStatusText() {
  if (!lastClick || state.selection.size !== 1 || !state.selection.has(lastClick.pickedId)) return "";
  return " \u00b7 overlap " + (lastClick.idx + 1) + "/" + lastClick.n + " \u2014 click again to cycle";
}

function boxesInRectScreen(x0, y0, x1, y1) {
  var im = currentImage();
  if (!im) return [];
  var lo = screenToWorldNorm(Math.min(x0, x1), Math.min(y0, y1), im);
  var hi = screenToWorldNorm(Math.max(x0, x1), Math.max(y0, y1), im);
  var out = [];
  im.boxes.forEach(function (b) {
    if (!boxIsVisible(b)) return;
    var bb = b.bbox;
    // select if box bbox intersects the rect (fast, intuitive for rubber-band)
    if (bb[2] < lo[0] || bb[0] > hi[0] || bb[3] < lo[1] || bb[1] > hi[1]) return;
    out.push(b);
  });
  return out;
}

function rebuildBoxIndexCache() {
  var im = currentImage();
  if (!im) return;
  im.boxes.forEach(recomputeBBox);
}

/* ----------------------------------------------------------------- *
 *  POINTER INTERACTION
 * ----------------------------------------------------------------- */
var spaceHeld = false;

function getSelectedBoxSingle() {
  var im = currentImage();
  if (!im || state.selection.size !== 1) return null;
  var found = null;
  im.boxes.forEach(function (b) { if (state.selection.has(b.id)) found = b; });
  return found;
}

function clientToViewport(evt) {
  var rect = dom.viewport.getBoundingClientRect();
  return [evt.clientX - rect.left, evt.clientY - rect.top];
}

function onPointerDown(evt) {
  if (!state.loaded) return;
  var im = currentImage();
  if (!im) return;
  var sxy = clientToViewport(evt);
  var sx = sxy[0], sy = sxy[1];
  dom.viewport.setPointerCapture && dom.viewport.setPointerCapture(evt.pointerId);

  // right mouse button (2) and middle mouse button (1) always pan, regardless of tool;
  // the browser's own context menu is suppressed via the contextmenu listener below.
  var wantPan = spaceHeld || evt.button === 1 || evt.button === 2;

  if (wantPan) {
    evt.preventDefault();
    drag = { mode: "pan", startSx: sx, startSy: sy, startPanX: state.view.panX, startPanY: state.view.panY };
    dom.viewport.classList.add("panning");
    return;
  }
  if (evt.button !== 0) return; // ignore any other buttons for drawing/selecting

  if (state.tool === "draw") {
    var startNorm = screenToWorldNorm(sx, sy, im);
    drag = { mode: "draw", x0: startNorm[0], y0: startNorm[1] };
    newBoxPreview = { x0: startNorm[0], y0: startNorm[1], x1: startNorm[0], y1: startNorm[1] };
    requestRedraw();
    return;
  }

  // select tool
  // Ctrl / Shift / Cmd held = selection-only mode: never move a box or grab a handle, even when
  // the press lands on a box. A drag rubber-band-adds to the selection (so it can start in the
  // middle of a box); a click without drag toggles the box under the cursor (decided on release).
  if (evt.shiftKey || evt.ctrlKey || evt.metaKey) {
    drag = { mode: "rubber", x0: sx, y0: sy, additive: true, clickHit: findBoxAtScreen(sx, sy) };
    rubberRect = { x0: sx, y0: sy, x1: sx, y1: sy };
    requestRedraw();
    return;
  }

  var single = getSelectedBoxSingle();
  var handle = single ? findHandleAt(sx, sy, single, im, state.view) : null;
  if (handle) {
    drag = {
      mode: "handle", handle: handle, box: single,
      startPts: single.pts.slice(),
      alt: evt.altKey
    };
    return;
  }

  var hits = findBoxesAtScreen(sx, sy);
  var hit = hits.length ? hits[0] : null;
  // Pressing again on the same spot with the previously picked box still the sole selection keeps
  // that box as the target (so a drag moves it), and a click (no drag) then advances the cycle.
  var cycleActive = false;
  if (hits.length > 1 && lastClick && state.selection.size === 1 &&
      Math.hypot(sx - lastClick.x, sy - lastClick.y) <= CLICK_SLOP_PX &&
      lastClick.sig === hitsSignature(hits) && state.selection.has(lastClick.pickedId)) {
    var picked = hits.filter(function (b) { return b.id === lastClick.pickedId; })[0];
    if (picked) { hit = picked; cycleActive = true; }
  }
  if (hit) {
    if (!state.selection.has(hit.id)) {
      state.selection = new Set([hit.id]);
      syncSelectionPanels();
    }
    var ids = Array.from(state.selection);
    var startMap = {};
    im.boxes.forEach(function (b) { if (state.selection.has(b.id)) startMap[b.id] = b.pts.slice(); });
    drag = {
      mode: "move", ids: ids, startMap: startMap, startWorld: screenToWorldNorm(sx, sy, im), moved: false,
      armed: false, sx0: sx, sy0: sy, cycle: { hits: hits, active: cycleActive }
    };
    requestRedraw();
    return;
  }

  // empty space -> rubber band select
  drag = { mode: "rubber", x0: sx, y0: sy, additive: evt.shiftKey };
  if (!evt.shiftKey) { state.selection = new Set(); syncSelectionPanels(); }
  rubberRect = { x0: sx, y0: sy, x1: sx, y1: sy };
  requestRedraw();
}

function onPointerMove(evt) {
  if (!drag) {
    // hover cursor hint for handles (cheap check only when single selected)
    return;
  }
  var im = currentImage();
  if (!im) return;
  var sxy = clientToViewport(evt);
  var sx = sxy[0], sy = sxy[1];

  if (drag.mode === "pan") {
    state.view.panX = drag.startPanX + (sx - drag.startSx);
    state.view.panY = drag.startPanY + (sy - drag.startSy);
    applyStageTransform();
    requestRedraw();
    return;
  }

  if (drag.mode === "draw") {
    var n = screenToWorldNorm(sx, sy, im);
    newBoxPreview.x1 = n[0]; newBoxPreview.y1 = n[1];
    requestRedraw();
    return;
  }

  if (drag.mode === "move") {
    if (!drag.armed) { // ignore sub-threshold jitter so a slightly shaky click stays a click
      if (Math.hypot(sx - drag.sx0, sy - drag.sy0) < DRAG_START_PX) return;
      drag.armed = true;
    }
    var nowN = screenToWorldNorm(sx, sy, im);
    var dxN = nowN[0] - drag.startWorld[0], dyN = nowN[1] - drag.startWorld[1];
    if (Math.abs(dxN) > 1e-9 || Math.abs(dyN) > 1e-9) drag.moved = true;
    im.boxes.forEach(function (b) {
      var sp = drag.startMap[b.id];
      if (!sp) return;
      for (var k = 0; k < 8; k += 2) { b.pts[k] = sp[k] + dxN; b.pts[k + 1] = sp[k + 1] + dyN; }
      recomputeBBox(b);
    });
    requestRedraw();
    return;
  }

  if (drag.mode === "handle") {
    applyHandleDrag(drag, sx, sy, im);
    recomputeBBox(drag.box);
    requestRedraw();
    return;
  }

  if (drag.mode === "rubber") {
    rubberRect.x1 = sx; rubberRect.y1 = sy;
    requestRedraw();
    return;
  }
}

function applyHandleDrag(d, sx, sy, im) {
  var box = d.box;
  var n = screenToWorldNorm(sx, sy, im);

  if (d.handle.type === "rotate") {
    var sp = d.startPts;
    var cx = (sp[0] + sp[2] + sp[4] + sp[6]) / 4;
    var cy = (sp[1] + sp[3] + sp[5] + sp[7]) / 4;
    // account for aspect (normalized coords aren't square) -> work in pixel space for correct angles
    var aspect = im.width / im.height;
    var mx0 = (sp[0] + sp[2]) / 2 * aspect, my0 = (sp[1] + sp[3]) / 2;
    var a0 = Math.atan2(my0 - cy, mx0 - cx * aspect);
    var a1 = Math.atan2(n[1] - cy, n[0] * aspect - cx * aspect);
    var dAng = a1 - a0;
    var cosA = Math.cos(dAng), sinA = Math.sin(dAng);
    for (var k = 0; k < 8; k += 2) {
      var px = sp[k] * aspect - cx * aspect, py = sp[k + 1] - cy;
      var rx = px * cosA - py * sinA, ry = px * sinA + py * cosA;
      box.pts[k] = rx / aspect + cx;
      box.pts[k + 1] = ry + cy;
    }
    return;
  }

  if (d.handle.type === "edge") {
    // move one edge along its own normal; both endpoints slide together so a rectangle stays
    // a rectangle (works for rotated boxes too). Maths in aspect-corrected pixel space.
    var spE = d.startPts, iE = d.handle.index, jE = (iE + 1) % 4;
    var aspE = im.width / im.height;
    var Ax = spE[iE * 2] * aspE, Ay = spE[iE * 2 + 1], Bx = spE[jE * 2] * aspE, By = spE[jE * 2 + 1];
    var edx = Bx - Ax, edy = By - Ay, elen = Math.hypot(edx, edy) || 1e-9;
    var nxE = -edy / elen, nyE = edx / elen;
    var shift = (n[0] * aspE - (Ax + Bx) / 2) * nxE + (n[1] - (Ay + By) / 2) * nyE;
    box.pts[iE * 2] = (Ax + nxE * shift) / aspE; box.pts[iE * 2 + 1] = Ay + nyE * shift;
    box.pts[jE * 2] = (Bx + nxE * shift) / aspE; box.pts[jE * 2 + 1] = By + nyE * shift;
    return;
  }

  // corner resize, rectangle-preserving unless Alt held (freeform single-vertex)
  var i = d.handle.index;
  if (d.alt) {
    box.pts[i * 2] = n[0]; box.pts[i * 2 + 1] = n[1];
    return;
  }
  var sp2 = d.startPts;
  var oppIdx = (i + 2) % 4;
  var prevIdx = (i + 3) % 4;
  var nextIdx = (i + 1) % 4;
  var O = [sp2[oppIdx * 2], sp2[oppIdx * 2 + 1]];
  var A = [sp2[prevIdx * 2], sp2[prevIdx * 2 + 1]]; // adjacent corner 1
  var B = [sp2[nextIdx * 2], sp2[nextIdx * 2 + 1]]; // adjacent corner 2
  var aspect2 = im.width / im.height;
  function toPix(pt) { return [pt[0] * aspect2, pt[1]]; }
  var Op = toPix(O), Ap = toPix(A), Bp = toPix(B), Np = [n[0] * aspect2, n[1]];
  var Ux = Ap[0] - Op[0], Uy = Ap[1] - Op[1];
  var Vx = Bp[0] - Op[0], Vy = Bp[1] - Op[1];
  var Ulen = Math.hypot(Ux, Uy) || 1e-9, Vlen = Math.hypot(Vx, Vy) || 1e-9;
  var Uhx = Ux / Ulen, Uhy = Uy / Ulen, Vhx = Vx / Vlen, Vhy = Vy / Vlen;
  var Px = Np[0] - Op[0], Py = Np[1] - Op[1];
  var u = Px * Uhx + Py * Uhy;
  var v = Px * Vhx + Py * Vhy;
  var newA = [Op[0] + Uhx * u, Op[1] + Uhy * u];
  var newB = [Op[0] + Vhx * v, Op[1] + Vhy * v];
  var newI = [Op[0] + Uhx * u + Vhx * v, Op[1] + Uhy * u + Vhy * v];
  function fromPix(pt) { return [pt[0] / aspect2, pt[1]]; }
  var nA = fromPix(newA), nB = fromPix(newB), nI = fromPix(newI);
  box.pts[prevIdx * 2] = nA[0]; box.pts[prevIdx * 2 + 1] = nA[1];
  box.pts[nextIdx * 2] = nB[0]; box.pts[nextIdx * 2 + 1] = nB[1];
  box.pts[i * 2] = nI[0]; box.pts[i * 2 + 1] = nI[1];
}

function onPointerUp(evt) {
  if (!drag) return;
  var im = currentImage();
  var d = drag; drag = null;
  dom.viewport.classList.remove("panning");

  if (d.mode === "pan") { return; }

  if (d.mode === "draw") {
    if (im && newBoxPreview) {
      var x0 = clamp(Math.min(newBoxPreview.x0, newBoxPreview.x1), -2, 2);
      var y0 = clamp(Math.min(newBoxPreview.y0, newBoxPreview.y1), -2, 2);
      var x1 = clamp(Math.max(newBoxPreview.x0, newBoxPreview.x1), -2, 2);
      var y1 = clamp(Math.max(newBoxPreview.y0, newBoxPreview.y1), -2, 2);
      var wNorm = x1 - x0, hNorm = y1 - y0;
      if (Math.abs(wNorm * im.width) > 3 && Math.abs(hNorm * im.height) > 3) {
        var defaultCid = state.classes.length ? state.classes[0].cid : null;
        var box = makeBox(im, [x0, y0, x1, y0, x1, y1, x0, y1], defaultCid !== null ? [defaultCid] : []);
        im.boxes.push(box);
        var addedId = box.id;
        pushHistory({
          undo: function () { removeBoxById(im, addedId); },
          redo: function () { im.boxes.push(box); }
        });
        state.selection = new Set([box.id]);
        setTool("select");
        afterDataChange();
      }
    }
    newBoxPreview = null;
    requestRedraw();
    return;
  }

  if (d.mode === "move") {
    if (d.moved) {
      lastClick = null;
      var endMap = {};
      im.boxes.forEach(function (b) { if (d.startMap[b.id]) endMap[b.id] = b.pts.slice(); });
      var startMap = d.startMap;
      pushHistory({
        undo: function () { applyPtsMap(im, startMap); },
        redo: function () { applyPtsMap(im, endMap); }
      });
      afterDataChange();
    } else if (d.cycle) {
      // a click (no drag): remember the spot, and if it repeats a previous click advance to the next stacked box
      var hs = d.cycle.hits;
      if (hs.length > 1 && state.selection.size === 1) {
        var curId = Array.from(state.selection)[0];
        var cidx = -1;
        for (var q = 0; q < hs.length; q++) if (hs[q].id === curId) { cidx = q; break; }
        if (cidx >= 0) {
          if (d.cycle.active) {
            cidx = (cidx + 1) % hs.length;
            curId = hs[cidx].id;
            state.selection = new Set([curId]);
            syncSelectionPanels();
          }
          lastClick = { x: d.sx0, y: d.sy0, sig: hitsSignature(hs), pickedId: curId, idx: cidx, n: hs.length };
        } else lastClick = null;
      } else lastClick = null;
      requestRedraw();
    }
    return;
  }

  if (d.mode === "handle") {
    var endPts = d.box.pts.slice();
    var startPts = d.startPts;
    var box = d.box;
    var changed = false;
    for (var k = 0; k < 8; k++) if (Math.abs(endPts[k] - startPts[k]) > 1e-12) { changed = true; break; }
    if (changed) {
      pushHistory({
        undo: function () { box.pts.set(startPts); recomputeBBox(box); },
        redo: function () { box.pts.set(endPts); recomputeBBox(box); }
      });
      afterDataChange();
    }
    return;
  }

  if (d.mode === "rubber") {
    var picked = boxesInRectScreen(d.x0, d.y0, rubberRect.x1, rubberRect.y1);
    var movedEnough = Math.hypot(rubberRect.x1 - d.x0, rubberRect.y1 - d.y0) > 3;
    if (movedEnough) {
      picked.forEach(function (b) { state.selection.add(b.id); });
    } else if (d.clickHit) {
      // modifier-click without dragging: toggle the box under the cursor
      if (state.selection.has(d.clickHit.id)) state.selection.delete(d.clickHit.id);
      else state.selection.add(d.clickHit.id);
    }
    rubberRect = null;
    syncSelectionPanels();
    requestRedraw();
    return;
  }
}

function applyPtsMap(im, map) {
  im.boxes.forEach(function (b) {
    var p = map[b.id];
    if (p) { b.pts.set(p); recomputeBBox(b); }
  });
}
function removeBoxById(im, id) {
  var idx = im.boxes.findIndex(function (b) { return b.id === id; });
  if (idx >= 0) im.boxes.splice(idx, 1);
  state.selection.delete(id);
}

// Double-click a box that belongs to a line item: select all of that line item's boxes
// (Shift/Ctrl/Cmd: add them to the selection).
function onDoubleClick(evt) {
  if (!state.loaded || state.tool !== "select") return;
  var im = currentImage();
  if (!im) return;
  var sxy = clientToViewport(evt);
  var hits = findBoxesAtScreen(sxy[0], sxy[1]);
  if (!hits.length) return;
  var target = hits.filter(function (b) { return state.selection.has(b.id); })[0] || hits[0];
  if (target.li == null) return;
  selectLineItems([target.li], evt.shiftKey || evt.ctrlKey || evt.metaKey);
}

function onWheel(evt) {
  if (!state.loaded) return;
  evt.preventDefault();
  var im = currentImage();
  if (!im) return;
  var sxy = clientToViewport(evt);
  var sx = sxy[0], sy = sxy[1];
  var factor = Math.pow(1.0015, -evt.deltaY);
  var newZoom = clamp(state.view.zoom * factor, 0.01, 40);
  var worldX = (sx - state.view.panX) / state.view.zoom;
  var worldY = (sy - state.view.panY) / state.view.zoom;
  state.view.zoom = newZoom;
  state.view.panX = sx - worldX * newZoom;
  state.view.panY = sy - worldY * newZoom;
  applyStageTransform();
  requestRedraw();
}

/* ----------------------------------------------------------------- *
 *  KEYBOARD SHORTCUTS
 * ----------------------------------------------------------------- */
function deleteSelection() {
  var im = currentImage();
  if (!im || !state.selection.size) return;
  var ids = Array.from(state.selection);
  var removed = [];
  ids.forEach(function (id) {
    var idx = im.boxes.findIndex(function (b) { return b.id === id; });
    if (idx >= 0) { removed.push({ box: im.boxes[idx], idx: idx }); }
  });
  removed.sort(function (a, b) { return a.idx - b.idx; });
  im.boxes = im.boxes.filter(function (b) { return ids.indexOf(b.id) === -1; });
  state.selection = new Set();
  pushHistory({
    undo: function () {
      removed.forEach(function (r) { im.boxes.splice(Math.min(r.idx, im.boxes.length), 0, r.box); });
    },
    redo: function () {
      var idSet = new Set(removed.map(function (r) { return r.box.id; }));
      im.boxes = im.boxes.filter(function (b) { return !idSet.has(b.id); });
    }
  });
  afterDataChange();
}

function duplicateSelection() {
  var im = currentImage();
  if (!im || !state.selection.size) return;
  var offset = 0.01;
  var newBoxes = [];
  var orderBefore = im.lineItems.slice(), nextLiBefore = im.nextLiId;
  // Boxes that belong to a line item are copied into a NEW line item placed right after the
  // original one (duplicate a table row, then drag the copy onto the next row).
  var liClone = new Map(); // source line item id -> new line item id
  im.boxes.forEach(function (b) {
    if (!state.selection.has(b.id) || b.li == null || liClone.has(b.li)) return;
    var nid = im.nextLiId++;
    liClone.set(b.li, nid);
    var at = im.lineItems.indexOf(b.li);
    if (at < 0) im.lineItems.push(nid); else im.lineItems.splice(at + 1, 0, nid);
  });
  im.boxes.forEach(function (b) {
    if (!state.selection.has(b.id)) return;
    var np = new Float64Array(8);
    for (var k = 0; k < 8; k += 2) { np[k] = b.pts[k] + offset; np[k + 1] = b.pts[k + 1] + offset; }
    newBoxes.push(makeBox(im, np, b.labels.slice(), { li: b.li != null ? liClone.get(b.li) : null, empty: b.empty, text: b.text }));
  });
  var orderAfter = im.lineItems.slice(), nextLiAfter = im.nextLiId;
  newBoxes.forEach(function (nb) { im.boxes.push(nb); });
  var ids = newBoxes.map(function (b) { return b.id; });
  pushHistory({
    undo: function () {
      im.boxes = im.boxes.filter(function (b) { return ids.indexOf(b.id) === -1; });
      im.lineItems = orderBefore.slice(); im.nextLiId = Math.max(im.nextLiId, nextLiBefore);
    },
    redo: function () {
      newBoxes.forEach(function (nb) { im.boxes.push(nb); });
      im.lineItems = orderAfter.slice(); im.nextLiId = Math.max(im.nextLiId, nextLiAfter);
    }
  });
  state.selection = new Set(ids);
  afterDataChange();
}

function nudgeSelection(dxPx, dyPx) {
  var im = currentImage();
  if (!im || !state.selection.size) return;
  var dxN = dxPx / state.view.zoom / im.width;
  var dyN = dyPx / state.view.zoom / im.height;
  var startMap = {};
  im.boxes.forEach(function (b) { if (state.selection.has(b.id)) startMap[b.id] = b.pts.slice(); });
  im.boxes.forEach(function (b) {
    if (!state.selection.has(b.id)) return;
    for (var k = 0; k < 8; k += 2) { b.pts[k] += dxN; b.pts[k + 1] += dyN; }
    recomputeBBox(b);
  });
  var endMap = {};
  im.boxes.forEach(function (b) { if (startMap[b.id]) endMap[b.id] = b.pts.slice(); });
  pushHistory({
    undo: function () { applyPtsMap(im, startMap); },
    redo: function () { applyPtsMap(im, endMap); }
  });
  afterDataChange();
}

function selectAll() {
  var im = currentImage();
  if (!im) return;
  var s = new Set();
  im.boxes.forEach(function (b) {
    if (boxIsVisible(b)) s.add(b.id);
  });
  state.selection = s;
  syncSelectionPanels();
  requestRedraw();
}

function onKeyDown(evt) {
  var tag = (document.activeElement && document.activeElement.tagName) || "";
  var typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || document.activeElement.isContentEditable;

  if (isHelpOpen()) {
    if (evt.key === "Escape" || evt.key === "F1" || evt.key === "?") { evt.preventDefault(); setHelpOpen(false); }
    return; // swallow everything else while the help modal is open
  }
  if (evt.key === "F1" || (!typing && evt.key === "?")) { evt.preventDefault(); setHelpOpen(true); return; }

  if (evt.code === "Space" && !typing) {
    spaceHeld = true;
    dom.viewport.classList.add("space-pan");
  }

  if (typing) {
    if (evt.key === "Escape") document.activeElement.blur();
    return;
  }

  if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === "z") {
    evt.preventDefault();
    if (evt.shiftKey) redo(); else undo();
    return;
  }
  if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === "y") { evt.preventDefault(); redo(); return; }
  if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === "s") { evt.preventDefault(); saveZip(); return; }
  if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === "d") { evt.preventDefault(); duplicateSelection(); return; }
  if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === "a") { evt.preventDefault(); selectAll(); return; }

  if (evt.key === "Delete" || evt.key === "Backspace") { evt.preventDefault(); deleteSelection(); return; }
  if (evt.key === "Escape") {
    state.selection = new Set(); rubberRect = null; newBoxPreview = null; drag = null;
    syncSelectionPanels(); requestRedraw(); return;
  }
  if (evt.key === "v" || evt.key === "V") { setTool("select"); return; }
  if (evt.key === "b" || evt.key === "B") { setTool("draw"); return; }
  if (evt.key === "f" || evt.key === "F") { fitToWindow(); return; }
  if (evt.key === "o" || evt.key === "O") { setOverlapShading(!state.shadeOverlaps); return; }
  if (!evt.ctrlKey && !evt.metaKey && !evt.altKey && (evt.key === "g" || evt.key === "G")) {
    if (evt.shiftKey) removeSelectionFromLineItems(); else groupSelectionAsLineItem();
    return;
  }
  if (!evt.ctrlKey && !evt.metaKey && !evt.altKey && (evt.key === "e" || evt.key === "E")) { toggleEmptyOnSelection(); return; }
  if (!evt.ctrlKey && !evt.metaKey && !evt.altKey && (evt.key === "i" || evt.key === "I")) { setShowLineItems(!state.showLineItems); return; }
  if (!evt.ctrlKey && !evt.metaKey && !evt.altKey && (evt.key === "k" || evt.key === "K")) { setBlackoutPreview(!boPreview.on); return; }
  if (!evt.ctrlKey && !evt.metaKey && !evt.altKey && (evt.key === "l" || evt.key === "L")) { setColorByLabels(!state.colorByLabels); return; }
  if (evt.key === "+" || evt.key === "=") { zoomBy(1.2); return; }
  if (evt.key === "-" || evt.key === "_") { zoomBy(1 / 1.2); return; }

  var step = evt.shiftKey ? 10 : 1;
  if (evt.key === "ArrowLeft") { evt.preventDefault(); nudgeSelection(-step, 0); return; }
  if (evt.key === "ArrowRight") { evt.preventDefault(); nudgeSelection(step, 0); return; }
  if (evt.key === "ArrowUp") { evt.preventDefault(); nudgeSelection(0, -step); return; }
  if (evt.key === "ArrowDown") { evt.preventDefault(); nudgeSelection(0, step); return; }
}
function onKeyUp(evt) {
  if (evt.code === "Space") { spaceHeld = false; dom.viewport.classList.remove("space-pan"); }
}

function zoomBy(factor) {
  var rect = dom.viewport.getBoundingClientRect();
  var cx = rect.width / 2, cy = rect.height / 2;
  var worldX = (cx - state.view.panX) / state.view.zoom;
  var worldY = (cy - state.view.panY) / state.view.zoom;
  state.view.zoom = clamp(state.view.zoom * factor, 0.01, 40);
  state.view.panX = cx - worldX * state.view.zoom;
  state.view.panY = cy - worldY * state.view.zoom;
  applyStageTransform();
  requestRedraw();
}

function setOverlapShading(on) {
  state.shadeOverlaps = !!on;
  if (dom.btnOverlap) dom.btnOverlap.classList.toggle("active", state.shadeOverlaps);
  requestRedraw();
}

function setColorByLabels(on) {
  state.colorByLabels = !!on;
  if (dom.btnLabelColors) dom.btnLabelColors.classList.toggle("active", state.colorByLabels);
  requestRedraw();
}

function setTool(t) {
  state.tool = t;
  dom.toolSelect.classList.toggle("active", t === "select");
  dom.toolDraw.classList.toggle("active", t === "draw");
  dom.viewport.classList.toggle("draw-mode", t === "draw");
}

/* ----------------------------------------------------------------- *
 *  LABEL EDITING (multi-label add/remove on selection)
 * ----------------------------------------------------------------- */
function labelStateForSelection(cid) {
  var im = currentImage();
  if (!im || !state.selection.size) return "none";
  var all = true, any = false;
  im.boxes.forEach(function (b) {
    if (!state.selection.has(b.id)) return;
    var has = b.labels.indexOf(cid) !== -1;
    if (has) any = true; else all = false;
  });
  if (any && all) return "all";
  if (any) return "some";
  return "none";
}

function toggleLabelOnSelection(cid) {
  var im = currentImage();
  if (!im || !state.selection.size) return;
  var st = labelStateForSelection(cid);
  var addMode = st !== "all"; // if not all-have-it, clicking adds to all missing; if all have it, remove from all
  var changes = [];
  im.boxes.forEach(function (b) {
    if (!state.selection.has(b.id)) return;
    var has = b.labels.indexOf(cid) !== -1;
    if (addMode && !has) { changes.push({ box: b, add: true }); }
    else if (!addMode && has) { changes.push({ box: b, add: false }); }
  });
  if (!changes.length) return;
  changes.forEach(function (c) {
    if (c.add) { c.box.labels.push(cid); c.box.labels.sort(function (a, z) { return a - z; }); }
    else { c.box.labels = c.box.labels.filter(function (x) { return x !== cid; }); }
  });
  pushHistory({
    undo: function () {
      changes.forEach(function (c) {
        if (c.add) c.box.labels = c.box.labels.filter(function (x) { return x !== cid; });
        else { c.box.labels.push(cid); c.box.labels.sort(function (a, z) { return a - z; }); }
      });
    },
    redo: function () {
      changes.forEach(function (c) {
        if (c.add) { c.box.labels.push(cid); c.box.labels.sort(function (a, z) { return a - z; }); }
        else c.box.labels = c.box.labels.filter(function (x) { return x !== cid; });
      });
    }
  });
  afterDataChange();
}

/* ----------------------------------------------------------------- *
 *  LINE ITEMS & FIELD FLAGS (empty / text)
 *
 *  A line item is a group of boxes on one image (e.g. one table row:
 *  channel + description + dates + amount). Its position in the
 *  image's line item order is the index used on export (VRDU line
 *  item order; <field>_<index> classes in SfRD-OBB). All operations
 *  work on the whole current selection and are undoable.
 * ----------------------------------------------------------------- */
function selectedBoxes(im) {
  if (!im) return [];
  return im.boxes.filter(function (b) { return state.selection.has(b.id); });
}
function liSnapshot(im, boxes) {
  return { order: im.lineItems.slice(), boxes: boxes.map(function (b) { return [b, b.li, b.empty]; }) };
}
function liRestore(im, snap) {
  im.lineItems = snap.order.slice();
  snap.boxes.forEach(function (e) { e[0].li = e[1]; e[0].empty = e[2]; });
}
// Runs mutate() (which may change im.lineItems and li/empty of `boxes`) as one undo step.
function commitLiChange(im, boxes, mutate) {
  var before = liSnapshot(im, boxes);
  if (mutate() === false) return false;
  var after = liSnapshot(im, boxes);
  pushHistory({
    undo: function () { liRestore(im, before); },
    redo: function () { liRestore(im, after); }
  });
  afterDataChange();
  return true;
}
function boxesReadingKey(boxes) {
  var minX = Infinity, minY = Infinity;
  boxes.forEach(function (b) { if (b.bbox[0] < minX) minX = b.bbox[0]; if (b.bbox[1] < minY) minY = b.bbox[1]; });
  return [minY, minX];
}
function readingCmp(ka, kb) {
  if (Math.abs(ka[0] - kb[0]) > 0.004) return ka[0] - kb[0];
  return ka[1] - kb[1];
}
// Puts the given effective order first, keeping any stale ids (from undo history) after it.
function setLineItemOrder(im, orderIds) {
  var set = new Set(orderIds);
  im.lineItems = orderIds.concat(im.lineItems.filter(function (id) { return !set.has(id); }));
}

function groupSelectionAsLineItem() {
  var im = currentImage();
  var boxes = selectedBoxes(im).filter(function (b) { return b.labels.length; });
  if (!boxes.length) { toast("Select the boxes (fields) of one line item first, then press G.", "err"); return; }
  var newId = null;
  commitLiChange(im, boxes, function () {
    newId = im.nextLiId++;
    boxes.forEach(function (b) { b.li = newId; });
    // new line items are slotted in reading order (top-to-bottom) among the existing ones
    var myKey = boxesReadingKey(boxes);
    var eff = effectiveLineItems(im).filter(function (li) { return li.id !== newId; });
    var order = eff.map(function (li) { return li.id; });
    var at = order.length;
    for (var i = 0; i < eff.length; i++) {
      if (readingCmp(myKey, boxesReadingKey(eff[i].boxes)) < 0) { at = i; break; }
    }
    order.splice(at, 0, newId);
    setLineItemOrder(im, order);
  });
  var idx = lineItemIndexMap(im).get(newId);
  toast("Grouped " + boxes.length + " box(es) as line item #" + idx + ".", "ok");
}

function assignSelectionToLineItem(liId) {
  var im = currentImage();
  var boxes = selectedBoxes(im).filter(function (b) { return b.labels.length; });
  if (!boxes.length) return;
  if (boxes.every(function (b) { return b.li === liId; })) return;
  commitLiChange(im, boxes, function () {
    boxes.forEach(function (b) { b.li = liId; });
    if (liId != null && im.lineItems.indexOf(liId) === -1) im.lineItems.push(liId);
  });
}

function removeSelectionFromLineItems() {
  var im = currentImage();
  var boxes = selectedBoxes(im).filter(function (b) { return b.li != null; });
  if (!boxes.length) { if (state.selection.size) toast("None of the selected boxes is in a line item."); return; }
  commitLiChange(im, boxes, function () { boxes.forEach(function (b) { b.li = null; }); });
  toast("Removed " + boxes.length + " box(es) from their line item.", "ok");
}

function emptyStateForSelection() {
  var boxes = selectedBoxes(currentImage());
  if (!boxes.length) return "none";
  var n = boxes.filter(function (b) { return b.empty; }).length;
  return n === 0 ? "none" : (n === boxes.length ? "all" : "some");
}
function toggleEmptyOnSelection() {
  var im = currentImage();
  var boxes = selectedBoxes(im);
  if (!boxes.length) return;
  var target = emptyStateForSelection() !== "all"; // like the label checklist: fill if not all set
  commitLiChange(im, boxes, function () { boxes.forEach(function (b) { b.empty = target; }); });
}

function setBoxText(im, box, text) {
  var before = box.text || "";
  if (before === text) return;
  box.text = text;
  pushHistory({
    undo: function () { box.text = before; },
    redo: function () { box.text = text; }
  });
  afterDataChange();
}

function moveLineItem(index, delta) {
  var im = currentImage();
  if (!im) return;
  var eff = effectiveLineItems(im);
  var j = index + delta;
  if (index < 0 || j < 0 || index >= eff.length || j >= eff.length) return;
  commitLiChange(im, [], function () {
    var order = eff.map(function (li) { return li.id; });
    var t = order[index]; order[index] = order[j]; order[j] = t;
    setLineItemOrder(im, order);
  });
}

function sortLineItems() {
  var im = currentImage();
  if (!im) return;
  var eff = effectiveLineItems(im);
  if (eff.length < 2) return;
  var sorted = eff.slice().sort(function (a, b) { return readingCmp(boxesReadingKey(a.boxes), boxesReadingKey(b.boxes)); });
  if (sorted.every(function (li, i) { return li === eff[i]; })) { toast("Line items are already in reading order."); return; }
  commitLiChange(im, [], function () { setLineItemOrder(im, sorted.map(function (li) { return li.id; })); });
  toast("Renumbered " + eff.length + " line items top-to-bottom.", "ok");
}

function ungroupLineItems(ids) {
  var im = currentImage();
  if (!im || !ids.length) return;
  var set = new Set(ids);
  var boxes = im.boxes.filter(function (b) { return b.li != null && set.has(b.li); });
  if (!boxes.length) return;
  commitLiChange(im, boxes, function () { boxes.forEach(function (b) { b.li = null; }); });
}

function selectLineItems(ids, additive) {
  var im = currentImage();
  if (!im) return;
  var set = new Set(ids);
  var sel = additive ? new Set(state.selection) : new Set();
  im.boxes.forEach(function (b) { if (b.li != null && set.has(b.li)) sel.add(b.id); });
  state.selection = sel;
  lastClick = null;
  syncSelectionPanels();
  requestRedraw();
}

// line items touched by the selection: id -> "all" | "some"
function lineItemSelectionState(im, eff) {
  var out = new Map();
  eff.forEach(function (li) {
    var n = 0;
    li.boxes.forEach(function (b) { if (state.selection.has(b.id)) n++; });
    if (n) out.set(li.id, n === li.boxes.length ? "all" : "some");
  });
  return out;
}

function selectClassBoxes(cid, additive) {
  var im = currentImage();
  if (!im) return;
  var sel = additive ? new Set(state.selection) : new Set();
  im.boxes.forEach(function (b) { if (b.labels.indexOf(cid) !== -1) sel.add(b.id); });
  state.selection = sel;
  lastClick = null;
  syncSelectionPanels();
  requestRedraw();
}

function setShowLineItems(on) {
  state.showLineItems = !!on;
  if (dom.btnLineItems) dom.btnLineItems.classList.toggle("active", state.showLineItems);
  requestRedraw();
}

function lineItemSummary(li) {
  var names = [];
  state.classes.forEach(function (c) {
    li.boxes.forEach(function (b) { if (b.labels.indexOf(c.cid) !== -1) names.push(c.name + (b.empty ? " ∅" : "")); });
  });
  return names.join(", ");
}

var liAnchorIndex = null; // for shift-click range selection in the line item list
function renderLineItemList() {
  var host = dom.liList;
  if (!host) return;
  host.innerHTML = "";
  var im = currentImage();
  var eff = im ? effectiveLineItems(im) : [];
  dom.liCount.textContent = eff.length;
  dom.btnLiGroup.disabled = !(im && state.selection.size);
  dom.btnLiSort.disabled = eff.length < 2;
  if (!eff.length) {
    host.appendChild(el("div", "sel-empty", im ? "No line items on this image. Select the boxes of one row/entry and press G (or + Group)." : ""));
    return;
  }
  var selState = lineItemSelectionState(im, eff);
  eff.forEach(function (li, i) {
    var st = selState.get(li.id);
    var row = el("div", "li-row" + (st === "all" ? " active" : st === "some" ? " partial" : ""));
    var sw = el("span", "li-idx", "#" + li.index);
    sw.style.background = lineItemColor(li.index);
    row.appendChild(sw);
    var summary = lineItemSummary(li);
    var name = el("span", "li-fields", summary);
    name.title = summary;
    row.appendChild(name);
    row.appendChild(el("span", "ccount", String(li.boxes.length)));
    var reorder = el("div", "reorder");
    var up = el("span", null, "▲"); up.title = "Move up (lower index)";
    var down = el("span", null, "▼"); down.title = "Move down (higher index)";
    up.addEventListener("click", function (e) { e.stopPropagation(); moveLineItem(i, -1); });
    down.addEventListener("click", function (e) { e.stopPropagation(); moveLineItem(i, 1); });
    reorder.appendChild(up); reorder.appendChild(down);
    row.appendChild(reorder);
    var del = el("span", "del", "✕");
    del.title = "Ungroup (boxes stay, as regular fields)";
    del.addEventListener("click", function (e) { e.stopPropagation(); ungroupLineItems([li.id]); });
    row.appendChild(del);
    row.title = "Click: select its boxes · Ctrl/Cmd+click: add/remove · Shift+click: select a range";
    row.addEventListener("click", function (e) {
      if (e.shiftKey && liAnchorIndex !== null && liAnchorIndex < eff.length) {
        var lo = Math.min(liAnchorIndex, i), hi = Math.max(liAnchorIndex, i);
        selectLineItems(eff.slice(lo, hi + 1).map(function (x) { return x.id; }), e.ctrlKey || e.metaKey);
        return;
      }
      liAnchorIndex = i;
      if (e.ctrlKey || e.metaKey) {
        if (st === "all") {
          li.boxes.forEach(function (b) { state.selection.delete(b.id); });
          syncSelectionPanels(); requestRedraw();
        } else selectLineItems([li.id], true);
      } else selectLineItems([li.id], false);
    });
    host.appendChild(row);
  });
}

// Field properties of the current selection: line item membership, empty flag, (single) text.
function renderFieldProps(host, im, boxes) {
  var wrap = el("div", "field-props");

  // line item membership
  var liRow = el("div", "fp-row");
  liRow.appendChild(el("label", null, "Line item"));
  var sel = el("select");
  var eff = effectiveLineItems(im);
  var labeled = boxes.filter(function (b) { return b.labels.length; });
  var lis = new Set(labeled.map(function (b) { return b.li == null ? "" : String(b.li); }));
  var mixed = lis.size > 1;
  if (mixed) { var mo = el("option", null, "(mixed)"); mo.value = "__mixed__"; mo.disabled = true; sel.appendChild(mo); }
  var none = el("option", null, "— none (regular field) —"); none.value = ""; sel.appendChild(none);
  eff.forEach(function (li) {
    var o = el("option", null, "#" + li.index + "  ·  " + li.boxes.length + " field(s)");
    o.value = String(li.id);
    sel.appendChild(o);
  });
  var nw = el("option", null, "+ new line item (G)"); nw.value = "__new__"; sel.appendChild(nw);
  sel.value = mixed ? "__mixed__" : (lis.size ? Array.from(lis)[0] : "");
  sel.addEventListener("change", function () {
    var v = sel.value;
    sel.blur();
    if (v === "__new__") groupSelectionAsLineItem();
    else if (v === "") removeSelectionFromLineItems();
    else if (v !== "__mixed__") assignSelectionToLineItem(parseInt(v, 10));
  });
  liRow.appendChild(sel);
  wrap.appendChild(liRow);

  // empty flag (tri-state, applies to all selected boxes)
  var est = emptyStateForSelection();
  var eRow = el("div", "label-check-row fp-check");
  eRow.appendChild(el("span", "tristate" + (est === "all" ? " all" : est === "some" ? " some" : "")));
  var eName = el("span", "name", "Empty field (no value)");
  eRow.appendChild(eName);
  eRow.appendChild(el("kbd", null, "E"));
  eRow.title = "Mark the selected field(s) as present in the layout but empty";
  eRow.addEventListener("click", toggleEmptyOnSelection);
  wrap.appendChild(eRow);

  // text value (single selection)
  if (boxes.length === 1) {
    var box = boxes[0];
    var tRow = el("div", "fp-row");
    tRow.appendChild(el("label", null, "Text"));
    var ti = el("input", "fp-text");
    ti.type = "text";
    ti.placeholder = box.empty ? "(empty field)" : "value (optional, for VRDU)";
    ti.value = box.text || "";
    ti.spellcheck = false;
    ti.addEventListener("change", function () { setBoxText(im, box, ti.value); });
    ti.addEventListener("keydown", function (e) { if (e.key === "Enter") ti.blur(); });
    tRow.appendChild(ti);
    wrap.appendChild(tRow);
  }
  host.appendChild(wrap);
}

/* ----------------------------------------------------------------- *
 *  BLACKOUT CHOICES (SfRD underline / crossout detection)
 *
 *  A class can be flagged as a choice OPTION: class.blackout =
 *  { mode: "underline" | "crossout", group: "<choice group name>" }.
 *  Options of one group are alternatives of one question. Per page SfRD
 *  measures the black-pixel ratio inside each option box; after
 *  subtracting each option's collection-wide baseline, underline picks
 *  the darkest option and crossout the least dark (the one NOT crossed
 *  out). The flags are stored as such in SfRD JSON; only the SfRD-OBB
 *  export encodes them SfRD's in-band way (class name prefix "__" /
 *  "||" + group number), see sfrdObbClassNames().
 * ----------------------------------------------------------------- */

// SfRD's in-band convention, used to READ files that only have names (SfRD-OBB without our
// notes.json, VRDU, SfRD JSON v1): "__<n>..." = underline, "||<n>..." = crossout, group = first number.
function inbandBlackout(name) {
  if (typeof name !== "string") return null;
  var mode = name.indexOf("__") === 0 ? "underline" : name.indexOf("||") === 0 ? "crossout" : null;
  if (!mode) return null;
  var m = /[0-9]+/.exec(name);
  return { mode: mode, group: m ? m[0] : "ungrouped" };
}
function normBlackout(mode, group) {
  if (mode !== "underline" && mode !== "crossout") return null;
  group = group == null ? "" : String(group).trim();
  return { mode: mode, group: group || "ungrouped" };
}
function classBlackout(c) { return c && c.blackout ? c.blackout : null; }
function blackoutKey(bo) { return bo.mode + "\u0000" + bo.group; }

// The label SfRD derives for a box: its class names in class-list order, joined by "->".
function sfrdLabelPath(box) {
  return state.classes.filter(function (c) { return box.labels.indexOf(c.cid) !== -1; })
    .map(function (c) { return c.name; }).join("->");
}
function boxFirstClass(box) {
  for (var i = 0; i < state.classes.length; i++) if (box.labels.indexOf(state.classes[i].cid) !== -1) return state.classes[i];
  return null;
}
// A box is a choice option when its FIRST label (class order) is an option class: SfRD looks at
// the start of the box's label path.
function boxOption(box) {
  var c = boxFirstClass(box), bo = classBlackout(c);
  return bo ? { mode: bo.mode, group: bo.group, cls: c } : null;
}

// Choice groups from the class list, in order: [{key, mode, group, classes:[class]}]
function blackoutGroups() {
  var out = [], byKey = {};
  state.classes.forEach(function (c) {
    var bo = classBlackout(c);
    if (!bo) return;
    var k = blackoutKey(bo);
    if (!byKey[k]) { byKey[k] = { key: k, mode: bo.mode, group: bo.group, classes: [] }; out.push(byKey[k]); }
    byKey[k].classes.push(c);
  });
  return out;
}

// Class names for SfRD-OBB: options get SfRD's in-band prefix + group number. Groups named by a
// number keep it; others get the next free number. A name already in the right form is kept.
function sfrdObbClassNames() {
  var groups = blackoutGroups(), num = {}, used = new Set();
  groups.forEach(function (g) {
    if (/^\d+$/.test(g.group) && !used.has(+g.group)) { num[g.key] = +g.group; used.add(+g.group); }
  });
  var next = 1;
  groups.forEach(function (g) {
    if (num[g.key] !== undefined) return;
    while (used.has(next)) next++;
    num[g.key] = next; used.add(next);
  });
  var warnings = [], choiceMeta = {};
  var names = state.classes.map(function (c, pos) {
    var bo = classBlackout(c);
    if (!bo) {
      if (inbandBlackout(c.name)) warnings.push(c.name);
      return c.name;
    }
    var n = num[blackoutKey(bo)], ib = inbandBlackout(c.name);
    var out = (ib && ib.mode === bo.mode && ib.group === String(n)) ? c.name : (bo.mode === "underline" ? "__" : "||") + n + "_" + c.name;
    choiceMeta[pos] = { name: c.name, blackout: bo.mode, choice_group: bo.group };
    return out;
  });
  return { names: names, choiceMeta: choiceMeta, regularLookingLikeChoice: warnings };
}

/* ---- metric, matching sfrd.cli_helpers.compute_blackout_metric(method="black_ratio", dilate=True) ---- */
var boGrayCache = { url: null, data: null };
async function grayForImage(im) {
  if (boGrayCache.url === im.url && boGrayCache.data) return boGrayCache.data;
  var img = await new Promise(function (res, rej) { var i = new Image(); i.onload = function () { res(i); }; i.onerror = rej; i.src = im.url; });
  var w = img.naturalWidth, h = img.naturalHeight;
  var cv = document.createElement("canvas"); cv.width = w; cv.height = h;
  var cx = cv.getContext("2d", { willReadFrequently: true });
  cx.drawImage(img, 0, 0);
  var rgba = cx.getImageData(0, 0, w, h).data;
  var gray = new Uint8Array(w * h);
  var hist = new Float64Array(256), mn = 255, mx = 0;
  for (var p = 0, q = 0; p < gray.length; p++, q += 4) {
    // cv2.cvtColor(BGR2GRAY) fixed point: (R*4899 + G*9617 + B*1868 + 8192) >> 14
    var g = (rgba[q] * 4899 + rgba[q + 1] * 9617 + rgba[q + 2] * 1868 + 8192) >> 14;
    gray[p] = g; hist[g]++;
    if (g < mn) mn = g; if (g > mx) mx = g;
  }
  var data = { w: w, h: h, gray: gray, thresh: otsuThreshold(hist, mn, mx) };
  boGrayCache = { url: im.url, data: data };
  return data;
}
// skimage.filters.threshold_otsu for an integer image: histogram over [min, max], bin centers = values
function otsuThreshold(hist, mn, mx) {
  if (mn >= mx) return mn;
  var n = mx - mn + 1, w1 = new Float64Array(n), m1 = new Float64Array(n), w2 = new Float64Array(n), m2 = new Float64Array(n);
  var cw = 0, cm = 0;
  for (var i = 0; i < n; i++) { cw += hist[mn + i]; cm += hist[mn + i] * (mn + i); w1[i] = cw; m1[i] = cw ? cm / cw : 0; }
  cw = 0; cm = 0;
  for (var j = n - 1; j >= 0; j--) { cw += hist[mn + j]; cm += hist[mn + j] * (mn + j); w2[j] = cw; m2[j] = cw ? cm / cw : 0; }
  var best = -1, idx = 0;
  for (var k = 0; k < n - 1; k++) {
    var d = m1[k] - m2[k + 1], v = w1[k] * w2[k + 1] * d * d;
    if (v > best) { best = v; idx = k; }
  }
  return mn + idx;
}
function blackRatio(gd, box) {
  var W = gd.w, H = gd.h, P = [];
  for (var k = 0; k < 8; k += 2) P.push([Math.trunc(box.pts[k] * W), Math.trunc(box.pts[k + 1] * H)]); // poly.astype(np.int32)
  var x0 = Math.min(P[0][0], P[1][0], P[2][0], P[3][0]), x1 = Math.max(P[0][0], P[1][0], P[2][0], P[3][0]);
  var y0 = Math.min(P[0][1], P[1][1], P[2][1], P[3][1]), y1 = Math.max(P[0][1], P[1][1], P[2][1], P[3][1]);
  // crop = gray[y:y+h, x:x+w] (numpy clips to the image)
  var cx0 = Math.max(0, x0), cy0 = Math.max(0, y0), cx1 = Math.min(W - 1, x1), cy1 = Math.min(H - 1, y1);
  var cw = cx1 - cx0 + 1, ch = cy1 - cy0 + 1;
  if (cw <= 0 || ch <= 0) return NaN;
  // polygon mask (cv2.fillPoly includes the boundary): axis-aligned quads fill the whole rect exactly
  var mask = new Uint8Array(cw * ch), aa = (x1 - x0 + 1) * (y1 - y0 + 1);
  var axisAligned = new Set(P.map(function (p) { return p[0] + "," + p[1]; })).size <= 4 &&
    P.every(function (p) { return (p[0] === x0 || p[0] === x1) && (p[1] === y0 || p[1] === y1); });
  if (axisAligned) mask.fill(1);
  else {
    var mc = document.createElement("canvas"); mc.width = cw; mc.height = ch;
    var mx = mc.getContext("2d", { willReadFrequently: true });
    mx.fillStyle = "#fff"; mx.strokeStyle = "#fff"; mx.lineWidth = 1;
    mx.beginPath();
    P.forEach(function (p, i) { var px = p[0] - cx0 + 0.5, py = p[1] - cy0 + 0.5; if (i) mx.lineTo(px, py); else mx.moveTo(px, py); });
    mx.closePath(); mx.fill(); mx.stroke();
    var md = mx.getImageData(0, 0, cw, ch).data;
    for (var t = 0; t < mask.length; t++) mask[t] = md[t * 4 + 3] >= 128 ? 1 : 0;
  }
  var nMask = 0;
  for (var a = 0; a < mask.length; a++) nMask += mask[a];
  if (nMask < 5) return NaN;
  // binary = crop < thresh, dilated with a 3x3 kernel inside the crop, counted under the mask
  var bin = new Uint8Array(cw * ch);
  for (var yy = 0; yy < ch; yy++) {
    var row = (cy0 + yy) * W + cx0;
    for (var xx = 0; xx < cw; xx++) bin[yy * cw + xx] = gd.gray[row + xx] < gd.thresh ? 1 : 0;
  }
  var black = 0;
  for (var y2 = 0; y2 < ch; y2++) {
    for (var x2 = 0; x2 < cw; x2++) {
      if (!mask[y2 * cw + x2]) continue;
      var hit = 0;
      for (var dy = -1; dy <= 1 && !hit; dy++) {
        var yy2 = y2 + dy; if (yy2 < 0 || yy2 >= ch) continue;
        for (var dx = -1; dx <= 1; dx++) {
          var xx2 = x2 + dx; if (xx2 < 0 || xx2 >= cw) continue;
          if (bin[yy2 * cw + xx2]) { hit = 1; break; }
        }
      }
      black += hit;
    }
  }
  return black / nMask;
}

/* ---- preview state: values per box of the current image ---- */
var boPreview = { on: false, imageUrl: null, values: new Map(), winners: new Set(), busy: false, timer: null, thresh: null };
function scheduleBlackoutPreview() {
  if (!boPreview.on) return;
  clearTimeout(boPreview.timer);
  boPreview.timer = setTimeout(runBlackoutPreview, 120);
}
async function runBlackoutPreview() {
  var im = currentImage();
  if (!boPreview.on || !im || !im.url) return;
  if (boPreview.busy) { scheduleBlackoutPreview(); return; }
  boPreview.busy = true;
  try {
    var gd = await grayForImage(im);
    if (im !== currentImage()) return;
    var values = new Map(), byGroup = {};
    im.boxes.forEach(function (b) {
      var bo = boxOption(b);
      if (!bo) return;
      var v = blackRatio(gd, b);
      values.set(b.id, v);
      var k = blackoutKey(bo);
      (byGroup[k] = byGroup[k] || { mode: bo.mode, items: [] }).items.push({ id: b.id, v: v });
    });
    // per group: underline = max (darkest), crossout = min (least dark, i.e. not crossed out)
    var winners = new Set();
    Object.keys(byGroup).forEach(function (k) {
      var g = byGroup[k], best = null;
      if (g.items.length < 2) return;
      g.items.forEach(function (it) {
        if (isNaN(it.v)) return;
        if (!best || (g.mode === "underline" ? it.v > best.v : it.v < best.v)) best = it;
      });
      if (best) winners.add(best.id);
    });
    boPreview.values = values; boPreview.winners = winners; boPreview.imageUrl = im.url; boPreview.thresh = gd.thresh;
  } catch (err) {
    console.warn("[sfrd-obb-annotator] blackout preview failed:", err);
    toast("Blackout preview failed: " + err.message, "err");
  } finally {
    boPreview.busy = false;
  }
  requestRedraw();
  renderBlackoutPanel();
}
function setBlackoutPreview(on) {
  boPreview.on = !!on;
  if (dom.boPreview) dom.boPreview.checked = boPreview.on;
  if (!boPreview.on) { boPreview.values = new Map(); boPreview.winners = new Set(); requestRedraw(); renderBlackoutPanel(); }
  else scheduleBlackoutPreview();
}
function drawBlackoutPreview(ctx, im) {
  if (!boPreview.on || boPreview.imageUrl !== im.url || !boPreview.values.size) return;
  ctx.font = "600 11px system-ui, sans-serif";
  ctx.textBaseline = "middle";
  im.boxes.forEach(function (b) {
    if (!boPreview.values.has(b.id)) return;
    var v = boPreview.values.get(b.id), win = boPreview.winners.has(b.id);
    var a = worldToScreen(b.bbox[2], b.bbox[1], im);
    var txt = (isNaN(v) ? "n/a" : v.toFixed(3)) + (win ? " \u2713" : "");
    var tw = ctx.measureText(txt).width + 8;
    ctx.fillStyle = win ? "#48d597" : "rgba(20,22,26,0.85)";
    ctx.fillRect(a[0] + 2, a[1], tw, 15);
    ctx.fillStyle = win ? "#14161a" : "#e6e8eb";
    ctx.fillText(txt, a[0] + 6, a[1] + 7.5);
  });
  ctx.textBaseline = "alphabetic";
}

/* ---- creating / editing choice groups (all undoable) ---- */
function nextChoiceGroupName() {
  var used = new Set(blackoutGroups().map(function (g) { return g.group; })), n = 1;
  while (used.has("choice" + n)) n++;
  return "choice" + n;
}
function classStateSnapshot() {
  return {
    classes: state.classes.slice(), vis: Object.assign({}, state.classVisible),
    flags: state.classes.map(function (c) { return [c, c.blackout ? { mode: c.blackout.mode, group: c.blackout.group } : null]; })
  };
}
function restoreClassState(sn) {
  state.classes = sn.classes.slice();
  state.classVisible = Object.assign({}, sn.vis);
  sn.flags.forEach(function (e) { e[0].blackout = e[1] ? { mode: e[1].mode, group: e[1].group } : null; });
  invalidateColorCache();
}
// mutate() may change classes, their flags and the labels of `boxes`
function commitClassChange(boxes, mutate) {
  var before = classStateSnapshot(), lb = boxes.map(function (b) { return b.labels.slice(); });
  if (mutate() === false) { restoreClassState(before); boxes.forEach(function (b, i) { b.labels = lb[i]; }); return false; }
  var after = classStateSnapshot(), la = boxes.map(function (b) { return b.labels.slice(); });
  pushHistory({
    undo: function () { restoreClassState(before); boxes.forEach(function (b, i) { b.labels = lb[i].slice(); }); },
    redo: function () { restoreClassState(after); boxes.forEach(function (b, i) { b.labels = la[i].slice(); }); }
  });
  invalidateColorCache();
  afterDataChange();
  return true;
}

// mode: 'underline' | 'crossout'. With boxes selected, each selected box (in reading order) becomes
// one option of the new group; without a selection only the option classes are created/flagged.
// Option names that match an existing class reuse (and flag) that class.
function createChoiceGroup(mode) {
  if (!state.loaded) return;
  var im = currentImage();
  var boxes = im ? selectedBoxes(im) : [];
  boxes.sort(function (a, b) { return readingCmp([a.bbox[1], a.bbox[0]], [b.bbox[1], b.bbox[0]]); });
  var n = boxes.length;
  if (n === 1) { toast("Select at least two boxes (one per option), or none to just create the option classes.", "err"); return; }
  var what = mode === "underline" ? "underline (the underlined/circled option wins)" : "crossout (the option left NOT crossed out wins)";
  var group = prompt("New " + what + " choice group.\n\nGroup name (e.g. the question):", nextChoiceGroupName());
  if (group === null || !group.trim()) return;
  group = group.trim();
  var single = n && boxes.every(function (b) { return b.labels.length === 1; });
  var cur = single ? boxes.map(function (b) { return classByCid(b.labels[0]).name; }) : null;
  var def = (cur && cur.every(function (x, i) { return cur.indexOf(x) === i; })) ? cur.join(", ") :
    n ? boxes.map(function (_, i) { return group + "_" + String.fromCharCode(97 + (i % 26)) + (i >= 26 ? i : ""); }).join(", ") :
    group + "_yes, " + group + "_no";
  var raw = prompt("Option classes of “" + group + "”, comma-separated" +
    (n ? " — one per selected box, in reading order (" + n + "):" : ":") +
    "\n(an existing class name reuses that class)", def);
  if (raw === null) return;
  var names = raw.split(",").map(function (x) { return x.trim(); }).filter(Boolean);
  if (!names.length) return;
  if (n && names.length !== n) { toast("Give exactly " + n + " option names (one per selected box).", "err"); return; }
  if (names.some(function (x, i) { return names.indexOf(x) !== i; })) { toast("Option names must be different.", "err"); return; }
  var clash = names.map(function (nm) { return state.classes.filter(function (c) { return c.name === nm; })[0]; })
    .filter(function (c) { return c && c.blackout && (c.blackout.group !== group || c.blackout.mode !== mode); });
  if (clash.length) { toast("“" + clash[0].name + "” is already an option of group “" + clash[0].blackout.group + "”.", "err"); return; }
  commitClassChange(boxes, function () {
    var cids = names.map(function (nm) {
      var c = state.classes.filter(function (x) { return x.name === nm; })[0];
      if (!c) { c = { cid: uid(), name: nm, blackout: null }; state.classes.push(c); state.classVisible[c.cid] = true; }
      c.blackout = { mode: mode, group: group };
      return c.cid;
    });
    boxes.forEach(function (b, i) { b.labels = [cids[i]]; });
  });
  toast("Created " + mode + " group “" + group + "” with " + names.length + " option(s)" + (n ? "; labeled the selected boxes" : "") + ".", "ok");
}
function renameChoiceGroup(g) {
  var nn = prompt("Rename choice group “" + g.group + "” to:", g.group);
  if (nn === null || !nn.trim() || nn.trim() === g.group) return;
  nn = nn.trim();
  commitClassChange([], function () { g.classes.forEach(function (c) { c.blackout = { mode: g.mode, group: nn }; }); });
}
function switchChoiceGroupMode(g) {
  var m = g.mode === "underline" ? "crossout" : "underline";
  commitClassChange([], function () { g.classes.forEach(function (c) { c.blackout = { mode: m, group: g.group }; }); });
}
function setClassChoice(c, bo) {
  commitClassChange([], function () { c.blackout = bo; });
}

/* ---- panel ---- */
function blackoutWarnings(im) {
  var warn = [];
  if (!im) return warn;
  var perPath = {};
  im.boxes.forEach(function (b) {
    var path = sfrdLabelPath(b);
    var optClass = state.classes.filter(function (c) { return b.labels.indexOf(c.cid) !== -1 && classBlackout(c); })[0];
    var bo = boxOption(b);
    if (optClass && !bo) warn.push("The box labeled “" + path + "” is not treated as an option: SfRD looks at the first label, so move “" + optClass.name + "” above the other classes or remove the other labels.");
    if (!bo) return;
    perPath[path] = (perPath[path] || 0) + 1;
    if (b.li != null) warn.push("“" + path + "” is inside a line item: in SfRD-OBB all line items would share one choice group.");
  });
  Object.keys(perPath).forEach(function (p) { if (perPath[p] > 1) warn.push(perPath[p] + " boxes are labeled “" + p + "” on this image; SfRD keeps a single value per label (the last box)."); });
  blackoutGroups().forEach(function (g) {
    if (g.classes.length < 2) warn.push("Group “" + g.group + "” has only one option — SfRD only decides groups with 2+ options.");
  });
  var looks = state.classes.filter(function (c) { return !classBlackout(c) && inbandBlackout(c.name); });
  if (looks.length) warn.push("Regular class(es) " + looks.slice(0, 3).map(function (c) { return "“" + c.name + "”"; }).join(", ") + " start with __ or ||, which SfRD reads as a choice option in SfRD-OBB files.");
  return warn.filter(function (w, i, arr) { return arr.indexOf(w) === i; });
}

function renderBlackoutPanel() {
  var host = dom.boList;
  if (!host) return;
  host.innerHTML = "";
  var groups = blackoutGroups();
  dom.boCount.textContent = groups.length;
  var im = currentImage();
  var sel = im ? selectedBoxes(im).length : 0;
  dom.btnBoUnderline.title = sel >= 2 ? "Make the " + sel + " selected boxes one underline choice group" : "Create an underline choice group (select its option boxes first to label them in one go)";
  dom.btnBoCrossout.title = sel >= 2 ? "Make the " + sel + " selected boxes one crossout choice group" : "Create a crossout choice group (select its option boxes first to label them in one go)";
  if (boPreview.on && boPreview.thresh != null && im && boPreview.imageUrl === im.url) {
    host.appendChild(el("div", "bo-note", "Otsu threshold " + boPreview.thresh + " · raw black ratio per box; SfRD also subtracts each option’s collection-wide baseline before choosing."));
  }
  if (!groups.length) {
    host.appendChild(el("div", "sel-empty", "No choice groups yet. Select the option boxes of one question and click + Underline or + Crossout."));
  }
  groups.forEach(function (g) {
    var head = el("div", "bo-head");
    head.appendChild(el("span", "bo-tag " + g.mode, g.mode === "underline" ? "U" : "X"));
    var gn = el("span", "bo-gname", g.group);
    gn.title = g.mode === "underline" ? "underline · the darkest option wins" : "crossout · the least dark option (not crossed out) wins";
    head.appendChild(gn);
    var sw = el("span", "gact", "⇄"); sw.title = "Switch to " + (g.mode === "underline" ? "crossout" : "underline");
    sw.addEventListener("click", function () { switchChoiceGroupMode(g); });
    var rn = el("span", "gact", "✎"); rn.title = "Rename group";
    rn.addEventListener("click", function () { renameChoiceGroup(g); });
    head.appendChild(sw); head.appendChild(rn);
    host.appendChild(head);
    g.classes.forEach(function (c) {
      var row = el("div", "bo-row");
      var swc = el("span", "swatch"); swc.style.background = classColorCache(c.cid);
      row.appendChild(swc);
      row.appendChild(el("span", "name", c.name));
      var onImg = im ? im.boxes.filter(function (b) { var o = boxOption(b); return o && o.cls === c; }) : [];
      var val = "", win = false;
      if (boPreview.on && im && boPreview.imageUrl === im.url && onImg.length) {
        var b0 = onImg[onImg.length - 1];
        var v = boPreview.values.get(b0.id);
        val = v === undefined ? "" : isNaN(v) ? "n/a" : v.toFixed(3);
        win = boPreview.winners.has(b0.id);
      }
      var vEl = el("span", "bo-val" + (win ? " win" : ""), val ? val + (win ? " ✓" : "") : (onImg.length ? "" : "—"));
      vEl.title = onImg.length ? onImg.length + " box(es) on this image" : "no box of this option on this image";
      row.appendChild(vEl);
      var un = el("span", "gact gdel", "✕"); un.title = "Not an option any more (keeps the class as a regular field)";
      un.addEventListener("click", function (e) { e.stopPropagation(); setClassChoice(c, null); });
      row.appendChild(un);
      row.title = "Click: select its box(es) on this image";
      row.addEventListener("click", function (e) { selectClassBoxes(c.cid, e.shiftKey || e.ctrlKey || e.metaKey); });
      host.appendChild(row);
    });
  });
  blackoutWarnings(im).forEach(function (w) { host.appendChild(el("div", "bo-warn", "⚠ " + w)); });
}

/* ----------------------------------------------------------------- *
 *  CLASS LIST PANEL
 * ----------------------------------------------------------------- */
function classUsageCount(cid) {
  var n = 0;
  state.images.forEach(function (im) {
    im.boxes.forEach(function (b) { if (b.labels.indexOf(cid) !== -1) n++; });
  });
  return n;
}

var dragClassIdx = null;

function renderClassList() {
  var host = dom.classList;
  host.innerHTML = "";
  dom.classCount.textContent = state.classes.length;
  state.classes.forEach(function (c, i) {
    var row = el("div", "class-row");
    row.draggable = true;
    row.dataset.idx = i;

    var reorder = el("div", "reorder");
    var up = el("span", null, "\u25B2"); up.title = "Move up";
    var down = el("span", null, "\u25BC"); down.title = "Move down";
    up.addEventListener("click", function (e) { e.stopPropagation(); moveClass(i, i - 1); });
    down.addEventListener("click", function (e) { e.stopPropagation(); moveClass(i, i + 1); });
    reorder.appendChild(up); reorder.appendChild(down);
    row.appendChild(reorder);

    var vis = el("span", "vis" + (state.classVisible[c.cid] === false ? " off" : ""), state.classVisible[c.cid] === false ? "\u25CB" : "\u25CF");
    vis.title = "Toggle visibility";
    vis.addEventListener("click", function () {
      state.classVisible[c.cid] = state.classVisible[c.cid] === false ? true : false;
      renderClassList(); requestRedraw();
    });
    row.appendChild(vis);

    var swatchWrap = el("input");
    swatchWrap.type = "color";
    swatchWrap.value = hslToHex(classColorCache(c.cid));
    swatchWrap.title = "Class color";
    swatchWrap.addEventListener("input", function () {
      _colorCache.set(c.cid, swatchWrap.value);
      requestRedraw();
    });
    row.appendChild(swatchWrap);

    var boC = classBlackout(c);
    if (boC) {
      var tag = el("span", "bo-tag " + boC.mode, boC.mode === "underline" ? "U" : "X");
      tag.title = boC.mode + " option of choice group \u201c" + boC.group + "\u201d";
      row.appendChild(tag);
    }
    var name = el("input", "cname");
    name.value = c.name;
    name.spellcheck = false;
    name.addEventListener("change", function () {
      var newName = name.value.trim() || c.name;
      var old = c.name;
      c.name = newName;
      pushHistory({ undo: function () { c.name = old; renderClassList(); syncSelectionPanels(); }, redo: function () { c.name = newName; renderClassList(); syncSelectionPanels(); } });
      renderClassList(); syncSelectionPanels();
    });
    row.appendChild(name);

    var count = el("span", "ccount clickable", String(classUsageCount(c.cid)));
    count.title = "Boxes using this class (whole project). Click: select them on this image \u00b7 Shift/Ctrl+click: add to selection";
    count.addEventListener("click", function (e) { e.stopPropagation(); selectClassBoxes(c.cid, e.shiftKey || e.ctrlKey || e.metaKey); });
    row.appendChild(count);

    var del = el("span", "del", "\u2715");
    del.title = "Delete class";
    del.addEventListener("click", function () { deleteClass(c.cid); });
    row.appendChild(del);

    row.addEventListener("dragstart", function () { dragClassIdx = i; row.classList.add("dragging"); });
    row.addEventListener("dragend", function () { row.classList.remove("dragging"); });
    row.addEventListener("dragover", function (e) { e.preventDefault(); row.classList.add("drag-over"); });
    row.addEventListener("dragleave", function () { row.classList.remove("drag-over"); });
    row.addEventListener("drop", function (e) {
      e.preventDefault(); row.classList.remove("drag-over");
      if (dragClassIdx !== null && dragClassIdx !== i) moveClass(dragClassIdx, i);
      dragClassIdx = null;
    });

    host.appendChild(row);
  });
  refreshTcClassSelect();
}

function hslToHex(hsl) {
  var m = /hsl\(([\d.]+) ([\d.]+)% ([\d.]+)%\)/.exec(hsl);
  if (!m) return "#888888";
  var h = parseFloat(m[1]) / 360, s = parseFloat(m[2]) / 100, l = parseFloat(m[3]) / 100;
  function hue2rgb(p, q, t) { if (t < 0) t += 1; if (t > 1) t -= 1; if (t < 1 / 6) return p + (q - p) * 6 * t; if (t < 1 / 2) return q; if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6; return p; }
  var r, g, b;
  if (s === 0) { r = g = b = l; }
  else {
    var q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    var p = 2 * l - q;
    r = hue2rgb(p, q, h + 1 / 3); g = hue2rgb(p, q, h); b = hue2rgb(p, q, h - 1 / 3);
  }
  function h2(x) { var s2 = Math.round(x * 255).toString(16); return s2.length === 1 ? "0" + s2 : s2; }
  return "#" + h2(r) + h2(g) + h2(b);
}

function moveClass(from, to) {
  if (to < 0 || to >= state.classes.length) return;
  var before = state.classes.slice();
  var arr = state.classes.slice();
  var item = arr.splice(from, 1)[0];
  arr.splice(to, 0, item);
  var after = arr;
  state.classes = after;
  pushHistory({
    undo: function () { state.classes = before; renderClassList(); syncSelectionPanels(); },
    redo: function () { state.classes = after; renderClassList(); syncSelectionPanels(); }
  });
  renderClassList();
  syncSelectionPanels();
  requestRedraw();
}

function addClass() {
  var name = "class_" + (state.classes.length);
  var c = { cid: uid(), name: name, blackout: null };
  state.classes.push(c);
  state.classVisible[c.cid] = true;
  pushHistory({
    undo: function () { state.classes = state.classes.filter(function (x) { return x !== c; }); renderClassList(); },
    redo: function () { state.classes.push(c); renderClassList(); }
  });
  renderClassList();
  syncSelectionPanels();
}

function deleteClass(cid) {
  if (state.classes.length <= 1) { toast("At least one class must remain.", "err"); return; }
  var used = classUsageCount(cid);
  if (used > 0) {
    var ok = confirm("This class is used on " + used + " box(es) across the project.\nDeleting it will remove the label from those boxes (boxes left with zero labels will be deleted).\n\nContinue?");
    if (!ok) return;
  }
  var clsIdx = state.classes.findIndex(function (c) { return c.cid === cid; });
  if (clsIdx < 0) return;
  var removedClass = state.classes[clsIdx];
  var beforeClasses = state.classes.slice();

  var perImageRemoved = []; // {im, removedBoxes:[{idx,box}], labelChanges:[{box, hadLabels}]}
  state.images.forEach(function (im) {
    var removedBoxes = [];
    var labelChanges = [];
    im.boxes.forEach(function (b, idx) {
      if (b.labels.indexOf(cid) === -1) return;
      labelChanges.push({ box: b, hadLabels: b.labels.slice() });
    });
    perImageRemoved.push({ im: im, labelChanges: labelChanges });
  });

  state.classes = state.classes.filter(function (c) { return c.cid !== cid; });
  delete state.classVisible[cid];

  perImageRemoved.forEach(function (rec) {
    rec.labelChanges.forEach(function (lc) {
      lc.box.labels = lc.box.labels.filter(function (x) { return x !== cid; });
    });
    rec.im.boxes = rec.im.boxes.filter(function (b) { return b.labels.length > 0; });
  });

  pushHistory({
    undo: function () {
      state.classes = beforeClasses;
      state.classVisible[cid] = true;
      perImageRemoved.forEach(function (rec) {
        rec.labelChanges.forEach(function (lc) {
          if (rec.im.boxes.indexOf(lc.box) === -1) rec.im.boxes.push(lc.box);
          lc.box.labels = lc.hadLabels.slice();
        });
      });
      renderClassList(); afterDataChange();
    },
    redo: function () {
      state.classes = state.classes.filter(function (c) { return c.cid !== cid; });
      delete state.classVisible[cid];
      perImageRemoved.forEach(function (rec) {
        rec.labelChanges.forEach(function (lc) {
          lc.box.labels = lc.box.labels.filter(function (x) { return x !== cid; });
        });
        rec.im.boxes = rec.im.boxes.filter(function (b) { return b.labels.length > 0; });
      });
      renderClassList(); afterDataChange();
    }
  });

  invalidateColorCache();
  renderClassList();
  afterDataChange();
  toast("Deleted class \u201c" + removedClass.name + "\u201d", "ok");
}

/* ----------------------------------------------------------------- *
 *  IMAGE LIST PANEL
 * ----------------------------------------------------------------- */
var collapsedGroups = new Set(); // template groups folded in the image list (view state only)
var UNGROUPED_KEY = "\u0000ungrouped";

function renderImageList() {
  var host = dom.imageList;
  host.innerHTML = "";
  dom.imgCount.textContent = state.images.length;
  var groups = usedTemplateGroups();
  if (!groups.length) {
    state.images.forEach(function (im, i) { host.appendChild(imageListRow(im, i, false)); });
  } else {
    var members = {}, ungrouped = [];
    groups.forEach(function (g) { members[g] = []; });
    state.images.forEach(function (im, i) {
      if (im.group && members[im.group]) members[im.group].push(i); else ungrouped.push(i);
    });
    groups.forEach(function (g) { appendGroup(host, g, members[g]); });
    if (ungrouped.length) appendGroup(host, null, ungrouped);
  }
  syncImageGroupControls();
  updateNoImagesHint();
  syncTcButtons();
}

function appendGroup(host, g, idxs) {
  var key = g === null ? UNGROUPED_KEY : g;
  var folded = collapsedGroups.has(key);
  var hasCurrent = idxs.indexOf(state.currentImageIndex) !== -1;
  var head = el("div", "grp-row" + (hasCurrent ? " has-current" : ""));
  head.appendChild(el("span", "caret", folded ? "\u25B8" : "\u25BE"));
  var nm = el("span", "gname", g === null ? "Ungrouped" : g);
  head.appendChild(nm);
  var nBoxes = idxs.reduce(function (s2, i) { return s2 + (state.images[i].boxes ? state.images[i].boxes.length : 0); }, 0);
  var cnt = el("span", "count", idxs.length + " img");
  cnt.title = idxs.length + " image(s), " + nBoxes + " box(es)";
  head.appendChild(cnt);
  if (g !== null) {
    var ren = el("span", "gact", "\u270E"); ren.title = "Rename template group";
    ren.addEventListener("click", function (e) { e.stopPropagation(); renameTemplateGroup(g); });
    var del = el("span", "gact gdel", "\u2715"); del.title = "Dissolve group (images stay, ungrouped)";
    del.addEventListener("click", function (e) { e.stopPropagation(); dissolveTemplateGroup(g); });
    head.appendChild(ren); head.appendChild(del);
    head.title = "Template group (SfRD component). Click to fold; double-click to rename.";
    head.addEventListener("dblclick", function (e) { e.stopPropagation(); renameTemplateGroup(g); });
  }
  head.addEventListener("click", function () {
    if (collapsedGroups.has(key)) collapsedGroups.delete(key); else collapsedGroups.add(key);
    renderImageList();
  });
  host.appendChild(head);
  if (!folded) idxs.forEach(function (i) { host.appendChild(imageListRow(state.images[i], i, true)); });
}

function imageListRow(im, i, indented) {
    var row = el("div", "img-row" + (i === state.currentImageIndex ? " active" : "") + (indented ? " in-group" : ""));
    if (im.rank != null) {
      var rk = el("span", "rank", "p" + im.rank);
      rk.title = "Template suggestion rank (p0 = most central page of the component)";
      row.appendChild(rk);
    }
    var name = el("span", "name", im.name);
    var count = el("span", "count", String(im.boxes ? im.boxes.length : 0));
    var nLi = im.boxes ? effectiveLineItems(im).length : 0;
    count.title = (im.boxes ? im.boxes.length : 0) + " box(es)" + (nLi ? ", " + nLi + " line item(s)" : "");
    var del = el("span", "imgdel", "\u2715");
    del.title = "Remove image from project";
    del.addEventListener("click", function (e) { e.stopPropagation(); removeImage(i); });
    row.appendChild(name); row.appendChild(count); row.appendChild(del);
    row.title = im.name + (im.group ? "  \u00b7  template group " + im.group : "");
    row.addEventListener("click", function () { switchToImage(i); });
    return row;
}

/* ---- template group editing (all undoable) ---- */
function nextTemplateGroupName() {
  var n = 0, used = usedTemplateGroups();
  while (used.indexOf("component" + n) !== -1) n++;
  return "component" + n;
}
function groupStateSnapshot() {
  return { groups: state.templateGroups.slice(), images: state.images.map(function (im) { return [im, im.group, im.rank]; }) };
}
function restoreGroupState(sn) {
  state.templateGroups = sn.groups.slice();
  sn.images.forEach(function (e) { e[0].group = e[1]; e[0].rank = e[2]; });
}
function commitGroupChange(mutate) {
  var before = groupStateSnapshot();
  if (mutate() === false) return;
  var after = groupStateSnapshot();
  pushHistory({ undo: function () { restoreGroupState(before); }, redo: function () { restoreGroupState(after); } });
  afterDataChange();
}
function setCurrentImageGroup(value) {
  var im = currentImage();
  if (!im) return;
  var target = value;
  if (value === "__new__") {
    target = prompt("Name of the new template group:", nextTemplateGroupName());
    if (target === null) { syncImageGroupControls(); return; }
    target = target.trim();
    if (!target) { syncImageGroupControls(); return; }
  }
  if (target === "") target = null;
  if (target === im.group) return;
  commitGroupChange(function () {
    if (target && state.templateGroups.indexOf(target) === -1) state.templateGroups.push(target);
    im.group = target;
    im.rank = null; // a manual move has no suggestion rank
  });
}
function renameTemplateGroup(g) {
  var nn = prompt("Rename template group \u201c" + g + "\u201d to:", g);
  if (nn === null) return;
  nn = nn.trim();
  if (!nn || nn === g) return;
  if (usedTemplateGroups().indexOf(nn) !== -1 && !confirm("A group named \u201c" + nn + "\u201d already exists. Merge \u201c" + g + "\u201d into it?")) return;
  commitGroupChange(function () {
    state.templateGroups = collectGroupOrder(state.images, state.templateGroups).map(function (x) { return x === g ? nn : x; })
      .filter(function (x, i, arr) { return arr.indexOf(x) === i; });
    state.images.forEach(function (im) { if (im.group === g) im.group = nn; });
  });
  if (collapsedGroups.delete(g)) collapsedGroups.add(nn);
}
function dissolveTemplateGroup(g) {
  commitGroupChange(function () {
    state.templateGroups = state.templateGroups.filter(function (x) { return x !== g; });
    state.images.forEach(function (im) { if (im.group === g) { im.group = null; im.rank = null; } });
  });
}

// Copy the current image's boxes (normalized geometry, labels, line items, flags) onto every other
// image of its template group, replacing what is there -- the pages of a group share one template.
function copyBoxesToTemplateGroup() {
  var src = currentImage();
  if (!src || !src.group) { toast("Put this image in a template group first.", "err"); return; }
  var targets = state.images.filter(function (im) { return im !== src && im.group === src.group; });
  if (!targets.length) { toast("No other images in \u201c" + src.group + "\u201d.", "err"); return; }
  var nonEmpty = targets.filter(function (im) { return im.boxes.length; }).length;
  if (!confirm("Copy this image\u2019s " + src.boxes.length + " box(es) to the " + targets.length + " other image(s) of \u201c" + src.group + "\u201d?" +
      (nonEmpty ? "\n\n" + nonEmpty + " of them already have boxes, which will be REPLACED (undo with Ctrl+Z)." : ""))) return;
  var order = effectiveLineItems(src).map(function (li) { return li.id; });
  var recs = targets.map(function (im) {
    var before = { boxes: im.boxes, lineItems: im.lineItems.slice() };
    var liMap = new Map(), lineItems = [];
    order.forEach(function (id) { var nid = im.nextLiId++; liMap.set(id, nid); lineItems.push(nid); });
    var boxes = src.boxes.map(function (b) {
      return makeBox(im, b.pts.slice(), b.labels.slice(), { li: b.li != null && liMap.has(b.li) ? liMap.get(b.li) : null, empty: b.empty, text: b.text });
    });
    return { im: im, before: before, after: { boxes: boxes, lineItems: lineItems } };
  });
  function apply(which) { recs.forEach(function (r) { r.im.boxes = r[which].boxes; r.im.lineItems = r[which].lineItems.slice(); }); }
  apply("after");
  pushHistory({ undo: function () { apply("before"); }, redo: function () { apply("after"); } });
  afterDataChange();
  toast("Copied " + src.boxes.length + " box(es) to " + targets.length + " image(s) of \u201c" + src.group + "\u201d.", "ok");
}

function syncImageGroupControls() {
  var sel = dom.imgGroupSelect;
  if (!sel) return;
  var im = currentImage();
  sel.innerHTML = "";
  var none = el("option", null, "\u2014 none \u2014"); none.value = ""; sel.appendChild(none);
  usedTemplateGroups().forEach(function (g) { var o = el("option", null, g); o.value = g; sel.appendChild(o); });
  var nw = el("option", null, "+ new group\u2026"); nw.value = "__new__"; sel.appendChild(nw);
  sel.value = im && im.group ? im.group : "";
  sel.disabled = !im;
  var peers = im && im.group ? state.images.filter(function (x) { return x !== im && x.group === im.group; }).length : 0;
  dom.btnCopyToGroup.disabled = !peers;
  dom.btnCopyToGroup.title = peers ? "Copy this image\u2019s boxes to the " + peers + " other image(s) of \u201c" + im.group + "\u201d (replaces theirs)" :
    "Copy this image\u2019s boxes to the other images of its template group";
}

function updateNoImagesHint() {
  dom.noImagesHint.hidden = !(state.loaded && state.images.length === 0);
}

function switchToImage(i) {
  if (i < 0 || i >= state.images.length || i === state.currentImageIndex) return;
  state.currentImageIndex = i;
  state.selection = new Set();
  lastClick = null;
  var im = state.images[i];
  dom.mainImage.src = im.url;
  dom.mainImage.style.width = im.width + "px";
  dom.mainImage.style.height = im.height + "px";
  renderImageList();
  syncSelectionPanels();
  renderBlackoutPanel();
  scheduleBlackoutPreview();
  requestAnimationFrame(fitToWindow);
  scheduleAutosave(false);
}

/* ----------------------------------------------------------------- *
 *  NEW PROJECT / ADD & REMOVE IMAGES
 * ----------------------------------------------------------------- */
function clearViewportForEmptyProject() {
  state.currentImageIndex = -1;
  state.selection = new Set();
  dom.mainImage.removeAttribute("src");
  dom.mainImage.style.width = "";
  dom.mainImage.style.height = "";
  var ctx = dom.overlayCanvas.getContext("2d");
  ctx.clearRect(0, 0, dom.overlayCanvas.width, dom.overlayCanvas.height);
  dom.statusText.textContent = "";
}

function initBlankProject(name) {
  var c = { cid: uid(), name: "object" };
  state.templateGroups = [];
  state.classes = [c];
  state.classVisible = {};
  state.classVisible[c.cid] = true;
  state.images = [];
  state.projectName = name || "annotations";
  clearViewportForEmptyProject();
  state.history = []; state.future = [];
  state.loaded = true;
  state.dirty = false;
  invalidateColorCache();
}
function finishProjectInit() {
  $("#emptyState").hidden = true;
  $("#emptyState").style.display = "none";
  dom.btnSave.disabled = false;
  dom.saveFormat.disabled = false;
  dom.projectNameInput.disabled = false;
  dom.projectNameInput.value = state.projectName;
  dom.restoreBanner.hidden = true;
  syncHistoryButtons();
  renderImageList();
  renderClassList();
  syncSelectionPanels();
  updateNoImagesHint();
}

function newProject() {
  if (state.loaded) {
    var ok = confirm("Start a new project? This discards the currently loaded project from view and its browser backup (make sure you've already saved a zip if you want to keep it).");
    if (!ok) return;
  }
  initBlankProject("annotations");
  finishProjectInit();
  clearAllPersistence().then(function () { scheduleAutosave(true); });
  toast("New project started. Add images to begin.", "ok");
}

// items: File objects, or {file, path} (path keeps folder names, e.g. component3/p0_x.jpg from an
// SfRD template suggestion folder, which puts the image into template group "component3").
async function addImagesFromFiles(fileList) {
  var files = Array.from(fileList || []).map(function (f) {
    return f instanceof Blob ? { file: f, path: f.webkitRelativePath || f.name } : f;
  }).filter(function (it) {
    return it && it.file && !/(^|\/)__MACOSX\//.test(it.path) &&
      (/^image\//.test(it.file.type) || /\.(jpe?g|png|bmp|webp|gif)$/i.test(it.file.name || it.path));
  });
  if (!files.length) { toast("No image files found in the selection.", "err"); return; }
  var groupsBefore = state.templateGroups ? state.templateGroups.slice() : [];

  if (!state.loaded) initBlankProject("annotations");

  var wasEmpty = state.images.length === 0;
  showLoading("Adding images\u2026", "0 / " + files.length);

  var added = [];
  var CONC = 4;
  var idx = 0;
  async function worker() {
    while (idx < files.length) {
      var myIdx = idx++;
      var item = files[myIdx], file = item.file;
      var tinfo = templateInfoFromPath(item.path);
      try {
        var typedBlob = file.type ? file : file.slice(0, file.size, guessMime(file.name));
        var url = URL.createObjectURL(typedBlob);
        var dims = await new Promise(function (resolve) {
          var settled = false;
          var timer = setTimeout(function () { if (settled) return; settled = true; resolve({ w: 1000, h: 1000, failed: true }); }, 20000);
          var img = new Image();
          img.onload = function () { if (settled) return; settled = true; clearTimeout(timer); resolve({ w: img.naturalWidth || 1000, h: img.naturalHeight || 1000 }); };
          img.onerror = function () { if (settled) return; settled = true; clearTimeout(timer); resolve({ w: 1000, h: 1000, failed: true }); };
          img.src = url;
        });
        var name = file.name;
        var base = name.replace(/\.[^.]+$/, "");
        var existingNames = {};
        state.images.forEach(function (im) { existingNames[im.name] = true; });
        added.forEach(function (im) { existingNames[im.name] = true; });
        var finalName = name, n2 = 1;
        while (existingNames[finalName]) { finalName = base + "_" + (n2++) + (name.match(/\.[^.]+$/) || [""])[0]; }
        added.push({
          name: finalName, path: finalName,
          width: dims.w, height: dims.h,
          blob: typedBlob, url: url,
          boxes: [], nextBoxId: 1, lineItems: [], nextLiId: 1,
          group: tinfo.group, rank: tinfo.rank, _order: myIdx
        });
      } catch (err) {
        console.error("[sfrd-obb-annotator] failed to add image", file.name, err);
      }
      updateLoading("Adding images\u2026", (myIdx + 1) + " / " + files.length);
    }
  }
  var workers = [];
  for (var w = 0; w < CONC; w++) workers.push(worker());
  await Promise.all(workers);

  // keep selection order, then by group/rank, so suggestion folders come in in a sensible order
  added.sort(function (a, b) { return a._order - b._order; });
  added = sortImagesByGroup(added, collectGroupOrder(added, []));
  added.forEach(function (im) { delete im._order; state.images.push(im); });
  var groupsAfter = collectGroupOrder(state.images, groupsBefore);
  state.templateGroups = groupsAfter.slice();
  var addedNames = added.map(function (im) { return im.name; });
  pushHistory({
    undo: function () {
      state.images = state.images.filter(function (im) { return addedNames.indexOf(im.name) === -1; });
      state.templateGroups = groupsBefore.slice();
      if (state.currentImageIndex >= state.images.length) state.currentImageIndex = state.images.length - 1;
    },
    redo: function () {
      added.forEach(function (im) { state.images.push(im); });
      state.templateGroups = groupsAfter.slice();
    }
  });

  hideLoading();
  finishProjectInit();
  if (wasEmpty && state.images.length) switchToImage(0);
  scheduleAutosave(true);
  var nG = added.filter(function (im) { return im.group; }).length;
  toast("Added " + added.length + " image(s)" + (nG ? " (" + nG + " into template groups)" : "") + ".", "ok");
}

// Image entries of a zip (e.g. a zipped suggested_templates folder) added to the current project.
async function addImagesFromZipFile(file) {
  showLoading("Reading zip\u2026", file.name);
  try {
    var zip = await JSZip.loadAsync(file);
    var items = await zipImageItems(zip);
    hideLoading();
    await addImagesFromFiles(items);
  } catch (err) { hideLoading(); console.error(err); toast("Failed to read zip: " + err.message, "err"); }
}
async function zipImageItems(zip) {
  var items = [];
  var paths = Object.keys(zip.files).filter(function (p) {
    return !zip.files[p].dir && !/(^|\/)__MACOSX\//.test(p) && /\.(jpe?g|png|bmp|webp|gif)$/i.test(p);
  });
  for (var i = 0; i < paths.length; i++) {
    var blob = await zip.files[paths[i]].async("blob");
    var nm = pickBaseName(paths[i]);
    items.push({ file: new File([blob], nm, { type: guessMime(nm) }), path: paths[i] });
  }
  return items;
}

// Recursively collect files from a drag & drop (folders included), keeping their relative paths.
async function filesFromDataTransfer(dt) {
  var entries = [];
  Array.from(dt.items || []).forEach(function (it) {
    var en = it.webkitGetAsEntry ? it.webkitGetAsEntry() : null;
    if (en) entries.push(en);
  });
  if (!entries.length) return { items: Array.from(dt.files || []).map(function (f) { return { file: f, path: f.name }; }), hadDir: false };
  var out = [], hadDir = false;
  async function walk(entry, prefix) {
    if (entry.isFile) {
      var f = await new Promise(function (res, rej) { entry.file(res, rej); });
      out.push({ file: f, path: prefix + f.name });
    } else if (entry.isDirectory) {
      hadDir = true;
      var reader = entry.createReader();
      for (;;) {
        var batch = await new Promise(function (res, rej) { reader.readEntries(res, rej); });
        if (!batch.length) break;
        for (var i = 0; i < batch.length; i++) await walk(batch[i], prefix + entry.name + "/");
      }
    }
  }
  for (var k = 0; k < entries.length; k++) await walk(entries[k], "");
  return { items: out, hadDir: hadDir };
}
function looksLikeProject(items) {
  return items.some(function (it) { return /(^|\/)(annotations\.json|classes\.txt|dataset\.jsonl(\.gz)?)$/.test(it.path); });
}

function removeImage(i) {
  if (i < 0 || i >= state.images.length) return;
  var im = state.images[i];
  if (im.boxes && im.boxes.length) {
    var ok = confirm("\u201c" + im.name + "\u201d has " + im.boxes.length + " annotated box(es). Remove it from the project anyway?");
    if (!ok) return;
  }
  state.images.splice(i, 1);
  pushHistory({
    undo: function () { state.images.splice(i, 0, im); },
    redo: function () { var idx2 = state.images.indexOf(im); if (idx2 !== -1) state.images.splice(idx2, 1); }
  });

  if (state.currentImageIndex === i) {
    if (state.images.length) {
      var next = Math.min(i, state.images.length - 1);
      state.currentImageIndex = -1; // force switchToImage to act (it no-ops on equal index)
      switchToImage(next);
    } else {
      clearViewportForEmptyProject();
    }
  } else if (state.currentImageIndex > i) {
    state.currentImageIndex -= 1;
  }
  renderImageList();
  syncSelectionPanels();
  requestRedraw();
  scheduleAutosave(true);
}

/* ----------------------------------------------------------------- *
 *  SELECTION / RIGHT PANEL
 * ----------------------------------------------------------------- */
function syncSelectionPanels() {
  var im = currentImage();
  var selIds = Array.from(state.selection);
  dom.selCount.textContent = selIds.length;
  dom.btnDelete.disabled = selIds.length === 0;
  dom.btnDuplicate.disabled = selIds.length === 0;

  var selHost = dom.selDetails;
  selHost.innerHTML = "";
  if (!im || selIds.length === 0) {
    selHost.appendChild(el("div", "sel-empty", "Nothing selected. Click a box, shift-click to multi-select, or drag on empty space to rubber-band select."));
  } else if (selIds.length === 1) {
    var box = null;
    im.boxes.forEach(function (b) { if (b.id === selIds[0]) box = b; });
    if (box) {
      var info = el("div", null);
      var liIdx = box.li != null ? lineItemIndexMap(im).get(box.li) : undefined;
      if (box.labels.length) {
        var pathEl = el("div", "sfrd-path", "SfRD label: " + sfrdLabelPath(box));
        var bo1 = boxOption(box);
        if (bo1) pathEl.textContent += "  (" + bo1.mode + " option of \u201c" + bo1.group + "\u201d)";
        pathEl.title = "SfRD joins a box's labels with -> in class-list order; this is its output column name";
        info.appendChild(pathEl);
      }
      info.appendChild(el("div", null, "Box #" + box.id + "  \u00b7  " + (box.labels.length ? box.labels.length + " label(s)" : "unlabeled") +
        (liIdx !== undefined ? "  \u00b7  line item #" + liIdx : "") + (box.empty ? "  \u00b7  empty" : "")));
      var grid = el("div", "coord-grid");
      ["1", "2", "3", "4"].forEach(function (lbl, idx) {
        grid.appendChild(el("label", null, "P" + lbl));
        var xi = el("input"); xi.type = "number"; xi.step = "any";
        var yi = el("input"); yi.type = "number"; yi.step = "any";
        xi.value = fmt(box.pts[idx * 2]);
        yi.value = fmt(box.pts[idx * 2 + 1]);
        function commit() {
          var before = box.pts.slice();
          var nx = parseFloat(xi.value), ny = parseFloat(yi.value);
          if (!isFinite(nx) || !isFinite(ny)) return;
          box.pts[idx * 2] = nx; box.pts[idx * 2 + 1] = ny;
          recomputeBBox(box);
          var after = box.pts.slice();
          pushHistory({
            undo: function () { box.pts.set(before); recomputeBBox(box); },
            redo: function () { box.pts.set(after); recomputeBBox(box); }
          });
          afterDataChange();
        }
        xi.addEventListener("change", commit);
        yi.addEventListener("change", commit);
        grid.appendChild(xi); grid.appendChild(yi);
      });
      info.appendChild(grid);
      selHost.appendChild(info);
    }
  } else {
    selHost.appendChild(el("div", "sel-empty", selIds.length + " boxes selected. Labels, line item and the empty flag below apply to all of them."));
  }
  if (im && selIds.length) renderFieldProps(selHost, im, selectedBoxes(im));

  renderLabelChecklist();
  renderLineItemList();
  renderBlackoutPanel();
}

function renderLabelChecklist() {
  var host = dom.labelChecklist;
  host.innerHTML = "";
  var hasSelection = state.selection.size > 0;
  state.classes.forEach(function (c) {
    var row = el("div", "label-check-row");
    var swatch = el("span", "swatch");
    swatch.style.background = classColorCache(c.cid);
    var name = el("span", "name", c.name);
    var st = hasSelection ? labelStateForSelection(c.cid) : "none";
    var box = el("span", "tristate" + (st === "all" ? " all" : st === "some" ? " some" : ""));
    row.appendChild(swatch); row.appendChild(name); row.appendChild(box);
    if (hasSelection) {
      row.addEventListener("click", function () { toggleLabelOnSelection(c.cid); });
    } else {
      row.style.opacity = "0.45";
      row.style.cursor = "default";
    }
    host.appendChild(row);
  });
}

/* ----------------------------------------------------------------- *
 *  TABLE CELL DETECTION (onnxruntime-web, see table-cells.js)
 *
 *  Detected cells are added as ordinary axis-aligned boxes (same
 *  geometry the "New Box" tool produces), assigned to one class, and
 *  recorded as a single undoable history entry for the whole run.
 * ----------------------------------------------------------------- */
var TC_NEW = "__new__";
var tcBusy = false, tcCancelled = false;
var tcModelInfo = { wired: null, wireless: null, layout: null };
var tcUrls = {};

function fmtMB(n) { return n < 1048576 ? Math.max(1, Math.round(n / 1024)) + " KB" : (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + " MB"; }

function beginBusy(text, sub) {
  tcBusy = true; tcCancelled = false;
  showLoading(text, sub);
  if (dom.btnCancelBusy) dom.btnCancelBusy.hidden = false;
  syncTcButtons();
}
function endBusy() {
  tcBusy = false;
  if (dom.btnCancelBusy) dom.btnCancelBusy.hidden = true;
  hideLoading();
  syncTcButtons();
}

function syncTcButtons() {
  if (!dom.btnDetectCells) return;
  var ok = !!window.TableCells && state.loaded && state.images.length > 0 && !tcBusy;
  dom.btnDetectCells.disabled = !ok;
  dom.btnDetectAll.disabled = !ok;
}

function refreshTcClassSelect() {
  var sel = dom.tcClass;
  if (!sel) return;
  var prev = sel.value;
  sel.innerHTML = "";
  var preferred = null;
  state.classes.forEach(function (c) {
    var o = el("option", null, c.name);
    o.value = String(c.cid);
    sel.appendChild(o);
    if (preferred === null && /cell|blank/i.test(c.name)) preferred = String(c.cid);
  });
  var nw = el("option", null, "+ new class \u201ctable_cell\u201d");
  nw.value = TC_NEW;
  sel.appendChild(nw);
  var has = function (v) { return Array.prototype.some.call(sel.options, function (o) { return o.value === v; }); };
  // keep an explicit choice of a real class; otherwise snap to a matching existing class (so a
  // "+ new class" selection can never create a duplicate once table_cell exists, e.g. after redo)
  var keepPrev = prev && prev !== TC_NEW && has(prev);
  sel.value = keepPrev ? prev : (preferred !== null ? preferred : TC_NEW);
}

function tcUrlFor(kind) {
  return tcUrls[kind] || window.TableCells.DEFAULT_MODELS[kind].url;
}

function updateTcBadge() {
  if (!dom.tcBadge) return;
  var kind = dom.tcType.value;
  var have = !!tcModelInfo[kind];
  dom.tcBadge.textContent = have ? "model ready" : "no model";
  dom.tcBadge.style.color = have ? "var(--good)" : "";
  dom.tcBadge.title = have ? ("Stored in this browser: " + tcModelInfo[kind].name) : "Will be downloaded on first use (or load a .onnx file under Model files)";
}

async function refreshTcModels() {
  if (!window.TableCells) return;
  tcModelInfo = await window.TableCells.listModels();
  renderTcModels();
  updateTcBadge();
}

function renderTcModels() {
  var host = dom.tcModels;
  if (!host) return;
  host.innerHTML = "";
  ["wired", "wireless", "layout"].forEach(function (kind) {
    var def = window.TableCells.DEFAULT_MODELS[kind];
    var info = tcModelInfo[kind];
    var box = el("div", "tc-model");

    var head = el("div", "tc-mhead");
    head.appendChild(el("span", "tc-mname", def.label));
    var st = el("span", "tc-mstate" + (info ? " ok" : ""), info ? "\u2713 " + fmtMB(info.size) : "not loaded");
    if (info) st.title = info.name;
    head.appendChild(st);
    box.appendChild(head);

    var url = el("input"); url.type = "text"; url.value = tcUrlFor(kind); url.spellcheck = false;
    url.title = "Download URL for the .onnx file";
    url.addEventListener("input", function () { tcUrls[kind] = url.value.trim(); });
    box.appendChild(url);

    var btns = el("div", "tc-mbtns");
    var dl = el("button", "btn small2", info ? "Re-download" : "Download");
    dl.addEventListener("click", function () { tcDownloadModel(kind); });
    var file = el("input"); file.type = "file"; file.accept = ".onnx"; file.hidden = true;
    file.addEventListener("change", function () {
      if (file.files && file.files[0]) tcLoadModelFile(kind, file.files[0]);
      file.value = "";
    });
    var ld = el("button", "btn small2", "Load file\u2026");
    ld.addEventListener("click", function () { file.click(); });
    btns.appendChild(dl); btns.appendChild(ld); btns.appendChild(file);
    if (info) {
      var rm = el("button", "btn small2 danger", "Remove");
      rm.addEventListener("click", async function () { await window.TableCells.removeModel(kind); await refreshTcModels(); });
      btns.appendChild(rm);
    }
    box.appendChild(btns);
    host.appendChild(box);
  });
}

async function tcDownloadModel(kind) {
  if (tcBusy) return;
  var def = window.TableCells.DEFAULT_MODELS[kind];
  beginBusy("Downloading model\u2026", def.label);
  try {
    await window.TableCells.downloadModel(kind, tcUrlFor(kind), function (got, total) {
      updateLoading(undefined, def.label + " \u2014 " + fmtMB(got) + (total ? " / " + fmtMB(total) : ""));
    }, function () { return tcCancelled; });
    toast("Model stored in this browser: " + def.label, "ok");
  } catch (err) {
    if (/Cancelled/.test(err.message)) toast("Download cancelled.");
    else { console.error(err); toast(err.message, "err"); }
  } finally {
    endBusy();
    await refreshTcModels();
  }
}

async function tcLoadModelFile(kind, file) {
  if (tcBusy) return;
  beginBusy("Reading model\u2026", file.name);
  try {
    await window.TableCells.storeModelFile(kind, file);
    toast("Loaded " + file.name, "ok");
  } catch (err) {
    console.error(err); toast("Could not store model: " + err.message, "err");
  } finally {
    endBusy();
    await refreshTcModels();
  }
}

// Adds detected cells to one image. Returns an undo record.
function applyCellDetection(im, cells, imgW, imgH, cid, replace) {
  var rec = { im: im, added: [], removed: [] };
  if (replace) {
    var keep = [];
    im.boxes.forEach(function (b, idx) {
      if (b.labels.length === 1 && b.labels[0] === cid) rec.removed.push({ box: b, idx: idx });
      else keep.push(b);
    });
    im.boxes = keep;
  }
  cells.forEach(function (c) {
    var x1 = c.bbox[0] / imgW, y1 = c.bbox[1] / imgH, x2 = c.bbox[2] / imgW, y2 = c.bbox[3] / imgH;
    var box = makeBox(im, [x1, y1, x2, y1, x2, y2, x1, y2], [cid]);
    im.boxes.push(box);
    rec.added.push(box);
  });
  return rec;
}

async function runCellDetection(all) {
  if (tcBusy) return;
  if (!window.TableCells) { toast("Table-cell module failed to load.", "err"); return; }
  if (!state.loaded || !state.images.length) { toast("Add an image first.", "err"); return; }

  var kind = dom.tcType.value;
  var useLayout = dom.tcUseLayout.checked;
  var cellThr = parseFloat(dom.tcCellThr.value); if (!isFinite(cellThr)) cellThr = 0.3;
  var layoutThr = parseFloat(dom.tcLayoutThr.value); if (!isFinite(layoutThr)) layoutThr = 0.3;
  cellThr = clamp(cellThr, 0, 1); layoutThr = clamp(layoutThr, 0, 1);
  var replace = dom.tcReplace.checked;
  var targets = all ? state.images.slice() : [currentImage()];

  var records = [], createdClass = null, cid = null, totalCells = 0, doneImages = 0;
  var cancelledRun = false, failure = null;

  beginBusy("Detecting table cells\u2026", "");
  try {
    // make sure the needed models are stored (download on first use)
    await refreshTcModels();
    var needed = [kind].concat(useLayout ? ["layout"] : []);
    for (var n = 0; n < needed.length; n++) {
      var k = needed[n];
      if (tcModelInfo[k]) continue;
      var def = window.TableCells.DEFAULT_MODELS[k];
      updateLoading("Downloading model\u2026", def.label);
      await window.TableCells.downloadModel(k, tcUrlFor(k), function (got, total) {
        updateLoading(undefined, def.label + " \u2014 " + fmtMB(got) + (total ? " / " + fmtMB(total) : ""));
      }, function () { return tcCancelled; });
      await refreshTcModels();
    }
    updateLoading("Detecting table cells\u2026", "");

    for (var i = 0; i < targets.length; i++) {
      if (tcCancelled) throw new Error("Cancelled");
      var im = targets[i];
      var where = targets.length > 1 ? "image " + (i + 1) + " / " + targets.length + " (" + im.name + ")  \u00b7  " : "";
      updateLoading("Detecting table cells\u2026", where);
      var src = await window.TableCells.imageSourceFromUrl(im.url);
      var cells = await window.TableCells.detectTableCells(src, {
        wired: kind === "wired",
        cellThreshold: cellThr,
        layoutThreshold: layoutThr,
        useLayout: useLayout,
        onProgress: function (t) { updateLoading(undefined, where + t); },
        isCancelled: function () { return tcCancelled; }
      });
      if (!cells.length && !replace) { doneImages++; continue; }

      if (cid === null) { // resolve / create the target class lazily, on the first real result
        if (dom.tcClass.value === TC_NEW) {
          createdClass = { cid: uid(), name: "table_cell" };
          state.classes.push(createdClass);
          state.classVisible[createdClass.cid] = true;
          invalidateColorCache();
          renderClassList();
          dom.tcClass.value = String(createdClass.cid);
          cid = createdClass.cid;
        } else {
          cid = parseInt(dom.tcClass.value, 10);
        }
      }
      records.push(applyCellDetection(im, cells, src.width, src.height, cid, replace));
      totalCells += cells.length;
      doneImages++;
      await new Promise(function (r) { setTimeout(r, 0); });
    }
  } catch (err) {
    if (/Cancelled/.test(err.message)) cancelledRun = true;
    else { failure = err; console.error(err); }
  } finally {
    endBusy();
  }

  if (records.length) {
    pushHistory({
      undo: function () {
        records.forEach(function (r) {
          var addedSet = new Set(r.added);
          r.im.boxes = r.im.boxes.filter(function (b) { return !addedSet.has(b); });
          r.removed.slice().sort(function (a, b) { return a.idx - b.idx; }).forEach(function (x) {
            r.im.boxes.splice(Math.min(x.idx, r.im.boxes.length), 0, x.box);
          });
        });
        if (createdClass) {
          state.classes = state.classes.filter(function (c) { return c !== createdClass; });
          delete state.classVisible[createdClass.cid];
          invalidateColorCache();
        }
        state.selection = new Set();
      },
      redo: function () {
        if (createdClass) {
          if (state.classes.indexOf(createdClass) === -1) state.classes.push(createdClass);
          state.classVisible[createdClass.cid] = true;
          invalidateColorCache();
        }
        records.forEach(function (r) {
          var removedSet = new Set(r.removed.map(function (x) { return x.box; }));
          r.im.boxes = r.im.boxes.filter(function (b) { return !removedSet.has(b); });
          r.added.forEach(function (b) { r.im.boxes.push(b); });
        });
        state.selection = new Set();
      }
    });
    afterDataChange();
    refreshTcClassSelect();
  }

  if (failure) toast("Detection failed: " + failure.message, "err");
  else if (cancelledRun) toast(records.length ? "Cancelled \u2014 kept results for " + records.length + " image(s) (Ctrl+Z to undo)." : "Cancelled.");
  else if (totalCells === 0) toast("No cells found. Try a lower threshold, or switch wired/wireless.", "err");
  else toast("Added " + totalCells + " cell box(es) on " + records.length + " image(s). Ctrl+Z undoes the whole run.", "ok");
}

function initTableCellUI() {
  if (!window.TableCells) {
    if (dom.tcBlock) dom.tcBlock.hidden = true;
    return;
  }
  dom.tcType.addEventListener("change", updateTcBadge);
  $("#tcHead").addEventListener("click", function () {
    var f = $("#tcForm"); f.hidden = !f.hidden;
    $("#tcCaret").textContent = f.hidden ? "\u25B8" : "\u25BE";
  });
  dom.tcUseLayout.addEventListener("change", function () { dom.tcLayoutThrRow.hidden = !dom.tcUseLayout.checked; });
  dom.btnDetectCells.addEventListener("click", function () { runCellDetection(false); });
  dom.btnDetectAll.addEventListener("click", function () { runCellDetection(true); });
  dom.btnCancelBusy.addEventListener("click", function () { tcCancelled = true; dom.btnCancelBusy.hidden = true; updateLoading(undefined, "Cancelling\u2026"); });
  refreshTcClassSelect();
  syncTcButtons();
  refreshTcModels();
}

/* ----------------------------------------------------------------- *
 *  PROJECT LOAD HOOK / TOP LEVEL WIRING
 * ----------------------------------------------------------------- */
function onProjectLoaded() {
  invalidateColorCache();
  finishProjectInit();
  switchToImage(0);
  clearAllPersistence().then(function () { scheduleAutosave(true); });
}

function wireEvents() {
  dom.btnLoad.addEventListener("click", function () { dom.fileInput.click(); });
  var btnLoad2 = $("#btnLoad2");
  if (btnLoad2) btnLoad2.addEventListener("click", function () { dom.fileInput.click(); });
  dom.fileInput.addEventListener("change", function (e) {
    if (e.target.files && e.target.files[0]) loadZipFile(e.target.files[0]);
    e.target.value = "";
  });
  dom.btnSave.addEventListener("click", saveZip);
  dom.saveFormat.addEventListener("change", function () {
    setSaveFormat(dom.saveFormat.value);
    dom.saveFormat.blur();
    scheduleAutosave(false);
  });
  dom.btnLineItems.addEventListener("click", function () { setShowLineItems(!state.showLineItems); });
  dom.btnLiGroup.addEventListener("click", groupSelectionAsLineItem);
  dom.btnLiSort.addEventListener("click", sortLineItems);

  dom.btnNewProject.addEventListener("click", newProject);
  var btnNewProject2 = $("#btnNewProject2");
  if (btnNewProject2) btnNewProject2.addEventListener("click", newProject);

  dom.btnAddImages.addEventListener("click", function () { dom.imageFilesInput.click(); });
  dom.imageFilesInput.addEventListener("change", function (e) {
    var fl = Array.from(e.target.files || []);
    e.target.value = "";
    var zips = fl.filter(function (f) { return /\.zip$/i.test(f.name); });
    var imgs = fl.filter(function (f) { return !/\.zip$/i.test(f.name); });
    (async function () {
      if (imgs.length) await addImagesFromFiles(imgs);
      for (var z = 0; z < zips.length; z++) await addImagesFromZipFile(zips[z]);
    })();
  });
  dom.btnAddFolder.addEventListener("click", function () { dom.addFolderInput.click(); });
  dom.addFolderInput.addEventListener("change", function (e) {
    var fl = Array.from(e.target.files || []);
    e.target.value = "";
    if (fl.length) addImagesFromFiles(fl.map(function (f) { return { file: f, path: f.webkitRelativePath || f.name }; }));
  });
  dom.btnOpenFolder.addEventListener("click", function () { dom.folderInput.click(); });
  var bof2 = $("#btnOpenFolder2");
  if (bof2) bof2.addEventListener("click", function () { dom.folderInput.click(); });
  dom.folderInput.addEventListener("change", function (e) {
    var fl = Array.from(e.target.files || []);
    e.target.value = "";
    if (!fl.length) return;
    var items = fl.map(function (f) { return { file: f, path: f.webkitRelativePath || f.name }; });
    loadFolderFiles(items, (items[0].path.split("/")[0]) || "folder");
  });
  dom.imgGroupSelect.addEventListener("change", function () { var v = dom.imgGroupSelect.value; dom.imgGroupSelect.blur(); setCurrentImageGroup(v); });
  dom.btnCopyToGroup.addEventListener("click", copyBoxesToTemplateGroup);
  dom.btnBoUnderline.addEventListener("click", function () { createChoiceGroup("underline"); });
  dom.btnBoCrossout.addEventListener("click", function () { createChoiceGroup("crossout"); });
  dom.boPreview.addEventListener("change", function () { setBlackoutPreview(dom.boPreview.checked); dom.boPreview.blur(); });

  dom.projectNameInput.addEventListener("change", function () {
    state.projectName = dom.projectNameInput.value.trim() || "annotations";
    dom.projectNameInput.value = state.projectName;
    state.dirty = true;
    scheduleAutosave(false);
  });

  dom.btnClearAutosave.addEventListener("click", function () {
    if (!confirm("Clear the autosaved browser backup? This does not affect any zip files you've already saved.")) return;
    clearAllPersistence();
  });
  dom.btnRestoreAutosave.addEventListener("click", restoreAutosavedProject);
  dom.btnDiscardAutosave.addEventListener("click", discardAutosavedProject);

  dom.toolSelect.addEventListener("click", function () { setTool("select"); });
  dom.toolDraw.addEventListener("click", function () { setTool("draw"); });

  dom.btnUndo.addEventListener("click", undo);
  dom.btnRedo.addEventListener("click", redo);
  dom.btnDuplicate.addEventListener("click", duplicateSelection);
  dom.btnDelete.addEventListener("click", deleteSelection);

  dom.btnZoomIn.addEventListener("click", function () { zoomBy(1.25); });
  dom.btnZoomOut.addEventListener("click", function () { zoomBy(1 / 1.25); });
  dom.btnZoomFit.addEventListener("click", fitToWindow);
  dom.btnOverlap.addEventListener("click", function () { setOverlapShading(!state.shadeOverlaps); });
  dom.btnHelp.addEventListener("click", function () { setHelpOpen(true); });
  dom.btnCloseHelp.addEventListener("click", function () { setHelpOpen(false); });
  dom.helpModal.addEventListener("mousedown", function (e) { if (e.target === dom.helpModal) setHelpOpen(false); });
  dom.btnLabelColors.addEventListener("click", function () { setColorByLabels(!state.colorByLabels); });

  dom.btnAddClass.addEventListener("click", addClass);

  dom.viewport.addEventListener("pointerdown", onPointerDown);
  dom.viewport.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  dom.viewport.addEventListener("wheel", onWheel, { passive: false });
  dom.viewport.addEventListener("dblclick", onDoubleClick);
  dom.viewport.addEventListener("contextmenu", function (e) { e.preventDefault(); });

  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  window.addEventListener("resize", function () { sizeCanvasToViewport(); requestRedraw(); });

  // drag & drop: a .zip loads a project, image files add to the current (or a new) project
  var dropOverlay = $("#dropOverlay");
  var dragCounter = 0;
  window.addEventListener("dragenter", function (e) {
    if (!Array.from(e.dataTransfer.types || []).includes("Files")) return;
    dragCounter++; dropOverlay.hidden = false; e.preventDefault();
  });
  window.addEventListener("dragover", function (e) { e.preventDefault(); });
  window.addEventListener("dragleave", function (e) {
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) dropOverlay.hidden = true;
  });
  // Drop: a .zip opens a project; a folder opens a project if it holds annotations (annotations.json,
  // classes.txt, dataset.jsonl), otherwise its images are added (template groups taken from
  // component<i> folders) -- or opened as a new project when nothing is loaded yet.
  window.addEventListener("drop", function (e) {
    e.preventDefault();
    dragCounter = 0; dropOverlay.hidden = true;
    if (!e.dataTransfer) return;
    filesFromDataTransfer(e.dataTransfer).then(function (res) {
      var items = res.items;
      if (!items.length) return;
      var zipItem = items.find(function (it) { return /\.zip$/i.test(it.path); });
      if (zipItem && !res.hadDir) { loadZipFile(zipItem.file); return; }
      if (res.hadDir && (looksLikeProject(items) || !state.loaded)) {
        loadFolderFiles(items, items[0].path.split("/")[0] || "folder");
        return;
      }
      var imgs = items.filter(function (it) { return /\.(jpe?g|png|bmp|webp|gif)$/i.test(it.path); });
      if (imgs.length) { addImagesFromFiles(imgs); return; }
      toast("Drop a project (.zip or folder), or image files / folders to add them.", "err");
    }).catch(function (err) { console.error(err); toast("Could not read the dropped files: " + err.message, "err"); });
  });

  window.addEventListener("beforeunload", function (e) {
    if (state.dirty) { e.preventDefault(); e.returnValue = ""; }
  });
}

function initHelp() {
  var K = function (t) { return "<kbd>" + t + "</kbd>"; };
  var rows = function (list) {
    return list.map(function (r) {
      return '<div class="help-row"><div class="keys">' + r[0] + '</div><div class="desc">' + r[1] + "</div></div>";
    }).join("");
  };
  dom.helpText.innerHTML =
    "<h4>Tools</h4>" + rows([
      [K("V") + " / " + K("B"), "Select tool / draw a new box"],
      [K("F"), "Fit image to window"],
      [K("O"), "Toggle overlap shading"],
      [K("L"), "Toggle label colors (stripes for multi-label boxes)"],
      [K("I"), "Toggle line item outlines / numbers"],
      [K("?") + " / " + K("F1"), "Show / hide this help"]
    ]) +
    "<h4>Selecting</h4>" + rows([
      ["Click", "Select a box; click the same spot again to cycle through stacked boxes"],
      [K("Shift") + "/" + K("Ctrl") + " + click", "Toggle a box in the selection (never moves anything)"],
      ["Drag empty area", "Rubber-band select"],
      [K("Shift") + "/" + K("Ctrl") + " + drag", "Rubber-band add to selection, even over boxes"],
      [K("Ctrl") + "+" + K("A"), "Select all visible boxes"],
      [K("Esc"), "Clear selection"],
      ["Click a class's count", "Select that class's boxes on this image (" + K("Shift") + " adds)"]
    ]) +
    "<h4>Template groups (SfRD template suggestions)</h4>" + rows([
      ["Open Folder / + Folder", "Load SfRD\u2019s suggested_templates folder (or a zip of it): each component&lt;i&gt; folder becomes a template group, p&lt;n&gt;_ is the rank"],
      ["Template (left panel)", "Move the current image to another group, or + new group"],
      ["Copy boxes &rarr; group", "Copy this image\u2019s boxes to the other images of its group (replaces theirs; undoable)"],
      ["Group header", "Click folds; \u270E or double-click renames; \u2715 dissolves the group"]
    ]) +
    "<h4>Blackout choices (SfRD underline / crossout)</h4>" + rows([
      ["+ Underline / + Crossout", "Select a question\u2019s option boxes, then create a choice group: you name the group and its option classes, which are flagged as options and assigned in reading order"],
      ["Blackout panel", "\u21C4 switches a group between underline and crossout, \u270E renames it, \u2715 turns an option back into a regular class"],
      [K("K"), "Preview SfRD\u2019s black-pixel ratio in every option box of this image; \u2713 marks the option SfRD would pick on this page"],
      ["Selection panel", "Shows the SfRD label (labels joined by -&gt;) of a box, i.e. its output column"]
    ]) +
    "<h4>Line items &amp; field flags</h4>" + rows([
      [K("G"), "Group the selected boxes into a new line item (numbered in reading order)"],
      [K("Shift") + "+" + K("G"), "Remove the selected boxes from their line item"],
      ["Double-click box", "Select its whole line item (" + K("Shift") + " adds)"],
      ["Line items panel", "Click selects a line item; " + K("Ctrl") + "+click toggles, " + K("Shift") + "+click selects a range; \u25B2\u25BC renumber; \u2715 ungroups; Sort renumbers top-to-bottom"],
      ["Selection panel", "Line item dropdown moves the whole selection into a line item; Text sets the field value"],
      [K("E"), "Toggle \u201cempty field\u201d on the selection (dashed outline, \u2205)"],
      [K("Ctrl") + "+" + K("D"), "Duplicating line-item boxes puts the copies in a new line item right after the original"]
    ]) +
    "<h4>Editing</h4>" + rows([
      ["Drag box body", "Move (whole selection moves together)"],
      ["Drag corner", "Resize, keeping the box rectangular"],
      [K("Alt") + " + drag corner", "Move a single vertex freely"],
      ["Drag edge bar", "Move one edge along its normal"],
      ["Green handle", "Rotate around the centroid"],
      ["Arrow keys", "Nudge 1px (" + K("Shift") + " = 10px)"],
      [K("Ctrl") + "+" + K("D"), "Duplicate selection"],
      [K("Del"), "Delete selection"],
      [K("Ctrl") + "+" + K("Z") + " / " + K("Ctrl") + "+" + K("Shift") + "+" + K("Z"), "Undo / redo"]
    ]) +
    "<h4>View &amp; file</h4>" + rows([
      ["Scroll", "Zoom around the cursor (" + K("+") + " / " + K("-") + " also work)"],
      [K("Space") + " + drag, middle/right drag", "Pan"],
      [K("Ctrl") + "+" + K("S"), "Save zip in the format chosen next to Save (SfRD JSON or SfRD-OBB)"],
      ["Open Zip / Folder", "Opens SfRD JSON, SfRD-OBB (YOLO-OBB) or VRDU projects, or plain images; drag &amp; drop works too"]
    ]);
}

function setHelpOpen(open) {
  dom.helpModal.hidden = !open;
  if (open) dom.btnCloseHelp.focus();
  else if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
}
function isHelpOpen() { return dom.helpModal && !dom.helpModal.hidden; }

document.addEventListener("DOMContentLoaded", function () {
  dom = {
    fileInput: $("#fileInput"),
    btnLoad: $("#btnLoad"), btnSave: $("#btnSave"), btnNewProject: $("#btnNewProject"), saveFormat: $("#saveFormat"),
    btnLineItems: $("#btnLineItems"), liList: $("#liList"), liCount: $("#liCount"),
    btnLiGroup: $("#btnLiGroup"), btnLiSort: $("#btnLiSort"),
    btnAddImages: $("#btnAddImages"), imageFilesInput: $("#imageFilesInput"),
    btnAddFolder: $("#btnAddFolder"), addFolderInput: $("#addFolderInput"),
    btnOpenFolder: $("#btnOpenFolder"), folderInput: $("#folderInput"),
    imgGroupSelect: $("#imgGroupSelect"), btnCopyToGroup: $("#btnCopyToGroup"),
    boList: $("#boList"), boCount: $("#boCount"), boPreview: $("#boPreview"),
    btnBoUnderline: $("#btnBoUnderline"), btnBoCrossout: $("#btnBoCrossout"),
    projectNameInput: $("#projectNameInput"), noImagesHint: $("#noImagesHint"),
    autosaveStatus: $("#autosaveStatus"), btnClearAutosave: $("#btnClearAutosave"),
    restoreBanner: $("#restoreBanner"), restoreBannerText: $("#restoreBannerText"),
    btnRestoreAutosave: $("#btnRestoreAutosave"), btnDiscardAutosave: $("#btnDiscardAutosave"),
    toolSelect: $("#toolSelect"), toolDraw: $("#toolDraw"),
    btnUndo: $("#btnUndo"), btnRedo: $("#btnRedo"),
    btnDuplicate: $("#btnDuplicate"), btnDelete: $("#btnDelete"),
    btnZoomIn: $("#btnZoomIn"), btnZoomOut: $("#btnZoomOut"), btnZoomFit: $("#btnZoomFit"),
    zoomLabel: $("#zoomLabel"), statusText: $("#statusText"), btnOverlap: $("#btnOverlap"), btnLabelColors: $("#btnLabelColors"),
    imageList: $("#imageList"), imgCount: $("#imgCount"),
    classList: $("#classList"), classCount: $("#classCount"), btnAddClass: $("#btnAddClass"),
    viewport: $("#viewport"), stage: $("#stage"), mainImage: $("#mainImage"), overlayCanvas: $("#overlayCanvas"),
    selCount: $("#selCount"), selDetails: $("#selDetails"), labelChecklist: $("#labelChecklist"),
    helpText: $("#helpText"), helpModal: $("#helpModal"), btnHelp: $("#btnHelp"), btnCloseHelp: $("#btnCloseHelp"),
    tcBlock: $("#tcBlock"), tcType: $("#tcType"), tcCellThr: $("#tcCellThr"), tcClass: $("#tcClass"),
    tcUseLayout: $("#tcUseLayout"), tcLayoutThr: $("#tcLayoutThr"), tcLayoutThrRow: $("#tcLayoutThrRow"),
    tcReplace: $("#tcReplace"), btnDetectCells: $("#btnDetectCells"), btnDetectAll: $("#btnDetectAll"),
    tcModels: $("#tcModels"), tcBadge: $("#tcBadge"), btnCancelBusy: $("#btnCancelBusy")
  };
  wireEvents();
  initTableCellUI();
  initHelp();
  sizeCanvasToViewport();
  applyStageTransform();
  checkForAutosavedProject();
  setInterval(function () { if (state.loaded && state.dirty) scheduleAutosave(false); }, 20000);
});

})();
