//! Stable bootstrap loaded by Dirt Town Mod Loader.
//!
//! It loads the newest bridge/runtime from `%LOCALAPPDATA%\DirtMap`, or the
//! seed bundled with the installer, then checks GitHub in the background.
//! Updates are extracted in user space and become current on the next game
//! start, avoiding an administrator prompt and replacing no loaded DLL.

use std::ffi::{c_void, OsStr};
use std::fs::{self, File, OpenOptions};
use std::io::{Cursor, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

use serde_json::Value;
use windows_sys::Win32::Foundation::HMODULE;
use windows_sys::Win32::System::Environment::SetEnvironmentVariableW;
use windows_sys::Win32::System::LibraryLoader::{
    DisableThreadLibraryCalls, GetModuleFileNameW, GetModuleHandleExW, LoadLibraryW,
    GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS, GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
};
use zip::ZipArchive;

const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const RELEASE_API: &str =
    "https://api.github.com/repos/Vvoidddd/DirtMap/releases/latest";
const PAYLOAD_MARKER: &[u8; 8] = b"DMAPZIP1";
static STARTED: AtomicBool = AtomicBool::new(false);

fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value
        .as_ref()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn module_directory(address: usize) -> Option<PathBuf> {
    unsafe {
        let mut module: HMODULE = 0;
        let found = GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS
                | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            address as *const u16,
            &mut module,
        );
        if found == 0 {
            return None;
        }
        let mut buffer = vec![0u16; 32_768];
        let length = GetModuleFileNameW(module, buffer.as_mut_ptr(), buffer.len() as u32);
        if length == 0 || length as usize >= buffer.len() {
            return None;
        }
        buffer.truncate(length as usize);
        let path = PathBuf::from(String::from_utf16_lossy(&buffer));
        path.parent().map(Path::to_path_buf)
    }
}

fn local_data_root() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|path| path.join("DirtMap"))
}

fn write_log(root: &Path, message: &str) {
    let log_dir = root.join("logs");
    let _ = fs::create_dir_all(&log_dir);
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_dir.join("updater.log"))
    {
        let _ = writeln!(file, "{message}");
    }
}

fn set_environment(name: &str, value: &Path) {
    let name = wide(name);
    let value = wide(value);
    unsafe {
        SetEnvironmentVariableW(name.as_ptr(), value.as_ptr());
    }
}

#[derive(Clone)]
struct ActiveVersion {
    tag: String,
    runtime: PathBuf,
    bridge: PathBuf,
}

fn version_parts(tag: &str) -> Option<Vec<u64>> {
    let clean = tag.trim().trim_start_matches('v');
    let parts = clean
        .split('.')
        .map(|part| part.parse::<u64>().ok())
        .collect::<Option<Vec<_>>>()?;
    (!parts.is_empty()).then_some(parts)
}

fn is_newer(candidate: &str, current: &str) -> bool {
    let Some(mut left) = version_parts(candidate) else {
        return false;
    };
    let Some(mut right) = version_parts(current) else {
        return false;
    };
    let length = left.len().max(right.len());
    left.resize(length, 0);
    right.resize(length, 0);
    left > right
}

fn active_version(data_root: &Path, mod_root: &Path) -> ActiveVersion {
    if let Ok(tag) = fs::read_to_string(data_root.join("current.txt")) {
        let tag = tag.trim().to_string();
        let root = data_root.join("versions").join(&tag);
        let runtime = root.join("docs").join("runtime");
        let bridge = root.join("dirt_map_bridge.dll");
        if bridge.is_file() && runtime.join("server").join("index.mjs").is_file() {
            return ActiveVersion {
                tag,
                runtime,
                bridge,
            };
        }
    }

    ActiveVersion {
        tag: format!("v{APP_VERSION}"),
        runtime: mod_root.join("docs").join("runtime"),
        bridge: mod_root
            .join("docs")
            .join("seed")
            .join("dirt_map_bridge.dll"),
    }
}

fn load_bridge(active: &ActiveVersion, data_root: &Path) -> bool {
    if !active.bridge.is_file() {
        write_log(
            data_root,
            &format!("bridge is missing at {}", active.bridge.display()),
        );
        return false;
    }
    set_environment("DIRT_MAP_RUNTIME", &active.runtime);
    set_environment("DIRT_MAP_LOG_DIR", &data_root.join("logs"));
    let bridge = wide(&active.bridge);
    let module = unsafe { LoadLibraryW(bridge.as_ptr()) };
    if module == 0 {
        write_log(
            data_root,
            &format!("LoadLibraryW failed for {}", active.bridge.display()),
        );
        return false;
    }
    write_log(
        data_root,
        &format!("loaded Dirt Map {} from {}", active.tag, active.bridge.display()),
    );
    true
}

fn payload_from_installer(installer: &[u8]) -> Option<&[u8]> {
    let marker_position = installer
        .windows(PAYLOAD_MARKER.len())
        .rposition(|window| window == PAYLOAD_MARKER)?;
    let size_start = marker_position + PAYLOAD_MARKER.len();
    if size_start + 8 > installer.len() {
        return None;
    }
    let size = u64::from_le_bytes(installer[size_start..size_start + 8].try_into().ok()?) as usize;
    let payload_start = size_start + 8;
    let payload_end = payload_start.checked_add(size)?;
    if payload_end == installer.len() {
        Some(&installer[payload_start..payload_end])
    } else {
        None
    }
}

fn extract_update(payload: &[u8], destination: &Path) -> Result<(), String> {
    let mut archive =
        ZipArchive::new(Cursor::new(payload)).map_err(|error| error.to_string())?;
    let mut extracted = 0usize;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| error.to_string())?;
        let name = entry.name().replace('\\', "/");
        let target = if name == "mods/dirt_map_bridge/docs/seed/dirt_map_bridge.dll" {
            destination.join("dirt_map_bridge.dll")
        } else if let Some(relative) =
            name.strip_prefix("mods/dirt_map_bridge/docs/runtime/")
        {
            let safe = Path::new(relative);
            if safe.is_absolute()
                || safe
                    .components()
                    .any(|component| !matches!(component, std::path::Component::Normal(_)))
            {
                return Err(format!("unsafe runtime path: {name}"));
            }
            destination.join("docs").join("runtime").join(safe)
        } else {
            continue;
        };
        if entry.is_dir() {
            fs::create_dir_all(&target).map_err(|error| error.to_string())?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let mut file = File::create(&target).map_err(|error| error.to_string())?;
        std::io::copy(&mut entry, &mut file).map_err(|error| error.to_string())?;
        extracted += 1;
    }
    if extracted < 2
        || !destination.join("dirt_map_bridge.dll").is_file()
        || !destination
            .join("docs")
            .join("runtime")
            .join("server")
            .join("index.mjs")
            .is_file()
    {
        return Err("downloaded payload did not contain the bridge and host".to_string());
    }
    Ok(())
}

fn latest_release() -> Result<(String, String), String> {
    let response = ureq::get(RELEASE_API)
        .set("User-Agent", "DirtMap-AutoUpdater")
        .timeout(std::time::Duration::from_secs(8))
        .call()
        .map_err(|error| error.to_string())?;
    let json: Value = response
        .into_json()
        .map_err(|error| error.to_string())?;
    let tag = json
        .get("tag_name")
        .and_then(Value::as_str)
        .ok_or_else(|| "release tag is missing".to_string())?
        .to_string();
    let url = json
        .get("assets")
        .and_then(Value::as_array)
        .and_then(|assets| {
            assets.iter().find_map(|asset| {
                (asset.get("name").and_then(Value::as_str) == Some("DirtMap-Launcher.exe"))
                    .then(|| {
                        asset
                            .get("browser_download_url")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                    .flatten()
            })
        })
        .ok_or_else(|| "DirtMap-Launcher.exe asset is missing".to_string())?;
    Ok((tag, url))
}

fn check_and_stage(current: &ActiveVersion, data_root: &Path) {
    let (tag, url) = match latest_release() {
        Ok(release) => release,
        Err(error) => {
            write_log(data_root, &format!("update check skipped: {error}"));
            return;
        }
    };
    if !is_newer(&tag, &current.tag) {
        write_log(data_root, &format!("already current at {}", current.tag));
        return;
    }
    write_log(
        data_root,
        &format!("found update {tag}; downloading {}", url),
    );

    let mut bytes = Vec::new();
    let response = match ureq::get(&url)
        .set("User-Agent", "DirtMap-AutoUpdater")
        .timeout(std::time::Duration::from_secs(90))
        .call()
    {
        Ok(response) => response,
        Err(error) => {
            write_log(data_root, &format!("download failed: {error}"));
            return;
        }
    };
    if let Err(error) = response
        .into_reader()
        .take(70 * 1024 * 1024)
        .read_to_end(&mut bytes)
    {
        write_log(data_root, &format!("download read failed: {error}"));
        return;
    }
    let Some(payload) = payload_from_installer(&bytes) else {
        write_log(data_root, "downloaded installer has no embedded update payload");
        return;
    };

    let versions = data_root.join("versions");
    let destination = versions.join(&tag);
    let temporary = versions.join(format!(".{tag}-download"));
    let _ = fs::remove_dir_all(&temporary);
    if let Err(error) = extract_update(payload, &temporary) {
        write_log(data_root, &format!("update extraction failed: {error}"));
        let _ = fs::remove_dir_all(&temporary);
        return;
    }
    let _ = fs::remove_dir_all(&destination);
    if fs::rename(&temporary, &destination).is_err() {
        write_log(data_root, "update staging folder could not be finalized");
        return;
    }
    let _ = fs::write(data_root.join("current.txt"), &tag);
    write_log(
        data_root,
        &format!("{tag} staged; it will load on the next Dirt Town start"),
    );
}

fn initialise() {
    let Some(mod_root) = module_directory(initialise as *const () as usize) else {
        return;
    };
    let Some(data_root) = local_data_root() else {
        return;
    };
    let _ = fs::create_dir_all(&data_root);
    let active = active_version(&data_root, &mod_root);
    load_bridge(&active, &data_root);
    check_and_stage(&active, &data_root);
}

#[no_mangle]
pub unsafe extern "system" fn DllMain(
    module: HMODULE,
    reason: u32,
    _reserved: *mut c_void,
) -> i32 {
    if reason == 1 && !STARTED.swap(true, Ordering::SeqCst) {
        DisableThreadLibraryCalls(module);
        let _ = thread::Builder::new()
            .name("dirt-map-bootstrap".to_string())
            .spawn(initialise);
    }
    1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_release_versions_numerically() {
        assert!(is_newer("v0.6.0", "v0.5.0"));
        assert!(is_newer("v1.0", "v0.9.9"));
        assert!(!is_newer("v0.5.0", "v0.5.0"));
        assert!(!is_newer("v0.4.9", "v0.5.0"));
        assert!(!is_newer("nightly", "v0.5.0"));
    }

    #[test]
    fn finds_the_payload_appended_to_a_single_file_installer() {
        let payload = b"compressed payload bytes";
        let mut installer = b"MZ fake executable".to_vec();
        installer.extend_from_slice(PAYLOAD_MARKER);
        installer.extend_from_slice(&(payload.len() as u64).to_le_bytes());
        installer.extend_from_slice(payload);
        assert_eq!(
            payload_from_installer(&installer).unwrap(),
            payload.as_slice()
        );
        assert!(payload_from_installer(b"not an installer").is_none());
        installer.pop();
        assert!(payload_from_installer(&installer).is_none());
    }

    #[test]
    fn extracts_a_versioned_bridge_and_runtime_from_an_update_payload() {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("mods/dirt_map_bridge/docs/seed/dirt_map_bridge.dll", options)
            .unwrap();
        zip.write_all(b"bridge").unwrap();
        zip.start_file(
            "mods/dirt_map_bridge/docs/runtime/server/index.mjs",
            options,
        )
        .unwrap();
        zip.write_all(b"server").unwrap();
        zip.start_file("mods/dirt_map_bridge/docs/runtime/node.exe", options)
            .unwrap();
        zip.write_all(b"runtime").unwrap();
        let archive = zip.finish().unwrap();
        let destination = std::env::temp_dir().join(format!(
            "dirt-map-bootstrap-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&destination);

        extract_update(archive.get_ref(), &destination).unwrap();
        assert_eq!(
            fs::read(destination.join("dirt_map_bridge.dll")).unwrap(),
            b"bridge"
        );
        assert_eq!(
            fs::read(
                destination
                    .join("docs/runtime/server/index.mjs")
                    .as_path()
            )
            .unwrap(),
            b"server"
        );
        assert!(destination.join("docs/runtime/node.exe").is_file());
        let _ = fs::remove_dir_all(&destination);
    }
}
