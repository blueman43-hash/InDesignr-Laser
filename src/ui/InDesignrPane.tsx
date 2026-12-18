// The InDesignr pane: the workshop's laser queue, in the laser app (src/lib/indesignr.ts).
//
// Top: this laser's job, open on the canvas, with Print, Done and Put back. Below: every open job, grouped
// by what the laser must be set up for, each with Open. Setup holds the address, the laser key, this laser's
// name and who is working at it (one Save).
import { useEffect, useState } from "react";
import { usePrefs } from "../lib/prefs";
import { configured, dueState, finish, openJob, printBench, refresh, saveSetup, useInd, watchQueue, type IndJob, applyGiftBoxSettings } from "../lib/indesignr";
import { useStore } from "../lib/store";

const box: React.CSSProperties = { border: "1px solid var(--line)", borderRadius: 8, padding: "8px 10px", margin: "8px 0", background: "var(--panel)" };
const row: React.CSSProperties = { display: "flex", alignItems: "center", gap: 8, padding: "6px 0", borderTop: "1px solid var(--line)" };
const field: React.CSSProperties = { display: "grid", gap: 3, marginBottom: 8, fontSize: 12 };

const dateSaid = (d: string | null) => {
  if (!d) return "no ship-by date";
  const at = new Date(`${d}T12:00:00Z`);
  return "ship by " + at.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
};
/** late is red, due today amber (Roger, 2026-12-18: "Build 2 and 3") */
const DUE_COLOR = { late: "var(--danger)", today: "#d97706" } as const;
const DUE_BG = { late: "rgba(220, 38, 38, 0.10)", today: "rgba(217, 119, 6, 0.10)" } as const;
const since = (at: number | null) => (at ? new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "");

function Setup({ onDone }: { onDone: () => void }) {
  const p = usePrefs();
  const [url, setUrl] = useState(p.indesignrUrl);
  const [key, setKey] = useState(p.indesignrKey);
  const [laser, setLaser] = useState(p.laserName);
  const [worker, setWorker] = useState(p.workerName);
  const [autoNext, setAutoNext] = useState(p.indesignrAutoNext);
  const ready = url.trim() && key.trim() && laser.trim();
  return (
    <div style={box}>
      <b>Setup</b>
      <p className="muted-text">The laser key is made in InDesignr, Settings › Laser. It is shown once, when it is made.</p>
      <label style={field}>
        InDesignr address
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://indesignr.com" spellCheck={false} />
      </label>
      <label style={field}>
        Laser key
        <input value={key} onChange={(e) => setKey(e.target.value)} type="password" spellCheck={false} />
      </label>
      <label style={field}>
        This laser's name
        <input value={laser} onChange={(e) => setLaser(e.target.value)} placeholder="Fiber 1" />
      </label>
      <label style={field}>
        Who is working here
        <input value={worker} onChange={(e) => setWorker(e.target.value)} placeholder="Your name" />
      </label>
      <label style={{ display: "flex", gap: 6, alignItems: "center", margin: "4px 0 8px" }}>
        <input type="checkbox" checked={autoNext} onChange={(e) => setAutoNext(e.target.checked)} />
        <span>When a job is done, open the next one for the same box by itself</span>
      </label>
      <div style={{ display: "flex", gap: 6 }}>
        <button
          className="btn go"
          disabled={!ready}
          title={ready ? "" : "Fill in the address, the key and the laser's name"}
          onClick={() => {
            saveSetup({ url, key, laser, worker, autoNext });
            onDone();
          }}
        >
          Save
        </button>
        {configured() && (
          <button className="btn" onClick={onDone}>
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

function JobLine({ j, mine, busy }: { j: IndJob; mine: boolean; busy: boolean }) {
  const p = usePrefs();
  const elsewhere = j.status === "working" && j.laser !== p.laserName;
  const due = dueState(j.due);
  return (
    <div style={due === "later" ? row : { ...row, borderLeft: `4px solid ${DUE_COLOR[due]}`, paddingLeft: 6, background: DUE_BG[due] }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div>
          <b>{j.orderNumber}</b> <span className="muted-text">line {j.line} of {j.lines}</span>
        </div>
        <div style={{ fontSize: 12 }}>
          {j.setupName} × {j.qty}
          {j.kind === "box" ? <span className="muted-text"> · for {j.glassName}</span> : null}
        </div>
        {j.status === "working" ? (
          <div className="muted-text">{`Working: ${[j.laser, j.worker].filter(Boolean).join(", ")}${j.claimedAt ? ` since ${since(j.claimedAt)}` : ""}`}</div>
        ) : due === "later" ? (
          <div className="muted-text">{`${dateSaid(j.due)} · ${j.customer}`}</div>
        ) : (
          <div style={{ fontSize: 12 }}>
            <b style={{ color: DUE_COLOR[due] }}>{due === "late" ? "LATE" : "DUE TODAY"}</b>
            <span className="muted-text">{` · ${dateSaid(j.due)} · ${j.customer}`}</span>
          </div>
        )}
      </div>
      {!mine && (
        <button className="btn small" disabled={busy} onClick={() => void openJob(j)} title={elsewhere ? "Someone else has this job: you will be asked first" : "Take this job and open it on the laser"}>
          {elsewhere ? "Take over" : "Open"}
        </button>
      )}
    </div>
  );
}

export function InDesignrPane() {
  const s = useInd();
  const p = usePrefs();
  const running = useStore((st) => !!st.progress?.running);
  const [setup, setSetup] = useState(!configured());
  useEffect(() => watchQueue(), []);

  if (setup) return <div className="pane-note"><Setup onDone={() => setSetup(!configured())} /></div>;

  const cur = s.current;
  const others = s.jobs.filter((j) => !cur || j.id !== cur.job.id);
  const groups = new Map<string, IndJob[]>();
  for (const j of others) groups.set(j.setupName, [...(groups.get(j.setupName) ?? []), j]);
  const busy = s.busy !== null;

  return (
    <div className="pane-note" style={{ paddingTop: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <div style={{ flex: 1 }}>
          <b>{p.laserName}</b>
          {p.workerName ? <span className="muted-text"> · {p.workerName}</span> : null}
        </div>
        <button className="btn small" onClick={() => void refresh()} title="Read the queue again">
          Refresh
        </button>
        <button className="btn small" onClick={() => setSetup(true)}>
          Setup
        </button>
      </div>

      {s.error && <div className="muted-text" style={{ color: "var(--danger)", marginTop: 6 }}>{s.error}</div>}
      {s.note && (
        <div style={{ ...box, fontSize: 12 }} role="status">
          {s.note}
        </div>
      )}

      {cur && (
        <div style={{ ...box, borderColor: "var(--accent)" }}>
          <div className="muted-text">On this laser now</div>
          <div>
            <b>{cur.job.orderNumber}</b> line {cur.job.line} · {cur.job.setupName} × {cur.job.qty}
          </div>
          {cur.job.qty > 1 && <div className="muted-text">Burned {cur.burned} of {cur.job.qty}</div>}
          <div className="muted-text" style={{ margin: "4px 0 8px" }}>
            Frame and Start in the Job pane. When the burn finishes, the job is marked done by itself.
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button className="btn small" disabled={busy} onClick={() => void printBench(cur.job.id)} title="Open the bench sheet as a PDF, to print">
              {s.busy === `print${cur.job.id}` ? "Making…" : "Print bench sheet"}
            </button>
            <button className="btn small go" disabled={busy || running} onClick={() => void finish(true)} title="Mark it done now">
              Done
            </button>
            <button className="btn small" disabled={busy || running} onClick={() => void finish(false)} title="Give it back to the queue, for any laser">
              Put back
            </button>
          </div>
        </div>
      )}

      <div style={{ marginTop: 10 }}>
        <div className="muted-text">
          {others.length ? `Waiting: ${others.length}` : s.at ? "Nothing else is waiting for the laser." : "Reading the queue…"}
          {s.at ? ` · read ${since(s.at)}` : ""}
        </div>
        {[...groups.entries()].map(([name, jobs]) => (
          <div key={name} style={{ marginTop: 8 }}>
            <div style={{ fontWeight: 600, fontSize: 12 }}>{name}</div>
            {jobs.map((j) => (
              <JobLine key={j.id} j={j} mine={false} busy={busy || running} />
            ))}
          </div>
        ))}
      </div>

      <div style={{ marginTop: 16, paddingTop: 10, borderTop: "1px solid var(--line, #ddd)" }}>
        <button className="btn small" onClick={applyGiftBoxSettings} title="Sets the selected layer to all three gift box passes, the same as the GBX templates in LightBurn">
          Gift box settings on this layer
        </button>
        <div className="muted-text" style={{ marginTop: 4 }}>
          For a box set up by hand. Jobs from InDesignr already bring these settings.
        </div>
      </div>
    </div>
  );
}
