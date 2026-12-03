//! Universal background mouse actuator: coordinate-routed pointer/touch
//! injection that delivers a click to whatever window sits under a screen
//! point **without** `SetForegroundWindow` and **without** moving the user's
//! mouse cursor.
//!
//! Why this exists: the PostMessage path (`mouse::post_click`) is invisible and
//! never raises, but Chromium/Electron/GTK/WPF content silently ignore posted
//! synthetic `WM_*BUTTON` messages — their input arrives through the *system
//! input queue*, not the per-window message queue. The historical fallback for
//! those was `send_click_synthesized` (SendInput + a `SetForegroundWindow`
//! swap), which is exactly the visible "flash" we want to eliminate.
//!
//! Touch injection routes by coordinate through the system input queue (so
//! Chromium et al. accept it; the OS promotes it to `WM_*BUTTON` for legacy
//! Win32 windows that don't consume `WM_POINTER`), and — per the RE in
//! `docs/windows-background-input-re-plan.md` §4.4 — the kernel injection path
//! (`NtUserInjectMouseInput`/`NtUserInjectTouchInput`) gates only on a
//! per-process injection-enable, NOT on the target being foreground. The one
//! residual is that a tap on an *inactive* top-level window can still trigger
//! click-activation; we contain that with `NoActivateGuard` (WS_EX_NOACTIVATE)
//! plus a `force_foreground_attached(prev_fg)` re-assertion of the USER's
//! foreground afterward. Per the macOS-aligned contract a background actuation
//! never raises/restacks the target: when coordinate-routed input can't reach
//! it (occluded at the point), the caller returns `background_unavailable`
//! rather than raising it (see `target_visible_at_point`).
//!
//! Scope: left-button taps (single/double/triple). Right/middle have no clean
//! touch mapping; callers fall back to their existing routing for those.
//!
//! 汎用のバックグラウンドマウス操作手段（actuator）。画面上の座標を基に
//! ポインター/タッチ入力を注入し、その点の下にあるウィンドウへクリックを届ける。
//! `SetForegroundWindow` を使わず、利用者のマウスカーソルも動かさない。
//!
//! 存在理由: PostMessage 経路（`mouse::post_click`）は目に見えず前面化もしないが、
//! Chromium/Electron/GTK/WPF のコンテンツは送られてきた合成 `WM_*BUTTON` メッセージを
//! 黙って無視する。これらの入力はウィンドウごとのメッセージキューではなく
//! *システム入力キュー* から届くためである。従来の代替手段 `send_click_synthesized`
//! （SendInput + `SetForegroundWindow` による一時切り替え）は、まさに消したい
//! 目に見える「ちらつき」を生む。
//!
//! タッチ注入は座標に基づいてシステム入力キューを通る（だから Chromium などが受け付け、
//! `WM_POINTER` を処理しない旧来の Win32 ウィンドウには OS が `WM_*BUTTON` に変換して届ける）。
//! また `docs/windows-background-input-re-plan.md` §4.4 の解析（RE）によれば、カーネルの注入経路
//! （`NtUserInjectMouseInput`/`NtUserInjectTouchInput`）はプロセス単位の注入許可だけを確認し、
//! 対象が前面かどうかは問わない。残る問題は、非アクティブなトップレベルウィンドウへの
//! タップがクリックによるアクティブ化を引き起こしうることで、これは `NoActivateGuard`
//! （WS_EX_NOACTIVATE）と、その後の `force_foreground_attached(prev_fg)` による
//! 利用者側の前面ウィンドウの再設定で抑え込む。macOS と揃えた取り決めにより、
//! バックグラウンド操作は対象を前面化・重ね順変更しない。座標経由の入力が届かない
//! （その点で隠れている）場合、呼び出し元は前面化せず `background_unavailable` を返す
//! （`target_visible_at_point` 参照）。
//!
//! 対象は左ボタンのタップ（シングル、ダブル、トリプル）。
//! 右ボタンと中央ボタンには直接対応するタッチ操作がないので、呼び出し元が既存の経路を使う。
//!
//! 【注意: 実装との差異】現在の `inject_click_screen` / `inject_drag_screen` はペンの
//! バレルボタン（側面ボタン）を使って右ボタンにも対応している。未対応なのは中央ボタンのみ。

use anyhow::{bail, Result};
use core::ffi::c_void;
use std::sync::Mutex;
use std::thread::sleep;
use std::time::Duration;

use windows::Win32::Foundation::{HANDLE, HWND, POINT, RECT};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Controls::{
    CreateSyntheticPointerDevice, DestroySyntheticPointerDevice, HSYNTHETICPOINTERDEVICE,
    POINTER_FEEDBACK_DEFAULT, POINTER_TYPE_INFO, POINTER_TYPE_INFO_0,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    keybd_event, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP,
};
use windows::Win32::UI::Input::Pointer::{
    InjectSyntheticPointerInput, POINTER_FLAG_DOWN, POINTER_FLAG_INCONTACT, POINTER_FLAG_INRANGE,
    POINTER_FLAG_UP, POINTER_FLAG_UPDATE, POINTER_INFO, POINTER_PEN_INFO, POINTER_TOUCH_INFO,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetCursorPos, GetForegroundWindow, GetWindowLongPtrW, GetWindowThreadProcessId,
    IsWindow, LockSetForegroundWindow, SetCursorPos, SetForegroundWindow, SetWindowLongPtrW,
    WindowFromPoint, GA_ROOT, GWL_EXSTYLE, LSFW_LOCK, LSFW_UNLOCK, PT_PEN, PT_TOUCH,
    WS_EX_NOACTIVATE,
};

// 【補足】このファイルの役割（補足）:
// - tools/impl_.rs の click（座標/要素指定）やダブルクリック、drag ツールが、PostMessage では
//   届かない相手（Chromium/WPF 等）へのバックグラウンド操作に `inject_click_screen` /
//   `inject_drag_screen` を使う。
// - 前面化関連の部品（`force_foreground_attached` / `force_foreground_assisted` /
//   `ForegroundLockGuard` / `NoActivateGuard`）もここにあり、mouse.rs・keyboard.rs・
//   launch_app（impl_.rs）からも使われる。
// - 座標の妥当性チェック（`point_in_window_bounds` / `point_on_virtual_desktop` / `window_is_iconic`）で、
//   画面外や最小化ウィンドウへの誤クリックを防ぐ。

// 【補足】プロセス全体で共有するフォアグラウンドロックの参照カウント。複数のアプリ起動が
// 重なってもロック/解除が 1 回ずつになるよう holders で数える（static Mutex で保護）。
#[derive(Default)]
struct ForegroundLockState {
    holders: usize,
    locked: bool,
}

static FOREGROUND_LOCK_STATE: Mutex<ForegroundLockState> = Mutex::new(ForegroundLockState {
    holders: 0,
    locked: false,
});

/// Prevent other processes from taking the foreground during a background
/// launch. Windows automatically clears this lock on genuine user input; Drop
/// still balances the documented unlock call and overlapping driver launches.
///
/// バックグラウンドでアプリを起動している間、他のプロセスがフォアグラウンドを
/// 奪わないようにする。本物のユーザー入力があれば Windows がこのロックを自動解除するが、
/// Drop ではドキュメントどおりの解除呼び出しを行い、ドライバーによる起動の重複にも対応する。
///
/// 【補足】`LockSetForegroundWindow(LSFW_LOCK)` を使う RAII ガード。tools/impl_.rs の
/// launch_app がバックグラウンド起動時に `acquire()` し、起動したアプリが勝手に前面に来るのを防ぐ。
/// ロックに失敗した場合は `held=false` になり、Drop でも何もしない。
pub struct ForegroundLockGuard {
    held: bool,
}

impl ForegroundLockGuard {
    pub fn acquire() -> Self {
        let mut state = FOREGROUND_LOCK_STATE.lock().unwrap();
        if state.holders == 0 {
            state.locked = unsafe { LockSetForegroundWindow(LSFW_LOCK) }.is_ok();
            if state.locked {
                tracing::debug!(target: "launch_app.focus_lock", "locked foreground changes during background launch");
            } else {
                tracing::warn!(target: "launch_app.focus_lock", "could not lock foreground changes during background launch");
            }
        }
        if state.locked {
            state.holders += 1;
        }
        Self { held: state.locked }
    }

    pub fn acquired(&self) -> bool {
        self.held
    }
}

impl Drop for ForegroundLockGuard {
    fn drop(&mut self) {
        if !self.held {
            return;
        }
        let mut state = FOREGROUND_LOCK_STATE.lock().unwrap();
        state.holders = state.holders.saturating_sub(1);
        if state.holders == 0 {
            let _ = unsafe { LockSetForegroundWindow(LSFW_UNLOCK) };
            state.locked = false;
            tracing::debug!(target: "launch_app.focus_lock", "unlocked foreground changes after background launch");
        }
    }
}

/// Bring `target` to the foreground using the AttachThreadInput trick, which
/// inherits the current foreground thread's FG-lock token so the swap is
/// honored even on a foreground-locked session without UIAccess (mirrors the
/// `bring_to_front` tool). Single attach, no retry loop — bounded. Returns
/// whether `target` actually became foreground.
///
/// AttachThreadInput の手法で `target` を前面に出す。現在の前面スレッドと入力状態を
/// 共有することで、その前面ロックの権利を引き継ぎ、UIAccess のない前面ロック中の
/// セッションでも切り替えが受け入れられる（`bring_to_front` ツールと同じ方法）。
/// アタッチは 1 回のみで再試行ループはない（処理時間に上限がある）。
/// `target` が実際に前面になったかを返す。
///
/// 【補足】Windows は「最近ユーザー入力を受けたプロセス」以外からの SetForegroundWindow を
/// 拒否することが多い。前面スレッドに一時的に入力アタッチすると、そのスレッドとして
/// 振る舞えるため許可される。アタッチは必ず false で解除する（解除しないと入力状態が共有されたままになる）。
pub(crate) unsafe fn force_foreground_attached(target: HWND) -> bool {
    let cur = GetForegroundWindow();
    if cur == target {
        return true;
    }
    let my_tid = GetCurrentThreadId();
    let mut pid = 0u32;
    let cur_tid = GetWindowThreadProcessId(cur, Some(&mut pid));
    let attached = cur_tid != 0 && cur_tid != my_tid;
    if attached {
        let _ = AttachThreadInput(my_tid, cur_tid, true);
    }
    let _ = SetForegroundWindow(target);
    if attached {
        let _ = AttachThreadInput(my_tid, cur_tid, false);
    }
    GetForegroundWindow() == target
}

/// Retry an explicit visible foreground transition after a reserved no-name
/// key grants this process the most-recent-input token. The key has no
/// application meaning; the retry count keeps the transition bounded.
///
/// 明示的な（目に見える）前面切り替えを再試行する。予約済みの名前なしキー（VK_NONAME）を
/// 送ってこのプロセスに「直近の入力」の権利を与えてから試す。このキーにアプリ上の意味はなく、
/// 再試行回数を限ることで処理時間に上限を設ける。
///
/// 【補足】戻り値のタプルは（前面化に成功したか, 補助キーを送ったか）。
/// 呼び出し元: mouse.rs / keyboard.rs の前面配送、browser_setup_ui.rs。
pub(crate) unsafe fn force_foreground_assisted(target: HWND) -> (bool, bool) {
    if unsafe { force_foreground_attached(target) } {
        return (true, false);
    }

    const VK_NONAME: u8 = 0xFC;
    unsafe {
        keybd_event(VK_NONAME, 0, KEYBD_EVENT_FLAGS(0), 0);
        keybd_event(VK_NONAME, 0, KEYEVENTF_KEYUP, 0);
    }
    for _ in 0..3 {
        if unsafe { force_foreground_attached(target) } {
            return (true, true);
        }
        sleep(Duration::from_millis(25));
    }
    (false, true)
}

/// RAII guard that makes a specific target window **unable to become the
/// foreground/active window** for the duration of an actuation, by adding the
/// `WS_EX_NOACTIVATE` extended style to its top-level window.
///
/// Why this and not a global foreground-lock: our own injected/posted input
/// (or a UIA-Invoke) legitimizes the target's foreground claim, so even a
/// maxed `SPI_*FOREGROUNDLOCKTIMEOUT` won't stop the steal. `WS_EX_NOACTIVATE`
/// is categorical — Windows refuses to activate the window *at all* (clicks,
/// `SetForegroundWindow(self)` from WPF/XAML/Tauri handlers, mouse-activate) —
/// while the window still RECEIVES the click/key. It is per-window (no session
/// side effects) and reversed on drop. Covers the self-activation that the
/// EnableWindow/UWP bypass cannot (WPF `UIElement.Focus()`→SetForegroundWindow).
///
/// 操作の間だけ、対象のトップレベルウィンドウに拡張スタイル `WS_EX_NOACTIVATE` を付け、
/// そのウィンドウが**前面/アクティブウィンドウになれない**ようにする RAII ガード。
///
/// グローバルな前面ロックを使わない理由: 自分が注入・送信した入力（や UIA Invoke）が
/// 対象の前面化要求を正当化してしまうため、`SPI_*FOREGROUNDLOCKTIMEOUT` を最大にしても
/// 奪取は止まらない。`WS_EX_NOACTIVATE` は無条件で、Windows はそのウィンドウを一切アクティブにしない
/// （クリック、WPF/XAML/Tauri のハンドラーからの `SetForegroundWindow(self)`、マウスによる
/// アクティブ化のいずれも）。それでもウィンドウはクリックやキーを受け取る。ウィンドウ単位なので
/// セッション全体への副作用がなく、Drop で元に戻る。EnableWindow/UWP の回避策では防げない
/// 自己アクティブ化（WPF の `UIElement.Focus()`→SetForegroundWindow）にも効く。
pub struct NoActivateGuard {
    // Store the handle as an integer so the guard is `Send` and can be held
    // across `.await` in the async tools.
    // ハンドルを整数として保持することで、ガードが `Send` を
    // 満たし、非同期ツールで `.await` をまたいで保持できる。
    root_addr: isize,
    applied: bool,
}

impl NoActivateGuard {
    /// Arm on the top-level (GA_ROOT) ancestor of `hwnd`.
    /// （`hwnd` のトップレベル祖先（GA_ROOT）に対してガードを有効にする。）
    pub fn arm(hwnd: HWND) -> Self {
        unsafe {
            let root = {
                let r = GetAncestor(hwnd, GA_ROOT);
                if r.0.is_null() {
                    hwnd
                } else {
                    r
                }
            };
            let prev = GetWindowLongPtrW(root, GWL_EXSTYLE);
            let want = WS_EX_NOACTIVATE.0 as isize;
            // Apply WS_EX_NOACTIVATE if not already set (prev can be 0, so don't
            // gate on it — we just need to check the bit and set it if absent).
            // WS_EX_NOACTIVATE がまだ無ければ付ける（prev は 0 のこともあるので
            // それ自体で判定せず、該当ビットだけ調べて無ければ立てる）。
            let applied = (prev & want) == 0 && {
                SetWindowLongPtrW(root, GWL_EXSTYLE, prev | want);
                // Confirm it took (cross-process SetWindowLongPtr can be denied
                // by UIPI on higher-integrity targets).
                // 実際に反映されたか確認する（別プロセスへの SetWindowLongPtr は、
                // 整合性レベルが高い対象では UIPI により拒否されうる）。
                (GetWindowLongPtrW(root, GWL_EXSTYLE) & want) != 0
            };
            Self {
                root_addr: root.0 as isize,
                applied,
            }
        }
    }
}

impl Drop for NoActivateGuard {
    fn drop(&mut self) {
        if self.applied {
            unsafe {
                let root = HWND(self.root_addr as *mut _);
                let current = GetWindowLongPtrW(root, GWL_EXSTYLE);
                let noactivate = WS_EX_NOACTIVATE.0 as isize;
                // Clear only the bit this guard added. Restoring the full
                // captured value can clobber unrelated style changes the app
                // made while the background action was in flight.
                // このガードが付けたビットだけを外す。取得時の値を丸ごと戻すと、
                // バックグラウンド操作中にアプリ自身が行った別のスタイル変更を上書きしてしまう。
                SetWindowLongPtrW(root, GWL_EXSTYLE, current & !noactivate);
            }
        }
    }
}

/// PEN_FLAG_BARREL (winuser.h) — pen barrel button held == secondary (right)
/// button. `penFlags` is a raw u32 in the bindings, so use the literal.
///
/// PEN_FLAG_BARREL（winuser.h）はペンの側面ボタンを押している状態で、副ボタン（右ボタン）に相当する。
/// バインディングでは `penFlags` が u32 型なので、リテラルを使う。
const PEN_FLAG_BARREL: u32 = 0x00000001;

// (Removed ZorderGuard.) The macOS-aligned contract forbids a `background`
// actuation from raising/restacking the target: coordinate-routed pen/touch
// only lands on the topmost VISIBLE window, so an occluded target is reported
// as `background_unavailable` (see `target_visible_at_point`) and the agent
// escalates to `delivery_mode:"foreground"` instead of the driver raising it.
// （ZorderGuard は削除済み。）macOS と揃えた取り決めでは、`background` 操作が
// 対象を前面化・重ね順変更することを禁じる。座標経由のペン/タッチは最前面の「見えている」
// ウィンドウにしか届かないため、隠れた対象は `background_unavailable` として報告し
// （`target_visible_at_point` 参照）、ドライバーが前面化する代わりにエージェントが
// `delivery_mode:"foreground"` へ切り替える。

/// One down→up **pen** tap at screen `(sx, sy)`. When `barrel` is set the pen's
/// barrel button is held for the contact, which the system maps to a secondary
/// (right) click — both for `WM_POINTER`-aware apps (Chromium/WPF/UWP) and via
/// pen→mouse promotion for legacy Win32. A fresh synthetic pen device is
/// created and destroyed per tap (right/middle clicks are rare).
///
/// 画面座標 `(sx, sy)` で**ペン**の押下→離しを行う。`barrel` 指定時は接触中ずっと
/// バレルボタンを押した状態にし、システムはこれを副（右）クリックとして扱う
/// （`WM_POINTER` 対応アプリ（Chromium/WPF/UWP）でも、旧来 Win32 へのペン→マウス変換でも）。
///
/// 【注意: 実装との差異】「タップごとに合成ペンデバイスを作成・破棄する」とあるが、
/// 実装では 1 回の呼び出しで 1 デバイスを作り、`count` 回のタップすべてで再利用してから破棄する
/// （下の英語コメント #1984 の説明のとおり）。
///
/// 【補足】手順: (1) CreateSyntheticPointerDevice で合成ペンを作成 → (2) 押下(DOWN)/離し(UP) の
/// POINTER_TYPE_INFO を組み立てる → (3) count 回、押下→25ms→離し を注入（タップ間 70ms）
/// → (4) デバイスを破棄。途中で失敗したらループを抜けてエラーを返す。
fn pen_taps(sx: i32, sy: i32, barrel: bool, count: usize) -> Result<()> {
    unsafe {
        let dev = CreateSyntheticPointerDevice(PT_PEN, 1, POINTER_FEEDBACK_DEFAULT)
            .map_err(|e| anyhow::anyhow!("CreateSyntheticPointerDevice(PEN): {e}"))?;
        let pen_flags = if barrel { PEN_FLAG_BARREL } else { 0 };
        let mk = |flags| POINTER_TYPE_INFO {
            r#type: PT_PEN,
            Anonymous: POINTER_TYPE_INFO_0 {
                penInfo: POINTER_PEN_INFO {
                    pointerInfo: POINTER_INFO {
                        pointerType: PT_PEN,
                        pointerId: 0,
                        pointerFlags: flags,
                        sourceDevice: HANDLE::default(),
                        hwndTarget: HWND::default(),
                        ptPixelLocation: POINT { x: sx, y: sy },
                        ..Default::default()
                    },
                    penFlags: pen_flags,
                    penMask: 0,
                    pressure: 512,
                    rotation: 0,
                    tiltX: 0,
                    tiltY: 0,
                },
            },
        };
        let down = mk(POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT);
        let up = mk(POINTER_FLAG_UP);
        // Reuse the SAME synthetic device for every tap. A double/triple click
        // is two/three down-up cycles from one digitizer; creating a fresh
        // device per tap (the old loop) fails the next
        // CreateSyntheticPointerDevice in quick succession — which is exactly
        // why background double_click on Chromium errored. See #1984.
        // すべてのタップで「同じ」合成デバイスを再利用する。ダブル/トリプルクリックは
        // 1 つのデジタイザーからの 2/3 回の押下-離しの繰り返しである。タップごとに新しい
        // デバイスを作ると（以前のループ）、短時間での次の CreateSyntheticPointerDevice が失敗し、
        // これが Chromium へのバックグラウンド double_click がエラーになった原因だった（#1984）。
        let mut result: Result<()> = Ok(());
        let n = count.max(1);
        for i in 0..n {
            let r1 = InjectSyntheticPointerInput(dev, &[down]);
            sleep(Duration::from_millis(25));
            let r2 = InjectSyntheticPointerInput(dev, &[up]);
            if let Err(e) = r1.and(r2) {
                result = Err(anyhow::anyhow!("InjectSyntheticPointerInput(pen): {e}"));
                break;
            }
            if i + 1 < n {
                sleep(Duration::from_millis(70));
            }
        }
        let _ = DestroySyntheticPointerDevice(dev);
        result?;
    }
    Ok(())
}

/// Inject a click at **screen** coordinates `(sx, sy)`, routed by the system to
/// whatever window is under that point — without a foreground swap and without
/// moving the user's cursor. The target is cloaked for the duration so any
/// click-activation raise stays invisible, then the user's foreground is
/// restored.
///
/// - `left`  → synthetic-pen primary tap (proven path; promoted to a left click
///   for non-pointer-aware apps, and accepted directly by Chromium/WPF/UWP).
/// - `right` → synthetic-pen tap with the barrel button held (secondary click).
/// - `middle`→ unsupported (no clean pointer mapping); returns `Err` so the
///   caller can fall back to its existing routing / structured error.
///
/// We use the same `CreateSyntheticPointerDevice`/`InjectSyntheticPointerInput`
/// path for both buttons — `InjectTouchInput` proved unreliable for left-clicks
/// on Chromium content (returned errors), whereas synthetic-pen injection lands
/// reliably and routes by coordinate with no foreground dependency.
///
/// **画面**座標 `(sx, sy)` にクリックを注入する。システムがその点の下のウィンドウへ
/// 振り分けるため、前面切り替えもカーソル移動も起きない。
///
/// - `left` は合成ペンの主タップ（実績ある経路。ポインター非対応アプリには左クリックに
///   変換され、Chromium/WPF/UWP は直接受け付ける）。
/// - `right` はバレルボタンを押した合成ペンのタップ（副クリック）。
///
/// どちらのボタンも同じ `CreateSyntheticPointerDevice`/`InjectSyntheticPointerInput`
/// 経路を使う。`InjectTouchInput` は Chromium コンテンツへの左クリックで不安定（エラーを返した）
/// だったが、合成ペンの注入は確実に届き、前面状態に依存せず座標で振り分けられる。
///
/// 【注意: 実装との差異】冒頭に「操作中は対象をクローク（非表示化）する」とあるが、
/// 実装にクロークは無く、`NoActivateGuard` によるアクティブ化防止と前面ウィンドウの再設定のみ。
///
/// 【補足】処理の流れ: (1) HWND の妥当性と UIPI を確認 → (2) ボタン名を解釈（left/right 以外はエラー）
/// → (3) その座標で対象が見えているか確認（隠れていれば前面化せずエラー）→ (4) 現在の前面ウィンドウを記憶
/// → (5) NoActivateGuard 下でペンタップ → (6) 利用者の前面ウィンドウを 12ms 空けて 2 回再設定。
///
/// - `middle` は未対応。
///   ポインター操作に直接対応するものがないため、`Err` を返し
///   て呼び出し元が既存の経路か構造化エラーを使えるようにする。
pub fn inject_click_screen(
    target: u64,
    sx: i32,
    sy: i32,
    count: usize,
    button: &str,
) -> Result<()> {
    if target == 0 {
        bail!("inject_click_screen: null target window");
    }
    let target_h = HWND(target as *mut _);
    unsafe {
        if !IsWindow(target_h).as_bool() {
            bail!("inject_click_screen: invalid or stale target HWND");
        }
    }
    if let Some(msg) = crate::input::post_message_blocked_by_uipi(target) {
        // Higher-integrity target: injection into its queue is blocked too.
        // 整合性レベルが高い対象: そのキューへの注入も遮断される。
        bail!(msg);
    }

    let barrel = match button {
        "left" => false,
        "right" => true,
        other => bail!("background injection supports left/right buttons only (got {other:?})"),
    };

    // macOS-aligned contract: a `background` actuation NEVER fronts or raises
    // (mirrors macOS CGEvent-to-pid, which never touches z-order/focus). Synthetic
    // pen/touch is coordinate-routed to the TOP-MOST VISIBLE window at the point,
    // so if the target is occluded there we'd silently click the occluder. We do
    // NOT raise to win the hit-test (that's the foreground rung's job, which the
    // agent opts into). Instead bail — the caller surfaces `background_unavailable`
    // and the agent escalates to `delivery_mode:"foreground"`.
    // macOS と揃えた取り決め: `background` 操作は決して前面化・最前面化しない（macOS の
    // pid 宛て CGEvent が重ね順やフォーカスに触れないのと同じ）。合成ペン/タッチはその点で
    // 最前面に「見えている」ウィンドウへ座標で振り分けられるので、対象がそこで隠れていると
    // 覆っているウィンドウを黙ってクリックしてしまう。ヒットテストに勝つための前面化は
    // しない（それはエージェントが選ぶ foreground 経路の役目）。代わりにエラーで抜け、呼び出し元は
    // `background_unavailable` を返し、エージェントは `delivery_mode:"foreground"` に切り替える。
    if unsafe { !target_visible_at_point(target_h, sx, sy) } {
        bail!(
            "background coordinate injection cannot reach this target at ({sx},{sy}) \
             — it is occluded by another window (raising it would break the \
             no-foreground contract). Escalate to delivery_mode:\"foreground\"."
        );
    }
    // Remember who the user had in front so we can re-assert it below.
    // 利用者が前面にしていたウィンドウを覚えておき、後で再設定する。
    let prev_fg = unsafe { GetForegroundWindow() };
    // Make the target non-activatable for the click so click-activation can't
    // steal foreground. No z-order raise.
    // クリックの間だけ対象をアクティブ化不可にし、クリックによるアクティブ化で前面を奪われないようにする。重ね順は変えない。
    let result = {
        let _noact = NoActivateGuard::arm(target_h);
        // One synthetic device does all `count` taps (single/double/triple click).
        // 1 つの合成デバイスで `count` 回すべてのタップを行う（シングル/ダブル/トリプル）。
        pen_taps(sx, sy, barrel, count)
    };
    // `WS_EX_NOACTIVATE` is NOT categorical against a Chromium/Electron content
    // window that calls `SetForegroundWindow(self)` from its (async) click
    // handler. Re-assert the USER's foreground (this restores focus where the
    // user left it — it never raises the target). Short settle + repeat to win
    // the race against the async self-activation.
    // `WS_EX_NOACTIVATE` も、Chromium/Electron のコンテンツウィンドウが（非同期の）クリックハンドラーから
    // `SetForegroundWindow(self)` を呼ぶ場合には完全には効かない。そこで利用者の前面ウィンドウを
    // 再設定する（利用者が置いた場所にフォーカスを戻すだけで、対象を前面化はしない）。
    // 非同期の自己アクティブ化との競合に勝つため、少し待ってからもう一度行う。
    unsafe {
        if result.is_ok() && !prev_fg.0.is_null() && prev_fg != target_h {
            force_foreground_attached(prev_fg);
            sleep(Duration::from_millis(12));
            force_foreground_attached(prev_fg);
        }
    }
    result
}

/// True when `target`'s top-level root is the window actually visible at screen
/// point `(sx, sy)` — i.e. coordinate-routed pen/touch there would land on it
/// rather than an occluder. Used to enforce the macOS-aligned rule that a
/// `background` actuation never raises: when this is false the injection bails
/// and the tool returns `background_unavailable` (escalate to foreground).
///
/// 画面上の点 `(sx, sy)` で実際に見えているウィンドウが `target` のトップレベルルートと
/// 同じなら真。つまり、そこへの座標経由のペン/タッチが覆っている別ウィンドウではなく対象に届く。
/// `background` 操作は前面化しないという macOS と揃えた規則を守るために使い、偽なら注入を
/// 中止してツールは `background_unavailable` を返す（foreground への切り替えを促す）。
unsafe fn target_visible_at_point(target: HWND, sx: i32, sy: i32) -> bool {
    let top = WindowFromPoint(POINT { x: sx, y: sy });
    if top.0.is_null() {
        return false;
    }
    let top_root = GetAncestor(top, GA_ROOT);
    let target_root = GetAncestor(target, GA_ROOT);
    !top_root.0.is_null() && top_root == target_root
}

/// True when screen point `(x, y)` lies within `hwnd`'s window rectangle.
///
/// Guards **element_index** clicks: an element's cached center can fall outside
/// its own window when the element is scrolled out of a ScrollViewer or pushed
/// off-screen (e.g. a tall form on a small display). Tapping the raw coordinate
/// then lands on whatever is actually there — the taskbar, the desktop, another
/// window — instead of the intended element. The click tool turns a `false`
/// here into a clear error rather than clicking the wrong target. Returns `true`
/// (fail-open) when the rect can't be read, so legitimate clicks are never
/// blocked by a transient query failure.
///
/// 画面上の点 `(x, y)` が `hwnd` のウィンドウ矩形内にあれば真。
///
/// **element_index** を指定したクリックの位置を検証する。
/// ScrollViewer のスクロールで要素が見えなくなったり、小さな画面で縦長のフォームの一部が
/// 画面外に押し出されたりすると、キャッシュした要素の中心が自身のウィンドウ外に来ることがある。
/// その座標をそのままタップすると、タスクバーやデスクトップ、
/// 別のウィンドウなど、実際にその位置にあるものに届いてしまう。
/// ここで `false` を返すと、クリックツールは誤った対象をクリックせず、理由の分かるエラーを返す。
/// 矩形を読み取れないときは `true` を返し、一時的な照会の失敗で正当なクリックを妨げないようにする。
pub fn point_in_window_bounds(hwnd: u64, x: i32, y: i32) -> bool {
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;
    if hwnd == 0 {
        return true;
    }
    let mut r = RECT::default();
    let ok = unsafe { GetWindowRect(HWND(hwnd as *mut _), &mut r).is_ok() };
    if !ok {
        return true;
    }
    x >= r.left && x < r.right && y >= r.top && y < r.bottom
}

// 【補足】点が矩形（左上 + 幅・高さ）の内側にあるか。幅・高さが 0 以下なら常に偽（安全側）。
// 加算 `left + width` が i32 であふれないよう、すべて i64 に広げてから比較している。
fn point_in_rect(x: i32, y: i32, left: i32, top: i32, width: i32, height: i32) -> bool {
    if width <= 0 || height <= 0 {
        return false;
    }
    let (x, y, left, top, width, height) = (
        i64::from(x),
        i64::from(y),
        i64::from(left),
        i64::from(top),
        i64::from(width),
        i64::from(height),
    );
    x >= left && x < left + width && y >= top && y < top + height
}

/// True when `(x, y)` belongs to the live Windows virtual desktop.
///
/// Unlike a fixed negative-coordinate threshold, this admits every layout the
/// OS actually reports. It also rejects the iconic `(-32000, -32000)` region
/// when a transient `IsIconic` query races with UIA/GetWindowRect state.
///
/// `(x, y)` が現在の Windows 仮想デスクトップに含まれる場合は真。
///
/// 負の座標に固定のしきい値を設けず、OS が実際に報告するすべての画面配置を受け入れる。
/// `IsIconic` の照会結果と UIA/GetWindowRect の状態がタイミングによって
/// 食い違っても、最小化されたウィンドウ用の `(-32000, -32000)` の領域は除外される。
pub fn point_on_virtual_desktop(x: i32, y: i32) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN,
    };
    unsafe {
        point_in_rect(
            x,
            y,
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    }
}

/// True when `hwnd` is minimized (iconic).
///
/// Authoritative counterpart to [`is_iconic_sentinel_point`]: the capture path
/// already refuses iconic windows outright (see `capture.rs`), and the input
/// path needs the same signal so an element action can fail loudly instead of
/// posting into the off-screen iconic region.
///
/// 【注意: 実装との差異】参照先の `is_iconic_sentinel_point` は現在のコードベースに存在しない
/// （削除済みと思われる。代わりに `point_on_virtual_desktop` が最小化領域を除外している）。
///
/// `hwnd` が最小化状態（iconic）なら真。
///
/// `is_iconic_sentinel_point` に対応し、最小化状態を直接確認する。
/// キャプチャ処理は既に最小化されたウィンドウを一律に拒否している（`capture.rs` 参照）。
/// 入力処理でも同じ情報を使い、画面外の最小化領域にメッセージを
/// 送る代わりに、要素の操作が失敗したことを明示する。
pub fn window_is_iconic(hwnd: u64) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::IsIconic;
    if hwnd == 0 {
        return false;
    }
    unsafe { IsIconic(HWND(hwnd as *mut _)).as_bool() }
}

// 【補足】テスト: 最小化ウィンドウの番兵矩形 (-32000, -32000, ...) が「形式上は正しい矩形」なので
// 単純な幅・高さチェックをすり抜けること（#2015 の原因）を示し、仮想デスクトップ判定 `point_in_rect` が
// 番兵座標を除外しつつ、負の原点を持つ実在のマルチモニター配置は受け入れることを検証する。
#[cfg(test)]
mod iconic_sentinel_tests {
    use super::*;

    /// The exact rect Win32 hands back for a minimized window, as documented on
    /// the capture-path guard in `capture.rs`.
    ///
    /// Win32 が最小化状態のウィンドウに対して返す矩形の正確な値。
    /// `capture.rs` のキャプチャ時の検査にも説明がある。
    const ICONIC_RECT: (i32, i32, i32, i32) = (-32000, -32000, -31840, -31972);

    #[test]
    fn iconic_rect_passes_the_positive_extent_check_that_guards_the_bounds_path() {
        // This is why #2015 is silent rather than refused: the sentinel rect is
        // a *well-formed* rectangle, so validity checks phrased as
        // "right > left && bottom > top" admit it.
        // #2015 が拒否されずに黙って失敗した理由: 番兵矩形は「正しい形」の矩形なので、
        // 「right > left && bottom > top」という妥当性チェックを通過してしまう。
        let (left, top, right, bottom) = ICONIC_RECT;
        assert!(right > left, "sentinel width is positive: {right} > {left}");
        assert!(
            bottom > top,
            "sentinel height is positive: {bottom} > {top}"
        );
    }

    #[test]
    fn virtual_desktop_membership_has_no_magic_negative_ceiling() {
        assert!(point_in_rect(-31920, 50, -40000, 0, 50000, 2000));
    }

    #[test]
    fn iconic_center_is_outside_an_ordinary_virtual_desktop() {
        let (left, top, right, bottom) = ICONIC_RECT;
        let (cx, cy) = ((left + right) / 2, (top + bottom) / 2);
        assert!(!point_in_rect(cx, cy, -2560, -1080, 6400, 3240));
    }

    #[test]
    fn iconic_value_on_either_axis_is_outside_the_desktop() {
        assert!(!point_in_rect(640, -32000, -2560, -1080, 6400, 3240));
        assert!(!point_in_rect(-32000, 480, -2560, -1080, 6400, 3240));
    }

    #[test]
    fn real_negative_origin_monitor_points_remain_valid() {
        for (x, y) in [
            (-1920, 0),
            (-1795, 383),
            (-2560, 0),
            (0, -1080),
            (-1920, -1080),
            (0, 0),
            (1920, 1080),
        ] {
            assert!(point_in_rect(x, y, -2560, -1080, 6400, 3240));
        }
    }

    #[test]
    fn virtual_desktop_edges_and_invalid_extents_fail_closed() {
        assert!(point_in_rect(-1795, 383, -2560, -1080, 6400, 3240));
        assert!(!point_in_rect(-2561, 383, -2560, -1080, 6400, 3240));
        assert!(!point_in_rect(3840, 0, -2560, -1080, 6400, 3240));
        assert!(!point_in_rect(0, 0, 0, 0, 0, 1080));
        assert!(!point_in_rect(0, 0, 0, 0, 1920, -1));
    }
}

/// One pen press-drag-release from screen `(sx0,sy0)` to `(sx1,sy1)`, with
/// `steps` interpolated in-contact UPDATE points between the down and the up.
/// A single synthetic pen device is created for the whole stroke. The barrel
/// button is held when `barrel` is set (secondary-button drag).
///
/// 画面座標 `(sx0,sy0)` から `(sx1,sy1)` までペンで押下→ドラッグ→離しを 1 回行う。
/// 押下と離しの間に `steps` 個の補間した接触中 UPDATE 点を入れる。ストローク全体で
/// 合成ペンデバイスは 1 つ。`barrel` 指定時はバレルボタンを押した状態（副ボタンのドラッグ）。
fn pen_drag(sx0: i32, sy0: i32, sx1: i32, sy1: i32, steps: usize, barrel: bool) -> Result<()> {
    unsafe {
        let dev = CreateSyntheticPointerDevice(PT_PEN, 1, POINTER_FEEDBACK_DEFAULT)
            .map_err(|e| anyhow::anyhow!("CreateSyntheticPointerDevice(PEN): {e}"))?;
        let pen_flags = if barrel { PEN_FLAG_BARREL } else { 0 };
        let mk = |flags, x: i32, y: i32| POINTER_TYPE_INFO {
            r#type: PT_PEN,
            Anonymous: POINTER_TYPE_INFO_0 {
                penInfo: POINTER_PEN_INFO {
                    pointerInfo: POINTER_INFO {
                        pointerType: PT_PEN,
                        pointerId: 0,
                        pointerFlags: flags,
                        sourceDevice: HANDLE::default(),
                        hwndTarget: HWND::default(),
                        ptPixelLocation: POINT { x, y },
                        ..Default::default()
                    },
                    penFlags: pen_flags,
                    penMask: 0,
                    pressure: 512,
                    rotation: 0,
                    tiltX: 0,
                    tiltY: 0,
                },
            },
        };
        // Press at the start.
        // 始点で押下する。
        let down = mk(
            POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT,
            sx0,
            sy0,
        );
        let mut res = InjectSyntheticPointerInput(dev, &[down]);
        // Interpolated in-contact moves so frameworks that gate drag-tracking on
        // motion (rather than a single down→up) see a continuous stroke.
        // 単発の押下→離しではなく移動を見てドラッグ追跡するフレームワークにも、
        // 連続したストロークに見えるよう、接触したままの移動を補間して挟む。
        let steps = steps.max(1);
        for i in 1..=steps {
            sleep(Duration::from_millis(8));
            let t = i as f64 / steps as f64;
            let x = sx0 + ((sx1 - sx0) as f64 * t).round() as i32;
            let y = sy0 + ((sy1 - sy0) as f64 * t).round() as i32;
            let mv = mk(
                POINTER_FLAG_UPDATE | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT,
                x,
                y,
            );
            res = res.and(InjectSyntheticPointerInput(dev, &[mv]));
        }
        // Release at the end.
        // 終点で離す。
        sleep(Duration::from_millis(8));
        let up = mk(POINTER_FLAG_UP, sx1, sy1);
        res = res.and(InjectSyntheticPointerInput(dev, &[up]));
        let _ = DestroySyntheticPointerDevice(dev);
        res.map_err(|e| anyhow::anyhow!("InjectSyntheticPointerInput(pen drag): {e}"))?;
    }
    Ok(())
}

/// A **persistent** synthetic touch digitizer, created once and never
/// destroyed. This is load-bearing: a transient (per-stroke) device is gone
/// before WPF's WISP stylus stack can bind to it, so the OS falls back to
/// legacy touch→mouse promotion — which drags the user's cursor to the
/// contact. A *standing* digitizer is enumerated as a real tablet, so WPF (and
/// other stylus/pointer-aware frameworks) consume the contact as touch/stylus
/// and promote it to mouse INTERNALLY, without the OS moving the system cursor.
///
/// 一度作成したら破棄しない**常駐**の合成タッチデジタイザー。これは重要で、
/// ストロークごとの一時デバイスだと WPF の WISP スタイラス処理がバインドする前に消えてしまい、
/// OS が旧来のタッチ→マウス変換に戻って利用者のカーソルを接触点まで動かしてしまう。
/// *常駐* のデジタイザーは本物のタブレットとして列挙されるため、WPF（など他のスタイラス/
/// ポインター対応フレームワーク）が接触をタッチ/スタイラスとして処理し、内部でマウスに変換する。
/// このとき OS はシステムカーソルを動かさない。
///
/// 【補足】値はデバイスハンドルを isize にしたもの（0 = 未作成）。Mutex で保護し、ストロークを直列化する。
static TOUCH_DEV: Mutex<isize> = Mutex::new(0);

/// One **touch** press-drag-release from screen `(sx0,sy0)` to `(sx1,sy1)` with
/// `steps` interpolated in-contact moves, via the persistent [`TOUCH_DEV`].
/// Unlike a pen (an absolute *cursor* device — injecting one drags the user's
/// mouse pointer along), a touch contact from a standing digitizer is consumed
/// as touch/stylus and does NOT move the user's cursor. Serialized on the
/// single shared device (one stroke at a time across all sessions).
///
/// 常駐の [`TOUCH_DEV`] を使い、画面座標 `(sx0,sy0)` から `(sx1,sy1)` へ**タッチ**で
/// 押下→ドラッグ→離しを行う（間に `steps` 個の接触中移動を補間）。ペン（絶対座標の*カーソル*
/// デバイスで、注入すると利用者のマウスポインターも引きずられる）と違い、常駐デジタイザーからの
/// タッチ接触はタッチ/スタイラスとして処理され、利用者のカーソルを動かさない。
/// 共有デバイス 1 つで直列化する（全セッションで同時に 1 ストロークのみ）。
fn touch_drag(sx0: i32, sy0: i32, sx1: i32, sy1: i32, steps: usize) -> Result<()> {
    let mut dev_guard = TOUCH_DEV.lock().unwrap_or_else(|e| e.into_inner());
    unsafe {
        // A non-pointer-aware window (WPF) makes the OS promote the PRIMARY touch
        // contact to a mouse event, which drags the system cursor to the contact
        // — and the OS gates delivery on the cursor actually reaching it, so the
        // move can't be prevented from a background process (pinning/clipping the
        // cursor just drops the input). What we CAN do is snap the cursor back to
        // exactly where the user left it the instant the stroke ends, so the net
        // displacement is zero and (with a fast, few-step stroke) the excursion
        // is a brief flick rather than a sustained drag. Pointer-aware targets
        // (Chromium) never promote, so the cursor never moves and this restore is
        // a harmless no-op.
        // ポインター非対応のウィンドウ（WPF）では、OS が主タッチ接触をマウスイベントに変換し、
        // システムカーソルを接触点まで動かす。しかも OS はカーソルが実際にそこへ届くことを
        // 配送の条件にしているので、バックグラウンドのプロセスからはこの移動を防げない
        // （カーソルの固定やクリップをすると入力自体が捨てられる）。できるのは、ストローク終了の
        // 直後にカーソルを利用者が置いた位置へ正確に戻すことで、正味の移動量は 0 になり、
        // （高速・少ステップのストロークなら）持続的なドラッグではなく一瞬の動きで済む。
        // ポインター対応の対象（Chromium）は変換しないのでカーソルは動かず、この復元は無害な空振りになる。
        let mut cpos = POINT::default();
        let have_cpos = GetCursorPos(&mut cpos).is_ok();
        let dev = if *dev_guard != 0 {
            HSYNTHETICPOINTERDEVICE(*dev_guard as *mut c_void)
        } else {
            let d = CreateSyntheticPointerDevice(PT_TOUCH, 1, POINTER_FEEDBACK_DEFAULT)
                .map_err(|e| anyhow::anyhow!("CreateSyntheticPointerDevice(TOUCH): {e}"))?;
            *dev_guard = d.0 as isize;
            d
        };
        let mk = |flags, x: i32, y: i32| POINTER_TYPE_INFO {
            r#type: PT_TOUCH,
            Anonymous: POINTER_TYPE_INFO_0 {
                touchInfo: POINTER_TOUCH_INFO {
                    pointerInfo: POINTER_INFO {
                        pointerType: PT_TOUCH,
                        pointerId: 0,
                        pointerFlags: flags,
                        sourceDevice: HANDLE::default(),
                        hwndTarget: HWND::default(),
                        ptPixelLocation: POINT { x, y },
                        ..Default::default()
                    },
                    touchFlags: 0,
                    touchMask: 0,
                    rcContact: RECT {
                        left: x - 2,
                        top: y - 2,
                        right: x + 2,
                        bottom: y + 2,
                    },
                    rcContactRaw: RECT {
                        left: x - 2,
                        top: y - 2,
                        right: x + 2,
                        bottom: y + 2,
                    },
                    orientation: 0,
                    pressure: 512,
                },
            },
        };
        // Fast stroke: line-tool canvases only need down→up (the segment is the
        // straight line between them), so a few in-contact frames with a tiny
        // dwell is plenty — and the shorter the stroke, the briefer the cursor
        // excursion before we snap it back.
        // 高速ストローク: 直線ツールのキャンバスは押下→離しだけが必要（線分はその間の直線）なので、
        // ごく短い待ちで接触中フレームを数個入れれば十分。ストロークが短いほど、
        // カーソルを戻すまでの寄り道も短くなる（そのため steps を 1〜3 に制限している）。
        let down = mk(
            POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT,
            sx0,
            sy0,
        );
        let mut res = InjectSyntheticPointerInput(dev, &[down]);
        let steps = steps.clamp(1, 3);
        for i in 1..=steps {
            sleep(Duration::from_millis(2));
            let t = i as f64 / steps as f64;
            let x = sx0 + ((sx1 - sx0) as f64 * t).round() as i32;
            let y = sy0 + ((sy1 - sy0) as f64 * t).round() as i32;
            let mv = mk(
                POINTER_FLAG_UPDATE | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT,
                x,
                y,
            );
            res = res.and(InjectSyntheticPointerInput(dev, &[mv]));
        }
        sleep(Duration::from_millis(2));
        let up = mk(POINTER_FLAG_UP, sx1, sy1);
        res = res.and(InjectSyntheticPointerInput(dev, &[up]));
        // Snap the cursor back to where the user left it. The OS processes the
        // promoted mouse messages slightly after injection, so a single restore
        // right after the `up` can be overrun by that late move — settle briefly,
        // then restore, and restore once more to win the race. No-op for
        // pointer-aware targets (Chromium) that never moved the cursor.
        // カーソルを利用者が置いた位置へ戻す。OS は変換したマウスメッセージを注入より少し後に
        // 処理するため、`up` 直後に 1 回戻すだけでは遅れて来た移動に上書きされうる。少し待ってから戻し、
        // もう一度戻して競合に勝つ。カーソルを動かさないポインター対応の対象（Chromium）では何も起きない。
        if have_cpos {
            let _ = SetCursorPos(cpos.x, cpos.y);
            sleep(Duration::from_millis(12));
            let _ = SetCursorPos(cpos.x, cpos.y);
        }
        // device intentionally NOT destroyed — see TOUCH_DEV.
        // デバイスは意図的に破棄しない（TOUCH_DEV の説明を参照）。
        res.map_err(|e| anyhow::anyhow!("InjectSyntheticPointerInput(touch drag): {e}"))?;
    }
    Ok(())
}

/// Inject a press-drag-release at **screen** coordinates, routed by the system
/// to whatever window is under the path — without a foreground swap and without
/// moving the user's cursor. This is the background fallback for canvases whose
/// content (Chromium/WPF/GTK) silently drops a PostMessage drag: synthetic-pen
/// input arrives through the system input queue and is accepted directly
/// (Chromium/WPF) or promoted to mouse for legacy Win32. `left` → primary
/// stroke, `right` → barrel-held secondary stroke; the target is held
/// non-activatable + cloaked so any transient raise stays invisible.
///
/// **画面**座標で押下→ドラッグ→離しを注入し、経路の下にあるウィンドウへシステムが振り分ける。
/// 前面切り替えもカーソル移動もしない。PostMessage のドラッグを黙って捨てるキャンバス
/// （Chromium/WPF/GTK）向けのバックグラウンド代替手段で、合成ペン入力はシステム入力キュー経由で
/// 届き、直接受け付けられる（Chromium/WPF）か旧来 Win32 向けにマウスへ変換される。
/// `left` は主ストローク、`right` はバレルボタンを押した副ストローク。
///
/// 【注意: 実装との差異】(1) 左ドラッグは実際にはペンではなく常駐タッチデバイス（`touch_drag`）を使う。
/// (2) 「クローク（非表示化）」は実装されておらず、NoActivateGuard と前面の再設定のみ。
/// (3) WPF は下のチェックでエラーとなり、このバックグラウンド経路では扱わない。
/// 呼び出し元: tools/impl_.rs の drag ツール（`crate::input::inject::inject_drag_screen`）。
pub fn inject_drag_screen(
    target: u64,
    sx0: i32,
    sy0: i32,
    sx1: i32,
    sy1: i32,
    steps: usize,
    button: &str,
) -> Result<()> {
    if target == 0 {
        bail!("inject_drag_screen: null target window");
    }
    let target_h = HWND(target as *mut _);
    unsafe {
        if !IsWindow(target_h).as_bool() {
            bail!("inject_drag_screen: invalid or stale target HWND");
        }
    }
    if let Some(msg) = crate::input::post_message_blocked_by_uipi(target) {
        bail!(msg);
    }
    let barrel = match button {
        "left" => false,
        "right" => true,
        other => bail!("background injection supports left/right buttons only (got {other:?})"),
    };
    // macOS-aligned contract: a `background` drag NEVER fronts/raises. WPF's
    // Wisp stylus stack only PROCESSES injected input while the window is the
    // ACTIVE foreground (verified by RE) — and background is not allowed to
    // force that — so a WPF drag is simply undeliverable in background. Bail so
    // the tool returns background_unavailable (escalate to foreground).
    // macOS と揃えた取り決め: `background` のドラッグは決して前面化しない。WPF の Wisp
    // スタイラス処理は、ウィンドウがアクティブな前面のときだけ注入入力を処理する（解析で確認済み）。
    // background ではそれを強制できないので、WPF へのドラッグはバックグラウンドでは届けられない。
    // エラーで抜け、ツールが background_unavailable を返す（foreground への切り替えを促す）。
    if crate::input::delivery::is_wpf_target_window(target) {
        bail!(
            "background drag is not deliverable to a WPF target — its Wisp stylus \
             stack only processes injected input while the window is foreground, \
             which background must not force. Escalate to delivery_mode:\"foreground\"."
        );
    }
    // Coordinate-routed touch/pen lands on the topmost VISIBLE window at the
    // start point. If the target is occluded there, bail rather than raise it.
    // 座標経由のタッチ/ペンは始点で最前面に見えているウィンドウに届く。対象がそこで隠れていれば、前面化せずエラーにする。
    if unsafe { !target_visible_at_point(target_h, sx0, sy0) } {
        bail!(
            "background drag cannot reach this target at the start point ({sx0},{sy0}) \
             — it is occluded by another window. Escalate to delivery_mode:\"foreground\"."
        );
    }
    let prev_fg = unsafe { GetForegroundWindow() };
    // Left drag → touch contact (coordinate-routed). Right/barrel drag has no
    // touch equivalent, so fall back to a pen (rare).
    // 左ドラッグ → タッチ接触（座標で振り分け）。右（バレル）ドラッグにはタッチの相当物が無いので、ペンで代替する（まれ）。
    let stroke = |()| {
        if barrel {
            pen_drag(sx0, sy0, sx1, sy1, steps, true)
        } else {
            touch_drag(sx0, sy0, sx1, sy1, steps)
        }
    };
    // Chromium/GTK: pointer-aware, process injection in the background — hold
    // non-activatable (no raise), inject, then re-assert the user's foreground.
    // Chromium/GTK: ポインター対応でバックグラウンドでも注入を処理する。アクティブ化不可にして
    // （前面化しない）注入し、その後利用者の前面ウィンドウを再設定する。
    let r = {
        let _noact = NoActivateGuard::arm(target_h);
        stroke(())
    };
    unsafe {
        if !prev_fg.0.is_null() && prev_fg != target_h {
            force_foreground_attached(prev_fg);
        }
    }
    r
}

// (Removed inject_key_cloaked / inject_text_cloaked.) The macOS-aligned
// contract forbids a `background` actuation from grabbing focus — even a
// *cloaked* (hidden) one. Keyboard/text that the target's input stack would
// drop in the background (VCL/classic-Win32 accelerators, Chromium key-combos,
// WPF/terminal text) is now reported as `background_unavailable`; the agent
// escalates to `delivery_mode:"foreground"`, which uses the explicit
// SetForegroundWindow path (send_key_synthesized / send_text_synthesized).
// （inject_key_cloaked / inject_text_cloaked は削除済み。）macOS と揃えた取り決めでは、
// `background` 操作がフォーカスを取ることを禁じる。たとえ *クローク*（非表示）状態でも同じ。
// 対象の入力処理がバックグラウンドでは捨ててしまうキーボード/テキスト入力（VCL/旧来 Win32 の
// アクセラレーター、Chromium のキーの組み合わせ、WPF/ターミナルへのテキスト）は
// `background_unavailable` として報告する。エージェントは `delivery_mode:"foreground"` に切り替え、
// 明示的な SetForegroundWindow 経路（send_key_synthesized / send_text_synthesized）が使われる。
