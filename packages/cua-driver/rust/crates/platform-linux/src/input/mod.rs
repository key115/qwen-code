// Portions adapted from trycua/cua 0.35.4, Copyright (c) 2025 Cua AI. MIT license.
//! Background input injection for Linux via X11 XSendEvent.
//!
//! XSendEvent sends synthetic events directly to a window without changing
//! input focus — the Linux equivalent of PostMessage on Windows, and the
//! mechanism behind the cross-platform "no focus steal" contract.
//!
//! Note: a few apps check the `send_event` flag and ignore synthetic events.
//! Terminal emulators are the notable case (xterm's `allowSendEvents` is off by
//! default); those are handled out of band by writing to the pty master — see
//! `crate::tty`. We deliberately do NOT fall back to the XTest extension for
//! them, because XTest delivers to the *focused* window and would break the
//! no-focus-steal contract.
//!
//! X11 の XSendEvent で、Linux のバックグラウンドウィンドウに入力を送る。
//!
//! XSendEvent は入力フォーカスを変えず、合成したイベントを
//! 直接ウィンドウに送る。Windows の PostMessage に相当し、
//! プラットフォーム共通の「フォーカスを奪わない」という取り決めを支える。

/// Shared `delivery_mode` contract (background|foreground) — mirrors macOS
/// `tools::DeliveryMode` and Windows `input::delivery`.
///
/// 共通の `delivery_mode` の仕様（background と foreground）。
/// macOS の `tools::DeliveryMode` と Windows の `input::delivery` に対応する。
pub mod delivery;
pub mod focus_guard;
mod keymap_barrier;
mod mpx_keyboard;
mod mpx_owner;
mod user_input;

pub use focus_guard::{BackgroundFocusGuard, FocusGuardReport, FocusSnapshot, SameAppWindow};
pub(crate) use keymap_barrier::delivery_is_unconfirmed;
pub(crate) use mpx_keyboard::check_keyboard_background;
pub use mpx_keyboard::{
    real_keyboard_input_available, send_virtual_keyboard_key, send_virtual_keyboard_text,
    KeyboardDeliveryReport, MPX_UINPUT_PATH,
};

use anyhow::{anyhow, bail, Context, Result};
use evdev::uinput::VirtualDevice;
use evdev::{AttributeSet, EventType, InputEvent, Key, RelativeAxisType};
use keymap_barrier::KeymapBarrier;
use std::collections::HashMap;
use std::ffi::{CStr, CString};
use std::fs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::sleep;
use std::time::Duration;
use x11rb::connection::Connection;
use x11rb::protocol::xproto::*;
use x11rb::rust_connection::RustConnection;

// 【補足】このファイルの役割: Linux（X11）上で、エージェントがマウス・キーボード入力を
// アプリのウィンドウへ送るための中核モジュール（cua = Computer Use Agent のドライバ）。
// 主に次の 3 系統の配送経路を持つ:
//   1. XSendEvent による合成イベント（send_click / send_key など）: フォーカスを奪わない
//      バックグラウンド配送。アプリによっては合成イベントを無視する。
//   2. MPX（XInput2 の Multi-Pointer X）＋ uinput の仮想デバイス（send_virtual_pointer_* /
//      mpx_keyboard）: セッション専用の「もう一つのマウス」を作り、実デバイスと同じ本物の
//      イベントを送る。ユーザーの実カーソルは動かない。
//   3. XTest 拡張（*_xtest*）: フォアグラウンド配送。フォーカスされたウィンドウへ届く。
// 主な呼び出し元は platform-linux/src/tools/impl_.rs（click / type / key などのツール実装）で、
// サブモジュール delivery / focus_guard / keymap_barrier / mpx_keyboard / mpx_owner /
// user_input が配送モードやフォーカス保護、キーマップ一時変更などを分担する。
// Java でいう static フィールドに当たるのが下の `static`（OnceLock / Mutex で遅延初期化・排他）。

const CLICK_DELAY_MS: u64 = 35;
const DOUBLE_CLICK_DELAY_MS: u64 = 50;
const KEY_DELAY_MS: u64 = 10;
static KEYMAP_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug)]
pub struct VirtualPointerDrag {
    pub target_window: u64,
    pub button: u8,
    /// Screen-coordinate waypoints. The pointer presses once at `path[0]`,
    /// glides through every waypoint (arc-length interpolated), and releases
    /// once at the last point — a single continuous held drag, so a curved
    /// path (e.g. a sampled y = f(x)) draws as one smooth stroke rather than
    /// a chain of press/release dabs. Must contain >= 2 points.
    ///
    /// 画面座標での経由点。ポインターは `path[0]` で一度だけボタンを押し、弧長で
    /// 補間しながら全経由点を通り、最後で一度だけボタンを離す。一連のドラッグ中は
    /// ボタンを押したままなので、たとえば y = f(x) をサンプリングした曲線は、
    /// 短い押下と解放の連続ではなく、滑らかな一筆として描かれる。経由点は2点以上必要。
    pub path: Vec<(i32, i32)>,
    pub duration_ms: u64,
    pub steps: usize,
}

/// Cumulative segment lengths along `path` and its total length.
///
/// `path` に沿った各区間の累積長と全長。
fn path_cumulative(path: &[(i32, i32)]) -> (Vec<f64>, f64) {
    let mut cum = Vec::with_capacity(path.len());
    let mut total = 0.0;
    cum.push(0.0);
    for w in path.windows(2) {
        let dx = (w[1].0 - w[0].0) as f64;
        let dy = (w[1].1 - w[0].1) as f64;
        total += (dx * dx + dy * dy).sqrt();
        cum.push(total);
    }
    (cum, total)
}

/// Sample `y = f(x)` over `[x_from, x_to]` into `samples` window-local
/// waypoints. Evaluated with meval (sin/cos/^/etc.); non-finite outputs
/// (ln of a negative, 1/0, …) are dropped. Errors on a bad expression or
/// fewer than 2 finite points.
///
/// `[x_from, x_to]` の範囲で `y = f(x)` をサンプリングし、ウィンドウ内座標の
/// 経由点を `samples` 個求める。式は meval（sin、cos、べき乗の ^ など）で評価し、
/// 負数の ln や 1/0 など有限でない結果は除く。式が不正か、有限の点が2個未満ならエラーとする。
pub fn sample_function(
    expr: &str,
    x_from: f64,
    x_to: f64,
    samples: u64,
) -> Result<Vec<(f64, f64)>> {
    let parsed: meval::Expr = expr
        .parse()
        .map_err(|e| anyhow!("invalid fn '{expr}': {e}"))?;
    let f = parsed
        .bind("x")
        .map_err(|e| anyhow!("fn must be in terms of x: {e}"))?;
    let n = samples.max(2);
    let mut pts = Vec::with_capacity(n as usize);
    for i in 0..n {
        let x = x_from + (x_to - x_from) * (i as f64) / ((n - 1) as f64);
        let y = f(x);
        if x.is_finite() && y.is_finite() {
            pts.push((x, y));
        }
    }
    if pts.len() < 2 {
        bail!("fn produced fewer than 2 finite points over the domain");
    }
    Ok(pts)
}

/// Point at arc-length fraction `t` (0..1) along `path`.
///
/// `path` に沿った弧長の割合 `t`（0～1）に対応する点。
fn point_on_path(path: &[(i32, i32)], cum: &[f64], total: f64, t: f64) -> (i32, i32) {
    if path.len() == 1 || total <= 0.0 {
        return *path.last().unwrap();
    }
    let d = t.clamp(0.0, 1.0) * total;
    let mut i =
        match cum.binary_search_by(|v| v.partial_cmp(&d).unwrap_or(std::cmp::Ordering::Less)) {
            Ok(i) => i,
            Err(i) => i.saturating_sub(1),
        };
    if i >= path.len() - 1 {
        i = path.len() - 2;
    }
    let seg = cum[i + 1] - cum[i];
    let f = if seg > 0.0 { (d - cum[i]) / seg } else { 0.0 };
    let x = path[i].0 as f64 + (path[i + 1].0 - path[i].0) as f64 * f;
    let y = path[i].1 as f64 + (path[i + 1].1 - path[i].1) as f64 * f;
    (x.round() as i32, y.round() as i32)
}

/// One session's XI2 master pair (XIAddMaster always creates a pointer AND a
/// keyboard) plus the uinput slaves attached to it. The keyboard slave is
/// created lazily by `mpx_keyboard::ensure_master_keyboard`, so a pointer-only
/// click never pays for a second device hotplug.
///
/// 一つのセッションに属する XI2 のマスターデバイスのペアと、接続された uinput の
/// スレーブデバイス。XIAddMaster はポインターとキーボードを必ず対で作成する。
/// スレーブ側のキーボードは `mpx_keyboard::ensure_master_keyboard` が必要になったときに
/// 作成するため、ポインターだけを使うクリックには 2 台目を接続するコストがかからない。
#[derive(Clone, Copy, Debug)]
struct MasterPointerIds {
    pointer_id: i32,
    keyboard_id: i32,
    _slave_pointer_id: i32,
    slave_keyboard_id: Option<i32>,
}

static MPX_POINTERS: OnceLock<Mutex<HashMap<String, MasterPointerIds>>> = OnceLock::new();
static UINPUT_POINTERS: OnceLock<Mutex<HashMap<String, Arc<Mutex<VirtualDevice>>>>> =
    OnceLock::new();
static XLIB_THREADS_READY: OnceLock<Result<(), String>> = OnceLock::new();
/// Serialises every MPX operation against the idle reaper (and each other),
/// so a retained master pair is never torn down while a call is using it.
///
/// 各 MPX 操作をほかの操作やアイドル時の回収処理と直列化し、
/// 呼び出しが使用中のマスターペアが解体されるのを防ぐ。
static MPX_OP_LOCK: Mutex<()> = Mutex::new(());
static MPX_LAST_USE: OnceLock<Mutex<HashMap<String, std::time::Instant>>> = OnceLock::new();
static MPX_IDLE_REAPER: std::sync::Once = std::sync::Once::new();
/// A session's retained master pair is removed after this much inactivity;
/// `end_session` and the startup reaper cover the explicit and crash cases.
/// `XIRemoveMaster` churns the XInput hierarchy, and mutter 42.x segfaults when
/// it processes that churn (the same reason per-call teardown crashes LibreOffice
/// VCL), so the pair must outlive the inter-action idle of a live session; a
/// long terminal-only stretch leaves the pointer unused far past a few minutes.
/// The window is only a leak backstop for a client that dies without
/// `end_session`; the startup reaper reclaims anything it misses.
///
/// セッションが保持しているマスターペアは、この時間（30 分）使われなければ削除する。
/// 明示的な終了は `end_session`、プロセスがクラッシュした場合は起動時の回収処理が担当する。
/// `XIRemoveMaster` は XInput のデバイス階層を揺さぶり、mutter 42.x はその変化を処理する際に
/// セグメンテーション違反（segfault）を起こす（呼び出しごとに解体すると LibreOffice の VCL が
/// 落ちるのも同じ理由）。そのため、生きているセッションの操作と操作の間の空き時間より長く
/// ペアを残しておく必要がある。端末だけを操作する時間が長く続くと、ポインターは数分を大きく
/// 超えて使われないことがある。この時間は `end_session` を呼ばずに終了したクライアントの
/// リーク対策にすぎず、取りこぼしは起動時の回収処理が回収する。
const MPX_IDLE_TTL: Duration = Duration::from_secs(1800);
const MPX_IDLE_REAPER_PERIOD: Duration = Duration::from_secs(60);
static MPX_NAME_COUNTER: AtomicU64 = AtomicU64::new(1);
// evdev 0.12.2 asserts `name.len() + 1 < UINPUT_MAX_NAME_SIZE` while building
// a device. Linux defines UINPUT_MAX_NAME_SIZE as 80, leaving 78 usable bytes.
// evdev 0.12.2 はデバイス構築時に `name.len() + 1 < UINPUT_MAX_NAME_SIZE` をアサートする。
// Linux の UINPUT_MAX_NAME_SIZE は 80 なので、使用可能な名前は78バイトとなる。
const EVDEV_UINPUT_NAME_MAX_BYTES: usize = 78;
const UINPUT_POINTER_SUFFIX: &str = " uinput pointer";
pub const UINPUT_UNAVAILABLE_CODE: &str = "uinput_unavailable";
/// Result `path` for pointer actions delivered as real button events from the
/// session's MPX virtual master pointer.
///
/// セッションの MPX 仮想マスターポインターから実際の
/// ボタンイベントとして配送したポインター操作の結果に入る `path`。
pub const MPX_POINTER_PATH: &str = "mpx_pointer";

#[derive(Debug, thiserror::Error)]
#[error("Linux uinput device unavailable: {reason}")]
struct UinputUnavailable {
    reason: String,
}

fn mpx_pointers() -> &'static Mutex<HashMap<String, MasterPointerIds>> {
    MPX_POINTERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn mpx_last_use() -> &'static Mutex<HashMap<String, std::time::Instant>> {
    MPX_LAST_USE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Take the MPX operation lock for one call on `cursor_id`, stamp its last
/// use, and make sure the idle reaper is running. Hold the guard for the
/// whole operation.
///
/// `cursor_id` を使う1回の呼び出しについて MPX 操作のロックを取り、最終使用時刻を
/// 記録し、アイドル時の回収処理が動いていることを確認する。ガードは操作全体で保持する。
fn mpx_op_guard(cursor_id: &str) -> std::sync::MutexGuard<'static, ()> {
    let guard = MPX_OP_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    mpx_last_use()
        .lock()
        .unwrap()
        .insert(cursor_id.to_owned(), std::time::Instant::now());
    MPX_IDLE_REAPER.call_once(|| {
        std::thread::Builder::new()
            .name("cua-mpx-idle-reaper".into())
            .spawn(|| loop {
                sleep(MPX_IDLE_REAPER_PERIOD);
                let _op = MPX_OP_LOCK
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let stale = {
                    let last_use = mpx_last_use().lock().unwrap();
                    stale_cursor_ids(&last_use, std::time::Instant::now(), MPX_IDLE_TTL)
                };
                for cursor_id in stale {
                    tracing::info!(cursor_id, "removing idle MPX master pair");
                    forget_master_pointer_inner(&cursor_id);
                }
            })
            .ok();
    });
    guard
}

/// Sessions whose last MPX use is older than `ttl`.
///
/// 最後に MPX を使ってから `ttl` を超える時間が経過したセッション。
fn stale_cursor_ids(
    last_use: &HashMap<String, std::time::Instant>,
    now: std::time::Instant,
    ttl: Duration,
) -> Vec<String> {
    last_use
        .iter()
        .filter(|(_, at)| now.saturating_duration_since(**at) >= ttl)
        .map(|(id, _)| id.clone())
        .collect()
}

fn uinput_pointers() -> &'static Mutex<HashMap<String, Arc<Mutex<VirtualDevice>>>> {
    UINPUT_POINTERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn master_pointer_name(cursor_id: &str) -> String {
    let nonce = MPX_NAME_COUNTER.fetch_add(1, Ordering::Relaxed);
    if let Ok(owner) = mpx_owner::Owner::current() {
        return owner.master_name(nonce);
    }
    // Unknown procfs identity cannot safely participate in automatic recovery.
    // Preserve ordinary operation, with the legacy name and cleanup behavior.
    // procfs で所有元を識別できない場合、自動回収の対象にするのは安全では
    // ない。通常の動作は維持し、従来の名前と後片付けの方法を使う。
    let prefix = "CUA ";
    let suffix = format!(" mp-{}-{nonce}", std::process::id());
    let max_cursor_bytes = EVDEV_UINPUT_NAME_MAX_BYTES
        .saturating_sub(prefix.len() + suffix.len() + UINPUT_POINTER_SUFFIX.len());
    let cursor_id = sanitize_device_name(cursor_id);
    format!(
        "{prefix}{}{suffix}",
        truncate_utf8(&cursor_id, max_cursor_bytes)
    )
}

fn slave_pointer_name(master_name: &str) -> String {
    format!("{master_name}{UINPUT_POINTER_SUFFIX}")
}

fn truncate_utf8(value: &str, max_bytes: usize) -> &str {
    let mut end = value.len().min(max_bytes);
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    &value[..end]
}

fn sanitize_device_name(value: &str) -> String {
    value
        .chars()
        .map(|ch| if ch.is_control() { '_' } else { ch })
        .collect()
}

fn normalize_uinput_device_name(name: &str) -> String {
    let sanitized = sanitize_device_name(name);
    truncate_utf8(&sanitized, EVDEV_UINPUT_NAME_MAX_BYTES).to_owned()
}

fn panic_payload_message(payload: &(dyn std::any::Any + Send)) -> &str {
    payload
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
        .unwrap_or("unknown panic")
}

pub(crate) fn uinput_unavailable(reason: impl Into<String>) -> anyhow::Error {
    UinputUnavailable {
        reason: reason.into(),
    }
    .into()
}

fn guarded_uinput_creation<T>(name: &str, create: impl FnOnce(&str) -> Result<T>) -> Result<T> {
    let name = normalize_uinput_device_name(name);
    match catch_unwind(AssertUnwindSafe(|| create(&name))) {
        Ok(Ok(device)) => Ok(device),
        Ok(Err(error)) => Err(uinput_unavailable(error.to_string())),
        Err(payload) => Err(uinput_unavailable(format!(
            "device creation panicked: {}",
            panic_payload_message(payload.as_ref())
        ))),
    }
}

pub fn is_uinput_unavailable(error: &anyhow::Error) -> bool {
    error.downcast_ref::<UinputUnavailable>().is_some()
}

fn master_pointer_device_name(master_name: &str) -> String {
    format!("{master_name} pointer")
}

fn master_keyboard_device_name(master_name: &str) -> String {
    format!("{master_name} keyboard")
}

fn open_display() -> Result<*mut x11::xlib::Display> {
    match XLIB_THREADS_READY.get_or_init(|| {
        let rc = unsafe { x11::xlib::XInitThreads() };
        if rc == 0 {
            Err("XInitThreads failed".to_owned())
        } else {
            Ok(())
        }
    }) {
        Ok(()) => {}
        Err(err) => bail!("{err}"),
    }
    let display = unsafe { x11::xlib::XOpenDisplay(ptr::null()) };
    if display.is_null() {
        bail!("XOpenDisplay returned null");
    }
    Ok(display)
}

fn xi2_query_devices(display: *mut x11::xlib::Display) -> Result<Vec<(i32, i32, String)>> {
    let mut count = 0;
    let ptr =
        unsafe { x11::xinput2::XIQueryDevice(display, x11::xinput2::XIAllDevices, &mut count) };
    if ptr.is_null() {
        bail!("XIQueryDevice returned null");
    }
    let mut out = Vec::new();
    for i in 0..count {
        let info = unsafe { *ptr.add(i as usize) };
        let name = if info.name.is_null() {
            String::new()
        } else {
            unsafe { CStr::from_ptr(info.name) }
                .to_string_lossy()
                .into_owned()
        };
        out.push((info.deviceid, info._use, name));
    }
    unsafe { x11::xinput2::XIFreeDeviceInfo(ptr) };
    Ok(out)
}

fn x_server_vendor(display: *mut x11::xlib::Display) -> String {
    let ptr = unsafe { x11::xlib::XServerVendor(display) };
    if ptr.is_null() {
        return String::new();
    }
    unsafe { CStr::from_ptr(ptr) }
        .to_string_lossy()
        .into_owned()
}

fn supports_parallel_pointer_injection(display: *mut x11::xlib::Display) -> Result<()> {
    let vendor = x_server_vendor(display);
    if vendor.to_ascii_lowercase().contains("tigervnc") {
        bail!(
            "parallel_mouse_drag is not supported on this X server ('{vendor}'). \
             Xtigervnc exposes only its built-in VNC/XTEST devices, so Linux uinput/libinput \
             pointers cannot become real X input devices here."
        );
    }
    if is_xtigervnc_process_running() {
        let display_name = std::env::var("DISPLAY").unwrap_or_else(|_| "<unknown>".to_owned());
        bail!(
            "parallel_mouse_drag is not supported on display {display_name} because the active X server is Xtigervnc. \
             Xtigervnc exposes only its built-in VNC/XTEST devices, so Linux uinput/libinput pointers \
             cannot become real X input devices in this environment."
        );
    }
    Ok(())
}

fn is_xtigervnc_process_running() -> bool {
    let display = std::env::var("DISPLAY").unwrap_or_default();
    // Extract display number from DISPLAY (e.g., ":0" -> "0", "host:1.0" -> "1")
    // DISPLAY からディスプレイ番号を取り出す。
    // たとえば「:0」なら「0」、「host:1.0」なら「1」。
    let display_num = display
        .rsplit(':')
        .next()
        .unwrap_or("")
        .split('.')
        .next()
        .unwrap_or("")
        .trim();
    if display_num.is_empty() {
        return false;
    }
    // The X server writes its PID to the standard lock file /tmp/.X{N}-lock
    // X サーバーは標準のロックファイル /tmp/.X{N}-lock に自身の PID を書き込む。
    let lock_path = format!("/tmp/.X{display_num}-lock");
    let Ok(contents) = fs::read_to_string(&lock_path) else {
        return false;
    };
    let pid = contents.trim();
    if pid.is_empty() || !pid.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    // Check the executable path of the X server process directly
    // X サーバープロセスの実行ファイルのパスを直接確認する。
    if let Ok(exe) = fs::read_link(format!("/proc/{pid}/exe")) {
        return exe.file_name().and_then(|n| n.to_str()) == Some("Xtigervnc");
    }
    // Fallback: check the process name via comm (limited to 15 chars, but "Xtigervnc" fits)
    // 取得できなければ comm でプロセス名を調べる。
    // 名前は 15 文字までだが「Xtigervnc」は収まる。
    if let Ok(comm) = fs::read_to_string(format!("/proc/{pid}/comm")) {
        return comm.trim() == "Xtigervnc";
    }
    false
}

pub fn check_parallel_pointer_support() -> Result<()> {
    let display = open_display()?;
    let result = supports_parallel_pointer_injection(display);
    unsafe { x11::xlib::XCloseDisplay(display) };
    result
}

/// The file name of the X server binary backing `DISPLAY`, read from the PID in
/// the server's standard `/tmp/.X{N}-lock` file. Used to recognise servers that
/// can't expose uinput/libinput pointers as real X input slaves.
///
/// `DISPLAY` を提供する X サーバーの実行ファイル名。サーバーの標準ロックファイル
/// `/tmp/.X{N}-lock` に記録された PID から調べる。uinput/libinput の
/// ポインターを実際の X 入力スレーブとして公開できないサーバーの識別に使う。
fn x_server_exe_name() -> Option<String> {
    let display = std::env::var("DISPLAY").unwrap_or_default();
    let display_num = display
        .rsplit(':')
        .next()
        .unwrap_or("")
        .split('.')
        .next()
        .unwrap_or("")
        .trim();
    if display_num.is_empty() {
        return None;
    }
    let lock_path = format!("/tmp/.X{display_num}-lock");
    let contents = fs::read_to_string(&lock_path).ok()?;
    let pid = contents.trim();
    if pid.is_empty() || !pid.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if let Ok(exe) = fs::read_link(format!("/proc/{pid}/exe")) {
        if let Some(name) = exe.file_name().and_then(|n| n.to_str()) {
            return Some(name.to_owned());
        }
    }
    fs::read_to_string(format!("/proc/{pid}/comm"))
        .ok()
        .map(|s| s.trim().to_owned())
}

/// True when `DISPLAY` is served by a headless Xvfb. Xvfb has no udev/libinput
/// hotplug, so a uinput device never becomes an X input slave — the whole MPX
/// real-input path (master pointer + uinput slave + shield grab) can never
/// work, and `ensure_master_pointer` would otherwise burn the 5 s slave-bind
/// timeout per attempt before failing.
///
/// `DISPLAY` がヘッドレスの Xvfb で動いていれば true。Xvfb には udev/libinput による
/// ホットプラグがないため、uinput デバイスが X の入力スレーブになることはない。つまり MPX の
/// 実入力経路（マスターポインター + uinput スレーブ + シールド用グラブ）は決して動かない。
/// ここで判定しないと、`ensure_master_pointer` が失敗するまで毎回 5 秒のスレーブ接続待ちを浪費する。
/// 【補足】`x_server_exe_name()` はロックファイルの PID と /proc から X サーバーの実行ファイル名を調べる。
fn is_xvfb_process_running() -> bool {
    x_server_exe_name().as_deref() == Some("Xvfb")
}

/// Cheap up-front probe (no device creation, no slave-bind wait) for whether the
/// no-focus-steal MPX real-input pointer path can work on this X server. Lets the
/// click/scroll tools decide whether to attempt the MPX path or go straight to
/// the legacy XSendEvent fallback, without paying the multi-second uinput
/// slave-bind timeout on servers (Xvfb, Xtigervnc) where it can never succeed.
///
/// フォーカスを奪わない MPX 実入力ポインター経路がこの X サーバーで動きうるかを、
/// 事前に安く調べる（デバイスは作らず、スレーブ接続も待たない）。click / scroll ツールは
/// これを見て、MPX 経路を試すか、従来の XSendEvent フォールバックへ直行するかを決める。
/// 成功し得ないサーバー（Xvfb、Xtigervnc）で数秒のスレーブ接続タイムアウトを払わずに済む。
/// 【補足】引数は判定材料を外から渡す形の純粋関数で、テストから各組み合わせを検証できる。
/// 実環境の値を集めて呼ぶのは下の `real_pointer_input_available()`。
///
/// NOTE: this only rules out the servers known to lack uinput→X-slave hotplug.
/// A `true` result means "worth attempting"; the per-action call still fails
/// gracefully (and the caller falls back) if the slave never binds.
///
/// ここで除外するのは、uinput デバイスを X のスレーブとしてホットプラグできないと
/// 判明しているサーバーだけ。`true` は試す価値があるという意味にとどまる。スレーブが
/// 接続されなければ個々の操作はエラーを返し、呼び出し元が別の経路に切り替える。
fn real_pointer_capabilities_available(
    server_supported: bool,
    xvfb: bool,
    uinput_accessible: bool,
    unsafe_hotplug_session: bool,
) -> bool {
    server_supported && !xvfb && uinput_accessible && !unsafe_hotplug_session
}

fn nonempty(value: Option<&str>) -> bool {
    value.is_some_and(|value| !value.trim().is_empty())
}

fn desktop_value_is_kde(value: Option<&str>) -> bool {
    value.is_some_and(|value| {
        value
            .split([':', ';', ','])
            .map(str::trim)
            .any(|token| token.eq_ignore_ascii_case("kde") || token.eq_ignore_ascii_case("plasma"))
    })
}

/// KDE Plasma 6 / Qt 6.11 applications on X11 can crash session-wide when an
/// ephemeral uinput pointer is hotplugged into Xorg. Foreground input does not
/// need that device: the click, drag, scroll, and keyboard tools already use
/// XTEST after activating the target window. Disable only the MPX/uinput
/// capability here so callers retain their existing foreground escalation and
/// XSendEvent fallback behavior.
///
/// X11 上の KDE Plasma 6 / Qt 6.11 アプリは、一時的な uinput ポインターが Xorg に
/// ホットプラグされるとセッション全体でクラッシュすることがある。フォアグラウンド入力には
/// そのデバイスは不要（click / drag / scroll / キーボードの各ツールは、対象ウィンドウを
/// アクティブにした後 XTEST を使う）。そこでここでは MPX/uinput の機能だけを無効にし、
/// 呼び出し側の既存のフォアグラウンドへの切り替えや XSendEvent フォールバックはそのまま残す。
/// 【補足】判定は「X11 セッションか（XDG_SESSION_TYPE=x11 または DISPLAY が空でない）」かつ
/// 「KDE か（XDG_CURRENT_DESKTOP などに kde/plasma を含む、または KDE_FULL_SESSION が真）」。
/// 環境変数の読み取りは `kde_x11_uinput_hotplug_is_unsafe_from_env()` が行う。
fn kde_x11_uinput_hotplug_is_unsafe(
    session_type: Option<&str>,
    current_desktop: Option<&str>,
    session_desktop: Option<&str>,
    desktop_session: Option<&str>,
    kde_full_session: Option<&str>,
    display: Option<&str>,
    _other_display: Option<&str>,
) -> bool {
    let explicit_x11 = session_type.is_some_and(|value| value.eq_ignore_ascii_case("x11"));
    let x11 = explicit_x11 || nonempty(display);
    let kde = desktop_value_is_kde(current_desktop)
        || desktop_value_is_kde(session_desktop)
        || desktop_value_is_kde(desktop_session)
        || kde_full_session.is_some_and(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes"
            )
        });

    x11 && kde
}

fn kde_x11_uinput_hotplug_is_unsafe_from_env() -> bool {
    let session_type = std::env::var("XDG_SESSION_TYPE").ok();
    let current_desktop = std::env::var("XDG_CURRENT_DESKTOP").ok();
    let session_desktop = std::env::var("XDG_SESSION_DESKTOP").ok();
    let desktop_session = std::env::var("DESKTOP_SESSION").ok();
    let kde_full_session = std::env::var("KDE_FULL_SESSION").ok();
    let display = std::env::var("DISPLAY").ok();

    kde_x11_uinput_hotplug_is_unsafe(
        session_type.as_deref(),
        current_desktop.as_deref(),
        session_desktop.as_deref(),
        desktop_session.as_deref(),
        kde_full_session.as_deref(),
        display.as_deref(),
        None,
    )
}

pub(crate) fn uinput_accessible() -> bool {
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/uinput")
        .is_ok()
}

pub fn real_pointer_input_available() -> bool {
    // Do not even probe /dev/uinput on an affected KDE/X11 session. Creating
    // the device is itself the dangerous operation; a later fallback is too
    // late once Xorg has announced the hotplug to Qt clients.
    // 影響を受ける KDE/X11 セッションでは /dev/uinput を調べることすらしない。デバイスを
    // 作ること自体が危険な操作であり、Xorg が Qt クライアントにホットプラグを通知した後で
    // フォールバックしても手遅れだからだ。
    if kde_x11_uinput_hotplug_is_unsafe_from_env() {
        return false;
    }

    // `ensure_master_pointer` creates an XI2 master before attaching the
    // uinput slave. If this process cannot open /dev/uinput, attempting that
    // path on every click/scroll would create and abandon an XInput master
    // pair until Xorg terminates the client with BadAlloc. Skip MPX entirely
    // when the required device is inaccessible.
    // `ensure_master_pointer` は uinput スレーブを接続する前に XI2 マスターを作る。
    // このプロセスが /dev/uinput を開けない場合、クリックやスクロールのたびにこの経路を試すと、
    // XInput のマスターペアを作っては放置することを繰り返し、最後は Xorg が BadAlloc で
    // クライアントを切断してしまう。必要なデバイスにアクセスできないなら MPX は丸ごと使わない。
    if !uinput_accessible() {
        return false;
    }
    let Ok(display) = open_display() else {
        return false;
    };
    let supported = real_pointer_capabilities_available(
        supports_parallel_pointer_injection(display).is_ok(),
        is_xvfb_process_running(),
        true,
        false,
    );
    unsafe { x11::xlib::XCloseDisplay(display) };
    supported
}

fn ensure_master_pointer(cursor_id: &str) -> Result<MasterPointerIds> {
    ensure_master_pointer_for_session(cursor_id, kde_x11_uinput_hotplug_is_unsafe_from_env())
}

fn ensure_master_pointer_for_session(
    cursor_id: &str,
    unsafe_hotplug_session: bool,
) -> Result<MasterPointerIds> {
    if unsafe_hotplug_session {
        return Err(uinput_unavailable(
            "disabled on KDE Plasma X11; retry with delivery_mode='foreground'",
        ));
    }

    if let Some(ids) = mpx_pointers().lock().unwrap().get(cursor_id).copied() {
        return Ok(ids);
    }

    let display = open_display()?;
    let mut major = 2;
    let mut minor = 3;
    let rc = unsafe { x11::xinput2::XIQueryVersion(display, &mut major, &mut minor) };
    if rc != 0 {
        unsafe { x11::xlib::XCloseDisplay(display) };
        bail!("XIQueryVersion failed with status {rc}");
    }

    let base = master_pointer_name(cursor_id);
    let device_name = slave_pointer_name(&base);
    // Acquire the non-X resource before mutating the XInput hierarchy. The
    // inexpensive availability probe above handles the normal permission
    // denial; this ordering also prevents a race or late open failure from
    // leaking a newly created master pair.
    // XInput のデバイス階層を変更する前に、X の外部で管理されるリソースを取得する。
    // 通常の権限不足は上の簡易チェックで検出できる。この順序にすれば、競合や、後に
    // なってデバイスを開けないと分かった場合にも、新たに作ったマスターペアを残さずに済む。
    let uinput_device = match create_uinput_pointer(&device_name) {
        Ok(device) => device,
        Err(error) => {
            unsafe { x11::xlib::XCloseDisplay(display) };
            return Err(error);
        }
    };
    let mut change = x11::xinput2::XIAnyHierarchyChangeInfo::default();
    let name = CString::new(base.clone())?;
    unsafe {
        let add = change.add();
        (*add)._type = x11::xinput2::XIAddMaster;
        (*add).name = name.as_ptr() as *mut _;
        // Core events stay on so core-only apps (xterm, Tk, …) receive the
        // drags too. Note this is not what makes the WM focus the dragged
        // window — XI2-aware WMs grab buttons for XIAllMasterDevices — see
        // the active-window save/restore in send_parallel_virtual_pointer_drags.
        // コアイベント（core events）も有効にしておき、XI2 非対応のアプリ（xterm、Tk など）も
        // ドラッグを受け取れるようにする。ただし、これがウィンドウマネージャー（WM）にドラッグ先の
        // ウィンドウをフォーカスさせる原因ではない（XI2 対応の WM は XIAllMasterDevices に対して
        // ボタンをグラブする）。その対策は send_parallel_virtual_pointer_drags 内の
        // アクティブウィンドウの保存・復元を参照。
        (*add).send_core = 1;
        (*add).enable = 1;
    }
    let rc = unsafe { x11::xinput2::XIChangeHierarchy(display, &mut change, 1) };
    unsafe {
        x11::xlib::XSync(display, 0);
    }
    if rc != 0 {
        unsafe { x11::xlib::XCloseDisplay(display) };
        bail!("XIChangeHierarchy(XIAddMaster) failed with status {rc}");
    }

    let devices = xi2_query_devices(display)?;
    let mut pointer_id = None;
    let mut keyboard_id = None;
    let pointer_name = master_pointer_device_name(&base);
    let keyboard_name = master_keyboard_device_name(&base);
    for (device_id, use_, device_name) in devices {
        if use_ == x11::xinput2::XIMasterPointer && device_name == pointer_name {
            pointer_id = Some(device_id);
        } else if use_ == x11::xinput2::XIMasterKeyboard && device_name == keyboard_name {
            keyboard_id = Some(device_id);
        }
    }

    let pointer_id = pointer_id
        .ok_or_else(|| anyhow!("failed to locate created master pointer for '{cursor_id}'"))?;
    let keyboard_id = keyboard_id
        .ok_or_else(|| anyhow!("failed to locate created master keyboard for '{cursor_id}'"))?;

    let slave_pointer_id = match wait_for_slave_id(
        display,
        &device_name,
        x11::xinput2::XISlavePointer,
        Duration::from_secs(5),
    ) {
        Ok(id) => id,
        Err(error) => {
            // Never leave the fresh master pair behind when the slave never
            // hotplugs (no udev/libinput on this server): a stray master with
            // nothing attached is exactly the leak the startup reaper exists for.
            // スレーブデバイスが接続されない場合（サーバーに udev/libinput が
            // ない場合）は、作ったばかりのマスターペアを残さない。起動時の回収処理が
            // 対象にしているのは、こうして何も接続されずに残ったマスターである。
            let _ = remove_master_pointer(display, pointer_id);
            unsafe { x11::xlib::XCloseDisplay(display) };
            return Err(error);
        }
    };
    attach_slave_to_master(display, slave_pointer_id, pointer_id)?;
    set_flat_pointer_accel(display, slave_pointer_id);
    unsafe { x11::xlib::XCloseDisplay(display) };

    let ids = MasterPointerIds {
        pointer_id,
        keyboard_id,
        _slave_pointer_id: slave_pointer_id,
        slave_keyboard_id: None,
    };
    mpx_pointers()
        .lock()
        .unwrap()
        .insert(cursor_id.to_owned(), ids);
    uinput_pointers()
        .lock()
        .unwrap()
        .insert(cursor_id.to_owned(), Arc::new(Mutex::new(uinput_device)));
    Ok(ids)
}

pub fn forget_master_pointer(cursor_id: &str) {
    let _op = MPX_OP_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    forget_master_pointer_inner(cursor_id);
}

fn forget_master_pointer_inner(cursor_id: &str) {
    mpx_last_use().lock().unwrap().remove(cursor_id);
    // Drop the uinput slaves first: closing the fds unplugs them, so the master
    // removal below never has to hand a live slave back to the user's core
    // devices (XIAttachToMaster only re-homes slaves that still exist).
    // uinput のスレーブデバイスを先に破棄する。ファイル記述子を閉じるとデバイスが切断される
    // ため、その後でマスターを削除しても、ユーザーのコアデバイスに稼働中のスレーブを
    // 付け替える必要がない。XIAttachToMaster が付け替えるのは現存するスレーブだけ。
    uinput_pointers().lock().unwrap().remove(cursor_id);
    mpx_keyboard::forget_uinput_keyboard(cursor_id);
    let Some(ids) = mpx_pointers().lock().unwrap().remove(cursor_id) else {
        return;
    };

    let Ok(display) = open_display() else {
        return;
    };
    let _ = remove_master_pointer(display, ids.pointer_id);
    unsafe { x11::xlib::XCloseDisplay(display) };
}

fn remove_master_pointer(display: *mut x11::xlib::Display, pointer_id: i32) -> Result<()> {
    let devices = xi2_query_devices(display)?;

    let mut virtual_core_pointer = None;
    let mut virtual_core_keyboard = None;
    for (device_id, use_, device_name) in devices {
        if device_name == "Virtual core pointer" && use_ == x11::xinput2::XIMasterPointer {
            virtual_core_pointer = Some(device_id);
        } else if device_name == "Virtual core keyboard" && use_ == x11::xinput2::XIMasterKeyboard {
            virtual_core_keyboard = Some(device_id);
        }
    }

    let (Some(return_pointer), Some(return_keyboard)) =
        (virtual_core_pointer, virtual_core_keyboard)
    else {
        bail!("cannot remove MPX master without its virtual core return devices");
    };

    let mut change = x11::xinput2::XIAnyHierarchyChangeInfo::default();
    unsafe {
        let remove = change.remove();
        (*remove)._type = x11::xinput2::XIRemoveMaster;
        (*remove).deviceid = pointer_id;
        (*remove).return_mode = x11::xinput2::XIAttachToMaster;
        (*remove).return_pointer = return_pointer;
        (*remove).return_keyboard = return_keyboard;
        let rc = x11::xinput2::XIChangeHierarchy(display, &mut change, 1);
        x11::xlib::XSync(display, 0);
        if rc != 0 {
            bail!("XIChangeHierarchy(XIRemoveMaster) failed with status {rc}");
        }
    }
    Ok(())
}

/// Recover only versioned masters whose local owner is provably gone. A PID
/// alone cannot identify an owner on a shared/remote X server or across restarts.
///
/// バージョン情報のあるマスターのうち、ローカルの所有プロセスが既に終了した
/// と確認できたものだけを回収する。共有またはリモートの X サーバーや、
/// 再起動をまたぐ場合、PID だけでは所有元を特定できない。
pub(crate) fn reap_orphaned_master_pointers() {
    let Ok(owner) = mpx_owner::Owner::current() else {
        return;
    };
    let Ok(display) = open_display() else {
        return;
    };
    // Prevent an ID from being removed/reused by another X client between our
    // enumeration and removal. No network or arbitrary filesystem reads occur
    // under this grab: owner checks inspect local procfs and kill(pid, 0).
    // 列挙してから削除するまでの間に、ほかの X クライアントが ID を削除・再利用しないようにする
    // （XGrabServer でサーバーを一時占有する）。占有中にネットワークアクセスや任意のファイル読み取りは
    // 行わない。所有者の確認は、ローカルの procfs の参照と kill(pid, 0) だけで行う。
    unsafe {
        x11::xlib::XGrabServer(display);
    }
    // A panic while the server is grabbed would freeze every other X client
    // (the whole desktop) until this process dies. Catch it so the ungrab
    // below always runs, and report it like any other incomplete recovery.
    // サーバーを占有中にパニックが起きると、このプロセスが終了するまですべての
    // ほかの X クライアント、つまりデスクトップ全体が停止する。パニックを捕捉し、この
    // 後の解放処理が必ず実行されるようにして、ほかの復旧未完了のケースと同じく報告する。
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<()> {
        for (id, use_, name) in xi2_query_devices(display)? {
            if use_ != x11::xinput2::XIMasterPointer {
                continue;
            }
            let Some(candidate) = mpx_owner::Owner::from_pointer_name(&name) else {
                continue;
            };
            if candidate.stale_in(&owner) {
                remove_master_pointer(display, id)?;
                tracing::info!(device_id = id, "removed orphaned Cua MPX master pair");
            }
        }
        Ok(())
    }));
    unsafe {
        x11::xlib::XUngrabServer(display);
        x11::xlib::XSync(display, 0);
        x11::xlib::XCloseDisplay(display);
    }
    match result {
        Ok(Ok(())) => {}
        Ok(Err(error)) => tracing::warn!("MPX orphan recovery incomplete: {error}"),
        Err(payload) => tracing::warn!(
            "MPX orphan recovery panicked (server grab released): {}",
            panic_payload_message(payload.as_ref())
        ),
    }
}

fn create_uinput_pointer(name: &str) -> Result<VirtualDevice> {
    guarded_uinput_creation(name, |name| {
        let mut keys = AttributeSet::<Key>::new();
        keys.insert(Key::BTN_LEFT);
        keys.insert(Key::BTN_RIGHT);
        keys.insert(Key::BTN_MIDDLE);

        let mut rel_axes = AttributeSet::<RelativeAxisType>::new();
        rel_axes.insert(RelativeAxisType::REL_X);
        rel_axes.insert(RelativeAxisType::REL_Y);
        // REL_WHEEL (vertical) and REL_HWHEEL (horizontal) so the same uinput
        // slave can also drive scroll: libinput turns these into the XI2
        // smooth-scroll events GTK consumes, where synthetic Button4-7
        // XSendEvents are dropped.
        // REL_WHEEL（縦）と REL_HWHEEL（横）も登録し、同じ uinput スレーブでスクロールもできるようにする。
        // libinput はこれを GTK が受け取る XI2 のスムーズスクロールイベントに変換する。合成した
        // Button4〜7 の XSendEvent は GTK では捨てられてしまうため、この経路が必要になる。
        rel_axes.insert(RelativeAxisType::REL_WHEEL);
        rel_axes.insert(RelativeAxisType::REL_HWHEEL);

        Ok(evdev::uinput::VirtualDeviceBuilder::new()?
            .name(name)
            .with_keys(&keys)?
            .with_relative_axes(&rel_axes)?
            .build()?)
    })
}

/// Poll `XIQueryDevice` until the X server has hot-added the uinput device
/// named `device_name` as a slave of kind `use_` (`XISlavePointer` /
/// `XISlaveKeyboard`). udev + xf86-input-libinput do the hotplug on a real
/// Xorg; Xvfb/Xtigervnc never will, which is what the timeout covers.
///
/// X サーバーが `device_name` という名前の uinput デバイスを、種別 `use_`
/// （`XISlavePointer` / `XISlaveKeyboard`）のスレーブとしてホットプラグで追加するまで、
/// `XIQueryDevice` をポーリングする。実機の Xorg では udev + xf86-input-libinput が追加を行うが、
/// Xvfb/Xtigervnc では決して追加されない。タイムアウトはその場合のためのもの。
fn wait_for_slave_id(
    display: *mut x11::xlib::Display,
    device_name: &str,
    use_: i32,
    timeout: Duration,
) -> Result<i32> {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        for (device_id, seen_use, seen_name) in xi2_query_devices(display)? {
            if seen_use == use_ && seen_name == device_name {
                return Ok(device_id);
            }
        }
        if std::time::Instant::now() >= deadline {
            bail!("timed out waiting for X input slave device '{device_name}'");
        }
        sleep(Duration::from_millis(50));
    }
}

fn attach_slave_to_master(
    display: *mut x11::xlib::Display,
    slave_pointer_id: i32,
    master_pointer_id: i32,
) -> Result<()> {
    let mut change = x11::xinput2::XIAnyHierarchyChangeInfo::default();
    unsafe {
        let attach = change.attach();
        (*attach)._type = x11::xinput2::XIAttachSlave;
        (*attach).deviceid = slave_pointer_id;
        (*attach).new_master = master_pointer_id;
    }
    let rc = unsafe { x11::xinput2::XIChangeHierarchy(display, &mut change, 1) };
    unsafe { x11::xlib::XSync(display, 0) };
    if rc != 0 {
        bail!("XIChangeHierarchy(XIAttachSlave) failed with status {rc}");
    }
    Ok(())
}

fn set_flat_pointer_accel(display: *mut x11::xlib::Display, slave_pointer_id: i32) {
    // Pin libinput's accel profile to flat so relative deltas map 1:1 onto
    // cursor movement — the default adaptive profile rescales small deltas
    // and makes drag endpoints drift off-target by a few pixels.
    // Best-effort: the property only exists under xf86-input-libinput.
    // libinput の加速プロファイル（accel profile）を flat に固定し、相対移動量がそのまま
    // 1:1 でカーソル移動になるようにする。既定の adaptive プロファイルは小さな移動量を拡大縮小し、
    // ドラッグの終点が数ピクセルずれる原因になる。
    // ベストエフォート: このプロパティは xf86-input-libinput 使用時にしか存在しない。
    unsafe {
        let prop = x11::xlib::XInternAtom(
            display,
            c"libinput Accel Profile Enabled".as_ptr(),
            x11::xlib::True,
        );
        if prop == 0 {
            return;
        }
        let mut type_ret: x11::xlib::Atom = 0;
        let mut format_ret: std::os::raw::c_int = 0;
        let mut num_items: std::os::raw::c_ulong = 0;
        let mut bytes_after: std::os::raw::c_ulong = 0;
        let mut data: *mut std::os::raw::c_uchar = std::ptr::null_mut();
        let rc = x11::xinput2::XIGetProperty(
            display,
            slave_pointer_id,
            prop,
            0,
            16,
            x11::xlib::False,
            x11::xlib::AnyPropertyType as x11::xlib::Atom,
            &mut type_ret,
            &mut format_ret,
            &mut num_items,
            &mut bytes_after,
            &mut data,
        );
        if rc != x11::xlib::Success as i32 || data.is_null() {
            return;
        }
        // Profile order is (adaptive, flat[, custom]); enable flat only.
        // プロファイルの並びは (adaptive, flat[, custom])。flat（インデックス 1）だけを有効にする。
        if format_ret == 8 && (2..=8).contains(&num_items) {
            let mut values = vec![0u8; num_items as usize];
            values[1] = 1;
            x11::xinput2::XIChangeProperty(
                display,
                slave_pointer_id,
                prop,
                type_ret,
                8,
                x11::xlib::PropModeReplace,
                values.as_mut_ptr(),
                num_items as std::os::raw::c_int,
            );
            x11::xlib::XSync(display, 0);
        }
        x11::xlib::XFree(data as *mut _);
    }
}

fn warp_master_pointer(
    display: *mut x11::xlib::Display,
    ids: MasterPointerIds,
    x: i32,
    y: i32,
) -> Result<()> {
    let root = unsafe { x11::xlib::XDefaultRootWindow(display) };
    let rc = unsafe {
        x11::xinput2::XIWarpPointer(
            display,
            ids.pointer_id,
            0,
            root,
            0.0,
            0.0,
            0,
            0,
            x as f64,
            y as f64,
        )
    };
    // XSync (not XFlush): the button press that follows is emitted through
    // uinput on a separate kernel pipeline, and races ahead of a merely
    // queued warp request. Once XSync returns the server has executed the
    // warp, so the press lands at the warped position.
    // XFlush ではなく XSync を使う理由: 直後のボタン押下は uinput 経由でカーネルの別経路を通るため、
    // キューに積んだだけのワープ（ポインター移動）要求を追い越してしまう。XSync が戻った時点で
    // サーバーはワープを実行済みなので、押下はワープ後の位置で発生する。
    unsafe { x11::xlib::XSync(display, 0) };
    if rc != 0 {
        bail!("XIWarpPointer failed with status {rc}");
    }
    Ok(())
}

/// True when `window` is override-redirect — a menu, tooltip, or other popup
/// the WM does not manage. Such a window takes its own active pointer grab, so
/// the shield-grab-and-replay dance cannot deliver into it; a plain warp+press
/// on the virtual master is what reaches it (and there is no WM focus to steal).
///
/// `window` が override-redirect（WM が管理しないメニュー、ツールチップなどのポップアップ）
/// なら true。こうしたウィンドウは自分でアクティブなポインターグラブを取るため、
/// シールド用グラブ＋再送（replay）の手順では届かない。仮想マスター上で単純にワープして
/// 押下すれば届く（WM のフォーカスもないので、奪う心配もない）。
fn is_override_redirect(display: *mut x11::xlib::Display, window: x11::xlib::Window) -> bool {
    let mut attrs: x11::xlib::XWindowAttributes = unsafe { std::mem::zeroed() };
    let previous_handler = unsafe { x11::xlib::XSetErrorHandler(Some(ignore_x_error)) };
    let rc = unsafe { x11::xlib::XGetWindowAttributes(display, window, &mut attrs) };
    unsafe { x11::xlib::XSetErrorHandler(previous_handler) };
    rc != 0 && attrs.override_redirect != 0
}

/// Direct child of the root window under screen point `(x, y)`: the WM frame
/// of a managed toplevel, or an override-redirect popup (menu, tooltip).
///
/// 画面上の点 `(x, y)` にあるルートウィンドウの直下の子。
/// ウィンドウマネージャーが管理する最上位ウィンドウのフレームか、
/// 管理対象外の override-redirect ポップアップ（メニューやツールチップ）に当たる。
fn root_child_under_point(
    display: *mut x11::xlib::Display,
    x: i32,
    y: i32,
) -> Option<x11::xlib::Window> {
    let root = unsafe { x11::xlib::XDefaultRootWindow(display) };
    let mut child: x11::xlib::Window = 0;
    let mut dx = 0;
    let mut dy = 0;
    let rc = unsafe {
        x11::xlib::XTranslateCoordinates(display, root, root, x, y, &mut dx, &mut dy, &mut child)
    };
    (rc != 0 && child != 0).then_some(child)
}

/// The root child (WM frame or the window itself) that contains `window`.
///
/// `window` を含むルート直下の子。ウィンドウマネージャーの
/// フレーム、またはそのウィンドウ自体を指す。
fn root_child_of(
    display: *mut x11::xlib::Display,
    window: x11::xlib::Window,
) -> Option<x11::xlib::Window> {
    let root = unsafe { x11::xlib::XDefaultRootWindow(display) };
    let previous_handler = unsafe { x11::xlib::XSetErrorHandler(Some(ignore_x_error)) };
    let mut current = window;
    let mut result = None;
    for _ in 0..64 {
        let mut root_ret: x11::xlib::Window = 0;
        let mut parent: x11::xlib::Window = 0;
        let mut children: *mut x11::xlib::Window = ptr::null_mut();
        let mut count: std::os::raw::c_uint = 0;
        let rc = unsafe {
            x11::xlib::XQueryTree(
                display,
                current,
                &mut root_ret,
                &mut parent,
                &mut children,
                &mut count,
            )
        };
        if !children.is_null() {
            unsafe { x11::xlib::XFree(children as *mut _) };
        }
        if rc == 0 || parent == 0 {
            break;
        }
        if parent == root {
            result = Some(current);
            break;
        }
        current = parent;
    }
    unsafe {
        x11::xlib::XSync(display, 0);
        x11::xlib::XSetErrorHandler(previous_handler);
    }
    result
}

pub(super) fn xi_mask_len() -> usize {
    (x11::xinput2::XI_LASTEVENT as usize >> 3) + 1
}

/// Look up the XInputExtension major opcode so we can recognise its
/// GenericEvent cookies on the display connection.
///
/// XInputExtension のメジャーオペコード（major opcode）を調べる。これにより、
/// ディスプレイ接続上の GenericEvent クッキーが XInput 由来かどうかを判別できる。
fn xinput_opcode(display: *mut x11::xlib::Display) -> Option<std::os::raw::c_int> {
    let name = match CString::new("XInputExtension") {
        Ok(n) => n,
        Err(_) => return None,
    };
    let mut opcode = 0;
    let mut event = 0;
    let mut error = 0;
    let present = unsafe {
        x11::xlib::XQueryExtension(display, name.as_ptr(), &mut opcode, &mut event, &mut error)
    };
    if present != 0 {
        Some(opcode)
    } else {
        None
    }
}

/// Modifier evdev codes the virtual keyboard may hold mid-chord.
///
/// キーの組み合わせを入力している途中に、仮想キーボードで
/// 押下状態になり得る修飾キーの evdev コード。
const MODIFIER_EVDEV_CODES: [u16; 8] = [42, 54, 29, 97, 56, 100, 125, 126];

/// Buttons (1..=3) currently held on the master pointer `pointer_id`, plus the
/// paired master keyboard's modifier state, via `XIQueryPointer`.
///
/// `XIQueryPointer` で取得する、マスターポインター `pointer_id` の
/// 押下中のボタン（1～3）と、対になるマスターキーボードの修飾キーの状態。
fn virtual_master_input_state(
    display: *mut x11::xlib::Display,
    pointer_id: i32,
) -> (Vec<u8>, x11::xinput2::XIModifierState) {
    let root = unsafe { x11::xlib::XDefaultRootWindow(display) };
    let mut root_ret = 0;
    let mut child_ret = 0;
    let (mut rx, mut ry, mut wx, mut wy) = (0f64, 0f64, 0f64, 0f64);
    let mut buttons = x11::xinput2::XIButtonState::default();
    let mut mods = x11::xinput2::XIModifierState::default();
    let mut group = x11::xinput2::XIModifierState::default();
    let prev = unsafe { x11::xlib::XSetErrorHandler(Some(ignore_x_error)) };
    let rc = unsafe {
        x11::xinput2::XIQueryPointer(
            display,
            pointer_id,
            root,
            &mut root_ret,
            &mut child_ret,
            &mut rx,
            &mut ry,
            &mut wx,
            &mut wy,
            &mut buttons,
            &mut mods,
            &mut group,
        )
    };
    unsafe { x11::xlib::XSetErrorHandler(prev) };
    let mut held = Vec::new();
    if rc != 0 && !buttons.mask.is_null() && buttons.mask_len > 0 {
        let mask = unsafe { std::slice::from_raw_parts(buttons.mask, buttons.mask_len as usize) };
        for button in 1u8..=3 {
            let byte = (button / 8) as usize;
            if mask.get(byte).is_some_and(|b| b & (1 << (button % 8)) != 0) {
                held.push(button);
            }
        }
        unsafe { x11::xlib::XFree(buttons.mask as *mut _) };
    }
    (held, mods)
}

/// Release anything the session's virtual master still holds from an earlier
/// aborted action: pointer buttons (a shield replay that timed out returned
/// before the release) and keyboard modifiers (a chord interrupted mid-way).
///
/// A held button is not cosmetic: every key event from the paired virtual
/// keyboard then carries `Button1Mask` (bit 8) in its core `state`, which
/// at-spi2 forwards verbatim and Orca reads as its `ORCA_MODIFIER_MASK`
/// (`1 << 8`) — a plain space becomes "Orca+space" and opens the Screen
/// Reader Preferences. Returns what was released, for the tool's report.
///
/// 前回の操作が中断され、セッションの仮想マスターに押下状態が
/// 残っていれば解除する。対象は、保護用の再送処理がタイムアウトして解放前に
/// 戻ったポインターボタンと、組み合わせの入力が途中で中断された修飾キー。
fn release_stuck_virtual_input(
    cursor_id: &str,
    display: *mut x11::xlib::Display,
    ids: MasterPointerIds,
    keyboard: &Mutex<VirtualDevice>,
) -> Vec<String> {
    let mut released = Vec::new();
    let (held, mods) = virtual_master_input_state(display, ids.pointer_id);
    if !held.is_empty() {
        if let Some(pointer) = uinput_pointers().lock().unwrap().get(cursor_id).cloned() {
            let mut pointer = pointer.lock().unwrap();
            for &button in &held {
                if emit_button(&mut pointer, button, false).is_ok() {
                    released.push(format!("button{button}"));
                }
            }
        }
    }
    if mods.base != 0 {
        let mut keyboard = keyboard.lock().unwrap();
        let mut any = false;
        for code in MODIFIER_EVDEV_CODES {
            any |= keyboard
                .emit(&[InputEvent::new(EventType::KEY, code, 0)])
                .is_ok();
        }
        if any {
            released.push(format!("modifiers(base=0x{:x})", mods.base));
        }
    }
    if mods.locked != 0 || mods.latched != 0 {
        // A locked/latched modifier on the virtual master (CapsLock leaked
        // from an interrupted chord) would shift every later character.
        // 仮想マスターで修飾キーがロックまたはラッチされたままだと（入力途中で中断された
        // 組み合わせの CapsLock など）、以後のすべての文字にシフトがかかってしまう。
        unsafe {
            let prev = x11::xlib::XSetErrorHandler(Some(ignore_x_error));
            x11::xlib::XkbLockModifiers(display, ids.keyboard_id as u32, 0xff, 0);
            x11::xlib::XkbLatchModifiers(display, ids.keyboard_id as u32, 0xff, 0);
            x11::xlib::XSetErrorHandler(prev);
        }
        released.push(format!(
            "locked/latched modifiers (0x{:x}/0x{:x})",
            mods.locked, mods.latched
        ));
    }
    if !released.is_empty() {
        unsafe { x11::xlib::XSync(display, 0) };
        tracing::warn!(cursor_id, ?released, "released stuck virtual input state");
        sleep(Duration::from_millis(20));
    }
    released
}

/// Release a device frozen by a synchronous grab; harmless when not frozen. （同期グラブで凍結されたデバイスを解放する。凍結されていなくても無害）
fn thaw_device(display: *mut x11::xlib::Display, device_id: i32) {
    unsafe {
        let prev = x11::xlib::XSetErrorHandler(Some(ignore_x_error));
        x11::xinput2::XIAllowEvents(
            display,
            device_id,
            x11::xinput2::XIAsyncDevice,
            x11::xlib::CurrentTime,
        );
        x11::xlib::XSync(display, 0);
        x11::xlib::XSetErrorHandler(prev);
    }
}

fn ewmh_active_window(display: *mut x11::xlib::Display) -> Option<x11::xlib::Window> {
    unsafe {
        let atom = x11::xlib::XInternAtom(display, c"_NET_ACTIVE_WINDOW".as_ptr(), x11::xlib::True);
        if atom == 0 {
            return None;
        }
        let root = x11::xlib::XDefaultRootWindow(display);
        let mut type_ret: x11::xlib::Atom = 0;
        let mut format_ret: std::os::raw::c_int = 0;
        let mut nitems: std::os::raw::c_ulong = 0;
        let mut bytes_after: std::os::raw::c_ulong = 0;
        let mut data: *mut std::os::raw::c_uchar = std::ptr::null_mut();
        let rc = x11::xlib::XGetWindowProperty(
            display,
            root,
            atom,
            0,
            1,
            x11::xlib::False,
            x11::xlib::XA_WINDOW,
            &mut type_ret,
            &mut format_ret,
            &mut nitems,
            &mut bytes_after,
            &mut data,
        );
        if rc != x11::xlib::Success as i32 || data.is_null() {
            return None;
        }
        let window = if nitems >= 1 && format_ret == 32 {
            Some(*(data as *const std::os::raw::c_ulong) as x11::xlib::Window)
        } else {
            None
        };
        x11::xlib::XFree(data as *mut _);
        window.filter(|w| *w != 0)
    }
}

/// Current X server time via the standard PropertyNotify round-trip.
/// EWMH activation requests stamped CurrentTime(0) lose to the WM's
/// focus-stealing prevention whenever any newer input exists.
///
/// 標準的な PropertyNotify の往復で現在の X サーバー時刻を取得する。
/// EWMH のアクティブ化要求に CurrentTime(0) を付けると、それより新しい入力が一つでもあれば
/// WM のフォーカス奪取防止（focus-stealing prevention）に負けてしまう。
/// 【補足】手順: 1x1 の一時ウィンドウを作ってプロパティを書き換え、XSync 後に届いた
/// PropertyNotify のタイムスタンプをサーバー時刻として使う（取れなければ CurrentTime のまま）。
fn x_server_time(display: *mut x11::xlib::Display) -> x11::xlib::Time {
    unsafe {
        let root = x11::xlib::XDefaultRootWindow(display);
        let win = x11::xlib::XCreateSimpleWindow(display, root, -1, -1, 1, 1, 0, 0, 0);
        x11::xlib::XSelectInput(display, win, x11::xlib::PropertyChangeMask);
        let atom = x11::xlib::XInternAtom(display, c"CUA_TIME_PROBE".as_ptr(), x11::xlib::False);
        x11::xlib::XChangeProperty(
            display,
            win,
            atom,
            x11::xlib::XA_STRING,
            8,
            x11::xlib::PropModeReplace,
            [0u8].as_ptr(),
            0,
        );
        x11::xlib::XSync(display, 0);
        let mut time: x11::xlib::Time = x11::xlib::CurrentTime;
        let mut ev: x11::xlib::XEvent = std::mem::zeroed();
        while x11::xlib::XCheckWindowEvent(display, win, x11::xlib::PropertyChangeMask, &mut ev)
            != 0
        {
            if ev.get_type() == x11::xlib::PropertyNotify {
                time = ev.property.time;
            }
        }
        x11::xlib::XDestroyWindow(display, win);
        x11::xlib::XFlush(display);
        time
    }
}

fn ewmh_activate_window(
    display: *mut x11::xlib::Display,
    window: x11::xlib::Window,
    current_active: x11::xlib::Window,
) {
    unsafe {
        let atom = x11::xlib::XInternAtom(display, c"_NET_ACTIVE_WINDOW".as_ptr(), x11::xlib::True);
        if atom == 0 {
            return;
        }
        let root = x11::xlib::XDefaultRootWindow(display);
        let mut ev: x11::xlib::XClientMessageEvent = std::mem::zeroed();
        ev.type_ = x11::xlib::ClientMessage;
        ev.window = window;
        ev.message_type = atom;
        ev.format = 32;
        ev.data.set_long(0, 2); // source indication: pager/tool （送信元の種別: ページャー/ツール。2 にすると WM がユーザー操作相当として扱いやすい）
        ev.data
            .set_long(1, x_server_time(display) as std::os::raw::c_long);
        ev.data.set_long(2, current_active as std::os::raw::c_long);
        x11::xlib::XSendEvent(
            display,
            root,
            x11::xlib::False,
            x11::xlib::SubstructureRedirectMask | x11::xlib::SubstructureNotifyMask,
            &mut ev as *mut _ as *mut x11::xlib::XEvent,
        );
        x11::xlib::XSync(display, 0);
    }
}

/// Prepare the exact X11 window without resetting an already focused child.
///
/// 子ウィンドウに既にあるフォーカスを外さずに、
/// 指定された X11 ウィンドウを操作できるようにする。
fn prepare_x11_focus(display: *mut x11::xlib::Display, target: x11::xlib::Window) {
    let active = ewmh_active_window(display);
    if active != Some(target) {
        ewmh_activate_window(display, target, active.unwrap_or(0));
    }
    // Preserve widget-local X focus when it already belongs to the target.
    // Focusing its toplevel instead can route keys away from that widget.
    // 対象のウィジェットが既に X のフォーカスを持っている場合は、その状態を保つ。
    // 最上位ウィンドウにフォーカスを移すと、キー入力が元のウィジェットに届かなくなることがある。
    if !x11_focus_is_within(display, target) {
        unsafe {
            let previous_handler = x11::xlib::XSetErrorHandler(Some(ignore_x_error));
            x11::xlib::XSetInputFocus(
                display,
                target,
                x11::xlib::RevertToParent,
                x11::xlib::CurrentTime,
            );
            x11::xlib::XSync(display, 0);
            x11::xlib::XSetErrorHandler(previous_handler);
        }
    }
}

/// Foreground rung for X11 (`delivery_mode:"foreground"`): briefly activate
/// `xid` via EWMH `_NET_ACTIVE_WINDOW`, run `body` (which injects the input
/// while the window holds focus), then restore the prior active window. The
/// Linux analogue of macOS `with_foreground_assist` / the Windows foreground
/// swap, reusing the existing [`ewmh_active_window`] / [`ewmh_activate_window`]
/// primitives (proper `x_server_time` stamping beats the WM's focus-stealing
/// prevention).
///
/// The transition is confirmed from both EWMH active-window state and the X11
/// core input-focus tree before `body` runs. A fixed delay or a successful
/// `XSetInputFocus` return is not evidence that global XTest input is safe.
/// `settle_ms` is retained as a compatibility hint and folded into the bounded
/// confirmation timeout; it is no longer an unconditional sleep.
/// If the target already holds focus, keep focus changes made by the action.
///
/// X11 のフォアグラウンド段階（`delivery_mode:"foreground"`）: EWMH の `_NET_ACTIVE_WINDOW` で
/// `xid` を一時的にアクティブにし、`body`（ウィンドウがフォーカスを持つ間に入力を注入する処理）を
/// 実行してから、元のアクティブウィンドウに戻す。macOS の `with_foreground_assist` や
/// Windows のフォアグラウンド切り替えに当たる Linux 版で、既存の [`ewmh_active_window`] /
/// [`ewmh_activate_window`] を再利用する（`x_server_time` で正しい時刻を付けることで WM の
/// フォーカス奪取防止を回避する）。
///
/// `body` を実行する前に、EWMH のアクティブウィンドウ状態と X11 コアの入力フォーカスツリーの
/// 両方で切り替わりを確認する。一定時間待つことや `XSetInputFocus` が成功を返すことは、
/// グローバルな XTest 入力が安全である証拠にはならない。`settle_ms` は互換性のためのヒントとして残し、
/// 上限付きの確認タイムアウトに組み込む。無条件の sleep ではなくなった。
/// 対象が最初からフォーカスを持っていた場合は、操作が行ったフォーカス変更をそのまま残す。
/// 【注意: 実装との差異】この doc コメントは直後の `FOREGROUND_EPOCH`（static）に付いているが、
/// 内容は下の `with_x11_foreground()` の説明。`FOREGROUND_EPOCH` 自体は意図的なフォアグラウンド化の
/// 回数を数えるカウンタで、`note_intentional_foreground()` が加算する。focus_guard.rs の
/// フォーカス保護はこの値の変化を見て「意図的な前面化」を元に戻さないようにしている。
static FOREGROUND_EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
pub fn note_intentional_foreground() {
    FOREGROUND_EPOCH.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
}

static FOREGROUND_TRANSACTION: Mutex<()> = Mutex::new(());

pub fn with_x11_foreground<T>(
    xid: u64,
    settle_ms: u64,
    body: impl FnOnce() -> Result<T>,
) -> Result<T> {
    note_intentional_foreground();
    let _foreground = FOREGROUND_TRANSACTION
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let display = unsafe { x11::xlib::XOpenDisplay(ptr::null()) };
    if display.is_null() {
        bail!("foreground_unavailable: cannot open DISPLAY to verify exact X11 input focus");
    }
    let _user_input = match user_input::Guard::start() {
        Ok(guard) => guard,
        Err(error) => {
            unsafe {
                x11::xlib::XCloseDisplay(display);
            }
            return Err(anyhow!("foreground_unavailable: physical-input observer could not start; no input was sent: {error}"));
        }
    };
    let prior = ewmh_active_window(display);
    let mut prior_core_focus: x11::xlib::Window = 0;
    let mut prior_revert = 0;
    unsafe {
        x11::xlib::XGetInputFocus(display, &mut prior_core_focus, &mut prior_revert);
    }
    let timeout = std::time::Duration::from_millis(settle_ms.max(1000));
    let started = std::time::Instant::now();
    let deadline = started + timeout;
    let retry_at = started + timeout / 2;
    let mut retried = false;
    let target = xid as x11::xlib::Window;
    let target_pid = crate::x11::window_owner_pid(xid);
    let target_owner = x11_transient_owner(display, target);
    let restore_focus = prior != Some(target) || !x11_focus_is_within(display, target);
    prepare_x11_focus(display, target);
    let mut interrupted = None;
    let focused = loop {
        if let Err(error) = user_input::checkpoint() {
            interrupted = Some(error);
            break false;
        }
        let active = ewmh_active_window(display) == Some(target);
        if active && x11_focus_is_within(display, target) {
            break true;
        }
        if std::time::Instant::now() >= deadline {
            break false;
        }
        // Only preparation is retried. The input callback still runs at most
        // once, even when it fails after dispatching part of an action.
        // 再試行するのは準備だけ。操作を一部送信した後に失敗し
        // ても、入力コールバックを実行するのは最大 1 回。
        if !retried && std::time::Instant::now() >= retry_at {
            retried = true;
            prepare_x11_focus(display, target);
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    };
    let result = if let Some(error) = interrupted {
        Err(error)
    } else if focused {
        user_input::checkpoint()
            .and_then(|()| body())
            .and_then(|value| user_input::checkpoint().map(|()| value))
    } else {
        let active = ewmh_active_window(display).unwrap_or(0);
        Err(anyhow::anyhow!(
            "foreground_unavailable: X11 did not confirm active window and input focus within \
             exact target 0x{xid:x} before the {:?} deadline (active=0x{active:x}); no input was sent",
            timeout
        ))
    };

    let restored = (|| -> Result<()> {
        if !focused && prior_core_focus != 0 && x11_focus_is_within(display, target) {
            restore_x11_core_focus(display, prior_core_focus, prior_revert);
        }
        if !restore_focus {
            return Ok(());
        }
        let Some(prior) = prior else {
            return Ok(());
        };
        let current = ewmh_active_window(display);
        if current == Some(prior) && x11_focus_is_within(display, prior) {
            return Ok(());
        }
        let owned = current.is_some_and(|active| {
            active == target
                || Some(active) == target_owner
                || x11_transient_reaches(display, active, target)
        });
        if !owned {
            if target_pid.is_some() && current.and_then(crate::x11::window_owner_pid) == target_pid
            {
                bail!("focus_restore_unconfirmed: another window of the app took focus; input may have been dispatched; observe before retrying");
            }
            return Ok(());
        }
        ewmh_activate_window(display, prior, target);
        let restore_deadline = std::time::Instant::now() + timeout;
        loop {
            let active = ewmh_active_window(display);
            if active == Some(prior) && x11_focus_is_within(display, prior) {
                break;
            }
            if active.is_some_and(|active| {
                active != prior
                    && active != target
                    && Some(active) != target_owner
                    && !x11_transient_reaches(display, active, target)
            }) {
                if target_pid.is_some()
                    && active.and_then(crate::x11::window_owner_pid) == target_pid
                {
                    bail!("focus_restore_unconfirmed: another window of the app took focus; input may have been dispatched; observe before retrying");
                }
                return Ok(());
            }
            if std::time::Instant::now() >= restore_deadline {
                bail!("focus_restore_failed: input may have been dispatched; observe the app before retrying");
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        if prior_core_focus != 0 && ewmh_active_window(display) == Some(prior) {
            restore_x11_core_focus(display, prior_core_focus, prior_revert);
        }
        Ok(())
    })();
    unsafe {
        x11::xlib::XCloseDisplay(display);
    }
    result.and_then(|value| restored.map(|()| value))
}

fn restore_x11_core_focus(display: *mut x11::xlib::Display, focus: x11::xlib::Window, revert: i32) {
    unsafe {
        let previous_handler = x11::xlib::XSetErrorHandler(Some(ignore_x_error));
        x11::xlib::XSetInputFocus(display, focus, revert, x11::xlib::CurrentTime);
        x11::xlib::XSync(display, 0);
        x11::xlib::XSetErrorHandler(previous_handler);
    }
}

fn x11_transient_owner(
    display: *mut x11::xlib::Display,
    window: x11::xlib::Window,
) -> Option<x11::xlib::Window> {
    unsafe {
        let previous_handler = x11::xlib::XSetErrorHandler(Some(ignore_x_error));
        let mut owner = 0;
        let status = x11::xlib::XGetTransientForHint(display, window, &mut owner);
        x11::xlib::XSync(display, 0);
        x11::xlib::XSetErrorHandler(previous_handler);
        (status != 0 && owner != 0 && owner != window).then_some(owner)
    }
}

fn x11_transient_reaches(
    display: *mut x11::xlib::Display,
    mut window: x11::xlib::Window,
    target: x11::xlib::Window,
) -> bool {
    for _ in 0..32 {
        let Some(owner) = x11_transient_owner(display, window) else {
            return false;
        };
        if owner == target {
            return true;
        }
        window = owner;
    }
    false
}

fn x11_focus_is_within(display: *mut x11::xlib::Display, target: x11::xlib::Window) -> bool {
    let previous_handler = unsafe { x11::xlib::XSetErrorHandler(Some(ignore_x_error)) };
    let result = (|| {
        let mut focused: x11::xlib::Window = 0;
        let mut revert_to = 0;
        unsafe {
            x11::xlib::XGetInputFocus(display, &mut focused, &mut revert_to);
        }
        if focused == target {
            return true;
        }
        let root = unsafe { x11::xlib::XDefaultRootWindow(display) };
        while focused != 0 && focused != root {
            let mut query_root = 0;
            let mut parent = 0;
            let mut children: *mut x11::xlib::Window = ptr::null_mut();
            let mut child_count = 0;
            let status = unsafe {
                x11::xlib::XQueryTree(
                    display,
                    focused,
                    &mut query_root,
                    &mut parent,
                    &mut children,
                    &mut child_count,
                )
            };
            if !children.is_null() {
                unsafe {
                    x11::xlib::XFree(children.cast());
                }
            }
            if status == 0 || parent == 0 || parent == focused {
                return false;
            }
            if parent == target {
                return true;
            }
            focused = parent;
        }
        false
    })();
    unsafe {
        x11::xlib::XSync(display, 0);
        x11::xlib::XSetErrorHandler(previous_handler);
    }
    result
}

/// Activate `xid` and LEAVE it active (no restore) — the persistent foreground
/// swap behind `bring_to_front`. Returns the window that was active before, so
/// the caller can report/inspect it. Best-effort; returns `None` prior on a
/// headless display.
///
/// `xid` をアクティブにし、そのまま残す（元に戻さない）。`bring_to_front` が使う
/// 永続的なフォアグラウンド切り替え。呼び出し側が報告や確認に使えるよう、直前にアクティブだった
/// ウィンドウを返す。ベストエフォートで、ヘッドレスのディスプレイでは直前のウィンドウとして `None` を返す。
/// 【補足】呼び出し元は platform-linux/src/tools/impl_.rs（bring_to_front ツールなど）。
/// `with_x11_foreground()` が操作後に元へ戻すのに対し、こちらは戻さない点が違う。
pub fn x11_activate_window_persistent(xid: u64) -> Result<Option<u64>> {
    let display = unsafe { x11::xlib::XOpenDisplay(ptr::null()) };
    if display.is_null() {
        bail!(
            "cannot activate window: no X display (DISPLAY={:?})",
            std::env::var("DISPLAY").ok()
        );
    }
    let prior = ewmh_active_window(display).map(|w| w as u64);
    ewmh_activate_window(
        display,
        xid as x11::xlib::Window,
        prior.unwrap_or(0) as x11::xlib::Window,
    );
    unsafe {
        // Some WMs honor `_NET_ACTIVE_WINDOW` as raise-only. Persistent
        // activation must establish input focus too, just like the bounded
        // foreground rung above, or `bring_to_front` can report success while
        // keyboard focus remains on the previous window.
        // 一部の WM は `_NET_ACTIVE_WINDOW` を「前面に出すだけ（raise-only）」として扱う。
        // 永続的なアクティブ化では、上の一時的なフォアグラウンド段階と同じく入力フォーカスも確立しなければ
        // ならない。そうしないと、キーボードフォーカスが前のウィンドウに残ったまま
        // `bring_to_front` が成功を報告してしまう。
        let previous_handler = x11::xlib::XSetErrorHandler(Some(ignore_x_error));
        x11::xlib::XSetInputFocus(
            display,
            xid as x11::xlib::Window,
            x11::xlib::RevertToParent,
            x11::xlib::CurrentTime,
        );
        x11::xlib::XSync(display, 0);
        x11::xlib::XSetErrorHandler(previous_handler);
        x11::xlib::XCloseDisplay(display);
    }
    Ok(prior)
}

fn button_code(button: u8) -> Result<Key> {
    match button {
        1 => Ok(Key::BTN_LEFT),
        2 => Ok(Key::BTN_MIDDLE),
        3 => Ok(Key::BTN_RIGHT),
        _ => bail!("unsupported button {button} for uinput pointer"),
    }
}

fn emit_button(device: &mut VirtualDevice, button: u8, press: bool) -> Result<()> {
    let code = button_code(button)?;
    device.emit(&[InputEvent::new(
        EventType::KEY,
        code.0,
        if press { 1 } else { 0 },
    )])?;
    Ok(())
}

/// Emit a release for `button` regardless of state; the kernel drops a
/// release for a button that is not held, so this is safe to call on every
/// exit path of a press train or gesture.
///
/// 現在の状態にかかわらず `button` の解放を通知する。押されていないボタンの解放はカーネルが
/// 捨てるので、一連の押下やジェスチャーが終了するときは、どの経路でも安全に呼び出せる。
fn release_button_best_effort(device: &Arc<Mutex<VirtualDevice>>, button: u8) {
    if let Ok(mut device) = device.lock() {
        if let Err(error) = emit_button(&mut device, button, false) {
            tracing::warn!("virtual pointer button {button} release failed: {error:#}");
        }
    }
}

fn emit_relative_motion(device: &mut VirtualDevice, dx: i32, dy: i32) -> Result<()> {
    let mut events = Vec::with_capacity(2);
    if dx != 0 {
        events.push(InputEvent::new(
            EventType::RELATIVE,
            RelativeAxisType::REL_X.0,
            dx,
        ));
    }
    if dy != 0 {
        events.push(InputEvent::new(
            EventType::RELATIVE,
            RelativeAxisType::REL_Y.0,
            dy,
        ));
    }
    if events.is_empty() {
        return Ok(());
    }
    device.emit(&events)?;
    Ok(())
}

/// Emit one wheel detent on the uinput slave. `horizontal` selects REL_HWHEEL
/// (positive = right) over REL_WHEEL (positive = up); `value` is the signed
/// detent count. libinput translates these into the XI2 scroll events GTK reads.
///
/// uinput のスレーブデバイスからホイールを 1 目盛り動かす。`horizontal` で REL_HWHEEL（正の
/// 値は右）と REL_WHEEL（正の値は上）を選び、`value` で符号付きの目盛り数を
/// 指定する。libinput がこれを GTK の読み取る XI2 のスクロールイベントに変換する。
fn emit_scroll(device: &mut VirtualDevice, horizontal: bool, value: i32) -> Result<()> {
    let axis = if horizontal {
        RelativeAxisType::REL_HWHEEL
    } else {
        RelativeAxisType::REL_WHEEL
    };
    device.emit(&[InputEvent::new(EventType::RELATIVE, axis.0, value)])?;
    Ok(())
}

pub fn send_parallel_virtual_pointer_drags(drags: &[(String, VirtualPointerDrag)]) -> Result<()> {
    let _op = mpx_op_guard(
        drags
            .first()
            .map(|(id, _)| id.as_str())
            .unwrap_or("default"),
    );
    {
        let mut last_use = mpx_last_use().lock().unwrap();
        for (cursor_id, _) in drags {
            last_use.insert(cursor_id.clone(), std::time::Instant::now());
        }
    }
    let display = open_display()?;
    supports_parallel_pointer_injection(display)?;

    struct ActiveDrag {
        cursor_id: String,
        ids: MasterPointerIds,
        device: Arc<Mutex<VirtualDevice>>,
        drag: VirtualPointerDrag,
        cum: Vec<f64>,
        total: f64,
        steps: usize,
        step_delay: Duration,
        current_step: usize,
        next_at: std::time::Instant,
        last_x: i32,
        last_y: i32,
    }

    let start_at = std::time::Instant::now() + Duration::from_millis(120);
    let mut active = Vec::with_capacity(drags.len());

    // A click-to-focus WM that grabs buttons for every master device would
    // activate the target on the press. Remember the focus state and hand it
    // back afterwards so parallel drags don't steal it (mutter grabs for the
    // Virtual Core Pointer only, so there the restore is a no-op).
    // すべてのマスターデバイスに対してボタンをグラブする click-to-focus 型の WM では、
    // 押下時に対象ウィンドウがアクティブになってしまう。そこでフォーカス状態を記録し、後で
    // 元に戻すことで、並列ドラッグがフォーカスを奪わないようにする（mutter は Virtual Core Pointer に
    // 対してしかグラブしないので、mutter では復元しても何も変わらない）。
    let mut saved_focus = save_focus_state(display);
    saved_focus.target_pids = drags
        .iter()
        .map(|(_, drag)| drag.target_window)
        .collect::<Vec<_>>()
        .into_iter()
        .filter_map(crate::x11::window_pid)
        .collect();

    let result = (|| -> Result<()> {
        for (cursor_id, drag) in drags {
            let ids = ensure_master_pointer(cursor_id)?;
            let device = uinput_pointers()
                .lock()
                .unwrap()
                .get(cursor_id)
                .cloned()
                .ok_or_else(|| anyhow!("missing uinput pointer for '{cursor_id}'"))?;
            let (cum, total) = path_cumulative(&drag.path);
            let start = *drag.path.first().unwrap_or(&(0, 0));
            active.push(ActiveDrag {
                cursor_id: cursor_id.clone(),
                ids,
                device,
                drag: drag.clone(),
                cum,
                total,
                steps: drag.steps.max(1),
                step_delay: if drag.steps.max(1) > 1 {
                    Duration::from_millis(drag.duration_ms / drag.steps.max(1) as u64)
                } else {
                    Duration::from_millis(drag.duration_ms)
                },
                current_step: 0,
                next_at: start_at,
                last_x: start.0,
                last_y: start.1,
            });
        }

        let now = std::time::Instant::now();
        if start_at > now {
            std::thread::sleep(start_at - now);
        }

        // Press each drag straight from its virtual master (see
        // `send_virtual_pointer_click` for why there is no XI2 shield grab:
        // on this server the grab-and-replay swallowed the press). The press
        // point must not be covered by another toplevel.
        // 各ドラッグを、それぞれの仮想マスターから直接押下する（XI2 のシールド用グラブを使わない理由は
        // `send_virtual_pointer_click` を参照。このサーバーではグラブ＋再送で押下が消えてしまった）。
        // 押下地点がほかのトップレベルウィンドウに覆われていてはならない。
        for item in &active {
            let start = *item.drag.path.first().unwrap_or(&(0, 0));
            if let PointCover::Occluded(occluded) = occluding_window(
                display,
                item.drag.target_window as x11::xlib::Window,
                start.0,
                start.1,
            )? {
                return Err(occluded.into());
            }
            thaw_device(display, item.ids.pointer_id);
            warp_master_pointer(display, item.ids, start.0, start.1)?;
            {
                let mut device = item.device.lock().unwrap();
                emit_button(&mut device, item.drag.button, true)?;
            }
        }
        sleep(Duration::from_millis(40));

        while active.iter().any(|item| item.current_step < item.steps) {
            let now = std::time::Instant::now();
            let mut advanced = false;
            let mut next_deadline = None;

            for item in &mut active {
                if item.current_step >= item.steps {
                    continue;
                }
                if now >= item.next_at {
                    item.current_step += 1;
                    let t = item.current_step as f64 / item.steps as f64;
                    let (ix, iy) = point_on_path(&item.drag.path, &item.cum, item.total, t);
                    let dx = ix - item.last_x;
                    let dy = iy - item.last_y;
                    if dx != 0 || dy != 0 {
                        let mut device = item.device.lock().unwrap();
                        emit_relative_motion(&mut device, dx, dy)?;
                        // Keep the agent cursor overlay tracking the drag so
                        // the gesture is visible, not just its endpoints.
                        // エージェントのカーソルオーバーレイをドラッグに
                        // 追従させ、両端だけでなく途中の動きも見えるようにする。
                        crate::overlay::send_command_for(
                            item.cursor_id.clone(),
                            cursor_overlay::OverlayCommand::SnapTo {
                                x: ix as f64,
                                y: iy as f64,
                                heading_radians: Some((dy as f64).atan2(dx as f64)),
                            },
                        );
                    }
                    item.last_x = ix;
                    item.last_y = iy;
                    item.next_at = now + item.step_delay;
                    advanced = true;
                }
                if item.current_step < item.steps {
                    next_deadline = Some(match next_deadline {
                        Some(deadline) => std::cmp::min(deadline, item.next_at),
                        None => item.next_at,
                    });
                }
            }

            if !advanced {
                if let Some(deadline) = next_deadline {
                    let now = std::time::Instant::now();
                    if deadline > now {
                        std::thread::sleep(deadline - now);
                    }
                }
            }
        }

        for item in &active {
            let mut device = item.device.lock().unwrap();
            emit_button(&mut device, item.drag.button, false)?;
        }
        Ok(())
    })();
    // Whatever happened above, no virtual master may keep a button held
    // (a stuck Button1 poisons the core modifier state for later chords).
    // 前の処理の成否にかかわらず、仮想マスターのボタンを押したままにしない。Button1 の
    // 押下状態が残ると、後続のキーの組み合わせで使うコアの修飾キー状態に影響する。
    for (cursor_id, drag) in drags {
        if let Some(device) = uinput_pointers().lock().unwrap().get(cursor_id).cloned() {
            release_button_best_effort(&device, drag.button);
        }
    }
    // The per-session master pair is retained for reuse (torn down on
    // end_session / idle / startup reap). Creating and destroying an XI2 master
    // plus hot-plugging a uinput slave on every call churns the XInput
    // hierarchy hard enough to crash fragile toolkits (LibreOffice VCL); one
    // long-lived pair per session avoids that and is cheaper. The focus is
    // still saved and restored around each gesture.
    // セッションごとのマスターペアは再利用のため残しておく（end_session、アイドル、起動時の回収で
    // 解体される）。呼び出しのたびに XI2 マスターを作成・破棄し uinput スレーブをホットプラグすると、
    // XInput の階層が大きく揺さぶられ、壊れやすいツールキット（LibreOffice VCL）がクラッシュする。
    // セッションごとに長寿命のペアを一つ持てばそれを避けられ、コストも安い。
    // フォーカスの保存・復元は、ジェスチャーごとに引き続き行う。
    let _ = drags;
    restore_focus_state(display, &saved_focus);
    unsafe {
        x11::xlib::XCloseDisplay(display);
    }
    result
}

/// A discrete no-focus-steal pointer click driven through the same real-input
/// pipeline as [`send_parallel_virtual_pointer_drags`] — MPX master pointer +
/// uinput slave — reduced to a press/release (or a short press/release train
/// for `count` > 1) at one screen point.
///
/// This is what lands **right / middle / double** clicks (and any left click
/// the AT-SPI path can't actuate) on XInput2 toolkits: GTK3/4, VCL, Qt and
/// Chromium silently drop synthetic `XSendEvent` pointer events, so those
/// clicks are otherwise no-ops. Coordinates are screen-absolute;
/// `target_window` is the X11 toplevel the caller means to hit. The press is
/// delivered straight from the virtual master: no XI2 shield grab. On GNOME
/// (mutter) the click-to-focus passive grab is installed for the Virtual Core
/// Pointer only, so a second master's press never activates the window; the
/// grab-and-replay "shield" that was meant to hide the press from the WM
/// instead swallowed it on this server (the replayed press never reached the
/// application) and left the device frozen. Focus is still saved and restored
/// around the click for WMs that do grab every master device. `button` is an
/// X button number (1=left, 2=middle, 3=right); `count` >= 1 (2 = double-click).
///
/// [`send_parallel_virtual_pointer_drags`] と同じ実入力パイプライン（MPX マスターポインター +
/// uinput スレーブ）で行う、フォーカスを奪わない単発のポインタークリック。1 つの画面座標での
/// 押下・解放（`count` > 1 なら短い押下・解放の連続）に絞ったもの。
///
/// XInput2 対応ツールキット（GTK3/4、VCL、Qt、Chromium）に**右・中・ダブル**クリック
/// （および AT-SPI 経由では実行できない左クリック）を届けるのがこの仕組み。これらは合成された
/// `XSendEvent` のポインターイベントを黙って捨てるので、それ以外の方法ではクリックが効かない。
/// 座標は画面の絶対座標で、`target_window` は呼び出し側が狙う X11 のトップレベルウィンドウ。
/// 押下は仮想マスターから直接送り、XI2 のシールド用グラブは使わない。GNOME（mutter）では
/// click-to-focus 用のパッシブグラブが Virtual Core Pointer にしか設定されないため、2 つ目の
/// マスターからの押下でウィンドウがアクティブになることはない。WM から押下を隠すつもりだった
/// グラブ＋再送の「シールド」は、このサーバーではかえって押下を飲み込み（再送した押下がアプリに
/// 届かなかった）、デバイスを凍結させたままにした。すべてのマスターデバイスをグラブする WM のために、
/// クリックの前後でフォーカスの保存・復元は引き続き行う。`button` は X のボタン番号
/// （1=左、2=中、3=右）、`count` は 1 以上（2 = ダブルクリック）。
#[derive(Clone, Debug)]
pub struct VirtualPointerClick {
    pub target_window: u64,
    pub x: i32,
    pub y: i32,
    pub button: u8,
    pub count: usize,
}

/// The screen point the caller aimed at is covered by another toplevel, so a
/// real pointer press there would land on the covering window, not the
/// target. Refused before any input is sent.
///
/// 呼び出し元が指定した画面上の点が別の最上位ウィンドウに覆われている。この位置で
/// ポインターを押すと、対象ではなく手前のウィンドウに届くため、入力を送る前に拒否する。
#[derive(Debug, Clone)]
pub struct TargetOccluded {
    pub target_window: u64,
    pub covering_window: u64,
    pub covering_title: String,
    pub covering_pid: Option<u32>,
    pub x: i32,
    pub y: i32,
}

impl std::fmt::Display for TargetOccluded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "screen point ({}, {}) over window {} is covered by window {}{}{}; a real pointer \
             press there would land on the covering window",
            self.x,
            self.y,
            self.target_window,
            self.covering_window,
            if self.covering_title.is_empty() {
                String::new()
            } else {
                format!(" \"{}\"", self.covering_title)
            },
            self.covering_pid
                .map(|pid| format!(" (pid {pid})"))
                .unwrap_or_default(),
        )
    }
}
impl std::error::Error for TargetOccluded {}

/// A mapped override-redirect toplevel: a popup menu, popover, combo list
/// or tooltip. The WM does not manage it, so it is absent from
/// `list_windows`; the pointer tools name it so a caller can walk it with
/// `get_window_state(pid, window_id=<window>)`.
///
/// マップされた最上位の override-redirect ウィンドウ。ポップアップメニュー、ポップオーバー、
/// コンボボックスの一覧、ツールチップなどが該当する。ウィンドウマネージャーの
/// 管理対象外なので `list_windows` には含まれない。ポインターツールがそのウィンドウを示すこと
/// で、呼び出し元は `get_window_state(pid, window_id=<window>)` を使って内容をたどれる。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PopupWindow {
    pub window: u64,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub title: String,
    pub pid: Option<u32>,
}

impl PopupWindow {
    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "window_id": self.window,
            "bounds": { "x": self.x, "y": self.y, "width": self.width, "height": self.height },
            "title": self.title,
            "pid": self.pid,
        })
    }

    /// `popup window 12345678 "Edit" (220x340 at 410,220)`. （このような人間向けの説明文字列を返す）
    pub fn describe(&self) -> String {
        format!(
            "popup window {}{} ({}x{} at {},{})",
            self.window,
            if self.title.is_empty() {
                String::new()
            } else {
                format!(" \"{}\"", self.title)
            },
            self.width,
            self.height,
            self.x,
            self.y
        )
    }
}

/// The caller's window-local point does not lie inside the window: a
/// coordinate-frame mistake (screen pixels passed as window pixels, or the
/// wrong window_id), refused before any input is sent.
///
/// 呼び出し元が指定したウィンドウ内の座標が、そのウィンドウの外にある。
/// 画面座標をウィンドウ座標として渡したり、別の window_id を指定した
/// りするなど、座標の基準が違うためで、入力を送る前に拒否する。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PointOutsideWindow {
    pub target_window: u64,
    pub screen_x: i32,
    pub screen_y: i32,
    pub window_x: i32,
    pub window_y: i32,
    /// Screen-space `(x, y, width, height)` of the window.
    ///
    /// 画面座標で表したウィンドウの `(x, y, width, height)`。
    pub bounds: (i32, i32, u32, u32),
}

impl std::fmt::Display for PointOutsideWindow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (bx, by, bw, bh) = self.bounds;
        write!(
            f,
            "window-local point ({}, {}) of window {} resolves to screen ({}, {}), outside \
             the window's bounds (x={bx}, y={by}, {bw}x{bh}); no input was sent",
            self.window_x, self.window_y, self.target_window, self.screen_x, self.screen_y
        )
    }
}
impl std::error::Error for PointOutsideWindow {}

/// Screen-space `(x, y, width, height)` of `window`, or `None` when it is
/// gone.
///
/// 画面座標で表した `window` の `(x, y, width, height)`。
/// そのウィンドウが既になければ `None`。
fn window_screen_bounds(
    display: *mut x11::xlib::Display,
    window: x11::xlib::Window,
) -> Option<(i32, i32, u32, u32)> {
    let previous_handler = unsafe { x11::xlib::XSetErrorHandler(Some(ignore_x_error)) };
    let mut root: x11::xlib::Window = 0;
    let (mut gx, mut gy) = (0i32, 0i32);
    let (mut width, mut height, mut border, mut depth) = (0u32, 0u32, 0u32, 0u32);
    let rc = unsafe {
        x11::xlib::XGetGeometry(
            display,
            window,
            &mut root,
            &mut gx,
            &mut gy,
            &mut width,
            &mut height,
            &mut border,
            &mut depth,
        )
    };
    let mut result = None;
    if rc != 0 && root != 0 {
        let (mut dx, mut dy) = (0i32, 0i32);
        let mut child: x11::xlib::Window = 0;
        let ok = unsafe {
            x11::xlib::XTranslateCoordinates(
                display, window, root, 0, 0, &mut dx, &mut dy, &mut child,
            )
        };
        if ok != 0 {
            result = Some((dx, dy, width, height));
        }
    }
    unsafe {
        x11::xlib::XSync(display, 0);
        x11::xlib::XSetErrorHandler(previous_handler);
    }
    result
}

fn bounds_contain(bounds: (i32, i32, u32, u32), x: i32, y: i32) -> bool {
    let (bx, by, bw, bh) = bounds;
    x >= bx && y >= by && x < bx.saturating_add(bw as i32) && y < by.saturating_add(bh as i32)
}

/// Describe a mapped override-redirect root child as a [`PopupWindow`].
///
/// ルート直下にあるマップ済みの override-redirect
/// ウィンドウを [`PopupWindow`] として記述する。
fn popup_info(display: *mut x11::xlib::Display, child: x11::xlib::Window) -> Option<PopupWindow> {
    let mut attrs: x11::xlib::XWindowAttributes = unsafe { std::mem::zeroed() };
    let previous_handler = unsafe { x11::xlib::XSetErrorHandler(Some(ignore_x_error)) };
    let rc = unsafe { x11::xlib::XGetWindowAttributes(display, child, &mut attrs) };
    unsafe {
        x11::xlib::XSync(display, 0);
        x11::xlib::XSetErrorHandler(previous_handler);
    }
    if rc == 0 || attrs.override_redirect == 0 || attrs.map_state != x11::xlib::IsViewable {
        return None;
    }
    if attrs.width <= 1 || attrs.height <= 1 {
        return None;
    }
    let pid = crate::x11::window_pid(child).or_else(|| {
        window_children(display, child)
            .into_iter()
            .find_map(crate::x11::window_pid)
    });
    Some(PopupWindow {
        window: child,
        x: attrs.x,
        y: attrs.y,
        width: attrs.width as u32,
        height: attrs.height as u32,
        title: window_title_for_report(display, child),
        pid,
    })
}

/// Every mapped override-redirect child of the root, bottom to top.
///
/// ルート直下にあるマップ済みの override-redirect
/// ウィンドウをすべて、背面から前面への順で列挙する。
fn mapped_popups(display: *mut x11::xlib::Display) -> Vec<PopupWindow> {
    let root = unsafe { x11::xlib::XDefaultRootWindow(display) };
    window_children(display, root)
        .into_iter()
        .filter_map(|child| popup_info(display, child))
        .collect()
}

/// The mapped override-redirect popup (menu, popover, combo list) under the
/// screen point, if any.
///
/// 画面上の指定位置に、マップ済みの override-redirect ポップアップ（メニュー、
/// ポップオーバー、コンボボックスの一覧）があれば、それを返す。
pub fn popup_under_screen_point(x: i32, y: i32) -> Option<PopupWindow> {
    let display = open_display().ok()?;
    let popup = root_child_under_point(display, x, y).and_then(|child| popup_info(display, child));
    unsafe {
        x11::xlib::XCloseDisplay(display);
    }
    popup
}

/// `xid` described as a popup when it is a mapped override-redirect window.
///
/// `xid` がマップ済みの override-redirect ウィンドウなら、ポップアップとして記述する。
pub fn popup_window_info(xid: u64) -> Option<PopupWindow> {
    let display = open_display().ok()?;
    let popup = popup_info(display, xid as x11::xlib::Window);
    unsafe {
        x11::xlib::XCloseDisplay(display);
    }
    popup
}

/// Mapped popups on the screen right now (bottom to top), for a caller that
/// wants "the menu that is open" without a window id.
///
/// 現在画面にマップされているポップアップを背面から前面への順で列挙する。
/// ウィンドウ ID を持たない呼び出し元が「今開いているメニュー」を探すときに使う。
pub fn mapped_popup_windows() -> Vec<PopupWindow> {
    let Ok(display) = open_display() else {
        return Vec::new();
    };
    let popups = mapped_popups(display);
    unsafe {
        x11::xlib::XCloseDisplay(display);
    }
    popups
}

/// `_NET_WM_WINDOW_TYPE` says the popup is a tooltip / notification / DND
/// icon: mapped and override-redirect, but nobody's grab.
///
/// `_NET_WM_WINDOW_TYPE` によると、このポップアップはツールチップ、
/// 通知、またはドラッグ＆ドロップのアイコンである。マップ済みの
/// override-redirect ウィンドウだが、入力をグラブしている相手はいない。
fn popup_is_passive(display: *mut x11::xlib::Display, window: x11::xlib::Window) -> bool {
    let type_atom = intern_atom(display, "_NET_WM_WINDOW_TYPE");
    let passive: Vec<x11::xlib::Atom> = [
        "_NET_WM_WINDOW_TYPE_TOOLTIP",
        "_NET_WM_WINDOW_TYPE_NOTIFICATION",
        "_NET_WM_WINDOW_TYPE_DND",
    ]
    .iter()
    .map(|name| intern_atom(display, name))
    .collect();
    let mut actual_type: x11::xlib::Atom = 0;
    let mut actual_format: std::os::raw::c_int = 0;
    let mut nitems: std::os::raw::c_ulong = 0;
    let mut bytes_after: std::os::raw::c_ulong = 0;
    let mut prop: *mut std::os::raw::c_uchar = ptr::null_mut();
    let previous_handler = unsafe { x11::xlib::XSetErrorHandler(Some(ignore_x_error)) };
    let rc = unsafe {
        x11::xlib::XGetWindowProperty(
            display,
            window,
            type_atom,
            0,
            8,
            0,
            x11::xlib::XA_ATOM,
            &mut actual_type,
            &mut actual_format,
            &mut nitems,
            &mut bytes_after,
            &mut prop,
        )
    };
    unsafe {
        x11::xlib::XSync(display, 0);
        x11::xlib::XSetErrorHandler(previous_handler);
    }
    let mut result = false;
    if rc == 0 && !prop.is_null() {
        if actual_format == 32 && nitems > 0 {
            let atoms = unsafe {
                std::slice::from_raw_parts(prop as *const std::os::raw::c_ulong, nitems as usize)
            };
            result = atoms
                .iter()
                .any(|atom| passive.contains(&(*atom as x11::xlib::Atom)));
        }
        unsafe { x11::xlib::XFree(prop as *mut _) };
    }
    result
}

fn intern_atom(display: *mut x11::xlib::Display, name: &str) -> x11::xlib::Atom {
    let cname = CString::new(name).unwrap_or_default();
    unsafe { x11::xlib::XInternAtom(display, cname.as_ptr(), 0) }
}

/// The topmost mapped override-redirect popup that `pid` owns (a Qt combo
/// list or completer, a GTK/VCL menu) — the toolkit behind it holds an
/// active keyboard grab that makes the X server drop core key events from
/// any *other* master keyboard aimed at that client (`IsInterferingGrab`),
/// so the virtual master keyboard route is silently lost while it is up.
/// Tooltips / notifications are not grabs and do not count.
///
/// `pid` が所有する、マップ済みで最前面の override-redirect ポップアップ（Qt のコンボの
/// リストや補完候補、GTK/VCL のメニュー）。その裏のツールキットはキーボードのアクティブグラブを
/// 持っており、X サーバーはそのクライアント宛ての*ほかの*マスターキーボードからのコアキーイベントを
/// 捨てる（`IsInterferingGrab`）。そのため、ポップアップが出ている間は仮想マスターキーボードの経路が
/// 黙って失われる。ツールチップや通知はグラブではないので対象外。
pub fn popup_of_pid(pid: u32) -> Option<PopupWindow> {
    let display = open_display().ok()?;
    let popup = mapped_popups(display)
        .into_iter()
        .rev()
        .filter(|popup| popup.pid == Some(pid))
        .find(|popup| !popup_is_passive(display, popup.window as x11::xlib::Window));
    unsafe {
        x11::xlib::XCloseDisplay(display);
    }
    popup
}

/// `_NET_WM_PID` of the window holding the core keyboard focus, walking up
/// its X parents (the focus often sits on a child of the client toplevel).
///
/// コアキーボードのフォーカスを持つウィンドウの `_NET_WM_PID`。X の親ウィンドウを
/// たどって調べる（フォーカスはクライアントのトップレベルの子ウィンドウにあることが多いため）。
pub fn core_focus_owner_pid() -> Option<u32> {
    let display = open_display().ok()?;
    let mut focus: x11::xlib::Window = 0;
    let mut revert: std::os::raw::c_int = 0;
    unsafe { x11::xlib::XGetInputFocus(display, &mut focus, &mut revert) };
    let root = unsafe { x11::xlib::XDefaultRootWindow(display) };
    let mut owner = None;
    let mut current = focus;
    for _ in 0..8 {
        if current == 0 || current == root || current == x11::xlib::PointerRoot as x11::xlib::Window
        {
            break;
        }
        if let Some(pid) = crate::x11::window_pid(current as u64) {
            owner = Some(pid);
            break;
        }
        let mut parent: x11::xlib::Window = 0;
        let mut qroot: x11::xlib::Window = 0;
        let mut children: *mut x11::xlib::Window = ptr::null_mut();
        let mut n: std::os::raw::c_uint = 0;
        let previous_handler = unsafe { x11::xlib::XSetErrorHandler(Some(ignore_x_error)) };
        let rc = unsafe {
            x11::xlib::XQueryTree(
                display,
                current,
                &mut qroot,
                &mut parent,
                &mut children,
                &mut n,
            )
        };
        unsafe {
            x11::xlib::XSync(display, 0);
            x11::xlib::XSetErrorHandler(previous_handler);
        }
        if !children.is_null() {
            unsafe { x11::xlib::XFree(children as *mut _) };
        }
        if rc == 0 || parent == current {
            break;
        }
        current = parent;
    }
    unsafe {
        x11::xlib::XCloseDisplay(display);
    }
    owner
}

/// Delivery path name for keys sent on the core keyboard while the target's
/// own popup holds the keyboard grab.
///
/// 対象自身のポップアップがキーボードをグラブしている間に、コアキーボードで送ったキーの
/// 配送経路名（結果の `path` に入る）。
pub const XTEST_CORE_GRAB_PATH: &str = "xtest_core_grab";

/// A popup of the target pid holds the keyboard grab and the core focus is
/// not the target's, so no route reaches the target without stealing input
/// from the focused application; refused before any key was sent.
///
/// 対象 pid のポップアップがキーボードをグラブしていて、しかもコアフォーカスが対象のものではない。
/// この場合、フォーカス中のアプリから入力を奪わずに対象へ届く経路はないので、キーを一つも
/// 送る前に拒否する（このエラー型を返す）。
#[derive(Debug, Clone)]
pub struct PopupKeyboardGrab {
    pub pid: u32,
    pub popup: PopupWindow,
    pub focus_owner: Option<u32>,
}

impl std::fmt::Display for PopupKeyboardGrab {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "pid {} has {} open, which holds a keyboard grab that drops keys from the virtual \
             keyboard, and the core focus belongs to {}; no key was sent",
            self.pid,
            self.popup.describe(),
            match self.focus_owner {
                Some(pid) => format!("pid {pid}"),
                None => "no window".to_owned(),
            }
        )
    }
}
impl std::error::Error for PopupKeyboardGrab {}

/// Keys for a target whose own popup (`popup`) holds the keyboard grab: the
/// X server routes the *core* keyboard to the grab holder, which is the
/// target itself, so XTest on the core keyboard reaches it without any
/// focus change — verified afterwards on the core focus and the active
/// window. Refused (`PopupKeyboardGrab`) when the core focus belongs to
/// another pid: then a missing grab would send the keys elsewhere.
///
/// 対象自身のポップアップ（`popup`）がキーボードをグラブしている場合のキー送信。X サーバーは
/// *コア*キーボードをグラブの持ち主、つまり対象自身へ回すので、コアキーボードへの XTest で
/// フォーカスを変えずに対象へ届く。送信後にコアフォーカスとアクティブウィンドウで確認する。
/// コアフォーカスが別の pid のものなら拒否する（`PopupKeyboardGrab`）。その状態でグラブが
/// 外れていたら、キーが別のアプリに送られてしまうからだ。
/// 【補足】`send` は実際にキーを送るクロージャ（Java の Supplier 的な関数オブジェクト）。
/// 【推測】現時点でリポジトリ内に直接の呼び出し元は見当たらず、公開 API として残されている。
pub fn send_keys_under_popup_grab(
    pid: u32,
    popup: PopupWindow,
    send: impl FnOnce() -> Result<()>,
) -> Result<KeyboardDeliveryReport> {
    let focus_owner = core_focus_owner_pid();
    if focus_owner != Some(pid) {
        return Err(PopupKeyboardGrab {
            pid,
            popup,
            focus_owner,
        }
        .into());
    }
    let display = open_display()?;
    let saved = save_focus_state(display);
    let sent = send();
    unsafe { x11::xlib::XSync(display, 0) };
    let unchanged = focus_state_unchanged(display, &saved);
    unsafe {
        x11::xlib::XCloseDisplay(display);
    }
    sent?;
    Ok(KeyboardDeliveryReport {
        virtual_focus_held: true,
        core_focus_unchanged: unchanged,
        delivery_confirmed: true,
        key_events: 0,
        skipped_characters: Vec::new(),
        focus_guard: None,
        released_stuck: Vec::new(),
        path: XTEST_CORE_GRAB_PATH,
        grab_popup: Some(popup),
    })
}

/// Dispatch metadata. Effects are checked by the next observation, not by input calls.
///
/// 入力の送信に関するメタデータ。操作の効果は、
/// 入力の呼び出し時ではなく、次回の観測で確認する。
#[derive(Clone, Debug, Default)]
pub struct PointerEffect {
    /// `_NET_ACTIVE_WINDOW` and the core input focus were the same after the
    /// action as before it (sampled before the safety-net restore).
    ///
    /// 操作の前後で `_NET_ACTIVE_WINDOW` とコアの入力フォーカスがともに
    /// 変わらなかったかどうか。操作後の状態は、念のためにフォーカスを復元する前に調べる。
    pub focus_unchanged: bool,
    /// Legacy diagnostic field; actions no longer capture pixels to infer effects.
    ///
    /// 旧版との互換性のための診断フィールド。現在の操作は、
    /// 効果を推定するために画面のピクセルを取得することはない。
    pub region_diff_pct: Option<f64>,
    /// Real screen point the pointer acted at.
    ///
    /// ポインターが実際に操作した画面上の座標。
    pub x: i32,
    pub y: i32,
    /// Mapped override-redirect toplevels (menus, popovers, combo lists,
    /// tooltips) that appeared between the press and the post-check. A
    /// context menu opening is a window change the contract accepts as
    /// evidence of a landed click.
    ///
    /// ボタンの押下から事後確認までの間に出現した、マップ済みの最上位 override-redirect ウィンドウ
    /// （メニュー、ポップオーバー、コンボボックスの一覧、ツールチップ）。コンテキストメニューが
    /// 開くことは、クリックが届いた証拠として契約上認められるウィンドウの変化である。
    pub popups_appeared: usize,
    /// Background focus-guard outcome when the tool ran the action under
    /// [`focus_guard`]: whether the application moved the desktop focus after
    /// the press (a menu grab, a dialog) and whether it was restored.
    ///
    /// [`focus_guard`] のもとで操作を実行した場合の、バックグラウンドでのフォーカス保護の
    /// 結果。ボタンを押した後にアプリがデスクトップのフォーカスを移したか（メニューの
    /// 入力グラブやダイアログなど）、またその後フォーカスを復元できたかを示す。
    pub focus_guard: Option<FocusGuardReport>,
    /// The point was under another window of the target's own pid (its
    /// dialog over its main window) and the press went to that window.
    ///
    /// 指定位置の手前に対象と同じ PID の別ウィンドウがあり（たとえば
    /// メインウィンドウを覆うダイアログ）、押下はそのウィンドウに届いた。
    pub retargeted_to: Option<SameAppCover>,
    /// The popups behind `popups_appeared`, so the tool can name them.
    ///
    /// `popups_appeared` として数えたポップアップの一覧。
    /// ツールが各ポップアップを識別して示すために保持する。
    pub popups: Vec<PopupWindow>,
    /// The window-local point the caller asked for, when it had one.
    ///
    /// 呼び出し元がウィンドウ内の座標を指定していれば、その位置。
    pub window_point: Option<(i32, i32)>,
    /// A toplevel of ANOTHER pid under the action point (a drop target, the
    /// window a drag ended on): what it did during the action.
    ///
    /// 操作した位置にある別の PID の最上位ウィンドウ（ドロップ先、
    /// ドラッグを終えたウィンドウなど）が、操作中にどう変化したか。
    pub foreign_window: Option<ForeignWindowEffect>,
}

/// What a toplevel of another pid under the action point did during the
/// action: its title before/after and the windows its pid mapped meanwhile.
/// The focus guard only watches the target pid, so a file dropped onto VLC
/// (auto-played, title changed) would otherwise be invisible.
///
/// 操作した位置にある別の PID の最上位ウィンドウについて、操作前後の
/// タイトルと、その間に同じ PID がマップしたウィンドウを記録する。
/// フォーカス保護は対象の PID だけを監視するので、これがないと VLC に
/// ファイルをドロップして自動再生が始まり、タイトルが変わっても分からない。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ForeignWindowEffect {
    pub window: u64,
    pub pid: u32,
    pub title_before: String,
    pub title_after: String,
    pub new_windows: Vec<(u64, String)>,
}

impl ForeignWindowEffect {
    pub fn changed(&self) -> bool {
        self.title_before != self.title_after || !self.new_windows.is_empty()
    }

    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "window_id": self.window,
            "pid": self.pid,
            "title_before": self.title_before,
            "title_after": self.title_after,
            "new_windows": self.new_windows.iter().map(|(id, title)| serde_json::json!({"window_id": id, "title": title})).collect::<Vec<_>>(),
        })
    }

    /// One sentence for the tool text.
    ///
    /// ツールが表示する文章を 1 文にまとめる。
    pub fn describe(&self) -> String {
        let mut parts = Vec::new();
        if self.title_before != self.title_after {
            parts.push(format!(
                "its title changed from \"{}\" to \"{}\"",
                self.title_before, self.title_after
            ));
        }
        if !self.new_windows.is_empty() {
            parts.push(format!(
                "it opened {}",
                self.new_windows
                    .iter()
                    .map(|(id, title)| format!("window {id} \"{title}\""))
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }
        format!(
            "The point was over window {} of another application (pid {}); {}.",
            self.window,
            self.pid,
            if parts.is_empty() {
                "it did not visibly react (title unchanged, no new window)".to_owned()
            } else {
                parts.join(" and ")
            }
        )
    }
}

impl PointerEffect {
    /// A region that changed more than this has plainly reacted to the click
    /// (a menu, a caret, a selection, a pressed button). Below it the click
    /// may still have landed without a visible reaction.
    ///
    /// この値を超えて領域が変化した場合は、メニュー、キャレット、選択範囲、
    /// 押されたボタンなど、クリックへの反応が明らかに見えている。それを
    /// 下回っても、見た目が変わらないままクリックは届いている可能性がある。
    pub const LANDED_THRESHOLD_PCT: f64 = 0.4;

    pub fn landed(&self) -> bool {
        self.popups_appeared > 0
            || self
                .region_diff_pct
                .is_some_and(|pct| pct >= Self::LANDED_THRESHOLD_PCT)
    }
}

/// Debug overrides for the multi-click cadence (milliseconds), read once.
///
/// デバッグ時に複数回のクリックの間隔を上書きする値（ミリ秒）。一度だけ読み取る。
fn click_cadence() -> (u64, u64) {
    fn env_ms(name: &str, default: u64) -> u64 {
        std::env::var(name)
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(default)
    }
    (
        env_ms("CUA_MPX_PRESS_MS", 12),
        env_ms("CUA_MPX_CLICK_GAP_MS", CLICK_DELAY_MS),
    )
}

/// Best-effort `_NET_WM_NAME` / `WM_NAME` of a window (or of a child, for a
/// WM frame), for naming a covering window in a refusal.
///
/// 拒否理由を示す際に、指定位置を覆っているウィンドウを識別できるよう、
/// 可能なら `_NET_WM_NAME` または `WM_NAME` を取得する。
/// ウィンドウマネージャーのフレームであれば、子ウィンドウの名前を調べる。
fn window_title_for_report(display: *mut x11::xlib::Display, window: x11::xlib::Window) -> String {
    fn name_of(display: *mut x11::xlib::Display, window: x11::xlib::Window) -> Option<String> {
        unsafe {
            let net_name =
                x11::xlib::XInternAtom(display, c"_NET_WM_NAME".as_ptr(), x11::xlib::True);
            for prop in [net_name, x11::xlib::XA_WM_NAME] {
                if prop == 0 {
                    continue;
                }
                let mut type_ret: x11::xlib::Atom = 0;
                let mut format_ret = 0;
                let mut nitems: std::os::raw::c_ulong = 0;
                let mut bytes_after: std::os::raw::c_ulong = 0;
                let mut data: *mut std::os::raw::c_uchar = std::ptr::null_mut();
                let rc = x11::xlib::XGetWindowProperty(
                    display,
                    window,
                    prop,
                    0,
                    256,
                    x11::xlib::False,
                    x11::xlib::AnyPropertyType as x11::xlib::Atom,
                    &mut type_ret,
                    &mut format_ret,
                    &mut nitems,
                    &mut bytes_after,
                    &mut data,
                );
                if rc == x11::xlib::Success as i32 && !data.is_null() {
                    let text = if format_ret == 8 && nitems > 0 {
                        Some(
                            String::from_utf8_lossy(std::slice::from_raw_parts(
                                data,
                                nitems as usize,
                            ))
                            .into_owned(),
                        )
                    } else {
                        None
                    };
                    x11::xlib::XFree(data as *mut _);
                    if let Some(text) = text.filter(|t| !t.trim().is_empty()) {
                        return Some(text);
                    }
                }
            }
        }
        None
    }
    let previous_handler = unsafe { x11::xlib::XSetErrorHandler(Some(ignore_x_error)) };
    let mut title = name_of(display, window);
    if title.is_none() {
        title = window_children(display, window)
            .into_iter()
            .rev()
            .find_map(|kid| name_of(display, kid));
    }
    unsafe {
        x11::xlib::XSync(display, 0);
        x11::xlib::XSetErrorHandler(previous_handler);
    }
    title.unwrap_or_default()
}

/// Direct children of `window` (empty on error). Caller installs the error
/// handler.
///
/// `window` の直下の子を返す。エラーなら空になる。
/// エラーハンドラーの設定は呼び出し元が担当する。
fn window_children(
    display: *mut x11::xlib::Display,
    window: x11::xlib::Window,
) -> Vec<x11::xlib::Window> {
    let mut root_ret: x11::xlib::Window = 0;
    let mut parent: x11::xlib::Window = 0;
    let mut children: *mut x11::xlib::Window = ptr::null_mut();
    let mut count: std::os::raw::c_uint = 0;
    let rc = unsafe {
        x11::xlib::XQueryTree(
            display,
            window,
            &mut root_ret,
            &mut parent,
            &mut children,
            &mut count,
        )
    };
    if rc == 0 || children.is_null() {
        return Vec::new();
    }
    let kids = unsafe { std::slice::from_raw_parts(children, count as usize) }.to_vec();
    unsafe { x11::xlib::XFree(children as *mut _) };
    kids
}

/// The toplevel (root child) the virtual pointer would press on at `(x, y)`
/// when the caller means `window`. `Ok(None)` when the point is over the
/// target itself (its WM frame) or over an override-redirect popup (a menu or
/// combo list the click is meant to reach, or the agent-cursor overlay);
/// `Ok(Some(_))` names the window that covers the point instead.
///
/// 呼び出し元が `window` を対象にしていても、仮想ポインターが `(x, y)` で実際に
/// 押すことになる最上位ウィンドウ（ルート直下の子）を調べる。指定位置が対象自身の
/// フレームか、押下を受ける想定の override-redirect ポップアップ（メニューや
/// コンボボックスの一覧、またはエージェントのカーソルオーバーレイ）なら `Ok(None)`。
/// 別のウィンドウが覆っていれば `Ok(Some(_))` でそのウィンドウを示す。
fn occluding_window(
    display: *mut x11::xlib::Display,
    window: x11::xlib::Window,
    x: i32,
    y: i32,
) -> Result<PointCover> {
    if let Some(bounds) = window_screen_bounds(display, window) {
        if !bounds_contain(bounds, x, y) {
            return Ok(PointCover::Outside(PointOutsideWindow {
                target_window: window,
                screen_x: x,
                screen_y: y,
                window_x: x - bounds.0,
                window_y: y - bounds.1,
                bounds,
            }));
        }
    }
    let under = root_child_under_point(display, x, y);
    let frame = root_child_of(display, window);
    match (under, frame) {
        (Some(under), Some(frame)) if under != frame && !is_override_redirect(display, under) => {
            let previous_handler = unsafe { x11::xlib::XSetErrorHandler(Some(ignore_x_error)) };
            let covering_client = window_children(display, under)
                .into_iter()
                .find(|kid| crate::x11::window_pid(*kid).is_some());
            let covering_pid = crate::x11::window_pid(under)
                .or_else(|| covering_client.and_then(crate::x11::window_pid));
            unsafe {
                x11::xlib::XSync(display, 0);
                x11::xlib::XSetErrorHandler(previous_handler);
            }
            let target_pid = crate::x11::window_pid(window);
            let title = window_title_for_report(display, under);
            // The app's own window (a dialog, a file chooser) sits over the
            // point: the press goes where the caller can see it, on that
            // window, and the effect reports the retarget.
            // アプリ自身の別ウィンドウ（ダイアログやファイル選択画面）が
            // 指定位置を覆っている。押下は呼び出し元から見えるそのウィンドウに
            // 届き、操作結果には対象が切り替わったことが記録される。
            if target_pid.is_some() && covering_pid == target_pid {
                return Ok(PointCover::SameApp(SameAppCover {
                    window: covering_client.unwrap_or(under),
                    title,
                }));
            }
            Ok(PointCover::Occluded(TargetOccluded {
                target_window: window,
                covering_window: under,
                covering_title: title,
                covering_pid,
                x,
                y,
            }))
        }
        (Some(_), Some(_)) | (None, _) => Ok(PointCover::Clear),
        (Some(_), None) => bail!("target window {window} is not mapped on this screen"),
    }
}

/// What sits over the screen point a background pointer action aims at.
///
/// バックグラウンドのポインター操作で指定した画面上の点を覆っているもの。
#[derive(Debug, Clone)]
enum PointCover {
    /// The target (or a popup meant to receive the press).
    ///
    /// 対象ウィンドウ、またはその押下を受け取るポップアップ。
    Clear,
    /// A window of the target's own pid; the press is retargeted to it.
    ///
    /// 対象と同じ PID のウィンドウ。押下先はこのウィンドウに切り替わる。
    SameApp(SameAppCover),
    /// Another application's window; refused.
    ///
    /// 別のアプリケーションのウィンドウなので拒否する。
    Occluded(TargetOccluded),
    /// The point is not inside the target window at all; refused.
    ///
    /// そもそも点が対象ウィンドウの中にないので拒否する。
    Outside(PointOutsideWindow),
}

/// The target application's own window that received a press aimed at a
/// point of another of its windows (its dialog over its main window).
///
/// 対象アプリのあるウィンドウを指していた押下を、同じアプリの別ウィンドウが
/// 受け取った場合の受け取り先。たとえばメインウィンドウの上にあるダイアログ。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SameAppCover {
    /// Client window id (the `list_windows` id, not the WM frame).
    ///
    /// クライアントウィンドウの ID。ウィンドウマネージャーの
    /// フレームの ID ではなく、`list_windows` に出るもの。
    pub window: u64,
    pub title: String,
}

/// True when neither the EWMH active window nor the core focus moved since
/// `saved` was taken.
///
/// `saved` に状態を保存してから、EWMH のアクティブウィンドウと
/// コアのフォーカスがどちらも変化していなければ真。
fn focus_state_unchanged(display: *mut x11::xlib::Display, saved: &SavedFocus) -> bool {
    unsafe { x11::xlib::XSync(display, 0) };
    let mut core_focus: x11::xlib::Window = 0;
    let mut revert_to: std::os::raw::c_int = 0;
    unsafe {
        x11::xlib::XGetInputFocus(display, &mut core_focus, &mut revert_to);
    }
    ewmh_active_window(display) == saved.ewmh_active && core_focus == saved.core_focus
}

fn pointer_effect(
    display: *mut x11::xlib::Display,
    saved: &SavedFocus,
    x: i32,
    y: i32,
) -> PointerEffect {
    PointerEffect {
        focus_unchanged: focus_state_unchanged(display, saved),
        x,
        y,
        ..Default::default()
    }
}

/// Land a discrete click via the MPX real-input pipeline (see
/// [`VirtualPointerClick`]). Refuses with [`TargetOccluded`] when another
/// toplevel covers the point. Returns the post-checks the tool reports.
///
/// MPX の実入力パイプラインで単発クリックを行う（[`VirtualPointerClick`] を参照）。
/// ほかのトップレベルウィンドウがその地点を覆っていれば [`TargetOccluded`] で拒否する。
/// ツールが報告する事後チェックの結果を返す。
/// 【注意: 実装との差異】この関数自体は `Result<()>` を返し事後チェック結果は捨てている。
/// 結果（`PointerEffect`）が欲しい場合は下の `send_virtual_pointer_click_report()` を使う。
pub fn send_virtual_pointer_click(cursor_id: &str, click: &VirtualPointerClick) -> Result<()> {
    send_virtual_pointer_click_report(cursor_id, click).map(|_| ())
}

pub fn send_virtual_pointer_click_report(
    cursor_id: &str,
    click: &VirtualPointerClick,
) -> Result<PointerEffect> {
    let _op = mpx_op_guard(cursor_id);
    mpx_last_use()
        .lock()
        .unwrap()
        .insert(cursor_id.to_owned(), std::time::Instant::now());
    let display = open_display()?;
    supports_parallel_pointer_injection(display)?;
    let mut saved_focus = save_focus_state(display);
    saved_focus.target_pids = vec![click.target_window]
        .into_iter()
        .filter_map(crate::x11::window_pid)
        .collect();

    let result = (|| -> Result<PointerEffect> {
        let window = click.target_window as x11::xlib::Window;
        let retargeted_to = match occluding_window(display, window, click.x, click.y)? {
            PointCover::Clear => None,
            PointCover::SameApp(cover) => Some(cover),
            PointCover::Occluded(occluded) => return Err(occluded.into()),
            PointCover::Outside(outside) => return Err(outside.into()),
        };
        let ids = ensure_master_pointer(cursor_id)?;
        let device = uinput_pointers()
            .lock()
            .unwrap()
            .get(cursor_id)
            .cloned()
            .ok_or_else(|| anyhow!("missing uinput pointer for '{cursor_id}'"))?;
        let count = click.count.max(1);
        // A device left frozen by an earlier synchronous grab (a WM that never
        // replayed) would queue this press forever.
        // 以前の同期グラブで凍結されたままのデバイス（再送しなかった WM が原因）だと、
        // この押下が永遠にキューに溜まってしまうので、先に解凍しておく。
        thaw_device(display, ids.pointer_id);
        warp_master_pointer(display, ids, click.x, click.y)?;
        let (press_ms, gap_ms) = click_cadence();
        let train = (|| -> Result<()> {
            for i in 0..count {
                {
                    let mut device = device.lock().unwrap();
                    emit_button(&mut device, click.button, true)?;
                    // A real press and release are separate evdev frames; give
                    // the toolkit a press it can see before the release lands.
                    // 実際の押下と解放は別々の evdev フレームになる。
                    // 解放が届く前にツールキットが押下を認識できるようにする。
                    sleep(Duration::from_millis(press_ms));
                    emit_button(&mut device, click.button, false)?;
                }
                // Multi-click cadence: keep press→press well under the toolkit
                // double-click threshold (GTK default 250 ms) so count=2 lands
                // as a real double-click, not two singles.
                // 複数回クリックするときは、押下から次の押下までの間隔を、ツールキットの
                // ダブルクリックのしきい値（GTK の既定は 250 ミリ秒）よりも十分短く保つ。count=2 を
                // 独立した 2 回のクリックでなく、1 回のダブルクリックとして認識させるため。
                if count > 1 && i + 1 < count {
                    sleep(Duration::from_millis(gap_ms));
                }
            }
            Ok(())
        })();
        // Never leave the button held: a stuck Button1 on the virtual master
        // sets bit 8 of the core modifier state (Orca's modifier), so every
        // later virtual-keyboard chord would open Orca's preferences.
        // ボタンを押したままにしない: 仮想マスター上で Button1 が押されたままになると、
        // コアの修飾キー状態のビット 8（スクリーンリーダー Orca の修飾キー）が立ち、以後の仮想キーボードの
        // 同時押し（chord）がすべて Orca の設定画面を開いてしまう。そのため、失敗時も必ず解放を試みる。
        release_button_best_effort(&device, click.button);
        train?;
        let mut effect = pointer_effect(display, &saved_focus, click.x, click.y);
        effect.retargeted_to = retargeted_to;
        Ok(effect)
    })();

    restore_focus_state(display, &saved_focus);
    unsafe {
        x11::xlib::XCloseDisplay(display);
    }
    result
}

/// One held drag on the session's virtual master pointer: press at
/// `path[0]`, glide through the waypoints, release at the end. Same delivery
/// rules as [`send_virtual_pointer_click`] (no shield grab, occlusion refusal
/// at the press point, focus saved and restored).
///
/// セッションの仮想マスターポインターで行う、押したままの 1 回のドラッグ。`path[0]` で押し、
/// 経由点をなめらかに通って、終点で離す。配送の規則は [`send_virtual_pointer_click`] と同じ
/// （シールド用グラブなし、押下地点が覆われていれば拒否、フォーカスを保存・復元）。
pub fn send_virtual_pointer_drag(
    cursor_id: &str,
    drag: &VirtualPointerDrag,
) -> Result<PointerEffect> {
    let _op = mpx_op_guard(cursor_id);
    mpx_last_use()
        .lock()
        .unwrap()
        .insert(cursor_id.to_owned(), std::time::Instant::now());
    let display = open_display()?;
    supports_parallel_pointer_injection(display)?;
    let mut saved_focus = save_focus_state(display);
    saved_focus.target_pids = vec![drag.target_window]
        .into_iter()
        .filter_map(crate::x11::window_pid)
        .collect();

    let result = (|| -> Result<PointerEffect> {
        if drag.path.len() < 2 {
            bail!("drag path needs at least 2 points");
        }
        let window = drag.target_window as x11::xlib::Window;
        let start = drag.path[0];
        let end = drag.path[drag.path.len() - 1];
        let retargeted_to = match occluding_window(display, window, start.0, start.1)? {
            PointCover::Clear => None,
            PointCover::SameApp(cover) => Some(cover),
            PointCover::Occluded(occluded) => return Err(occluded.into()),
            PointCover::Outside(outside) => return Err(outside.into()),
        };
        let ids = ensure_master_pointer(cursor_id)?;
        let device = uinput_pointers()
            .lock()
            .unwrap()
            .get(cursor_id)
            .cloned()
            .ok_or_else(|| anyhow!("missing uinput pointer for '{cursor_id}'"))?;
        let (cum, total) = path_cumulative(&drag.path);
        let steps = drag.steps.max(1);
        let step_delay = Duration::from_millis(drag.duration_ms / steps as u64);
        thaw_device(display, ids.pointer_id);
        warp_master_pointer(display, ids, start.0, start.1)?;
        let gesture = (|| -> Result<()> {
            {
                let mut device = device.lock().unwrap();
                emit_button(&mut device, drag.button, true)?;
            }
            // Let the toolkit register the press (and arm its drag threshold)
            // before the first motion.
            // 最初にポインターを動かす前に、ツールキットが押下を認識し、
            // ドラッグ開始を判定するしきい値を有効にできるようにする。
            sleep(Duration::from_millis(40));
            let (mut last_x, mut last_y) = start;
            for step in 1..=steps {
                let t = step as f64 / steps as f64;
                let (ix, iy) = point_on_path(&drag.path, &cum, total, t);
                let (dx, dy) = (ix - last_x, iy - last_y);
                if dx != 0 || dy != 0 {
                    let mut device = device.lock().unwrap();
                    emit_relative_motion(&mut device, dx, dy)?;
                    crate::overlay::send_command_for(
                        cursor_id.to_owned(),
                        cursor_overlay::OverlayCommand::SnapTo {
                            x: ix as f64,
                            y: iy as f64,
                            heading_radians: Some((dy as f64).atan2(dx as f64)),
                        },
                    );
                }
                last_x = ix;
                last_y = iy;
                sleep(step_delay);
            }
            // Relative motion accumulates libinput rounding; pin the release
            // to the exact end point before letting go.
            // 相対移動を重ねると libinput の丸め誤差が累積するので、
            // ボタンを離す前に、解放位置を正確な終点に合わせる。
            warp_master_pointer(display, ids, end.0, end.1)?;
            sleep(Duration::from_millis(20));
            let mut device = device.lock().unwrap();
            emit_button(&mut device, drag.button, false)?;
            Ok(())
        })();
        // Release on every exit path (see `send_virtual_pointer_click`).
        // どの終了経路でもボタンを解放する（`send_virtual_pointer_click` 参照）。
        release_button_best_effort(&device, drag.button);
        gesture?;
        let mut effect = pointer_effect(display, &saved_focus, end.0, end.1);
        effect.retargeted_to = retargeted_to;
        Ok(effect)
    })();

    restore_focus_state(display, &saved_focus);
    unsafe {
        x11::xlib::XCloseDisplay(display);
    }
    result
}

/// A discrete no-focus-steal scroll driven through the MPX master pointer +
/// uinput slave. Unlike a click it needs no shield grab: WMs don't focus on
/// wheel input, and libinput turns the emitted REL_WHEEL/REL_HWHEEL detents into
/// the XI2 smooth-scroll events GTK consumes — where synthetic Button4-7
/// `XSendEvent`s are dropped. `x`,`y` are the screen point to scroll over (the
/// scroll lands on whatever window owns that pixel under our master pointer);
/// `ticks` is a signed detent count (+up / +right per evdev convention).
///
/// MPX マスターポインター + uinput スレーブで行う、フォーカスを奪わない単発スクロール。
/// クリックと違いシールド用グラブは不要（WM はホイール入力でフォーカスを移さない）。libinput は
/// 送出した REL_WHEEL/REL_HWHEEL のノッチ（detent）を GTK が受け取る XI2 スムーズスクロールに変換する。
/// 合成した Button4〜7 の `XSendEvent` は GTK では捨てられる。`x`,`y` はスクロールする画面上の点
/// （マスターポインターの下でその画素を持つウィンドウにスクロールが届く）。
/// `ticks` は符号付きのノッチ数（evdev の慣例どおり、正の値が上 / 右）。
#[derive(Clone, Debug)]
pub struct VirtualPointerScroll {
    pub target_window: u64,
    pub x: i32,
    pub y: i32,
    pub horizontal: bool,
    pub ticks: i32,
}

/// Land a discrete scroll via the MPX real-input pipeline (see
/// [`VirtualPointerScroll`]). Warps the dedicated master pointer over the target
/// point, then emits `|ticks|` wheel detents on the uinput slave. The master is
/// torn down and focus restored on exit, matching the click/drag paths.
///
/// MPX の実入力パイプラインで単発スクロールを行う（[`VirtualPointerScroll`] を参照）。
/// 専用のマスターポインターを対象地点へワープさせ、uinput スレーブで `|ticks|` 回のホイールノッチを送る。
/// 終了時にはクリック/ドラッグと同様、マスターを解体してフォーカスを復元する。
/// 【注意: 実装との差異】実装ではマスターペアは解体せず再利用のため保持している
/// （関数末尾の `let _ = cursor_id;` のコメント参照）。復元するのはフォーカスだけ。
pub fn send_virtual_pointer_scroll(cursor_id: &str, scroll: &VirtualPointerScroll) -> Result<()> {
    let _op = mpx_op_guard(cursor_id);
    let display = open_display()?;
    supports_parallel_pointer_injection(display)?;
    let mut saved_focus = save_focus_state(display);
    saved_focus.target_pids = vec![scroll.target_window]
        .into_iter()
        .filter_map(crate::x11::window_pid)
        .collect();

    let result = (|| -> Result<()> {
        let ids = ensure_master_pointer(cursor_id)?;
        let device = uinput_pointers()
            .lock()
            .unwrap()
            .get(cursor_id)
            .cloned()
            .ok_or_else(|| anyhow!("missing uinput pointer for '{cursor_id}'"))?;

        warp_master_pointer(display, ids, scroll.x, scroll.y)?;
        let detents = scroll.ticks.unsigned_abs() as usize;
        if detents == 0 {
            return Ok(());
        }
        let unit = if scroll.ticks >= 0 { 1 } else { -1 };
        for _ in 0..detents {
            {
                let mut device = device.lock().unwrap();
                emit_scroll(&mut device, scroll.horizontal, unit)?;
            }
            sleep(Duration::from_millis(CLICK_DELAY_MS));
        }
        Ok(())
    })();

    let _ = cursor_id; // master pair retained for reuse (see the drag path).
                       // マスターペアは再利用のため保持する。ドラッグ処理も参照。
    restore_focus_state(display, &saved_focus);
    unsafe {
        x11::xlib::XCloseDisplay(display);
    }
    result
}

/// Pre-drag focus snapshot: the EWMH active window when a conforming WM is
/// running, plus the core input focus as a WM-agnostic fallback.
///
/// ドラッグ前のフォーカスの記録。EWMH に準拠するウィンドウマネージャーが
/// 動いていればアクティブウィンドウを記録し、ウィンドウマネージャーに
/// 依存しない予備の情報としてコアの入力フォーカスも記録する。
struct SavedFocus {
    ewmh_active: Option<x11::xlib::Window>,
    core_focus: x11::xlib::Window,
    core_revert_to: std::os::raw::c_int,
    target_pids: Vec<u32>,
    user_input: Option<user_input::Observer>,
}

fn save_focus_state(display: *mut x11::xlib::Display) -> SavedFocus {
    let user_input = user_input::Observer::start().ok();
    let mut core_focus: x11::xlib::Window = 0;
    let mut core_revert_to: std::os::raw::c_int = 0;
    unsafe {
        x11::xlib::XGetInputFocus(display, &mut core_focus, &mut core_revert_to);
    }
    SavedFocus {
        user_input,
        target_pids: Vec::new(),
        ewmh_active: ewmh_active_window(display),
        core_focus,
        core_revert_to,
    }
}

unsafe extern "C" fn ignore_x_error(
    _display: *mut x11::xlib::Display,
    _event: *mut x11::xlib::XErrorEvent,
) -> std::os::raw::c_int {
    0
}

fn restore_focus_state(display: *mut x11::xlib::Display, saved: &SavedFocus) {
    if saved
        .user_input
        .as_ref()
        .is_none_or(user_input::Observer::interrupted)
    {
        return;
    }
    unsafe { x11::xlib::XSync(display, 0) };
    let belongs_to_target =
        |window| crate::x11::window_pid(window).is_some_and(|pid| saved.target_pids.contains(&pid));
    if let Some(previous) = saved.ewmh_active {
        let current = ewmh_active_window(display);
        if current.is_some_and(|window| window != previous && !belongs_to_target(window)) {
            return;
        }
        if current != Some(previous) {
            ewmh_activate_window(display, previous, current.unwrap_or(0));
        }
    }
    if saved.core_focus <= 1 {
        return;
    }
    unsafe {
        let mut current = 0;
        let mut revert = 0;
        x11::xlib::XGetInputFocus(display, &mut current, &mut revert);
        if current == saved.core_focus || !belongs_to_target(current) {
            return;
        }
        if saved
            .user_input
            .as_ref()
            .is_none_or(user_input::Observer::interrupted)
        {
            return;
        }
        let previous_handler = x11::xlib::XSetErrorHandler(Some(ignore_x_error));
        x11::xlib::XSetInputFocus(
            display,
            saved.core_focus,
            saved.core_revert_to,
            x11::xlib::CurrentTime,
        );
        x11::xlib::XSync(display, 0);
        x11::xlib::XSetErrorHandler(previous_handler);
    }
}

#[derive(Clone, Copy, Debug)]
struct EventTarget {
    window: Window,
    local_x: i16,
    local_y: i16,
    root_x: i16,
    root_y: i16,
}

fn point_in_rect(x: i32, y: i32, geom: &GetGeometryReply) -> bool {
    x >= geom.x as i32
        && y >= geom.y as i32
        && x < geom.x as i32 + geom.width as i32
        && y < geom.y as i32 + geom.height as i32
}

fn deepest_child_at_point(
    conn: &RustConnection,
    window: Window,
    local_x: i32,
    local_y: i32,
) -> Result<(Window, i32, i32)> {
    let tree = conn.query_tree(window)?.reply()?;
    for child in tree.children.iter().rev() {
        let Ok(geom) = conn.get_geometry(*child)?.reply() else {
            continue;
        };
        if !point_in_rect(local_x, local_y, &geom) {
            continue;
        }
        let child_x = local_x - geom.x as i32;
        let child_y = local_y - geom.y as i32;
        return deepest_child_at_point(conn, *child, child_x, child_y);
    }
    Ok((window, local_x, local_y))
}

fn window_path_at_point(
    conn: &RustConnection,
    window: Window,
    local_x: i32,
    local_y: i32,
) -> Result<Vec<(Window, i32, i32, EventMask)>> {
    let attributes = conn.get_window_attributes(window)?.reply()?;
    let mut path = vec![(window, local_x, local_y, attributes.all_event_masks)];
    let tree = conn.query_tree(window)?.reply()?;
    for child in tree.children.iter().rev() {
        let Ok(geom) = conn.get_geometry(*child)?.reply() else {
            continue;
        };
        if !point_in_rect(local_x, local_y, &geom) {
            continue;
        }
        let child_x = local_x - geom.x as i32;
        let child_y = local_y - geom.y as i32;
        path.extend(window_path_at_point(conn, *child, child_x, child_y)?);
        break;
    }
    Ok(path)
}

fn deepest_event_target(
    path: &[(Window, i32, i32, EventMask)],
    required_masks: EventMask,
) -> (Window, i32, i32) {
    path.iter()
        .rev()
        .find(|(_, _, _, selected)| selected.contains(required_masks))
        .or_else(|| path.last())
        .map(|&(window, x, y, _)| (window, x, y))
        .expect("window path always contains its toplevel")
}

fn click_event_target(path: &[(Window, i32, i32, EventMask)]) -> (Window, i32, i32) {
    deepest_event_target(path, EventMask::BUTTON_PRESS)
}

fn build_event_target(
    conn: &RustConnection,
    xid: u64,
    x: i32,
    y: i32,
    window: Window,
    local_x: i32,
    local_y: i32,
) -> Result<EventTarget> {
    let top = xid as Window;
    let root = conn.setup().roots[0].root;
    let root_pos = conn.translate_coordinates(top, root, 0, 0)?.reply()?;
    Ok(EventTarget {
        window,
        local_x: local_x as i16,
        local_y: local_y as i16,
        root_x: (root_pos.dst_x as i32 + x) as i16,
        root_y: (root_pos.dst_y as i32 + y) as i16,
    })
}

fn resolve_event_target(conn: &RustConnection, xid: u64, x: i32, y: i32) -> Result<EventTarget> {
    let top = xid as Window;
    let (window, local_x, local_y) = deepest_child_at_point(conn, top, x, y)?;
    build_event_target(conn, xid, x, y, window, local_x, local_y)
}

fn resolve_click_event_target(
    conn: &RustConnection,
    xid: u64,
    x: i32,
    y: i32,
) -> Result<EventTarget> {
    let top = xid as Window;
    let path = window_path_at_point(conn, top, x, y)?;
    // Button bindings commonly select only ButtonPress (Tk's <Button-1> is one
    // example). Route the complete synthetic click to that same client-owned
    // window: splitting release onto a different geometric leaf does not form a
    // coherent toolkit click sequence.
    // ボタンのバインドは ButtonPress だけを選択していることが多い（Tk の <Button-1> がその例）。
    // 合成クリック全体（押下と解放）を、そのクライアントが所有する同じウィンドウへ送る。解放だけを
    // 幾何的に別の末端ウィンドウへ分けると、ツールキットから見て一貫したクリック操作にならない。
    let target = click_event_target(&path);
    build_event_target(conn, xid, x, y, target.0, target.1, target.2)
}

fn button_state_mask(button: u8) -> KeyButMask {
    match button {
        1 => KeyButMask::BUTTON1,
        2 => KeyButMask::BUTTON2,
        3 => KeyButMask::BUTTON3,
        4 => KeyButMask::BUTTON4,
        5 => KeyButMask::BUTTON5,
        _ => KeyButMask::from(0u16),
    }
}

/// Open an authenticated X11 connection. XWayland X11 applications use the same path.
///
/// 認証済みの X11 接続を開く。XWayland 上の X11 アプリも同じ経路を使う。
fn connect_x11_for_input() -> Result<(RustConnection, usize)> {
    crate::require_x11()?;
    RustConnection::connect(None).map_err(|e| {
        anyhow!(
            "cannot inject input: X11 connection failed (DISPLAY={:?}): {e}",
            std::env::var("DISPLAY").ok()
        )
    })
}

/// Send a synthetic FocusIn event to a window without changing the actual X11 input focus.
/// This can trigger toolkit-level focus handlers (e.g., Qt5's AT-SPI bridge) without
/// moving the window manager's active window. Use with send_focus_out to restore state.
///
/// 実際の X11 入力フォーカスを変えずに、合成した FocusIn イベントをウィンドウへ送る。
/// これにより、WM のアクティブウィンドウを動かさずにツールキット側のフォーカス処理
/// （例: Qt5 の AT-SPI ブリッジ）を起動できる。状態を戻すには send_focus_out と組み合わせて使う。
pub fn send_focus_in(xid: u64) -> Result<()> {
    let (conn, _) = connect_x11_for_input()?;
    let window = xid as u32;

    let focus_in = FocusInEvent {
        response_type: FOCUS_IN_EVENT,
        detail: NotifyDetail::NONLINEAR,
        sequence: 0,
        event: window,
        mode: NotifyMode::NORMAL,
    };

    conn.send_event(false, window, EventMask::FOCUS_CHANGE, focus_in)?;
    conn.flush()?;
    Ok(())
}

/// Send a synthetic FocusOut event to restore focus state after send_focus_in. （send_focus_in の後、合成した FocusOut イベントを送ってフォーカス状態を戻す）
pub fn send_focus_out(xid: u64) -> Result<()> {
    let (conn, screen_num) = connect_x11_for_input()?;
    let window = xid as u32;

    let mut focus = conn.get_input_focus()?.reply()?.focus;
    for _ in 0..32 {
        if focus == xid as u32 {
            return Ok(());
        }
        if focus == 0 || focus == conn.setup().roots[screen_num].root {
            break;
        }
        focus = conn.query_tree(focus)?.reply()?.parent;
    }
    let focus_out = FocusOutEvent {
        response_type: FOCUS_OUT_EVENT,
        detail: NotifyDetail::NONLINEAR,
        sequence: 0,
        event: window,
        mode: NotifyMode::NORMAL,
    };

    conn.send_event(false, window, EventMask::FOCUS_CHANGE, focus_out)?;
    conn.flush()?;
    Ok(())
}

/// Round-trip to the X server before the short-lived connection that sent
/// synthetic events is dropped. A bare flush is not enough: the server may
/// discard the tail of a client's request stream when the connection closes,
/// which drops the last key or button event (observed under Xvfb).
///
/// 合成イベントを送った短命の接続を閉じる前に、X サーバーと 1 往復しておく。
/// フラッシュだけでは不十分: 接続を閉じるとサーバーがクライアントの要求ストリームの末尾を
/// 捨てることがあり、最後のキーやボタンのイベントが失われる（Xvfb で確認済み）。
/// 【補足】`get_input_focus()` は副作用のない問い合わせで、その応答を待つことで、先に送った
/// すべての要求がサーバーで処理済みになったことを保証する（同期点として使っている）。
fn settle_synthetic_events(conn: &RustConnection) {
    if let Ok(cookie) = conn.get_input_focus() {
        let _ = cookie.reply();
    }
}

/// Send a button click (down + up) to a window at window-local coordinates.
///
/// ウィンドウ内の座標を指定し、ボタンの押下と解放の組をクリックとして送る。
pub fn send_click(xid: u64, x: i32, y: i32, count: usize, button: u8) -> Result<()> {
    send_click_with_modifiers(xid, x, y, count, button, &[])
}

/// Send a target-addressed X11 click whose event-state mask carries the named
/// modifiers. Unlike a plain AT-SPI action, this preserves multi-selection
/// semantics without changing the X input focus.
///
/// 指定した修飾キーをイベントの状態マスクに含め、対象ウィンドウ
/// 宛ての X11 クリックを送る。単純な AT-SPI アクションとは
/// 異なり、X の入力フォーカスを移さず複数選択の意味を保てる。
pub fn send_click_with_modifiers(
    xid: u64,
    x: i32,
    y: i32,
    count: usize,
    button: u8,
    modifiers: &[&str],
) -> Result<()> {
    let (conn, _) = connect_x11_for_input()?;
    let root = conn.setup().roots[0].root;
    let modifier_state = modifiers_to_state(modifiers);

    for _ in 0..count {
        let target = resolve_click_event_target(&conn, xid, x, y)?;
        let press = ButtonPressEvent {
            response_type: BUTTON_PRESS_EVENT,
            detail: button,
            sequence: 0,
            time: x11rb::CURRENT_TIME,
            root,
            event: target.window,
            child: x11rb::NONE,
            root_x: target.root_x,
            root_y: target.root_y,
            event_x: target.local_x,
            event_y: target.local_y,
            state: modifier_state,
            same_screen: true,
        };

        let release = ButtonReleaseEvent {
            response_type: BUTTON_RELEASE_EVENT,
            detail: button,
            sequence: 0,
            time: x11rb::CURRENT_TIME,
            root,
            event: target.window,
            child: x11rb::NONE,
            root_x: target.root_x,
            root_y: target.root_y,
            event_x: target.local_x,
            event_y: target.local_y,
            state: KeyButMask::from(
                u16::from(modifier_state) | u16::from(button_state_mask(button)),
            ),
            same_screen: true,
        };

        // The event mask selects recipients independently of the payload type.
        // Select the press client for both payloads so a press-only toolkit
        // binding (such as Tk's <Button-1>) receives one coherent click.
        // イベントマスクは、ペイロードの種類とは独立に受信先を選ぶ。押下だけに
        // バインドしたツールキット（Tk の <Button-1> など）にもまとまったクリックが
        // 一つ届くよう、押下と解放の両方で押下イベントのクライアントを選ぶ。
        conn.send_event(false, target.window, EventMask::BUTTON_PRESS, press)?
            .check()?;
        sleep(Duration::from_millis(CLICK_DELAY_MS));
        conn.send_event(false, target.window, EventMask::BUTTON_PRESS, release)?
            .check()?;

        if count > 1 {
            sleep(Duration::from_millis(80));
        }
    }
    settle_synthetic_events(&conn);
    Ok(())
}

/// Send a press-drag-release gesture via XSendEvent (ButtonPress + MotionNotify steps + ButtonRelease).
///
/// `xid` — target window XID. `from_x/y`, `to_x/y` — window-local coords.
/// `duration_ms` — total budget. `steps` — interpolated MotionNotify events.
/// `button` — X11 button number (1=left, 2=middle, 3=right).
///
/// XSendEvent で、ボタンを押してドラッグし離すジェスチャーを送る。
/// ButtonPress、複数の MotionNotify、ButtonRelease の順に送る。
///
/// `xid` は対象ウィンドウの XID。`from_x/y` と `to_x/y` はウィンドウ内の座標、
/// `duration_ms` は操作全体の所要時間、`steps` は補間した MotionNotify の
/// イベント数、`button` は X11 のボタン番号（1＝左、2＝中央、3＝右）である。
pub fn send_drag(
    xid: u64,
    from: (i32, i32),
    to: (i32, i32),
    duration_ms: u64,
    steps: usize,
    button: u8,
) -> Result<()> {
    let ((from_x, from_y), (to_x, to_y)) = (from, to);
    let (conn, _) = connect_x11_for_input()?;
    let root = conn.setup().roots[0].root;
    let steps = steps.max(1);
    let step_delay_ms = if steps > 1 {
        duration_ms / steps as u64
    } else {
        duration_ms
    };
    let press_target = resolve_event_target(&conn, xid, from_x, from_y)?;

    // ButtonPress at start.
    // 始点で ButtonPress を送る。
    let press = ButtonPressEvent {
        response_type: BUTTON_PRESS_EVENT,
        detail: button,
        sequence: 0,
        time: x11rb::CURRENT_TIME,
        root,
        event: press_target.window,
        child: x11rb::NONE,
        root_x: press_target.root_x,
        root_y: press_target.root_y,
        event_x: press_target.local_x,
        event_y: press_target.local_y,
        state: KeyButMask::from(0u16),
        same_screen: true,
    };
    conn.send_event(false, press_target.window, EventMask::BUTTON_PRESS, press)?;
    conn.flush()?;
    sleep(Duration::from_millis(CLICK_DELAY_MS));

    // Interpolated MotionNotify steps.
    // 補間した各経由点で MotionNotify を送る。
    for i in 1..=steps {
        let t = i as f64 / steps as f64;
        let ix = from_x + ((to_x - from_x) as f64 * t).round() as i32;
        let iy = from_y + ((to_y - from_y) as f64 * t).round() as i32;
        let target = resolve_event_target(&conn, xid, ix, iy)?;
        let motion = MotionNotifyEvent {
            response_type: MOTION_NOTIFY_EVENT,
            detail: Motion::NORMAL,
            sequence: 0,
            time: x11rb::CURRENT_TIME,
            root,
            event: target.window,
            child: x11rb::NONE,
            root_x: target.root_x,
            root_y: target.root_y,
            event_x: target.local_x,
            event_y: target.local_y,
            state: button_state_mask(button),
            same_screen: true,
        };
        conn.send_event(false, target.window, EventMask::POINTER_MOTION, motion)?;
        conn.flush()?;
        if step_delay_ms > 0 {
            sleep(Duration::from_millis(step_delay_ms));
        }
    }

    // ButtonRelease at end.
    // 終点で ButtonRelease を送る。
    let release_target = resolve_event_target(&conn, xid, to_x, to_y)?;
    let release = ButtonReleaseEvent {
        response_type: BUTTON_RELEASE_EVENT,
        detail: button,
        sequence: 0,
        time: x11rb::CURRENT_TIME,
        root,
        event: release_target.window,
        child: x11rb::NONE,
        root_x: release_target.root_x,
        root_y: release_target.root_y,
        event_x: release_target.local_x,
        event_y: release_target.local_y,
        state: button_state_mask(button),
        same_screen: true,
    };
    conn.send_event(
        false,
        release_target.window,
        EventMask::BUTTON_RELEASE,
        release,
    )?;
    conn.flush()?;
    settle_synthetic_events(&conn);
    Ok(())
}

pub fn send_button_down(xid: u64, x: i32, y: i32, button: u8) -> Result<()> {
    let (conn, _) = connect_x11_for_input()?;
    let root = conn.setup().roots[0].root;
    let target = resolve_event_target(&conn, xid, x, y)?;
    let press = ButtonPressEvent {
        response_type: BUTTON_PRESS_EVENT,
        detail: button,
        sequence: 0,
        time: x11rb::CURRENT_TIME,
        root,
        event: target.window,
        child: x11rb::NONE,
        root_x: target.root_x,
        root_y: target.root_y,
        event_x: target.local_x,
        event_y: target.local_y,
        state: KeyButMask::from(0u16),
        same_screen: true,
    };
    conn.send_event(false, target.window, EventMask::BUTTON_PRESS, &press)?
        .check()?;
    settle_synthetic_events(&conn);
    Ok(())
}

pub fn send_motion(xid: u64, x: i32, y: i32, button: Option<u8>) -> Result<()> {
    let (conn, _) = connect_x11_for_input()?;
    let root = conn.setup().roots[0].root;
    let target = resolve_event_target(&conn, xid, x, y)?;
    let motion = MotionNotifyEvent {
        response_type: MOTION_NOTIFY_EVENT,
        detail: Motion::NORMAL,
        sequence: 0,
        time: x11rb::CURRENT_TIME,
        root,
        event: target.window,
        child: x11rb::NONE,
        root_x: target.root_x,
        root_y: target.root_y,
        event_x: target.local_x,
        event_y: target.local_y,
        state: button
            .map(button_state_mask)
            .unwrap_or_else(|| KeyButMask::from(0u16)),
        same_screen: true,
    };
    conn.send_event(false, target.window, EventMask::POINTER_MOTION, motion)?;
    conn.flush()?;
    settle_synthetic_events(&conn);
    Ok(())
}

pub fn send_button_up(xid: u64, x: i32, y: i32, button: u8) -> Result<()> {
    let (conn, _) = connect_x11_for_input()?;
    let root = conn.setup().roots[0].root;
    let target = resolve_event_target(&conn, xid, x, y)?;
    let release = ButtonReleaseEvent {
        response_type: BUTTON_RELEASE_EVENT,
        detail: button,
        sequence: 0,
        time: x11rb::CURRENT_TIME,
        root,
        event: target.window,
        child: x11rb::NONE,
        root_x: target.root_x,
        root_y: target.root_y,
        event_x: target.local_x,
        event_y: target.local_y,
        state: button_state_mask(button),
        same_screen: true,
    };
    conn.send_event(false, target.window, EventMask::BUTTON_RELEASE, &release)?
        .check()?;
    settle_synthetic_events(&conn);
    Ok(())
}

/// Type a string by sending KeyPress/KeyRelease events for each character.
///
/// 各文字につき KeyPress と KeyRelease を送り、文字列を入力する。
pub fn send_type_text(xid: u64, text: &str) -> Result<()> {
    send_type_text_with_delay(xid, text, 0)
}

/// Type a string with an additional `inter_char_ms` delay between each character.
///
/// 各文字の間に追加の `inter_char_ms` の待機を挟んで文字列を入力する。
/// 【注意: 実装との差異】この doc コメントは `send_type_text_with_delay()` の説明だが、
/// 実際には `keysym_for_char()` に付いている。`keysym_for_char()` は文字をキーシンボルに変換する
/// （改行→Return 0xff0d、タブ→Tab 0xff09、Latin-1 はそのまま、それ以外の Unicode は 0x0100_0000 + コードポイント）。
fn keysym_for_char(ch: char) -> u32 {
    match ch {
        '\n' | '\r' => 0xff0d,
        '\t' => 0xff09,
        c if (c as u32) < 0x100 => c as u32,
        c => 0x0100_0000 | c as u32,
    }
}
// 【補足】テキスト入力の「事前チェック付き」共通処理。手順:
//   1. 全文字を先にキーコード（＋Shift 要否）へ解決する。キーマップに無い文字は `remap` で
//      空きキーコードを借りる（同じ文字は 2 回目以降再利用）。ここで 1 つでも失敗したら
//      1 文字も送らずに "typed 0 of N characters" エラーで終わる（中途半端な入力を防ぐ）。
//   2. 解決済みのキーを順に `send` で送る。
//   3. 成否にかかわらず `finish`（相手クライアントがキューを処理し終えるまで待つバリア）を呼ぶ。
//   4. 1 文字でも送った後のエラーは「配送未確認（unconfirmed）」として印を付ける。
//   5. 借りたキーコードのガードを返し、呼び出し側が drop したときに元のキーマップへ戻る。
// `remap` / `send` / `finish` をクロージャで受け取るのは、X サーバーなしでテストするため
// （key_name_alias_tests を参照）。`<G>` はガードの型を呼び出し側に任せるジェネリクス。
fn type_text_with_preflight<G>(
    text: &str,
    keymap: &GetKeyboardMappingReply,
    mut remap: impl FnMut(char, &mut GetKeyboardMappingReply) -> Result<(u8, Option<G>)>,
    mut send: impl FnMut(u8, bool) -> Result<()>,
    finish: impl FnOnce() -> Result<()>,
) -> Result<Vec<G>> {
    let mut mapping = keymap.clone();
    let mut guards = Vec::new();
    let mut resolved = std::collections::HashMap::new();
    let mut keys = Vec::new();
    for ch in text.chars() {
        let key = match resolved.get(&ch).copied() {
            Some(key) => key,
            None => {
                let key = match char_to_keycode_shift(&mapping, keysym_for_char(ch)) {
                    Some(key) => key,
                    None => {
                        let (keycode, guard) = remap(ch, &mut mapping).map_err(|error| {
                            let needed = text
                                .chars()
                                .map(keysym_for_char)
                                .filter(|keysym| !keymap.keysyms.contains(keysym))
                                .collect::<std::collections::HashSet<_>>()
                                .len();
                            anyhow::anyhow!(
                                "typed 0 of {} characters: the text needs {needed} spare keycodes: {error:#}",
                                text.chars().count()
                            )
                        })?;
                        guards.extend(guard);
                        (keycode, false)
                    }
                };
                resolved.insert(ch, key);
                key
            }
        };
        keys.push(key);
    }
    let mut dispatched = false;
    let sent = keys.into_iter().try_for_each(|(keycode, shift)| {
        send(keycode, shift)?;
        dispatched = true;
        Ok(())
    });
    // Even a partial dispatch must keep its mappings while the client drains.
    // イベントの一部しか送れなかった場合でも、クライアントが
    // キューを処理し終える間はキーのマッピングを保持する。
    let finished = finish();
    let result = sent.and(finished);
    if dispatched {
        result.map_err(|error| keymap_barrier::unconfirmed(format!("{error:#}")))?;
    } else {
        result?;
    }
    Ok(guards)
}

pub fn send_type_text_with_delay(xid: u64, text: &str, inter_char_ms: u64) -> Result<()> {
    let _keymap = KEYMAP_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (conn, _) = connect_x11_for_input()?;
    let window = xid as u32;
    let root = conn.setup().roots[0].root;
    let mapping = conn.get_keyboard_mapping(8, 248)?.reply()?;
    let barrier = KeymapBarrier::prepare(
        &conn,
        Some(window),
        &mapping,
        text.chars().map(keysym_for_char),
    )?;
    let _guards = type_text_with_preflight(
        text,
        &mapping,
        |ch, mapping| keycode_for_keysym(&conn, mapping, keysym_for_char(ch), &ch.to_string()),
        |keycode, needs_shift| {
            user_input::checkpoint()?;
            keymap_barrier::dispatch(|| {
                let state = if needs_shift {
                    KeyButMask::SHIFT
                } else {
                    KeyButMask::from(0u16)
                };

                let press = KeyPressEvent {
                    response_type: KEY_PRESS_EVENT,
                    detail: keycode,
                    sequence: 0,
                    time: x11rb::CURRENT_TIME,
                    root,
                    event: window,
                    child: x11rb::NONE,
                    root_x: 0,
                    root_y: 0,
                    event_x: 0,
                    event_y: 0,
                    state,
                    same_screen: true,
                };
                let release = KeyReleaseEvent {
                    response_type: KEY_RELEASE_EVENT,
                    detail: keycode,
                    sequence: 0,
                    time: x11rb::CURRENT_TIME,
                    root,
                    event: window,
                    child: x11rb::NONE,
                    root_x: 0,
                    root_y: 0,
                    event_x: 0,
                    event_y: 0,
                    state,
                    same_screen: true,
                };

                conn.send_event(false, window, EventMask::KEY_PRESS, press)?;
                // Start the hold interval after sending the press, not while it is buffered.
                // 押下イベントがまだバッファー内にある間ではなく、送信した後から押し続ける時間を数える。
                conn.flush()?;
                sleep(Duration::from_millis(KEY_DELAY_MS));
                conn.send_event(false, window, EventMask::KEY_RELEASE, release)?;
                conn.flush()?;
                if inter_char_ms > 0 {
                    sleep(Duration::from_millis(inter_char_ms));
                }
                Ok(())
            })
        },
        || {
            conn.get_input_focus()?.reply()?;
            if let Some(barrier) = &barrier {
                barrier.wait()?;
            }
            Ok(())
        },
    )?;
    Ok(())
}

/// Type `text` into whatever window currently holds X keyboard focus, using the
/// XTest extension. Unlike [`send_type_text`] (synthetic XSendEvent, which GTK/Qt
/// silently drop for key input), XTest injects *real* input events, so they
/// actually reach the focused widget — a spreadsheet cell, a terminal, a canvas —
/// that exposes no AT-SPI EditableText interface to fill. There is no window
/// argument because XTest always delivers to the focused window; the caller
/// focuses the target by clicking it first. `\n`/`\t` map to Return/Tab.
///
/// XTest 拡張を使い、現在 X のキーボードフォーカスを持つウィンドウへ `text` を入力する。
/// [`send_type_text`]（合成 XSendEvent。GTK/Qt はキー入力では黙って捨てる）と違い、XTest は
/// *本物の*入力イベントを注入するので、AT-SPI の EditableText インターフェースを持たない
/// フォーカス中のウィジェット（表計算のセル、端末、キャンバスなど）にも実際に届く。XTest は常に
/// フォーカス中のウィンドウへ配送するのでウィンドウ引数はない。呼び出し側が先に対象をクリックして
/// フォーカスさせる。`\n`/`\t` は Return/Tab キーに対応させる。
/// 【補足】`KEYMAP_LOCK` はキーマップ（キーコード⇔キーシンボル対応）を一時的に書き換える処理同士が
/// 衝突しないよう、プロセス全体で直列化するためのロック。
pub fn send_type_text_xtest(text: &str) -> Result<()> {
    let _keymap = KEYMAP_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    use x11rb::protocol::xtest::ConnectionExt as _;
    let (conn, _) = connect_x11_for_input()?;
    let mapping = conn.get_keyboard_mapping(8, 248)?.reply()?;
    let barrier = KeymapBarrier::prepare(&conn, None, &mapping, text.chars().map(keysym_for_char))?;
    // Shift keycode (modifier index 0) for shifted characters.
    // Shift が必要な文字に使う Shift のキーコード。修飾キーのインデックスは 0。
    let modmap = conn.get_modifier_mapping()?.reply()?;
    let kpm = modmap.keycodes_per_modifier() as usize;
    let shift_kc = modmap
        .keycodes
        .get(..kpm)
        .and_then(|s| s.iter().copied().find(|&k| k != 0))
        .unwrap_or(50);
    let _guards = type_text_with_preflight(
        text,
        &mapping,
        |ch, mapping| keycode_for_keysym(&conn, mapping, keysym_for_char(ch), &ch.to_string()),
        |keycode, needs_shift| {
            user_input::checkpoint()?;
            if let Some(barrier) = &barrier {
                barrier.check_focus()?;
            }
            keymap_barrier::dispatch(|| {
                if needs_shift {
                    conn.xtest_fake_input(KEY_PRESS_EVENT, shift_kc, 0, x11rb::NONE, 0, 0, 0)?;
                }
                conn.xtest_fake_input(KEY_PRESS_EVENT, keycode, 0, x11rb::NONE, 0, 0, 0)?;
                conn.xtest_fake_input(KEY_RELEASE_EVENT, keycode, 0, x11rb::NONE, 0, 0, 0)?;
                if needs_shift {
                    conn.xtest_fake_input(KEY_RELEASE_EVENT, shift_kc, 0, x11rb::NONE, 0, 0, 0)?;
                }
                conn.flush()?;
                sleep(Duration::from_millis(KEY_DELAY_MS));
                Ok(())
            })
        },
        || {
            conn.get_input_focus()?.reply()?;
            if let Some(barrier) = &barrier {
                barrier.wait()?;
            }
            Ok(())
        },
    )?;
    Ok(())
}

/// Press a named key (with optional modifiers) into whatever window holds X
/// keyboard focus, via the XTest extension. This is the REAL-input analogue of
/// [`send_key`]: XTest events are indistinguishable from physical input, so
/// GTK/Qt/Chromium/Firefox accept them — whereas the synthetic `XSendEvent`
/// path in [`send_key`] is silently dropped by those toolkits (they check the
/// `send_event` flag). Used by the `foreground` delivery rung, which activates
/// the target first, so XTest-to-focus lands on the intended widget.
///
/// Modifiers (e.g. `["ctrl"]`, `["ctrl","shift"]`) are pressed before and
/// released after the key. Modifier names resolve to their keysyms
/// (Control_L/Shift_L/Alt_L/Super_L), then to keycodes that are in the server's
/// modifier map, so the modifier mask actually engages. Sparse/headless keymaps
/// that lack a keysym borrow a spare keycode (xdotool-style) via
/// [`keycode_for_keysym`]; the returned guards restore the map on drop.
///
/// 名前付きのキー（修飾キーは任意）を、XTest 拡張で X のキーボードフォーカスを持つウィンドウへ押す。
/// [`send_key`] の実入力版。XTest のイベントは物理入力と区別できないため GTK/Qt/Chromium/Firefox も
/// 受け付けるが、[`send_key`] の合成 `XSendEvent` 経路はこれらのツールキットが黙って捨てる
/// （`send_event` フラグを確認しているため）。`foreground` 配送段階が使い、先に対象をアクティブに
/// するので、フォーカス宛ての XTest が意図したウィジェットに届く。
///
/// 修飾キー（例: `["ctrl"]`、`["ctrl","shift"]`）はキーの前に押し、後に離す。修飾キー名は
/// キーシンボル（Control_L/Shift_L/Alt_L/Super_L）に、さらにサーバーの修飾キーマップに含まれる
/// キーコードに解決するので、修飾マスクが実際に効く。疎な（ヘッドレスなどの）キーマップに
/// キーシンボルがなければ、[`keycode_for_keysym`] で空きキーコードを借りる（xdotool 方式）。
/// 返されるガードが drop 時にキーマップを元に戻す。
/// 【補足】Rust の「ガード」は Java の try-with-resources に近い。スコープを抜けて値が破棄
/// （drop）されるときに後始末が自動で走る。
pub fn send_key_xtest(key: &str, modifiers: &[&str]) -> Result<()> {
    let _keymap = KEYMAP_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    user_input::checkpoint()?;
    use x11rb::protocol::xtest::ConnectionExt as _;
    let (conn, _) = connect_x11_for_input()?;
    let mut mapping = conn.get_keyboard_mapping(8, 248)?.reply()?;

    let requested = std::iter::once(key)
        .chain(modifiers.iter().copied())
        .map(key_name_to_keysym)
        .collect::<Result<Vec<_>>>()?;
    let barrier = KeymapBarrier::prepare(&conn, None, &mapping, requested)?;

    // Resolve modifier keycodes first. Keep any spare-keycode remap guards alive
    // until after the events are delivered (drop at end of fn).
    // 先に修飾キーのキーコードを解決する。空きキーコードの再マッピングで
    // 使ったガードは、イベントの配送後、関数の終了時まで保持する。
    let mut guards = Vec::new();
    let mut mod_keycodes = Vec::new();
    for m in modifiers {
        let ks = key_name_to_keysym(m)?;
        let (kc, guard) = keycode_for_keysym(&conn, &mut mapping, ks, m)?;
        if let Some(g) = guard {
            guards.push(g);
        }
        mod_keycodes.push(kc);
    }

    // Resolve the main key, SHIFT-AWARE. A keysym at the shifted level (slot 1)
    // — e.g. '*', '+', '(' on a US layout, including the spelled-out names
    // asterisk/plus/parenleft — must be typed with Shift held; a bare keycode
    // press emits the slot-0 glyph instead (e.g. '*' -> '8', '+' -> '='). Prefer
    // the slot-0/slot-1 lookup (`char_to_keycode_shift`); fall back to the
    // spare-keycode remap (which binds the keysym across all levels, so no shift)
    // only when the keysym is absent from the map.
    // 主キーの解決では Shift の有無を考慮する。US 配列の「*」「+」「(」や、
    // それらを名前で指定する asterisk、plus、parenleft など、Shift 側（スロット1）に
    // ある keysym は Shift を押しながら入力する必要がある。キーコードだけを押すと、
    // たとえば「*」ではなく「8」、「+」ではなく「=」と、スロット0の文字が出る。スロット0と1を
    // 調べる `char_to_keycode_shift` を優先し、マップにその keysym がない場合だけ空きキーコードを
    // 再割り当てする。再割り当てでは全レベルに同じ keysym を対応させるので Shift は不要。
    let keysym = key_name_to_keysym(key)?;
    let (keycode, needs_shift) = match char_to_keycode_shift(&mapping, keysym) {
        Some(found) => found,
        None => {
            let (kc, guard) = keycode_for_keysym(&conn, &mut mapping, keysym, key)?;
            if let Some(g) = guard {
                guards.push(g);
            }
            (kc, false)
        }
    };

    // Hold Shift around the key when it lives at the shifted level and the caller
    // didn't already pass Shift as a modifier. Resolve the Shift keycode from the
    // server's modifier map so the mask actually engages.
    // 対象のキーが Shift 側にあり、呼び出し元が修飾キーに Shift を指定し
    // ていなければ、キーの前後で Shift を押して離す。実際にマスクが有効に
    // なるよう、サーバーの修飾キーマップから Shift のキーコードを解決する。
    let shift_requested = modifiers.iter().any(|m| m.eq_ignore_ascii_case("shift"));
    let auto_shift_kc = if needs_shift && !shift_requested {
        let modmap = conn.get_modifier_mapping()?.reply()?;
        let kpm = modmap.keycodes_per_modifier() as usize;
        modmap
            .keycodes
            .get(..kpm)
            .and_then(|s| s.iter().copied().find(|&k| k != 0))
    } else {
        None
    };

    // Press modifiers (+ auto-Shift), tap the key, release in reverse order.
    // 修飾キー（必要に応じて自動追加した Shift を含む）を押し、
    // 対象のキーを押して離した後、修飾キーを逆順で離す。
    if let Some(barrier) = &barrier {
        barrier.check_focus()?;
    }
    keymap_barrier::dispatch(|| {
        for &kc in &mod_keycodes {
            conn.xtest_fake_input(KEY_PRESS_EVENT, kc, 0, x11rb::NONE, 0, 0, 0)?;
        }
        if let Some(sk) = auto_shift_kc {
            conn.xtest_fake_input(KEY_PRESS_EVENT, sk, 0, x11rb::NONE, 0, 0, 0)?;
        }
        conn.xtest_fake_input(KEY_PRESS_EVENT, keycode, 0, x11rb::NONE, 0, 0, 0)?
            .check()?;
        conn.flush()?;
        sleep(Duration::from_millis(KEY_DELAY_MS));
        conn.xtest_fake_input(KEY_RELEASE_EVENT, keycode, 0, x11rb::NONE, 0, 0, 0)?;
        if let Some(sk) = auto_shift_kc {
            conn.xtest_fake_input(KEY_RELEASE_EVENT, sk, 0, x11rb::NONE, 0, 0, 0)?;
        }
        for &kc in mod_keycodes.iter().rev() {
            conn.xtest_fake_input(KEY_RELEASE_EVENT, kc, 0, x11rb::NONE, 0, 0, 0)?;
        }
        conn.flush()?;

        // Round-trip so the server actually PROCESSES (delivers) the injected XTEST
        // key events before this function returns and drops its short-lived
        // connection. `flush()` only writes the requests to the socket; without a
        // following reply-bearing request the connection can close before the server
        // routes the KeyPress/KeyRelease to the focused window, and the events are
        // dropped. Observed under Xtigervnc: identical raw `xtest_fake_input` calls
        // deliver when the connection stays alive but vanish from this short-lived
        // one — pointer events (send_click_xtest_desktop) survive, keyboard events do
        // not. Unconditional (previously only ran for spare-keycode remaps).
        // サーバーと 1 往復し、この関数が戻って短命の接続を閉じる前に、注入した XTEST のキーイベントを
        // サーバーに実際に処理（配送）させる。`flush()` は要求をソケットに書き込むだけで、応答を伴う要求が
        // 後に続かないと、サーバーが KeyPress/KeyRelease をフォーカス中のウィンドウに回す前に接続が閉じ、
        // イベントが失われることがある。Xtigervnc で確認: 同じ `xtest_fake_input` 呼び出しでも、接続が
        // 生きていれば届くが、この短命の接続では消える。ポインターイベント（send_click_xtest_desktop）は
        // 残るが、キーボードイベントは残らない。無条件に実行する（以前は空きキーコードの再割り当て時のみだった）。
        conn.get_input_focus()?.reply()?;
        if let Some(barrier) = &barrier {
            barrier.wait()?;
        }
        Ok(())
    })?;
    drop(guards);
    Ok(())
}

/// Screen-absolute click via the XTest extension — the desktop-target
/// foreground click. It warps the real pointer to `(x, y)` and injects a true
/// button press/release there, so the event lands on whatever window owns that
/// screen pixel (the Linux peer of the Windows `WindowFromPoint` + macOS
/// global-HID `CGEvent` desktop click).
///
/// XTest delivering to the focused / under-pointer window is precisely why the
/// *background* paths above use `XSendEvent` instead (see the module header) —
/// but it is exactly what desktop scope wants: the agent has located the target
/// by vision on the whole screen and issues a real screen-absolute pointer
/// click. `button` is an X button number (1=left, 2=middle, 3=right).
///
/// XTest 拡張による画面絶対座標でのクリック。デスクトップを対象にしたフォアグラウンドクリック。
/// 実ポインターを `(x, y)` へワープし、そこで本物のボタン押下・解放を注入するので、イベントは
/// その画面画素を持つウィンドウに届く（Windows の `WindowFromPoint` や macOS のグローバル HID
/// `CGEvent` によるデスクトップクリックに相当する Linux 版）。
///
/// XTest がフォーカス中/ポインター下のウィンドウに配送することこそ、上の*バックグラウンド*経路が
/// 代わりに `XSendEvent` を使う理由（モジュール冒頭を参照）。しかしデスクトップ対象ではまさにそれが
/// 望ましい。エージェントは画面全体を画像で見て対象の位置を特定し、本物の画面絶対座標の
/// ポインタークリックを行うからだ。`button` は X のボタン番号（1=左、2=中、3=右）。
pub fn send_click_xtest_desktop(x: i32, y: i32, button: u8, count: usize) -> Result<()> {
    send_click_xtest_desktop_with_modifiers(x, y, button, count, &[])
}

/// Real XTest click with physical modifier down/up transitions around the
/// pointer gesture. Used only after the caller selected foreground delivery.
///
/// ポインター操作の前後で、修飾キーの物理的な押下/解放を伴う本物の XTest クリック。
/// 呼び出し側がフォアグラウンド配送を選んだ後にだけ使う。
pub fn send_click_xtest_desktop_with_modifiers(
    x: i32,
    y: i32,
    button: u8,
    count: usize,
    modifiers: &[&str],
) -> Result<()> {
    let _keymap = KEYMAP_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    user_input::checkpoint()?;
    use x11rb::protocol::xtest::ConnectionExt as _;
    let (conn, screen_num) = connect_x11_for_input()?;
    let root = conn.setup().roots[screen_num].root;
    let mut mapping = conn.get_keyboard_mapping(8, 248)?.reply()?;
    let mut guards = Vec::new();
    let mut modifier_keycodes = Vec::new();
    for modifier in modifiers {
        let keysym = key_name_to_keysym(modifier)?;
        if !mapping.keysyms.contains(&keysym) {
            bail!("not_settable: pointer modifiers must exist in the X11 keyboard map; no input was sent");
        }
        let (keycode, guard) = keycode_for_keysym(&conn, &mut mapping, keysym, modifier)?;
        if let Some(guard) = guard {
            guards.push(guard);
        }
        modifier_keycodes.push(keycode);
    }
    let mut pressed = Vec::new();
    let mut button_pressed = false;
    let gesture_result = (|| -> Result<()> {
        for &keycode in &modifier_keycodes {
            conn.xtest_fake_input(KEY_PRESS_EVENT, keycode, 0, x11rb::NONE, 0, 0, 0)?;
            pressed.push(keycode);
        }
        // Absolute pointer warp (MotionNotify, detail=0 => absolute) so the
        // button events that follow are delivered at (x, y).
        // 絶対座標でのポインターワープ（MotionNotify、detail=0 なら絶対座標）。
        // 続くボタンイベントが (x, y) で配送されるようにする。
        conn.xtest_fake_input(MOTION_NOTIFY_EVENT, 0, 0, root, x as i16, y as i16, 0)?;
        let count = count.max(1);
        for click_index in 0..count {
            user_input::checkpoint()?;
            conn.xtest_fake_input(BUTTON_PRESS_EVENT, button, 0, root, x as i16, y as i16, 0)?
                .check()?;
            button_pressed = true;
            conn.flush()?;
            sleep(Duration::from_millis(CLICK_DELAY_MS));
            conn.xtest_fake_input(BUTTON_RELEASE_EVENT, button, 0, root, x as i16, y as i16, 0)?
                .check()?;
            button_pressed = false;
            if click_index + 1 < count {
                // Chromium needs the first pair to reach the server before the
                // second pair. A zero-gap batch produces two click events but
                // no DOM dblclick event under Xvfb/Openbox.
                // Chromium では1組目の押下と解放がサーバーに届いた後で2組目を
                // 送る必要がある。Xvfb/Openbox では間隔なしにまとめて送ると
                // クリックは2回発生するが、DOM の dblclick イベントは発生しない。
                conn.flush()?;
                sleep(Duration::from_millis(DOUBLE_CLICK_DELAY_MS));
            }
        }
        Ok(())
    })();

    // Always attempt to release every modifier that was successfully queued,
    // including when a later pointer request fails. A failed gesture must not
    // leave the desktop with a logically stuck Ctrl/Shift/Alt/Super key.
    // 後続のポインター要求が失敗しても、それまでにキューへ入れた修飾キーは
    // すべて解放を試みる。ジェスチャーが失敗したために Ctrl、Shift、
    // Alt、Super のどれかが論理的に押されたままになってはならない。
    let mut release_result: Result<()> = Ok(());
    if button_pressed {
        let _ = conn.xtest_fake_input(BUTTON_RELEASE_EVENT, button, 0, root, 0, 0, 0);
    }
    for &keycode in pressed.iter().rev() {
        if let Err(error) =
            conn.xtest_fake_input(KEY_RELEASE_EVENT, keycode, 0, x11rb::NONE, 0, 0, 0)
        {
            if release_result.is_ok() {
                release_result = Err(error.into());
            }
        }
    }
    conn.flush()?;
    // Round-trip so the server processes the warp+button events before this
    // short-lived connection drops. Pointer events happened to survive the close
    // under Xtigervnc where keyboard events did not (see send_key_xtest), but make
    // it explicit so the desktop click is reliable across X servers too.
    // サーバーと 1 往復し、短命の接続が閉じる前にワープとボタンのイベントを処理させる。
    // Xtigervnc ではキーボードイベントと違いポインターイベントはたまたま接続を閉じても残ったが
    // （send_key_xtest を参照）、どの X サーバーでもデスクトップクリックが確実になるよう明示的に行う。
    let _ = conn.get_input_focus()?.reply();
    drop(guards);
    gesture_result?;
    release_result?;
    Ok(())
}

/// Move the real X11 pointer to a screen-absolute desktop coordinate.
///
/// 実際の X11 ポインターをデスクトップの画面絶対座標へ移動する。
pub fn send_move_xtest_desktop(x: i32, y: i32) -> Result<()> {
    user_input::checkpoint()?;
    use x11rb::protocol::xtest::ConnectionExt as _;
    let (conn, screen_num) = connect_x11_for_input()?;
    let root = conn.setup().roots[screen_num].root;
    conn.xtest_fake_input(MOTION_NOTIFY_EVENT, 0, 0, root, x as i16, y as i16, 0)?;
    conn.flush()?;
    let _ = conn.get_input_focus()?.reply();
    Ok(())
}

/// Scroll the window under a screen-absolute point via real XTest wheel-button
/// events. X11 buttons 4/5 are vertical up/down and 6/7 horizontal left/right.
///
/// XTest のホイール用ボタンイベントを使って、画面絶対座標の指定点の下に
/// あるウィンドウをスクロールする。X11 のボタン4と5は上下、6と7は左右に対応する。
pub fn send_scroll_xtest_desktop(x: i32, y: i32, direction: &str, amount: usize) -> Result<()> {
    user_input::checkpoint()?;
    use x11rb::protocol::xtest::ConnectionExt as _;
    let button = match direction {
        "up" => 4,
        "down" => 5,
        "left" => 6,
        "right" => 7,
        other => anyhow::bail!("unknown desktop scroll direction: {other}"),
    };
    let (conn, screen_num) = connect_x11_for_input()?;
    let root = conn.setup().roots[screen_num].root;
    conn.xtest_fake_input(MOTION_NOTIFY_EVENT, 0, 0, root, x as i16, y as i16, 0)?;
    for _ in 0..amount.max(1) {
        user_input::checkpoint()?;
        conn.xtest_fake_input(BUTTON_PRESS_EVENT, button, 0, root, x as i16, y as i16, 0)?;
        conn.xtest_fake_input(BUTTON_RELEASE_EVENT, button, 0, root, x as i16, y as i16, 0)?;
    }
    conn.flush()?;
    let _ = conn.get_input_focus()?.reply();
    Ok(())
}

/// Screen-absolute drag via XTest. The caller activates the target first; XTest
/// then supplies one real press, interpolated pointer motion, and one release.
/// This is the foreground counterpart to the window-addressed XSendEvent drag.
///
/// XTest による画面絶対座標でのドラッグ。呼び出し側が先に対象をアクティブにし、XTest が
/// 本物の押下 1 回、補間したポインター移動、解放 1 回を送る。ウィンドウ宛ての XSendEvent による
/// ドラッグのフォアグラウンド版。
pub fn send_drag_xtest_desktop(
    from_x: i32,
    from_y: i32,
    to_x: i32,
    to_y: i32,
    button: u8,
    duration_ms: u64,
    steps: usize,
) -> Result<()> {
    user_input::checkpoint()?;
    use x11rb::protocol::xtest::ConnectionExt as _;
    let (conn, screen_num) = connect_x11_for_input()?;
    let root = conn.setup().roots[screen_num].root;
    let steps = steps.max(1);
    let delay = duration_ms / steps as u64;

    conn.xtest_fake_input(
        MOTION_NOTIFY_EVENT,
        0,
        0,
        root,
        from_x as i16,
        from_y as i16,
        0,
    )?;
    conn.xtest_fake_input(
        BUTTON_PRESS_EVENT,
        button,
        0,
        root,
        from_x as i16,
        from_y as i16,
        0,
    )?;
    conn.flush()?;
    let mut interrupted = None;
    for step in 1..=steps {
        if let Err(error) = user_input::checkpoint() {
            interrupted = Some(error);
            break;
        }
        let t = step as f64 / steps as f64;
        let x = from_x as f64 + (to_x - from_x) as f64 * t;
        let y = from_y as f64 + (to_y - from_y) as f64 * t;
        conn.xtest_fake_input(
            MOTION_NOTIFY_EVENT,
            0,
            0,
            root,
            x.round() as i16,
            y.round() as i16,
            0,
        )?;
        conn.flush()?;
        if delay > 0 {
            sleep(Duration::from_millis(delay));
        }
    }
    conn.xtest_fake_input(BUTTON_RELEASE_EVENT, button, 0, root, 0, 0, 0)?;
    conn.flush()?;
    let _ = conn.get_input_focus()?.reply();
    if let Some(error) = interrupted {
        return Err(error);
    }
    Ok(())
}
pub fn send_drag_xtest_desktop_with_modifiers(
    from_x: i32,
    from_y: i32,
    to_x: i32,
    to_y: i32,
    button: u8,
    duration_ms: u64,
    steps: usize,
    modifiers: &[&str],
) -> Result<()> {
    let _keymap = KEYMAP_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    use x11rb::protocol::xtest::ConnectionExt as _;
    let (conn, _) = connect_x11_for_input()?;
    let mut mapping = conn.get_keyboard_mapping(8, 248)?.reply()?;
    let mut guards = Vec::new();
    let mut codes = Vec::new();
    for modifier in modifiers {
        let keysym = key_name_to_keysym(modifier)?;
        if !mapping.keysyms.contains(&keysym) {
            bail!("not_settable: pointer modifiers must exist in the X11 keyboard map; no input was sent");
        }
        let (code, guard) = keycode_for_keysym(&conn, &mut mapping, keysym, modifier)?;
        guards.extend(guard);
        codes.push(code);
    }
    let mut pressed = Vec::new();
    let result = (|| {
        user_input::checkpoint()?;
        for &code in &codes {
            conn.xtest_fake_input(KEY_PRESS_EVENT, code, 0, x11rb::NONE, 0, 0, 0)?;
            pressed.push(code);
        }
        conn.flush()?;
        send_drag_xtest_desktop(from_x, from_y, to_x, to_y, button, duration_ms, steps)
    })();
    for code in pressed.into_iter().rev() {
        let _ = conn.xtest_fake_input(KEY_RELEASE_EVENT, code, 0, x11rb::NONE, 0, 0, 0);
    }
    let _ = conn.flush();
    let _ = conn.get_input_focus()?.reply();
    result
}

/// Send a named key press to a window.
///
/// 指定した名前のキーの押下をウィンドウに送る。
pub fn send_key(xid: u64, key: &str, modifiers: &[&str]) -> Result<()> {
    send_key_to_target(xid, None, key, modifiers)
}

/// Send a named key to the deepest child at window-local coordinates without
/// activating the window. Coordinate keyboard actions use this so embedded
/// Chromium renderers receive the event on their input surface rather than on
/// the native top-level wrapper.
///
/// ウィンドウをアクティブにせず、ウィンドウ内座標にある最も深い子ウィンドウへ名前付きのキーを送る。
/// 座標付きのキーボード操作はこれを使う。埋め込まれた Chromium のレンダラーが、ネイティブの
/// トップレベルのラッパーではなく、自分の入力面でイベントを受け取れるようにするため。
pub fn send_key_at(xid: u64, x: i32, y: i32, key: &str, modifiers: &[&str]) -> Result<()> {
    send_key_to_target(xid, Some((x, y)), key, modifiers)
}

fn send_key_to_target(
    xid: u64,
    point: Option<(i32, i32)>,
    key: &str,
    modifiers: &[&str],
) -> Result<()> {
    let _keymap = KEYMAP_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (conn, _) = connect_x11_for_input()?;
    let target = point
        .map(|(x, y)| resolve_event_target(&conn, xid, x, y))
        .transpose()?;
    let window = target.map(|target| target.window).unwrap_or(xid as u32);
    let root = conn.setup().roots[0].root;

    // Resolve the named key to a keysym, then to a keycode. On sparse/headless
    // keymaps (e.g. a minimal Xwayland :0) the keysym may have no keycode at all
    // — historically this failed with "Keysym 0x.. not in keyboard map".
    // `keycode_for_keysym` instead borrows a spare keycode and hands back a guard
    // that restores the original mapping once the event has been delivered.
    // 名前付きのキーをキーシンボル（keysym）に、さらにキーコード（keycode）に解決する。疎な、または
    // ヘッドレスのキーマップ（例: 最小構成の Xwayland :0）では、キーシンボルに対応するキーコードが
    // まったくないことがある。以前はここで "Keysym 0x.. not in keyboard map" エラーになっていた。
    // 代わりに `keycode_for_keysym` が空きキーコードを借り、イベント配送後に元の対応へ戻すガードを返す。
    let keysym = key_name_to_keysym(key)?;
    let mut mapping = conn.get_keyboard_mapping(8, 248)?.reply()?;
    let requested = std::iter::once(key)
        .chain(modifiers.iter().copied())
        .map(key_name_to_keysym)
        .collect::<Result<Vec<_>>>()?;
    let barrier = KeymapBarrier::prepare(&conn, Some(window), &mapping, requested)?;
    let (keycode, remap_guard) = keycode_for_keysym(&conn, &mut mapping, keysym, key)?;

    // XSendEvent's state mask describes modifiers for one key event, but does
    // not update Chromium's internal modifier state by itself. Emit the
    // modifier transitions as part of the background chord so web handlers see
    // the same ordered sequence as physical input without activating the
    // target window.
    // XSendEvent の state マスクは 1 つのキーイベントの修飾キーを表すだけで、それだけでは Chromium の
    // 内部の修飾キー状態は更新されない。そこで修飾キーの押下/解放もバックグラウンドの同時押しの一部として
    // 送り、Web のハンドラーが物理入力と同じ順序のイベント列を、対象ウィンドウをアクティブにせずに見られるようにする。
    let mut remap_guards = Vec::new();
    let mut modifier_keycodes = Vec::new();
    for modifier in modifiers {
        let modifier_keysym = key_name_to_keysym(modifier)?;
        let (modifier_keycode, guard) =
            keycode_for_keysym(&conn, &mut mapping, modifier_keysym, modifier)?;
        if let Some(guard) = guard {
            remap_guards.push(guard);
        }
        modifier_keycodes.push((modifier_keycode, modifiers_to_state(&[*modifier])));
    }

    let send_key_event = |response_type, detail, state, event_mask| {
        let event = KeyPressEvent {
            response_type,
            detail,
            sequence: 0,
            time: x11rb::CURRENT_TIME,
            root,
            event: window,
            child: x11rb::NONE,
            root_x: target.map(|target| target.root_x).unwrap_or(0),
            root_y: target.map(|target| target.root_y).unwrap_or(0),
            event_x: target.map(|target| target.local_x).unwrap_or(0),
            event_y: target.map(|target| target.local_y).unwrap_or(0),
            state,
            same_screen: true,
        };
        conn.send_event(false, window, event_mask, &event)
    };

    keymap_barrier::dispatch(|| {
        let mut state_bits = 0u16;
        for &(modifier_keycode, modifier_mask) in &modifier_keycodes {
            send_key_event(
                KEY_PRESS_EVENT,
                modifier_keycode,
                KeyButMask::from(state_bits),
                EventMask::KEY_PRESS,
            )?;
            state_bits |= u16::from(modifier_mask);
        }
        let state = KeyButMask::from(state_bits);
        send_key_event(KEY_PRESS_EVENT, keycode, state, EventMask::KEY_PRESS)?.check()?;
        conn.flush()?;
        sleep(Duration::from_millis(KEY_DELAY_MS));
        send_key_event(KEY_RELEASE_EVENT, keycode, state, EventMask::KEY_RELEASE)?;
        for &(modifier_keycode, modifier_mask) in modifier_keycodes.iter().rev() {
            send_key_event(
                KEY_RELEASE_EVENT,
                modifier_keycode,
                KeyButMask::from(state_bits),
                EventMask::KEY_RELEASE,
            )?;
            state_bits &= !u16::from(modifier_mask);
        }
        conn.flush()?;

        conn.get_input_focus()?.reply()?;
        if let Some(barrier) = &barrier {
            barrier.wait()?;
        }
        Ok(())
    })?;
    drop(remap_guard);
    Ok(())
}

/// Find the keycode that emits `keysym`, plus whether Shift must be held (the
/// keysym sits in the shifted column of the keyboard map). Prefers the
/// unshifted column when a keysym appears in both. Keysym for ASCII / Latin-1
/// is just the codepoint.
///
/// `keysym` を出力するキーコードと、Shift を押す必要があるか（キーボードマップ
/// の Shift 列にあるか）を求める。両方の列に同じ keysym があるなら Shift なし
/// を優先する。ASCII と Latin-1 の keysym はコードポイントそのものである。
fn char_to_keycode_shift(mapping: &GetKeyboardMappingReply, keysym: u32) -> Option<(u8, bool)> {
    let per = mapping.keysyms_per_keycode as usize;
    if per == 0 {
        return None;
    }
    for (i, syms) in mapping.keysyms.chunks(per).enumerate() {
        if syms.first() == Some(&keysym) {
            return Some(((8 + i) as u8, false));
        }
        if per > 1 && syms.get(1) == Some(&keysym) {
            return Some(((8 + i) as u8, true));
        }
    }
    None
}

/// Map a human key name (e.g. "Return", "F5", "a") to its X11 keysym. Pure name
/// resolution — no server interaction — split out from keycode lookup so the
/// keysym can be remapped onto a spare keycode when the keymap lacks it.
/// Resolve a key name in the shared X keysym vocabulary, or error on an
/// unknown name. Exposed crate-wide so input-adjacent paths (e.g. the
/// press_key terminal short-circuit gate) can test key identity against
/// this canonical mapping instead of a local string comparison.
///
/// 「Return」「F5」「a」など人が指定するキー名を X11 の keysym に変換する。サーバーと
/// はやり取りしない純粋な名前解決で、キーコードの検索から分けているため、キーマップに
/// ない keysym を空きキーコードへ割り当てられる。共通の X keysym の語彙から解決し、
/// 不明な名前はエラーにする。クレート全体に公開し、press_key のターミナル向け早期分岐などの
/// 入力関連処理が、独自の文字列比較に頼らずこの共通のマッピングでキーを識別できるようにする。
pub(crate) fn key_name_to_keysym(key: &str) -> Result<u32> {
    // Common X11 keysym names.
    // 一般的な X11 の keysym 名。
    let keysym: u32 = match key.to_lowercase().as_str() {
        "return" | "enter" => 0xFF0D,
        "tab" => 0xFF09,
        "escape" | "esc" => 0xFF1B,
        "space" | " " => 0x0020,
        "backspace" => 0xFF08,
        "delete" | "del" => 0xFFFF,
        "insert" | "ins" => 0xFF63,
        "home" => 0xFF50,
        "end" => 0xFF57,
        "pageup" | "pgup" | "page_up" => 0xFF55,
        "pagedown" | "pgdn" | "page_down" => 0xFF56,
        "up" => 0xFF52,
        "down" => 0xFF54,
        "left" => 0xFF51,
        "right" => 0xFF53,
        "f1" => 0xFFBE,
        "f2" => 0xFFBF,
        "f3" => 0xFFC0,
        "f4" => 0xFFC1,
        "f5" => 0xFFC2,
        "f6" => 0xFFC3,
        "f7" => 0xFFC4,
        "f8" => 0xFFC5,
        "f9" => 0xFFC6,
        "f10" => 0xFFC7,
        "f11" => 0xFFC8,
        "f12" => 0xFFC9,
        "shift" => 0xFFE1,
        "ctrl" | "control" => 0xFFE3,
        "alt" => 0xFFE9,
        "super" | "meta" | "win" | "cmd" => 0xFFEB,
        "capslock" => 0xFFE5,
        "numlock" => 0xFF7F,
        // Common X keysym names for punctuation. The single-char branch below
        // already resolves the literal glyph ("+", "=", "*", "/"), but callers
        // that speak the X keysym-name vocabulary may pass the spelled-out name.
        // For the ASCII range the keysym value equals the codepoint.
        // 記号の一般的な X keysym 名。後続の1文字を処理する分岐で「+」「=」「*」「/」などの
        // 文字自体はすでに解決できるが、X keysym の名前を使う呼び出し側はつづりで
        // 指定する場合もある。ASCII の範囲では keysym の値とコードポイントが一致する。
        "plus" => 0x2B,
        "minus" | "dash" => 0x2D,
        "equal" | "equals" => 0x3D,
        "asterisk" | "star" => 0x2A,
        "slash" => 0x2F,
        "backslash" => 0x5C,
        "period" | "dot" => 0x2E,
        "comma" => 0x2C,
        "semicolon" => 0x3B,
        "colon" => 0x3A,
        "underscore" => 0x5F,
        "parenleft" => 0x28,
        "parenright" => 0x29,
        s if s.len() == 1 => s.chars().next().unwrap() as u32,
        _ => anyhow::bail!("Unknown key: {key}"),
    };
    Ok(keysym)
}

#[cfg(test)]
mod key_name_alias_tests {
    use super::{
        char_to_keycode_shift, key_name_to_keysym, reserve_spare_keycode, type_text_with_preflight,
        GetKeyboardMappingReply,
    };

    // 【補足】事前チェック（preflight）で失敗したら 1 文字も送らないことを検証する。
    // キーマップに 'a'/'A' しかなく、空きキーコードの確保（remap クロージャ）も必ず失敗させる。
    // 未対応文字「約」が先頭・末尾・途中のどこにあっても、イベントは 0 件、対象テキストは不変で、
    // エラーは "typed 0 of 3 characters" で始まる。途中まで入力されて中途半端な状態になるのを防ぐための保証。
    #[test]
    fn text_preflight_failure_leaves_target_and_events_unchanged() {
        let mapping = GetKeyboardMappingReply {
            keysyms_per_keycode: 2,
            sequence: 0,
            keysyms: vec!['a' as u32, 'A' as u32],
        };
        for text in ["約ab", "aa約", "a約a"] {
            let mut target = String::from("existing");
            let mut events = Vec::new();
            let result = type_text_with_preflight::<()>(
                text,
                &mapping,
                |_, _| anyhow::bail!("no spare keycode"),
                |keycode, shift| {
                    events.extend([keycode, keycode]);
                    target.push(if shift { 'A' } else { 'a' });
                    Ok(())
                },
                || Ok(()),
            );
            assert!(result
                .unwrap_err()
                .to_string()
                .starts_with("typed 0 of 3 characters"));
            assert!(events.is_empty());
            assert_eq!(target, "existing");
        }
    }

    // 【補足】未対応の文字が複数種類あるとき、種類ごとに空きキーコードが 1 つずつ必要なことを検証する。
    // 空きは 1 つ（keysyms の後半 0,0）しかないので「你」は確保できるが「好」で失敗し、
    // エラーに「2 個の空きキーコードが必要」と失敗したキーシンボルが含まれ、何も送られないこと。
    // remap には本物の `reserve_spare_keycode` を使い、サーバー書き込み部分（bind）だけを何もしない関数に差し替えている。
    #[test]
    fn text_preflight_requires_a_spare_for_each_distinct_unmapped_character() {
        let mapping = GetKeyboardMappingReply {
            keysyms_per_keycode: 2,
            sequence: 0,
            keysyms: vec!['a' as u32, 'A' as u32, 0, 0],
        };
        let mut target = String::from("existing");
        let mut events = Vec::new();
        let error = type_text_with_preflight::<()>(
            "a你好",
            &mapping,
            |ch, mapping| {
                reserve_spare_keycode(
                    mapping,
                    super::mpx_keyboard::keysym_for_char(ch),
                    |_, _, _, _| Ok(()),
                )
                .map(|(keycode, guard)| (keycode, Some(guard)))
            },
            |keycode, _| {
                events.push(keycode);
                target.push('a');
                Ok(())
            },
            || Ok(()),
        )
        .unwrap_err();
        assert_eq!(
            error.to_string(),
            format!(
                "typed 0 of 3 characters: the text needs 2 spare keycodes: no spare keycode available to remap keysym 0x{:X}",
                super::mpx_keyboard::keysym_for_char('好')
            )
        );
        assert!(events.is_empty());
        assert_eq!(target, "existing");
    }

    struct Restore<'a>(&'a std::cell::Cell<usize>);

    // 【補足】途中まで送った後のエラーは「配送未確認（unconfirmed）」として区別されることを検証する。
    // 表の各行は (何文字目の送信で失敗させるか, 終了処理 finish を失敗させるか, unconfirmed になるべきか)。
    // 1 文字も送っていなければ通常のエラー、1 文字でも送っていれば unconfirmed。どの場合も finish
    // （クライアントのキュー処理待ちのバリア）は必ず呼ばれる。呼び出し側はこの区別で、再試行してよいか
    // （二重入力の恐れがないか）を判断する。
    #[test]
    fn text_preflight_marks_errors_after_a_sent_prefix_as_unconfirmed() {
        let mapping = GetKeyboardMappingReply {
            keysyms_per_keycode: 2,
            sequence: 0,
            keysyms: vec!['a' as u32, 'A' as u32],
        };
        for (fail_at, finish_fails, unconfirmed) in [
            (Some(0), false, false),
            (Some(0), true, false),
            (Some(1), false, true),
            (Some(1), true, true),
            (None, true, true),
        ] {
            let mut sent = 0;
            let mut finished = false;
            let error = type_text_with_preflight::<()>(
                "aa",
                &mapping,
                |_, _| unreachable!(),
                |_, _| {
                    if fail_at == Some(sent) {
                        anyhow::bail!("focus changed before next character");
                    }
                    sent += 1;
                    Ok(())
                },
                || {
                    finished = true;
                    if finish_fails {
                        anyhow::bail!("client queue read failed");
                    }
                    Ok(())
                },
            )
            .unwrap_err();
            assert!(finished, "even partial input must finish its queue barrier");
            assert_eq!(
                super::delivery_is_unconfirmed(&error),
                unconfirmed,
                "sent={sent}, finish_fails={finish_fails}: {error:#}"
            );
        }
    }

    impl Drop for Restore<'_> {
        fn drop(&mut self) {
            self.0.set(self.0.get() + 1);
        }
    }

    // 【補足】成功・失敗どちらでも、借りた空きキーコードがすべて元に戻されることを検証する。
    // `Restore` は drop されると復元回数を数えるテスト用ガード（上で定義）。各ケースで復元は 2 回
    // （空きキーコードは 2 つ）で、しかも finish（キュー処理待ち）より前に復元してはならない
    // （finish 内で restored==0 を確認）。早く戻すと、まだ処理されていないキーが別の文字に化けるため。
    #[test]
    fn text_preflight_restores_every_remap_after_success_and_failure() {
        let mapping = GetKeyboardMappingReply {
            keysyms_per_keycode: 2,
            sequence: 0,
            keysyms: vec!['a' as u32, 'A' as u32, 0, 0, 0, 0],
        };
        for (text, fail_send, ok, sent) in [
            ("你好你a", false, true, 4),
            ("你好约", false, false, 0),
            ("你好", true, false, 1),
        ] {
            let restored = std::cell::Cell::new(0);
            let mut events = 0;
            let result = type_text_with_preflight(
                text,
                &mapping,
                |ch, mapping| {
                    reserve_spare_keycode(
                        mapping,
                        super::mpx_keyboard::keysym_for_char(ch),
                        |_, _, _, _| Ok(Restore(&restored)),
                    )
                    .map(|(keycode, guard)| (keycode, Some(guard)))
                },
                |_, _| {
                    events += 1;
                    if fail_send {
                        anyhow::bail!("send failed");
                    }
                    Ok(())
                },
                || {
                    assert_eq!(
                        restored.get(),
                        0,
                        "restore must follow client queue completion"
                    );
                    Ok(())
                },
            );
            assert_eq!(result.is_ok(), ok, "{text}");
            drop(result);
            assert_eq!(restored.get(), 2, "{text}");
            assert_eq!(events, sent, "{text}");
        }
    }

    // 【補足】入力順と Shift の有無が保たれ、同じ文字の割り当て直しが再利用されることを検証する。
    // "aA你好你" では a→(8,非Shift)、A→(8,Shift)、你/好 は空きキーコード 10/9 を借り（上位から使う）、
    // 2 回目の「你」は再利用されるので remap 呼び出しは 2 回だけ。
    #[test]
    fn text_preflight_preserves_shift_order_and_reuses_remaps() {
        let mapping = GetKeyboardMappingReply {
            keysyms_per_keycode: 2,
            sequence: 0,
            keysyms: vec!['a' as u32, 'A' as u32, 0, 0, 0, 0],
        };
        let mut remaps = 0;
        let mut events = Vec::new();
        type_text_with_preflight::<()>(
            "aA你好你",
            &mapping,
            |ch, mapping| {
                remaps += 1;
                reserve_spare_keycode(
                    mapping,
                    super::mpx_keyboard::keysym_for_char(ch),
                    |_, _, _, _| Ok(()),
                )
                .map(|(keycode, guard)| (keycode, Some(guard)))
            },
            |keycode, shift| {
                events.push((keycode, shift));
                Ok(())
            },
            || Ok(()),
        )
        .unwrap();
        assert_eq!(remaps, 2);
        assert_eq!(
            events,
            [(8, false), (8, true), (10, false), (9, false), (10, false)]
        );
    }

    // 【補足】1 キーコードあたり 4 列のキーマップで、3 列目（グループ 2）にある 'b' は
    // `char_to_keycode_shift`（1・2 列目しか見ない）では解決できず、remap に回ることを検証する。
    // remap に渡される対応表に 'b' が残っている（3 列目に記号のあるキーを空きとして潰していない）ことも確認し、
    // 'a'/'A' は通常どおり keycode 8 の非 Shift / Shift として送られること。
    #[test]
    fn text_preflight_preserves_keys_with_symbols_in_later_columns() {
        let mapping = GetKeyboardMappingReply {
            keysyms_per_keycode: 4,
            sequence: 0,
            keysyms: vec!['a' as u32, 'A' as u32, 'b' as u32, 0],
        };
        let mut events = Vec::new();
        type_text_with_preflight::<()>(
            "bAa",
            &mapping,
            |ch, mapping| {
                assert_eq!(ch, 'b');
                assert!(mapping.keysyms.contains(&(ch as u32)));
                Ok((8, None))
            },
            |keycode, shift| {
                events.push((keycode, shift));
                Ok(())
            },
            || Ok(()),
        )
        .unwrap();
        assert_eq!(events, [(8, false), (8, true), (8, false)]);
    }

    // 【補足】キーマップの 2 列目（Shift 列）にある文字は Shift 必要、1 列目の文字は不要と判定されることを検証する。
    // US 配列風に keycode 43 = h/H、keycode 11 = 2/@ を設定して `char_to_keycode_shift` を確認する。
    #[test]
    fn shifted_column_glyphs_need_shift_and_base_glyphs_do_not() {
        let per = 2usize;
        let mut keysyms = vec![0u32; (248 - 8 + 1) * per];
        let mut set = |keycode: usize, syms: [u32; 2]| {
            let idx = (keycode - 8) * per;
            keysyms[idx..idx + per].copy_from_slice(&syms);
        };
        set(43, [0x68, 0x48]);
        set(11, [0x32, 0x40]);
        let mapping = GetKeyboardMappingReply {
            keysyms_per_keycode: per as u8,
            sequence: 0,
            keysyms,
        };
        for (ch, keycode, needs_shift) in [
            ('H', 43, true),
            ('@', 11, true),
            ('h', 43, false),
            ('2', 11, false),
        ] {
            assert_eq!(
                char_to_keycode_shift(&mapping, ch as u32),
                Some((keycode, needs_shift)),
                "{ch:?}"
            );
        }
    }

    // 【補足】LLM（エージェント）がよく使うキー名の別名表記が、期待どおりの X11 キーシンボルに解決されることを検証する。
    #[test]
    fn common_key_name_aliases_resolve_to_the_expected_keysym() {
        // Page_Up / Page_Down: the underscore form is the literal X11 keysym
        // name and a common cross-platform prompt spelling; only the
        // no-underscore "pageup"/"pgup" aliases existed before.
        // Page_Up と Page_Down で使うアンダースコア入りの形式は X11 の keysym
        // 名そのもので、プラットフォーム共通のプロンプトでもよく使われる。
        // 以前は「pageup」「pgup」のようなアンダースコアなしの別名しかなかった。
        assert_eq!(key_name_to_keysym("Page_Up").unwrap(), 0xFF55);
        assert_eq!(key_name_to_keysym("page_up").unwrap(), 0xFF55);
        assert_eq!(
            key_name_to_keysym("Page_Up").unwrap(),
            key_name_to_keysym("pageup").unwrap()
        );
        assert_eq!(key_name_to_keysym("Page_Down").unwrap(), 0xFF56);
        assert_eq!(
            key_name_to_keysym("Page_Down").unwrap(),
            key_name_to_keysym("pgdn").unwrap()
        );
        // "cmd": common cross-platform prompt name for the Super/Meta/Windows
        // key; must alias to the same keysym as "super"/"meta"/"win".
        // 「cmd」は Super、Meta、Windows キーを表すプラットフォーム共通のプロンプトで
        // よく使う名前で、「super」「meta」「win」と同じ keysym の別名にする必要がある。
        assert_eq!(key_name_to_keysym("cmd").unwrap(), 0xFFEB);
        assert_eq!(
            key_name_to_keysym("cmd").unwrap(),
            key_name_to_keysym("super").unwrap()
        );
    }
}

/// A keycode we have *temporarily* rebound to host a keysym that is absent from
/// the current X keyboard map (sparse/headless keymaps such as a minimal
/// Xwayland). On drop it reinstates the keycode's original keysyms so the
/// server's mapping is left exactly as we found it. The remap goes through
/// `XChangeKeyboardMapping` on a spare keycode.
///
/// 現在の X キーボードマップにないキーシンボルを載せるため、*一時的に*割り当て直したキーコード
/// （最小構成の Xwayland のような疎な/ヘッドレスのキーマップで使う）。drop 時にそのキーコードの
/// 元のキーシンボルを戻し、サーバーの対応表を見つけたときのまま残す。割り当て直しは空きキーコードに
/// 対する `XChangeKeyboardMapping` で行う。
/// 【補足】`<'a>` はライフタイム引数で、この構造体が借りている接続 `conn` より長生きしないことを
/// コンパイラに保証させる（Java には無い概念。参照の有効期間を型で表す）。
pub(crate) struct RemappedKeycode<'a> {
    conn: &'a RustConnection,
    keycode: u8,
    keysyms_per_keycode: u8,
    original_keysyms: Vec<u32>,
}

impl Drop for RemappedKeycode<'_> {
    fn drop(&mut self) {
        let _ = self.conn.change_keyboard_mapping(
            1,
            self.keycode,
            self.keysyms_per_keycode,
            &self.original_keysyms,
        );
        let _ = self.conn.get_input_focus().map(|cookie| cookie.reply());
    }
}

/// Reserve a fully unused keycode for `keysym`, calling `bind` before updating
/// the local mapping. Returns the keycode and the value produced by `bind`.
///
/// `keysym` 用に完全に未使用のキーコードを確保する。ローカルの対応表を更新する前に `bind` を呼ぶ。
/// キーコードと `bind` が返した値を返す。
/// 【補足】`bind` を外から渡す形にしているのは、実際にサーバーへ書き込む処理（本番）と、
/// 記録するだけの処理（テスト）を差し替えられるようにするため。
fn reserve_spare_keycode<G>(
    mapping: &mut GetKeyboardMappingReply,
    keysym: u32,
    mut bind: impl FnMut(u8, u8, &[u32], &[u32]) -> Result<G>,
) -> Result<(u8, G)> {
    let per = mapping.keysyms_per_keycode as usize;
    if per == 0 {
        bail!("empty keyboard mapping; cannot remap keysym 0x{keysym:X}");
    }

    // Find a keycode whose every keysym slot is NoSymbol (0) — i.e. completely
    // unused — so borrowing it cannot clobber a real key. Scan high-to-low:
    // high keycodes are far likelier to be free than the low, populated ones.
    // すべてのキーシンボル欄が NoSymbol（0）、つまり完全に未使用のキーコードを探す。これなら借りても
    // 実在のキーを上書きしない。上位から下位へ走査する: 番号の大きいキーコードの方が、割り当て済みの
    // 小さい番号より空いている可能性がはるかに高い。
    let spare = mapping
        .keysyms
        .chunks(per)
        .enumerate()
        .rev()
        .find(|(_, syms)| syms.iter().all(|&s| s == 0))
        .map(|(i, _)| (8 + i) as u8)
        .ok_or_else(|| anyhow!("no spare keycode available to remap keysym 0x{keysym:X}"))?;

    // Snapshot the original keysyms (all NoSymbol, but capture them so restore is
    // exact regardless), then bind the requested keysym across every column of
    // the borrowed keycode so it resolves irrespective of modifier state/group.
    // 元のキーシンボル（すべて NoSymbol だが、復元を確実に正確にするため記録しておく）を控えてから、
    // 借りたキーコードの全列に要求されたキーシンボルを割り当てる。これで修飾キーの状態やグループに
    // 関係なく、そのキーシンボルとして解決される。
    let idx = (spare as usize - 8) * per;
    let original_keysyms = mapping.keysyms[idx..idx + per].to_vec();
    let new_keysyms = vec![keysym; per];
    let guard = bind(spare, per as u8, &original_keysyms, &new_keysyms)?;
    mapping.keysyms[idx..idx + per].copy_from_slice(&new_keysyms);
    Ok((spare, guard))
}

/// Resolve `keysym` to a keycode usable in a synthetic key event. First scans
/// the existing keyboard mapping; if no keycode emits the keysym (common on
/// sparse headless keymaps like a minimal Xwayland) it borrows a spare keycode
/// and remaps it, returning a guard that restores the original mapping on drop.
/// The guard is `None` when the keysym was already present (no cleanup needed).
///
/// `keysym` を合成キーイベントで使えるキーコードに解決する。まず既存のキーボード対応表を走査し、
/// そのキーシンボルを出すキーコードがなければ（最小構成の Xwayland のような疎なヘッドレスの
/// キーマップではよくある）空きキーコードを借りて割り当て直し、drop 時に元の対応表へ戻すガードを返す。
/// キーシンボルが最初からあった場合、ガードは `None`（後始末不要）。
/// 【補足】`Option<T>` は Java の Optional に相当し、`None` が「値なし」を表す。
fn keycode_for_keysym<'a>(
    conn: &'a RustConnection,
    mapping: &mut GetKeyboardMappingReply,
    keysym: u32,
    key: &str,
) -> Result<(u8, Option<RemappedKeycode<'a>>)> {
    let per = mapping.keysyms_per_keycode as usize;
    if per > 0 {
        for (i, syms) in mapping.keysyms.chunks(per).enumerate() {
            if syms.contains(&keysym) {
                return Ok(((8 + i) as u8, None));
            }
        }
    }

    // Not in the map — fall back to remapping a spare keycode. （対応表にない。空きキーコードの割り当て直しにフォールバックする）
    let (keycode, guard) = reserve_spare_keycode(mapping, keysym, |spare, per, original, new| {
        conn.change_keyboard_mapping(1, spare, per, new)?;
        let guard = RemappedKeycode {
            conn,
            keycode: spare,
            keysyms_per_keycode: per,
            original_keysyms: original.to_vec(),
        };
        let _ = conn.get_input_focus()?.reply();
        Ok(guard)
    })
    .with_context(|| {
        format!("Keysym 0x{keysym:X} not in keyboard map for key '{key}' and no spare keycode could be remapped")
    })?;
    Ok((keycode, Some(guard)))
}

fn modifiers_to_state(modifiers: &[&str]) -> KeyButMask {
    let mut state = 0u16;
    for m in modifiers {
        match m.to_lowercase().as_str() {
            "shift" => state |= u16::from(KeyButMask::SHIFT),
            "ctrl" | "control" => state |= u16::from(KeyButMask::CONTROL),
            "alt" | "mod1" => state |= u16::from(KeyButMask::MOD1),
            "super" | "mod4" | "win" | "meta" => state |= u16::from(KeyButMask::MOD4),
            _ => {}
        }
    }
    KeyButMask::from(state)
}

/// Inject text into a Tk window via Tk's `send` command — the Tk-specific
/// override for focus-free writes (Tk has no AT-SPI bridge). Requires the target
/// app to have registered itself with a known name via `tk appname <name>`.
/// Returns Ok(true) if text was sent, Ok(false) if the target isn't reachable
/// (not a Tk app or `wish` unavailable), Err on a send failure.
///
/// Tk の `send` コマンドで Tk ウィンドウへテキストを注入する。フォーカスを使わない書き込みのための
/// Tk 専用の手段（Tk には AT-SPI ブリッジがない）。対象アプリが `tk appname <name>` で既知の名前を
/// 登録している必要がある。送信できれば Ok(true)、対象に届かなければ（Tk アプリでない、または
/// `wish` がない）Ok(false)、送信に失敗したら Err を返す。
pub fn inject_tk_send(text: &str) -> Result<bool> {
    use std::io::Write;

    // Escape the text for safe Tcl interpolation (braces for literal strings).
    // Tcl's `send` command: `send <target-app-name> <tcl-command>`.
    // We target "cua-tk-target" (the name the test app registers with) and
    // insert at the entry widget's current cursor position.
    // Tcl に安全に埋め込めるようテキストをエスケープする（リテラル文字列には波括弧を使う）。
    // Tcl の `send` コマンドの形式: `send <対象アプリ名> <Tcl コマンド>`。
    // 対象は "cua-tk-target"（テスト用アプリが登録する名前）で、entry ウィジェットの現在のカーソル位置に挿入する。
    let tcl_text = text
        .replace("\\", "\\\\")
        .replace("{", "\\{")
        .replace("}", "\\}");

    // Tk's `send` is synchronous: it blocks the sender until the *target's* Tcl
    // event loop services the request and replies. If the target is wedged, or
    // the X server refuses `send` (SECURITY ext / xauth mismatch), it can block
    // forever. Guard against that two ways:
    //   1. A Tcl-level `after` timer that force-exits wish if the send hasn't
    //      completed in time. We issue the write with `send -async` so the local
    //      event loop stays live to fire the timer, then `vwait` on a flag.
    //   2. A Rust-level wall-clock kill below, so even a totally wedged wish
    //      (e.g. blocked before reaching the event loop) can't hang the driver.
    // Tk の `send` は同期的で、*対象*側の Tcl イベントループが要求を処理して応答するまで送信側を
    // ブロックする。対象が固まっていたり、X サーバーが `send` を拒否したりすると（SECURITY 拡張や
    // xauth の不一致）、永久にブロックしうる。これを 2 つの方法で防ぐ:
    //   1. Tcl レベルの `after` タイマー。時間内に送信が終わらなければ wish を強制終了させる。書き込みは
    //      `send -async` で行い、ローカルのイベントループを生かしてタイマーを発火できるようにしたうえで、
    //      フラグを `vwait` で待つ。
    //   2. 下の Rust 側の実時間による強制終了。wish が完全に固まっていても（例: イベントループに
    //      到達する前にブロック）ドライバーがハングしない。
    let tcl_script = format!(
        r#"set ::done 0
set ::rc 0
after 5000 {{ set ::rc 2; set ::done 1 }}
if {{[catch {{send -async cua-tk-target {{.entry insert insert {{{}}}}}}} err]}} {{
    puts stderr "tk send failed: $err"
    exit 1
}}
after 500 {{ set ::done 1 }}
vwait ::done
if {{$::rc == 2}} {{
    puts stderr "tk send timed out"
    exit 1
}}
exit 0"#,
        tcl_text
    );

    // Try to spawn wish (Tk's shell). If it's not available, this isn't a
    // Tk-based environment and we should fall back to XSendEvent.
    // wish（Tk のシェル）の起動を試みる。使えなければ Tk ベースの環境ではないので、XSendEvent にフォールバックする。
    let mut child = match std::process::Command::new("wish")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => return Ok(false),
    };

    if let Some(mut stdin) = child.stdin.take() {
        // Ignore write errors: if wish already exited we observe it via wait().
        // 書き込みエラーは無視する。wish が既に終了していれば wait() で分かる。
        let _ = stdin.write_all(tcl_script.as_bytes());
        // stdin drops here → EOF, so wish runs the script to completion.
        // ここで stdin を解放すると EOF が届き、wish がスクリプトを最後まで実行する。
    }

    // Wall-clock backstop: poll for exit and hard-kill if wish overruns the
    // deadline. Guarantees the driver task can never hang on a blocked Tk send,
    // regardless of whether the Tcl-level timer fired.
    // 実時間による最後の安全策: 終了をポーリングし、wish が期限（15 秒）を超えたら強制終了する。
    // Tcl レベルのタイマーが発火したかどうかに関係なく、ブロックした Tk の send でドライバーのタスクが
    // ハングしないことを保証する。
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    loop {
        match child.try_wait()? {
            Some(status) => {
                let mut stderr = String::new();
                if let Some(mut err) = child.stderr.take() {
                    use std::io::Read;
                    let _ = err.read_to_string(&mut stderr);
                }
                if status.success() {
                    return Ok(true);
                }
                // Target not registered or send timed out → not a usable Tk
                // target; let the caller fall back to XSendEvent.
                // 対象が登録されていない、または send がタイムアウトした → 使える Tk の対象ではない。
                // 呼び出し側に XSendEvent へフォールバックさせる（Ok(false) を返す）。
                if stderr.contains("application named")
                    || stderr.contains("no registered")
                    || stderr.contains("timed out")
                {
                    return Ok(false);
                }
                anyhow::bail!("wish send failed: {}", stderr);
            }
            None => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Ok(false);
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
    }
}

#[cfg(test)]
mod path_tests {
    use super::{
        click_event_target, create_uinput_pointer, ensure_master_pointer_for_session,
        guarded_uinput_creation, is_uinput_unavailable, kde_x11_uinput_hotplug_is_unsafe,
        master_pointer_name, modifiers_to_state, mpx_op_guard, normalize_uinput_device_name,
        path_cumulative, point_on_path, real_pointer_capabilities_available, sample_function,
        slave_pointer_name, EVDEV_UINPUT_NAME_MAX_BYTES, UINPUT_POINTER_SUFFIX,
    };
    use x11rb::protocol::xproto::{EventMask, KeyButMask};

    /// Regression for the `XSetErrorHandler` swap race: every caller that
    /// could swap the process-global X11 error handler while an MPX
    /// operation is mid-swap (`send_virtual_pointer_*`, `deliver`, and now
    /// `x11_activate_window_persistent`) must take `MPX_OP_LOCK` first. This
    /// doesn't touch X11 (no display in CI), but proves the lock itself is
    /// exclusive and not reentrant-by-accident: a second `mpx_op_guard` call
    /// blocks until the first is dropped, exactly the property the handler
    /// swap needs to be race-free.
    ///
    /// `XSetErrorHandler` の差し替え競合に対する回帰テスト: MPX 操作がエラーハンドラーを差し替えている
    /// 最中に、プロセス全体で共有される X11 エラーハンドラーを差し替えうる呼び出し元
    /// （`send_virtual_pointer_*`、`deliver`、そして新たに `x11_activate_window_persistent`）は、
    /// すべて先に `MPX_OP_LOCK` を取らなければならない。このテストは X11 には触れない（CI に
    /// ディスプレイがない）が、ロック自体が排他的で、うっかり再入可能になっていないことを確かめる。
    /// つまり 2 回目の `mpx_op_guard` 呼び出しは 1 回目のガードが破棄されるまでブロックする。
    /// これがハンドラー差し替えを競合なしにするために必要な性質。
    #[test]
    fn mpx_op_guard_is_mutually_exclusive() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let entered_second = Arc::new(AtomicBool::new(false));
        let first = mpx_op_guard("test-a");
        let entered_second_clone = entered_second.clone();
        let handle = std::thread::spawn(move || {
            let _second = mpx_op_guard("test-b");
            entered_second_clone.store(true, Ordering::SeqCst);
        });
        // The second guard cannot have been acquired yet — it is blocked on
        // the lock we are still holding.
        // まだ1個目のロックを保持しているため、2個目のガードは取得できず待機しているはずである。
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(
            !entered_second.load(Ordering::SeqCst),
            "second guard acquired while the first was still held"
        );
        drop(first);
        handle.join().unwrap();
        assert!(entered_second.load(Ordering::SeqCst));
    }

    // 【補足】以下 3 つは合成クリックの送り先選び（`click_event_target`）のテスト。path は
    // （ウィンドウ ID, そのウィンドウ内の x, y, そのウィンドウが選択しているイベントマスク）を外側→内側の順に並べたもの。
    // このケース: 押下だけを選択する 11 と解放だけを選択する 12 がある場合、押下を受けるウィンドウ 11 に
    // 解放も送る（押下と解放を別ウィンドウへ分けない）。
    #[test]
    fn synthetic_click_keeps_release_on_press_recipient() {
        let path = [
            (
                10,
                394,
                220,
                EventMask::BUTTON_PRESS | EventMask::BUTTON_RELEASE,
            ),
            (11, 24, 30, EventMask::BUTTON_PRESS),
            (12, 6, 8, EventMask::BUTTON_RELEASE),
        ];

        assert_eq!(click_event_target(&path), (11, 24, 30));
    }

    // 【補足】押下・解放の両方を選択している最も深いウィンドウ（11）が選ばれ、何も選択していない 12 は無視されることを検証する。
    #[test]
    fn synthetic_click_uses_deepest_common_target_for_both_events() {
        let path = [
            (
                10,
                394,
                220,
                EventMask::BUTTON_PRESS | EventMask::BUTTON_RELEASE,
            ),
            (
                11,
                24,
                30,
                EventMask::BUTTON_PRESS | EventMask::BUTTON_RELEASE,
            ),
            (12, 6, 8, EventMask::NO_EVENT),
        ];

        assert_eq!(click_event_target(&path), (11, 24, 30));
    }

    // 【補足】内側のウィンドウが何も選択していなければ、選択している外側（10）にフォールバックし、
    // そのウィンドウ内の座標（394, 220）がそのまま使われることを検証する。
    #[test]
    fn synthetic_click_preserves_recipient_local_coordinates_and_event_fallback() {
        let path = [
            (10, 394, 220, EventMask::BUTTON_PRESS),
            (11, 24, 30, EventMask::NO_EVENT),
            (12, 6, 8, EventMask::NO_EVENT),
        ];

        assert_eq!(click_event_target(&path), (10, 394, 220));
    }

    // 【補足】修飾キー名（正式名と別名）が X のキー状態マスクへ正しく変換されることを検証する。
    // "meta" は MOD4（Super キー）で、MOD1（Alt）ではない点に注意。
    #[test]
    fn click_modifier_state_combines_canonical_names_and_aliases() {
        let state = modifiers_to_state(&["ctrl", "shift", "meta"]);
        assert!(state.contains(KeyButMask::CONTROL));
        assert!(state.contains(KeyButMask::SHIFT));
        assert!(state.contains(KeyButMask::MOD4));
        assert!(!state.contains(KeyButMask::MOD1));

        assert_eq!(
            modifiers_to_state(&["control", "alt"]),
            KeyButMask::from(u16::from(KeyButMask::CONTROL) | u16::from(KeyButMask::MOD1))
        );
    }

    // 【補足】アイドル回収が TTL（MPX_IDLE_TTL）を過ぎたセッションだけを選ぶことを検証する。
    // ちょうど TTL 経過（edge）も対象に含まれ、直近に使った fresh は含まれない。空のマップなら何も選ばない。
    #[test]
    fn idle_reaper_selects_only_sessions_past_the_ttl() {
        use super::{stale_cursor_ids, MPX_IDLE_TTL};
        let now = std::time::Instant::now();
        let mut last_use = std::collections::HashMap::new();
        last_use.insert("fresh".to_owned(), now);
        last_use.insert(
            "old".to_owned(),
            now - (MPX_IDLE_TTL + std::time::Duration::from_secs(60)),
        );
        last_use.insert("edge".to_owned(), now - MPX_IDLE_TTL);
        let mut stale = stale_cursor_ids(&last_use, now, MPX_IDLE_TTL);
        stale.sort();
        assert_eq!(stale, vec!["edge".to_owned(), "old".to_owned()]);
        assert!(stale_cursor_ids(&std::collections::HashMap::new(), now, MPX_IDLE_TTL).is_empty());
    }

    // 【補足】長い cursor_id（マルチバイト文字を含む）からでも、uinput デバイス名が evdev の上限 78 バイトに収まることを検証する。
    // 切り詰めても一意な nonce（MPX_NAME_COUNTER の連番）が残り、同じ cursor_id から作った 2 つの名前が衝突しないことも確認する。
    #[test]
    fn slave_pointer_name_fits_evdev_uinput_limit() {
        for cursor_id in ["m".repeat(200), "cursor-鼠".repeat(50)] {
            let name = slave_pointer_name(&master_pointer_name(&cursor_id));
            assert!(
                name.len() <= 78,
                "evdev 0.12 requires uinput names to be at most 78 bytes, got {}",
                name.len()
            );
        }

        let cursor_id = "same-long-cursor".repeat(20);
        let first = slave_pointer_name(&master_pointer_name(&cursor_id));
        let second = slave_pointer_name(&master_pointer_name(&cursor_id));
        assert_ne!(first, second, "truncation must retain the unique nonce");
        assert!(first.ends_with(UINPUT_POINTER_SUFFIX));
        assert!(second.ends_with(UINPUT_POINTER_SUFFIX));
    }

    // 【補足】デバイス名の正規化の境界値テスト: ちょうど 78 バイトはそのまま、超えたら切り詰め、
    // マルチバイト文字（"鼠" は UTF-8 で 3 バイト）の途中では切らない、制御文字（\0 や \n）は '_' に置換する。
    #[test]
    fn uinput_name_normalization_covers_byte_boundaries_and_multibyte_text() {
        let exact = "a".repeat(EVDEV_UINPUT_NAME_MAX_BYTES);
        assert_eq!(normalize_uinput_device_name(&exact), exact);

        let overlong_ascii = "a".repeat(EVDEV_UINPUT_NAME_MAX_BYTES + 1);
        assert_eq!(
            normalize_uinput_device_name(&overlong_ascii),
            "a".repeat(EVDEV_UINPUT_NAME_MAX_BYTES)
        );

        let exact_multibyte = format!("{}鼠", "a".repeat(75));
        assert_eq!(exact_multibyte.len(), EVDEV_UINPUT_NAME_MAX_BYTES);
        assert_eq!(
            normalize_uinput_device_name(&exact_multibyte),
            exact_multibyte
        );

        let split_multibyte = format!("{}鼠", "a".repeat(77));
        let normalized = normalize_uinput_device_name(&split_multibyte);
        assert_eq!(normalized, "a".repeat(77));
        assert!(normalized.is_char_boundary(normalized.len()));

        assert_eq!(
            normalize_uinput_device_name("CUA\0pointer\n"),
            "CUA_pointer_"
        );
    }

    // 【補足】uinput デバイス作成中のパニック（evdev 内部の assert など）がエラーに変換され、
    // tokio のワーカースレッドが巻き込まれずに次の処理を続けられることを検証する。
    // デーモンとして常駐するドライバーが 1 回の失敗で使えなくなるのを防ぐための回帰テスト。
    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn uinput_creation_panic_is_contained_and_daemon_worker_remains_usable() {
        let failed = tokio::task::spawn_blocking(|| {
            guarded_uinput_creation::<()>("panic", |_| panic!("synthetic evdev panic"))
        })
        .await
        .expect("the blocking worker must not unwind");
        let error = failed.expect_err("the panic must become an error");
        assert!(is_uinput_unavailable(&error));
        assert!(error.to_string().contains("device creation panicked"));

        let subsequent = tokio::task::spawn_blocking(|| {
            guarded_uinput_creation("subsequent", |name| Ok(name.to_owned()))
        })
        .await
        .expect("the runtime must remain usable after the contained panic")
        .expect("a subsequent device operation must succeed");
        assert_eq!(subsequent, "subsequent");
    }

    // 【補足】uinput 作成の通常エラーが `UinputUnavailable` 型として判別でき（`is_uinput_unavailable`）、
    // メッセージ形式も安定していることを検証する。呼び出し側はこの型でフォールバックを判断する。
    #[test]
    fn uinput_creation_error_is_stably_typed() {
        let error =
            guarded_uinput_creation::<()>("failure", |_| anyhow::bail!("permission denied"))
                .expect_err("the injected builder error must be returned");
        assert!(is_uinput_unavailable(&error));
        assert_eq!(
            error.to_string(),
            "Linux uinput device unavailable: permission denied"
        );
    }

    // 【補足】実際の /dev/uinput が必要なため通常は無視（#[ignore]）されるテスト。
    // 長すぎるマルチバイト名を正規化すれば、本物の uinput ポインターを作れることを確認する。
    #[test]
    #[ignore = "requires a writable /dev/uinput device"]
    fn real_uinput_accepts_normalized_overlong_multibyte_name() {
        let overlong_name = format!("CUA {}{UINPUT_POINTER_SUFFIX}", "鼠".repeat(100));
        let device = create_uinput_pointer(&overlong_name)
            .expect("normalized device name should create a real uinput pointer");
        drop(device);
    }

    // 【補足】MPX 実入力が使えるのは「サーバー対応・非 Xvfb・uinput アクセス可・KDE/X11 でない」が
    // すべて揃ったときだけであることを、各条件を 1 つずつ崩して検証する。
    #[test]
    fn real_pointer_capabilities_require_uinput_access() {
        assert!(real_pointer_capabilities_available(
            true, false, true, false
        ));
        assert!(!real_pointer_capabilities_available(
            true, false, false, false
        ));
        assert!(!real_pointer_capabilities_available(
            false, false, true, false
        ));
        assert!(!real_pointer_capabilities_available(
            true, true, true, false
        ));
        assert!(!real_pointer_capabilities_available(
            true, false, true, true
        ));
    }

    // 【補足】KDE + X11 セッションの判定と、その場合に MPX のマスター作成が X11 や uinput に触れる前に拒否されることを検証する。
    // XDG_SESSION_TYPE が wayland でも DISPLAY があれば（XWayland 経由の X11 クライアントとして）危険側に判定する点に注意。
    // GNOME なら無効化しない。
    #[test]
    fn kde_x11_sessions_disable_uinput_pointer_hotplug() {
        assert!(kde_x11_uinput_hotplug_is_unsafe(
            Some("x11"),
            Some("KDE"),
            None,
            None,
            None,
            Some(":0"),
            None,
        ));
        assert!(kde_x11_uinput_hotplug_is_unsafe(
            Some("x11"),
            Some("KDE"),
            None,
            None,
            None,
            Some(":0"),
            Some("wayland-0"),
        ));
        assert!(kde_x11_uinput_hotplug_is_unsafe(
            None,
            None,
            Some("plasma"),
            None,
            Some("true"),
            Some(":1"),
            None,
        ));

        assert!(kde_x11_uinput_hotplug_is_unsafe(
            Some("wayland"),
            Some("KDE"),
            None,
            None,
            Some("true"),
            Some(":0"),
            Some("wayland-0"),
        ));
        assert!(!kde_x11_uinput_hotplug_is_unsafe(
            Some("x11"),
            Some("GNOME"),
            None,
            None,
            None,
            Some(":0"),
            None,
        ));

        let error = ensure_master_pointer_for_session("regression-test", true)
            .expect_err("the creation choke point must refuse before opening X11 or uinput");
        assert!(is_uinput_unavailable(&error));
        assert!(error.to_string().contains("delivery_mode='foreground'"));
    }

    // 【補足】以下は `sample_function`（y = f(x) を経由点に変換）と、経路上の点の補間（`path_cumulative` /
    // `point_on_path`）のテスト。関数を描くドラッグ機能の土台となる計算を検証する。
    // このケース: y = x を 11 点でサンプリングすると、両端と中点が正しい。
    #[test]
    fn sample_linear_function() {
        let pts = sample_function("x", 0.0, 10.0, 11).unwrap();
        assert_eq!(pts.len(), 11);
        assert_eq!(pts.first().unwrap(), &(0.0, 0.0));
        assert_eq!(pts.last().unwrap(), &(10.0, 10.0));
        assert!((pts[5].0 - 5.0).abs() < 1e-9 && (pts[5].1 - 5.0).abs() < 1e-9);
    }

    #[test]
    fn sample_affine_and_trig() {
        let pts = sample_function("2*x+1", 0.0, 4.0, 5).unwrap();
        for (x, y) in pts {
            assert!((y - (2.0 * x + 1.0)).abs() < 1e-9);
        }
        // sin(x) parses and yields finite, bounded values.
        // sin(x) を解析でき、有限で範囲内の値が得られる。
        let s = sample_function("100+50*sin(x)", 0.0, std::f64::consts::TAU, 40).unwrap();
        assert!(s.iter().all(|(_, y)| (49.9..=150.1).contains(y)));
    }

    #[test]
    fn invalid_expression_errors() {
        assert!(sample_function("x +", 0.0, 1.0, 4).is_err());
        assert!(sample_function("3*z", 0.0, 1.0, 4).is_err()); // unknown var
                                                               // 未知の変数。
    }

    #[test]
    fn non_finite_points_are_dropped() {
        // ln(x) is -inf/NaN for x<=0; the finite tail must still sample.
        // x が0以下のとき ln(x) は負の無限大または NaN になる。末尾の
        // 有限値の部分からは、引き続きサンプリングできなければならない。
        let pts = sample_function("ln(x)", -2.0, 5.0, 50).unwrap();
        assert!(pts.iter().all(|(_, y)| y.is_finite()));
        assert!(pts.len() >= 2);
    }

    #[test]
    fn cumulative_lengths_and_total() {
        // 3-4-5 triangle then a zero-length repeat.
        // 辺の長さが3、4、5の直角三角形と、続いて同じ点を繰り返す長さ0の区間。
        let path = [(0, 0), (3, 4), (3, 4)];
        let (cum, total) = path_cumulative(&path);
        assert_eq!(cum.len(), 3);
        assert!((cum[0] - 0.0).abs() < 1e-9);
        assert!((cum[1] - 5.0).abs() < 1e-9);
        assert!((cum[2] - 5.0).abs() < 1e-9);
        assert!((total - 5.0).abs() < 1e-9);
    }

    #[test]
    fn straight_segment_interpolates_by_fraction() {
        let path = [(0, 0), (10, 0)];
        let (cum, total) = path_cumulative(&path);
        assert_eq!(point_on_path(&path, &cum, total, 0.0), (0, 0));
        assert_eq!(point_on_path(&path, &cum, total, 0.5), (5, 0));
        assert_eq!(point_on_path(&path, &cum, total, 1.0), (10, 0));
    }

    #[test]
    fn multi_segment_follows_arc_length() {
        // L-shape: (0,0)->(10,0)->(10,10), total length 20.
        // L 字型に (0,0) から (10,0)、(10,10) と進む。全長は20。
        let path = [(0, 0), (10, 0), (10, 10)];
        let (cum, total) = path_cumulative(&path);
        assert!((total - 20.0).abs() < 1e-9);
        // Halfway by arc length lands exactly on the corner.
        // 弧長で半分の位置は、ちょうど曲がり角に当たる。
        assert_eq!(point_on_path(&path, &cum, total, 0.5), (10, 0));
        // 3/4 of the way is 5px down the second segment.
        // 弧長の4分の3の位置は、2番目の区間を5ピクセル進んだ点。
        assert_eq!(point_on_path(&path, &cum, total, 0.75), (10, 5));
    }

    #[test]
    fn fraction_is_clamped_and_endpoints_exact() {
        let path = [(2, 2), (8, 2), (8, 8)];
        let (cum, total) = path_cumulative(&path);
        // t past the ends clamps to the terminal points (no overshoot).
        // t が両端を越えた場合は始点または終点に丸め、経路をはみ出さない。
        assert_eq!(point_on_path(&path, &cum, total, -0.5), (2, 2));
        assert_eq!(point_on_path(&path, &cum, total, 2.0), (8, 8));
    }

    // 【補足】全長 0 の経路（同じ点の繰り返し）でも 0 除算せず最後の点を返すことを検証する。
    #[test]
    fn degenerate_path_returns_last_point() {
        let path = [(5, 5), (5, 5)];
        let (cum, total) = path_cumulative(&path);
        assert!((total - 0.0).abs() < 1e-9);
        assert_eq!(point_on_path(&path, &cum, total, 0.3), (5, 5));
    }
}

pub struct DesktopKeyboard;
impl cua_driver_core::desktop_keyboard::DesktopKeyboard for DesktopKeyboard {
    fn resolve(&self, key: &str) -> std::result::Result<u32, String> {
        let _lock = KEYMAP_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let keysym = key_name_to_keysym(key).map_err(|error| error.to_string())?;
        let (connection, _) = connect_x11_for_input().map_err(|error| error.to_string())?;
        let mapping = connection
            .get_keyboard_mapping(8, 248)
            .map_err(|error| error.to_string())?
            .reply()
            .map_err(|error| error.to_string())?;
        let width = mapping.keysyms_per_keycode as usize;
        if width == 0 {
            return Err("Empty X11 keyboard map".into());
        }
        mapping
            .keysyms
            .chunks(width)
            .position(|codes| codes.contains(&keysym))
            .map(|index| index as u32 + 8)
            .ok_or_else(|| {
                format!("Key {key} is not mapped. Held keys do not borrow temporary keycodes.")
            })
    }
    fn transition(&self, code: u32, down: bool, _held: &[u32]) -> std::result::Result<(), String> {
        use x11rb::protocol::xtest::ConnectionExt as _;
        let _lock = KEYMAP_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let result = (|| -> Result<()> {
            let (connection, _) = connect_x11_for_input()?;
            connection
                .xtest_fake_input(
                    if down {
                        KEY_PRESS_EVENT
                    } else {
                        KEY_RELEASE_EVENT
                    },
                    code as u8,
                    0,
                    x11rb::NONE,
                    0,
                    0,
                    0,
                )?
                .check()?;
            connection.get_input_focus()?.reply()?;
            Ok(())
        })();
        result.map_err(|error| error.to_string())
    }
}
