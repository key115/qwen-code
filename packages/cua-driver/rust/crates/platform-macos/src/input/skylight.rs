//! SkyLight SPI bridge — Rust port of Swift's `SkyLightEventPost`.
//!
//! Two-layer story (matches Swift reference exactly):
//!
//! 1. **Post path** — `SLEventPostToPid` goes through `SLEventPostToPSN` →
//!    `CGSTickleActivityMonitor` → `SLSUpdateSystemActivityWithLocation` →
//!    `IOHIDPostEvent`. The public `CGEventPostToPid` skips the activity-monitor
//!    tickle so Chromium/Catalyst targets don't accept those events as live input.
//!
//! 2. **Authentication** (keyboard only) — on macOS 14+, WindowServer gates
//!    synthetic keyboard events on Chromium-like targets on an attached
//!    `SLSEventAuthenticationMessage`. We build one via the ObjC factory and
//!    attach it with `SLEventSetAuthenticationMessage` before posting.
//!
//! All symbols are resolved once at first use via `dlopen` + `dlsym`.
//! If anything fails to resolve the functions return `false` and callers
//! fall back to the public `CGEvent::post_to_pid`.
//!
//! SkyLight の SPI ブリッジ。Swift の `SkyLightEventPost` を Rust に移植したもの。
//!
//! 2 層構成（Swift の参照実装と完全に同じ）:
//!
//! 1. **送信経路** — `SLEventPostToPid` は `SLEventPostToPSN` → `CGSTickleActivityMonitor` →
//!    `SLSUpdateSystemActivityWithLocation` → `IOHIDPostEvent` の順に処理される。公開 API の
//!    `CGEventPostToPid` はアクティビティモニターへの通知（tickle）を省くため、Chromium/Catalyst の
//!    対象はそのイベントを実際の入力として受け付けない。
//!
//! 2. **認証**（キーボードのみ）— macOS 14 以降、WindowServer は Chromium 系の対象への合成キーボード
//!    イベントについて、`SLSEventAuthenticationMessage` が付いているかを確認する。ここでは ObjC の
//!    ファクトリーでそれを作り、送信前に `SLEventSetAuthenticationMessage` で添付する。
//!
//! すべてのシンボルは初回使用時に一度だけ `dlopen` + `dlsym` で解決する。
//! 解決できないものがあれば関数は `false` を返し、呼び出し元は公開 API の
//! `CGEvent::post_to_pid` にフォールバックする。
//!
//! 【補足】このファイルの役割: macOS の非公開フレームワーク SkyLight（WindowServer との通信を担う）の
//! 関数を実行時に探して呼び出す橋渡し層。リンク時に依存せず dlsym で探すので、将来の macOS で関数が
//! 消えてもクラッシュせず「使えない（None/false）」として扱える。主な用途:
//! - PID 宛てイベント送信と認証メッセージ添付（mouse.rs / keyboard.rs / app_pointer.rs から使用）
//! - イベントへのフィールド書き込み（ウィンドウ内座標、整数フィールド）
//! - 操作スペース（Space＝仮想デスクトップ）の照会（windows.rs の SpaceQuery 利用）
//! - 前面に出さずにフォーカス／一時的な前面化と復元（tools/click.rs, browser/setup_ui.rs など）
//! - キーフォーカスの奪取・解放（key_focus_guard.rs）、ウィンドウの HW キャプチャ（capture.rs）
//! PSN（ProcessSerialNumber）は旧 Carbon 時代のプロセス識別子（8 バイト）で、多くの SPI が pid ではなくこれを使う。

use libc::pid_t;
use std::ffi::{c_void, CStr};
use std::os::raw::{c_char, c_int, c_uint};
use std::sync::OnceLock;

// ── Function-pointer typedefs ──────────────────────────────────────────────
// ── 関数ポインターの型定義 ──

/// `void SLEventPostToPid(pid_t, CGEventRef)`
/// （SkyLight の関数: 指定 pid のプロセスへ CGEvent を送る）
type PostToPidFn = unsafe extern "C" fn(pid_t, *mut c_void);

/// `void SLEventSetAuthenticationMessage(CGEventRef, id)`
/// （SkyLight の関数: CGEvent に認証メッセージオブジェクトを添付する）
type SetAuthMsgFn = unsafe extern "C" fn(*mut c_void, *mut c_void);

/// `void CGEventSetWindowLocation(CGEventRef, double x, double y)`
///
/// NOTE: CGPoint on 64-bit ARM/x86 is two f64 values packed consecutively.
/// We pass them as two separate f64 arguments which has identical ABI.
///
/// 注記。64ビットの ARM と x86 における CGPoint は、2個の f64 を連続して格納する。
/// この実装では ABI が同じになるよう、二つの独立した f64 引数として渡す。
type SetWindowLocFn = unsafe extern "C" fn(*mut c_void, f64, f64);

/// `void SLEventSetIntegerValueField(CGEventRef, uint32_t field, int64_t value)`
/// （イベントの整数フィールドに値を書き込む。field は生のフィールド番号）
type SetIntFieldFn = unsafe extern "C" fn(*mut c_void, u32, i64);

/// `uint32_t CGSMainConnectionID(void)`
/// （このプロセスの WindowServer へのメイン接続 ID を返す）
type ConnectionIDFn = unsafe extern "C" fn() -> u32;

/// `uint64_t CGSGetActiveSpace(uint32_t cid)`
/// （接続 ID から、現在アクティブな操作スペース（Space）の ID を返す）
type GetActiveSpaceFn = unsafe extern "C" fn(u32) -> u64;

/// `CFArrayRef SLSCopySpacesForWindows(uint32_t cid, int selector, CFArrayRef windowIDs)`
/// （指定ウィンドウ ID 群が属する Space の ID 配列を返す。selector は対象 Space の種類を表すビットマスク）
type CopySpacesForWindowsFn = unsafe extern "C" fn(u32, i32, *const c_void) -> *mut c_void;

/// `CFStringRef SLSCopyManagedDisplayForWindow(uint32_t cid, uint32_t wid)`
/// （ウィンドウが表示されている管理対象ディスプレイの識別文字列を返す）
type CopyManagedDisplayForWindowFn = unsafe extern "C" fn(u32, u32) -> *mut c_void;

/// `uint64_t SLSManagedDisplayGetCurrentSpace(uint32_t cid, CFStringRef display)`
/// （そのディスプレイで現在表示中の Space の ID を返す）
type ManagedDisplayGetCurrentSpaceFn = unsafe extern "C" fn(u32, *const c_void) -> u64;

// ── NSMenu shortcut activation SPIs ──────────────────────────────────────────
// ── NSMenu のショートカット起動に使う SPI ──

/// `OSStatus SLPSSetFrontProcessWithOptions(const void *psn, uint32_t windowID, uint32_t options)`
/// （プロセスを WindowServer 上の最前面にする。options でウィンドウの扱いを指定）
type SetFrontProcessFn = unsafe extern "C" fn(*const c_void, u32, u32) -> i32;

/// `OSStatus SLSGetWindowOwner(uint32_t cid, uint32_t wid, uint32_t *out_cid)`
/// （ウィンドウを所有している接続 ID を取得する）
type GetWindowOwnerFn = unsafe extern "C" fn(u32, u32, *mut u32) -> i32;

/// `OSStatus SLSGetConnectionPSN(uint32_t cid, void *psn)`
/// （接続 ID から、そのプロセスの PSN を取得する）
type GetConnectionPSNFn = unsafe extern "C" fn(u32, *mut c_void) -> i32;

// ── Focus-without-raise SPIs ──────────────────────────────────────────────────
// ── 前面に出さずにフォーカスする（focus-without-raise）ための SPI ──

/// `OSStatus SLPSPostEventRecordTo(const void *psn, const uint8_t *bytes)`
/// Posts a 248-byte synthetic event record into the target process's Carbon
/// event queue. Build the buffer with bytes[0x04]=0xf8, bytes[0x08]=0x0d,
/// target window id at bytes 0x3c–0x3f (little-endian), focus/defocus marker
/// at bytes[0x8a] (0x01 = focus, 0x02 = defocus), all other bytes zero.
/// （日本語）248 バイトの合成イベントレコードを対象プロセスの Carbon イベントキューに送る。
/// バッファは bytes[0x04]=0xf8、bytes[0x08]=0x0d、対象ウィンドウ ID を bytes 0x3c〜0x3f に
/// リトルエンディアンで、フォーカス／フォーカス解除の印を bytes[0x8a]（0x01=フォーカス、
/// 0x02=解除）に置き、それ以外はすべて 0 にして組み立てる。
type PostEventRecordToFn = unsafe extern "C" fn(*const c_void, *const u8) -> i32;

/// `OSStatus _SLPSGetFrontProcess(void *psn)`
/// Writes the current frontmost process's 8-byte PSN into `psn`.
/// （現在最前面のプロセスの 8 バイトの PSN を `psn` に書き込む）
type GetFrontProcessFn = unsafe extern "C" fn(*mut c_void) -> i32;

/// `OSStatus GetProcessForPID(pid_t, void *psn)`
/// Deprecated but still resolves. Writes the target pid's 8-byte PSN.
/// （非推奨だが今も解決できる。対象 pid の 8 バイトの PSN を書き込む）
type GetProcessForPIDFn = unsafe extern "C" fn(pid_t, *mut c_void) -> i32;

/// Factory: `+[SLSEventAuthenticationMessage messageWithEventRecord:pid:version:]`
/// ObjC send: `(id self, SEL _cmd, void* record, int32 pid, uint32 version) -> id`
/// （ファクトリーメソッド。ObjC のメッセージ送信 objc_msgSend を、この引数並びの
/// 関数型として呼ぶ。可変長引数の objc_msgSend は呼び出しごとに正しい型へキャストして使う必要がある）
type FactoryMsgSendFn = unsafe extern "C" fn(
    *mut c_void, // Class (receiver) （クラス＝受信側）
    *mut c_void, // SEL （セレクター）
    *mut c_void, // SLSEventRecord* （イベントレコードへのポインター）
    c_int,       // pid
    c_uint,      // version （バージョン）
) -> *mut c_void;

// ── Symbol resolution ──────────────────────────────────────────────────────
// ── シンボルの解決 ──

/// Load SkyLight once so all dlsym lookups via RTLD_DEFAULT find it.
///
/// SkyLight を一度読み込み、以降の dlsym が
/// RTLD_DEFAULT 経由でシンボルを見つけられるようにする。
fn ensure_skylight_loaded() {
    static LOADED: OnceLock<()> = OnceLock::new();
    LOADED.get_or_init(|| {
        let path = b"/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight\0";
        unsafe {
            libc::dlopen(
                path.as_ptr() as *const c_char,
                libc::RTLD_LAZY | libc::RTLD_GLOBAL,
            );
        }
    });
}

/// Look up a symbol by name via RTLD_DEFAULT (after loading SkyLight).
/// Returns `None` when the symbol doesn't resolve.
///
/// SkyLight を読み込んだ後、RTLD_DEFAULT を使い、名前に
/// 対応するシンボルを調べる。見つからなければ `None` を返す。
fn find_sym(name: &[u8]) -> Option<*mut c_void> {
    ensure_skylight_loaded();
    let ptr = unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr() as *const c_char) };
    if ptr.is_null() {
        None
    } else {
        Some(ptr)
    }
}

/// Reinterpret a raw symbol pointer as a function pointer of type `T`.
/// Safety: caller guarantees T matches the symbol's actual signature.
///
/// 生のシンボルポインターを `T` 型の関数ポインターとして解釈し直す。
/// T とシンボルの実際のシグネチャーが一致することを呼び出し元が保証する。
unsafe fn as_fn<T: Copy>(ptr: *mut c_void) -> T {
    std::mem::transmute_copy::<*mut c_void, T>(&ptr)
}

// ── Lazily-resolved handles ────────────────────────────────────────────────
// ── 必要になってから解決するハンドル ──

// 【補足】以下の *_fn() はすべて同じパターン: 関数内の static な OnceLock に、初回呼び出し時だけ
// dlsym の結果（Option<関数ポインター>）を保存し、以後はキャッシュを返す。OnceLock はスレッド安全な
// 遅延初期化（Java の「ダブルチェックロッキングによるシングルトン」相当）。
// Space 系は新しい "SLS..." 名を優先し、見つからなければ旧名 "CGS..." を試す。
fn post_to_pid_fn() -> Option<PostToPidFn> {
    static SYM: OnceLock<Option<PostToPidFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"SLEventPostToPid\0").map(|p| unsafe { as_fn(p) }))
}

fn set_auth_msg_fn() -> Option<SetAuthMsgFn> {
    static SYM: OnceLock<Option<SetAuthMsgFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"SLEventSetAuthenticationMessage\0").map(|p| unsafe { as_fn(p) }))
}

fn set_window_loc_fn() -> Option<SetWindowLocFn> {
    static SYM: OnceLock<Option<SetWindowLocFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"CGEventSetWindowLocation\0").map(|p| unsafe { as_fn(p) }))
}

fn set_int_field_fn() -> Option<SetIntFieldFn> {
    static SYM: OnceLock<Option<SetIntFieldFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"SLEventSetIntegerValueField\0").map(|p| unsafe { as_fn(p) }))
}

fn connection_id_fn() -> Option<ConnectionIDFn> {
    static SYM: OnceLock<Option<ConnectionIDFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"CGSMainConnectionID\0").map(|p| unsafe { as_fn(p) }))
}

fn get_active_space_fn() -> Option<GetActiveSpaceFn> {
    static SYM: OnceLock<Option<GetActiveSpaceFn>> = OnceLock::new();
    *SYM.get_or_init(|| {
        find_sym(b"SLSGetActiveSpace\0")
            .or_else(|| find_sym(b"CGSGetActiveSpace\0"))
            .map(|p| unsafe { as_fn(p) })
    })
}

fn copy_spaces_for_windows_fn() -> Option<CopySpacesForWindowsFn> {
    static SYM: OnceLock<Option<CopySpacesForWindowsFn>> = OnceLock::new();
    *SYM.get_or_init(|| {
        find_sym(b"SLSCopySpacesForWindows\0")
            .or_else(|| find_sym(b"CGSCopySpacesForWindows\0"))
            .map(|p| unsafe { as_fn(p) })
    })
}

fn copy_managed_display_for_window_fn() -> Option<CopyManagedDisplayForWindowFn> {
    static SYM: OnceLock<Option<CopyManagedDisplayForWindowFn>> = OnceLock::new();
    *SYM.get_or_init(|| {
        find_sym(b"SLSCopyManagedDisplayForWindow\0")
            .or_else(|| find_sym(b"CGSCopyManagedDisplayForWindow\0"))
            .map(|p| unsafe { as_fn(p) })
    })
}

fn managed_display_get_current_space_fn() -> Option<ManagedDisplayGetCurrentSpaceFn> {
    static SYM: OnceLock<Option<ManagedDisplayGetCurrentSpaceFn>> = OnceLock::new();
    *SYM.get_or_init(|| {
        find_sym(b"SLSManagedDisplayGetCurrentSpace\0")
            .or_else(|| find_sym(b"CGSManagedDisplayGetCurrentSpace\0"))
            .map(|p| unsafe { as_fn(p) })
    })
}

fn factory_msg_send_fn() -> Option<FactoryMsgSendFn> {
    static SYM: OnceLock<Option<FactoryMsgSendFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"objc_msgSend\0").map(|p| unsafe { as_fn(p) }))
}

fn set_front_process_fn() -> Option<SetFrontProcessFn> {
    static SYM: OnceLock<Option<SetFrontProcessFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"SLPSSetFrontProcessWithOptions\0").map(|p| unsafe { as_fn(p) }))
}

fn get_window_owner_fn() -> Option<GetWindowOwnerFn> {
    static SYM: OnceLock<Option<GetWindowOwnerFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"SLSGetWindowOwner\0").map(|p| unsafe { as_fn(p) }))
}

fn get_connection_psn_fn() -> Option<GetConnectionPSNFn> {
    static SYM: OnceLock<Option<GetConnectionPSNFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"SLSGetConnectionPSN\0").map(|p| unsafe { as_fn(p) }))
}

fn post_event_record_to_fn() -> Option<PostEventRecordToFn> {
    static SYM: OnceLock<Option<PostEventRecordToFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"SLPSPostEventRecordTo\0").map(|p| unsafe { as_fn(p) }))
}

fn get_front_process_fn() -> Option<GetFrontProcessFn> {
    static SYM: OnceLock<Option<GetFrontProcessFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"_SLPSGetFrontProcess\0").map(|p| unsafe { as_fn(p) }))
}

fn get_process_for_pid_fn() -> Option<GetProcessForPIDFn> {
    static SYM: OnceLock<Option<GetProcessForPIDFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"GetProcessForPID\0").map(|p| unsafe { as_fn(p) }))
}

/// `true` when `SLEventPostToPid` resolved.
/// （`SLEventPostToPid` が解決できたとき `true`。mouse.rs の送信経路選択に使われる）
pub fn is_available() -> bool {
    post_to_pid_fn().is_some()
}

/// `true` when the focus-without-raise SPIs resolved, including either the
/// modern window-owner PSN lookup or the deprecated pid fallback.
/// （前面に出さずにフォーカスするための SPI 群が解決できたとき `true`。PSN の取得は、
/// 新しいウィンドウ所有者経由の方法か、非推奨の pid 経由のフォールバックのどちらかがあればよい）
pub fn is_focus_without_raise_available() -> bool {
    let has_psn_lookup = (connection_id_fn().is_some()
        && get_window_owner_fn().is_some()
        && get_connection_psn_fn().is_some())
        || get_process_for_pid_fn().is_some();
    get_front_process_fn().is_some() && has_psn_lookup && post_event_record_to_fn().is_some()
}

// ── ObjC runtime helpers ───────────────────────────────────────────────────
// ── Objective-C ランタイムの補助関数 ──

/// Look up an ObjC class by C-string name via `objc_getClass`.
///
/// `objc_getClass` を使い、C 文字列の名前から Objective-C のクラスを取得する。
fn objc_class(name: &CStr) -> *mut c_void {
    type GetClassFn = unsafe extern "C" fn(*const c_char) -> *mut c_void;
    static SYM: OnceLock<Option<GetClassFn>> = OnceLock::new();
    let f = *SYM.get_or_init(|| find_sym(b"objc_getClass\0").map(|p| unsafe { as_fn(p) }));
    match f {
        Some(f) => unsafe { f(name.as_ptr()) },
        None => std::ptr::null_mut(),
    }
}

/// Register / look up an ObjC selector by C-string name via `sel_registerName`.
///
/// `sel_registerName` を使い、C 文字列の
/// 名前から Objective-C のセレクターを登録または取得する。
fn sel_register(name: &CStr) -> *mut c_void {
    type SelRegFn = unsafe extern "C" fn(*const c_char) -> *mut c_void;
    static SYM: OnceLock<Option<SelRegFn>> = OnceLock::new();
    let f = *SYM.get_or_init(|| find_sym(b"sel_registerName\0").map(|p| unsafe { as_fn(p) }));
    match f {
        Some(f) => unsafe { f(name.as_ptr()) },
        None => std::ptr::null_mut(),
    }
}

/// Check an optional class factory before calling `objc_msgSend`.
/// `class_respondsToSelector` checks instances, so it misses `+` factory methods.
///
/// `objc_msgSend` を呼ぶ前に、任意提供のクラスのファクトリーメソッドが
/// 存在するか確認する。`class_respondsToSelector` が調べるのは
/// インスタンスなので、`+` のファクトリーメソッドは検出できない。
fn class_responds_to_selector(cls: *mut c_void, sel: *mut c_void) -> bool {
    if cls.is_null() || sel.is_null() {
        return false;
    }
    type GetClassMethodFn = unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void;
    static SYM: OnceLock<Option<GetClassMethodFn>> = OnceLock::new();
    let f = *SYM.get_or_init(|| find_sym(b"class_getClassMethod\0").map(|p| unsafe { as_fn(p) }));
    match f {
        Some(f) => !unsafe { f(cls, sel) }.is_null(),
        None => false,
    }
}

// ── SLSEventRecord extraction ──────────────────────────────────────────────
// ── SLSEventRecord の取り出し ──

/// Extract the embedded `SLSEventRecord *` from a `CGEvent`.
///
/// Layout of `__CGEvent` (SkyLight ObjC type encodings):
///   `{CFRuntimeBase, uint32_t, SLSEventRecord *}`
/// On 64-bit: CFRuntimeBase=16, uint32=4, 4 bytes pad → record pointer at offset 24.
/// We probe offsets 24, 32, 16 for resilience across OS versions (same as Swift).
///
/// 日本語
/// `CGEvent` に埋め込まれた `SLSEventRecord *` を取り出す。
/// `__CGEvent` の構造（SkyLight の ObjC 型エンコーディング）は `{CFRuntimeBase, uint32_t, SLSEventRecord *}`。
/// 64 ビットでは CFRuntimeBase=16、uint32=4、パディング 4 バイトなので、レコードへのポインターはオフセット 24。
/// OS バージョン差に備え、Swift と同じくオフセット 24, 32, 16 の順に試す。
/// 【補足】非公開構造体のメモリを直接読むため `unsafe`。最初に見つかった非 null の値を返す。
unsafe fn extract_event_record(event_ptr: *mut c_void) -> *mut c_void {
    for &offset in &[24usize, 32, 16] {
        let slot = (event_ptr as *const u8).add(offset).cast::<*mut c_void>();
        let p = std::ptr::read_unaligned(slot);
        if !p.is_null() {
            return p;
        }
    }
    std::ptr::null_mut()
}

// ── Public entry points ────────────────────────────────────────────────────
// ── 公開エントリーポイント ──

/// Post `event_ptr` (raw `CGEventRef`) to `pid` via `SLEventPostToPid`.
///
/// `attach_auth_message`: pass `true` for keyboard events (Chromium path),
/// `false` for mouse events (see Swift doc comment on `postToPid`).
///
/// Returns `true` when `SLEventPostToPid` resolved and the post was attempted.
/// Returns `false` when the SPI is absent — caller falls back to `CGEvent::post_to_pid`.
///
/// 日本語
/// 生の `CGEventRef` である `event_ptr` を、`SLEventPostToPid` で `pid` へ送る。
///
/// `attach_auth_message`: キーボードイベント（Chromium 向け経路）では `true`、
/// マウスイベントでは `false` を渡す（Swift の `postToPid` のドキュメントコメント参照）。
///
/// `SLEventPostToPid` が解決でき、送信を試みたときは `true` を返す。
/// SPI が無いときは `false` を返し、呼び出し元は `CGEvent::post_to_pid` にフォールバックする。
/// 【補足】認証メッセージの作成に失敗しても、メッセージ無しでそのまま送る（ベストエフォート）。
pub(super) fn post_to_pid(pid: pid_t, event_ptr: *mut c_void, attach_auth_message: bool) -> bool {
    let post_fn = match post_to_pid_fn() {
        Some(f) => f,
        None => return false,
    };

    if attach_auth_message {
        // Build and attach SLSEventAuthenticationMessage.
        //
        // SkyLight factories vary across OS versions. An interned selector
        // does not prove availability; keep missing factories on the plain
        // PID-post path instead of raising an unrecognized-selector exception.
        // 日本語
        // SLSEventAuthenticationMessage を作って添付する。
        //
        // SkyLight のファクトリーは OS バージョンによって異なる。セレクターを登録できても、そのメソッドが
        // 存在する証明にはならない。ファクトリーが無い場合は、認識できないセレクターの例外を起こさずに、
        // 通常の PID 送信の経路を使う。
        let cls = objc_class(c"SLSEventAuthenticationMessage");
        let sel = sel_register(c"messageWithEventRecord:pid:version:");
        let factory = factory_msg_send_fn();

        if class_responds_to_selector(cls, sel) {
            if let Some(factory_fn) = factory {
                let record = unsafe { extract_event_record(event_ptr) };
                if !record.is_null() {
                    let msg = unsafe { factory_fn(cls, sel, record, pid as c_int, 0u32) };
                    if !msg.is_null() {
                        if let Some(set_auth) = set_auth_msg_fn() {
                            unsafe { set_auth(event_ptr, msg) };
                        }
                    }
                }
            }
        }
    }

    unsafe { post_fn(pid, event_ptr) };
    true
}

/// Stamp a window-local `(x, y)` point onto `event_ptr` via the private
/// `CGEventSetWindowLocation` SPI. Returns `true` when the SPI resolved.
/// （非公開 SPI の `CGEventSetWindowLocation` で、ウィンドウ内座標 `(x, y)` を `event_ptr` に
/// 設定する。SPI が解決できたとき `true` を返す）
pub(super) fn set_window_location(event_ptr: *mut c_void, x: f64, y: f64) -> bool {
    match set_window_loc_fn() {
        Some(f) => {
            unsafe { f(event_ptr, x, y) };
            true
        }
        None => false,
    }
}

/// Stamp `value` onto `event_ptr` at raw SkyLight field index `field` via
/// `SLEventSetIntegerValueField`. Returns `false` when SPI absent.
/// （`SLEventSetIntegerValueField` で、SkyLight の生のフィールド番号 `field` に `value` を書き込む。
/// SPI が無いときは `false` を返す）
pub(super) fn set_integer_field(event_ptr: *mut c_void, field: u32, value: i64) -> bool {
    match set_int_field_fn() {
        Some(f) => {
            unsafe { f(event_ptr, field, value) };
            true
        }
        None => false,
    }
}

/// Return the Skylight main connection ID for the current process.
/// （現在のプロセスの SkyLight メイン接続 ID を返す）
pub fn main_connection_id() -> Option<u32> {
    connection_id_fn().map(|f| unsafe { f() })
}

/// Return the current active macOS Space (desktop) ID.
///
/// Uses the private `CGSGetActiveSpace` SPI from SkyLight.  Returns `None`
/// when the symbol is unavailable (future macOS version that removes it).
///
/// （日本語）現在アクティブな macOS の操作スペース（Space＝仮想デスクトップ）の ID を返す。
/// SkyLight の非公開 SPI `CGSGetActiveSpace` を使う。シンボルが使えない場合（将来の macOS で
/// 削除された場合など）は `None` を返す。
pub fn get_active_space() -> Option<u64> {
    let cid = main_connection_id()?;
    nonzero_space_id(get_active_space_fn().map(|f| unsafe { f(cid) }))
}

// 【補足】Space ID 0 は「不明・無効」とみなし None に変換する。
fn nonzero_space_id(space_id: Option<u64>) -> Option<u64> {
    space_id.filter(|id| *id != 0)
}

/// A consistent WindowServer connection and active-Space snapshot for one
/// enumeration. Space membership must be queried one window at a time:
/// `SLSCopySpacesForWindows` returns the set union for its input window list,
/// not a positionally aligned result.
///
/// 日本語
/// 1 回のウィンドウ列挙の間、WindowServer への接続とアクティブな Space を一貫して保持するスナップショット。
/// Space への所属は 1 ウィンドウずつ問い合わせる必要がある。`SLSCopySpacesForWindows` は入力した
/// ウィンドウ一覧全体の Space の和集合を返し、ウィンドウごとの位置対応した結果は返さないため。
/// 【補足】利用側は src/windows.rs（ウィンドウ一覧に Space 情報を付ける処理）。
/// 関数ポインターを事前に取っておくことで、ウィンドウごとのループ内で再解決しない。
pub(crate) struct SpaceQuery {
    connection_id: u32,
    current_space_id: Option<u64>,
    copy_spaces_for_windows: Option<CopySpacesForWindowsFn>,
    copy_managed_display_for_window: Option<CopyManagedDisplayForWindowFn>,
    managed_display_get_current_space: Option<ManagedDisplayGetCurrentSpaceFn>,
}

impl SpaceQuery {
    // 【補足】メイン接続 ID が取れなければ None（SkyLight 自体が使えない）。
    pub(crate) fn new() -> Option<Self> {
        let connection_id = main_connection_id()?;
        let current_space_id =
            nonzero_space_id(get_active_space_fn().map(|f| unsafe { f(connection_id) }));
        Some(Self {
            connection_id,
            current_space_id,
            copy_spaces_for_windows: copy_spaces_for_windows_fn(),
            copy_managed_display_for_window: copy_managed_display_for_window_fn(),
            managed_display_get_current_space: managed_display_get_current_space_fn(),
        })
    }

    pub(crate) fn current_space_id(&self) -> Option<u64> {
        self.current_space_id
    }

    /// Return every Space containing `window_id`.
    /// （`window_id` を含むすべての Space の ID を返す。取得できない・空なら None）
    pub(crate) fn window_space_ids(&self, window_id: u32) -> Option<Vec<u64>> {
        use core_foundation::{
            array::CFArray,
            base::{CFGetTypeID, CFTypeRef, TCFType},
            number::CFNumber,
        };

        // 【補足】手順: (1) ウィンドウ ID を CFNumber にして 1 要素の CFArray を作る →
        // (2) SLSCopySpacesForWindows を呼ぶ（0x7 は対象 Space の種類を表すマスクで、全種類を指定していると
        // 思われる【推測】） → (3) 戻り値の CFArray を Create Rule（所有権を受け取る＝解放責任あり）で包む →
        // (4) 各要素が CFNumber であることを確認して u64 に変換し、0 以外を集める。
        // 想定外の型が混ざっていたら結果全体を信用せず None を返す。
        let copy_spaces = self.copy_spaces_for_windows?;
        let window_number = CFNumber::from(window_id as i64);
        let window_ref = window_number.as_concrete_TypeRef() as *const c_void;
        let windows = CFArray::<CFTypeRef>::from_copyable(&[window_ref]);
        let result_ptr = unsafe {
            copy_spaces(
                self.connection_id,
                0x7,
                windows.as_concrete_TypeRef() as *const c_void,
            )
        };
        if result_ptr.is_null() {
            return None;
        }

        let result: CFArray<CFTypeRef> =
            unsafe { CFArray::wrap_under_create_rule(result_ptr as _) };
        let mut space_ids = Vec::with_capacity(result.len() as usize);
        for item in result.iter() {
            let item = *item;
            if unsafe { CFGetTypeID(item) } != CFNumber::type_id() {
                return None;
            }
            let number = unsafe { CFNumber::wrap_under_get_rule(item as _) };
            let space_id = u64::try_from(number.to_i64()?).ok()?;
            if space_id != 0 {
                space_ids.push(space_id);
            }
        }

        (!space_ids.is_empty()).then_some(space_ids)
    }

    /// Return the active Space on the display WindowServer associates with
    /// `window_id`. This avoids comparing every window against the main
    /// display's active Space when displays use independent Spaces.
    ///
    /// （日本語）WindowServer が `window_id` に関連付けているディスプレイ上のアクティブな Space を返す。
    /// ディスプレイごとに独立した Space を使う設定のとき、すべてのウィンドウをメインディスプレイの
    /// アクティブな Space と比べてしまう誤りを避けるため。
    pub(crate) fn current_space_for_window(&self, window_id: u32) -> Option<u64> {
        use core_foundation::{base::TCFType, string::CFString};

        let copy_display = self.copy_managed_display_for_window?;
        let get_current_space = self.managed_display_get_current_space?;
        let display_ptr = unsafe { copy_display(self.connection_id, window_id) };
        if display_ptr.is_null() {
            return None;
        }
        let display = unsafe { CFString::wrap_under_create_rule(display_ptr as _) };
        nonzero_space_id(Some(unsafe {
            get_current_space(
                self.connection_id,
                display.as_concrete_TypeRef() as *const c_void,
            )
        }))
    }
}

// ── Focus-without-raise ───────────────────────────────────────────────────────
// ── 前面に出さずにフォーカスする（focus-without-raise） ──

/// Activate `target_pid`'s window `target_wid` without raising any windows
/// or triggering Space-follow. Ported from yabai's
/// `window_manager_focus_window_without_raise`.
///
/// Post a target-only synthetic focus record. The user's front app never
/// receives a deactivation notice (#4943). Global foreground and Space stay put.
/// Returns true when the target PSN resolves and the focus post succeeds.
///
/// 日本語
/// `target_pid` のウィンドウ `target_wid` を、どのウィンドウも前面に出さず、Space の切り替えも
/// 起こさずにアクティブにする。yabai の `window_manager_focus_window_without_raise` からの移植。
///
/// 対象だけに合成のフォーカスレコードを送る。ユーザーの最前面アプリは非アクティブ化の通知を
/// 受け取らない（#4943）。全体の最前面と Space はそのまま。
/// 対象の PSN が解決でき、フォーカスの送信が成功したとき true を返す。
/// 【補足】呼び出し元: mouse.rs の prepare_background_pixel_click、document_edit.rs。
pub fn activate_without_raise(target_pid: pid_t, target_wid: u32) -> bool {
    let post_fn = match post_event_record_to_fn() {
        Some(f) => f,
        None => return false,
    };
    let mut target_psn = [0u8; 8];

    if !get_process_psn_for_window(target_wid, target_pid, &mut target_psn) {
        return false;
    }

    // Build the 248-byte event buffer.
    // 248 バイトのイベントバッファを組み立てる。
    let mut buf = [0u8; 0xF8];
    buf[0x04] = 0xF8;
    buf[0x08] = 0x0D;
    // Stamp target window id in little-endian at bytes 0x3c–0x3f.
    // 対象ウィンドウ ID をバイト 0x3c〜0x3f にリトルエンディアンで書き込む。
    buf[0x3C] = (target_wid & 0xFF) as u8;
    buf[0x3D] = ((target_wid >> 8) & 0xFF) as u8;
    buf[0x3E] = ((target_wid >> 16) & 0xFF) as u8;
    buf[0x3F] = ((target_wid >> 24) & 0xFF) as u8;

    // Focus only the target.
    // 対象だけをフォーカスする（0x01＝フォーカス）。
    buf[0x8A] = 0x01;
    let focus_ok = unsafe { post_fn(target_psn.as_ptr() as *const c_void, buf.as_ptr()) == 0 };

    focus_ok
}

// ── NSMenu shortcut activation ────────────────────────────────────────────────
// ── NSMenu のショートカット起動 ──

/// Gets the PSN for the process that owns `window_id`.
/// Uses `CGSMainConnectionID` + `SLSGetWindowOwner` + `SLSGetConnectionPSN`.
/// Falls back to `GetProcessForPID(pid)` when the SkyLight path fails.
///
/// （日本語）`window_id` を所有するプロセスの PSN を取得する。
/// `CGSMainConnectionID` + `SLSGetWindowOwner` + `SLSGetConnectionPSN` を使い、
/// SkyLight の経路が失敗したら `GetProcessForPID(pid)` にフォールバックする。
/// 【補足】結果は out_psn（8 バイトの配列への可変参照）に書き込まれ、戻り値は成否。
pub fn get_process_psn_for_window(window_id: u32, pid: libc::pid_t, out_psn: &mut [u8; 8]) -> bool {
    // Try modern path: CGSMainConnectionID → SLSGetWindowOwner → SLSGetConnectionPSN
    // 新しい経路: メイン接続 ID → ウィンドウ所有者の接続 ID → その接続の PSN
    if let (Some(get_owner), Some(get_psn), Some(conn_id_fn)) = (
        get_window_owner_fn(),
        get_connection_psn_fn(),
        connection_id_fn(),
    ) {
        let main_cid = unsafe { conn_id_fn() };
        let mut owner_cid: u32 = 0;
        let ok = unsafe { get_owner(main_cid, window_id, &mut owner_cid) } == 0;
        if ok && owner_cid != 0 {
            let psn_ok = unsafe { get_psn(owner_cid, out_psn.as_mut_ptr() as *mut c_void) } == 0;
            if psn_ok {
                return true;
            }
        }
    }
    // Fallback: GetProcessForPID
    // フォールバック: GetProcessForPID
    if let Some(get_pid_psn) = get_process_for_pid_fn() {
        return unsafe { get_pid_psn(pid, out_psn.as_mut_ptr() as *mut c_void) } == 0;
    }
    false
}

/// Return whether WindowServer currently considers the exact window's process
/// frontmost. Unlike `NSWorkspace.frontmostApplication`, this query does not
/// depend on the caller's AppKit run loop processing an activation update.
///
/// 指定したウィンドウのプロセスを WindowServer が現時点で最前面と認識して
/// いるかを返す。`NSWorkspace.frontmostApplication` と異なり、呼び出し元
/// の AppKit のランループがアクティブ化の通知を処理するまで待つ必要がない。
pub fn front_process_matches(target_pid: libc::pid_t, target_wid: u32) -> Option<bool> {
    let get_front = get_front_process_fn()?;
    let mut front_psn = [0u8; 8];
    if unsafe { get_front(front_psn.as_mut_ptr() as *mut c_void) } != 0 {
        return None;
    }
    let mut target_psn = [0u8; 8];
    if !get_process_psn_for_window(target_wid, target_pid, &mut target_psn) {
        return None;
    }
    Some(front_psn == target_psn)
}

/// Prime AppKit's application-active state without making the process frontmost.
/// This notification precedes input; it must never replay an unconfirmed action.
///
/// （日本語）プロセスを最前面にせずに、AppKit 上の「アプリがアクティブ」状態を準備する。
/// この通知は入力より前に送るもので、確認されていない操作を再実行してはならない。
/// 【補足】呼び出し元は src/tools/paste.rs, src/tools/hotkey.rs。手順:
///   1. キーボード入力先として妥当なウィンドウか検証（ax::exact_target）。
///   2. app_focus::prepare が必要な準備（なし／キーフォーカス返却／アクティブ化）を判定し、
///      post_focus_preparation で通知を送る。送った場合は true。
///   3. 送った場合は 100ms 待ち、もう一度検証してから呼び出し元がキーを送る。
pub(crate) fn prepare_background_keyboard(pid: pid_t, window_id: u32) -> anyhow::Result<()> {
    crate::ax::exact_target::validate_keyboard_target(pid, window_id)?;
    let sent = super::app_focus::prepare(pid, window_id, |preparation| {
        post_focus_preparation(pid, window_id, preparation)
    })?;
    // PID posts are asynchronous. Let AppKit consume the notification before
    // validating its current first responder and sending the requested keys.
    // PID 宛ての送信は非同期。AppKit が通知を処理するのを待ってから、現在のファーストレスポンダーを
    // 検証し、要求されたキーを送る。
    if sent {
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    crate::ax::exact_target::validate_keyboard_target(pid, window_id)
}

// 【補足】prepare_background_keyboard のポインター（クリック等）版。core の decide_background_input で
// 「このウィンドウへバックグラウンドのポインター操作をしてよいか」を判定し、拒否なら理由付きのエラーにする。
// 呼び出し元は src/input/app_pointer.rs。準備通知の前後で 2 回検証する点はキーボード版と同じ。
pub(crate) fn prepare_background_pointer(pid: pid_t, window_id: u32) -> anyhow::Result<()> {
    use cua_driver_core::background_input::{
        decide_background_input, BackgroundAction, BackgroundInputDecision, ExactWindowTarget,
    };
    let validate = || -> anyhow::Result<()> {
        match decide_background_input(
            ExactWindowTarget { pid, window_id },
            &crate::ax::exact_target::gather_background_facts(pid, window_id, None),
            BackgroundAction::WindowPointer,
        ) {
            BackgroundInputDecision::Execute { .. } => Ok(()),
            BackgroundInputDecision::Refuse(refusal) => {
                anyhow::bail!("{}: {}", refusal.code, refusal.reason)
            }
        }
    };
    validate()?;
    if super::app_focus::prepare(pid, window_id, |preparation| {
        post_focus_preparation(pid, window_id, preparation)
    })? {
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    validate()
}

// 【補足】WindowServer 上でキーフォーカスを持っているプロセスが、指定ウィンドウのプロセスと
// 同じかどうか。判定できなければ None。src/input/app_focus.rs の prepare() から使われる。
pub(super) fn key_focus_matches(pid: pid_t, window_id: u32) -> Option<bool> {
    type GetKeyFocus = unsafe extern "C" fn(*mut c_void, *mut u8) -> i32;
    static GET: OnceLock<Option<GetKeyFocus>> = OnceLock::new();
    let get =
        (*GET.get_or_init(|| find_sym(b"SLPSGetKeyFocusProcess\0").map(|p| unsafe { as_fn(p) })))?;
    let mut target = [0u8; 8];
    let mut focused = [0u8; 8];
    let mut flag = 0u8;
    if !get_process_psn_for_window(window_id, pid, &mut target)
        || unsafe { get(focused.as_mut_ptr() as *mut c_void, &mut flag) } != 0
    {
        return None;
    }
    Some(focused == target)
}

// 【補足】app_focus::prepare から渡された準備内容（Preparation）に応じて、対象アプリへ通知を送る。
//   1. 対象ウィンドウの PSN を取得。
//   2. app_pointer::focus_events で通知イベントを作り、対象 pid に送る。
//   3. キーウィンドウ化のレコード（0x01 と 0x02 の 2 種）を対象 PSN にだけ送る。
// WindowServer の最前面プロセスは変えないので、ユーザーの入力は奪わない。
fn post_focus_preparation(
    pid: pid_t,
    window_id: u32,
    preparation: super::app_focus::Preparation,
) -> anyhow::Result<()> {
    let post = post_event_record_to_fn()
        .ok_or_else(|| anyhow::anyhow!("background key-window record transport unavailable"))?;
    let mut target_psn = [0u8; 8];
    if !get_process_psn_for_window(window_id, pid, &mut target_psn) {
        anyhow::bail!("background key-window target PSN unavailable");
    }
    let events = super::app_pointer::focus_events(preparation, window_id)?;
    for event in &events {
        super::app_pointer::post(pid, event);
    }
    // AppKit activation alone leaves keyWindow unset. Address only the native
    // target window; changing WindowServer's front process would take user input.
    // AppKit のアクティブ化だけでは keyWindow が未設定のまま。ネイティブの対象ウィンドウだけを
    // 宛先にする。WindowServer の最前面プロセスを変えると、ユーザーの入力を奪ってしまうため。
    for kind in [0x01, 0x02] {
        let record = make_key_window_record(window_id, kind);
        if unsafe { post(target_psn.as_ptr() as *const c_void, record.as_ptr()) } != 0 {
            anyhow::bail!("background key-window record was rejected");
        }
    }
    Ok(())
}

/// Make `target_pid` and `target_wid` WindowServer-frontmost and leave them
/// there. Unlike [`with_foreground_assist`], this deliberately does not save or
/// restore the previous process. It is the persistent counterpart required by
/// focus-proxy surfaces whose input channel is armed only while genuinely
/// frontmost.
///
/// Returns `true` only when the target PSN resolved and WindowServer accepted
/// `SLPSSetFrontProcessWithOptions`.
///
/// 日本語
/// `target_pid` と `target_wid` を WindowServer 上の最前面にし、そのままにする。
/// [`with_foreground_assist`] と異なり、意図的に前のプロセスを保存・復元しない。本当に最前面に
/// あるときだけ入力チャネルが有効になる「フォーカス代理」型の画面のための、永続版の前面化である。
///
/// 対象の PSN が解決でき、WindowServer が `SLPSSetFrontProcessWithOptions` を受け付けた場合にだけ `true`。
/// 【補足】呼び出し元は src/tools/bring_to_front.rs, src/input/interactive.rs。
/// note_intentional_activation で「ドライバー自身が意図したアクティブ化」と記録し、
/// window_change_detector や key_focus_guard がこれを対象アプリの勝手なアクティブ化と誤認しないようにする。
pub fn set_front_process_persistently(target_pid: libc::pid_t, target_wid: u32) -> bool {
    crate::window_change_detector::note_intentional_activation();
    let Some(set_front) = set_front_process_fn() else {
        return false;
    };
    let mut target_psn = [0u8; 8];
    if !get_process_psn_for_window(target_wid, target_pid, &mut target_psn) {
        return false;
    }

    // kCPSNoWindows = 0x400. Supplying the exact target window still makes
    // that window's process frontmost while avoiding a broad all-window raise.
    // kCPSNoWindows = 0x400。対象ウィンドウを正確に指定することで、そのウィンドウのプロセスを
    // 最前面にしつつ、全ウィンドウをまとめて前面に出す動作は避ける。
    unsafe { set_front(target_psn.as_ptr() as *const c_void, target_wid, 0x400) == 0 }
}

// 【補足】キーウィンドウ化用の 248 バイト（0xF8）のイベントレコードを作る。
// [0x04]=0xF8（レコード長）、[0x08]=種類（0x01 / 0x02 の組で送る）、[0x3A]=0x10、
// [0x3C..0x40]=ウィンドウ ID（リトルエンディアン）、[0x20..0x30]=0xFF で埋める。
// 各バイトの意味は yabai 等の既存ツールに倣った値と思われる【推測】。
fn make_key_window_record(window_id: u32, event_kind: u8) -> [u8; 0xF8] {
    let mut record = [0u8; 0xF8];
    record[0x04] = 0xF8;
    record[0x08] = event_kind;
    record[0x3A] = 0x10;
    record[0x3C..0x40].copy_from_slice(&window_id.to_le_bytes());
    record[0x20..0x30].fill(0xFF);
    record
}

/// Make one exact application window native-key and frontmost.
///
/// Accessibility's `AXFocusedWindow` can change without AppKit making the
/// corresponding `NSWindow` key. Native menu validation observes the latter,
/// so focus-sensitive commands remain disabled in that split state. This is
/// the bounded exact-window sequence used by established macOS window tools:
/// mark the front-process request as user generated, synthesize the paired
/// make-key records for the requested WindowServer id, then let the caller
/// raise the matching AX window. No other application window is addressed.
///
/// 日本語
/// アプリケーションの特定のウィンドウ 1 つを、ネイティブのキーウィンドウかつ最前面にする。
///
/// アクセシビリティの `AXFocusedWindow` は、AppKit が対応する `NSWindow` をキーにしないまま
/// 変わることがある。ネイティブのメニュー検証が見るのは後者なので、その食い違った状態では
/// フォーカスに依存するコマンドが無効のままになる。これは既存の macOS ウィンドウツールが使う、
/// 範囲を限定した手順である: 前面化要求をユーザー操作によるものとして印を付け、指定した
/// WindowServer の ID に対するキーウィンドウ化レコードの組を合成し、最後に呼び出し元が
/// 対応する AX ウィンドウを前面に出す。他のウィンドウは一切対象にしない。
/// 【補足】呼び出し元は src/tools/invoke_menu.rs、key_focus_guard.rs、下の with_foreground_* 関数。
pub fn make_exact_window_key(target_pid: libc::pid_t, target_wid: u32) -> bool {
    let Some(set_front) = set_front_process_fn() else {
        return false;
    };
    let Some(post) = post_event_record_to_fn() else {
        return false;
    };
    let mut target_psn = [0u8; 8];
    if !get_process_psn_for_window(target_wid, target_pid, &mut target_psn) {
        return false;
    }

    // kCPSUserGenerated = 0x200. Unlike kCPSNoWindows, this permits AppKit to
    // establish the requested native key window before it validates NSMenu.
    // kCPSUserGenerated = 0x200。kCPSNoWindows と異なり、AppKit が NSMenu を検証する前に、
    // 要求されたネイティブのキーウィンドウを確立できる。
    if unsafe { set_front(target_psn.as_ptr() as *const c_void, target_wid, 0x200) } != 0 {
        return false;
    }
    for event_kind in [0x01, 0x02] {
        let record = make_key_window_record(target_wid, event_kind);
        if unsafe { post(target_psn.as_ptr() as *const c_void, record.as_ptr()) } != 0 {
            return false;
        }
    }
    true
}

/// Tool-agnostic foreground-assist: briefly front `window_id`, wait for the
/// activation to actually land, run `body` (which posts the synthetic input),
/// then restore the prior frontmost process.
///
/// This is the `delivery_mode:"foreground"` rung of the best-effort-background
/// ladder, shared by `type_text` and `click`. Reached only when the agent has
/// seen the background rungs fail (clicks) or the field is unverifiable +
/// focus-sensitive (Catalyst typing).
///
/// ## Why this does not delegate to [`with_menu_shortcut_activation`]
///
/// It used to. That helper posts `set_front` and calls `action` immediately,
/// which is correct for its own purpose: NSMenu key dispatch only needs the key
/// event *enqueued* in the target's run-loop queue, so first-responder identity
/// is irrelevant and the sub-millisecond front → act → restore is a feature.
///
/// Input delivery has the opposite requirement. `set_front` is asynchronous, so
/// running the body straight away means the body's `AXFocused` write races
/// AppKit's own activation. AppKit wins: when activation completes it installs
/// the window's remembered first responder and clobbers the write. The
/// keystrokes then land wherever the app chose — for a Catalyst app such as
/// WhatsApp, the message list rather than the composer, which silently scrolls
/// the transcript instead of typing.
///
/// So this waits for the activation to be observable before running `body`, the
/// same ordering [`with_foreground_hid_activation`] already relies on. The wait
/// is a bounded poll rather than a fixed sleep: an app that activates in 10 ms
/// pays 10 ms, and a slow Catalyst/RDP surface still gets its full budget.
///
/// Returns `Ok(true)` when the brief activation happened, `Ok(false)` when the
/// fronting SPIs are unavailable (the body still ran, just without a front).
///
/// 日本語
/// ツールに依存しないフォアグラウンド補助: `window_id` を一時的に前面に出し、アクティブ化が実際に
/// 反映されるのを待ってから `body`（合成入力を送る処理）を実行し、その後で元の最前面プロセスに戻す。
///
/// これは「できる限りバックグラウンドで」という段階的な方針のうち `delivery_mode:"foreground"` の段で、
/// `type_text` と `click` が共有する。エージェントがバックグラウンドの段で失敗を確認した場合（クリック）、
/// または入力欄が検証できずフォーカスに依存する場合（Catalyst での入力）にだけ使われる。
///
/// ## なぜ [`with_menu_shortcut_activation`] に処理を委ねないのか
///
/// 以前は委ねていた。あちらの関数は `set_front` を送ってすぐ `action` を呼ぶ。これは本来の目的には
/// 正しい。NSMenu のキー処理では、キーイベントが対象のランループのキューに*入って*いればよく、
/// ファーストレスポンダーが誰かは関係ないので、1ms 未満で 前面化 → 実行 → 復元 できるのは利点になる。
///
/// 入力の配送では要件が逆になる。`set_front` は非同期なので、すぐ body を実行すると、body の
/// `AXFocused` の書き込みが AppKit 自身のアクティブ化と競合する。勝つのは AppKit で、アクティブ化が
/// 終わるとウィンドウが記憶していたファーストレスポンダーを設定し直し、書き込みを上書きする。
/// するとキー入力はアプリが選んだ場所に入る。WhatsApp のような Catalyst アプリでは入力欄ではなく
/// メッセージ一覧に入り、文字入力の代わりに会話履歴が黙ってスクロールされる。
///
/// そのため、body を実行する前にアクティブ化が観測できるまで待つ。[`with_foreground_hid_activation`] が
/// 既に前提にしている順序と同じである。待機は固定の sleep ではなく上限付きのポーリングで、10ms で
/// アクティブになるアプリは 10ms だけ待ち、遅い Catalyst/RDP の画面でも上限まで待てる。
///
/// 一時的なアクティブ化が行われたら `Ok(true)`、前面化の SPI が使えない場合は `Ok(false)`
/// （その場合も body は前面化無しで実行される）。
/// 【補足】`impl FnOnce() -> anyhow::Result<()>` は「1 回だけ呼べる、Result を返すクロージャー」。
/// 呼び出し元は src/tools/click.rs、src/browser/setup_ui.rs など。body が失敗しても元のプロセスへの復元は行う。
pub fn with_foreground_assist(
    target_pid: libc::pid_t,
    target_wid: u32,
    body: impl FnOnce() -> anyhow::Result<()>,
) -> anyhow::Result<bool> {
    crate::window_change_detector::note_intentional_activation();
    let set_front = match set_front_process_fn() {
        Some(f) => f,
        None => {
            // SPIs unavailable — run body anyway without activation.
            // SPI が使えない — アクティブ化無しで body をそのまま実行する。
            body()?;
            return Ok(false);
        }
    };

    let mut prev_psn = [0u8; 8];
    let prev_ok = get_front_process_fn()
        .map(|f| unsafe { f(prev_psn.as_mut_ptr() as *mut c_void) } == 0)
        .unwrap_or(false);

    let mut target_psn = [0u8; 8];
    if !get_process_psn_for_window(target_wid, target_pid, &mut target_psn) {
        body()?;
        return Ok(false);
    }

    unsafe { set_front(target_psn.as_ptr() as *const c_void, target_wid, 0x400) };
    // `set_front` moves WindowServer's front process but does not make the
    // target's NSWindow key, and AppKit installs a first responder only for a
    // key window. Without this the app is "frontmost" to WindowServer while
    // remaining, from AppKit's point of view, unfocused — so the AXFocused
    // write in the body has no responder chain to attach to.
    // `set_front` は WindowServer の最前面プロセスを移すが、対象の NSWindow をキーにはしない。
    // そして AppKit はキーウィンドウにしかファーストレスポンダーを設定しない。これが無いと、
    // WindowServer から見れば「最前面」でも AppKit から見ればフォーカスの無い状態のままになり、
    // body の AXFocused の書き込みが結び付くレスポンダーチェーンが存在しない。
    make_exact_window_key(target_pid, target_wid);
    await_window_focused(target_pid, target_wid);

    let result = body();

    if prev_ok {
        unsafe { set_front(prev_psn.as_ptr() as *const c_void, 0, 0x400) };
    }

    result?;
    Ok(true)
}

/// Upper bound on how long [`with_foreground_assist`] waits for a requested
/// activation to become observable. Chosen to cover a Catalyst app's activation
/// plus key-window install; past this the caller proceeds anyway so a stubborn
/// target degrades to the old behavior instead of hanging.
///
/// [`with_foreground_assist`] が、要求したアクティブ化を観測できるまで待つ時間の上限。
/// Catalyst アプリのアクティブ化とキーウィンドウの設定に足りる時間を取る。上限を
/// 過ぎたら処理を進めるため、応答しにくい対象でも待ち続けることなく従来の動作に戻る。
const ACTIVATION_WAIT_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(400);

/// Poll interval for [`await_window_focused`]. Short enough that a fast native
/// app pays roughly one tick, long enough not to spin on the WindowServer.
///
/// [`await_window_focused`] のポーリング間隔。応答の速いネイティブアプリではおよそ1回分の
/// 待ち時間ですみ、WindowServer に対してビジーループを起こさない程度の長さにする。
const ACTIVATION_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_millis(10);

/// Block until `target_wid` is the application's focused AX window, or the
/// timeout expires. Returns whether that state was observed.
///
/// The predicate is deliberately `AXFocusedWindow` and not
/// `NSWorkspace.frontmostApplication`. The latter does not observe a
/// SkyLight-level front-process change at all: polling it every 15ms across a
/// full foreground `type_text` against WhatsApp showed zero transitions while
/// the target was demonstrably being fronted, so a frontmost-based wait always
/// burns its whole timeout and never actually gates on anything. `AXFocusedWindow`
/// is the same proof [`preserves_exact_existing_focus`] already trusts to decide
/// whether a window is focused.
///
/// A `false` return is not fatal: the caller proceeds with delivery regardless,
/// because a target that never reports focus is exactly the case the pre-existing
/// best-effort contract already covered.
///
/// 日本語
/// `target_wid` がアプリのフォーカス中の AX ウィンドウになるか、タイムアウトするまで待つ。
/// その状態を観測できたかどうかを返す。
///
/// 判定条件には意図的に `NSWorkspace.frontmostApplication` ではなく `AXFocusedWindow` を使う。前者は
/// SkyLight レベルの最前面プロセスの変化を全く観測しない。WhatsApp に対するフォアグラウンドの
/// `type_text` の間ずっと 15ms ごとに調べても、対象が実際に前面化されているのに変化はゼロだった。
/// つまり最前面を基準にした待機は常にタイムアウトまで待ち、何の判定にもならない。`AXFocusedWindow` は、
/// [`preserves_exact_existing_focus`] がウィンドウのフォーカス判定に既に使っているのと同じ根拠である。
///
/// `false` が返っても致命的ではない。呼び出し元はそのまま配送を続ける。フォーカスを報告しない
/// 対象こそ、従来のベストエフォートの取り決めが既に想定していたケースだからである。
fn await_window_focused(pid: libc::pid_t, window_id: u32) -> bool {
    let deadline = std::time::Instant::now() + ACTIVATION_WAIT_TIMEOUT;
    loop {
        if crate::ax::bindings::focused_window_id_of_pid(pid) == Some(window_id) {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(ACTIVATION_POLL_INTERVAL);
    }
}

/// Activate an exact target window for a global HID keyboard action.
///
/// Unlike [`with_menu_shortcut_activation`], this helper must not run `action`
/// when the private foreground SPI is unavailable: a global HID event has no
/// pid addressing and would otherwise land in whichever application is
/// currently frontmost. The short settles keep the target frontmost until
/// WindowServer has routed both sides of the key chord, then restore the prior
/// process even when the action fails.
///
/// 日本語
/// グローバル HID のキーボード操作のために、指定した対象ウィンドウをアクティブにする。
///
/// [`with_menu_shortcut_activation`] と異なり、非公開の前面化 SPI が使えないときは `action` を
/// 実行してはならない。グローバル HID イベントには pid の宛先が無く、そうしないと今たまたま最前面に
/// あるアプリに入力されてしまう。短い待機で、WindowServer がキーの組み合わせ（押下と解放の両方）を
/// 振り分け終えるまで対象を最前面に保ち、action が失敗しても元のプロセスに戻す。
/// 【補足】呼び出し元は src/tools/drag.rs や src/input/keyboard.rs 経由のホットキー送信。
/// 手順: 前の最前面 PSN を記録 → 対象 PSN を取得 → 既に対象がキーなら何もせず action →
/// そうでなければ前面化・キーウィンドウ化・フォーカス待ち（失敗なら復元してエラー）→ action → 40ms → 復元。
pub fn with_foreground_hid_activation(
    target_pid: libc::pid_t,
    target_wid: u32,
    action: impl FnOnce() -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    crate::window_change_detector::note_intentional_activation();
    let set_front = set_front_process_fn()
        .ok_or_else(|| anyhow::anyhow!("foreground HID delivery is unavailable"))?;

    let mut prev_psn = [0u8; 8];
    let prev_ok = get_front_process_fn()
        .map(|f| unsafe { f(prev_psn.as_mut_ptr() as *mut c_void) } == 0)
        .unwrap_or(false);

    let mut target_psn = [0u8; 8];
    if !get_process_psn_for_window(target_wid, target_pid, &mut target_psn) {
        anyhow::bail!("could not resolve target window for foreground HID delivery");
    }

    let focused_window_id = crate::ax::bindings::focused_window_id_of_pid(target_pid);
    if preserves_exact_existing_focus(prev_ok, prev_psn, target_psn, focused_window_id, target_wid)
    {
        // Re-activating an already key exact window can clear Chromium's
        // renderer focus even though WindowServer keeps the app frontmost.
        // The AX window proof lets us deliver directly without weakening the
        // exact-window guard or disturbing the current key target.
        // 既にキーになっている対象ウィンドウを再度アクティブにすると、WindowServer がアプリを最前面に
        // 保っていても、Chromium のレンダラーのフォーカスが外れることがある。AX ウィンドウによる確認があれば、
        // 対象ウィンドウのガードを弱めず、現在のキー対象も乱さずに、直接配送できる。
        return action();
    }

    let activated = unsafe { set_front(target_psn.as_ptr() as *const c_void, target_wid, 0x400) };
    if activated != 0 {
        anyhow::bail!("WindowServer rejected foreground HID activation");
    }

    make_exact_window_key(target_pid, target_wid);
    if !await_window_focused(target_pid, target_wid) {
        if prev_ok {
            unsafe { set_front(prev_psn.as_ptr() as *const c_void, 0, 0x400) };
        }
        anyhow::bail!("exact target window did not become focused for foreground HID delivery");
    }

    let result = action();
    std::thread::sleep(std::time::Duration::from_millis(40));

    if prev_ok {
        unsafe { set_front(prev_psn.as_ptr() as *const c_void, 0, 0x400) };
    }

    result
}

// 【補足】「何もしなくても既に正しい状態か」を判定する純粋関数（テストあり）。
// 前の最前面プロセスが分かっていて、それが対象と同じ PSN で、かつ AX 上のフォーカスウィンドウが
// 対象ウィンドウそのものである場合だけ true。1 つでも不確かなら false（＝通常の前面化手順を踏む）。
fn preserves_exact_existing_focus(
    previous_process_known: bool,
    previous_psn: [u8; 8],
    target_psn: [u8; 8],
    focused_window_id: Option<u32>,
    target_window_id: u32,
) -> bool {
    previous_process_known
        && previous_psn == target_psn
        && focused_window_id == Some(target_window_id)
}

/// Activate `target_pid`'s window `target_wid` for NSMenu key dispatch, run `action`,
/// then immediately restore the prior frontmost process.
///
/// The entire activate → action → restore sequence is < 1 ms — a 5 ms UX monitor
/// never observes the intermediate frontmost state. NSMenu still fires because the
/// key event is already enqueued in the target's run-loop queue before we restore.
///
/// Returns `Ok(true)` when activation succeeded, `Ok(false)` when SPIs unavailable.
///
/// 日本語
/// NSMenu のキー処理のために `target_pid` のウィンドウ `target_wid` をアクティブにして `action` を実行し、
/// すぐに元の最前面プロセスに戻す。
///
/// アクティブ化 → action → 復元 の全体は 1ms 未満で終わり、5ms 間隔の UX 監視でも途中の最前面状態は
/// 観測されない。復元前にキーイベントが対象のランループのキューに入っているので、NSMenu は発火する。
///
/// アクティブ化に成功したら `Ok(true)`、SPI が使えなければ `Ok(false)` を返す。
pub fn with_menu_shortcut_activation(
    target_pid: libc::pid_t,
    target_wid: u32,
    action: impl FnOnce() -> anyhow::Result<()>,
) -> anyhow::Result<bool> {
    crate::window_change_detector::note_intentional_activation();
    let set_front = match set_front_process_fn() {
        Some(f) => f,
        None => {
            // SPIs unavailable — run action anyway without activation.
            // SPI が使えない — アクティブ化無しで action をそのまま実行する。
            action()?;
            return Ok(false);
        }
    };

    // Capture prior frontmost PSN.
    // 現在の最前面プロセスの PSN を記録しておく。
    let mut prev_psn = [0u8; 8];
    let prev_ok = get_front_process_fn()
        .map(|f| unsafe { f(prev_psn.as_mut_ptr() as *mut c_void) } == 0)
        .unwrap_or(false);

    // Resolve target PSN.
    // 対象の PSN を解決する。
    let mut target_psn = [0u8; 8];
    let target_ok = get_process_psn_for_window(target_wid, target_pid, &mut target_psn);
    if !target_ok {
        action()?;
        return Ok(false);
    }

    // Make target WindowServer-frontmost (kCPSNoWindows = 0x400).
    // 対象を WindowServer 上の最前面にする（kCPSNoWindows = 0x400）。
    unsafe { set_front(target_psn.as_ptr() as *const c_void, target_wid, 0x400) };

    // Run action then restore — even if action fails.
    // action を実行してから復元する — action が失敗しても復元する。
    let result = action();

    // Restore prior frontmost (windowID=0, options=0x400).
    // 元の最前面プロセスに戻す（windowID=0, options=0x400）。
    if prev_ok {
        unsafe { set_front(prev_psn.as_ptr() as *const c_void, 0, 0x400) };
    }

    result?;
    Ok(true)
}

// 【補足】テスト。実際の macOS ランタイム（objc_getClass 等）を呼ぶものと、純粋関数を検証するものがある。
#[cfg(test)]
mod tests {
    use super::{
        class_responds_to_selector, make_key_window_record, objc_class,
        preserves_exact_existing_focus, sel_register,
    };

    // 【補足】class_responds_to_selector が「クラスメソッド（+）だけ」を true にすることを確認する。
    // NSString の +stringWithUTF8String: は true、インスタンスメソッドの UTF8String や存在しないセレクター、
    // null のクラス・セレクターは false。認証メッセージのファクトリーが無い OS で例外を起こさないための保証。
    #[test]
    fn class_factory_guard_distinguishes_class_and_instance_methods() {
        let class = objc_class(c"NSString");
        assert!(!class.is_null());
        assert!(class_responds_to_selector(
            class,
            sel_register(c"stringWithUTF8String:")
        ));
        assert!(!class_responds_to_selector(
            class,
            sel_register(c"UTF8String")
        ));
        assert!(!class_responds_to_selector(
            class,
            sel_register(c"qwenMissingFactoryForGuardTest:")
        ));
        assert!(!class_responds_to_selector(
            std::ptr::null_mut(),
            sel_register(c"new")
        ));
        assert!(!class_responds_to_selector(class, std::ptr::null_mut()));
    }

    // 【補足】キーウィンドウ化レコードのバイト配置（長さ、種類、ウィンドウ ID のリトルエンディアン配置、
    // 0xFF の領域）を確認する。ウィンドウ ID 以外の宛先情報を含まないことの検証でもある。
    #[test]
    fn make_key_records_address_only_the_exact_window() {
        let press = make_key_window_record(0x7856_3412, 0x01);
        let release = make_key_window_record(0x7856_3412, 0x02);
        assert_eq!(press.len(), 0xF8);
        assert_eq!(press[0x04], 0xF8);
        assert_eq!(press[0x08], 0x01);
        assert_eq!(release[0x08], 0x02);
        assert_eq!(&press[0x3C..0x40], &[0x12, 0x34, 0x56, 0x78]);
        assert_eq!(press[0x3A], 0x10);
        assert!(press[0x20..0x30].iter().all(|byte| *byte == 0xFF));
    }

    // 【補足】前のプロセス＝対象、かつフォーカスウィンドウ＝対象 のときは再アクティブ化しない（Chromium のフォーカス保護）。
    #[test]
    fn exact_existing_focus_avoids_reactivation() {
        let psn = [1, 2, 3, 4, 5, 6, 7, 8];
        assert!(preserves_exact_existing_focus(true, psn, psn, Some(42), 42));
    }

    // 【補足】前のプロセス不明・別プロセス・別ウィンドウ・フォーカス不明 のいずれかなら、
    // 安全側に倒してガード付きのアクティブ化手順を踏むことを確認する。
    #[test]
    fn process_or_window_uncertainty_requires_guarded_activation() {
        let target = [1, 2, 3, 4, 5, 6, 7, 8];
        let other = [8, 7, 6, 5, 4, 3, 2, 1];
        assert!(!preserves_exact_existing_focus(
            false,
            target,
            target,
            Some(42),
            42
        ));
        assert!(!preserves_exact_existing_focus(
            true,
            other,
            target,
            Some(42),
            42
        ));
        assert!(!preserves_exact_existing_focus(
            true,
            target,
            target,
            Some(41),
            42
        ));
        assert!(!preserves_exact_existing_focus(
            true, target, target, None, 42
        ));
    }
}

// 【補足】SLSHWCaptureWindowList（旧名 CGSHWCaptureWindowList）の関数型。
// 引数は (接続 ID, ウィンドウ ID 配列, 個数, オプション) で、CGImage の CFArray を返す。
type HwCaptureWindowListFn = unsafe extern "C" fn(c_int, *mut u32, c_int, u32) -> *const c_void;

fn hw_capture_window_list_fn() -> Option<HwCaptureWindowListFn> {
    static SYM: OnceLock<Option<HwCaptureWindowListFn>> = OnceLock::new();
    *SYM.get_or_init(|| {
        find_sym(b"SLSHWCaptureWindowList\0")
            .or_else(|| find_sym(b"CGSHWCaptureWindowList\0"))
            .map(|p| unsafe { as_fn(p) })
    })
}

// 【補足】非公開 SPI で 1 ウィンドウの画像を直接キャプチャする。他の Space にある・隠れているウィンドウでも
// 取得できる場合がある。呼び出し元は src/capture.rs。失敗時は None で、呼び出し元が別手段を使う。
pub(crate) fn hw_capture_window(window_id: u32) -> Option<core_graphics::image::CGImage> {
    use core_foundation::{
        array::CFArray,
        base::{CFGetTypeID, CFRetain, CFTypeRef, TCFType},
    };
    use foreign_types::ForeignType;

    extern "C" {
        fn CGImageGetTypeID() -> core_foundation::base::CFTypeID;
    }

    let capture = hw_capture_window_list_fn()?;
    let cid = c_int::try_from(main_connection_id()?).ok()?;
    let mut window = window_id;
    // Ignore global Space clipping and request backing-store (Retina) pixels.
    // 全体の Space によるクリッピングを無視し、バッキングストア（Retina）解像度のピクセルを要求する。
    let images = unsafe { capture(cid, &mut window, 1, (1 << 11) | (1 << 8)) };
    if images.is_null() {
        return None;
    }
    let images: CFArray<CFTypeRef> = unsafe { CFArray::wrap_under_create_rule(images as _) };
    let image = *images.get(0)?;
    if image.is_null() || unsafe { CFGetTypeID(image) } != unsafe { CGImageGetTypeID() } {
        return None;
    }
    // The returned array owns the image; keep an independent retain.
    // 返された配列が画像を所有しているので、画像の参照を別に保持する。
    unsafe {
        CFRetain(image);
        Some(core_graphics::image::CGImage::from_ptr(image as *mut _))
    }
}

// ── Key-focus theft ───────────────────────────────────────────────────────────
// ── キーフォーカスの奪取（key-focus theft） ──
// 【補足】以下は key_focus_guard.rs が使う。メニューを開いたアプリがキーフォーカスを「奪う」仕組みを、
// ID 付きで奪取・解放する SPI。

/// `CGError SLPSStealKeyFocusReturningID(uint32_t cid, uint32_t options, int32_t *theft_id)`
/// （このプロセスの接続でキーフォーカスを奪い、奪取 ID を theft_id に返す）
type StealKeyFocusReturningIdFn = unsafe extern "C" fn(u32, u32, *mut i32) -> i32;

/// `CGError SLPSReleaseKeyFocusWithID(int32_t theft_id)`
/// （奪取 ID を指定してキーフォーカスの奪取を解除する）
type ReleaseKeyFocusWithIdFn = unsafe extern "C" fn(i32) -> i32;

fn steal_key_focus_fn() -> Option<StealKeyFocusReturningIdFn> {
    static SYM: OnceLock<Option<StealKeyFocusReturningIdFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"SLPSStealKeyFocusReturningID\0").map(|p| unsafe { as_fn(p) }))
}

fn release_key_focus_fn() -> Option<ReleaseKeyFocusWithIdFn> {
    static SYM: OnceLock<Option<ReleaseKeyFocusWithIdFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"SLPSReleaseKeyFocusWithID\0").map(|p| unsafe { as_fn(p) }))
}

/// `OSStatus SLPSGetKeyFocusProcess(ProcessSerialNumber *psn, uint32_t *connection)`.
/// Both are out-parameters; the second must be a valid pointer.
/// （キーフォーカスを持つプロセスの PSN と接続を取得する。どちらも出力引数で、2 つ目も有効なポインターが必須）
type GetKeyFocusProcessFn = unsafe extern "C" fn(*mut c_void, *mut c_void) -> i32;

/// `OSStatus GetProcessPID(const ProcessSerialNumber *psn, pid_t *pid)`
/// （PSN から pid を取得する）
type GetProcessPidFn = unsafe extern "C" fn(*const c_void, *mut pid_t) -> i32;

fn get_key_focus_process_fn() -> Option<GetKeyFocusProcessFn> {
    static SYM: OnceLock<Option<GetKeyFocusProcessFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"SLPSGetKeyFocusProcess\0").map(|p| unsafe { as_fn(p) }))
}

fn get_process_pid_fn() -> Option<GetProcessPidFn> {
    static SYM: OnceLock<Option<GetProcessPidFn>> = OnceLock::new();
    *SYM.get_or_init(|| find_sym(b"GetProcessPID\0").map(|p| unsafe { as_fn(p) }))
}

/// The pid of the process WindowServer gives key focus to: normally the
/// frontmost app, or a non-activating panel (Spotlight-like launchers) or a
/// menu that took it.
///
/// WindowServer がキーフォーカスを与えているプロセスの PID。
/// 通常は最前面アプリだが、Spotlight 風のランチャーなどの、アプリを
/// アクティブにしないパネルや、フォーカスを取ったメニューの場合もある。
pub fn key_focus_pid() -> Option<pid_t> {
    let get = get_key_focus_process_fn()?;
    let to_pid = get_process_pid_fn()?;
    let mut psn = [0u8; 8];
    // Room for whatever the second out-parameter holds (a connection id).
    // 2番目の出力引数（接続 ID）を格納する領域。
    let mut second = [0u64; 2];
    let err = unsafe {
        get(
            psn.as_mut_ptr() as *mut c_void,
            second.as_mut_ptr() as *mut c_void,
        )
    };
    if err != 0 || psn == [0u8; 8] {
        return None;
    }
    let mut pid: pid_t = 0;
    if unsafe { to_pid(psn.as_ptr() as *const c_void, &mut pid) } != 0 || pid <= 0 {
        return None;
    }
    Some(pid)
}

/// The pid of the process WindowServer has frontmost now. Unlike
/// `NSWorkspace.frontmostApplication`, this does not wait for the caller's
/// AppKit run loop to process an activation notice, so it sees a background
/// app's self-activation at once.
///
/// WindowServer が現時点で最前面としているプロセスの PID。`NSWorkspace.frontmostApplication` と
/// 異なり、呼び出し元の AppKit のランループがアクティブ化の通知を処理するの
/// を待たないため、バックグラウンドアプリの自己アクティブ化を直ちに捉える。
pub fn front_process_pid() -> Option<pid_t> {
    let get_front = get_front_process_fn()?;
    let to_pid = get_process_pid_fn()?;
    let mut psn = [0u8; 8];
    if unsafe { get_front(psn.as_mut_ptr() as *mut c_void) } != 0 || psn == [0u8; 8] {
        return None;
    }
    let mut pid: pid_t = 0;
    if unsafe { to_pid(psn.as_ptr() as *const c_void, &mut pid) } != 0 || pid <= 0 {
        return None;
    }
    Some(pid)
}

/// Whether the key-focus theft SPIs resolve on this system.
/// （キーフォーカス奪取用の SPI がこのシステムで解決できるかどうか）
pub fn key_focus_theft_available() -> bool {
    steal_key_focus_fn().is_some()
        && release_key_focus_fn().is_some()
        && main_connection_id().is_some()
}

/// Steal key focus for this process's own connection and return the theft id.
///
/// WindowServer numbers thefts from one session-wide counter, so the id tells
/// the caller which id the next theft will get. AppKit uses the same call,
/// with the same options, when it opens a menu in an app that is not active.
///
/// （日本語）このプロセス自身の接続でキーフォーカスを奪い、奪取 ID を返す。
/// WindowServer は奪取に対してセッション全体で 1 つのカウンターから番号を振るので、この ID から
/// 次の奪取が何番になるかが分かる。AppKit も、アクティブでないアプリでメニューを開くとき、
/// 同じオプションで同じ呼び出しを行う。
/// 【補足】0xC80 は AppKit が使うオプション値と同じ。key_focus_guard.rs の release_target_theft から呼ばれる。
pub fn steal_key_focus() -> Option<i32> {
    let steal = steal_key_focus_fn()?;
    let cid = main_connection_id()?;
    let mut id = 0i32;
    let err = unsafe { steal(cid, 0xC80, &mut id) };
    (err == 0 && id != 0).then_some(id)
}

/// Release a key-focus theft by id, whichever connection made it.
/// Returns the CGError (0 on success; 1010 when no such theft is live).
/// （奪取 ID を指定してキーフォーカスの奪取を解除する。どの接続が奪ったものでもよい。
/// CGError を返す: 成功なら 0、その ID の奪取が存在しなければ 1010。SPI が無ければ -1）
pub fn release_key_focus(theft_id: i32) -> i32 {
    match release_key_focus_fn() {
        Some(release) => unsafe { release(theft_id) },
        None => -1,
    }
}

/// 【補足】`pid` のキーウィンドウの ID を返す。まず AX の `AXFocusedWindow` から取得し、
/// 取れなければ、そのプロセスの画面上にある通常レベル（layer 0）のウィンドウのうち最も手前のものを使う。
/// 呼び出し元は key_focus_guard.rs の revert_self_activation。
pub fn key_window_of_pid(pid: pid_t) -> Option<u32> {
    use crate::ax::bindings::{ax_get_window_id, copy_element_attr, AXUIElementCreateApplication};
    let focused = unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() {
            None
        } else {
            let window = copy_element_attr(app, "AXFocusedWindow");
            core_foundation::base::CFRelease(app as _);
            window.and_then(|window| {
                let wid = ax_get_window_id(window);
                core_foundation::base::CFRelease(window as _);
                wid
            })
        }
    };
    focused.or_else(|| {
        crate::windows::visible_windows()
            .into_iter()
            .filter(|w| w.pid == pid && w.layer == 0 && w.is_on_screen)
            .max_by_key(|w| w.z_index)
            .map(|w| w.window_id)
    })
}
