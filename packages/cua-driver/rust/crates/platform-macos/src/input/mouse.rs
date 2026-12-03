//! Background mouse event synthesis via SLEventPostToPid (SkyLight SPI),
//! with fallback to the public CGEvent::post_to_pid for older OS releases.
//!
//! SLEventPostToPid goes through the IOHIDPostEvent path which:
//! - Triggers CGSTickleActivityMonitor (required for Catalyst / Chromium)
//! - Reaches Mac Catalyst windows that CGEventPostToPid misses
//!
//! Mouse events do NOT attach the SLSEventAuthenticationMessage envelope
//! (Swift reference: `attachAuthMessage: false`) — the auth envelope routes
//! events through a direct Mach delivery path that bypasses
//! cgAnnotatedSessionEventTap, which Chromium's window handler subscribes to.
//!
//! 日本語
//! SLEventPostToPid（SkyLight の非公開 API＝SPI）を使って、バックグラウンドのアプリへ
//! マウスイベントを合成して送る。古い OS では公開 API の CGEvent::post_to_pid にフォールバックする。
//!
//! SLEventPostToPid は IOHIDPostEvent の経路を通るため、次の利点がある。
//! - CGSTickleActivityMonitor が呼ばれる（Catalyst / Chromium が入力を「本物」と認めるのに必要）
//! - CGEventPostToPid では届かない Mac Catalyst のウィンドウにも届く
//!
//! マウスイベントには SLSEventAuthenticationMessage（認証エンベロープ）を付けない
//! （Swift 参照実装でも `attachAuthMessage: false`）。認証エンベロープを付けると、イベントは
//! Mach の直接配送経路を通り、Chromium のウィンドウハンドラーが購読している
//! cgAnnotatedSessionEventTap を素通りしてしまうため。
//!
//! 【補足】このファイルの役割: クリック・ドラッグ・スクロールなどのマウス操作を
//! macOS のネイティブイベント（CGEvent）として組み立て、対象プロセス（pid）へ送る低水準層。
//! - 主な呼び出し元: src/tools/click.rs, right_click.rs, double_click.rs, drag.rs, scroll.rs
//!   （エージェントが呼ぶ「ツール」の実装）、src/browser/setup_ui.rs。
//! - 送信方式は大きく 2 種類ある。
//!   1. PID 宛て（バックグラウンド操作）: ユーザーの作業中ウィンドウを前面に出さずに、
//!      特定アプリへだけイベントを届ける。SkyLight SPI と公開 API の 2 経路を使い分ける。
//!   2. グローバル HID タップ宛て（`*_desktop` / `*_foreground*`）: 本物のマウス操作と同じく、
//!      画面上で一番手前にあるものへ届く。実カーソルも動く。
//! - CGEvent の整数フィールド（f40, f51, f58, f91, f92 など）に値を書き込む「スタンプ」処理で、
//!   Chromium や AppKit がイベントを正しいウィンドウ・正しいジェスチャーとして扱えるようにしている。
//! - SkyLight 関数の解決（dlsym）は src/input/skylight.rs が担当する。

use core_graphics::{
    event::{CGEvent, CGEventFlags, CGEventType, CGMouseButton},
    event_source::CGEventSource,
    geometry::CGPoint,
};
use foreign_types::ForeignType;

// 【補足】マウスイベントをどの経路で送るかの方針。
// - Both: SkyLight と公開 API の両方で送る（従来の「念のため両方」方式）。
// - SkyLightPreferred: SkyLight が使えればそれだけ、使えなければ公開 API だけ（1 回だけ送る）。
// - PublicOnly: 公開 API（CGEvent::post_to_pid）だけを使う。
// Rust の enum は Java の enum と似ているが、`#[derive(...)]` で比較・コピー・デバッグ表示を自動実装している。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum MousePostMode {
    Both,
    SkyLightPreferred,
    PublicOnly,
}

// 【補足】ウィンドウ指定クリックの配送方式。ツール引数の delivery_mode（background / foreground）に対応する。
// Background は Chromium 互換のスタンプ付きレシピ（click_at_xy_chromium）、
// Foreground は公開 API だけを使う通常のクリック（click_at_xy_inner）に振り分けられる。
#[derive(Clone, Copy)]
pub enum WindowClickDelivery {
    Background,
    Foreground,
}

impl WindowClickDelivery {
    pub fn from_foreground(foreground: bool) -> Self {
        if foreground {
            Self::Foreground
        } else {
            Self::Background
        }
    }
}

// 【補足】MousePostMode と SkyLight の利用可否から決まる「実際の送信経路」。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PostRoute {
    SkyLight,
    PublicPid,
    Both,
}

// 【補足】送信方針（mode）と SkyLight SPI が解決できたかどうかから、実際の送信経路を決める純粋関数。
// `MousePostMode::SkyLightPreferred if skylight_available` の `if` はマッチガード（条件付きの分岐）。
fn post_route(mode: MousePostMode, skylight_available: bool) -> PostRoute {
    match mode {
        MousePostMode::Both => PostRoute::Both,
        MousePostMode::SkyLightPreferred if skylight_available => PostRoute::SkyLight,
        MousePostMode::SkyLightPreferred | MousePostMode::PublicOnly => PostRoute::PublicPid,
    }
}

// 【補足】すべての PID 宛てマウスイベントの最終的な送信口。
// テストビルド（`#[cfg(test)]`）のときは、同名の変数 `available` を再定義（シャドーイング）して
// テストが指定した SkyLight 可否を使い、さらに post_sink にイベントを記録して実際の送信を省く。
// これにより、macOS の実イベント送信をせずに「どの経路で何回送ったか」をテストで検証できる。
fn dispatch_mouse_event(mode: MousePostMode, pid: i32, event: &CGEvent) {
    let available = crate::input::skylight::is_available();
    #[cfg(test)]
    let available = post_sink::availability().unwrap_or(available);
    let route = post_route(mode, available);
    #[cfg(test)]
    if post_sink::record(route, event) {
        return;
    }
    let ptr = event.as_ptr() as *mut std::ffi::c_void;
    match route {
        PostRoute::Both => {
            crate::input::skylight::post_to_pid(pid as libc::pid_t, ptr, false);
            event.post_to_pid(pid as libc::pid_t);
        }
        PostRoute::SkyLight => {
            crate::input::skylight::post_to_pid(pid as libc::pid_t, ptr, false);
        }
        PostRoute::PublicPid => event.post_to_pid(pid as libc::pid_t),
    }
}

/// Left-click at `(x, y)` screen coordinates, posted to `pid`.
///
/// Window-local coordinates for backgrounded targets: if `window_local` is
/// `Some((wx, wy))`, stamps a window-local point via `CGEventSetWindowLocation`
/// SPI so WindowServer's hit-test uses the local point directly.
///
/// 画面座標 `(x, y)` での左クリックを `pid` に送る。
///
/// 背面にある対象用のウィンドウ内座標。`window_local` が `Some((wx, wy))` の
/// 場合、SPI の `CGEventSetWindowLocation` でウィンドウ内の点をイベントに
/// 記録し、WindowServer がその点を直接ヒットテストに使えるようにする。
///
/// 【注意: 実装との差異】上の説明は `window_local` 引数に触れているが、この関数には
/// その引数が無く、ウィンドウ内座標は常に None で送る。ウィンドウ内座標を指定したい場合は
/// `click_at_xy_with_window_local` / `click_at_xy_with_window_delivery` を使う。
/// 【補足】送信方針は MousePostMode::Both（SkyLight と公開 API の両方に送る）。
pub fn click_at_xy(
    pid: i32,
    x: f64,
    y: f64,
    count: usize,
    modifiers: &[&str],
) -> anyhow::Result<()> {
    click_at_xy_inner(pid, x, y, None, None, count, modifiers, MousePostMode::Both)
}

/// Screen-absolute click posted to the GLOBAL HID tap (`CGEventTapLocation::HID`),
/// NOT routed to any pid — the OS delivers it to whichever window owns the
/// screen point, the macOS analogue of Windows' `WindowFromPoint` + `SendInput`
/// desktop-scope click. This backs the `capture_scope="desktop"`, window-less
/// (no pid/window_id) branch of the `click` tool: the agent has located the
/// target by vision in `get_desktop_state` and clicks true screen pixels.
///
/// Unlike the pid-routed `click_at_xy`, this honors the real foreground/Z order
/// (it lands on whatever is visually on top at the point) — exactly the
/// foreground, vision-driven model that complements the background contract.
///
/// グローバル HID タップ（`CGEventTapLocation::HID`）に送る画面絶対座標でのクリック。
/// PID では配送先を指定せず、OS がその画面上の点を所有するウィンドウへ届ける。
/// Windows の `WindowFromPoint` と `SendInput` によるデスクトップ対象の
/// クリックに相当する。`click` ツールで `capture_scope="desktop"` を
/// 指定し pid も window_id も持たない分岐に使う。エージェントは `get_desktop_state` の
/// 画面を見て対象を特定し、実際の画面のピクセル位置をクリックする。
///
/// PID 宛ての `click_at_xy` と異なり、実際の最前面と重なり順に従い、
/// その点で見た目に一番上にあるものへ届く。これはバックグラウンド操作の
/// 仕様を補完する、画面を見てフォアグラウンドを操作する方式である。
// 【補足】修飾キー無し・カーソルを元に戻さない版。実処理は click_at_xy_desktop_inner。
pub fn click_at_xy_desktop(x: f64, y: f64, count: usize, button: &str) -> anyhow::Result<()> {
    click_at_xy_desktop_inner(x, y, count, button, &[], false)
}

/// Global HID click with physical modifier transitions. The caller must guard
/// the exact foreground window because this transport has no pid addressing.
///
/// 物理的な修飾キーの押下・解放を伴うグローバル HID クリック。
/// この経路では PID で配送先を選べないので、呼び出し元は意図した
/// ウィンドウが最前面にあることをガードで保証する必要がある。
pub fn click_at_xy_desktop_with_modifiers(
    x: f64,
    y: f64,
    count: usize,
    button: &str,
    modifiers: &[&str],
) -> anyhow::Result<()> {
    click_at_xy_desktop_inner(x, y, count, button, modifiers, false)
}

/// Global HID modifier click that restores the user's hardware cursor after
/// the event pair has been queued.
///
/// 修飾キーを伴うグローバル HID クリック。押下と解放のイベントを
/// キューに入れた後、利用者の実際のカーソルを元の位置に戻す。
pub fn click_at_xy_desktop_with_modifiers_preserving_cursor(
    x: f64,
    y: f64,
    count: usize,
    button: &str,
    modifiers: &[&str],
) -> anyhow::Result<()> {
    click_at_xy_desktop_inner(x, y, count, button, modifiers, true)
}

// 【補足】グローバル HID クリックの共通実装。処理手順:
//   1. preserve_cursor が true なら、現在のカーソル位置（prior）を記録しておく。
//   2. ボタン種別から「押下イベント型・解放イベント型・ボタン」を決める。
//   3. 実カーソルを対象点へワープさせ、40ms 待って WindowServer に反映させる。
//   4. 修飾キーを実際に押した状態にしたうえで、押下→28ms→解放 を count 回送る（ダブルクリック等）。
//   5. 40ms 待ってから、必要なら記録しておいたカーソル位置へ戻す。
// HID タップ宛てなので pid 指定は無く、画面上で一番手前のウィンドウが受け取る。
fn click_at_xy_desktop_inner(
    x: f64,
    y: f64,
    count: usize,
    button: &str,
    modifiers: &[&str],
    preserve_cursor: bool,
) -> anyhow::Result<()> {
    use core_graphics::display::CGDisplay;
    use core_graphics::event::CGEventTapLocation;
    let source = crate::input::new_event_source()
        .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;
    // 【補足】空のイベントを 1 つ作り、その location() で現在のカーソル位置を取得するテクニック。
    let prior = if preserve_cursor {
        Some(
            CGEvent::new(source.clone())
                .map_err(|_| anyhow::anyhow!("CGEvent::new failed"))?
                .location(),
        )
    } else {
        None
    };
    let point = CGPoint::new(x, y);
    let (down_ty, up_ty, btn) = match button {
        "right" => (
            CGEventType::RightMouseDown,
            CGEventType::RightMouseUp,
            CGMouseButton::Right,
        ),
        "middle" => (
            CGEventType::OtherMouseDown,
            CGEventType::OtherMouseUp,
            CGMouseButton::Center,
        ),
        _ => (
            CGEventType::LeftMouseDown,
            CGEventType::LeftMouseUp,
            CGMouseButton::Left,
        ),
    };
    // Warp the REAL cursor to the point first (the macOS peer of Linux XTest's
    // pointer warp). A synthetic MouseMoved event does not relocate the hardware
    // cursor, and AppKit hit-tests some clicks against the actual cursor
    // position, so without the warp the down/up can miss the target. Desktop
    // scope is the foreground modality, so moving the visible cursor is expected.
    // 最初に実際のカーソルを指定点へ直接移動させる。Linux の XTest でポインター位置を
    // 移す処理に相当する。合成した MouseMoved だけでは実際のカーソルは動かず、
    // AppKit は一部のクリックで実際のカーソル位置を基準にヒットテストを行うため、
    // この移動がなければ押下・解放が対象から外れ得る。デスクトップ対象の操作は
    // フォアグラウンドで行うため、表示中のカーソルが動くのは想定どおりである。
    let _ = CGDisplay::warp_mouse_cursor_position(point);
    // Re-couple cursor + mouse-delta so the synthesized click hit-tests at the
    // warped point, not the pre-warp one.
    // カーソル位置とマウスの相対移動を再び結び付け、合成クリックの
    // ヒットテストが移動前ではなく移動後の点で行われるようにする。
    unsafe { CGAssociateMouseAndMouseCursorPosition(true) };
    std::thread::sleep(std::time::Duration::from_millis(40));
    // 【補足】with_global_modifier_keys（src/input/keyboard.rs）は、指定の修飾キーを HID で押下し、
    // クロージャー実行後に必ず解放するヘルパー。クロージャーには修飾キーのフラグ（flags）が渡される。
    // MOUSE_EVENT_CLICK_STATE に 1, 2, ... を設定すると、OS はそれをシングル／ダブルクリックとして解釈する。
    let result = super::keyboard::with_global_modifier_keys(modifiers, |flags| {
        for pair_index in 0..count.max(1) {
            let down = CGEvent::new_mouse_event(source.clone(), down_ty, point, btn)
                .map_err(|_| anyhow::anyhow!("CGEvent::new_mouse_event(down) failed"))?;
            down.set_flags(flags);
            down.set_integer_value_field(
                core_graphics::event::EventField::MOUSE_EVENT_CLICK_STATE,
                (pair_index + 1) as i64,
            );
            down.post(CGEventTapLocation::HID);
            std::thread::sleep(std::time::Duration::from_millis(28));
            let up = CGEvent::new_mouse_event(source.clone(), up_ty, point, btn)
                .map_err(|_| anyhow::anyhow!("CGEvent::new_mouse_event(up) failed"))?;
            up.set_flags(flags);
            up.set_integer_value_field(
                core_graphics::event::EventField::MOUSE_EVENT_CLICK_STATE,
                (pair_index + 1) as i64,
            );
            up.post(CGEventTapLocation::HID);
            if count > 1 {
                std::thread::sleep(std::time::Duration::from_millis(80));
            }
        }
        Ok(())
    });

    // Let AppKit consume the up event before the pointer is restored. The
    // exact foreground guard remains active around this entire helper.
    // ポインターを元に戻す前に、AppKit がボタンの解放イベントを処理できるようにする。
    // 指定のウィンドウを最前面に保つガードは、この補助関数全体を通じて有効である。
    std::thread::sleep(std::time::Duration::from_millis(40));
    if let Some(prior) = prior {
        let _ = CGDisplay::warp_mouse_cursor_position(prior);
        unsafe { CGAssociateMouseAndMouseCursorPosition(true) };
    }
    result
}

/// Move the real hardware cursor to a logical desktop point.
///
/// 実際のハードウェアカーソルを、デスクトップの論理座標で示す点へ移動する。
pub fn move_cursor_desktop(x: f64, y: f64) -> anyhow::Result<()> {
    use core_graphics::display::CGDisplay;
    let point = CGPoint::new(x, y);
    CGDisplay::warp_mouse_cursor_position(point)
        .map_err(|error| anyhow::anyhow!("CGWarpMouseCursorPosition failed: {error:?}"))?;
    unsafe { CGAssociateMouseAndMouseCursorPosition(true) };
    Ok(())
}

/// Scroll the foreground desktop surface at a logical screen point through the
/// global HID queue. Mirrors computer-server's pynput wheel behavior while
/// preserving cua-driver's explicit direction/amount contract.
///
/// グローバル HID キューを通じて、論理画面座標の指定点にあるフォアグラウンドの
/// 画面をスクロールする。方向と量を明示する cua-driver の契約を
/// 保ち、computer-server の pynput によるホイール動作に合わせる。
///
/// 【補足】主な呼び出し元は src/tools/scroll.rs（デスクトップ対象のスクロール）。
/// 実カーソルを指定点へ移動してから、ticks 回だけホイールイベントを HID タップへ送る。
pub fn scroll_wheel_desktop(
    x: f64,
    y: f64,
    delta_y_per_tick: i32,
    delta_x_per_tick: i32,
    ticks: usize,
) -> anyhow::Result<()> {
    use core_graphics::event::{CGEventTapLocation, ScrollEventUnit};

    move_cursor_desktop(x, y)?;
    std::thread::sleep(std::time::Duration::from_millis(40));
    for _ in 0..ticks.max(1) {
        // AppKit does not reliably consume synthetic LINE-unit events posted
        // through the global HID queue. pynput's proven macOS desktop path uses
        // PIXEL units, a null source, and scales each logical wheel notch to ten
        // pixels. Keep that exact controller convention instead of attaching
        // synthetic source state unrelated to the physical pointer we warped.
        // グローバル HID キューへ行単位（LINE）で送った合成イベントは、AppKit が安定して
        // 処理できない。macOS のデスクトップで動作実績のある pynput は、ピクセル単位（PIXEL）、
        // null のソースを使い、ホイールの論理的な1目盛りを10ピクセルに換算する。この規約を
        // そのまま使い、直接移動した実際のポインターと無関係な合成ソースの状態を添えない。
        // 【補足】1 目盛りあたりの移動量を 12 で割ってピクセル量にし、±100 に制限する
        // （例: 120 → 10 ピクセル。120 は Windows の WHEEL_DELTA に合わせた単位と思われる【推測】）。
        let wheel_y = (delta_y_per_tick / 12).clamp(-100, 100);
        let wheel_x = (delta_x_per_tick / 12).clamp(-100, 100);
        let event_ref = unsafe {
            CGEventCreateScrollWheelEvent2(
                std::ptr::null_mut(),
                ScrollEventUnit::PIXEL,
                2,
                wheel_y,
                wheel_x,
                0,
            )
        };
        if event_ref.is_null() {
            return Err(anyhow::anyhow!("CGEventCreateScrollWheelEvent2 failed"));
        }
        let event = unsafe { CGEvent::from_ptr(event_ref) };
        event.set_flags(super::keyboard::held_flags());
        event.post(CGEventTapLocation::HID);
        std::thread::sleep(std::time::Duration::from_millis(30));
    }
    Ok(())
}

/// Click one exact desktop point, then restore the user's cursor position.
///
/// This is intentionally narrower than the public desktop click path. It is
/// used only by approved, bounded setup flows after an accessibility element
/// has proven the exact target point and window.
///
/// デスクトップの特定の一点をクリックしてから、利用者のカーソルを元の位置に戻す。
///
/// 公開のデスクトップクリック経路よりも意図的に用途を絞っている。
/// 承認済みで範囲の限られたセットアップ手順で、アクセシビリティ要素によって
/// 対象の点とウィンドウを厳密に確認した後にだけ使用する。
// 【補足】呼び出し元は src/browser/setup_ui.rs（ブラウザ拡張のセットアップ画面で、
// アクセシビリティで位置を確認したボタンを押す処理）。
pub fn click_at_xy_desktop_preserving_cursor(x: f64, y: f64) -> anyhow::Result<()> {
    click_at_xy_desktop_inner(x, y, 1, "left", &[], true)
}

// 【補足】`extern "C"` ブロックは C 関数（ここでは CoreGraphics フレームワーク）の宣言。
// Java の JNI の native メソッド宣言に近く、呼び出しは `unsafe` ブロック内で行う必要がある。
extern "C" {
    /// Quartz's non-variadic scroll-event constructor. The public desktop
    /// path intentionally passes a null source to match real mouse-controller
    /// libraries such as pynput.
    ///
    /// Quartz の可変長引数を取らないスクロールイベントの
    /// コンストラクター。公開のデスクトップ操作では pynput などの実際の
    /// マウスコントローラーライブラリと同様に、意図して null のソースを渡す。
    fn CGEventCreateScrollWheelEvent2(
        source: core_graphics::sys::CGEventSourceRef,
        units: core_graphics::event::CGScrollEventUnit,
        wheel_count: u32,
        wheel1: i32,
        wheel2: i32,
        wheel3: i32,
    ) -> core_graphics::sys::CGEventRef;

    /// Reconnect the mouse-delta stream to the (just-warped) cursor position so a
    /// synthesized click hit-tests at the new location, not the pre-warp one.
    ///
    /// マウスの相対移動のストリームを移動直後のカーソル位置に結び直し、
    /// 合成クリックが移動前ではなく新しい位置でヒットテストされるようにする。
    fn CGAssociateMouseAndMouseCursorPosition(connected: bool) -> i32;
}

/// Post a foreground window-targeted click once through the public pid API.
///
/// 公開の PID 指定 API を使い、対象ウィンドウ宛てのフォアグラウンドクリックを1回送る。
// The flattened arguments mirror the native event fields used by existing callers.
// 個別に並べた引数は、従来の呼び出し元が使用する
// ネイティブイベントのフィールドに対応する。
#[allow(clippy::too_many_arguments)]
pub fn click_at_xy_with_window_local(
    pid: i32,
    x: f64,
    y: f64,
    wx: f64,
    wy: f64,
    wid: u32,
    count: usize,
    modifiers: &[&str],
) -> anyhow::Result<()> {
    click_at_xy_with_window_delivery(
        pid,
        x,
        y,
        wx,
        wy,
        wid,
        count,
        modifiers,
        WindowClickDelivery::Foreground,
    )
}

/// 【補足】ウィンドウ指定クリックの振り分け口。
/// delivery が Background なら Chromium 互換の 5〜7 イベントのレシピ（click_at_xy_chromium）、
/// Foreground なら公開 API だけを使う通常クリック（click_at_xy_inner, MousePostMode::PublicOnly）。
/// 主な呼び出し元: src/tools/click.rs, src/tools/double_click.rs。
#[allow(clippy::too_many_arguments)]
pub fn click_at_xy_with_window_delivery(
    pid: i32,
    x: f64,
    y: f64,
    wx: f64,
    wy: f64,
    wid: u32,
    count: usize,
    modifiers: &[&str],
    delivery: WindowClickDelivery,
) -> anyhow::Result<()> {
    match delivery {
        WindowClickDelivery::Background => {
            click_at_xy_chromium(pid, x, y, wx, wy, wid, count, modifiers)
        }
        WindowClickDelivery::Foreground => click_at_xy_inner(
            pid,
            x,
            y,
            Some((wx, wy)),
            Some(wid),
            count,
            modifiers,
            MousePostMode::PublicOnly,
        ),
    }
}

// 【補足】PID 宛ての左クリックの共通実装。手順:
//   1. イベントソースと修飾キーフラグを用意する。
//   2. window_id が分かっていればクリックグループ ID を作る（全イベントで共通の値）。
//   3. 修飾キーを対象 pid に押した状態にして、mouseMoved（プライマー）を送る。
//   4. 押下→28ms→解放 の組を count 回送る。click_state を 1, 2, ... と増やしてダブルクリック等を表す。
// `|| { ... }` は引数無しのクロージャー（Java のラムダ式に相当）。
fn click_at_xy_inner(
    pid: i32,
    x: f64,
    y: f64,
    window_local: Option<(f64, f64)>,
    wid: Option<u32>,
    count: usize,
    modifiers: &[&str],
    mode: MousePostMode,
) -> anyhow::Result<()> {
    use std::time::{SystemTime, UNIX_EPOCH};

    let source = crate::input::new_event_source()
        .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;
    let point = CGPoint::new(x, y);
    let flags = parse_modifier_flags(modifiers);

    // Shared click-group ID (f58) when window_id is known: keeps all pairs
    // in one gesture so WindowServer / Chromium coalesce them correctly.
    // 日本語
    // window_id が分かっているときは、共通のクリックグループ ID（フィールド f58）を付ける。
    // これで全ての押下・解放の組が 1 つのジェスチャーとして扱われ、WindowServer / Chromium が正しくまとめられる。
    // 【補足】値は現在時刻のナノ秒部分を使っており、呼び出しごとにほぼ一意になる。
    let click_group_id: Option<i64> = wid.map(|_| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .subsec_nanos() as i64
    });

    super::keyboard::with_pid_modifier_keys(pid, modifiers, || {
        // Prime the target window's cursor-tracking state with a leading
        // mouseMoved so an AppKit NSButton / NSView hit-tests the down at the
        // right point. Without it the synthetic mouseDown on a backgrounded
        // AppKit control is silently ignored.
        // 日本語
        // 最初に mouseMoved を送り、対象ウィンドウのカーソル追跡状態を整えておく。これにより
        // AppKit の NSButton / NSView が押下を正しい位置でヒットテストする。これが無いと、
        // バックグラウンドにある AppKit コントロールへの合成 mouseDown は黙って無視される。
        post_mouse_moved_primer_with_mode(
            pid,
            &source,
            point,
            window_local,
            wid,
            click_group_id,
            mode,
        );
        std::thread::sleep(std::time::Duration::from_millis(12));

        for pair_index in 0..count {
            let click_state = (pair_index + 1) as i64;

            let down = CGEvent::new_mouse_event(
                source.clone(),
                CGEventType::LeftMouseDown,
                point,
                CGMouseButton::Left,
            )
            .map_err(|_| anyhow::anyhow!("CGEvent::new_mouse_event(down) failed"))?;
            down.set_flags(flags);

            post_mouse_event_with_mode(
                pid,
                &down,
                window_local,
                wid,
                click_group_id,
                click_state,
                0,
                3,
                mode,
            );
            // 28 ms down→up gap: an NSButton's mouseDown enters a modal
            // tracking loop that polls for the matching mouseUp; too tight a
            // gap can race the loop's first poll and the click is dropped.
            // ボタンを押してから離すまで 28 ミリ秒空ける。NSButton の mouseDown は
            // モーダルな追跡ループに入り、対応する mouseUp が届いたかをポーリングする。
            // 間隔が短すぎると最初のポーリングと行き違いになり、クリックを取りこぼすことがある。
            std::thread::sleep(std::time::Duration::from_millis(28));

            let up = CGEvent::new_mouse_event(
                source.clone(),
                CGEventType::LeftMouseUp,
                point,
                CGMouseButton::Left,
            )
            .map_err(|_| anyhow::anyhow!("CGEvent::new_mouse_event(up) failed"))?;
            up.set_flags(flags);

            post_mouse_event_with_mode(
                pid,
                &up,
                window_local,
                wid,
                click_group_id,
                click_state,
                0,
                3,
                mode,
            );

            if count > 1 {
                std::thread::sleep(std::time::Duration::from_millis(80));
            }
        }
        Ok(())
    })
}

/// Prepare a raw background pixel click by making the target AppKit-active
/// without raising or restacking its window.
///
/// The Swift implementation ran this immediately before the stamped event
/// stream. The original Rust port retained the SkyLight primitive but omitted
/// this call while cursor-overlay repinning was incomplete. Callers should
/// re-pin their overlay after this returns, then post the click sequence.
///
/// Returns whether the private focus-without-raise recipe succeeded. Event
/// posting remains best-effort when the private APIs are unavailable.
///
/// 日本語
/// 生のピクセル座標によるバックグラウンドクリックの準備として、対象アプリを
/// AppKit 上でアクティブにする（ウィンドウを前面に出したり重なり順を変えたりはしない）。
///
/// Swift 実装では、スタンプ付きイベント列を送る直前にこれを実行していた。最初の Rust 移植版は
/// SkyLight のプリミティブは残したものの、カーソルオーバーレイの再配置が未完成だったため
/// この呼び出しを省いていた。呼び出し元はこの関数から戻った後でオーバーレイを再配置し、
/// それからクリックのイベント列を送ること。
///
/// 戻り値は、非公開 API による「前面に出さずにフォーカスする」手順が成功したかどうか。
/// 非公開 API が使えない場合でも、イベント送信はベストエフォートで続行する。
/// 【補足】呼び出し元は src/tools/click.rs。実処理は skylight::activate_without_raise。
pub fn prepare_background_pixel_click(pid: i32, wid: u32) -> bool {
    let activated = crate::input::skylight::activate_without_raise(pid as libc::pid_t, wid);
    // Match Swift's settle interval so AppKit updates its active/key-window
    // routing before the mouseMoved + primer + target stream arrives.
    // Swift と同じ待ち時間を取り、mouseMoved・プライマー・本番のイベント列が届く前に
    // AppKit がアクティブ／キーウィンドウの配送先を更新できるようにする。
    std::thread::sleep(std::time::Duration::from_millis(50));
    activated
}

/// Post the stamped event half of the Chromium-compatible left-click recipe
/// matching Swift's `clickViaAuthSignedPost`.
///
/// The sequence stays PID/window-routed throughout. The caller must first run
/// [`prepare_background_pixel_click`] for background delivery, then re-pin any
/// cursor overlay before entering this event stream.
///  1. Stamped `mouseMoved` at target coords (f0=2, cursor-state primer).
///  2. Off-screen primer down/up at (-1, -1) (f0=1/2) — satisfies Chromium's
///     user-activation gate without hitting any DOM element.
///  3. Target down/up pair(s) at real coordinates (f0=3/3), clickState 1→N.
///
/// All events carry:
///  - f0  = gesture phase marker (move=2, primerDown=1, primerUp=2, target=3)
///  - f1  = mouseEventClickState (1 for single, 1→2 for double)
///  - f3  = 0  (left button)
///  - f7  = 3  (NSEventSubtypeTouch)
///  - f40 = target pid   (Chromium synthetic-event filter)
///  - f51 / f91 / f92 = CGWindowID (window routing)
///  - f58 = constant click-group ID across all events (gesture coalescing)
///  - `CGEventSetWindowLocation` per-event (window-local point)
///
/// Posts through SkyLight once, with the public API used only when the SPI is absent.
///
/// 日本語
/// Chromium 互換の左クリック手順のうち、スタンプ付きイベントを送る後半部分。
/// Swift の `clickViaAuthSignedPost` に対応する。
///
/// イベント列は最初から最後まで PID／ウィンドウ指定で送る。バックグラウンド配送の場合、
/// 呼び出し元は先に [`prepare_background_pixel_click`] を実行し、カーソルオーバーレイを
/// 再配置してからこのイベント列に入ること。
///  1. 対象座標でスタンプ付き `mouseMoved` を送る（f0=2、カーソル状態の下準備）。
///  2. 画面外の (-1, -1) でプライマーの押下・解放を送る（f0=1/2）。DOM 要素に当てずに、
///     Chromium のユーザーアクティベーション（user activation）の条件を満たすため。
///  3. 実座標で本番の押下・解放の組を送る（f0=3/3）。clickState は 1→N。
///
/// すべてのイベントに付けるフィールド:
///  - f0  = ジェスチャーの段階（移動=2、プライマー押下=1、プライマー解放=2、本番=3）
///  - f1  = mouseEventClickState（シングルは 1、ダブルは 1→2）
///  - f3  = 0（左ボタン）
///  - f7  = 3（NSEventSubtypeTouch）
///  - f40 = 対象 pid（Chromium の合成イベントフィルター用）
///  - f51 / f91 / f92 = CGWindowID（ウィンドウへの振り分け用）
///  - f58 = 全イベント共通のクリックグループ ID（ジェスチャーのまとめ用）
///  - イベントごとに `CGEventSetWindowLocation`（ウィンドウ内座標）
///
/// SkyLight で 1 回だけ送る。SPI が無い場合にだけ公開 API を使う。
/// 【補足】ダブルクリックより多い回数は 2 組に切り詰められる（count.clamp(1, 2)）。
// The flattened arguments mirror the native event fields used by existing callers.
// 引数を個別に並べた形は、既存の呼び出し元が
// 使うネイティブイベントの各フィールドに対応する。
#[allow(clippy::too_many_arguments)]
pub fn click_at_xy_chromium(
    pid: i32,
    screen_x: f64,
    screen_y: f64,
    win_local_x: f64,
    win_local_y: f64,
    wid: u32,
    count: usize,
    modifiers: &[&str],
) -> anyhow::Result<()> {
    use std::time::{SystemTime, UNIX_EPOCH};

    let source = crate::input::new_event_source()
        .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;
    let target = CGPoint::new(screen_x, screen_y);
    let off_screen = CGPoint::new(-1.0, -1.0);
    let win_local = (win_local_x, win_local_y);
    let off_local = (-1.0_f64, -1.0_f64);
    let flags = parse_modifier_flags(modifiers);
    let click_pairs = count.clamp(1, 2);
    let window_id = wid as i64;

    // All 5 events share the same click-group ID so WindowServer / Chromium
    // treat the sequence as one gesture (Swift: field 58).
    // 日本語
    // 5 つのイベントすべてで同じクリックグループ ID を共有し、WindowServer / Chromium が
    // 一連の操作を 1 つのジェスチャーとして扱うようにする（Swift ではフィールド 58）。
    let click_group_id = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .subsec_nanos() as i64;

    // Stamp required fields onto a CGEvent.  All captured values are Copy so
    // this closure is Fn (callable multiple times).
    // CGEvent に必要なフィールドを設定する。キャプチャする値は
    // いずれも Copy なので、このクロージャーは Fn として複数回呼び出せる。
    let stamp = |event: &CGEvent, local: (f64, f64), click_state: i64, phase: i64| {
        let ptr = event.as_ptr() as *mut std::ffi::c_void;
        let set = |f: u32, v: i64| {
            crate::input::skylight::set_integer_field(ptr, f, v);
        };
        set(0, phase); // kCGMouseEventNumber (gesture phase) （ジェスチャーの段階）
        set(1, click_state); // kCGMouseEventClickState （クリック回数の状態）
        set(3, 0); // kCGMouseEventButtonNumber (left) （ボタン番号: 左）
        set(7, 3); // kCGMouseEventSubtype (NSEventSubtypeTouch) （サブタイプ: タッチ）
        set(40, pid as i64); // Chromium synthetic-event filter （Chromium の合成イベントフィルター）
        if window_id != 0 {
            set(51, window_id); // windowNumber (NSEvent bridge equivalent) （ウィンドウ番号。NSEvent へのブリッジ相当）
            set(91, window_id); // kCGMouseEventWindowUnderMousePointer （マウス直下のウィンドウ）
            set(92, window_id); // kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent （マウス直下でこのイベントを処理できるウィンドウ）
        }
        set(58, click_group_id); // click-group ID (gesture coalescing) （クリックグループ ID。ジェスチャーのまとめ用）
        crate::input::skylight::set_window_location(ptr, local.0, local.1);
        event.set_flags(flags);
    };

    // 【補足】送信は SkyLightPreferred（SkyLight があればそれだけ、無ければ公開 API だけ）で 1 回だけ。
    // 両方に送ると Chromium が同じクリックを 2 回処理するおそれがあるため。【推測】
    let post = |event: &CGEvent| {
        dispatch_mouse_event(MousePostMode::SkyLightPreferred, pid, event);
    };

    // Step 1: mouseMoved at target (phase=2, clickState=0).
    // 手順 1: 対象位置で mouseMoved を送る（phase=2、clickState=0）。
    let move_event = CGEvent::new_mouse_event(
        source.clone(),
        CGEventType::MouseMoved,
        target,
        CGMouseButton::Left,
    )
    .map_err(|_| anyhow::anyhow!("mouseMoved event creation failed"))?;
    stamp(&move_event, win_local, 0, 2);
    post(&move_event);
    std::thread::sleep(std::time::Duration::from_millis(15));

    // Step 2: off-screen primer click — opens Chromium user-activation gate
    // at an off-screen coordinate that can't hit any DOM element.
    // 手順 2: 画面外でのプライマークリック。DOM 要素に当たらない画面外の座標で、
    // Chromium のユーザーアクティベーションの条件を満たしておく。
    let primer_down = CGEvent::new_mouse_event(
        source.clone(),
        CGEventType::LeftMouseDown,
        off_screen,
        CGMouseButton::Left,
    )
    .map_err(|_| anyhow::anyhow!("primer down event creation failed"))?;
    stamp(&primer_down, off_local, 1, 1);
    post(&primer_down);
    std::thread::sleep(std::time::Duration::from_millis(1));

    let primer_up = CGEvent::new_mouse_event(
        source.clone(),
        CGEventType::LeftMouseUp,
        off_screen,
        CGMouseButton::Left,
    )
    .map_err(|_| anyhow::anyhow!("primer up event creation failed"))?;
    stamp(&primer_up, off_local, 1, 2);
    post(&primer_up);
    // ≥1 frame so Chromium sees primer + target as separate gestures, not run-on.
    // 1 フレーム以上空け、Chromium がプライマーと本番を別々のジェスチャーとして扱うようにする。
    std::thread::sleep(std::time::Duration::from_millis(100));

    // Step 3: target click pair(s) with clickState stepped 1→N for double-click
    // coalescing (Chromium renderer coalesces pairs into dblclick when state=1→2).
    // 手順 3: 本番のクリック（押下・解放の組）。ダブルクリックをまとめてもらうため clickState を 1→N と進める
    // （Chromium のレンダラーは state が 1→2 の組を dblclick にまとめる）。
    for pair_index in 1..=click_pairs {
        let click_state = pair_index as i64;

        let down = CGEvent::new_mouse_event(
            source.clone(),
            CGEventType::LeftMouseDown,
            target,
            CGMouseButton::Left,
        )
        .map_err(|_| anyhow::anyhow!("target down event creation failed"))?;
        stamp(&down, win_local, click_state, 3);
        post(&down);
        std::thread::sleep(std::time::Duration::from_millis(1));

        let up = CGEvent::new_mouse_event(
            source.clone(),
            CGEventType::LeftMouseUp,
            target,
            CGMouseButton::Left,
        )
        .map_err(|_| anyhow::anyhow!("target up event creation failed"))?;
        stamp(&up, win_local, click_state, 3);
        post(&up);

        if pair_index < click_pairs {
            // ~80 ms between pairs — under the system double-click threshold,
            // clear of coalescing back into pair N.
            // 各組を約 80 ms 空ける。システムがダブルクリックとみなす間隔を
            // 下回りつつ、直前の N 番目の組にまとめられないだけの時間を取る。
            std::thread::sleep(std::time::Duration::from_millis(80));
        }
    }

    Ok(())
}

/// Press-drag-release gesture from `(from_x, from_y)` to `(to_x, to_y)` in
/// screen coordinates, posted to `pid`.
///
/// `duration_ms` is the wall-clock budget for the drag path; `steps` is the
/// number of intermediate `leftMouseDragged` events linearly interpolated
/// along the path. `modifiers` are held across the entire gesture.
///
/// Like the Swift reference `MouseInput.drag`, uses the SkyLight path for
/// backgrounded-target delivery.
///
/// 画面座標 `(from_x, from_y)` から `(to_x, to_y)` までボタンを
/// 押したままドラッグし、離すジェスチャーを `pid` に送る。
///
/// `duration_ms` はドラッグ経路全体に割り当てる実時間、`steps` は
/// 経路を線形補間して送る中間の `leftMouseDragged` イベント数である。
/// `modifiers` はジェスチャーの最初から最後まで押したままにする。
///
/// Swift の参照実装 `MouseInput.drag` と同様に、
/// バックグラウンドの対象への配送には SkyLight の経路を使用する。
// The drag primitive deliberately exposes its complete native event contract.
// ドラッグのプリミティブは、ネイティブイベントの取り決め全体を意図的に公開する。
#[allow(clippy::too_many_arguments)]
pub fn drag_at_xy(
    pid: i32,
    from_x: f64,
    from_y: f64,
    to_x: f64,
    to_y: f64,
    from_local: Option<(f64, f64)>,
    to_local: Option<(f64, f64)>,
    wid: Option<u32>,
    duration_ms: u64,
    steps: usize,
    modifiers: &[&str],
    button: DragButton,
    foreground_release: bool,
) -> anyhow::Result<()> {
    drag_at_xy_observed(
        pid,
        from_x,
        from_y,
        to_x,
        to_y,
        from_local,
        to_local,
        wid,
        duration_ms,
        steps,
        modifiers,
        button,
        foreground_release,
        |_, _| {},
    )
}

/// PID-routed drag with an observer called for every native pointer position.
///
/// The cursor overlay uses this for the same reason as
/// [`drag_at_xy_foreground_observed`]: the synthetic cursor should follow the
/// actual dispatched path rather than jumping to the endpoint after release.
///
/// PID 宛てのドラッグ。ネイティブのポインター位置が変わるたびに監視処理を呼び出す。
///
/// カーソルオーバーレイがこれを使う理由は [`drag_at_xy_foreground_observed`] と
/// 同じ。合成カーソルはボタンを離した後で終点に飛ぶの
/// ではなく、実際に送った経路に沿って動く必要がある。
///
/// 【補足】主な呼び出し元は src/tools/drag.rs。`F: FnMut(f64, f64)` は「座標を受け取る、
/// 状態を変更してよいクロージャー」を表すジェネリクス（Java の BiConsumer<Double, Double> に近い）。
/// 処理手順: 始点で押下 → steps 回の補間ドラッグイベント → 50ms 待機 → 終点で解放
/// →（foreground_release なら HID でも解放を再送）→ 100ms 待機。
#[allow(clippy::too_many_arguments)]
pub fn drag_at_xy_observed<F>(
    pid: i32,
    from_x: f64,
    from_y: f64,
    to_x: f64,
    to_y: f64,
    from_local: Option<(f64, f64)>,
    to_local: Option<(f64, f64)>,
    wid: Option<u32>,
    duration_ms: u64,
    steps: usize,
    modifiers: &[&str],
    button: DragButton,
    foreground_release: bool,
    mut observe: F,
) -> anyhow::Result<()>
where
    F: FnMut(f64, f64),
{
    use core_graphics::event::CGEventTapLocation;
    use std::time::{SystemTime, UNIX_EPOCH};

    let source = crate::input::new_event_source()
        .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;
    let flags = parse_modifier_flags(modifiers);

    let (cg_button, down_type, dragged_type, up_type) = match button {
        DragButton::Left => (
            CGMouseButton::Left,
            CGEventType::LeftMouseDown,
            CGEventType::LeftMouseDragged,
            CGEventType::LeftMouseUp,
        ),
        DragButton::Right => (
            CGMouseButton::Right,
            CGEventType::RightMouseDown,
            CGEventType::RightMouseDragged,
            CGEventType::RightMouseUp,
        ),
        DragButton::Middle => (
            CGMouseButton::Center,
            CGEventType::OtherMouseDown,
            CGEventType::OtherMouseDragged,
            CGEventType::OtherMouseUp,
        ),
    };
    // f3 button number must match the dragged button (0=left, 1=right, 2=middle).
    // f3 のボタン番号はドラッグで押しているボタンに一致させる（0＝左、1＝右、2＝中央）。
    let button_number: i64 = match button {
        DragButton::Left => 0,
        DragButton::Right => 1,
        DragButton::Middle => 2,
    };

    // 【補足】window_id が分かっている場合だけ、全イベント共通のクリックグループ ID を作る。
    let click_group_id: Option<i64> = wid.map(|_| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .subsec_nanos() as i64
    });

    // 【補足】steps は最低 1。1 ステップあたりの待ち時間 = 全体時間 / ステップ数。
    let steps = steps.max(1);
    let step_delay_ms = if steps > 1 {
        duration_ms / steps as u64
    } else {
        duration_ms
    };

    // MouseDown at start.
    // 始点で MouseDown を送る。
    let from_pt = CGPoint::new(from_x, from_y);
    let down = CGEvent::new_mouse_event(source.clone(), down_type, from_pt, cg_button)
        .map_err(|_| anyhow::anyhow!("drag mouseDown failed"))?;
    down.set_flags(flags);
    post_mouse_event(
        pid,
        &down,
        from_local,
        wid,
        click_group_id,
        1,
        button_number,
        0,
    );
    observe(from_x, from_y);
    std::thread::sleep(std::time::Duration::from_millis(16));

    // Interpolated drag steps.
    // ドラッグの途中の位置を補間する。
    for i in 1..=steps {
        let t = i as f64 / steps as f64;
        let ix = from_x + (to_x - from_x) * t;
        let iy = from_y + (to_y - from_y) * t;
        let il = from_local
            .zip(to_local)
            .map(|((fx, fy), (tx, ty))| (fx + (tx - fx) * t, fy + (ty - fy) * t));
        let drag_pt = CGPoint::new(ix, iy);
        let drag = CGEvent::new_mouse_event(source.clone(), dragged_type, drag_pt, cg_button)
            .map_err(|_| anyhow::anyhow!("drag mouseDragged failed"))?;
        drag.set_flags(flags);
        post_mouse_event(pid, &drag, il, wid, click_group_id, 1, button_number, 0);
        observe(ix, iy);
        if step_delay_ms > 0 {
            std::thread::sleep(std::time::Duration::from_millis(step_delay_ms));
        }
    }

    // MouseUp at end.
    // Give Chromium one run-loop turn to process the final dragged event at
    // the drop point before releasing pointer capture.
    // 終点で MouseUp を送る。ポインターキャプチャを解放する前に、Chromium がドロップ位置で
    // 最後のドラッグイベントを処理できるよう、ランループを1回進める時間を取る。
    std::thread::sleep(std::time::Duration::from_millis(50));
    let to_pt = CGPoint::new(to_x, to_y);
    let up = CGEvent::new_mouse_event(source.clone(), up_type, to_pt, cg_button)
        .map_err(|_| anyhow::anyhow!("drag mouseUp failed"))?;
    up.set_flags(flags);
    post_mouse_event(pid, &up, to_local, wid, click_group_id, 1, button_number, 0);
    if foreground_release {
        // A frontmost Chromium surface can consume PID-routed down/move
        // events yet filter the synthetic release. Re-post only the release
        // through the HID tap while the foreground assist still holds focus.
        // 最前面の Chromium の画面は、PID 宛ての押下・移動は受け取るのに、合成された解放イベントだけを
        // 除外することがある。フォアグラウンド補助でフォーカスを保っている間に、解放だけを HID タップ経由で再送する。
        up.post(CGEventTapLocation::HID);
    }
    // Chromium may process the final pointerup on the next run-loop turn. In
    // the foreground rung the caller restores the previous app immediately
    // after this function returns, so let the target consume the release and
    // complete pointer capture before that restore.
    // Chromium が最後の pointerup を処理するのは、ランループの次の反復になる場合が
    // ある。フォアグラウンド経路ではこの関数から戻るとすぐ元のアプリに復元するので、
    // その前に対象が解放イベントを処理し、ポインターキャプチャを終えられるようにする。
    std::thread::sleep(std::time::Duration::from_millis(100));

    Ok(())
}

/// Foreground drag through the global HID event tap.
///
/// A frontmost Chromium/WebKit surface expects a real HID-origin gesture for
/// pointer capture and drag tracking. PID-routed `post_to_pid` events are
/// suitable for background delivery, but they can be silently filtered by the
/// renderer even when the target is frontmost.
///
/// グローバル HID イベントタップを使うフォアグラウンドのドラッグ。
///
/// 最前面の Chromium や WebKit の画面は、ポインターキャプチャとドラッグの追跡用に、
/// 実際に HID から届くジェスチャーを想定している。PID 宛ての `post_to_pid` イベントは
/// バックグラウンド配送には適するが、対象が最前面でもレンダラーに通知されずに破棄される場合がある。
// The drag primitive deliberately exposes its complete native event contract.
// ドラッグのプリミティブは、ネイティブイベントの取り決め全体を意図的に公開する。
#[allow(clippy::too_many_arguments)]
pub fn drag_at_xy_foreground(
    from_x: f64,
    from_y: f64,
    to_x: f64,
    to_y: f64,
    duration_ms: u64,
    steps: usize,
    modifiers: &[&str],
    button: DragButton,
) -> anyhow::Result<()> {
    drag_at_xy_foreground_observed(
        from_x,
        from_y,
        to_x,
        to_y,
        duration_ms,
        steps,
        modifiers,
        button,
        |_, _| {},
    )
}

/// Foreground drag with an observer called for every native pointer position.
///
/// The cursor overlay uses this to follow the same interpolated path and
/// cadence as the HID gesture instead of gliding only after the real pointer
/// has already completed the drag.
///
/// フォアグラウンドのドラッグ。ネイティブの
/// ポインター位置が変わるたびに監視処理を呼び出す。
///
/// カーソルオーバーレイはこれを使い、実際のポインターがドラッグを終えてから
/// 動き始めるのではなく、HID ジェスチャーと同じ補間経路を同じタイミングでたどる。
///
/// 【補足】主な呼び出し元は src/tools/drag.rs（フォアグラウンド配送のドラッグ）。
/// 実カーソルを始点へワープ → HID の mouseMoved → 押下 → 補間ドラッグ → 解放、の順に
/// グローバル HID タップへ送る。PID 宛てではないので、呼び出し元が対象を前面に出しておく必要がある。
#[allow(clippy::too_many_arguments)]
pub fn drag_at_xy_foreground_observed<F>(
    from_x: f64,
    from_y: f64,
    to_x: f64,
    to_y: f64,
    duration_ms: u64,
    steps: usize,
    modifiers: &[&str],
    button: DragButton,
    mut observe: F,
) -> anyhow::Result<()>
where
    F: FnMut(f64, f64),
{
    use core_graphics::display::CGDisplay;
    use core_graphics::event::CGEventTapLocation;

    let source = crate::input::new_event_source()
        .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;
    let flags = parse_modifier_flags(modifiers);
    let (cg_button, down_type, dragged_type, up_type) = match button {
        DragButton::Left => (
            CGMouseButton::Left,
            CGEventType::LeftMouseDown,
            CGEventType::LeftMouseDragged,
            CGEventType::LeftMouseUp,
        ),
        DragButton::Right => (
            CGMouseButton::Right,
            CGEventType::RightMouseDown,
            CGEventType::RightMouseDragged,
            CGEventType::RightMouseUp,
        ),
        DragButton::Middle => (
            CGMouseButton::Center,
            CGEventType::OtherMouseDown,
            CGEventType::OtherMouseDragged,
            CGEventType::OtherMouseUp,
        ),
    };
    let steps = steps.max(1);
    let step_delay_ms = if steps > 1 {
        duration_ms / steps as u64
    } else {
        duration_ms
    };

    let post = |event: &CGEvent| event.post(CGEventTapLocation::HID);

    // Keep WindowServer's hardware cursor and event stream coupled. AppKit
    // hit-tests some pointer-capture surfaces against the actual cursor even
    // when the HID event carries an explicit location.
    // WindowServer のハードウェアカーソルとイベントストリームの連動を
    // 維持する。HID イベントで位置を指定しても、一部のポインターキャプチャの
    // 対象では、AppKit は実際のカーソルに対してヒットテストを行う。
    let _ = CGDisplay::warp_mouse_cursor_position(CGPoint::new(from_x, from_y));
    unsafe { CGAssociateMouseAndMouseCursorPosition(true) };
    observe(from_x, from_y);
    std::thread::sleep(std::time::Duration::from_millis(40));

    // Prime the renderer's tracking state with a genuine HID mouse move.
    // 実際の HID マウス移動を送り、レンダラーのポインター追跡状態を準備する。
    if let Ok(move_event) = CGEvent::new_mouse_event(
        source.clone(),
        CGEventType::MouseMoved,
        CGPoint::new(from_x, from_y),
        cg_button,
    ) {
        post(&move_event);
    }
    std::thread::sleep(std::time::Duration::from_millis(30));

    let down = CGEvent::new_mouse_event(
        source.clone(),
        down_type,
        CGPoint::new(from_x, from_y),
        cg_button,
    )
    .map_err(|_| anyhow::anyhow!("foreground drag mouseDown failed"))?;
    down.set_flags(flags);
    down.set_integer_value_field(core_graphics::event::EventField::MOUSE_EVENT_CLICK_STATE, 1);
    down.post(CGEventTapLocation::HID);
    std::thread::sleep(std::time::Duration::from_millis(16));

    for i in 1..=steps {
        let t = i as f64 / steps as f64;
        let x = from_x + (to_x - from_x) * t;
        let y = from_y + (to_y - from_y) * t;
        let event =
            CGEvent::new_mouse_event(source.clone(), dragged_type, CGPoint::new(x, y), cg_button)
                .map_err(|_| anyhow::anyhow!("foreground drag mouseDragged failed"))?;
        event.set_flags(flags);
        event.set_integer_value_field(core_graphics::event::EventField::MOUSE_EVENT_CLICK_STATE, 1);
        post(&event);
        observe(x, y);
        if step_delay_ms > 0 {
            std::thread::sleep(std::time::Duration::from_millis(step_delay_ms));
        }
    }

    let up = CGEvent::new_mouse_event(source, up_type, CGPoint::new(to_x, to_y), cg_button)
        .map_err(|_| anyhow::anyhow!("foreground drag mouseUp failed"))?;
    up.set_flags(flags);
    up.set_integer_value_field(core_graphics::event::EventField::MOUSE_EVENT_CLICK_STATE, 1);
    post(&up);
    // The foreground wrapper restores the previous app immediately after this
    // function returns. Let the target's run loop consume the queued HID
    // gesture, including pointer-capture release, before that restore happens.
    // フォアグラウンド用ラッパーは、この関数から戻った直後に元のアプリに
    // 復元する。復元前に、ポインターキャプチャの解放も含め、キューに
    // ある HID ジェスチャーを対象のランループで処理できるようにする。
    std::thread::sleep(std::time::Duration::from_millis(100));
    Ok(())
}

/// Mouse button for drag gestures.
///
/// ドラッグジェスチャーで使うマウスボタン。
#[derive(Clone, Copy, Debug)]
pub enum DragButton {
    Left,
    Right,
    Middle,
}

/// Middle-click at `(x, y)` with optional modifier keys.
///
/// Posts an `OtherMouseDown` / `OtherMouseUp` pair with `CGMouseButton::Center`
/// to the target pid once through SkyLight, with a public fallback when absent.
/// Window-local stamping mirrors
/// `right_click_at_xy_with_window_local`.
///
/// `(x, y)` を中央ボタンでクリックする。必要に応じて修飾キーを指定できる。
///
/// `CGMouseButton::Center` を指定した `OtherMouseDown` と `OtherMouseUp` の
/// 組を、SkyLight で対象 PID に1回送る。SkyLight がなければ公開経路を使う。
/// ウィンドウ内の位置の記録は `right_click_at_xy_with_window_local` と同じである。
pub fn middle_click_at_xy(pid: i32, x: f64, y: f64, modifiers: &[&str]) -> anyhow::Result<()> {
    right_click_at_xy_inner(pid, x, y, None, None, modifiers, CGMouseButton::Center)
}

/// 【補足】`middle_click_at_xy` のウィンドウ指定版。ウィンドウ内座標 `(wx, wy)` と
/// ウィンドウ ID `wid` をスタンプし、バックグラウンドのウィンドウへ中央クリックを届ける。
#[allow(clippy::too_many_arguments)]
pub fn middle_click_at_xy_with_window_local(
    pid: i32,
    x: f64,
    y: f64,
    wx: f64,
    wy: f64,
    wid: u32,
    modifiers: &[&str],
) -> anyhow::Result<()> {
    right_click_at_xy_inner(
        pid,
        x,
        y,
        Some((wx, wy)),
        Some(wid),
        modifiers,
        CGMouseButton::Center,
    )
}

/// Right-click at `(x, y)` with optional modifier keys (no window routing).
///
/// `(x, y)` を右クリックする。修飾キーは任意で、ウィンドウ指定の配送は行わない。
pub fn right_click_at_xy(pid: i32, x: f64, y: f64, modifiers: &[&str]) -> anyhow::Result<()> {
    right_click_at_xy_inner(pid, x, y, None, None, modifiers, CGMouseButton::Right)
}

/// Like `right_click_at_xy` but stamps `CGEventSetWindowLocation` with the
/// window-local `(wx, wy)` point AND the window-routing fields (f51/f91/f92) so
/// the `rightMouseDown` reaches a backgrounded `NSView`.
///
/// `wid` is required for the routing fields: without a window number stamped,
/// WindowServer falls back to a screen-location hit-test that skips non-key
/// (backgrounded) windows, so the right-down never reached the NSView — the
/// reported "right-click does not fire rightMouseDown" bug. The left-click path
/// already threaded `wid`; right-click did not, which is why it broke.
///
/// 日本語
/// `right_click_at_xy` と同様だが、ウィンドウ内座標 `(wx, wy)` を `CGEventSetWindowLocation` で
/// 設定し、さらにウィンドウ振り分け用フィールド（f51/f91/f92）も設定する。これにより
/// `rightMouseDown` がバックグラウンドの `NSView` に届く。
///
/// 振り分け用フィールドには `wid` が必須。ウィンドウ番号が無いと、WindowServer は画面座標による
/// ヒットテストに切り替え、キーウィンドウでない（バックグラウンドの）ウィンドウを飛ばしてしまう。
/// その結果、右ボタンの押下が NSView に届かなかった（「右クリックで rightMouseDown が発火しない」不具合）。
/// 左クリックの経路は既に `wid` を渡していたが、右クリックは渡しておらず、それが原因だった。
/// 【補足】呼び出し元は src/tools/right_click.rs, src/tools/click.rs。
pub fn right_click_at_xy_with_window_local(
    pid: i32,
    x: f64,
    y: f64,
    wx: f64,
    wy: f64,
    wid: u32,
    modifiers: &[&str],
) -> anyhow::Result<()> {
    right_click_at_xy_inner(
        pid,
        x,
        y,
        Some((wx, wy)),
        Some(wid),
        modifiers,
        CGMouseButton::Right,
    )
}

// 【補足】右クリック・中央クリック共通の実装。button が Center なら Other 系のイベント型と
// ボタン番号 2、それ以外は Right 系と番号 1 を使う（番号は f3 にスタンプされる）。
// 送信方針は SkyLightPreferred で、各イベントを 1 回だけ送る（下のテストで検証）。
fn right_click_at_xy_inner(
    pid: i32,
    x: f64,
    y: f64,
    window_local: Option<(f64, f64)>,
    wid: Option<u32>,
    modifiers: &[&str],
    button: CGMouseButton,
) -> anyhow::Result<()> {
    use std::time::{SystemTime, UNIX_EPOCH};
    let (down_type, up_type, button_number) = match button {
        CGMouseButton::Center => (CGEventType::OtherMouseDown, CGEventType::OtherMouseUp, 2),
        _ => (CGEventType::RightMouseDown, CGEventType::RightMouseUp, 1),
    };

    let source = crate::input::new_event_source()
        .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;
    let point = CGPoint::new(x, y);
    let flags = parse_modifier_flags(modifiers);

    let click_group_id: Option<i64> = wid.map(|_| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .subsec_nanos() as i64
    });

    // Prime cursor-tracking state at the target so AppKit hit-tests the
    // right-down at the right NSView (same rationale as the left path).
    // 対象位置でカーソル追跡状態を整え、AppKit が右ボタンの押下を正しい NSView で
    // ヒットテストするようにする（理由は左クリックの経路と同じ）。
    post_mouse_moved_primer_with_mode(
        pid,
        &source,
        point,
        window_local,
        wid,
        click_group_id,
        MousePostMode::SkyLightPreferred,
    );
    std::thread::sleep(std::time::Duration::from_millis(12));

    let down = CGEvent::new_mouse_event(source.clone(), down_type, point, button)
        .map_err(|_| anyhow::anyhow!("right mouse down failed"))?;
    down.set_flags(flags);
    post_mouse_event_with_mode(
        pid,
        &down,
        window_local,
        wid,
        click_group_id,
        1,
        button_number,
        3,
        MousePostMode::SkyLightPreferred,
    );
    std::thread::sleep(std::time::Duration::from_millis(28));

    let up = CGEvent::new_mouse_event(source, up_type, point, button)
        .map_err(|_| anyhow::anyhow!("right mouse up failed"))?;
    up.set_flags(flags);
    post_mouse_event_with_mode(
        pid,
        &up,
        window_local,
        wid,
        click_group_id,
        1,
        button_number,
        3,
        MousePostMode::SkyLightPreferred,
    );

    Ok(())
}

/// Post a mouse event to `pid`.
///
/// Matches Swift's `MouseInput.postBoth(_:toPid:)`:
/// - Fires `SLEventPostToPid` (SkyLight path — reaches backgrounded Chromium/Catalyst).
/// - Also fires `CGEvent::post_to_pid` (public path — lands on AppKit targets where
///   SkyLight mouse delivery drops).
///
/// Both are always posted in sequence regardless of whether the other succeeded.
///
/// Field stamps applied (always):
/// - f40 = `pid`  (Chromium's synthetic-event filter)
/// - `CGEventSetWindowLocation` = window-local point (if provided)
///
/// Additional stamps when `wid` is provided (Chromium window-routing fields):
/// - f1  = `click_state`    (kCGMouseEventClickState)
/// - f3  = `button_number`  (kCGMouseEventButtonNumber: 0=left, 1=right, 2=middle)
/// - f7  = 3                (kCGMouseEventSubtype = NSEventSubtypeTouch)
/// - f51 = window_id        (windowNumber, NSEvent bridge equivalent)
/// - f58 = click_group_id   (gesture coalescing across pairs)
/// - f91 = window_id        (kCGMouseEventWindowUnderMousePointer)
/// - f92 = window_id        (kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent)
///
/// `button_number` MUST match the button encoded in the event type (right-down
/// stamped with f3=0 routes as a left-click on the receiving side — this was the
/// right-click-lands-as-nothing bug). Left=0, Right=1, Middle=2.
///
/// `pid` 宛てにマウスイベントを送る。
///
/// もう一方の送信が成功したかどうかにかかわらず、両方とも決まった順序で必ず送る。
///
/// Swift の `MouseInput.postBoth(_:toPid:)` に対応する。
/// - `SLEventPostToPid` を送る（SkyLight 経路。バックグラウンドの Chromium/Catalyst に届く）。
/// - `CGEvent::post_to_pid` も送る（公開経路。SkyLight のマウス配送が落ちる AppKit の対象に届く）。
///
/// 常に設定するフィールド:
/// - f40 = `pid`（Chromium の合成イベントフィルター）
/// - `CGEventSetWindowLocation` = ウィンドウ内座標（指定された場合）
///
/// `wid` が指定された場合に追加するフィールド（Chromium のウィンドウ振り分け用）:
/// - f1 = `click_state`、f3 = `button_number`（0=左, 1=右, 2=中央）、f7 = 3（タッチ）、
///   f51 = window_id、f58 = click_group_id、f91 / f92 = window_id
///
/// `button_number` はイベント型が表すボタンと必ず一致させること（右ボタンの押下に f3=0 を
/// 付けると受信側で左クリックとして扱われる。これが「右クリックが何も起こさない」不具合の原因だった）。
/// 【注意: 実装との差異】f7 は実際には引数 `subtype` の値（ドラッグでは 0）で、常に 3 ではない。
/// また追加フィールドは `wid` と `click_group_id` の両方が Some のときだけ設定される。
/// 【補足】呼び出し元はドラッグ（drag_at_xy_observed）。クリック系は *_with_mode を直接使う。
// These arguments are the individual CGEvent fields stamped by this low-level primitive.
// これらの引数は、この低水準の処理が CGEvent に設定する個々のフィールドに対応する。
#[allow(clippy::too_many_arguments)]
pub(super) fn post_mouse_event(
    pid: i32,
    event: &CGEvent,
    window_local: Option<(f64, f64)>,
    wid: Option<u32>,
    click_group_id: Option<i64>,
    click_state: i64,
    button_number: i64,
    subtype: i64,
) {
    post_mouse_event_with_mode(
        pid,
        event,
        window_local,
        wid,
        click_group_id,
        click_state,
        button_number,
        subtype,
        MousePostMode::Both,
    );
}

// 【補足】post_mouse_event の本体。ウィンドウ内座標とフィールドをスタンプしてから、
// dispatch_mouse_event で mode に応じた経路へ送る。`event.as_ptr()` で生の CGEventRef を取り出し、
// SkyLight の C 関数に渡している。
#[allow(clippy::too_many_arguments)]
fn post_mouse_event_with_mode(
    pid: i32,
    event: &CGEvent,
    window_local: Option<(f64, f64)>,
    wid: Option<u32>,
    click_group_id: Option<i64>,
    click_state: i64,
    button_number: i64,
    subtype: i64,
    mode: MousePostMode,
) {
    let event_ptr = event.as_ptr() as *mut std::ffi::c_void;

    // Stamp window-local point for backgrounded window targeting.
    // バックグラウンドのウィンドウを狙うため、ウィンドウ内座標を設定する。
    if let Some((wx, wy)) = window_local {
        crate::input::skylight::set_window_location(event_ptr, wx, wy);
    }

    // Chromium / AppKit window-routing fields — stamp when window_id is known.
    // Chromium / AppKit 用のウィンドウ振り分けフィールド。window_id が分かっている場合に設定する。
    if let (Some(wid), Some(cgid)) = (wid, click_group_id) {
        let window_id = wid as i64;
        let set = |f: u32, v: i64| {
            crate::input::skylight::set_integer_field(event_ptr, f, v);
        };
        set(1, click_state); // kCGMouseEventClickState （クリック回数の状態）
        set(3, button_number); // kCGMouseEventButtonNumber (0=left, 1=right, 2=middle)
                               // kCGMouseEventButtonNumber の 0 は左ボタン、1 は右ボタン、2 は中央ボタンを表す。
        set(7, subtype); // kCGMouseEventSubtype (touch for clicks, normal for drags)
                         // kCGMouseEventSubtype はクリックではタッチ、ドラッグでは通常のマウス操作を表す。
        set(51, window_id); // windowNumber （ウィンドウ番号）
        set(58, cgid); // click-group ID (gesture coalescing) （クリックグループ ID。ジェスチャーのまとめ用）
        set(91, window_id); // kCGMouseEventWindowUnderMousePointer （マウス直下のウィンドウ）
        set(92, window_id); // kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent （マウス直下でこのイベントを処理できるウィンドウ）
    }

    // Always stamp f40 = target pid (Chromium synthetic-event filter).
    // f40 には常に対象 pid を設定する（Chromium の合成イベントフィルター用）。
    crate::input::skylight::set_integer_field(event_ptr, 40, pid as i64);

    dispatch_mouse_event(mode, pid, event);
}

/// Post a stamped `mouseMoved` to `pid` at `point` before a down/up pair.
///
/// AppKit hit-tests a button/`NSView` against the cursor-tracking state the
/// window last saw; a backgrounded window that never received a move event has
/// stale tracking state, so the synthetic `mouseDown` lands "outside" the
/// control and `-mouseDown:` never fires (the synthetic-NSButton-ignored bug).
/// A leading `mouseMoved` at the target primes that state — this is exactly the
/// Step-3 `mouseMoved` of the Swift `clickViaAuthSignedPost` recipe, which the
/// default Rust pixel path had dropped. Click-state 0 / no button (move events
/// carry no button); window-routing fields still stamped so the move reaches the
/// right backgrounded window.
///
/// 日本語
/// 押下・解放の組の前に、スタンプ付きの `mouseMoved` を `pid` の `point` へ送る。
///
/// AppKit はボタンや `NSView` のヒットテストを、ウィンドウが最後に受け取ったカーソル追跡状態に
/// 基づいて行う。移動イベントを一度も受け取っていないバックグラウンドのウィンドウは追跡状態が古く、
/// 合成の `mouseDown` がコントロールの「外」と判定されて `-mouseDown:` が呼ばれない
/// （合成クリックが NSButton に無視される不具合）。先に対象位置で `mouseMoved` を送ると状態が整う。
/// これは Swift の `clickViaAuthSignedPost` の手順 3 の `mouseMoved` そのもので、既定の Rust の
/// ピクセル経路では抜け落ちていた。click-state は 0、ボタン無し（移動イベントはボタンを持たない）。
/// それでも正しいバックグラウンドウィンドウに届くよう、振り分けフィールドは設定する。
fn post_mouse_moved_primer(
    pid: i32,
    source: &CGEventSource,
    point: CGPoint,
    window_local: Option<(f64, f64)>,
    wid: Option<u32>,
    click_group_id: Option<i64>,
) {
    post_mouse_moved_primer_with_mode(
        pid,
        source,
        point,
        window_local,
        wid,
        click_group_id,
        MousePostMode::Both,
    );
}

// 【補足】post_mouse_moved_primer の送信方針指定版。クリック系は SkyLightPreferred や
// PublicOnly を渡し、二重送信を避ける。
#[allow(clippy::too_many_arguments)]
fn post_mouse_moved_primer_with_mode(
    pid: i32,
    source: &CGEventSource,
    point: CGPoint,
    window_local: Option<(f64, f64)>,
    wid: Option<u32>,
    click_group_id: Option<i64>,
    mode: MousePostMode,
) {
    if let Ok(mv) = CGEvent::new_mouse_event(
        source.clone(),
        CGEventType::MouseMoved,
        point,
        CGMouseButton::Left,
    ) {
        post_mouse_event_with_mode(pid, &mv, window_local, wid, click_group_id, 0, 0, 3, mode);
    }
}

/// Synthesize a targeted mouse-wheel scroll at `(screen_x, screen_y)`,
/// posted to `pid`.
///
/// This is the targeted wheel path. Unlike the keystroke path (PageDown /
/// arrow keys), which only ever drives the *focused* / page scroller, a real
/// wheel event is hit-tested by the renderer at the cursor point: whatever
/// element sits under `(screen_x, screen_y)` receives the scroll. That is the
/// only way to scroll a nested `overflow:auto` div that has no `tabindex` and
/// therefore can never take keyboard focus (verified no-op via keystrokes on
/// WKWebView's inner `scroll-tall` and WebView2).
///
/// `CGEventCreateScrollWheelEvent2` builds a line-unit event; we then anchor it
/// at the target point with `CGEventSetLocation` so the renderer routes it
/// correctly, and stamp the same background-delivery fields the click
/// primitives use (window-local point + f40 pid filter + window-routing fields)
/// so it reaches backgrounded Chromium/Catalyst/WKWebView targets.
///
/// Sign convention (macOS): a POSITIVE `delta_y_per_tick` scrolls the content
/// toward the top (reveals content ABOVE); NEGATIVE reveals content BELOW.
/// POSITIVE `delta_x_per_tick` reveals content to the LEFT; NEGATIVE to the
/// RIGHT. The direction→delta mapping lives in the `scroll` tool; this primitive
/// stays sign-agnostic (if a live target scrolls inverted, flip there).
///
/// `ticks` discrete wheel events are posted (one per notch), mirroring the
/// keystroke path's `amount` repetitions, each separated by a short gap so the
/// renderer animates per-notch instead of coalescing into a single jump.
///
/// `window_local`/`wid`: when known, stamp the window-local point and the
/// Chromium window-routing fields (f51/f91/f92) for backgrounded delivery —
/// identical in spirit to `post_mouse_event`.
///
/// 画面座標 `(screen_x, screen_y)` で対象を指定した
/// マウスホイールスクロールを合成し、`pid` に送る。
///
/// 対象を指定するホイール操作の経路。PageDown や矢印キーはフォーカス中の領域または
/// ページのスクロール領域にしか作用しない。実際のホイールイベントでは、レンダラーが
/// カーソル位置でヒットテストを行い、`(screen_x, screen_y)` の下にある要素が
/// スクロールを受け取る。`tabindex` を持たずキーボードフォーカスを受け取れない入れ子
/// の `overflow:auto` な div をスクロールするにはこの方法しかない。WKWebView 内の
/// `scroll-tall` と WebView2 では、キー操作だけでは何も起きないことを確認済みである。
///
/// macOS の符号規約では、`delta_y_per_tick` が正なら上に向かってスクロールし、上に
/// ある内容が見える。負なら下の内容が見える。`delta_x_per_tick` は正なら左、負なら
/// 右の内容が見える。方向から変位への対応は `scroll` ツールで決め、このプリミティブは
/// 符号の意味に依存しない。実際の対象で向きが逆なら、方向を対応付けている側で反転する。
///
/// `ticks` 個のホイールイベントを、1目盛りにつき一つずつ送る。キー操作の
/// 経路の `amount` 回の反復に対応する。イベントの間に短い間隔を設け、レンダラーが
/// すべてを一度の移動にまとめず、目盛りごとにアニメーションを表示できるようにする。
// These arguments are the individual wheel-event fields used by existing callers.
// 引数を個別に渡す形式は、既存の呼び出し元が使用し
// ているホイールイベントの各フィールドに対応する。
#[allow(clippy::too_many_arguments)]
pub fn scroll_wheel_at_xy(
    pid: i32,
    screen_x: f64,
    screen_y: f64,
    window_local: Option<(f64, f64)>,
    wid: Option<u32>,
    delta_y_per_tick: i32,
    delta_x_per_tick: i32,
    ticks: usize,
) -> anyhow::Result<()> {
    use core_graphics::event::ScrollEventUnit;

    // Prime AppKit/WebKit's tracking state at the target before the wheel
    // gesture. Background windows can retain a stale hit-test location; a
    // nested overflow scroller then receives the wheel nowhere even though
    // the event is successfully posted to the target pid.
    // 日本語
    // ホイール操作の前に、対象位置で AppKit/WebKit の追跡状態を整える。バックグラウンドの
    // ウィンドウは古いヒットテスト位置を保持していることがあり、その場合、イベント自体は対象 pid に
    // 正常に送れても、入れ子のスクロール領域（overflow）がホイールを受け取らない。
    let primer_source = crate::input::new_event_source()
        .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;
    post_mouse_moved_primer(
        pid,
        &primer_source,
        CGPoint::new(screen_x, screen_y),
        window_local,
        wid,
        Some(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .subsec_nanos() as i64,
        ),
    );
    std::thread::sleep(std::time::Duration::from_millis(12));

    for _ in 0..ticks.max(1) {
        // Fresh source per event, matching the click primitives.
        // クリック用のプリミティブと同様に、イベントごとに新しいソースを用意する。
        let source = crate::input::new_event_source()
            .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;
        // wheel_count = 2 → both axes carried (vertical = wheel1/axis-1,
        // horizontal = wheel2/axis-2). Convert the driver's pixel-tuned step
        // into a bounded line delta for the event API.
        // wheel_count が2なら両軸を扱う（縦は wheel1／axis-1、横は wheel2／axis-2）。ドライバーが
        // ピクセル単位で調整した移動量を、イベント API 用の上限付きの行単位の変位に換算する。
        let wheel_y = (delta_y_per_tick / 120).clamp(-10, 10);
        let wheel_x = (delta_x_per_tick / 120).clamp(-10, 10);
        let event =
            CGEvent::new_scroll_event(source, ScrollEventUnit::LINE, 2, wheel_y, wheel_x, 0)
                .map_err(|_| anyhow::anyhow!("CGEvent::new_scroll_event failed"))?;

        let event_ptr = event.as_ptr() as *mut std::ffi::c_void;

        // Anchor the event at the target screen point so the renderer's wheel
        // hit-test routes the scroll to the element under the cursor.
        // レンダラーのホイール用ヒットテストでカーソル直下の要素に
        // スクロールが届くよう、画面上の指定点をイベントの位置に設定する。
        unsafe { CGEventSetLocation(event_ptr, screen_x, screen_y) };

        // Background-delivery stamps (mirror post_mouse_event).
        // バックグラウンド配送用のスタンプ（post_mouse_event と同じ）。
        if let Some((wx, wy)) = window_local {
            crate::input::skylight::set_window_location(event_ptr, wx, wy);
        }
        if let Some(wid) = wid {
            let window_id = wid as i64;
            let set = |f: u32, v: i64| {
                crate::input::skylight::set_integer_field(event_ptr, f, v);
            };
            set(51, window_id); // windowNumber （ウィンドウ番号）
            set(91, window_id); // kCGMouseEventWindowUnderMousePointer （マウス直下のウィンドウ）
            set(92, window_id); // ...ThatCanHandleThisEvent （同、このイベントを処理できるウィンドウ）
        }
        // f40 = target pid (Chromium synthetic-event filter).
        // f40 = 対象 pid（Chromium の合成イベントフィルター用）。
        crate::input::skylight::set_integer_field(event_ptr, 40, pid as i64);

        // Belt+suspenders post: SkyLight reaches backgrounded Chromium/Catalyst;
        // the public path lands on AppKit/WKWebView. Mouse-class → no auth envelope.
        // 念には念を入れて両方の経路で送る。SkyLight はバックグラウンドの Chromium/Catalyst に、
        // 公開経路は AppKit/WKWebView に届く。マウス系なので認証エンベロープは付けない。
        crate::input::skylight::post_to_pid(pid as libc::pid_t, event_ptr, false);
        event.post_to_pid(pid as libc::pid_t);

        std::thread::sleep(std::time::Duration::from_millis(30));
    }
    Ok(())
}

extern "C" {
    /// `void CGEventSetLocation(CGEventRef event, CGPoint location)`.
    ///
    /// `CGPoint { double x, double y }` is classified as two FP eightbytes on
    /// arm64 / x86-64, so passing the two doubles as separate args is
    /// ABI-identical to passing the struct by value — the same trick the
    /// SkyLight bridge uses for `CGEventSetWindowLocation`.
    ///
    /// `CGPoint { double x, double y }` は arm64 と x86-64 で、浮動小数点用の
    /// 8バイト単位二つに分類される。そのため double 値二つを個別の
    /// 引数として渡す方法は、構造体を値で渡す方法と ABI 上同じである。
    /// SkyLight ブリッジの `CGEventSetWindowLocation` でも同じ方法を使っている。
    fn CGEventSetLocation(event: *mut std::ffi::c_void, x: f64, y: f64);
}

// 【補足】"cmd" / "shift" / "option" / "ctrl"（別名含む、大文字小文字は無視）といった修飾キー名の
// 配列を、CGEvent に設定するフラグのビット和に変換する。未知の名前は黙って無視する。
// `pub(super)` は「親モジュール（input）からだけ見える」可視性で、Java のパッケージプライベートに近い。
pub(super) fn parse_modifier_flags(modifiers: &[&str]) -> CGEventFlags {
    let mut flags = CGEventFlags::CGEventFlagNull;
    for m in modifiers {
        match m.to_lowercase().as_str() {
            "cmd" | "command" => flags |= CGEventFlags::CGEventFlagCommand,
            "shift" => flags |= CGEventFlags::CGEventFlagShift,
            "option" | "alt" => flags |= CGEventFlags::CGEventFlagAlternate,
            "ctrl" | "control" => flags |= CGEventFlags::CGEventFlagControl,
            _ => {}
        }
    }
    flags
}

// 【補足】テスト専用の送信記録器（シンク）。テスト中は dispatch_mouse_event がここへイベントを記録し、
// 実際の OS への送信を行わない。thread_local を使うので、並列実行されるテスト同士で記録が混ざらない。
#[cfg(test)]
mod post_sink {
    use super::*;
    use std::cell::RefCell;

    // 【補足】記録される 1 イベント分の情報: イベント型、送信経路、
    // ルーティング用フィールド [f51, f91, f92, f58]、ボタン番号（f3）、修飾キーフラグ。
    #[derive(Clone, Debug, PartialEq)]
    pub(super) struct Posted {
        pub event: u32,
        pub route: PostRoute,
        pub routing: [i64; 4],
        pub button: i64,
        pub flags: u64,
    }
    thread_local! {
        static STATE: RefCell<Option<(bool, Vec<Posted>)>> = const { RefCell::new(None) };
    }
    // 【補足】記録の開始〜終了を表すガード。start() で記録を有効にし、
    // スコープを抜けて Drop されると自動で無効化される（Java の try-with-resources に近い RAII パターン）。
    pub(super) struct Capture;
    impl Capture {
        pub fn start(available: bool) -> Self {
            STATE.with(|state| *state.borrow_mut() = Some((available, Vec::new())));
            Self
        }
        pub fn events(&self) -> Vec<Posted> {
            STATE.with(|state| state.borrow().as_ref().unwrap().1.clone())
        }
    }
    impl Drop for Capture {
        fn drop(&mut self) {
            STATE.with(|state| *state.borrow_mut() = None);
        }
    }
    pub fn availability() -> Option<bool> {
        STATE.with(|state| state.borrow().as_ref().map(|s| s.0))
    }
    pub fn record(route: PostRoute, event: &CGEvent) -> bool {
        STATE.with(|state| {
            let mut state = state.borrow_mut();
            let Some((_, events)) = state.as_mut() else {
                return false;
            };
            events.push(Posted {
                event: event.get_type() as u32,
                route,
                routing: [51, 91, 92, 58].map(|field| event.get_integer_value_field(field)),
                button: event.get_integer_value_field(3),
                flags: event.get_flags().bits(),
            });
            true
        })
    }
}

// 【補足】post_sink を使い、各クリック関数が「どの経路で・何回・どのフィールド値で」
// イベントを送ったかを、実際に OS へ送らずに検証するユニットテスト。
#[cfg(test)]
mod tests {
    use super::post_sink::Capture;
    use super::*;

    // 【補足】ウィンドウ指定の右クリック／中央クリックについて、SkyLight の有無の両方で次を確認する。
    // - 送られるのは mouseMoved・押下・解放の 3 イベントだけ（二重送信しない）。
    // - 全イベントが同じ単一経路（SkyLight があれば SkyLight、無ければ公開 API）で送られる。
    // - f51/f91/f92 が指定ウィンドウ（7）になり、クリックグループ ID が 0 以外で全イベント共通。
    // - 押下・解放のボタン番号と修飾キーフラグ（cmd+shift）が正しい。0x001e_0000 は修飾キーのビットのマスク。
    #[test]
    fn window_button_clicks_keep_one_transport_and_exact_window() {
        for available in [true, false] {
            for middle in [true, false] {
                let capture = Capture::start(available);
                let click = if middle {
                    middle_click_at_xy_with_window_local
                } else {
                    right_click_at_xy_with_window_local
                };
                click(1, 100.0, 100.0, 10.0, 10.0, 7, &["cmd", "shift"]).unwrap();
                let events = capture.events();
                let (down, up, button) = if middle {
                    (CGEventType::OtherMouseDown, CGEventType::OtherMouseUp, 2)
                } else {
                    (CGEventType::RightMouseDown, CGEventType::RightMouseUp, 1)
                };
                assert_eq!(
                    events.iter().map(|e| e.event).collect::<Vec<_>>(),
                    [CGEventType::MouseMoved as u32, down as u32, up as u32]
                );
                let route = if available {
                    PostRoute::SkyLight
                } else {
                    PostRoute::PublicPid
                };
                assert!(events
                    .iter()
                    .all(|e| e.route == route && e.routing[..3] == [7, 7, 7]));
                assert_ne!(events[0].routing[3], 0);
                assert!(events.iter().all(|e| e.routing[3] == events[0].routing[3]));
                let flags =
                    (CGEventFlags::CGEventFlagCommand | CGEventFlags::CGEventFlagShift).bits();
                assert!(events[1..]
                    .iter()
                    .all(|e| e.button == button && e.flags & 0x001e_0000 == flags));
            }
        }
    }

    // 【補足】ウィンドウ指定の左ダブルクリックで、各組が 1 回ずつだけ送られることを確認する。
    // フォアグラウンドは公開 API のみ、バックグラウンドは SkyLight（無ければ公開 API）で、
    // 先頭が mouseMoved、その後が押下・解放の組の並びになっていることを検証する。
    #[test]
    fn window_left_double_click_posts_each_pair_once() {
        for foreground in [true, false] {
            for available in [true, false] {
                let capture = Capture::start(available);
                click_at_xy_with_window_delivery(
                    1,
                    100.0,
                    100.0,
                    10.0,
                    10.0,
                    7,
                    2,
                    &[],
                    WindowClickDelivery::from_foreground(foreground),
                )
                .unwrap();
                let events = capture.events();
                let expected = if foreground { 5 } else { 7 }; // Background adds an off-screen primer pair. （バックグラウンドでは画面外のプライマー用の押下・解放の組が加わる）
                assert_eq!(events.len(), expected);
                let route = if foreground || !available {
                    PostRoute::PublicPid
                } else {
                    PostRoute::SkyLight
                };
                assert!(events
                    .iter()
                    .all(|e| e.route == route && e.routing[..3] == [7, 7, 7]));
                assert_eq!(events[0].event, CGEventType::MouseMoved as u32);
                for pair in events[1..].chunks_exact(2) {
                    assert_eq!(
                        (pair[0].event, pair[1].event),
                        (
                            CGEventType::LeftMouseDown as u32,
                            CGEventType::LeftMouseUp as u32
                        )
                    );
                }
            }
        }
    }
}
