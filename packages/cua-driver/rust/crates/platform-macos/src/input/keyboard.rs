//! Background keyboard synthesis via SLEventPostToPid (SkyLight SPI),
//! with fallback to the public CGEvent::post_to_pid.
//!
//! For keyboard events, `post_to_pid` attaches an `SLSEventAuthenticationMessage`
//! so Chromium-based apps accept synthetic keystrokes as trusted live input
//! (required on macOS 14+ for VS Code, Chrome, Electron apps).

use core_graphics::{
    event::{CGEvent, CGEventFlags},
    event_source::CGEventSource,
};
use foreign_types::ForeignType;

const SCREEN_SHARING_BUNDLE_ID: &str = "com.apple.ScreenSharing";
const SHIFT_KEY_CODE: u16 = 56;

fn is_screen_sharing_bundle_id(bundle_id: &str) -> bool {
    bundle_id == SCREEN_SHARING_BUNDLE_ID
}

/// Whether `pid` is Apple's Screen Sharing client.
///
/// Screen Sharing is an input forwarder rather than a text consumer: it relays
/// physical virtual-key transitions to the guest and ignores the Unicode string
/// attached to a synthetic keycode-0 event. Keep that special case explicit so
/// ordinary PID-routed text input retains its layout-independent Unicode path.
///
/// `pid` が Apple の「画面共有」クライアントかどうか。
///
/// 「画面共有」はテキストの受け手ではなく入力の転送役で、物理的な仮想キーの
/// 押下と解放をゲストへ送り、合成したキーコード 0 のイベントに
/// 添えた Unicode 文字列は無視する。この例外を明示して、通常の PID 宛て
/// テキスト入力では引き続きキーボード配列に依存しない Unicode の経路を使う。
pub fn is_screen_sharing_pid(pid: i32) -> bool {
    crate::apps::bundle_id_for_pid(pid)
        .as_deref()
        .is_some_and(is_screen_sharing_bundle_id)
}

pub(crate) fn uses_application_keyboard_target(foreground: bool, modifiers: &[&str]) -> bool {
    // Command equivalents are dispatched through the application's menu chain.
    // コマンドに対応するキーショートカットは、アプリのメニューの処理経路を通じて実行する。
    foreground || modifier_flags(modifiers).contains(CGEventFlags::CGEventFlagCommand)
}

/// Press and release a single key, delivered to `pid` without stealing focus.
///
/// フォーカスを奪わず、単一キーの押下と解放を `pid` に送る。
pub fn press_key(pid: i32, key: &str, modifiers: &[&str]) -> anyhow::Result<()> {
    // Handle "+" / "plus" → Shift+= (US keyboard layout).
    // US キーボード配列で「+」と「plus」を Shift と「=」の組み合わせとして扱う。
    if key == "+" || key.to_lowercase() == "plus" {
        let flags = modifier_flags(&["shift"]);
        let eq_code = key_name_to_code("=")?;
        post_key(pid, eq_code, true, modifier_flags(modifiers) | flags)?;
        std::thread::sleep(std::time::Duration::from_millis(8));
        post_key(pid, eq_code, false, modifier_flags(modifiers) | flags)?;
        return Ok(());
    }

    let key_code = key_name_to_code(key)?;
    let flags = modifier_flags(modifiers);

    post_key(pid, key_code, true, flags)?;
    std::thread::sleep(std::time::Duration::from_millis(8));
    post_key(pid, key_code, false, flags)?;
    Ok(())
}

fn text_characters(text: &str) -> impl Iterator<Item = char> + '_ {
    let mut previous_was_cr = false;
    text.chars().filter_map(move |ch| {
        let skip_lf = previous_was_cr && ch == '\n';
        previous_was_cr = ch == '\r';
        if skip_lf {
            None
        } else {
            Some(if ch == '\r' { '\n' } else { ch })
        }
    })
}

fn text_event(source: &CGEventSource, ch: char, down: bool) -> anyhow::Result<CGEvent> {
    // A Unicode LF on keycode 0 inserts a line inside an Excel cell. Text
    // synthesis promises Return semantics, so use the actual Return keycode.
    // キーコード 0 に Unicode の LF を指定すると Excel のセル内に改行が入る。テキスト入力の
    // 合成では Return と同じ動作を提供するため、実際の Return のキーコードを使う。
    let code = if ch == '\n' { 36 } else { 0 };
    let event = CGEvent::new_keyboard_event(source.clone(), code, down)
        .map_err(|_| anyhow::anyhow!("CGEvent text keyboard event failed"))?;
    if ch != '\n' {
        event.set_string(&ch.to_string());
    }
    // Avoid leaking inferred Shift state from an uppercase Unicode payload.
    // 大文字の Unicode 入力から推定した Shift の状態が、後に残らないようにする。
    event.set_flags(CGEventFlags::CGEventFlagNull);
    Ok(event)
}

/// Type a string character-by-character to `pid`, with line breaks as Return.
///
/// `pid` に文字列を1文字ずつ入力し、改行は Return として送る。
pub fn type_text(pid: i32, text: &str) -> anyhow::Result<()> {
    let source = crate::input::new_event_source()
        .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;

    for ch in text_characters(text) {
        let down = text_event(&source, ch, true)?;
        post_keyboard_event(pid, &down);
        std::thread::sleep(std::time::Duration::from_millis(8));

        let up = text_event(&source, ch, false)?;
        post_keyboard_event(pid, &up);
        std::thread::sleep(std::time::Duration::from_millis(8));
    }
    Ok(())
}

/// Type a string character-by-character with an extra `inter_char_delay_ms`
/// pause after each character (on top of the internal 8 ms down/up gap).
///
/// 文字列を1文字ずつ入力し、各文字の後に、内部の押下と解放の
/// 間隔8ミリ秒に加えて `inter_char_delay_ms` の待機を入れる。
pub fn type_text_with_delay(pid: i32, text: &str, inter_char_delay_ms: u64) -> anyhow::Result<()> {
    let source = crate::input::new_event_source()
        .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;

    for ch in text_characters(text) {
        let down = text_event(&source, ch, true)?;
        post_keyboard_event(pid, &down);
        std::thread::sleep(std::time::Duration::from_millis(8));

        let up = text_event(&source, ch, false)?;
        post_keyboard_event(pid, &up);

        // Additional inter-character delay on top of the 8 ms internal gap.
        // 内部の8ミリ秒の間隔に加える、文字間の待機時間。
        if inter_char_delay_ms > 0 {
            std::thread::sleep(std::time::Duration::from_millis(inter_char_delay_ms));
        } else {
            std::thread::sleep(std::time::Duration::from_millis(8));
        }
    }
    Ok(())
}

/// Send a key combination (hotkey) to `pid`.
///
/// キーの組み合わせ（ホットキー）を `pid` に送る。
pub fn hotkey(pid: i32, key: &str, modifiers: &[&str]) -> anyhow::Result<()> {
    press_key(pid, key, modifiers)
}

/// Send a key combination to `pid` WITHOUT the auth-message envelope.
///
/// Required for NSMenu key equivalents: with the envelope, SLEventPostToPid
/// forks onto a direct-mach path that bypasses IOHIDPostEvent — NSMenu never
/// sees those events. Without the envelope the path goes through IOHIDPostEvent
/// so NSApplication.sendEvent: dispatches NSMenu key equivalents.
pub fn hotkey_no_auth(pid: i32, key: &str, modifiers: &[&str]) -> anyhow::Result<()> {
    let key_code = key_name_to_code(key)?;
    let flags = modifier_flags(modifiers);
    post_key_no_auth(pid, key_code, true, flags)?;
    std::thread::sleep(std::time::Duration::from_millis(8));
    post_key_no_auth(pid, key_code, false, flags)?;
    Ok(())
}

/// Press and release a single key to `pid` WITHOUT the auth-message envelope.
/// Works for single keys as well as combinations (same as hotkey_no_auth for single key).
pub fn press_key_no_auth(pid: i32, key: &str, modifiers: &[&str]) -> anyhow::Result<()> {
    let key_code = key_name_to_code(key)?;
    let flags = modifier_flags(modifiers);
    post_key_no_auth(pid, key_code, true, flags)?;
    std::thread::sleep(std::time::Duration::from_millis(8));
    post_key_no_auth(pid, key_code, false, flags)?;
    Ok(())
}

/// Press and release one key on the global HID queue.
///
/// This is reserved for an explicitly approved, bounded foreground assist.
/// Callers must prove and temporarily activate the exact target window before
/// invoking it; unlike the PID-routed helpers above, the HID queue itself has
/// no process addressing.
///
/// グローバル HID キューでキーを一つ押し、離す。
///
/// 呼び出し元が明示的に承認した範囲限定のフォアグラウンド補助処理だけで使う。
/// HID キュー自体は、前述の PID 宛ての補助関数のようには相手プロセスを指定できないため、
/// 呼ぶ前に対象ウィンドウを厳密に確認し、一時的にアクティブにする必要がある。
pub fn press_key_global(key: &str, modifiers: &[&str]) -> anyhow::Result<()> {
    use core_graphics::event::CGEventTapLocation;

    let key_code = key_name_to_code(key)?;
    let source = crate::input::new_event_source()
        .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;
    let mut active_flags = CGEventFlags::CGEventFlagNull;
    let mut pressed_modifiers: Vec<(u16, CGEventFlags)> = Vec::new();

    // A flag-only base-key event can leave the HID modifier state latched on
    // macOS. Model a physical chord instead: modifier downs in caller order,
    // base down/up, then modifier ups in reverse order. This also matches the
    // Windows SendInput and Linux XTest implementations.
    // フラグだけで修飾を表した基本キーのイベントでは、macOS の HID 修飾キーの
    // 状態が押したままになる場合がある。物理的なキーの組み合わせを再現し、
    // 呼び出し元の順序で修飾キーを押して基本キーを押下・解放し、逆順で修飾キーを
    // 離す。Windows の SendInput と Linux の XTest の実装にも一致する。
    for modifier in modifiers {
        let Some((modifier_code, modifier_flag)) = modifier_key_code_and_flag(modifier) else {
            continue;
        };
        if pressed_modifiers
            .iter()
            .any(|(pressed_code, _)| *pressed_code == modifier_code)
        {
            continue;
        }
        active_flags |= modifier_flag;
        if let Err(error) = post_global_key(
            &source,
            modifier_code,
            true,
            active_flags,
            CGEventTapLocation::HID,
        ) {
            release_global_modifiers(
                &source,
                &pressed_modifiers,
                active_flags,
                CGEventTapLocation::HID,
            );
            return Err(error);
        }
        pressed_modifiers.push((modifier_code, modifier_flag));
        std::thread::sleep(std::time::Duration::from_millis(8));
    }

    let result = (|| {
        post_global_key(
            &source,
            key_code,
            true,
            active_flags,
            CGEventTapLocation::HID,
        )?;
        std::thread::sleep(std::time::Duration::from_millis(8));
        post_global_key(
            &source,
            key_code,
            false,
            active_flags,
            CGEventTapLocation::HID,
        )
    })();

    release_global_modifiers(
        &source,
        &pressed_modifiers,
        active_flags,
        CGEventTapLocation::HID,
    );
    result
}

/// Hold physical modifier keys on the global HID queue around one pointer
/// gesture, then release them in reverse order even when the gesture fails.
///
/// This is only safe inside an exact-window foreground activation guard. The
/// caller receives the live modifier flags so every mouse event in the gesture
/// carries the same state as the physical key transitions.
///
/// 一つのポインタージェスチャーの間、グローバル HID キューで
/// 物理的な修飾キーを押し続け、ジェスチャーの成否にかかわらず逆順で解放する。
///
/// 指定したウィンドウが最前面にあることを保証するガードの内側でだけ
/// 安全に使える。呼び出し元には現在の修飾フラグが渡り、ジェスチャー内の
/// 各マウスイベントが物理的なキーの押下・解放と同じ状態を示す。
pub(super) fn with_global_modifier_keys<T>(
    modifiers: &[&str],
    gesture: impl FnOnce(CGEventFlags) -> anyhow::Result<T>,
) -> anyhow::Result<T> {
    use core_graphics::event::CGEventTapLocation;

    let source = crate::input::new_event_source()
        .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;
    let mut active_flags = held_flags();
    let mut pressed = Vec::new();

    for modifier in modifiers {
        let Some((key_code, flag)) = modifier_key_code_and_flag(modifier) else {
            continue;
        };
        if pressed
            .iter()
            .any(|(pressed_code, _)| *pressed_code == key_code)
        {
            continue;
        }
        active_flags |= flag;
        if let Err(error) = post_global_key(
            &source,
            key_code,
            true,
            active_flags,
            CGEventTapLocation::HID,
        ) {
            release_global_modifiers(&source, &pressed, active_flags, CGEventTapLocation::HID);
            return Err(error);
        }
        pressed.push((key_code, flag));
        std::thread::sleep(std::time::Duration::from_millis(8));
    }

    let result = gesture(active_flags);
    release_global_modifiers(&source, &pressed, active_flags, CGEventTapLocation::HID);
    result
}

fn post_global_key(
    source: &CGEventSource,
    key_code: u16,
    key_down: bool,
    flags: CGEventFlags,
    tap: core_graphics::event::CGEventTapLocation,
) -> anyhow::Result<()> {
    let event = CGEvent::new_keyboard_event(source.clone(), key_code, key_down)
        .map_err(|_| anyhow::anyhow!("CGEvent keyboard event creation failed"))?;
    event.set_flags(key_event_flags(key_code, flags));
    event.post(tap);
    Ok(())
}

fn key_event_flags(key_code: u16, modifiers: CGEventFlags) -> CGEventFlags {
    // Preserve key structure without inheriting physical modifiers from the
    // event source. Fn (63) is a modifier, not an intrinsically marked key.
    // イベントソースにある物理的な修飾状態を引き継がずに、キーの構造を保つ。
    // Fn（63）は修飾キーであり、本質的に特殊な印を持つキーではない。
    let intrinsic = match key_code {
        123..=126 => CGEventFlags::CGEventFlagSecondaryFn | CGEventFlags::CGEventFlagNumericPad,
        64 | 71 | 79 | 80 | 96..=101 | 103 | 105..=107 | 109 | 111 | 113..=122 => {
            CGEventFlags::CGEventFlagSecondaryFn
        }
        65 | 67 | 69 | 75 | 76 | 78 | 81..=89 | 91 | 92 => CGEventFlags::CGEventFlagNumericPad,
        _ => CGEventFlags::CGEventFlagNull,
    };
    modifiers | intrinsic
}

fn release_global_modifiers(
    source: &CGEventSource,
    pressed: &[(u16, CGEventFlags)],
    mut active_flags: CGEventFlags,
    tap: core_graphics::event::CGEventTapLocation,
) {
    for &(key_code, flag) in pressed.iter().rev() {
        active_flags.remove(flag);
        if let Ok(event) = CGEvent::new_keyboard_event(source.clone(), key_code, false) {
            event.set_flags(active_flags);
            event.post(tap);
        }
        std::thread::sleep(std::time::Duration::from_millis(8));
    }
}

fn modifier_key_code_and_flag(modifier: &str) -> Option<(u16, CGEventFlags)> {
    match modifier.to_lowercase().as_str() {
        "cmd" | "command" | "meta" | "super" => Some((55, CGEventFlags::CGEventFlagCommand)),
        "shift" => Some((56, CGEventFlags::CGEventFlagShift)),
        "option" | "alt" => Some((58, CGEventFlags::CGEventFlagAlternate)),
        "ctrl" | "control" => Some((59, CGEventFlags::CGEventFlagControl)),
        "fn" => Some((63, CGEventFlags::CGEventFlagSecondaryFn)),
        _ => None,
    }
}

/// Hold PID-routed modifier keys around one pointer gesture and release them in
/// reverse order even when the gesture fails.
///
/// Mouse-event flag bits alone are not a sufficient physical-modifier model for
/// every AppKit host (Finder's collection views are a notable example). Pairing
/// the flagged mouse events with real modifier down/up transitions gives the
/// target the same ordered state it receives for a keyboard chord without
/// putting those transitions on the global HID queue.
///
/// 一つのポインタージェスチャーの間、PID 宛ての修飾キーを
/// 押し続け、ジェスチャーが失敗しても逆順で解放する。
///
/// マウスイベントのフラグビットだけではすべての AppKit ホストで物理的な修飾キーを
/// 十分に表現できない。Finder のコレクションビューなどが該当する。フラグ付きの
/// マウスイベントと実際の修飾キーの押下・解放を組にすれば、それらのキー変化を
/// グローバル HID キューへ入れずに、対象はキーの組み合わせと同じ順序の状態変化を受け取れる。
pub(super) fn with_pid_modifier_keys<T>(
    pid: i32,
    modifiers: &[&str],
    gesture: impl FnOnce() -> anyhow::Result<T>,
) -> anyhow::Result<T> {
    let mut active_flags = CGEventFlags::CGEventFlagNull;
    let mut pressed = Vec::new();
    for modifier in modifiers {
        let Some((key_code, flag)) = modifier_key_code_and_flag(modifier) else {
            continue;
        };
        if pressed
            .iter()
            .any(|(pressed_code, _)| *pressed_code == key_code)
        {
            continue;
        }
        active_flags |= flag;
        if let Err(error) = post_key(pid, key_code, true, active_flags) {
            release_pid_modifiers(pid, &pressed, active_flags);
            return Err(error);
        }
        pressed.push((key_code, flag));
        std::thread::sleep(std::time::Duration::from_millis(8));
    }

    let result = gesture();
    release_pid_modifiers(pid, &pressed, active_flags);
    result
}

fn release_pid_modifiers(
    pid: i32,
    pressed: &[(u16, CGEventFlags)],
    mut active_flags: CGEventFlags,
) {
    for &(key_code, flag) in pressed.iter().rev() {
        active_flags.remove(flag);
        let _ = post_key(pid, key_code, false, active_flags);
        std::thread::sleep(std::time::Duration::from_millis(8));
    }
}

/// Type Unicode text into the frontmost application through the global HID
/// queue. This is the desktop-scope counterpart to PID-routed `type_text` and
/// mirrors computer-server's frontmost pynput typing behavior.
///
/// グローバル HID キューで最前面のアプリに Unicode テキストを入力する。
/// デスクトップを対象とする、PID 宛ての `type_text` に相当する操作で、
/// computer-server が pynput で最前面のアプリに入力する動作に合わせる。
pub fn type_text_global(text: &str, inter_char_delay_ms: u64) -> anyhow::Result<()> {
    use core_graphics::event::CGEventTapLocation;

    let source = crate::input::new_event_source()
        .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;
    for ch in text_characters(text) {
        let down = text_event(&source, ch, true)?;
        down.post(CGEventTapLocation::HID);
        std::thread::sleep(std::time::Duration::from_millis(8));
        let up = text_event(&source, ch, false)?;
        up.post(CGEventTapLocation::HID);
        std::thread::sleep(std::time::Duration::from_millis(inter_char_delay_ms.max(8)));
    }
    Ok(())
}

/// Type ASCII text through the global HID queue as physical US-keyboard
/// transitions.
///
/// This is reserved for a caller that has guarded the exact target with
/// `with_foreground_hid_activation`. Remote-input clients such as Screen
/// Sharing forward virtual keycodes and modifier transitions, not the Unicode
/// payload carried by keycode 0, so the ordinary text synthesis path cannot be
/// used for them.
///
/// グローバル HID キューで US キーボードの
/// 物理的な押下・解放として ASCII テキストを入力する。
///
/// `with_foreground_hid_activation` で正確な対象をガードした
/// 呼び出し元だけが使える。「画面共有」などのリモート入力クライアントは、
/// キーコード 0 に添えた Unicode 文字列ではなく仮想キーコードと修飾キーの
/// 変化を転送するため、通常のテキスト入力を合成する経路は使用できない。
pub fn type_text_physical_global(text: &str, inter_char_delay_ms: u64) -> anyhow::Result<()> {
    use core_graphics::event::CGEventTapLocation;

    // Validate the complete payload before posting its first event. A string
    // containing an unsupported character must fail without partially typing.
    // 最初のイベントを送る前に入力全体を検証する。対応していない文字を
    // 含む文字列は、一部だけ入力した状態を残さずに失敗させる。
    let event_groups = text
        .chars()
        .map(physical_text_events)
        .collect::<anyhow::Result<Vec<_>>>()?;
    for events in event_groups {
        let native_events = events
            .iter()
            .map(|event| create_bare_keyboard_event(event.key_code, event.key_down))
            .collect::<anyhow::Result<Vec<_>>>()?;
        for cg_event in native_events {
            cg_event.post(CGEventTapLocation::HID);
            std::thread::sleep(std::time::Duration::from_millis(8));
        }
        if inter_char_delay_ms > 8 {
            std::thread::sleep(std::time::Duration::from_millis(inter_char_delay_ms - 8));
        }
    }
    Ok(())
}

/// Send a physical key chord using the exact bare-event sequence documented by
/// Apple for `CGEventCreateKeyboardEvent`: NULL source, modifier downs, base
/// down/up, then modifier ups in reverse order. No flags, Unicode payload, or
/// event-type overrides are applied; CoreGraphics derives those from the
/// virtual key transitions and its default source state.
///
/// `CGEventCreateKeyboardEvent` について Apple が文書化した、加工していないイベントの
/// 順序どおりに物理的なキーの組み合わせを送る。イベントソースは NULL とし、修飾キーの押下、
/// 基本キーの押下・解放、修飾キーの逆順の解放と続ける。フラグ、Unicode ペイロード、
/// イベント型の上書きは使わず、CoreGraphics が仮想キーの変化と既定のソース状態から決める。
pub fn press_key_bare_global(key: &str, modifiers: &[&str]) -> anyhow::Result<()> {
    use core_graphics::event::CGEventTapLocation;

    let key_code = key_name_to_code(key)?;
    let mut modifier_codes = Vec::new();
    for modifier in modifiers {
        let Some((modifier_code, _)) = modifier_key_code_and_flag(modifier) else {
            continue;
        };
        if !modifier_codes.contains(&modifier_code) {
            modifier_codes.push(modifier_code);
        }
    }

    let events = bare_chord_transitions(key_code, &modifier_codes)
        .into_iter()
        .map(|(code, down)| create_bare_keyboard_event(code, down))
        .collect::<anyhow::Result<Vec<_>>>()?;
    for event in events {
        event.post(CGEventTapLocation::HID);
        std::thread::sleep(std::time::Duration::from_millis(8));
    }
    Ok(())
}

fn bare_chord_transitions(key_code: u16, modifier_codes: &[u16]) -> Vec<(u16, bool)> {
    let mut transitions = Vec::with_capacity(modifier_codes.len() * 2 + 2);
    transitions.extend(modifier_codes.iter().map(|&code| (code, true)));
    transitions.push((key_code, true));
    transitions.push((key_code, false));
    transitions.extend(modifier_codes.iter().rev().map(|&code| (code, false)));
    transitions
}

fn create_bare_keyboard_event(key_code: u16, key_down: bool) -> anyhow::Result<CGEvent> {
    unsafe {
        let event_ref = CGEventCreateKeyboardEvent(std::ptr::null_mut(), key_code, key_down);
        if event_ref.is_null() {
            anyhow::bail!("CGEventCreateKeyboardEvent with default source failed");
        }
        Ok(CGEvent::from_ptr(event_ref))
    }
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventCreateKeyboardEvent(
        source: core_graphics::sys::CGEventSourceRef,
        key_code: u16,
        key_down: bool,
    ) -> core_graphics::sys::CGEventRef;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PhysicalTextEvent {
    key_code: u16,
    key_down: bool,
    event_type: PhysicalEventType,
    shift: bool,
    text: Option<char>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PhysicalEventType {
    KeyDown,
    KeyUp,
    FlagsChanged,
}

fn physical_text_events(ch: char) -> anyhow::Result<Vec<PhysicalTextEvent>> {
    let (key_code, shift) = physical_key_for_char(ch).ok_or_else(|| {
        anyhow::anyhow!(
            "Screen Sharing physical text delivery does not support character U+{:04X}",
            ch as u32
        )
    })?;
    let mut events = Vec::with_capacity(if shift { 4 } else { 2 });
    if shift {
        events.push(PhysicalTextEvent {
            key_code: SHIFT_KEY_CODE,
            key_down: true,
            event_type: PhysicalEventType::FlagsChanged,
            shift: true,
            text: None,
        });
    }
    events.push(PhysicalTextEvent {
        key_code,
        key_down: true,
        event_type: PhysicalEventType::KeyDown,
        shift,
        text: Some(ch),
    });
    events.push(PhysicalTextEvent {
        key_code,
        key_down: false,
        event_type: PhysicalEventType::KeyUp,
        shift,
        text: Some(ch),
    });
    if shift {
        events.push(PhysicalTextEvent {
            key_code: SHIFT_KEY_CODE,
            key_down: false,
            event_type: PhysicalEventType::FlagsChanged,
            shift: false,
            text: None,
        });
    }
    Ok(events)
}

/// Map printable ASCII to the physical key that produces it on the standard US
/// layout. The Screen Sharing path intentionally sends only the returned
/// keycode and the required bare Shift transitions.
///
/// 表示可能な ASCII 文字を、標準 US 配列でその文字を生成する物理キーに対応付ける。
/// 「画面共有」の経路は、得られたキーコードと必要な Shift の押下・解放だけをそのまま送る。
fn physical_key_for_char(ch: char) -> Option<(u16, bool)> {
    let lower = ch.to_ascii_lowercase();
    if ch.is_ascii_alphabetic() {
        return key_name_to_code(&lower.to_string())
            .ok()
            .map(|code| (code, ch.is_ascii_uppercase()));
    }
    if ch.is_ascii_digit() {
        return key_name_to_code(&ch.to_string())
            .ok()
            .map(|code| (code, false));
    }

    let (base, shift) = match ch {
        ' ' => ("space", false),
        '\t' => ("tab", false),
        '\n' | '\r' => ("return", false),
        '-' => ("-", false),
        '_' => ("-", true),
        '=' => ("=", false),
        '+' => ("=", true),
        '[' => ("[", false),
        '{' => ("[", true),
        ']' => ("]", false),
        '}' => ("]", true),
        '\\' => ("\\", false),
        '|' => ("\\", true),
        ';' => (";", false),
        ':' => (";", true),
        '\'' => ("'", false),
        '"' => ("'", true),
        ',' => (",", false),
        '<' => (",", true),
        '.' => (".", false),
        '>' => (".", true),
        '/' => ("/", false),
        '?' => ("/", true),
        '`' => ("`", false),
        '~' => ("`", true),
        '!' => ("1", true),
        '@' => ("2", true),
        '#' => ("3", true),
        '$' => ("4", true),
        '%' => ("5", true),
        '^' => ("6", true),
        '&' => ("7", true),
        '*' => ("8", true),
        '(' => ("9", true),
        ')' => ("0", true),
        _ => return None,
    };
    key_name_to_code(base).ok().map(|code| (code, shift))
}

/// Post a keyboard event to `pid` via SLEventPostToPid (with auth message for
/// Chromium/Electron support) or fall back to CGEvent::post_to_pid.
pub(super) fn post_keyboard_event(pid: i32, event: &CGEvent) {
    let event_ptr = event.as_ptr() as *mut std::ffi::c_void;
    // attachAuthMessage = true: required for Chromium keyboard on macOS 14+.
    if !crate::input::skylight::post_to_pid(pid as libc::pid_t, event_ptr, true) {
        event.post_to_pid(pid as libc::pid_t);
    }
}

fn post_key(pid: i32, key_code: u16, key_down: bool, flags: CGEventFlags) -> anyhow::Result<()> {
    let source = crate::input::new_event_source()
        .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;
    let event = CGEvent::new_keyboard_event(source, key_code, key_down)
        .map_err(|_| anyhow::anyhow!("CGEvent::new_keyboard_event failed"))?;
    event.set_flags(key_event_flags(key_code, flags));
    post_keyboard_event(pid, &event);
    Ok(())
}

fn post_key_no_auth(
    pid: i32,
    key_code: u16,
    key_down: bool,
    flags: CGEventFlags,
) -> anyhow::Result<()> {
    let source = crate::input::new_event_source()
        .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;
    let event = CGEvent::new_keyboard_event(source, key_code, key_down)
        .map_err(|_| anyhow::anyhow!("CGEvent::new_keyboard_event failed"))?;
    event.set_flags(key_event_flags(key_code, flags));
    let event_ptr = event.as_ptr() as *mut std::ffi::c_void;
    // attach_auth_message = false → IOHIDPostEvent path → NSMenu fires
    if !crate::input::skylight::post_to_pid(pid as libc::pid_t, event_ptr, false) {
        event.post_to_pid(pid as libc::pid_t);
    }
    Ok(())
}

fn modifier_flags(modifiers: &[&str]) -> CGEventFlags {
    let mut flags = CGEventFlags::CGEventFlagNull;
    for m in modifiers {
        match m.to_lowercase().as_str() {
            "cmd" | "command" | "meta" | "super" => flags |= CGEventFlags::CGEventFlagCommand,
            "shift" => flags |= CGEventFlags::CGEventFlagShift,
            "option" | "alt" => flags |= CGEventFlags::CGEventFlagAlternate,
            "ctrl" | "control" => flags |= CGEventFlags::CGEventFlagControl,
            "fn" => flags |= CGEventFlags::CGEventFlagSecondaryFn,
            _ => {}
        }
    }
    flags
}

pub(super) fn key_name_to_code(key: &str) -> anyhow::Result<u16> {
    let code = match key.to_lowercase().as_str() {
        "return" | "enter" => 36,
        "tab" => 48,
        "space" => 49,
        "delete" | "backspace" => 51,
        "escape" | "esc" => 53,
        "command" | "cmd" | "meta" | "super" => 55,
        "shift" => 56,
        "capslock" => 57,
        "option" | "alt" => 58,
        "control" | "ctrl" => 59,
        "fn" => 63,
        "home" => 115,
        "pageup" => 116,
        "del" | "forward_delete" => 117,
        "end" => 119,
        "pagedown" => 121,
        "left" | "left_arrow" | "arrowleft" => 123,
        "right" | "right_arrow" | "arrowright" => 124,
        "down" | "down_arrow" | "arrowdown" => 125,
        "up" | "up_arrow" | "arrowup" => 126,
        "f1" => 122,
        "f2" => 120,
        "f3" => 99,
        "f4" => 118,
        "f5" => 96,
        "f6" => 97,
        "f7" => 98,
        "f8" => 100,
        "f9" => 101,
        "f10" => 109,
        "f11" => 103,
        "f12" => 111,
        "a" => 0,
        "s" => 1,
        "d" => 2,
        "f" => 3,
        "h" => 4,
        "g" => 5,
        "z" => 6,
        "x" => 7,
        "c" => 8,
        "v" => 9,
        "b" => 11,
        "q" => 12,
        "w" => 13,
        "e" => 14,
        "r" => 15,
        "y" => 16,
        "t" => 17,
        "1" => 18,
        "2" => 19,
        "3" => 20,
        "4" => 21,
        "6" => 22,
        "5" => 23,
        "=" => 24,
        "9" => 25,
        "7" => 26,
        "-" => 27,
        "8" => 28,
        "0" => 29,
        "]" => 30,
        "o" => 31,
        "u" => 32,
        "[" => 33,
        "i" => 34,
        "p" => 35,
        "l" => 37,
        "j" => 38,
        "'" => 39,
        "k" => 40,
        ";" => 41,
        "\\" => 42,
        "," => 43,
        "/" => 44,
        "n" => 45,
        "m" => 46,
        "." => 47,
        "`" => 50,
        _ => anyhow::bail!("Unknown key name: {key}"),
    };
    Ok(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_chords_keep_application_target() {
        for command in ["cmd", "COMMAND", "meta", "super"] {
            assert!(uses_application_keyboard_target(false, &[command]));
        }
        assert!(uses_application_keyboard_target(true, &[]));
        for modifiers in [&[][..], &["shift"][..], &["ctrl", "option"][..]] {
            assert!(!uses_application_keyboard_target(false, modifiers));
        }
    }
    use core_graphics::{event::CGEventType, event_source::CGEventSourceStateID};

    #[test]
    fn named_key_flags_match_native_structure_without_inheriting_modifiers() {
        let source = CGEventSource::new(CGEventSourceStateID::Private).unwrap();
        let structural = CGEventFlags::CGEventFlagSecondaryFn | CGEventFlags::CGEventFlagNumericPad;
        for code in 0..128 {
            let down = CGEvent::new_keyboard_event(source.clone(), code, true).unwrap();
            let up = CGEvent::new_keyboard_event(source.clone(), code, false).unwrap();
            // A modifier's down-only bit is state, not key structure.
            // 修飾キーの押下時だけ立つビットは、そのキー自体の構造ではなく状態を表す。
            let intrinsic = down.get_flags() & up.get_flags() & structural;
            for owned in [
                CGEventFlags::CGEventFlagNull,
                CGEventFlags::CGEventFlagControl,
                CGEventFlags::CGEventFlagShift | CGEventFlags::CGEventFlagControl,
                CGEventFlags::CGEventFlagSecondaryFn,
                CGEventFlags::CGEventFlagCommand | CGEventFlags::CGEventFlagAlternate,
            ] {
                assert_eq!(
                    key_event_flags(code, owned),
                    intrinsic | owned,
                    "code {code}"
                );
            }
        }
        assert_eq!(
            key_event_flags(63, flags_for_codes(&[63])),
            CGEventFlags::CGEventFlagSecondaryFn
        );
        assert_eq!(
            key_event_flags(63, flags_for_codes(&[])),
            CGEventFlags::CGEventFlagNull
        );
    }

    #[test]
    fn synthesized_line_breaks_coalesce_crlf_and_preserve_unicode() {
        assert_eq!(
            text_characters("甲\té🙂\r\nx\ny\rz\r\r\n").collect::<String>(),
            "甲\té🙂\nx\ny\nz\n\n"
        );
    }

    #[test]
    fn synthesized_return_uses_physical_keycode_in_both_transitions() {
        use core_graphics::event::EventField;
        let source = crate::input::new_event_source().unwrap();
        for down in [true, false] {
            for (ch, expected_code) in [('a', 0), ('甲', 0), ('\t', 0), ('\n', 36)] {
                let event = text_event(&source, ch, down).unwrap();
                assert_eq!(
                    event.get_integer_value_field(EventField::KEYBOARD_EVENT_KEYCODE),
                    expected_code
                );
                assert_eq!(event.get_flags(), CGEventFlags::CGEventFlagNull);
            }
        }
    }

    #[test]
    fn synthesized_text_preserves_exact_unicode_and_punctuation_payloads() {
        extern "C" {
            fn CGEventKeyboardGetUnicodeString(
                event: *mut std::ffi::c_void,
                max_length: usize,
                actual_length: *mut usize,
                unicode_string: *mut u16,
            );
        }
        let source = crate::input::new_event_source().unwrap();
        for ch in "aA_~!@#$%^&*()+-={}[]|:;\"'<>,.?/中🙂".chars() {
            for down in [true, false] {
                let event = text_event(&source, ch, down).unwrap();
                let mut units = [0u16; 4];
                let mut length = 0;
                unsafe {
                    CGEventKeyboardGetUnicodeString(
                        event.as_ptr().cast(),
                        units.len(),
                        &mut length,
                        units.as_mut_ptr(),
                    );
                }
                assert_eq!(
                    String::from_utf16(&units[..length]).unwrap(),
                    ch.to_string()
                );
                assert_eq!(event.get_flags(), CGEventFlags::CGEventFlagNull);
            }
        }
    }

    #[test]
    fn common_key_aliases_preserve_native_codes_and_flags() {
        for alias in ["meta", "super", "Meta"] {
            assert_eq!(
                modifier_key_code_and_flag(alias),
                modifier_key_code_and_flag("cmd")
            );
            assert_eq!(modifier_flags(&[alias]), modifier_flags(&["cmd"]));
            assert_eq!(key_name_to_code(alias).unwrap(), 55);
        }
        for (name, code) in [
            ("ArrowLeft", 123),
            ("ArrowRight", 124),
            ("ArrowDown", 125),
            ("ArrowUp", 126),
        ] {
            assert_eq!(key_name_to_code(name).unwrap(), code);
        }
        assert!(key_name_to_code("ArrowDiagonal").is_err());
    }

    #[test]
    fn physical_text_uses_flags_changed_for_balanced_shift_transitions() {
        assert_eq!(
            physical_text_events('a').unwrap(),
            vec![
                PhysicalTextEvent {
                    key_code: 0,
                    key_down: true,
                    event_type: PhysicalEventType::KeyDown,
                    shift: false,
                    text: Some('a'),
                },
                PhysicalTextEvent {
                    key_code: 0,
                    key_down: false,
                    event_type: PhysicalEventType::KeyUp,
                    shift: false,
                    text: Some('a'),
                },
            ]
        );
        assert_eq!(
            physical_text_events('Z').unwrap(),
            vec![
                PhysicalTextEvent {
                    key_code: 56,
                    key_down: true,
                    event_type: PhysicalEventType::FlagsChanged,
                    shift: true,
                    text: None,
                },
                PhysicalTextEvent {
                    key_code: 6,
                    key_down: true,
                    event_type: PhysicalEventType::KeyDown,
                    shift: true,
                    text: Some('Z'),
                },
                PhysicalTextEvent {
                    key_code: 6,
                    key_down: false,
                    event_type: PhysicalEventType::KeyUp,
                    shift: true,
                    text: Some('Z'),
                },
                PhysicalTextEvent {
                    key_code: 56,
                    key_down: false,
                    event_type: PhysicalEventType::FlagsChanged,
                    shift: false,
                    text: None,
                },
            ]
        );
        assert_eq!(physical_key_for_char('1'), Some((18, false)));
        assert_eq!(physical_key_for_char('!'), Some((18, true)));
        assert_eq!(physical_key_for_char('/'), Some((44, false)));
        assert_eq!(physical_key_for_char('?'), Some((44, true)));
    }

    #[test]
    fn bare_modifier_events_derive_type_and_flags_from_default_source() {
        let shift_down = create_bare_keyboard_event(SHIFT_KEY_CODE, true).unwrap();
        assert_eq!(
            shift_down.get_type() as u32,
            CGEventType::FlagsChanged as u32
        );
        assert!(
            shift_down
                .get_flags()
                .contains(CGEventFlags::CGEventFlagShift),
            "bare Shift down must derive the active Shift flag"
        );
        assert_eq!(
            shift_down
                .get_integer_value_field(core_graphics::event::EventField::EVENT_SOURCE_STATE_ID),
            CGEventSourceStateID::CombinedSessionState as i64,
            "NULL source must resolve to the default combined-session state, not HID state"
        );

        let shift_up = create_bare_keyboard_event(SHIFT_KEY_CODE, false).unwrap();
        assert_eq!(shift_up.get_type() as u32, CGEventType::FlagsChanged as u32);
        assert!(
            !shift_up
                .get_flags()
                .contains(CGEventFlags::CGEventFlagShift),
            "bare Shift up must derive cleared Shift state"
        );

        let z_down = create_bare_keyboard_event(6, true).unwrap();
        assert_eq!(z_down.get_type() as u32, CGEventType::KeyDown as u32);
        assert_eq!(
            z_down
                .get_integer_value_field(core_graphics::event::EventField::KEYBOARD_EVENT_KEYCODE),
            6
        );
    }

    #[test]
    fn bare_command_chord_orders_modifier_base_and_reverse_release() {
        assert_eq!(
            bare_chord_transitions(9, &[55]),
            vec![(55, true), (9, true), (9, false), (55, false)]
        );
        let command_down = create_bare_keyboard_event(55, true).unwrap();
        assert_eq!(
            command_down.get_type() as u32,
            CGEventType::FlagsChanged as u32
        );
        assert!(
            command_down
                .get_flags()
                .contains(CGEventFlags::CGEventFlagCommand),
            "bare Command down must derive the active Command flag"
        );
    }

    #[test]
    fn physical_text_rejects_characters_without_a_lossless_keycode() {
        let error = physical_text_events('🙂').unwrap_err().to_string();
        assert!(error.contains("U+1F642"), "{error}");
    }

    #[test]
    fn physical_text_covers_printable_ascii_and_common_text_whitespace() {
        for byte in 0x20_u8..=0x7e {
            let ch = char::from(byte);
            assert!(
                physical_key_for_char(ch).is_some(),
                "missing physical key for ASCII {ch:?}"
            );
        }
        for ch in ['\t', '\n', '\r'] {
            assert!(
                physical_key_for_char(ch).is_some(),
                "missing physical key for whitespace {ch:?}"
            );
        }
    }

    #[test]
    fn screen_sharing_detection_is_exact_and_case_sensitive() {
        assert!(is_screen_sharing_bundle_id("com.apple.ScreenSharing"));
        assert!(!is_screen_sharing_bundle_id("com.apple.screensharing"));
        assert!(!is_screen_sharing_bundle_id("com.microsoft.rdc.macos"));
    }
}

pub struct DesktopKeyboard;
impl cua_driver_core::desktop_keyboard::DesktopKeyboard for DesktopKeyboard {
    fn resolve(&self, key: &str) -> Result<u32, String> {
        key_name_to_code(key)
            .map(u32::from)
            .map_err(|error| error.to_string())
    }
    fn transition(&self, code: u32, down: bool, held: &[u32]) -> Result<(), String> {
        let source = crate::input::new_event_source()
            .map_err(|_| "Could not create a keyboard event source".to_owned())?;
        let event = CGEvent::new_keyboard_event(source, code as u16, down)
            .map_err(|_| "Could not create a keyboard event".to_owned())?;
        event.set_flags(key_event_flags(code as u16, flags_for_codes(held)));
        event.post(core_graphics::event::CGEventTapLocation::HID);
        Ok(())
    }
}

fn flags_for_codes(codes: &[u32]) -> CGEventFlags {
    codes
        .iter()
        .fold(CGEventFlags::CGEventFlagNull, |flags, code| {
            flags
                | match code {
                    55 | 54 => CGEventFlags::CGEventFlagCommand,
                    56 | 60 => CGEventFlags::CGEventFlagShift,
                    58 | 61 => CGEventFlags::CGEventFlagAlternate,
                    59 | 62 => CGEventFlags::CGEventFlagControl,
                    63 => CGEventFlags::CGEventFlagSecondaryFn,
                    _ => CGEventFlags::CGEventFlagNull,
                }
        })
}

pub(super) fn held_flags() -> CGEventFlags {
    flags_for_codes(&cua_driver_core::desktop_keyboard::held_codes())
}
