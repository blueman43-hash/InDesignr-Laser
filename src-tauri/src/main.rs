#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod aliencell;
mod connlog;
mod maker_job;
mod xtool_identify;
mod link;
mod linktest;
mod icons;
mod bsl_link;
mod feed;
mod cyusb3;
mod bsl_session;
mod jcz_link;
mod jcz_session;
mod galvo_cal_cmd;
mod menu;
mod menu_images;
mod menu_hover;
mod session;
mod connect;
mod mcp;
mod updater;
mod indesignr;
mod device_index;
mod net_camera;

use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use serde::Serialize;
use laserlink::{probe, recorder, usbscan};
use pilight_core::model::{Doc, Path, Pt};
use pilight_core::{machine, raster, trace, ImageStore, Machine};
use tauri::{AppHandle, Emitter, Listener, Manager, State};

use session::Cmd;

struct AppState {
    images: Arc<Mutex<ImageStore>>,
    /// the connected lasers, by connection number (one per laser tab that's connected)
    sessions: Mutex<std::collections::HashMap<u64, Live>>,
    /// the virtual laser's playback speed for the next connection (each connection then has its own, `Live::speed`)
    sim_speed: AtomicU64,
    next_id: AtomicUsize,
}

/// A connected laser: its command queue, word when its thread has finished (see `stop_session`), and which laser it
/// is and what it's connected over (one laser can't be connected in two tabs).
struct Live {
    tx: Sender<Cmd>,
    done: std::sync::mpsc::Receiver<()>,
    machine_id: String,
    kind: String,
    address: String,
    /// the virtual laser's playback speed (× real time), its own in each tab
    speed: Arc<AtomicU64>,
}

type R<T> = Result<T, String>;

fn b64(s: &str) -> R<Vec<u8>> {
    let s = s.split_once(',').map(|x| x.1).unwrap_or(s); // allow data: URLs
    base64::engine::general_purpose::STANDARD.decode(s).map_err(|e| e.to_string())
}

// ------------------------------------------------------------------ design

/// How this laser runs a layer, for its Overscan field: the speed it runs at (an X1 fill set faster than it scans
/// runs at 600 mm/s; Overscan in % is of this speed) and the shortest run-up it allows (mm), if any.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LayerRun {
    speed: f64,
    min_overscan: Option<f64>,
}

#[tauri::command]
fn min_overscan(machine: Machine, layer: pilight_core::model::Layer) -> LayerRun {
    let plugin = pilight_core::plugin::plugin_for(&machine);
    LayerRun {
        speed: plugin.layer_for_job(&layer, &machine).map_or(layer.speed, |l| l.speed),
        min_overscan: plugin.min_overscan(&machine, layer.speed),
    }
}

#[tauri::command]
fn machine_presets() -> Vec<Machine> {
    machine::presets()
}

#[tauri::command]
fn output_drivers() -> Vec<pilight_core::plugin::PluginInfo> {
    pilight_core::plugin::plugin_infos()
}

#[derive(Serialize)]
struct ImageInfo {
    id: String,
    w: usize,
    h: usize,
}

#[tauri::command]
fn import_image(state: State<AppState>, data: String, id: Option<String>) -> R<ImageInfo> {
    let img = raster::decode_gray(&b64(&data)?)?;
    let id = id.unwrap_or_else(|| format!("img{}", state.next_id.fetch_add(1, Ordering::Relaxed)));
    let info = ImageInfo { id: id.clone(), w: img.w, h: img.h };
    state.images.lock().unwrap().insert(id, img);
    Ok(info)
}

fn trace_into_rect(img: &raster::GrayImage, x: f64, y: f64, w: f64, h: f64, threshold: f32) -> Vec<Path> {
    let (sx, sy) = (w / img.w as f64, h / img.h as f64);
    let simplify = 0.6_f64.max(0.02 / sx.min(sy)); // ~0.02 mm or 0.6 px, whichever is larger
    trace::trace(&img.data, img.w, img.h, threshold, simplify, |px, py| Pt::new(x + px * sx, y + py * sy))
}

/// Adjust Image dialog: the engraved dots and the adjusted picture (gray bytes as base64).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ImagePreview {
    dots: String,
    cols: usize,
    rows: usize,
    real_cols: usize,
    real_rows: usize,
    adjusted: String,
    aw: usize,
    ah: usize,
    hist_source: Vec<u32>,
    hist_adjusted: Vec<u32>,
}

#[tauri::command]
async fn image_preview(
    state: State<'_, AppState>,
    item: pilight_core::model::ImageItem,
    layer: pilight_core::model::Layer,
    max_dots: usize,
    adjusted_px: usize,
) -> R<ImagePreview> {
    let images = state.images.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store = images.lock().unwrap();
        let img = store.get(&item.image_id).ok_or_else(|| format!("image '{}' is not loaded", item.name))?;
        let p = pilight_core::imgpreview::preview(img, &item, &layer, max_dots, adjusted_px);
        let e = base64::engine::general_purpose::STANDARD;
        Ok(ImagePreview {
            dots: e.encode(&p.dots),
            cols: p.cols,
            rows: p.rows,
            real_cols: p.real_cols,
            real_rows: p.real_rows,
            adjusted: e.encode(&p.adjusted),
            aw: p.aw,
            ah: p.ah,
            hist_source: p.hist_source,
            hist_adjusted: p.hist_adjusted,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Adjust Image dialog: black and white points that stretch the picture's tones.
#[tauri::command]
fn image_auto_levels(state: State<AppState>, image_id: String) -> R<(f64, f64)> {
    let store = state.images.lock().unwrap();
    let img = store.get(&image_id).ok_or("image is not loaded")?;
    Ok(pilight_core::imgpreview::auto_levels(img))
}

#[tauri::command]
fn trace_image(state: State<AppState>, image_id: String, x: f64, y: f64, w: f64, h: f64, threshold: f32) -> R<Vec<Path>> {
    let store = state.images.lock().unwrap();
    let img = store.get(&image_id).ok_or("image not loaded")?;
    Ok(trace_into_rect(img, x, y, w, h, threshold))
}

/// Single lines down the middle of the image's dark strokes (line art, signatures).
#[tauri::command]
async fn trace_centerline(state: State<'_, AppState>, image_id: String, x: f64, y: f64, w: f64, h: f64, threshold: f32, spur_mm: f64) -> R<Vec<Path>> {
    let images = state.images.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store = images.lock().unwrap();
        let img = store.get(&image_id).ok_or("image not loaded")?;
        let (sx, sy) = (w / img.w as f64, h / img.h as f64);
        let px = sx.min(sy).max(1e-6);
        Ok(pilight_core::centerline::centerline(&img.data, img.w, img.h, threshold, spur_mm / px, 0.7, |px, py| Pt::new(x + px * sx, y + py * sy)))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Trace a PNG rendered by the UI (used for text → vector outlines).
#[tauri::command]
fn trace_png(data: String, x: f64, y: f64, w: f64, h: f64, threshold: f32) -> R<Vec<Path>> {
    let img = raster::decode_gray(&b64(&data)?)?;
    Ok(trace_into_rect(&img, x, y, w, h, threshold))
}

/// Number of pages in a PDF / AI file.
#[tauri::command]
async fn pdf_page_count(path: String) -> R<usize> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = std::fs::read(&path).map_err(|e| format!("Could not open {path}: {e}"))?;
        pilight_core::import::pdf::page_count(&bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Import a DXF, PDF or AI file as vector paths (mm, design space).
#[tauri::command]
async fn import_vector(path: String, page: Option<usize>) -> R<pilight_core::import::Imported> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = std::fs::read(&path).map_err(|e| format!("Could not open {path}: {e}"))?;
        let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
        match ext.as_str() {
            "dxf" => pilight_core::import::dxf::import(&bytes),
            "pdf" | "ai" => pilight_core::import::pdf::import(&bytes, page.unwrap_or(1)),
            _ => Err(format!("Can't import .{ext} files as vectors")),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Fit smooth Bézier curves to (traced / offset / imported) polylines.
#[tauri::command]
async fn fit_curves(paths: Vec<Path>, tolerance: f64, corner_angle: f64) -> Vec<Path> {
    tauri::async_runtime::spawn_blocking(move || {
        pilight_core::fit::fit_paths(&paths, pilight_core::fit::FitOptions { tolerance, corner_angle })
    })
    .await
    .unwrap_or_default()
}

/// The eraser: for each object None when it isn't touched, else what's left of it.
#[tauri::command]
async fn erase_shapes(items: Vec<pilight_core::erase::EraseItem>, line: Vec<pilight_core::model::Pt>, width: f64) -> Result<Vec<Option<pilight_core::erase::Erased>>, String> {
    tauri::async_runtime::spawn_blocking(move || pilight_core::erase::erase(&items, &line, width, true)).await.map_err(|e| e.to_string())
}

#[tauri::command]
fn boolean_op(items: Vec<Vec<Path>>, op: pilight_core::shapes::BoolOp) -> Vec<Path> {
    pilight_core::shapes::boolean(&items, op)
}

/// Font families installed on this computer, sorted, for the text tool.
/// Names starting with "." are the system's private UI fonts. Read once
/// (started at launch, so the list is usually ready before anyone asks).
fn font_names() -> &'static Vec<String> {
    static CACHE: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| {
        let mut db = fontdb::Database::new();
        db.load_system_fonts();
        let mut names: Vec<String> = db
            .faces()
            .filter_map(|f| f.families.first().map(|(n, _)| n.clone()))
            .filter(|n| !n.starts_with('.') && !n.is_empty())
            .collect();
        names.sort_by_key(|n| n.to_lowercase());
        names.dedup();
        names
    })
}

#[tauri::command]
async fn system_fonts() -> Vec<String> {
    tauri::async_runtime::spawn_blocking(|| font_names().clone()).await.unwrap_or_default()
}

/// Redraw the menu icons for a light or dark appearance (only if it changed).
fn set_menu_theme<R: tauri::Runtime>(app: &tauri::AppHandle<R>, dark: bool) {
    if icons::DARK.swap(dark, std::sync::atomic::Ordering::Relaxed) == dark {
        return;
    }
    if let Ok(m) = menu::build(app) {
        let _ = app.set_menu(m);
        let _ = app.run_on_main_thread(menu_images::show_in_menu_bar);
        let _ = app.run_on_main_thread(menu_images::tidy_edit_menu);
    }
}

/// PiLight's or LightBurn's keyboard shortcuts (Preferences): rebuild the menu if it changed.
#[tauri::command]
fn set_shortcut_style(app: tauri::AppHandle, lightburn: bool) {
    if menu::LIGHTBURN.swap(lightburn, std::sync::atomic::Ordering::Relaxed) == lightburn {
        return;
    }
    if let Ok(m) = menu::build(&app) {
        let _ = app.set_menu(m);
        let _ = app.run_on_main_thread(menu_images::show_in_menu_bar);
        let _ = app.run_on_main_thread(menu_images::tidy_edit_menu);
    }
}

/// The user's own keyboard shortcuts (Preferences ▸ Customize Shortcuts), command id → key ("" = none): rebuilds
/// the menus.
#[tauri::command]
fn set_custom_keys(app: tauri::AppHandle, keys: std::collections::HashMap<String, String>) {
    {
        let mut k = menu::CUSTOM_KEYS.lock().unwrap();
        if k.as_ref() == Some(&keys) {
            return;
        }
        *k = Some(keys);
    }
    if let Ok(m) = menu::build(&app) {
        let _ = app.set_menu(m);
        let _ = app.run_on_main_thread(menu_images::show_in_menu_bar);
        let _ = app.run_on_main_thread(menu_images::tidy_edit_menu);
    }
}

/// Customize Shortcuts open (`paused`): the menus lose their keys, so the keys pressed reach its window; rebuilds them.
#[tauri::command]
fn pause_menu_keys(app: tauri::AppHandle, paused: bool) {
    if menu::KEYS_PAUSED.swap(paused, std::sync::atomic::Ordering::Relaxed) == paused {
        return;
    }
    if let Ok(m) = menu::build(&app) {
        let _ = app.set_menu(m);
        let _ = app.run_on_main_thread(menu_images::show_in_menu_bar);
        let _ = app.run_on_main_thread(menu_images::tidy_edit_menu);
    }
}

/// Every menu item that can take a shortcut: (id, label, its key in the current style, "" for none).
#[tauri::command]
fn menu_items() -> Vec<(String, String, String)> {
    menu::MENU_ITEMS.lock().unwrap().clone()
}

/// The interface language's text (English → translation) for the native menus and the View ▸ Language
/// choices (id, label, ticked; id "-" is a separator); rebuilds the menus.
#[tauri::command]
fn set_language(app: tauri::AppHandle, strings: std::collections::HashMap<String, String>, menu: Vec<(String, String, bool)>) {
    *menu::STRINGS.lock().unwrap() = Some(strings);
    *menu::LANG_MENU.lock().unwrap() = menu;
    if let Ok(m) = menu::build(&app) {
        let _ = app.set_menu(m);
        let _ = app.run_on_main_thread(menu_images::show_in_menu_bar);
        let _ = app.run_on_main_thread(menu_images::tidy_edit_menu);
    }
}

/// Start PiLight again (after choosing another language).
#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    // restarting from a command skips the exit event
    end_all_sessions(&app.state::<AppState>());
    app.restart();
}

/// The menus' keyboard shortcuts, for the Keyboard Shortcuts window.
#[tauri::command]
fn menu_shortcuts() -> Vec<(String, String, String)> {
    menu::SHORTCUTS.lock().unwrap().clone()
}

#[tauri::command]
fn clean_paths(paths: Vec<Path>, op: String, tolerance: f64) -> R<(Vec<Path>, pilight_core::cleanup::CleanReport)> {
    match op.as_str() {
        "join" => Ok(pilight_core::cleanup::join(&paths, tolerance)),
        "dedupe" => Ok(pilight_core::cleanup::dedupe(&paths, tolerance)),
        _ => Err(format!("unknown clean-up '{op}'")),
    }
}

#[tauri::command]
fn barcode_paths(spec: pilight_core::barcode::BarcodeSpec) -> R<Vec<Path>> {
    pilight_core::barcode::paths(&spec)
}

#[tauri::command]
async fn nest_parts(parts: Vec<Vec<Path>>, options: pilight_core::nest::NestOptions) -> R<Vec<Option<pilight_core::nest::Placement>>> {
    tauri::async_runtime::spawn_blocking(move || pilight_core::nest::nest(&parts, &options)).await.map_err(|e| e.to_string())
}

/// The newest search for a better nesting that was told to stop (they're numbered by the time they began).
static NEST_STOPPED: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Look for tighter layouts than `from` (what `nest_parts` or this gave before) until `nest_stop`, sending each one found.
#[tauri::command]
async fn nest_improve(parts: Vec<Vec<Path>>, options: pilight_core::nest::NestOptions, from: Vec<Option<pilight_core::nest::Placement>>, run: u64, better: tauri::ipc::Channel<Vec<Option<pilight_core::nest::Placement>>>) -> R<()> {
    use std::sync::atomic::Ordering;
    let go = move || NEST_STOPPED.load(Ordering::Relaxed) < run;
    tauri::async_runtime::spawn_blocking(move || pilight_core::nest::improve(&parts, &options, Some(&from), go, |r| { let _ = better.send(r); })).await.map_err(|e| e.to_string())
}

#[tauri::command]
fn nest_stop(run: u64) {
    NEST_STOPPED.fetch_max(run, std::sync::atomic::Ordering::Relaxed);
}

/// The Offset form: each object outward, inward or both ways.
#[tauri::command]
async fn offset_items(items: Vec<Vec<Path>>, options: pilight_core::shapes::OffsetOptions) -> R<pilight_core::shapes::OffsetResult> {
    tauri::async_runtime::spawn_blocking(move || pilight_core::shapes::offset_items(&items, &options)).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn generate(state: State<'_, AppState>, doc: Doc, machine: Machine) -> R<pilight_core::Output> {
    let images = state.images.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store = images.lock().unwrap();
        pilight_core::generate(&doc, &machine, &store)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The job as a simulation of this laser takes it (plain GRBL G-code, whatever the laser itself is sent).
#[tauri::command]
async fn simulated_gcode(state: State<'_, AppState>, doc: Doc, machine: Machine) -> R<String> {
    let images = state.images.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store = images.lock().unwrap();
        pilight_core::simulated_gcode(&doc, &machine, &store)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Save Machine Code for a laser whose jobs are binary: the job as the laser's plug-in writes it (a Ruida's `.rd`).
#[tauri::command]
async fn save_machine_file(state: State<'_, AppState>, path: String, doc: Doc, machine: Machine) -> R<()> {
    let images = state.images.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store = images.lock().unwrap();
        let job = pilight_core::plan::plan(&doc, &machine, &store)?;
        let bytes = match pilight_core::plugin::plugin_for(&machine).emit(&job, &machine)? {
            pilight_core::output::Payload::Text(t) => t.into_bytes(),
            pilight_core::output::Payload::Binary(b) => b,
        };
        std::fs::write(&path, bytes).map_err(|e| format!("Could not save {path}: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Build the xTool V2 job file (`PROCESSING.zip`) and queue it to the connected
/// X1/M2/… session, which pairs (button press) and uploads it.
#[tauri::command]
async fn send_xtool_v2_job(app: tauri::AppHandle, state: State<'_, AppState>, session: u64, doc: Doc, machine: Machine, thickness: f64) -> R<()> {
    if let Some(why) = pilight_core::plugin::plugin_for(&machine).no_rotary(&machine) {
        return Err(why);
    }
    let images = state.images.clone();
    // fill and image layers faster than the X1 scans run at its top speed, as in xTool Studio
    // lasers on P-series rules (P3) have their own raster rules, applied by the planner (`xtool_p3`)
    let p_series = pilight_core::xtool_p3::p_series_rules(&machine);
    let xtool = pilight_core::plugin::plugin_for(&machine).id() == "xtool-v2";
    let capped = xtool && !p_series && machine.motion == pilight_core::machine::Motion::Gantry && doc.layers.iter().any(|l| {
        l.burns() && pilight_core::xtool_v2::x1_layer_for_job(l).speed < l.speed
    });
    if capped {
        session::emit_for(
            &app,
            session,
            "laser-console",
            session::ConsoleMsg {
                dir: "info",
                text: format!("Fill and image layers run at most {} mm/s on this laser (as in xTool Studio).", pilight_core::xtool_v2::X1_MAX_RASTER_SPEED),
            },
        );
    }
    let (job, machine) = tauri::async_runtime::spawn_blocking(move || -> R<_> {
        let store = images.lock().unwrap();
        // planned as the preview is: the laser's plug-in applies its speed cap and run-ups (before 2026-12-06 the X1
        // rule was also applied here first, so with Overscan in % the preview's run-ups differed from the job's)
        let job = pilight_core::plan::plan(&doc, &machine, &store)?;
        Ok((job, machine))
    })
    .await
    .map_err(|e| e.to_string())??;
    // the machine files engraving jobs (fill, image) as GRAVE and cuts as CUTTING
    let task_id = xtool::v2::task_id(machine.watts).replace("VECTOR_CUTTING", pilight_core::xtool_v2::job_kind(&job));
    send(&state, session, Cmd::JobV2(Box::new(job), Box::new(machine), thickness, task_id))
}

/// xTool V2: measure the material height with the red dot at a design point
/// (the target on the canvas).
#[tauri::command]
fn measure_xtool_height(state: State<'_, AppState>, session: u64, x: f64, y: f64, machine: Machine, how: session::MeasureHow) -> R<()> {
    let (mx, my) = machine.to_machine(x, y);
    send(&state, session, Cmd::Measure { x: mx, y: my, bed_w: machine.bed_w, bed_h: machine.bed_h, how })
}

/// xTool V2: take a photo with a machine camera; the result arrives as an
/// `xtool-photo` event.
#[tauri::command]
fn xtool_camera_snap(state: State<'_, AppState>, session: u64, camera: String, thickness: Option<f64>) -> R<()> {
    send(&state, session, Cmd::CameraSnap(camera, thickness.unwrap_or(0.0)))
}

/// The user answered a prompt about the laser (e.g. "the lid is open").
#[tauri::command]
fn laser_prompt_ok(state: State<'_, AppState>, session: u64) -> R<()> {
    send(&state, session, Cmd::PromptOk)
}

/// Turn the rotary by motor steps (galvo cards: Test rotation), laser off.
#[tauri::command]
fn rotary_turn(state: State<'_, AppState>, session: u64, steps: i64, per_rotation: f64) -> R<()> {
    send(&state, session, Cmd::RotaryTurn(steps, per_rotation))
}

/// xTool V2: move the head over a design point (laser off) and take a close-up with the
/// head camera; the result arrives as an `xtool-photo` event with camera "near".
#[tauri::command]
fn xtool_look_at(state: State<'_, AppState>, session: u64, x: f64, y: f64, machine: Machine) -> R<()> {
    let (mx, my) = machine.to_machine(x, y);
    send(&state, session, Cmd::LookAt { x: mx, y: my, bed_w: machine.bed_w, bed_h: machine.bed_h })
}

/// xTool V2: red-dot survey at design points (x, y mm) with the image position
/// the camera model expects for each (px); the result arrives as an
/// `xtool-learn` event.
#[tauri::command]
fn xtool_camera_learn(state: State<'_, AppState>, session: u64, machine: Machine, points: Vec<(f64, f64, f64, f64)>) -> R<()> {
    send(&state, session, Cmd::LearnCamera(Box::new(machine), points))
}

#[tauri::command]
fn write_text_file(path: String, contents: String) -> R<()> {
    std::fs::write(&path, contents).map_err(|e| format!("Could not save {path}: {e}"))
}

fn library_path(app: &AppHandle) -> R<std::path::PathBuf> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    Ok(dir.join("materials.json"))
}

/// The material library JSON, or "" if none has been saved yet.
#[tauri::command]
fn library_load(app: AppHandle) -> R<String> {
    let p = library_path(&app)?;
    match std::fs::read_to_string(&p) {
        Ok(s) => Ok(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("Could not read {}: {e}", p.display())),
    }
}

/// Save atomically (write temp, then rename) and keep the previous file as .bak.
#[tauri::command]
fn library_save(app: AppHandle, json: String) -> R<String> {
    let p = library_path(&app)?;
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| format!("Could not save the material library: {e}"))?;
    if p.exists() {
        let _ = std::fs::copy(&p, p.with_extension("json.bak"));
    }
    std::fs::rename(&tmp, &p).map_err(|e| format!("Could not save the material library: {e}"))?;
    Ok(p.display().to_string())
}

fn appdata_file(app: &AppHandle, name: &str) -> R<std::path::PathBuf> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.') || name.contains("..") {
        return Err(format!("bad settings file name {name}"));
    }
    Ok(library_path(app)?.with_file_name(name))
}

/// Small JSON settings files in the app data folder ("" if missing).
#[tauri::command]
fn appdata_load(app: AppHandle, name: String) -> R<String> {
    let p = appdata_file(&app, &name)?;
    match std::fs::read_to_string(&p) {
        Ok(s) => Ok(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("Could not read {}: {e}", p.display())),
    }
}

/// Open a web page in the user's browser (https only).
#[tauri::command]
fn open_url(url: String) -> R<()> {
    if !url.starts_with("https://") {
        return Err("Only https:// links can be opened".into());
    }
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg(&url).spawn();
    // rundll32 copes with & in the URL, unlike `cmd /c start`
    #[cfg(target_os = "windows")]
    let r = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", &url]).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let r = std::process::Command::new("xdg-open").arg(&url).spawn();
    r.map(|_| ()).map_err(|e| e.to_string())
}

/// The operating system and its version, for bug reports.
#[tauri::command]
fn os_version() -> String {
    laserlink::os_version()
}

#[tauri::command]
fn appdata_save(app: AppHandle, name: String, json: String) -> R<()> {
    let p = appdata_file(&app, &name)?;
    let tmp = p.with_extension("tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

/// The folder people put their own UI themes in (made if missing).
fn themes_dir(app: &AppHandle) -> R<std::path::PathBuf> {
    let d = app.path().app_data_dir().map_err(|e| e.to_string())?.join("themes");
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

/// Every *.json theme file: (file name, contents), sorted by name.
#[tauri::command]
fn themes_list(app: AppHandle) -> R<Vec<(String, String)>> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(themes_dir(&app)?).map_err(|e| e.to_string())?.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()).map(|x| x.eq_ignore_ascii_case("json")) != Some(true) {
            continue;
        }
        if let Ok(text) = std::fs::read_to_string(&p) {
            out.push((e.file_name().to_string_lossy().into_owned(), text));
        }
    }
    out.sort_by_key(|(f, _)| f.to_lowercase());
    Ok(out)
}

/// Write a theme file (a starting point to edit); returns its full path.
#[tauri::command]
fn themes_save(app: AppHandle, file: String, json: String) -> R<String> {
    let safe: String = file.chars().map(|c| if c.is_alphanumeric() || " -_().".contains(c) { c } else { '_' }).collect();
    let p = themes_dir(&app)?.join(safe);
    std::fs::write(&p, json).map_err(|e| e.to_string())?;
    Ok(p.to_string_lossy().into_owned())
}

/// Delete one of your theme files.
#[tauri::command]
fn themes_delete(app: AppHandle, file: String) -> R<()> {
    if file.contains('/') || file.contains('\\') || file.starts_with('.') {
        return Err("Not a theme file name".into());
    }
    std::fs::remove_file(themes_dir(&app)?.join(file)).map_err(|e| e.to_string())
}

/// Show the themes folder in Finder / Explorer / the file manager.
#[tauri::command]
fn themes_reveal(app: AppHandle) -> R<()> {
    let d = themes_dir(&app)?;
    #[cfg(target_os = "macos")]
    let cmd = "open";
    #[cfg(target_os = "windows")]
    let cmd = "explorer";
    #[cfg(all(unix, not(target_os = "macos")))]
    let cmd = "xdg-open";
    std::process::Command::new(cmd).arg(&d).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// The folder icon sets live in: one folder per set, an SVG file per icon named by its id (`file.save.svg`).
fn icons_dir(app: &AppHandle) -> R<std::path::PathBuf> {
    let d = app.path().app_data_dir().map_err(|e| e.to_string())?.join("icons");
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

/// A set's or an icon's name as given, if it's safe as one file or folder name.
fn plain_name(n: &str) -> R<&str> {
    let n = n.trim();
    if n.is_empty() || n.starts_with('.') || n.contains(['/', '\\', ':']) || n.len() > 120 {
        return Err(format!("Not a usable name: {n}"));
    }
    Ok(n)
}

/// The icon sets: their folder names, A–Z.
#[tauri::command]
fn icon_sets_list(app: AppHandle) -> R<Vec<String>> {
    let mut out: Vec<String> = std::fs::read_dir(icons_dir(&app)?)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !n.starts_with('.'))
        .collect();
    out.sort_by_key(|n| n.to_lowercase());
    Ok(out)
}

/// One set's icons: (id, SVG text) for each `<id>.svg` up to 256 KB.
#[tauri::command]
fn icon_set_read(app: AppHandle, name: String) -> R<Vec<(String, String)>> {
    let d = icons_dir(&app)?.join(plain_name(&name)?);
    let mut out = Vec::new();
    for e in std::fs::read_dir(&d).map_err(|e| e.to_string())?.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()).map(|x| x.eq_ignore_ascii_case("svg")) != Some(true) {
            continue;
        }
        if e.metadata().map(|m| m.len() > 256 * 1024).unwrap_or(true) {
            continue;
        }
        if let (Some(id), Ok(text)) = (p.file_stem().and_then(|x| x.to_str()), std::fs::read_to_string(&p)) {
            out.push((id.to_string(), text));
        }
    }
    Ok(out)
}

/// Write one icon into a set (made if missing): `svg` is the file's text, or `from` a file to copy in.
#[tauri::command]
fn icon_set_write(app: AppHandle, name: String, id: String, svg: Option<String>, from: Option<String>) -> R<()> {
    let d = icons_dir(&app)?.join(plain_name(&name)?);
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    let text = match (svg, from) {
        (Some(t), _) => t,
        (None, Some(f)) => {
            if std::fs::metadata(&f).map(|m| m.len() > 256 * 1024).unwrap_or(false) {
                return Err("That SVG file is too big for an icon (over 256 KB)".into());
            }
            std::fs::read_to_string(&f).map_err(|e| e.to_string())?
        }
        _ => return Err("No icon given".into()),
    };
    std::fs::write(d.join(format!("{}.svg", plain_name(&id)?)), text).map_err(|e| e.to_string())
}

/// Take one icon out of a set, so PiLight's own shows again.
#[tauri::command]
fn icon_set_remove(app: AppHandle, name: String, id: String) -> R<()> {
    let p = icons_dir(&app)?.join(plain_name(&name)?).join(format!("{}.svg", plain_name(&id)?));
    match std::fs::remove_file(&p) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// Show the icons folder, or one set's folder, in Finder / Explorer / the file manager.
#[tauri::command]
fn icons_reveal(app: AppHandle, name: Option<String>) -> R<()> {
    let mut d = icons_dir(&app)?;
    if let Some(n) = name.filter(|n| !n.is_empty()) {
        let s = d.join(plain_name(&n)?);
        if s.is_dir() {
            d = s;
        }
    }
    #[cfg(target_os = "macos")]
    let cmd = "open";
    #[cfg(target_os = "windows")]
    let cmd = "explorer";
    #[cfg(all(unix, not(target_os = "macos")))]
    let cmd = "xdg-open";
    std::process::Command::new(cmd).arg(&d).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// The icon set in use (id → whole SVG) and the line weight, for the native menus; rebuilds them if it changed.
#[tauri::command]
fn set_menu_icons(app: AppHandle, icons: std::collections::HashMap<String, String>, weight: f32) {
    if !icons::set_custom(icons, weight) {
        return;
    }
    if let Ok(m) = menu::build(&app) {
        let _ = app.set_menu(m);
        let _ = app.run_on_main_thread(menu_images::show_in_menu_bar);
        let _ = app.run_on_main_thread(menu_images::tidy_edit_menu);
    }
}

/// Show a file selected in Finder / Explorer (or its folder in the file manager).
#[tauri::command]
fn reveal_file(path: String) -> R<()> {
    let p = std::path::Path::new(&path);
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg("-R").arg(p).spawn();
    #[cfg(target_os = "windows")]
    let r = std::process::Command::new("explorer").arg(format!("/select,{}", p.display())).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let r = std::process::Command::new("xdg-open").arg(p.parent().unwrap_or(p)).spawn();
    r.map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_file_b64(path: String) -> R<String> {
    let b = std::fs::read(&path).map_err(|e| format!("Could not open {path}: {e}"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(b))
}

#[tauri::command]
fn write_file_b64(path: String, b64: String) -> R<()> {
    let b = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()).map_err(|e| e.to_string())?;
    std::fs::write(&path, b).map_err(|e| format!("Could not save {path}: {e}"))
}

#[tauri::command]
fn read_text_file(path: String) -> R<String> {
    std::fs::read_to_string(&path).map_err(|e| format!("Could not open {path}: {e}"))
}

// ------------------------------------------------------------------ laser

#[tauri::command]
fn list_ports() -> Vec<laserlink::serialports::PortInfo> {
    laserlink::serialports::list()
}

/// Linux: why no USB serial port shows for a plugged-in laser, when PiLight can tell ("brltty", "dialout").
#[tauri::command]
fn serial_port_hint() -> Option<String> {
    laserlink::serialports::linux_hint()
}

/// The Virtual Laser in a window of its own: opened, or brought to the front.
/// It runs the same app page, which sees the window's label and shows only the virtual laser;
/// the main window feeds it the laser and the job.
#[tauri::command]
async fn open_sim_window(app: AppHandle) -> R<()> {
    if let Some(w) = app.get_webview_window("sim") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    let b = tauri::WebviewWindowBuilder::new(&app, "sim", tauri::WebviewUrl::App("index.html".into()))
        .title("Virtual Laser") // then the laser's name (SimWindow.tsx)
        .inner_size(960.0, 720.0)
        .min_inner_size(480.0, 360.0)
        // hidden while its tab is in the back, it must go on taking the burns
        .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled);
    // it stays in front of the main window (the main window owns it; macOS: `keep_sim_in_front`)
    #[cfg(not(target_os = "macos"))]
    let b = match app.get_webview_window("main") {
        Some(main) => b.parent(&main).map_err(|e| e.to_string())?,
        None => b,
    };
    let w = b.build().map_err(|e| e.to_string())?;
    // Windows / Linux put the app menu on every window: the virtual laser window doesn't need one
    #[cfg(not(target_os = "macos"))]
    let _ = w.remove_menu();
    #[cfg(target_os = "macos")]
    let _ = w;
    Ok(())
}

/// The Virtual Laser window, if it's showing, floats above the main window while PiLight is the app in use, so it doesn't
/// get lost behind (the user, 2026-12-12); with another app in use it's an ordinary window just in front of PiLight's, and
/// doesn't cover that app. A window level, not putting it back in front each time: every click on the main window raises
/// that one, also when it has the keyboard already and no event says so (Pause hid the Virtual Laser). Not a child window:
/// macOS moves those along with their parent, and lets go of them when they're hidden. Main thread only.
#[cfg(target_os = "macos")]
fn keep_sim_in_front(app: &AppHandle) {
    use objc2::{class, msg_send, runtime::AnyObject};
    let (Some(main), Some(sim)) = (app.get_webview_window("main"), app.get_webview_window("sim")) else { return };
    let Ok(win) = sim.ns_window() else { return };
    let win = win as *mut AnyObject;
    const NORMAL: isize = 0; // NSNormalWindowLevel
    const FLOATING: isize = 3; // NSFloatingWindowLevel
    // SAFETY: a live NSWindow and the shared NSApplication, on the main thread (window events, run_on_main_thread)
    let changed = unsafe {
        let ns_app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        let active: bool = msg_send![ns_app, isActive];
        let want = if active { FLOATING } else { NORMAL };
        let level: isize = msg_send![win, level];
        if level != want {
            let _: () = msg_send![win, setLevel: want];
        }
        level != want
    };
    // a new level puts it in front of all windows there, other apps' too; ordering a hidden window would bring it back
    if changed && sim.is_visible().unwrap_or(false) {
        order_sim_in_front(&main, &sim);
    }
}

/// Show `sim` just in front of `main`, without taking the keyboard. Main thread only.
#[cfg(target_os = "macos")]
fn order_sim_in_front(main: &tauri::WebviewWindow, sim: &tauri::WebviewWindow) {
    use objc2::{msg_send, runtime::AnyObject};
    if sim.is_minimized().unwrap_or(true) {
        return; // it stays in the Dock
    }
    let (Ok(main), Ok(sim)) = (main.ns_window(), sim.ns_window()) else { return };
    const ABOVE: isize = 1; // NSWindowAbove
    // SAFETY: both are live NSWindows, and this runs on the main thread (window events, run_on_main_thread)
    unsafe {
        let n: isize = msg_send![main as *mut AnyObject, windowNumber];
        let _: () = msg_send![sim as *mut AnyObject, orderWindow: ABOVE, relativeTo: n];
    }
}

/// The Virtual Laser window, if open, shows only while its tab is in front and connected; hidden, it keeps what it
/// burned. Coming back, it leaves the keyboard with the main window. (Not async: it runs on the main thread.)
#[tauri::command]
fn set_sim_visible(app: AppHandle, visible: bool) {
    let Some(sim) = app.get_webview_window("sim") else { return };
    if !visible {
        let _ = sim.hide();
        return;
    }
    let Some(main) = app.get_webview_window("main") else { return };
    #[cfg(target_os = "macos")]
    order_sim_in_front(&main, &sim);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = sim.show();
        let _ = main.set_focus();
    }
}

/// The main window's first-start size (the user, 2026-12-05): 1280 × 1240 (also in tauri.conf.json), or as much
/// as the screen has room for, whichever is less.
const DEFAULT_WINDOW: (f64, f64) = (1280.0, 1240.0);

/// The main window at its default size, fitted to the screen it's on (its usable area, less the title bar and
/// borders), and centered.
fn fit_default_window(w: &tauri::WebviewWindow) {
    let (mut width, mut height) = DEFAULT_WINDOW;
    if let Ok(Some(m)) = w.current_monitor() {
        let k = m.scale_factor();
        let area = m.work_area().size.to_logical::<f64>(k);
        // room the title bar and borders take: the outer size less the inner one
        let (dw, dh) = match (w.outer_size(), w.inner_size()) {
            (Ok(o), Ok(i)) => {
                let (o, i) = (o.to_logical::<f64>(k), i.to_logical::<f64>(k));
                ((o.width - i.width).max(0.0), (o.height - i.height).max(0.0))
            }
            _ => (0.0, 0.0),
        };
        width = width.min(area.width - dw);
        height = height.min(area.height - dh);
    }
    let _ = w.set_size(tauri::LogicalSize::new(width, height));
    let _ = w.center();
}

/// Preferences ▸ Reset to Defaults: the main window back to its first-start size, centered. The window-state
/// plugin saves it like any other size when it closes.
#[tauri::command]
fn reset_main_window(app: AppHandle) {
    let Some(w) = app.get_webview_window("main") else { return };
    let _ = w.set_fullscreen(false);
    let _ = w.unmaximize();
    fit_default_window(&w);
}

/// What loading a manufacturer's EZCAD settings gave: the galvo settings, the work area, what was read, and the
/// corrections file it names (with where it is, if it's next to it).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct MakerGalvo {
    galvo: pilight_core::machine::GalvoSettings,
    work_area: Option<(f64, f64)>,
    found: Vec<String>,
    cor_name: Option<String>,
    cor_path: Option<String>,
}

/// Laser Settings ▸ Advanced ▸ Manufacturer's settings, step 1: read an EZCAD `markcfg` file (from the manufacturer's USB
/// stick or download) and EZCAD.CFG's work area. The corrections file is step 2 (`jcz_load_cor`): the user
/// chooses it, PiLight only suggests the one the settings name. Nothing on the laser changes.
#[tauri::command]
fn jcz_load_settings(path: String, galvo: pilight_core::machine::GalvoSettings) -> R<MakerGalvo> {
    use pilight_core::jcz::{workspace, MarkCfg};
    let p = std::path::Path::new(&path);
    let bytes = std::fs::read(p).map_err(|e| format!("Couldn't read {path}: {e}"))?;
    // EZCAD writes these in the Windows code page; the values PiLight needs are plain ASCII
    let text: String = bytes.iter().map(|&b| b as char).collect();
    let cfg = MarkCfg::parse(&text)?;
    let mut found = vec![format!("lens field {} mm", cfg.field_size)];
    let dirs: Vec<&std::path::Path> = p.ancestors().skip(1).take(3).collect();
    let cor_path = cfg.cor_name.as_ref().and_then(|name| {
        dirs.iter().find_map(|d| {
            std::fs::read_dir(d).ok()?.flatten().map(|e| e.path()).find(|f| f.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.eq_ignore_ascii_case(name)))
        })
    });
    let work_area = dirs.iter().find_map(|d| std::fs::read(d.join("EZCAD.CFG")).ok()).and_then(|b| workspace(&b.iter().map(|&c| c as char).collect::<String>()));
    if let Some((w, h)) = work_area {
        found.push(format!("work area {w} × {h} mm"));
    }
    found.push(format!("{}–{} kHz", cfg.min_freq_khz, cfg.max_freq_khz));
    let mut g = galvo;
    let keep = g.cor.take();
    cfg.apply(&mut g, keep);
    Ok(MakerGalvo { galvo: g, work_area, found, cor_name: cfg.cor_name.clone(), cor_path: cor_path.map(|p| p.display().to_string()) })
}

/// Step 2: read a lens corrections file (EZCAD `.cor`). Says when it was made for another lens field than
/// `field_size`, but returns it anyway: the user decides.
#[tauri::command]
fn jcz_load_cor(path: String, field_size: f64) -> R<(pilight_core::jcz::CorTable, Option<String>)> {
    let t = pilight_core::jcz::CorTable::parse(&std::fs::read(&path).map_err(|e| format!("Couldn't read {path}: {e}"))?)?;
    let warn = (field_size > 0.0 && (t.field_mm() - field_size).abs() > 0.5)
        .then(|| format!("This corrections file is for a {:.0} mm lens field, but the laser's settings say {field_size} mm. It's used anyway; choose another if that's wrong.", t.field_mm()));
    Ok((t, warn))
}

/// PiLight's field calibration (with the manufacturer's table, if loaded) written as an EZCAD `.cor` file.
#[tauri::command]
fn jcz_save_cor(machine: Machine, path: String) -> R<()> {
    let t = pilight_core::jcz::cor_with_calibration(&machine)?;
    std::fs::write(&path, t.to_bytes()).map_err(|e| format!("Couldn't save {path}: {e}"))
}

/// Galvo cards plugged in on raw USB (BSL, EZCAD): found by their USB numbers, nothing opened.
#[tauri::command]
async fn find_usb_lasers() -> R<Vec<usbscan::UsbLaser>> {
    tauri::async_runtime::spawn_blocking(usbscan::find).await.map_err(|e| e.to_string())
}

/// What PiLight says about a galvo card on USB whose driver isn't written yet.
fn usb_galvo_status(controller: &str) -> R<String> {
    let what = if controller == "bsl" { "BSL galvo card" } else { "EZCAD galvo card" };
    match usbscan::find_for(controller) {
        Some(u) => Err(format!(
            "Found the {what} on USB ✓ ({}). PiLight can't run jobs on it yet: its driver is still being built. You can design and preview, and save the project for later.",
            [u.maker.as_str(), u.product.as_str()].iter().filter(|s| !s.is_empty()).cloned().collect::<Vec<_>>().join(" ")
        )),
        None => Err(format!("PiLight can't see the {what} on USB. Is the laser switched on and plugged in to this computer?")),
    }
}

/// Find my Laser: which USB ports have a laser controller on them (and its settings).
#[tauri::command]
async fn find_lasers(state: State<'_, AppState>) -> R<Vec<probe::Found>> {
    if !state.sessions.lock().unwrap().is_empty() {
        return Err("Disconnect from the laser first, so its port is free to look at.".into());
    }
    tauri::async_runtime::spawn_blocking(probe::find).await.map_err(|e| e.to_string())
}

/// Add Laser wizard: can PiLight reach the laser over this connection? (doesn't connect)
#[tauri::command]
async fn test_link(app: AppHandle, state: State<'_, AppState>, kind: String, address: String, machine: Machine) -> R<String> {
    // a network test of another laser is harmless while one is connected; a USB port (or USB xTool) is in use
    if !state.sessions.lock().unwrap().is_empty() && (kind == "serial" || linktest::is_usb(&address)) {
        return Err("PiLight is connected to a laser over USB: disconnect it first, then test.".into());
    }
    if kind == "usb-galvo" {
        // found on USB or not (the card is opened only when connecting)
        let c = if machine.controller == pilight_core::machine::Controller::Bsl { "bsl" } else { "bjjcz" };
        return match usbscan::find_for(c) {
            Some(u) => Ok(format!("Found it on USB ✓ ({} {}).", u.maker, u.product).replace("  ", " ")),
            None => usb_galvo_status(c),
        };
    }
    connlog::start(&app, 0, "Test link", &machine, &kind, &address);
    let r = tauri::async_runtime::spawn_blocking(move || linktest::test(&kind, &address, &machine)).await.map_err(|e| e.to_string())?;
    match &r {
        Ok(t) => connlog::line("·", &format!("Test link OK: {t}")),
        Err(e) => connlog::line("·", &format!("Test link failed: {e}")),
    }
    r
}

/// The USB speed a GRBL laser answers at on this port (its setting first, then the usual ones), if any.
#[tauri::command]
async fn serial_baud(state: State<'_, AppState>, port: String, baud: u32) -> R<Option<u32>> {
    if !state.sessions.lock().unwrap().is_empty() {
        return Ok(None);
    }
    Ok(tauri::async_runtime::spawn_blocking(move || probe::find_baud(&port, baud).map(|(b, _)| b)).await.map_err(|e| e.to_string())?)
}

/// Find my Laser: lasers on this computer's networks (read-only; a few seconds).
#[tauri::command]
async fn find_network_lasers() -> R<linktest::NetScan> {
    let found = tauri::async_runtime::spawn_blocking(linktest::scan_network).await.map_err(|e| e.to_string())?;
    Ok(found)
}

/// Add Laser wizard, after a failed Test link: which known connection answers at this address? (read-only)
#[tauri::command]
async fn find_link(address: String, tried: String) -> R<linktest::Found> {
    let f = tauri::async_runtime::spawn_blocking(move || linktest::investigate(&address, &tried)).await.map_err(|e| e.to_string())?;
    connlog::line("·", &format!("Looked further: {}", f.text));
    Ok(f)
}

/// Where a recording is kept until the laser test closes. While one runs its file holds the laser's tokens.
fn recordings_dir(app: &AppHandle) -> R<std::path::PathBuf> {
    let d = app.path().app_data_dir().map_err(|e| e.to_string())?.join("recordings");
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

/// Laser test: record another app (LightBurn, xTool Studio…) and the laser (`laserlink::recorder`).
#[tauri::command]
async fn recorder_start(app: AppHandle, host: String, ports: Option<Vec<u16>>, way: Option<recorder::Way>, baud: Option<u32>) -> R<String> {
    let (ports, way, baud) = (ports.unwrap_or_default(), way.unwrap_or(recorder::Way::Redirect), baud.unwrap_or(115200));
    tauri::async_runtime::spawn_blocking(move || {
        let dir = recordings_dir(&app)?;
        // an xTool on its USB cable is a network adapter of its own
        let host = if linktest::is_usb(&host) { linktest::find_xtool_usb()? } else { host };
        recorder::clear();
        recorder::start(&dir, &host, &ports, way, baud)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn recorder_stop() -> R<String> {
    tauri::async_runtime::spawn_blocking(recorder::stop).await.map_err(|e| e.to_string())?
}

/// Laser test: a step begins; what's recorded from here on belongs to it.
#[tauri::command]
fn recorder_mark(step: String) {
    recorder::mark(&step);
}

/// Laser test: the finished recording as text, step by step.
#[tauri::command]
fn recorder_text() -> String {
    recorder::last_text()
}

#[tauri::command]
fn recorder_status() -> recorder::Status {
    recorder::status()
}

#[tauri::command]
fn recorder_clear() {
    recorder::clear();
    maker_job::clear();
}

/// Laser test: fetch the last job the manufacturer's app sent to a newer xTool (it goes with the report).
#[tauri::command]
async fn maker_job_fetch(app: AppHandle, address: String, key: String) -> R<String> {
    tauri::async_runtime::spawn_blocking(move || maker_job::fetch(&app, &address, &key)).await.map_err(|e| e.to_string())?
}

/// Find my Laser: pair with a found newer xTool and read which model it says it is (nothing moves or fires).
#[tauri::command]
async fn xtool_identify(app: AppHandle, address: String) -> R<xtool_identify::Identified> {
    tauri::async_runtime::spawn_blocking(move || xtool_identify::identify(&app, &address)).await.map_err(|e| e.to_string())?
}

/// Stop waiting for the laser's button in `xtool_identify`.
#[tauri::command]
fn xtool_identify_cancel() {
    xtool_identify::CANCEL.store(true, std::sync::atomic::Ordering::SeqCst);
}

/// Laser test: start one log for the whole session (Connect and Test link add to it).
#[tauri::command]
fn connlog_begin(app: AppHandle, machine: Machine, kind: String, address: String) {
    connlog::begin_session(&app, &machine, &kind, &address);
}

/// Laser test: a step heading, an answer or a note in the session's log.
#[tauri::command]
fn connlog_mark(text: String) {
    connlog::line("##", &text);
}

#[tauri::command]
fn connlog_end() {
    connlog::end_session();
}

/// Laser test: send the report to PiLight's relay, which files it on GitHub; returns the issue's address.
#[tauri::command]
async fn send_test_report(app: AppHandle, report: serde_json::Value) -> R<String> {
    tauri::async_runtime::spawn_blocking(move || connlog::send_test_report(&app, &report)).await.map_err(|e| e.to_string())?
}

/// Can Send report send (the relay is set up in this build)?
#[tauri::command]
fn can_send_reports() -> bool {
    !connlog::relay_url().is_empty()
}

/// Laser test: save the report (results + the session's log) as a zip.
#[tauri::command]
fn save_test_report(app: AppHandle, path: String, report: serde_json::Value) -> R<()> {
    let zip = connlog::test_report(&app, &report)?;
    std::fs::write(&path, zip).map_err(|e| format!("Couldn't save the report: {e}"))
}

/// "This laser works" for an unverified catalog laser (see `connlog::send_works_report`).
#[tauri::command]
async fn send_works_report(app: AppHandle, report: serde_json::Value) -> R<String> {
    tauri::async_runtime::spawn_blocking(move || connlog::send_works_report(&app, &report)).await.map_err(|e| e.to_string())?
}

/// Help ▸ Send Feedback (see `connlog::send_feedback`).
#[tauri::command]
async fn send_feedback(app: AppHandle, report: serde_json::Value) -> R<String> {
    tauri::async_runtime::spawn_blocking(move || connlog::send_feedback(&app, &report)).await.map_err(|e| e.to_string())?
}

/// Share This Laser: send its settings to PiLight (see `connlog::send_laser_share`).
#[tauri::command]
async fn send_laser_share(app: AppHandle, report: serde_json::Value) -> R<String> {
    tauri::async_runtime::spawn_blocking(move || connlog::send_laser_share(&app, &report)).await.map_err(|e| e.to_string())?
}

/// Share This Laser: save its settings as a file instead (to email or post by hand).
#[tauri::command]
fn save_laser_share(path: String, report: serde_json::Value) -> R<()> {
    let text = serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("Couldn't save it: {e}"))
}

/// Connect a laser as connection `session` (a new number the app chose), first ending connection `replace` (the
/// tab's last one), if any. Another tab's connection to the same laser is refused.
#[tauri::command]
fn connect(app: AppHandle, state: State<AppState>, session: u64, replace: Option<u64>, kind: String, address: String, machine: Machine) -> R<u64> {
    if session == 0 {
        return Err("No connection number".into());
    }
    connlog::start(&app, session, "Connect", &machine, &kind, &address);
    let r = connect_inner(app, state, session, replace, kind, address, machine);
    if let Err(e) = &r {
        connlog::line_for(session, "·", &format!("Connect failed: {e}"));
        connlog::finish(session);
    }
    r.map(|_| session)
}

/// End laser connection `id` and wait (briefly) until it has: its "laser-closed" must arrive before a new
/// connection says it's connected, or the new one would look disconnected.
fn stop_session(state: &State<AppState>, id: u64) {
    let live = state.sessions.lock().unwrap().remove(&id);
    if let Some(live) = live {
        end_session(live);
    }
}

/// How long a session may take to leave its laser safe (`Session::close`) before PiLight goes on without it.
const CLOSE_WAIT: Duration = Duration::from_secs(5);

fn end_session(live: Live) {
    let _ = live.tx.send(Cmd::Disconnect);
    let _ = live.done.recv_timeout(CLOSE_WAIT);
}

/// PiLight is quitting or restarting: every laser's session ends as on Disconnect, so a streamed job or a looping
/// frame is stopped (lasers that run a job by themselves carry on with it). All at once, so the wait is one laser's.
fn end_all_sessions(state: &AppState) {
    let all: Vec<Live> = state.sessions.lock().unwrap().drain().map(|(_, l)| l).collect();
    for l in &all {
        let _ = l.tx.send(Cmd::Disconnect);
    }
    let until = std::time::Instant::now() + CLOSE_WAIT;
    for l in &all {
        let _ = l.done.recv_timeout(until.saturating_duration_since(std::time::Instant::now()));
    }
}

/// Run connection `id`'s session on its own thread.
fn start_session(state: &State<AppState>, id: u64, machine_id: &str, kind: &str, address: &str, speed: Arc<AtomicU64>, tx: Sender<Cmd>, run: impl FnOnce() + Send + 'static) {
    let (done_tx, done_rx) = channel();
    std::thread::spawn(move || {
        session::THIS_SESSION.with(|g| g.set(id));
        run();
        let _ = done_tx.send(());
    });
    state.sessions.lock().unwrap().insert(id, Live { tx, done: done_rx, machine_id: machine_id.into(), kind: kind.into(), address: address.into(), speed });
}

/// Whether a connection is already to this laser: the same laser from the list (over any connection, the virtual
/// laser too), or anything at the same port or address (a real laser only: each virtual laser is its own). The user:
/// "You shouldn't be able to connect the same laser in multiple laser tabs" (2026-12-07).
fn in_use(live: &std::collections::HashMap<u64, Live>, machine_id: &str, kind: &str, address: &str) -> bool {
    live.values().any(|l| {
        (!machine_id.is_empty() && l.machine_id == machine_id)
            || (kind != "virtual" && l.kind == kind && l.address.eq_ignore_ascii_case(address))
    })
}

fn connect_inner(app: AppHandle, state: State<AppState>, session: u64, replace: Option<u64>, kind: String, address: String, machine: Machine) -> R<()> {
    if let Some(old) = replace {
        stop_session(&state, old);
    }
    // the app never reuses a number; if it does (the window was reloaded), the old connection goes
    stop_session(&state, session);
    if in_use(&state.sessions.lock().unwrap(), &machine.id, &kind, &address) {
        return Err(format!("{} is already connected in another tab. Disconnect it there first.", if machine.name.is_empty() { "This laser" } else { &machine.name }));
    }
    // what's said while connecting is this connection's
    let _as = session::AsSession::new(session);
    connect::connect(app, &state, session, &kind, &address, machine)
}

fn send(state: &State<AppState>, session: u64, cmd: Cmd) -> R<()> {
    // an AI assistant at work can never fire the laser (and moves it only if allowed)
    mcp::guard(&cmd)?;
    let g = state.sessions.lock().unwrap();
    let live = g.get(&session).ok_or("Not connected to a laser")?;
    live.tx.send(cmd).map_err(|_| "Connection closed".to_string())
}

/// Off the main thread: a session stops a running job before it goes (a BSL card runs out of moves in ~2 s).
#[tauri::command]
async fn disconnect(state: State<'_, AppState>, session: u64) -> R<()> {
    let live = state.sessions.lock().unwrap().remove(&session);
    if let Some(live) = live {
        tauri::async_runtime::spawn_blocking(move || end_session(live)).await.map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn send_line(state: State<AppState>, session: u64, line: String) -> R<()> {
    send(&state, session, Cmd::Line(line))
}

#[tauri::command]
fn realtime(state: State<AppState>, session: u64, byte: u8) -> R<()> {
    send(&state, session, Cmd::Realtime(byte))
}

#[tauri::command]
fn start_job(state: State<AppState>, session: u64, gcode: String) -> R<()> {
    send(&state, session, Cmd::Job(gcode.lines().map(String::from).collect()))
}

/// xTool V2: trace a closed path (design mm) with the red dot, as xTool Studio frames.
#[tauri::command]
fn frame_xtool_v2(state: State<AppState>, session: u64, path: Vec<(f64, f64)>, machine: Machine, thickness: f64) -> R<()> {
    if let Some(why) = pilight_core::plugin::plugin_for(&machine).no_rotary(&machine) {
        return Err(why);
    }
    send(&state, session, Cmd::FrameV2(path, Box::new(machine), thickness))
}

#[tauri::command]
fn frame_job(state: State<AppState>, session: u64, gcode: String) -> R<()> {
    send(&state, session, Cmd::Frame(gcode.lines().map(String::from).collect()))
}

#[tauri::command]
fn stop_job(state: State<AppState>, session: u64) -> R<()> {
    send(&state, session, Cmd::Stop)
}

/// The virtual laser's playback speed: for connection `session` (if given) and for the next connection.
#[tauri::command]
fn set_sim_speed(state: State<AppState>, session: Option<u64>, speed: f64) {
    let v = speed.clamp(0.1, 1000.0).to_bits();
    state.sim_speed.store(v, Ordering::Relaxed);
    if let Some(live) = session.and_then(|id| state.sessions.lock().unwrap().get(&id).map(|l| l.speed.clone())) {
        live.store(v, Ordering::Relaxed);
    }
}

/// The UI tells us which dock panes are open so the View menu can tick them.
#[tauri::command]
fn set_open_panels(app: AppHandle, panes: Vec<String>) {
    menu::set_open_panes(&app, panes);
}

/// The app used to be called SME-Burn, with its data in a folder named after
/// the old identifier. On first launch as PiLight, copy anything the new
/// folder doesn't have yet (material library, machines, macros, art library,
/// job history, camera calibration, an unsaved autosave). The old folder is
/// left as it was.
fn migrate_old_data(app: &AppHandle) {
    use tauri::Manager;
    let Ok(new_dir) = app.path().app_data_dir() else { return };
    let Some(parent) = new_dir.parent() else { return };
    let old_dir = parent.join("com.stevemakeseverything.smeburn");
    let marker = new_dir.join(".migrated-from-sme-burn");
    if !old_dir.is_dir() || marker.exists() {
        return;
    }
    if std::fs::create_dir_all(&new_dir).is_err() {
        return;
    }
    if let Ok(entries) = std::fs::read_dir(&old_dir) {
        for e in entries.flatten() {
            let from = e.path();
            if !from.is_file() {
                continue;
            }
            let name = e.file_name().to_string_lossy().replace("autosave.smeb", "autosave.pilight");
            let to = new_dir.join(&name);
            if !to.exists() {
                let _ = std::fs::copy(&from, &to);
            }
        }
    }
    let _ = std::fs::write(&marker, "Settings were copied here from the SME-Burn data folder.\n");
}

fn main() {
    // `pilight --mcp`: an AI assistant's connection to the running PiLight (no window)
    if std::env::args().skip(1).any(|a| a == "--mcp") {
        std::process::exit(mcp::stdio_bridge());
    }
    // macOS 27+: keep the menu icons (it hides them otherwise)
    menu_images::force_visible();
    // no Start Dictation / Emoji & Symbols in the Edit menu
    menu_images::hide_dictation_and_emoji();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        // windows reopen where they were, at the size they were (saved in the app data folder on close);
        // not whether they're showing: the Virtual Laser window opens only when it's needed
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags({
                    use tauri_plugin_window_state::StateFlags;
                    StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN
                })
                .build(),
        )
        .setup(|app| {
            migrate_old_data(app.handle());
            // the connection log sees the xTool clients' traffic and everything shown in the Console
            xtool::trace::set(|dir, text| connlog::line(dir, text));
            recorder::set_notes(|text| connlog::line("·", text));
            // a recording left behind by a crash isn't blanked: gone
            if let Some(files) = recordings_dir(app.handle()).ok().and_then(|d| std::fs::read_dir(d).ok()) {
                files.flatten().for_each(|f| drop(std::fs::remove_file(f.path())));
            }
            // laser events are {session, data}: each goes to its connection's log
            app.listen_any("laser-console", |e| {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(e.payload()) {
                    let id = v["session"].as_u64().unwrap_or(0);
                    let dir = v["data"]["dir"].as_str().unwrap_or("");
                    connlog::line_for(id, &format!("console {dir}:"), v["data"]["text"].as_str().unwrap_or(""));
                }
            });
            app.listen_any("laser-closed", |e| {
                let id = serde_json::from_str::<serde_json::Value>(e.payload()).ok().and_then(|v| v["session"].as_u64()).unwrap_or(0);
                connlog::line_for(id, "·", "connection closed");
                connlog::finish(id);
            });
            // first start (no size saved yet): the default size, but never bigger than the screen
            let saved = app.path().app_config_dir().ok().and_then(|d| std::fs::read_to_string(d.join(".window-state.json")).ok());
            if !saved.is_some_and(|s| s.contains("\"main\"")) {
                if let Some(w) = app.get_webview_window("main") {
                    fit_default_window(&w);
                }
            }
            // menu icons drawn to suit the system's light / dark appearance
            if let Some(w) = app.get_webview_window("main") {
                if let Ok(t) = w.theme() {
                    set_menu_theme(app.handle(), t == tauri::Theme::Dark);
                }
            }
            let _ = app.run_on_main_thread(menu_images::show_in_menu_bar);
            // macOS adds AutoFill etc. to the Edit menu once the app has started: take them out then too
            let _ = app.run_on_main_thread(menu_images::tidy_edit_menu);
            let later = app.handle().clone();
            std::thread::spawn(move || {
                for wait in [1, 4] {
                    std::thread::sleep(std::time::Duration::from_secs(wait));
                    let _ = later.run_on_main_thread(menu_images::tidy_edit_menu);
                }
            });
            // read the installed fonts in the background straight away
            std::thread::spawn(|| {
                font_names();
            });
            Ok(())
        })
        .manage(AppState {
            images: Arc::new(Mutex::new(ImageStore::new())),
            sessions: Mutex::new(std::collections::HashMap::new()),
            sim_speed: AtomicU64::new(1.0f64.to_bits()),
            next_id: AtomicUsize::new(1),
        })
        .menu(menu::build)
        .on_window_event(|w, e| {
            if let tauri::WindowEvent::ThemeChanged(t) = e {
                set_menu_theme(w.app_handle(), *t == tauri::Theme::Dark);
            }
            // closing the virtual laser window only hides it, so its burns are there when it's shown again
            if let (tauri::WindowEvent::CloseRequested { api, .. }, "sim") = (e, w.label()) {
                api.prevent_close();
                let _ = w.hide();
                let _ = w.app_handle().emit_to("main", "sim-closed", ());
            }
            #[cfg(target_os = "macos")]
            if let tauri::WindowEvent::Focused(_) = e {
                // either window, coming or going: PiLight may have become, or stopped being, the app in use
                let app = w.app_handle().clone();
                keep_sim_in_front(&app);
                // again once macOS has finished switching apps
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(60));
                    let a = app.clone();
                    let _ = app.run_on_main_thread(move || keep_sim_in_front(&a));
                });
            }
            // the virtual laser window goes when the main window does
            if let tauri::WindowEvent::Destroyed = e {
                if w.label() == "main" {
                    // keep the window sizes now, not only when the app exits
                    {
                        use tauri_plugin_window_state::{AppHandleExt, StateFlags};
                        let _ = w.app_handle().save_window_state(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN);
                    }
                    if let Some(sim) = w.app_handle().get_webview_window("sim") {
                        let _ = sim.destroy();
                    }
                }
            }
        })
        .on_menu_event(|app, event| {
            let _ = app.emit("menu", event.id().0.clone());
        })
        .invoke_handler(tauri::generate_handler![
            device_index::device_index_fetch,
            device_index::device_package_fetch,
            mcp::mcp_config,
            mcp::mcp_reply,
            updater::update_check,
            indesignr::ind_jobs,
            indesignr::ind_claim,
            indesignr::ind_finish,
            indesignr::ind_file,
            indesignr::ind_bench,
            updater::update_install,
            updater::update_failed,
            galvo_cal_cmd::galvo_cal_card,
            galvo_cal_cmd::galvo_cal_sheet,
            galvo_cal_cmd::galvo_cal_photo,
            galvo_cal_cmd::galvo_cal_fit,
            galvo_cal_cmd::galvo_cal_ruler,
            open_sim_window,
            set_sim_visible,
            reset_main_window,
            min_overscan,
            find_usb_lasers,
            jcz_load_settings,
            jcz_load_cor,
            jcz_save_cor,
            send_laser_share,
            send_works_report,
            send_feedback,
            serial_baud,
            save_laser_share,
            machine_presets,
            output_drivers,
            import_image,
            trace_image,
            trace_png,
            boolean_op,
            erase_shapes,
            fit_curves,
            import_vector,
            pdf_page_count,
            offset_items,
            nest_parts,
            nest_improve,
            nest_stop,
            barcode_paths,
            clean_paths,
            menu_shortcuts,
            menu_items,
            pause_menu_keys,
            set_custom_keys,
            set_shortcut_style,
            set_language,
            restart_app,
            menu_hover::watch_menu_highlight,
            trace_centerline,
            system_fonts,
            themes_list,
            themes_save,
            themes_reveal,
            themes_delete,
            icons::menu_icon,
            icon_sets_list,
            icon_set_read,
            icon_set_write,
            icon_set_remove,
            icons_reveal,
            set_menu_icons,
            generate,
            simulated_gcode,
            save_machine_file,
            write_text_file,
            read_text_file,
            read_file_b64,
            net_camera::camera_url_photo,
            write_file_b64,
            library_load,
            library_save,
            appdata_load,
            appdata_save,
            open_url,
            os_version,
            list_ports,
            serial_port_hint,
            find_lasers,
            image_preview,
            image_auto_levels,
            test_link,
            find_link,
            laser_prompt_ok,
            rotary_turn,
            find_network_lasers,
            recorder_start,
            recorder_stop,
            recorder_mark,
            recorder_text,
            recorder_status,
            recorder_clear,
            maker_job_fetch,
            xtool_identify,
            xtool_identify_cancel,
            connect,
            disconnect,
            send_line,
            realtime,
            start_job,
            frame_job,
            frame_xtool_v2,
            stop_job,
            set_sim_speed,
            set_open_panels,
            send_xtool_v2_job,
            connlog_begin,
            connlog_mark,
            connlog_end,
            save_test_report,
            send_test_report,
            can_send_reports,
            reveal_file,
            measure_xtool_height,
            xtool_camera_snap,
            xtool_look_at,
            xtool_camera_learn,
        ])
        .build(tauri::generate_context!())
        .expect("error while running PiLight")
        .run(|app, e| {
            // however PiLight quits (its window, ⌘Q, an update), no laser is left running from it
            if let tauri::RunEvent::Exit = e {
                end_all_sessions(&app.state::<AppState>());
                // a recording still running holds the laser's tokens: ended and not kept
                let _ = recorder::stop();
                recorder::clear();
            }
        });
}

#[cfg(test)]
mod tab_tests {
    use super::*;

    fn live(machine_id: &str, kind: &str, address: &str) -> Live {
        let (tx, _) = channel();
        let (_, done) = channel();
        Live { tx, done, machine_id: machine_id.into(), kind: kind.into(), address: address.into(), speed: Arc::new(AtomicU64::new(0)) }
    }

    #[test]
    fn one_laser_connects_in_one_tab_only() {
        let mut m = std::collections::HashMap::new();
        m.insert(1, live("acmer", "serial", "/dev/cu.usbserial-10"));
        m.insert(2, live("sim-p2", "virtual", ""));
        // the same laser, over the same port or another way, or as a virtual laser
        assert!(in_use(&m, "acmer", "serial", "/dev/cu.usbserial-10"));
        assert!(in_use(&m, "acmer", "tcp", "192.168.1.20:23"));
        assert!(in_use(&m, "acmer", "virtual", ""));
        assert!(in_use(&m, "sim-p2", "virtual", ""));
        // another laser on the same port (the list has it twice)
        assert!(in_use(&m, "acmer-copy", "serial", "/DEV/cu.usbserial-10"));
        // another laser elsewhere, and another virtual laser, connect
        assert!(!in_use(&m, "x1", "xtool-v2", "192.168.1.30"));
        assert!(!in_use(&m, "f2", "virtual", ""));
        assert!(!in_use(&std::collections::HashMap::new(), "acmer", "serial", "/dev/cu.usbserial-10"));
    }
}
