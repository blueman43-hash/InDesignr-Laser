import type { Blob, DotSeen } from "./xcamAlign";
// Thin bridge to the Rust backend (Tauri commands + events).
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { CalCard, CalFit, CalPhoto, Paper, PhotoRead, RulerLengths } from "./galvoCal";
import type { MeasureHow } from "./caps";
import type { BarcodeSpec, ConsoleMsg, Doc, DriverInfo, ImageItem, LaserStatus, Layer, Machine, Output, Path, Pt, Progress } from "./types";

/** A galvo card found on raw USB (`usbscan.rs`). */
export interface UsbLaser { controller: "bsl" | "bjjcz"; name: string; maker: string; product: string; vid: number; pid: number }

export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** The assistant (MCP) server, from `mcp.rs`: running, its port, this program's path, why it couldn't start. */
export interface McpInfo { running: boolean; port: number; exe: string; error: string | null }

/** The newest release on GitHub, from `updater.rs`. */
export interface UpdateInfo { current: string; latest: string; newer: boolean; notes: string; page: string; assetId: number | null; assetName: string | null; assetSize: number; pilightLatest: string; pilightNewer: boolean }

export const api = {
  updateCheck: () => invoke<UpdateInfo>("update_check"),
  updateInstall: (assetId: number, name: string) => invoke<void>("update_install", { assetId, name }),
  /** the last update couldn't replace the app: where the new version is open ("" if gone), else null */
  updateFailed: () => invoke<string | null>("update_failed"),
  /** Preferences ▸ Assistant: switch the MCP server on / off (mcp.rs) */
  mcpConfig: (enabled: boolean, allowMotion: boolean) => invoke<McpInfo>("mcp_config", { enabled, allowMotion }),
  mcpReply: (id: number, result: unknown, error: string | null) => invoke<void>("mcp_reply", { id, result, error }),
  onUpdateProgress: (cb: (p: { done: number; total: number }) => void): Promise<UnlistenFn> => listen<{ done: number; total: number }>("update-progress", (e) => cb(e.payload)),
  presets: () => invoke<Machine[]>("machine_presets"),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  osVersion: () => invoke<string>("os_version"),
  drivers: () => invoke<DriverInfo[]>("output_drivers"),
  importImage: (data: string, id?: string) => invoke<{ id: string; w: number; h: number }>("import_image", { data, id }),
  traceImage: (imageId: string, x: number, y: number, w: number, h: number, threshold = 0.5) =>
    invoke<Path[]>("trace_image", { imageId, x, y, w, h, threshold }),
  tracePng: (data: string, x: number, y: number, w: number, h: number, threshold = 0.5) =>
    invoke<Path[]>("trace_png", { data, x, y, w, h, threshold }),
  /** The eraser: null for an object it doesn't touch, else what's left: `rest` is still that object, and each of
   *  `pieces` came apart from it. `width` in mm. */
  eraseShapes: (items: { paths: Path[]; filled: boolean; layer: string }[], line: Pt[], width: number) => invoke<({ rest: Path[]; pieces: Path[][] } | null)[]>("erase_shapes", { items, line, width }),
  booleanOp: (items: Path[][], op: "union" | "subtract" | "intersect" | "exclude") => invoke<Path[]>("boolean_op", { items, op }),
  cleanPaths: (paths: Path[], op: "join" | "dedupe", tolerance: number) =>
    invoke<[Path[], CleanReport]>("clean_paths", { paths, op, tolerance }),
  traceCenterline: (imageId: string, x: number, y: number, w: number, h: number, threshold: number, spurMm: number) =>
    invoke<Path[]>("trace_centerline", { imageId, x, y, w, h, threshold, spurMm }),
  barcodePaths: (spec: BarcodeSpec) => invoke<Path[]>("barcode_paths", { spec }),
  nestParts: (parts: Path[][], options: NestOptions) => invoke<(NestPlacement | null)[]>("nest_parts", { parts, options }),
  /** look for tighter layouts than `from` until `nestStop(run)`; `run` is the time it began. Done when it has stopped */
  nestImprove: (parts: Path[][], options: NestOptions, from: (NestPlacement | null)[], run: number, onBetter: (r: (NestPlacement | null)[]) => void) => {
    const better = new Channel<(NestPlacement | null)[]>();
    better.onmessage = onBetter;
    return invoke<void>("nest_improve", { parts, options, from, run, better });
  },
  nestStop: (run: number) => invoke<void>("nest_stop", { run }),
  /** the Offset form: each object outward, inward or both; `hasInner`: there are holes or objects inside others */
  offsetItems: (items: Path[][], options: { distance: number; outward: boolean; inward: boolean; corners: "round" | "bevel" | "sharp"; outerOnly: boolean }) =>
    invoke<{ items: { outward: Path[]; inward: Path[] }[]; hasInner: boolean }>("offset_items", { items, options }),
  pdfPageCount: (path: string) => invoke<number>("pdf_page_count", { path }),
  importVector: (path: string, page?: number) =>
    invoke<{ groups: [string, Path[]][]; widthMm: number; heightMm: number; warnings: string[] }>("import_vector", { path, page }),
  fitCurves: (paths: Path[], tolerance: number, cornerAngle = 50) => invoke<Path[]>("fit_curves", { paths, tolerance, cornerAngle }),
  /** Look Online…: PiLight's signed list of laser devices (device_index.rs); fetched only when asked */
  deviceIndexFetch: () => invoke<import("./pidev/online").OnlineIndex>("device_index_fetch"),
  /** one package from that list, checked against its listed checksum, as base64 */
  devicePackageFetch: (file: string) => invoke<string>("device_package_fetch", { file }),
  generate: (doc: Doc, machine: Machine) => invoke<Output>("generate", { doc, machine }),
  /** the job as a simulation of this laser takes it: plain GRBL G-code, whatever the laser itself is sent */
  simulatedGcode: (doc: Doc, machine: Machine) => invoke<string>("simulated_gcode", { doc, machine }),
  /** the shortest overscan the laser's driver allows at this speed (mm), or null: none */
  /** How the laser runs a layer: the speed it runs at (Overscan in % is of this) and its shortest run-up, mm. */
  layerRun: (machine: Machine, layer: Layer) => invoke<{ speed: number; minOverscan: number | null }>("min_overscan", { machine, layer }),
  /** Save Machine Code for a laser whose jobs are binary (a Ruida's .rd) */
  saveMachineFile: (path: string, doc: Doc, machine: Machine) => invoke<void>("save_machine_file", { path, doc, machine }),
  writeText: (path: string, contents: string) => invoke<void>("write_text_file", { path, contents }),
  readText: (path: string) => invoke<string>("read_text_file", { path }),
  readB64: (path: string) => invoke<string>("read_file_b64", { path }),
  /** a picture from a network camera's address, as a data URL */
  cameraUrlPhoto: (url: string) => invoke<string>("camera_url_photo", { url }),
  writeB64: (path: string, b64: string) => invoke<void>("write_file_b64", { path, b64 }),
  listPorts: () => invoke<{ name: string; desc: string; vid?: number | null; pid?: number | null }[]>("list_ports"),
  /** Linux: why no USB serial port shows for a plugged-in laser ("brltty", "dialout"), or null */
  serialPortHint: () => invoke<string | null>("serial_port_hint"),
  /** Find my Laser: USB ports with a laser controller on them, and what it said */
  testLink: (kind: string, address: string, machine: Machine) => invoke<string>("test_link", { kind, address, machine }),
  /** the USB speed a GRBL laser answers at on this port (its setting first, then the usual ones) */
  serialBaud: (port: string, baud: number) => invoke<number | null>("serial_baud", { port, baud }),
  /** Find my Laser on the network (read-only scan of this computer's networks; a few seconds) */
  /** `ruidaPortBusy`: another app holds the port Ruidas answer to, so none could be found */
  findNetworkLasers: () => invoke<{ lasers: NetLaser[]; ruidaPortBusy: boolean }>("find_network_lasers"),
  /** Pair with a found newer xTool (its button, the first time) and ask which model it is. */
  xtoolIdentify: (address: string) => invoke<XtoolIdentified>("xtool_identify", { address }),
  xtoolIdentifyCancel: () => invoke<void>("xtool_identify_cancel"),
  /** galvo cards on raw USB (BSL, EZCAD), by their USB numbers; nothing is opened */
  findUsbLasers: () => invoke<UsbLaser[]>("find_usb_lasers"),
  /** a manufacturer's EZCAD markcfg (+ EZCAD.CFG's work area) → galvo settings; reads files only */
  jczLoadSettings: (path: string, galvo: import("./types").GalvoSettings) =>
    invoke<{ galvo: import("./types").GalvoSettings; workArea: [number, number] | null; found: string[]; corName: string | null; corPath: string | null }>("jcz_load_settings", { path, galvo }),
  /** a lens corrections file (.cor): the table, and a warning if it's for another lens field */
  /** PiLight's field calibration (and the loaded .cor, if any) saved as an EZCAD .cor file */
  jczSaveCor: (machine: Machine, path: string) => invoke<void>("jcz_save_cor", { machine, path }),
  jczLoadCor: (path: string, fieldSize: number) =>
    invoke<[NonNullable<import("./types").GalvoSettings["cor"]>, string | null]>("jcz_load_cor", { path, fieldSize }),
  /** laser test: record the manufacturer's app talking to the laser (Mac; the system asks for the password) */
  /** `host`: the laser's IP, or its USB port for way "serial". `ports`: the laser's ports (xTool's when left out).
   *  way "redirect" (Mac, password), "point" (the app connects to 127.0.0.1), "serial" (the same, passed on to USB)
   *  or "ruida" (a Ruida on the network: the app's laser address set to 127.0.0.1) */
  recorderStart: (host: string, ports?: number[], way?: "redirect" | "point" | "serial" | "ruida" | "listen", baud?: number) =>
    invoke<string>("recorder_start", { host, ports, way, baud }),
  recorderStop: () => invoke<string>("recorder_stop"),
  /** a step of the laser test begins: what's recorded from here on is its */
  recorderMark: (step: string) => invoke<void>("recorder_mark", { step }),
  /** the finished recording as text, step by step */
  recorderText: () => invoke<string>("recorder_text"),
  recorderStatus: () => invoke<{ recording: boolean; connections: number; bytes: number; seconds: number; ready: boolean; listen: number | null }>("recorder_status"),
  recorderClear: () => invoke<void>("recorder_clear"),
  /** laser test: fetch the last job the manufacturer's app sent to a newer xTool (kept for the report, private values blanked) */
  makerJobFetch: (address: string, key: string) => invoke<string>("maker_job_fetch", { address, key }),
  /** after a failed Test link: which connection PiLight knows answers at this address (read-only) */
  findLink: (address: string, tried: string) => invoke<{ connKind?: string | null; text: string }>("find_link", { address, tried }),
  revealFile: (path: string) => invoke<void>("reveal_file", { path }),
  connlogBegin: (machine: Machine, kind: string, address: string) => invoke<void>("connlog_begin", { machine, kind, address }),
  connlogMark: (text: string) => invoke<void>("connlog_mark", { text }),
  connlogEnd: () => invoke<void>("connlog_end"),
  saveTestReport: (path: string, report: unknown) => invoke<void>("save_test_report", { path, report }),
  sendTestReport: (report: unknown) => invoke<string>("send_test_report", { report }),
  /** Share This Laser: send a configured laser's settings (returns the public issue's address) or save them */
  sendLaserShare: (report: unknown) => invoke<string>("send_laser_share", { report }),
  /** "This laser works": maker, model, connection → PiLight's report service; returns the public issue's address */
  sendWorksReport: (report: unknown) => invoke<string>("send_works_report", { report }),
  sendFeedback: (report: { message: string; contact?: string; laser?: string }) => invoke<string>("send_feedback", { report }),
  saveLaserShare: (path: string, report: unknown) => invoke<void>("save_laser_share", { path, report }),
  canSendReports: () => invoke<boolean>("can_send_reports"),
  imagePreview: (item: ImageItem, layer: Layer, maxDots: number, adjustedPx: number) =>
    invoke<{ dots: string; cols: number; rows: number; realCols: number; realRows: number; adjusted: string; aw: number; ah: number; histSource: number[]; histAdjusted: number[] }>(
      "image_preview", { item, layer, maxDots, adjustedPx }),
  imageAutoLevels: (imageId: string) => invoke<[number, number]>("image_auto_levels", { imageId }),
  findLasers: () => invoke<{ port: string; desc: string; baud: number; firmware: string; lines: string[] }[]>("find_lasers"),
  /** returns the new connection's number ("laser-closed" from older ones is ignored) */
  // Laser commands go to one connection: `session` is its number (`newSessionId`, one per laser tab's connection).
  /** connect as connection `session`, first ending connection `replace` (the tab's last one); returns `session` */
  connect: (session: number, replace: number | null, kind: string, address: string, machine: Machine) =>
    invoke<number>("connect", { session, replace, kind, address, machine }),
  disconnect: (session: number) => invoke<void>("disconnect", { session }),
  sendLine: (session: number, line: string) => invoke<void>("send_line", { session, line }),
  realtime: (session: number, byte: number) => invoke<void>("realtime", { session, byte }),
  startJob: (session: number, gcode: string) => invoke<void>("start_job", { session, gcode }),
  sendXtoolV2Job: (session: number, doc: Doc, machine: Machine, thickness: number) => invoke<void>("send_xtool_v2_job", { session, doc, machine, thickness }),
  xtoolCameraSnap: (session: number, camera: string, thickness?: number) => invoke<void>("xtool_camera_snap", { session, camera, thickness }),
  /** the user answered PiLight's prompt about the laser (e.g. "the lid is open") */
  laserPromptOk: (session: number) => invoke<void>("laser_prompt_ok", { session }),
  /** turn the rotary by motor steps (galvo cards), laser off */
  rotaryTurn: (session: number, steps: number, perRotation: number) =>
    invoke<void>("rotary_turn", { session, steps: Math.round(steps), perRotation }),
  xtoolLookAt: (session: number, at: { x: number; y: number }, machine: Machine) => invoke<void>("xtool_look_at", { session, x: at.x, y: at.y, machine }),
  xtoolCameraLearn: (session: number, machine: Machine, points: [number, number, number, number][]) => invoke<void>("xtool_camera_learn", { session, machine, points }),
  /** Measure the material (or focus) at a design point, the way the laser's capabilities say (`measureHow`); the
   *  result arrives as an `xtool-height` event. */
  measureHeight: (session: number, at: { x: number; y: number }, machine: Machine, how: MeasureHow) =>
    invoke<void>("measure_xtool_height", { session, x: at.x, y: at.y, machine, how }),
  stopJob: (session: number) => invoke<void>("stop_job", { session }),
  /** galvo field calibration (galvo_cal_cmd.rs) */
  galvoCalCard: (machine: Machine, paper: Paper, interval?: number) => invoke<CalCard>("galvo_cal_card", { machine, paper, interval }),
  galvoCalSheet: (paper: Paper) => invoke<string>("galvo_cal_sheet", { paper }),
  galvoCalPhoto: (path: string, machine: Machine, paper: Paper, scan = false, dpi: number | null = null) => invoke<CalPhoto>("galvo_cal_photo", { path, machine, paper, scan, dpi }),
  galvoCalFit: (machine: Machine, paper: Paper, read: PhotoRead, top: number, left: number | null) => invoke<CalFit>("galvo_cal_fit", { machine, paper, read, top, left }),
  galvoCalRuler: (machine: Machine, paper: Paper, lengths: RulerLengths) => invoke<CalFit>("galvo_cal_ruler", { machine, paper, lengths }),
  frameJob: (session: number, gcode: string) => invoke<void>("frame_job", { session, gcode }),
  frameXtoolV2: (session: number, path: [number, number][], machine: Machine, thickness: number) => invoke<void>("frame_xtool_v2", { session, path, machine, thickness }),
  /** the virtual laser's playback speed: for connection `session` (if given) and the next one */
  setSimSpeed: (speed: number, session?: number) => invoke<void>("set_sim_speed", { speed, session: session || null }),
  setOpenPanels: (panes: string[]) => invoke<void>("set_open_panels", { panes }),
  setShortcutStyle: (lightburn: boolean) => invoke<void>("set_shortcut_style", { lightburn }),
};

/** A laser event: the connection it's from (0 = none: the Add Laser wizard, the laser test) and what it says. */
function listenLaser<T>(name: string, f: (data: T, session: number) => void) {
  return listen<{ session: number; data: T }>(name, (e) => f(e.payload.data, Number(e.payload.session) || 0));
}

/** Laser events: each handler also gets the connection the event is from (`session`). */
export const events = {
  console: (f: (m: ConsoleMsg, session: number) => void) => listenLaser<ConsoleMsg>("laser-console", f),
  status: (f: (s: LaserStatus, session: number) => void) => listenLaser<LaserStatus>("laser-status", f),
  progress: (f: (p: Progress, session: number) => void) => listenLaser<Progress>("laser-progress", f),
  burns: (f: (b: number[][], session: number) => void) => listenLaser<number[][]>("laser-burns", f),
  /** a connection closed: its number */
  /** a problem to act on at the laser now (a Stop that didn't reach it) */
  alert: (f: (text: string, session: number) => void) => listenLaser<string>("laser-alert", f),
  closed: (f: (session: number) => void) => listenLaser<null>("laser-closed", (_, session) => f(session)),
  /** a job file going to the laser: "sending" (with its size), then "done" or "failed" */
  upload: (f: (u: { state: "sending" | "done" | "failed"; kb: number }, session: number) => void) =>
    listenLaser<{ state: "sending" | "done" | "failed"; kb: number }>("laser-upload", f),
  /** the connected laser says what model it is (newer xTools, after pairing) */
  model: (f: (model: string, session: number) => void) => listenLaser<string>("laser-model", f),
  /** the laser needs the user to do something (e.g. open the P3's lid for a photo) */
  prompt: (f: (p: { id: string; state: "waiting" | "done"; title?: string; text?: string }, session: number) => void) =>
    listenLaser<{ id: string; state: "waiting" | "done"; title?: string; text?: string }>("laser-prompt", f),
  /** an xTool asks the user to allow PiLight (button or on-screen prompt) */
  pairing: (f: (p: { state: "waiting" | "done" | "failed"; text: string; seconds: number }, session: number) => void) =>
    listenLaser<{ state: "waiting" | "done" | "failed"; text: string; seconds: number }>("laser-pairing", f),
  photo: (f: (m: XtoolPhoto, session: number) => void) => listenLaser<XtoolPhoto>("xtool-photo", f),
  learn: (f: (m: { dots: DotSeen[]; error: string | null; bedV: number }, session: number) => void) => listenLaser<{ dots: DotSeen[]; error: string | null; bedV: number }>("xtool-learn", f),
  height: (f: (h: { height: number | null; ok: boolean }, session: number) => void) => listenLaser<{ height: number | null; ok: boolean }>("xtool-height", f),
  menu: (f: (id: string) => void) => listen<string>("menu", (e) => f(e.payload)),
};

export type { UnlistenFn };

/** A photo from the xTool camera: saved path + marker blobs, or an error. */
export interface XtoolPhoto {
  /** "far" (lid camera) or "near" (head camera) */
  camera: string;
  path: string | null;
  error: string | null;
  blobs: Blob[];
}

export interface NestOptions {
  /** the room there is (the work area) */
  areaW: number;
  areaH: number;
  /** gap between parts */
  margin: number;
  /** how parts may turn: any angle, 90° steps, or not at all */
  style: "any" | "right" | "keep";
}

/** Rotate about the part's bounding-box center, then move. */
export interface NestPlacement {
  rotation: number;
  dx: number;
  dy: number;
}

export interface CleanReport {
  pathsBefore: number;
  pathsAfter: number;
  openBefore: number;
  openAfter: number;
  duplicatesRemoved: number;
  overlapMm: number;
}

/** What a newer xTool says it is (Rust `xtool_identify::Identified`); machineType empty if it doesn't say. */
export interface XtoolIdentified {
  machineType: string;
  deviceName: string;
  laserType: string[];
  laserPower: number[];
}

/** A laser Find my Laser found on the network (Rust `linktest::NetLaser`). */
export interface NetLaser {
  /** IP address ("usb" for an xTool on its USB cable) */
  address: string;
  connKind: "xtool-v2" | "xtool-wifi" | "aliencell" | "ruida" | "tcp";
  /** what it said it is (xTool D model, GRBL firmware); empty for newer xTools until paired */
  model: string;
  usb: boolean;
}
