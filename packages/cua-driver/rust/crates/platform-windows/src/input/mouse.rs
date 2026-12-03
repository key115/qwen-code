//! Background mouse injection via PostMessage.
//!
//! All clicks target the **deepest child** HWND at the click point
//! (via ChildWindowFromPointEx), so the message never reaches the top-level
//! chrome that would call SetForegroundWindow in response to WM_LBUTTONDOWN.
//!
//! PostMessage によるバックグラウンドへのマウス入力。
//!
//! クリックはすべて、クリック位置にある**最も深い子** HWND（ChildWindowFromPointEx で求める）に
//! 送る。そうすれば、WM_LBUTTONDOWN を受けて SetForegroundWindow を呼んでしまう
//! トップレベルの外枠（chrome）にメッセージが届かない。

// 【補足】このファイルの役割:
// - マウス入力の 2 系統を提供する。
//   (a) 背面配送（PostMessage）: `post_click*` / `post_drag*`。対象を前面化しないが、
//       Chromium/WPF などは無視する（その判定は delivery.rs、代替は inject.rs の合成ペン/タッチ）。
//   (b) 前面配送（SendInput）: `send_click_synthesized*` / `send_drag_synthesized` / `send_wheel_synthesized`。
//       システム入力キュー経由なので確実に届くが、カーソル移動や前面切り替えが伴う。
// - 対象フレームワークの判定（`is_chromium_target_window` / `has_chromium_descendant`）と、
//   タイトルバー/枠のドラッグ判定（`non_client_move_resize_hit`）もここにある。
// - 呼び出し元は platform-windows/src/tools/impl_.rs の click / double_click / right_click / drag / scroll ツール。
use anyhow::{bail, Result};
use std::thread::sleep;
use std::time::Duration;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, WPARAM};
use windows::Win32::Graphics::Gdi::{ClientToScreen, ScreenToClient};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    ChildWindowFromPointEx, GetAncestor, GetClassLongPtrW, GetCursorPos, GetForegroundWindow,
    GetSystemMetrics, GetWindowLongPtrW, PostMessageW, SetCursorPos, SetWindowPos, CS_DBLCLKS,
    CWP_SKIPDISABLED, CWP_SKIPINVISIBLE, CWP_SKIPTRANSPARENT, GA_ROOT, GCL_STYLE, GWL_EXSTYLE,
    HWND_NOTOPMOST, HWND_TOP, HWND_TOPMOST, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, WM_LBUTTONDBLCLK,
    WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDBLCLK, WM_MBUTTONDOWN, WM_MBUTTONUP, WM_MOUSEMOVE,
    WM_RBUTTONDBLCLK, WM_RBUTTONDOWN, WM_RBUTTONUP, WS_EX_TOPMOST,
};

// 【補足】WM_*BUTTONDOWN の WPARAM に入れる「押されているボタン」フラグ（winuser.h の MK_* 値）。
const MK_LBUTTON: u32 = 0x0001;
const MK_MBUTTON: u32 = 0x0010;
const MK_RBUTTON: u32 = 0x0002;

// 【補足】ボタン押下と解放の間の待ち時間（ミリ秒）。短すぎるとアプリがクリックとして認識しないことがある。
const CLICK_DELAY_MS: u64 = 35;

// 【補足】連続クリックの i 回目に送る「押下」メッセージを決める。対象クラスがダブルクリック対応
// （CS_DBLCLKS）なら、2 回目・4 回目…（i が奇数）を WM_*BUTTONDBLCLK にする。
// 例: count=2 → [DOWN, DBLCLK]、count=3 → [DOWN, DBLCLK, DOWN]。
fn posted_press_message(down: u32, double: u32, click_index: usize, wants_double: bool) -> u32 {
    if wants_double && click_index % 2 == 1 {
        double
    } else {
        down
    }
}

/// Walk from `root` down to the deepest visible child that contains
/// `screen_pt`, mirroring trope-cua's DeepestChildFromScreenPoint.
///
/// Posting to the deepest child avoids the top-level window responding to
/// WM_LBUTTONDOWN by activating itself (focus-steal).
///
/// `root` を起点に、画面上の点 `screen_pt` を含む可視の子ウィンドウを最も深い階層までたどる。
/// trope-cua の DeepestChildFromScreenPoint と同じ処理。
///
/// 最も深い子へ送ることで、トップレベルウィンドウが WM_LBUTTONDOWN に反応して
/// 自分をアクティブにする（フォーカスを奪う）のを避けられる。
///
/// 【補足】戻り値は（見つかった子 HWND, その子のクライアント座標）。探索は最大 16 段で打ち切る（無限ループ防止）。
fn deepest_child(root: HWND, screen_pt: POINT) -> (HWND, POINT) {
    let mut current = root;
    for _ in 0..16 {
        let mut client = screen_pt;
        unsafe {
            let _ = ScreenToClient(current, &mut client);
        }
        let child = unsafe {
            ChildWindowFromPointEx(
                current,
                client,
                CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT,
            )
        };
        // No deeper child, or same window, or outside root's subtree.
        // これより深い子がないか、同じウィンドウに戻ったか、ルートのサブツリー外に出た。
        if child.is_invalid() || child == current {
            break;
        }
        // Verify the child is actually a descendant of root.
        // 見つかった子が実際にルートの子孫か確認する。
        let is_child = unsafe { windows::Win32::UI::WindowsAndMessaging::IsChild(root, child) };
        if !is_child.as_bool() && child != root {
            break;
        }
        current = child;
    }
    // Return child-local client coordinates for `current`.
    // `current` を基準とするクライアント領域の座標を返す。
    let mut client = screen_pt;
    unsafe {
        let _ = ScreenToClient(current, &mut client);
    }
    (current, client)
}

/// Post a click at **client-area** coordinates of `root_hwnd`.
///
/// Resolves to the deepest child HWND at the click point before posting,
/// so top-level browser/chrome windows don't activate in response.
///
/// `root_hwnd` の**クライアント領域**座標でクリックを送る。
///
/// 送る前にクリック位置の最も深い子 HWND を求めるので、ブラウザーなどの
/// トップレベルウィンドウがそれに反応してアクティブになることはない。
pub fn post_click(root: u64, x: i32, y: i32, count: usize, button: &str) -> Result<()> {
    let root_hwnd = HWND(root as *mut _);

    // Convert root-local client → screen.
    // ルートのクライアント座標を画面座標に変換する。
    let mut screen_pt = POINT { x, y };
    unsafe {
        let _ = ClientToScreen(root_hwnd, &mut screen_pt);
    }

    // Find deepest child and its local client coordinates.
    // 最も深い階層の子ウィンドウと、そのクライアント領域内の座標を求める。
    let (target, client) = deepest_child(root_hwnd, screen_pt);

    post_click_on(target, client.x, client.y, count, button)
}

/// Post a click at **screen** coordinates, resolving the deepest child of
/// `root_hwnd` at that point.  Call this when you already have screen coords.
///
/// **画面**座標でクリックを送る。その位置にある `root_hwnd` の最も深い子を求めて使う。
/// すでに画面座標を持っている場合に呼ぶ。
pub fn post_click_screen(root: u64, sx: i32, sy: i32, count: usize, button: &str) -> Result<()> {
    let root_hwnd = HWND(root as *mut _);
    let screen_pt = POINT { x: sx, y: sy };
    let (target, client) = deepest_child(root_hwnd, screen_pt);
    post_click_on(target, client.x, client.y, count, button)
}

/// Internal: post click messages to `hwnd` using its own client coordinates.
/// （内部用: `hwnd` 自身のクライアント座標を使って、クリックのメッセージを送る。）
///
/// 【補足】手順: (1) UIPI チェック → (2) ボタン別のメッセージを選択 → (3) 現在の前面ウィンドウを記憶し、
/// NoActivateGuard で対象をアクティブ化不可に → (4) count 回 MOUSEMOVE→押下→35ms→解放 を送信
/// → (5) 50ms 待って、それでも対象が前面を奪っていたら利用者の前面ウィンドウを再設定する。
fn post_click_on(hwnd: HWND, x: i32, y: i32, count: usize, button: &str) -> Result<()> {
    // UIPI check — Medium-IL daemon → High-IL target silently drops mouse
    // messages just like keyboard ones. Surface an actionable error before
    // PostMessage returns its misleading TRUE. See post_message_blocked_by_uipi.
    // UIPI チェック。Medium 整合性のデーモンから High 整合性の対象へのマウスメッセージも、
    // キーボードと同じく黙って捨てられる。PostMessage が誤解を招く TRUE を返す前に、
    // 対処可能なエラーを返す。post_message_blocked_by_uipi を参照。
    if let Some(msg) = crate::input::post_message_blocked_by_uipi(hwnd.0 as u64) {
        anyhow::bail!(msg);
    }

    let (down_msg, double_msg, up_msg, mk_flag) = match button {
        "right" => (WM_RBUTTONDOWN, WM_RBUTTONDBLCLK, WM_RBUTTONUP, MK_RBUTTON),
        "middle" => (WM_MBUTTONDOWN, WM_MBUTTONDBLCLK, WM_MBUTTONUP, MK_MBUTTON),
        _ => (WM_LBUTTONDOWN, WM_LBUTTONDBLCLK, WM_LBUTTONUP, MK_LBUTTON),
    };
    let lparam = make_lparam(x, y);
    let wdown = WPARAM(mk_flag as usize);
    let wup = WPARAM(0);
    let wants_double = unsafe { (GetClassLongPtrW(hwnd, GCL_STYLE) as u32 & CS_DBLCLKS.0) != 0 };
    let prev_fg = unsafe { GetForegroundWindow() };
    let target_root = unsafe {
        let root = GetAncestor(hwnd, GA_ROOT);
        if root.0.is_null() {
            hwnd
        } else {
            root
        }
    };

    // Posted pointer messages are normally non-activating, but WebView hosts can
    // call SetForegroundWindow from their event handlers. Keep the top-level
    // categorically non-activatable until the complete burst has settled.
    // 送信したポインターメッセージは通常アクティブ化を伴わないが、WebView のホストは
    // イベントハンドラーから SetForegroundWindow を呼ぶことがある。一連のクリックが落ち着くまで、
    // トップレベルを確実にアクティブ化不可にしておく。
    let _noact = crate::input::NoActivateGuard::arm(hwnd);
    for i in 0..count {
        let press_msg = posted_press_message(down_msg, double_msg, i, wants_double);
        unsafe {
            // WM_MOUSEMOVE first so hover state is correct before the click.
            // クリック前のホバー状態を正しくするため、先に WM_MOUSEMOVE を送る。
            PostMessageW(hwnd, WM_MOUSEMOVE, WPARAM(0), lparam)?;
            // Win32 controls do not infer a double-click from two posted DOWN
            // messages. The second press must use WM_*BUTTONDBLCLK.
            // Win32 のコントロールは、送られてきた 2 回の DOWN からダブルクリックを推測しない。
            // 2 回目の押下は WM_*BUTTONDBLCLK にする必要がある。
            PostMessageW(hwnd, press_msg, wdown, lparam)?;
            sleep(Duration::from_millis(CLICK_DELAY_MS));
            PostMessageW(hwnd, up_msg, wup, lparam)?;
        }
        if i + 1 < count {
            sleep(Duration::from_millis(80));
        }
    }
    sleep(Duration::from_millis(50));
    unsafe {
        if !prev_fg.0.is_null() && prev_fg != target_root && GetForegroundWindow() == target_root {
            crate::input::force_foreground_attached(prev_fg);
            sleep(Duration::from_millis(12));
            crate::input::force_foreground_attached(prev_fg);
        }
    }
    Ok(())
}

/// Post a press-drag-release gesture via PostMessage.
///
/// Coordinates are root-hwnd client-area relative.
///
/// PostMessage で押下→ドラッグ→解放の操作を送る。
///
/// 座標の基準はルート HWND のクライアント領域。
///
/// 【補足】移動は `steps` 回に分けて直線補間し、各ステップ間で `duration_ms / steps` 待つ。
/// 移動中の WM_MOUSEMOVE にはボタン押下中フラグ（MK_*BUTTON）を付ける。
pub fn post_drag(
    hwnd: u64,
    from_x: i32,
    from_y: i32,
    to_x: i32,
    to_y: i32,
    duration_ms: u64,
    steps: usize,
    button: &str,
) -> Result<()> {
    let root = HWND(hwnd as *mut _);
    let (down_msg, up_msg, mk_flag) = match button {
        "right" => (WM_RBUTTONDOWN, WM_RBUTTONUP, MK_RBUTTON),
        "middle" => (WM_MBUTTONDOWN, WM_MBUTTONUP, MK_MBUTTON),
        _ => (WM_LBUTTONDOWN, WM_LBUTTONUP, MK_LBUTTON),
    };
    let wparam = WPARAM(mk_flag as usize);
    let steps = steps.max(1);
    let step_delay_ms = if steps > 1 {
        duration_ms / steps as u64
    } else {
        duration_ms
    };

    unsafe {
        PostMessageW(root, down_msg, wparam, make_lparam(from_x, from_y))?;
    }
    sleep(Duration::from_millis(CLICK_DELAY_MS));

    for i in 1..=steps {
        let t = i as f64 / steps as f64;
        let ix = from_x + ((to_x - from_x) as f64 * t).round() as i32;
        let iy = from_y + ((to_y - from_y) as f64 * t).round() as i32;
        unsafe {
            PostMessageW(root, WM_MOUSEMOVE, wparam, make_lparam(ix, iy))?;
        }
        if step_delay_ms > 0 {
            sleep(Duration::from_millis(step_delay_ms));
        }
    }

    unsafe {
        PostMessageW(root, up_msg, WPARAM(0), make_lparam(to_x, to_y))?;
    }
    Ok(())
}

/// Press-drag-release via PostMessage, resolving the **deepest child** at the
/// drag-start screen point and posting in that child's client coordinates.
///
/// `post_drag` (above) posts to the top-level frame, so a child-windowed
/// control (a WinForms `Panel`, a Win32 child canvas, …) never sees the drag —
/// the frame gets messages over a region it doesn't own and ignores them. This
/// variant mirrors `post_click`: it hit-tests down to the deepest descendant
/// under the start point and targets that HWND for the whole gesture (a drag
/// stays within one control), with each point converted to the child's own
/// client space. Endpoints are given in **screen** coordinates.
///
/// PostMessage による押下→ドラッグ→解放。ドラッグ開始の画面座標にある**最も深い子**を求め、
/// その子のクライアント座標で送る。
///
/// 上の `post_drag` はトップレベルのフレームに送るため、子ウィンドウとして実装されたコントロール
/// （WinForms の `Panel`、Win32 の子キャンバスなど）にはドラッグが届かない。フレームは自分が所有しない
/// 領域へのメッセージを受け取っても無視するからである。この版は `post_click` と同様に、開始点の下にある
/// 最も深い子孫までヒットテストし、操作全体でその HWND を宛先にする（ドラッグは 1 つのコントロール内に
/// 収まる前提）。各点はその子自身のクライアント座標に変換する。端点は**画面**座標で指定する。
pub fn post_drag_screen(
    root: u64,
    sx_from: i32,
    sy_from: i32,
    sx_to: i32,
    sy_to: i32,
    duration_ms: u64,
    steps: usize,
    button: &str,
) -> Result<()> {
    let root_hwnd = HWND(root as *mut _);
    let (target, c_from) = deepest_child(
        root_hwnd,
        POINT {
            x: sx_from,
            y: sy_from,
        },
    );
    let mut c_to = POINT { x: sx_to, y: sy_to };
    unsafe {
        let _ = ScreenToClient(target, &mut c_to);
    }
    if let Some(msg) = crate::input::post_message_blocked_by_uipi(target.0 as u64) {
        anyhow::bail!(msg);
    }
    let (down_msg, up_msg, mk_flag) = match button {
        "right" => (WM_RBUTTONDOWN, WM_RBUTTONUP, MK_RBUTTON),
        "middle" => (WM_MBUTTONDOWN, WM_MBUTTONUP, MK_MBUTTON),
        _ => (WM_LBUTTONDOWN, WM_LBUTTONUP, MK_LBUTTON),
    };
    let wparam = WPARAM(mk_flag as usize);
    let steps = steps.max(1);
    let step_delay_ms = if steps > 1 {
        duration_ms / steps as u64
    } else {
        duration_ms
    };
    unsafe {
        // Pre-drag MOUSEMOVE (wParam=0, no buttons down yet) then DOWN at from.
        // ドラッグ前の MOUSEMOVE（wParam=0、まだボタンは押していない）を送り、開始点で DOWN を送る。
        PostMessageW(
            target,
            WM_MOUSEMOVE,
            WPARAM(0),
            make_lparam(c_from.x, c_from.y),
        )?;
        PostMessageW(target, down_msg, wparam, make_lparam(c_from.x, c_from.y))?;
    }
    sleep(Duration::from_millis(CLICK_DELAY_MS));
    for i in 1..=steps {
        let t = i as f64 / steps as f64;
        let ix = c_from.x + ((c_to.x - c_from.x) as f64 * t).round() as i32;
        let iy = c_from.y + ((c_to.y - c_from.y) as f64 * t).round() as i32;
        unsafe {
            PostMessageW(target, WM_MOUSEMOVE, wparam, make_lparam(ix, iy))?;
        }
        if step_delay_ms > 0 {
            sleep(Duration::from_millis(step_delay_ms));
        }
    }
    unsafe {
        PostMessageW(target, up_msg, WPARAM(0), make_lparam(c_to.x, c_to.y))?;
    }
    Ok(())
}

/// Pack two 16-bit integers into a LPARAM (low word = x, high word = y).
///
/// Delegates the bit-math to [`crate::lparam::pack_xy`] so the
/// receiver-side `GET_X_LPARAM` / `GET_Y_LPARAM` sign-extension contract is
/// covered by cross-platform unit tests (see #1979's audit: the PostMessage
/// path packing was a suspect for the multi-monitor wrong-screen symptom,
/// turned out to be correct, and now has regression coverage).
///
/// On the (currently unreachable) out-of-range path we log + clamp rather
/// than panic — every existing call site passes post-`ScreenToClient`
/// window-local coords that fit in `i16` by construction, but if a future
/// caller passes a raw screen coord on a >32k-px virtual desktop, clamping
/// is at least visible in the log instead of silently wrapping.
///
/// 2 個の 16 ビット整数を 1 個の LPARAM に格納する。
/// 下位ワードが x、上位ワードが y。
///
/// ビット演算は `crate::lparam::pack_xy` に任せ、受信側の `GET_X_LPARAM` と
/// `GET_Y_LPARAM` による符号拡張を、各プラットフォームで実行できる単体テストで確認する。
/// #1979 の調査では、複数モニターで別の画面に届く原因として PostMessage 経路の座標の詰め方が疑われた。
/// 調査の結果、座標の詰め方は正しいと分かり、現在は回帰テストもある。
///
/// 範囲外の値が渡された場合（現在は到達しない）、パニックを起こさず、ログに記録して値を範囲内に収める。
/// 現在の呼び出し元が渡すのは、いずれも `ScreenToClient` で
/// 変換したウィンドウ内の座標で、必ず `i16` に収まる。
/// 将来、幅が 32k ピクセルを超える仮想デスクトップの画面座標がそのまま渡されても、
/// 値が黙って折り返すことはなく、範囲内に収めたことがログに残る。
// 【補足】`match` は Java の switch 式に近い。`pack_xy` が Ok なら詰めた値を、Err なら警告ログを出して
// i16 の範囲に丸めて（clamp）から詰め直す。
fn make_lparam(x: i32, y: i32) -> LPARAM {
    match crate::lparam::pack_xy(x, y) {
        Ok(packed) => LPARAM(packed as isize),
        Err(err) => {
            tracing::warn!(
                target: "click",
                "make_lparam: {err}; clamping to i16 range. \
                 If you see this, the caller is passing non-window-local coords."
            );
            let clamp = |v: i32| v.clamp(i16::MIN as i32, i16::MAX as i32);
            let cx = clamp(x);
            let cy = clamp(y);
            let packed =
                crate::lparam::pack_xy(cx, cy).expect("clamped values always fit in i16 range");
            LPARAM(packed as isize)
        }
    }
}

/// Returns `true` when `hwnd` is a top-level frame of a Chromium-based browser
/// — Edge, Chrome, Brave, Vivaldi, Opera, Chromium, Arc, Thorium, Iridium,
/// Yandex, or any other Chromium-derivative. Matches by window class name,
/// which is stable across versions and consistent across Chromium forks.
///
/// Chromium uses the window class `Chrome_WidgetWin_1` (or `Chrome_WidgetWin_0`
/// for in-process child frames; both should be treated the same way). Electron
/// apps that embed Chromium also use this class, so Electron app coord clicks
/// will route through the SendInput path too — that's intentional, same root
/// cause (#1623).
///
/// Cheap call: one `GetClassNameW` to a 32-char buffer + a `matches!` against
/// the known prefixes. Suitable to call inline in the click dispatch hot path.
///
/// `hwnd` が Chromium 系ブラウザーの最上位フレームなら `true` を返す。
/// 対象には Edge、Chrome、Brave、Vivaldi、Opera、Chromium、Arc、
/// Thorium、Iridium、Yandex などの Chromium 派生ブラウザーを含む。
/// ウィンドウクラス名はバージョン間で安定しており、派生ブラウザー間でも共通なので、これを照合する。
///
/// Chromium はウィンドウクラス `Chrome_WidgetWin_1`（プロセス内の子フレームでは
/// `Chrome_WidgetWin_0`。どちらも同じ扱いにすべき）を使う。Chromium を埋め込んだ Electron アプリも
/// このクラスを使うため、Electron アプリへの座標クリックも SendInput 経路に回る。根本原因が同じ
/// （#1623）なので、これは意図どおりである。
///
/// 【注意: 実装との差異】「32 文字のバッファー」とあるが、実装のバッファーは 64 要素（u16）。
/// また `matches!` ではなく `starts_with` で接頭辞を照合している。
///
/// 処理は軽く、`GetClassNameW` でクラス名を 32 文字のバッファーに
/// 一度だけ読み取り、`matches!` で既知の接頭辞と照合するだけ。
/// クリックの振り分け時にその場で呼び出せる。
pub fn is_chromium_target_window(hwnd: u64) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::GetClassNameW;
    if hwnd == 0 {
        tracing::debug!(target: "click", "is_chromium_target_window: hwnd=0 short-circuit");
        return false;
    }
    let mut buf = [0u16; 64];
    let n = unsafe { GetClassNameW(HWND(hwnd as *mut _), &mut buf) };
    if n <= 0 {
        tracing::debug!(
            target: "click",
            "is_chromium_target_window: GetClassNameW returned {n} for hwnd=0x{hwnd:x}"
        );
        return false;
    }
    let class_name = String::from_utf16_lossy(&buf[..n as usize]);
    // Chromium-family classes. Match by prefix because Chromium suffixes a
    // 0/1 digit; future Chromium forks may use other suffixes.
    // Chromium 系のクラス名は末尾に 0 または 1 が付き、将来の
    // 派生版では別の接尾辞もあり得るため、接頭辞で照合する。
    let is_chromium = class_name.starts_with("Chrome_WidgetWin_")
        // Electron sometimes uses CefBrowserWindow or similar — be permissive.
        // Electron が CefBrowserWindow などを使う場合もあるので、広めに判定する。
        || class_name.starts_with("CefBrowser");
    tracing::debug!(
        target: "click",
        "is_chromium_target_window: hwnd=0x{hwnd:x} class={class_name:?} → {is_chromium}"
    );
    is_chromium
}

/// Return true when `hwnd` hosts a Chromium/WebView2 renderer child even if
/// its own top-level class is framework-specific (for example a Tauri host).
/// Keep this separate from [`is_chromium_target_window`]: embedded WebView2
/// surfaces support some UIA/top-level background routes that direct Chromium
/// frames do not, so delivery policy needs to distinguish the two shapes.
///
/// `hwnd` 自身のトップレベルクラスがフレームワーク固有（例: Tauri のホスト）でも、
/// Chromium/WebView2 のレンダラーを子に持つなら真を返す。[`is_chromium_target_window`] とは
/// 分けておくこと。埋め込み WebView2 は、Chromium の直接のフレームでは使えない UIA/トップレベル経由の
/// バックグラウンド経路の一部に対応するため、配送方針で 2 つの形を区別する必要がある。
///
/// 【補足】EnumChildWindows で全子孫を列挙し、Chromium 系クラス名が見つかった時点で FALSE を返して列挙を打ち切る。
/// 結果は LPARAM 経由で渡した `Scan` 構造体に書き込む（C コールバックに状態を渡す定番の方法）。
pub fn has_chromium_descendant(hwnd: u64) -> bool {
    use windows::Win32::Foundation::{BOOL, FALSE, LPARAM, TRUE};
    use windows::Win32::UI::WindowsAndMessaging::{EnumChildWindows, GetClassNameW};

    if hwnd == 0 {
        return false;
    }
    struct Scan {
        found: bool,
    }
    unsafe extern "system" fn child_cb(child: HWND, lparam: LPARAM) -> BOOL {
        let scan = &mut *(lparam.0 as *mut Scan);
        let mut buf = [0u16; 64];
        let n = GetClassNameW(child, &mut buf);
        if n > 0 {
            let class = String::from_utf16_lossy(&buf[..n as usize]);
            if class.starts_with("Chrome_WidgetWin_") || class.starts_with("CefBrowser") {
                scan.found = true;
                return FALSE;
            }
        }
        TRUE
    }

    let mut scan = Scan { found: false };
    unsafe {
        let _ = EnumChildWindows(
            HWND(hwnd as *mut _),
            Some(child_cb),
            LPARAM(&mut scan as *mut Scan as isize),
        );
    }
    scan.found
}

/// Click at **screen** coordinates `(sx, sy)` via `SendInput` against the
/// system input queue, briefly focusing `target` so the click lands there.
///
/// Why this exists alongside `post_click_screen`: PostMessage(WM_LBUTTONDOWN)
/// to Chromium-based browsers' top-level frame HWND (or Chrome_RenderWidgetHostHWND
/// descendant) doesn't fire DOM `onclick` / `mousedown` handlers. Chromium's
/// input thread architecture requires events with `SendInput`-queue origin —
/// the same constraint that broke modifier-state hotkey delivery (#1614/#1618)
/// applies to coord clicks on Chromium content (#1623).
///
/// `SendInput` puts the synthetic mouse events on the **system input queue**,
/// where Chromium's input filter accepts them. The trade-off is a brief
/// foreground swap + visible cursor jump (mitigated by saving/restoring the
/// previous foreground HWND and previous cursor position after the click).
///
/// UIAccess constraint: `SetForegroundWindow` is restricted from non-UIAccess
/// processes when not driven by user input. The `cua-driver-uia` worker runs
/// at UIAccess integrity precisely so this restriction is lifted; outside the
/// worker, the foreground swap may silently fail and SendInput land on the
/// wrong window. Callers should funnel Chromium coord clicks through the
/// uia worker (the MCP proxy already prefers the uia pipe over the regular
/// pipe when both are running).
///
/// **画面**座標 `(sx, sy)` に、システム入力キューへの `SendInput` でクリックする。
/// クリックが `target` に届くよう、一時的にそこへフォーカスを移す。
///
/// `post_click_screen` と別にこれが必要な理由: Chromium 系ブラウザーのトップレベルフレーム HWND
/// （または子孫の Chrome_RenderWidgetHostHWND）へ PostMessage(WM_LBUTTONDOWN) を送っても、DOM の
/// `onclick` / `mousedown` ハンドラーは発火しない。Chromium の入力スレッド構成は、`SendInput` のキュー
/// 由来のイベントを要求する。修飾キー状態のホットキー配送を壊したのと同じ制約（#1614/#1618）が、
/// Chromium コンテンツへの座標クリックにも当てはまる（#1623）。
///
/// `SendInput` は合成したマウスイベントを**システム入力キュー**に置き、Chromium の入力フィルターは
/// それを受け付ける。代償は一時的な前面切り替えと目に見えるカーソルの跳びで、クリック後に元の前面
/// HWND とカーソル位置を復元して影響を抑える。
///
/// UIAccess の制約: UIAccess を持たないプロセスは、ユーザー入力が起点でない場合 `SetForegroundWindow` を
/// 制限される。`cua-driver-uia` ワーカーはこの制限を外すため UIAccess の整合性で動く。ワーカー以外では
/// 前面切り替えが黙って失敗し、SendInput が別のウィンドウに届くおそれがある。呼び出し元は Chromium への
/// 座標クリックを uia ワーカー経由にすべきである（両方動いていれば MCP プロキシはすでに uia パイプを優先する）。
pub fn send_click_synthesized(
    target: u64,
    sx: i32,
    sy: i32,
    count: usize,
    button: &str,
) -> Result<()> {
    send_click_synthesized_mods(target, sx, sy, count, button, &[])
}

/// Like [`send_click_synthesized`] but HOLDS the named modifier keys
/// (cmd/shift/option/ctrl) for the duration of the click: modifier-down via
/// SendInput before the click sequence, modifier-up after. Mirrors the macOS
/// click `modifier` surface. Only this SendInput (foreground / desktop-scope)
/// path can carry modifiers — the background UIA-Invoke and PostMessage paths
/// have no keyboard state to hold them, so a `modifier` passed to a background
/// pixel/element click is necessarily ignored on those rungs.
///
/// [`send_click_synthesized`] と同様だが、クリックの間、指定した修飾キー（cmd/shift/option/ctrl）を
/// 押し続ける。クリック列の前に SendInput で修飾キーを押し、後で離す。macOS のクリックの `modifier`
/// 引数に対応する。修飾キーを伴えるのはこの SendInput（前面/デスクトップ範囲）経路だけで、
/// バックグラウンドの UIA-Invoke や PostMessage 経路には押し続けるキーボード状態がないため、
/// バックグラウンドのピクセル/要素クリックに渡された `modifier` は必然的に無視される。
///
/// 【補足】内部では `send_click_synthesized_mods_impl(..., activate=false)` を呼ぶ。
/// activate=false は「前面化せず、一時的に最前面（TOPMOST）表示にして座標で届ける」方式。
pub fn send_click_synthesized_mods(
    target: u64,
    sx: i32,
    sy: i32,
    count: usize,
    button: &str,
    modifiers: &[&str],
) -> Result<()> {
    send_click_synthesized_mods_impl(target, sx, sy, count, button, modifiers, false)
}

/// SendInput click for an explicit foreground request. Unlike the historical
/// z-order-assisted path, this activates the target and does not add
/// `WS_EX_NOACTIVATE`, so retained-mode frameworks such as WPF process the
/// system-queue pointer event. The caller owns any later foreground restore.
///
/// 明示的な前面配送の要求に対する SendInput クリック。従来の重ね順（z-order）補助の経路と違い、
/// 対象をアクティブにし `WS_EX_NOACTIVATE` も付けないので、WPF のような保持モード（retained-mode）
/// フレームワークでもシステムキューのポインターイベントが処理される。その後の前面復元は呼び出し元の責任。
///
/// 【注意: 実装との差異】最後の一文に反し、実装は `with_confirmed_foreground` を使うため、
/// 前面の復元はこの関数の中で行われる。
///
/// 【補足】処理: 前面化を確認 → 修飾キー押下 → クリックごとに物理入力割り込みと前面維持を確認し、
/// カーソル移動 + 押下/解放を SendInput → 修飾キー解放（失敗時も必ず実行）。
pub fn send_click_synthesized_active_mods(
    target: u64,
    sx: i32,
    sy: i32,
    count: usize,
    button: &str,
    modifiers: &[&str],
) -> Result<()> {
    super::keyboard::with_confirmed_foreground(
        HWND(target as *mut _),
        "click delivery",
        || Ok(()),
        |_, owner| {
            let (downs, ups) = super::keyboard::modifier_hold_inputs(modifiers);
            super::user_input::checkpoint()?;
            unsafe {
                if !downs.is_empty()
                    && SendInput(&downs, std::mem::size_of::<INPUT>() as i32) as usize
                        != downs.len()
                {
                    let _ = SendInput(&ups, std::mem::size_of::<INPUT>() as i32);
                    bail!("SendInput inserted partial modifiers; observe before retrying");
                }
            }
            let result = (|| {
                for index in 0..count.max(1) {
                    super::user_input::checkpoint()?;
                    if !crate::win32::foreground_matches_target_or_owned_window(owner, unsafe {
                        GetForegroundWindow().0 as u64
                    }) {
                        bail!("foreground_lost: target changed; remaining clicks were not sent");
                    }
                    let (down, up) = match button {
                        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
                        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
                        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
                    };
                    move_cursor_desktop(sx, sy)?;
                    let events = [down, up].map(|flag| INPUT {
                        r#type: INPUT_MOUSE,
                        Anonymous: INPUT_0 {
                            mi: MOUSEINPUT {
                                dwFlags: flag,
                                ..Default::default()
                            },
                        },
                    });
                    let sent = unsafe { SendInput(&events, std::mem::size_of::<INPUT>() as i32) };
                    if sent != 2 {
                        unsafe {
                            let _ = SendInput(&events[1..], std::mem::size_of::<INPUT>() as i32);
                        }
                        bail!("SendInput inserted partial click; observe before retrying");
                    }
                    if index + 1 < count {
                        sleep(Duration::from_millis(80));
                    }
                }
                Ok(())
            })();
            unsafe {
                if !ups.is_empty() {
                    let _ = SendInput(&ups, std::mem::size_of::<INPUT>() as i32);
                }
            }
            result
        },
    )
}

// 【補足】`send_click_synthesized_mods` の実装本体。`activate` で 2 方式を切り替える:
// - activate=true: force_foreground_assisted で本当に前面化し、確認できなければ何も送らずエラー。
// - activate=false: 前面化はせず、SetWindowPos(HWND_TOPMOST, SWP_NOACTIVATE) で一時的に最前面表示にし、
//   NoActivateGuard でクリックによるアクティブ化を防ぐ。終了後は TOPMOST を戻し、元の前面ウィンドウを
//   重ね順の先頭に戻し、カーソル位置も復元する。
// 現在の公開関数からは activate=false でのみ呼ばれる。
fn send_click_synthesized_mods_impl(
    target: u64,
    sx: i32,
    sy: i32,
    count: usize,
    button: &str,
    modifiers: &[&str],
    activate: bool,
) -> Result<()> {
    let target = HWND(target as *mut _);
    if target.0.is_null() {
        bail!("invalid target hwnd");
    }
    if let Some(msg) = crate::input::send_input_blocked_by_uipi(target.0 as u64) {
        bail!(msg);
    }

    let (down_flag, up_flag) = match button {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    };

    // Convert screen pixel coords to normalized absolute coords spanning the
    // virtual desktop (0..65535 across the union of all monitors). This is
    // what `MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK` expects.
    //
    // Without VIRTUALDESK the coords are relative to the primary monitor only;
    // multi-monitor setups would misroute. Better to always use VIRTUALDESK.
    //
    // Math lives in `crate::virtualdesk` so it can be unit-tested cross-platform
    // (no Win32 runtime required) — see issue #1979 for the negative-offset
    // multi-monitor case the tests there pin down.
    // 画面上のピクセル座標を、仮想デスクトップ全体にわたる正規化済みの絶対座標に変換する。
    // 全モニターを合わせた範囲が 0..65535 に対応し、
    // `MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK` はこの座標を受け取る。
    //
    // VIRTUALDESK を指定しないとプライマリーモニターだけが座標の基準になり、
    // 複数モニターでは誤った位置に届くため、常に VIRTUALDESK を使うのがよい。
    //
    // 座標の計算は `crate::virtualdesk` に置いてあり、Win32 ランタイムがなくても単体テストを実行できる。
    // 複数モニターの配置でオフセットが負になるテストケースは #1979 を参照。
    let (vd_x, vd_y) = unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
        )
    };
    let (vd_w, vd_h) = unsafe {
        (
            GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1),
            GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1),
        )
    };
    let (norm_x, norm_y) =
        crate::virtualdesk::to_virtualdesk_absolute(sx, sy, vd_x, vd_y, vd_w, vd_h);

    let move_input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: norm_x,
                dy: norm_y,
                mouseData: 0,
                dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let down_input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: down_flag,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let up_input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: up_flag,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };

    unsafe {
        // Save previous foreground + cursor position so we can restore.
        // 後で復元できるよう、元の前面ウィンドウとカーソル位置を保存する。
        let prev_fg = GetForegroundWindow();
        let mut prev_cursor = POINT::default();
        let _ = GetCursorPos(&mut prev_cursor);

        // Bring the target to the top of the VISIBLE z-order so the
        // coordinate-routed SendInput mouse click lands on it — WITHOUT stealing
        // focus. `SetWindowPos(HWND_TOPMOST, SWP_NOACTIVATE)` is **lock-free**:
        // it works from a non-UIAccess process even on a maxed foreground-lock
        // (unlike `SetForegroundWindow`, which the lock denies), and sends no
        // WM_ACTIVATE. `NoActivateGuard` then keeps the click itself from
        // activating the target. This is the macOS-aligned "front → act →
        // restore" for pointer input, done the one Windows way that doesn't
        // need UIAccess — the technique the OG GTK path used. (Keyboard
        // foreground still needs *real* focus; only pointer can be z-routed.)
        // Capture whether the target was ALREADY always-on-top so we don't strip
        // that state on restore — only demote below if WE promoted it.
        // 座標で振り分けられる SendInput のクリックが対象に届くよう、フォーカスを奪わずに
        // 対象を「見えている」重ね順の先頭に出す。`SetWindowPos(HWND_TOPMOST, SWP_NOACTIVATE)` は
        // **ロックの影響を受けない**: 前面ロックが最大でも UIAccess のないプロセスから動作し
        // （ロックに拒否される `SetForegroundWindow` と違う）、WM_ACTIVATE も送らない。さらに
        // `NoActivateGuard` がクリック自体による対象のアクティブ化を防ぐ。これはポインター入力における
        // macOS と揃えた「前に出す → 操作 → 戻す」を、UIAccess 不要な唯一の Windows の方法で行うもので、
        // 初期の GTK 経路が使っていた手法である（キーボードの前面配送には*本当の*フォーカスが要り、
        // 重ね順で振り分けられるのはポインターだけ）。
        // 対象が元々「常に手前に表示」だったかを記録し、復元時にその状態を消さないようにする。
        // 自分が TOPMOST にした場合だけ後で元に戻す。
        let was_topmost = (GetWindowLongPtrW(target, GWL_EXSTYLE) as u32) & WS_EX_TOPMOST.0 != 0;
        if activate && !crate::input::force_foreground_assisted(target).0 {
            let actual = GetForegroundWindow();
            bail!(
                "foreground_unavailable: Windows did not activate exact target HWND {:?} \
                 (actual foreground HWND {:?}); no mouse input was sent",
                target.0,
                actual.0
            );
        }
        if activate && crate::win32::capture_foreground_target(target.0 as usize as u64).is_none() {
            bail!(
                "foreground_unavailable: exact target HWND {:?} disappeared before mouse \
                 input could be sent",
                target.0
            );
        }
        let noactivate = (!activate).then(|| crate::input::NoActivateGuard::arm(target));
        if !activate {
            let _ = SetWindowPos(
                target,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
            );
        }

        // Move the cursor so the OS hover state matches before the click; the
        // MOUSEEVENTF_MOVE input ensures Chromium's input filter sees a
        // coordinated move event.
        // クリック前に OS のホバー状態を合わせるためカーソルを動かす。MOUSEEVENTF_MOVE の入力により、
        // Chromium の入力フィルターにも座標の揃った移動イベントが見える。
        let _ = SetCursorPos(sx, sy);

        // Hold modifier keys (ctrl/shift/alt/win) across the click — the macOS
        // `modifier` surface. Pressed via the system input queue so apps that
        // poll GetKeyState (WPF, Chromium) observe the held state, then released
        // after the click loop below.
        // クリックの間、修飾キー（ctrl/shift/alt/win）を押し続ける（macOS の `modifier` 引数に対応）。
        // システム入力キュー経由で押すので、GetKeyState を調べるアプリ（WPF、Chromium）にも押下状態が見え、
        // 下のクリックループの後で離す。
        let (mod_downs, mod_ups) = crate::input::keyboard::modifier_hold_inputs(modifiers);
        let mut sent_ok = true;
        if !mod_downs.is_empty() {
            let sent = SendInput(&mod_downs, std::mem::size_of::<INPUT>() as i32);
            sent_ok = sent as usize == mod_downs.len();
            sleep(Duration::from_millis(5));
        }

        let count = count.max(1);
        for i in 0..count {
            if !sent_ok {
                break;
            }
            // Only the move record carries absolute coordinates. Button-only
            // records act at the current pointer position; adding ABSOLUTE to
            // them can prevent retained-mode controls from seeing the press.
            // 絶対座標を持つのは移動のレコードだけ。ボタンだけのレコードは現在のポインター位置で作用し、
            // そこに ABSOLUTE を付けると保持モードのコントロールが押下を認識しないことがある。
            let events = [move_input, down_input, up_input];
            let sent = SendInput(&events, std::mem::size_of::<INPUT>() as i32);
            if sent as usize != events.len() {
                sent_ok = false;
                break;
            }
            if i + 1 < count {
                sleep(Duration::from_millis(80));
            }
        }

        // Release any held modifiers (reverse order) before restoring z-order.
        // 重ね順を戻す前に、押し続けていた修飾キーを（逆順で）離す。
        if !mod_ups.is_empty() {
            let released = SendInput(&mod_ups, std::mem::size_of::<INPUT>() as i32);
            if released as usize != mod_ups.len() {
                // A second release attempt is safe and reduces the chance of a
                // partially inserted chord leaving system modifier state held.
                // 2 回目の解放を試しても安全で、一部だけ挿入された組み合わせのせいで
                // システムの修飾キーが押されたまま残る可能性を下げられる。
                let _ = SendInput(&mod_ups, std::mem::size_of::<INPUT>() as i32);
                sent_ok = false;
            }
        }

        // Let the target process mouse-up before any background-route restore.
        // Retained-mode frameworks establish capture/focus on mouse-down and can
        // lose the click if the real cursor is warped away while those queued
        // messages are still being dispatched.
        // バックグラウンド経路の復元を行う前に、対象プロセスにマウス解放を処理させる。保持モードの
        // フレームワークはマウス押下でキャプチャやフォーカスを確立するため、キューのメッセージを
        // まだ処理している間に実カーソルを別の場所へ動かすと、クリックを取りこぼすことがある。
        sleep(Duration::from_millis(if activate { 120 } else { 40 }));
        if !was_topmost && !activate {
            let _ = SetWindowPos(
                target,
                HWND_NOTOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
            );
        }
        if !activate {
            if !prev_fg.0.is_null() && prev_fg != target {
                let _ = SetWindowPos(
                    prev_fg,
                    HWND_TOP,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE,
                );
            }
            let _ = SetCursorPos(prev_cursor.x, prev_cursor.y);
        }
        drop(noactivate);
        if !sent_ok {
            bail!(
                "SendInput inserted fewer modifier or mouse events than expected for the \
                 foreground click."
            );
        }
        // The exact target was proven foreground before SendInput, and all
        // requested mouse records were accepted above. From this point the
        // action is committed. A click may synchronously open a modal, popup,
        // or another application window, so post-action foreground state must
        // not retroactively turn the committed input into a refusal.
        // SendInput の前に対象が前面であることを確認し、要求したマウスのレコードもすべて受理された。
        // この時点で操作は確定している。クリックによってモーダル、ポップアップ、別アプリのウィンドウが
        // 同期的に開くこともあるので、操作後の前面状態を理由に、確定済みの入力をさかのぼって拒否扱いにしてはならない。
    }

    Ok(())
}

/// Press-hold-move-release drag via `SendInput`. Companion to
/// [`send_click_synthesized`] for the `drag` tool's `delivery_mode:"foreground"`
/// path.
///
/// Why a SendInput drag is needed at all: the PostMessage drag path posts
/// `WM_LBUTTONDOWN` + `WM_MOUSEMOVE`s + `WM_LBUTTONUP` to the target HWND.
/// PostMessage does NOT update the per-thread keyboard state that
/// `GetKeyState(VK_LBUTTON)` reads, so frameworks that poll the button-held
/// state during their drag handler (WPF's Thumb.IsDragging logic does this
/// via Mouse.LeftButton, which polls GetKeyState) never observe the button
/// as down and the drag is a no-op. SendInput goes through the system
/// input queue and DOES update GetKeyState, so a WPF Slider thumb actually
/// tracks the drag.
///
/// Same UIAccess constraints as [`send_click_synthesized`] — the
/// `SetForegroundWindow` swap is rejected from non-UIAccess processes
/// when foreground-lock is active; route through `qwen-cua-driver-uia.exe`
/// for reliable operation.
///
/// `SendInput` による押下→保持→移動→解放のドラッグ。`drag` ツールの
/// `delivery_mode:"foreground"` 経路向けで、[`send_click_synthesized`] の相方。
///
/// そもそも SendInput のドラッグが必要な理由: PostMessage のドラッグ経路は `WM_LBUTTONDOWN` + 複数の
/// `WM_MOUSEMOVE` + `WM_LBUTTONUP` を対象 HWND に送る。PostMessage は `GetKeyState(VK_LBUTTON)` が読む
/// スレッドごとのキーボード状態を更新しないので、ドラッグ処理中にボタンの押下状態を調べるフレームワーク
/// （WPF の Thumb.IsDragging は GetKeyState を調べる Mouse.LeftButton を使う）にはボタンが押されて見えず、
/// ドラッグは何も起こさない。SendInput はシステム入力キューを通り GetKeyState も更新するので、
/// WPF の Slider のつまみが実際にドラッグに追従する。
///
/// UIAccess の制約は [`send_click_synthesized`] と同じで、前面ロックが有効なとき UIAccess のないプロセスからの
/// `SetForegroundWindow` 切り替えは拒否される。安定して動かすには `qwen-cua-driver-uia.exe` 経由にする。
///
/// 【補足】処理: 前面化を確認 → 始点へカーソル移動・押下 → `steps` 回、物理入力割り込みと前面維持を確認しつつ
/// 補間位置へ移動 → 成否にかかわらず必ず解放を送る（ボタン押しっぱなしを防ぐ）。
pub fn send_drag_synthesized(
    target: u64,
    sx_from: i32,
    sy_from: i32,
    sx_to: i32,
    sy_to: i32,
    duration_ms: u64,
    steps: usize,
    button: &str,
) -> Result<()> {
    super::keyboard::with_confirmed_foreground(
        HWND(target as *mut _),
        "drag delivery",
        || Ok(()),
        |_, owner| {
            let (down, up) = match button {
                "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
                "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
                _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
            };
            let event = |flag| INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dwFlags: flag,
                        ..Default::default()
                    },
                },
            };
            super::user_input::checkpoint()?;
            move_cursor_desktop(sx_from, sy_from)?;
            unsafe {
                if SendInput(&[event(down)], std::mem::size_of::<INPUT>() as i32) != 1 {
                    bail!("SendInput drag press was not accepted");
                }
            }
            let result = (|| {
                let steps = steps.max(1);
                for step in 1..=steps {
                    super::user_input::checkpoint()?;
                    if !crate::win32::foreground_matches_target_or_owned_window(owner, unsafe {
                        GetForegroundWindow().0 as u64
                    }) {
                        bail!("foreground_lost: drag stopped; observe before retrying");
                    }
                    let fraction = step as f64 / steps as f64;
                    move_cursor_desktop(
                        sx_from + ((sx_to - sx_from) as f64 * fraction).round() as i32,
                        sy_from + ((sy_to - sy_from) as f64 * fraction).round() as i32,
                    )?;
                    if unsafe {
                        SendInput(
                            &[event(MOUSEEVENTF_MOVE)],
                            std::mem::size_of::<INPUT>() as i32,
                        )
                    } != 1
                    {
                        bail!("SendInput drag motion was not accepted");
                    }
                    sleep(Duration::from_millis(duration_ms / steps as u64));
                }
                Ok(())
            })();
            let released = unsafe { SendInput(&[event(up)], std::mem::size_of::<INPUT>() as i32) };
            result.and_then(|()| {
                if released == 1 {
                    Ok(())
                } else {
                    anyhow::bail!("SendInput drag release was not accepted")
                }
            })
        },
    )
}

/// Standard wheel notch delta. A `mouseData` value of `±WHEEL_DELTA` is one
/// detent of the physical mouse wheel.
///
/// ホイールが 1 目盛り動いたときの標準の変化量。
/// 物理ホイールの 1 目盛りが、`mouseData` の `±WHEEL_DELTA` に相当する。
const WHEEL_DELTA: i32 = 120;

/// Compute the `MOUSEINPUT::mouseData` value for a wheel event of `ticks`
/// detents. Positive ticks = wheel forward/up (vertical) or right (horizontal);
/// negative = down / left. `mouseData` is a `u32` field carrying a signed
/// 32-bit delta, so we compute as `i32` then bit-cast to `u32` (this is what
/// the Win32 docs mean by "the value is a multiple of WHEEL_DELTA").
///
/// Factored out of [`send_wheel_synthesized`] so the sign/magnitude encoding is
/// unit-testable without a live display / `SendInput`.
///
/// ホイールが `ticks` 目盛り動いたイベントの `MOUSEINPUT::mouseData` を求める。
/// 正の値は縦ホイールなら前方（上）、横ホイールなら右、負の値はそれぞれ下、左を表す。
/// `mouseData` は符号付き 32 ビットの変化量を格納する `u32` フィールド
/// なので、`i32` で計算し、ビット列を保ったまま `u32` として扱う。
/// Win32 のドキュメントでいう「値は WHEEL_DELTA の倍数」とはこのこと。
///
/// 実画面や `SendInput` を使わず、符号と大きさの表現を単体テストで
/// 確かめられるよう、`send_wheel_synthesized` から切り出している。
fn wheel_mouse_data(ticks: i32) -> u32 {
    (WHEEL_DELTA * ticks) as u32
}

/// Synthesize a single mouse-wheel event at screen coordinates `(sx, sy)` via
/// `SendInput`.
///
/// The OS routes wheel input to the window **under the cursor**, not the
/// foreground window, so we `SetCursorPos(sx, sy)` first to place the wheel
/// over the intended target. `ticks` encodes both magnitude and direction:
/// positive scrolls up (vertical) / right (horizontal), negative scrolls down /
/// left — matching the `MOUSEEVENTF_WHEEL` / `MOUSEEVENTF_HWHEEL` convention
/// where `mouseData = WHEEL_DELTA * ticks`.
///
/// Unlike [`send_click_synthesized`] this does NOT do a foreground swap: wheel
/// delivery follows the cursor, so positioning the cursor is sufficient. The
/// cursor is restored to its previous position afterward.
///
/// 画面座標 `(sx, sy)` で、`SendInput` によりマウスホイールのイベントを 1 回合成する。
///
/// OS はホイール入力を前面ウィンドウではなく**カーソルの下**のウィンドウに送るので、先に
/// `SetCursorPos(sx, sy)` でホイールを目的の対象の上に置く。`ticks` は大きさと向きの両方を表し、
/// 正なら上（縦）/右（横）、負なら下/左へスクロールする。これは `mouseData = WHEEL_DELTA * ticks` とする
/// `MOUSEEVENTF_WHEEL` / `MOUSEEVENTF_HWHEEL` の慣例に合わせている。
///
/// [`send_click_synthesized`] と違い前面切り替えはしない。ホイールの配送はカーソルに従うので、
/// カーソルを置くだけで十分である。終わったらカーソルを元の位置に戻す。
pub fn send_wheel_synthesized(sx: i32, sy: i32, ticks: i32, horizontal: bool) -> Result<()> {
    super::user_input::checkpoint()?;
    let flag = if horizontal {
        MOUSEEVENTF_HWHEEL
    } else {
        MOUSEEVENTF_WHEEL
    };
    let mouse_data = wheel_mouse_data(ticks);

    let wheel_input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: mouse_data,
                dwFlags: flag,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };

    unsafe {
        let mut prev_cursor = POINT::default();
        let _ = GetCursorPos(&mut prev_cursor);

        // Wheel routes to the window under the cursor — place it on the target.
        // ホイールはカーソル下のウィンドウに届くので、カーソルを対象の上に置く。
        let _ = SetCursorPos(sx, sy);

        let events = [wheel_input];
        let sent = SendInput(&events, std::mem::size_of::<INPUT>() as i32);
        if sent as usize != events.len() {
            let _ = SetCursorPos(prev_cursor.x, prev_cursor.y);
            bail!("SendInput inserted {sent}/{} wheel events", events.len());
        }

        // Brief settle, then restore the cursor.
        // 少し待ってからカーソルを戻す。
        sleep(Duration::from_millis(20));
        let _ = SetCursorPos(prev_cursor.x, prev_cursor.y);
    }

    Ok(())
}

/// Return the current foreground window for desktop-scope keyboard and drag
/// operations, which intentionally target whatever the user can currently see.
///
/// デスクトップ全体を対象とするキーボード操作やドラッグ用に、現在の前面ウィンドウを返す。
/// これらの操作では、ユーザーがその時点で見ているものを意図的に対象とする。
pub fn foreground_window() -> Result<u64> {
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.0.is_null() {
        bail!("no foreground window is available");
    }
    Ok(hwnd.0 as u64)
}

/// Move the real OS pointer to a desktop coordinate.
///
/// OS の実際のポインターをデスクトップ上の指定座標に移動する。
pub fn move_cursor_desktop(x: i32, y: i32) -> Result<()> {
    let (dx, dy) = unsafe {
        crate::virtualdesk::to_virtualdesk_absolute(
            x,
            y,
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1),
            GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1),
        )
    };
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                ..Default::default()
            },
        },
    };
    if unsafe { SendInput(&[input], std::mem::size_of::<INPUT>() as i32) } == 1 {
        Ok(())
    } else {
        bail!("SendInput pointer move was not accepted")
    }
}

/// Classify a `WM_NCHITTEST` result into the non-client regions where a
/// posted-message drag can NEVER work: the OS handles caption and border
/// drags with its interactive move/resize modal loop
/// (`WM_NCLBUTTONDOWN` → `DefWindowProc` → `WM_SYSCOMMAND SC_MOVE/SC_SIZE`),
/// which only real pointer input off the system input queue can drive.
/// Posted `WM_MOUSEMOVE` streams are simply discarded, so background
/// delivery must refuse with `background_unavailable` instead of reporting
/// a success that moved nothing.
///
/// `WM_NCHITTEST` の結果を、PostMessage のドラッグでは決して動かせない非クライアント領域に分類する。
/// タイトルバーや枠のドラッグは OS の対話的な移動/サイズ変更モーダルループ
/// （`WM_NCLBUTTONDOWN` → `DefWindowProc` → `WM_SYSCOMMAND SC_MOVE/SC_SIZE`）が処理し、
/// これを動かせるのはシステム入力キューからの実際のポインター入力だけである。送られた
/// `WM_MOUSEMOVE` の列は単に捨てられるので、バックグラウンド配送は何も動かなかったのに成功と報告せず、
/// `background_unavailable` で拒否しなければならない。
pub fn classify_nc_move_resize_hit(hit: isize) -> Option<&'static str> {
    // Constant values per winuser.h; kept as literals because the windows
    // crate exposes hit-test codes as u32 while SendMessage returns LRESULT.
    // 定数値は winuser.h に従う。
    // windows クレートが返すヒットテストのコードは u32 だが、
    // SendMessage の戻り値は LRESULT なので、ここではリテラルのまま使う。
    match hit {
        2 => Some("caption / title bar"), // HTCAPTION （タイトルバー）
        4 => Some("size box"),            // HTGROWBOX / HTSIZE （サイズ変更グリップ）
        10..=17 => Some("resize border"), // HTLEFT..HTBOTTOMRIGHT （左端〜右下隅のサイズ変更用の枠）
        _ => None,
    }
}

/// Screen-coordinate `WM_NCHITTEST` against the drag target's top-level
/// window. Returns the human-readable region name when the point falls on a
/// caption / resize border (the regions a posted drag cannot actuate), else
/// `None`. Uses `SendMessageTimeoutW(SMTO_ABORTIFHUNG)` so a hung target
/// cannot wedge the daemon; timeouts fail open (`None`) — the posted drag
/// then proceeds exactly as before this check existed.
///
/// ドラッグ対象のトップレベルウィンドウに画面座標で `WM_NCHITTEST` を行う。点がタイトルバーや
/// サイズ変更の枠（PostMessage のドラッグでは動かせない領域）にあれば、人が読める領域名を返し、
/// そうでなければ `None`。`SendMessageTimeoutW(SMTO_ABORTIFHUNG)` を使うので、応答しない対象が
/// デーモンを固まらせることはない。タイムアウト時は許可側に倒し（`None`）、PostMessage のドラッグは
/// このチェックが無かったときと同じように進む。
///
/// 【補足】呼び出し元: tools/impl_.rs の drag ツールが、背面ドラッグの前にこれで判定し、
/// 該当すれば `background_unavailable` を返す。
pub fn non_client_move_resize_hit(root: u64, sx: i32, sy: i32) -> Option<&'static str> {
    use windows::Win32::UI::WindowsAndMessaging::{
        SendMessageTimeoutW, SMTO_ABORTIFHUNG, WM_NCHITTEST,
    };
    if root == 0 {
        return None;
    }
    let hwnd = HWND(root as *mut _);
    // Hit-test the top-level frame: the caption belongs to the root window
    // even when the caller resolved a child HWND as the drag target.
    // 呼び出し元が子ウィンドウの HWND をドラッグ対象に選んだ場合も、タイトルバーは
    // ルートウィンドウに属するため、最上位フレームでヒットテストする。
    let top = unsafe { GetAncestor(hwnd, GA_ROOT) };
    let top = if top.0.is_null() { hwnd } else { top };
    // WM_NCHITTEST takes SCREEN coordinates packed in LPARAM (signed 16-bit
    // each — correct for any virtual-desktop position within ±32767).
    // WM_NCHITTEST には画面座標を LPARAM に詰めて渡す。
    // 各軸は符号付き 16 ビットで、仮想デスクトップの ±32767 の範囲内にある位置を正しく表せる。
    let lp = LPARAM((((sy as i16 as u16 as u32) << 16) | (sx as i16 as u16 as u32)) as isize);
    let mut result: usize = 0;
    let ok = unsafe {
        SendMessageTimeoutW(
            top,
            WM_NCHITTEST,
            WPARAM(0),
            lp,
            SMTO_ABORTIFHUNG,
            200, // ms — a live window answers this in microseconds
            // 単位はミリ秒。
            // 応答可能なウィンドウならマイクロ秒単位で応答する。
            Some(&mut result),
        )
    };
    if ok.0 == 0 {
        return None; // timed out / hung target: fail open, post as before （タイムアウト/応答なしの対象: 許可側に倒し、従来どおり送る）
    }
    classify_nc_move_resize_hit(result as isize)
}

// 【補足】テスト: ヒットテスト値の分類が、タイトルバー・サイズ変更グリップ・枠だけを「背面ドラッグ不可」とし、
// クライアント領域（HTCLIENT）やシステムメニュー、サイズ変更不可の縁などは対象外にすることを確認する。
#[cfg(test)]
mod nc_hit_tests {
    use super::classify_nc_move_resize_hit;

    #[test]
    fn caption_and_borders_refuse_posted_drags_client_area_does_not() {
        assert_eq!(
            classify_nc_move_resize_hit(2), // HTCAPTION （タイトルバー）
            Some("caption / title bar")
        );
        assert_eq!(classify_nc_move_resize_hit(4), Some("size box")); // HTGROWBOX （サイズ変更グリップ）
        for border in 10..=17 {
            // HTLEFT..HTBOTTOMRIGHT （左端〜右下隅の枠）
            assert_eq!(classify_nc_move_resize_hit(border), Some("resize border"));
        }
        assert_eq!(classify_nc_move_resize_hit(1), None); // HTCLIENT （クライアント領域）
        assert_eq!(classify_nc_move_resize_hit(0), None); // HTNOWHERE （どこにも該当しない）
        assert_eq!(classify_nc_move_resize_hit(3), None); // HTSYSMENU (click, not drag-move)
                                                          // HTSYSMENU はクリックの対象。
                                                          // ドラッグによる移動の対象外。
        assert_eq!(classify_nc_move_resize_hit(-1), None); // HTERROR （エラー）
        assert_eq!(classify_nc_move_resize_hit(18), None); // HTBORDER (non-resizable edge)
                                                           // HTBORDER はサイズを変更できない縁。
    }
}

// 【補足】テスト: (1) 背面ダブルクリックで 2 回目の押下が WM_LBUTTONDBLCLK になること（CS_DBLCLKS 非対応なら常に DOWN）、
// (2) ホイールの mouseData が ticks × 120 を u32 にビット変換した値になること（負数は 2 の補数表現）を検証する。
#[cfg(test)]
mod wheel_tests {
    use super::{posted_press_message, wheel_mouse_data, WHEEL_DELTA};
    use windows::Win32::UI::WindowsAndMessaging::{WM_LBUTTONDBLCLK, WM_LBUTTONDOWN};

    #[test]
    fn posted_double_click_uses_the_win32_double_click_message() {
        assert_eq!(
            posted_press_message(WM_LBUTTONDOWN, WM_LBUTTONDBLCLK, 0, true),
            WM_LBUTTONDOWN
        );
        assert_eq!(
            posted_press_message(WM_LBUTTONDOWN, WM_LBUTTONDBLCLK, 1, true),
            WM_LBUTTONDBLCLK
        );
        assert_eq!(
            posted_press_message(WM_LBUTTONDOWN, WM_LBUTTONDBLCLK, 2, true),
            WM_LBUTTONDOWN
        );
        assert_eq!(
            posted_press_message(WM_LBUTTONDOWN, WM_LBUTTONDBLCLK, 1, false),
            WM_LBUTTONDOWN
        );
    }

    #[test]
    fn wheel_data_up_is_positive_one_notch() {
        // +1 tick (up / right) → +WHEEL_DELTA, bit-cast to u32.
        // +1 目盛り（上または右）は +WHEEL_DELTA。
        // ビット列を保ったまま u32 として扱う。
        assert_eq!(wheel_mouse_data(1), WHEEL_DELTA as u32);
        assert_eq!(wheel_mouse_data(1), 120u32);
    }

    #[test]
    fn wheel_data_down_is_negative_one_notch() {
        // -1 tick (down / left) → -WHEEL_DELTA, bit-cast: 0xFFFFFF88.
        // -1 目盛り（下または左）は -WHEEL_DELTA。
        // ビット列をそのまま読み替えると 0xFFFFFF88。
        assert_eq!(wheel_mouse_data(-1), (-WHEEL_DELTA) as u32);
        assert_eq!(wheel_mouse_data(-1), 0xFFFF_FF88);
    }

    #[test]
    fn wheel_data_scales_with_ticks() {
        assert_eq!(wheel_mouse_data(3), (3 * WHEEL_DELTA) as u32);
        assert_eq!(wheel_mouse_data(3), 360u32);
        assert_eq!(wheel_mouse_data(-3) as i32, -360);
    }

    #[test]
    fn wheel_data_zero_is_zero() {
        assert_eq!(wheel_mouse_data(0), 0);
    }
}
