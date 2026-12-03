use std::ffi::c_void;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use core_foundation::base::{CFRetain, CFTypeRef};
use core_graphics::event::{CGEvent, CGEventFlags};
use foreign_types::ForeignType;
use objc2_app_kit::{NSEvent, NSEventModifierFlags, NSEventType};

use super::mouse::DragButton;

// 【補足】このファイルの役割: バックグラウンドにあるアプリの特定ウィンドウへ、前面に出さずに
// マウスクリックを届けるための「ネイティブ形式」のポインターイベントを組み立てて送る。
// AppKit の NSEvent でイベントを作り、その中身の CGEvent に WindowServer 用のフィールド
// （ウィンドウ ID・ウィンドウ内座標など）を書き込んでから、対象プロセス（PID）宛てに直接送信する。
// また、入力前の準備通知（アクティブ化／キーフォーカス返却）も focus_events() で生成する。
// 呼び出し元: click_button は tools/click.rs と tools/select_text.rs、focus_events は
// input/skylight.rs の post_focus_preparation から呼ばれる。

// 【補足】Objective-C から見た CGEvent 構造体を表す不透明型。msg_send! の型検査
// （RefEncode）を通すため、`__CGEvent` 構造体へのポインタとしてエンコードを宣言している。
#[repr(C)]
pub(super) struct ObjcCGEvent(c_void);

unsafe impl objc2::encode::RefEncode for ObjcCGEvent {
    const ENCODING_REF: objc2::encode::Encoding =
        objc2::encode::Encoding::Pointer(&objc2::encode::Encoding::Struct("__CGEvent", &[]));
}

pub(super) unsafe fn cg_event(event: &NSEvent) -> *mut c_void {
    let raw: *mut ObjcCGEvent = objc2::msg_send![event, CGEvent];
    raw as *mut c_void
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    // CGPoint's two floating-point arguments match the existing arm64/x86_64
    // bridge declaration in mouse.rs and interactive.rs.
    // CGPoint の2つの浮動小数点引数を、mouse.rs と interactive.rs に
    // ある arm64／x86_64 のブリッジ宣言に揃える。
    fn CGEventSetLocation(event: *mut c_void, x: f64, y: f64);
    fn CGEventSetTimestamp(event: *mut c_void, timestamp: u64);
}

// 【補足】1 つのマウスイベントを生成する。kind は NSEventType の値（1/2=左ボタン押下/解放 など）、
// point は画面座標、local はウィンドウ内座標。整数フィールド 3 はボタン番号、7 はマウスイベントの
// サブタイプ、91/92 は宛先ウィンドウ ID【推測: WindowServer がウィンドウへ配送するためのフィールド】。
// CFRetain は NSEvent が autoreleasepool で解放された後も CGEvent を保持し続けるため。
fn native_event(
    kind: usize,
    button: i64,
    click_count: isize,
    number: isize,
    point: (f64, f64),
    local: (f64, f64),
    window_id: u32,
    flags: CGEventFlags,
) -> anyhow::Result<CGEvent> {
    objc2::rc::autoreleasepool(|_| unsafe {
        let ns = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
            NSEventType(kind), objc2_foundation::NSPoint::new(point.0, point.1),
            NSEventModifierFlags::empty(), 0.0, window_id as isize, None,
            number, click_count, 1.0,
        ).ok_or_else(|| anyhow::anyhow!("could not construct native window pointer event"))?;
        let ptr = cg_event(&ns);
        if ptr.is_null() {
            anyhow::bail!("native window pointer event has no CGEvent");
        }
        CFRetain(ptr as CFTypeRef);
        let event = CGEvent::from_ptr(ptr as _);
        event.set_flags(flags);
        CGEventSetLocation(ptr, point.0, point.1);
        super::skylight::set_integer_field(ptr, 3, button);
        super::skylight::set_integer_field(ptr, 7, 3);
        super::skylight::set_integer_field(ptr, 91, window_id as i64);
        super::skylight::set_integer_field(ptr, 92, window_id as i64);
        super::skylight::set_window_location(ptr, local.0, local.1);
        Ok(event)
    })
}

// 【補足】入力前の準備（app_focus.rs の Preparation）に対応する通知イベントを作る。
// クリックは含めない（テスト background_*_never_adds_a_mouse_click が保証）。
// - ReturnKeyFocus: 種類 21・サブタイプ 0x8000 のキーフォーカス返却通知
// - Activate: 種類 13（AppKitDefined）・サブタイプ 1（アプリのアクティブ化）通知を対象ウィンドウ宛てに
pub(super) fn focus_events(
    preparation: super::app_focus::Preparation,
    window_id: u32,
) -> anyhow::Result<Vec<CGEvent>> {
    use super::app_focus::Preparation;
    let (kind, subtype, window_number, flags) = match preparation {
        Preparation::None => return Ok(Vec::new()),
        Preparation::ReturnKeyFocus => (21, 0x8000u16 as i16, 0, 0),
        Preparation::Activate => (13, 1, window_id as isize, 0xc0000),
    };
    let notification = objc2::rc::autoreleasepool(|_| unsafe {
        let event = NSEvent::otherEventWithType_location_modifierFlags_timestamp_windowNumber_context_subtype_data1_data2(
            NSEventType(kind), objc2_foundation::NSPoint::new(0.0, 0.0),
            NSEventModifierFlags(flags), 0.0, window_number, None, subtype, 0, 0,
        ).ok_or_else(|| anyhow::anyhow!("could not construct background focus notification"))?;
        let raw = cg_event(&event);
        if raw.is_null() {
            anyhow::bail!("background focus notification has no CGEvent");
        }
        CFRetain(raw as CFTypeRef);
        Ok(CGEvent::from_ptr(raw as _))
    })?;
    Ok(vec![notification])
}

// 【補足】押下と解放を 1 組として識別するイベント番号の連番。AtomicI64 でスレッド安全に採番する。
fn next_event_number() -> isize {
    static NUMBER: AtomicI64 = AtomicI64::new(1);
    NUMBER.fetch_add(1, Ordering::Relaxed) as isize
}

// 【補足】イベントのタイムスタンプを現在時刻（起動からのナノ秒）に更新して PID 宛てに送る。
// まず SkyLight の非公開経路（post_to_pid）を試し、失敗したら公開 API の post_to_pid にフォールバックする。
pub(super) fn post(pid: i32, event: &CGEvent) {
    unsafe {
        let mut clock: libc::timespec = std::mem::zeroed();
        if libc::clock_gettime(libc::CLOCK_UPTIME_RAW, &mut clock) == 0 {
            CGEventSetTimestamp(
                event.as_ptr() as *mut c_void,
                clock.tv_sec as u64 * 1_000_000_000 + clock.tv_nsec as u64,
            );
        }
    }
    if !super::skylight::post_to_pid(pid, event.as_ptr() as *mut c_void, false) {
        event.post_to_pid(pid);
    }
}

// 【補足】指定ウィンドウの座標を count 回クリックする（count=2 ならダブルクリック）。
// 1. 押下・解放イベントを全部先に組み立てる（途中で生成に失敗しても何も送らないため）。
// 2. prepare_background_pointer で対象の妥当性確認と準備通知を行う。
// 3. 20ms 間隔で順に送信する。
pub(crate) fn click_button(
    pid: i32,
    window_id: u32,
    point: (f64, f64),
    local: (f64, f64),
    count: usize,
    modifiers: &[&str],
    button: DragButton,
) -> anyhow::Result<()> {
    let (down, up, button) = match button {
        DragButton::Left => (1, 2, 0),
        DragButton::Right => (3, 4, 1),
        DragButton::Middle => (25, 26, 2),
    };
    let flags = super::mouse::parse_modifier_flags(modifiers);
    let mut events = Vec::with_capacity(count * 2);
    for click_count in 1..=count {
        let number = next_event_number();
        events.push(native_event(
            down,
            button,
            click_count as isize,
            number,
            point,
            local,
            window_id,
            flags,
        )?);
        events.push(native_event(
            up,
            button,
            click_count as isize,
            number,
            point,
            local,
            window_id,
            flags,
        )?);
    }
    super::skylight::prepare_background_pointer(pid, window_id)?;
    for event in &events {
        post(pid, event);
        std::thread::sleep(Duration::from_millis(20));
    }
    Ok(())
}

// 【補足】テスト。イベントを生成するだけで実際には送信せず、種類・フラグ・フィールド値を検証する。
#[cfg(test)]
mod tests {
    use super::*;

    extern "C" {
        fn CGEventGetType(event: *mut c_void) -> u32;
    }

    #[test]
    fn background_activation_never_adds_a_mouse_click() {
        let events = focus_events(super::super::app_focus::Preparation::Activate, 1234).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(
            unsafe { CGEventGetType(events[0].as_ptr() as *mut c_void) },
            13
        );
        assert_eq!(events[0].get_flags().bits(), 0xc0000);
    }

    #[test]
    fn background_focus_return_never_adds_a_mouse_click() {
        let events =
            focus_events(super::super::app_focus::Preparation::ReturnKeyFocus, 1234).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(
            unsafe { CGEventGetType(events[0].as_ptr() as *mut c_void) },
            21
        );
        objc2::rc::autoreleasepool(|_| unsafe {
            let notification: *mut NSEvent = objc2::msg_send![objc2::class!(NSEvent), eventWithCGEvent: events[0].as_ptr() as *mut ObjcCGEvent];
            assert!(!notification.is_null());
            assert_eq!((*notification).r#type().0, 21);
            assert_eq!((*notification).subtype().0, 0x8000u16 as i16);
            assert_eq!((*notification).windowNumber(), 0);
        });
        assert_eq!(events[0].get_flags(), CGEventFlags::empty());
    }

    #[test]
    fn native_pointer_carries_exact_window_and_explicit_flags_without_posting() {
        let event = native_event(
            6,
            0,
            0,
            17,
            (620.0, 350.0),
            (20.0, 50.0),
            1234,
            CGEventFlags::CGEventFlagShift,
        )
        .unwrap();
        assert_eq!((event.location().x, event.location().y), (620.0, 350.0));
        assert_eq!(event.get_integer_value_field(3), 0);
        assert_eq!(event.get_integer_value_field(7), 3);
        assert_eq!(event.get_integer_value_field(91), 1234);
        assert_eq!(event.get_integer_value_field(92), 1234);
        assert_eq!(event.get_integer_value_field(1), 0);
        assert_eq!(event.get_flags(), CGEventFlags::CGEventFlagShift);
    }
}
