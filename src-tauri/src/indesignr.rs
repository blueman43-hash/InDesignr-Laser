// InDesignr: the workshop's laser queue, in this app instead of a separate helper program.
//
// Roger, 2026-12-18: "use this open source ... to build a built in system combining the helper and the
// software to integrated laser production, so we do not have two software". The InDesignr panel
// (src/ui/InDesignrPane.tsx) lists the open laser jobs, claims one, opens its LightBurn file on the
// canvas, prints its bench sheet and marks it done. It talks to the same routes the old helper did
// (InDesignr src/server/laser-routes.ts, everything under /api/laser/helper), with the laser key from
// InDesignr's Settings › Laser as a bearer token.
//
// The calls are made here, in Rust, rather than with fetch() in the window: the window's origin is
// http://tauri.localhost, so a fetch to indesignr.com would be cross-site and refused, and the key stays
// out of the window's network log.

use serde_json::Value;
use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Manager};

type R<T> = Result<T, String>;

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .user_agent(concat!("InDesignr-Laser/", env!("CARGO_PKG_VERSION")))
        .build()
}

/// The address of one helper route, from the server as typed in the panel's setup.
fn url_of(server: &str, path: &str) -> R<String> {
    let s = server.trim().trim_end_matches('/');
    if s.is_empty() {
        return Err("Fill in the InDesignr address first.".into());
    }
    if !(s.starts_with("https://") || s.starts_with("http://localhost") || s.starts_with("http://127.0.0.1")) {
        return Err("The InDesignr address must start with https://".into());
    }
    Ok(format!("{s}/api/laser/helper{path}"))
}

/// What went wrong, in the server's own words when it gave some (its JSON `error`).
fn failed(e: ureq::Error) -> String {
    match e {
        ureq::Error::Status(code, r) => {
            let text = r.into_string().unwrap_or_default();
            let why = serde_json::from_str::<Value>(&text)
                .ok()
                .and_then(|v| v["error"].as_str().map(str::to_string))
                .unwrap_or_default();
            if why.is_empty() { format!("InDesignr answered with error {code}.") } else { why }
        }
        e => format!("Couldn't reach InDesignr: {e}. Check the internet connection and the address in Setup."),
    }
}

fn get(server: &str, key: &str, path: &str) -> R<ureq::Response> {
    if key.trim().is_empty() {
        return Err("Fill in the laser key first (InDesignr, Settings › Laser).".into());
    }
    agent()
        .get(&url_of(server, path)?)
        .set("Authorization", &format!("Bearer {}", key.trim()))
        .call()
        .map_err(failed)
}

fn post(server: &str, key: &str, path: &str, body: Value) -> R<Value> {
    if key.trim().is_empty() {
        return Err("Fill in the laser key first (InDesignr, Settings › Laser).".into());
    }
    agent()
        .post(&url_of(server, path)?)
        .set("Authorization", &format!("Bearer {}", key.trim()))
        .send_json(body)
        .map_err(failed)?
        .into_json()
        .map_err(|e| format!("InDesignr's answer wasn't readable: {e}"))
}

/// A folder of ours, made if needed.
fn folder(app: &AppHandle, name: &str) -> R<PathBuf> {
    let d = app.path().app_data_dir().map_err(|e| e.to_string())?.join(name);
    std::fs::create_dir_all(&d).map_err(|e| format!("Can't make the folder {}: {e}", d.display()))?;
    Ok(d)
}

/// A file name from the server, kept to plain characters so it can't leave our folder.
fn safe_name(s: &str) -> String {
    let n: String = s.chars().map(|c| if c.is_ascii_alphanumeric() || "-_. ".contains(c) { c } else { '_' }).collect();
    let n = n.trim_matches(|c| c == '.' || c == ' ').to_string();
    if n.is_empty() { "job".into() } else { n }
}

fn blocking<T: Send + 'static>(f: impl FnOnce() -> R<T> + Send + 'static) -> impl std::future::Future<Output = R<T>> {
    async move { tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())? }
}

/// The open jobs: `{ jobs: [...], now }`.
#[tauri::command]
pub async fn ind_jobs(server: String, key: String) -> R<Value> {
    blocking(move || get(&server, &key, "/jobs")?.into_json().map_err(|e| format!("InDesignr's answer wasn't readable: {e}"))).await
}

/// Claim a job for this laser. A job someone else has is refused (409) unless `take_over`.
#[tauri::command]
pub async fn ind_claim(server: String, key: String, id: u64, laser: String, worker: String, take_over: bool) -> R<Value> {
    blocking(move || {
        post(&server, &key, &format!("/jobs/{id}/claim"), serde_json::json!({ "laser": laser, "worker": worker, "takeOver": take_over }))
    })
    .await
}

/// Done (`done: true`), or back in the queue for anyone (`done: false`).
#[tauri::command]
pub async fn ind_finish(server: String, key: String, id: u64, laser: String, done: bool) -> R<Value> {
    blocking(move || post(&server, &key, &format!("/jobs/{id}/{}", if done { "done" } else { "putback" }), serde_json::json!({ "laser": laser })))
        .await
}

/// Fetch a job's LightBurn file (the gift box's template with the design on it) into our jobs folder.
/// Returns `{ path, problems }`: problems are what InDesignr noticed while making the file.
#[tauri::command]
pub async fn ind_file(app: AppHandle, server: String, key: String, id: u64, name: String) -> R<Value> {
    blocking(move || {
        let r = get(&server, &key, &format!("/jobs/{id}/file"))?;
        let problems = r.header("x-laser-problems").map(|p| urldecode(p)).unwrap_or_default();
        let xml = r.into_string().map_err(|e| format!("The job file didn't come through: {e}"))?;
        let dir = folder(&app, "InDesignr jobs")?;
        let stem = safe_name(name.trim_end_matches(".svg"));
        let path = dir.join(format!("{stem}.lbrn2"));
        std::fs::write(&path, xml).map_err(|e| format!("Can't save the job file: {e}"))?;
        // files from earlier days are of no more use
        clear_old(&dir, 7);
        Ok(serde_json::json!({ "path": path.to_string_lossy(), "problems": problems }))
    })
    .await
}

/// The bench sheet as a PDF, opened in this PC's PDF viewer, where its Print button picks the printer.
/// Roger, 2026-12-06, about the old helper: "it should just open in a pdf view to be printed". Edge, which every
/// Windows 11 PC has, makes the PDF without showing a window; without Edge the sheet opens in the browser.
#[tauri::command]
pub async fn ind_bench(app: AppHandle, server: String, key: String, id: u64) -> R<String> {
    blocking(move || {
        let html = get(&server, &key, &format!("/jobs/{id}/bench"))?
            .into_string()
            .map_err(|e| format!("The bench sheet didn't come through: {e}"))?;
        let dir = std::env::temp_dir().join("InDesignr bench sheets");
        std::fs::create_dir_all(&dir).map_err(|e| format!("Can't make {}: {e}", dir.display()))?;
        clear_old(&dir, 1);
        // a new name each time, so a sheet still open in the viewer is no bother
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        let base = dir.join(format!("bench-{id}-{stamp}"));
        let page = base.with_extension("html");
        let pdf = base.with_extension("pdf");
        std::fs::write(&page, html).map_err(|e| format!("Can't save the bench sheet: {e}"))?;
        if let Some(edge) = find_edge() {
            let profile = folder(&app, "edge-print")?;
            let file_url = format!("file:///{}", page.to_string_lossy().replace('\\', "/"));
            let mut cmd = std::process::Command::new(edge);
            cmd.args([
                "--headless",
                "--disable-gpu",
                "--no-first-run",
                "--no-pdf-header-footer",
                "--print-to-pdf-no-header",
                &format!("--user-data-dir={}", profile.to_string_lossy()),
                &format!("--print-to-pdf={}", pdf.to_string_lossy()),
                &file_url,
            ]);
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
            }
            let _ = cmd.status();
            // Edge can hand the job to a process of its own and return before the file is written
            for _ in 0..60 {
                if std::fs::metadata(&pdf).is_ok_and(|m| m.len() > 0) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            if pdf.exists() {
                open_file(&pdf)?;
                return Ok("The bench sheet opened as a PDF. Print it from there.".into());
            }
        }
        open_file(&page)?;
        Ok("The bench sheet opened in the browser. Print it from there.".into())
    })
    .await
}

fn find_edge() -> Option<PathBuf> {
    [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ]
    .iter()
    .map(PathBuf::from)
    .find(|p| p.exists())
}

fn open_file(p: &std::path::Path) -> R<()> {
    let s = p.to_string_lossy().to_string();
    let r = if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(&s).spawn()
    } else if cfg!(target_os = "windows") {
        std::process::Command::new("cmd").args(["/C", "start", "", &s]).spawn()
    } else {
        std::process::Command::new("xdg-open").arg(&s).spawn()
    };
    r.map(|_| ()).map_err(|e| format!("Can't open {s}: {e}"))
}

fn clear_old(dir: &std::path::Path, days: u64) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let limit = Duration::from_secs(days * 24 * 3600);
    for e in rd.flatten() {
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > limit);
        if old {
            let _ = std::fs::remove_file(e.path()); // one still open in a viewer: next time
        }
    }
}

fn urldecode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        // the server uses encodeURIComponent: %XX only, a + is a plain +
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses() {
        assert_eq!(url_of("https://indesignr.com/", "/jobs").unwrap(), "https://indesignr.com/api/laser/helper/jobs");
        assert_eq!(url_of(" http://localhost:8787 ", "/jobs/4/claim").unwrap(), "http://localhost:8787/api/laser/helper/jobs/4/claim");
        assert!(url_of("http://indesignr.com", "/jobs").is_err());
        assert!(url_of("", "/jobs").is_err());
    }

    #[test]
    fn names_stay_in_the_folder() {
        assert_eq!(safe_name("LASER-4263083277-1-box.svg"), "LASER-4263083277-1-box.svg");
        assert_eq!(safe_name("../../evil\\x"), "_.._evil_x");
        assert_eq!(safe_name(".."), "job");
    }

    #[test]
    fn decodes_problems() {
        assert_eq!(urldecode("two%20open%20outlines%3B%20closed"), "two open outlines; closed");
        assert_eq!(urldecode("50%"), "50%");
        assert_eq!(urldecode(""), "");
    }
}
