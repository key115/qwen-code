//! macOS window enumeration via CGWindowList APIs.
//!
//! Uses the C-level CGWindowListCopyWindowInfo API which returns a CFArray
//! of CFDictionary objects describing each window.
//!
//! CGWindowList API を使って macOS のウィンドウを列挙する。
//!
//! C API の CGWindowListCopyWindowInfo を使う。各ウィンドウの
//! 情報を表す CFDictionary を要素とする CFArray が返る。

// 【補足】このファイルの役割: macOS の WindowServer からウィンドウ一覧を取得し、
// WindowInfo（ID・所有 pid・アプリ名・タイトル・位置・重なり順・Space 情報）に変換する基盤モジュール。
// 主な呼び出し元:
// - tools/list_windows.rs（ウィンドウ一覧ツール。append_visible_dialogs でダイアログを補う）
// - tools/get_window_state.rs / tools/set_window_frame.rs（resolve_window_owner で所有者確認）
// - window_change_detector.rs / input/skylight.rs（visible_windows で表示中ウィンドウを監視）
// - recording_hooks.rs / cua-driver-sdk の runtime.rs（resolve_main_window_id で代表ウィンドウを選ぶ）
// Space（macOS の「操作スペース」＝仮想デスクトップ）の判定は input/skylight.rs の SpaceQuery に委ねる。
use serde::{Deserialize, Serialize};

// 【補足】ウィンドウの位置と大きさ（グローバル座標、ポイント単位）。
// Serialize/Deserialize の derive により JSON へ変換でき、ツールの応答にそのまま載る。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WindowBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

// 【補足】1 ウィンドウ分の情報。主なフィールドの意味:
// - window_id: CGWindowID（WindowServer が振る番号）。各ツールの window_id 引数はこれ。
// - layer: 0 が通常のアプリウィンドウ。0 以外はメニュー・ツールチップ・Dock などの補助レイヤー。
// - z_index: 値が大きいほど前面（enumerate_windows で前面→背面の列挙順を反転して付ける）。
// - current_space_id / on_current_space / space_ids: Space 情報。取得できない場合は None（不明）。
//   Option<bool> は「true / false / 不明」の 3 状態を表す（Java の Boolean で null を許すのに近い）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WindowInfo {
    pub window_id: u32,
    pub pid: i32,
    pub app_name: String,
    pub title: String,
    pub bounds: WindowBounds,
    pub layer: i32,
    pub z_index: usize,
    pub is_on_screen: bool,
    /// Active Space on the display WindowServer associates with this window.
    /// This can differ between windows when displays use independent Spaces.
    ///
    /// このウィンドウに WindowServer が対応付けたディスプレイで、現在アクティブな操作スペース。
    /// ディスプレイごとに独立した操作スペースを使う場合、ウィンドウごとに異なり得る。
    pub current_space_id: Option<u64>,
    pub on_current_space: Option<bool>,
    pub space_ids: Option<Vec<u64>>,
}

// 【補足】列挙結果と、列挙時点で現在アクティブな Space ID の組。同じスナップショットから
// 両方を得ることで、ウィンドウ一覧と Space 判定の時点ずれを避ける。
pub(crate) struct WindowEnumeration {
    pub(crate) windows: Vec<WindowInfo>,
    pub(crate) current_space_id: Option<u64>,
}

// ── CGWindow option flags ─────────────────────────────────────────────────────
// Apple-canonical kCG* naming preserved to match the public Apple headers — the
// upper-case-globals lint would rename them to KCG_..., which would silently
// shadow the Apple-namespaced constant references in any future code that
// re-introduces them. Mirrors platform-windows::uia/windows_enum.rs which uses
// the same allow for UIA_* constants.
// ── CGWindow のオプションフラグ ── Apple の公開ヘッダーと一致させるため、
// kCG* は Apple 標準の表記を保つ。グローバル定数を大文字にする lint に従って KCG_... に
// 変えると、将来 Apple の定数を再導入したとき、その参照先が意図せず同名の定数に隠れる。
// UIA_* 定数のため同じ lint を許している platform-windows::uia/windows_enum.rs にそろえる。
#[allow(non_upper_case_globals)]
const kCGWindowListExcludeDesktopElements: u32 = 16;
#[allow(non_upper_case_globals)]
const kCGWindowListOptionOnScreenOnly: u32 = 1;
#[allow(non_upper_case_globals)]
const kCGNullWindowID: u32 = 0;

// ── Internal CGWindowInfo parsing ─────────────────────────────────────────────
//
// We use `system_profiler` workaround via `CGWindowListCopyWindowInfo` which
// returns a plist-like structure. The simplest cross-compile-safe approach
// is to dump via `osascript` or use the Objective-C runtime.
//
// For the initial version we use the `core-foundation` crate + direct C linkage.
// ── 内部の CGWindowInfo の解析 ──
//
// `system_profiler` の問題を避けるために、plist に似た構造を
// 返す `CGWindowListCopyWindowInfo` を使う。クロスコンパイルにも対応し
// やすい簡単な方法は、`osascript` で出力するか Objective-C ランタイムを使うこと。
//
// 初版では `core-foundation` クレートと C への直接リンクを使う。

// 【補足】CoreGraphics フレームワークの C 関数を直接宣言して呼ぶ FFI（Java の JNI に相当）。
// 戻り値の CFArrayRef は「Copy」を含む名前の関数なので、呼び出し側が解放責任を持つ
// （Core Foundation の Create/Copy ルール）。enumerate_windows の wrap_under_create_rule がそれを引き受ける。
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGWindowListCopyWindowInfo(
        option: u32,
        relativeToWindow: u32,
    ) -> core_foundation::array::CFArrayRef;
}

/// Enumerate all windows (including off-screen).
///
/// 画面外も含めてすべてのウィンドウを列挙する。
pub fn all_windows() -> Vec<WindowInfo> {
    all_windows_with_space_snapshot().windows
}

pub(crate) fn all_windows_with_space_snapshot() -> WindowEnumeration {
    enumerate_windows(kCGWindowListExcludeDesktopElements, LayerFilter::ZeroOnly)
}

/// Enumerate only on-screen windows.
///
/// 画面に表示されているウィンドウだけを列挙する。
pub fn visible_windows() -> Vec<WindowInfo> {
    visible_windows_with_space_snapshot().windows
}

pub(crate) fn visible_windows_with_space_snapshot() -> WindowEnumeration {
    enumerate_windows(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        LayerFilter::ZeroOnly,
    )
}

/// Enumerate windows on every CGWindow layer, including the accessory layers
/// (`layer != 0`) that [`all_windows`] hides.
///
/// Identity lookup and watched-target lifetime checks must include every layer.
/// Public discovery keeps its filter: surfacing tooltips, the Dock and every
/// NSMenu window would swamp callers. Keeping the layer filter on discovery
/// and off identity lookup is what lets
/// `get_window_state` tell "no such window" apart from "exists, but is not a
/// layer-0 window" (issue #2237).
///
/// [`all_windows`] が非表示にする補助レイヤー（`layer != 0`）も
/// 含め、すべての CGWindow レイヤーのウィンドウを列挙する。
///
/// 識別情報の検索と監視対象の生存確認では全レイヤーを対象とする。一般向けの一覧で
/// ツールチップ、Dock、すべての NSMenu まで公開すると利用側の負担になるため、
/// そちらは絞り込む。これにより `get_window_state` は「そのウィンドウが
/// 存在しない」と「存在するがレイヤー 0 ではない」を区別できる（issue #2237）。
pub(crate) fn all_windows_any_layer() -> Vec<WindowInfo> {
    enumerate_windows(kCGWindowListExcludeDesktopElements, LayerFilter::AnyLayer).windows
}

/// Visible stacking order must come from the on-screen query: the all-window
/// query can report a different order even for rows marked on-screen.
///
/// 表示中の重なり順は画面上のウィンドウを調べる問い合わせから取得する。
/// 全ウィンドウの問い合わせは、表示中と記録された行についても順序が異なる場合がある。
pub(crate) fn visible_windows_any_layer() -> Vec<WindowInfo> {
    enumerate_windows(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        LayerFilter::AnyLayer,
    )
    .windows
}

// 【補足】AX（アクセシビリティ API）で見つけたウィンドウを、CGWindowID に対応付ける。
// AX 側の情報には CGWindowID が含まれないため、同じ pid で位置・サイズ（frame = [x, y, 幅, 高さ]）が
// 誤差 2pt 以内のウィンドウを探す。判定手順:
// 1. frame に NaN/無限大や幅・高さ 0 以下があれば対応付けを諦める（None）。
// 2. 位置・サイズが一致する候補がちょうど 1 つならそれを返す。
// 3. 候補が 0 個または複数なら、タイトル（前後空白を除く）でさらに絞り、ちょうど 1 つの場合だけ返す。
// 曖昧なまま誤ったウィンドウを返すと、別ウィンドウに入力してしまうため、確定できなければ None にする。
// 呼び出し元: ax/bindings.rs。
pub(crate) fn match_ax_window(
    pid: i32,
    title: Option<&str>,
    frame: [f64; 4],
    windows: &[WindowInfo],
) -> Option<u32> {
    const FRAME_TOLERANCE: f64 = 2.0;

    if frame.iter().any(|value| !value.is_finite()) || frame[2] <= 0.0 || frame[3] <= 0.0 {
        return None;
    }

    let matches_frame = |window: &&WindowInfo| {
        window.pid == pid
            && (window.bounds.x - frame[0]).abs() <= FRAME_TOLERANCE
            && (window.bounds.y - frame[1]).abs() <= FRAME_TOLERANCE
            && (window.bounds.width - frame[2]).abs() <= FRAME_TOLERANCE
            && (window.bounds.height - frame[3]).abs() <= FRAME_TOLERANCE
    };
    let candidates: Vec<_> = windows.iter().filter(matches_frame).collect();
    if candidates.len() == 1 {
        return Some(candidates[0].window_id);
    }

    let title = title.map(str::trim).filter(|title| !title.is_empty())?;
    let titled: Vec<_> = candidates
        .into_iter()
        .filter(|window| window.title.trim() == title)
        .collect();
    (titled.len() == 1).then(|| titled[0].window_id)
}

/// Supplement an explicitly requested application's visible AX dialogs only.
/// This is discovery evidence, not authorization for an input route.
///
/// 明示的に指定されたアプリの、表示中の AX ダイアログだけを補う。
/// 発見の根拠にはなるが、入力経路を許可する根拠にはしない。
pub(crate) fn append_visible_dialogs(
    windows: &mut Vec<WindowInfo>,
    pid: i32,
    on_screen_only: bool,
) {
    if !all_windows_any_layer()
        .iter()
        .any(|w| w.pid == pid && w.layer != 0 && w.is_on_screen)
    {
        return;
    }
    let ids = crate::ax::dialogs::dialog_window_ids(pid);
    if ids.is_empty() {
        return;
    }
    let query = crate::input::skylight::SpaceQuery::new();
    // z_index is normalized using the total row count of one CG snapshot.
    // Rebuild the whole PID list so old and new rows use the same scale.
    // z_index は1つの CG スナップショットの総行数で正規化する。
    // 新旧の行で同じ尺度を使うよう、その PID の一覧全体を作り直す。
    *windows = discovered_pid_windows(all_windows_any_layer(), pid, on_screen_only, &ids);
    for window in windows.iter_mut() {
        if let Some(query) = &query {
            let spaces = query.window_space_ids(window.window_id);
            let current = spaces
                .as_ref()
                .and_then(|_| query.current_space_for_window(window.window_id));
            apply_window_space_metadata(window, spaces, current);
        }
    }
}

// 【補足】1 回分のスナップショットから、指定 pid のウィンドウを選び出す（副作用なしでテスト可能）。
// 残す条件: pid が一致し、on_screen_only 指定時は表示中であり、かつ
// レイヤー 0 か「表示中で AX がダイアログと認めた ID（dialog_ids）」のどちらか。
fn discovered_pid_windows(
    snapshot: Vec<WindowInfo>,
    pid: i32,
    on_screen_only: bool,
    dialog_ids: &std::collections::HashSet<u32>,
) -> Vec<WindowInfo> {
    snapshot
        .into_iter()
        .filter(|w| {
            w.pid == pid
                && (!on_screen_only || w.is_on_screen)
                && (w.layer == 0 || (w.is_on_screen && dialog_ids.contains(&w.window_id)))
        })
        .collect()
}

/// Which CGWindow layers an enumeration admits.
///
/// 列挙対象とする CGWindow のレイヤー。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LayerFilter {
    /// Normal application windows — the base discovery list.
    ///
    /// 一般のアプリケーションウィンドウ。標準の一覧で対象とする。
    ZeroOnly,
    /// Every layer, accessory windows included.
    ///
    /// 補助ウィンドウも含む全レイヤー。
    AnyLayer,
}

// 【補足】ウィンドウ列挙の本体。処理手順:
// 1. ZeroOnly のときだけ SpaceQuery を作り、現在の Space ID を取得する（AnyLayer は ID 検索用なので省略）。
// 2. CGWindowListCopyWindowInfo を呼び、各ウィンドウの辞書（CFDictionary）を順に読む。
// 3. 辞書から ID・pid・名前・レイヤー・表示状態・境界を取り出す。型が想定と違う値は既定値（0 や空文字）にする。
// 4. ZeroOnly ならレイヤー 0 以外を除外し、z_index を付けて結果に追加する。
// 5. ZeroOnly なら各ウィンドウに Space 情報を付ける。
// `unsafe` ブロックは C のポインタを直接扱う箇所で、Rust コンパイラが安全性を保証できない部分を明示している。
fn enumerate_windows(options: u32, layers: LayerFilter) -> WindowEnumeration {
    use core_foundation::{
        array::CFArray,
        base::{CFGetTypeID, CFTypeRef, TCFType},
        boolean::CFBoolean,
        dictionary::CFDictionary,
        number::CFNumber,
        string::CFString,
    };
    use std::os::raw::c_void;

    let space_query = (layers == LayerFilter::ZeroOnly)
        .then(crate::input::skylight::SpaceQuery::new)
        .flatten();
    let current_space_id = space_query
        .as_ref()
        .and_then(|query| query.current_space_id());

    let raw_ref = unsafe { CGWindowListCopyWindowInfo(options, kCGNullWindowID) };
    if raw_ref.is_null() {
        return WindowEnumeration {
            windows: vec![],
            current_space_id,
        };
    }

    let raw: CFArray<CFTypeRef> = unsafe { CFArray::wrap_under_create_rule(raw_ref as _) };
    let total = raw.len() as usize;
    let mut results = Vec::new();

    for (idx, item) in raw.iter().enumerate() {
        let item = *item;
        // Each item should be a CFDictionary.
        // 各項目は CFDictionary のはず。
        let dict_type = CFDictionary::<*const c_void, *const c_void>::type_id();
        if unsafe { CFGetTypeID(item) } != dict_type {
            continue;
        }

        let dict: CFDictionary<*const c_void, *const c_void> =
            unsafe { CFDictionary::wrap_under_get_rule(item as _) };

        // Helper: get number from dict by key string.
        // キーの文字列を指定し、辞書から数値を取得する補助関数。
        let get_num = |key: &str| -> i64 {
            let k = CFString::new(key);
            dict.find(k.as_concrete_TypeRef() as *const c_void)
                .and_then(|v| unsafe {
                    let v = *v;
                    if CFGetTypeID(v) == CFNumber::type_id() {
                        CFNumber::wrap_under_get_rule(v as _).to_i64()
                    } else {
                        None
                    }
                })
                .unwrap_or(0)
        };

        let get_str = |key: &str| -> String {
            let k = CFString::new(key);
            dict.find(k.as_concrete_TypeRef() as *const c_void)
                .and_then(|v| unsafe {
                    let v = *v;
                    if CFGetTypeID(v) == CFString::type_id() {
                        Some(CFString::wrap_under_get_rule(v as _).to_string())
                    } else {
                        None
                    }
                })
                .unwrap_or_default()
        };

        let get_bool = |key: &str| -> bool {
            let k = CFString::new(key);
            dict.find(k.as_concrete_TypeRef() as *const c_void)
                .map(|v| unsafe {
                    let v = *v;
                    if CFGetTypeID(v) == CFBoolean::type_id() {
                        bool::from(CFBoolean::wrap_under_get_rule(v as _))
                    } else {
                        false
                    }
                })
                .unwrap_or(false)
        };

        let window_id = get_num("kCGWindowNumber") as u32;
        let pid = get_num("kCGWindowOwnerPID") as i32;
        let app_name = get_str("kCGWindowOwnerName");
        let title = get_str("kCGWindowName");
        let layer = get_num("kCGWindowLayer") as i32;
        let is_on_screen = get_bool("kCGWindowIsOnscreen");

        // Only include layer-0 windows, unless the caller asked for every layer.
        // 全レイヤーを指定されない限り、レイヤー 0 のウィンドウだけを含める。
        if layer != 0 && layers == LayerFilter::ZeroOnly {
            continue;
        }

        // Parse bounds dict.
        // 境界を表す辞書を解析する。
        let bounds = {
            let bk = CFString::new("kCGWindowBounds");
            dict.find(bk.as_concrete_TypeRef() as *const c_void)
                .and_then(|v| unsafe {
                    let v = *v;
                    if CFGetTypeID(v) == CFDictionary::<*const c_void, *const c_void>::type_id() {
                        let bd: CFDictionary<*const c_void, *const c_void> =
                            CFDictionary::wrap_under_get_rule(v as _);
                        let x = get_bounds_num(&bd, "X");
                        let y = get_bounds_num(&bd, "Y");
                        let w = get_bounds_num(&bd, "Width");
                        let h = get_bounds_num(&bd, "Height");
                        Some(WindowBounds {
                            x,
                            y,
                            width: w,
                            height: h,
                        })
                    } else {
                        None
                    }
                })
                .unwrap_or(WindowBounds {
                    x: 0.,
                    y: 0.,
                    width: 0.,
                    height: 0.,
                })
        };

        // z_index: CGWindowList front-to-back → assign reverse index.
        // z_index は、CGWindowList の前面から背面への列挙順を逆向きの添字に変換して割り当てる。
        let z_index = z_index_from_front_to_back(total, idx);

        results.push(WindowInfo {
            window_id,
            pid,
            app_name,
            title,
            bounds,
            layer,
            z_index,
            is_on_screen,
            current_space_id: None,
            on_current_space: None,
            space_ids: None,
        });
    }

    if layers == LayerFilter::ZeroOnly {
        let Some(query) = &space_query else {
            return WindowEnumeration {
                windows: results,
                current_space_id,
            };
        };
        for window in &mut results {
            let space_ids = query.window_space_ids(window.window_id);
            let display_space_id = space_ids
                .as_ref()
                .and_then(|_| query.current_space_for_window(window.window_id));
            apply_window_space_metadata(window, space_ids, display_space_id);
        }
    }

    WindowEnumeration {
        windows: results,
        current_space_id,
    }
}

fn apply_window_space_metadata(
    window: &mut WindowInfo,
    space_ids: Option<Vec<u64>>,
    current_space_id: Option<u64>,
) {
    window.on_current_space = window_on_current_space(space_ids.as_deref(), current_space_id);
    window.current_space_id = current_space_id;
    window.space_ids = space_ids;
}

// 【補足】ウィンドウが現在の Space にあるかを判定する。どちらかが None（不明）なら結果も None。
// `space_ids?` の `?` は Option が None のときにその場で None を返す（Java の null チェックの早期 return に相当）。
fn window_on_current_space(
    space_ids: Option<&[u64]>,
    current_space_id: Option<u64>,
) -> Option<bool> {
    Some(space_ids?.contains(&current_space_id?))
}

// 【補足】例: total=3 のとき、列挙位置 0（最前面）→3、1→2、2→1。値が大きいほど前面になる。
// saturating_sub は 0 未満にならない引き算（アンダーフローで panic しない）。
fn z_index_from_front_to_back(total: usize, position: usize) -> usize {
    total.saturating_sub(position)
}

// 【補足】境界辞書から数値を取り出す。キーが無い・数値でない・NaN/無限大の場合は 0.0 にする。
// NaN 等を残すと JSON に変換できない（serde_json が null にする）ため、有限値に揃えている。
fn get_bounds_num(
    dict: &core_foundation::dictionary::CFDictionary<
        *const std::os::raw::c_void,
        *const std::os::raw::c_void,
    >,
    key: &str,
) -> f64 {
    use core_foundation::{
        base::{CFGetTypeID, TCFType},
        number::CFNumber,
        string::CFString,
    };
    use std::os::raw::c_void;

    let k = CFString::new(key);
    dict.find(k.as_concrete_TypeRef() as *const c_void)
        .and_then(|v| unsafe {
            let v = *v;
            if CFGetTypeID(v) == CFNumber::type_id() {
                CFNumber::wrap_under_get_rule(v as _).to_f64()
            } else {
                None
            }
        })
        .filter(|value| value.is_finite())
        .unwrap_or(0.0)
}

/// Look up a window by its CGWindowID across every layer.
///
/// Returns `None` only when WindowServer has no record of the id at all —
/// which is precisely the "closed or fabricated window_id" signal callers need.
///
/// すべてのレイヤーから CGWindowID でウィンドウを探す。
///
/// WindowServer にその ID の記録が一切ない場合だけ `None` を返す。呼び出し元が
/// 判別したい、閉じたウィンドウまたは実在しない window_id の目印となる。
pub fn window_info_by_id(window_id: u32) -> Option<WindowInfo> {
    all_windows_any_layer()
        .into_iter()
        .find(|w| w.window_id == window_id)
}

// 【補足】1 ウィンドウだけ現在の Space 上にあるかを調べる。capture.rs が「別 Space にあるウィンドウ」
// （Some(false)）を検出して撮影方法を変える判断や、get_window_state.rs の応答に使う。
pub(crate) fn window_on_current_space_by_id(window_id: u32) -> Option<bool> {
    let query = crate::input::skylight::SpaceQuery::new()?;
    let spaces = query.window_space_ids(window_id)?;
    window_on_current_space(Some(&spaces), query.current_space_for_window(window_id))
}

/// Look up a window's bounds by its CGWindowID.
///
/// Returns `None` if the window is not currently known to WindowServer
/// (e.g. it was closed or the window_id is stale).
///
/// CGWindowID を指定してウィンドウの境界を調べる。
///
/// ウィンドウが閉じた、または window_id が古いなど、WindowServer が
/// 現在そのウィンドウを認識していなければ `None` を返す。
pub fn window_bounds_by_id(window_id: u32) -> Option<WindowBounds> {
    window_info_by_id(window_id).map(|w| w.bounds)
}

/// Who owns a requested CGWindowID, as seen by a caller that asked about `pid`.
///
/// `pid` を指定した呼び出し元から見て、要求された CGWindowID を誰が所有するか。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WindowOwner {
    /// The window exists and `pid` owns it.
    ///
    /// ウィンドウが存在し、`pid` が所有している。
    SamePid,
    /// The window exists, but a different process owns it. macOS hosts a
    /// sandboxed app's Open/Save panel in
    /// `com.apple.appkit.xpc.openAndSavePanelService`, so the panel's
    /// CGWindowID belongs to that service and not to the app that opened it
    /// (issue #2237).
    ///
    /// ウィンドウは存在するが、所有者は別のプロセス。macOS はサンドボックス内アプリの
    /// 「開く・保存」パネルを `com.apple.appkit.xpc.openAndSavePanelService` でホストするため、
    /// パネルの CGWindowID の所有者は、開いたアプリではなくこのサービスとなる（issue #2237）。
    ForeignPid {
        owner_pid: i32,
        owner_app_name: String,
    },
    /// WindowServer has no record of the id — closed, stale, or fabricated.
    ///
    /// WindowServer にその ID の記録がない。ウィンドウが
    /// 閉じたか、古い ID または実在しない ID である。
    Unknown,
}

/// Pure form of [`resolve_window_owner`] over an already-enumerated window
/// list, so the ownership decision is testable without a WindowServer.
///
/// 列挙済みのウィンドウ一覧だけを使う、副作用のない [`resolve_window_owner`]。
/// 所有者の判定を WindowServer なしでテストできる。
pub fn resolve_window_owner_in(windows: &[WindowInfo], pid: i32, window_id: u32) -> WindowOwner {
    match windows.iter().find(|w| w.window_id == window_id) {
        None => WindowOwner::Unknown,
        Some(w) if w.pid == pid => WindowOwner::SamePid,
        Some(w) => WindowOwner::ForeignPid {
            owner_pid: w.pid,
            owner_app_name: w.app_name.clone(),
        },
    }
}

/// Resolve whether `pid` really owns `window_id`. Blocking (one CGWindowList
/// enumeration).
///
/// `pid` が実際に `window_id` を所有するかを確認する。
/// CGWindowList を1回列挙するブロッキング処理。
pub fn resolve_window_owner(pid: i32, window_id: u32) -> WindowOwner {
    resolve_window_owner_in(&all_windows_any_layer(), pid, window_id)
}

/// Select the best window_id for a pid.
///
/// 指定 PID に最適な window_id を選ぶ。
// 【補足】選択ルール:
// 1. レイヤー 0 のウィンドウが 1 つもなければエラー。
// 2. 表示中のウィンドウがあれば、z_index が最大（最前面）のものを選ぶ。
// 3. 表示中が無ければ、面積が最大のウィンドウを選ぶ（最小化・別 Space などの場合）。
// 呼び出し元: recording_hooks.rs、cua-driver-sdk/src/runtime.rs（window_id 省略時の既定ウィンドウ決定）。
pub fn resolve_main_window_id(pid: i32) -> anyhow::Result<u32> {
    let windows = all_windows();
    let pid_windows: Vec<&WindowInfo> = windows.iter().filter(|w| w.pid == pid).collect();
    if pid_windows.is_empty() {
        anyhow::bail!("pid {pid} has no windows");
    }
    let mut on_screen: Vec<&&WindowInfo> = pid_windows.iter().filter(|w| w.is_on_screen).collect();
    if !on_screen.is_empty() {
        on_screen.sort_by_key(|window| std::cmp::Reverse(window.z_index));
        return Ok(on_screen[0].window_id);
    }
    let largest = pid_windows.iter().max_by(|a, b| {
        let area_a = a.bounds.width * a.bounds.height;
        let area_b = b.bounds.width * b.bounds.height;
        area_a
            .partial_cmp(&area_b)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(largest.unwrap().window_id)
}

// 【補足】テスト: WindowServer を使わない純粋関数（境界値の解析、z_index、Space 判定、
// AX ウィンドウの対応付け、所有者判定、ダイアログ抽出）を、手組みの WindowInfo で検証する。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】NaN や無限大が来ても 0.0 になり、JSON にしたとき x が数値のままであることを確認する。
    #[test]
    fn window_bounds_keep_finite_values_when_core_foundation_reports_invalid_numbers() {
        use core_foundation::{
            base::TCFType, dictionary::CFDictionary, number::CFNumber, string::CFString,
        };

        for value in [12.5, -50.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let dictionary = CFDictionary::from_CFType_pairs(&[(
                CFString::new("X").as_CFType(),
                CFNumber::from(value).as_CFType(),
            )]);
            let bounds =
                unsafe { CFDictionary::wrap_under_get_rule(dictionary.as_concrete_TypeRef()) };
            let parsed = get_bounds_num(&bounds, "X");
            assert_eq!(parsed, if value.is_finite() { value } else { 0.0 });
            assert_eq!(get_bounds_num(&bounds, "Missing"), 0.0);
            assert!(serde_json::to_value(WindowBounds {
                x: parsed,
                y: 0.0,
                width: 100.0,
                height: 100.0,
            })
            .unwrap()["x"]
                .is_number());
        }
    }

    // 【補足】前面ほど z_index が大きくなる変換になっていることを確認する。
    #[test]
    fn cg_front_to_back_order_normalizes_to_higher_is_frontmost() {
        let indices: Vec<_> = (0..3)
            .map(|position| z_index_from_front_to_back(3, position))
            .collect();
        assert_eq!(indices, vec![3, 2, 1]);
        assert!(indices[0] > indices[2]);
    }

    // 【補足】ウィンドウが複数 Space に属する場合、どれか 1 つが現在の Space なら true になることを確認する。
    #[test]
    fn space_membership_checks_all_spaces_for_a_window() {
        assert_eq!(window_on_current_space(Some(&[2, 4]), Some(4)), Some(true));
        assert_eq!(window_on_current_space(Some(&[2, 4]), Some(3)), Some(false));
    }

    // 【補足】どちらかの情報が欠けていれば false と決めつけず None（不明）を返すことを確認する。
    #[test]
    fn space_membership_stays_unknown_without_either_side() {
        assert_eq!(window_on_current_space(None, Some(4)), None);
        assert_eq!(window_on_current_space(Some(&[4]), None), None);
    }

    // 【補足】マルチディスプレイで、ウィンドウごとのディスプレイの現在 Space を使って所属を判定することを確認する。
    #[test]
    fn per_window_current_space_is_the_one_used_for_membership() {
        let mut secondary_display_window = window(42, 800, "TextEdit");
        apply_window_space_metadata(&mut secondary_display_window, Some(vec![2, 4]), Some(4));

        assert_eq!(secondary_display_window.current_space_id, Some(4));
        assert_eq!(secondary_display_window.space_ids, Some(vec![2, 4]));
        assert_eq!(secondary_display_window.on_current_space, Some(true));
        assert!(secondary_display_window
            .space_ids
            .as_deref()
            .is_some_and(|spaces| spaces.contains(
                &secondary_display_window
                    .current_space_id
                    .expect("display Space must be present")
            )));
    }

    // 【補足】テスト用の WindowInfo を作るヘルパー（レイヤー 0・表示中・500x500）。
    fn window(window_id: u32, pid: i32, app_name: &str) -> WindowInfo {
        WindowInfo {
            window_id,
            pid,
            app_name: app_name.into(),
            title: String::new(),
            bounds: WindowBounds {
                x: 0.,
                y: 580.,
                width: 500.,
                height: 500.,
            },
            layer: 0,
            z_index: 1,
            is_on_screen: true,
            current_space_id: None,
            on_current_space: None,
            space_ids: None,
        }
    }

    // 【補足】位置が同じ候補が複数ある場合、タイトルで 1 つに絞れれば成功し、タイトルが無ければ None になることを確認する。
    // 誤差 2pt 以内（0.4 ずれなど）は一致とみなす点も検証している。
    #[test]
    fn ax_window_matching_uses_same_pid_geometry_and_title_for_ambiguity() {
        let mut target = window(42, 800, "TextEdit");
        target.title = "Document.rtf".into();
        let mut duplicate = target.clone();
        duplicate.window_id = 43;
        duplicate.title = "Other.rtf".into();
        let other_process = window(44, 900, "Preview");
        let windows = vec![target, duplicate, other_process];

        assert_eq!(
            match_ax_window(
                800,
                Some("Document.rtf"),
                [0.4, 579.6, 500.5, 499.5],
                &windows,
            ),
            Some(42)
        );
        assert_eq!(
            match_ax_window(800, None, [0.0, 580.0, 500.0, 500.0], &windows),
            None
        );
    }

    // 【補足】位置が合わない、またはタイトルが候補と一致しない場合に推測で返さないことを確認する。
    #[test]
    fn ax_window_matching_refuses_a_title_without_a_matching_candidate() {
        let mut target = window(42, 800, "TextEdit");
        target.title = "First".into();
        let mut duplicate = target.clone();
        duplicate.window_id = 43;
        duplicate.title = "Second".into();
        let windows = vec![target, duplicate];

        assert_eq!(
            match_ax_window(800, Some("Missing"), [9.0, 580.0, 500.0, 500.0], &windows),
            None
        );
        assert_eq!(
            match_ax_window(800, Some("Missing"), [0.0, 580.0, 500.0, 500.0], &windows),
            None
        );
    }

    // 【補足】一意に一致すれば返し、幅 0 の不正な frame や別 pid では None になることを確認する。
    #[test]
    fn ax_window_matching_refuses_invalid_or_non_unique_geometry() {
        let windows = vec![window(42, 800, "TextEdit")];

        assert_eq!(
            match_ax_window(800, None, [0.0, 580.0, 500.0, 500.0], &windows),
            Some(42)
        );
        assert_eq!(
            match_ax_window(800, None, [0.0, 580.0, 0.0, 500.0], &windows),
            None
        );
        assert_eq!(
            match_ax_window(900, None, [0.0, 580.0, 500.0, 500.0], &windows),
            None
        );
    }

    // 【補足】pid が所有するウィンドウなら SamePid になることを確認する。
    #[test]
    fn owner_resolves_same_pid() {
        let windows = vec![window(42, 800, "TextEdit")];
        assert_eq!(
            resolve_window_owner_in(&windows, 800, 42),
            WindowOwner::SamePid
        );
    }

    /// Issue #2237: TextEdit's Open panel is a layer-0 CGWindow owned by
    /// `com.apple.appkit.xpc.openAndSavePanelService`, not by TextEdit. The
    /// caller must be told the real owner pid, not handed TextEdit's menu bar.
    ///
    /// Issue #2237。TextEdit の「開く」パネルは `com.apple.appkit.xpc.openAndSavePanelService` が
    /// 所有するレイヤー 0 の CGWindow であり、TextEdit 自身のものではない。TextEdit の
    /// メニューバーを返さず、実際の所有者の PID を呼び出し元に伝える必要がある。
    #[test]
    fn owner_detects_out_of_process_panel_host() {
        let windows = vec![
            window(41, 800, "TextEdit"),
            window(42, 900, "Open and Save Panel Service"),
        ];
        assert_eq!(
            resolve_window_owner_in(&windows, 800, 42),
            WindowOwner::ForeignPid {
                owner_pid: 900,
                owner_app_name: "Open and Save Panel Service".into(),
            }
        );
    }

    // 【補足】実在しない ID（AI が作り出した値など）は Unknown になることを確認する。
    #[test]
    fn owner_is_unknown_for_fabricated_id() {
        let windows = vec![window(42, 800, "TextEdit")];
        assert_eq!(
            resolve_window_owner_in(&windows, 800, 0xFFFF_FFF0),
            WindowOwner::Unknown
        );
    }

    // 【補足】ID 0 は Unknown になることを確認する。
    #[test]
    fn owner_is_unknown_for_zero_id() {
        // kCGNullWindowID is never a real window number.
        // kCGNullWindowID は実在するウィンドウ番号にはならない。
        let windows = vec![window(42, 800, "TextEdit")];
        assert_eq!(
            resolve_window_owner_in(&windows, 800, 0),
            WindowOwner::Unknown
        );
    }

    // 【補足】同じ ID でも、ウィンドウが閉じた後のスナップショットでは Unknown になることを確認する。
    #[test]
    fn owner_is_unknown_after_the_window_closes() {
        // Stale id: it was enumerated once, then the panel was dismissed.
        // 古い ID の例。以前は列挙されたが、その後パネルが閉じられた。
        let before = vec![window(42, 900, "Open and Save Panel Service")];
        assert_eq!(
            resolve_window_owner_in(&before, 900, 42),
            WindowOwner::SamePid
        );
        assert_eq!(resolve_window_owner_in(&[], 900, 42), WindowOwner::Unknown);
    }

    // 【補足】discovered_pid_windows の検証。期待する結果:
    // - レイヤー 8 でもダイアログ ID（43）は含め、ダイアログでない overlay（45）と他 pid（46）は除外する。
    // - on_screen_only=true なら非表示（44）を除き、false なら含める。
    // - z_index は同じスナップショット内の値なので前後関係が保たれる。
    #[test]
    fn dialog_discovery_uses_one_snapshot_and_preserves_visibility_scope() {
        let mut dialog = window(43, 800, "Example");
        dialog.layer = 8;
        dialog.z_index = 98;
        let mut document = window(42, 800, "Example");
        // It had z_index99 in an earlier snapshot with more global windows.
        // 全体のウィンドウ数が多かった以前のスナップショットでは z_index が 99 だった。
        document.z_index = 97;
        let mut hidden = window(44, 800, "Example");
        hidden.is_on_screen = false;
        let mut overlay = window(45, 800, "Example");
        overlay.layer = 8;
        let foreign = window(46, 900, "Other");
        let snapshot = vec![dialog, document, hidden, overlay, foreign];
        let ids = [43, 46].into_iter().collect();
        let visible = discovered_pid_windows(snapshot.clone(), 800, true, &ids);
        assert_eq!(
            visible.iter().map(|w| w.window_id).collect::<Vec<_>>(),
            vec![43, 42]
        );
        assert!(visible[0].z_index > visible[1].z_index);
        let all = discovered_pid_windows(snapshot, 800, false, &ids);
        assert_eq!(
            all.iter().map(|w| w.window_id).collect::<Vec<_>>(),
            vec![43, 42, 44]
        );
    }
}
