//! Dirt Map bridge for Dirt Town Mod Loader 4.x, Plugin SDK API v5.
//!
//! The loader owns every game hook. This DLL only asks for the supported
//! `tick` event, reads the local player through `PlayerPos`, and starts the
//! bundled browser host. No game code or memory is patched here.

use std::ffi::{c_char, c_int, c_void, CStr, OsStr};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::ptr::null;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    CloseHandle, BOOL, HMODULE, TRUE,
};
use windows_sys::Win32::System::LibraryLoader::{
    DisableThreadLibraryCalls, GetModuleFileNameW, GetModuleHandleExW, GetModuleHandleW,
    GetProcAddress, GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
    GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, GetCurrentProcessId, CREATE_NO_WINDOW, PROCESS_INFORMATION, STARTUPINFOW,
};

const MOD_ID: &[u8] = b"dirt_map_bridge\0";
const ML_API_VERSION: c_int = 5;
const ML_TICK: c_int = 1;
const HOST_PORT: u16 = 8787;

static STARTED: AtomicBool = AtomicBool::new(false);
static LAST_TICK_MS: AtomicU64 = AtomicU64::new(0);
static API: OnceLock<usize> = OnceLock::new();
static LATEST: Mutex<Option<PlayerSample>> = Mutex::new(None);
static START: OnceLock<Instant> = OnceLock::new();

#[repr(C)]
struct MlApi {
    version: c_int,
    loader_version: *const c_char,
    game: *mut u8,
    log: *const c_void,
    subscribe:
        Option<unsafe extern "system" fn(*const c_char, c_int, *mut c_void) -> c_int>,
    key_held: *const c_void,
    key_pressed: *const c_void,
    key_name: *const c_void,
    setting: *const c_void,
    set_setting: *const c_void,
    card: *const c_void,
    toast: *const c_void,
    free_mouse: *const c_void,
    imgui: *const c_void,
    notice_bottom: *const c_void,
    controlled: Option<unsafe extern "system" fn(usize) -> usize>,
    player_pos:
        Option<unsafe extern "system" fn(usize, *mut [f64; 3]) -> c_int>,
    machine_name:
        Option<unsafe extern "system" fn(usize, *mut c_char, c_int) -> c_int>,
}

#[derive(Clone)]
struct PlayerSample {
    x: f64,
    z: f64,
    machine: Option<String>,
}

fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value
        .as_ref()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

fn quote_arg(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let mut quoted = String::from("\"");
    let mut slashes = 0usize;
    for character in raw.chars() {
        if character == '\\' {
            slashes += 1;
        } else if character == '"' {
            quoted.push_str(&"\\".repeat(slashes * 2 + 1));
            quoted.push('"');
            slashes = 0;
        } else {
            quoted.push_str(&"\\".repeat(slashes));
            quoted.push(character);
            slashes = 0;
        }
    }
    quoted.push_str(&"\\".repeat(slashes * 2));
    quoted.push('"');
    quoted
}

fn address_directory(address: usize) -> Option<PathBuf> {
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

fn game_directory() -> Option<PathBuf> {
    unsafe {
        let mut buffer = vec![0u16; 32_768];
        let length = GetModuleFileNameW(0, buffer.as_mut_ptr(), buffer.len() as u32);
        if length == 0 || length as usize >= buffer.len() {
            return None;
        }
        buffer.truncate(length as usize);
        let path = PathBuf::from(String::from_utf16_lossy(&buffer));
        path.parent().map(Path::to_path_buf)
    }
}

fn bind_loader() -> Option<&'static MlApi> {
    unsafe {
        let loader_path = game_directory()?.join("version.dll");
        let module = GetModuleHandleW(wide(&loader_path).as_ptr());
        if module == 0 {
            return None;
        }
        let procedure = GetProcAddress(module, b"ModLoaderApi\0".as_ptr())?;
        let get_api: unsafe extern "system" fn(c_int) -> *const MlApi =
            std::mem::transmute(procedure);
        let api = get_api(ML_API_VERSION);
        (!api.is_null()).then(|| &*api)
    }
}

fn log(root: &Path, message: &str) {
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(root.join("dirt_map_bridge.log"))
    {
        let _ = writeln!(file, "{message}");
    }
}

fn launch_host(root: &Path) -> Result<(), String> {
    let bundled = root.join("docs").join("runtime");
    let node = bundled.join("node.exe");
    let server = bundled.join("server").join("index.mjs");
    if !node.is_file() {
        return Err(format!("bundled runtime is missing: {}", node.display()));
    }
    if !server.is_file() {
        return Err(format!("bundled host is missing: {}", server.display()));
    }

    let command_text = format!(
        "{} {} --open --parent-pid {}",
        quote_arg(&node),
        quote_arg(&server),
        unsafe { GetCurrentProcessId() }
    );
    let mut command = wide(command_text);
    let working_directory = wide(root);
    let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
    startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    let mut process: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };

    let created = unsafe {
        CreateProcessW(
            null(),
            command.as_mut_ptr(),
            null(),
            null(),
            0,
            CREATE_NO_WINDOW,
            null(),
            working_directory.as_ptr(),
            &startup,
            &mut process,
        )
    };
    if created == 0 {
        return Err("Windows could not start the bundled Dirt Map host".to_string());
    }
    unsafe {
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
    }
    Ok(())
}

fn elapsed_ms() -> u64 {
    START
        .get_or_init(Instant::now)
        .elapsed()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

unsafe extern "system" fn on_tick(site: usize) {
    if site == 0 {
        return;
    }
    let Some(api_address) = API.get().copied() else {
        return;
    };
    let api = &*(api_address as *const MlApi);
    let Some(player_pos) = api.player_pos else {
        return;
    };

    let mut position = [0f64; 3];
    if player_pos(site, &mut position) == 0
        || !position[0].is_finite()
        || !position[2].is_finite()
    {
        return;
    }

    let mut machine = None;
    if let Some(controlled) = api.controlled {
        let controlled_object = controlled(site);
        if controlled_object != 0 {
            if let Some(machine_name) = api.machine_name {
                let mut name = [0 as c_char; 96];
                if machine_name(controlled_object, name.as_mut_ptr(), name.len() as c_int) > 0 {
                    let text = CStr::from_ptr(name.as_ptr()).to_string_lossy();
                    let clean: String = text
                        .chars()
                        .filter(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | ' '))
                        .take(60)
                        .collect();
                    if !clean.trim().is_empty() {
                        machine = Some(clean);
                    }
                }
            }
        }
    }

    LAST_TICK_MS.store(elapsed_ms(), Ordering::Relaxed);
    if let Ok(mut latest) = LATEST.lock() {
        *latest = Some(PlayerSample {
            x: position[0],
            z: position[2],
            machine,
        });
    }
}

fn post_json(body: &str) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(
        &"127.0.0.1:8787".parse().expect("static address"),
        Duration::from_millis(120),
    ) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(300)));
    let request = format!(
        "POST /api/telemetry HTTP/1.1\r\nHost: 127.0.0.1:{HOST_PORT}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut reply = [0u8; 64];
    matches!(stream.read(&mut reply), Ok(length) if length >= 12 && &reply[9..12] == b"202")
}

fn sample_json(sample: &PlayerSample) -> String {
    // Game coordinates are centered around their site origin, with X east
    // and Z north. Map space is 0..1024 with Z increasing south.
    let map_x = format!("{:.2}", sample.x + 512.0);
    let map_z = format!("{:.2}", 512.0 - sample.z);
    let machine = sample
        .machine
        .as_ref()
        .map(|name| {
            format!(
                ",\"machines\":[{{\"id\":\"controlled\",\"name\":\"{}\",\"kind\":\"machine\",\"x\":{map_x},\"z\":{map_z},\"heading\":0,\"speed\":0}}]",
                name.replace('"', "")
            )
        })
        .unwrap_or_default();
    format!(
        "{{\"session\":{{\"id\":\"dirt-town-live\",\"mapName\":\"Dirt Town live map\",\"gameBuild\":0,\"modVersion\":\"0.2.0\"}},\"players\":[{{\"id\":\"local-player\",\"name\":\"You\",\"x\":{map_x},\"z\":{map_z},\"heading\":0,\"isSelf\":true}}],\"terrain\":{{\"originX\":0,\"originZ\":0,\"cellSize\":1,\"width\":1024,\"height\":1024}}{machine}}}"
    )
}

fn worker(root: PathBuf) {
    let _ = fs::metadata(&root);
    match launch_host(&root) {
        Ok(()) => log(&root, "bundled host started"),
        Err(error) => log(&root, &format!("host failed to start: {error}")),
    }

    // The official tick event exists only while a site is loaded. A short
    // heartbeat gap tells the host to return to its waiting screen on unload.
    loop {
        thread::sleep(Duration::from_millis(250));
        let last_tick = LAST_TICK_MS.load(Ordering::Relaxed);
        let now = elapsed_ms();
        if last_tick == 0 || now.saturating_sub(last_tick) > 900 {
            continue;
        }
        let sample = LATEST.lock().ok().and_then(|latest| latest.clone());
        if let Some(sample) = sample {
            let _ = post_json(&sample_json(&sample));
        }
    }
}

fn initialise() {
    let Some(root) = address_directory(initialise as *const () as usize) else {
        return;
    };
    let Some(api) = bind_loader() else {
        log(&root, "Dirt Town Mod Loader 4.x API was not found; mod inactive");
        return;
    };
    if api.version < ML_API_VERSION {
        log(&root, &format!("loader API {} is too old", api.version));
        return;
    }
    let Some(player_pos) = api.player_pos else {
        log(&root, "loader did not provide PlayerPos; mod inactive");
        return;
    };
    let _ = player_pos;
    let Some(subscribe) = api.subscribe else {
        log(&root, "loader did not provide Subscribe; mod inactive");
        return;
    };
    let _ = API.set(api as *const MlApi as usize);
    let subscribed = unsafe {
        subscribe(
            MOD_ID.as_ptr().cast::<c_char>(),
            ML_TICK,
            on_tick as *const () as *mut c_void,
        )
    };
    if subscribed == 0 {
        log(&root, "tick event could not be subscribed; live player capture is off");
        return;
    }
    let _ = thread::Builder::new()
        .name("dirt-map-host".to_string())
        .spawn(move || worker(root));
}

#[no_mangle]
pub unsafe extern "system" fn DllMain(
    _module: HMODULE,
    reason: u32,
    _reserved: *mut c_void,
) -> BOOL {
    if reason == 1 && !STARTED.swap(true, Ordering::SeqCst) {
        DisableThreadLibraryCalls(_module);
        let _ = thread::Builder::new()
            .name("dirt-map-init".to_string())
            .spawn(initialise);
    }
    TRUE
}
