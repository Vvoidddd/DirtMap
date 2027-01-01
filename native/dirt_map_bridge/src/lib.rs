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
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{CloseHandle, BOOL, HMODULE, TRUE};
use windows_sys::Win32::System::LibraryLoader::{
    DisableThreadLibraryCalls, GetModuleFileNameW, GetModuleHandleExW, GetModuleHandleW,
    GetProcAddress, GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
    GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, GetCurrentProcessId, CREATE_NO_WINDOW, PROCESS_INFORMATION, STARTUPINFOW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow;

const MOD_ID: &[u8] = b"dirt_map_bridge\0";
const ML_API_VERSION: c_int = 5;
const ML_TICK: c_int = 1;
const HOST_PORT: u16 = 8787;
const TERRAIN_GRID: usize = 256;
const TERRAIN_STEP: f32 = 4.0;
// The host accepts at most 5,000 samples per request. At 60 ticks/s and one
// request every 250 ms, 256 samples fits safely inside that limit.
const TERRAIN_SAMPLES_PER_TICK: usize = 256;
const BRIDGE_VERSION: &str = "0.8.0";

static STARTED: AtomicBool = AtomicBool::new(false);
static LAST_TICK_MS: AtomicU64 = AtomicU64::new(0);
static API: OnceLock<usize> = OnceLock::new();
static LATEST: Mutex<Option<PlayerSample>> = Mutex::new(None);
static START: OnceLock<Instant> = OnceLock::new();
static TERRAIN: Mutex<Option<TerrainState>> = Mutex::new(None);
static TERRAIN_SAMPLES_OUT: Mutex<Vec<TerrainSampleOut>> = Mutex::new(Vec::new());
static TERRAIN_CHANGES_OUT: Mutex<Vec<TerrainChangeOut>> = Mutex::new(Vec::new());
static JOBS_OUT: Mutex<Vec<JobOut>> = Mutex::new(Vec::new());
static JOBS_SUPPORTED: AtomicBool = AtomicBool::new(false);
static JOB_TICK: AtomicU64 = AtomicU64::new(0);
static PREVIOUS_MOVEMENT: Mutex<Option<(usize, f64, f64, f64)>> = Mutex::new(None);
static TERRAIN_SUCCESS_LOGGED: AtomicBool = AtomicBool::new(false);
static TERRAIN_FAILURE_LOGGED: AtomicBool = AtomicBool::new(false);
static JOBS_SUCCESS_LOGGED: AtomicBool = AtomicBool::new(false);
static LAST_DIRECT_SITE: AtomicUsize = AtomicUsize::new(0);
static TERRAIN_META: Mutex<TerrainMeta> = Mutex::new(TerrainMeta::STOCK);

unsafe extern "C" {
    fn dm_read_memory(address: *const c_void, output: *mut c_void, size: usize) -> c_int;
    fn dm_read_game_string(string_address: usize, output: *mut c_char, capacity: c_int) -> c_int;
    fn dm_call_ground_height_v2(
        storage: *mut c_void,
        call_address: usize,
        x: f64,
        z: f64,
        output: *mut f64,
    ) -> c_int;
    fn dm_call_ground_material(
        output: *mut u8,
        storage: *mut c_void,
        call_address: usize,
        position: *mut [f64; 4],
    ) -> c_int;
    fn dm_call_ground_name(
        output: *mut c_char,
        capacity: c_int,
        storage: *mut c_void,
        call_address: usize,
        material_id: c_int,
    ) -> c_int;
}

#[repr(C)]
struct MlApi {
    version: c_int,
    loader_version: *const c_char,
    game: *mut u8,
    log: *const c_void,
    subscribe: Option<unsafe extern "system" fn(*const c_char, c_int, *mut c_void) -> c_int>,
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
    player_pos: Option<unsafe extern "system" fn(usize, *mut [f64; 3]) -> c_int>,
    machine_name: Option<unsafe extern "system" fn(usize, *mut c_char, c_int) -> c_int>,
    hook_call: *const c_void,
    game_id: *const c_char,
    game_version: *const c_char,
    steam_branch: *const c_char,
    engine: c_int,
    luau: *const c_void,
    luau_function: *const c_void,
    session: *const c_void,
    simulator: *const c_void,
}

#[derive(Clone)]
struct PlayerSample {
    x: f64,
    z: f64,
    heading: f64,
    machine: Option<String>,
    site: usize,
}

#[derive(Clone, Copy)]
struct TerrainFns {
    height_check: usize,
    height_store: usize,
    height_call: usize,
    material_check: usize,
    material_store: usize,
    material_call: usize,
    name_check: usize,
    name_store: usize,
    name_call: usize,
}

struct TerrainState {
    functions: TerrainFns,
    site: usize,
    cursor: usize,
    baseline: Vec<f32>,
    revision: u64,
}

struct TerrainSampleOut {
    id: String,
    x: f32,
    z: f32,
    height: f32,
    material: String,
}

struct TerrainChangeOut {
    id: String,
    x: f32,
    z: f32,
    material: String,
    cut: f32,
    fill: f32,
    delta_height: f32,
}

#[derive(Clone, Copy)]
struct DirectGround {
    width: u32,
    height: u32,
    cell_size: f32,
    origin_x: i32,
    origin_z: i32,
    base_cells: usize,
    edit_table: usize,
    edit_keys: usize,
    edit_values: usize,
    edit_capacity: u32,
    edit_size: u32,
    floor_heights: usize,
}

#[derive(Clone, Copy)]
struct TerrainMeta {
    origin_x: f32,
    origin_z: f32,
    cell_size: f32,
    width: u32,
    height: u32,
}

impl TerrainMeta {
    const STOCK: Self = Self {
        origin_x: 0.0,
        origin_z: 0.0,
        cell_size: TERRAIN_STEP,
        width: TERRAIN_GRID as u32,
        height: TERRAIN_GRID as u32,
    };
}

#[derive(Clone)]
struct JobOut {
    id: String,
    name: String,
    sheet: i64,
    material: String,
    x: f32,
    z: f32,
    width: f32,
    length: f32,
    yaw: f32,
    done: bool,
    progress: f32,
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
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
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
    let log_root = std::env::var_os("DIRT_MAP_LOG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.to_path_buf());
    let _ = fs::create_dir_all(&log_root);
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_root.join("dirt_map_bridge.log"))
    {
        let _ = writeln!(file, "{message}");
    }
}

fn runtime_log(message: &str) {
    let root = std::env::var_os("DIRT_MAP_LOG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let _ = fs::create_dir_all(&root);
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(root.join("dirt_map_bridge.log"))
    {
        let _ = writeln!(file, "{message}");
    }
}

fn launch_host(root: &Path) -> Result<(), String> {
    let bundled = std::env::var_os("DIRT_MAP_RUNTIME")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("docs").join("runtime"));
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
        AllowSetForegroundWindow(process.dwProcessId);
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
    }
    Ok(())
}

unsafe fn read_value<T: Copy>(address: usize) -> Option<T> {
    if address < 0x10000 {
        return None;
    }
    Some(std::ptr::read_unaligned(address as *const T))
}

fn guarded_read<T: Copy>(address: usize) -> Option<T> {
    if address < 0x10000 {
        return None;
    }
    let mut value = std::mem::MaybeUninit::<T>::uninit();
    let read = unsafe {
        dm_read_memory(
            address as *const c_void,
            value.as_mut_ptr().cast::<c_void>(),
            std::mem::size_of::<T>(),
        )
    };
    (read != 0).then(|| unsafe { value.assume_init() })
}

fn executable_sections(game_base: usize) -> Vec<(usize, usize)> {
    unsafe {
        let Some(dos_offset) = read_value::<u32>(game_base + 0x3c) else {
            return Vec::new();
        };
        let nt = game_base + dos_offset as usize;
        let Some(section_count) = read_value::<u16>(nt + 6) else {
            return Vec::new();
        };
        let Some(optional_size) = read_value::<u16>(nt + 20) else {
            return Vec::new();
        };
        let first_section = nt + 24 + optional_size as usize;
        let mut sections = Vec::new();
        for index in 0..section_count as usize {
            let header = first_section + index * 40;
            let Some(virtual_size) = read_value::<u32>(header + 8) else {
                break;
            };
            let Some(virtual_address) = read_value::<u32>(header + 12) else {
                break;
            };
            let Some(raw_size) = read_value::<u32>(header + 16) else {
                break;
            };
            let Some(characteristics) = read_value::<u32>(header + 36) else {
                break;
            };
            if characteristics & 0x2000_0000 != 0 {
                sections.push((
                    game_base + virtual_address as usize,
                    virtual_size.max(raw_size) as usize,
                ));
            }
        }
        sections
    }
}

fn find_unique_pattern(sections: &[(usize, usize)], pattern: &[u8]) -> Option<usize> {
    let mut found = 0usize;
    let mut matches = 0u8;
    for (address, size) in sections {
        if pattern.len() > *size {
            continue;
        }
        let bytes = unsafe { std::slice::from_raw_parts(*address as *const u8, *size) };
        for offset in 0..=(bytes.len() - pattern.len()) {
            if &bytes[offset..offset + pattern.len()] == pattern {
                found = *address + offset;
                matches = matches.saturating_add(1);
            }
        }
    }
    (matches == 1).then_some(found)
}

fn displacement_after(
    sections: &[(usize, usize)],
    start: usize,
    span: usize,
    operation: &[u8],
) -> Option<(usize, usize)> {
    for (section, size) in sections {
        let end = section.saturating_add(*size);
        if start + span <= *section || start >= end {
            continue;
        }
        let search_start = start.max(*section);
        let search_end = (start + span).min(end);
        if operation.len() + 4 > search_end.saturating_sub(search_start) {
            continue;
        }
        let bytes = unsafe {
            std::slice::from_raw_parts(search_start as *const u8, search_end - search_start)
        };
        for offset in 0..=(bytes.len() - operation.len() - 4) {
            if &bytes[offset..offset + operation.len()] != operation {
                continue;
            }
            let displacement_offset = offset + operation.len();
            let displacement =
                unsafe { read_value::<u32>(search_start + displacement_offset) }? as usize;
            let after = search_start + displacement_offset + 4;
            return Some((displacement, after));
        }
    }
    None
}

fn scan_terrain_functions(game_base: usize) -> Option<TerrainFns> {
    const H_OLD: &[u8] = &[
        0x48, 0x83, 0xEC, 0x78, 0x4C, 0x8B, 0x49, 0x08, 0x48, 0x63, 0xD2, 0x48, 0x8D, 0x44, 0x24,
        0x5F,
    ];
    const H_NEW: &[u8] = &[
        0x48, 0x83, 0xEC, 0x48, 0xC5, 0xF0, 0x57, 0xC9, 0x48, 0x8B, 0x41, 0x08, 0x48, 0x63, 0xD2,
        0xC4, 0xC1, 0x73, 0x5A, 0x50, 0x08,
    ];
    const M_OLD: &[u8] = &[
        0x56, 0x53, 0x48, 0x83, 0xEC, 0x78, 0x4C, 0x8B, 0x4A, 0x08, 0x48, 0x8D, 0x44, 0x24, 0x5F,
        0x48, 0x89, 0xCB, 0x48, 0x89, 0xD6, 0x48, 0x83, 0xE0, 0xE0,
    ];
    const M_REORDERED: &[u8] = &[
        0x56, 0x53, 0x48, 0x83, 0xEC, 0x78, 0x48, 0x89, 0xD6, 0x48, 0x8D, 0x54, 0x24, 0x5F, 0x48,
        0x89, 0xCB, 0x4C, 0x8B, 0x4E, 0x08, 0x48, 0x83, 0xE2, 0xE0,
    ];
    const M_R10: &[u8] = &[
        0x56, 0x53, 0x48, 0x83, 0xEC, 0x78, 0x48, 0x89, 0xD6, 0x48, 0x8D, 0x54, 0x24, 0x5F, 0x48,
        0x89, 0xCB, 0x4C, 0x8B, 0x56, 0x08, 0x48, 0x83, 0xE2, 0xE0,
    ];

    let sections = executable_sections(game_base);
    let (height, height_new, _) = if let Some(address) = find_unique_pattern(&sections, H_OLD) {
        (address, false, 0usize)
    } else if let Some(address) = find_unique_pattern(&sections, H_NEW) {
        (address, true, 0usize)
    } else {
        return None;
    };
    let (height_check, _) = if height_new {
        displacement_after(&sections, height, 0xc4, &[0x48, 0x83, 0xB8])?
    } else {
        displacement_after(&sections, height, 0x80, &[0x49, 0x83, 0xB9])?
    };
    let (height_store, _) = if height_new {
        displacement_after(&sections, height, 0xc4, &[0x48, 0x8D, 0x88])?
    } else {
        displacement_after(&sections, height, 0x80, &[0x49, 0x8D, 0x89])?
    };
    let (height_call, _) = if height_new {
        displacement_after(&sections, height, 0xc4, &[0x77, 0xFF, 0x90])?
    } else {
        displacement_after(&sections, height, 0x80, &[0x41, 0xFF, 0x91])?
    };

    let (material, r10) = if let Some(address) = find_unique_pattern(&sections, M_OLD) {
        (address, false)
    } else if let Some(address) = find_unique_pattern(&sections, M_REORDERED) {
        (address, false)
    } else if let Some(address) = find_unique_pattern(&sections, M_R10) {
        (address, true)
    } else {
        return None;
    };
    let (material_check, _) = displacement_after(
        &sections,
        material,
        0x90,
        if r10 {
            &[0x49, 0x83, 0xBA]
        } else {
            &[0x49, 0x83, 0xB9]
        },
    )?;
    let (material_store, _) = displacement_after(
        &sections,
        material,
        0x90,
        if r10 {
            &[0x49, 0x8D, 0x92]
        } else {
            &[0x49, 0x8D, 0x91]
        },
    )?;
    let (material_call, after_call) = displacement_after(
        &sections,
        material,
        0x90,
        if r10 {
            &[0x41, 0xFF, 0x92]
        } else {
            &[0x41, 0xFF, 0x91]
        },
    )?;
    let (name_check, _) = displacement_after(&sections, after_call, 0x40, &[0x48, 0x83, 0xB8])?;
    let (name_store, _) = displacement_after(&sections, after_call, 0x40, &[0x48, 0x8D, 0x90])?;
    let (_, after_name_store) =
        displacement_after(&sections, after_call, 0x40, &[0x48, 0x8D, 0x90])?;
    let (name_call, _) = displacement_after(&sections, after_name_store, 0x10, &[0xFF, 0x90])?;

    if height_call != height_store + 0x18
        || material_call != material_store + 0x18
        || name_call != name_store + 0x18
    {
        return None;
    }
    Some(TerrainFns {
        height_check,
        height_store,
        height_call,
        material_check,
        material_store,
        material_call,
        name_check,
        name_store,
        name_call,
    })
}

unsafe fn ground_height(machine: usize, functions: &TerrainFns, x: f32, z: f32) -> Option<f32> {
    let check = guarded_read::<usize>(machine + functions.height_check)?;
    let storage = guarded_read::<usize>(machine + functions.height_store)?;
    let call = guarded_read::<usize>(machine + functions.height_call)?;
    if check == 0 || storage == 0 || call == 0 {
        return None;
    }
    let mut value = 0f64;
    let called =
        dm_call_ground_height_v2(storage as *mut c_void, call, x as f64, z as f64, &mut value);
    (called != 0 && value.is_finite() && value.abs() < 10_000.0).then_some(value as f32)
}

unsafe fn ground_material(
    machine: usize,
    functions: &TerrainFns,
    x: f64,
    height: f32,
    z: f64,
) -> String {
    let Some(check) = guarded_read::<usize>(machine + functions.material_check) else {
        return "unknown".to_string();
    };
    let Some(storage) = guarded_read::<usize>(machine + functions.material_store) else {
        return "unknown".to_string();
    };
    let Some(call) = guarded_read::<usize>(machine + functions.material_call) else {
        return "unknown".to_string();
    };
    if check == 0 || storage == 0 || call == 0 {
        return "unknown".to_string();
    }
    let mut position = [x, height as f64, z, 0.0];
    let mut output = [0u8; 64];
    if dm_call_ground_material(
        output.as_mut_ptr(),
        storage as *mut c_void,
        call,
        &mut position,
    ) == 0
    {
        return "unknown".to_string();
    }
    let material_id = i32::from_ne_bytes(output[0..4].try_into().unwrap_or([255; 4]));
    if material_id < 0 {
        return "unknown".to_string();
    }
    let Some(name_check) = guarded_read::<usize>(machine + functions.name_check) else {
        return format!("material_{material_id}");
    };
    let Some(name_storage) = guarded_read::<usize>(machine + functions.name_store) else {
        return format!("material_{material_id}");
    };
    let Some(name_call) = guarded_read::<usize>(machine + functions.name_call) else {
        return format!("material_{material_id}");
    };
    if name_check == 0 || name_storage == 0 || name_call == 0 {
        return format!("material_{material_id}");
    }
    let mut name = [0 as c_char; 48];
    if dm_call_ground_name(
        name.as_mut_ptr(),
        48,
        name_storage as *mut c_void,
        name_call,
        material_id,
    ) == 0
    {
        return format!("material_{material_id}");
    }
    let value = CStr::from_ptr(name.as_ptr()).to_string_lossy().to_string();
    if value.is_empty() {
        format!("material_{material_id}")
    } else {
        value
    }
}

unsafe fn game_string(address: usize) -> String {
    let mut buffer = [0 as c_char; 401];
    if dm_read_game_string(address, buffer.as_mut_ptr(), buffer.len() as c_int) == 0 {
        return String::new();
    }
    CStr::from_ptr(buffer.as_ptr())
        .to_string_lossy()
        .trim()
        .to_string()
}

unsafe fn counted_list(site: usize, offset: usize) -> (usize, usize) {
    let Some(pointer) = guarded_read::<usize>(site + offset) else {
        return (0, 0);
    };
    let Some(count) = guarded_read::<u64>(site + offset + 8) else {
        return (0, 0);
    };
    if pointer < 0x10000 || count > 256 {
        (0, 0)
    } else {
        (pointer, count as usize)
    }
}

unsafe fn sample_jobs(site: usize) {
    // Dirt Town 0.2.0 staging5 (d92831bb5c11). These are the same verified
    // offsets the public Mod Loader uses for its documented world.jobs() API.
    const TASKS_OFFSET: usize = 0x40e8;
    const MISSION_POINTER: usize = 0x0ae8;
    const STATES_FROM_MISSION: usize = 0x01e0;
    const DONE_FROM_MISSION: usize = 0x0128;
    const TASK_STRIDE: usize = 0x0168;
    const STATE_STRIDE: usize = 0x00a0;
    const DONE_STRIDE: usize = 0x0014;
    const AREA_OFFSET: usize = 0x00c8;

    let (tasks_pointer, task_count) = counted_list(site, TASKS_OFFSET);
    if tasks_pointer == 0 || task_count == 0 {
        if let Ok(mut jobs) = JOBS_OUT.lock() {
            jobs.clear();
        }
        return;
    }
    let mission = guarded_read::<usize>(site + MISSION_POINTER).unwrap_or(0);
    let (states_pointer, state_count) = if mission >= 0x10000 {
        let pointer = guarded_read::<usize>(mission + STATES_FROM_MISSION).unwrap_or(0);
        let count = guarded_read::<u64>(mission + STATES_FROM_MISSION + 8).unwrap_or(0);
        (pointer, count as usize)
    } else {
        (0, 0)
    };
    let (done_pointer, done_count) = if mission >= 0x10000 {
        let pointer = guarded_read::<usize>(mission + DONE_FROM_MISSION).unwrap_or(0);
        let count = guarded_read::<u64>(mission + DONE_FROM_MISSION + 8).unwrap_or(0);
        (pointer, count as usize)
    } else {
        (0, 0)
    };

    let mut jobs = Vec::with_capacity(task_count.min(256));
    for index in 0..task_count.min(256) {
        let task = tasks_pointer + index * TASK_STRIDE;
        let Some(area) = guarded_read::<[f32; 6]>(task + AREA_OFFSET) else {
            break;
        };
        if !area.iter().all(|value| value.is_finite()) {
            continue;
        }
        let mut done = false;
        let mut progress = 0f32;
        if index < state_count && states_pointer >= 0x10000 {
            let state = states_pointer + index * STATE_STRIDE;
            done = guarded_read::<u8>(state).unwrap_or(0) != 0;
            progress = guarded_read::<f32>(state + 4)
                .unwrap_or(0.0)
                .clamp(0.0, 1.0);
        }
        if index < done_count && done_pointer >= 0x10000 {
            let record = done_pointer + index * DONE_STRIDE;
            done = guarded_read::<i32>(record).unwrap_or(-1) >= 0;
        }
        let name = game_string(task + 8);
        if name.is_empty() {
            continue;
        }
        let sheet_text = game_string(task + 0x28);
        let sheet = sheet_text.parse::<i64>().unwrap_or(index as i64 + 1);
        jobs.push(JobOut {
            id: format!("job-{}", sheet),
            name,
            sheet,
            material: game_string(task + 0x88),
            x: area[0],
            z: area[1],
            width: area[2],
            length: area[3],
            yaw: ((area[4] % 360.0) + 360.0) % 360.0,
            done,
            progress,
        });
    }
    if let Ok(mut output) = JOBS_OUT.lock() {
        *output = jobs;
    }
    let job_count = JOBS_OUT.lock().map(|output| output.len()).unwrap_or(0);
    if job_count > 0 && !JOBS_SUCCESS_LOGGED.swap(true, Ordering::Relaxed) {
        runtime_log(&format!(
            "mission capture produced {job_count} area record(s)"
        ));
    }
}

fn direct_ground(site: usize) -> Option<DirectGround> {
    // Dirt Town staging5 27700264, verified by the public core-optimizations work.
    const WORLD_GROUND: usize = 0x1bb8;
    const GROUND_WIDTH: usize = 0x09c;
    const GROUND_HEIGHT: usize = 0x0a0;
    const GROUND_CELL_SIZE: usize = 0x0ac;
    const GROUND_ORIGIN_X: usize = 0x0bc;
    const GROUND_ORIGIN_Z: usize = 0x0c0;
    const CELLS_BASE: usize = 0x008;
    const BASE_CELLS: usize = 0x0e8;
    const EDIT_MAP: usize = 0x130;
    const FLOOR_OFFSET: usize = 0x14a38;

    let ground = site.checked_add(WORLD_GROUND)?;
    let width_raw = guarded_read::<u32>(ground + GROUND_WIDTH);
    let height_raw = guarded_read::<u32>(ground + GROUND_HEIGHT);
    let cell_size_raw = guarded_read::<f32>(ground + GROUND_CELL_SIZE);
    let origin_x_raw = guarded_read::<i32>(ground + GROUND_ORIGIN_X);
    let origin_z_raw = guarded_read::<i32>(ground + GROUND_ORIGIN_Z);
    let base_raw = guarded_read::<usize>(ground + CELLS_BASE + BASE_CELLS);
    if LAST_DIRECT_SITE.swap(site, Ordering::Relaxed) != site {
        runtime_log(&format!(
            "direct ground diagnostic: site={site:#x}, ground={ground:#x}, width={width_raw:?}, height={height_raw:?}, cell_size={cell_size_raw:?}, origin=({origin_x_raw:?}, {origin_z_raw:?}), base_cells={base_raw:#x?}"
        ));
    }
    let width = width_raw?;
    let height = height_raw?;
    if !terrain_grid_supported(width, height) {
        return None;
    }
    let cell_size = cell_size_raw?;
    if !cell_size.is_finite() || !(0.01..=100.0).contains(&cell_size) {
        return None;
    }
    let origin_x = origin_x_raw?;
    let origin_z = origin_z_raw?;
    let base_cells = base_raw?;
    if base_cells < 0x10000 {
        return None;
    }
    let map = ground + CELLS_BASE + EDIT_MAP;
    let edit_keys = guarded_read::<usize>(map).unwrap_or(0);
    let edit_size = guarded_read::<u32>(map + 8).unwrap_or(0);
    let edit_table = guarded_read::<usize>(map + 0x10).unwrap_or(0);
    let edit_capacity = guarded_read::<u32>(map + 0x18).unwrap_or(0);
    let edit_values = guarded_read::<usize>(map + 0x20).unwrap_or(0);
    let floor_heights = guarded_read::<usize>(site + FLOOR_OFFSET)
        .and_then(|header| guarded_read::<usize>(header + 0x130))
        .unwrap_or(0);

    Some(DirectGround {
        width,
        height,
        cell_size,
        origin_x,
        origin_z,
        base_cells,
        edit_table,
        edit_keys,
        edit_values,
        edit_capacity,
        edit_size,
        floor_heights,
    })
}

fn terrain_grid_supported(width: u32, height: u32) -> bool {
    width > 0 && height > 0 && width <= 16_384 && height <= 16_384
}

fn terrain_material_name(material_id: usize) -> &'static str {
    match material_id {
        0 => "sand",
        1 => "gravel",
        2 => "clay",
        3 => "asphalt",
        4 => "ice",
        5 => "snow",
        6 => "rock",
        7 => "roadmix",
        8 => "concrete",
        9 => "duff",
        10 => "topsoil",
        11 => "moraine",
        12 => "dirt",
        13 => "quartz",
        14 => "quartz_gravel",
        15 => "rusty_ore",
        16 => "blue_ore_2",
        17 => "rusty_ore_2",
        _ => "unknown",
    }
}

fn terrain_sample_position(
    column: usize,
    row: usize,
    output_size: usize,
    source_size: u32,
    source_cell_size: f32,
) -> (f32, f32) {
    let step = source_size as f32 * source_cell_size / output_size as f32;
    ((column as f32 + 0.5) * step, (row as f32 + 0.5) * step)
}

fn edited_ground_cell(ground: &DirectGround, cell: u32) -> Option<[u8; 32]> {
    if ground.edit_size == 0
        || ground.edit_capacity == 0
        || ground.edit_table < 0x10000
        || ground.edit_keys < 0x10000
        || ground.edit_values < 0x10000
        || !ground.edit_capacity.is_power_of_two()
    {
        return None;
    }
    let mask = ground.edit_capacity - 1;
    let hash = (cell as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    let mut index = ((hash ^ (hash >> 32)) as u32) & mask;
    for _ in 0..ground.edit_capacity.min(1024) {
        let entry = guarded_read::<u32>(ground.edit_table + index as usize * 4)?;
        if entry == 0 {
            return None;
        }
        let slot = entry.checked_sub(1)?;
        let key = guarded_read::<u32>(ground.edit_keys + slot as usize * 4)?;
        if key == cell {
            return guarded_read::<[u8; 32]>(ground.edit_values + slot as usize * 32);
        }
        index = (index + 1) & mask;
    }
    None
}

fn ground_cell_sample(ground: &DirectGround, x: f32, z: f32) -> Option<(f32, &'static str)> {
    if !x.is_finite() || !z.is_finite() || !ground.cell_size.is_finite() || ground.cell_size <= 0.0
    {
        return None;
    }
    let column = ((x as f64 / ground.cell_size as f64).floor() - ground.origin_x as f64) as i64;
    let row = ((z as f64 / ground.cell_size as f64).floor() - ground.origin_z as f64) as i64;
    if column < 0 || row < 0 || column >= ground.width as i64 || row >= ground.height as i64 {
        return None;
    }
    let column = column as u32;
    let row = row as u32;
    let cell = row.checked_mul(ground.width)?.checked_add(column)?;
    if cell >= ground.width.saturating_mul(ground.height) {
        return None;
    }
    let record = edited_ground_cell(ground, cell)
        .or_else(|| guarded_read::<[u8; 32]>(ground.base_cells + cell as usize * 32))?;
    let base = f32::from_le_bytes(record[0..4].try_into().ok()?);
    let materials = u32::from_le_bytes(record[12..16].try_into().ok()?);
    let mut height = base;
    let mut top_layer = None;
    for layer in 0..4 {
        let thickness = f32::from_le_bytes(record[16 + layer * 4..20 + layer * 4].try_into().ok()?);
        if !thickness.is_finite() || thickness < -0.001 || thickness > 20.0 {
            return None;
        }
        if thickness > 0.0 {
            height += thickness;
            top_layer = Some(layer);
        }
    }
    if !height.is_finite() || height.abs() > 10_000.0 {
        return None;
    }
    if ground.floor_heights >= 0x10000 {
        if let Some(floor) = guarded_read::<f32>(ground.floor_heights + cell as usize * 4) {
            if floor.is_finite() && floor > height {
                height = floor;
            }
        }
    }
    let material_id = top_layer
        .map(|layer| ((materials >> (layer * 8)) & 0x1f) as usize)
        .unwrap_or(usize::MAX);
    let material = terrain_material_name(material_id);
    Some((height, material))
}

fn sample_terrain(machine: usize, site: usize) {
    let Ok(mut guard) = TERRAIN.try_lock() else {
        return;
    };
    let Some(state) = guard.as_mut() else {
        return;
    };
    if state.site != site {
        state.site = site;
        state.cursor = 0;
        state.revision = 0;
        state.baseline.fill(f32::NAN);
        if let Ok(mut output) = TERRAIN_SAMPLES_OUT.lock() {
            output.clear();
        }
        if let Ok(mut output) = TERRAIN_CHANGES_OUT.lock() {
            output.clear();
        }
    }
    let mut samples = Vec::with_capacity(TERRAIN_SAMPLES_PER_TICK);
    let mut changes = Vec::new();
    let mut produced_height = false;
    let direct = direct_ground(site);
    let output_origin_x = direct
        .map(|ground| ground.origin_x as f32 * ground.cell_size)
        .unwrap_or(0.0);
    let output_origin_z = direct
        .map(|ground| ground.origin_z as f32 * ground.cell_size)
        .unwrap_or(0.0);
    let output_step_x = direct
        .map(|ground| ground.width as f32 * ground.cell_size / TERRAIN_GRID as f32)
        .unwrap_or(TERRAIN_STEP);
    let output_step_z = direct
        .map(|ground| ground.height as f32 * ground.cell_size / TERRAIN_GRID as f32)
        .unwrap_or(TERRAIN_STEP);
    if let Ok(mut meta) = TERRAIN_META.lock() {
        *meta = TerrainMeta {
            origin_x: output_origin_x,
            origin_z: output_origin_z,
            cell_size: output_step_x,
            width: TERRAIN_GRID as u32,
            height: TERRAIN_GRID as u32,
        };
    }
    for _ in 0..TERRAIN_SAMPLES_PER_TICK {
        let index = state.cursor;
        let column = index % TERRAIN_GRID;
        let row = index / TERRAIN_GRID;
        let (map_x, map_z) = if let Some(ground) = direct {
            let (x, z) =
                terrain_sample_position(column, row, TERRAIN_GRID, ground.width, ground.cell_size);
            (output_origin_x + x, output_origin_z + z)
        } else {
            (
                (column as f32 + 0.5) * TERRAIN_STEP,
                (row as f32 + 0.5) * TERRAIN_STEP,
            )
        };

        let reading = if let Some(ground) = direct {
            ground_cell_sample(&ground, map_x, map_z)
        } else {
            unsafe { ground_height(machine, &state.functions, map_x, map_z) }.map(|height| {
                let material = unsafe {
                    ground_material(
                        machine,
                        &state.functions,
                        map_x as f64,
                        height - 0.2,
                        map_z as f64,
                    )
                };
                (
                    height,
                    match material.as_str() {
                        "sand" => "sand",
                        "gravel" => "gravel",
                        "clay" => "clay",
                        "asphalt" => "asphalt",
                        "ice" => "ice",
                        "snow" => "snow",
                        "rock" => "rock",
                        "roadmix" => "roadmix",
                        "concrete" => "concrete",
                        "duff" => "duff",
                        "topsoil" => "topsoil",
                        "moraine" => "moraine",
                        "dirt" => "dirt",
                        "quartz" => "quartz",
                        "quartz_gravel" => "quartz_gravel",
                        "rusty_ore" => "rusty_ore",
                        "blue_ore_2" => "blue_ore_2",
                        "rusty_ore_2" => "rusty_ore_2",
                        _ => "unknown",
                    },
                )
            })
        };

        if let Some((height, material_static)) = reading {
            produced_height = true;
            let material = material_static.to_string();
            let id = format!("{column}:{row}");
            samples.push(TerrainSampleOut {
                id: id.clone(),
                x: map_x,
                z: map_z,
                height,
                material: material.clone(),
            });
            let baseline = state.baseline[index];
            if !baseline.is_finite() {
                state.baseline[index] = height;
            } else {
                let difference = height - baseline;
                if difference.abs() >= 0.015 {
                    let volume = difference * output_step_x * output_step_z;
                    changes.push(TerrainChangeOut {
                        id,
                        x: map_x,
                        z: map_z,
                        material,
                        cut: (-volume).max(0.0),
                        fill: volume.max(0.0),
                        delta_height: difference,
                    });
                }
            }
        }

        state.cursor += 1;
        if state.cursor >= TERRAIN_GRID * TERRAIN_GRID {
            state.cursor = 0;
            state.revision = state.revision.wrapping_add(1);
        }
    }
    if let Ok(mut output) = TERRAIN_SAMPLES_OUT.lock() {
        output.extend(samples);
    }
    if let Ok(mut output) = TERRAIN_CHANGES_OUT.lock() {
        output.extend(changes);
    }
    if produced_height && !TERRAIN_SUCCESS_LOGGED.swap(true, Ordering::Relaxed) {
        runtime_log("terrain sampler produced its first safe ground reading");
    } else if !produced_height && !TERRAIN_FAILURE_LOGGED.swap(true, Ordering::Relaxed) {
        runtime_log("terrain ground query was guarded off for this pass");
    }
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
    if player_pos(site, &mut position) == 0 || !position[0].is_finite() || !position[2].is_finite()
    {
        return;
    }

    let mut machine = None;
    let mut controlled_object = 0usize;
    if let Some(controlled) = api.controlled {
        controlled_object = controlled(site);
        if controlled_object != 0 {
            if let Some(machine_name) = api.machine_name {
                let mut name = [0 as c_char; 96];
                if machine_name(controlled_object, name.as_mut_ptr(), name.len() as c_int) > 0 {
                    let text = CStr::from_ptr(name.as_ptr()).to_string_lossy();
                    let clean: String = text
                        .chars()
                        .filter(|character| {
                            character.is_ascii_alphanumeric()
                                || matches!(character, '_' | '-' | ' ')
                        })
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
    let mut heading = 0.0;
    if let Ok(mut previous) = PREVIOUS_MOVEMENT.lock() {
        if let Some((previous_site, previous_x, previous_z, previous_heading)) = *previous {
            if previous_site == site {
                let delta_x = position[0] - previous_x;
                let delta_z = position[2] - previous_z;
                let movement_squared = delta_x * delta_x + delta_z * delta_z;
                heading = if movement_squared >= 0.0025 {
                    // Map-space arrow heading: zero is north/up and angles turn clockwise.
                    delta_x.atan2(-delta_z).to_degrees().rem_euclid(360.0)
                } else {
                    previous_heading
                };
            }
        }
        *previous = Some((site, position[0], position[2], heading));
    }
    if JOBS_SUPPORTED.load(Ordering::Relaxed) {
        let tick = JOB_TICK.fetch_add(1, Ordering::Relaxed) + 1;
        if tick % 30 == 0 {
            sample_jobs(site);
        }
    }
    if JOBS_SUPPORTED.load(Ordering::Relaxed) {
        // The direct ground-cell layout is verified for this build and works
        // even on foot or in stock machines that carry no query callable.
        sample_terrain(controlled_object, site);
    } else if controlled_object != 0
        && machine
            .as_deref()
            .is_some_and(|name| !name.eq_ignore_ascii_case("walker"))
    {
        sample_terrain(controlled_object, site);
    }
    if let Ok(mut latest) = LATEST.lock() {
        *latest = Some(PlayerSample {
            x: position[0],
            z: position[2],
            heading,
            machine,
            site,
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

fn sample_json(
    sample: &PlayerSample,
    terrain_samples: &[TerrainSampleOut],
    terrain_changes: &[TerrainChangeOut],
    terrain_revision: u64,
    jobs: &[JobOut],
) -> String {
    let terrain = TERRAIN_META
        .lock()
        .map(|meta| *meta)
        .unwrap_or(TerrainMeta::STOCK);
    // Site-space coordinates already span the 0..1024 metre map grid.
    let map_x = format!("{:.2}", sample.x);
    let map_z = format!("{:.2}", sample.z);
    let machine = sample
        .machine
        .as_ref()
        .map(|name| {
            format!(
                ",\"machines\":[{{\"id\":\"controlled\",\"name\":\"{}\",\"kind\":\"machine\",\"x\":{map_x},\"z\":{map_z},\"heading\":{:.1},\"speed\":0}}]",
                name.replace('"', ""),
                sample.heading
            )
        })
        .unwrap_or_default();
    let samples = terrain_samples
        .iter()
        .map(|sample| {
            format!(
                "{{\"id\":\"{}\",\"x\":{:.1},\"z\":{:.1},\"height\":{:.3},\"material\":\"{}\"}}",
                sample.id, sample.x, sample.z, sample.height, sample.material
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    let changes = terrain_changes
        .iter()
        .map(|change| {
            format!(
                "{{\"id\":\"{}\",\"x\":{:.1},\"z\":{:.1},\"material\":\"{}\",\"cutM3\":{:.3},\"fillM3\":{:.3},\"deltaHeight\":{:.3}}}",
                change.id,
                change.x,
                change.z,
                change.material,
                change.cut,
                change.fill,
                change.delta_height
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    let jobs = jobs
        .iter()
        .map(|job| {
            format!(
                "{{\"id\":\"{}\",\"name\":\"{}\",\"sheet\":{},\"material\":\"{}\",\"x\":{:.2},\"z\":{:.2},\"width\":{:.2},\"length\":{:.2},\"yaw\":{:.2},\"done\":{},\"progress\":{:.3}}}",
                job.id,
                job.name.replace('"', ""),
                job.sheet,
                job.material.replace('"', ""),
                job.x,
                job.z,
                job.width,
                job.length,
                job.yaw,
                job.done,
                job.progress
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    format!(
        "{{\"session\":{{\"id\":\"dirt-town-{:x}\",\"mapName\":\"Dirt Town live map\",\"gameBuild\":0,\"modVersion\":\"{BRIDGE_VERSION}\"}},\"players\":[{{\"id\":\"local-player\",\"name\":\"You\",\"x\":{map_x},\"z\":{map_z},\"heading\":{:.1},\"isSelf\":true}}],\"jobs\":[{}],\"terrain\":{{\"originX\":{:.2},\"originZ\":{:.2},\"cellSize\":{:.4},\"width\":{},\"height\":{},\"revision\":{},\"samples\":[{}],\"changes\":[{}]}}{machine}}}",
        sample.site,
        sample.heading,
        jobs,
        terrain.origin_x,
        terrain.origin_z,
        terrain.cell_size,
        terrain.width,
        terrain.height,
        terrain_revision,
        samples,
        changes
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
    let mut last_post_ms = 0u64;
    loop {
        thread::sleep(Duration::from_millis(250));
        let last_tick = LAST_TICK_MS.load(Ordering::Relaxed);
        let now = elapsed_ms();
        if last_tick == 0 || now.saturating_sub(last_tick) > 900 {
            continue;
        }
        let sample = LATEST.lock().ok().and_then(|latest| latest.clone());
        if let Some(sample) = sample {
            let terrain_samples = TERRAIN_SAMPLES_OUT
                .lock()
                .map(|mut samples| std::mem::take(&mut *samples))
                .unwrap_or_default();
            let terrain_changes = TERRAIN_CHANGES_OUT
                .lock()
                .map(|mut changes| std::mem::take(&mut *changes))
                .unwrap_or_default();
            let terrain_revision = TERRAIN
                .lock()
                .ok()
                .and_then(|terrain| terrain.as_ref().map(|state| state.revision))
                .unwrap_or(0);
            let jobs = JOBS_OUT.lock().map(|jobs| jobs.clone()).unwrap_or_default();
            if terrain_samples.is_empty()
                && terrain_changes.is_empty()
                && now.saturating_sub(last_post_ms) < 900
            {
                continue;
            }
            let sample_posts = terrain_samples
                .chunks(4_000)
                .collect::<Vec<&[TerrainSampleOut]>>();
            let change_posts = terrain_changes
                .chunks(4_000)
                .collect::<Vec<&[TerrainChangeOut]>>();
            let post_count = sample_posts
                .len()
                .max(change_posts.len())
                .max(1);
            let mut posted = false;
            for index in 0..post_count {
                let samples = sample_posts
                    .get(index)
                    .copied()
                    .unwrap_or(&[]);
                let changes = change_posts
                    .get(index)
                    .copied()
                    .unwrap_or(&[]);
                posted |= post_json(&sample_json(
                    &sample,
                    samples,
                    changes,
                    terrain_revision,
                    &jobs,
                ));
            }
            if posted {
                last_post_ms = now;
            }
        }
    }
}

fn initialise() {
    let Some(root) = address_directory(initialise as *const () as usize) else {
        return;
    };
    let Some(api) = bind_loader() else {
        log(
            &root,
            "Dirt Town Mod Loader 4.x API was not found; mod inactive",
        );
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
    let game_id = if api.game_id.is_null() {
        None
    } else {
        unsafe { CStr::from_ptr(api.game_id).to_str().ok() }
    };
    if game_id == Some("d92831bb5c11") {
        JOBS_SUPPORTED.store(true, Ordering::Relaxed);
        log(
            &root,
            "mission-area capture enabled for Dirt Town d92831bb5c11",
        );
    } else {
        log(
            &root,
            "mission-area capture stood down on an unknown game build",
        );
    }
    if let Some(functions) = scan_terrain_functions(api.game as usize) {
        if let Ok(mut terrain) = TERRAIN.lock() {
            *terrain = Some(TerrainState {
                functions,
                site: 0,
                cursor: 0,
                baseline: vec![f32::NAN; TERRAIN_GRID * TERRAIN_GRID],
                revision: 0,
            });
        }
        log(
            &root,
            "terrain sampler found the game's supported ground queries",
        );
    } else {
        log(
            &root,
            "terrain sampler stood down: ground-query signatures did not match this game build",
        );
    }
    let subscribed = unsafe {
        subscribe(
            MOD_ID.as_ptr().cast::<c_char>(),
            ML_TICK,
            on_tick as *const () as *mut c_void,
        )
    };
    if subscribed == 0 {
        log(
            &root,
            "tick event could not be subscribed; live player capture is off",
        );
        return;
    }
    let _ = thread::Builder::new()
        .name("dirt-map-host".to_string())
        .spawn(move || worker(root));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_the_loaded_4096_by_4096_terrain_grid() {
        assert!(terrain_grid_supported(4096, 4096));
    }

    #[test]
    fn uses_dirt_town_material_ids() {
        let expected = [
            "sand",
            "gravel",
            "clay",
            "asphalt",
            "ice",
            "snow",
            "rock",
            "roadmix",
            "concrete",
            "duff",
            "topsoil",
            "moraine",
            "dirt",
            "quartz",
            "quartz_gravel",
            "rusty_ore",
            "blue_ore_2",
            "rusty_ore_2",
        ];
        for (material_id, name) in expected.into_iter().enumerate() {
            assert_eq!(terrain_material_name(material_id), name);
        }
    }

    #[test]
    fn samples_a_smaller_modded_map_across_its_real_extent() {
        let placement = terrain_sample_position(0, 0, 256, 2048, 0.25);
        assert_eq!(placement, (1.0, 1.0));

        let opposite = terrain_sample_position(255, 255, 256, 2048, 0.25);
        assert_eq!(opposite, (511.0, 511.0));
    }

    #[test]
    fn decodes_a_ground_cell_using_the_real_cell_size_and_material_id() {
        let mut cells = vec![[0u8; 32]; 16 * 16];
        let cell = &mut cells[8 * 16 + 8];
        cell[0..4].copy_from_slice(&28.984_343f32.to_le_bytes());
        cell[12..16].copy_from_slice(&[0x06, 0x02, 0x0a, 0x01]);
        cell[16..20].copy_from_slice(&15.0f32.to_le_bytes());
        cell[20..24].copy_from_slice(&2.0f32.to_le_bytes());
        cell[24..28].copy_from_slice(&1.372_180_2f32.to_le_bytes());
        cell[28..32].copy_from_slice(&0.221_498_73f32.to_le_bytes());
        let ground = DirectGround {
            width: 16,
            height: 16,
            cell_size: 0.25,
            origin_x: 0,
            origin_z: 0,
            base_cells: cells.as_ptr() as usize,
            edit_table: 0,
            edit_keys: 0,
            edit_values: 0,
            edit_capacity: 0,
            edit_size: 0,
            floor_heights: 0,
        };

        let (height, material) = ground_cell_sample(&ground, 2.0, 2.0).expect("valid cell");
        assert!((height - 47.578_025).abs() < 0.001);
        assert_eq!(material, "gravel");
    }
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
