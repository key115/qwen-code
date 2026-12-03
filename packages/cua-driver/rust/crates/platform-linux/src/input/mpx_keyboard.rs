// Portions adapted from trycua/cua 0.35.4, Copyright (c) 2025 Cua AI. MIT license.
//! Focus-free keyboard delivery on X11 via XInput2 MPX: a second master
//! keyboard with its own focus, fed by a uinput slave.
//!
//! X11 has exactly one *core* keyboard focus, which is why XTest (real input,
//! but always to the core focus) cannot type into a background window, and
//! why the toolkits that ignore `send_event` (GTK, LibreOffice VCL, Qt,
//! Chromium) drop the XSendEvent alternative. MPX lifts the single-focus
//! limit: every master keyboard carries its own focus window
//! (`XISetFocus`), and key events from a slave attached to that master are
//! delivered — as real, non-synthetic XI2 *and* core events — to that master's
//! focus, while the user's core keyboard, its focus and the pointer stay
//! untouched. XTEST slaves cannot be re-attached to another master, so the
//! slave is a uinput keyboard hot-added through udev/libinput.
//!
//! Lifecycle mirrors the MPX pointer click: the master pair is created (or
//! reused) for the session, the keyboard slave is attached, the target window
//! is focused for that master only, keys are emitted, delivery is confirmed
//! through the server's raw key events. The pair is retained until session
//! cleanup; a keyboard with unconfirmed input cannot be reused meanwhile.
//!
//! XInput2 の MPX を使い、X11 でフォーカスを奪わずにキーボード入力を届ける。独自のフォーカスを
//! 持つ 2 つ目のマスターキーボードを作り、uinput のスレーブデバイスから入力を流し込む。
//!
//! X11 の*コア*キーボードフォーカスはただ 1 つしかない。そのため XTest（本物の入力だが常にコアの
//! フォーカス先に届く）では背面のウィンドウに入力できず、`send_event` 付きのイベントを無視する
//! ツールキット（GTK、LibreOffice VCL、Qt、Chromium）では XSendEvent による代替も捨てられる。
//! MPX はこの「フォーカスは 1 つ」という制限を外す。各マスターキーボードは独自のフォーカス先
//! ウィンドウ（`XISetFocus`）を持ち、そのマスターに接続したスレーブからのキーイベントは、合成でない
//! 本物の XI2 イベント*かつ*コアイベントとして、そのマスターのフォーカス先に届く。ユーザーのコア
//! キーボード、そのフォーカス、ポインターには一切触れない。XTEST のスレーブは別のマスターに付け替え
//! られないため、スレーブには udev/libinput 経由でホットプラグした uinput キーボードを使う。
//!
//! ライフサイクルは MPX ポインターのクリックと同じ。セッション用にマスターの組を作成（または再利用）し、
//! キーボードのスレーブを接続し、そのマスターに限って対象ウィンドウにフォーカスを当て、キーを送り、
//! サーバーの raw キーイベントで到達を確認する。マスターの組はセッションの後片付けまで保持する。
//! その間、到達が確認できていない入力があるキーボードは再利用できない。

// 【補足】このファイルの役割: 上記の仕組みで「背面ウィンドウへの文字入力・キー操作」を実装する。
// 公開入口は `send_virtual_keyboard_text()`（type_text 用）と `send_virtual_keyboard_key()`（キー/ショートカット用）で、
// `input/mod.rs` で再エクスポートされ、`tools/impl_.rs` の入力ツールから呼ばれる。
// 全体の流れ:
// 1. `ensure_master_keyboard()`: セッションごとのマスター組と uinput キーボードを用意（初回のみ作成＋ウォームアップ）。
// 2. `Keymap::load()`: X サーバーのキーマップ（キーコード→keysym の対応表）を読む。
// 3. `plan_text_with_fallback()` / `plan_chord()`: 文字列/ショートカットを evdev のキー押下・解放列（KeyStep）に変換。
//    キーマップに無い文字（日本語の「界」等）は空きキーコードに一時的に割り当てる（remap）。
// 4. `deliver()`: 仮想マスターのフォーカスを対象ウィンドウに当て、uinput からキーを送り、raw イベントで到達確認する。
// 用語: keycode = 物理キーの番号、keysym = そのキーが表す記号（'a' や Return）、evdev = Linux カーネルの入力イベント層、
// uinput = ユーザー空間から仮想入力デバイスを作るカーネル機能。

use super::*;
use x11rb::protocol::xproto::{ConnectionExt as _, GetKeyboardMappingReply};

const UINPUT_KEYBOARD_SUFFIX: &str = " uinput keyboard";
/// Structured `path` reported for a delivery through the virtual master keyboard.
///
/// 仮想マスターキーボード経由で入力を届けたときに報告する構造化データの `path`。
pub const MPX_UINPUT_PATH: &str = "mpx_uinput";
/// evdev keycodes are X keycodes minus this offset (X reserves 0..=7).
///
/// evdev のキーコードは、X のキーコードからこの
/// オフセットを引いた値。X は 0..=7 を予約している。
const X_KEYCODE_OFFSET: u16 = 8;
/// Highest evdev key code the uinput keyboard advertises (KEY_* range below
/// the BTN_* block at 0x100, so libinput classifies it as a keyboard only).
///
/// uinput キーボードがサポートすると通知する evdev キーコードの上限。libinput が
/// キーボードとしてのみ分類するよう、0x100 から始まる BTN_* の手前の KEY_* 範囲に限る。
const MAX_EVDEV_KEY: u16 = 0xff;
/// Unicode keysyms are the codepoint with this bit set (X11 keysym encoding).
///
/// Unicode の keysym は、コードポイントにこのビットを
/// 立てた値（X11 の keysym エンコーディング）。
const UNICODE_KEYSYM_BASE: u32 = 0x0100_0000;
/// How long the server gets to report every emitted transition before the
/// retained keyboard becomes unavailable until session cleanup.
///
/// 送ったすべてのキー状態の変化をサーバーが報告するまで待つ時間。期限を
/// 過ぎたら、保持中のキーボードをセッションの後片付けまで使用不可にする。
const DELIVERY_CONFIRM_TIMEOUT: Duration = Duration::from_millis(1500);

struct UinputKeyboard {
    device: Arc<Mutex<VirtualDevice>>,
    // A timed-out stream can still enter Xserver after a later subscription.
    // Keep its device alive but unavailable until normal session cleanup.
    // タイムアウトしたイベント列でも、その後に購読を始めてから X サーバーに届くことがある。
    // 通常のセッション終了処理まではデバイスを保持し、再使用できない状態にしておく。
    pending: bool,
}

// 【補足】セッション（cursor_id）ごとの uinput キーボードを保持するプロセス全体の表。
// `OnceLock<Mutex<HashMap>>` は「遅延初期化される、ロック付きのグローバル Map」（Java の static final な
// Collections.synchronizedMap に近い）。セッション終了時に `forget_uinput_keyboard()` で取り除く。
static UINPUT_KEYBOARDS: OnceLock<Mutex<HashMap<String, UinputKeyboard>>> = OnceLock::new();

fn uinput_keyboards() -> &'static Mutex<HashMap<String, UinputKeyboard>> {
    UINPUT_KEYBOARDS.get_or_init(|| Mutex::new(HashMap::new()))
}

// 【補足】`input/mod.rs` のセッション片付け処理から呼ばれる。表から外すと VirtualDevice が Drop され、
// カーネル側の仮想キーボードも削除される。
pub(super) fn forget_uinput_keyboard(cursor_id: &str) {
    uinput_keyboards().lock().unwrap().remove(cursor_id);
}

fn slave_keyboard_name(master_name: &str) -> String {
    format!("{master_name}{UINPUT_KEYBOARD_SUFFIX}")
}

/// The keyboard route needs exactly what the MPX pointer route needs: a real
/// Xorg with udev/libinput hotplug and a writable `/dev/uinput`.
///
/// キーボード経路に必要な条件は MPX ポインター経路とまったく同じ。udev/libinput の
/// ホットプラグに対応した本物の Xorg と、書き込み可能な `/dev/uinput` が必要。
/// 【補足】`tools/impl_.rs` はこれが false のとき、XTest 等の別経路（またはエラー）に切り替える。
pub fn real_keyboard_input_available() -> bool {
    real_pointer_input_available()
}

// 【補足】背面入力（background）を始めてよいかの事前チェック。`tools/impl_.rs` から入力前に呼ばれる。
// - 前回の入力が未確認（pending）なキーボードは、遅れて届く可能性があり混線するので使わせない。
// - ウィンドウマネージャーが Openbox の場合は、仮想マスターのフォーカスでもウィンドウ全体が
//   アクティブ化してしまい「フォーカスを奪わない」前提が崩れるため、背面入力は不可として返す。
pub(crate) fn check_keyboard_background(cursor_id: &str) -> Result<()> {
    if uinput_keyboards()
        .lock()
        .unwrap()
        .get(cursor_id)
        .is_some_and(|keyboard| keyboard.pending)
    {
        bail!(
            "not_settable: the virtual keyboard has unconfirmed input; no input was sent \
             by this request. Observe the target, then end and recreate the CUA session \
             before sending more keyboard input"
        );
    }
    // Xorg emits core FocusIn even for a master with send_core disabled.
    // Openbox treats that event as global activation; Mutter keeps it local.
    // Xorg は send_core を無効にしたマスターでもコアの FocusIn を発行する。
    // Openbox はそれを全体のアクティブ化として扱うが、Mutter はそのマスター内に留める。
    if crate::x11::window_manager_name()
        .is_some_and(|name| name.trim_end_matches('\0').eq_ignore_ascii_case("Openbox"))
    {
        return Err(delivery::BackgroundUnavailable::WindowManagerFocus.into());
    }
    Ok(())
}

/// One evdev key transition for the uinput keyboard.
///
/// uinput キーボードの evdev キー状態が1回変化したことを表す。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct KeyStep {
    pub evdev_code: u16,
    pub press: bool,
}

// 【補足】evdev コードから X のキーコードへ（+8）。raw イベントとの照合に使う。
impl KeyStep {
    fn x_keycode(self) -> u8 {
        (self.evdev_code + X_KEYCODE_OFFSET) as u8
    }
}

/// X keycode → evdev code. X keycodes below 8 have no evdev counterpart.
///
/// X のキーコードを evdev のコードに変換する。
/// 8未満の X キーコードには対応する evdev コードがない。
pub(super) fn evdev_code_for_x_keycode(keycode: u8) -> Option<u16> {
    let keycode = u16::from(keycode);
    (keycode >= X_KEYCODE_OFFSET && keycode - X_KEYCODE_OFFSET <= MAX_EVDEV_KEY)
        .then(|| keycode - X_KEYCODE_OFFSET)
}

/// Keysym for a typed character: Latin-1 keysyms are the codepoint, everything
/// above is the Unicode keysym; `\n` and `\t` become Return and Tab.
///
/// 入力文字の keysym。Latin-1 文字はコードポイントと同じ値で、
/// それより上は Unicode keysym を使う。`\n` は Return、`\t` は Tab に変換する。
pub(super) fn keysym_for_char(ch: char) -> u32 {
    match ch {
        '\n' | '\r' => 0xff0d,
        '\t' => 0xff09,
        c if (c as u32) < 0x100 => c as u32,
        c => UNICODE_KEYSYM_BASE | c as u32,
    }
}

/// Press/release steps for one key at `keycode`, wrapped in Shift when the
/// keysym lives in the shifted column and Shift is not already held.
///
/// `keycode` のキーを1回押して離す手順。keysym が Shift を使う列にあり、
/// Shift がまだ押されていない場合は、前後に Shift の押下と解放を加える。
fn tap_steps(keycode: u8, needs_shift: bool, shift: Option<u16>, steps: &mut Vec<KeyStep>) {
    let Some(code) = evdev_code_for_x_keycode(keycode) else {
        return;
    };
    let shift = if needs_shift { shift } else { None };
    if let Some(shift) = shift {
        steps.push(KeyStep {
            evdev_code: shift,
            press: true,
        });
    }
    steps.push(KeyStep {
        evdev_code: code,
        press: true,
    });
    steps.push(KeyStep {
        evdev_code: code,
        press: false,
    });
    if let Some(shift) = shift {
        steps.push(KeyStep {
            evdev_code: shift,
            press: false,
        });
    }
}

/// Plan the evdev transitions that type `text` under `mapping`, resolving
/// characters missing from the keymap through `remap` (a spare-keycode
/// allocator) INLINE, one character at a time, so a mixed-script string
/// (an in-map prefix, a character needing remap, more in-map text) keeps its
/// original order in `steps` — remapping a character never defers it behind
/// the characters that came after it in `text`.
///
/// `mapping` を使って `text` を入力する evdev の状態変化を組み立てる。キーマップに
/// ない文字は、その場所で一文字ずつ `remap`（空きキーコードの割り当て処理）を
/// 使って解決する。これにより、キーマップにある文字、再割り当てが要る文字、
/// 再びキーマップにある文字という混在した文字列でも、`steps` が元の順序を保つ。
/// 再割り当てする文字を `text` で後ろに続いていた文字より後に回すことはない。
pub(super) fn plan_text_with_fallback<G>(
    mapping: &GetKeyboardMappingReply,
    shift_x_keycode: Option<u8>,
    text: &str,
    remap: impl FnMut(char, &mut GetKeyboardMappingReply) -> Result<(u8, Option<G>)>,
) -> Result<(Vec<KeyStep>, Vec<G>)> {
    let shift = shift_x_keycode.and_then(evdev_code_for_x_keycode);
    let mut steps = Vec::with_capacity(text.len() * 2);
    let guards = type_text_with_preflight(
        text,
        mapping,
        remap,
        |keycode, needs_shift| {
            tap_steps(keycode, needs_shift, shift, &mut steps);
            Ok(())
        },
        || Ok(()),
    )?;
    Ok((steps, guards))
}

/// Plan a chord: modifiers pressed in order, the key tapped (with Shift when
/// its keysym is shifted and Shift was not requested), modifiers released in
/// reverse order — the same ordering physical input produces.
///
/// キーの組み合わせを組み立てる。修飾キーを指定順に押し、対象のキーを
/// 押して離し、修飾キーは逆順に離す。keysym に Shift が必要で Shift が
/// 指定されていなければ追加する。実際のキーボード入力と同じ順序になる。
pub(super) fn plan_chord(
    modifier_x_keycodes: &[u8],
    key_x_keycode: u8,
    key_needs_shift: bool,
    shift_x_keycode: Option<u8>,
) -> Vec<KeyStep> {
    let modifiers: Vec<u16> = modifier_x_keycodes
        .iter()
        .filter_map(|&keycode| evdev_code_for_x_keycode(keycode))
        .collect();
    let shift = shift_x_keycode.and_then(evdev_code_for_x_keycode);
    let shift_requested = shift.is_some_and(|shift| modifiers.contains(&shift));
    let mut steps = Vec::with_capacity(modifiers.len() * 2 + 4);
    for &code in &modifiers {
        steps.push(KeyStep {
            evdev_code: code,
            press: true,
        });
    }
    tap_steps(
        key_x_keycode,
        key_needs_shift && !shift_requested,
        shift,
        &mut steps,
    );
    for &code in modifiers.iter().rev() {
        steps.push(KeyStep {
            evdev_code: code,
            press: false,
        });
    }
    steps
}

/// What the virtual-keyboard route could observe about its own delivery.
/// Nothing here reads the application's state back (that stays the caller's
/// screenshot/AT-SPI job); it only says the events went where they were aimed.
///
/// 仮想キーボード経由の送信について、この経路自身で観測できた内容。分かるのは
/// イベントが狙った宛先に届いたかどうかまでで、アプリ内部の状態は読み返さない。
/// その確認は呼び出し元がスクリーンショットや AT-SPI を使って行う。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeyboardDeliveryReport {
    /// The target window still owned the virtual master keyboard's focus
    /// after the last key event.
    ///
    /// 最後のキーイベントの後でも、対象ウィンドウが
    /// 仮想マスターキーボードのフォーカスを持っていたか。
    pub virtual_focus_held: bool,
    /// `XGetInputFocus` (the user's core focus) was identical before and after.
    ///
    /// 送信前後で `XGetInputFocus`（ユーザーの
    /// コアキーボードのフォーカス）の値が同じだったか。
    pub core_focus_unchanged: bool,
    /// The server reported the last emitted key transition as a raw event.
    ///
    /// 最後に送信したキーの状態変化をサーバーが生のイベントとして報告したか。
    pub delivery_confirmed: bool,
    /// Key transitions emitted through the uinput slave.
    ///
    /// uinput のスレーブデバイスを通じて送ったキーの状態変化。
    pub key_events: usize,
    /// Characters that have no keycode in the current keymap and could not be
    /// hosted on a spare keycode either.
    ///
    /// 現在のキーマップに対応するキーコードがなく、
    /// 空きキーコードにも割り当てられなかった文字。
    pub skipped_characters: Vec<char>,
    /// What the background focus guard observed and restored around the
    /// delivery (attached by the tool layer; `None` when it did not run).
    ///
    /// 送信の前後でバックグラウンドのフォーカスガードが観測し、
    /// 復元した内容。ツール層が付与し、ガードが実行されなければ `None`。
    pub focus_guard: Option<super::focus_guard::FocusGuardReport>,
    /// Stuck input the virtual master still held from an earlier aborted
    /// action and that was released before this delivery (`button1`,
    /// `modifiers(...)`); see `release_stuck_virtual_input`.
    ///
    /// 中断された前の操作の後も仮想マスター上で押されたままとなっており、今回の送信前に
    /// 解放した入力（`button1`、`modifiers(...)`）。`release_stuck_virtual_input` を参照。
    pub released_stuck: Vec<String>,
    /// Route name: [`MPX_UINPUT_PATH`], or [`super::XTEST_CORE_GRAB_PATH`]
    /// when the target's own popup held the keyboard grab and the keys went
    /// through the core keyboard instead.
    ///
    /// 経路名。通常は [`MPX_UINPUT_PATH`]。対象アプリ自身のポップアップがキーボードを
    /// グラブ（独占）していて、代わりにコアキーボード経由で送った場合は [`super::XTEST_CORE_GRAB_PATH`]。
    pub path: &'static str,
    /// The popup whose grab chose the core-keyboard route.
    ///
    /// コアキーボード経路を選ぶ原因となったグラブを持つポップアップ。
    pub grab_popup: Option<super::PopupWindow>,
}

impl KeyboardDeliveryReport {
    // 【補足】ツール結果として AI に返す構造化 JSON を作る。フォーカスガードの情報があれば同じ階層に
    // マージし、証拠（evidence）項目も付ける。空の項目（解放した入力なし等）は出力しない。
    pub fn to_json(&self) -> serde_json::Value {
        let mut json = serde_json::json!({
            "path": self.path,
            "virtual_focus_held": self.virtual_focus_held,
            "core_focus_unchanged": self.core_focus_unchanged,
            "delivery_confirmed": self.delivery_confirmed,
            "key_events": self.key_events,
            "skipped_characters": self.skipped_characters.iter().collect::<String>(),
        });
        if let Some(guard) = &self.focus_guard {
            for (key, value) in guard.to_json().as_object().into_iter().flatten() {
                json[key] = value.clone();
            }
            if let Some(item) = guard.evidence_item() {
                json["evidence"] = serde_json::json!([item]);
            }
        }
        if !self.released_stuck.is_empty() {
            json["released_stuck_input"] = serde_json::json!(self.released_stuck);
        }
        if let Some(popup) = &self.grab_popup {
            json["grab_popup"] = popup.to_json();
        }
        json
    }

    /// How the keys travelled, for the tool text: the virtual master
    /// keyboard, or the core keyboard under the target's own popup grab.
    ///
    /// ツールのテキストで使う、キーの届け方の説明文。仮想マスターキーボード経由か、
    /// 対象アプリ自身のポップアップがグラブしているコアキーボード経由か。
    /// 【補足】コア経由でフォーカスが変わっていた場合は「スクリーンショットで確認せよ」と AI に促す文言になる。
    pub fn route_phrase(&self) -> String {
        match &self.grab_popup {
            Some(popup) => format!(
                "on the core keyboard, which the target's own {} holds grabbed (path={}; \
                 core focus and active window verified {})",
                popup.describe(),
                self.path,
                if self.core_focus_unchanged {
                    "unchanged"
                } else {
                    "CHANGED — check with a screenshot"
                }
            ),
            None => format!(
                "through a virtual master keyboard (path={}, focus untouched)",
                self.path
            ),
        }
    }

    /// Sentences for the tool text: any focus change the guard saw, and any
    /// stuck input released before delivery (empty when nothing to say).
    ///
    /// ガードが観測したフォーカスの変化と、送信前に解放した
    /// 押下状態をツールのテキストで説明する。伝える内容がなければ空。
    pub fn delivery_notes(&self) -> String {
        let mut notes = self
            .focus_guard
            .as_ref()
            .map(|guard| guard.summary())
            .unwrap_or_default();
        if !self.released_stuck.is_empty() {
            notes.push_str(&format!(
                " Released stuck virtual input left by an earlier action before delivering: {}.",
                self.released_stuck.join(", ")
            ));
        }
        notes
    }
}

// 【補足】/dev/uinput に仮想キーボードを作る。`guarded_uinput_creation`（input/mod.rs）が名前の検証や
// 作成時の排他などを担う。KEY_* だけを登録し BTN_* を含めないことで、libinput にマウスではなく
// キーボードとして認識させる（MAX_EVDEV_KEY の説明参照）。
fn create_uinput_keyboard(name: &str) -> Result<VirtualDevice> {
    guarded_uinput_creation(name, |name| {
        let mut keys = AttributeSet::<Key>::new();
        // Every KEY_* code the X keycode range can address, so any keycode the
        // server's keymap resolves to can be emitted, including the modifiers.
        // X のキーコード範囲で表せる KEY_* をすべて登録し、修飾キーを含め、サーバーの
        // キーマップが解決するどのキーコードでも送れるようにする。
        for code in 1..=MAX_EVDEV_KEY {
            keys.insert(Key::new(code));
        }
        Ok(evdev::uinput::VirtualDeviceBuilder::new()?
            .name(name)
            .with_keys(&keys)?
            .build()?)
    })
}

/// Make sure the session's master pair carries an attached uinput keyboard
/// slave; creates the pair (pointer + keyboard master, uinput pointer) through
/// `ensure_master_pointer` first when needed.
///
/// セッションのマスターの組に、uinput キーボードのスレーブが接続されていることを保証する。
/// 必要なら先に `ensure_master_pointer` でマスターの組（ポインターとキーボードのマスター、
/// uinput ポインター）を作る。
/// 【補足】初回作成の手順:
/// 1. マスターキーボードのデバイス名（"<base> keyboard"）から base を取り出し、スレーブ名を決める。
/// 2. uinput キーボードを作り、X サーバーにスレーブとして現れるまで最大 5 秒待つ。
/// 3. スレーブをマスターキーボードに接続し、ID を mpx_pointers の表に記録する。
/// 4. pending=true で登録してからウォームアップし、成功したら pending=false にする
///    （途中で失敗すると pending のまま残り、`check_keyboard_background` で再利用が拒否される）。
/// `(|| -> Result<_> { ... })()` はクロージャを即時実行する書き方で、途中で `?` により抜けても
/// 後続の `XCloseDisplay` を必ず実行するため（Java の try/finally の代わり）。
fn ensure_master_keyboard(
    cursor_id: &str,
) -> Result<(MasterPointerIds, Arc<Mutex<VirtualDevice>>)> {
    check_keyboard_background(cursor_id)?;
    let device = {
        let keyboards = uinput_keyboards().lock().unwrap();
        keyboards
            .get(cursor_id)
            .map(|keyboard| keyboard.device.clone())
    };
    let ids = ensure_master_pointer(cursor_id)?;
    if let (Some(_), Some(device)) = (ids.slave_keyboard_id, device) {
        return Ok((ids, device));
    }

    let display = open_display()?;
    let result = (|| -> Result<(MasterPointerIds, Arc<Mutex<VirtualDevice>>)> {
        // The master keyboard's device name is "<base> keyboard"; recover the
        // base to derive the slave's name so the reaper can pair them by eye.
        // マスターキーボードのデバイス名は "<base> keyboard"。base を取り出してスレーブ名を作り、
        // 回収処理（や人間）が名前を見て対応関係を判断できるようにする。
        let base = xi2_query_devices(display)?
            .into_iter()
            .find(|(id, _, _)| *id == ids.keyboard_id)
            .and_then(|(_, _, name)| name.strip_suffix(" keyboard").map(str::to_owned))
            .ok_or_else(|| anyhow!("master keyboard {} vanished", ids.keyboard_id))?;
        let device_name = slave_keyboard_name(&base);
        let device = create_uinput_keyboard(&device_name)?;
        let slave_keyboard_id = wait_for_slave_id(
            display,
            &device_name,
            x11::xinput2::XISlaveKeyboard,
            Duration::from_secs(5),
        )?;
        attach_slave_to_master(display, slave_keyboard_id, ids.keyboard_id)?;
        let ids = MasterPointerIds {
            slave_keyboard_id: Some(slave_keyboard_id),
            ..ids
        };
        mpx_pointers()
            .lock()
            .unwrap()
            .insert(cursor_id.to_owned(), ids);
        let device = Arc::new(Mutex::new(device));
        uinput_keyboards().lock().unwrap().insert(
            cursor_id.to_owned(),
            UinputKeyboard {
                device: device.clone(),
                pending: true,
            },
        );
        warm_up_keyboard(display, &mut device.lock().unwrap(), slave_keyboard_id)?;
        uinput_keyboards()
            .lock()
            .unwrap()
            .get_mut(cursor_id)
            .unwrap()
            .pending = false;
        Ok((ids, device))
    })();
    unsafe { x11::xlib::XCloseDisplay(display) };
    result
}

/// evdev `KEY_UNKNOWN`: X keycode 248, normally `NoSymbol`. Warm up before
/// the planner can borrow this keycode for a temporary mapping.
///
/// evdev の `KEY_UNKNOWN`。X のキーコードでは 248 で、通常は `NoSymbol`（記号なし）。
/// 入力計画処理がこのキーコードを一時的な割り当てに借りる前に、これを使ってウォームアップする。
/// 【補足】記号のないキーを押すので、ウォームアップでアプリに文字が入力されることはない。
const WARM_UP_EVDEV_CODE: u16 = 240;

// x11 exposes XkbClientMapRec as opaque. These complete C layouts are from
// X11/extensions/XKBstr.h; KeySyms uses width * (group_info & 0x0f) entries.
// x11 クレートは XkbClientMapRec を中身の見えない型として公開している。以下は
// X11/extensions/XKBstr.h にある C の構造体レイアウトをそのまま写したもの。KeySyms は
// width * (group_info & 0x0f) 個の要素を使う。
// 【補足】`#[repr(C)]` は C と同じメモリ配置にする指定。C ライブラリが返したポインターを
// この型として読むために必要（フィールドの順序・型を 1 つでも誤るとメモリを誤読する）。
#[repr(C)]
struct XkbSymMap {
    kt_index: [u8; 4],
    group_info: u8,
    width: u8,
    offset: u16,
}

#[repr(C)]
struct XkbClientMap {
    size_types: u8,
    num_types: u8,
    types: x11::xlib::XkbKeyTypePtr,
    size_syms: u16,
    num_syms: u16,
    syms: *mut x11::xlib::KeySym,
    key_sym_map: *mut XkbSymMap,
    modmap: *mut u8,
}

// `keyboard` must be a live XkbGetMap result (including its owned arrays).
// `keyboard` は、所有する配列を含めて有効な XkbGetMap の結果でなければならない。
unsafe fn warm_up_key_has_no_symbols(
    keyboard: x11::xlib::XkbDescPtr,
    slave_keyboard_id: i32,
) -> bool {
    // XkbExplicitXIDevice allows only the low 8 bits; 0x100 selects core.
    // XkbExplicitXIDevice は下位 8 ビットしか使えない。0x100 はコアキーボードを指してしまう。
    // 【補足】この関数は、ウォームアップに使うキーコード 248 がスレーブのキーマップ上で本当に
    // 記号なしかを、C のポインターを境界チェックしながら読んで確認する。どこかが想定外なら安全側で false。
    if !(1..=255).contains(&slave_keyboard_id) {
        return false;
    }
    let Some(keyboard) = (unsafe { keyboard.as_ref() }) else {
        return false;
    };
    let keycode = (WARM_UP_EVDEV_CODE + X_KEYCODE_OFFSET) as u8;
    if keyboard.device_spec != slave_keyboard_id as u16
        || keyboard.min_key_code < 8
        || keyboard.min_key_code > keycode
        || keyboard.max_key_code < keycode
    {
        return false;
    }
    let Some(map) = (unsafe { keyboard.map.cast::<XkbClientMap>().as_ref() }) else {
        return false;
    };
    if map.key_sym_map.is_null() || map.syms.is_null() || map.num_syms > map.size_syms {
        return false;
    }
    let entry = unsafe { &*map.key_sym_map.add(usize::from(keycode)) };
    let groups = usize::from(entry.group_info & 0x0f);
    if groups > 4 || (groups > 0 && entry.width == 0) {
        return false;
    }
    let count = groups * usize::from(entry.width);
    let offset = usize::from(entry.offset);
    if offset + count > usize::from(map.num_syms) {
        return false;
    }
    (0..count).all(|index| unsafe { *map.syms.add(offset + index) == 0 })
}

// 【補足】スレーブのキーマップを XkbGetMap で取得し、`warm_up_key_has_no_symbols` で検証する。
// 記号なしと確認できなければ、ウォームアップで意図しない文字が入力されるおそれがあるため入力を中止する。
fn validate_warm_up_key(display: *mut x11::xlib::Display, slave_keyboard_id: i32) -> Result<()> {
    let safe = if (1..=255).contains(&slave_keyboard_id) {
        // A disappearing slave can produce BadDevice. GetMap waits for its
        // reply, so restore the process handler after this synchronous call.
        // スレーブデバイスが消えると BadDevice が起きることがある。GetMap は
        // 応答を待つので、この同期呼び出しの後でプロセスのハンドラーを復元する。
        let old_handler = unsafe { x11::xlib::XSetErrorHandler(Some(ignore_x_error)) };
        let keyboard = unsafe {
            // XKB.h: XkbKeySymsMask = 1 << 1.
            // XKB.h の定義で XkbKeySymsMask = 1 << 1（keysym の情報だけを取得する）。
            x11::xlib::XkbGetMap(display, 1 << 1, slave_keyboard_id as u32)
        };
        unsafe { x11::xlib::XSetErrorHandler(old_handler) };
        let safe = unsafe { warm_up_key_has_no_symbols(keyboard, slave_keyboard_id) };
        if !keyboard.is_null() {
            // XKB.h: XkbAllComponentsMask = 0x7f; also free the descriptor.
            // XKB.h の定義で XkbAllComponentsMask = 0x7f。記述子自体も解放する。
            unsafe { x11::xlib::XkbFreeKeyboard(keyboard, 0x7f, x11::xlib::True) };
        }
        safe
    } else {
        false
    };
    if !safe {
        bail!(
            "not_settable: virtual keyboard warm-up could not verify X248 is symbol-less on its \
             slave; no input was sent. Observe the target, then end and recreate the CUA session \
             before sending more keyboard input"
        );
    }
    Ok(())
}

/// The first key events of a freshly hot-plugged keyboard were observed to
/// vanish (the master switches to the slave's keymap on its first event and
/// clients only learn about the new master from the hierarchy event queued
/// ahead of the keys). Tap a symbol-less key through the whole pipeline and
/// wait until the server reports it back, so the real text starts on a warm
/// device. Unconfirmed warm-up leaves the retained device unavailable.
///
/// 接続した直後のキーボードでは、最初のキーイベントが消えることが観測された（マスターは最初の
/// イベントでスレーブのキーマップに切り替わり、クライアントは新しいマスターの存在をキーより前に
/// 積まれた階層イベントで初めて知るため）。そこで記号のないキーを経路全体に通して押し、サーバーが
/// それを報告するまで待つ。これで本来の文字列は準備の整ったデバイスから送り始められる。
/// ウォームアップを確認できなければ、保持中のデバイスは使用不可のままになる。
fn warm_up_keyboard(
    display: *mut x11::xlib::Display,
    device: &mut VirtualDevice,
    slave_keyboard_id: i32,
) -> Result<()> {
    validate_warm_up_key(display, slave_keyboard_id)?;
    let xi_opcode = xinput_opcode(display)
        .ok_or_else(|| anyhow!("virtual keyboard warm-up requires XInput2"))?;
    select_raw_key_events(display, slave_keyboard_id)?;
    let steps = [
        KeyStep {
            evdev_code: WARM_UP_EVDEV_CODE,
            press: true,
        },
        KeyStep {
            evdev_code: WARM_UP_EVDEV_CODE,
            press: false,
        },
    ];
    for step in steps {
        if let Err(error) = device.emit(&[InputEvent::new(
            EventType::KEY,
            step.evdev_code,
            if step.press { 1 } else { 0 },
        )]) {
            let _ = device.emit(&[InputEvent::new(EventType::KEY, WARM_UP_EVDEV_CODE, 0)]);
            return Err(keymap_barrier::unconfirmed(format!(
                "virtual keyboard warm-up failed: {error}; no requested input was sent. \
                 Observe the target, then end and recreate the CUA session before sending more keyboard input"
            )));
        }
        sleep(Duration::from_millis(KEY_DELAY_MS));
    }
    let seen = wait_for_raw_keys(
        display,
        xi_opcode,
        slave_keyboard_id,
        &steps,
        Duration::from_millis(1500),
    );
    if !seen {
        return Err(keymap_barrier::unconfirmed(
            "virtual keyboard warm-up was not confirmed; no requested input was sent. \
             Observe the target, then end and recreate the CUA session before sending more keyboard input",
        ));
    }
    // Give clients a beat to process the hierarchy/keymap change.
    // クライアントがデバイスの階層やキーマップの変化を処理する時間を少し取る。
    sleep(Duration::from_millis(120));
    Ok(())
}

/// Shift keycode from the server's modifier map (modifier index 0).
///
/// サーバーの修飾キーマップから得た Shift のキーコード（修飾キーのインデックスは 0）。
fn shift_keycode(conn: &RustConnection) -> Option<u8> {
    let modmap = conn.get_modifier_mapping().ok()?.reply().ok()?;
    let per = modmap.keycodes_per_modifier() as usize;
    modmap
        .keycodes
        .get(..per)
        .and_then(|shift| shift.iter().copied().find(|&keycode| keycode != 0))
}

// 【補足】指定マスターキーボード（device_id）のフォーカス先ウィンドウを返す（XI2 の機能）。
fn xi_get_focus(display: *mut x11::xlib::Display, device_id: i32) -> Option<x11::xlib::Window> {
    let mut focus: x11::xlib::Window = 0;
    let rc = unsafe { x11::xinput2::XIGetFocus(display, device_id, &mut focus) };
    (rc == 0).then_some(focus)
}

// 【補足】ユーザーのコアキーボードのフォーカス先。入力前後で比較し、ユーザーの作業を乱していないかを確認する。
fn core_focus(display: *mut x11::xlib::Display) -> x11::xlib::Window {
    let mut focus: x11::xlib::Window = 0;
    let mut revert_to = 0;
    unsafe { x11::xlib::XGetInputFocus(display, &mut focus, &mut revert_to) };
    focus
}

/// Select raw key events on the root window for `device_id` so the server's
/// processing of our own key transitions can be observed on `display`.
///
/// ルートウィンドウで `device_id` の raw キーイベントを購読し、自分が送ったキーの状態変化を
/// サーバーが処理したことを `display` 上で観測できるようにする。
fn select_raw_key_events(display: *mut x11::xlib::Display, device_id: i32) -> Result<()> {
    let root = unsafe { x11::xlib::XDefaultRootWindow(display) };
    let mut mask_bits = vec![0u8; xi_mask_len()];
    x11::xinput2::XISetMask(&mut mask_bits, x11::xinput2::XI_RawKeyPress);
    x11::xinput2::XISetMask(&mut mask_bits, x11::xinput2::XI_RawKeyRelease);
    let mut evmask = x11::xinput2::XIEventMask {
        deviceid: device_id,
        mask_len: mask_bits.len() as std::os::raw::c_int,
        mask: mask_bits.as_mut_ptr(),
    };
    let rc = unsafe { x11::xinput2::XISelectEvents(display, root, &mut evmask, 1) };
    unsafe { x11::xlib::XSync(display, 0) };
    if rc != 0 {
        bail!("XISelectEvents(raw keys) failed with status {rc}");
    }
    Ok(())
}

/// Confirm every transition in this batch, in order. An earlier repeated key
/// release cannot establish that the final uinput event reached the server.
///
/// このバッチに含まれるすべてのキーの状態変化を順に確認する。先行する同じキーの
/// 解放イベントが届いても、最後の uinput イベントまでサーバーに届いた証拠にはならない。
/// 【補足】処理の流れ: X のイベントキューを 2ms 間隔で見て、自分のスレーブ（source_id）由来の raw キーイベントだけを
/// 拾い、期待する KeyStep と順に照合する。順序やキーが食い違えば即 false、全部一致すれば true、期限切れも false。
/// `unsafe` ブロックは C の Xlib 関数呼び出しや生ポインターの参照で、Rust コンパイラが安全性を保証できない箇所。
fn wait_for_raw_keys(
    display: *mut x11::xlib::Display,
    xi_opcode: std::os::raw::c_int,
    source_id: i32,
    steps: &[KeyStep],
    timeout: Duration,
) -> bool {
    let mut remaining = steps.iter();
    let Some(mut next) = remaining.next() else {
        return true;
    };
    let deadline = std::time::Instant::now() + timeout;
    while std::time::Instant::now() < deadline {
        if unsafe { x11::xlib::XPending(display) } == 0 {
            sleep(Duration::from_millis(2));
            continue;
        }
        let mut ev: x11::xlib::XEvent = unsafe { std::mem::zeroed() };
        unsafe { x11::xlib::XNextEvent(display, &mut ev) };
        if unsafe { ev.type_ } != x11::xlib::GenericEvent {
            continue;
        }
        let mut cookie = unsafe { ev.generic_event_cookie };
        if cookie.extension != xi_opcode
            || !matches!(
                cookie.evtype,
                x11::xinput2::XI_RawKeyPress | x11::xinput2::XI_RawKeyRelease
            )
        {
            continue;
        }
        if unsafe { x11::xlib::XGetEventData(display, &mut cookie) } == 0 {
            continue;
        }
        let raw = cookie.data as *const x11::xinput2::XIRawEvent;
        let transition = (!raw.is_null()).then(|| {
            let raw = unsafe { &*raw };
            (
                if raw.sourceid == 0 {
                    raw.deviceid
                } else {
                    raw.sourceid
                },
                raw.detail,
                cookie.evtype == x11::xinput2::XI_RawKeyPress,
            )
        });
        unsafe { x11::xlib::XFreeEventData(display, &mut cookie) };
        if let Some((source, keycode, press)) = transition {
            if source != source_id {
                continue;
            }
            if keycode != i32::from(next.x_keycode()) || press != next.press {
                return false;
            }
            match remaining.next() {
                Some(step) => next = step,
                None => return true,
            }
        }
    }
    false
}

/// Everything the planners need from the server's keymap, resolved once per
/// call on a short-lived x11rb connection (the same helpers the XSendEvent and
/// XTest routes use, so keycode choice is identical across routes).
///
/// 入力計画に必要なサーバーのキーマップ情報一式。呼び出しごとに一時的な x11rb 接続で 1 回だけ
/// 解決する（XSendEvent 経路や XTest 経路と同じ補助関数を使うので、どの経路でも選ぶキーコードは同じ）。
/// 【補足】`conn` は remap（キーマップの一時書き換え）にも使うため、送信完了までこの接続を保持する。
struct Keymap {
    conn: RustConnection,
    mapping: GetKeyboardMappingReply,
    shift: Option<u8>,
}

impl Keymap {
    fn load() -> Result<Self> {
        let (conn, _) = connect_x11_for_input()?;
        let mapping = conn.get_keyboard_mapping(8, 248)?.reply()?;
        let shift = shift_keycode(&conn);
        Ok(Self {
            conn,
            mapping,
            shift,
        })
    }
}

/// Deliver `steps` to `target_window` through the session's virtual master
/// keyboard. Remaps stay live through server delivery and the client queue.
///
/// セッションの仮想マスターキーボードを通じて `steps` を `target_window` に届ける。
/// 一時的なキー割り当て（remap）は、サーバーへの到達とクライアントのキュー処理が終わるまで有効なまま保つ。
/// 【補足】処理の流れ:
/// 1. XI2 のバージョン確認、コアフォーカスを記録、前回の中断で押しっぱなしの入力を解放。
/// 2. 仮想マスターのフォーカスを対象ウィンドウに設定（最大 2 回試行）。取れなければ何も送らずエラー。
/// 3. pending=true にしてから KeyStep を 1 つずつ uinput に送る（KEY_DELAY_MS 間隔）。
/// 4. raw イベントで全キーの到達を確認し、仮想フォーカス維持・コアフォーカス不変を検証する。
/// 5. barrier（キーマップ変更の同期点）があれば、未確認のままキーマップを戻すと別の文字に化けるので厳密に扱う。
/// 6. 確認できた場合だけ pending=false に戻す。remap_guards の drop で一時割り当てを元に戻す。
fn deliver(
    cursor_id: &str,
    target_window: u64,
    steps: &[KeyStep],
    remap_guards: Vec<RemappedKeycode<'_>>,
    keymap_conn: &RustConnection,
    barrier: Option<KeymapBarrier<'_>>,
    keyboard: (MasterPointerIds, Arc<Mutex<VirtualDevice>>),
) -> Result<KeyboardDeliveryReport> {
    let (ids, device) = keyboard;
    let display = open_display()?;
    let result = (|| -> Result<KeyboardDeliveryReport> {
        supports_parallel_pointer_injection(display)?;
        let mut major = 2;
        let mut minor = 3;
        let rc = unsafe { x11::xinput2::XIQueryVersion(display, &mut major, &mut minor) };
        if rc != 0 {
            bail!("XIQueryVersion failed with status {rc}");
        }
        let xi_opcode = xinput_opcode(display)
            .ok_or_else(|| anyhow!("virtual keyboard delivery requires XInput2"))?;
        let slave_keyboard_id = ids
            .slave_keyboard_id
            .ok_or_else(|| anyhow!("uinput keyboard for '{cursor_id}' is not attached"))?;

        let window = target_window as x11::xlib::Window;
        let core_before = core_focus(display);
        let released_stuck = release_stuck_virtual_input(cursor_id, display, ids, &device);
        select_raw_key_events(display, slave_keyboard_id)?;
        // A BadWindow/BadMatch from XISetFocus (target unmapped meanwhile) must
        // surface as an error, not take the daemon down through Xlib's default
        // handler.
        // XISetFocus の前に対象ウィンドウが非表示になると、BadWindow や BadMatch が返る。この
        // 場合は Xlib の既定ハンドラーでデーモンを終了させず、エラーとして呼び出し元に伝える。
        let previous_handler = unsafe { x11::xlib::XSetErrorHandler(Some(ignore_x_error)) };
        // XISetFocus reports async BadWindow/BadMatch (window not viewable)
        // through the error handler, so a stale GetFocus is the real signal.
        // Retry once — a freshly mapped/raised toplevel can miss the first set.
        // XISetFocus は BadWindow/BadMatch（ウィンドウが表示可能でない）をエラーハンドラー経由で
        // 非同期に報告するため、GetFocus の結果が変わっていないことが本当の失敗の合図になる。
        // 1 回だけ再試行する。表示・前面化した直後のトップレベルウィンドウは最初の設定を取りこぼすことがある。
        let mut focus_taken = false;
        for attempt in 0..2 {
            let rc = unsafe {
                x11::xinput2::XISetFocus(display, ids.keyboard_id, window, x11::xlib::CurrentTime)
            };
            unsafe { x11::xlib::XSync(display, 0) };
            if rc == 0 && xi_get_focus(display, ids.keyboard_id) == Some(window) {
                focus_taken = true;
                break;
            }
            if attempt == 0 {
                sleep(Duration::from_millis(30));
            }
        }
        unsafe { x11::xlib::XSetErrorHandler(previous_handler) };
        if !focus_taken {
            bail!(
                "not_settable: virtual master keyboard could not take focus on window 0x{target_window:x} \
                 (not viewable, or another client owns the master focus); no requested keyboard input was sent"
            );
        }

        uinput_keyboards()
            .lock()
            .unwrap()
            .get_mut(cursor_id)
            .unwrap()
            .pending = true;

        let mut held: Vec<u16> = Vec::new();
        for step in steps {
            let emitted = {
                let mut device = device.lock().unwrap();
                device.emit(&[InputEvent::new(
                    EventType::KEY,
                    step.evdev_code,
                    if step.press { 1 } else { 0 },
                )])
            };
            if let Err(error) = emitted {
                // Never abort with keys down: a held modifier would chord
                // every later key of this session.
                // キーを押したまま中断してはいけない。修飾キーが残ると、
                // そのセッションで以後入力するすべてのキーに作用する。
                let mut device = device.lock().unwrap();
                if step.press {
                    let _ = device.emit(&[InputEvent::new(EventType::KEY, step.evdev_code, 0)]);
                }
                for code in held.iter().rev() {
                    let _ = device.emit(&[InputEvent::new(EventType::KEY, *code, 0)]);
                }
                return Err(keymap_barrier::unconfirmed(error.to_string()));
            }
            if step.press {
                held.push(step.evdev_code);
            } else {
                held.retain(|code| *code != step.evdev_code);
            }
            sleep(Duration::from_millis(KEY_DELAY_MS));
        }
        let delivery_confirmed = wait_for_raw_keys(
            display,
            xi_opcode,
            slave_keyboard_id,
            steps,
            DELIVERY_CONFIRM_TIMEOUT,
        );
        keymap_conn
            .get_input_focus()
            .map_err(|error| keymap_barrier::unconfirmed(error.to_string()))?
            .reply()
            .map_err(|error| keymap_barrier::unconfirmed(error.to_string()))?;
        let virtual_focus_held = xi_get_focus(display, ids.keyboard_id) == Some(window);
        let core_focus_unchanged = core_focus(display) == core_before;
        if let Some(barrier) = &barrier {
            if !delivery_confirmed || !virtual_focus_held {
                return Err(keymap_barrier::unconfirmed(
                    "virtual key delivery or focus was not confirmed",
                ));
            }
            barrier.wait()?;
        }
        if !delivery_confirmed {
            tracing::warn!(
                cursor_id,
                "virtual keyboard: server did not confirm the complete key batch within {:?}",
                DELIVERY_CONFIRM_TIMEOUT
            );
        }
        Ok(KeyboardDeliveryReport {
            virtual_focus_held,
            core_focus_unchanged,
            delivery_confirmed,
            key_events: steps.len(),
            skipped_characters: Vec::new(),
            focus_guard: None,
            released_stuck,
            path: MPX_UINPUT_PATH,
            grab_popup: None,
        })
    })();
    drop(remap_guards);
    // The master pair is retained for reuse. Per-call teardown would hot-plug
    // a uinput keyboard and churn the XInput hierarchy on every keystroke
    // batch — enough to crash LibreOffice VCL. The pair is cleaned up on
    // end_session / idle / startup reap instead.
    // マスターの組を保持し、再利用する。呼び出すたびに片付けると、キー入力を
    // まとめて送るたびに uinput キーボードを接続し直して XInput のデバイス階層を
    // 入れ替えることになり、LibreOffice VCL がクラッシュするほどの負荷に
    // なる。代わりに end_session、アイドル時、起動時の回収処理で片付ける。
    unsafe { x11::xlib::XCloseDisplay(display) };
    if result
        .as_ref()
        .is_ok_and(|report| report.delivery_confirmed && report.virtual_focus_held)
    {
        uinput_keyboards()
            .lock()
            .unwrap()
            .get_mut(cursor_id)
            .unwrap()
            .pending = false;
    }
    result
}

/// Type `text` into `target_window` without touching the core focus or the
/// user's pointer. See the module docs for the mechanism.
///
/// コアフォーカスやユーザーのポインターに触れずに、`target_window` へ `text` を入力する。
/// 仕組みはモジュールの説明を参照。
/// 【補足】`tools/impl_.rs` の type_text 処理（背面モード）から呼ばれる。KEYMAP_LOCK でキーマップ操作を
/// プロセス内で直列化し、`mpx_op_guard` で同じセッションの他の MPX 操作（クリック等）と重ならないようにする。
/// `_keymap` のように `_` で始まる変数は「使わないが、スコープ終了までロックを保持する」ための RAII ガード。
pub fn send_virtual_keyboard_text(
    cursor_id: &str,
    target_window: u64,
    text: &str,
) -> Result<KeyboardDeliveryReport> {
    let _keymap = KEYMAP_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _op = mpx_op_guard(cursor_id);
    let keyboard = ensure_master_keyboard(cursor_id)?;
    let keymap = Keymap::load()?;
    let barrier = KeymapBarrier::prepare(
        &keymap.conn,
        Some(target_window as u32),
        &keymap.mapping,
        text.chars().map(keysym_for_char),
    )?;
    // Characters absent from the keymap (a sparse layout, or a non-Latin
    // glyph) are hosted on spare keycodes, with a guard that
    // restores the map after delivery. plan_text_with_fallback resolves each
    // character in ORIGINAL text order — remapping a character never defers
    // it behind the characters that came after it, or a mixed-script string
    // (e.g. an ASCII prefix, a character needing remap, then more ASCII)
    // would come out with all the in-map characters first, reordering the
    // typed text relative to what was asked for.
    // キーマップにない文字（割り当ての少ない配列や非ラテン文字など）は空きキーコードに
    // 割り当てる。送信後はガードがマップを元に戻す。plan_text_with_fallback は
    // 元の文字列と同じ順序で一文字ずつ解決する。再割り当てが必要な文字を後続の
    // 文字の後に回すと、ASCII、再割り当ての必要な文字、再び ASCII と続く場合
    // などに、キーマップにある文字がすべて先に入力されて順序が変わってしまう。
    let (steps, guards) =
        plan_text_with_fallback(&keymap.mapping, keymap.shift, text, |ch, mapping| {
            keycode_for_keysym(&keymap.conn, mapping, keysym_for_char(ch), &ch.to_string())
        })?;
    deliver(
        cursor_id,
        target_window,
        &steps,
        guards,
        &keymap.conn,
        barrier,
        keyboard,
    )
}

/// Press `key` with `modifiers` held, into `target_window`, without touching
/// the core focus or the user's pointer.
///
/// コアフォーカスやユーザーのポインターに触れずに、`modifiers` を押したまま
/// `key` を `target_window` に押す。
/// 【補足】例: key="s", modifiers=["ctrl"] で Ctrl+S。修飾キーやキーがキーマップに無ければ空きキーコードに
/// 一時割り当てする。キーマップ上で Shift 側にある記号なら `plan_chord` が自動で Shift を加える。
pub fn send_virtual_keyboard_key(
    cursor_id: &str,
    target_window: u64,
    key: &str,
    modifiers: &[&str],
) -> Result<KeyboardDeliveryReport> {
    let _keymap = KEYMAP_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _op = mpx_op_guard(cursor_id);
    let keyboard = ensure_master_keyboard(cursor_id)?;
    let mut keymap = Keymap::load()?;
    let requested = std::iter::once(key)
        .chain(modifiers.iter().copied())
        .map(key_name_to_keysym)
        .collect::<Result<Vec<_>>>()?;
    let barrier = KeymapBarrier::prepare(
        &keymap.conn,
        Some(target_window as u32),
        &keymap.mapping,
        requested,
    )?;
    let mut guards = Vec::new();
    let mut modifier_keycodes = Vec::with_capacity(modifiers.len());
    for modifier in modifiers {
        let keysym = key_name_to_keysym(modifier)?;
        let (keycode, guard) =
            keycode_for_keysym(&keymap.conn, &mut keymap.mapping, keysym, modifier)?;
        guards.extend(guard);
        modifier_keycodes.push(keycode);
    }
    let keysym = key_name_to_keysym(key)?;
    let (keycode, needs_shift) = match char_to_keycode_shift(&keymap.mapping, keysym) {
        Some(found) => found,
        None => {
            let (keycode, guard) =
                keycode_for_keysym(&keymap.conn, &mut keymap.mapping, keysym, key)?;
            guards.extend(guard);
            (keycode, false)
        }
    };
    let steps = plan_chord(&modifier_keycodes, keycode, needs_shift, keymap.shift);
    deliver(
        cursor_id,
        target_window,
        &steps,
        guards,
        &keymap.conn,
        barrier,
        keyboard,
    )
}

// 【補足】入力計画（KeyStep 列の組み立て）とウォームアップ検証の単体テスト。X サーバー不要で、
// 小さな疑似キーマップや C 構造体の模造品（with_warm_up_map）で検証する。
// キーの順序や Shift の付け方を誤ると、別の文字が入力されたり修飾キーが押しっぱなしになったりするため重要。
#[cfg(test)]
mod tests {
    use super::*;

    /// A tiny US-like keymap: keycode 38 = a/A, 10 = 1/!, 36 = Return,
    /// 50 = Shift_L, 37 = Control_L, 64 = Alt_L, 250 = spare (NoSymbol).
    ///
    /// 米国式に似た小さなキーマップ。キーコード 38 は a/A、10 は 1/!、36 は Return、
    /// 50 は Shift_L、37 は Control_L、64 は Alt_L、250 は予備（NoSymbol）。
    fn mapping() -> GetKeyboardMappingReply {
        let per = 2usize;
        let mut keysyms = vec![0u32; (248 - 8 + 1) * per];
        let mut set = |keycode: usize, syms: [u32; 2]| {
            let idx = (keycode - 8) * per;
            keysyms[idx..idx + per].copy_from_slice(&syms);
        };
        set(38, [0x61, 0x41]);
        set(10, [0x31, 0x21]);
        set(36, [0xff0d, 0xff0d]);
        set(50, [0xffe1, 0xffe1]);
        set(37, [0xffe3, 0xffe3]);
        set(64, [0xffe9, 0xffe9]);
        GetKeyboardMappingReply {
            keysyms_per_keycode: per as u8,
            sequence: 0,
            keysyms,
        }
    }

    fn step(evdev_code: u16, press: bool) -> KeyStep {
        KeyStep { evdev_code, press }
    }

    // 【補足】X キーコード ↔ evdev コードの変換（8 を引く/足す）と、8 未満が変換不可になることを確認する。
    #[test]
    fn x_keycodes_map_to_evdev_by_subtracting_eight() {
        assert_eq!(evdev_code_for_x_keycode(38), Some(30)); // KEY_A （A キー）
        assert_eq!(evdev_code_for_x_keycode(50), Some(42)); // KEY_LEFTSHIFT （左シフトキー）
        assert_eq!(evdev_code_for_x_keycode(37), Some(29)); // KEY_LEFTCTRL （左コントロールキー）
        assert_eq!(evdev_code_for_x_keycode(8), Some(0));
        assert_eq!(evdev_code_for_x_keycode(7), None);
        assert_eq!(evdev_code_for_x_keycode(0), None);
        assert_eq!(step(30, true).x_keycode(), 38);
    }

    // 【補足】文字 → keysym 変換: Latin-1、Unicode（€）、改行・タブの特別扱い。
    #[test]
    fn characters_resolve_to_latin1_unicode_or_named_keysyms() {
        assert_eq!(keysym_for_char('a'), 0x61);
        assert_eq!(keysym_for_char('é'), 0xe9);
        assert_eq!(keysym_for_char('€'), 0x0100_0000 | 0x20ac);
        assert_eq!(keysym_for_char('\n'), 0xff0d);
        assert_eq!(keysym_for_char('\t'), 0xff09);
    }

    // 【補足】"aA1!\n" の計画で、大文字や記号のときだけ Shift で挟み、他は単純な押下・解放になること。
    // remap は呼ばれないはずなので `unreachable!()`（呼ばれたら panic）を渡している。
    #[test]
    fn text_plan_taps_keys_and_wraps_shifted_glyphs_in_shift() {
        let (steps, _) =
            plan_text_with_fallback::<()>(&mapping(), Some(50), "aA1!\n", |_, _| unreachable!())
                .unwrap();
        assert_eq!(
            steps,
            vec![
                step(30, true),
                step(30, false),
                step(42, true),
                step(30, true),
                step(30, false),
                step(42, false),
                step(2, true),
                step(2, false),
                step(42, true),
                step(2, true),
                step(2, false),
                step(42, false),
                step(28, true),
                step(28, false),
            ]
        );
    }

    #[test]
    fn text_plan_without_a_shift_keycode_types_the_unshifted_level() {
        // No Shift in the modifier map: the keycode is still tapped (the
        // server types the base glyph) rather than the character being lost.
        // 修飾キーマップに Shift がない場合もキーを押して離す。目的の文字を
        // 落とす代わりに、サーバーが Shift を使わないときの字形を入力する。
        let (steps, _) =
            plan_text_with_fallback::<()>(&mapping(), None, "A", |_, _| unreachable!()).unwrap();
        assert_eq!(steps, vec![step(30, true), step(30, false)]);
    }

    #[test]
    fn text_plan_with_fallback_preserves_original_character_order() {
        // "a" + a char requiring remap (é, missing from this tiny keymap) +
        // "1" — a stand-in for a mixed-script string where an ASCII prefix
        // is followed by a character needing a spare-keycode remap and then
        // more ASCII. The remapped character must land in the MIDDLE of the
        // key-event sequence, not be deferred to the end.
        // 「a」、再割り当ての必要な文字（この小さなキーマップにない é）、「1」という並びは、
        // ASCII の後に空きキーコードが必要な文字があり、その後にまた ASCII が来る混在文字列を
        // 表す。割り当て直した文字はキーイベント列の途中に入り、末尾へ移ってはならない。
        const REMAPPED_KEYCODE: u8 = 250; // spare, per the mapping() doc comment
                                          // mapping() の説明コメントで示した予備のキーコード。
        let (steps, _) = plan_text_with_fallback::<()>(&mapping(), Some(50), "aé1", |ch, _| {
            assert_eq!(
                ch, 'é',
                "only the out-of-keymap character should hit the fallback"
            );
            Ok((REMAPPED_KEYCODE, None))
        })
        .unwrap();
        let remapped_evdev = evdev_code_for_x_keycode(REMAPPED_KEYCODE).unwrap();
        assert_eq!(
            steps,
            vec![
                // 'a'
                // 【補足】文字 'a' の押下・解放。
                step(30, true),
                step(30, false),
                // 'é' via the remapped spare keycode — must come BEFORE '1',
                // matching its position in the original string.
                // 空きキーコードに割り当て直した「é」。原文で
                // の位置に合わせて「1」より前に送る必要がある。
                step(remapped_evdev, true),
                step(remapped_evdev, false),
                // '1'
                step(2, true),
                step(2, false),
            ]
        );
    }

    // 【補足】空きキーコードを 2 個だけ残し、別々の未登録文字（é と €）＋…で不足させる。
    // 途中まで入力せず（typed 0 of 4）エラーになり、確保済みの一時割り当てが Drop で 1 回戻されることを確認する。
    // `Restore` は Drop 回数を数えるだけのモックのガード。
    #[test]
    fn text_plan_fails_without_steps_and_restores_remaps_when_spares_run_out() {
        let mut keymap = mapping();
        keymap
            .keysyms
            .iter_mut()
            .filter(|sym| **sym == 0)
            .skip(2)
            .for_each(|sym| *sym = 1);
        let restored = std::cell::Cell::new(0);
        let error = plan_text_with_fallback(&keymap, Some(50), "aé€a", |ch, mapping| {
            reserve_spare_keycode(mapping, keysym_for_char(ch), |_, _, _, _| {
                Ok(Restore(&restored))
            })
            .map(|(keycode, guard)| (keycode, Some(guard)))
        })
        .err()
        .unwrap();
        assert!(
            error
                .to_string()
                .starts_with("typed 0 of 4 characters: the text needs 2 spare keycodes"),
            "{error:#}"
        );
        assert_eq!(restored.get(), 1);
    }

    struct Restore<'a>(&'a std::cell::Cell<usize>);

    impl Drop for Restore<'_> {
        fn drop(&mut self) {
            self.0.set(self.0.get() + 1);
        }
    }

    // 【補足】異なる未登録文字は別々のキーコード、同じ文字の 2 回目は同じキーコードを再利用すること。
    #[test]
    fn text_plan_gives_distinct_missing_characters_distinct_keycodes() {
        let mut remaps = Vec::new();
        let (steps, _) = plan_text_with_fallback(&mapping(), Some(50), "é€é", |ch, mapping| {
            let (keycode, ()) =
                reserve_spare_keycode(mapping, keysym_for_char(ch), |_, _, _, _| Ok(()))?;
            remaps.push(ch);
            Ok((keycode, None::<()>))
        })
        .unwrap();
        assert_eq!(remaps, ['é', '€']);
        let presses: Vec<u16> = steps
            .iter()
            .filter(|step| step.press)
            .map(|step| step.evdev_code)
            .collect();
        assert_eq!(presses.len(), 3);
        assert_ne!(presses[0], presses[1]);
        assert_eq!(presses[0], presses[2]);
    }

    // 【補足】ウォームアップ用の 248 しか空きが無い場合でも、一時割り当てにそのキーコードを借りられること。
    #[test]
    fn warm_up_keycode_can_be_the_only_spare_for_a_temporary_mapping() {
        let mut keymap = mapping();
        keymap.keysyms = vec![1; 248 * usize::from(keymap.keysyms_per_keycode)];
        let keycode = (WARM_UP_EVDEV_CODE + X_KEYCODE_OFFSET) as u8;
        let per = keymap.keysyms_per_keycode as usize;
        let offset = (usize::from(keycode) - 8) * per;
        keymap.keysyms[offset..offset + per].fill(0);
        let (borrowed, ()) = reserve_spare_keycode(
            &mut keymap,
            keysym_for_char('界'),
            |borrowed, _, original, _| {
                assert_eq!(borrowed, keycode);
                assert!(original.iter().all(|symbol| *symbol == 0));
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(borrowed, 248);
    }

    // 【補足】XkbGetMap の結果を模した C 構造体一式をスタック上に作り、テスト本体（check）に生ポインターで渡す。
    // 既定ではキーコード 248 が 4 グループ×幅 7、オフセット 3 で、記号はすべて 0（記号なし）。
    fn with_warm_up_map(
        check: impl FnOnce(
            *mut x11::xlib::_XkbDesc,
            *mut XkbClientMap,
            *mut XkbSymMap,
            *mut x11::xlib::KeySym,
        ),
    ) {
        let mut entries: [XkbSymMap; 256] = std::array::from_fn(|_| XkbSymMap {
            kt_index: [0; 4],
            group_info: 4,
            width: 7,
            offset: 3,
        });
        let mut symbols = vec![0; 1024];
        let mut map = XkbClientMap {
            size_types: 0,
            num_types: 0,
            types: std::ptr::null_mut(),
            size_syms: symbols.len() as u16,
            num_syms: symbols.len() as u16,
            syms: symbols.as_mut_ptr(),
            key_sym_map: entries.as_mut_ptr(),
            modmap: std::ptr::null_mut(),
        };
        let mut keyboard: x11::xlib::_XkbDesc = unsafe { std::mem::zeroed() };
        keyboard.device_spec = 6;
        keyboard.min_key_code = 8;
        keyboard.max_key_code = 255;
        keyboard.map = (&mut map as *mut XkbClientMap).cast();
        check(
            &mut keyboard,
            &mut map,
            &mut entries[248],
            symbols.as_mut_ptr(),
        );
    }

    // 【補足】全グループ・全レベルのどこか 1 つにでも記号があれば「記号なし」と判定しないこと。
    #[test]
    fn warm_up_checks_every_group_and_level_in_the_slave_map() {
        with_warm_up_map(|keyboard, _, entry, symbols| unsafe {
            assert!(warm_up_key_has_no_symbols(keyboard, 6));
            for index in 3..3 + 4 * 7 {
                *symbols.add(index) = 0xff0d;
                assert!(!warm_up_key_has_no_symbols(keyboard, 6));
                *symbols.add(index) = 0;
            }
            (*entry).width = 200;
            *symbols.add(3 + 4 * 200 - 1) = 97;
            assert!(!warm_up_key_has_no_symbols(keyboard, 6));
        });
    }

    #[test]
    fn warm_up_accepts_verified_empty_groups_with_nonzero_width() {
        with_warm_up_map(|keyboard, map, entry, _| unsafe {
            // Read-only Xephyr slave6 reply: zero groups, width 2, offset449.
            // Xephyr の slave6 から取得した読み取り専用の応答。グループ数 0、幅 2、オフセット 449。
            (*entry).group_info = 0;
            (*entry).width = 2;
            (*entry).offset = 449;
            (*map).num_syms = 456;
            (*map).size_syms = 640;
            assert!(warm_up_key_has_no_symbols(keyboard, 6));
            (*entry).offset = 457;
            assert!(!warm_up_key_has_no_symbols(keyboard, 6));
        });
    }

    // 【補足】デバイス ID が範囲外・コア・取得したマップと不一致の場合は検証を通さないこと。
    #[test]
    fn warm_up_rejects_core_wrong_or_invalid_device_ids() {
        with_warm_up_map(|keyboard, _, _, _| unsafe {
            for id in [-1, 0, 7, 256, 65536, i32::MAX] {
                assert!(!warm_up_key_has_no_symbols(keyboard, id));
            }
            (*keyboard).device_spec = 256;
            assert!(!warm_up_key_has_no_symbols(keyboard, 6));
        });
    }

    // 【補足】null ポインターやキーコード範囲・グループ数・オフセットなどの不正値で、範囲外メモリを読まずに false を返すこと。
    #[test]
    fn warm_up_rejects_unknown_or_out_of_bounds_maps() {
        assert!(!unsafe { warm_up_key_has_no_symbols(std::ptr::null_mut(), 6) });
        with_warm_up_map(|keyboard, map, entry, _| unsafe {
            (*keyboard).min_key_code = 249;
            assert!(!warm_up_key_has_no_symbols(keyboard, 6));
            (*keyboard).min_key_code = 0;
            assert!(!warm_up_key_has_no_symbols(keyboard, 6));
            (*keyboard).min_key_code = 8;
            (*keyboard).max_key_code = 247;
            assert!(!warm_up_key_has_no_symbols(keyboard, 6));
            (*keyboard).max_key_code = 255;
            (*entry).group_info = 5;
            assert!(!warm_up_key_has_no_symbols(keyboard, 6));
            (*entry).group_info = 4;
            (*entry).width = 0;
            assert!(!warm_up_key_has_no_symbols(keyboard, 6));
            (*entry).width = 7;
            (*entry).offset = u16::MAX;
            assert!(!warm_up_key_has_no_symbols(keyboard, 6));
            (*entry).offset = 3;
            (*map).num_syms = 30;
            assert!(!warm_up_key_has_no_symbols(keyboard, 6));
            (*map).num_syms = (*map).size_syms + 1;
            assert!(!warm_up_key_has_no_symbols(keyboard, 6));
            (*map).num_syms = (*map).size_syms;
            (*map).syms = std::ptr::null_mut();
            assert!(!warm_up_key_has_no_symbols(keyboard, 6));
        });
        with_warm_up_map(|keyboard, map, _, _| unsafe {
            (*map).key_sym_map = std::ptr::null_mut();
            assert!(!warm_up_key_has_no_symbols(keyboard, 6));
            (*keyboard).map = std::ptr::null_mut();
            assert!(!warm_up_key_has_no_symbols(keyboard, 6));
        });
    }

    #[test]
    fn chord_plan_nests_modifiers_around_the_key_in_physical_order() {
        // ctrl+alt+a
        // 【補足】Ctrl → Alt の順に押し、a を押して離し、Alt → Ctrl の逆順で離すこと（物理キーボードと同じ入れ子）。
        assert_eq!(
            plan_chord(&[37, 64], 38, false, Some(50)),
            vec![
                step(29, true),
                step(56, true),
                step(30, true),
                step(30, false),
                step(56, false),
                step(29, false),
            ]
        );
    }

    #[test]
    fn chord_plan_adds_shift_only_when_the_key_is_shifted_and_shift_not_held() {
        // ctrl+A where 'A' is the shifted level of keycode 38: auto-Shift.
        // ctrl+A。「A」はキーコード 38 の Shift 側の文字なので、Shift を自動的に加える。
        assert_eq!(
            plan_chord(&[37], 38, true, Some(50)),
            vec![
                step(29, true),
                step(42, true),
                step(30, true),
                step(30, false),
                step(42, false),
                step(29, false),
            ]
        );
        // ctrl+shift+A: Shift already requested, never doubled.
        // ctrl+shift+A。Shift はすでに指定されているので二重に加えない。
        assert_eq!(
            plan_chord(&[37, 50], 38, true, Some(50)),
            vec![
                step(29, true),
                step(42, true),
                step(30, true),
                step(30, false),
                step(42, false),
                step(29, false),
            ]
        );
    }

    // 【補足】レポートの JSON に経路名・件数・未入力文字・解放した入力が正しく出ること（AI が結果を判断する材料）。
    #[test]
    fn report_json_names_the_route() {
        let report = KeyboardDeliveryReport {
            virtual_focus_held: true,
            core_focus_unchanged: true,
            delivery_confirmed: false,
            key_events: 4,
            skipped_characters: vec!['€'],
            focus_guard: None,
            released_stuck: vec!["button1".into()],
            path: MPX_UINPUT_PATH,
            grab_popup: None,
        };
        let json = report.to_json();
        assert_eq!(json["path"], MPX_UINPUT_PATH);
        assert_eq!(json["key_events"], 4);
        assert_eq!(json["delivery_confirmed"], false);
        assert_eq!(json["skipped_characters"], "€");
        assert_eq!(json["released_stuck_input"][0], "button1");
        assert!(report.delivery_notes().contains("button1"));
    }

    // 【補足】所有者情報入りの最長のマスター名でも、スレーブ名が uinput のデバイス名上限に収まること。
    #[test]
    fn slave_keyboard_name_fits_the_uinput_limit_for_versioned_masters() {
        let owner = mpx_owner::Owner::current().expect("procfs identity");
        let name = slave_keyboard_name(&owner.master_name(u64::MAX));
        assert!(name.len() <= EVDEV_UINPUT_NAME_MAX_BYTES, "{name}");
        assert!(name.ends_with(UINPUT_KEYBOARD_SUFFIX));
    }
}
