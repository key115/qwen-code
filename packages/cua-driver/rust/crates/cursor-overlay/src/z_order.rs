//! Cross-platform contract for keeping the agent-cursor overlay at z+1 of
//! the application under test.
//!
//! Each platform crate owns a concrete [`ZOrderEnforcer`] that holds the
//! overlay's native window handle and is driven by the platform's existing
//! tick cadence (Win32 `WM_TIMER`, macOS render frame, X11 render thread).
//! `reassert` is the single named seam where a future OS-event-driven
//! observer (`SetWinEventHook(EVENT_OBJECT_REORDER)`, AppKit
//! `NSWindowDidChangeOcclusionState`, X11 `SubstructureNotifyMask`) can
//! replace the polling implementation without touching the render loops.
//!
//! ## Contract
//!
//! - `target = Some(wid)` — the overlay must sit **one stacking position
//!   above** the native window identified by `wid` (HWND root on Windows,
//!   `CGWindowID` on macOS, X11 XID on Linux). If a third window is
//!   currently above the target, the overlay must appear **below** it so
//!   the user's foreground keeps rendering on top of the synthetic cursor.
//!
//! - `target = None` — the overlay must reliably sit at the top of the
//!   **non-topmost** band. It must never remain persistently promoted into the
//!   OS "always-on-top" band. A platform may use a non-activating transient
//!   transition through that band when required to defeat a foreground lock,
//!   provided the operation ends in the ordinary band.
//!
//! - `wid` no longer maps to a live window — fall back to the `None`
//!   behaviour for this tick. Do not error; the next tick may have a
//!   new target.
//!
//! - Implementations must be cheap and idempotent. `reassert` is called
//!   on every render tick; doing redundant work is acceptable, but
//!   side effects (focus changes, activations, animations) are not.
//!
//! テスト対象アプリのウィンドウの一つ上（z+1）に
//! エージェントカーソルのオーバーレイを維持するための共通契約。
//!
//! 各プラットフォームの [`ZOrderEnforcer`] の具象実装が
//! オーバーレイのネイティブウィンドウハンドルを保持し、既存の
//! 更新周期（Win32 の `WM_TIMER`、macOS の描画フレーム、X11 の
//! 描画スレッド）で動作する。後からポーリングを OS イベントの
//! 監視（`SetWinEventHook(EVENT_OBJECT_REORDER)`、AppKit の
//! `NSWindowDidChangeOcclusionState`、X11 の `SubstructureNotifyMask`）に
//! 置き換えるときも、共通の入口は `reassert` 一つである。
//!
//! ## 重なり順の契約
//!
//! - `target = Some(wid)` の場合、`wid` が表すネイティブウィンドウ（Windows は
//! ルート HWND、macOS は `CGWindowID`、Linux は X11 の XID）の
//! **ちょうど一つ上**にオーバーレイを置く。他のウィンドウが
//! 対象より上にあれば、オーバーレイはその**下**に置き、利用者が
//! 前面に出したウィンドウが合成カーソルを覆うようにする。
//!
//! - `target = None` の場合、オーバーレイは**通常の
//! ウィンドウ層**の最上部に固定し、OS の「常に手前に
//! 表示」層に残さない。前面のロックに対応するために
//! 必要な場合だけ、アクティブ化を伴わず一時的にその層を
//! 経由してもよいが、操作の終了時には通常の層へ戻す。
//!
//! - `wid` がすでに有効なウィンドウを指していなければ、
//! このティックは `None` の動作に戻す。次回は
//! 新しい対象があるかもしれないため、エラーにしない。
//!
//! - 実装は軽量かつ冪等でなければならない。`reassert` は描画の
//! 各ティックで呼ぶので、重複処理は許容するが、フォーカス変更、
//! アクティブ化、アニメーションなどの副作用は許容しない。

// 【補足】このファイルの役割:
// - エージェント用カーソルのオーバーレイ（透明な最前面ウィンドウ）を、操作対象アプリのウィンドウの
//   「すぐ上」に保つための共通インターフェース（トレイト = Java のインターフェースに相当）を定義する。
// - 実装は各 OS 側にある: platform-windows/src/overlay.rs の WinZOrderEnforcer、
//   platform-macos/src/cursor/overlay.rs の MacZOrderEnforcer、platform-linux/src/overlay.rs。
//   どれも描画ループの毎ティックで reassert(固定先のウィンドウ ID) を呼ぶ。
// - なぜ「常に最前面」にしないのか: ユーザーが別のウィンドウを前面に出したとき、そのウィンドウの
//   上にエージェントのカーソルが重なって邪魔にならないようにするため（対象ウィンドウの z+1 に留める）。
// - target の u64 は OS ごとのウィンドウ ID（PinAbove コマンドで指定される）。

/// Keeps the overlay window at z+1 of `target`.
///
/// See the [module-level docs](self) for the full behavioural contract.
///
/// The trait is deliberately not `Send + 'static` — each platform's
/// enforcer is owned by exactly one thread (the overlay render thread)
/// and can borrow platform handles (e.g. the X11 `Connection`) that
/// aren't easily made `'static`. Cross-thread setup is handled by each
/// platform's own static / `OnceLock`.
///
/// オーバーレイウィンドウを `target` の重なり順の一つ上（z+1）に保つ。
///
/// 詳しい動作の契約は[モジュールの説明](self)を参照。
///
/// このトレイトには意図的に
/// `Send + 'static` を要求しない。各プラットフォームの実装は専用の描画スレッド一つだけが所有し、`'static`
/// としにくいネイティブハンドル（X11 の `Connection`
/// など）を借用できる。スレッド間の初期設定は
/// 各プラットフォームの static または `OnceLock` が担当する。
pub trait ZOrderEnforcer {
    /// Re-pin the overlay so it sits just above `target` (or at the top
    /// of the non-topmost band when `target` is `None`).
    ///
    /// Called from the platform render thread on every tick.
    ///
    /// オーバーレイを `target` の直上に固定し直す。`target` が `None` なら、
    /// 「常に手前に表示」ではない通常のウィンドウ層の最上部に置く。
    ///
    /// プラットフォームの描画スレッドがティックごとに呼ぶ。
    fn reassert(&self, target: Option<u64>);
}
