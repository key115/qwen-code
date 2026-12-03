// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.
// Ported from upstream #4943, #4955, #4976, #5091 and #5129.
// 上流の #4943、#4955、#4976、#5091、#5129 から移植した。
//! Keep the user's key window while a background target opens a menu.
//!
//! When an app that is not active opens a menu (a popup button, a `<select>`,
//! a context menu), AppKit's menu tracking calls
//! `SLPSStealKeyFocusReturningID`. WindowServer then tells the app that holds
//! key focus, normally the user's frontmost app, that it lost key focus, and
//! routes the keyboard to the menu until it closes. The user's window resigns
//! key and their typing stops landing in it, even though no app was activated
//! and no window was raised.
//!
//! While the driver acts on a background target, this module holds a
//! per-process event tap on the user's frontmost app. When that app is told it
//! lost key focus to a guarded target (a type-21 event, subtype `0x4000`, whose
//! field 73 is the thief's pid), the tap releases the theft by id with
//! `SLPSReleaseKeyFocusWithID` and drops the event. The user's app never sees
//! the loss; the menu stays open and is still operable through accessibility.
//!
//! Opening a menu also makes WindowServer order the menu's window group to the
//! front, which can lift the target's parent window above the user's window.
//! The guard restores the parent window order after the menu appears; it does
//! not establish uninterrupted visibility. Once the menu window is on screen
//! (and again when the action ends), if a target window sits above the user's
//! front window, the guard asks the front app to raise its current focused
//! window. It checks the exact visible window and leaves recent hardware
//! input alone. Key status does not move and the target's menu stays open.
//!
//! Theft ids come from one session-wide counter that only the thief learns.
//! The guard learns the target's id only after the tap has seen the theft:
//! it steals and releases key focus on the driver's own connection, which
//! takes the next id, and then releases the newest live theft below it. By
//! then the target's menu already holds the keyboard, so the round trip costs
//! the user nothing. Arming the guard never moves key focus: a steal on every
//! action used to route a user keystroke that arrived in that instant to the
//! driver, which dropped it.
//!
//! The driver's steal tells the current key-focus holder, the target whose
//! menu is open, that it lost key focus, and AppKit ends menu tracking on that
//! notice. So the guard also taps each guarded target and drops the notices
//! whose thief is the driver itself; the menu stays open through the lookup.
//!
//! バックグラウンドの対象アプリがメニューを開いている間も、ユーザーのウィンドウをキーウィンドウに保つ。
//!
//! メニューを開くと、WindowServer はメニューのウィンドウグループを前面に
//! 移すため、対象アプリの親ウィンドウがユーザーのウィンドウを覆うことがある。
//! ガードはメニューが表示された後に親ウィンドウの重なり順を
//! 戻すので、常に途切れず見えることまでは保証しない。
//! メニューの表示時と操作の終了時に、対象ウィンドウがユーザーの最前面ウィンドウより手前に
//! あれば、最前面アプリに対して、現在フォーカスのあるウィンドウを手前に戻すよう求める。
//! 実際に表示されているウィンドウを確認し、直近のユーザーによる機器操作には干渉しない。
//! キーウィンドウは変わらず、対象のメニューも開いたままになる。
//!
//! （冒頭以外の段落の日本語訳）
//! アクティブでないアプリがメニュー（ポップアップボタン、`<select>`、コンテキストメニュー）を開くと、
//! AppKit のメニュー追跡処理が `SLPSStealKeyFocusReturningID` を呼ぶ。すると WindowServer は、
//! キーフォーカスを持つアプリ（通常はユーザーの最前面アプリ）に「キーフォーカスを失った」と通知し、
//! メニューが閉じるまでキーボード入力をメニューへ回す。どのアプリもアクティブ化されず、どのウィンドウも
//! 前面に出ていないのに、ユーザーのウィンドウはキーでなくなり、入力した文字がそこに入らなくなる。
//!
//! ドライバーがバックグラウンドの対象を操作している間、このモジュールはユーザーの最前面アプリに
//! プロセス単位のイベントタップを仕掛ける。そのアプリが、保護中の対象にキーフォーカスを奪われたという通知
//! （種類 21・サブタイプ `0x4000` のイベントで、フィールド 73 が奪ったプロセスの pid）を受け取ると、
//! タップは `SLPSReleaseKeyFocusWithID` でその奪取を ID 指定で解除し、イベントを破棄する。
//! ユーザーのアプリはフォーカスを失ったことに気付かず、メニューは開いたままで、アクセシビリティ経由で操作できる。
//!
//! 奪取 ID はセッション全体で 1 つのカウンターから振られ、奪った本人しか知らない。ガードが対象の ID を
//! 知るのは、タップが奪取を見た後だけである。ドライバー自身の接続でキーフォーカスを奪って解放すると
//! 次の番号が得られるので、それより小さい番号のうち最新の有効な奪取を解除する。その時点では対象の
//! メニューが既にキーボードを握っているので、この往復でユーザーが損をすることはない。ガードの準備自体は
//! キーフォーカスを動かさない。以前は操作のたびに奪取していたため、その瞬間に届いたユーザーの
//! キー入力がドライバーに回って失われていた。
//!
//! ドライバーの奪取は、現在キーフォーカスを持つもの（メニューを開いている対象）に「フォーカスを失った」と
//! 通知し、AppKit はその通知でメニュー追跡を終えてしまう。そこでガードは保護中の各対象にもタップを仕掛け、
//! 奪った主がドライバー自身である通知を破棄する。これで ID を調べる間もメニューは開いたままになる。
//!
//! 【補足】このファイルの役割: 「バックグラウンドのアプリを操作しても、ユーザーの作業（キー入力先や
//! ウィンドウの重なり順）を乱さない」ためのガード。主な流れ:
//!   1. 操作の直前に `protect(target_pid)` を呼ぶと Lease（リース）が返る。呼び出し元は
//!      src/focus_guard.rs や src/tools/menu_equivalent.rs。
//!   2. リースが生きている間（＋終了後 TAIL の 3 秒間）、タップのコールバックがフォーカス通知を監視し、
//!      対象によるキーフォーカス奪取を元に戻す。タップ本体は src/input/app_focus.rs が管理し、
//!      イベントは `observe_event` 経由でここに渡される。
//!   3. リースが Drop されると、対象の自己アクティブ化の取り消しと重なり順の復元を行い、
//!      さらに ORDER_WATCH の間、別スレッドで監視を続ける。
//! 状態はプロセス全体で 1 つの `Mutex<State>` に保持し、統計は AtomicU64 のカウンターで数える。

use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::input::skylight;

/// How long a guarded target's tap hides the driver's own theft after an id
/// lookup starts. Outside that window the notice passes: the target may be the
/// frontmost app by then, and dropping a key-focus change there leaves AppKit
/// with a stale key window.
///
/// 日本語
/// ID の照会を始めてから、保護中の対象のタップがドライバー自身の奪取通知を隠す時間。
/// この時間を過ぎた通知は通す。その頃には対象が最前面アプリになっているかもしれず、そこで
/// キーフォーカスの変化を破棄すると AppKit に古いキーウィンドウが残ってしまうため。
const LOOKUP_WINDOW: Duration = Duration::from_millis(500);
/// How long a target stays guarded after the action that armed it ends.
/// AppKit opens a pressed popup's menu from a delayed perform that runs just
/// after the accessibility call returns.
///
/// 保護を開始した操作が終了してからも、対象を保護し続ける時間。
/// AppKit は、押されたポップアップのメニューを、
/// アクセシビリティ API の呼び出しから戻った直後に遅延実行で開く。
const TAIL: Duration = Duration::from_secs(3);
/// Older ids tried after the newest one when another app stole in between.
/// （間に別のアプリが奪取していた場合に備え、最新の ID の次に試す古い ID の個数）
const ID_SLACK: i32 = 3;
/// Longest wait for the thief's menu window before releasing the theft.
/// （奪取を解除する前に、奪ったアプリのメニューウィンドウが現れるのを待つ最長時間）
const MENU_WAIT: Duration = Duration::from_millis(150);
/// CGWindowLevel of popup menus (`kCGPopUpMenuWindowLevel`).
///
/// ポップアップメニューの CGWindowLevel（`kCGPopUpMenuWindowLevel`）。
const POPUP_MENU_LAYER: i32 = 101;

/// Whether a normal-level window of `target` sits above the frontmost
/// normal-level window of `front` in the on-screen order.
///
/// 画面上の重なり順で、通常レベルの `target` のウィンドウが、
/// `front` の通常レベルの最前面ウィンドウよりも手前にあるかどうか。
fn target_above_front(target: i32, front: i32) -> bool {
    // Every layer, without the Space queries of `visible_windows`: this runs
    // while the raise is on screen, so it has to be quick.
    // 全レイヤーを対象とし、`visible_windows` が行う操作スペースの照会は省く。
    // ウィンドウが前に出て見えている間に実行するため、迅速に判定する必要がある。
    let windows = crate::windows::visible_windows_any_layer();
    target_above_front_in(&windows, target, front)
}

// 【補足】target_above_front の純粋関数版（テスト用に、ウィンドウ一覧を引数で受け取る）。
// 各 pid について、画面上にある通常レベル（layer 0）かつ 1px より大きいウィンドウの最大 z_index を求め、
// 対象の最前面ウィンドウがユーザーの最前面ウィンドウより手前（z_index が大きい）なら true。
// どちらかにウィンドウが無ければ false。
fn target_above_front_in(windows: &[crate::windows::WindowInfo], target: i32, front: i32) -> bool {
    let top = |pid: i32| {
        windows
            .iter()
            .filter(|w| w.pid == pid && w.layer == 0 && w.is_on_screen)
            .filter(|w| w.bounds.width > 1.0 && w.bounds.height > 1.0)
            .map(|w| w.z_index)
            .max()
    };
    match (top(target), top(front)) {
        (Some(t), Some(f)) => t > f,
        _ => false,
    }
}

/// Ask `front` to raise its current focused window if `target` was
/// lifted over it (see [`restore_front_if_raised`]).
///
/// `target` が `front` より手前に上がった場合に、`front` に対して、現在フォーカスの
/// あるウィンドウを手前に戻すよう求める（`restore_front_if_raised` を参照）。
pub fn restore_order_now(target: i32, front: i32) -> bool {
    raise_front_window_if_covered(target, front) == Some(crate::ax::bindings::kAXErrorSuccess)
}

/// Whether a normal-level window of `target` sits above `front`'s frontmost
/// normal-level window.
///
/// `target` の通常レベルのウィンドウが、`front` の通常レベルの最前面ウィンドウより手前にあるかどうか。
pub fn target_window_above_front(target: i32, front: i32) -> bool {
    target_above_front(target, front)
}

// 【補足】重なり順を戻せたら RESTORED カウンターを増やしてデバッグログを出す。
// raise_front_window_if_covered が None（何もしなかった）なら false。
fn restore_front_if_raised(target: i32, front: i32) -> bool {
    let Some(error) = raise_front_window_if_covered(target, front) else {
        return false;
    };
    RESTORED.fetch_add(1, Ordering::Relaxed);
    tracing::debug!(
        target,
        front,
        error,
        "requested the user's focused window above a background target"
    );
    true
}

// 【補足】ユーザーのウィンドウを手前に戻す本体。安全のため何重にも確認する:
//   1. front が本当に WindowServer の最前面で、直近にユーザーが操作しておらず、対象が手前にある場合だけ進む。
//   2. front アプリの AX 要素を作り、応答待ちを 0.1 秒に制限する（ハング防止）。
//   3. フォーカス中のウィンドウを取得し、その pid とウィンドウ ID が正しいか確認する。
//   4. 画面上の一覧でそのウィンドウが実在・表示中か、まだ対象が手前か、状態が変わっていないかを再確認する。
//   5. すべて満たせば AXRaise を実行し、その結果のエラーコードを返す。
// `CFType::wrap_under_create_rule` で包むのは、スコープを抜けたときに CFRelease を自動で呼ぶため（RAII）。
fn raise_front_window_if_covered(target: i32, front: i32) -> Option<crate::ax::bindings::AXError> {
    use crate::ax::bindings::*;
    use core_foundation::base::{CFType, CFTypeRef, TCFType};

    if skylight::front_process_pid() != Some(front)
        || user_switched_recently()
        || !target_above_front(target, front)
    {
        return None;
    }
    unsafe {
        let app = AXUIElementCreateApplication(front);
        if app.is_null() {
            return None;
        }
        let _app = CFType::wrap_under_create_rule(app as CFTypeRef);
        if AXUIElementSetMessagingTimeout(app, 0.1) != kAXErrorSuccess {
            return None;
        }
        let window = copy_element_attr(app, "AXFocusedWindow")?;
        let _window = CFType::wrap_under_create_rule(window as CFTypeRef);
        if AXUIElementSetMessagingTimeout(window, 0.1) != kAXErrorSuccess {
            return None;
        }
        let mut pid = 0;
        if AXUIElementGetPid(window, &mut pid) != kAXErrorSuccess || pid != front {
            return None;
        }
        let mut wid = 0;
        if _AXUIElementGetWindow(window, &mut wid) != kAXErrorSuccess || wid == 0 {
            return None;
        }
        let windows = crate::windows::visible_windows_any_layer();
        if !windows.iter().any(|w| {
            w.pid == front
                && w.window_id == wid
                && w.layer == 0
                && w.is_on_screen
                && w.bounds.width > 1.0
                && w.bounds.height > 1.0
        }) || !target_above_front_in(&windows, target, front)
            || skylight::front_process_pid() != Some(front)
            || user_switched_recently()
        {
            return None;
        }
        Some(perform_action(window, "AXRaise"))
    }
}

/// Whether WindowServer's front process is the background target: it
/// activated itself (`activateIgnoringOtherApps:`) in answer to the action,
/// such as Chrome focusing its omnibox on cmd+L or GnuCash opening a register
/// on a double-click. No client can stop an app from activating itself.
///
/// WindowServer 上で最前面のプロセスがバックグラウンド操作の対象かを確認する。
/// そうであれば、対象アプリが操作に反応して自らアクティブになった（`activateIgnoringOtherApps:`）。
/// たとえば Chrome では cmd+L でアドレスバーにフォーカスが
/// 移り、GnuCash ではダブルクリックで取引記録簿が開く。
/// クライアントからアプリ自身のアクティブ化を止めることはできない。
fn target_self_activated(front_process: Option<i32>, target: i32, front: i32) -> bool {
    target != front && front_process == Some(target)
}

/// Undo a background target's self-activation: re-activate the user's app
/// and hand key focus back to its window. Reads WindowServer's front process
/// directly; `NSWorkspace` only learns of the activation once the daemon's run
/// loop processes the notice, which took about a second in Bench v2 CDB-G04.
/// Revert `target`'s self-activation right now, giving `front` its key
/// window back (see [`revert_self_activation`]).
///
/// 日本語
/// バックグラウンドの対象の自己アクティブ化を取り消す: ユーザーのアプリを再びアクティブにし、
/// そのウィンドウにキーフォーカスを返す。WindowServer の最前面プロセスを直接読む。`NSWorkspace` は
/// デーモンのランループが通知を処理して初めてアクティブ化を知り、Bench v2 CDB-G04 ではそれに約 1 秒かかった。
/// `target` の自己アクティブ化を今すぐ取り消し、`front` にキーウィンドウを返す（[`revert_self_activation`] 参照）。
/// 【補足】上の説明の前半は内部関数 revert_self_activation の説明で、この関数はその公開ラッパー。
pub fn revert_now(target: i32, front: i32) -> bool {
    revert_self_activation(target, front)
}

fn revert_self_activation(target: i32, front: i32) -> bool {
    if !target_self_activated(skylight::front_process_pid(), target, front) {
        return false;
    }
    // The user may have switched to the target themselves (a click on its
    // window, or Cmd-Tab). Leave that alone.
    // ウィンドウのクリックや Cmd-Tab によって、ユーザー自身が対象に切り替えた可能性がある。
    // その場合はフォーカスを戻さない。
    if user_switched_recently() {
        return false;
    }
    let started = Instant::now();
    // Make the user's key window frontmost and key again, the way the
    // foreground tools front an exact window (a user-generated front request
    // plus the make-key records). `NSRunningApplication.activate` from the
    // daemon is only a request under cooperative activation and can be
    // ignored, so it is the fallback.
    // 正面のツールが特定ウィンドウを前面に出すのと同じ方法（ユーザー操作扱いの前面化要求と
    // キーウィンドウ化レコード）で、ユーザーのキーウィンドウを再び最前面かつキーにする。
    // デーモンからの `NSRunningApplication.activate` は協調的アクティブ化の下では単なる要求で、
    // 無視されることがあるため、フォールバックとして使う。
    let restored = skylight::key_window_of_pid(front)
        .is_some_and(|wid| skylight::make_exact_window_key(front, wid))
        && skylight::front_process_pid() == Some(front);
    if !restored {
        use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
        unsafe {
            if let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(front)
            {
                app.activateWithOptions(NSApplicationActivationOptions(0));
            }
        }
    }
    REVERTED.fetch_add(1, Ordering::Relaxed);
    tracing::debug!(
        target,
        front,
        restored,
        elapsed_ms = started.elapsed().as_millis() as u64,
        "reverted a background target's self-activation"
    );
    true
}

/// A hardware mouse-down or modifier change within this long before an
/// activation means the user may have caused it.
///
/// アクティブ化の直前、この時間内に実機のマウスボタンが押されたり修飾キーの
/// 状態が変わったりしていたら、ユーザー自身の操作でアクティブ化した可能性がある。
const USER_SWITCH_WINDOW_S: f64 = 1.0;

// 【補足】CGEventSourceSecondsSinceLastEventType は「指定種類のイベントが最後に発生してから何秒経ったか」を返す
// 公開 C API。state=1（HID システム状態）なら実機の入力だけを数える。
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
}

/// Whether the user pressed a mouse button or a modifier key on the real
/// hardware just now. Events the driver posts to a pid do not count.
///
/// ユーザーが実際のマウスのボタンやキーボードの修飾キーを押した直後かどうか。
/// ドライバーが PID を指定して送ったイベントは数えない。
pub(crate) fn user_switched_recently() -> bool {
    const HID_SYSTEM_STATE: i32 = 1;
    const LEFT_MOUSE_DOWN: u32 = 1;
    const RIGHT_MOUSE_DOWN: u32 = 3;
    const FLAGS_CHANGED: u32 = 12;
    [LEFT_MOUSE_DOWN, RIGHT_MOUSE_DOWN, FLAGS_CHANGED]
        .into_iter()
        .any(|kind| {
            let since = unsafe { CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, kind) };
            since.is_finite() && since < USER_SWITCH_WINDOW_S
        })
}

/// How long the order stays watched after a guarded action ends. A target
/// can raise a window a moment after the call that caused it returns (a
/// banner, a sheet, or a menu that a renderer process opens later).
///
/// 保護対象の操作が終了してから、ウィンドウの重なり順を監視し続ける時間。
/// 原因となった呼び出しから戻った少し後に、対象のウィンドウが前面に出ることがある。
/// バナーやシート、レンダラープロセスが後から開くメニューなどが該当する。
const ORDER_WATCH: Duration = Duration::from_millis(2500);
// 【補足】ORDER_POLL は監視スレッドの確認間隔、MAX_RESTORES_PER_WATCH は 1 回の監視で行う復元・取り消しの上限。
const ORDER_POLL: Duration = Duration::from_millis(20);
const MAX_RESTORES_PER_WATCH: u32 = 3;

/// One target's watch after a guarded action.
///
/// 保護対象の操作が終わった後に行う、対象一つ分の監視。
#[derive(Clone, Copy)]
struct Watch {
    until: Instant,
    front: i32,
    /// Also restore the window order (off when the user had put the target
    /// above their window before the action).
    ///
    /// ウィンドウの重なり順も戻すかどうか。
    /// 操作前にユーザー自身が対象を自分のウィンドウより手前に置いていた場合は無効にする。
    order: bool,
    /// [`crate::window_change_detector::intentional_epoch`] when armed.
    ///
    /// 監視を開始した時点の `crate::window_change_detector::intentional_epoch`。
    epoch: u64,
}

/// Keep restoring the user's window above `target`, and undoing the target's
/// self-activation, for a short while after the action. One watcher per
/// target; a later action extends it.
///
/// 操作が終わってからもしばらくの間、ユーザーのウィンドウを `target`
/// より手前に戻し、対象が自らアクティブになった場合は元に戻す。
/// 監視は対象ごとに一つで、後続の操作があればその期間を延長する。
fn watch_order_after_action(target: i32, front: i32, order: bool, epoch: u64) {
    static WATCHING: OnceLock<Mutex<HashMap<i32, Watch>>> = OnceLock::new();
    let watching = WATCHING.get_or_init(|| Mutex::new(HashMap::new()));
    let watch = Watch {
        until: Instant::now() + ORDER_WATCH,
        front,
        order,
        epoch,
    };
    {
        let mut map = watching
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let running = map.contains_key(&target);
        map.insert(target, watch);
        if running {
            return;
        }
    }
    // 【補足】同じ対象の監視スレッドが既に動いていれば、マップの期限を更新するだけで終わる（上の return）。
    // まだなら監視スレッドを起動する。スレッドは ORDER_POLL ごとに、(1) 自己アクティブ化の取り消し、
    // (2) 重なり順の復元 を試み、期限を過ぎたらマップから自分を消して終了する。
    // スレッドを起動できなかった場合は、登録だけ残らないようマップから削除する。
    // `lock().unwrap_or_else(PoisonError::into_inner)` は、別スレッドがロック中に panic してもロックを使い続けるための定型句。
    let spawned = std::thread::Builder::new()
        .name("cua-order-watch".into())
        .spawn(move || {
            // Some apps re-raise right after each restore (a Chromium popup
            // that stays open); cap the restores so the user's app is not
            // re-activated in a loop.
            // 復元のたびにすぐ前面に戻ってくるアプリもある（開いたままの Chromium のポップアップなど）。
            // ユーザーのアプリを繰り返しアクティブ化し続けないよう、復元回数に上限を設ける。
            let mut restores = 0;
            let mut reverts = 0;
            loop {
                std::thread::sleep(ORDER_POLL);
                let current = watching
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .get(&target)
                    .copied();
                let Some(current) = current else { return };
                // An activation the driver asked for since (bring_to_front,
                // foreground delivery) is not reverted.
                // それ以降にドライバー自身が要求したアクティブ化
                // （bring_to_front やフォアグラウンドでの操作）は元に戻さない。
                if reverts < MAX_RESTORES_PER_WATCH
                    && current.epoch == crate::window_change_detector::intentional_epoch()
                    && revert_self_activation(target, current.front)
                {
                    reverts += 1;
                }
                if current.order
                    && restores < MAX_RESTORES_PER_WATCH
                    && restore_front_if_raised(target, current.front)
                {
                    restores += 1;
                }
                let mut map = watching
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if map
                    .get(&target)
                    .is_none_or(|watch| Instant::now() >= watch.until)
                {
                    map.remove(&target);
                    return;
                }
            }
        });
    if spawned.is_err() {
        watching
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&target);
    }
}

/// Wait until `pid` shows a menu-level window, or `budget` runs out.
///
/// `pid` がメニューレベルのウィンドウを表示するか、待ち時間 `budget` を使い切るまで待つ。
fn wait_for_menu_window(pid: i32, budget: Duration) {
    let deadline = Instant::now() + budget;
    while Instant::now() < deadline {
        // `visible_windows` lists layer 0 only; a menu is at layer 101.
        // `visible_windows` が列挙するのはレイヤー 0 だけ。
        // メニューはレイヤー 101 にある。
        if crate::windows::all_windows_any_layer()
            .iter()
            .any(|w| w.pid == pid && w.layer >= POPUP_MENU_LAYER && w.is_on_screen)
        {
            return;
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

/// CGEvent type of the WindowServer focus notices an app receives.
/// （アプリが受け取る WindowServer のフォーカス通知の CGEvent 種類）
const FOCUS_NOTICE_TYPE: u32 = 21;
/// Field holding the notice subtype.
/// （通知のサブタイプが入っているフィールド番号）
const FIELD_SUBTYPE: u32 = 64;
/// Field holding the pid of the process that took key focus.
/// （キーフォーカスを奪ったプロセスの pid が入っているフィールド番号）
const FIELD_THIEF_PID: u32 = 73;
/// Subtype: "you lost key focus".
/// （サブタイプ:「キーフォーカスを失った」。これらの値は非公開で、上流実装で確認された定数）
const SUBTYPE_LOST_KEY_FOCUS: i64 = 0x4000;

// 【補足】イベントタップが OS によって無効化されたときに渡される特別なイベント種類
// （タイムアウト／ユーザー入力による無効化）。これらは判定せずにそのまま返す。
const TAP_DISABLED_BY_TIMEOUT: u32 = 0xFFFF_FFFE;
const TAP_DISABLED_BY_USER_INPUT: u32 = 0xFFFF_FFFF;

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn CGEventGetIntegerValueField(event: *mut c_void, field: u32) -> i64;
}

/// What the guard did, for tool results and tests.
///
/// ツールの結果やテストに使う、ガードの処理結果。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Stats {
    /// Thefts by a guarded target that were released.
    ///
    /// 保護対象のアプリが奪ったキーフォーカスを解放できた件数。
    pub released: u64,
    /// Thefts by a guarded target that could not be released.
    ///
    /// 保護対象のアプリが奪ったキーフォーカスを解放できなかった件数。
    pub missed: u64,
}

struct Tap {
    /// The process the tap sits on.
    ///
    /// イベントタップを設置しているプロセス。
    pid: i32,
    _lease: crate::input::app_focus::FocusLease,
}

#[derive(Default)]
struct State {
    /// 【補足】ユーザーの最前面アプリに仕掛けたタップ（同時に 1 つだけ）。
    tap: Option<Tap>,
    /// Taps on guarded targets that hide the driver's own id lookup from
    /// them (see [`target_tap_callback`]).
    /// （保護中の対象に仕掛けたタップ。ドライバー自身の ID 照会をそれらの対象から隠す。[`target_tap_callback`] 参照）
    target_taps: HashMap<i32, Tap>,
    /// Guarded pid -> (live leases, end of the tail after the last lease,
    /// intentional-activation epoch when last armed).
    ///
    /// 保護対象の PID を、有効なリース数、最後のリースの終了後に続く保護期間の期限、
    /// 最後に保護を開始したときの意図的なアクティブ化の世代番号の組に対応付ける。
    guarded: HashMap<i32, (usize, Instant, u64)>,
    /// End of the window in which target taps drop the driver's own theft
    /// notice (see [`release_target_theft`]).
    /// （対象のタップがドライバー自身の奪取通知を破棄する時間帯の終わり。[`release_target_theft`] 参照）
    lookup_until: Option<Instant>,
}

// 【補足】プロセス全体で共有するガードの状態を遅延初期化して返す（Java の static シングルトンに相当）。
fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(State::default()))
}

fn lock() -> std::sync::MutexGuard<'static, State> {
    state()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

// 【補足】統計カウンター。released=解除できた奪取、missed=解除できなかった奪取、
// restored=重なり順を戻した回数、reverted=自己アクティブ化を取り消した回数。
// AtomicU64 はロック無しでスレッド安全に加算できる（Java の AtomicLong 相当）。
static RELEASED: AtomicU64 = AtomicU64::new(0);
static MISSED: AtomicU64 = AtomicU64::new(0);
static RESTORED: AtomicU64 = AtomicU64::new(0);
static REVERTED: AtomicU64 = AtomicU64::new(0);

/// Counters since the daemon started.
///
/// デーモンの起動時点からの累計。
pub fn stats() -> Stats {
    Stats {
        released: RELEASED.load(Ordering::Relaxed),
        missed: MISSED.load(Ordering::Relaxed),
    }
}

/// While alive, key-focus thefts by the guarded pid are handed back to the
/// user's frontmost app. Dropping it starts a short tail (see [`TAIL`]).
///
/// このリースが有効な間に、保護対象の PID がキーフォーカスを奪った場合は、ユーザーの最前面アプリに戻す。
/// リースを破棄すると、短い延長保護期間が始まる（`TAIL` 参照）。
pub struct Lease {
    pid: i32,
    front: i32,
    /// A target window already sat above the user's window when the action
    /// started (the user arranged it so); then nothing is restored.
    ///
    /// 操作を開始した時点で、ユーザーの配置により対象ウィンドウが既に
    /// ユーザーのウィンドウより手前にあった場合は、何も復元しない。
    above_before: bool,
    /// [`crate::window_change_detector::intentional_epoch`] when armed. If
    /// the driver activated an app itself since, the target's activation is
    /// not reverted.
    ///
    /// 保護を開始した時点の `crate::window_change_detector::intentional_epoch`。
    /// その後にドライバー自身がアプリをアクティブにしていれば、対象のアクティブ化を元に戻さない。
    epoch: u64,
}

impl Drop for Lease {
    fn drop(&mut self) {
        if self.epoch == crate::window_change_detector::intentional_epoch() {
            revert_self_activation(self.pid, self.front);
        }
        if !self.above_before {
            restore_front_if_raised(self.pid, self.front);
        }
        watch_order_after_action(self.pid, self.front, !self.above_before, self.epoch);
        release_guard(self.pid);
    }
}

// 【補足】リース 1 つ分の登録を解除する。リース数を 1 減らし、延長保護期間の期限を「今から TAIL」に
// 更新した後、アイドル時の後片付けを予約する。エントリ自体はここでは消さない（後片付けが消す）。
fn release_guard(pid: i32) {
    let mut st = lock();
    if let Some((leases, until, _)) = st.guarded.get_mut(&pid) {
        *leases = leases.saturating_sub(1);
        *until = Instant::now() + TAIL;
    }
    drop(st);
    schedule_idle_teardown();
}

/// Guard the user's key focus while the driver acts on `target_pid` in the
/// background. Returns `None` (no guard) when the target is the frontmost app,
/// when there is no other frontmost app, or when the SPIs or the event tap are
/// unavailable; the action then runs exactly as before.
///
/// ドライバーが `target_pid` をバックグラウンドで操作している間、ユーザーのキーフォーカスを保つ。
/// 対象が既に最前面のアプリである場合、ほかに最前面アプリがない場合、
/// または SPI やイベントタップが利用できない場合は、ガードを用意せず `None` を返す。
/// このとき操作は従来どおり実行する。
// 【補足】処理手順:
//   1. キーフォーカス関連の SPI が使えなければ None。
//   2. 最前面アプリ（front）とキーフォーカス保持者（holder）を取得。両者が違う（ランチャー型パネル等）、
//      対象自身が最前面、ドライバー自身が最前面 のいずれかなら None。
//   3. guarded マップに対象を登録（リース数 +1、期限と世代番号を更新）。
//   4. 操作前から対象が手前にあったか（above_before）と世代番号を記録。
//   5. front にタップを仕掛ける。失敗したら登録を取り消して None。
//   6. 対象にもタップを仕掛け（失敗は警告のみ）、Lease を返す。
// 注意: この関数ではキーフォーカスを動かす処理を呼ばない（下のテストがソースを読んで保証している）。
pub fn protect(target_pid: i32) -> Option<Lease> {
    let own = std::process::id() as i32;
    if !skylight::key_focus_theft_available() {
        return None;
    }
    // Tap the process that holds key focus now. That is the one WindowServer
    // tells when a menu steals it, and it may be a non-activating panel
    // rather than the frontmost app. Only guard when it is the frontmost app:
    // otherwise a launcher-style panel would see the calibration theft.
    // 日本語
    // 今キーフォーカスを持っているプロセスにタップを仕掛ける。メニューがフォーカスを奪ったときに
    // WindowServer が通知するのはそのプロセスで、最前面アプリではなくアクティブ化しないパネルの場合もある。
    // 最前面アプリである場合だけ保護する。そうでないと、ランチャー型のパネルが調整用の奪取を見てしまう。
    let front = crate::apps::frontmost_pid()?;
    let holder = skylight::key_focus_pid().unwrap_or(front);
    if holder != front || front == target_pid || front == own {
        return None;
    }
    // Register first, so an idle teardown cannot remove the tap right after
    // ensure_tap.
    // アイドル時の後片付けで ensure_tap の直後にタップが削除されないように、先に登録を済ませる。
    {
        let mut st = lock();
        let epoch = crate::window_change_detector::intentional_epoch();
        let entry = st
            .guarded
            .entry(target_pid)
            .or_insert((0, Instant::now(), epoch));
        entry.0 += 1;
        entry.1 = Instant::now() + TAIL;
        entry.2 = epoch;
    }
    let above_before = target_above_front(target_pid, front);
    let epoch = crate::window_change_detector::intentional_epoch();
    // Do not touch key focus here. This runs before every background action
    // while the user may be typing, and any key event that reaches
    // WindowServer while focus is away from their app is lost.
    // ここではキーフォーカスに触れない。
    // バックグラウンド操作のたびに、その開始前に実行する処理であり、ユーザーは入力中かもしれない。
    // ユーザーのアプリからフォーカスが外れている間に WindowServer に届いたキーイベントは失われる。
    if !ensure_tap(front) {
        // No action ran: roll back registration without the Lease's focus
        // restoration, whose hardware-state query can block in SkyLight.
        // 操作は実行されていないため登録を取り消す。
        // Lease によるフォーカスの復元は行わない。
        // 機器の状態を照会する際に SkyLight 内でブロックすることがあるため。
        release_guard(target_pid);
        return None;
    }
    // Arming this tap does not move key focus either. Without it, the
    // driver's id lookup would close the target's menu.
    // このタップの準備もキーフォーカスを動かさない。これが無いと、ドライバーの ID 照会で
    // 対象のメニューが閉じてしまう。
    if !ensure_target_tap(target_pid) {
        tracing::warn!(target_pid, "key-focus guard: target event tap unavailable");
    }
    Some(Lease {
        pid: target_pid,
        front,
        above_before,
        epoch,
    })
}

/// Whether key-focus thefts by `pid` are background menu thefts to release.
/// Not once the driver itself has activated an app since the guard was armed
/// (bring_to_front, launch_app, foreground delivery): the target taking key
/// focus then is that activation, and releasing it would leave the target
/// active without a key window (0.35.4 gate: bring_to_front within the tail
/// of a refused background invoke_menu, then the foreground invoke_menu found
/// its key-window-gated item disabled).
///
/// 日本語
/// `pid` によるキーフォーカスの奪取が、解除すべきバックグラウンドのメニューによる奪取かどうか。
/// ガードの準備後にドライバー自身がアプリをアクティブにした場合（bring_to_front, launch_app,
/// フォアグラウンド配送）は対象外。そのときの対象のキーフォーカス取得はそのアクティブ化によるもので、
/// 解除すると対象がキーウィンドウの無いアクティブ状態に取り残される（0.35.4 のゲートテスト:
/// 拒否されたバックグラウンドの invoke_menu の延長保護期間中に bring_to_front を行い、その後の
/// フォアグラウンドの invoke_menu で、キーウィンドウ前提の項目が無効になっていた）。
fn is_guarded(pid: i32) -> bool {
    let epoch = crate::window_change_detector::intentional_epoch();
    let st = lock();
    st.guarded.get(&pid).is_some_and(|&(leases, until, armed)| {
        guard_applies(leases, until, armed, Instant::now(), epoch)
    })
}

/// Pure part of [`is_guarded`], for tests.
///
/// `is_guarded` のうち、副作用を伴わずテストできる部分。
fn guard_applies(leases: usize, until: Instant, armed: u64, now: Instant, epoch: u64) -> bool {
    armed == epoch && (leases > 0 || now < until)
}

/// Release the theft a guarded target just made. Only called once the tap
/// has seen that theft, so the target's menu holds the keyboard already: a
/// steal on the driver's own connection takes the next id, and the target's
/// theft is the newest live one below it.
///
/// 日本語
/// 保護中の対象が今行った奪取を解除する。タップがその奪取を確認した後にだけ呼ばれるので、
/// 対象のメニューは既にキーボードを握っている。ドライバー自身の接続で奪取すると次の ID が得られ、
/// 対象の奪取はそれより小さい ID のうち最新の有効なものになる。
/// 【補足】手順: (1) lookup_until を設定して、対象のタップがドライバー自身の奪取通知を破棄するようにする →
/// (2) 自分で奪取して ID を得る → (3) すぐ自分の奪取を解除 → (4) それより小さい ID を新しい順に解除してみる。
fn release_target_theft() -> bool {
    lock().lookup_until = Some(Instant::now() + LOOKUP_WINDOW);
    let Some(own) = skylight::steal_key_focus() else {
        return false;
    };
    skylight::release_key_focus(own);
    release_newest_theft_below(own, skylight::release_key_focus).is_some()
}

/// Release the newest live theft older than `own`, trying [`ID_SLACK`] older
/// ids too in case another app stole in between. `release` returns 0 when the
/// id was live. Pure apart from `release`, for tests.
///
/// 日本語
/// `own` より古い有効な奪取のうち最新のものを解除する。間に別のアプリが奪取した場合に備え、
/// さらに [`ID_SLACK`] 個古い ID まで試す。`release` は ID が有効だったとき 0 を返す。
/// `release` 以外は副作用の無い関数で、テストしやすくしてある。
/// 【補足】例: own=42 なら 41, 40, 39, 38 の順に試し、最初に 0 が返った ID を Some で返す。ID 0 は試さない。
fn release_newest_theft_below(own: i32, mut release: impl FnMut(i32) -> i32) -> Option<i32> {
    (1..=ID_SLACK + 1)
        .map(|back| own.wrapping_sub(back))
        .find(|&id| id != 0 && release(id) == 0)
}

/// What the tap does with one focus notice. Pure, for tests.
///
/// フォーカス通知 1 件に対してイベントタップがどの処理を行うかを表す。
/// テスト用の副作用のない判定。
// 【補足】Pass=そのまま通す、DropOwn=ドライバー自身の奪取通知なので破棄、
// ReleaseAndDrop=保護対象の奪取なので解除してから通知を破棄。
#[derive(Debug, PartialEq, Eq)]
enum NoticeAction {
    Pass,
    /// The driver's own theft while it looks up a target's id: swallow it.
    /// （対象の ID を照会している間のドライバー自身の奪取。通知を握りつぶす）
    DropOwn,
    /// A guarded target stole key focus: release it, then swallow the notice.
    /// （保護対象がキーフォーカスを奪った。奪取を解除してから通知を握りつぶす）
    ReleaseAndDrop,
}

// 【補足】フォーカス通知 1 件を分類する純粋関数。種類 21 かつサブタイプ 0x4000（キーフォーカス喪失）以外は Pass。
// 奪った pid が i32 に収まらない不正値なら Pass。奪ったのがドライバー自身なら DropOwn、
// 保護対象なら ReleaseAndDrop、それ以外のアプリなら通常どおり Pass。
fn classify_notice(
    event_type: u32,
    subtype: i64,
    thief_pid: i64,
    own_pid: i32,
    guarded: impl Fn(i32) -> bool,
) -> NoticeAction {
    if event_type != FOCUS_NOTICE_TYPE || subtype != SUBTYPE_LOST_KEY_FOCUS {
        return NoticeAction::Pass;
    }
    let Ok(thief) = i32::try_from(thief_pid) else {
        return NoticeAction::Pass;
    };
    if thief == own_pid {
        NoticeAction::DropOwn
    } else if guarded(thief) {
        NoticeAction::ReleaseAndDrop
    } else {
        NoticeAction::Pass
    }
}

// 【補足】ユーザーの最前面アプリ側のタップのコールバック（observe_event から呼ばれる）。
// `extern "C" fn` は C の呼び出し規約で呼べる関数。戻り値にイベントを返せば通し、null を返せば破棄する。
// ReleaseAndDrop の場合は別スレッドを起動して、メニューウィンドウが現れるのを待つ → 重なり順を戻す →
// 奪取を解除 → 統計を更新、を行う。コールバック内で待つとイベント処理全体が止まるため別スレッドにしている。
// スレッドを起動できなければ、通知を破棄せずそのまま通す（安全側）。
extern "C" fn tap_callback(
    _proxy: *mut c_void,
    event_type: u32,
    event: *mut c_void,
    _user_info: *mut c_void,
) -> *mut c_void {
    if event_type == TAP_DISABLED_BY_TIMEOUT || event_type == TAP_DISABLED_BY_USER_INPUT {
        return event;
    }
    if event.is_null() {
        return event;
    }
    let (subtype, thief) = unsafe {
        (
            CGEventGetIntegerValueField(event, FIELD_SUBTYPE),
            CGEventGetIntegerValueField(event, FIELD_THIEF_PID),
        )
    };
    match classify_notice(
        event_type,
        subtype,
        thief,
        std::process::id() as i32,
        is_guarded,
    ) {
        NoticeAction::Pass => event,
        NoticeAction::DropOwn => std::ptr::null_mut(),
        NoticeAction::ReleaseAndDrop => {
            // Swallow the notice now, so the user's window never resigns key,
            // but release the theft only once the menu window is on screen.
            // Released earlier, AppKit orders the menu's window group to the
            // front, which raises the target's window over the user's.
            // 日本語
            // 通知はすぐ破棄し、ユーザーのウィンドウがキーでなくなることは一度も起きないようにする。ただし奪取の解除は
            // メニューウィンドウが画面に出てから行う。早く解除すると、AppKit がメニューのウィンドウグループを前面に
            // 移し、対象のウィンドウがユーザーのウィンドウより手前に上がってしまうため。
            let thief_pid = thief as i32;
            let spawned = std::thread::Builder::new()
                .name("cua-key-focus-release".into())
                .spawn(move || {
                    wait_for_menu_window(thief_pid, MENU_WAIT);
                    let front = lock().tap.as_ref().map(|tap| tap.pid);
                    if let Some(front) = front {
                        restore_front_if_raised(thief_pid, front);
                    }
                    if release_target_theft() {
                        RELEASED.fetch_add(1, Ordering::Relaxed);
                        tracing::debug!(thief_pid, "released a background key-focus theft");
                    } else {
                        MISSED.fetch_add(1, Ordering::Relaxed);
                        tracing::warn!(thief_pid, "could not release a background key-focus theft");
                    }
                });
            if spawned.is_ok() {
                std::ptr::null_mut()
            } else {
                event
            }
        }
    }
}

/// Make sure the tap sits on `front_pid`, the app that holds key focus.
/// （日本語）キーフォーカスを持つアプリ `front_pid` にタップが仕掛けられていることを保証する。
/// 【補足】既に同じ pid に仕掛けてあれば何もしない。別の pid のタップがあれば止めてから新しく仕掛ける。
/// タップの作成（spawn_tap）は最大 500ms 待つので、その間はロックを手放している。
fn ensure_tap(front_pid: i32) -> bool {
    {
        let mut st = lock();
        if st.tap.as_ref().is_some_and(|tap| tap.pid == front_pid) {
            return true;
        }
        if let Some(old) = st.tap.take() {
            stop_tap(old);
        }
    }
    let Some(tap) = spawn_tap(front_pid) else {
        tracing::warn!(front_pid, "key-focus guard: event tap unavailable");
        return false;
    };
    if let Some(old) = lock().tap.replace(tap) {
        stop_tap(old);
    }
    true
}

/// Make sure a guarded target has a tap that hides the driver's own theft.
/// （日本語）保護中の対象に、ドライバー自身の奪取を隠すタップがあることを保証する。
fn ensure_target_tap(target_pid: i32) -> bool {
    if lock().target_taps.contains_key(&target_pid) {
        return true;
    }
    let Some(tap) = spawn_tap(target_pid) else {
        return false;
    };
    if let Some(old) = lock().target_taps.insert(target_pid, tap) {
        stop_tap(old);
    }
    true
}

/// Tap on a guarded target: drop the "lost key focus" notice the driver's id
/// lookup sends it while its menu holds the keyboard. AppKit ends menu
/// tracking on that notice, which closed popups and context menus the action
/// had just opened. Every other event passes, including the driver's own
/// key-focus changes outside a lookup: the tap outlives the action by the
/// tail, and a foreground action that follows (bring_to_front, then
/// invoke_menu) needs AppKit to see them, or its menu items validate against
/// a stale key window (0.35.4 gate, harness_appkit_invoke_menu_live_path).
///
/// 日本語
/// 保護中の対象側のタップ: メニューがキーボードを握っている間に、ドライバーの ID 照会が対象に送る
/// 「キーフォーカスを失った」通知を破棄する。AppKit はその通知でメニュー追跡を終えるため、操作で
/// 開いたばかりのポップアップやコンテキストメニューが閉じていた。それ以外のイベントはすべて通す。
/// 照会中以外のドライバー自身のキーフォーカス変更も通す: タップは延長保護期間の分だけ操作より長く
/// 生きており、続くフォアグラウンド操作（bring_to_front の後の invoke_menu）では AppKit がそれを見る
/// 必要がある。見えないとメニュー項目が古いキーウィンドウに対して検証されてしまう
/// （0.35.4 のゲートテスト、harness_appkit_invoke_menu_live_path）。
extern "C" fn target_tap_callback(
    _proxy: *mut c_void,
    event_type: u32,
    event: *mut c_void,
    _user_info: *mut c_void,
) -> *mut c_void {
    if event_type == TAP_DISABLED_BY_TIMEOUT || event_type == TAP_DISABLED_BY_USER_INPUT {
        return event;
    }
    if event.is_null() {
        return event;
    }
    let (subtype, thief) = unsafe {
        (
            CGEventGetIntegerValueField(event, FIELD_SUBTYPE),
            CGEventGetIntegerValueField(event, FIELD_THIEF_PID),
        )
    };
    let in_lookup = lock()
        .lookup_until
        .is_some_and(|until| Instant::now() < until);
    if in_lookup && is_own_theft_notice(event_type, subtype, thief, std::process::id() as i32) {
        std::ptr::null_mut()
    } else {
        event
    }
}

/// Whether a notice tells its receiver that the driver itself took key focus.
/// （日本語）その通知が、受信者に「ドライバー自身がキーフォーカスを取った」と伝えるものかどうか。
fn is_own_theft_notice(event_type: u32, subtype: i64, thief_pid: i64, own_pid: i32) -> bool {
    classify_notice(event_type, subtype, thief_pid, own_pid, |_| false) == NoticeAction::DropOwn
}

/// Install a focus-notice tap on `pid` on its own run-loop thread.
/// （日本語）`pid` に対し、専用のランループスレッド上でフォーカス通知のタップを仕掛ける。
/// 【補足】実体は src/input/app_focus.rs の track(pid) が返す FocusLease。監視開始を最大 500ms 待ち、
/// 開始できなければ None。FocusLease が Drop されるとタップも外れる。
fn spawn_tap(pid: i32) -> Option<Tap> {
    let lease = crate::input::app_focus::track(pid).ok()?;
    if !lease.wait_until_monitored(Duration::from_millis(500)) {
        return None;
    }
    Some(Tap { pid, _lease: lease })
}
// 【補足】Tap を Drop して（＝内部の FocusLease を解放して）タップを外す。意図を明示するための関数。
fn stop_tap(tap: Tap) {
    drop(tap);
}

// 【補足】src/input/app_focus.rs のタップ処理から、受け取ったイベントごとに呼ばれる入口。
// pid がユーザー側のタップなら tap_callback、保護対象側なら target_tap_callback に振り分け、
// どちらでもなければそのまま通す。戻り値が null ならイベントは破棄される。
pub(crate) fn observe_event(pid: i32, event_type: u32, event: *mut c_void) -> *mut c_void {
    let (front, target) = {
        let state = lock();
        (
            state.tap.as_ref().is_some_and(|tap| tap.pid == pid),
            state.target_taps.contains_key(&pid),
        )
    };
    if front {
        tap_callback(
            std::ptr::null_mut(),
            event_type,
            event,
            std::ptr::null_mut(),
        )
    } else if target {
        target_tap_callback(
            std::ptr::null_mut(),
            event_type,
            event,
            std::ptr::null_mut(),
        )
    } else {
        event
    }
}

/// Remove the tap once nothing has been guarded for a while, so the driver
/// does not keep a tap on the user's app between tasks.
///
/// しばらく保護対象がない場合はタップを削除し、タスクとタスクの
/// 間にドライバーがユーザーのアプリにタップを残さないようにする。
fn schedule_idle_teardown() {
    let _ = std::thread::Builder::new()
        .name("cua-key-focus-guard-idle".into())
        .spawn(|| {
            std::thread::sleep(TAIL + Duration::from_secs(1));
            let mut st = lock();
            let now = Instant::now();
            st.guarded
                .retain(|_, (leases, until, _)| *leases > 0 || now < *until);
            let idle: Vec<i32> = st
                .target_taps
                .keys()
                .filter(|pid| !st.guarded.contains_key(pid))
                .copied()
                .collect();
            for pid in idle {
                if let Some(tap) = st.target_taps.remove(&pid) {
                    stop_tap(tap);
                }
            }
            if st.guarded.is_empty() {
                if let Some(tap) = st.tap.take() {
                    stop_tap(tap);
                }
            }
        });
}

// 【補足】テスト。OS に依存する部分を避け、純粋関数（classify_notice, guard_applies,
// release_newest_theft_below, target_above_front_in など）と状態マップの更新を検証する。
#[cfg(test)]
mod tests {
    use super::*;

    const OWN: i32 = 100;

    // 【補足】release_guard がその pid のリースを 1 つだけ減らし、延長保護期間（TAIL）を設定し直し、
    // 世代番号や他の pid の登録には影響しないことを確認する。リース 0 でも期限内なら保護が続くことも検証する。
    // 実際の pid と衝突しないよう負の pid を使っている。
    #[test]
    fn failed_arming_releases_only_its_registration_and_retains_the_tail() {
        let pid = -21001;
        let other = -21002;
        let before = Instant::now();
        {
            let mut st = lock();
            st.guarded.insert(pid, (2, before, 19));
            st.guarded.insert(other, (1, before, 23));
        }

        release_guard(pid);
        {
            let st = lock();
            let &(leases, until, epoch) = st.guarded.get(&pid).unwrap();
            assert_eq!(leases, 1);
            assert_eq!(epoch, 19);
            assert!(until >= before + TAIL);
            assert_eq!(st.guarded.get(&other), Some(&(1, before, 23)));
        }

        release_guard(pid);
        let mut st = lock();
        let &(leases, until, epoch) = st.guarded.get(&pid).unwrap();
        assert_eq!(leases, 0);
        assert!(guard_applies(leases, until, epoch, Instant::now(), epoch));
        assert_eq!(st.guarded.get(&other), Some(&(1, before, 23)));
        st.guarded.remove(&pid);
        st.guarded.remove(&other);
    }

    // 【補足】保護対象（42）の奪取通知は「解除して破棄」に分類されることを確認する。
    #[test]
    fn a_guarded_target_theft_is_released_and_swallowed() {
        let action = classify_notice(21, 0x4000, 42, OWN, |pid| pid == 42);
        assert_eq!(action, NoticeAction::ReleaseAndDrop);
    }

    // 【補足】テスト用に WindowInfo を簡単に作るヘルパー。window_id は z_index と同じ値にしている。
    fn win(pid: i32, layer: i32, z_index: usize) -> crate::windows::WindowInfo {
        crate::windows::WindowInfo {
            window_id: z_index as u32,
            pid,
            app_name: String::new(),
            title: String::new(),
            bounds: crate::windows::WindowBounds {
                x: 0.0,
                y: 0.0,
                width: 400.0,
                height: 300.0,
            },
            layer,
            z_index,
            is_on_screen: true,
            current_space_id: None,
            on_current_space: None,
            space_ids: None,
        }
    }

    // 【補足】自己アクティブ化の取り消し対象になるのは「対象自身が最前面になった」場合だけであることを確認する。
    #[test]
    fn only_the_targets_own_activation_is_reverted() {
        // The target is WindowServer's front process: it activated itself.
        // WindowServer の最前面プロセスが対象アプリなので、対象が自らアクティブになった。
        assert!(super::target_self_activated(Some(7), 7, OWN));
        // The user's app is still in front, or a third app took it (not ours
        // to undo), or nothing is known.
        // ユーザーのアプリが引き続き前面にあるか、別のアプリが前面に出たか、状態が不明。
        // 別のアプリのアクティブ化はここで戻す対象ではない。
        assert!(!super::target_self_activated(Some(OWN), 7, OWN));
        assert!(!super::target_self_activated(Some(9), 7, OWN));
        assert!(!super::target_self_activated(None, 7, OWN));
        // A target that is the user's app is never reverted.
        // 対象がユーザーのアプリであれば、アクティブ化を取り消すことはない。
        assert!(!super::target_self_activated(Some(7), 7, 7));
    }

    // 【補足】対象ウィンドウがユーザーのウィンドウより手前にあるかの判定（メニューレベルの除外を含む）を確認する。
    #[test]
    fn a_target_window_above_the_users_window_is_detected() {
        // z_index: higher is closer to the front.
        // z_index は値が大きいほど手前にある。
        let raised = [win(7, 0, 3), win(42, 0, 5), win(7, 0, 4)];
        assert!(target_above_front_in(&raised, 42, 7));
        let below = [win(7, 0, 5), win(42, 0, 3)];
        assert!(!target_above_front_in(&below, 42, 7));
        // A menu-level window does not count; only normal windows are raised.
        // メニューレベルのウィンドウは数えない。
        // 手前に戻す対象は通常のウィンドウだけ。
        let menu_only = [win(7, 0, 4), win(42, 101, 9), win(42, 0, 2)];
        assert!(!target_above_front_in(&menu_only, 42, 7));
        // Without a window of either app there is nothing to restore.
        // どちらかのアプリのウィンドウがなければ、復元するものがない。
        assert!(!target_above_front_in(&[win(42, 0, 9)], 42, 7));
    }

    /// The target's tap hides only the driver's own id lookup: AppKit closes
    /// an open menu when its app is told it lost key focus (0.35.3 release
    /// gate: popup click, popup set_value and context menu all closed).
    ///
    /// （日本語）対象側のタップが隠すのは、ドライバー自身の ID 照会による通知だけである。アプリが
    /// キーフォーカスを失ったと通知されると、AppKit は開いているメニューを閉じてしまう
    /// （0.35.3 のリリースゲート: ポップアップのクリック、ポップアップの set_value、コンテキストメニューが全部閉じた）。
    #[test]
    fn the_target_tap_drops_only_the_drivers_own_theft_notice() {
        assert!(is_own_theft_notice(21, 0x4000, OWN as i64, OWN));
        // Another app taking key focus still closes the menu, as it should.
        // 別のアプリにキーフォーカスが移ったときは、通常どおりメニューが閉じる。
        assert!(!is_own_theft_notice(21, 0x4000, 42, OWN));
        // Other notices and event types pass.
        // それ以外の通知や種類のイベントはそのまま通す。
        assert!(!is_own_theft_notice(21, 0x2000, OWN as i64, OWN));
        assert!(!is_own_theft_notice(10, 0x4000, OWN as i64, OWN));
    }

    // 【補足】保護の判定が「リースか延長期間が有効」かつ「世代番号が一致」の両方を要することを確認する。
    #[test]
    fn an_intentional_activation_ends_the_guard() {
        let now = Instant::now();
        let later = now + Duration::from_secs(3);
        // Live lease or tail, same epoch: guarded.
        // リースが有効か延長保護期間中で、世代が同じなら、保護の対象。
        assert!(guard_applies(1, now, 5, now, 5));
        assert!(guard_applies(0, later, 5, now, 5));
        // The driver activated an app since (bring_to_front in the tail):
        // the target's key-focus change is that activation, not a menu.
        // 保護の開始後にドライバーがアプリをアクティブにした（延長保護期間中の bring_to_front）。
        // 対象のキーフォーカスの変化はこのアクティブ化によるもので、メニューが原因ではない。
        assert!(!guard_applies(0, later, 5, now, 6));
        assert!(!guard_applies(1, later, 5, now, 6));
        // Tail over.
        // 延長保護期間が終了した。
        assert!(!guard_applies(0, now, 5, later, 5));
    }

    // 【補足】ドライバー自身の奪取通知は破棄（DropOwn）に分類されることを確認する。
    #[test]
    fn the_drivers_own_theft_is_swallowed() {
        assert_eq!(
            classify_notice(21, 0x4000, OWN as i64, OWN, |_| false),
            NoticeAction::DropOwn
        );
    }

    // 【補足】保護対象以外のアプリや、対象外の通知・イベント種類・不正な pid は、すべてそのまま通すことを確認する。
    #[test]
    fn other_apps_and_other_notices_pass_through() {
        // An app the driver is not acting on keeps normal macOS behaviour.
        // ドライバーが操作していないアプリは macOS 標準の挙動を保つ。
        assert_eq!(
            classify_notice(21, 0x4000, 7, OWN, |pid| pid == 42),
            NoticeAction::Pass
        );
        // "Key focus returned" and other subtypes are never touched.
        // 「キーフォーカスが戻った」という通知や、それ以外のサブタイプには手を加えない。
        assert_eq!(
            classify_notice(21, 0x8000, 42, OWN, |_| true),
            NoticeAction::Pass
        );
        // Other event types are never touched.
        // ほかの種類のイベントにも手を加えない。
        assert_eq!(
            classify_notice(13, 0x4000, 42, OWN, |_| true),
            NoticeAction::Pass
        );
        // A malformed pid passes.
        // 不正な形式の PID もそのまま通す。
        assert_eq!(
            classify_notice(21, 0x4000, i64::MAX, OWN, |_| true),
            NoticeAction::Pass
        );
    }

    // 【補足】奪取 ID の探索（release_newest_theft_below）の挙動を、具体的な ID の並びで確認する。
    #[test]
    fn the_targets_theft_is_the_newest_live_one_below_the_drivers() {
        // The target stole id 41 and the driver's lookup took 42.
        // 対象が ID 41 を奪い、ドライバーの照会が 42 を取った場合。
        let mut tried = Vec::new();
        let released = release_newest_theft_below(42, |id| {
            tried.push(id);
            if id == 41 {
                0
            } else {
                1010
            }
        });
        assert_eq!(released, Some(41));
        assert_eq!(tried, vec![41]);

        // Another app stole in between and already let go: skip its id.
        // 間に別のアプリが奪取して既に解放していた場合: その ID（41）は飛ばす。
        assert_eq!(
            release_newest_theft_below(42, |id| if id == 40 { 0 } else { 1010 }),
            Some(40)
        );

        // Nothing live within reach: nothing is released, and the search
        // never goes further back than the slack allows.
        // 届く範囲に有効な奪取が無い場合: 何も解除されず、探索は許容範囲（slack）より古くは遡らない。
        let mut tried = Vec::new();
        let released = release_newest_theft_below(42, |id| {
            tried.push(id);
            1010
        });
        assert_eq!(released, None);
        assert_eq!(tried, vec![41, 40, 39, 38]);

        // Id 0 means "no theft" and is never released.
        // ID 0 は「奪取なし」を意味し、決して解除対象にしない。
        let mut tried = Vec::new();
        release_newest_theft_below(2, |id| {
            tried.push(id);
            1010
        });
        assert!(!tried.contains(&0));
    }

    /// Arming the guard runs before every background action, while the user
    /// may be typing. It must not steal key focus: a key event that reached
    /// WindowServer in that instant went to the driver and was lost (0.35.2,
    /// one keystroke in about 600 to 2500 during an agent run).
    ///
    /// ガードを準備する処理は、バックグラウンド操作を行うたびに、
    /// ユーザーが入力中かもしれない時点で実行される。
    /// この処理でキーフォーカスを奪ってはいけない。
    /// その瞬間に WindowServer に届いたキーイベントがドライバーに渡って失われていたため。
    /// バージョン 0.35.2 では、エージェントの動作中におよそ 600～2500 打鍵につき 1 打鍵が失われた。
    /// 【補足】このテストは自分自身のソースコード（include_str!）を文字列として読み、protect() の本体に
    /// キーフォーカスを動かす関数名が含まれないことを検査する。そのため protect() 内のコメントにも
    /// それらの関数名を書いてはいけない。
    #[test]
    fn arming_the_guard_never_steals_key_focus() {
        let source = include_str!("key_focus_guard.rs");
        let body = |name: &str| {
            let start = source
                .find(&format!("pub fn {name}("))
                .unwrap_or_else(|| panic!("{name} not found"));
            let end = source[start..].find("\n}\n").expect("end of fn") + start;
            &source[start..end]
        };
        let protect = body("protect");
        for call in ["steal_key_focus", "calibrate", "release_target_theft"] {
            assert!(!protect.contains(call), "protect() must not call {call}");
        }
    }
}
