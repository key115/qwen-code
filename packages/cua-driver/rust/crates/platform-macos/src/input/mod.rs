//! Background input synthesis for macOS.
//!
//! Two strategies:
//! 1. **AX action** (`element_index` path): `AXUIElementPerformAction` — pure
//!    RPC, works on hidden/backgrounded windows, no cursor move, no focus steal.
//! 2. **CGEvent / SkyLight** (`x, y` path): synthesize CGEvents and post them
//!    to the target pid. Prefers `SLEventPostToPid` (SkyLight SPI) over the
//!    public `CGEventPostToPid` to reach Catalyst/Chromium apps and trigger
//!    the activity-monitor tickle required for live-input detection.
//!
//! macOS のバックグラウンド入力を合成する。
//!
//! 1. **AX アクション**（`element_index` を使う経路）。
//! `AXUIElementPerformAction` による RPC だけで、非表示またはバックグラウンドの
//! ウィンドウでも動作する。カーソルもフォーカスも移動させない。
//! 2. **CGEvent / SkyLight**（`x, y` 座標を使う経路）。
//! CGEvent を合成し、対象 PID 宛てに送る。Catalyst／Chromium 系アプリにも届き、
//! 入力の検知に必要なアクティビティモニターへの通知（tickle）も発生させるため、
//! 公開 API の `CGEventPostToPid` より SkyLight の非公開 API（SPI）`SLEventPostToPid` を優先する。

// 【補足】このファイルの役割: input モジュール（入力合成）の入口。サブモジュールの宣言と、
// 外部に公開する関数・型の再エクスポート（`pub use`、Java でいえばファサード的な公開窓口）を行う。
// - app_focus / app_pointer: バックグラウンド入力前のフォーカス準備とネイティブクリック（crate 内限定）
// - ax_actions: AX による要素操作、interactive: 低遅延の対話入力セッション
// - keyboard / mouse / skylight: キー・マウスイベントの合成と、非公開 API を使った PID 宛て送信
// ツール群（tools/*.rs）は主に crate::input::press_key などの再エクスポート経由で利用する。
// `pub(crate)` は同じクレート（Java のモジュール／パッケージ境界に近い）内でのみ公開という意味。

pub(crate) mod app_focus;
pub(crate) mod app_pointer;
pub mod ax_actions;
pub mod interactive;
pub mod keyboard;
pub mod mouse;
pub mod skylight;

pub use ax_actions::perform_ax_action;
pub use interactive::{
    GesturePhase, InteractiveDeliveryMode, InteractiveInputBatch, InteractiveInputConfig,
    InteractiveInputError, InteractiveInputEvent, InteractiveInputReceipt, InteractiveInputSession,
    KeyState, Modifier, PointerButton, PointerPhase,
};
pub use keyboard::{hotkey, press_key, type_text};
pub use mouse::click_at_xy;

// 【補足】入力合成で共通に使う CGEventSource を作る。interactive.rs のワーカーなどから呼ばれる。
pub(crate) fn new_event_source() -> Result<core_graphics::event_source::CGEventSource, ()> {
    use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
    // HID state can deadlock inside SkyLight event construction for an isolated
    // user attached to another user's GUI session. Session events need no access
    // to hardware state; callers still select and guard their posting destination.
    // 別のユーザーの GUI セッションにつないだ隔離ユーザーでは、HID の状態を使うと SkyLight の
    // イベント作成中にデッドロックすることがある。セッションイベントはハードウェアの
    // 状態へのアクセスを必要としない。送信先の選択と保護は引き続き呼び出し元が行う。
    CGEventSource::new(CGEventSourceStateID::CombinedSessionState)
}

#[cfg(test)]
mod tests {
    use core_graphics::{
        event::{CGEvent, CGEventType, CGMouseButton, EventField},
        event_source::CGEventSourceStateID,
        geometry::CGPoint,
    };

    // 【補足】汎用・キー・マウスのいずれのイベントも、HID 状態ではなく CombinedSessionState の
    // イベントソースで作られることを確認する（上記のデッドロック回避が守られているかの回帰テスト）。
    #[test]
    fn synthetic_events_use_the_combined_session_source() {
        let source = super::new_event_source().unwrap();
        let events = [
            CGEvent::new(source.clone()).unwrap(),
            CGEvent::new_keyboard_event(source.clone(), 53, true).unwrap(),
            CGEvent::new_mouse_event(
                source,
                CGEventType::LeftMouseDown,
                CGPoint::new(0.0, 0.0),
                CGMouseButton::Left,
            )
            .unwrap(),
        ];
        for event in events {
            assert_eq!(
                event.get_integer_value_field(EventField::EVENT_SOURCE_STATE_ID),
                CGEventSourceStateID::CombinedSessionState as i64
            );
        }
    }
}
