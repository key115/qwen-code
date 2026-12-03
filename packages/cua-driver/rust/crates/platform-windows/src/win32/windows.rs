//! Enumerate top-level windows on Windows.
//!
//! Two enumeration sources, then union + dedupe by HWND:
//!
//! 1. **`EnumWindows`** (canonical z-order) — the Win32 enumerator walks the
//!    window manager's z-order list top-to-bottom, so iteration order IS the
//!    actual z-order. We list these first so the merged array's index reflects
//!    the true Win32 stacking for any HWND the Win32 path can see.
//!
//! 2. **UI Automation** (extra coverage) — appended after `EnumWindows`,
//!    contributing only HWNDs Win32 didn't surface. UIA exposes modern
//!    containers (WebView2 hosts, packaged-UWP frames, Electron container
//!    HWNDs) that `EnumWindows` may miss or return as wrapper HWNDs. UIA's
//!    `FindAll(TreeScope::Children, ...)` makes no z-order guarantee, so we
//!    deliberately do NOT let it reorder anything Win32 already reported.
//!
//! Both sources require a visible, addressable top-level window. The title is
//! display metadata rather than a filter, so empty-caption windows remain
//! targetable. Minimized windows remain addressable and are reported as
//! off-screen so callers can restore them explicitly. The `filter_pid`
//! argument is applied to the merged list so the union/dedupe pipeline runs
//! unconditionally.
//!
//! Windows のトップレベルウィンドウを列挙する。
//!
//! 次の2つの経路の結果を合わせ、HWND の重複を取り除く。
//!
//! 1. **`EnumWindows`（正式な重なり順）**。Win32 の列挙はウィンドウマネージャーの
//! 一覧を最前面から背面へたどるので、列挙順が実際の重なり順になる。この結果を先に並べ、
//! Win32 が見つけた HWND については、統合後の配列の添字にもその順序を反映する。
//!
//! 2. **UI Automation（検出範囲の補完）**。`EnumWindows` の後ろに Win32 が
//! 見つけなかった HWND だけを追加する。WebView2 ホスト、パッケージ化した UWP のフレーム、
//! Electron のコンテナー HWND などは、`EnumWindows` では見落としたり、外枠の HWND しか得
//! られなかったりするが、UIA は実体を返せる。UIA の `FindAll(TreeScope::Children, ...)` は
//! 重なり順を保証しないので、Win32 がすでに返した項目の順序は変えない。
//!
//! 両方とも表示可能で指定可能なトップレベルウィンドウを対象とする。
//! タイトルは表示用の情報なので空でも対象にできる。最小化したウィンドウも
//! 指定可能とし、呼び出し元が明示的に復元できるよう画面外として報告する。
//! `filter_pid` は統合後に適用し、常に両方の結果を合わせて重複を除く。
//!
//! 【補足】このファイルの役割: Windows 版 cua-driver の「ウィンドウ」に関する低レベル処理の集まり。
//! - `list_windows`: エージェント向けツール `list_windows` の実体（`tools/impl_.rs` から呼ばれる）。
//! - `resolve_app_window` / `find_window_by_pid_and_handle` / `visible_owned_windows`:
//!   操作対象ウィンドウの特定・検証（`tools/impl_.rs` の get_window_state などから呼ばれる）。
//! - `capture_foreground_target` / `foreground_matches_target_or_owned_window` / `restore_input_foreground`:
//!   キー入力やクリックを送る前後で「前面（フォーカス）が意図したウィンドウか」を確認し、
//!   操作後に元の前面ウィンドウへ戻す安全装置（`input/keyboard.rs`, `input/mouse.rs` から呼ばれる）。
//! - `PendingActionWindows`: UIA の Invoke などでボタンを押した結果、モーダルダイアログが
//!   開いたかを検出する（`tools/impl_.rs` のクリック処理）。
//! - `resolve_uwp_host_window`: UWP アプリの PID から、実際に操作すべきフレームウィンドウを求める。
//! 用語: HWND＝ウィンドウハンドル（ウィンドウの ID）。所有者（owner, GW_OWNER）＝ダイアログなどが
//! 「どのウィンドウに属するか」を示す Win32 の関係で、親子（parent/child）とは別物。

use std::collections::HashSet;
use std::sync::Mutex;
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT, TRUE};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, EnumWindows, GetClassNameW, GetWindow, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, GW_OWNER,
};

// 【補足】1 ウィンドウ分の情報。座標・サイズはスクリーン座標（ピクセル）。
// `is_on_screen` は最小化されていなければ true（他ウィンドウに隠れているかどうかは見ていない）。
#[derive(Debug, Clone)]
pub struct WindowInfo {
    /// HWND cast to u64 for serialization.
    ///
    /// シリアライズ用に u64 に変換した HWND。
    pub hwnd: u64,
    /// pid owning the window.
    ///
    /// ウィンドウを所有するプロセスの PID。
    pub pid: u32,
    pub title: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub is_on_screen: bool,
    pub minimized: bool,
}

// 【補足】EnumWindows のコールバックへ渡す蓄積用の状態。C の API に Rust のデータを渡すため、
// ポインタを LPARAM（整数）に変換して渡し、コールバック側で元の型に戻す。
struct EnumState {
    windows: Vec<WindowInfo>,
}

/// List top-level visible windows. If `filter_pid` is Some, only that process.
///
/// `EnumWindows` first — its iteration order is the Win32 window manager's
/// z-order (top-to-bottom), so the merged array's index doubles as a z_index
/// for any HWND the Win32 path saw. Then UIA-only entries are appended (UIA
/// makes no z-order guarantee, so it must not be allowed to reorder anything
/// EnumWindows already reported). The pid filter is applied to the merged
/// list.
///
/// 表示されているトップレベルウィンドウを列挙する。
/// `filter_pid` が Some ならそのプロセスに限る。
///
/// まず `EnumWindows` を使う。列挙順は Win32 ウィンドウマネージャーの前面から背面への
/// 順序なので、Win32 が検出した HWND では、統合後の配列の添字を z_index として
/// 使える。その後、UIA だけが検出した項目を末尾に加える。UIA は重なり順を
/// 保証しないため EnumWindows の結果を並べ替えず、統合してから PID で絞り込む。
pub fn list_windows(filter_pid: Option<u32>) -> Vec<WindowInfo> {
    let win32_windows = list_windows_via_win32(None);
    let uia_windows = crate::uia::enumerate_top_level_windows();

    let mut seen: HashSet<u64> = HashSet::with_capacity(uia_windows.len() + win32_windows.len());
    let mut merged: Vec<WindowInfo> = Vec::with_capacity(uia_windows.len() + win32_windows.len());

    // EnumWindows first — canonical Win32 z-order.
    // 最初に EnumWindows の結果を追加し、正式な Win32 の重なり順を保つ。
    for w in win32_windows {
        if seen.insert(w.hwnd) {
            merged.push(w);
        }
    }
    // Then any UIA-only HWND that EnumWindows didn't surface (modern
    // containers, WebView2 hosts, etc.). These get appended (no claim on
    // z-order priority relative to the Win32 list).
    // 次に、新しい形式のコンテナーや WebView2 ホストなど、EnumWindows が見つけず UIA だけ
    // が報告した HWND を末尾に追加する。Win32 の一覧に対する相対的な重なり順は保証しない。
    for w in uia_windows {
        if seen.insert(w.hwnd) {
            merged.push(w);
        }
    }

    if let Some(fp) = filter_pid {
        merged.retain(|w| w.pid == fp);
    }
    merged
}

// 【補足】アプリ（同じ PID）のウィンドウ候補の中から「代表として操作すべき 1 枚」を選ぶ。
// 選択の優先順位:
// 1. 表示中が 0 枚で候補が 1 枚だけ（最小化中など）なら、それを返す。
// 2. 表示中のうち現在の前面ウィンドウ。
// 3. 前面になければ、表示中の候補に所有者がいない（＝トップの所有者）ウィンドウ。補助ポップアップではなく本体を選ぶため。
// 4. それもなければ表示中の先頭。
// 最後に GetLastActivePopup で、選んだウィンドウが開いている最新のポップアップ（モーダルダイアログ等）を求め、
// それが同じプロセスで所有関係がつながっていればポップアップの方を返す（入力が届くのはモーダル側のため）。
// 呼び出し元: `tools/impl_.rs` のウィンドウ解決処理。`is_none_or` は「None なら true、Some なら条件を評価」。
pub(crate) fn resolve_app_window(windows: &[WindowInfo]) -> Option<u64> {
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetLastActivePopup};
    let visible: Vec<_> = windows.iter().filter(|w| w.is_on_screen).collect();
    if visible.is_empty() && windows.len() == 1 {
        return Some(windows[0].hwnd);
    }
    let foreground = unsafe { GetForegroundWindow() }.0 as usize as u64;
    let selected = visible
        .iter()
        .find(|w| w.hwnd == foreground)
        // Start at an owner before resolving its active popup, not an idle helper.
        // 使用中のポップアップは、待機中の補助ウィンドウではなく所有者からたどって解決する。
        .or_else(|| {
            visible.iter().find(|w| {
                window_owner_handle(w.hwnd)
                    .is_none_or(|owner| !visible.iter().any(|parent| parent.hwnd == owner))
            })
        })
        .or_else(|| visible.first())?;
    let popup = unsafe { GetLastActivePopup(HWND(selected.hwnd as *mut _)) }.0 as usize as u64;
    if visible
        .iter()
        .any(|w| w.hwnd == popup && w.pid == selected.pid)
        && (popup == selected.hwnd
            || owner_chain_reaches_target(selected.hwnd, popup, window_owner_handle))
    {
        return Some(popup);
    }
    Some(selected.hwnd)
}

/// Resolve one exact Win32 window without entering the global UIA tree.
///
/// Exact `(pid, HWND)` callers already have a native identity anchor. Avoiding
/// the UIA union keeps an unrelated unresponsive provider from blocking that
/// ownership check.
///
/// デスクトップ全体の UIA ツリーに入らず、指定された1つの Win32 ウィンドウを解決する。
///
/// `(pid, HWND)` を明示した呼び出しには、すでにネイティブの
/// 識別情報がある。UIA の列挙結果との統合を省くことで、
/// 無関係なプロバイダーの応答停止に所有権の照合が巻き込まれずに済む。
pub(crate) fn find_window_by_pid_and_handle(pid: u32, hwnd: u64) -> Option<WindowInfo> {
    exact_window_from_probe(pid, hwnd, window_info_by_handle)
}

// 【補足】`probe`（HWND→WindowInfo を調べる関数）を 1 回だけ呼び、PID と HWND が両方一致したときだけ返す。
// probe を引数にしているのは、テストで実際の Win32 を使わず差し替えるため（依存性注入）。
fn exact_window_from_probe(
    pid: u32,
    hwnd: u64,
    probe: impl FnOnce(u64) -> Option<WindowInfo>,
) -> Option<WindowInfo> {
    probe(hwnd).filter(|window| window.pid == pid && window.hwnd == hwnd)
}

/// Return the native owner of one exact HWND without enumerating Win32 or UIA.
///
/// Win32 や UIA の列挙を使わず、指定の HWND のネイティブの所有者を返す。
pub(crate) fn window_owner_pid(hwnd: u64) -> Option<u32> {
    let hwnd = HWND(hwnd as *mut _);
    if hwnd.0.is_null() || !unsafe { IsWindow(hwnd) }.as_bool() {
        return None;
    }
    let mut pid = 0;
    let thread_id = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    (thread_id != 0 && pid != 0).then_some(pid)
}

/// Return the direct native owner of one exact HWND.
///
/// 指定の HWND の直接のネイティブ所有者を返す。
pub(crate) fn window_owner_handle(hwnd: u64) -> Option<u64> {
    let native = HWND(hwnd as *mut _);
    if native.0.is_null() || !unsafe { IsWindow(native) }.as_bool() {
        return None;
    }
    unsafe { GetWindow(native, GW_OWNER) }
        .ok()
        .filter(|owner| !owner.0.is_null())
        .map(|owner| owner.0 as usize as u64)
}

/// Return visible same-process windows whose complete native owner chain
/// reaches the requested HWND. This is an exact Win32 relationship, not a UIA
/// or title-based surface inference.
///
/// 同じプロセスの表示中ウィンドウのうち、ネイティブの所有関係をたどると指定 HWND に
/// 行き着くものを返す。UIA やタイトルから推測せず、Win32 が示す関係で判定する。
pub(crate) fn visible_owned_windows(requested: u64, pid: u32) -> Vec<WindowInfo> {
    list_windows_via_win32(Some(pid))
        .into_iter()
        .filter(|window| {
            window.hwnd != requested
                && owner_chain_reaches_target(requested, window.hwnd, |hwnd| {
                    window_owner_handle(hwnd)
                })
        })
        .collect()
}

// 【補足】PendingActionWindows::change が報告する変化の種類。
// Owned=対象ウィンドウが所有する新しいウィンドウ（モーダルダイアログ等）が現れた、
// Unowned=所有関係は無いが、対象が無効化（disabled）されると同時に新しいウィンドウが現れた（所有者なしのモーダル）、
// TargetUnavailable=対象ウィンドウ自体が消えた／別プロセスのものになった／非表示になった。
pub(crate) enum PendingActionChange {
    Owned(WindowInfo),
    Unowned(WindowInfo),
    TargetUnavailable,
}

// 【補足】クリック等の操作「前」のウィンドウ一覧を記録しておき、操作中・操作後に新しく現れたウィンドウを検出する。
// UIA の Invoke はモーダルダイアログが開くと戻ってこない（ブロックする）ことがあるため、
// 呼び出し元（`tools/impl_.rs` のクリック処理）はこれをポーリングして「ダイアログが開いた」ことを把握する。
// - `before`: 操作前に存在した同一プロセスのウィンドウ HWND 集合
// - `allow_unowned`: 所有者なしの新規ウィンドウもモーダルとみなしてよいか（操作前に対象が有効で、
//   かつ自前の前面保護で無効化される XAML/Chromium ホストでない場合のみ true）
// - `target_was_visible`: 操作前に対象が表示されていたか（非表示化をポップアップの閉鎖として検出するため）
pub(crate) struct PendingActionWindows {
    target: u64,
    pid: u32,
    before: HashSet<u64>,
    allow_unowned: bool,
    target_was_visible: bool,
}

impl PendingActionWindows {
    pub(crate) fn new(target: u64, pid: u32) -> Self {
        use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
        Self {
            target,
            pid,
            before: list_windows_via_win32(Some(pid))
                .into_iter()
                .map(|window| window.hwnd)
                .collect(),
            // These hosts are disabled by our foreground shield, not by a modal.
            // これらのホストを無効にしたのはモーダルではなく、こちらの前面ウィンドウ保護処理。
            allow_unowned: unsafe { IsWindowEnabled(HWND(target as *mut _)) }.as_bool()
                && !crate::input::is_xaml_host_hwnd(target)
                && !crate::input::is_chromium_target_window(target),
            target_was_visible: unsafe { IsWindowVisible(HWND(target as *mut _)) }.as_bool(),
        }
    }

    // 【補足】現在の状態を操作前と比較する。変化なしなら None。
    // 1. 対象の所有 PID が変わった／表示→非表示になった → TargetUnavailable
    // 2. 操作前に無かった同一プロセスのウィンドウについて、所有関係が対象に届けば Owned
    // 3. 届かなくても、対象が無効化されていて新ウィンドウが表示中なら Unowned
    pub(crate) fn change(&self) -> Option<PendingActionChange> {
        use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
        if window_owner_pid(self.target) != Some(self.pid)
            || (self.target_was_visible
                && !unsafe { IsWindowVisible(HWND(self.target as *mut _)) }.as_bool())
        {
            return Some(PendingActionChange::TargetUnavailable);
        }
        let disabled = self.allow_unowned
            && !unsafe { IsWindowEnabled(HWND(self.target as *mut _)) }.as_bool();
        for window in list_windows_via_win32(Some(self.pid)) {
            if window.hwnd == self.target || self.before.contains(&window.hwnd) {
                continue;
            }
            if owner_chain_reaches_target(self.target, window.hwnd, window_owner_handle) {
                return Some(PendingActionChange::Owned(window));
            }
            if disabled && window.is_on_screen && !window.minimized {
                return Some(PendingActionChange::Unowned(window));
            }
        }
        None
    }
}

// 【補足】「操作後の前面ウィンドウを許容してよいか」の判定材料をまとめた構造体。
// Win32 呼び出し（foreground_matches_target_or_owned_window）と判定ロジック（post_action_foreground_allowed）を
// 分離することで、判定ロジックだけを純粋関数として単体テストできるようにしている。
#[derive(Clone, Copy, Debug)]
struct PostActionForegroundRelation {
    exact_match: bool,
    target_identity_live: bool,
    target_gone: bool,
    actual_live: bool,
    actual_visible: bool,
    same_pid: bool,
    ownership_reaches_target: bool,
    actual_is_prior_owner: bool,
}

// 【補足】許可条件: 前面ウィンドウが実在・表示中・対象と同じ PID であり、さらに
// (a) 対象がまだ生きていて、前面が対象そのものか対象に所有されるウィンドウ、または
// (b) 対象（モーダル）が閉じられて消え、前面が事前に記録した対象の所有者に戻った
// のいずれか。それ以外（無関係な兄弟ウィンドウ・別アプリ）は拒否（fail closed＝迷ったら安全側）。
fn post_action_foreground_allowed(relation: PostActionForegroundRelation) -> bool {
    relation.actual_live
        && relation.actual_visible
        && relation.same_pid
        && ((relation.target_identity_live
            && (relation.exact_match || relation.ownership_reaches_target))
            || (relation.target_gone && relation.actual_is_prior_owner))
}

// 【補足】`actual` から所有者（owner）を順にたどり、`target` に行き着けば true。
// 例: ポップアップ 30 の所有者が 20、20 の所有者が 10 なら、owner_chain_reaches_target(10, 30) は true。
// 無限ループ防止のため最大 64 段で打ち切り、自己参照や `actual` への循環を検出したら false を返す。
// `owner_of` を引数で受け取るのはテストで偽の所有関係を注入するため。
fn owner_chain_reaches_target(
    target: u64,
    actual: u64,
    mut owner_of: impl FnMut(u64) -> Option<u64>,
) -> bool {
    let mut current = actual;
    for _ in 0..64 {
        let Some(owner) = owner_of(current) else {
            return false;
        };
        if owner == target {
            return true;
        }
        if owner == current || owner == actual {
            return false;
        }
        current = owner;
    }
    false
}

// 【補足】入力送信前に記録する対象ウィンドウの「身元」。HWND は破棄後に別ウィンドウへ再利用され得るので、
// PID と所有者も合わせて保存し、後で同一性を確認できるようにする。
#[derive(Clone, Copy, Debug)]
pub(crate) struct ForegroundTarget {
    hwnd: u64,
    pid: u32,
    owner: Option<u64>,
}

/// Snapshot the exact target identity and owner before global input is sent.
///
/// グローバルな入力を送る前に、対象の識別情報と所有者を記録する。
pub(crate) fn capture_foreground_target(target: u64) -> Option<ForegroundTarget> {
    let pid = window_owner_pid(target)?;
    let owner = window_owner_handle(target);
    Some(ForegroundTarget {
        hwnd: target,
        pid,
        owner,
    })
}

/// Verify the foreground before or after an exact-target global input action.
///
/// The requested HWND must become foreground before input is sent. The action
/// may then legitimately open a same-process owned popup or modal, so the
/// post-action check accepts that transient only when it is still a live,
/// visible HWND and its complete `GW_OWNER` chain reaches the exact target.
/// A dismiss action may instead destroy the requested owned modal; that is
/// accepted only when foreground returns to its snapshotted same-process owner.
/// Unrelated same-process siblings and foreign foreground windows fail closed.
///
/// 対象を厳密に指定したグローバル入力の前後で、前面ウィンドウを確認する。
///
/// 入力を送る前に指定 HWND が前面になっていなければならない。操作が同一プロセスの
/// ポップアップやモーダルを開くことはあるので、操作後はそのウィンドウが実在して表示され、
/// `GW_OWNER` の連鎖を最後までたどると元の対象に行き着く場合に限り認める。閉じる操作で対象の
/// モーダル自体が破棄された場合は、事前に記録した同一プロセスの所有者に前面が戻ったとき
/// だけ認める。関連しない同一プロセスのウィンドウや別プロセスの前面ウィンドウなら拒否する。
pub(crate) fn foreground_matches_target_or_owned_window(
    target: ForegroundTarget,
    actual: u64,
) -> bool {
    let current_target_pid = window_owner_pid(target.hwnd);
    let actual_pid = window_owner_pid(actual);
    let actual_hwnd = HWND(actual as *mut _);
    let actual_visible = actual_pid.is_some() && unsafe { IsWindowVisible(actual_hwnd) }.as_bool();
    let ownership_reaches_target = target.hwnd != actual
        && owner_chain_reaches_target(target.hwnd, actual, |hwnd| {
            let owner = unsafe { GetWindow(HWND(hwnd as *mut _), GW_OWNER) }
                .ok()
                .unwrap_or_default();
            (!owner.0.is_null()).then_some(owner.0 as usize as u64)
        });

    post_action_foreground_allowed(PostActionForegroundRelation {
        exact_match: target.hwnd == actual,
        target_identity_live: current_target_pid == Some(target.pid),
        target_gone: current_target_pid.is_none(),
        actual_live: actual_pid.is_some(),
        actual_visible,
        same_pid: actual_pid == Some(target.pid),
        ownership_reaches_target,
        actual_is_prior_owner: target.owner == Some(actual),
    })
}

// 【補足】入力のために対象を前面にした後、元々前面だったウィンドウ `prior` にフォーカスを戻す。
// 呼び出し元: `input/keyboard.rs` のキー送信処理、`tools/impl_.rs`。処理の流れ（最大 500ms、10ms 間隔で確認）:
// 1. prior が無効・対象と同じなら何もしない。
// 2. 現在の前面が prior になれば成功。
// 3. 前面が対象（またはその所有ウィンドウ）以外になった場合:
//    同じアプリの別ウィンドウなら「入力が想定外の場所に届いた可能性」としてエラー、
//    別アプリならユーザーが操作したとみなして何もせず成功扱い（フォーカスを奪い返さない）。
// 4. まだ対象が前面なら SetForegroundWindow(prior) を一度だけ要求して待つ。期限切れはエラー。
// エラーメッセージ先頭の `focus_restore_*` は、エージェント側が原因を判別するための識別子。
pub(crate) fn restore_input_foreground(prior: u64, target: ForegroundTarget) -> anyhow::Result<()> {
    use std::time::{Duration, Instant};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, IsWindow, SetForegroundWindow,
    };
    if prior == 0 || prior == target.hwnd || !unsafe { IsWindow(HWND(prior as *mut _)) }.as_bool() {
        return Ok(());
    }
    let deadline = Instant::now() + Duration::from_millis(500);
    let mut requested = false;
    loop {
        let current = unsafe { GetForegroundWindow() }.0 as usize as u64;
        if current == prior {
            return Ok(());
        }
        if !foreground_matches_target_or_owned_window(target, current) {
            if window_owner_pid(current) == Some(target.pid) {
                anyhow::bail!("focus_restore_unconfirmed: another window of the app took focus; input may have been dispatched; observe before retrying");
            }
            // A foreign focus change belongs to the user. Never wait for the
            // target to return and steal focus from a later operation.
            // 別のウィンドウへのフォーカス移動はユーザーの操作として尊重する。
            // 後続の操作からフォーカスを奪わないよう、対象が戻るまで待ってはならない。
            return Ok(());
        }
        if !requested {
            let _ = unsafe { SetForegroundWindow(HWND(prior as *mut _)) };
            requested = true;
        }
        if Instant::now() >= deadline {
            anyhow::bail!("focus_restore_failed: input may have been dispatched; observe the app before retrying");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

// 【補足】最小化されたアプリのウィンドウを、フォーカスを奪わずに（SW_SHOWNOACTIVATE）元のサイズへ戻す。
// 呼び出し元: `tools/impl_.rs`（最小化中のウィンドウを操作対象にしたとき）。
// ShowWindowAsync は非同期なので最大 500ms 復元を待ち、その後 restore_input_foreground で前面を元に戻し、
// 最後に DwmFlush で画面描画の反映を待つ（直後のスクリーンショットに古い状態が写らないように）。
pub(crate) fn restore_minimized_app_window(pid: u32, hwnd: u64) -> anyhow::Result<()> {
    use std::time::{Duration, Instant};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, ShowWindowAsync, SW_SHOWNOACTIVATE,
    };
    let target = capture_foreground_target(hwnd)
        .filter(|target| target.pid == pid)
        .ok_or_else(|| anyhow::anyhow!("app_window_unavailable: target identity changed"))?;
    let native = HWND(hwnd as *mut _);
    if !unsafe { IsIconic(native) }.as_bool() {
        return Ok(());
    }
    let prior = unsafe { GetForegroundWindow() }.0 as usize as u64;
    let _ = unsafe { ShowWindowAsync(native, SW_SHOWNOACTIVATE) };
    let deadline = Instant::now() + Duration::from_millis(500);
    while unsafe { IsIconic(native) }.as_bool() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    restore_input_foreground(prior, target)?;
    anyhow::ensure!(
        window_owner_pid(hwnd) == Some(pid) && !unsafe { IsIconic(native) }.as_bool(),
        "app_window_unavailable: minimized window could not be restored"
    );
    let _ = unsafe { windows::Win32::Graphics::Dwm::DwmFlush() };
    Ok(())
}

// 【補足】単一の HWND から WindowInfo を組み立てる（全列挙をしない軽量版）。非表示・存在しなければ None。
fn window_info_by_handle(hwnd: u64) -> Option<WindowInfo> {
    let native = HWND(hwnd as *mut _);
    let pid = window_owner_pid(hwnd)?;
    if !unsafe { IsWindowVisible(native) }.as_bool() {
        return None;
    }
    let title = window_title(native);
    let minimized = unsafe { IsIconic(native) }.as_bool();
    let (x, y, width, height) = get_window_bounds(native);
    Some(WindowInfo {
        hwnd,
        pid,
        title,
        x,
        y,
        width,
        height,
        is_on_screen: !minimized,
        minimized,
    })
}

// 【補足】Win32 の EnumWindows だけで列挙する版（UIA を使わない）。UIA は応答の遅いアプリに
// 引きずられることがあるため、所有関係の確認など Win32 で十分な処理ではこちらを使う。
pub(crate) fn list_windows_via_win32(filter_pid: Option<u32>) -> Vec<WindowInfo> {
    let mut windows = enumerate_via_enum_windows();
    if let Some(pid) = filter_pid {
        windows.retain(|window| window.pid == pid);
    }
    windows
}

/// Walk `EnumWindows` and collect every visible top-level window, including
/// empty-caption windows. No pid filter is applied here — the caller does that
/// on the merged list.
///
/// `EnumWindows` で、タイトルが空のものも含め、表示状態にあるすべてのトップレベルウィンドウを
/// 集める。ここで PID による絞り込みは行わず、呼び出し元が統合後に実施する。
fn enumerate_via_enum_windows() -> Vec<WindowInfo> {
    let state = Mutex::new(EnumState {
        windows: Vec::new(),
    });
    let state_ptr = &state as *const Mutex<EnumState> as isize;
    unsafe {
        let _ = EnumWindows(Some(enum_windows_cb), LPARAM(state_ptr));
    }
    state.into_inner().unwrap().windows
}

// 【補足】EnumWindows がトップレベルウィンドウ 1 枚ごとに呼ぶコールバック。`extern "system"` は
// Windows API の呼び出し規約で関数をエクスポートする指定（OS から呼ばれるため必須）。
// 戻り値 TRUE で列挙を続行、FALSE で中断する。lparam から EnumState へのポインタを復元して結果を追加する。
unsafe extern "system" fn enum_windows_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let state = &*(lparam.0 as *const Mutex<EnumState>);

    // Invisible helper windows are not user-addressable. Iconic windows are:
    // retain them with explicit state so callers can restore them.
    // 見えない補助ウィンドウはユーザーが指定できない。最小化されたウィンドウは
    // 対象にできるので、呼び出し元が復元できるよう状態を明示して一覧に残す。
    if IsWindowVisible(hwnd).0 == 0 {
        return TRUE;
    }
    let minimized = IsIconic(hwnd).0 != 0;

    // Get pid.
    // PID を取得する。
    let mut pid: u32 = 0;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));

    // Empty captions are legitimate targets; retain the exact OS caption for
    // display and let callers provide their own fallback label.
    // タイトルが空でも正当な対象である。表示用には OS が返したタイトルを
    // そのまま保持し、代わりのラベルは呼び出し元で決められるようにする。
    let title = window_title(hwnd);

    // Get bounds — prefer DWM extended frame bounds (includes shadow), fallback to GetWindowRect.
    // 境界を取得する。DWM の拡張フレーム境界（影を含む）を
    // 優先し、取得できなければ GetWindowRect を使う。
    let (x, y, w, h) = get_window_bounds(hwnd);

    state.lock().unwrap().windows.push(WindowInfo {
        hwnd: hwnd.0 as u64,
        pid,
        title,
        x,
        y,
        width: w,
        height: h,
        is_on_screen: !minimized,
        minimized,
    });

    TRUE
}

fn get_window_bounds(hwnd: HWND) -> (i32, i32, i32, i32) {
    unsafe {
        let mut rect = RECT::default();
        // Try DwmGetWindowAttribute for accurate bounds (excludes drop shadow on W11).
        // 正確な境界を得るため DwmGetWindowAttribute を試す。
        // Windows 11 ではドロップシャドウを含めない。
        let ok = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut rect as *mut RECT as *mut _,
            std::mem::size_of::<RECT>() as u32,
        );
        if ok.is_err() {
            // Fallback to GetWindowRect.
            // 代替として GetWindowRect を使う。
            let _ = GetWindowRect(hwnd, &mut rect);
        }
        (
            rect.left,
            rect.top,
            rect.right - rect.left,
            rect.bottom - rect.top,
        )
    }
}

// 【補足】テストモジュール。Win32 に依存しない判定ロジック（owner_chain_reaches_target,
// post_action_foreground_allowed, exact_window_from_probe）は通常のテストで、実際のデスクトップが必要なものは
// `#[ignore]` を付けて分離している（CI では明示的に指定したときだけ実行）。
#[cfg(test)]
mod exact_window_tests {
    use super::{
        exact_window_from_probe, owner_chain_reaches_target, post_action_foreground_allowed,
        PostActionForegroundRelation, WindowInfo,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn window(pid: u32, hwnd: u64) -> WindowInfo {
        WindowInfo {
            hwnd,
            pid,
            title: "Exact target".into(),
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            is_on_screen: true,
            minimized: false,
        }
    }

    // 【補足】所有者ウィンドウと、それに所有される補助ウィンドウ（非表示）を実際に作成し、
    // resolve_app_window が補助ではなく所有者を選ぶこと、候補が補助 1 枚だけならそれを返すことを検証する。
    #[test]
    fn app_fallback_starts_at_owner_instead_of_idle_owned_window() {
        use super::{resolve_app_window, window_owner_handle};
        use windows::core::w;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, WINDOW_EX_STYLE, WS_OVERLAPPEDWINDOW, WS_POPUP,
        };
        struct Window(windows::Win32::Foundation::HWND);
        impl Drop for Window {
            fn drop(&mut self) {
                let _ = unsafe { DestroyWindow(self.0) };
            }
        }
        // Hidden native windows exercise ownership without changing the desktop.
        // 非表示のネイティブウィンドウを使い、デスクトップを変化させずに所有関係を試す。
        let create = |owner: Option<windows::Win32::Foundation::HWND>| {
            Window(unsafe {
                CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    w!("STATIC"),
                    w!("CUA owner selection test"),
                    if owner.is_some() {
                        WS_POPUP
                    } else {
                        WS_OVERLAPPEDWINDOW
                    },
                    0,
                    0,
                    100,
                    100,
                    owner.unwrap_or_default(),
                    None,
                    None,
                    None,
                )
                .unwrap()
            })
        };
        let owner = create(None);
        let helper = create(Some(owner.0));
        let owner_id = owner.0 .0 as usize as u64;
        let helper_id = helper.0 .0 as usize as u64;
        assert_eq!(window_owner_handle(helper_id), Some(owner_id));
        let owner_info = window(std::process::id(), owner_id);
        let helper_info = window(std::process::id(), helper_id);
        assert_eq!(
            resolve_app_window(&[helper_info.clone(), owner_info]),
            Some(owner_id)
        );
        assert_eq!(resolve_app_window(&[helper_info]), Some(helper_id));
    }

    // 【補足】PendingActionWindows の検出規則を実ウィンドウで検証する（対話型デスクトップが必要なため通常は ignore）。
    // - 対象が有効なまま兄弟ウィンドウが増えてもモーダル扱いしない
    // - 対象が無効化されたら新ウィンドウを Unowned として検出する
    // - 記録前から無効化されていた場合はモーダルの証拠としない
    // - 対象が非表示・破棄されたら TargetUnavailable
    #[test]
    #[ignore = "requires an isolated interactive Windows desktop"]
    fn pending_actions_detect_ownerless_modals_and_closed_popups_without_changing_ownership() {
        use super::{PendingActionChange, PendingActionWindows};
        use windows::core::w;
        use windows::Win32::UI::Input::KeyboardAndMouse::EnableWindow;
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, ShowWindow, SW_HIDE, SW_SHOWNOACTIVATE,
            WINDOW_EX_STYLE, WS_EX_NOACTIVATE, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
        };
        struct Window(windows::Win32::Foundation::HWND);
        impl Drop for Window {
            fn drop(&mut self) {
                let _ = unsafe { DestroyWindow(self.0) };
            }
        }
        let create = || {
            Window(unsafe {
                CreateWindowExW(
                    WINDOW_EX_STYLE(WS_EX_NOACTIVATE.0),
                    w!("STATIC"),
                    w!("CUA pending test"),
                    WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                    -30000,
                    -30000,
                    100,
                    100,
                    None,
                    None,
                    None,
                    None,
                )
                .unwrap()
            })
        };
        let target = create();
        let target_hwnd = target.0 .0 as usize as u64;
        let pid = std::process::id();
        let existing = create();
        let pending = PendingActionWindows::new(target_hwnd, pid);
        let modal = create();
        let modal_hwnd = modal.0 .0 as usize as u64;
        assert!(
            pending.change().is_none(),
            "an enabled sibling is not a modal"
        );
        unsafe {
            let _ = EnableWindow(target.0, false);
        }
        assert!(super::visible_owned_windows(target_hwnd, pid).is_empty());
        assert!(
            matches!(pending.change(), Some(PendingActionChange::Unowned(window)) if window.hwnd == modal_hwnd)
        );
        let already_disabled = PendingActionWindows::new(target_hwnd, pid);
        let later = create();
        assert!(
            already_disabled.change().is_none(),
            "preexisting disable is not modal evidence"
        );
        assert!(
            matches!(pending.change(), Some(PendingActionChange::Unowned(window)) if window.hwnd != existing.0.0 as usize as u64)
        );
        drop(later);
        drop(modal);
        unsafe {
            let _ = EnableWindow(target.0, true);
        }
        let hiding_popup = PendingActionWindows::new(target_hwnd, pid);
        unsafe {
            let _ = ShowWindow(target.0, SW_HIDE);
        }
        assert!(matches!(
            hiding_popup.change(),
            Some(PendingActionChange::TargetUnavailable)
        ));
        let initially_hidden = PendingActionWindows::new(target_hwnd, pid);
        assert!(initially_hidden.change().is_none());
        unsafe {
            let _ = ShowWindow(target.0, SW_SHOWNOACTIVATE);
        }
        assert!(hiding_popup.change().is_none());
        let closing_popup = PendingActionWindows::new(target_hwnd, pid);
        drop(target);
        assert!(matches!(
            closing_popup.change(),
            Some(PendingActionChange::TargetUnavailable)
        ));
    }

    // 【補足】厳密検索は指定 HWND をちょうど 1 回だけ調べ（全列挙しない）、PID/HWND の不一致は拒否することを検証する。
    #[test]
    fn exact_lookup_probes_only_the_requested_native_handle() {
        let calls = AtomicUsize::new(0);
        let found = exact_window_from_probe(42, 0x1234, |hwnd| {
            calls.fetch_add(1, Ordering::SeqCst);
            assert_eq!(hwnd, 0x1234);
            Some(window(42, hwnd))
        });

        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(found.map(|window| window.hwnd), Some(0x1234));
    }

    #[test]
    fn exact_lookup_rejects_wrong_pid_or_handle() {
        assert!(exact_window_from_probe(42, 7, |_| Some(window(43, 7))).is_none());
        assert!(exact_window_from_probe(42, 7, |_| Some(window(42, 8))).is_none());
    }

    // 【補足】専用スレッドでメッセージループを回しつつ実ウィンドウを 3 枚作り、
    // (1) 最小化ウィンドウを前面を奪わずに復元できること、(2) 同じアプリの別ウィンドウにフォーカスが移った場合
    // restore_input_foreground が focus_restore_unconfirmed エラーを返しフォーカスを奪い返さないこと、を検証する。
    #[test]
    #[ignore = "requires an isolated interactive Windows desktop"]
    fn live_app_minimized_restore_and_sibling_focus_uncertainty() {
        use super::{
            capture_foreground_target, resolve_app_window, restore_input_foreground,
            restore_minimized_app_window,
        };
        use windows::core::w;
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::*;
        struct DesktopFixture {
            thread_id: u32,
            thread: Option<std::thread::JoinHandle<()>>,
        }
        impl Drop for DesktopFixture {
            fn drop(&mut self) {
                let _ = unsafe {
                    PostThreadMessageW(
                        self.thread_id,
                        WM_QUIT,
                        windows::Win32::Foundation::WPARAM(0),
                        windows::Win32::Foundation::LPARAM(0),
                    )
                };
                self.thread.take().unwrap().join().unwrap();
            }
        }
        let (send, receive) = std::sync::mpsc::channel();
        let thread = std::thread::spawn(move || {
            let create = |name| unsafe {
                CreateWindowExW(
                    WINDOW_EX_STYLE::default(),
                    w!("STATIC"),
                    name,
                    WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                    20,
                    20,
                    300,
                    200,
                    None,
                    None,
                    None,
                    None,
                )
                .unwrap()
            };
            let target = create(w!("CUA review target"));
            let prior = create(w!("CUA review prior"));
            let sibling = create(w!("CUA review sibling"));
            let id = unsafe { windows::Win32::System::Threading::GetCurrentThreadId() };
            send.send((id, target.0 as usize, prior.0 as usize, sibling.0 as usize))
                .unwrap();
            unsafe {
                let mut message = MSG::default();
                while GetMessageW(&mut message, None, 0, 0).0 > 0 {
                    let _ = TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
                for window in [target, prior, sibling] {
                    let _ = DestroyWindow(window);
                }
            }
        });
        let (thread_id, target, prior, sibling) = receive
            .recv_timeout(std::time::Duration::from_secs(15))
            .unwrap();
        let _fixture = DesktopFixture {
            thread_id,
            thread: Some(thread),
        };
        let (target, prior, sibling) = (
            HWND(target as *mut _),
            HWND(prior as *mut _),
            HWND(sibling as *mut _),
        );
        let focus = |window| {
            let _ = unsafe { SetForegroundWindow(window) };
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
            while unsafe { GetForegroundWindow() } != window {
                assert!(
                    std::time::Instant::now() < deadline,
                    "fixture foreground must settle"
                );
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        };
        let pid = std::process::id();
        unsafe {
            let _ = ShowWindow(target, SW_MINIMIZE);
        }
        focus(prior);
        assert!(unsafe { IsIconic(target) }.as_bool());
        assert_eq!(unsafe { GetForegroundWindow() }, prior);
        let mut info = window(pid, target.0 as usize as u64);
        info.is_on_screen = false;
        info.minimized = true;
        assert_eq!(resolve_app_window(&[info]), Some(target.0 as usize as u64));
        restore_minimized_app_window(pid, target.0 as usize as u64).unwrap();
        assert!(!unsafe { IsIconic(target) }.as_bool());
        assert_eq!(unsafe { GetForegroundWindow() }, prior);
        let identity = capture_foreground_target(target.0 as usize as u64).unwrap();
        focus(sibling);
        assert_eq!(unsafe { GetForegroundWindow() }, sibling);
        let error = restore_input_foreground(prior.0 as usize as u64, identity).unwrap_err();
        assert!(error.to_string().contains("focus_restore_unconfirmed"));
        assert_eq!(unsafe { GetForegroundWindow() }, sibling);
    }

    // 【補足】以下のテストは post_action_foreground_allowed の判定表を検証する。relation() は
    // 「対象は生存・前面は実在・表示中」を既定とした判定材料を作るヘルパー。
    fn relation(
        exact_match: bool,
        same_pid: bool,
        ownership_reaches_target: bool,
    ) -> PostActionForegroundRelation {
        PostActionForegroundRelation {
            exact_match,
            target_identity_live: true,
            target_gone: false,
            actual_live: true,
            actual_visible: true,
            same_pid,
            ownership_reaches_target,
            actual_is_prior_owner: false,
        }
    }

    #[test]
    fn exact_or_owned_modal_foreground_is_allowed() {
        assert!(post_action_foreground_allowed(relation(true, true, false)));
        assert!(post_action_foreground_allowed(relation(false, true, true)));
    }

    #[test]
    fn nested_owned_popup_chain_reaches_exact_target() {
        let owners = [(30, 20), (20, 10)];
        assert!(owner_chain_reaches_target(10, 30, |hwnd| {
            owners
                .iter()
                .find_map(|(child, owner)| (*child == hwnd).then_some(*owner))
        }));
    }

    #[test]
    fn unrelated_same_pid_sibling_and_foreign_foreground_are_denied() {
        assert!(!post_action_foreground_allowed(relation(
            false, true, false
        )));
        assert!(!post_action_foreground_allowed(relation(
            false, false, true
        )));
        assert!(!owner_chain_reaches_target(10, 30, |hwnd| {
            (hwnd == 30).then_some(40)
        }));
    }

    #[test]
    fn dismissed_owned_modal_may_return_to_its_snapshotted_owner_only() {
        let mut dismissed = relation(false, true, false);
        dismissed.target_identity_live = false;
        dismissed.target_gone = true;
        dismissed.actual_is_prior_owner = true;
        assert!(post_action_foreground_allowed(dismissed));

        dismissed.actual_is_prior_owner = false;
        assert!(!post_action_foreground_allowed(dismissed));

        dismissed.actual_is_prior_owner = true;
        dismissed.same_pid = false;
        assert!(!post_action_foreground_allowed(dismissed));
    }

    #[test]
    fn stale_reused_invisible_or_cyclic_foreground_is_denied() {
        let mut stale = relation(false, true, true);
        stale.target_identity_live = false;
        assert!(!post_action_foreground_allowed(stale));
        stale.target_identity_live = true;
        stale.actual_live = false;
        assert!(!post_action_foreground_allowed(stale));
        stale.actual_live = true;
        stale.actual_visible = false;
        assert!(!post_action_foreground_allowed(stale));
        assert!(!owner_chain_reaches_target(10, 30, |_| Some(30)));
    }
}

/// Read a window caption without treating an empty title as absence.
///
/// 空のタイトルとウィンドウがない場合を区別してキャプションを読む。
pub(crate) fn window_title(hwnd: HWND) -> String {
    unsafe {
        let title_len = GetWindowTextLengthW(hwnd);
        if title_len == 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (title_len + 1) as usize];
        GetWindowTextW(hwnd, &mut buf);
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len])
    }
}

// 【補足】ウィンドウクラス名（"ApplicationFrameWindow" など、ウィンドウの種類を表す名前）を取得する。
fn window_class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 256];
    let n = unsafe { GetClassNameW(hwnd, &mut buf) };
    if n <= 0 {
        String::new()
    } else {
        String::from_utf16_lossy(&buf[..n as usize])
    }
}

/// Resolve a packaged-app (UWP) process id to the `ApplicationFrameWindow`
/// that actually hosts it.
///
/// ## Why this exists
///
/// `IApplicationActivationManager::ActivateApplication` (see `launch_uwp`)
/// returns the **real** packaged-app pid — e.g. `CalculatorApp.exe`,
/// `SystemSettings.exe`. But a modern UWP app's *top-level* window is not
/// owned by that process. `ApplicationFrameHost.exe` owns the top-level
/// `ApplicationFrameWindow` (title bar, caption, the HWND a user drags); the
/// app's own process only owns a `Windows.UI.Core.CoreWindow` reparented
/// *inside* that frame as a child. Consequences:
///
/// - `list_windows(Some(app_pid))` is **empty** — the app process owns no
///   top-level window, and the frame's `GetWindowThreadProcessId` reports the
///   AFH pid, not `app_pid`.
/// - One `ApplicationFrameHost.exe` pid hosts **many** unrelated UWP apps, so
///   the AFH pid alone is not an app identity — only the specific frame HWND
///   disambiguates.
///
/// So after a UWP launch, the handles a caller must actually drive are
/// `(frame_hwnd, afh_pid)` — NOT the `(app_pid, …)` pair `launch_app` would
/// otherwise report, which resolves to no window at all.
///
/// ## How the mapping is made
///
/// The stable identity link is process ownership of the hosted child: AFH
/// reparents the app's `CoreWindow` under the frame, and that child window's
/// `GetWindowThreadProcessId` reports the **app** pid (the child stays owned
/// by the app process even though it lives under the AFH frame). We therefore
/// walk every visible top-level `ApplicationFrameWindow`, scan its child
/// windows, and return the first frame that owns a child whose process id
/// equals `app_pid`. This keys off OS-level window parentage rather than a raw
/// HWND/pid the caller cached, so it stays correct across the HWND churn UWP
/// activations exhibit in the first moments after launch.
///
/// Returns `None` if no hosting frame is found yet (the frame can lag the
/// process by a few hundred ms — callers should retry) or if `app_pid` is 0
/// (brokered activations that report no pid; not resolvable by this path).
///
/// パッケージアプリ（UWP）のプロセス ID から、それを実際に
/// ホストしている `ApplicationFrameWindow` を求める。
///
/// ## この対応付けが必要な理由
///
/// `IApplicationActivationManager::ActivateApplication`（`launch_uwp` を参照）は
/// `CalculatorApp.exe` や `SystemSettings.exe` などパッケージアプリ**自体**の PID を返す。
/// しかし新しい UWP アプリのトップレベルウィンドウを所有するのはそのプロセスではない。
/// タイトルバーやキャプションがあり、ユーザーがドラッグする HWND である `ApplicationFrameWindow` は
/// `ApplicationFrameHost.exe` が所有する。アプリのプロセスが所有するのは、フレームの子として
/// 親を付け替えた `Windows.UI.Core.CoreWindow` だけである。このため次のことが起きる。
///
/// - `list_windows(Some(app_pid))` は**空**になる。アプリの
/// プロセスはトップレベルウィンドウを持たず、フレームに対する
/// `GetWindowThreadProcessId` は `app_pid` でなく AFH の PID を返す。
/// - 1つの `ApplicationFrameHost.exe` プロセスが無関係な複数
/// の UWP アプリをホストするため、AFH の PID だけではアプリを
/// 識別できない。区別できるのは各フレーム固有の HWND である。
///
/// UWP の起動後、呼び出し元が実際に操作すべき組は `(frame_hwnd, afh_pid)`。
/// そうしないと `launch_app` が報告する `(app_pid, …)` では、該当ウィンドウが見つからない。
///
/// ## ウィンドウとプロセスの対応付け
///
/// 対象を安定して識別できるのは、ホストされた子ウィンドウを所有するプロセス。
/// AFH がアプリの `CoreWindow` をフレームの下に付け替えても、所有者は変わらず、
/// 子の `GetWindowThreadProcessId` は**アプリの** PID を返す。そこで表示中の
/// トップレベル `ApplicationFrameWindow` ごとに子を調べ、所有プロセスの ID が `app_pid` と
/// 一致する子を持つ最初のフレームを返す。呼び出し元がキャッシュした HWND や PID に
/// 頼らず OS の親子関係を使うので、UWP 起動直後に HWND が変動しても正しく対応付けられる。
///
/// ホストするフレームがまだ見つからない場合は `None` を返す。フレームは
/// プロセスより数百ミリ秒遅れることがあるので再試行する。仲介経由の起動で PID を
/// 取得できず `app_pid` が 0 の場合も、この経路では解決できないため同様に扱う。
///
/// 【補足】呼び出し元: `tools/impl_.rs` の launch_app（UWP 起動後にフレームが現れるまで再試行）と
/// list_windows（pid 指定時に UWP ホストを補う処理）。
pub fn resolve_uwp_host_window(app_pid: u32) -> Option<WindowInfo> {
    if app_pid == 0 {
        return None;
    }

    struct FrameScan {
        /// pid we're hunting for among each frame's child windows.
        ///
        /// 各フレームの子ウィンドウから探す PID。
        target_app_pid: u32,
        /// Set to the hosting frame's HWND once a child match is found.
        ///
        /// 一致する子ウィンドウが見つかったら、ホストするフレームの HWND を格納する。
        matched_frame: Option<HWND>,
    }

    // Outer pass: every top-level ApplicationFrameWindow. For each, an inner
    // EnumChildWindows pass looks for a child owned by `target_app_pid`.
    // 外側では全トップレベルの ApplicationFrameWindow を走査する。各フレームの
    // 内側は EnumChildWindows で `target_app_pid` が所有する子を探す。
    unsafe extern "system" fn frame_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let scan = &mut *(lparam.0 as *mut FrameScan);

        if IsWindowVisible(hwnd).0 == 0 || IsIconic(hwnd).0 != 0 {
            return TRUE;
        }
        // Only ApplicationFrameHost frames host UWP CoreWindows; skip the rest
        // cheaply before paying for a child enumeration.
        // UWP の CoreWindow をホストするのは ApplicationFrameHost の
        // フレームだけ。子を列挙する手間をかける前に、ほかを除外する。
        if window_class_name(hwnd) != "ApplicationFrameWindow" {
            return TRUE;
        }

        // Inner pass: does this frame own a child window belonging to the
        // launched app process?
        // このフレームに、起動したアプリのプロセスが所有する子ウィンドウがあるかを調べる。
        struct ChildScan {
            target_app_pid: u32,
            found: bool,
        }
        unsafe extern "system" fn child_cb(child: HWND, lparam: LPARAM) -> BOOL {
            let cs = &mut *(lparam.0 as *mut ChildScan);
            let mut child_pid: u32 = 0;
            GetWindowThreadProcessId(child, Some(&mut child_pid));
            if child_pid == cs.target_app_pid {
                cs.found = true;
                return windows::Win32::Foundation::FALSE; // stop enumerating children
                                                          // 子ウィンドウの列挙を終了する。
            }
            TRUE
        }

        let mut child_scan = ChildScan {
            target_app_pid: scan.target_app_pid,
            found: false,
        };
        let _ = EnumChildWindows(
            hwnd,
            Some(child_cb),
            LPARAM(&mut child_scan as *mut ChildScan as isize),
        );

        if child_scan.found {
            scan.matched_frame = Some(hwnd);
            return windows::Win32::Foundation::FALSE; // stop enumerating frames
                                                      // フレームの列挙を終了する。
        }
        TRUE
    }

    let mut scan = FrameScan {
        target_app_pid: app_pid,
        matched_frame: None,
    };
    unsafe {
        let _ = EnumWindows(Some(frame_cb), LPARAM(&mut scan as *mut FrameScan as isize));
    }

    let frame = scan.matched_frame?;

    // Build the WindowInfo for the frame itself: its HWND is what the caller
    // drives, and its owning pid is the AFH pid (what get_window_state will
    // validate `window_id` against and what list_windows reports for it).
    // フレーム自体の WindowInfo を作る。呼び出し元が操作するのは
    // その HWND で、所有者は AFH の PID。get_window_state はこの PID
    // と `window_id` の対応を検証し、list_windows も同じ所有者を返す。
    let mut afh_pid: u32 = 0;
    unsafe { GetWindowThreadProcessId(frame, Some(&mut afh_pid)) };

    let title = unsafe {
        let len = GetWindowTextLengthW(frame);
        if len == 0 {
            String::new()
        } else {
            let mut buf = vec![0u16; (len + 1) as usize];
            GetWindowTextW(frame, &mut buf);
            let n = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            String::from_utf16_lossy(&buf[..n])
        }
    };

    let (x, y, w, h) = get_window_bounds(frame);

    Some(WindowInfo {
        hwnd: frame.0 as u64,
        pid: afh_pid,
        title,
        x,
        y,
        width: w,
        height: h,
        is_on_screen: true,
        minimized: false,
    })
}
