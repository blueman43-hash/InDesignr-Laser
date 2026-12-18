// PiLight ▸ Preferences… (⌘,): how the editor behaves. Changes apply on OK.
import { useEffect, useState } from "react";
import { getState, setState, useStore } from "../lib/store";
import { DEFAULT_PREFS, getPrefs, setPrefs, type Prefs } from "../lib/prefs";
import { setUnits } from "../lib/actions";
import { speedUnitFor, type SpeedUnit, type Units } from "../lib/units";
import { Num, Segmented, Toggle, PopSelect } from "./fields";
import { FontPicker } from "./FontPicker";
import { invoke } from "@tauri-apps/api/core";
import { allThemes, applyTheme, loadCustomThemes, prefTheme, resolveTheme, themeFileJson, themePair, themeProblems, useThemeSeq, type Theme } from "../lib/themes";
import { toast } from "../lib/store";
import { resetToolbars } from "../lib/toolbars";
import { resetLayout } from "../lib/dock";
import { applyMcpPrefs } from "../lib/mcp";
import { api, inTauri, type McpInfo } from "../lib/api";
import { applyIcons, iconSetNames, loadIconSetNames, useIconState } from "../lib/iconSets";
import { t } from "../lib/i18n";


/** The Preferences tabs, in order. */
const PREF_TABS = [
  ["general", "General"],
  ["canvas", "Workspace"],
] as const;
type PrefTab = (typeof PREF_TABS)[number][0];

export function PreferencesDialog() {
  const open = useStore((s) => s.prefsOpen);
  // always opens on General (the user, 2026-12-07)
  const [tab, setTab] = useState<PrefTab>("general");
  const pickTab = (t: PrefTab) => setTab(t);
  const [p, setP] = useState<Prefs>(getPrefs());
  const [units, setU] = useState<Units>(getState().units);
  // start from the saved values each time it opens
  useEffect(() => {
    if (open) { setP(getPrefs()); setU(getState().units); setTab("general"); }
  }, [open]);
  if (!open) return null;
  const up = (patch: Partial<Prefs>) => setP({ ...p, ...patch });
  // themes preview live while the dialog is open; Cancel puts the saved one back
  const close = () => {
    const saved = getPrefs();
    applyTheme(prefTheme(saved));
    applyIcons(saved.iconSet, saved.iconWeight);
    setState({ prefsOpen: false });
  };
  // icons preview live too
  const pickIcons = (patch: Partial<Prefs>) => { const next = { ...p, ...patch }; setP(next); applyIcons(next.iconSet, next.iconWeight); };
  const pickTheme = (patch: Partial<Prefs>) => {
    // a theme that names an icon set (and it's there) switches to it too
    const want = patch.theme ? resolveTheme(prefTheme({ ...p, ...patch })).icons : undefined;
    const next = { ...p, ...patch, ...(want && iconSetNames().includes(want) ? { iconSet: want } : {}) };
    setP(next);
    applyTheme(prefTheme(next));
    if (next.iconSet !== p.iconSet) applyIcons(next.iconSet, next.iconWeight);
  };
  /** Save and use these preferences. */
  const apply = (next: Prefs, nextUnits: Units, closeAfter: boolean) => {
    const old = getPrefs();
    setPrefs(next);
    applyTheme(prefTheme(next));
    applyIcons(next.iconSet, next.iconWeight);
    if (nextUnits !== getState().units) setUnits(nextUnits);
    // defaults that also make sense to apply straight away
    const now: Partial<ReturnType<typeof getState>> = { snapGrid: next.snapGridDefault, snapObjects: next.snapObjectsDefault };
    setState({ ...now, ...(closeAfter ? { prefsOpen: false } : {}) });
    if (next.mcpEnabled !== old.mcpEnabled || next.mcpAllowMotion !== old.mcpAllowMotion) {
      applyMcpPrefs().then((info) => {
        if (info?.error && next.mcpEnabled) toast(`Assistant connection: ${info.error}`, "error");
        else if (next.mcpEnabled !== old.mcpEnabled) toast(next.mcpEnabled ? "Assistants can now work in PiLight." : "Assistants are switched off.");
      });
    }
  };
  const ok = () => apply(p, units, true);
  /** Everything back to how PiLight came, straight away: preferences, units, theme, toolbars, panels, window size. */
  const resetAll = () => {
    const d = { ...DEFAULT_PREFS };
    setP(d);
    setU("mm");
    apply(d, "mm", false);
    resetToolbars();
    resetLayout();
    invoke("reset_main_window").catch(() => {});
    toast("Everything is back to how PiLight came.");
  };
  return (
    // no dimming behind Preferences: the theme being tried shows its true colors, as it will after OK (#13)
    <div className="modal-back see-through" onMouseDown={(e) => e.target === e.currentTarget && close()} onKeyDown={(e) => e.key === "Escape" && close()}>
      <div className="modal prefs-dialog">
        <header>
          <h2>Preferences</h2>
          <button className="icon-btn" onClick={close}>✕</button>
        </header>
        <div className="prefs-panel">
          <nav className="prefs-tabs">
            {PREF_TABS.map(([id, label]) => (
              <button key={id} className={tab === id ? "on" : ""} onClick={() => pickTab(id)}>{label}</button>
            ))}
          </nav>
          <div className="prefs-body" key={tab}>
            {tab === "general" && (
              <>
                <div className="prefs-col">
                  <ThemeSection p={p} onChange={pickTheme} onEdit={() => { ok(); setState({ themeEditor: resolveTheme(prefTheme(p)).id }); }} />
                  <IconsSection p={p} onChange={pickIcons} onCustomize={() => { ok(); setState({ iconsOpen: true }); }} />
                </div>
                <div className="prefs-col">
                  <section>
                    <h3>Units</h3>
                    <Segmented<Units> value={units} onChange={setU} options={[["mm", "Millimeters"], ["in", "Inches"]]} />
                    {/* per second or per minute; with inches, in either length unit */}
                    <div className="field">
                      <span className="field-label">Speed</span>
                      <Segmented<SpeedUnit>
                        value={speedUnitFor(units, p)}
                        onChange={(su) => up({ speedTime: su.endsWith("/min") ? "min" : "s", ...(units === "in" ? { speedMm: su.startsWith("mm") } : {}) })}
                        options={[
                          ...(units === "in" ? ([["in/s", "in/s", "Inches per second"], ["in/min", "in/min", "Inches per minute"]] as [SpeedUnit, string, string][]) : []),
                          ["mm/s", "mm/s", "Millimeters per second"], ["mm/min", "mm/min", "Millimeters per minute"],
                        ]}
                      />
                    </div>
                  </section>
                  <section>
                    <h3>Keyboard shortcuts</h3>
                    <Segmented<"pilight" | "lightburn">
                      value={p.lightburnKeys ? "lightburn" : "pilight"}
                      onChange={(v) => up({ lightburnKeys: v === "lightburn" })}
                      options={[["pilight", "PiLight", "V N B R E… pick the tools"], ["lightburn", "LightBurn", "L R T B C E align; ⌘ / Ctrl + L R E T draw"]]}
                    />
                    <div className="muted-text">
                      LightBurn's keys for the commands PiLight has; the laser keys stay the same. Your own keys:
                      Tools ▸ Keyboard Shortcuts….
                    </div>
                  </section>
                  <section>
                    <h3>Mouse wheel</h3>
                    <Segmented<"pan" | "zoom">
                      value={p.wheelZooms ? "zoom" : "pan"}
                      onChange={(v) => up({ wheelZooms: v === "zoom" })}
                      options={[["pan", "Scroll pans · ⌘ + scroll zooms", "Best for trackpads"], ["zoom", "Scroll zooms · ⌘ + scroll pans", "Best for a mouse wheel"]]}
                    />
                    <Toggle label="Invert the zoom direction" value={p.invertWheelZoom} onChange={(invertWheelZoom) => up({ invertWheelZoom })} hint="Trackpad pinch-to-zoom isn't affected" />
                  </section>
                </div>
                <div className="prefs-col">
                  <section>
                    <h3>Saving</h3>
                    <Num label="Autosave every" unit="min" value={p.autosaveMinutes} min={0} max={60} step={0.5} onChange={(autosaveMinutes) => up({ autosaveMinutes })} hint="Unsaved work is kept safe this often, and offered back if PiLight closes unexpectedly. 0 turns it off." />
                  </section>
                  <section>
                    <h3>When PiLight opens</h3>
                    <Toggle label="Check for updates" value={p.checkUpdatesOnStart} onChange={(checkUpdatesOnStart) => up({ checkUpdatesOnStart })} hint="If a newer InDesignr Laser is out, it says so and asks before installing. Help ▸ Check for Updates any time." />
                    <Toggle label="Show Getting Started" value={p.welcomeEveryLaunch} onChange={(welcomeEveryLaunch) => up({ welcomeEveryLaunch })} hint="It's always in Help ▸ Getting Started" />
                  </section>
                  <AssistantSection p={p} up={up} />
                </div>
              </>
            )}
            {tab === "canvas" && (
              <>
                <div className="prefs-col">
                  <section>
                    <h3>Grid & snapping</h3>
                    <Toggle label="Show the grid" value={p.showGrid} onChange={(showGrid) => up({ showGrid })} />
                    <Toggle label="Snap to the grid" value={p.snapGridDefault} onChange={(snapGridDefault) => up({ snapGridDefault })} />
                    <Num label="Grid snap step (0 = automatic)" unit="mm" value={p.snapStep} min={0} max={100} step={0.5} onChange={(snapStep) => up({ snapStep })} hint="Automatic: 1 mm, or 1/16 in when working in inches" />
                    <Toggle label="Snap to objects (edges and centers)" value={p.snapObjectsDefault} onChange={(snapObjectsDefault) => up({ snapObjectsDefault })} />
                    <div className="muted-text">Hold Alt while dragging to skip snapping for that move.</div>
                  </section>
                </div>
                <div className="prefs-col">
                  <section>
                    <h3>Drawing</h3>
                    <Toggle label="Switch to the Select tool after drawing a shape" value={p.selectAfterDraw} onChange={(selectAfterDraw) => up({ selectAfterDraw })} hint="Off: the drawing tool stays on so you can draw several in a row" />
                  </section>
                  <section>
                    <h3>Box selection</h3>
                    <Segmented<"inside" | "touch" | "direction">
                      value={p.boxSelect}
                      onChange={(boxSelect) => up({ boxSelect })}
                      options={[
                        ["inside", "Fully inside", "Dragging a box selects only what's wholly inside it"],
                        ["touch", "Touching", "Dragging a box selects everything it touches"],
                        ["direction", "By direction", "Drag left to right for what's wholly inside, right to left for everything it touches"],
                      ]}
                    />
                    <div className="muted-text">A box that selects what it touches is drawn dashed.</div>
                  </section>
                  <section>
                    <h3>New text</h3>
                    <div className="field">
                      <span className="field-label">Default font</span>
                      <FontPicker value={p.textFont} onChange={(textFont) => up({ textFont })} />
                    </div>
                    <Num label="Default height" unit="mm" value={p.textSize} min={0.5} max={500} step={1} onChange={(textSize) => up({ textSize })} />
                    <Toggle label="Bold" value={p.textBold} onChange={(textBold) => up({ textBold })} />
                    <Toggle label="Italic" value={p.textItalic} onChange={(textItalic) => up({ textItalic })} />
                  </section>
                </div>
                <div className="prefs-col">
                  <section>
                    <h3>Imported images</h3>
                    <Num label="Resolution" unit="dpi" value={p.imageDpi} min={10} max={5000} step={10} onChange={(imageDpi) => up({ imageDpi: Math.round(imageDpi) })} hint="Sets their starting size: 254 dpi makes each pixel 0.1 mm" />
                    <Toggle label="Anchor new images from their center" value={p.centerAnchorOnImport} onChange={(centerAnchorOnImport) => up({ centerAnchorOnImport })} hint="On: an imported image gets its own center anchor (Position & Size). Off: it gets the anchor last picked. Other objects keep theirs." />
                    <Toggle label="Shrink large imports to fit the work area" value={p.fitImports} onChange={(fitImports) => up({ fitImports })} hint="Pictures bigger than the bed are scaled down to about 60 % of it" />
                    <Toggle label="Convert color images to grayscale" value={p.grayImports} onChange={(grayImports) => up({ grayImports })} hint="Off: color images keep their colors on screen and in saved projects (from the next import or open). The laser always engraves them in gray." />
                    <Toggle label="Show images with adjustments" value={p.showImageAdjustments} onChange={(showImageAdjustments) => up({ showImageAdjustments })} hint="On: shown as they'll engrave, with their image settings (brightness, contrast, dithering…) applied. Off: as imported. Only changes the view: the laser always uses the settings." />
                  </section>
                </div>
              </>
            )}
          </div>
        </div>
        <footer>
          <button className="btn" onClick={resetAll} title="Every preference, the toolbars, the panels and the window size back to how PiLight came, straight away">Reset to Defaults</button>
          <span className="spacer" />
          <button className="btn" onClick={close}>Cancel</button>
          <button className="btn primary" onClick={ok}>OK</button>
        </footer>
      </div>
    </div>
  );
}

/** Preferences ▸ Appearance: pick a theme; make and load your own. */
/** A theme in a chip: its panel color with the work area and the accent on it. */
function ThemeChip({ t }: { t: Theme }) {
  return (
    <span className="theme-chip" style={{ background: t.colors.panel, borderColor: t.colors.line }}>
      <i style={{ background: t.colors.bed, borderColor: t.colors["grid-major"] }} />
      <i style={{ background: t.colors.accent }} />
    </span>
  );
}

function ThemeSection({ p, onChange, onEdit }: { p: Prefs; onChange: (patch: Partial<Prefs>) => void; onEdit: () => void }) {
  useThemeSeq(); // the list changes when theme files are reloaded
  const themes = allThemes();
  const problems = themeProblems();
  const value = prefTheme(p);
  const copy = async () => {
    const t = resolveTheme(value);
    const base = t.name.replace(/\s*\(my copy\)$/i, "");
    try {
      const path = await invoke<string>("themes_save", { file: `${base} (my copy).json`, json: themeFileJson(t, `${base} (my copy)`) });
      await loadCustomThemes();
      onChange({ theme: `custom:${path.split(/[\\/]/).pop()}` });
      toast(`Saved a copy you can edit: ${path}`);
      invoke("themes_reveal").catch(() => {});
    } catch (e) {
      toast(`Couldn't save the copy: ${e}`, "error");
    }
  };
  // one list in three branches: your own theme files, then the built-in light and dark ones
  // A–Z within each branch
  const branch = (group: string, list: typeof themes) =>
    [...list]
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }))
      .map((t) => ({ value: t.id, label: t.name, group, icon: <ThemeChip t={t} /> }));
  const options = [
    ...branch("Custom", themes.filter((t) => t.source)),
    ...branch("Light", themes.filter((t) => !t.source && !t.dark)),
    ...branch("Dark", themes.filter((t) => !t.source && t.dark)),
  ];
  const [l, d] = themePair(p.theme);
  return (
    <section>
      <h3>Themes</h3>
      <PopSelect label="Theme" value={p.theme} onChange={(theme) => onChange({ theme })} options={options} />
      <Toggle
        label="Match the system's light or dark mode"
        value={p.themeSystem}
        onChange={(themeSystem) => onChange({ themeSystem })}
        hint={l !== d ? "Uses this theme's light or dark version as your computer does (Moss ↔ Moss Dark)" : "This theme has only one version, so it stays as it is"}
      />
      <div className="row theme-actions">
        <button className="btn small" onClick={copy} title="Write the theme in use to a file in your themes folder, ready to edit">Make editable copy</button>
        <button className="btn small primary" onClick={onEdit} title="Change the colors of the theme in use with color pickers (built-in themes are saved as your own copy). Saves your preferences first.">Edit colors…</button>
        <button className="btn small" onClick={() => invoke("themes_reveal").catch((e) => toast(String(e), "error"))} title="Your theme files live here. They can be shared and edited by hand: see docs/THEMES.md.">Themes folder</button>
        <button className="btn small" onClick={() => loadCustomThemes().then(() => applyTheme(value))} title="Read the theme files again after editing them">Reload</button>
      </div>
      {problems.map((m) => <div key={m} className="warning">{m}</div>)}
    </section>
  );
}

/** Preferences ▸ General ▸ Icons: the icon set (a folder of SVG files) and the line weight of PiLight's own icons. */
function IconsSection({ p, onChange, onCustomize }: { p: Prefs; onChange: (patch: Partial<Prefs>) => void; onCustomize: () => void }) {
  const st = useIconState(); // the list changes when the folder is read again
  const sets = iconSetNames();
  const options = [
    { value: "", label: t("PiLight") },
    ...sets.map((n) => ({ value: n, label: n })),
    ...(p.iconSet && !sets.includes(p.iconSet) ? [{ value: p.iconSet, label: t("{name} (missing)", { name: p.iconSet }), disabled: true }] : []),
  ];
  const reload = () => loadIconSetNames().then(() => applyIcons(p.iconSet, p.iconWeight));
  return (
    <section>
      <h3>{t("Icons")}</h3>
      <PopSelect label={t("Icon set")} value={p.iconSet} onChange={(iconSet) => onChange({ iconSet })} options={options}
        hint={t("A folder of SVG files in your icons folder. Icons a set leaves out are PiLight's own.")} />
      <div className="field">
        <span className="field-label">{t("Line weight")}</span>
        <Segmented<Prefs["iconWeight"]>
          value={p.iconWeight}
          onChange={(iconWeight) => onChange({ iconWeight })}
          options={[["thin", t("Thin")], ["regular", t("Regular")], ["bold", t("Bold")]]}
        />
      </div>
      <div className="row theme-actions">
        <button className="btn small primary" onClick={onCustomize} title={t("Replace single icons with SVG files, or make a whole set to edit. Saves your preferences first.")}>{t("Customize icons…")}</button>
        <button className="btn small" onClick={() => invoke("icons_reveal", { name: p.iconSet || null }).catch((e) => toast(String(e), "error"))} title={t("Your icon sets live here, a folder for each")}>{t("Icons folder")}</button>
        <button className="btn small" onClick={reload} title={t("Read the icon files again after editing them")}>{t("Reload")}</button>
      </div>
      {st.problems.map((m) => <div key={m} className="warning">{m}</div>)}
    </section>
  );
}

/** Preferences ▸ Assistant: let AI assistants (Claude…) work in PiLight over MCP, and how to connect them. */
function AssistantSection({ p, up }: { p: Prefs; up: (patch: Partial<Prefs>) => void }) {
  const [info, setInfo] = useState<McpInfo | null>(null);
  // what's running now (the saved settings), for the status line
  useEffect(() => {
    if (!inTauri) return;
    const saved = getPrefs();
    api.mcpConfig(saved.mcpEnabled, saved.mcpAllowMotion).then(setInfo).catch(() => {});
  }, []);
  const saved = getPrefs().mcpEnabled;
  return (
    <section>
      <h3>AI Assistant</h3>
      <Toggle
        label="Let AI assistants work in PiLight"
        value={p.mcpEnabled}
        onChange={(mcpEnabled) => up({ mcpEnabled })}
        hint="Claude and other assistants that speak MCP can read and edit the open design, set layers and prepare the job. They can never start the laser: only you can, with Start."
      />
      <Toggle
        label="AI assistants can move laser (laser will not fire)"
        value={p.mcpAllowMotion}
        onChange={(mcpAllowMotion) => up({ mcpAllowMotion })}
        hint="Home, jog, frame and turn the rotary. Leave off if anyone might have their hands in the machine."
      />
      {p.mcpEnabled && (
        <div className="muted-text">
          {!saved ? "Click OK to switch it on." : info?.error ? `Not running: ${info.error}` : info?.running ? `Listening on this computer only (port ${info.port}).` : "Starting…"}
        </div>
      )}
      {/* the setup text and Copy buttons are in the help, so turning this on doesn't make the tab scroll */}
      <button className="link-btn" onClick={() => setState({ prefsOpen: false, helpOpen: "assistant" })}>How it works and how to connect…</button>
    </section>
  );
}
