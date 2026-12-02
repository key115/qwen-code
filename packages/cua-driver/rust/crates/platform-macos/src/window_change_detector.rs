//! Window-change detector — Rust port of Swift's
//! `WindowChangeDetector` (`packages/cua-driver/Sources/CuaDriverServer/Tools/WindowChangeDetector.swift`).
//!
//! ## What this does
//!
//! Action tools (click, type_text, hotkey, …) on a backgrounded app can
//! trigger window/foreground side-effects: a "Sign In" button opens a
//! modal sheet, a Safari link spawns a new tab, an autocomplete dropdown
//! pops a helper window. The Rust port mirrors Swift's
//! snapshot → action → detect cycle so tool results can:
//!
//! 1. Surface the side-effect to the agent (one-line suffix on the
//!    tool result, matching Swift verbatim).
//! 2. Arm a **wildcard** focus-steal suppression entry that covers the
//!    full snapshot→detect window. Wildcards (`target_pid = None`)
//!    catch any activation other than the prior frontmost — so even an
//!    app we didn't know about (Safari activating because a UTM Gallery
//!    link routed to it) is suppressed before the first compositor
//!    frame.
//!
//! ## Usage
//!
//! ```ignore
//! // Callers capture frontmost BEFORE the snapshot so the wildcard
//! // suppressor and the snapshot's recorded frontmost agree on the
//! // pid to restore to — avoids a race where another app activates
//! // between the caller's `frontmost_pid()` and the detector's own.
//! let prior_front = apps::frontmost_pid();
//! let snapshot = WindowChangeDetector::snapshot(prior_front);
//! // … perform action …
//! let changes = snapshot.detect();
//! // changes.result_suffix() — append to ToolResult text.
//! ```
//!
//! Dropping the `Snapshot` ends the suppression lease (RAII). `detect()`
//! also drops the lease before returning — the lease's `Drop` is
//! idempotent so explicit-detect + later-drop is safe.
//!
//! ウィンドウの変化を検出する。
//! Swift の WindowChangeDetector を Rust に移植したもの。
//! 元の実装は packages/cua-driver/Sources/CuaDriverServer/Tools/WindowChangeDetector.swift にある。
//!
//! ## 機能
//!
//! バックグラウンドのアプリに click、type_text、hotkey などを
//! 実行すると、ウィンドウや前面のアプリが変わることがある。
//! サインインボタンでモーダルシートが開く、Safari のリンクで新しいタブが
//! 開く、自動補完の候補表示で補助ウィンドウが現れる、といった例がある。
//! Rust 版も Swift 版と同じく、スナップショットの取得、操作、変化の
//! 検出の順に処理し、ツールの結果に次の情報を反映できるようにする。
//!
//! 1. 操作に伴う変化をエージェントに知らせる。
//! ツールの結果に Swift 版と同じ文言を1行追記する。
//! 2. スナップショット取得から変化の検出までの全期間、
//! フォーカスの移動を抑制する対象をワイルドカードで登録する。
//! target_pid が None の場合は、最初に前面にいたアプリ以外がアクティブになれば対象となる。
//! UTM Gallery のリンクで起動する Safari のように、事前に特定できなか
//! ったアプリもコンポジターの最初のフレームが描画される前に抑制できる。
//!
//! ## 使用例
//!
//! Snapshot が破棄されると、RAII により抑制用リースが終了する。
//! detect() も戻る前にリースを破棄する。
//! リースの Drop は冪等なので、明示的に検出した後でスナップショットが破棄されても問題ない。

use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

static INTENTIONAL_EPOCH: AtomicU64 = AtomicU64::new(0);
pub fn intentional_epoch() -> u64 {
    INTENTIONAL_EPOCH.load(Ordering::Acquire)
}
pub fn note_intentional_activation() {
    INTENTIONAL_EPOCH.fetch_add(1, Ordering::AcqRel);
}

use crate::apps;
use crate::focus_steal::{self, SuppressionLease};
use crate::windows::{self, WindowInfo};

/// One window that appeared between `snapshot()` and `detect()`.
///
/// snapshot() と detect() の間に現れたウィンドウ1件。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowEvent {
    pub window_id: u32,
    pub pid: i32,
    pub app_name: String,
    pub title: String,
}

/// Categorical diff entry. We mirror Swift which only emits
/// `WindowEvent` rows for *new* windows — closed/changed never appear
/// in the result suffix — but keep them as enum variants for future
/// extensibility and so unit tests can pin down the diff semantics.
///
/// 差分を種類別に表す。
/// Swift 版と同じく、結果の末尾に WindowEvent の行を出すのは新しく開いたウィンドウだけ。
/// 閉じたウィンドウや変更されたウィンドウは表示しない。
/// 将来の拡張と、単体テストで差分の意味を確認するために列挙型のバリアントとして保持する。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WindowChange {
    Opened(WindowEvent),
    Closed { window_id: u32 },
}

/// State captured immediately before the action fires.
///
/// Holds:
/// - `window_ids` — the set of visible layer-0 window IDs at snapshot
///   time. `detect()` diffs against this.
/// - `front_pid` — the OS frontmost pid at snapshot time. `detect()`
///   reports whether a *different* pid became frontmost. The wildcard
///   suppressor in `focus_steal` will normally restore the original
///   front before `detect()`'s poll loop observes the change, so this
///   field is best-effort.
/// - `_lease` — the wildcard suppression lease. Dropping the snapshot
///   ends suppression. Held inside `Option` so `detect()` can take it
///   and drop early.
///
/// 操作を実行する直前に記録した状態。
///
/// 次の情報を保持する。
/// - window_ids はスナップショット取得時に見えていたレイヤー0のウィンドウ ID の集合。
///   detect() はこれを基準に差分を求める。
/// - front_pid はスナップショット取得時に OS で前面にいたプロセスの PID。
///   detect() は別の PID が前面になったかを報告する。
///   通常は detect() のポーリングで変化を観測する前に focus_steal の
///   ワイルドカードによる抑制処理が元の前面へ戻すので、検出できる範囲での報告になる。
/// - _lease はワイルドカードによる抑制のリース。
///   スナップショットを破棄すると抑制が終わる。
///   detect() が途中で取り出して破棄できるよう Option に入れて保持する。
pub struct Snapshot {
    window_ids: HashSet<u32>,
    front_pid: Option<i32>,
    _lease: Option<SuppressionLease>,
}

/// Result of `detect()` — what changed during the action window.
///
/// 操作を行っていた間の変化を表す detect() の結果。
#[derive(Debug, Clone)]
pub struct Changes {
    pub new_windows: Vec<WindowEvent>,
    pub foreground_changed: bool,
}

impl Changes {
    pub fn no_change() -> Self {
        Self {
            new_windows: Vec::new(),
            foreground_changed: false,
        }
    }

    /// True when we found evidence that the action triggered a cross-app
    /// side-effect that required (or would have required) a foreground
    /// restore. Matches Swift's `Changes.needsRestore`.
    ///
    /// 別のアプリにも影響する変化が操作によって起き、元の前面ウィンドウへの
    /// 復帰が必要だったか、必要になっていたことを示す証拠があれば true。
    /// Swift の Changes.needsRestore に相当する。
    pub fn needs_restore(&self) -> bool {
        self.foreground_changed || !self.new_windows.is_empty()
    }

    /// One-liner summary to append to a tool result, or empty string
    /// when nothing interesting happened.
    ///
    /// Format mirrors Swift `WindowChangeDetector.Changes.resultSuffix`
    /// **verbatim** so MCP callers that key off the suffix wording
    /// don't need a per-binary special case.
    ///
    /// ツール結果の末尾に付ける1行の要約。
    /// 報告すべき変化がなければ空文字列を返す。
    ///
    /// Swift の WindowChangeDetector.Changes.resultSuffix と文言を厳密に合わせる。
    /// これにより、末尾の文言で処理を分ける MCP の呼び出し元は、バイナリごとに特別扱いする必要がない。
    pub fn result_suffix(&self) -> String {
        if !self.needs_restore() {
            return String::new();
        }

        if !self.new_windows.is_empty() {
            // Group by app name (stable order), join titles per app.
            // アプリ名で安定した順にグループ化し、アプリごとにタイトルを連結する。
            let mut by_app: std::collections::BTreeMap<&str, Vec<&str>> =
                std::collections::BTreeMap::new();
            for w in &self.new_windows {
                by_app.entry(&w.app_name).or_default().push(&w.title);
            }
            let summaries: Vec<String> = by_app
                .into_iter()
                .map(|(app, titles)| {
                    let titles: Vec<String> = titles
                        .into_iter()
                        .filter(|t| !t.is_empty())
                        .map(|t| format!("\"{t}\""))
                        .collect();
                    if titles.is_empty() {
                        app.to_string()
                    } else {
                        format!("{app} ({})", titles.join(", "))
                    }
                })
                .collect();
            format!(
                "\n\n🪟 Action opened new window(s): {}.",
                summaries.join("; ")
            )
        } else {
            "\n\n🔀 Action caused a different app to become frontmost.".to_string()
        }
    }
}

/// Default poll deadline — new windows triggered by a click typically
/// appear within ~200ms on macOS; 1.0s gives the wildcard suppressor
/// time to fire and settle.
///
/// ポーリングの既定の期限。
/// macOS ではクリックで開いたウィンドウが通常は約200ミリ秒以内に現れる。
/// 1.0秒あれば、ワイルドカードの抑制処理が働き、状態が落ち着く時間を取れる。
const DEFAULT_TIMEOUT: Duration = Duration::ZERO;

/// Default inter-poll interval. Matches Swift's 50ms.
///
/// ポーリングの既定間隔は Swift 版と同じ50ミリ秒。
const DEFAULT_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Public API. Mirrors Swift `enum WindowChangeDetector` — no state of
/// its own; all state lives inside the returned `Snapshot`.
///
/// 公開 API。
/// Swift の enum WindowChangeDetector と同じく、それ自体は状態を持たない。
/// すべての状態を戻り値の Snapshot に保持する。
pub struct WindowChangeDetector;

impl WindowChangeDetector {
    /// Capture the current window set + frontmost pid and arm the
    /// wildcard focus-steal suppressor. Call immediately before
    /// dispatching the action.
    ///
    /// `prior_front` is the frontmost pid the **caller** already
    /// observed — typically captured one line earlier via
    /// `apps::frontmost_pid()` for the surrounding `focus_guard`
    /// lease. We use the caller's value (not a fresh re-read) so the
    /// wildcard suppressor's `restore_to` matches what the focus-guard
    /// lease saw; a race where another app became frontmost between
    /// the caller's read and this method would otherwise leave the
    /// two leases targeting different pids.
    ///
    /// Returns `Snapshot`. Drop ends suppression (via the held
    /// `SuppressionLease`); call `Snapshot::detect()` to consume the
    /// snapshot and get a `Changes` summary.
    ///
    /// Safe to call from any thread — `CGWindowListCopyWindowInfo` is
    /// documented as thread-safe.
    ///
    /// 現在のウィンドウの集合と前面の PID を記録し、フォーカスの移動を抑制するワイルドカードを設定する。
    /// 操作を送る直前に呼び出す。
    ///
    /// prior_front は呼び出し元がすでに観測した前面の PID。
    /// 通常は、外側の focus_guard のリースのために直前の行で apps::frontmost_pid() を使って取得している。
    /// 再取得せず呼び出し元の値を使えば、ワイルドカードの
    /// 抑制処理の restore_to が focus_guard のリースの復帰先と一致する。
    /// 呼び出し元の観測とこのメソッドの間で別のアプリが前面になった場合
    /// でも、両方のリースが異なる PID を指す事態を避けられる。
    ///
    /// Snapshot を返す。
    /// 破棄時には、保持している SuppressionLease による抑制が終了する。
    /// Snapshot::detect() に渡して消費すると、変化の要約を Changes として得られる。
    ///
    /// どのスレッドからでも呼べる。
    /// CGWindowListCopyWindowInfo はスレッドセーフと文書化されている。
    pub fn snapshot(prior_front: Option<i32>) -> Snapshot {
        Self::capture(prior_front, true, None)
    }

    /// Capture the same before-state without arming reactive focus suppression.
    /// Foreground delivery owns its temporary activation and restoration, so a
    /// wildcard lease would race the target while the action is settling.
    ///
    /// フォーカスの変化に反応する抑制処理を有効にせず、同じ操作前の状態を記録する。
    /// 前面で実行する経路では一時的なアクティブ化と復帰をその経路自身が担うため、
    /// ワイルドカードのリースがあると、操作が落ち着くまでの間に対象との競合が起こる。
    pub fn snapshot_without_suppression(prior_front: Option<i32>) -> Snapshot {
        Self::capture(prior_front, false, None)
    }

    /// Capture the before-state and suppress cross-app activations while
    /// allowing one intentional target activation.
    ///
    /// The raw background pixel-click path needs this middle ground:
    /// focus-without-raise makes `allowed_pid` AppKit-active so its event queue
    /// accepts the click, but a link or hand-off that activates a different app
    /// must still restore the user's original foreground.
    ///
    /// 操作前の状態を取得し、意図して指定した一つの対象の
    /// アクティブ化だけを許して、それ以外のアプリへの切り替えを抑制する。
    pub fn snapshot_allowing_activation(prior_front: Option<i32>, allowed_pid: i32) -> Snapshot {
        Self::capture(prior_front, true, Some(allowed_pid))
    }

    fn capture(
        prior_front: Option<i32>,
        suppress_focus: bool,
        allowed_pid: Option<i32>,
    ) -> Snapshot {
        let window_ids: HashSet<u32> = windows::visible_windows()
            .into_iter()
            .filter(|w| w.layer == 0)
            .map(|w| w.window_id)
            .collect();

        // Arm wildcard suppression — covers snapshot → detect window.
        // restore_to = caller-captured frontmost; target = wildcard
        // (any other pid). If there's no frontmost (rare — screensaver,
        // login window), we skip the lease; foreground-change tracking
        // still runs.
        let lease = prior_front
            .filter(|_| suppress_focus)
            .map(|restore_to| match allowed_pid {
                Some(pid) => focus_steal::begin_suppression_allowing(
                    pid,
                    restore_to,
                    "WindowChangeDetector.snapshot_allowing_activation",
                ),
                None => focus_steal::begin_suppression(
                    None, // wildcard
                    // ワイルドカード。
                    restore_to,
                    "WindowChangeDetector.snapshot",
                ),
            });

        Snapshot {
            window_ids,
            front_pid: prior_front,
            _lease: lease,
        }
    }
}

impl Snapshot {
    /// Frontmost pid at snapshot time, if any.
    ///
    /// スナップショット取得時に前面のプロセスがあれば、その PID。
    pub fn front_pid(&self) -> Option<i32> {
        self.front_pid
    }

    /// Poll for up to `DEFAULT_TIMEOUT` for new windows or a
    /// foreground-app change. Returns as soon as a change is detected
    /// or the timeout elapses.
    ///
    /// Consumes the snapshot — the wildcard suppression lease is
    /// dropped when this returns (covers the full action + detection
    /// window).
    ///
    /// DEFAULT_TIMEOUT を上限に、新しいウィンドウや前面のアプリの変化をポーリングする。
    /// 変化を検出するか期限に達するとすぐに戻る。
    ///
    /// スナップショットを消費し、戻るときにワイルドカードによる抑制のリースを破棄する。
    /// これにより操作から検出までの全期間がリースの対象になる。
    pub fn detect(self) -> Changes {
        self.detect_with(DEFAULT_TIMEOUT, DEFAULT_POLL_INTERVAL)
    }

    /// Async wrapper around `detect()` — runs the synchronous poll
    /// loop on a `spawn_blocking` thread so it doesn't stall the
    /// tokio runtime. Most action-tool call sites should prefer this
    /// over the blocking `detect()`.
    ///
    /// detect() の非同期ラッパー。
    /// 同期的なポーリングループを spawn_blocking のスレッドで実行し、Tokio ランタイムを停止させない。
    /// ほとんどの操作ツールでは、ブロッキングする detect() よりこちらを使うのが望ましい。
    pub async fn detect_async(self) -> Changes {
        // Move the Snapshot (and its embedded lease) onto the blocking
        // thread; the lease's Drop runs there when detect_with returns.
        // Snapshot と、その中のリースをブロッキング処理のスレッドに移す。
        // detect_with が戻ると、そのスレッドでリースの Drop が実行される。
        tokio::task::spawn_blocking(move || self.detect())
            .await
            .unwrap_or_else(|_| Changes::no_change())
    }

    /// Same as `detect()` but with configurable timing — exposed for
    /// tests / callers that want a tighter or looser poll window.
    ///
    /// detect() と同じ処理で、時間設定を変更できる。
    /// テストや、ポーリングの時間幅を短く、あるいは長く取りたい呼び出し元のために公開する。
    pub fn detect_with(self, timeout: Duration, poll_interval: Duration) -> Changes {
        let deadline = Instant::now() + timeout;
        loop {
            let current: Vec<WindowInfo> = windows::visible_windows()
                .into_iter()
                .filter(|w| w.layer == 0)
                .collect();
            let current_ids: HashSet<u32> = current.iter().map(|w| w.window_id).collect();

            let new_windows: Vec<WindowEvent> = current
                .iter()
                .filter(|w| !self.window_ids.contains(&w.window_id))
                .map(|w| WindowEvent {
                    window_id: w.window_id,
                    pid: w.pid,
                    app_name: w.app_name.clone(),
                    title: w.title.clone(),
                })
                .collect();
            // Diff the other direction too — keeps unit tests honest
            // even though Swift's result_suffix only uses opened windows.
            // 逆方向の差分も求める。
            // Swift の result_suffix は開いたウィンドウしか使わないが、
            // 単体テストでは逆方向の差分も確かめられるようにする。
            let _closed: Vec<u32> = self
                .window_ids
                .iter()
                .copied()
                .filter(|id| !current_ids.contains(id))
                .collect();

            let current_front = apps::frontmost_pid();
            let foreground_changed = match (self.front_pid, current_front) {
                (Some(orig), Some(cur)) => orig != cur,
                _ => false,
            };

            if !new_windows.is_empty() || foreground_changed {
                return Changes {
                    new_windows,
                    foreground_changed,
                };
            }
            if Instant::now() >= deadline {
                return Changes::no_change();
            }
            std::thread::sleep(poll_interval);
        }
    }

    // ── Internal helpers — also used by unit tests via the `pub(super)`
    // path so the diff logic can be exercised without driving the live
    // window enumerator. ────────────────────────────────────────────
    // 内部の補助処理。
    // 単体テストからも pub(super) 経由で使い、実際のウィンドウ列挙を動かさずに差分の計算を検証できる。

    /// Pure-function diff: given the snapshot's window-id set + a
    /// list of currently-visible windows, return the (opened, closed)
    /// classification.
    ///
    /// `#[allow(dead_code)]`: today only the `#[cfg(test)]` block below
    /// constructs this — production callers `wait_for_window_change` /
    /// `wait_for_window_close` keep the (opened, closed) split inline.
    /// Kept `pub(crate)` because the doc comment near the top of this
    /// `impl` block calls it out as the entry point for unit-testing the
    /// diff logic without driving the live window enumerator.
    ///
    /// 差分を求める純粋関数。
    /// スナップショットのウィンドウ ID の集合と、現在見えているウィンドウの
    /// 一覧を受け取り、開いたものと閉じたものに分類して返す。
    ///
    /// allow(dead_code) を付ける。
    /// 現状は下の cfg(test) ブロックだけがこの結果を構築する。
    /// 本番の呼び出し元である wait_for_window_change と wait_for_window_close は、
    /// 開いたものと閉じたものをそれぞれの処理内で分けている。
    /// この impl の上部にあるドキュメントコメントが、実際のウィンドウ列挙を行わずに
    /// 差分計算を単体テストする入口として挙げているため、pub(crate) のままにしている。
    #[allow(dead_code)]
    pub(crate) fn diff(
        snapshot_ids: &HashSet<u32>,
        current: &[WindowInfo],
    ) -> (Vec<WindowEvent>, Vec<u32>) {
        let current_ids: HashSet<u32> = current.iter().map(|w| w.window_id).collect();
        let opened: Vec<WindowEvent> = current
            .iter()
            .filter(|w| !snapshot_ids.contains(&w.window_id))
            .map(|w| WindowEvent {
                window_id: w.window_id,
                pid: w.pid,
                app_name: w.app_name.clone(),
                title: w.title.clone(),
            })
            .collect();
        let closed: Vec<u32> = snapshot_ids
            .iter()
            .copied()
            .filter(|id| !current_ids.contains(id))
            .collect();
        (opened, closed)
    }
}

// ── Tests ────────────────────────────────────────────────────────────────────
// テスト。

#[cfg(test)]
mod tests {
    use super::*;
    use crate::windows::WindowBounds;

    fn win(id: u32, pid: i32, app: &str, title: &str) -> WindowInfo {
        WindowInfo {
            window_id: id,
            pid,
            app_name: app.into(),
            title: title.into(),
            bounds: WindowBounds {
                x: 0.,
                y: 0.,
                width: 100.,
                height: 100.,
            },
            layer: 0,
            z_index: 0,
            is_on_screen: true,
            current_space_id: None,
            on_current_space: None,
            space_ids: None,
        }
    }

    #[test]
    fn diff_finds_opened_window() {
        let snap: HashSet<u32> = [1, 2].into_iter().collect();
        let cur = vec![
            win(1, 100, "Safari", "Home"),
            win(2, 100, "Safari", "Tab2"),
            win(3, 101, "Mail", "Inbox"),
        ];
        let (opened, closed) = Snapshot::diff(&snap, &cur);
        assert_eq!(opened.len(), 1);
        assert_eq!(opened[0].window_id, 3);
        assert_eq!(opened[0].app_name, "Mail");
        assert_eq!(opened[0].title, "Inbox");
        assert!(closed.is_empty());
    }

    #[test]
    fn diff_finds_closed_window() {
        let snap: HashSet<u32> = [1, 2, 3].into_iter().collect();
        let cur = vec![win(1, 100, "Safari", "Home")];
        let (opened, closed) = Snapshot::diff(&snap, &cur);
        assert!(opened.is_empty());
        assert_eq!(closed.len(), 2);
        let closed_set: HashSet<u32> = closed.into_iter().collect();
        assert!(closed_set.contains(&2));
        assert!(closed_set.contains(&3));
    }

    #[test]
    fn diff_no_change() {
        let snap: HashSet<u32> = [1, 2].into_iter().collect();
        let cur = vec![win(1, 100, "Safari", "A"), win(2, 100, "Safari", "B")];
        let (opened, closed) = Snapshot::diff(&snap, &cur);
        assert!(opened.is_empty());
        assert!(closed.is_empty());
    }

    #[test]
    fn changes_result_suffix_no_change_is_empty() {
        let c = Changes::no_change();
        assert_eq!(c.result_suffix(), "");
        assert!(!c.needs_restore());
    }

    #[test]
    fn changes_result_suffix_single_new_window_with_title() {
        let c = Changes {
            new_windows: vec![WindowEvent {
                window_id: 99,
                pid: 100,
                app_name: "Chrome".into(),
                title: "New Tab".into(),
            }],
            foreground_changed: false,
        };
        assert!(c.needs_restore());
        assert_eq!(
            c.result_suffix(),
            "\n\n🪟 Action opened new window(s): Chrome (\"New Tab\")."
        );
    }

    #[test]
    fn changes_result_suffix_groups_windows_by_app() {
        let c = Changes {
            new_windows: vec![
                WindowEvent {
                    window_id: 1,
                    pid: 100,
                    app_name: "Chrome".into(),
                    title: "Tab A".into(),
                },
                WindowEvent {
                    window_id: 2,
                    pid: 100,
                    app_name: "Chrome".into(),
                    title: "Tab B".into(),
                },
                WindowEvent {
                    window_id: 3,
                    pid: 101,
                    app_name: "Mail".into(),
                    title: "".into(),
                },
            ],
            foreground_changed: true,
        };
        let suffix = c.result_suffix();
        // BTreeMap sort order is alphabetical by app name → Chrome before Mail.
        // BTreeMap はアプリ名の辞書順に並べるため、Chrome が Mail の前に来る。
        assert_eq!(
            suffix,
            "\n\n🪟 Action opened new window(s): Chrome (\"Tab A\", \"Tab B\"); Mail."
        );
    }

    #[test]
    fn changes_result_suffix_foreground_change_only() {
        let c = Changes {
            new_windows: vec![],
            foreground_changed: true,
        };
        assert!(c.needs_restore());
        assert_eq!(
            c.result_suffix(),
            "\n\n🔀 Action caused a different app to become frontmost."
        );
    }

    #[test]
    fn changes_result_suffix_empty_title_is_dropped() {
        let c = Changes {
            new_windows: vec![WindowEvent {
                window_id: 1,
                pid: 100,
                app_name: "Finder".into(),
                title: "".into(),
            }],
            foreground_changed: false,
        };
        // No title → just the app name, no parentheses.
        // タイトルがなければアプリ名だけを表示し、括弧は付けない。
        assert_eq!(
            c.result_suffix(),
            "\n\n🪟 Action opened new window(s): Finder."
        );
    }

    /// Regression: `snapshot(prior_front)` must store the caller's
    /// captured front pid verbatim (rather than re-reading it inside
    /// the function and racing with concurrent activations).
    ///
    /// 回帰テスト。
    /// snapshot(prior_front) は、呼び出し元が取得した前面の PID をそのまま保存しなければならない。
    /// 関数内で読み直すと、並行して起きたアクティブ化と競合する。
    #[test]
    fn snapshot_stores_caller_prior_front() {
        // Use an obviously bogus pid so we'd notice if the impl silently
        // fell back to the live frontmost on this test runner.
        // 実在しそうにない PID を使う。
        // 実装がテスト環境で実際に前面にいる PID を黙って使った場合に検出できるようにするため。
        let bogus_prior = Some(424242_i32);
        let snap = WindowChangeDetector::snapshot(bogus_prior);
        assert_eq!(snap.front_pid(), bogus_prior);

        // None must round-trip too — and must skip the lease without
        // panicking (no frontmost to restore to).
        // None もそのまま保持されなければならない。
        // 復帰先の前面プロセスがないので、パニックを起こさずにリースを省くことも確認する。
        let snap_none = WindowChangeDetector::snapshot(None);
        assert_eq!(snap_none.front_pid(), None);
    }
}
