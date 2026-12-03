// Portions adapted from trycua/cua 0.35.4, Copyright (c) 2025 Cua AI. MIT license.
//! Background non-invasiveness safety net for X11.
//!
//! A `delivery_mode:"background"` action must leave the user's desktop as it
//! found it: the core keyboard focus (`XGetInputFocus`), the window manager's
//! active window (`_NET_ACTIVE_WINDOW`) and the top of the stacking order.
//! The focus-free routes (MPX virtual keyboard, AT-SPI actions) never touch
//! those themselves, but the *application* may: GTK/VCL activate their
//! toplevel when a menu opens, mutter focuses a freshly mapped transient
//! dialog, Nautilus presents its window after a navigation shortcut.
//!
//! [`FocusSnapshot::capture`] records the three signals before an action and
//! [`FocusSnapshot::restore_if_changed`] re-asserts them afterwards when they
//! moved *away from the user*: the previously active window is re-activated
//! through EWMH (so the WM's own bookkeeping and stacking follow) and the
//! previous core focus is re-set.
//!
//! A move that stays inside the target application is not an intrusion: when
//! the target app already owned the focus and it opens a dialog that mutter
//! focuses, the user (or the agent) asked for that dialog. Re-activating the
//! main window there would undo the app's own behaviour and send the next
//! pid-only keystrokes to the wrong window, so the guard leaves it and reports
//! `focus_outcome: same_app_dialog` instead. The outcome is reported, never
//! hidden: a toolkit keyboard grab held by an open menu cannot be undone
//! without closing the menu, so it is surfaced as `grab_held_by`.
//!
//! X11 のバックグラウンド操作で、利用者のデスクトップの状態を保つための保護処理。
//!
//! `delivery_mode:"background"` の操作では、コアキーボードのフォーカス（`XGetInputFocus`）、
//! ウィンドウマネージャーのアクティブウィンドウ（`_NET_ACTIVE_WINDOW`）、
//! ウィンドウの重なり順の先頭を、操作前の状態に保つ必要がある。フォーカスを
//! 使わない MPX 仮想キーボードや AT-SPI 操作自体はこれらを変更しないが、アプリは
//! 変更することがある。たとえば GTK や VCL はメニューを開くとトップレベルを
//! アクティブにし、mutter は新たに表示した一時ダイアログにフォーカスを移し、
//! Nautilus は移動ショートカットの後で自分のウィンドウを前面に出す。
//!
//! [`FocusSnapshot::capture`] は操作前に三つの状態を記録する。利用者が作業していた場所から
//! フォーカスなどが移った場合、操作後に [`FocusSnapshot::restore_if_changed`] が
//! それらを元に戻す。EWMH 経由で元のアクティブウィンドウを再度アクティブにして
//! ウィンドウマネージャーの状態と重なり順も復元し、コアフォーカスを設定し直す。
//!
//! 対象アプリ内の移動は、利用者の作業への割り込みではない。元々フォーカスを持つアプリが
//! ダイアログを開き、mutter がそこにフォーカスを移したなら、利用者またはエージェントが
//! 求めたのはそのダイアログである。そこでメインウィンドウを再度アクティブにすると、
//! アプリ本来の動作を取り消し、次の PID 指定だけのキー入力が別のウィンドウに
//! 届いてしまう。ガードは元に戻さず `focus_outcome: same_app_dialog` として報告する。
//! 結果は隠さず通知する。開いたメニューによるツールキットのキーボードグラブは
//! メニューを閉じないと解放できないため、`grab_held_by` として示す。
//!
//! 【補足】このファイルの役割（全体像）:
//! - 主な入口は 3 つ。
//!   1. `BackgroundFocusGuard`（`tools/impl_.rs` のツール実行ラッパーから `begin()`→ツール実行→`finish()`）:
//!      応答を遅らせないよう、復元処理を別スレッドで行う非同期版。
//!   2. `guarded()`: 入力処理 `body` を挟んで同期的にスナップショット→実行→復元し、レポートを返す。
//!   3. `guarded_settled()`: 既にデスクトップが落ち着いた後の MPX ポインター経路用の、監視を省いた高速版。
//! - 中核は `FocusSnapshot`（操作前の状態の記録）と `restore_if_changed_cancelable()`（監視→判定→復元）。
//! - 結果は `FocusGuardReport` としてツール結果の JSON（`focus_outcome` など）や要約文に載り、
//!   エージェントが「フォーカスが動いたか・戻せたか・メニューがグラブ中か」を知る手がかりになる。
//! - 用語: コアフォーカス = X サーバーがキー入力を届けるウィンドウ、アクティブウィンドウ =
//!   ウィンドウマネージャー（WM）が「今使われている」とみなすウィンドウ。両者は別管理なので両方を見る。

use anyhow::{anyhow, Result};
use std::collections::HashSet;
use std::time::{Duration, Instant};
use x11rb::connection::Connection as _;
use x11rb::protocol::xproto::{
    AtomEnum, ClientMessageEvent, ConnectionExt as _, CreateWindowAux, EventMask, InputFocus,
    MapState, PropMode, Window, WindowClass,
};
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;
use x11rb::COPY_DEPTH_FROM_PARENT;

/// How long the guard watches for a late focus change after delivery (a
/// transient dialog is mapped and focused by the WM a beat after the action).
///
/// イベントの配送後にガードが遅れて起きるフォーカス移動を監視する時間。操作から少し
/// 遅れて一時ダイアログがマップされ、ウィンドウマネージャーがフォーカスを移す場合がある。
const SETTLE_WATCH: Duration = Duration::from_millis(220);
/// Longer watch once a new top-level appeared during the short one while the
/// focus belonged to *another* application: a dialog (LibreOffice's take
/// ~1 s to build) is focused by the WM only when mapped, and that steal must
/// be undone. When the target app already owns the focus the new window is
/// its own and there is nothing to wait for.
///
/// 短い監視中に新しいトップレベルウィンドウが現れ、別のアプリがフォーカスを
/// 持つ場合は、監視時間を延ばす。ダイアログ（LibreOffice では作成に
/// 約1秒かかる）は実際にマップされて初めてウィンドウマネージャーからフォーカスを
/// 受け取るので、そのときの移動を戻す必要がある。対象アプリがすでにフォーカスを
/// 持っていれば新しいウィンドウもそのアプリのものなので、待機は不要。
const SETTLE_WATCH_NEW_WINDOW: Duration = Duration::from_millis(900);
const SETTLE_POLL: Duration = Duration::from_millis(30);
/// Bound on the restore loop: re-activation, verification, one re-send.
///
/// 復元ループの上限。再アクティブ化、確認、再送1回まで。
// Together with the extended settle watch this bounds the guard at
// ~1.5 s worst case (menubar clicks were spending 4-9 s here while a popup's
// keyboard grab kept every re-activation from sticking).
// 延長した監視時間を含め、ガードの所要時間は最悪でも約1.5秒になる。
// 以前は、ポップアップがキーボードをグラブしていて再アクティブ化が
// 定着せず、メニューバーのクリックでここに4～9秒かかっていた。
const RESTORE_BUDGET: Duration = Duration::from_millis(600);
const RESTORE_POLL: Duration = Duration::from_millis(50);
/// Consecutive stable polls before the restore is called done.
///
/// 復元完了とみなすまでに、状態が安定していることを連続して確認する回数。
const STABLE_POLLS: u32 = 3;
/// Bound on the ancestor / transient walk when attributing a window to a pid.
///
/// ウィンドウの所有 PID を判定するために、
/// 祖先や一時ウィンドウとその親の関係をたどる回数の上限。
const OWNER_WALK_LIMIT: usize = 16;

// 【補足】X11 では文字列のプロパティ名を「アトム（atom）」という整数 ID に変換して使う。
// 毎回問い合わせると遅いので、`X::open()` で一度だけ取得してここに保持する。
struct Atoms {
    net_active_window: u32,
    net_client_list_stacking: u32,
    net_wm_pid: u32,
    net_wm_name: u32,
    utf8_string: u32,
}

// 【補足】X サーバー接続と、このガードで使う X11 問い合わせ（フォーカス、アクティブウィンドウ、
// 重なり順、PID など）をまとめた薄いラッパー。各メソッドは失敗時に空値を返し、ガード全体を
// 失敗させない（ガードは「ベストエフォートの保護」であり、本来の操作を妨げないため）。
struct X {
    conn: RustConnection,
    root: Window,
    atoms: Atoms,
}

impl X {
    fn open() -> Result<Self> {
        let (conn, screen) = RustConnection::connect(None)
            .map_err(|e| anyhow!("focus guard: cannot open DISPLAY: {e}"))?;
        let root = conn.setup().roots[screen].root;
        let intern =
            |name: &[u8]| -> Result<u32> { Ok(conn.intern_atom(false, name)?.reply()?.atom) };
        let atoms = Atoms {
            net_active_window: intern(b"_NET_ACTIVE_WINDOW")?,
            net_client_list_stacking: intern(b"_NET_CLIENT_LIST_STACKING")?,
            net_wm_pid: intern(b"_NET_WM_PID")?,
            net_wm_name: intern(b"_NET_WM_NAME")?,
            utf8_string: intern(b"UTF8_STRING")?,
        };
        Ok(Self { conn, root, atoms })
    }

    fn window_property(&self, window: Window, atom: u32, len: u32) -> Vec<u32> {
        self.conn
            .get_property(false, window, atom, AtomEnum::ANY, 0, len)
            .ok()
            .and_then(|c| c.reply().ok())
            .and_then(|r| r.value32().map(|v| v.collect()))
            .unwrap_or_default()
    }

    fn active_window(&self) -> Option<Window> {
        self.window_property(self.root, self.atoms.net_active_window, 1)
            .first()
            .copied()
            .filter(|w| *w != 0)
    }

    fn client_list(&self) -> Vec<Window> {
        self.window_property(self.root, self.atoms.net_client_list_stacking, u32::MAX)
    }

    fn stacking_top(&self) -> Option<Window> {
        self.client_list().last().copied().filter(|w| *w != 0)
    }

    fn core_focus(&self) -> (Window, InputFocus) {
        match self
            .conn
            .get_input_focus()
            .ok()
            .and_then(|c| c.reply().ok())
        {
            Some(reply) => (reply.focus, reply.revert_to),
            None => (0, InputFocus::NONE),
        }
    }

    fn window_pid(&self, window: Window) -> Option<u32> {
        self.window_property(window, self.atoms.net_wm_pid, 1)
            .first()
            .copied()
            .filter(|p| *p != 0)
    }

    fn transient_for(&self, window: Window) -> Option<Window> {
        self.window_property(window, AtomEnum::WM_TRANSIENT_FOR.into(), 1)
            .first()
            .copied()
            .filter(|w| *w != 0 && *w != self.root)
    }

    /// The window still exists and is mapped (a destroyed dialog fails both).
    ///
    /// ウィンドウがまだ存在し、マップされた状態にあること。
    /// 破棄済みのダイアログはどちらの条件も満たさない。
    fn window_viewable(&self, window: Window) -> bool {
        self.conn
            .get_window_attributes(window)
            .ok()
            .and_then(|c| c.reply().ok())
            .is_some_and(|a| a.map_state == MapState::VIEWABLE)
    }

    fn parent(&self, window: Window) -> Option<Window> {
        let tree = self.conn.query_tree(window).ok()?.reply().ok()?;
        (tree.parent != 0 && tree.parent != self.root).then_some(tree.parent)
    }

    /// The pid that owns `window`: its own `_NET_WM_PID`, else the one of
    /// the window it is transient for, else its ancestors' (the core focus
    /// often sits on a child of the client toplevel).
    ///
    /// `window` を所有する PID。自身の `_NET_WM_PID`、一時ウィンドウの親の PID、
    /// 祖先の PID の順に探す。コアフォーカスはクライアントのトップレベルの子にあることが多い。
    fn owner_pid(&self, window: Window) -> Option<u32> {
        let mut current = window;
        for _ in 0..OWNER_WALK_LIMIT {
            if current == 0 || current == self.root {
                return None;
            }
            if let Some(pid) = self.window_pid(current) {
                return Some(pid);
            }
            match self.transient_for(current).or_else(|| self.parent(current)) {
                Some(next) if next != current => current = next,
                _ => return None,
            }
        }
        None
    }

    fn window_title(&self, window: Window) -> String {
        let read = |atom: u32, ty: u32| -> Option<String> {
            let reply = self
                .conn
                .get_property(false, window, atom, ty, 0, 256)
                .ok()?
                .reply()
                .ok()?;
            (!reply.value.is_empty()).then(|| String::from_utf8_lossy(&reply.value).into_owned())
        };
        read(self.atoms.net_wm_name, self.atoms.utf8_string)
            .or_else(|| read(AtomEnum::WM_NAME.into(), AtomEnum::STRING.into()))
            .unwrap_or_default()
    }

    /// Mapped override-redirect children of the root: menus, combo popups,
    /// tooltips. Requests are pipelined so a busy desktop costs one round trip.
    ///
    /// マップ済みで override-redirect が設定されたルートの子ウィンドウ。
    /// メニュー、コンボボックスのポップアップ、ツールチップなどが該当する。
    /// 要求をまとめて先に送り、ウィンドウが多いデスクトップでも1往復で済ませる。
    fn mapped_popups(&self) -> HashSet<Window> {
        let tree = match self.conn.query_tree(self.root).map(|c| c.reply()) {
            Ok(Ok(tree)) => tree,
            _ => return HashSet::new(),
        };
        let cookies: Vec<_> = tree
            .children
            .iter()
            .filter_map(|w| self.conn.get_window_attributes(*w).ok().map(|c| (*w, c)))
            .collect();
        cookies
            .into_iter()
            .filter_map(|(w, c)| c.reply().ok().map(|a| (w, a)))
            .filter(|(_, a)| a.override_redirect && a.map_state == MapState::VIEWABLE)
            .map(|(w, _)| w)
            .collect()
    }

    /// Current server time (PropertyNotify round trip), bounded at 300 ms;
    /// `CurrentTime` (0) would lose to focus-stealing prevention.
    ///
    /// 現在のサーバー時刻を取得する（PropertyNotify による往復通信、上限 300 ミリ秒）。
    /// `CurrentTime`（0）を使うと、WM のフォーカス奪取防止機能に負けてしまう。
    ///
    /// 【補足】手順: 1×1 の見えない探査用ウィンドウを作り、そのプロパティを書き換えると
    /// サーバーが時刻付きの PropertyNotify イベントを返すので、その時刻を読み取って破棄する。
    /// 取得できなければ 0 を返す（再アクティブ化が無視される可能性はあるが、処理は継続する）。
    fn server_time(&self) -> u32 {
        let Ok(probe) = self.conn.generate_id() else {
            return 0;
        };
        let aux = CreateWindowAux::new().event_mask(EventMask::PROPERTY_CHANGE);
        if self
            .conn
            .create_window(
                COPY_DEPTH_FROM_PARENT,
                probe,
                self.root,
                -1,
                -1,
                1,
                1,
                0,
                WindowClass::INPUT_OUTPUT,
                0,
                &aux,
            )
            .is_err()
        {
            return 0;
        }
        let _ = self.conn.change_property(
            PropMode::REPLACE,
            probe,
            self.atoms.net_wm_pid,
            AtomEnum::STRING,
            8,
            1,
            &[0u8],
        );
        let _ = self.conn.flush();
        let deadline = Instant::now() + Duration::from_millis(300);
        let mut time = 0;
        while Instant::now() < deadline {
            match self.conn.poll_for_event() {
                Ok(Some(Event::PropertyNotify(e))) if e.window == probe => {
                    time = e.time;
                    break;
                }
                Ok(Some(_)) => continue,
                Ok(None) => std::thread::sleep(Duration::from_millis(5)),
                Err(_) => break,
            }
        }
        let _ = self.conn.destroy_window(probe);
        let _ = self.conn.flush();
        time
    }

    // 【補足】EWMH の `_NET_ACTIVE_WINDOW` 要求をルートへ送り、WM に `target` をアクティブ化させる。
    // データの先頭 2 は「ページャー等の利用者操作に相当する要求」を意味する送信元種別で、
    // 通常のアプリ要求（1）より WM に受け入れられやすい。2 番目はタイムスタンプ、3 番目は現在のアクティブウィンドウ。
    fn activate(&self, target: Window, current: Window) {
        let event = ClientMessageEvent::new(
            32,
            target,
            self.atoms.net_active_window,
            [2, self.server_time(), current, 0, 0],
        );
        let _ = self.conn.send_event(
            false,
            self.root,
            EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY,
            event,
        );
        let _ = self.conn.flush();
    }

    fn set_focus(&self, window: Window, revert_to: InputFocus) {
        // BadWindow / BadMatch (destroyed or unmapped meanwhile) are expected
        // and swallowed: the verification loop decides what to do next.
        // 途中でウィンドウが破棄されたりアンマップされたりすると BadWindow や BadMatch が
        // 起きるのは想定内なので、ここでは無視する。次の処理は検証ループで決める。
        if let Ok(cookie) = self
            .conn
            .set_input_focus(revert_to, window, x11rb::CURRENT_TIME)
        {
            let _ = cookie.check();
        }
        let _ = self.conn.flush();
    }
}

/// Where a focus move went, relative to the action's target application.
///
/// 操作対象のアプリを基準としたフォーカスの移動先。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FocusMove {
    /// The target app owned the focus before and still does: it opened one
    /// of its own windows (a dialog). Not an intrusion; leave it.
    ///
    /// 操作前も操作後も対象アプリがフォーカスを持つ場合は、自分のウィンドウ
    /// （ダイアログ）を開いたものとする。割り込みではないのでそのままにする。
    SameAppDialog,
    /// The focus left the user's application (or arrived in the target from
    /// another app): restore it.
    ///
    /// 利用者のアプリからフォーカスが離れたか、
    /// 別アプリから対象アプリへ移った場合は、元に戻す。
    OtherApp,
}

/// The same-app rule: a move is the app's own dialog only when the target
/// pid owned the focus before the action *and* owns it now. A move from a
/// decoy (another pid) into the target's dialog is a steal, as is a move
/// from the target to anything else.
///
/// 同一アプリの判定。操作前と現在の両方で対象 PID がフォーカスを持っている場合
/// に限り、そのアプリ自身のダイアログへの移動とみなす。おとりの別 PID から対象の
/// ダイアログへ移った場合も、対象から別のものへ移った場合も、フォーカスを奪われた状態である。
///
/// 【補足】例: 対象 PID=7 のとき
/// - 操作前 7、操作後 7 → `SameAppDialog`（自分のダイアログ。戻さない）
/// - 操作前 3、操作後 7 → `OtherApp`（別アプリから奪った。戻す）
/// - 操作前 7、操作後 3 → `OtherApp`
pub fn classify_focus_move(
    target_pid: Option<u32>,
    previous_owner: Option<u32>,
    new_owner: Option<u32>,
) -> FocusMove {
    match (target_pid, previous_owner, new_owner) {
        (Some(target), Some(previous), Some(new)) if previous == target && new == target => {
            FocusMove::SameAppDialog
        }
        _ => FocusMove::OtherApp,
    }
}

/// What a background action must not change.
///
/// バックグラウンド操作で変更してはならない状態。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FocusSnapshot {
    core_focus: Window,
    revert_to: InputFocus,
    active: Option<Window>,
    stacking_top: Option<Window>,
    popups: HashSet<Window>,
    clients: HashSet<Window>,
    /// Pid that owned the active window (else the core focus) before the
    /// action: the application the user was working in.
    ///
    /// 操作前にアクティブウィンドウを所有していた PID。それがなければ
    /// コアフォーカスを所有していた PID。利用者が作業中だったアプリを表す。
    previous_owner: Option<u32>,
}

/// A window of the target application that appeared or took the focus.
///
/// 新たに表示された、またはフォーカスを受け取った対象アプリのウィンドウ。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SameAppWindow {
    pub window: u64,
    pub title: String,
    /// It received the desktop focus (else it was merely mapped).
    ///
    /// デスクトップのフォーカスを受け取ったかどうか。偽ならマップされただけである。
    pub focused: bool,
}

/// Outcome of the post-action check and restore.
///
/// 操作後の確認と復元の結果。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FocusGuardReport {
    /// The core focus, active window or stacking top moved after the action.
    ///
    /// 操作後にコアフォーカス、アクティブウィンドウ、重なり順の先頭のいずれかが変わった。
    pub changed: bool,
    /// They were moved back (verified stable) before the tool returned.
    ///
    /// ツールから戻る前にそれらを元に戻し、状態が安定していることを確認した。
    pub restored: bool,
    /// Human-readable list of what moved (`focus 0x..->0x..`, ...).
    ///
    /// 何が変わったかを人が読める形で列挙する（`focus 0x..->0x..` など）。
    pub changes: Vec<String>,
    /// A new override-redirect popup (menu, combo list) appeared, so its
    /// toolkit now holds a keyboard grab that cannot be released without
    /// closing it; the pid that owns it (falls back to the action's target).
    ///
    /// メニューやコンボリストなどの override-redirect ポップアップが新たに表示される
    /// と、ツールキットはそれを閉じないかぎり解放できないキーボードグラブを
    /// 保持する。この値はその所有 PID で、特定できないときは操作の対象を使う。
    pub grab_held_by: Option<u32>,
    /// The target application opened (and possibly focused) one of its own
    /// windows; the guard left it alone.
    ///
    /// 対象アプリが自分のウィンドウを新たに開いた。
    /// フォーカスを移した場合も含む。ガードはそのままにした。
    pub same_app_window: Option<SameAppWindow>,
    /// The window that held the focus before the action no longer exists
    /// (the action closed a dialog); there is nothing to restore to, the
    /// focus went to `same_app_window` / wherever the WM put it.
    ///
    /// 操作前にフォーカスを持っていたウィンドウはもう存在しない。
    /// 操作によりダイアログが閉じられ、復元先がなくなった場合で、フォーカスは
    /// `same_app_window` か、ウィンドウマネージャーが選んだ場所に移った。
    pub closed_window: Option<u64>,
    /// Milliseconds spent watching and restoring after delivery.
    ///
    /// 配送後の監視と復元に費やしたミリ秒数。
    pub elapsed_ms: u64,
}

impl FocusGuardReport {
    /// `window_closed` / `same_app_dialog` / `restored` / `not_restored`
    /// once something moved.
    ///
    /// 状態が変わった後の結果は `window_closed`、
    /// `same_app_dialog`、`restored`、`not_restored` のいずれか。
    pub fn outcome(&self) -> Option<&'static str> {
        if !self.changed {
            return None;
        }
        Some(if self.closed_window.is_some() {
            "window_closed"
        } else if self.same_app_window.as_ref().is_some_and(|w| w.focused) {
            "same_app_dialog"
        } else if self.restored {
            "restored"
        } else if self.grab_held_by.is_some() {
            "grab_held"
        } else {
            "not_restored"
        })
    }

    pub fn to_json(&self) -> serde_json::Value {
        let mut v = serde_json::json!({
            "focus_changed": self.changed,
            "focus_restored": self.restored,
        });
        if let Some(outcome) = self.outcome() {
            v["focus_outcome"] = serde_json::json!(outcome);
        }
        if !self.changes.is_empty() {
            v["focus_changes"] = serde_json::json!(self.changes);
        }
        if let Some(pid) = self.grab_held_by {
            v["grab_held_by"] = serde_json::json!(pid);
        }
        if let Some(closed) = self.closed_window {
            v["focus_window_closed"] = serde_json::json!(closed);
        }
        if let Some(window) = &self.same_app_window {
            v["app_window_opened"] = serde_json::json!({
                "window_id": window.window,
                "title": window.title,
                "focused": window.focused,
            });
        }
        v
    }

    /// A `window_change` evidence item when the target application mapped or
    /// focused one of its own windows, or closed the one holding the focus:
    /// the public action contract keeps `evidence[]`, while the flat guard
    /// fields are reduced away.
    ///
    /// 対象アプリが自分のウィンドウをマップしたり、そのウィンドウにフォーカスを移したり、
    /// フォーカスを持つウィンドウを閉じたりした場合の `window_change` の証跡項目。
    /// 公開の操作仕様では `evidence[]` を保持し、ガード用のフラットなフィールドは取り除く。
    pub fn evidence_item(&self) -> Option<serde_json::Value> {
        if let Some(closed) = self.closed_window {
            return Some(serde_json::json!({
                "kind": "window_change",
                "detail": format!(
                    "window {closed}, which held the focus, was closed by the action{}",
                    self.same_app_window
                        .as_ref()
                        .map(|w| format!("; the focus moved to {} \"{}\"", w.window, w.title))
                        .unwrap_or_default()
                ),
            }));
        }
        let window = self.same_app_window.as_ref()?;
        Some(serde_json::json!({
            "kind": "window_change",
            "detail": format!(
                "the application {} its own window {} \"{}\"",
                if window.focused { "opened and focused" } else { "opened" },
                window.window,
                window.title
            ),
        }))
    }

    /// One sentence for the tool's text content; empty when nothing moved.
    ///
    /// ツールのテキスト出力用の1文。変化がなければ空にする。
    pub fn summary(&self) -> String {
        let mut s = String::new();
        match (&self.same_app_window, self.changed) {
            _ if self.closed_window.is_some() => s.push_str(&format!(
                " The window that held the focus ({}) was closed by this action \
                 (focus_outcome=window_closed); the focus moved to {}.",
                self.closed_window.unwrap_or(0),
                self.same_app_window
                    .as_ref()
                    .map(|w| format!("{} \"{}\"", w.window, w.title))
                    .unwrap_or_else(|| "another window".to_owned())
            )),
            (Some(window), _) if window.focused => s.push_str(&format!(
                " The application opened its own window {} \"{}\" and it now holds the \
                 focus (focus_outcome=same_app_dialog, left in place); pid-only \
                 type_text/press_key go to that window.",
                window.window, window.title
            )),
            (Some(window), false) => s.push_str(&format!(
                " The application opened its own window {} \"{}\".",
                window.window, window.title
            )),
            (_, true) if self.grab_held_by.is_some() && !self.restored => s.push_str(&format!(
                " The application moved the desktop focus ({}) and its open popup holds \
                 the keyboard grab, so it was left in place (focus_outcome=grab_held).",
                self.changes.join(", ")
            )),
            (_, true) => s.push_str(&format!(
                " The application moved the desktop focus ({}); {}.",
                self.changes.join(", "),
                if self.restored {
                    "it was restored to the previous window (focus_outcome=restored)"
                } else {
                    "restoring it did not hold (focus_outcome=not_restored)"
                }
            )),
            _ => {}
        }
        if let Some(pid) = self.grab_held_by {
            s.push_str(&format!(
                " A popup menu is open, so pid {pid} holds a keyboard grab until it closes."
            ));
        }
        s
    }
}

/// Keep late application focus changes off the user's desktop without delaying input replies.
///
/// 入力への応答を遅らせず、後からアプリがフォーカスを
/// 移したことで利用者のデスクトップが変わるのを防ぐ。
pub struct BackgroundFocusGuard {
    snapshot: FocusSnapshot,
    input: super::user_input::Observer,
    target: u32,
    epoch: u64,
    session: String,
}
impl BackgroundFocusGuard {
    // 【補足】ツール実行前に呼ばれる（`tools/impl_.rs`、background モードで pid 指定のある入力ツールのみ）。
    // 利用者の入力監視（Observer）を開始し、フォーカス状態を記録する。対象アプリが既にフォーカスを
    // 持っているなら守るべき「他アプリの作業」はないので、ガード不要として `None` を返す。
    // `epoch` は開始時点の FOREGROUND_EPOCH。後で foreground 操作が意図的に行われたら値が変わり、
    // 復元を取り消す判定に使う（Atomic の Acquire 読み込みは Java の volatile 読み込みに相当）。
    pub fn begin(target: u32, session: String) -> Result<Option<Self>> {
        let input = super::user_input::Observer::start()?;
        let snapshot =
            FocusSnapshot::capture().ok_or_else(|| anyhow!("cannot observe X11 focus"))?;
        if snapshot.previous_owner == Some(target) {
            return Ok(None);
        }
        Ok(Some(Self {
            snapshot,
            input,
            target,
            session,
            epoch: super::FOREGROUND_EPOCH.load(std::sync::atomic::Ordering::Acquire),
        }))
    }
    // 【補足】ツール実行後に呼ばれる。入力を送っていなければ何もしない。送った場合は
    // 別スレッドで遅れて起きるフォーカス移動を監視・復元する（ツールの応答はすぐ返す）。
    // 次のいずれかで復元を中止する（`cancelled`）:
    // - 利用者自身がキーボード／マウスを操作した（利用者の意図を上書きしないため）
    // - セッションが終了した
    // - その後 foreground 操作が行われ FOREGROUND_EPOCH が進んだ（意図的な前面化を戻さないため）
    // `move` クロージャで self の所有権をスレッドへ移している（Rust の所有権規則による）。
    pub fn finish(self, sent: bool) {
        if !sent {
            return;
        }
        let _ = std::thread::Builder::new()
            .name("cua-background-focus".into())
            .spawn(move || {
                let cancelled = || {
                    self.input.interrupted()
                        || cua_driver_core::session::is_session_ended(&self.session)
                        || self.epoch
                            != super::FOREGROUND_EPOCH.load(std::sync::atomic::Ordering::Acquire)
                };
                let report =
                    self.snapshot
                        .restore_if_changed_cancelable(Some(self.target), true, cancelled);
                if report.changed {
                    tracing::debug!(?report, "background focus correction");
                }
            });
    }
}

impl FocusSnapshot {
    /// Record the current state. `None` when there is no usable X display
    /// (the guard then degrades to a no-op rather than failing the action).
    ///
    /// 現在の状態を記録する。利用可能な X ディスプレイが
    /// なければ `None` を返し、操作自体を失敗にせずガードは何もしない。
    pub fn capture() -> Option<Self> {
        let x = X::open().ok()?;
        let (core_focus, revert_to) = x.core_focus();
        let active = x.active_window();
        let previous_owner = active
            .or_else(|| (core_focus > 1).then_some(core_focus))
            .and_then(|w| x.owner_pid(w));
        Some(Self {
            core_focus,
            revert_to,
            active,
            stacking_top: x.stacking_top(),
            popups: x.mapped_popups(),
            clients: x.client_list().into_iter().collect(),
            previous_owner,
        })
    }

    // 【補足】記録時と現在を比較し、コアフォーカス・アクティブウィンドウ・重なり順の先頭のうち
    // 変わったものを人が読める文字列で返す。空なら「変化なし」。監視ループと復元ループの両方で使う。
    fn diff(&self, x: &X) -> Vec<String> {
        let mut changes = Vec::new();
        let (focus, _) = x.core_focus();
        // PointerRoot (1) / None (0) are transient states while the WM moves
        // focus; the settle loop sees the final value.
        // PointerRoot（1）と None（0）は、ウィンドウマネージャーがフォーカスを
        // 移している間の過渡的な状態。安定を待つループで最終値を確認する。
        if focus > 1 && focus != self.core_focus {
            changes.push(format!("focus 0x{:x}->0x{:x}", self.core_focus, focus));
        }
        let active = x.active_window();
        if active != self.active && active.is_some() {
            changes.push(format!(
                "active 0x{:x}->0x{:x}",
                self.active.unwrap_or(0),
                active.unwrap_or(0)
            ));
        }
        let top = x.stacking_top();
        if top != self.stacking_top && top.is_some() {
            changes.push(format!(
                "stacking_top 0x{:x}->0x{:x}",
                self.stacking_top.unwrap_or(0),
                top.unwrap_or(0)
            ));
        }
        changes
    }

    /// Managed toplevels that were not in the client list at capture time,
    /// topmost last.
    ///
    /// 記録時点でクライアント一覧になかった管理対象の
    /// トップレベルウィンドウ。最前面のものを最後に並べる。
    fn new_clients(&self, x: &X) -> Vec<Window> {
        x.client_list()
            .into_iter()
            .filter(|w| *w != 0 && !self.clients.contains(w))
            .collect()
    }

    /// The window the desktop focus sits on now (the WM's active window when
    /// it still exists — `_NET_ACTIVE_WINDOW` lags a destroyed dialog by a
    /// beat — else the core focus).
    ///
    /// デスクトップのフォーカスが現在置かれているウィンドウ。ウィンドウマネージャーの
    /// アクティブウィンドウがまだ存在すればそれを使い、それ以外はコアフォーカスを
    /// 使う。`_NET_ACTIVE_WINDOW` への反映はダイアログの破棄より少し遅れる。
    fn current_focus_window(&self, x: &X) -> Option<Window> {
        x.active_window()
            .filter(|w| x.window_viewable(*w))
            .or_else(|| {
                let (focus, _) = x.core_focus();
                (focus > 1).then_some(focus)
            })
    }

    /// The window that held the focus at capture time (active, else core).
    ///
    /// 記録時点でフォーカスを持っていたウィンドウ。
    /// アクティブウィンドウがなければコアフォーカスを使う。
    fn previous_focus_window(&self) -> Option<Window> {
        self.active
            .or_else(|| (self.core_focus > 1).then_some(self.core_focus))
    }

    /// Watch briefly for a change, restore if one happened, and report.
    /// `target_pid` names the action's application for the grab attribution
    /// and the same-app rule.
    ///
    /// 少しの間変化を監視し、変化があれば復元して結果を報告する。`target_pid` は
    /// 操作の対象アプリを示し、グラブの所有者判定と同一アプリの判定に使う。
    pub fn restore_if_changed(&self, target_pid: Option<u32>) -> FocusGuardReport {
        self.restore_if_changed_opts(target_pid, true)
    }

    /// [`Self::restore_if_changed`] with the settle watch optional: a body that
    /// already observed the desktop for longer than the watch (the MPX pointer
    /// route samples the screen ~250 ms after the release and has its own
    /// fast-path restore) checks once and returns unless a new top-level is
    /// still being mapped.
    ///
    /// [`Self::restore_if_changed`] のうち、状態が安定するまでの監視を省略できる版。
    /// 監視時間より長くすでにデスクトップを観察した処理では1回だけ確認し、
    /// 新たなトップレベルウィンドウのマップ途中でなければすぐ戻る。たとえば MPX ポインターの
    /// 経路はボタンを離して約250ミリ秒後に画面を確認し、独自の高速な復元処理も持つ。
    pub fn restore_if_changed_opts(
        &self,
        target_pid: Option<u32>,
        settle_watch: bool,
    ) -> FocusGuardReport {
        self.restore_if_changed_cancelable(target_pid, settle_watch, || false)
    }

    // 【補足】ガードの本体。処理の流れ:
    // 1. 監視（settle watch）: 最大 220ms（条件により 900ms へ延長）変化を待つ。
    // 2. 新しいポップアップ（メニュー等）があればグラブ所有者として記録。
    // 3. 対象アプリの新規ウィンドウを記録。フォーカスを持っていたウィンドウが閉じられていれば終了。
    // 4. 同一アプリ内の移動（自分のダイアログ）なら戻さずに終了。
    // 5. ポップアップがグラブ中、または第三のアプリにフォーカスが移った場合は戻さずに終了。
    // 6. 復元: 再アクティブ化し、最大 600ms の間 50ms ごとに確認。3 回連続で変化なしなら成功。
    //    ずれていれば最大 2 回まで再送する。
    // `cancelled` は途中で中止すべきかを返すクロージャ（BackgroundFocusGuard から渡される）。
    fn restore_if_changed_cancelable(
        &self,
        target_pid: Option<u32>,
        settle_watch: bool,
        cancelled: impl Fn() -> bool,
    ) -> FocusGuardReport {
        let started = Instant::now();
        if cancelled() {
            return FocusGuardReport::default();
        }
        let Ok(x) = X::open() else {
            return FocusGuardReport::default();
        };
        let mut report = FocusGuardReport::default();
        // The target app owns the focus: whatever it maps next is its own.
        // 対象アプリがフォーカスを持つので、続いてマップするものはそのアプリ自身のもの。
        let target_owns_focus = target_pid.is_some() && self.previous_owner == target_pid;

        // Settle watch: stop at the first observed change. A new top-level
        // (dialog being mapped) extends the watch when the focus belongs to
        // another application, since the WM focuses it only once mapped and
        // that steal must be undone; when the target app already owns the
        // focus the new window is its own and the watch ends at once.
        // 状態が安定するまでの監視は最初の変化で止める。別アプリがフォーカスを
        // 持つときに新たなトップレベル（マップ中のダイアログ）が現れたら、
        // 監視を延ばす。ウィンドウマネージャーがフォーカスを移すのはマップ後で、
        // その移動を戻す必要があるためである。すでに対象アプリがフォーカスを
        // 持っていれば新しいウィンドウはそのアプリ自身のものであり、直ちに監視を終える。
        let mut watch_until = if settle_watch {
            started + SETTLE_WATCH
        } else {
            started
        };
        let mut extended = false;
        let mut changes = self.diff(&x);
        let mut new_clients = self.new_clients(&x);
        let mut own_window = self.own_new_window(&x, target_pid, &new_clients);
        if !settle_watch && !new_clients.is_empty() && own_window.is_none() {
            extended = true;
            watch_until = started + SETTLE_WATCH_NEW_WINDOW;
        }
        while changes.is_empty() && own_window.is_none() && Instant::now() < watch_until {
            if cancelled() {
                return report;
            }
            std::thread::sleep(SETTLE_POLL);
            changes = self.diff(&x);
            new_clients = self.new_clients(&x);
            own_window = self.own_new_window(&x, target_pid, &new_clients);
            if !extended && !new_clients.is_empty() && own_window.is_none() {
                extended = true;
                watch_until = started + SETTLE_WATCH_NEW_WINDOW;
            }
        }

        // Popups opened by the action: an open GTK/VCL menu grabs the keyboard.
        // 操作によって開いたポップアップ。GTK や VCL の
        // メニューが開いている間はキーボードがグラブされる。
        let new_popups: Vec<Window> = x
            .mapped_popups()
            .difference(&self.popups)
            .copied()
            .collect();
        if !new_popups.is_empty() {
            report.grab_held_by = new_popups
                .iter()
                .find_map(|w| x.window_pid(*w))
                .or(target_pid);
        }

        if changes.is_empty() {
            report.same_app_window = own_window;
            report.elapsed_ms = started.elapsed().as_millis() as u64;
            return report;
        }
        report.changed = true;
        report.changes = changes;
        // The target application mapped one of its own top-levels (a dialog
        // opened by a key or a menu item) while another application owned the
        // focus: the focus may still be restored below, but the new window is
        // the action's effect and is reported as such.
        // 別アプリがフォーカスを持つ間に、対象アプリが自分のトップレベルをマップした。
        // キー操作やメニュー項目によって開いたダイアログなどが該当する。この後フォーカスを
        // 戻す場合でも、新しいウィンドウは操作の結果なので、そのように報告する。
        if report.same_app_window.is_none() {
            report.same_app_window = self.any_new_window_of(&x, target_pid, &new_clients);
        }

        // The action closed the window that held the focus (Escape / OK on
        // a dialog): nothing to restore to, the WM already moved on.
        // Escape や OK などの操作によって、フォーカスを持っていたダイアログが閉じられた。
        // 復元先はなく、ウィンドウマネージャーがすでに次の場所へ移している。
        let focus_window = self.current_focus_window(&x);
        if let Some(previous) = self
            .previous_focus_window()
            .filter(|w| !x.window_viewable(*w))
        {
            report.closed_window = Some(u64::from(previous));
            report.same_app_window = focus_window.map(|w| SameAppWindow {
                window: u64::from(w),
                title: x.window_title(w),
                focused: true,
            });
            report.elapsed_ms = started.elapsed().as_millis() as u64;
            return report;
        }

        // Same-app rule: the focus stayed inside the target application
        // (it opened a dialog). Leave it and say so.
        // 同一アプリの判定。対象アプリがダイアログを開き、フォーカスが
        // その内部にとどまった場合は、フォーカスを戻さずその旨を報告する。
        let new_owner = focus_window.and_then(|w| x.owner_pid(w));
        if target_owns_focus
            && classify_focus_move(target_pid, self.previous_owner, new_owner)
                == FocusMove::SameAppDialog
        {
            let window = focus_window.unwrap_or(0);
            report.same_app_window = Some(SameAppWindow {
                window: u64::from(window),
                title: x.window_title(window),
                focused: true,
            });
            report.elapsed_ms = started.elapsed().as_millis() as u64;
            return report;
        }

        // A popup (menu, combo list) that the action opened holds a keyboard
        // grab: re-activating the previous window cannot take effect until it
        // closes, and closing it would undo the action. Report and return.
        // 操作で開いたメニューやコンボリストなどのポップアップがキーボードを
        // グラブしている場合、閉じるまで元のウィンドウの再アクティブ化は効かない。
        // 閉じると操作自体を取り消すことになるため、その状態を報告して戻る。
        if report.grab_held_by.is_some() {
            report.elapsed_ms = started.elapsed().as_millis() as u64;
            return report;
        }

        // 【補足】フォーカスが元のアプリでも対象アプリでもない第三のアプリへ移った場合は、
        // 利用者自身が別アプリへ切り替えた可能性が高いので、上書きせずに終了する。
        if new_owner.is_some() && new_owner != self.previous_owner && new_owner != target_pid {
            report.elapsed_ms = started.elapsed().as_millis() as u64;
            return report;
        }

        // Restore. EWMH re-activation makes the WM restore stacking and its
        // own focus bookkeeping; the explicit XSetInputFocus covers WMs that
        // treat _NET_ACTIVE_WINDOW as raise-only and the no-WM case.
        // 復元する。EWMH による再アクティブ化で、WM 自身が重なり順と内部のフォーカス管理を
        // 元に戻す。明示的な XSetInputFocus は、_NET_ACTIVE_WINDOW を前面化（raise）だけに
        // 使う WM や、WM がない環境に対応するためのもの。
        if cancelled() {
            return report;
        }
        let mut stable = 0;
        let mut resent = 0;
        let deadline = started + RESTORE_BUDGET;
        self.reassert(&x);
        while Instant::now() < deadline {
            if cancelled() {
                break;
            }
            std::thread::sleep(RESTORE_POLL);
            if cancelled() {
                break;
            }
            let owner = self.current_focus_window(&x).and_then(|w| x.owner_pid(w));
            if owner.is_some() && owner != self.previous_owner && owner != target_pid {
                break;
            }
            let now = self.diff(&x);
            if now.is_empty() {
                stable += 1;
                if stable >= STABLE_POLLS {
                    report.restored = true;
                    break;
                }
                continue;
            }
            stable = 0;
            if resent < 2 {
                resent += 1;
                self.reassert(&x);
            }
        }
        if !report.restored {
            tracing::warn!(
                "background focus guard: could not restore {:?}",
                report.changes
            );
        }
        report.elapsed_ms = started.elapsed().as_millis() as u64;
        report
    }

    /// The topmost freshly mapped toplevel of the target pid, when the target
    /// already owned the focus (so the window is the app's own and the watch
    /// need not wait for the WM to focus it).
    ///
    /// 対象 PID が元々フォーカスを持っていたときに新たにマップされた、その PID の
    /// 最前面のトップレベルウィンドウ。そのアプリ自身のウィンドウなので、
    /// ウィンドウマネージャーがフォーカスを移すのを待つ必要はない。
    fn own_new_window(
        &self,
        x: &X,
        target_pid: Option<u32>,
        new_clients: &[Window],
    ) -> Option<SameAppWindow> {
        if target_pid.is_none() || self.previous_owner != target_pid {
            return None;
        }
        let window = new_clients
            .iter()
            .rev()
            .copied()
            .find(|w| x.owner_pid(*w) == target_pid)?;
        Some(SameAppWindow {
            window: u64::from(window),
            title: x.window_title(window),
            focused: false,
        })
    }

    /// The topmost freshly mapped toplevel owned by the target pid, whoever
    /// held the focus before; `focused` says whether it holds it now.
    ///
    /// 以前のフォーカスの所有者に関係なく、対象 PID が新たにマップした最前面の
    /// トップレベルウィンドウ。`focused` で現在フォーカスを持つかどうかを示す。
    fn any_new_window_of(
        &self,
        x: &X,
        target_pid: Option<u32>,
        new_clients: &[Window],
    ) -> Option<SameAppWindow> {
        target_pid?;
        let window = new_clients
            .iter()
            .rev()
            .copied()
            .find(|w| x.owner_pid(*w) == target_pid)?;
        Some(SameAppWindow {
            window: u64::from(window),
            title: x.window_title(window),
            focused: self.current_focus_window(x) == Some(window),
        })
    }

    // 【補足】記録しておいたアクティブウィンドウを再アクティブ化し、コアフォーカスを設定し直す。
    // （上記「Restore.」コメントのとおり、WM 経由と直接設定の二段構え）
    fn reassert(&self, x: &X) {
        if let Some(prev) = self.active {
            x.activate(prev, x.active_window().unwrap_or(0));
        }
        if self.core_focus > 1 {
            x.set_focus(self.core_focus, self.revert_to);
        }
    }
}

/// Run `body` (a background delivery) between a snapshot and a restore.
/// The body's error still propagates; the guard only adds its report.
///
/// スナップショットの取得と復元の間で、バックグラウンド配送の `body` を実行する。
/// 処理本体のエラーは引き続き伝播し、ガードは結果の報告だけを追加する。
pub fn guarded<T>(
    target_pid: Option<u32>,
    body: impl FnOnce() -> Result<T>,
) -> Result<(T, Option<FocusGuardReport>)> {
    let snapshot = FocusSnapshot::capture();
    let value = body()?;
    let report = snapshot.map(|s| s.restore_if_changed(target_pid));
    Ok((value, report))
}

/// [`guarded`] for a body that has already let the desktop settle (the MPX
/// pointer press train and drag gesture): one post-check, no extra settle
/// watch, so the pointer branch's fast path keeps its latency.
///
/// [`guarded`] のうち、デスクトップが落ち着くまでの時間をすでに経過した
/// 処理（MPX ポインターの連続した押下とドラッグ）で使う版。操作後に一度確認し、
/// 安定するまでの追加監視を行わず、ポインターの高速経路の応答時間を保つ。
pub fn guarded_settled<T>(
    target_pid: Option<u32>,
    body: impl FnOnce() -> Result<T>,
) -> Result<(T, Option<FocusGuardReport>)> {
    let snapshot = FocusSnapshot::capture();
    let value = body()?;
    let report = snapshot.map(|s| s.restore_if_changed_opts(target_pid, false));
    Ok((value, report))
}

// 【補足】以下は単体テスト。実際の X サーバーを使わず、主に FocusGuardReport の出力（JSON・要約文・
// outcome）と classify_focus_move の判定規則を検証する。エージェントが読む結果の契約を固定するのが目的。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】フォーカスが動いて復元できた場合、JSON に変化内容・outcome=restored・グラブ PID が載り、
    // 要約文にもそれが出ること、同一アプリのウィンドウ証跡（evidence）は出ないことを検証。
    #[test]
    fn report_json_and_summary_name_what_moved() {
        let report = FocusGuardReport {
            changed: true,
            restored: true,
            changes: vec!["focus 0x1->0x2".into()],
            grab_held_by: Some(42),
            same_app_window: None,
            closed_window: None,
            elapsed_ms: 7,
        };
        let json = report.to_json();
        assert_eq!(json["focus_changed"], true);
        assert_eq!(json["focus_restored"], true);
        assert_eq!(json["focus_outcome"], "restored");
        assert_eq!(json["grab_held_by"], 42);
        assert_eq!(json["focus_changes"][0], "focus 0x1->0x2");
        assert!(report.evidence_item().is_none());
        let summary = report.summary();
        assert!(summary.contains("restored"), "{summary}");
        assert!(summary.contains("pid 42"), "{summary}");
    }

    // 【補足】何も変化しなければ要約文は空で、JSON にも余計なフィールドを出さない（ツール結果を汚さない）ことを検証。
    #[test]
    fn quiet_report_is_silent() {
        let report = FocusGuardReport::default();
        assert_eq!(report.summary(), "");
        let json = report.to_json();
        assert_eq!(json["focus_changed"], false);
        assert!(json.get("focus_outcome").is_none());
        assert!(json.get("grab_held_by").is_none());
        assert!(json.get("focus_changes").is_none());
    }

    // 【補足】対象アプリが自分のダイアログにフォーカスを移した場合、復元せず same_app_dialog として
    // 報告し、ダイアログ名を evidence と要約文に含めることを検証（「restored」と誤報しない）。
    #[test]
    fn same_app_dialog_is_reported_not_restored() {
        let report = FocusGuardReport {
            changed: true,
            restored: false,
            changes: vec!["active 0x1->0x2".into()],
            grab_held_by: None,
            same_app_window: Some(SameAppWindow {
                window: 2,
                title: "Brightness-Contrast".into(),
                focused: true,
            }),
            closed_window: None,
            elapsed_ms: 3,
        };
        let json = report.to_json();
        assert_eq!(json["focus_outcome"], "same_app_dialog");
        assert_eq!(json["app_window_opened"]["window_id"], 2);
        assert_eq!(json["app_window_opened"]["focused"], true);
        let evidence = report.evidence_item().expect("window_change evidence");
        assert_eq!(evidence["kind"], "window_change");
        assert!(evidence["detail"]
            .as_str()
            .unwrap()
            .contains("Brightness-Contrast"));
        let summary = report.summary();
        assert!(summary.contains("same_app_dialog"), "{summary}");
        assert!(summary.contains("Brightness-Contrast"), "{summary}");
        assert!(!summary.contains("restored"), "{summary}");
    }

    // 【補足】フォーカスは動かず自分のウィンドウがマップされただけなら、outcome はないが
    // 要約文と evidence でウィンドウの出現を伝えることを検証。`..Default::default()` は残りを既定値で埋める構文。
    #[test]
    fn mapped_but_unfocused_own_window_is_mentioned_without_a_focus_outcome() {
        let report = FocusGuardReport {
            same_app_window: Some(SameAppWindow {
                window: 9,
                title: "Format Cells".into(),
                focused: false,
            }),
            ..FocusGuardReport::default()
        };
        assert!(report.outcome().is_none());
        assert!(report.summary().contains("Format Cells"));
        assert!(report.evidence_item().is_some());
    }

    // 【補足】操作でフォーカスを持つダイアログが閉じた場合、「復元失敗（not_restored）」ではなく
    // window_closed として報告されることを検証（エージェントが誤って再試行しないため）。
    #[test]
    fn a_closed_focus_holder_is_window_closed_evidence_not_a_failed_restore() {
        let report = FocusGuardReport {
            changed: true,
            restored: false,
            changes: vec!["focus 0x2->0x1".into()],
            closed_window: Some(2),
            same_app_window: Some(SameAppWindow {
                window: 1,
                title: "GNU Image Manipulation Program".into(),
                focused: true,
            }),
            ..FocusGuardReport::default()
        };
        assert_eq!(report.outcome(), Some("window_closed"));
        assert_eq!(report.to_json()["focus_outcome"], "window_closed");
        assert_eq!(report.to_json()["focus_window_closed"], 2);
        let evidence = report.evidence_item().unwrap();
        assert!(evidence["detail"].as_str().unwrap().contains("closed"));
        assert!(report.summary().contains("window_closed"));
        assert!(!report.summary().contains("not_restored"));
    }

    // 【補足】classify_focus_move の判定表を網羅的に検証。操作前後とも対象 PID がフォーカスを持つ
    // ときだけ SameAppDialog で、それ以外（所有者不明を含む）はすべて OtherApp（復元対象）になる。
    #[test]
    fn same_app_rule_only_when_the_target_owned_the_focus_before_and_after() {
        // The target app was active and opened its own dialog: leave it.
        // 対象アプリがアクティブで、自分のダイアログを開いたので、そのままにする。
        assert_eq!(
            classify_focus_move(Some(7), Some(7), Some(7)),
            FocusMove::SameAppDialog
        );
        // Decoy case: another app owned the focus and the target's dialog
        // stole it -> restore.
        // おとりを使ったケース。別アプリがフォーカスを
        // 持っていたが対象のダイアログに奪われたので、元に戻す。
        assert_eq!(
            classify_focus_move(Some(7), Some(3), Some(7)),
            FocusMove::OtherApp
        );
        // The target was active and something else took the focus -> restore.
        // 対象がアクティブだったところから別のものにフォーカスが移ったので、元に戻す。
        assert_eq!(
            classify_focus_move(Some(7), Some(7), Some(3)),
            FocusMove::OtherApp
        );
        // Unknown owners never qualify.
        // 所有者が不明な場合は条件を満たさない。
        assert_eq!(
            classify_focus_move(Some(7), None, Some(7)),
            FocusMove::OtherApp
        );
        assert_eq!(
            classify_focus_move(Some(7), Some(7), None),
            FocusMove::OtherApp
        );
        assert_eq!(
            classify_focus_move(None, Some(7), Some(7)),
            FocusMove::OtherApp
        );
    }

    // 【補足】到達できない DISPLAY を設定した環境で capture() が None になる（操作を失敗させず
    // ガードが無効化される）ことを検証。`display` は環境変数を一時的に差し替えるガードで、drop で元に戻る。
    #[test]
    fn capture_without_display_degrades_to_none() {
        let display = crate::test_env::unreachable_x11_display();
        let snapshot = FocusSnapshot::capture();
        drop(display);
        assert!(snapshot.is_none());
    }
}

#[cfg(test)]
mod grab_tests {
    use super::*;

    // 【補足】ポップアップのグラブで復元できなかった場合、「復元失敗」ではなく grab_held として
    // 報告され、要約文にグラブ所有 PID が含まれることを検証。
    #[test]
    fn a_popup_grab_is_reported_instead_of_a_failed_restore() {
        let report = FocusGuardReport {
            changed: true,
            restored: false,
            changes: vec!["active 0x1->0x2".into()],
            grab_held_by: Some(77),
            same_app_window: None,
            closed_window: None,
            elapsed_ms: 40,
        };
        assert_eq!(report.outcome(), Some("grab_held"));
        assert_eq!(report.to_json()["focus_outcome"], "grab_held");
        let summary = report.summary();
        assert!(summary.contains("focus_outcome=grab_held"), "{summary}");
        assert!(
            summary.contains("pid 77 holds a keyboard grab"),
            "{summary}"
        );
    }

    // 【補足】延長監視時間と復元予算の合計が 1.5 秒以内であること（ガードの最悪所要時間の上限）を
    // 定数レベルで保証する回帰テスト。
    #[test]
    fn restore_and_settle_budgets_bound_the_guard_under_1500ms() {
        assert!(SETTLE_WATCH_NEW_WINDOW + RESTORE_BUDGET <= Duration::from_millis(1500));
    }
}
