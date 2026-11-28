// Anvaya native core.
//
// Per the architecture, the Rust side owns the workspace filesystem: a workspace
// is a plain folder on disk (diagrams/, assets/, settings/, …) and these commands
// are the typed bridge the web frontend calls to read and write it. The CRDT and
// rendering stay in the frontend; only durable I/O lives here.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// Optional CA certificate file (PEM) the user chose for private endpoints.
static EXTRA_CA: Mutex<Option<String>> = Mutex::new(None);

/// HTTP agent for every native request. It trusts the public web roots, the OS
/// trust store (macOS Keychain, where company/private CAs are installed), and the
/// user's optional CA file. Without this, private-CA endpoints fail with
/// "UnknownIssuer".
fn tls_agent() -> Result<ureq::Agent, String> {
    use rustls::pki_types::pem::PemObject;
    use rustls::pki_types::CertificateDer;

    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    for cert in rustls_native_certs::load_native_certs().certs {
        let _ = roots.add(cert);
    }
    let custom = EXTRA_CA.lock().map_err(|e| e.to_string())?.clone();
    if let Some(path) = custom {
        let pem = fs::read(&path).map_err(|e| format!("CA certificate {path}: {e}"))?;
        for cert in CertificateDer::pem_slice_iter(&pem) {
            let cert = cert.map_err(|e| format!("CA certificate {path}: {e}"))?;
            roots
                .add(cert)
                .map_err(|e| format!("CA certificate {path}: {e}"))?;
        }
    }
    // Pick the ring crypto provider explicitly: more than one is compiled in, so
    // rustls can't choose a process default on its own.
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(ureq::AgentBuilder::new().tls_config(Arc::new(config)).build())
}

/// Set the private CA file used for all native HTTPS requests (empty clears it).
#[tauri::command]
fn set_extra_ca(path: Option<String>) -> Result<(), String> {
    let p = path.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    *EXTRA_CA.lock().map_err(|e| e.to_string())? = p;
    Ok(())
}

/// Create the standard workspace folder layout at `root`.
fn scaffold(root: &Path) -> Result<(), String> {
    for sub in ["diagrams", "assets/images", "assets/attachments", "settings", "metadata"] {
        fs::create_dir_all(root.join(sub)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Ensure and return the default workspace path (~/Documents/Anvaya).
#[tauri::command]
fn default_workspace() -> Result<String, String> {
    let base: PathBuf = dirs::document_dir()
        .or_else(dirs::home_dir)
        .ok_or("could not locate a home/documents directory")?;
    let ws = base.join("Anvaya");
    scaffold(&ws)?;
    Ok(ws.to_string_lossy().into_owned())
}

/// Ensure the folder layout for a user-chosen workspace path.
#[tauri::command]
fn ensure_workspace(path: String) -> Result<String, String> {
    let root = PathBuf::from(&path);
    scaffold(&root)?;
    Ok(root.to_string_lossy().into_owned())
}

/// Read a UTF-8 text file. Returns null (None) if it does not exist.
#[tauri::command]
fn read_text(path: String) -> Result<Option<String>, String> {
    match fs::read_to_string(&path) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Write a UTF-8 text file, creating parent directories as needed.
#[tauri::command]
fn write_text(path: String, contents: String) -> Result<(), String> {
    if let Some(parent) = Path::new(&path).parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(&path, contents).map_err(|e| e.to_string())
}

/// Write raw bytes (PNG, JPEG, SVG…) to a file chosen by the user.
#[tauri::command]
fn write_bytes(path: String, data: Vec<u8>) -> Result<(), String> {
    if let Some(parent) = Path::new(&path).parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(&path, data).map_err(|e| e.to_string())
}

/// Delete a file. Succeeds silently if it is already gone.
#[tauri::command]
fn delete_file(path: String) -> Result<(), String> {
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// List file names in `dir` ending with `ext` (e.g. ".anvaya").
#[tauri::command]
fn list_files(dir: String, ext: String) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let entries = match fs::read_dir(&dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e.to_string()),
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(&ext) {
            out.push(name);
        }
    }
    out.sort();
    Ok(out)
}

/// Provider-agnostic AI proxy: POST `body` (JSON) to `url` with `headers`, and
/// return the raw response body. Runs in the native layer so it bypasses the
/// webview's CORS and keeps API keys out of browser storage. The frontend owns
/// the per-provider request/response shapes; this stays a dumb, generic pipe.
#[tauri::command]
async fn ai_complete(
    url: String,
    headers: HashMap<String, String>,
    body: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let agent = tls_agent()?;
        let mut req = agent.post(&url).set("content-type", "application/json");
        for (k, v) in &headers {
            req = req.set(k, v);
        }
        match req.send_string(&body) {
            Ok(resp) => resp.into_string().map_err(|e| e.to_string()),
            Err(ureq::Error::Status(code, resp)) => {
                let detail = resp.into_string().unwrap_or_default();
                Err(format!("HTTP {code}: {detail}"))
            }
            Err(e) => Err(e.to_string()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
struct HttpResponse {
    status: u16,
    body: String,
}

/// Generic HTTP request through the native layer (no CORS; credentials stay off
/// web storage). Non-2xx responses are returned as Ok with their status + body
/// so the caller can read API error messages. Used for Confluence publishing.
#[tauri::command]
async fn http_request(
    method: String,
    url: String,
    headers: HashMap<String, String>,
    body: Option<String>,
) -> Result<HttpResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let agent = tls_agent()?;
        let mut req = match method.to_uppercase().as_str() {
            "GET" => agent.get(&url),
            "POST" => agent.post(&url),
            "PUT" => agent.put(&url),
            "DELETE" => agent.delete(&url),
            m => return Err(format!("unsupported method: {m}")),
        };
        for (k, v) in &headers {
            req = req.set(k, v);
        }
        let result = match body {
            Some(b) => req.send_string(&b),
            None => req.call(),
        };
        match result {
            Ok(resp) => {
                let status = resp.status();
                let text = resp.into_string().map_err(|e| e.to_string())?;
                Ok(HttpResponse { status, body: text })
            }
            Err(ureq::Error::Status(code, resp)) => {
                let text = resp.into_string().unwrap_or_default();
                Ok(HttpResponse { status: code, body: text })
            }
            Err(e) => Err(e.to_string()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Upload a file as multipart/form-data (one part). For Confluence attachments
/// the caller sets `field_name` to "file" and includes the X-Atlassian-Token
/// header. `data` is the raw file bytes.
#[tauri::command]
async fn http_upload(
    url: String,
    headers: HashMap<String, String>,
    field_name: String,
    filename: String,
    content_type: String,
    data: Vec<u8>,
) -> Result<HttpResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let boundary = format!("----anvaya{:x}", std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0));
        let mut payload: Vec<u8> = Vec::with_capacity(data.len() + 512);
        payload.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{field_name}\"; filename=\"{filename}\"\r\nContent-Type: {content_type}\r\n\r\n"
            )
            .as_bytes(),
        );
        payload.extend_from_slice(&data);
        payload.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

        let agent = tls_agent()?;
        let mut req = agent
            .post(&url)
            .set("Content-Type", &format!("multipart/form-data; boundary={boundary}"));
        for (k, v) in &headers {
            req = req.set(k, v);
        }
        match req.send_bytes(&payload) {
            Ok(resp) => {
                let status = resp.status();
                let text = resp.into_string().map_err(|e| e.to_string())?;
                Ok(HttpResponse { status, body: text })
            }
            Err(ureq::Error::Status(code, resp)) => {
                let text = resp.into_string().unwrap_or_default();
                Ok(HttpResponse { status: code, body: text })
            }
            Err(e) => Err(e.to_string()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
struct GitCommit {
    hash: String,
    short: String,
    author: String,
    date: String,
    subject: String,
}

/// Commit history for one diagram file (newest first). `dir` is the folder that
/// holds the file; `file` is its name. Empty when the folder isn't a git repo,
/// git isn't installed, or the file has no history — the UI handles that.
#[tauri::command]
fn git_log(dir: String, file: String) -> Result<Vec<GitCommit>, String> {
    let out = std::process::Command::new("git")
        .arg("-C").arg(&dir)
        .args(["log", "--follow", "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s", "--"])
        .arg(&file)
        .output();
    let out = match out {
        Ok(o) => o,
        Err(_) => return Ok(vec![]), // git not installed
    };
    if !out.status.success() {
        return Ok(vec![]); // not a repo, or file untracked
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut commits = Vec::new();
    for line in text.lines() {
        let p: Vec<&str> = line.split('\u{1f}').collect();
        if p.len() == 5 {
            commits.push(GitCommit {
                hash: p[0].to_string(),
                short: p[1].to_string(),
                author: p[2].to_string(),
                date: p[3].to_string(),
                subject: p[4].to_string(),
            });
        }
    }
    Ok(commits)
}

/// The contents of `file` as it was at `commit` (via `git show <commit>:./<file>`).
#[tauri::command]
fn git_show(dir: String, commit: String, file: String) -> Result<String, String> {
    let spec = format!("{commit}:./{file}");
    let out = std::process::Command::new("git")
        .arg("-C").arg(&dir)
        .arg("show").arg(&spec)
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(tauri::generate_handler![
            default_workspace,
            ensure_workspace,
            read_text,
            write_text,
            write_bytes,
            set_extra_ca,
            delete_file,
            list_files,
            git_log,
            git_show,
            ai_complete,
            http_request,
            http_upload
        ])
        .run(tauri::generate_context!())
        .expect("error while running Anvaya");
}
