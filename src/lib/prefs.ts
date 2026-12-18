// Preferences (PiLight ▸ Preferences…): how the editor behaves, kept between
// runs. Machine-specific settings live in Laser Settings instead.
import { useSyncExternalStore } from "react";
import { DEFAULT_THEME } from "./themes";

export interface Prefs {
  /** UI theme id (built-in or "custom:<file>") */
  theme: string;
  /** interface language: "auto" (match the system), a code from LANGUAGES in i18n.ts, or "pseudo"; read at start */
  language: string;
  /** switch between the theme's light and dark versions (Moss / Moss Dark) with the system */
  themeSystem: boolean;
  /** icon set in use: a folder in the app's icons folder, "" = PiLight's own (iconSets.ts) */
  iconSet: string;
  /** line weight of PiLight's own icons */
  iconWeight: "thin" | "regular" | "bold";
  // editor
  /** minutes between autosaves of unsaved work; 0 = off */
  autosaveMinutes: number;
  /** go back to the Select tool after drawing a shape, line or curve */
  selectAfterDraw: boolean;
  /** how wide the eraser is, in screen pixels: zoom in to erase something finer (⌘ / Ctrl + scroll, or [ and ]) */
  eraserSize: number;
  /** the user's own keyboard shortcuts (Preferences ▸ Customize Shortcuts): command id → key ("CmdOrCtrl+K"; "" = no
   *  key), over the PiLight or LightBurn style's */
  customKeys: Record<string, string>;
  /** what a selection box picks: what's wholly inside it, everything it touches, or by drag direction
   *  (left to right inside, right to left touching) */
  boxSelect: "inside" | "touch" | "direction";
  /** scroll wheel zooms (⌘ / Ctrl + scroll pans); off = scroll pans, ⌘ zooms */
  wheelZooms: boolean;
  invertWheelZoom: boolean;
  /** LightBurn's keyboard shortcuts instead of PiLight's (lib/shortcuts.ts, LIGHTBURN_KEYS in menu.rs) */
  lightburnKeys: boolean;
  /** open Help ▸ Getting Started every time PiLight starts */
  welcomeEveryLaunch: boolean;
  /** "Laser automatically connects" (Laser Settings ▸ Features; one setting for every laser): connect to the last
   * laser when PiLight starts, and to a laser as soon as it's picked in the Laser pane */
  autoConnect: boolean;
  /** look for a newer InDesignr Laser on GitHub when it starts */
  checkUpdatesOnStart: boolean;
  /** AI assistants (Claude…) may work in PiLight over MCP; they can never start the laser */
  mcpEnabled: boolean;
  /** …and may home, jog, frame and turn the rotary (laser off) */
  mcpAllowMotion: boolean;
  // units & grid
  /** speeds per second or per minute ("auto": mm/s with millimeters, in/min with inches); see units.ts */
  speedTime: "auto" | "s" | "min";
  /** speeds stay in millimeters when lengths are in inches */
  speedMm: boolean;
  showGrid: boolean;
  /** snapping (Preferences ▸ Editor); applies straight away and is remembered */
  snapGridDefault: boolean;
  snapObjectsDefault: boolean;
  /** grid snap step in mm; 0 = automatic (1 mm, or 1/16 in) */
  snapStep: number;
  // text
  textFont: string;
  textSize: number;
  textBold: boolean;
  textItalic: boolean;
  // import
  /** resolution assumed for bitmaps that don't say */
  imageDpi: number;
  /** shrink big imports to fit inside the work area */
  fitImports: boolean;
  /** set the Position & Size anchor to the centre when an image is imported */
  centerAnchorOnImport: boolean;
  /** draw pictures on the work area as they'll engrave (adjustments + image mode); off = as imported */
  showImageAdjustments: boolean;
  /** turn color pictures gray when they're loaded (shown and saved that way); the laser engraves gray either way */
  grayImports: boolean;
  // InDesignr: the workshop's laser queue (src/lib/indesignr.ts)
  /** the InDesignr address the laser jobs come from */
  indesignrUrl: string;
  /** the laser key made in InDesignr, Settings › Laser */
  indesignrKey: string;
  /** this laser's name, shown on a job it is working on ("Fiber 1") */
  laserName: string;
  /** who is at the laser, shown beside the laser's name */
  workerName: string;
  /** what the laser was last set up for (a gift box), so a change asks the operator to set the jig and focus */
  indesignrLastSetup: string;
  /** when a job is done, open the next job for the same box by itself (Roger, 2026-12-18: "Build 2 and 3") */
  indesignrAutoNext: boolean;
}

/** How PiLight comes: the user's own settings, 2026-12-15 (not their two shortcuts; speedTime stays "auto", the same
 *  mm/s in millimeters and in/min for inches). */
export const DEFAULT_PREFS: Prefs = {
  theme: DEFAULT_THEME,
  themeSystem: false,
  iconSet: "",
  iconWeight: "regular",
  language: "auto",
  speedTime: "auto",
  speedMm: false,
  autosaveMinutes: 0.5,
  selectAfterDraw: false,
  eraserSize: 20,
  boxSelect: "direction",
  customKeys: {},
  wheelZooms: false,
  invertWheelZoom: false,
  lightburnKeys: false,
  welcomeEveryLaunch: false,
  autoConnect: false,
  checkUpdatesOnStart: true, // looks at InDesignr Laser's own releases (updater.rs), not PiLight's
  mcpEnabled: false,
  mcpAllowMotion: false,
  showGrid: true,
  snapGridDefault: true,
  snapObjectsDefault: true,
  snapStep: 0,
  textFont: "Helvetica",
  textSize: 12,
  textBold: true,
  textItalic: false,
  imageDpi: 254,
  fitImports: true,
  centerAnchorOnImport: true,
  showImageAdjustments: true,
  grayImports: true,
  indesignrUrl: "https://indesignr.com",
  indesignrKey: "",
  laserName: "",
  workerName: "",
  indesignrLastSetup: "",
  indesignrAutoNext: true,
};

const KEY = "pilight.prefs";

/** Saved values over the defaults; wrong types and unknown keys are ignored. */
export function sanitizePrefs(raw: unknown): Prefs {
  const p = { ...DEFAULT_PREFS };
  if (!raw || typeof raw !== "object") return p;
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(DEFAULT_PREFS) as (keyof Prefs)[]) {
    if (typeof r[k] === typeof DEFAULT_PREFS[k]) (p as Record<string, unknown>)[k] = r[k];
  }
  // before 0.10.6 "Match the system" was a theme of its own (PiLight / PiLight Dark)
  if (p.theme === "system") Object.assign(p, { theme: "pilight", themeSystem: true });
  // a test build kept "light" / "dark" / "system" here and the themes in themeLight / themeDark
  const was = (k: string) => (typeof r[k] === "string" ? (r[k] as string) : "");
  if (p.theme === "light") p.theme = was("themeLight") || "pilight";
  if (p.theme === "dark") p.theme = was("themeDark") || "pilight-dark";
  if (!["auto", "s", "min"].includes(p.speedTime)) p.speedTime = "auto";
  if (!p.customKeys || Array.isArray(p.customKeys)) p.customKeys = {};
  p.customKeys = Object.fromEntries(Object.entries(p.customKeys).filter(([k, v]) => typeof k === "string" && typeof v === "string"));
  p.eraserSize = Number.isFinite(p.eraserSize) ? Math.min(200, Math.max(4, p.eraserSize)) : 20;
  if (!["thin", "regular", "bold"].includes(p.iconWeight)) p.iconWeight = "regular";
  p.autosaveMinutes = Math.max(0, Math.min(60, p.autosaveMinutes));
  p.snapStep = Math.max(0, Math.min(100, p.snapStep));
  p.textSize = Math.max(0.5, Math.min(500, p.textSize));
  p.imageDpi = Math.max(10, Math.min(5000, p.imageDpi));
  return p;
}

function load(): Prefs {
  try {
    return sanitizePrefs(JSON.parse(localStorage.getItem(KEY) ?? "null"));
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

let prefs = load();
const subs = new Set<() => void>();
export const getPrefs = () => prefs;
/** Read the preferences again (another window — the Virtual Laser's — saved them). */
export function reloadPrefs() {
  prefs = load();
  subs.forEach((f) => f());
}
export const usePrefs = () =>
  useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => prefs,
  );
export function setPrefs(p: Prefs) {
  prefs = sanitizePrefs(p);
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    /* not remembered */
  }
  subs.forEach((f) => f());
}
