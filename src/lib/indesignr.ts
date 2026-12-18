// InDesignr: the workshop's laser queue, built into the laser app.
//
// Roger, 2026-12-18: "use this open source ... to build a built in system combining the helper and the
// software to integrated laser production, so we do not have two software". This module does what the
// separate "InDesignr Laser Helper" did beside LightBurn (InDesignr tools/laser-helper/helper.mjs): list
// the open laser jobs, claim one for this laser, open its LightBurn file on the canvas, print its bench
// sheet, and mark it done. The HTTPS calls are in Rust (src-tauri/src/indesignr.rs).
//
// The rules carried over from the helper, all Roger's (2026-12-05):
//  - the first laser to claim a job gets it; anyone may Take over a stuck job, after a warning;
//  - a job shows the laser's and the worker's names ("Working: Fiber 1, Maria");
//  - a change of setup (another gift box) is a manual stop: the jig and focus are set by hand;
//  - Print never prints by itself: it opens the bench sheet as a PDF to print from there;
//  - the beam is only ever started by the operator.
// New here: a job is marked done by itself when PiLight says the burn finished.

import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { useSyncExternalStore } from "react";
import { openLightBurnJob } from "./actions/lightburn";
import { onJobEnd } from "./jobLog";
import { getPrefs, setPrefs } from "./prefs";
import { getState, newId, toast, updateLayer } from "./store";
import { splitKey, toSub } from "./subLayers";
import type { Layer } from "./types";

/** One open job, as InDesignr sends it (InDesignr src/core/laser.ts `LaserJob`). */
export interface IndJob {
  id: number;
  kind: "glass" | "box";
  orderNumber: string;
  line: number;
  lines: number;
  glass: string;
  glassName: string;
  giftboxId: string | null;
  /** what the laser is set up for, and its name: `box:gbx_…`, "Black box 4×4" */
  setup: string;
  setupName: string;
  qty: number;
  file: string;
  status: "open" | "working" | "done";
  laser: string | null;
  worker: string | null;
  claimedAt: number | null;
  due: string | null;
  customer: string;
}

/** The job this laser has open on its canvas, kept across restarts. */
export interface Current {
  job: IndJob;
  /** the laser tab it was opened in: only a burn in that tab counts for it */
  tabId: string;
  /** burns finished so far, of `job.qty` */
  burned: number;
}

interface IndState {
  jobs: IndJob[];
  /** when the list was last read, ms */
  at: number;
  error: string | null;
  busy: string | null;
  current: Current | null;
  note: string | null;
}

const CURRENT_KEY = "indesignr.current";
const loadCurrent = (): Current | null => {
  try {
    const c = JSON.parse(localStorage.getItem(CURRENT_KEY) || "null");
    return c && c.job && typeof c.job.id === "number" ? c : null;
  } catch {
    return null;
  }
};

let state: IndState = { jobs: [], at: 0, error: null, busy: null, current: loadCurrent(), note: null };
const subs = new Set<() => void>();
const set = (p: Partial<IndState>) => {
  state = { ...state, ...p };
  if ("current" in p) {
    try {
      if (state.current) localStorage.setItem(CURRENT_KEY, JSON.stringify(state.current));
      else localStorage.removeItem(CURRENT_KEY);
    } catch {
      /* not remembered */
    }
  }
  subs.forEach((f) => f());
};
export const useInd = () =>
  useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => state,
  );

// ------------------------------------------------------------------ setup

export const missing = (): string[] => {
  const p = getPrefs();
  return [
    !p.indesignrUrl.trim() && "the InDesignr address",
    !p.indesignrKey.trim() && "the laser key",
    !p.laserName.trim() && "this laser's name",
  ].filter(Boolean) as string[];
};
export const configured = () => missing().length === 0;

export function saveSetup(s: { url: string; key: string; laser: string; worker: string; autoNext: boolean }) {
  setPrefs({ ...getPrefs(), indesignrUrl: s.url.trim(), indesignrKey: s.key.trim(), laserName: s.laser.trim(), workerName: s.worker.trim(), indesignrAutoNext: s.autoNext });
  void refresh();
}

const who = () => {
  const p = getPrefs();
  return { server: p.indesignrUrl, key: p.indesignrKey, laser: p.laserName.trim(), worker: p.workerName.trim() };
};

const msg = (e: unknown) => (typeof e === "string" ? e : e instanceof Error ? e.message : String(e));

// ------------------------------------------------------------------ the queue

/** The queue's order (InDesignr `queueOrder`): by setup, so a laser stays on one box as long as there is
 *  work for it, then by ship-by date, then by order and line. */
const order = (a: IndJob, b: IndJob) =>
  a.setup.localeCompare(b.setup) ||
  (a.due ?? "9999").localeCompare(b.due ?? "9999") ||
  a.orderNumber.localeCompare(b.orderNumber) ||
  a.line - b.line;

export async function refresh(): Promise<void> {
  if (!configured()) {
    set({ error: `Fill in ${missing().join(" and ")} in Setup.`, jobs: [] });
    return;
  }
  const { server, key } = who();
  try {
    const r = await invoke<{ jobs: IndJob[]; now: number }>("ind_jobs", { server, key });
    const jobs = [...r.jobs].sort(order);
    // the job open here was finished or put back elsewhere (the office's Put back, or a Take over)
    const cur = state.current;
    const gone = cur && !jobs.some((j) => j.id === cur.job.id && j.status === "working" && j.laser === who().laser);
    set({ jobs, at: Date.now(), error: null, ...(gone ? { current: null } : {}) });
  } catch (e) {
    set({ error: msg(e) });
  }
}

let timer: number | undefined;
/** Read the queue now and every 20 s while a pane wants it. Returns the stop. */
export function watchQueue(): () => void {
  void refresh();
  timer ??= window.setInterval(() => void refresh(), 20_000);
  return () => {
    window.clearInterval(timer);
    timer = undefined;
  };
}

// ------------------------------------------------------------------ actions

const label = (j: IndJob) => `${j.orderNumber} line ${j.line}${j.kind === "box" ? " gift box" : ""}`;

/** How a ship-by date stands today, on this PC's calendar: late, due today, or later. */
export function dueState(due: string | null): "late" | "today" | "later" {
  if (!due) return "later";
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const day = due.slice(0, 10);
  return day < today ? "late" : day === today ? "today" : "later";
}

/** The next job for the same box, free for this laser: the queue is in setup order, then ship-by date. */
function nextSameSetup(setup: string, after: number): IndJob | undefined {
  return state.jobs.find((j) => j.id !== after && j.setup === setup && j.status === "open");
}

/** Open a job: warn about someone else's job and a change of setup, claim it, fetch its file, put it on
 *  the canvas of this (the connected) tab. `before` goes at the front of the note (a job just done). */
export async function openJob(j: IndJob, before = ""): Promise<void> {
  const me = who();
  if (!configured()) return toast(`Fill in ${missing().join(" and ")} in Setup first.`, "error");
  if (getState().progress?.running) return toast("A job is burning. Open the next one when it has finished.", "error");

  if (j.status === "working" && j.laser !== me.laser) {
    const by = `${j.laser}${j.worker ? ` (${j.worker})` : ""}`;
    if (!(await ask(`${by} has this job. Take over only if they have stopped working on it.`, { title: "Take over this job?", kind: "warning", okLabel: "Take over", cancelLabel: "Leave it" })))
      return;
  }
  const last = getPrefs().indesignrLastSetup;
  if (last && last !== j.setup) {
    const what = j.kind === "box" ? `Set the jig and the focus for ${j.setupName}` : `Set the rotary and the focus for ${j.glassName}`;
    if (!(await ask(`This job is ${j.setupName}. The last one was set up for something else. ${what} before you start the laser.`, { title: "New setup", kind: "warning", okLabel: "It's set up", cancelLabel: "Not yet" })))
      return;
  }

  set({ busy: `open${j.id}`, note: null });
  try {
    const takeOver = j.status === "working" && j.laser !== me.laser;
    const { job } = await invoke<{ job: IndJob }>("ind_claim", { server: me.server, key: me.key, id: j.id, laser: me.laser, worker: me.worker, takeOver });
    let file: { path: string; problems: string };
    try {
      file = await invoke("ind_file", { server: me.server, key: me.key, id: j.id, name: job.file || j.file || `job-${j.id}` });
    } catch (e) {
      set({ note: `The job is yours, but its file could not be fetched: ${msg(e)}` });
      await refresh();
      return;
    }
    const replace = !!state.current || !getState().doc.items.length;
    const opened = await openLightBurnJob(file.path, `${label(job)} · ${job.setupName}`, replace);
    if (!opened) {
      set({ note: `The job is yours, but it did not open. Its file is at ${file.path}.` });
      await refresh();
      return;
    }
    setPrefs({ ...getPrefs(), indesignrLastSetup: job.setup || j.setup });
    set({
      current: { job: { ...j, ...job }, tabId: getState().tabId, burned: 0 },
      note:
        before +
        `Opened ${label(job)}: ${job.setupName}${job.qty > 1 ? ` × ${job.qty}` : ""}. Check it sits right on the box, then Frame and Start.` +
        (file.problems ? ` InDesignr noticed: ${file.problems}.` : ""),
    });
  } catch (e) {
    set({ note: msg(e) });
  } finally {
    set({ busy: null });
    await refresh();
  }
}

/** Done, or back in the queue for anyone. */
export async function finish(done: boolean): Promise<void> {
  const cur = state.current;
  if (!cur) return;
  const me = who();
  set({ busy: done ? "done" : "putback" });
  try {
    await invoke("ind_finish", { server: me.server, key: me.key, id: cur.job.id, laser: me.laser, done });
    set({ current: null, note: done ? `${label(cur.job)} is done.` : `${label(cur.job)} is back in the queue.` });
  } catch (e) {
    set({ note: msg(e), busy: null });
    await refresh();
    return;
  }
  set({ busy: null });
  await refresh();
  // the same box again: open it straight away, so a run of one box is load, Start, load, Start
  const next = done && getPrefs().indesignrAutoNext ? nextSameSetup(cur.job.setup, cur.job.id) : undefined;
  if (next && !getState().progress?.running) await openJob(next, `${label(cur.job)} is done. `);
}

export async function printBench(id: number): Promise<void> {
  const me = who();
  set({ busy: `print${id}` });
  try {
    set({ note: await invoke<string>("ind_bench", { server: me.server, key: me.key, id }) });
  } catch (e) {
    set({ note: `The bench sheet could not be made: ${msg(e)}` });
  } finally {
    set({ busy: null });
  }
}

// ------------------------------------------------------------------ done by itself

/**
 * When a burn finishes in the tab the job was opened in, count it; when every one of the job's pieces is
 * burned, mark the job done. Only "finished" counts: a stopped or failed burn leaves the job open, for the
 * operator to burn again or press Done or Put back. Call once at startup.
 */
export function initInDesignr() {
  return onJobEnd((r) => {
    const cur = state.current;
    if (r !== "finished" || !cur || getState().tabId !== cur.tabId) return;
    const burned = cur.burned + 1;
    if (burned < Math.max(1, cur.job.qty)) {
      set({ current: { ...cur, burned }, note: `Burned ${burned} of ${cur.job.qty}. Put the next one in and Start again.` });
      return;
    }
    set({ current: { ...cur, burned } });
    void finish(true);
  });
}

// ---------------------------------------------------------------- the gift box setting, in one click

/** Signature Glassware's gift box burn: LightBurn's C00 layer, all three passes (Roger's photos of LightBurn 1.4.04,
 *  2026-12-18; the same as the GBX templates in InDesignr). Box jobs from InDesignr bring it with them; this is for
 *  a box set up by hand in PiLight. The three passes are also in the Material Library as "Gift box". */
export const GIFT_BOX: [Partial<Layer>, Partial<Layer>, Partial<Layer>] = [
  { mode: "fill", speed: 1000, powerMax: 17, frequencyKhz: 80, interval: 0.025, scanAngle: 45, passes: 1, bidir: false, crosshatch: false, overscan: 0, overscanPct: undefined },
  { mode: "fill", speed: 1500, powerMax: 10, frequencyKhz: 80, interval: 0.025, scanAngle: 45, passes: 1, bidir: true, crosshatch: false, overscan: 0, overscanPct: undefined },
  { mode: "line", speed: 800, powerMax: 10, frequencyKhz: 80, passes: 1 },
];

/** Gives the selected layer (or the layer of the selected sub-layer) the gift box burn: its own settings are the
 *  first pass, and its sub-layers become the other two. */
export function applyGiftBoxSettings() {
  const st = getState();
  const [lid] = splitKey(st.activeLayerId);
  const layer = st.doc.layers.find((l) => l.id === lid);
  if (!layer) return toast("Choose a layer first, in the Layers pane.");
  const first = { ...layer, ...GIFT_BOX[0], material: undefined, cut: undefined };
  const subs = GIFT_BOX.slice(1).map((s, i) => ({ ...toSub({ ...first, ...s, subs: undefined }), id: newId("S"), name: `Sub-layer ${i + 1}`, enabled: true }));
  updateLayer(layer.id, { ...GIFT_BOX[0], material: undefined, subs });
  toast(`${layer.name} now has the gift box settings: 1000 mm/s 17%, then 1500 mm/s 10%, then the outline at 800 mm/s 10%.`);
}
