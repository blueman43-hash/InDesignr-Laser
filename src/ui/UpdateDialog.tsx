// Help ▸ Check for Updates: the newest InDesignr Laser on GitHub (blueman43-hash/InDesignr-Laser; updater.rs), what's new in it, and Install and Restart.
// Releases are on the public website repo, so it needs no GitHub account (Rust: updater.rs).
import { useEffect, useState } from "react";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { api, inTauri, type UpdateInfo } from "../lib/api";
import { getPrefs } from "../lib/prefs";
import { getState, setState, useStore } from "../lib/store";
import { Markdown } from "./Markdown";

/** what a start-up check found, so the dialog opens on it without asking GitHub again */
let found: UpdateInfo | null = null;

/** At start-up (if that's switched on): quietly ask GitHub, and open the dialog only for a newer PiLight. */
export function checkAtStart() {
  if (!inTauri) return;
  // the last update couldn't swap the app (macOS refused): say how to finish it by hand
  api.updateFailed().then((mnt) => {
    if (mnt == null) return;
    void message(
      mnt
        ? "PiLight couldn't replace itself in Applications: macOS didn't allow it. The new version is open in a Finder window: drag PiLight onto the Applications folder there, choose Replace, then open PiLight again."
        : "PiLight couldn't replace itself in Applications: macOS didn't allow it. Download the new version from the release page and drag PiLight onto Applications, choosing Replace.",
      { title: "Update not finished", kind: "warning" },
    );
  }).catch(() => {});
  if (!getPrefs().checkUpdatesOnStart) return;
  setTimeout(async () => {
    try {
      const info = await api.updateCheck();
      if (info.newer) {
        found = info;
        setState({ updateOpen: true });
      }
    } catch {
      // offline: say nothing at start-up
    }
  }, 4000);
}

const mb = (n: number) => `${(n / 1048576).toFixed(1)} MB`;

export function UpdateDialog() {
  const open = useStore((s) => s.updateOpen);
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState<"" | "checking" | "downloading">("");
  const [prog, setProg] = useState<{ done: number; total: number } | null>(null);

  const check = async () => {
    setErr("");
    setBusy("checking");
    try {
      setInfo(await api.updateCheck());
    } catch (e) {
      setInfo(null);
      setErr(String(e));
    } finally {
      setBusy("");
    }
  };

  useEffect(() => {
    if (!open) return;
    setProg(null);
    if (found) {
      setInfo(found);
      found = null;
    } else check();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const un = api.onUpdateProgress(setProg);
    return () => { un.then((f) => f()); };
  }, [open]);

  if (!open) return null;
  const close = () => busy !== "downloading" && setState({ updateOpen: false });

  const install = async () => {
    if (!info?.assetId || !info.assetName) return;
    if (getState().dirty && !(await ask("InDesignr Laser restarts to update. Unsaved changes will be lost unless autosave has kept them. Update anyway?", { title: "Update InDesignr Laser", kind: "warning" }))) return;
    setErr("");
    setBusy("downloading");
    try {
      await api.updateInstall(info.assetId, info.assetName);
      // PiLight quits from here; the installer takes over
    } catch (e) {
      setErr(String(e));
      setBusy("");
    }
  };

  const linux = !info?.assetId && info?.newer;
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && close()} onKeyDown={(e) => e.key === "Escape" && close()}>
      <div className="modal update-dialog" role="dialog" aria-label="Check for Updates">
        <header>
          <h2>InDesignr Laser Updates</h2>
          <button className="icon-btn" onClick={close} disabled={busy === "downloading"}>✕</button>
        </header>
        <div className="update-body">
          {busy === "checking" && <p>Looking for a newer InDesignr Laser…</p>}
          {info && !busy && !info.newer && <p>You have the newest InDesignr Laser, version {info.current}.</p>}
          {info?.newer && (
            <>
              <p><b>InDesignr Laser {info.latest}</b> is out. You have {info.current}.</p>
              {info.notes && <Markdown className="update-notes" text={info.notes} />}
              {linux && <p className="muted-text">Download the new Linux package from the release page.</p>}
            </>
          )}
          {busy === "downloading" && (
            <div className="update-progress">
              <progress value={prog?.done ?? 0} max={prog?.total || info?.assetSize || 1} />
              <span className="muted-text">
                {prog ? `${mb(prog.done)} of ${mb(prog.total || info?.assetSize || 0)}` : "Starting the download…"} · InDesignr Laser restarts when it's in place
              </span>
            </div>
          )}
          {info?.pilightNewer && !busy && (
            <p className="muted-text">PiLight {info.pilightLatest} is out on GitHub. InDesignr Laser gets it once it's been brought in and a new InDesignr Laser is released.</p>
          )}
          {err && <p className="update-error">{err}</p>}
        </div>
        <footer>
          {info?.page && <button className="btn small" onClick={() => api.openUrl(info.page)}>Release page</button>}
          <span style={{ flex: 1 }} />
          <button className="btn" onClick={check} disabled={!!busy}>Check again</button>
          {info?.newer && info.assetId && (
            <button className="btn primary" onClick={install} disabled={!!busy}>Install and Restart</button>
          )}
        </footer>
      </div>
    </div>
  );
}
