//! Recording callbacks exposed to `cua_driver_core::recording`.
//!
//! Two hooks:
//!  - `app_state_json_for` — produces `app_state.json` bytes for a turn folder.
//!  - `element_window_local_xy` — resolves `element_index` to a click point in
//!    window-local screenshot-pixel coordinates so `click.png` is also written
//!    on UIA/MSAA-indexed clicks (not just pixel-addressed ones).
//!
//! `cua_driver_core::recording` に公開する録画用のコールバック。
//!
//! 次の2つのフックを提供する。
//!  - `app_state_json_for` はターンのフォルダーに収める `app_state.json` の内容をバイト列で生成する。
//!  - `element_window_local_xy` は `element_index` からウィンドウ相対の
//! スクリーンショットのピクセル座標でクリック位置を求める。座標を指定した場合
//! に加え、UIA／MSAA の添字でクリックした場合にも `click.png` が記録される。

// 【補足】このファイルの役割: 操作の「録画」（エージェントの各ターンで何が起きたかを
// フォルダーに保存する機能）のうち、Windows 固有の部分を提供する。
// 呼び出し元は crates/cua-driver-sdk/src/runtime.rs で、OS 共通の録画処理
// （cua_driver_core::recording）に次の関数をコールバックとして渡している。
//   - screenshot_for_recording: ターンごとのスクリーンショット（PNG）
//   - app_state_json_for: アクセシビリティツリーを含む app_state.json
//   - element_window_local_xy: 要素番号クリック時のクリック位置（click.png 用）
// Windows 以外では同名の関数が「何もしない」版に差し替わる（ファイル末尾の
// `#[cfg(not(target_os = "windows"))]` 群）ので、呼び出し側は OS で分岐しなくてよい。

use cua_driver_core::recording::ScreenshotCapture;

#[cfg(target_os = "windows")]
use windows::Win32::Foundation::HWND;

#[cfg(target_os = "windows")]
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;

#[cfg(target_os = "windows")]
use windows::Win32::UI::WindowsAndMessaging::{
    GetLastActivePopup, GetWindowThreadProcessId, IsWindow, IsWindowVisible,
};

/// Resolve the window whose application evidence should be captured. Keep a
/// live explicit HWND so occluded/background turns capture the exact target.
/// When an action closes a modal HWND, fall back to another top-level window
/// owned by the same pid for the post-action application state.
///
/// アプリケーション状態を記録するウィンドウを解決する。明示指定の HWND が
/// 有効なら使い続け、背後にあるウィンドウや隠れたウィンドウもターンの
/// 対象どおりに記録する。操作でモーダルの HWND が閉じたときは、操作後の
/// 状態を同じ PID が所有する別のトップレベルウィンドウから取得する。
// 【補足】判定手順:
// 1. window_id が指定され、そのウィンドウがまだ存在する（IsWindow）なら基本はそれを使う。
//    ただしそのウィンドウが無効化されていて（モーダルダイアログ表示中の典型的な状態）、
//    最後にアクティブだったポップアップが同じ pid の可視ウィンドウなら、ダイアログ側を返す。
//    そうしないと「ダイアログが開いた」結果が録画に写らない。
// 2. window_id がない、または既に閉じられた場合は、pid の最初のトップレベルウィンドウを返す。
// `pid?` の `?` は「None なら即座に None を返す」という早期リターン（Java の null チェック + return に相当）。
#[cfg(target_os = "windows")]
pub fn resolve_window_for_recording(window_id: Option<u64>, pid: Option<i64>) -> Option<u64> {
    if let Some(window_id) = window_id {
        let hwnd = HWND(window_id as *mut _);
        if unsafe { IsWindow(hwnd) }.as_bool() {
            let popup = unsafe { GetLastActivePopup(hwnd) };
            if !unsafe { IsWindowEnabled(hwnd) }.as_bool()
                && popup != hwnd
                && unsafe { IsWindow(popup) }.as_bool()
                && unsafe { IsWindowVisible(popup) }.as_bool()
            {
                let mut popup_pid = 0;
                unsafe { GetWindowThreadProcessId(popup, Some(&mut popup_pid)) };
                if pid.and_then(|value| u32::try_from(value).ok()) == Some(popup_pid) {
                    return Some(popup.0 as u64);
                }
            }
            return Some(window_id);
        }
    }
    let pid = u32::try_from(pid?).ok()?;
    crate::win32::list_windows(Some(pid))
        .first()
        .map(|window| window.hwnd)
}

// 【補足】録画用スクリーンショットを撮る。window_id も pid もなければ画面全体を撮る。
// 撮れなかった場合はエラーにせず、理由の文字列付きの unavailable を返して録画を継続させる
// （target_unavailable: 対象ウィンドウなし、background_occluded: 他のウィンドウに隠れていて
// 正しい画像が得られない、target_minimized: 最小化中、capture_failed: その他の失敗）。
#[cfg(target_os = "windows")]
pub fn screenshot_for_recording(window_id: Option<u64>, pid: Option<i64>) -> ScreenshotCapture {
    if window_id.is_none() && pid.is_none() {
        return crate::capture::screenshot_display_bytes()
            .map(ScreenshotCapture::captured)
            .unwrap_or_else(|_| ScreenshotCapture::unavailable("capture_failed"));
    }
    let Some(hwnd) = resolve_window_for_recording(window_id, pid) else {
        return ScreenshotCapture::unavailable("target_unavailable");
    };
    match crate::capture::screenshot_window_bytes_with_occlusion(hwnd) {
        Ok((_, true)) => ScreenshotCapture::unavailable("background_occluded"),
        Ok((png, false)) => ScreenshotCapture::captured(png),
        Err(error) if error.to_string().contains("minimized window") => {
            ScreenshotCapture::unavailable("target_minimized")
        }
        Err(_) => ScreenshotCapture::unavailable("capture_failed"),
    }
}

// 【補足】対象ウィンドウを解決し、UI ツリーを JSON（バイト列）にして返す。pid がなければ None。
#[cfg(target_os = "windows")]
pub fn app_state_json_for(window_id: Option<u64>, pid: Option<i64>) -> Option<Vec<u8>> {
    let pid = u32::try_from(pid?).ok()?;
    let hwnd = resolve_window_for_recording(window_id, Some(pid.into()))?;
    recording_tree_json(pid, hwnd)
}

// 【補足】COM（Windows のコンポーネント呼び出し基盤。UI Automation は COM 上で動く）を
// このスレッドで初期化し、スコープを抜けるときに必ず CoUninitialize で後始末する RAII 型。
// RAII は「値の破棄（Drop）時に後処理を自動実行する」仕組みで、Java の try-with-resources と
// AutoCloseable に近い。CoInitializeEx は成功（S_OK / 既に同じモードなら S_FALSE）ごとに
// CoUninitialize と対にする必要があるため、成功時だけ Self を返して Drop で 1 回ずつ解放する。
// 既に別モード（STA）で初期化済みのスレッドでは失敗し、None を返して録画をあきらめる。
#[cfg(target_os = "windows")]
struct RecordingApartment;

#[cfg(target_os = "windows")]
impl RecordingApartment {
    fn new() -> Option<Self> {
        use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
        if unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_err() {
            return None;
        }
        Some(Self)
    }
}

#[cfg(target_os = "windows")]
impl Drop for RecordingApartment {
    fn drop(&mut self) {
        unsafe { windows::Win32::System::Com::CoUninitialize() };
    }
}

// 【補足】UI ツリーの走査結果を包み、Drop 時に各ノードが保持する COM オブジェクトへの
// 参照（生ポインタ）を settle_node_bindings で解放する。途中でパニックが起きても解放される。
#[cfg(target_os = "windows")]
struct RecordingTree(crate::uia::UiaTreeResult);

#[cfg(target_os = "windows")]
impl Drop for RecordingTree {
    fn drop(&mut self) {
        crate::uia::settle_node_bindings(&mut self.0.nodes, self.0.backend, false);
    }
}

#[cfg(target_os = "windows")]
fn recording_tree_json(pid: u32, hwnd: u64) -> Option<Vec<u8>> {
    // Declaration order keeps the apartment alive until raw node references drop.
    // 【補足】Rust ではローカル変数は宣言と逆順に破棄される。_apartment を先に宣言すると
    // tree（COM 参照の解放）が先に、COM の終了処理（CoUninitialize）が後に行われる。
    // 逆になると、COM を終了した後で COM オブジェクトを解放することになり、クラッシュの原因になる。
    // 宣言の順序により、ノードの生参照をすべて解放するまでアパートメントを存続させる。
    let _apartment = RecordingApartment::new()?;
    let tree = RecordingTree(unsafe { crate::uia::walk_tree_for_recording(hwnd) });
    let result = &tree.0;
    let element_count = result
        .nodes
        .iter()
        .filter(|n| n.element_index.is_some())
        .count();
    let payload = serde_json::json!({
        "pid": pid,
        "window_id": hwnd,
        "element_count": element_count,
        "tree_markdown": result.tree_markdown,
    });
    serde_json::to_vec_pretty(&payload).ok()
}

// 【補足】要素番号（element_index）でクリックしたときに、クリック位置を録画用の
// ウィンドウ相対座標で返す。SnapshotBinding は「どの get_app_state の結果の何番か」を
// 特定する情報で、BoundElementCache でその時点の要素の中心座標（画面座標）を引く。
#[cfg(target_os = "windows")]
pub fn element_window_local_xy(
    window_id: u64,
    pid: i64,
    element_index: u32,
    binding: &cua_driver_core::element_token::SnapshotBinding,
) -> Option<(f64, f64)> {
    let cache = crate::uia::cache::BoundElementCache::from_binding(binding.clone());
    let pid_u32 = u32::try_from(pid).ok()?;
    let (sx, sy) = cache.get_element_center(pid_u32, window_id, element_index as usize)?;
    // The cached center is in SCREEN coords. Convert to window-local pixel
    // coords by subtracting the window's screen origin (GetWindowRect-equivalent
    // in WindowInfo). Windows captures at logical pixels so no scale factor.
    // キャッシュした中心は画面座標なので、ウィンドウの画面上の原点（WindowInfo
    // 内の GetWindowRect 相当）を引いてウィンドウ相対のピクセル座標にする。
    // Windows のキャプチャーは論理ピクセル単位であり、倍率を掛ける必要はない。
    let wins = crate::win32::list_windows(Some(pid_u32));
    let win = wins.iter().find(|w| w.hwnd == window_id)?;
    Some(((sx - win.x) as f64, (sy - win.y) as f64))
}

// 【補足】ここから下は Windows 以外でコンパイルされる空実装。cargo check / テストを
// macOS・Linux でも通すために、同じシグネチャで None や unsupported_platform を返す。
#[cfg(not(target_os = "windows"))]
pub fn app_state_json_for(_window_id: Option<u64>, _pid: Option<i64>) -> Option<Vec<u8>> {
    None
}
#[cfg(not(target_os = "windows"))]
pub fn resolve_window_for_recording(_window_id: Option<u64>, _pid: Option<i64>) -> Option<u64> {
    None
}
#[cfg(not(target_os = "windows"))]
pub fn screenshot_for_recording(_window_id: Option<u64>, _pid: Option<i64>) -> ScreenshotCapture {
    ScreenshotCapture::unavailable("unsupported_platform")
}
#[cfg(not(target_os = "windows"))]
pub fn element_window_local_xy(
    _window_id: u64,
    _pid: i64,
    _element_index: u32,
    _binding: &cua_driver_core::element_token::SnapshotBinding,
) -> Option<(f64, f64)> {
    None
}

// 【補足】Windows 上でのみ動くテスト。録画処理が COM の初期化/終了を正しく対にし、
// 呼び出し元スレッドの既存の COM 状態（アパートメント）を壊さないことを検証する。
// 録画はツール実行スレッドの上で行われるため、COM の参照数がずれると後続の
// UI Automation 呼び出しが失敗する、という不具合を防ぐのが目的。
#[cfg(all(test, target_os = "windows"))]
mod recording_com_tests {
    use super::*;
    use crate::uia::{UiaBackend, UiaNode, UiaTreeResult};
    use std::ffi::c_void;
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    };
    use windows::core::{IUnknown_Vtbl, GUID, HRESULT};
    use windows::Win32::Foundation::{CO_E_NOTINITIALIZED, E_NOINTERFACE};
    use windows::Win32::System::Com::{
        CoGetApartmentType, CoInitializeEx, CoUninitialize, APTTYPE, APTTYPEQUALIFIER,
        APTTYPEQUALIFIER_IMPLICIT_MTA, APTTYPEQUALIFIER_NONE, COINIT_APARTMENTTHREADED,
        COINIT_MULTITHREADED,
    };

    // 【補足】現在のスレッドの COM アパートメント種別を問い合わせる補助関数。
    fn apartment() -> windows::core::Result<(APTTYPE, APTTYPEQUALIFIER)> {
        let mut kind = APTTYPE::default();
        let mut qualifier = APTTYPEQUALIFIER::default();
        unsafe { CoGetApartmentType(&mut kind, &mut qualifier)? };
        Ok((kind, qualifier))
    }

    fn assert_uninitialized() {
        // Another UIA worker may keep the process MTA alive. That gives this
        // thread an implicit apartment, without a CoInitializeEx reference.
        // 別の UIA ワーカーによってプロセスの MTA が存続する場合がある。そのとき、
        // このスレッドは CoInitializeEx の参照を持たずに暗黙のアパートメントに所属する。
        match apartment() {
            Err(error) => assert_eq!(error.code(), CO_E_NOTINITIALIZED),
            Ok((_, qualifier)) => assert_eq!(qualifier, APTTYPEQUALIFIER_IMPLICIT_MTA),
        }
    }

    // 【補足】新しいスレッドで次の 3 パターンを確認する。
    // 1. COM 未初期化のスレッドで録画 → 終了後も未初期化に戻っている（初期化と終了が対になっている）。
    // 2. 既に MTA で初期化済み → 録画後もアパートメントが変わらない（S_FALSE の分だけ解放）。
    // 3. 既に STA（別モード）で初期化済み → 録画は None を返し、既存の状態を変えない。
    #[test]
    fn recording_worker_balances_com_and_preserves_other_apartments() {
        std::thread::spawn(|| unsafe {
            assert_uninitialized();
            // The unchanged legacy entry demonstrates the old initialization
            // lifetime. HWND 0 exercises native failure without opening a GUI.
            // 変更していない従来の入口で、以前の初期化の有効期間を確かめる。
            // HWND に 0 を使うと GUI を開かずにネイティブ呼び出しの失敗を確認できる。
            let mut legacy = crate::uia::walk_tree(0, None);
            crate::uia::settle_node_bindings(&mut legacy.nodes, legacy.backend, false);
            assert_eq!(apartment().unwrap().1, APTTYPEQUALIFIER_NONE);
            drop(legacy);
            CoUninitialize();
            assert_uninitialized();

            assert!(recording_tree_json(0, 0).is_some());
            assert_uninitialized();

            CoInitializeEx(None, COINIT_MULTITHREADED).ok().unwrap();
            let previous = apartment().unwrap();
            assert!(recording_tree_json(0, 0).is_some());
            assert_eq!(apartment().unwrap(), previous); // S_FALSE was paired once.
                                                        // S_FALSE に対応する後処理は1回行われた。
            CoUninitialize();
            assert_uninitialized();

            CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().unwrap();
            let previous = apartment().unwrap();
            assert!(recording_tree_json(0, 0).is_none()); // Changed mode is rejected.
                                                          // モードが変更されていれば拒否する。
            assert_eq!(apartment().unwrap(), previous);
            CoUninitialize();
            assert_uninitialized();
        })
        .join()
        .unwrap();
    }

    // 【補足】偽の COM オブジェクト。先頭に IUnknown の関数テーブル（vtable）を持つ C 互換の
    // メモリ配置（#[repr(C)]）にして、本物の COM オブジェクトのように Release を呼ばせる。
    // Release が呼ばれた回数と、その時点で COM アパートメントがまだ生きていたかを記録する。
    #[repr(C)]
    struct ReleaseProbe {
        vtable: *const IUnknown_Vtbl,
        releases: Arc<AtomicUsize>,
        live_apartment: Arc<AtomicBool>,
    }

    unsafe extern "system" fn query(
        _: *mut c_void,
        _: *const GUID,
        out: *mut *mut c_void,
    ) -> HRESULT {
        *out = std::ptr::null_mut();
        E_NOINTERFACE
    }
    unsafe extern "system" fn add_ref(_: *mut c_void) -> u32 {
        2
    }
    unsafe extern "system" fn release(ptr: *mut c_void) -> u32 {
        let probe = Box::from_raw(ptr.cast::<ReleaseProbe>());
        probe.live_apartment.store(
            apartment().is_ok_and(|(_, qualifier)| qualifier == APTTYPEQUALIFIER_NONE),
            Ordering::SeqCst,
        );
        probe.releases.fetch_add(1, Ordering::SeqCst);
        0
    }
    static VTABLE: IUnknown_Vtbl = IUnknown_Vtbl {
        QueryInterface: query,
        AddRef: add_ref,
        Release: release,
    };

    // 【補足】テスト用の最小限の UiaNode を作る。actionable なら要素番号 0 を付ける。
    fn node(ptr: usize, actionable: bool) -> UiaNode {
        UiaNode {
            element_index: actionable.then_some(0),
            control_type: "probe".into(),
            name: None,
            value: None,
            automation_id: None,
            help_text: None,
            actions: Vec::new(),
            runtime_id: None,
            enabled: None,
            selected: None,
            element_ptr: ptr,
            center_x: 0,
            center_y: 0,
            rect: None,
            msaa_role: None,
            depth: 0,
            parent_element_index: None,
            in_web_content: false,
        }
    }

    // 【補足】JSON 化の途中でパニック（Java の未検査例外に近い）が起きても、UIA/MSAA の
    // どちらのバックエンドでも全ノードの COM 参照（2 個）が解放され、しかもその解放が
    // COM 終了より前（アパートメントが生きている間）に行われることを確認する。
    #[test]
    fn recording_releases_uia_and_msaa_bindings_before_apartment_on_unwind() {
        std::thread::spawn(|| {
            for backend in [UiaBackend::Uia, UiaBackend::Msaa] {
                let releases = Arc::new(AtomicUsize::new(0));
                let live_apartment = Arc::new(AtomicBool::new(false));
                let nodes = [false, true]
                    .into_iter()
                    .map(|actionable| {
                        // Only IUnknown::Release is called by the real settlement
                        // path; this owned fake has no UIA provider or desktop data.
                        // 実際の後処理が呼ぶのは IUnknown::Release だけ。このテスト用の
                        // 所有オブジェクトには UIA プロバイダーもデスクトップのデータもない。
                        let ptr = Box::into_raw(Box::new(ReleaseProbe {
                            vtable: &VTABLE,
                            releases: releases.clone(),
                            live_apartment: live_apartment.clone(),
                        }));
                        node(ptr as usize, actionable)
                    })
                    .collect();
                let unwound = std::panic::catch_unwind(|| {
                    let _apartment = RecordingApartment::new().unwrap();
                    let _tree = RecordingTree(UiaTreeResult {
                        nodes,
                        backend,
                        tree_markdown: String::new(),
                        complete: true,
                        truncated: false,
                        incomplete_notes: Vec::new(),
                    });
                    panic!("controlled serialization unwind");
                });
                assert!(unwound.is_err());
                assert_eq!(releases.load(Ordering::SeqCst), 2);
                assert!(live_apartment.load(Ordering::SeqCst));
                assert_uninitialized();
            }
        })
        .join()
        .unwrap();
    }
}
