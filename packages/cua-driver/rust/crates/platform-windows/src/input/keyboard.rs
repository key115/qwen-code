//! Background keyboard injection via PostMessage.
//!
//! WM_CHAR — posts a character code; simpler and more reliable for text entry.
//! WM_KEYDOWN/WM_KEYUP — used for non-printable keys (Enter, Tab, arrows, F-keys, etc.)
//!
//! All messages are posted async (PostMessageW), so they do NOT steal focus.
//!
//! Modern XAML / WinUI3 / UWP targets reject PostMessage-based keyboard
//! injection because their CoreInput dispatcher only consumes events from
//! the system input queue, not posted messages. This module exposes
//! [`is_xaml_host_hwnd`] so callers (e.g. the `type_text` tool) can route
//! around the PostMessage path for those targets — see CUA-543 and
//! `tools::impl_::TypeTextTool` for the routing logic. The actual UIA
//! `ValuePattern.SetValue` injection lives in the tools layer alongside
//! the existing `set_value` tool; this module deliberately stays
//! Win32-only so the unit tests don't depend on UIA initialisation.
//!
//! PostMessage による、バックグラウンドへのキー入力。
//!
//! WM_CHAR は文字コードを送り、テキスト入力には単純で信頼性が高い。WM_KEYDOWN と WM_KEYUP は
//! Enter、Tab、矢印、ファンクションキーなど、表示可能な文字に対応しないキーに使う。
//!
//! メッセージはすべて PostMessageW で非同期に送るため、フォーカスを奪わない。
//!
//! 現行の XAML、WinUI3、UWP は CoreInput ディスパッチャーがシステム入力キューのイベントだけ
//! を処理し、ポストされたメッセージは処理しないため、PostMessage によるキー入力を
//! 受け付けない。そこで [`is_xaml_host_hwnd`] を公開し、`type_text` などの
//! 呼び出し元がこうした対象に別の入力経路を選べるようにする。振り分けは CUA-543
//! と `tools::impl_::TypeTextTool` を参照。UIA の `ValuePattern.SetValue` を
//! 実際に使う処理は、既存の `set_value` と同じツール層にある。このモジュールは
//! 意図的に Win32 だけを使い、単体テストが UIA の初期化に依存しないようにする。

// 【補足】このファイルの役割:
// - キーボード入力の 2 系統を提供する。
//   (a) 背面配送: `post_char` / `post_type_text*` / `post_key` が PostMessageW で WM_CHAR / WM_KEYDOWN を送る。
//   (b) 前面配送: `send_key_synthesized*` / `send_text_synthesized*` が対象を一時的に前面化し SendInput を使う。
// - 呼び出し元は platform-windows/src/tools/impl_.rs の type_text / press_key / hotkey ツール
//   （delivery.rs の DeliveryMode で (a)/(b) を選ぶ）。mouse.rs も修飾キー保持に `modifier_hold_inputs` を使う。
// - 前面配送の中核は `with_confirmed_foreground`: 前面化を「確認」してから入力し、終わったら元の前面へ戻す。
//   入力が対象に読まれたことは「確認用キー（sentinel）」のトグル状態で検証する（後述）。
// - user_input.rs と連携し、人間が物理入力をしたら即座に送信を止める。
use anyhow::{bail, Result};
use std::thread::sleep;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, TRUE, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    MapVirtualKeyW, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, KEYEVENTF_UNICODE, MAPVK_VK_TO_VSC,
    VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, GetClassNameW, GetGUIThreadInfo, GetParent, GetWindowThreadProcessId,
    IsChild, PostMessageW, GUITHREADINFO, WM_CHAR, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN,
    WM_SYSKEYUP,
};

// ── XAML / UWP host detection ────────────────────────────────────────────────
//
// Two routing signals, OR'd:
//   1. Top-level window class name matches a known XAML host class.
//   2. Owning process .exe basename matches a known XAML-hosted .exe.
//
// The EXE-basename signal is the more reliable of the two: cross-session
// `GetClassNameW` can return nothing, and modern apps like Win 11 Notepad
// keep the legacy `"Notepad"` window class even though they render XAML
// underneath. Diagnostic data captured by `tools::DebugWindowInfoTool`
// (see CUA-543) confirms `notepad.exe` is the reliable signal for modern
// Notepad; class name is not.
// XAML または UWP のホストの検出。
//
// 経路選択では、次の二条件の少なくとも一方が成立するかを調べる。
// 1. トップレベルウィンドウのクラス名が既知の XAML ホストクラスと一致する。
// 2. 所有プロセスの .exe のベース名が、XAML をホストする既知の .exe と一致する。
//
// 二つのうち、より信頼できるのは EXE のベース名である。セッションをまたぐと `GetClassNameW` が
// 何も返さないことがあるうえ、Windows 11 のメモ帳のような新しいアプリは、
// 描画に XAML を使っていても従来の `"Notepad"` ウィンドウクラスを保持している。
// `tools::DebugWindowInfoTool` が取得した診断データ（CUA-543 参照）から、
// 新しいメモ帳の判定にはクラス名より `notepad.exe` が信頼できると確認した。

const XAML_HOST_CLASSES: &[&str] = &[
    "ApplicationFrameWindow",
    "WinUIDesktopWin32WindowClass",
    "Windows.UI.Core.CoreWindow",
    "Microsoft.UI.Content.DesktopChildSiteBridge",
];

const XAML_HOST_EXES: &[&str] = &[
    "notepad.exe",              // Win 11 modern Notepad (UWP-packaged) （Windows 11 の新しいメモ帳、UWP パッケージ）
    "calculatorapp.exe",        // UWP Calculator （UWP 版の電卓）
    "calc.exe",                 // some Win 11 builds expose the stub directly （Windows 11 の一部ビルドが直接公開するスタブ）
    "applicationframehost.exe", // generic UWP frame host （UWP 共通のフレームホスト）
    "photos.exe",               // UWP Photos （UWP 版のフォト）
    "systemsettings.exe",       // modern Settings （新しい「設定」アプリ）
];
// notepad.exe は Windows 11 の新しいメモ帳（UWP パッケージ）。
// calculatorapp.exe は UWP 版の電卓。
// calc.exe は Windows 11 の一部のビルドが直接公開するスタブ。
// applicationframehost.exe は UWP 共通のフレームホスト。
// photos.exe は UWP 版のフォト。
// systemsettings.exe は新しい「設定」アプリ。

// 【補足】HWND のウィンドウクラス名を取得する（失敗時 None）。is_xaml_host_hwnd の判定 1 に使う。
fn class_name(hwnd: HWND) -> Option<String> {
    let mut buf = [0u16; 256];
    let n = unsafe { GetClassNameW(hwnd, &mut buf) };
    if n <= 0 {
        None
    } else {
        Some(String::from_utf16_lossy(&buf[..n as usize]))
    }
}

// 【補足】HWND を所有するプロセスの実行ファイル名（小文字、パスなし。例: "notepad.exe"）を返す。
// 手順: ウィンドウ → プロセス ID → OpenProcess（最小権限）→ QueryFullProcessImageNameW でフルパス取得
// → `\` か `/` で分割した最後の要素を小文字化。ハンドルは必ず CloseHandle する。
fn owning_exe_basename(hwnd: HWND) -> Option<String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let mut pid: u32 = 0;
    let tid = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    if tid == 0 || pid == 0 {
        return None;
    }
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut buf = [0u16; 1024];
    let mut len: u32 = buf.len() as u32;
    let result = unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            windows::core::PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
    };
    let _ = unsafe { CloseHandle(handle) };
    if result.is_err() || len == 0 {
        return None;
    }
    let path = String::from_utf16_lossy(&buf[..len as usize]);
    let name = path
        .rsplit(|c: char| c == '\\' || c == '/')
        .next()
        .unwrap_or(&path)
        .to_ascii_lowercase();
    Some(name)
}

/// `true` iff the given HWND should bypass the PostMessage keyboard
/// path and route through UIA patterns (or another non-PostMessage
/// mechanism). See module docs + CUA-543 for the routing rationale.
///
/// 指定の HWND で、PostMessage のキー入力経路の代わりに UIA パターンなどを
/// 使うべき場合に限り `true`。経路選択の理由はモジュール文書と CUA-543 を参照。
pub fn is_xaml_host_hwnd(hwnd: u64) -> bool {
    let h = HWND(hwnd as *mut _);
    if let Some(cls) = class_name(h) {
        if XAML_HOST_CLASSES.iter().any(|known| cls == *known) {
            return true;
        }
    }
    if let Some(exe) = owning_exe_basename(h) {
        if XAML_HOST_EXES.iter().any(|known| exe == *known) {
            return true;
        }
    }
    false
}

// 【補足】キーの押下と解放の間、および文字と文字の間に入れる基本の待ち時間（ミリ秒）。
// 対象アプリのメッセージループが処理する猶予を与えるためのもの。
const KEY_DELAY_MS: u64 = 4;

/// If any UI thread under the target has a focused child window that's a
/// descendant of `parent`, return that child. Otherwise `None`. Used to retarget
/// `PostMessage(WM_CHAR/WM_KEYDOWN)` from the top-level frame to the actual
/// editor control (Scintilla in Notepad++, RichEdit in WordPad, etc.) —
/// top-level WindowProcs don't forward keyboard messages to embedded editors
/// automatically, so without this drill-down `type_text` silently no-ops
/// against any app that puts its text surface in a child HWND.
///
/// Embedded renderers such as WebView2 may put their focused child on a
/// different UI thread from the native top-level frame. Enumerating descendant
/// thread ids is therefore required; checking only the frame thread queues the
/// message successfully but leaves the renderer untouched. More than one of
/// those threads can retain a focused HWND, so choose the deepest focused
/// descendant rather than whichever thread happens to enumerate first.
///
/// 対象配下の UI スレッドのいずれかで、`parent` の子孫に当たる子ウィンドウがフォーカスを
/// 持っていれば、そのウィンドウを返す。なければ `None`。`PostMessage(WM_CHAR/WM_KEYDOWN)` の
/// 送信先をトップレベルのフレームから、Notepad++ の Scintilla や WordPad の RichEdit など、
/// 実際の編集コントロールに変更するために使う。通常のトップレベル WindowProc は
/// キーのメッセージを編集用の子ウィンドウに自動転送しないため、この探索がないと
/// テキスト部分が子 HWND にあるアプリでは `type_text` が何も入力しないまま終わる。
///
/// WebView2 などの埋め込みレンダラーでは、フォーカス中の子ウィンドウがネイティブの
/// トップレベルフレームと別の UI スレッドにある場合がある。したがって子孫の
/// スレッド ID を列挙する必要がある。フレームのスレッドだけを見ると、メッセージは
/// キューに入ってもレンダラーに届かない。複数のスレッドがそれぞれフォーカス中の HWND を
/// 持ち得るので、列挙順の先頭ではなく、子孫のうちフォーカス中で最も深いものを選ぶ。
///
/// 【補足】手順:
///   1. 親ウィンドウのスレッド ID と、EnumChildWindows で子孫ウィンドウを持つ全スレッド ID を集める。
///   2. 各スレッドについて GetGUIThreadInfo でフォーカス中の HWND（hwndFocus）を取得。
///   3. それが `parent` の子孫なら、GetParent をたどって深さを数える（最大 64 段で打ち切り）。
///   4. 最も深いものを採用する。
/// `collect_thread` は EnumChildWindows に渡すコールバックで、LPARAM 経由で Vec のポインタを受け取る
/// （C 関数ポインタにクロージャを渡せないため、Java の匿名クラスのような捕捉はできない）。
fn focused_descendant(parent: HWND) -> Option<HWND> {
    if parent.0.is_null() {
        return None;
    }
    let parent_thread = unsafe { GetWindowThreadProcessId(parent, None) };
    if parent_thread == 0 {
        return None;
    }

    unsafe extern "system" fn collect_thread(child: HWND, lparam: LPARAM) -> BOOL {
        let threads = &mut *(lparam.0 as *mut Vec<u32>);
        let thread = GetWindowThreadProcessId(child, None);
        if thread != 0 && !threads.contains(&thread) {
            threads.push(thread);
        }
        TRUE
    }

    let mut target_threads = vec![parent_thread];
    unsafe {
        let _ = EnumChildWindows(
            parent,
            Some(collect_thread),
            LPARAM(&mut target_threads as *mut Vec<u32> as isize),
        );
    }
    let mut best: Option<(usize, HWND)> = None;
    for target_thread in target_threads {
        let mut info = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        if unsafe { GetGUIThreadInfo(target_thread, &mut info) }.is_err() {
            continue;
        }
        let focused = info.hwndFocus;
        if focused.0.is_null()
            || focused == parent
            || !unsafe { IsChild(parent, focused) }.as_bool()
        {
            continue;
        }

        let mut depth = 0usize;
        let mut current = focused;
        while current != parent && depth < 64 {
            let Ok(next) = (unsafe { GetParent(current) }) else {
                break;
            };
            if next.0.is_null() {
                break;
            }
            depth += 1;
            current = next;
        }
        if current == parent && best.as_ref().map_or(true, |(d, _)| depth > *d) {
            best = Some((depth, focused));
        }
    }
    best.map(|(_, focused)| focused)
}

/// Wait for an element-focused embedded renderer to expose its child HWND.
/// UIA SetFocus can complete before WebView2 updates GUITHREADINFO; polling the
/// observable focus target avoids posting the key to the native frame in that
/// short interval.
///
/// 要素にフォーカスを移した埋め込みレンダラーが、子 HWND を公開するまで待つ。
/// UIA の SetFocus は WebView2 が GUITHREADINFO を更新するより先に完了し得るので、実際に
/// 観測できるフォーカス先を一定間隔で調べ、その短い間にネイティブのフレームへキーを送るのを防ぐ。
pub fn wait_for_focused_descendant(hwnd: u64, timeout: Duration) -> Option<u64> {
    let parent = HWND(hwnd as *mut _);
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(target) = focused_descendant(parent) {
            return Some(target.0 as usize as u64);
        }
        if Instant::now() >= deadline {
            return None;
        }
        sleep(Duration::from_millis(10));
    }
}

/// Post a Unicode character as WM_CHAR.
///
/// Unicode の1文字を WM_CHAR として送る。
pub fn post_char(hwnd: u64, ch: char) -> Result<()> {
    if let Some(msg) = crate::input::post_message_blocked_by_uipi(hwnd) {
        anyhow::bail!(msg);
    }
    // Retarget to the focused child if any — top-level WindowProcs typically
    // don't forward WM_CHAR to embedded editor children (Scintilla, RichEdit).
    // フォーカス中の子があればそこへ送り直す。通常、トップレベル WindowProc は
    // Scintilla や RichEdit などの埋め込みエディターの子に WM_CHAR を転送しない。
    let h_parent = HWND(hwnd as *mut _);
    let h = focused_descendant(h_parent).unwrap_or(h_parent);
    let code = ch as u32 as usize;
    unsafe {
        PostMessageW(h, WM_CHAR, WPARAM(code), LPARAM(1))?;
    }
    Ok(())
}

/// Post `\n` (or `\r`, or `\r\n`) as a real Enter keystroke pair —
/// WM_KEYDOWN/WM_KEYUP(VK_RETURN) — to the focused child `h`.
///
/// Why a keystroke and not WM_CHAR(0x0A) or WM_CHAR(0x0D): standard Win32
/// edit controls accept `WM_CHAR(0x0D)` (carriage return) and insert a
/// newline; richer controls (LibreOffice's VCL edit, modern WPF/WinForms,
/// Scintilla) ignore `0x0A` outright and only sometimes accept `0x0D`.
/// A real `WM_KEYDOWN(VK_RETURN)` is the universally-honoured "Enter
/// pressed" signal — it produces a paragraph break in word processors,
/// activates the default button in dialogs, and submits forms in browsers.
/// The previous `WM_CHAR(0x0A)`-as-newline path silently joined every
/// line of multi-line `type_text` input into a single run (visible in the
/// LibreOffice Writer ode-to-a-background-cursor screenshot).
///
/// `\n`、`\r`、`\r\n` の改行を、フォーカス中の子 `h` に対する
/// 実際の Enter の組（WM_KEYDOWN と WM_KEYUP の VK_RETURN）として送る。
///
/// WM_CHAR(0x0A) や WM_CHAR(0x0D) でなくキー操作を使う理由。標準の Win32 入力コントロールは
/// `WM_CHAR(0x0D)`（復帰）を受け付け改行を挿入するが、LibreOffice の VCL エディター、
/// 現在の WPF や WinForms、Scintilla といった高機能なコントロールは `0x0A` を一切受け付けず、
/// `0x0D` も一部の場合しか受け付けない。実際の `WM_KEYDOWN(VK_RETURN)` なら Enter が
/// 押されたことを広く認識でき、ワープロでは改段落、ダイアログでは既定ボタンの実行、
/// ブラウザーではフォーム送信になる。従来は改行に `WM_CHAR(0x0A)` を使ったため、
/// 複数行の `type_text` 入力が暗黙に1行につながっていた。LibreOffice Writer の
/// 「ode-to-a-background-cursor」のスクリーンショットで確認できる。
///
/// 【補足】LPARAM のビット構成: 0-15 ビット=反復回数(1)、16-23=スキャンコード、
/// 30=直前のキー状態（離すとき 1）、31=遷移状態（離すとき 1）。
unsafe fn post_enter_keystroke(h: HWND) -> Result<()> {
    let vk = windows::Win32::UI::Input::KeyboardAndMouse::VK_RETURN;
    let scan = MapVirtualKeyW(vk.0 as u32, MAPVK_VK_TO_VSC);
    let lp_down = 1u32 | (scan << 16);
    let lp_up = lp_down | (1u32 << 30) | (1u32 << 31);
    PostMessageW(
        h,
        WM_KEYDOWN,
        WPARAM(vk.0 as usize),
        LPARAM(lp_down as isize),
    )?;
    // Hold time between KEYDOWN and KEYUP — matches `post_key`'s pattern and
    // gives the target's message loop time to TranslateMessage the KEYDOWN
    // (which synthesizes WM_CHAR(0x0D)) and DispatchMessage the paragraph
    // break before the KEYUP arrives. Without this gap, LibreOffice Writer
    // intermittently produced a double paragraph break AND dropped the
    // next character — visible in the "ABC\nDEF\nGHI" repro as "ABC / DEF /
    // (gap) / HI".
    // KEYDOWN と KEYUP の間でキーを押したままにする時間は `post_key` と同じ。先に
    // 対象のメッセージループが KEYDOWN を TranslateMessage で処理して WM_CHAR(0x0D) を
    // 生成し、DispatchMessage で改段落を届けてから KEYUP が到着できるようにする。
    // この間隔がないと、LibreOffice Writer はときどき二重に改段落し、その次の
    // 文字まで落としていた。原文の3行の例では G が消え、空の段落が入っている。
    sleep(Duration::from_millis(KEY_DELAY_MS));
    PostMessageW(h, WM_KEYUP, WPARAM(vk.0 as usize), LPARAM(lp_up as isize))?;
    Ok(())
}

/// Post all characters in a string as WM_CHAR messages with inter-key delay.
///
/// Line breaks (`\n`, `\r`, or `\r\n`) are emitted as Enter keystrokes
/// (see [`post_enter_keystroke`]) instead of literal `WM_CHAR(0x0A/0x0D)`,
/// which most rich-text Win32 controls drop.
///
/// 文字列の各文字を、キーの間に待機時間を挟みながら WM_CHAR メッセージとして送る。
///
/// 改行（`\n`、`\r`、`\r\n`）は Enter のキー操作として送る
/// （[`post_enter_keystroke`] を参照）。多くの Win32 のリッチテキストコントロールが
/// 破棄する `WM_CHAR(0x0A/0x0D)` をそのまま送ることはしない。
pub fn post_type_text(hwnd: u64, text: &str) -> Result<()> {
    post_type_text_with_delay(hwnd, text, 0)
}

/// Post all characters in `text` as WM_CHAR messages with a configurable
/// inter-character delay (on top of the baseline KEY_DELAY_MS gap).
///
/// Line breaks (`\n`, `\r`, or `\r\n`) are emitted as Enter keystrokes
/// (see [`post_enter_keystroke`]) — see the LibreOffice screenshot in
/// the PR description for the bug this fixes.
///
/// `text` のすべての文字を WM_CHAR で送る。既定の KEY_DELAY_MS の
/// 間隔に加えて、文字ごとの待機時間を設定できる。
///
/// 改行（`\n`、`\r`、`\r\n`）は Enter のキー操作として
/// 送る（[`post_enter_keystroke`] を参照）。これで解消する不具合は PR の
/// 説明にある LibreOffice のスクリーンショットで確認できる。
pub fn post_type_text_with_delay(hwnd: u64, text: &str, inter_char_ms: u64) -> Result<()> {
    if let Some(msg) = crate::input::post_message_blocked_by_uipi(hwnd) {
        anyhow::bail!(msg);
    }
    let h_parent = HWND(hwnd as *mut _);
    // Resolve focused-child once at entry — re-querying per-character would
    // race with text-insertion side effects on the focus.
    // 処理の最初に一度だけフォーカス中の子を解決する。1文字ごとに
    // 再度調べると、テキスト挿入に伴うフォーカスの変化と競合してしまう。
    let h = focused_descendant(h_parent).unwrap_or(h_parent);

    let mut prev_was_cr = false;
    for ch in text.chars() {
        match ch {
            // `\r\n` (Windows-style line ending) → single Enter. The `\r`
            // does the Enter; the following `\n` is consumed silently.
            // Windows 形式の改行 `\r\n` は Enter 1回に対応させる。
            // `\r` で Enter を送り、後続の `\n` は何も送らずに読み飛ばす。
            '\n' if prev_was_cr => {
                prev_was_cr = false;
            }
            '\n' | '\r' => {
                unsafe {
                    post_enter_keystroke(h)?;
                }
                prev_was_cr = ch == '\r';
                // Extra settle after Enter — paragraph creation in rich
                // editors (VCL Writer, Scintilla, RichEdit) is heavier than
                // a single-character insert, so the baseline KEY_DELAY_MS +
                // inter_char_ms is not enough on slower hosts. The extra
                // 20 ms covers the queue drain without noticeably slowing
                // multi-line typing.
                // Enter の後はさらに待つ。VCL Writer、Scintilla、RichEdit のようなエディターの段落作成は
                // 1文字の挿入より負荷が高く、遅いホストでは通常の KEY_DELAY_MS と inter_char_ms の合計では
                // 足りない。20ミリ秒足すとキューを処理し終えられ、複数行の入力速度も目立って落ちない。
                sleep(Duration::from_millis(KEY_DELAY_MS + inter_char_ms + 20));
            }
            _ => {
                prev_was_cr = false;
                let code = ch as u32 as usize;
                unsafe {
                    PostMessageW(h, WM_CHAR, WPARAM(code), LPARAM(1))?;
                }
                sleep(Duration::from_millis(KEY_DELAY_MS + inter_char_ms));
            }
        }
    }
    Ok(())
}

/// Press a named key (and optional modifiers) via WM_KEYDOWN/WM_KEYUP.
///
/// WM_KEYDOWN と WM_KEYUP で、名前を指定したキーと、必要に応じて修飾キーを押す。
pub fn post_key(hwnd: u64, key: &str, modifiers: &[&str]) -> Result<()> {
    if let Some(msg) = crate::input::post_message_blocked_by_uipi(hwnd) {
        anyhow::bail!(msg);
    }
    let hwnd_win = HWND(hwnd as *mut _);
    // WebView2/Tauri keeps the editable renderer in a focused child HWND.
    // Posting only to the top-level frame reports success but never reaches
    // the renderer; mirror the WM_CHAR path and retarget to that child when
    // the target thread exposes one.
    // WebView2 や Tauri の編集用レンダラーはフォーカス中の子 HWND にある。
    // トップレベルフレームへだけ送ると成功は返ってもレンダラーに届かない。WM_CHAR の
    // 経路と同じく、対象スレッドがフォーカス中の子を公開していれば、そこを宛先にする。
    let target = focused_descendant(hwnd_win).unwrap_or(hwnd_win);
    let vk = key_name_to_vk(key)?;
    // 【補足】Alt を伴うキーは Windows では WM_SYSKEYDOWN/UP として届くので、メッセージ種別を切り替える。
    let has_alt = modifiers.iter().any(|m| *m == "alt" || *m == "menu");

    let scan = unsafe { MapVirtualKeyW(vk.0 as u32, MAPVK_VK_TO_VSC) };
    let repeat_lp = |scan: u32, extended: bool, key_up: bool| {
        let mut lp: u32 = 1; // repeat count
                             // キーの反復回数。
        lp |= scan << 16;
        if extended {
            lp |= 1 << 24;
        }
        if key_up {
            lp |= (1 << 30) | (1 << 31);
        }
        LPARAM(lp as isize)
    };

    let (down_msg, up_msg) = if has_alt {
        (WM_SYSKEYDOWN, WM_SYSKEYUP)
    } else {
        (WM_KEYDOWN, WM_KEYUP)
    };

    let mod_vks: Vec<VIRTUAL_KEY> = modifiers.iter().filter_map(|m| modifier_vk(m)).collect();

    unsafe {
        // Press modifiers.
        // 修飾キーを押す。
        for mvk in &mod_vks {
            let ms = MapVirtualKeyW(mvk.0 as u32, MAPVK_VK_TO_VSC);
            PostMessageW(
                target,
                down_msg,
                WPARAM(mvk.0 as usize),
                repeat_lp(ms, false, false),
            )?;
        }
        // Press key.
        // 対象のキーを押す。
        PostMessageW(
            target,
            down_msg,
            WPARAM(vk.0 as usize),
            repeat_lp(scan, is_extended(vk), false),
        )?;
        sleep(Duration::from_millis(KEY_DELAY_MS));
        // Release key.
        // 対象のキーを離す。
        PostMessageW(
            target,
            up_msg,
            WPARAM(vk.0 as usize),
            repeat_lp(scan, is_extended(vk), true),
        )?;
        // Release modifiers (reverse order).
        // 修飾キーを逆の順番で離す。
        for mvk in mod_vks.iter().rev() {
            let ms = MapVirtualKeyW(mvk.0 as u32, MAPVK_VK_TO_VSC);
            PostMessageW(
                target,
                up_msg,
                WPARAM(mvk.0 as usize),
                repeat_lp(ms, false, true),
            )?;
        }
    }
    Ok(())
}

/// Press `key` (with optional `modifiers`) via `SendInput` against the system
/// input queue, briefly focusing `hwnd` so the keystrokes land there.
///
/// Why this exists alongside `post_key`: `PostMessage(WM_KEYDOWN, VK_CONTROL)`
/// puts a message in the target's queue but does NOT update the system-wide
/// modifier state that apps poll via `GetKeyState` / `GetAsyncKeyState`. For
/// any Win32 app whose accelerator dispatcher uses `TranslateAccelerator` (which
/// is most native Win32 apps — LibreOffice, FAR, classic Notepad, etc.), the
/// shortcut never fires; the `s` arrives as plain text input.
///
/// `SendInput` puts the synthesized events on the **system input queue** —
/// the same queue `GetKeyState` reads from — so `Ctrl+S` is properly detected
/// as an accelerator. The trade-off is a brief foreground swap (focus theft),
/// which we mitigate by saving the previous foreground HWND and restoring it
/// after the keystrokes are flushed.
///
/// UIAccess constraint: `SetForegroundWindow` is restricted from non-UIAccess
/// processes when not driven by user input. The `cua-driver-uia` worker runs
/// at UIAccess integrity precisely so this restriction is lifted; outside the
/// worker, the foreground swap may silently fail and SendInput land on the
/// wrong window. Callers should funnel hotkey calls through the uia worker.
///
/// UIAccess の制約: UIAccess を持たないプロセスは、ユーザー入力が起点でない場合
/// `SetForegroundWindow` を制限される。`cua-driver-uia` ワーカーはまさにこの制限を外すために
/// UIAccess の整合性で動作する。ワーカー以外では前面の切り替えが黙って失敗し、SendInput が
/// 別のウィンドウに届くおそれがある。呼び出し元は hotkey 呼び出しを uia ワーカー経由にすべきである。
///
/// `SendInput` でシステム入力キューに `key`（必要なら `modifiers` も）を送る。
/// キー入力を `hwnd` に届けるため、そのウィンドウに一時的にフォーカスを移す。
///
/// `post_key` と別にこの経路が必要な理由。`PostMessage(WM_KEYDOWN, VK_CONTROL)` は
/// 対象のキューにメッセージを入れるが、アプリが `GetKeyState` や `GetAsyncKeyState` で
/// 調べるシステム全体の修飾キーの状態は更新しない。`TranslateAccelerator` で
/// アクセラレーターを処理する Win32 アプリ、たとえば LibreOffice、FAR、従来のメモ帳など大半の
/// ネイティブアプリでは、ショートカットが実行されず `s` が通常の文字として入力される。
///
/// `SendInput` は合成したイベントを、`GetKeyState` が読むのと
/// 同じシステム入力キューへ入れるため、`Ctrl+S` をアクセラレーターとして
/// 正しく認識できる。その代わり最前面を一時的に切り替える必要がある。影響を
/// 抑えるため、元の最前面の HWND を保存し、キーイベントを処理してから戻す。
pub fn send_key_synthesized(hwnd: u64, key: &str, modifiers: &[&str]) -> Result<()> {
    send_key_synthesized_after_focus(hwnd, key, modifiers, || Ok(()))
}

/// Foreground key delivery with a target-specific focus step performed only
/// after Windows has confirmed the exact top-level HWND as foreground.
///
/// Element-addressed callers use this to avoid the activation/focus race:
/// UIA `SetFocus` before `SetForegroundWindow` can be overwritten by the
/// ensuing activation. The callback may establish and verify child focus; no
/// input is inserted when either foreground or child-focus confirmation fails.
///
/// トップレベルの HWND が指定どおり最前面であることを Windows が確認してから、
/// 対象に合わせたフォーカス処理を行ってキーを送るフォアグラウンド経路。
///
/// 要素を指定する呼び出し元は、アクティブ化とフォーカスの競合を避けるために
/// 使う。`SetForegroundWindow` より前に行った UIA の `SetFocus` は、その後の
/// アクティブ化で上書きされる場合がある。コールバックで子へのフォーカス移動とその
/// 確認を行える。最前面または子のフォーカスを確認できなければ、入力は挿入しない。
pub fn send_key_synthesized_after_focus(
    hwnd: u64,
    key: &str,
    modifiers: &[&str],
    focus: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let target = HWND(hwnd as *mut _);
    if target.0.is_null() {
        bail!("invalid target hwnd");
    }
    if let Some(msg) = crate::input::send_input_blocked_by_uipi(hwnd) {
        bail!(msg);
    }
    let key_vk = key_name_to_vk(key)?;
    let mod_vks: Vec<VIRTUAL_KEY> = modifiers.iter().filter_map(|m| modifier_vk(m)).collect();

    // Build the INPUT sequence: modifiers down, key down, key up, modifiers up
    // (reverse order). Each event sends the scancode + EXTENDEDKEY flag where
    // appropriate so apps that read scancodes (not virtual keys) work too.
    // INPUT の列を、修飾キーの押下、対象キーの押下、対象キーの解放、修飾キーの
    // 逆順での解放の順に組み立てる。各イベントにはスキャンコードと、該当する場合
    // は EXTENDEDKEY フラグを付ける。仮想キーではなくスキャンコードを読むアプリにも対応できる。
    let mut events: Vec<INPUT> = Vec::with_capacity(mod_vks.len() * 2 + 2);
    for mvk in &mod_vks {
        events.push(key_input(*mvk, false));
    }
    events.push(key_input(key_vk, false));
    events.push(key_input(key_vk, true));
    for mvk in mod_vks.iter().rev() {
        events.push(key_input(*mvk, true));
    }

    // 【補足】前面化を確認したうえで、組み立てた INPUT 列を 1 回の SendInput で挿入する。
    // 挿入数が足りない場合は、押しっぱなしを防ぐため対象キーと修飾キーの解放だけを送り直してからエラーにする。
    with_confirmed_foreground(target, "key delivery", focus, |_, _| unsafe {
        let sent = SendInput(&events, std::mem::size_of::<INPUT>() as i32);
        if sent as usize != events.len() {
            let mut releases = vec![key_input(key_vk, true)];
            releases.extend(mod_vks.iter().rev().map(|vk| key_input(*vk, true)));
            let _ = SendInput(&releases, std::mem::size_of::<INPUT>() as i32);
            bail!(
                "SendInput inserted only {sent} of {} events. Likely cause: \
                 the daemon is not at UIAccess integrity, so SetForegroundWindow \
                 was rejected and the events landed on the wrong window. Run \
                 hotkey through the cua-driver-uia worker.",
                events.len()
            );
        }
        Ok(())
    })
}

/// Foreground-delivery text entry: the `delivery_mode:"foreground"` rung for
/// `type_text`. Symmetric with [`send_key_synthesized`] — briefly fronts the
/// target, types `text` as SendInput Unicode (`KEYEVENTF_UNICODE`, so every
/// codepoint lands regardless of keyboard layout), then restores the prior
/// foreground. This is only reached on the explicit `delivery_mode:"foreground"`
/// rung (background never fronts); it does NOT silently fall back to
/// PostMessage: if the foreground swap is rejected
/// (daemon not at UIAccess integrity) it bails with the same diagnostic
/// `send_key_synthesized` returns, so the caller gets an honest error instead
/// of a false success. Required for VCL/LibreOffice document grids and other
/// targets where PostMessage WM_CHAR is silently dropped.
///
/// フォアグラウンド配送によるテキスト入力で、`type_text` の `delivery_mode:"foreground"` 段階。
/// [`send_key_synthesized`] と対称的に、対象を一時的に前面へ出し、`text` を SendInput の
/// Unicode 入力（`KEYEVENTF_UNICODE` なのでキーボード配列に関係なく全コードポイントが届く）として
/// 入力し、元の前面ウィンドウに戻す。明示的な `delivery_mode:"foreground"` のときにだけ使われ
/// （background は決して前面化しない）、PostMessage へ黙って切り替えることもない。前面切り替えが
/// 拒否された（デーモンが UIAccess の整合性でない）場合は、`send_key_synthesized` と同じ診断で
/// エラーにし、呼び出し元は見かけの成功ではなく正直なエラーを受け取る。PostMessage の WM_CHAR が
/// 黙って捨てられる VCL/LibreOffice の文書グリッドなどで必要になる。
pub fn send_text_synthesized(hwnd: u64, text: &str) -> Result<()> {
    send_text_synthesized_after_focus(hwnd, text, || Ok(()))
}

/// Foreground Unicode delivery with child focus established after exact
/// top-level activation and before `SendInput`.
///
/// フォアグラウンドへの Unicode 入力。指定したトップレベルの
/// アクティブ化を確認してから、`SendInput` の前に子へフォーカスを移す。
pub fn send_text_synthesized_after_focus(
    hwnd: u64,
    text: &str,
    focus: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let target = HWND(hwnd as *mut _);
    if target.0.is_null() {
        bail!("invalid target hwnd");
    }
    if let Some(msg) = crate::input::send_input_blocked_by_uipi(hwnd) {
        bail!(msg);
    }
    // 【補足】テキストを「1 単位」（UTF-16 コード単位 1 つ、または改行 1 つ）ずつ送る。各単位ごとに:
    //   1. 物理入力の割り込みを確認（user_input::checkpoint）。
    //   2. 前面ウィンドウが対象（または対象が所有するウィンドウ）のままか確認。変わっていたら残りを送らず中止。
    //   3. 文字のキーイベント + 確認用キーを SendInput し、対象スレッドが読み取るまで最大 2 秒待つ。
    // 一部しか挿入できなかった（Short）・読まれなかった（Stalled）場合は再送せずエラーにする（二重入力防止）。
    let units = text_units(text);
    with_confirmed_foreground(
        target,
        "text delivery",
        focus,
        |attachment, foreground_target| unsafe {
            let attachment = attachment.expect("attached input queue");
            for (index, unit) in units.iter().enumerate() {
                super::user_input::checkpoint()?;
                let current = GetForegroundWindow();
                if !crate::win32::foreground_matches_target_or_owned_window(
                    foreground_target,
                    current.0 as usize as u64,
                ) {
                    bail!("foreground_lost: target changed after {index} UTF-16 units; remaining text was not sent; observe before retrying");
                }
                match attachment.send_and_await_read(&unit_events(unit), Duration::from_secs(2)) {
                UnitRead::Read => {},
                UnitRead::Short(sent) => {
                    let releases = [unit_events(unit)[1], sentinel_key_input(true)];
                    let _ = SendInput(&releases, std::mem::size_of::<INPUT>() as i32);
                    bail!("text_delivery_stalled: only {sent} events for unit {index} were inserted; no replay");
                },
                UnitRead::Stalled => bail!("text_delivery_stalled: target did not read unit {index}; no replay; observe before retrying"),
            }
            }
            Ok(())
        },
    )
}

// 【補足】GetForegroundWindow が `target` と完全一致するまで 10ms 間隔でポーリングし、timeout で諦める。
fn wait_for_exact_foreground(target: HWND, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if unsafe { GetForegroundWindow() } == target {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        sleep(Duration::from_millis(10));
    }
}

/// Run one system-queue input transaction while `target`, or a live visible
/// same-process window whose owner chain reaches `target`, is foreground.
/// Foreground and optional child focus are checked against
/// external Win32/UIA state instead of inferred from API return values or a
/// fixed settle delay. The prior foreground is restored on every body/focus
/// result after activation succeeds.
///
/// `target`、または同じプロセスで所有者の連鎖が `target` まで続く表示中の
/// 有効なウィンドウが最前面にある間、一連の入力をシステムキューに送る。
/// 最前面と、必要に応じて子のフォーカスを外部から見える Win32 や UIA の状態で
/// 確かめ、API の戻り値や固定の待機時間から推測しない。アクティブ化に成功した
/// 後は、処理本体やフォーカス確認の結果にかかわらず、元の最前面を復元する。
///
/// 【注意: 実装との差異】このドキュメントコメントは直後の static（ロック）ではなく、
/// 実質的には下の `with_confirmed_foreground` 関数の説明になっている。
/// `FOREGROUND_TRANSACTION` 自体は前面入力トランザクションを 1 つずつに直列化するための Mutex。
static FOREGROUND_TRANSACTION: std::sync::Mutex<()> = std::sync::Mutex::new(());

// 【補足】with_confirmed_foreground の処理手順:
//   1. FOREGROUND_TRANSACTION をロック（同時に複数の前面操作をしない。poison 時も中身を取り出して続行）。
//   2. user_input::Guard で物理入力の監視を開始（起動できなければ何も送らずエラー）。
//   3. 現在の前面ウィンドウを記憶し、force_foreground_assisted で対象を前面化、最大 500ms 確認を待つ。
//      確認できなければ元に戻して `foreground_unavailable` エラー（入力は未送信）。
//   4. `focus` コールバック（要素へのフォーカス移動など）を実行し、前面が対象のままか最大 250ms 再確認。
//   5. 対象スレッドの入力キューへ AttachThreadInput で接続（InputQueueAttachment）し、`body` で実際に入力。
//   6. 確認用キーでキューが処理し終わる（drain）まで最大 2 秒待ち、接続を解除、元の前面ウィンドウを復元。
// `body` / `focus` は `impl FnOnce`（1 回だけ呼べるクロージャ。Java の関数型インターフェースに近い）。
// `(|| { ... })()` は即時実行クロージャで、途中の `?` による早期 return を一か所で受け止めるための書き方。

pub(crate) fn with_confirmed_foreground<T>(
    target: HWND,
    operation: &str,
    focus: impl FnOnce() -> Result<()>,
    body: impl FnOnce(
        Option<&InputQueueAttachment>,
        crate::win32::windows::ForegroundTarget,
    ) -> Result<T>,
) -> Result<T> {
    let _foreground = FOREGROUND_TRANSACTION
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _user_input = super::user_input::Guard::start()?;
    let previous = unsafe { GetForegroundWindow() };
    let foreground_target = crate::win32::capture_foreground_target(target.0 as usize as u64)
        .ok_or_else(|| {
            anyhow::anyhow!("foreground_unavailable: target disappeared; no input was sent")
        })?;
    let _ = unsafe { crate::input::force_foreground_assisted(target) };
    if !wait_for_exact_foreground(target, Duration::from_millis(500)) {
        let actual = unsafe { GetForegroundWindow() };
        let _ =
            crate::win32::restore_input_foreground(previous.0 as usize as u64, foreground_target);
        bail!(
            "foreground_unavailable: Windows did not confirm exact target HWND {:?} for {operation} \
             within 500 ms (actual foreground HWND {:?}). Route the request through the \
             UIAccess-manifested cua-driver-uia worker; no input was sent.",
            target.0,
            actual.0
        );
    }

    let mut attachment = None;
    let result = (|| {
        super::user_input::checkpoint()?;
        focus()?;
        let deadline = Instant::now() + Duration::from_millis(250);
        let actual = loop {
            let actual = unsafe { GetForegroundWindow() };
            if crate::win32::foreground_matches_target_or_owned_window(
                foreground_target,
                actual.0 as usize as u64,
            ) {
                break actual;
            }
            if Instant::now() >= deadline {
                break actual;
            }
            sleep(Duration::from_millis(10));
        };
        if !crate::win32::foreground_matches_target_or_owned_window(
            foreground_target,
            actual.0 as usize as u64,
        ) {
            bail!(
                "foreground_unavailable: exact target HWND {:?} or a verified same-process \
                 owned window was not foreground while preparing {operation} \
                 (actual foreground HWND {:?}); no input was sent",
                target.0,
                actual.0
            );
        }
        super::user_input::checkpoint()?;
        attachment = InputQueueAttachment::attach(actual);
        if attachment.is_none() {
            bail!("foreground_unavailable: target input queue could not be attached for delivery confirmation; no input was sent");
        }
        body(attachment.as_ref(), foreground_target)
    })();

    let drained = attachment
        .as_ref()
        .is_none_or(|attachment| attachment.wait_for_drain(Duration::from_secs(2)));
    drop(attachment);
    if !drained {
        bail!("text_delivery_stalled: target input queue did not drain; remaining input was not sent; observe before retrying");
    }
    let restored =
        crate::win32::restore_input_foreground(previous.0 as usize as u64, foreground_target);
    result.and_then(|value| {
        super::user_input::checkpoint()?;
        restored.map(|()| value)
    })
}

/// Build a single Unicode keyboard INPUT struct for one UTF-16 code unit,
/// either down (`up = false`) or up (`up = true`). Used by
/// [`send_text_synthesized`].
///
/// 一つの UTF-16 コード単位について、押下（`up = false`）または解放（`up = true`）の
/// Unicode キーボード INPUT 構造体を一つ作る。[`send_text_synthesized`] が使用する。
fn unicode_key_input(unit: u16, up: bool) -> INPUT {
    let mut flags = KEYEVENTF_UNICODE;
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(0),
                wScan: unit,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

/// Build a single keyboard INPUT struct for `vk`, either down (`up = false`)
/// or up (`up = true`). Uses scancode + EXTENDEDKEY where applicable so the
/// target sees a hardware-like keystroke.
///
/// `vk` のキーボード INPUT 構造体を一つ、押下（`up = false`）または
/// 解放（`up = true`）として構築する。該当する場合はスキャンコード
/// と EXTENDEDKEY を使い、対象からは物理キーに近い操作として見える。
fn key_input(vk: VIRTUAL_KEY, up: bool) -> INPUT {
    let scan = unsafe { MapVirtualKeyW(vk.0 as u32, MAPVK_VK_TO_VSC) } as u16;
    let mut flags: KEYBD_EVENT_FLAGS = KEYBD_EVENT_FLAGS(0);
    // Scancode is more reliable than VK for some apps. EXTENDEDKEY flag
    // makes arrow / nav / right-side modifier keys work correctly.
    // 一部のアプリでは仮想キーよりスキャンコードの方が確実である。矢印キー、
    // 移動キー、右側の修飾キーが正しく働くよう EXTENDEDKEY フラグを使う。
    if scan != 0 {
        flags |= KEYEVENTF_SCANCODE;
    }
    if is_extended(vk) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: if scan != 0 { VIRTUAL_KEY(0) } else { vk },
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

// 【補足】修飾キー名（ctrl / shift / alt / win など、macOS 風の cmd・option も受け付ける）を仮想キーコードへ変換。
// 不明な名前は None（呼び出し側の filter_map で無視される）。
fn modifier_vk(name: &str) -> Option<VIRTUAL_KEY> {
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    match name.to_lowercase().as_str() {
        "ctrl" | "control" => Some(VK_CONTROL),
        "shift" => Some(VK_SHIFT),
        "alt" | "menu" | "option" => Some(VK_MENU),
        "win" | "meta" | "windows" | "cmd" | "command" => Some(VK_LWIN),
        _ => None,
    }
}

/// Build the SendInput `INPUT` events that HOLD the named modifier keys around a
/// pointer action: `(downs, ups)` where `downs` presses each modifier (in order)
/// and `ups` releases them (reverse order). A pointer path emits `downs`, does
/// the click, then emits `ups`. Unknown modifier names are skipped. Empty input
/// → two empty vecs (no-op). Lets the mouse SendInput path hold cmd/shift/alt/
/// ctrl exactly like `send_key_synthesized` does for keystrokes.
///
/// ポインター操作中に名前を指定した修飾キーを押し続けるための SendInput の
/// `INPUT` イベントを、`(downs, ups)` の組で構築する。`downs` は各キーを順に押し、
/// `ups` は逆順で離す。ポインターの経路は `downs` を送ってからクリックし、
/// その後 `ups` を送る。不明な修飾キー名は無視し、入力が空なら空のベクターが
/// 二つで何もしない。マウスの SendInput 経路でも、`send_key_synthesized` が
/// キー操作を行うときと同様に cmd、shift、alt、ctrl を押し続けられる。
pub fn modifier_hold_inputs(modifiers: &[&str]) -> (Vec<INPUT>, Vec<INPUT>) {
    let mod_vks: Vec<VIRTUAL_KEY> = modifiers.iter().filter_map(|m| modifier_vk(m)).collect();
    let downs: Vec<INPUT> = mod_vks.iter().map(|v| key_input(*v, false)).collect();
    let ups: Vec<INPUT> = mod_vks.iter().rev().map(|v| key_input(*v, true)).collect();
    (downs, ups)
}

// 【補足】「拡張キー」（物理キーボード上で E0 プレフィックス付きのスキャンコードを送るキー）か。
// 矢印・Home/End・右 Ctrl/Alt などは EXTENDEDKEY フラグが無いとテンキー側のキーと誤認される。
fn is_extended(vk: VIRTUAL_KEY) -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    matches!(
        vk,
        VK_LWIN
            | VK_RWIN
            | VK_DELETE
            | VK_INSERT
            | VK_HOME
            | VK_END
            | VK_PRIOR
            | VK_NEXT
            | VK_UP
            | VK_DOWN
            | VK_LEFT
            | VK_RIGHT
            | VK_RCONTROL
            | VK_RMENU
            | VK_NUMLOCK
            | VK_SNAPSHOT
    )
}

// 【補足】ツール引数のキー名（"enter" や "f5"、"a" など）を Windows の仮想キーコードに変換する。
// 判定順: (1) 英数字 1 文字は ASCII 値をそのまま使う → (2) 名前付きキーの表 → (3) それ以外の 1 文字は
// VkKeyScanW で現在のキーボード配列から解決（-1 なら未知のキーとしてエラー）。
fn key_name_to_vk(key: &str) -> Result<VIRTUAL_KEY> {
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    // Windows reserves the ASCII values themselves as the virtual-key codes
    // for A-Z and 0-9. Resolve the documented alphanumeric vocabulary
    // directly so it does not depend on the daemon thread having a current
    // keyboard layout, which VkKeyScanW requires.
    // Windows では A～Z と 0～9 の仮想キーコードに ASCII 値そのものを予約している。
    // 仕様にある英数字のキー名は直接解決し、VkKeyScanW が必要とする、デーモンの
    // スレッドに現在のキーボード配列が設定されているという条件に依存しないようにする。
    if let Some(vk) = crate::keycodes::ascii_alphanumeric_virtual_key_code(key) {
        return Ok(VIRTUAL_KEY(vk));
    }

    let vk = match key.to_lowercase().as_str() {
        "enter" | "return" => VK_RETURN,
        "tab" => VK_TAB,
        "escape" | "esc" => VK_ESCAPE,
        "space" | " " => VK_SPACE,
        "backspace" => VK_BACK,
        "delete" | "del" => VK_DELETE,
        "insert" | "ins" => VK_INSERT,
        "home" => VK_HOME,
        "end" => VK_END,
        "pageup" | "pgup" => VK_PRIOR,
        "pagedown" | "pgdn" => VK_NEXT,
        "up" => VK_UP,
        "down" => VK_DOWN,
        "left" => VK_LEFT,
        "right" => VK_RIGHT,
        "f1" => VK_F1,
        "f2" => VK_F2,
        "f3" => VK_F3,
        "f4" => VK_F4,
        "f5" => VK_F5,
        "f6" => VK_F6,
        "f7" => VK_F7,
        "f8" => VK_F8,
        "f9" => VK_F9,
        "f10" => VK_F10,
        "f11" => VK_F11,
        "f12" => VK_F12,
        "ctrl" | "control" => VK_CONTROL,
        "shift" => VK_SHIFT,
        "alt" => VK_MENU,
        "win" | "windows" | "meta" | "command" | "cmd" => VK_LWIN,
        "capslock" => VK_CAPITAL,
        "numlock" => VK_NUMLOCK,
        _ => {
            // Single printable character.
            // 表示可能な単一の文字。
            let ch = key
                .chars()
                .next()
                .ok_or_else(|| anyhow::anyhow!("Empty key name"))?;
            // VkKeyScanW returns VK in low byte.
            // VkKeyScanW は下位バイトに仮想キーコードを返す。
            let vk_scan =
                unsafe { windows::Win32::UI::Input::KeyboardAndMouse::VkKeyScanW(ch as u16) };
            if vk_scan == -1i16 as u16 as i16 {
                bail!("Unknown key: {key}");
            }
            VIRTUAL_KEY((vk_scan & 0xFF) as u16)
        }
    };
    Ok(vk)
}

/// Unassigned virtual key used as a harmless input-drain sentinel (the same
/// "mask key" convention AutoHotkey uses): applications do not bind it and it
/// produces no character.
///
/// 送った入力がキューから取り出されたことを知るための、無害な目印に
/// 使う未割り当ての仮想キー。AutoHotkey の「mask key」と同じ慣例で、
/// アプリはこのキーに動作を割り当てず、文字も生成されない。
const DRAIN_SENTINEL_VK: VIRTUAL_KEY = VIRTUAL_KEY(0xE8);

// 【補足】`send_and_await_read` の結果。Read=対象が読み取った、Short(n)=SendInput が n 個しか挿入できなかった、
// Stalled=時間内に読まれなかった。Rust の enum は Java の enum と違い、Short のように値を持てる（代数的データ型）。
enum UnitRead {
    Read,
    Short(u32),
    Stalled,
}

/// The caller's thread attached to the foreground thread's input queue for
/// the duration of one foreground input transaction; detaches on drop.
///
/// 一回の前面入力処理の間、呼び出し元のスレッドが前面スレッドの
/// 入力キューに接続する。破棄時にその接続を解除する。
pub(crate) struct InputQueueAttachment {
    own_thread: u32,
    target_thread: u32,
}

impl InputQueueAttachment {
    // 【補足】前面ウィンドウのスレッドへ自スレッドの入力キューを接続する。同一スレッドや取得失敗なら None。
    // 接続しないと GetKeyState が対象側のキー状態を反映しないため、確認用キーによる到達確認ができない。
    fn attach(foreground: HWND) -> Option<Self> {
        use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
        let target_thread = unsafe { GetWindowThreadProcessId(foreground, None) };
        let own_thread = unsafe { GetCurrentThreadId() };
        if target_thread == 0 || target_thread == own_thread {
            return None;
        }
        unsafe { AttachThreadInput(own_thread, target_thread, true) }
            .as_bool()
            .then_some(Self {
                own_thread,
                target_thread,
            })
    }

    /// Block until the foreground thread has retrieved all input inserted so
    /// far, bounded by `timeout`. A sentinel key press is appended behind the
    /// caller's events; while attached, `GetKeyState` reflects the shared
    /// queue's synchronous key state, whose toggle bit flips only when the
    /// target thread reads the sentinel key-down.
    ///
    /// 前面のスレッドがここまでに挿入した入力をすべて取得するまで、`timeout` を
    /// 上限に待つ。呼び出し元の入力の後ろに確認用キーの押下を追加する。
    /// 接続中、`GetKeyState` は共有キューの同期的なキー状態を反映し、
    /// 対象スレッドが確認用キーの押下を読み取って初めてトグルビットが反転する。
    fn wait_for_drain(&self, timeout: Duration) -> bool {
        use windows::Win32::UI::Input::KeyboardAndMouse::GetKeyState;
        let toggled = || unsafe { GetKeyState(DRAIN_SENTINEL_VK.0 as i32) } & 1;
        let before = toggled();
        let sentinel = [sentinel_key_input(false), sentinel_key_input(true)];
        let sent = unsafe { SendInput(&sentinel, std::mem::size_of::<INPUT>() as i32) };
        if sent as usize != sentinel.len() {
            let _ = unsafe {
                SendInput(
                    &[sentinel_key_input(true)],
                    std::mem::size_of::<INPUT>() as i32,
                )
            };
            sleep(Duration::from_millis(40));
            return false;
        }
        let deadline = Instant::now() + timeout;
        loop {
            if toggled() != before {
                return true;
            }
            if Instant::now() >= deadline {
                tracing::warn!(
                    "foreground input drain: target thread did not consume the sentinel within {} ms",
                    timeout.as_millis()
                );
                return false;
            }
            sleep(Duration::from_millis(5));
        }
    }

    /// Insert `events`, then yield until the sentinel key-up is read or `timeout`.
    ///
    /// `events` を挿入し、確認用キーの解放が読み取られる
    /// か `timeout` に達するまで、ほかの処理に実行を譲る。
    fn send_and_await_read(&self, events: &[INPUT], timeout: Duration) -> UnitRead {
        use windows::Win32::UI::Input::KeyboardAndMouse::GetKeyState;
        let before = unsafe { GetKeyState(DRAIN_SENTINEL_VK.0 as i32) } & 1;
        let sent = unsafe { SendInput(events, std::mem::size_of::<INPUT>() as i32) };
        if (sent as usize) < events.len() {
            return UnitRead::Short(sent);
        }
        let deadline = Instant::now() + timeout;
        loop {
            let state = unsafe { GetKeyState(DRAIN_SENTINEL_VK.0 as i32) };
            // 【補足】下位ビット（トグル）が変化し、かつ最上位ビット（押下中）が立っていない
            // （state >= 0 ＝ キー解放まで読まれた）ことで、確認用キーの押下・解放の両方が処理されたと判断する。
            if (state & 1) != before && state >= 0 {
                return UnitRead::Read;
            }
            if Instant::now() >= deadline {
                return UnitRead::Stalled;
            }
            std::thread::yield_now();
        }
    }
}

impl Drop for InputQueueAttachment {
    fn drop(&mut self) {
        use windows::Win32::System::Threading::AttachThreadInput;
        let _ = unsafe { AttachThreadInput(self.own_thread, self.target_thread, false) };
    }
}

// 【補足】確認用キー（DRAIN_SENTINEL_VK = 0xE8）の押下/解放イベントを作る。
fn sentinel_key_input(up: bool) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: DRAIN_SENTINEL_VK,
                wScan: 0,
                dwFlags: if up {
                    KEYEVENTF_KEYUP
                } else {
                    KEYBD_EVENT_FLAGS(0)
                },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

// 【補足】前面テキスト入力の送信単位。Packet は UTF-16 コード単位 1 つ（KEYEVENTF_UNICODE で送る）、
// Return は改行（実際の Enter キー）。`\r\n` は 1 つの Return にまとめる（text_units 参照）。
enum TextUnit {
    Packet(u16),
    Return,
}

/// One readable VK_PACKET, or one Return. A supplementary scalar is two Packets (high, low).
///
/// 一つの読み取り可能な VK_PACKET、または一つの Return。
/// 補助平面のスカラー値は上位、下位の二つのパケットになる。
fn text_units(text: &str) -> Vec<TextUnit> {
    let mut units = Vec::with_capacity(text.len());
    let mut prev_was_cr = false;
    for ch in text.chars() {
        match ch {
            '\n' if prev_was_cr => {
                prev_was_cr = false;
            }
            '\n' | '\r' => {
                units.push(TextUnit::Return);
                prev_was_cr = ch == '\r';
            }
            _ => {
                prev_was_cr = false;
                let mut buf = [0u16; 2];
                for unit in ch.encode_utf16(&mut buf) {
                    units.push(TextUnit::Packet(*unit));
                }
            }
        }
    }
    units
}

/// The unit's key events followed by the drain sentinel, inserted by one SendInput.
///
/// 対象の単位のキーイベントと、その後に続くキュー処理の目印を1回の SendInput で挿入する。
fn unit_events(unit: &TextUnit) -> [INPUT; 4] {
    use windows::Win32::UI::Input::KeyboardAndMouse::VK_RETURN;
    let (d, u) = match unit {
        TextUnit::Packet(c) => (unicode_key_input(*c, false), unicode_key_input(*c, true)),
        TextUnit::Return => (key_input(VK_RETURN, false), key_input(VK_RETURN, true)),
    };
    [d, u, sentinel_key_input(false), sentinel_key_input(true)]
}

// 【補足】cua-driver-core の共通トレイト `DesktopKeyboard`（Java のインターフェース相当）の Windows 実装。
// キー名の解決と、1 キーの押下/解放を SendInput で行う低レベル操作を提供する。
// key_down / key_up ツール（cua-driver-core/src/desktop_keyboard.rs、押しっぱなしキーの管理）から使われる。
pub struct DesktopKeyboard;
impl cua_driver_core::desktop_keyboard::DesktopKeyboard for DesktopKeyboard {
    fn resolve(&self, key: &str) -> Result<u32, String> {
        key_name_to_vk(key)
            .map(|key| u32::from(key.0))
            .map_err(|error| error.to_string())
    }
    fn transition(&self, code: u32, down: bool, _held: &[u32]) -> Result<(), String> {
        let event = key_input(VIRTUAL_KEY(code as u16), !down);
        let sent = unsafe { SendInput(&[event], std::mem::size_of::<INPUT>() as i32) };
        if sent == 1 {
            Ok(())
        } else {
            Err("SendInput did not accept the key transition".into())
        }
    }
}
