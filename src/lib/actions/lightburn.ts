// LightBurn projects (.lbrn2 / .lbrn): opened as a new design, or imported into the open one.
// Each LightBurn layer becomes a PiLight layer with its settings; shapes, text (as the outlines
// LightBurn saved with it) and pictures keep their place and groups.
import { workArea } from "../workArea";
import { toSub } from "../subLayers";
import { ask } from "@tauri-apps/plugin-dialog";
import { api } from "../api";
import { lbrnBounds, lbrnPlace, parseLbrn, LB_COLORS, type LbBarcode, type LbProject } from "../lbrn";
import { BAR_NAMES, defaultBarcode, is2dBarcode } from "./text";
import { commit, getState, makeLayer, newId, newPageId, resetHistory, setPages, setState, toast } from "../store";
import type { BarcodeSpec, Doc, ImageItem, Item, Layer, Pt, VectorItem } from "../types";
import { translate } from "../geom";
import { cacheImage } from "./importing";
import { clearAutosave } from "./project";
import { freeLayerColor } from "../layerColors";

export const isLightBurnFile = (path: string) => /\.lbrn2?$/i.test(path);

/** LightBurn's layers as PiLight layers (in LightBurn's order), keyed by LightBurn's layer number. */
function layersOf(p: LbProject, existing: Layer[]): Map<number, Layer> {
  const firstIndex = existing.length;
  const out = new Map<number, Layer>();
  // each layer gets a color no other layer on the page has (LightBurn's own when it's free)
  const free = (c?: string) => freeLayerColor([...existing, ...out.values()], c);
  const sorted = [...p.layers].sort((a, b) => a.priority - b.priority || a.index - b.index);
  for (const l of sorted)
    if (!out.has(l.index)) {
      const layer = makeLayer(firstIndex + out.size, { ...l.settings, color: free(l.settings.color) });
      // its sub-layers: LightBurn's own settings for each (what the file leaves out is LightBurn's default)
      if (l.subs.length) layer.subs = l.subs.map((s, i) => ({ ...toSub(makeLayer(0, s)), id: newId("S"), name: s.name || `Sub-layer ${i + 1}` }));
      out.set(l.index, layer);
    }
  // shapes on a layer the file has no settings for (LightBurn's defaults aren't saved)
  for (const it of p.items) {
    if (out.has(it.cut)) continue;
    const mode = it.kind === "image" ? "image" : it.kind === "barcode" ? "fill" : "line";
    out.set(it.cut, makeLayer(firstIndex + out.size, { name: `C${String(it.cut).padStart(2, "0")}`, color: free(LB_COLORS[it.cut % LB_COLORS.length]), mode }));
  }
  return out;
}

/** The file's shapes and pictures as PiLight items on those layers, placed on the bed. */
async function itemsOf(p: LbProject, layers: Map<number, Layer>, at: Pt): Promise<Item[]> {
  const groupIds = new Map<number, string>();
  const gid = (g: number | undefined) => {
    if (g === undefined) return {};
    if (!groupIds.has(g)) groupIds.set(g, newId("g"));
    return { groupId: groupIds.get(g)! };
  };
  const items: Item[] = [];
  for (const it of p.items) {
    const layerId = layers.get(it.cut)!.id;
    if (it.kind === "vector") {
      const v: VectorItem = { kind: "vector", id: newId(), layerId, name: it.name, paths: it.paths, ...gid(it.group) };
      items.push(translate(v, at.x, at.y) as VectorItem);
      continue;
    }
    if (it.kind === "barcode") {
      const b = await barcodeOf(it, at);
      if (b) items.push({ ...b, layerId, ...gid(it.group) });
      else p.warnings.push(`${BAR_NAMES[it.barKind]} “${it.data.slice(0, 20)}” skipped: PiLight can't make it from that content`);
      continue;
    }
    const info = await api.importImage(it.data);
    await cacheImage(info.id, `data:${it.mime};base64,${it.data}`);
    const im: ImageItem = {
      kind: "image", id: newId(), layerId, name: it.name, imageId: info.id,
      x: it.cx + at.x - it.w / 2, y: it.cy + at.y - it.h / 2, w: it.w, h: it.h,
      // LightBurn keeps brightness / contrast as −1…1, the same as PiLight
      brightness: Math.max(-1, Math.min(1, it.brightness)), contrast: Math.max(-1, Math.min(1, it.contrast)),
      gamma: it.gamma > 0 ? it.gamma : 1, invert: false,
      ...(it.rotation ? { rotation: it.rotation } : {}), ...(it.flipY ? { flipY: true } : {}), ...gid(it.group),
    };
    items.push(im);
  }
  return items;
}

/**
 * A LightBurn barcode made again by PiLight's encoder, the same size and place, so it stays editable. The
 * module size is worked out from LightBurn's width. Turned codes keep the turn as plain outlines.
 */
async function barcodeOf(it: LbBarcode, at: Pt): Promise<VectorItem | null> {
  const twoD = is2dBarcode(it.barKind);
  const base: BarcodeSpec = { ...defaultBarcode(), kind: it.barKind, data: it.data, ec: it.ec, module: 1, height: Math.max(1, it.h), x: 0, y: 0 };
  try {
    const unit = await api.barcodePaths(base);
    const xs = unit.flatMap((pa) => pa.pts.map((q) => q.x));
    const module = it.w / Math.max(1e-9, Math.max(...xs) - Math.min(...xs));
    const x = it.cx + at.x - it.w / 2, y = it.cy + at.y - (twoD ? it.w : it.h) / 2;
    const spec: BarcodeSpec = { ...base, module, x, y };
    let paths = await api.barcodePaths(spec);
    const name = `${BAR_NAMES[it.barKind]} “${it.data.slice(0, 20)}”`;
    if (!it.rotation) return { kind: "vector", id: newId(), layerId: "", name, paths, barcode: spec };
    const a = (it.rotation * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    const cx = it.cx + at.x, cy = it.cy + at.y;
    paths = paths.map((pa) => ({ ...pa, pts: pa.pts.map((q) => ({ x: cx + (q.x - cx) * c - (q.y - cy) * s, y: cy + (q.x - cx) * s + (q.y - cy) * c })) }));
    return { kind: "vector", id: newId(), layerId: "", name, paths };
  } catch {
    return null;
  }
}

/** where the design goes on this laser's bed */
function placing(p: LbProject) {
  const m = getState().machine;
  const { w, h } = workArea(m);
  return lbrnPlace(p, w, h);
}

function summary(name: string, p: LbProject, layers: number, items: Item[], moved: boolean) {
  const notes = [
    `${layers} layer${layers === 1 ? "" : "s"}`,
    `${items.length} object${items.length === 1 ? "" : "s"}`,
    p.texts ? "text came in as outlines" : "",
    moved ? "it didn't fit the work area where it was, so it's centered" : "",
    ...p.warnings,
  ].filter(Boolean);
  return `${name}: ${notes.join(" · ")}`;
}

async function read(path: string) {
  const name = path.split(/[\\/]/).pop() || path;
  return { name, p: parseLbrn(await api.readText(path)) };
}

/** File ▸ Open: the LightBurn project becomes a new, unsaved design with just its layers. */
export async function openLightBurn(path: string) {
  try {
    if (getState().dirty && getState().doc.items.length && !(await ask("Discard unsaved changes?", { title: "Open LightBurn Project", kind: "warning" }))) return;
    const { name, p } = await read(path);
    const layers = layersOf(p, []);
    const at = placing(p);
    const items = await itemsOf(p, layers, at);
    const doc: Doc = { layers: layers.size ? [...layers.values()] : [makeLayer(0, { name: "Cut" })], items };
    resetHistory();
    clearAutosave();
    setPages([{ id: newPageId(), name: name.replace(/\.lbrn2?$/i, ""), doc }], "");
    // not a PiLight file: Save asks where to keep it
    setState({ projectPath: null, dirty: true, series: { kind: "idle" } });
    toast(summary(name, p, layers.size, items, at.centered));
  } catch (e) {
    toast(`Could not open ${path.split(/[\\/]/).pop()}: ${e instanceof Error ? e.message : e}`, "error");
  }
}

/** File ▸ Import: the project's layers are added to the design's, its objects placed on them. */
export async function importLightBurn(path: string) {
  try {
    const { name, p } = await read(path);
    const doc = getState().doc;
    const layers = layersOf(p, doc.layers);
    const at = placing(p);
    const items = await itemsOf(p, layers, at);
    if (!items.length) return toast(`${name} has nothing PiLight can place. ${p.warnings.join(" · ")}`, "error");
    // only the layers something is on
    const used = new Set(items.map((i) => i.layerId));
    const added = [...layers.values()].filter((l) => used.has(l.id));
    // one undo step for the lot
    commit({ ...doc, layers: [...doc.layers, ...added], items: [...doc.items, ...items] }, { selection: items.map((i) => i.id) });
    toast(summary(name, p, added.length, items, at.centered));
  } catch (e) {
    toast(`Could not import ${path.split(/[\\/]/).pop()}: ${e instanceof Error ? e.message : e}`, "error");
  }
}

/**
 * InDesignr: open a laser job's LightBurn file (a gift box's template with the design on it) as the design in
 * this tab, the tab connected to the laser. Unlike File ▸ Open it reports whether it worked, and it always keeps
 * LightBurn's place, never re-centering: the design sits on the box's jig spot, drawn in the template, and on a
 * galvo LightBurn's 0,0 is the field's bottom-left corner, the same as PiLight's work area. A design that
 * reaches outside this laser's work area is left where it is, with a warning to check the field size.
 * `replace` skips the "discard" question: the design in front is only the previous job's.
 */
export async function openLightBurnJob(path: string, title: string, replace: boolean): Promise<boolean> {
  try {
    if (!replace && getState().dirty && getState().doc.items.length && !(await ask("Discard unsaved changes?", { title: "Open Laser Job", kind: "warning" }))) return false;
    const { name, p } = await read(path);
    const layers = layersOf(p, []);
    const { w, h } = workArea(getState().machine);
    const at = { x: p.mirrorX ? w : 0, y: p.mirrorY ? 0 : h };
    const b = lbrnBounds(p);
    const eps = 0.01;
    const outside = isFinite(b.minX) && (b.minX + at.x < -eps || b.maxX + at.x > w + eps || b.minY + at.y < -eps || b.maxY + at.y > h + eps);
    if (outside) p.warnings.push(`it reaches outside this laser's ${Math.round(w)} × ${Math.round(h)} mm work area; check the field size in Laser Settings is the same as LightBurn's`);
    const items = await itemsOf(p, layers, at);
    if (!items.length) {
      toast(`${name} has nothing to burn. ${p.warnings.join(" · ")}`, "error");
      return false;
    }
    const doc: Doc = { layers: [...layers.values()], items };
    resetHistory();
    clearAutosave();
    setPages([{ id: newPageId(), name: title, doc }], "");
    setState({ projectPath: null, dirty: false, series: { kind: "idle" } });
    if (p.warnings.length) toast(`${title}: ${p.warnings.join(" · ")}`, "error");
    return true;
  } catch (e) {
    toast(`Could not open ${path.split(/[\\/]/).pop()}: ${e instanceof Error ? e.message : e}`, "error");
    return false;
  }
}
