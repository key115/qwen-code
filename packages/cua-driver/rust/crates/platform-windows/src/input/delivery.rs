//! Shared delivery-mode logic for cua-driver-rs Windows input tools.
//!
//! Mirrors the macOS `DeliveryMode` model (see platform-macos
//! `tools::DeliveryMode`): each input tool accepts an optional
//! `delivery_mode` field with exactly two modes — the agent-selected rung
//! of the best-effort-background ladder, passed per call (never a stored
//! setting):
//!
//! - `background` (DEFAULT) — PostMessage / UIA path only, never fronts. If
//!   `would_be_silently_dropped(target, event_kind)` returns true, the tool
//!   returns a structured `background_unavailable` error so the caller can
//!   retry that action with `delivery_mode:"foreground"`. This is
//!   the default because cua-driver's value proposition is that input never
//!   steals foreground — surfacing an honest error beats silently fronting.
//!
//! - `foreground` — SendInput with a brief `SetForegroundWindow(target)`
//!   swap, restoring the prior foreground after the events flush. Brief
//!   flash unless the target was already foreground. The agent's explicit
//!   last resort, and the only rung that reaches Chromium-content / GTK-
//!   button / VCL-accelerator targets reliably.
//!
//! The legacy Windows-only `auto` mode (silent SendInput fallback) was
//! removed in the macOS-alignment pass: it could front without the caller
//! opting in, breaking the no-foreground contract macOS guarantees. Any
//! unrecognised value now resolves to `background` (see [`DeliveryMode::parse`]).
//!
//! The matrix of "which (window class, event kind) pairs are silently
//! dropped by PostMessage" lives here as `would_be_silently_dropped` — a
//! Windows-specific safeguard with no macOS analogue (CGEvent posting does
//! not have the same per-framework silent-drop problem). Tools call into
//! this helper instead of inlining the class checks.
//!
//! cua-driver-rs の Windows 入力ツールが共用する配送モードの処理。
//!
//! macOS の `DeliveryMode` モデル（platform-macos の `tools::DeliveryMode` を
//! 参照）に合わせ、各入力ツールは省略可能な `delivery_mode` フィールドを
//! 受け付ける。モードは二つだけで、可能なかぎりバックグラウンドで操作する
//! ため、エージェントが呼び出しごとに方法を選ぶ。設定としては保存しない。
//!
//! `background`（既定）は PostMessage または UIA の経路だけを使い、対象を前面に出さない。
//! `would_be_silently_dropped(target, event_kind)` が真なら構造化された `background_unavailable`
//! エラーを返し、呼び出し元は `delivery_mode:"foreground"` でその操作をやり直せる。
//! 利用者のウィンドウからフォアグラウンドを奪わないことが cua-driver の目的であり、
//! 黙って前面に出すより実際の制約を示すエラーを返す方がよいため、既定をこちらにしている。
//!
//! `foreground` は `SetForegroundWindow(target)` によって対象を一時的に最前面にし
//! て SendInput を使い、イベントの処理が済んだら元の最前面に戻す。すでに対象が最前面なら
//! 画面は変わらないが、それ以外では一瞬切り替わる。エージェントが明示的に選ぶ最後の手段で、
//! Chromium のコンテンツ、GTK のボタン、VCL のアクセラレーターに安定して届く唯一の経路である。
//!
//! macOS に合わせる変更の際、Windows 専用だった旧 `auto` モード（暗黙に
//! SendInput へ切り替える方式）を廃止した。呼び出し元の同意なしに対象を前面に
//! 出し、macOS が保証する取り決めに反する可能性があったためである。現在、
//! 認識できない値はすべて `background` になる（[`DeliveryMode::parse`] を参照）。
//!
//! ウィンドウクラスとイベントの種類のどの組み合わせで PostMessage が暗黙に破棄される
//! かを、ここに `would_be_silently_dropped` としてまとめる。Windows 固有の保護措置で、
//! CGEvent の送信にはフレームワークごとに同じ問題は生じないため、macOS に
//! 相当するものはない。各ツールはクラスの判定を個別に書かず、この補助関数を呼ぶ。

// 【補足】このファイルの役割:
// - 各入力ツール（click / type_text / hotkey / scroll / drag など、platform-windows/src/tools/impl_.rs）が
//   「背面（background）で送るか、前面（foreground）で送るか」を決めるための共通部品。
// - 主な流れ: ツールが `DeliveryMode::from_args(args)` でモードを決める → background の場合は
//   `would_be_silently_dropped(hwnd, kind)` で「PostMessage が黙って捨てられる相手か」を判定 →
//   該当すれば入力を送らず `background_unavailable_error()` を返す → AI エージェントは
//   foreground を指定して同じ操作をやり直す。
// - 「成功したふりをしない」ことが設計の中心。PostMessage は失敗しても TRUE を返すため、
//   既知の相手（Chromium / WPF / Tk / GTK / VCL）はクラス名で判定して事前に正直に断る。
use serde_json::Value;

/// Family of synthetic input events. Used together with the target HWND
/// to decide whether PostMessage will be silently dropped.
///
/// 合成する入力イベントの種類。対象 HWND と組み合わせて
/// PostMessage が暗黙に破棄されるかどうかを判定する。
#[derive(Copy, Clone, Debug)]
pub enum EventKind {
    /// `WM_LBUTTONDOWN/UP`, `WM_RBUTTONDOWN/UP`, `WM_MBUTTONDOWN/UP`.
    ///
    /// 左、右、中央の各ボタンの押下と解放を示す `WM_LBUTTONDOWN/UP`、
    /// `WM_RBUTTONDOWN/UP`、`WM_MBUTTONDOWN/UP`。
    MouseClick,
    /// `WM_MOUSEMOVE` (also covers drag intermediate steps).
    ///
    /// `WM_MOUSEMOVE` はマウス移動を表し、ドラッグの途中の移動も含む。
    MouseMove,
    /// `WM_VSCROLL` / `WM_HSCROLL`.
    ///
    /// `WM_VSCROLL` と `WM_HSCROLL` は縦方向と横方向のスクロール。
    MouseScroll,
    /// `WM_KEYDOWN/UP` with no modifiers — plain key tap.
    ///
    /// 修飾キーのない `WM_KEYDOWN/UP` は通常のキーの押下と解放。
    Keystroke,
    /// `WM_KEYDOWN/UP` with modifiers — accelerator candidate (Ctrl+S etc).
    ///
    /// 修飾キー付きの `WM_KEYDOWN/UP` は Ctrl+S などアクセラレーターの候補。
    KeyCombo,
    /// `WM_CHAR` text input.
    ///
    /// `WM_CHAR` によるテキスト入力。
    TextInput,
}

impl EventKind {
    // 【補足】エラーの構造化データ（`event_kind` フィールド）に入れる snake_case 名を返す。
    pub fn name(self) -> &'static str {
        match self {
            Self::MouseClick => "mouse_click",
            Self::MouseMove => "mouse_move",
            Self::MouseScroll => "mouse_scroll",
            Self::Keystroke => "keystroke",
            Self::KeyCombo => "key_combo",
            Self::TextInput => "text_input",
        }
    }
}

/// Input delivery modality — the agent-selected rung of the best-effort-
/// background ladder, passed per call (never a stored/config setting).
/// Mirrors macOS `tools::DeliveryMode`.
///
/// - `Background` (default): post synthetic input to the target without
///   fronting; on a known silent-drop (class, event) pair the tool returns
///   a structured `background_unavailable` error instead of fronting.
/// - `Foreground`: briefly front the target window, act via SendInput, then
///   restore the prior foreground. The agent's explicit last resort.
///
/// 入力の配送方式は、可能なかぎりバックグラウンドで操作するためにエージェントが呼び出し
/// ごとに選ぶ。設定として保存しない。macOS の `tools::DeliveryMode` に対応する。
///
/// `Background`（既定）は対象を前面に出さず合成した入力を送る。
/// クラスとイベントの組み合わせが暗黙に破棄されると分かっていれば、
/// 前面に出す代わりに構造化した `background_unavailable` エラーを返す。
/// `Foreground` は対象ウィンドウを一時的に前面に出して SendInput で
/// 操作し、元の最前面に戻す。エージェントが明示的に選ぶ最後の手段である。
#[derive(Copy, Clone, Debug, PartialEq, Eq, Default)]
pub enum DeliveryMode {
    /// PostMessage / UIA only. Error if delivery would be silently dropped.
    ///
    /// PostMessage または UIA だけを使用する。配送が暗黙に破棄される場合はエラーを返す。
    #[default]
    Background,
    /// SendInput with brief foreground swap.
    ///
    /// 対象を一時的に前面に切り替え、SendInput を使う。
    Foreground,
}

impl DeliveryMode {
    /// Parse the per-call `delivery_mode` argument. Anything other than an
    /// explicit case-insensitive `"foreground"` resolves to `Background` —
    /// the correct default, so an omitted/garbage value (or the removed
    /// legacy `"auto"`) never silently fronts. Matches macOS
    /// `DeliveryMode::parse`.
    ///
    /// 呼び出しごとの `delivery_mode` 引数を解析する。大文字・小文字を
    /// 区別せず `"foreground"` と明示された場合を除き、すべて `Background` とする。
    /// この既定値により、未指定、不正な値、廃止した `"auto"` のいずれでも、暗黙に
    /// 対象を前面に出さない。macOS の `DeliveryMode::parse` に合わせた動作である。
    pub fn parse(arg: Option<&str>) -> Self {
        match arg {
            Some(s) if s.eq_ignore_ascii_case("foreground") => Self::Foreground,
            _ => Self::Background,
        }
    }

    /// Parse from a tool's JSON args, reading the `delivery_mode` field.
    ///
    /// ツールの JSON 引数の `delivery_mode` フィールドから配送モードを読み取る。
    pub fn from_args(args: &Value) -> Self {
        Self::parse(args.get("delivery_mode").and_then(|v| v.as_str()))
    }

    // 【補足】`matches!` は「値がパターンに一致するか」を bool で返すマクロ（Java の instanceof 的な判定に近い）。
    pub fn is_foreground(self) -> bool {
        matches!(self, Self::Foreground)
    }
}

/// JSON-schema fragment for the `delivery_mode` field. Include this in every
/// input tool's `input_schema.properties.delivery_mode`. Two modes, matching
/// the macOS surface.
///
/// `delivery_mode` フィールド用の JSON スキーマの断片。各入力ツールの
/// `input_schema.properties.delivery_mode` に含める。モードは二つで macOS と一致する。
pub fn delivery_mode_schema() -> Value {
    // Borrow the canonical SHAPE (type/enum) from the shared cross-platform
    // builder so it can never drift from the consistency gate, while keeping the
    // Windows-specific prose (UIA Invoke / PostMessage / background_unavailable).
    // 共通のプラットフォーム横断ビルダーから標準の構造（type と enum）を
    // 使い、整合性チェックの対象とずれないようにする。説明文は UIA Invoke、
    // PostMessage、background_unavailable など Windows 固有の内容を保つ。
    // 【補足】下の説明文は MCP のツールスキーマとして LLM にそのまま見せるプロンプトの一部。
    // 要旨: background は既定で必須の初手。見た目で GTK/Chromium っぽいと推測して最初から
    // foreground を指定してはならない。ドライバーが background_unavailable エラー（または
    // 確認済みの無反応）で知らせたときだけ foreground で再実行する。先回りの前面化は利用者の
    // フォーカスを奪うバグ扱い。テスト delivery_mode_schema_keeps_persistent_activation_out_of_the_input_ladder が文言を固定。
    cua_driver_core::tool_schema::delivery_mode_schema_with(
        "Input delivery mode. 'background' (default) never swaps foreground: \
         it routes through UIA Invoke / PostMessage and the window is never \
         raised. For targets whose input stack silently drops posted events \
         (Chromium/Electron content, GTK buttons, VCL/LibreOffice accelerators) \
         the tool returns a structured background_unavailable error rather than \
         fronting. 'foreground' is the explicit escalation: a brief \
         SetForegroundWindow swap + SendInput, restoring the prior foreground \
         afterward. \
         IMPORTANT: 'background' is not a hint to weigh — it is the mandatory \
         first attempt. Do NOT pass 'foreground' preemptively because a target \
         'looks like' GTK/Chromium/Electron; the DRIVER decides when background \
         is impossible and tells you so via a background_unavailable error (or a \
         verified no-op). Only THEN re-issue the same action with 'foreground'. \
         The lists above are the driver's detectors, not a checklist for you to \
         front on a guess — fronting up-front needlessly steals the user's focus \
         and is a bug, not a shortcut. Matches the macOS delivery_mode surface.",
    )
}

/// Returns true if PostMessage on `hwnd` for this `event_kind` is empirically
/// known to be silently dropped by the target's input stack.
///
/// Combines the existing `is_chromium_target_window` detector with new GTK
/// (`gdkWindowToplevel` / `gdkSurfaceToplevel`) detection.
///
/// `hwnd` への `event_kind` の PostMessage が対象の入力処理によって
/// 通知されずに破棄されることが実測で分かっている場合、真を返す。
///
/// 既存の `is_chromium_target_window` の検出と、GTK（`gdkWindowToplevel`
/// または `gdkSurfaceToplevel`）の新しい検出を組み合わせる。
pub fn would_be_silently_dropped(hwnd: u64, kind: EventKind) -> bool {
    // 【補足】判定はウィンドウクラス（UI フレームワーク）ごとに上から順に行い、最初に該当したもので決まる。
    //   Chromium 本体 → 全イベント拒否 / WebView2 埋め込みホスト → 移動・ホイール・修飾キー付きを拒否 /
    //   WPF → クリック・移動と（非前面時の）キー入力を拒否 / Tk → クリック・キー・文字入力を拒否 /
    //   GTK → クリックを拒否 / VCL → キー入力を拒否 / それ以外 → false（PostMessage で届くとみなす）。
    // `use EventKind::*;` で列挙子を `MouseClick` のように型名なしで書けるようにしている。
    use EventKind::*;
    if crate::input::is_chromium_target_window(hwnd) {
        // Chromium's input thread architecture requires SendInput-queue
        // origin for pointer and keyboard events (#1623). Posted WM_CHAR and
        // plain key messages can return success while a background renderer
        // receives nothing, so they must be refused as honestly as chords.
        // Chromium の入力スレッドは、ポインターとキーボードのイベントが SendInput の
        // キューから来ることを必要とする（#1623）。WM_CHAR や修飾なしのキーの
        // 送信が成功してもバックグラウンドのレンダラーには何も届かないことが
        // あるので、キーの組み合わせと同様に、この場合も明示的に拒否する。
        return matches!(
            kind,
            MouseClick | MouseMove | MouseScroll | Keystroke | KeyCombo | TextInput
        );
    }
    if crate::input::has_chromium_descendant(hwnd) {
        // Embedded WebView2 hosts retain useful UIA/top-level routes for
        // clicks and ValuePattern text. Their drag, wheel and modifier-chord
        // paths still depend on the renderer's system input queue.
        // WebView2 を埋め込んだホストでは、クリックや ValuePattern のテキスト操作に
        // UIA やトップレベルの経路を利用できる。一方、ドラッグ、ホイール、修飾キーを
        // 含む組み合わせでは、依然としてレンダラーのシステム入力キューが必要になる。
        return matches!(kind, MouseMove | MouseScroll | KeyCombo);
    }
    if is_wpf_target_window(hwnd) {
        // WPF ignores posted pointer messages unless the live system cursor is
        // over the window. Its InputManager also ignores posted key messages
        // while another native window owns foreground; PostMessage still
        // returns success, so both routes need an honest refusal.
        //
        // Do not classify WM_VSCROLL/WM_HSCROLL here: the scroll tool posts the
        // scrollbar messages directly to the top-level HWND, and WPF hosts that
        // explicitly handle those messages (including our harness hook) can
        // consume them without a foreground swap.
        // WPF はシステムの実際のカーソルが対象ウィンドウ上にないかぎり、ポインターメッセージを
        // 無視する。別のネイティブウィンドウが最前面にある間は InputManager がキーのメッセージも
        // 無視する。PostMessage はいずれも成功を返すので、両方とも実情に即して拒否する必要がある。
        //
        // ここで WM_VSCROLL と WM_HSCROLL は分類しない。スクロールツールは
        // スクロールバーメッセージをトップレベル HWND に直接送るので、明示的にそれを
        // 処理する WPF ホスト（テストハーネスのフックを含む）は、前面に切り替えなくても受け取れる。
        return wpf_drops_event(kind, target_is_foreground(hwnd));
    }
    if is_tk_target_window(hwnd) {
        // Tk's Windows event loop does not treat posted WM_CHAR/WM_KEYDOWN as
        // genuine keyboard input for the focused widget. The messages can be
        // accepted by PostMessage while the Entry receives nothing, so refuse
        // instead of reporting a false background success.
        // Windows 版 Tk のイベントループでは、送信した WM_CHAR や WM_KEYDOWN を、フォーカス中の
        // ウィジェットへの実際のキー入力として扱わない。PostMessage が受け付けても Entry に
        // 届かないことがあるため、バックグラウンドで成功したと誤って報告せず拒否する。
        return matches!(kind, MouseClick | Keystroke | KeyCombo | TextInput);
    }
    // NB: WinUI3 (`WinUIDesktopWin32WindowClass`) is deliberately NOT flagged
    // here. It looks WPF-like, but its composition input-site does NOT consume
    // the synthetic pen/touch the way WPF's stylus stack does — routing WinUI3
    // background clicks through the coordinate injector neither lands double/
    // right-click NOR preserves the no-foreground contract (measured: it
    // regressed ax-bg from 0/8 to 8/8 stolen). Driving WinUI3 double/right-click
    // in the background needs a WinUI3-specific input path (composition input-
    // site target), tracked separately; single left-click already works via UIA
    // Invoke and the contract holds.
    // WinUI3（`WinUIDesktopWin32WindowClass`）は意図的にここで対象にしない。見た目は WPF に
    // 似ていても、コンポジションの入力先は WPF のスタイラス処理のようには合成ペンやタッチを
    // 受け取らない。WinUI3 のバックグラウンドクリックを座標指定の入力経路へ送っても、
    // ダブルクリックや右クリックが届かず、フォアグラウンドを奪わないという取り決めも
    // 守れない。実測では ax-bg でフォーカスを奪った回数が8回中0回から8回すべてに悪化した。
    // バックグラウンドでのダブルクリックと右クリックには WinUI3 固有の入力先への経路が必要で、
    // 別途追跡している。左のシングルクリックは UIA Invoke ですでに動き、取り決めも守られる。
    if is_gtk_target_window(hwnd) {
        // Conservative flag for GTK: button widgets ignore PostMessage
        // clicks, drawing-area widgets accept them. We cannot distinguish
        // at the HWND level (single HWND for the whole GTK window) so we
        // flag mouse clicks broadly. Canvas-style drag works in practice;
        // caller can still opt to retry with delivery_mode:"background" on the
        // drag path if the click error wasn't actually load-bearing.
        // GTK は安全側に倒して判定する。ボタンウィジェットは PostMessage のクリックを無視し、
        // 描画領域のウィジェットは受け付けるが、GTK ウィンドウ全体で一つの HWND を使うため、
        // HWND 単位では区別できない。そこでマウスクリック全般を対象にする。キャンバスでの
        // ドラッグは実際には機能するので、クリックのエラーがドラッグを妨げる要因でなかった場合、
        // 呼び出し元はドラッグの経路で delivery_mode を「background」と明示して再試行できる。
        return matches!(kind, MouseClick);
    }
    if is_vcl_target_window(hwnd) {
        // VCL (LibreOffice / OpenOffice family) routes accelerator keys
        // through TranslateAccelerator, which reads `GetKeyState`.
        // PostMessage(WM_KEYDOWN) delivers the key but does NOT update
        // GetKeyState, so single-key dialog accelerators (Y/N for
        // confirmations, Esc / Enter / Tab) and modifier combos (Ctrl+S,
        // Alt+F4) silently fail. Plain WM_CHAR text input through the
        // document widgets still works (verified end-to-end against
        // Writer's main editing area). Flag the keystroke-class events
        // so delivery_mode:"background" surfaces a structured error instead
        // of pretending to succeed.
        // VCL（LibreOffice、OpenOffice 系）は `GetKeyState` を参照する TranslateAccelerator で
        // アクセラレーターキーを処理する。PostMessage(WM_KEYDOWN) はキーを
        // 届けても GetKeyState を更新しないため、ダイアログの単一キーのアクセラレーター
        // （確認の Y/N、Esc、Enter、Tab）や修飾キーとの組み合わせ（Ctrl+S、Alt+F4）は
        // 通知なしに失敗する。文書ウィジェットへの通常の WM_CHAR 入力は動作し、
        // Writer の主編集領域で一連の動作を確認済み。キー操作のイベントを対象として、
        // delivery_mode が「background」の場合は見かけの成功ではなく構造化エラーを返す。
        return matches!(kind, Keystroke | KeyCombo);
    }
    false
}

// 【補足】WPF 用の判定を純粋関数として分離したもの（テストしやすくするため）。
// ポインター系は常に拒否、キー系は対象が前面でないときだけ拒否、文字入力とスクロールは許可。
fn wpf_drops_event(kind: EventKind, target_is_foreground: bool) -> bool {
    matches!(kind, EventKind::MouseClick | EventKind::MouseMove)
        || (!target_is_foreground && matches!(kind, EventKind::Keystroke | EventKind::KeyCombo))
}

// 【補足】対象ウィンドウのルート（GA_ROOT = トップレベル祖先）が現在の前面ウィンドウのルートと同じか。
// 子ウィンドウの HWND が渡されても正しく判定できるようにルート同士で比較している。
fn target_is_foreground(hwnd: u64) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetForegroundWindow, GA_ROOT};
    if hwnd == 0 {
        return false;
    }
    unsafe {
        let target = GetAncestor(HWND(hwnd as *mut _), GA_ROOT);
        let foreground = GetForegroundWindow();
        let foreground_root = GetAncestor(foreground, GA_ROOT);
        !target.0.is_null() && target == foreground_root
    }
}

/// Detect LibreOffice / OpenOffice (VCL framework) windows.
///
/// VCL on Windows registers window classes with a `SAL` prefix (StarOffice's
/// "Service Abstraction Layer"): `SALFRAME` (top-level), `SALSUBFRAME`
/// (dialogs / popups), `SALOBJECT` (embedded), `SALMENU` (menu host),
/// `SALTMPSUBFRAME` (transient). The `SAL` prefix is unique enough to
/// match by leading characters.
///
/// LibreOffice や OpenOffice（VCL フレームワーク）のウィンドウを検出する。
///
/// Windows 版 VCL は StarOffice の「Service Abstraction Layer」に由来する `SAL` 接頭辞の
/// ウィンドウクラスを登録する。`SALFRAME` はトップレベル、`SALSUBFRAME` は
/// ダイアログやポップアップ、`SALOBJECT` は埋め込み、`SALMENU` はメニューホスト、
/// `SALTMPSUBFRAME` は一時ウィンドウを表す。`SAL` は先頭の文字で判定するのに十分特徴的である。
pub fn is_vcl_target_window(hwnd: u64) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::GetClassNameW;
    if hwnd == 0 {
        return false;
    }
    let mut buf = [0u16; 64];
    let n = unsafe { GetClassNameW(HWND(hwnd as *mut _), &mut buf) };
    if n <= 0 {
        return false;
    }
    let class = String::from_utf16_lossy(&buf[..n as usize]);
    class.starts_with("SAL")
}

/// Detect WPF top-level windows. WPF hosts its visual tree in an HWND whose
/// class is `HwndWrapper[<module>;;<guid>]`. WPF TextBoxes consume only real
/// keyboard input routed through WPF's input manager, so a posted `WM_CHAR`
/// (the `post_type_text` path) is silently dropped — so in background, type_text
/// with no element_index returns `background_unavailable` (escalate to
/// `delivery_mode:"foreground"`); with an element_index it uses UIA ValuePattern.
///
/// WPF のトップレベルウィンドウを検出する。WPF のビジュアルツリーはクラス名が
/// `HwndWrapper[<module>;;<guid>]` の HWND に置かれる。WPF の TextBox は入力マネージャー経由の
/// 実際のキー入力だけを処理し、送信した `WM_CHAR`（`post_type_text` の経路）は通知なし
/// に破棄する。このため、バックグラウンドの type_text で element_index を指定しない場合
/// は `background_unavailable` を返し、必要なら `delivery_mode:"foreground"` に
/// 切り替える。element_index がある場合は UIA ValuePattern を使う。
pub fn is_wpf_target_window(hwnd: u64) -> bool {
    read_class_name(hwnd).starts_with("HwndWrapper")
}

/// Detect Tk/Tkinter top-level windows. Tk registers this stable class name
/// for its root and child toplevels on Windows.
///
/// Tk/Tkinter のトップレベルウィンドウを検出する。Windows で Tk は
/// ルートと子のトップレベルにこの安定したクラス名を登録する。
pub fn is_tk_target_window(hwnd: u64) -> bool {
    is_tk_class_name(&read_class_name(hwnd))
}

// 【補足】クラス名の判定部分だけを切り出した純粋関数（テスト用）。"TkTopLevel" 完全一致か "TkTopLevel." 始まり。
fn is_tk_class_name(class: &str) -> bool {
    class == "TkTopLevel" || class.starts_with("TkTopLevel.")
}

/// Detect WinUI3 / Windows-App-SDK desktop top-level windows. The frame is a
/// Win32 HWND of class `WinUIDesktopWin32WindowClass`, but — unlike WPF — that
/// frame does NOT host the visual tree or consume pointer input. The XAML
/// content renders into a child *content island* (DirectComposition / a
/// `Microsoft.UI.Content.DesktopChildSiteBridge` HWND) whose input stack only
/// processes real pointer input off the system input queue — it ignores both
/// posted `WM_*BUTTON` messages AND the synthetic pen/touch injector (the
/// latter additionally click-activates the frame: measured 8/8 foreground
/// steals). The only background-safe actuator that lands on a WinUI3 element is
/// a UIA pattern call (see `winui3_uia_multi_invoke` in the tools layer), and
/// that has no right-click / drag analogue — so those gestures cannot both land
/// and hold the no-foreground contract and surface a structured
/// `background_unavailable` error instead.
///
/// WinUI3 または Windows App SDK のデスクトップのトップレベルウィンドウを検出する。
/// フレームはクラス `WinUIDesktopWin32WindowClass` の Win32 HWND だが、WPF と
/// 異なりビジュアルツリーを保持せず、ポインター入力も受け取らない。XAML の内容は子の
/// コンテンツアイランド（DirectComposition または `Microsoft.UI.Content.DesktopChildSiteBridge`
/// の HWND）に描画される。ここではシステム入力キューから来る実際のポインター入力だけ
/// が処理され、送信された `WM_*BUTTON` と合成ペン・タッチの入力はいずれも無視される。
/// 後者はさらにクリックでフレームをアクティブにし、実測で8回中8回フォアグラウンドを
/// 奪った。バックグラウンドのまま WinUI3 要素に届くのは UIA パターン呼び出し
/// （ツール層の `winui3_uia_multi_invoke` を参照）だけで、右クリックやドラッグに
/// 相当する方法はない。このため、これらのジェスチャーでは配送とフォアグラウンド維持を
/// 両立できず、代わりに構造化した `background_unavailable` エラーを返す。
pub fn is_winui3_target_window(hwnd: u64) -> bool {
    read_class_name(hwnd) == "WinUIDesktopWin32WindowClass"
}

/// Detect GTK/GDK top-level windows.
///
/// GTK 3 on Windows uses class `gdkWindowToplevel`; GTK 4 uses
/// `gdkSurfaceToplevel`. Match by prefix in case future GTK versions
/// append a suffix the way Chromium does (`Chrome_WidgetWin_0` /
/// `Chrome_WidgetWin_1`).
///
/// GTK または GDK のトップレベルウィンドウを検出する。
///
/// Windows 版 GTK 3 のクラスは `gdkWindowToplevel`、GTK 4 は `gdkSurfaceToplevel`。
/// Chromium の `Chrome_WidgetWin_0` や `Chrome_WidgetWin_1` と同じように
/// 将来の GTK が接尾辞を付ける可能性を考え、前方一致で判定する。
pub fn is_gtk_target_window(hwnd: u64) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::GetClassNameW;
    if hwnd == 0 {
        return false;
    }
    let mut buf = [0u16; 64];
    let n = unsafe { GetClassNameW(HWND(hwnd as *mut _), &mut buf) };
    if n <= 0 {
        return false;
    }
    let class = String::from_utf16_lossy(&buf[..n as usize]);
    class.starts_with("gdkWindow") || class.starts_with("gdkSurface")
}

/// Read a window's class name into an owned String. Best-effort; returns
/// `"<unknown>"` on any failure so it can drop straight into a diagnostic.
///
/// ウィンドウのクラス名を所有権のある String に読み取る。取得を
/// 試み、失敗時にはそのまま診断に使える `"<unknown>"` を返す。
pub fn read_class_name(hwnd: u64) -> String {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::GetClassNameW;
    if hwnd == 0 {
        return "<unknown>".into();
    }
    let mut buf = [0u16; 256];
    let n = unsafe { GetClassNameW(HWND(hwnd as *mut _), &mut buf) };
    if n <= 0 {
        return "<unknown>".into();
    }
    String::from_utf16_lossy(&buf[..n as usize])
}

/// Build the structured `background_unavailable` error returned when
/// `delivery_mode:"background"` would silently drop.
///
/// `delivery_mode:"background"` で入力が通知なしに破棄される場合に
/// 返す、構造化した `background_unavailable` エラーを組み立てる。
pub fn background_unavailable_error(
    hwnd: u64,
    kind: EventKind,
) -> cua_driver_core::protocol::ToolResult {
    let class = read_class_name(hwnd);
    let text = format!(
        "Background delivery is not available for target window class \
         '{class}' on this event kind ({}). Retry this action with \
         delivery_mode:\"foreground\"; Cua Driver will activate the target for \
         the action and restore the previous foreground afterward.",
        kind.name()
    );
    cua_driver_core::protocol::ToolResult::error(text).with_structured(serde_json::json!({
        "code": "background_unavailable",
        "sent": false,
        "target_class": class,
        "event_kind": kind.name(),
        "suggestion": "Retry this action with delivery_mode:\"foreground\".",
        // Windows analog of the macOS escalation signal: this surface drops
        // background input, so the deliberate next rung is foreground delivery.
        // macOS の、次の経路を明示的に選ぶよう促す通知に相当する Windows の処理。この画面では
        // バックグラウンド入力が破棄されるため、次に選べる手段はフォアグラウンドでの配送である。
        "escalation": {
            "recommended": "foreground",
            "reason": "background input is dropped by this surface; retry this \
                       action with delivery_mode:\"foreground\".",
        },
    }))
}

/// Build a structured background refusal while preserving the concrete
/// actuator failure. This is used after a background coordinate-injection
/// fallback was attempted and failed, so callers can distinguish a true
/// occlusion miss from a generic class-level refusal.
///
/// バックグラウンド操作に対する構造化した拒否を、実際に使用した入力手段の
/// 失敗理由を残して組み立てる。バックグラウンドで座標指定の代替経路を試し
/// て失敗した後に使用する。呼び出し元は、実際にウィンドウが隠れて操作が
/// 届かなかった場合と、クラス全般を対象に拒否した場合を区別できる。
pub fn background_unavailable_error_with_cause(
    hwnd: u64,
    kind: EventKind,
    cause: impl Into<String>,
) -> cua_driver_core::protocol::ToolResult {
    // 【補足】原因文字列からエラーコードを分類する:
    //   "occluded" を含む → background_occluded（他ウィンドウに隠れて届かなかった）
    //   "uipi" / "higher-integrity" → background_uipi_blocked（権限差で遮断）
    //   それ以外 → background_unavailable。
    // 事前判定の拒否と違い、実際に送信を試みた後なので `sent: true`（入力が届いた可能性あり）とし、
    // 再試行の前に画面を観察するよう促す（二重入力を避けるため）。
    let class = read_class_name(hwnd);
    let cause = cause.into();
    let cause_lower = cause.to_ascii_lowercase();
    let code = if cause_lower.contains("occluded") {
        "background_occluded"
    } else if cause_lower.contains("uipi") || cause_lower.contains("higher-integrity") {
        "background_uipi_blocked"
    } else {
        "background_unavailable"
    };
    let text = format!(
        "Background actuator failed for target window class '{class}' on {}: {cause}. Input may have been sent. Observe before deciding on another action.",
        kind.name()
    );
    cua_driver_core::protocol::ToolResult::error(text).with_structured(serde_json::json!({
        "code": code,
        "sent": true,
        "target_class": class,
        "event_kind": kind.name(),
        "cause": cause,
        "suggestion": "Input may have been sent. Observe before retrying.",

    }))
}

// 【補足】テストの狙い:
// - Tk / WPF の判定関数が対象クラス・イベントを正しく分類すること。
// - delivery_mode の解析が大文字小文字を無視し、不明値・欠落・旧 "auto" を Background に倒すこと（前面化しない保証）。
// - スキーマ説明文とエラー文が「同じ操作を foreground で再実行」を勧め、廃止済みの bring_to_front を案内しないこと。
// - 原因付きエラーが occluded / UIPI を専用コードに分類し、sent=true を返すこと。
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_tk_toplevel_classes_without_matching_unrelated_windows() {
        assert!(is_tk_class_name("TkTopLevel"));
        assert!(is_tk_class_name("TkTopLevel.1"));
        assert!(!is_tk_class_name("TkChild"));
        assert!(!is_tk_class_name("Chrome_WidgetWin_1"));
    }

    #[test]
    fn wpf_refuses_posted_pointer_and_keyboard_events() {
        assert!(wpf_drops_event(EventKind::MouseClick, true));
        assert!(wpf_drops_event(EventKind::MouseMove, true));
        assert!(wpf_drops_event(EventKind::Keystroke, false));
        assert!(wpf_drops_event(EventKind::KeyCombo, false));
        assert!(!wpf_drops_event(EventKind::Keystroke, true));
        assert!(!wpf_drops_event(EventKind::KeyCombo, true));
        assert!(!wpf_drops_event(EventKind::TextInput, false));
        assert!(!wpf_drops_event(EventKind::MouseScroll, false));
    }
    #[test]
    fn delivery_mode_parses_known_values() {
        let j = |s: &str| serde_json::json!({"delivery_mode": s});
        assert_eq!(
            DeliveryMode::from_args(&j("background")),
            DeliveryMode::Background
        );
        assert_eq!(
            DeliveryMode::from_args(&j("foreground")),
            DeliveryMode::Foreground
        );
        // Case-insensitive, matching macOS DeliveryMode::parse.
        // macOS の DeliveryMode::parse と同様、大文字・小文字を区別しない。
        assert_eq!(
            DeliveryMode::from_args(&j("Foreground")),
            DeliveryMode::Foreground
        );
    }

    #[test]
    fn delivery_mode_defaults_to_background() {
        // Missing field, garbage value, null, and the removed legacy "auto"
        // all resolve to Background. This is the cua-driver no-foreground-by-
        // default contract: an unrecognised value never silently fronts.
        // フィールドの欠落、不正な値、null、廃止した旧「auto」はすべて Background に
        // なる。既定で前面に出さないという cua-driver の取り決めどおり、
        // 認識できない値でウィンドウが暗黙に前面に出ることはない。
        assert_eq!(
            DeliveryMode::from_args(&serde_json::json!({})),
            DeliveryMode::Background
        );
        assert_eq!(
            DeliveryMode::from_args(&serde_json::json!({"delivery_mode": "garbage"})),
            DeliveryMode::Background
        );
        assert_eq!(
            DeliveryMode::from_args(&serde_json::json!({"delivery_mode": "auto"})),
            DeliveryMode::Background
        );
        assert_eq!(
            DeliveryMode::from_args(&serde_json::json!({"delivery_mode": null})),
            DeliveryMode::Background
        );
    }

    #[test]
    fn delivery_mode_schema_keeps_persistent_activation_out_of_the_input_ladder() {
        let schema = delivery_mode_schema();
        let description = schema["description"]
            .as_str()
            .expect("delivery_mode description");
        assert!(description.contains("Only THEN re-issue the same action with 'foreground'"));
        assert!(!description.contains("bring_to_front"));
    }

    #[test]
    fn background_unavailable_prefers_action_scoped_foreground_delivery() {
        let result = background_unavailable_error(0, EventKind::MouseClick);
        let structured = result.structured_content.as_ref().expect("structured");
        let text = match &result.content[0] {
            cua_driver_core::protocol::Content::Text { text, .. } => text,
            _ => panic!("expected text content"),
        };

        assert!(text.contains("Retry this action with delivery_mode:\"foreground\""));
        assert!(!text.contains("bring_to_front"));
        assert_eq!(
            structured["suggestion"].as_str(),
            Some("Retry this action with delivery_mode:\"foreground\".")
        );
        assert_eq!(
            structured["escalation"]["recommended"].as_str(),
            Some("foreground")
        );
        assert!(!structured["escalation"]["reason"]
            .as_str()
            .unwrap_or_default()
            .contains("bring_to_front"));
    }

    #[test]
    fn background_unavailable_with_cause_preserves_actuator_failure() {
        let result = background_unavailable_error_with_cause(
            0,
            EventKind::MouseClick,
            "target point is occluded by another window",
        );
        let structured = result.structured_content.as_ref().expect("structured");
        assert_eq!(result.is_error, Some(true));
        assert_eq!(structured["code"].as_str(), Some("background_occluded"));
        assert_eq!(structured["event_kind"].as_str(), Some("mouse_click"));
        assert!(structured["cause"]
            .as_str()
            .unwrap_or_default()
            .contains("occluded"));

        let text = match &result.content[0] {
            cua_driver_core::protocol::Content::Text { text, .. } => text,
            _ => panic!("expected text content"),
        };
        assert!(text.contains("occluded"), "result text lost cause: {text}");
        assert!(!text.contains("Retry this action"));
        assert_eq!(structured["sent"], true);
        assert!(!text.contains("bring_to_front"));
        assert!(!structured["suggestion"]
            .as_str()
            .unwrap_or_default()
            .contains("bring_to_front"));

        let uipi = background_unavailable_error_with_cause(
            0,
            EventKind::MouseClick,
            "blocked by UIPI higher-integrity target",
        );
        assert_eq!(
            uipi.structured_content
                .as_ref()
                .and_then(|v| v["code"].as_str()),
            Some("background_uipi_blocked")
        );
    }
}
