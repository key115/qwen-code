//! Foreground-steal bypass for UWP / XAML / WinUI UIA activation calls.
//!
//! UWP/XAML/WinUI apps self-foreground during UIA `InvokePattern.Invoke`
//! (and `ExpandCollapse.Expand`, `Toggle.Toggle`, `SelectionItem.Select` —
//! anything the XAML message-loop processes as an input-like event). The
//! XAML host unconditionally calls `SetForegroundWindow(self)` when handling
//! those, stealing focus from whatever the user had on top.
//!
//! Wrapping the call in `EnableWindow(host, FALSE) / call / EnableWindow(host, TRUE)`
//! silently suppresses the self-activation while letting the UIA pattern call
//! still execute — UIA pattern delivery uses the kernel accessibility channel,
//! not the input queue gated by `EnableWindow`.
//!
//! Empirical evidence (`flash-repro/14-multi-uwp-v3.ps1`, 2026-05-24):
//!   - Baseline UIA Invoke against UWP Calculator num5 button: user's
//!     foreground window dropped below the target in 91% of poller samples.
//!   - With this bypass: 0/507 z-drops across Calculator, Clock, Settings.
//!
//! Chromium / Electron hosts (`Chrome_WidgetWin_*`) exhibit the identical
//! self-foreground during UIA `Invoke` and are covered by the same shield (the
//! gate also accepts `is_chromium_target_window`). On Windows their content
//! window calls `SetForegroundWindow(self)` from the Invoke handler — measured
//! 7/8 background ax-bg actions stole focus before this; the `EnableWindow`
//! shield blocks it because a disabled top-level cannot become foreground while
//! the Invoke still lands over the a11y channel.
//!
//! Non-UWP / non-Chromium classic Win32 apps don't exhibit the bug
//! (`flash-repro/15-non-uwp.ps1`, Notepad: 0/45 baseline z-drops). The bypass
//! is therefore gated on `is_xaml_host_hwnd || is_chromium_target_window` and is
//! a no-op for other hosts.
//!
//! 日本語
//! UWP / XAML / WinUI 向けの UIA アクティベーション呼び出しで、フォーカスの横取り
//! （foreground steal）を回避する仕組み。
//!
//! UWP/XAML/WinUI アプリは UIA の `InvokePattern.Invoke`（および `ExpandCollapse.Expand`、
//! `Toggle.Toggle`、`SelectionItem.Select` など、XAML のメッセージループが入力に近いイベントとして
//! 処理するもの全般）を受けると、自分自身を前面化する。XAML ホストはこれらの処理中に
//! 無条件で `SetForegroundWindow(self)` を呼ぶため、ユーザーが前面にしていたウィンドウから
//! フォーカスを奪ってしまう。
//!
//! 呼び出しを `EnableWindow(host, FALSE) / 呼び出し / EnableWindow(host, TRUE)` で挟むと、
//! UIA パターン呼び出し自体は実行させたまま、自己アクティベーションだけを黙って抑止できる。
//! UIA パターンの配送はカーネルのアクセシビリティ経路を通り、`EnableWindow` が制御する
//! 入力キューは通らないためである。
//!
//! 実測による根拠（`flash-repro/14-multi-uwp-v3.ps1`、2026-05-24）:
//!   - 対策なしで UWP 電卓の「5」ボタンに UIA Invoke を行うと、ポーリングしたサンプルの 91% で
//!     ユーザーの前面ウィンドウが対象の下に沈んだ。
//!   - この回避策ありでは、電卓・時計・設定アプリで Z 順の沈み込み 0/507。
//!
//! Chromium / Electron ホスト（`Chrome_WidgetWin_*`）も UIA `Invoke` 中に同じ自己前面化を起こすため、
//! 同じ防御で対象にしている（判定条件は `is_chromium_target_window` も受け付ける）。Windows では
//! コンテンツウィンドウが Invoke ハンドラーから `SetForegroundWindow(self)` を呼び、対策前は
//! バックグラウンドの ax-bg 操作 8 回中 7 回でフォーカスを奪っていた。無効化（disabled）された
//! トップレベルウィンドウは前面になれない一方で、Invoke はアクセシビリティ（a11y）経路で届くので、
//! `EnableWindow` による防御でこれを防げる。
//!
//! UWP でも Chromium でもない従来型 Win32 アプリではこの問題は起きない
//! （`flash-repro/15-non-uwp.ps1`、メモ帳: 対策なしでも沈み込み 0/45）。そのため回避策は
//! `is_xaml_host_hwnd || is_chromium_target_window` のときだけ有効で、それ以外のホストでは何もしない。

// 【補足】このファイルの役割: エージェントがバックグラウンドのウィンドウを UIA で操作したとき、
// 対象アプリが勝手に前面に出てユーザーの作業を邪魔するのを防ぐ。
// 主な呼び出し元は tools/impl_.rs のクリック・トグル・展開・選択などの処理で、
// `run_with_uwp_bypass(hwnd, || { UIA 呼び出し })` の形で UIA 操作をクロージャごと包む。
// 仕組みの流れ:
//   1. make_guard() が対象が XAML/UWP か Chromium かを判定する（それ以外なら何もしない）。
//   2. 該当すればルートウィンドウを EnableWindow(FALSE) で一時的に無効化する。
//   3. クロージャ（UIA 呼び出し）を実行する。
//   4. スコープを抜けると DisabledHwndGuard の Drop で元の有効/無効状態に戻す。
// HWND は Windows のウィンドウハンドル（ウィンドウを識別する不透明なポインタ値）。

use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Input::KeyboardAndMouse::EnableWindow;
use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GA_ROOT};

/// RAII guard that disables a window on construction and restores its
/// previous enabled-state on Drop. Always re-arms on Drop even if the
/// wrapped action panics.
///
/// 日本語
/// 生成時にウィンドウを無効化し、Drop 時に元の有効/無効状態へ戻す RAII ガード。
/// 包んだ処理が panic しても、Drop で必ず元に戻す。
///
/// 【補足】RAII（Resource Acquisition Is Initialization）は「値の寿命＝リソースの確保期間」とする Rust/C++ の定石。
/// Java の try-with-resources と AutoCloseable#close() に近いが、Rust ではスコープを抜けると
/// 自動で drop() が呼ばれるので明示的な try が不要。armed=false のときは何もしない（null HWND 用）。
pub struct DisabledHwndGuard {
    hwnd: HWND,
    was_enabled: bool,
    armed: bool,
}

impl DisabledHwndGuard {
    /// Disable `hwnd` for the lifetime of the guard. No-op for null HWND. （ガードが生きている間 `hwnd` を無効化する。null の HWND なら何もしない）
    pub fn disable(hwnd: HWND) -> Self {
        if hwnd.0.is_null() {
            return Self {
                hwnd,
                was_enabled: false,
                armed: false,
            };
        }
        // `EnableWindow` returns nonzero iff the window was *previously
        // disabled* — invert to get the "was enabled" state we want to
        // restore at Drop time.
    //
    // 日本語
    // `EnableWindow` は「呼び出し前にウィンドウが無効だった」ときに限り非ゼロを返す。
    // Drop 時に戻したいのは「有効だったか」なので、結果を反転して使う。
    // 【補足】元から無効なウィンドウを Drop で誤って有効化しないために、元の状態を記録している。
        let was_disabled = unsafe { EnableWindow(hwnd, false).as_bool() };
        Self {
            hwnd,
            was_enabled: !was_disabled,
            armed: true,
        }
    }
}

impl Drop for DisabledHwndGuard {
    fn drop(&mut self) {
        if self.armed {
            unsafe {
                let _ = EnableWindow(self.hwnd, self.was_enabled);
            }
        }
    }
}

/// Wrap an activation closure (Invoke / Expand / Toggle / SelectionItem.Select)
/// in a UWP foreground-steal bypass.
///
/// `host_hwnd` is the top-level HWND of the window that contains the target
/// UIA element. When it identifies as an XAML host (`is_xaml_host_hwnd`), the
/// HWND is disabled for the duration of `action`. For non-XAML / classic
/// Win32 hosts the closure runs unmodified — empirically those don't
/// self-foreground via the input-queue path that EnableWindow gates.
///
/// **Known limitation, WPF Buttons / TextBoxes:** WPF's automation peers
/// call `UIElement.Focus()` synchronously during the UIA Invoke /
/// ValuePattern.SetValue handler. `Focus()` routes through
/// `SetForegroundWindow`, which is NOT gated by EnableWindow. The bypass
/// has no effect there, and the daemon WILL transiently steal foreground
/// from the user. Restoring foreground from a non-UIAccess process is
/// blocked by the foreground-lock, so the only mitigation is to spawn
/// qwen-cua-driver-uia.exe (UIAccess-manifested worker) and route UIA
/// activations through it. See PR #1699 bg-modality tests for the
/// regression guards.
///
/// 日本語
/// アクティベーション用のクロージャ（Invoke / Expand / Toggle / SelectionItem.Select）を、
/// UWP のフォーカス横取り回避で包んで実行する。
///
/// `host_hwnd` は対象 UIA 要素を含むウィンドウのトップレベル HWND。それが XAML ホスト
/// （`is_xaml_host_hwnd`）と判定されれば、`action` の実行中その HWND を無効化する。
/// XAML でない従来型 Win32 ホストではクロージャをそのまま実行する。実測上、それらは
/// EnableWindow が制御する入力キュー経由で自己前面化しないためである。
///
/// **既知の制限（WPF の Button / TextBox）:** WPF のオートメーションピアは、UIA の Invoke /
/// ValuePattern.SetValue ハンドラー内で同期的に `UIElement.Focus()` を呼ぶ。`Focus()` は
/// `SetForegroundWindow` を経由し、これは EnableWindow では止められない。そのためこの回避策は
/// 効かず、デーモンは一時的にユーザーから前面を奪ってしまう。UIAccess を持たないプロセスから
/// 前面を取り戻す操作はフォアグラウンドロックで禁止されているため、唯一の対策は
/// qwen-cua-driver-uia.exe（UIAccess マニフェスト付きのワーカー）を起動し、UIA の
/// アクティベーションをそこ経由で行うこと。回帰防止テストは PR #1699 の bg-modality テストを参照。
///
/// 【補足】ジェネリクス `<T>` と `impl FnOnce() -> T` により、任意の戻り値型のクロージャを受け取り、
/// その戻り値をそのまま返す（Java の `<T> T run(Supplier<T> action)` に相当）。
/// `_guard` 変数は使わないが、関数の終わりまで生かしておくために束縛している
/// （`_` だけにすると即座に drop されて無効化が解除されてしまう）。
pub fn run_with_uwp_bypass<T>(host_hwnd: isize, action: impl FnOnce() -> T) -> T {
    let _guard = make_guard(host_hwnd);
    action()
}

// 【補足】ガードを作るかどうかを判定する。対象外（HWND が 0、または XAML/Chromium 以外）なら None を返し、
// run_with_uwp_bypass() はガード無しでクロージャを実行する。
fn make_guard(host_hwnd: isize) -> Option<DisabledHwndGuard> {
    if host_hwnd == 0 {
        return None;
    }
    // XAML/UWP/WinUI hosts self-foreground during UIA pattern handling (the
    // original case). Chromium/Electron hosts (`Chrome_WidgetWin_*`) exhibit the
    // SAME bug: their UIA `InvokePattern.Invoke` handler reaches the browser's
    // focus path and calls `SetForegroundWindow(self)`, stealing focus from the
    // user's window on a *background* click (measured 7/8 ax-bg actions stole on
    // Windows — Chromium-specific; macOS WKWebView / Linux Electron hold).
    // `WS_EX_NOACTIVATE` (the injection path's `NoActivateGuard`) does NOT stop
    // an explicit self-`SetForegroundWindow`, but the `EnableWindow` shield does:
    // a *disabled* top-level cannot be made the foreground window, while the UIA
    // Invoke still lands (it's delivered over the kernel accessibility channel,
    // not the input queue `EnableWindow` gates). Same mechanism, same 0-z-drop
    // result as UWP — so gate the shield on Chromium too.
    //
    // 日本語
    // XAML/UWP/WinUI ホストは UIA パターン処理中に自己前面化する（もともとの対象ケース）。
    // Chromium/Electron ホスト（`Chrome_WidgetWin_*`）も同じ不具合を持つ。UIA の
    // `InvokePattern.Invoke` ハンドラーがブラウザーのフォーカス処理に到達して
    // `SetForegroundWindow(self)` を呼び、*バックグラウンド* クリックでもユーザーのウィンドウから
    // フォーカスを奪う（Windows では ax-bg 操作 8 回中 7 回で発生。Chromium 固有で、macOS の
    // WKWebView や Linux の Electron では起きない）。
    // `WS_EX_NOACTIVATE`（入力注入経路の `NoActivateGuard`）は明示的な自己 `SetForegroundWindow` を
    // 止められないが、`EnableWindow` による防御は止められる。*無効化* されたトップレベルは前面に
    // できない一方、UIA の Invoke は（`EnableWindow` が制御する入力キューではなく）カーネルの
    // アクセシビリティ経路で届くため実行される。UWP と同じ仕組みで同じく沈み込み 0 を得られるので、
    // Chromium にもこの防御を適用する。
    let shielded = crate::input::is_xaml_host_hwnd(host_hwnd as u64)
        || crate::input::is_chromium_target_window(host_hwnd as u64);
    if !shielded {
        return None;
    }
    let h = HWND(host_hwnd as *mut _);
    // Defensive: walk up to the root in case the caller handed us a child
    // HWND inside the XAML host's HWND tree. UWP elements always disable
    // cleanly via the AppFrame root.
    //
    // 日本語
    // 念のための処理: 呼び出し側が XAML ホストの HWND ツリー内の子 HWND を渡した場合に備えて、
    // ルートまでさかのぼる。UWP の要素は AppFrame のルートを無効化すれば確実に抑止できる。
    // 【補足】GetAncestor が null を返したら（取得失敗）、渡された HWND 自体を無効化する。
    let root = unsafe { GetAncestor(h, GA_ROOT) };
    let target = if root.0.is_null() { h } else { root };
    Some(DisabledHwndGuard::disable(target))
}
