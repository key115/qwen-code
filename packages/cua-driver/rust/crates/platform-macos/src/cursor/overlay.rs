//! macOS agent-cursor overlay — transparent click-through NSWindow.
//!
//! ## Architecture
//!
//! The MCP/tokio server runs on a **background thread** (spawned in
//! `cua-driver/src/main.rs`).  AppKit MUST run on the **main thread**.
//! The two sides communicate through a global lock-free channel:
//!
//! - MCP tool calls → `send_command(OverlayCommand)` → `CMD_TX` (SyncSender)
//! - main thread → `run_on_main_thread()` → drains `CMD_RX` every frame
//!
//! The render loop uses a GCD background thread at ~60 fps.  Each tick it
//! renders the animation state into a `tiny_skia::Pixmap`, converts to a
//! `CGImage`, and dispatches `CALayer.setContents` back to the main queue.
//!
//! ## Coordinate system
//!
//! All coordinates are **screen points** with the **top-left origin**
//! (matching `OverlayCommand::MoveTo` and AX element coordinates).  The
//! NSWindow covers `NSScreen.mainScreen.frame` which AppKit places with
//! a bottom-left origin, so we flip Y when drawing into the Pixmap.
//!
//! ## Cross-platform note (2026-05 dedup audit)
//!
//! Animation state + render pipeline live in `cursor_overlay::render_state`
//! (`RenderStateCore`, `tick_swift_constants`, `apply_command_base`,
//! `render_frame`).  macOS uses the hardcoded Swift reference constants
//! (peakSpeed=900, springK=400, overshoot=0.8) and the sentinel-snap
//! variants of MoveTo / ClickPulse — see the wrapper around
//! `apply_command_base` below.
//!
//! macOS のエージェントカーソルを、クリックが背後に届く透明な NSWindow に描画する。
//!
//! ## 構成
//!
//! MCP／tokio サーバーは cua-driver/src/main.rs が起動するバックグラウンドスレッドで動く。
//! 一方、AppKit は必ずメインスレッドで実行する。
//! 両者はグローバルなロックフリーチャネルを介してやり取りする。
//!
//! - MCP の各ツールは send_command で OverlayCommand を CMD_TX（SyncSender）へ送る。
//! - メインスレッドでは run_on_main_thread() を呼び、フレームごとに CMD_RX のコマンドを読み切る。
//!
//! 描画ループは GCD のバックグラウンドスレッドで約 60 fps で動く。
//! 更新ごとにアニメーション状態を tiny_skia::Pixmap に描き、
//! CGImage に変換し、CALayer.setContents での反映はメインキューに送る。
//!
//! ## 座標系
//!
//! 座標の単位はすべて画面上のポイントで、OverlayCommand::MoveTo や AX 要素と同じ左上原点を使う。
//! NSWindow は NSScreen.mainScreen.frame を覆うが、AppKit の
//! 原点は左下にあるため、Pixmap への描画時に Y 軸を反転する。
//!
//! ## プラットフォーム間での共通化（2026 年 5 月の重複調査）
//!
//! アニメーション状態と描画処理は cursor_overlay::render_state の RenderStateCore、
//! tick_swift_constants、apply_command_base、render_frame にある。
//! macOS は Swift 参照実装の固定値（peakSpeed=900、springK=400、overshoot=0.8）を
//! 用い、MoveTo と ClickPulse は座標が番兵値なら瞬時に位置を合わせる。
//! 下の apply_command_base を呼ぶ箇所を参照。

// 【補足】このファイルの役割:
// - エージェントの操作位置を示す「仮想カーソル」を、画面全体を覆う透明・クリック透過の
//   NSWindow に描画する macOS 実装。セッションごとに別のカーソル（色・ラベル付き）を持てる。
// - 主な呼び出し元:
//   - crates/platform-macos/src/lib.rs: 起動時に init() と start_on_main_thread() を呼ぶ
//   - tools/click.rs・move_cursor.rs・drag.rs・type_text.rs 等: 操作前に animate_cursor_to() で
//     カーソルを目的地まで動かし、到着を await してから実際のクリック等を行う
//   - tools/mod.rs: session_end フックで remove_cursor() を呼ぶ
//   - pip/mod.rs: initialize_appkit_on_main_thread() / run_appkit_main_loop() を再利用
// - スレッド構成（重要）: 呼び出し側（tokio のスレッド）→ send_command() → チャネル →
//   描画スレッド（render_loop）がアニメーションを計算して画像化 → メインスレッドへ dispatch して
//   CALayer に反映。AppKit の UI 操作はメインスレッドでしか行えないため、このような分担になっている。
// - アニメーション計算そのものは共通クレート cursor_overlay（crates/cursor-overlay）にあり、
//   ここは macOS 固有のウィンドウ管理・重なり順（z-order）・画像変換を担当する。

use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use cursor_overlay::{
    CursorConfig, CursorKey, FocusRect, KeyedOverlayCommand, MotionConfig, OverlayCommand,
    OverlayMsg, RenderStateCore, ZOrderEnforcer,
};
use indexmap::IndexMap;

// ── Arrival-signal channels (one waiter slot per cursor key) ──────────────
//
// Each session's `animate_cursor_to` registers an arrival oneshot keyed by its
// own cursor key. A new animation only supersedes the SAME key's prior waiter,
// so concurrent sessions never cross-cancel each other's arrivals.
// 到着通知のチャネル（カーソルキーごとに待機者 1 件）
//
// セッションごとに animate_cursor_to が自分のカーソルキーを使って一度限りの到着通知を登録する。
// 新しいアニメーションが置き換えるのは同じキーの以前の待機者だけ
// なので、並行するセッションの通知を取り消すことはない。

// 【補足】カーソルキー → 到着通知の送信側（oneshot::Sender）の表。animate_cursor_to() が登録し、
// 描画スレッドが経路終了時に arrival_fire() で通知する。oneshot は「1 回だけ値を送れる」チャネルで、
// Java の CompletableFuture を完了させるイメージに近い。
static ARRIVAL_TX: Mutex<Option<HashMap<CursorKey, tokio::sync::oneshot::Sender<()>>>> =
    Mutex::new(None);

fn arrival_register(key: CursorKey, tx: tokio::sync::oneshot::Sender<()>) {
    let mut guard = ARRIVAL_TX.lock().unwrap();
    let map = guard.get_or_insert_with(HashMap::new);
    // Cancel only the same key's previous waiter (superseded by new animation).
    // 新しいアニメーションで置き換えられる、同じキーの前の待機者だけを取り消す。
    if let Some(old_tx) = map.insert(key, tx) {
        let _ = old_tx.send(());
    }
}

fn arrival_fire(key: &CursorKey) {
    if let Ok(mut guard) = ARRIVAL_TX.lock() {
        if let Some(map) = guard.as_mut() {
            if let Some(tx) = map.remove(key) {
                let _ = tx.send(());
            }
        }
    }
}

// ── Global overlay state ──────────────────────────────────────────────────
// オーバーレイ全体の状態

// 【補足】以下はプロセス全体で共有するグローバル状態:
// - CMD_TX / CMD_RX_CELL: ツール側 → 描画スレッドへのコマンドチャネル（容量 4096 の同期チャネル）
// - RENDER: 全カーソルの描画状態（RenderMap）。描画スレッドとツール側の双方が Mutex 越しに触る
// - STARTED: オーバーレイ（ウィンドウと描画スレッド）が起動済みか
// - APPKIT_READY: NSApplication の初期化が済んでいるか
// OverlayEnvelope は通常のコマンドと、「ここまでの描画反映が終わったら知らせて」という
// Flush 要求を同じチャネルで順序どおりに運ぶための包み（enum）。
type FlushSender = tokio::sync::oneshot::Sender<Result<(), String>>;

enum OverlayEnvelope {
    Command(OverlayMsg),
    Flush(FlushSender),
}

static CMD_TX: OnceLock<std::sync::mpsc::SyncSender<OverlayEnvelope>> = OnceLock::new();
// Single-consumer slot; receiver is moved into run_on_main_thread().
// 受信側は一つだけ。
// run_on_main_thread() に移して使う。
static CMD_RX_CELL: Mutex<Option<std::sync::mpsc::Receiver<OverlayEnvelope>>> = Mutex::new(None);
static RENDER: Mutex<Option<RenderMap>> = Mutex::new(None);
static STARTED: AtomicBool = AtomicBool::new(false);
static APPKIT_READY: AtomicBool = AtomicBool::new(false);

/// The keyed, insertion-ordered collection of owned cursors that the render
/// loop composites every frame. Insertion order = stable z-order (later keys
/// paint on top). `win_w` / `win_h` are screen-global, hoisted out of the
/// per-cursor `RenderState` (written once in `run_appkit`).
///
/// 描画ループで毎フレーム合成するカーソルをキー別に、挿入順で保持する。
/// 後に追加したカーソルほど上に描くので重なり順を安定させられる。
/// win_w と win_h は画面全体で共通であり、各カーソルの
/// RenderState からここへ移して run_appkit で一度だけ設定する。
struct RenderMap {
    cursors: IndexMap<CursorKey, RenderState>,
    win_w: f64,
    win_h: f64,
    /// `NSScreen.backingScaleFactor` of the screen the overlay window sits on.
    /// 1.0 on a non-retina display, 2.0 on a typical retina Mac. Drives the
    /// physical-pixel pixmap sizing + `paint_cursor` `backing_scale` so the
    /// rendered cursor is crisp at native resolution instead of being
    /// bilinear-upsampled by Core Animation from a logical-pixel buffer.
    ///
    /// オーバーレイウィンドウのある画面の NSScreen.backingScaleFactor。
    /// 非 Retina では 1.0、一般的な Retina Mac では 2.0。
    /// これを pixmap の物理ピクセル寸法と paint_cursor の backing_scale に使い、
    /// 論理ピクセル大の画像を Core Animation がバイリニア補間で拡大するのを避ける。
    /// カーソルをディスプレイ本来の解像度で鮮明に描ける。
    backing_scale: f64,
    /// Frozen launch-time config used as the template for lazily-created cursors.
    ///
    /// 起動時の設定を変更せずに保持し、その後必要に応じて作るカーソルのひな型にする。
    template: CursorConfig,
    /// Render-side tombstone of ended session cursor keys. A `Cmd`
    /// for a key in here is dropped WITHOUT get-or-create, so an in-flight
    /// click/move from another task that lands AFTER the owning session's
    /// `Remove` can never resurrect the just-removed cursor (the ghost-cursor
    /// resurrection race). An explicit owner-checked `start_session` revival
    /// clears this tombstone before the cursor is reused. "default" is never
    /// tombstoned.
    ///
    /// 終了したセッションのカーソルキーを描画側に記録する。
    /// 該当する Cmd はカーソルを取得・作成せず破棄するので、別タスクで進行中だったクリックや移動が
    /// 所有セッションの Remove より後に届いても、削除したカーソルは再出現しない。
    /// 所有者を確認した明示的な start_session でセッションを復活させると、再利用の前に記録を消す。
    /// default は終了扱いにしない。
    ended: std::collections::HashSet<CursorKey>,
}

/// Build the `RenderState` for a lazily-created session cursor from the
/// process launch template.
///
/// 必要になってから作るセッションカーソルの RenderState を、プロセス起動時の設定から組み立てる。
fn render_state_for_key(template: &CursorConfig, key: &str) -> RenderState {
    let mut config = template.clone();
    config.cursor_id = key.to_owned();
    RenderState::new(config)
}

/// Apply one inbound [`OverlayMsg`] to the render map (drain step). Factored
/// out as a pure function so the per-session ownership + removal lifecycle is
/// unit-testable without AppKit.
///
/// Returns the resolved cursor key for a `Cmd` (so the caller can track the
/// last-active key for z-order pinning); `None` for a lifecycle message.
///
/// 受信した OverlayMsg を 1 件取り出して描画マップに適用する。
/// AppKit を使わずにセッションごとの所有関係と削除の流れを
/// 単体テストできるよう、処理を独立した関数に分けている。
///
/// Cmd では解決したカーソルキーを返す。
/// 呼び出し元は最後に操作したキーを記録し、重なり順の固定先に使える。
/// ライフサイクル管理のメッセージなら None を返す。
fn apply_msg(map: &mut RenderMap, msg: OverlayMsg) -> Option<CursorKey> {
    match msg {
        OverlayMsg::Remove(key) => {
            // The "default" cursor backs the anonymous / one-shot path and
            // must survive every session_end + the daemon lifetime.
            // default カーソルは匿名・単発の実行に使う。
            // どのセッションの終了時にも削除せず、デーモンの存続中は保持する。
            if key != "default" {
                map.cursors.shift_remove(&key);
                if let Ok(mut guard) = ARRIVAL_TX.lock() {
                    if let Some(m) = guard.as_mut() {
                        m.remove(&key);
                    }
                }
                // Tombstone the key so a late in-flight Cmd from another task
                // (an animate/click racing the owning session's death) cannot
                // re-create the just-removed cursor. Never tombstone "default".
                // 終了済みのキーとして記録する。
                // セッションの終了と競合した別タスクのアニメーションやクリック
                // の Cmd が遅れて届いても、削除直後のカーソルを作り直さない。
                // default は終了済みにしない。
                map.ended.insert(key);
            }
            None
        }
        OverlayMsg::Revive(key) => {
            if key != "default" {
                map.ended.remove(&key);
            }
            None
        }
        OverlayMsg::Cmd(KeyedOverlayCommand { key, cmd }) => {
            // Drop a command for an already-ended session WITHOUT get-or-create
            // — this is the resurrection guard. Without it, a ClickPulse/MoveTo
            // landing after Remove would re-insert (and re-leak) the cursor.
            // 終了したセッションのコマンドは、カーソルを取得・作成する前に捨てる。
            // この確認がなければ、Remove の後に届いた ClickPulse や MoveTo が
            // カーソルを再登録し、回収されずに残してしまう。
            if map.ended.contains(&key) {
                return None;
            }
            let template = map.template.clone();
            let k = key.clone();
            let rs = map
                .cursors
                .entry(key)
                .or_insert_with(|| render_state_for_key(&template, &k));
            rs.apply_command(cmd);
            Some(k)
        }
    }
}

// 【補足】チャネルから取り出した 1 件を処理する。Command は apply_msg() に渡し、
// Flush は送信側を flushes に溜めておく。溜めた Flush は、そのフレームの画像が
// メインスレッドで CALayer に反映された後に完了通知される（dispatch_set_layer_contents）。
fn apply_envelope(
    map: &mut RenderMap,
    message: OverlayEnvelope,
    flushes: &mut Vec<FlushSender>,
) -> Option<CursorKey> {
    match message {
        OverlayEnvelope::Command(message) => apply_msg(map, message),
        OverlayEnvelope::Flush(sender) => {
            flushes.push(sender);
            None
        }
    }
}

/// Initialise global overlay state (call once, before run_on_main_thread).
///
/// オーバーレイ全体の状態を初期化する。
/// run_on_main_thread より前に一度だけ呼ぶ。
pub fn init(cfg: CursorConfig) {
    static INITIALIZED: OnceLock<()> = OnceLock::new();
    INITIALIZED.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::sync_channel(4096);
        CMD_TX
            .set(tx)
            .expect("cursor overlay sender is initialized exactly once");
        *CMD_RX_CELL.lock().unwrap() = Some(rx);
        *ARRIVAL_TX.lock().unwrap() = Some(HashMap::new());
        let mut cursors = IndexMap::new();
        cursors.insert("default".to_owned(), RenderState::new(cfg.clone()));
        *RENDER.lock().unwrap() = Some(RenderMap {
            cursors,
            win_w: 0.0,
            win_h: 0.0,
            backing_scale: 1.0, // overwritten in run_appkit() once the NSScreen is known
            // NSScreen が判明したら run_appkit() で実際の倍率に更新する。
            template: cfg,
            ended: std::collections::HashSet::new(),
        });
    });
    // 【補足】core 側（プラットフォーム非依存のコード）が発行するカーソルイベント
    // （セッションラベル設定、操作の開始/終了、テーマ選択）を受け取り、
    // OverlayCommand に変換して send_command() でこのオーバーレイへ流すコールバックを登録する。
    // これにより core はこのファイルに直接依存せずにカーソル表示を操作できる。
    cua_driver_core::cursor_events::install_cursor_event_sink(std::sync::Arc::new(
        |event: cua_driver_core::cursor_events::CursorEvent| {
            use cua_driver_core::cursor_events::{CursorEvent, CursorEventPhase};
            let (session, cmd) = match event {
                CursorEvent::SetSessionLabel { session, label } => {
                    (session, OverlayCommand::SetSessionLabel(label))
                }
                CursorEvent::Action {
                    session,
                    phase: CursorEventPhase::Begin,
                    semantics,
                } => (
                    session,
                    OverlayCommand::BeginAction {
                        action: semantics.action,
                        delivery: semantics.delivery,
                        target: semantics.target,
                    },
                ),
                CursorEvent::Action {
                    session,
                    phase: CursorEventPhase::End,
                    semantics,
                } => (session, OverlayCommand::EndAction(semantics.action)),
                CursorEvent::SelectTheme { session, selection } => (
                    session,
                    OverlayCommand::SetTheme {
                        theme_id: selection.theme_id,
                        reduced_motion: selection.reduced_motion,
                    },
                ),
            };
            send_command(session, cmd);
        },
    ));
}

/// Send a keyed command from any thread (MCP tool, etc.).  Non-blocking; drops
/// if the channel is full (old commands are less important than new ones).
///
/// MCP ツールなど任意のスレッドからキー付きコマンドを送る。
/// 送信はブロックせず、チャネルが満杯なら破棄する。
/// 新しいコマンドほど重要になるため。
pub fn send_command(key: CursorKey, cmd: OverlayCommand) {
    // Empty key is the explicit no-cursor sentinel for direct platform calls
    // that bypass lifecycle dispatch.
    // ライフサイクル管理のディスパッチを通さずにプラットフォームを
    // 直接呼ぶ場合は、空のキーで「カーソルなし」を明示する。
    if key.is_empty() {
        return;
    }
    // 【補足】try_send は満杯なら即座に失敗して戻る（ブロックしない）。結果は意図的に捨てる。
    // init() 前（CMD_TX 未設定）なら何もしない。
    if let Some(tx) = CMD_TX.get() {
        let _ = tx.try_send(OverlayEnvelope::Command(OverlayMsg::Cmd(
            KeyedOverlayCommand { key, cmd },
        )));
    }
}

/// Convenience for callsites not yet threaded with a session key: drives the
/// seeded `"default"` cursor (the anonymous / one-shot identity).
///
/// セッションキーをまだ受け渡していない呼び出し元向け。
/// 初期登録した匿名・単発用の default カーソルを操作する。
pub fn send_command_default(cmd: OverlayCommand) {
    send_command("default".to_owned(), cmd);
}

/// Truthful render acknowledgement for lifecycle inspection. This never falls
/// back to the seeded default cursor: an absent, off-screen, disabled, or
/// idle-faded session cursor is not reported as visible.
///
/// ライフサイクル検査で、対象セッションの実際の描画状態を確認する。
/// 既定カーソルにはフォールバックしない。
/// 対象が存在しない、画面外にある、無効になっている、または
/// アイドル時のフェードで消えていれば、表示中とは報告しない。
pub fn is_visible_for_session(key: &str) -> bool {
    RENDER
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .as_ref()
                .and_then(|map| map.cursors.get(key))
                .map(cursor_is_externally_visible)
        })
        .unwrap_or(false)
}

/// Snapshot the exact session's rendered state without advancing its animation.
///
/// アニメーションの時間を進めずに、指定したセッション自身の描画状態を取得する。
pub fn preview_cursor(key: &str) -> Option<RenderStateCore> {
    RENDER
        .lock()
        .ok()?
        .as_ref()?
        .cursors
        .get(key)
        .map(|state| state.core.clone())
}

/// Remove a session's owned cursor from the render collection (fired from the
/// `session_end` hook). The `"default"` key is guarded against removal on the
/// render side, so this is a no-op for it; removing an absent key (anonymous
/// session that never created a cursor) is a harmless no-op.
///
/// session_end フックから呼び、セッションが所有するカーソルを描画対象から除く。
/// default の削除は描画側で防ぐので何も起きない。
/// カーソルを作らなかった匿名セッションなど、存在しないキーを削除しても問題はない。
pub fn remove_cursor(key: CursorKey) {
    if key.is_empty() {
        return;
    }
    // Teardown must survive a full best-effort animation queue.
    // アニメーション用のキューが満杯でコマンドが入り切らなくても、終了処理は確実に実行する必要がある。
    // 【補足】削除は「RENDER に直接適用」と「チャネル経由の Remove 送信」の両方を行う。
    // 直接適用でキューが満杯でも確実に消し、チャネル経由の Remove は、キュー内でこれより前に
    // 並んでいる同じキーのコマンドが処理された後に終了済み記録（tombstone）を確実に効かせるため【推測】。
    if let Some(map) = RENDER.lock().unwrap().as_mut() {
        apply_msg(map, OverlayMsg::Remove(key.clone()));
    }
    if let Some(tx) = CMD_TX.get() {
        let _ = tx.try_send(OverlayEnvelope::Command(OverlayMsg::Remove(key)));
    }
}

/// Clear the render-side tombstone after a successful explicit session
/// revival. Cursor recreation remains lazy until the next render command.
///
/// 明示的なセッションの復活に成功したら、描画側に残していた終了済み記録を消す。
/// カーソル自体は次の描画コマンドが来たときに作り直す。
pub fn revive_cursor(key: CursorKey) {
    if key.is_empty() {
        return;
    }
    if let Some(tx) = CMD_TX.get() {
        let _ = tx.try_send(OverlayEnvelope::Command(OverlayMsg::Revive(key)));
    }
}

/// Return a snapshot of a cursor's current motion config (for use by
/// set_agent_cursor_motion to apply partial overrides without losing other
/// knobs). Reads the motion of the cursor `key`, falling back to the
/// `"default"` cursor's motion when that key has no own entry yet (e.g. a
/// session whose first motion call precedes any move/enable).
///
/// カーソルの現在の動作設定を取得する。
/// set_agent_cursor_motion はこの値を使い、ほかの項目を失わず指定分だけ上書きする。
/// key 固有の項目がまだない場合、たとえば移動や有効化よりも先に
/// 動作設定を呼び出したセッションでは、default カーソルの設定を使う。
pub fn current_motion(key: &str) -> MotionConfig {
    let guard = RENDER.lock().unwrap();
    let Some(map) = guard.as_ref() else {
        return MotionConfig::default();
    };
    map.cursors
        .get(key)
        .or_else(|| map.cursors.get("default"))
        .map(|rs| rs.core.motion.clone())
        .unwrap_or_default()
}

/// Return the render-owned theme and semantic playback state for one cursor.
///
/// 指定したカーソルについて、描画側が保持するテーマと、
/// 操作の種類に応じたアニメーションの再生状態を返す。
pub fn current_theme_state(
    key: &str,
) -> Option<(
    String,
    String,
    String,
    Option<String>,
    cursor_overlay::CursorVisualState,
)> {
    let guard = RENDER.lock().unwrap();
    let map = guard.as_ref()?;
    let state = map
        .cursors
        .get(key)
        .or_else(|| map.cursors.get("default"))?;
    let (id, version, profile, fallback) = state.core.active_theme_metadata();
    Some((id, version, profile, fallback, state.core.visual.clone()))
}

/// Seed a brand-new (sentinel-positioned) cursor at an on-screen start point
/// offset up-left of `(target_x, target_y)` so the immediately-following
/// `MoveTo` glides INTO the target instead of silently snapping. Without this,
/// a cursor's very first action (common on a pure-AX run — launch app, AX-press
/// a button) produces no visible motion: `animate_cursor_to` early-returned at
/// the sentinel and only `ClickPulse` snapped a static arrow, which is easy to
/// miss. See the AX-no-glide report.
///
/// No-op when the cursor is already on-screen (pos.0 > -50.0) or absent. The
/// seed is clamped to the main screen frame so it never starts off-display.
/// Returns true if a seed was applied (i.e. the cursor was at the sentinel and
/// is now primed to glide).
///
/// 作成直後で座標が番兵値のカーソルを、(target_x, target_y) の左上にずらした画面内の開始点へ置く。
/// 直後の MoveTo は瞬間移動せず、目的地まで滑らかに動ける。
/// 従来は AX だけの実行でアプリを起動してボタンを押すなど、最初の操作時に animate_cursor_to が
/// 番兵値を見てすぐ戻り、ClickPulse で静止した矢印が表示されるだけだったので見落としやすかった。
/// AX-no-glide の報告を参照。
///
/// すでに画面内にある場合（pos.0 > -50.0）や対象が存在しない場合は何もしない。
/// 開始点をメイン画面の範囲に収め、画面外から始まらないようにする。
/// 番兵座標にあったカーソルに開始点を設定し、移動を始められる状態になったときは真を返す。
fn seed_start_if_sentinel(key: &CursorKey, target_x: f64, target_y: f64) -> bool {
    let mut guard = RENDER.lock().unwrap();
    let Some(map) = guard.as_mut() else {
        return false;
    };
    seed_start_in_map(map, key, target_x, target_y)
}

/// Pure seed step operating on a borrowed [`RenderMap`] — factored out of
/// `seed_start_if_sentinel` so the get-or-create + clamp logic is unit-testable
/// without the global `RENDER` static or AppKit.
///
/// 借用した RenderMap に対して開始点を設定する独立した処理。
/// グローバルの RENDER や AppKit を使わず、必要に応じたカーソルの作成と
/// 画面内への座標制限をテストできるよう、seed_start_if_sentinel から切り出した。
fn seed_start_in_map(map: &mut RenderMap, key: &CursorKey, target_x: f64, target_y: f64) -> bool {
    // Offset the start up-left of the target so the Dubins path has room to
    // curve in; 140pt is enough to read as motion at 900pt/s peak speed.
    // Dubins 曲線で目的地へ回り込む余地ができるよう、開始点を左上にずらす。
    // 最高速度 900 pt/s でも 140 pt の距離があれば移動を目で確認できる。
    const SEED_OFFSET: f64 = 140.0;
    let (win_w, win_h) = (map.win_w, map.win_h);
    // Respect the resurrection guard: never seed (and thus re-create) a cursor
    // whose session already ended.
    // 終了したセッションのカーソルは、開始位置の設定でも再作成してはならない。
    if map.ended.contains(key) {
        return false;
    }
    // Get-or-create the cursor so the very first AX action seeds + glides even
    // when the lazy render-thread creation hasn't drained the PinAbove yet
    // (the render loop's drain would otherwise win the race and the seed read
    // an absent cursor). Mirrors apply_msg's entry().or_insert_with.
    // カーソルがなければここで作る。
    // 描画スレッドがまだ PinAbove をキューから取得していなくても、
    // 最初の AX 操作で開始位置を設定してから滑らかに移動できる。
    // 作成を描画ループだけに任せると、競合の結果、開始位置を
    // 設定した時点ではカーソルが見つからないことがある。
    // apply_msg の entry().or_insert_with と同じ処理。
    let template = map.template.clone();
    let k = key.clone();
    let rs = map
        .cursors
        .entry(key.clone())
        .or_insert_with(|| render_state_for_key(&template, &k));
    if !(rs.core.cfg.enabled && rs.core.pos.0 < -50.0) {
        return false;
    }
    let mut sx = target_x - SEED_OFFSET;
    let mut sy = target_y - SEED_OFFSET;
    // Clamp into the screen frame when we know it (win_w/h are 0 until the
    // AppKit window is up; in that headless case the unclamped seed is still
    // on-screen-by-construction for any realistic target).
    // 画面寸法が判明していれば、開始点を画面内に収める。
    // AppKit のウィンドウを作るまでは win_w/h は 0 だが、ヘッドレス環境でも
    // 通常の対象座標なら、範囲を制限する前の開始点は計算上すでに画面内にある。
    if win_w > 0.0 && win_h > 0.0 {
        sx = sx.clamp(2.0, win_w - 2.0);
        sy = sy.clamp(2.0, win_h - 2.0);
        // If clamping collapsed the seed onto the target (target in a corner),
        // nudge it the other way so there is still a visible glide distance.
        // 対象が画面の隅にあって、範囲を制限した開始点と目的地が一致した
        // ときは、反対方向に少しずらして見えるだけの移動距離を確保する。
        if (sx - target_x).abs() < 8.0 && (sy - target_y).abs() < 8.0 {
            sx = (target_x + SEED_OFFSET).min(win_w - 2.0);
            sy = (target_y + SEED_OFFSET).min(win_h - 2.0);
        }
    }
    rs.core.pos = (sx, sy);
    true
}

/// Animate the overlay cursor to `(x, y)` and suspend until the Dubins path
/// completes and the spring overshoot begins.
///
/// Mirrors Swift's `AgentCursor.shared.animateAndWait(to:)`.
/// Returns immediately (no animation) only when the overlay is disabled for
/// this cursor. A brand-new cursor still at the off-screen sentinel is first
/// seeded on-screen via [`seed_start_if_sentinel`] so its FIRST action glides
/// in (it previously snapped silently via `ClickPulse`, invisible on a pure-AX
/// run).
///
/// オーバーレイカーソルを (x, y) まで動かし、Dubins 曲線の
/// 経路を終えてばねのオーバーシュートが始まるまで待つ。
///
/// Swift の AgentCursor.shared.animateAndWait(to:) と同じ動作。
/// 対象カーソルのオーバーレイが無効なら、アニメーションを行わずすぐ戻る。
/// 作成直後で画面外にあるカーソルは seed_start_if_sentinel で
/// 先に画面内へ置くため、最初の操作から滑らかに移動する。
/// 以前は ClickPulse によって即座に位置が変わるだけで、AX のみの実行では動きが見えなかった。
// 【補足】処理の流れ:
// 1. 番兵座標（画面外）にある新規カーソルなら、目的地の左上に開始点を置く
// 2. カーソルが有効かつ画面内にあるか確認（無効ならすぐ戻る）
// 3. oneshot チャネルを作って送信側を ARRIVAL_TX に登録
// 4. MoveTo コマンドを送信
// 5. 描画スレッドが経路終了時に通知するまで await する（同じキーで新しいアニメーションが
//    始まった場合も古い待機者に通知されるので、永久に待ち続けることはない）
// 呼び出し元: tools/click.rs, tools/move_cursor.rs, browser/platform.rs など、操作の直前。
pub async fn animate_cursor_to(key: CursorKey, x: f64, y: f64) {
    // Empty key is the explicit no-cursor sentinel → nothing to animate.
    // 空のキーは明示的に「カーソルなし」を示すため、動かす対象がない。
    if key.is_empty() {
        return;
    }
    // Seed a sentinel cursor on-screen so the MoveTo below glides instead of
    // being short-circuited. After this the cursor's pos.0 > -50.0, so the
    // should-animate check passes on the first action just like later ones.
    // 番兵座標のカーソルを画面内に配置し、直後の MoveTo が省略されず滑らかに動くようにする。
    // 配置後は pos.0 > -50.0 になるため、最初の操作でも以後の
    // 操作と同じくアニメーションを開始する条件を満たす。
    seed_start_if_sentinel(&key, x, y);

    // Check whether animation should run for THIS cursor. A disabled cursor
    // never animates; an absent cursor (seed found nothing to prime) is skipped.
    // 指定のカーソルでアニメーションを行うかを調べる。
    // 無効なカーソルは動かさず、開始点を設定しようとして対象がなかった場合もスキップする。
    let should_animate = {
        let guard = RENDER.lock().unwrap();
        matches!(
            guard.as_ref().and_then(|m| m.cursors.get(&key)),
            Some(rs) if rs.core.cfg.enabled && rs.core.pos.0 > -50.0
        )
    };
    if !should_animate {
        return;
    }

    // Create a one-shot channel; store the sender (keyed) so the render thread
    // can fire it when this cursor's path finishes.
    // 一度だけ通知するチャネルを作り、送信側をカーソルキーごとに保存する。
    // 描画スレッドはこのカーソルの移動経路が完了したときに通知できる。
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    arrival_register(key.clone(), tx);

    // Send the MoveTo command (click offset applied inside apply_command).
    // MoveTo を送る。
    // クリックの位置補正は apply_command の中で適用する。
    send_command(
        key,
        OverlayCommand::MoveTo {
            x,
            y,
            // Arrive pointing upper-left (45°), matching the macOS system-cursor
            // convention and Swift reference (`endAngleDegrees: 45`).
            // 到着時は左上（45°）を向く。
            // macOS のシステムカーソルと Swift 参照実装の endAngleDegrees: 45 にそろえる。
            end_heading_radians: std::f64::consts::FRAC_PI_4,
        },
    );

    // Await arrival signal (fired from render thread when Dubins path ends).
    // 描画スレッドが Dubins 曲線の経路を終えたときに送る到着通知を待つ。
    let _ = rx.await;
}

// 【補足】オーバーレイが起動済みか。Acquire は Release で書かれた値と、それ以前の書き込みが
// 見えることを保証するメモリ順序（Java の volatile 読み取りに近い）。
pub fn is_started() -> bool {
    STARTED.load(Ordering::Acquire)
}

/// Complete only after queued cursor removals and earlier main-queue UI updates.
///
/// キューにあるカーソル削除と、それ以前にメインキューへ送った UI 更新が済んでから完了する。
pub async fn flush_on_main_thread() -> Result<(), String> {
    if !APPKIT_READY.load(Ordering::Acquire) {
        return Ok(());
    }
    // 【補足】描画スレッドが動いていればチャネル経由で Flush を送り、前に並んだコマンドの描画反映まで待つ。
    // 動いていなければメインキューに直接 flush を送る。queue.send() はチャネル満杯時にブロックしうるので
    // spawn_blocking で別スレッドに逃がしている（async 関数内でスレッドをブロックしないため）。
    let (sender, receiver) = tokio::sync::oneshot::channel();
    if is_started() {
        let queue = CMD_TX
            .get()
            .ok_or("cursor overlay sender is unavailable")?
            .clone();
        tokio::task::spawn_blocking(move || queue.send(OverlayEnvelope::Flush(sender)))
            .await
            .map_err(|error| format!("cursor flush enqueue failed: {error}"))?
            .map_err(|_| "cursor overlay render thread has stopped")?;
    } else {
        dispatch_flush(sender);
    }
    receiver
        .await
        .map_err(|_| "native UI flush was interrupted")?
}

// 【補足】NSApplication を初期化する。MainThreadMarker::new() はメインスレッド以外では None になり、
// エラーで戻る（型でメインスレッドを保証する objc2 の仕組み）。
// setActivationPolicy: 2 は Prohibited（Dock に出さず前面化もしない）、1 は Accessory
// （Dock に出ないがウィンドウは持てる）。起動直後のアクティブ化を禁止状態で消化してから
// Accessory に切り替え、ドライバーがユーザーの作業中アプリからフォーカスを奪わないようにしている。
// 呼び出し元: start_appkit()、pip/mod.rs。
pub fn initialize_appkit_on_main_thread() -> Result<(), String> {
    let _main =
        objc2_foundation::MainThreadMarker::new().ok_or("native UI requires the OS main thread")?;
    if !crate::session::has_graphic_access() {
        return Err("native UI requires a Window Server graphic session".into());
    }
    unsafe {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        #[link(name = "AppKit", kind = "framework")]
        extern "C" {
            static NSApp: *mut AnyObject;
        }
        if NSApp.is_null() {
            let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            let _: bool = msg_send![app, setActivationPolicy: 2i64];
            let _: () = msg_send![app, finishLaunching];
            // Consume launch activation while prohibited, preserving AX registration.
            // アクティブ化を禁止した状態で起動時のアクティブ化を処理し、AX の登録は維持する。
            pump_appkit_events(app, 0.0);
            let _: bool = msg_send![app, setActivationPolicy: 1i64];
        }
    }
    APPKIT_READY.store(true, Ordering::Release);
    Ok(())
}

// 【補足】AppKit のイベントを最大 32 件・約 2 ms だけ処理する。NSApplication.run() を使わず
// 自前のループで少しずつ回すことで、アプリが勝手に再アクティブ化されるのを避ける。
unsafe fn pump_appkit_events(app: *mut objc2::runtime::AnyObject, wait_seconds: f64) {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFRunLoopDefaultMode: *mut AnyObject;
        fn CFRunLoopRunInMode(mode: *mut AnyObject, seconds: f64, return_after_source: u8) -> i32;
    }
    CFRunLoopRunInMode(kCFRunLoopDefaultMode, wait_seconds, 1);
    let until: *mut AnyObject = msg_send![class!(NSDate), distantPast];
    let started = Instant::now();
    for _ in 0..32 {
        let event: *mut AnyObject = msg_send![app,
            nextEventMatchingMask: u64::MAX
            untilDate: until
            inMode: kCFRunLoopDefaultMode
            dequeue: objc2::runtime::Bool::YES
        ];
        if event.is_null() {
            break;
        }
        let _: () = msg_send![app, sendEvent: event];
        if started.elapsed() >= Duration::from_millis(2) {
            break;
        }
    }
    let _: () = msg_send![app, updateWindows];
}

// 【補足】メインスレッドで永久に AppKit のイベントを回し続ける（戻らない）。
// autoreleasepool で各周回の Objective-C 一時オブジェクトを解放する。
pub(crate) fn run_appkit_main_loop() {
    if initialize_appkit_on_main_thread().is_err() {
        return;
    }
    // NSApplication.run reactivates a standalone host after launch completion.
    // NSApplication.run は起動完了後にスタンドアロンのホストを再度アクティブ化する。
    loop {
        objc2::rc::autoreleasepool(|_| unsafe {
            let app: *mut objc2::runtime::AnyObject =
                objc2::msg_send![objc2::class!(NSApplication), sharedApplication];
            pump_appkit_events(app, 0.1);
        });
    }
}

/// Create the process-owned overlay without taking over the host's event loop.
///
/// ホストのイベントループを引き継がずに、プロセスが所有するオーバーレイを作る。
pub fn start_on_main_thread() -> Result<(), String> {
    let _main = objc2_foundation::MainThreadMarker::new()
        .ok_or("cursor overlay requires the OS main thread")?;
    if is_started() {
        return Ok(());
    }
    // sharedApplication aborts in a process without Window Server access.
    // Window Server にアクセスできないプロセスで sharedApplication を呼ぶと異常終了する。
    if !crate::session::has_graphic_access() {
        return Err("cursor overlay requires a Window Server graphic session".into());
    }
    if !RENDER
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|map| map.template.enabled)
    {
        return Err("cursor overlay is disabled or has not been initialized".into());
    }
    unsafe { start_appkit()? };
    STARTED.store(true, Ordering::Release);
    Ok(())
}

/// Run the standalone service's AppKit loop after starting its overlay.
///
/// スタンドアロンサービスでは、オーバーレイの起動後に AppKit のイベントループを実行する。
pub fn run_on_main_thread() {
    if let Err(error) = start_on_main_thread() {
        tracing::warn!(%error, "running without cursor overlay");
        loop {
            std::thread::park();
        }
    }
    run_appkit_main_loop();
}

// ── Animation / render state ──────────────────────────────────────────────
//
// The platform-agnostic fields + tick + apply_command + render pipeline live
// in `cursor_overlay::render_state` (2026-05 dedup audit). What stays here
// is the macOS-specific NSScreen window dimensions and the focus-rect
// overlay (a macOS-only post-arrival element highlight).
// アニメーションと描画の状態
//
// 共通のフィールド、tick、apply_command、描画処理は 2026 年 5 月の
// 重複調査で cursor_overlay::render_state にまとめた。
// ここでは macOS 固有の NSScreen のウィンドウ寸法と、到着後に
// 対象要素を強調する macOS 専用のフォーカス矩形を扱う。

struct RenderState {
    core: RenderStateCore,
    /// Focus-highlight rectangle `[x, y, w, h]` in screen coords; None = not shown.
    ///
    /// フォーカスを強調する矩形を画面座標の x、y、幅、高さで表す。
    /// None のときは表示しない。
    focus_rect: Option<[f64; 4]>,
    /// Fade progress for the focus rect: 0.0 = fully visible, 1.0 = gone.
    ///
    /// フォーカス矩形のフェードの進行度。
    /// 0.0 では完全に表示し、1.0 では消える。
    focus_rect_t: f64,
}

impl RenderState {
    fn new(cfg: CursorConfig) -> Self {
        RenderState {
            core: RenderStateCore::new(cfg),
            focus_rect: None,
            focus_rect_t: 1.0,
        }
    }

    /// Advance the animation by `dt`.  Uses the Swift reference constants
    /// (peakSpeed=900, springK=400, overshoot=0.8) — see
    /// [`RenderStateCore::tick_swift_constants`].  Returns true if an
    /// arrival signal should be fired (the path just ended).
    ///
    /// dt だけアニメーションを進める。
    /// RenderStateCore::tick_swift_constants にある Swift 参照実装の固定値（peakSpeed=900、
    /// springK=400、overshoot=0.8）を使い、経路がちょうど終了して到着通知が必要なときに真を返す。
    fn tick(&mut self, dt: f64) -> bool {
        let fire_arrival = self.core.tick_swift_constants(dt);

        // Advance focus-rect fade (fades out over ~600ms).  macOS-only —
        // the shared core has no focus_rect concept.
        // フォーカス矩形のフェードを進め、約 600 ms で消す。
        // macOS 専用の機能で、共通のコアは focus_rect を扱わない。
        if self.focus_rect.is_some() {
            self.focus_rect_t = (self.focus_rect_t + dt / 0.6).min(1.0);
            if self.focus_rect_t >= 1.0 {
                self.focus_rect = None;
                self.focus_rect_t = 1.0;
            }
        }

        fire_arrival
    }

    fn apply_command(&mut self, cmd: OverlayCommand) {
        // macOS uses the sentinel-snap variants of MoveTo / ClickPulse:
        //   - MoveTo only snaps `self.pos` if the cursor is still at the
        //     off-screen sentinel `(-200, -200)` (otherwise the path starts
        //     from the current position so the animation is continuous).
        //   - ClickPulse only updates `self.pos` if the cursor is still at
        //     the sentinel (otherwise the animation already landed it there).
        // macOS の MoveTo と ClickPulse は、座標が番兵値かどうかで位置の設定を切り替える。
        // - MoveTo は、まだ画面外の番兵座標 (-200, -200) にいるときだけ self.pos を即座に合わせる。
        //   それ以外は現在位置から経路を始め、アニメーションが途切れず続くようにする。
        // - ClickPulse も、番兵座標にいる場合だけ self.pos を更新する。
        //   それ以外ならアニメーションがすでに目的地まで運んでいる。
        match cmd {
            OverlayCommand::ShowFocusRect(rect) => {
                self.focus_rect = rect;
                self.focus_rect_t = 0.0; // reset fade to fully visible
                                         // フェードをリセットし、矩形を完全に表示する。
            }
            other => {
                let _ = self.core.apply_command_base(other, true, true);
            }
        }
    }

    /// True while the render loop must wake at frame cadence because the next
    /// tick can change pixels. A brand-new sentinel cursor is deliberately
    /// quiescent, so `serve` with no agent activity can block on the command
    /// channel instead of compositing an empty fullscreen pixmap at 60fps.
    ///
    /// 次の更新でピクセルが変わり得るため、描画ループをフレーム周期で起こす必要がある間は真。
    /// 作成直後で座標が番兵値のカーソルは静止扱いとする。
    /// エージェントが何もしていない serve は、毎秒 60 回空の
    /// 全画面 pixmap を合成せずにコマンドチャネルで待機できる。
    fn needs_frame_tick(&self) -> bool {
        self.core.path.is_some()
            || self.core.spring.is_some()
            || self.core.click_t.is_some()
            || self.focus_rect.is_some()
            || self.core.session_badge_needs_frame_tick()
            || (self.core.motion.idle_hide_ms > 0.0
                && self.core.visible
                && self.core.pos.0 >= -100.0
                && self.core.idle_alpha >= 0.004)
    }
}

// 【補足】どれか 1 つでもアニメーション中のカーソルがあれば、描画ループを 60 fps で回す必要がある。
fn render_map_needs_frame_tick(map: &RenderMap) -> bool {
    map.cursors.values().any(RenderState::needs_frame_tick)
}

// ── AppKit / CGImage plumbing ─────────────────────────────────────────────
// AppKit と CGImage の描画処理

// 【補足】オーバーレイウィンドウを作って描画スレッドを起動する（メインスレッド専用）。
// 手順: AppKit 初期化 → メイン画面のサイズと倍率取得 → 透明・クリック透過の NSWindow 作成 →
// レイヤー設定 → RenderMap に画面サイズを記録 → 受信側を取り出して描画スレッドを起動。
// 呼び出し元: start_on_main_thread()。
unsafe fn start_appkit() -> Result<(), String> {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use objc2_foundation::NSRect;

    initialize_appkit_on_main_thread()?;

    // ---- Main screen frame ----
    // メイン画面のフレーム
    let main_screen: *mut AnyObject = msg_send![class!(NSScreen), mainScreen];
    if main_screen.is_null() {
        return Err("cursor overlay has no available screen".into());
    }
    let screen_frame: NSRect = msg_send![main_screen, frame];
    let win_w = screen_frame.size.width;
    let win_h = screen_frame.size.height;
    // NSScreen.backingScaleFactor is the most direct source of truth — it's
    // what AppKit will use for the layer's native backing surface anyway.
    // Fall back to the CG estimator (current-mode pixels ÷ points) when
    // the AppKit call returns a non-positive value, since downstream paint
    // math divides by this and a 0.0 would zero out the cursor.
    // NSScreen.backingScaleFactor は AppKit がレイヤーの
    // 実際の描画面に使う倍率そのもので、最も直接的な情報源。
    // AppKit が 0 以下を返した場合は、現在のモードのピクセル数を
    // ポイント数で割った Core Graphics の推定値を使う。
    // 後続の描画計算がこの倍率で割るため、0.0 のままではカーソルが表示されなくなる。
    let mut backing_scale: f64 = msg_send![main_screen, backingScaleFactor];
    if backing_scale.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater) {
        use core_graphics::display::CGMainDisplayID;
        let display_id = CGMainDisplayID();
        backing_scale = crate::tools::get_screen_size::get_backing_scale(display_id);
        if backing_scale.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater) {
            backing_scale = 1.0;
        }
    }

    // ---- NSWindow: single alloc + initWithContentRect:... ----
    // NSWindow を一度だけ割り当て、initWithContentRect:… で初期化する。
    let win: *mut AnyObject = {
        let allocated: *mut AnyObject = msg_send![class!(NSWindow), alloc];
        // NSWindowStyleMaskBorderless = 0
        // NSBackingStoreBuffered = 2
        // 枠なしウィンドウ（styleMask 0）、バッファ付きバックストア（backing 2）を指定する。
        let w: *mut AnyObject = msg_send![allocated,
            initWithContentRect: screen_frame
            styleMask: 0u64
            backing: 2u64
            defer: false
        ];
        w
    };
    if win.is_null() {
        return Err("cursor overlay window could not be created".into());
    }

    let _: () = msg_send![win, setOpaque: false];
    let clear: *mut AnyObject = msg_send![class!(NSColor), clearColor];
    let _: () = msg_send![win, setBackgroundColor: clear];
    let _: () = msg_send![win, setHasShadow: false];
    let _: () = msg_send![win, setIgnoresMouseEvents: true];
    // NSWindowSharingReadOnly = 1. AppKit documents this as the default, but
    // set it explicitly for the transparent agent overlay so ScreenCaptureKit
    // includes browser-session cursors in Cua Driver recordings. Tahoe can
    // otherwise show the overlay live while omitting it from an in-process
    // display recording.
    // NSWindowSharingReadOnly の値は 1。
    // AppKit の仕様では既定値だが、Cua Driver の録画時に ScreenCaptureKit が
    // ブラウザーセッションのカーソルも含めるよう、透明なオーバーレイで明示的に設定する。
    // Tahoe では画面上では見えていても、プロセス内のディスプレイ録画からオーバーレイが抜けることがある。
    let _: () = msg_send![win, setSharingType: 1u64];
    // NSNormalWindowLevel = 0.  The overlay lives at the normal window level so
    // it appears in CGWindowList layer=0 results (which agents inspect via
    // list_windows).  Z-ordering above the target is managed dynamically via
    // orderWindow:relativeTo: (see dispatch_pin_above / render_loop repin).
    // NSNormalWindowLevel は 0。
    // オーバーレイを通常レベルに置けば、エージェントが list_windows で
    // 調べる CGWindowList の layer=0 の結果に現れる。
    // 対象ウィンドウの上への配置は orderWindow:relativeTo: で動的に
    // 管理する（dispatch_pin_above と描画ループの再配置処理を参照）。
    let _: () = msg_send![win, setLevel: 0i64];
    // NSWindowCollectionBehaviorCanJoinAllSpaces(1<<0) | FullScreenAuxiliary(1<<8) | Stationary(1<<4)
    // すべての操作スペース（Spaces）に表示し、フルスクリーンアプリの上にも重ね、
    // Mission Control でも動かないウィンドウにするフラグの組み合わせ。
    let _: () = msg_send![win, setCollectionBehavior: (1u64 | (1<<8) | (1<<4))];
    let _: () = msg_send![win, setReleasedWhenClosed: false];
    let _: () = msg_send![win, setHidesOnDeactivate: false];

    // ---- Layer-backed content view ----
    // レイヤーを描画先に使うコンテンツビュー
    let content_view: *mut AnyObject = msg_send![win, contentView];
    let _: () = msg_send![content_view, setWantsLayer: true];
    let layer: *mut AnyObject = msg_send![content_view, layer];

    // Set layer geometry. contentsScale tells Core Animation that the CGImage
    // we hand to setContents: is already at retina (`backing_scale`×) pixel
    // density — without this, CA would treat our physical-pixel pixmap as a
    // 1× asset and bilinear-downsample it back to logical pixels on screen,
    // re-introducing the blur this pipeline exists to eliminate.
    // レイヤーの位置や寸法を設定する。
    // contentsScale により、setContents: へ渡す CGImage がすでに Retina の
    // 倍率（backing_scale 倍）のピクセル密度であることを Core Animation に伝える。
    // 設定しないと、物理ピクセル大の pixmap を 1 倍の画像と解釈し、画面への描画時に
    // 論理ピクセルへバイリニア補間で縮小するため、避けたかったぼけが再び発生する。
    let _: () = msg_send![layer, setContentsScale: backing_scale];
    // kCAGravityTopLeft — the string literal "topLeft"
    // kCAGravityTopLeft に相当する文字列リテラルは topLeft。
    let gravity_ns: *mut AnyObject = msg_send![class!(NSString),
        stringWithUTF8String: c"topLeft".as_ptr().cast::<u8>()
    ];
    let _: () = msg_send![layer, setContentsGravity: gravity_ns];

    // ---- Update RenderMap header with screen size (screen-global) ----
    // RenderMap の共通部分に画面全体の寸法を設定する。
    {
        let mut guard = RENDER.lock().unwrap();
        if let Some(m) = guard.as_mut() {
            m.win_w = win_w;
            m.win_h = win_h;
            m.backing_scale = backing_scale;
        }
    }

    // Keep the receiver available if native window creation failed.
    // ネイティブウィンドウの作成に失敗したときも、受信側は後で使えるように残す。
    let rx = CMD_RX_CELL
        .lock()
        .unwrap()
        .take()
        .ok_or("cursor overlay render receiver is unavailable")?;

    // ---- Show the window ----
    // ウィンドウを表示する。
    let _: () = msg_send![win, orderFrontRegardless];

    // ---- Render thread (60 fps) ----
    // 描画スレッド（60 fps）
    let layer_ptr = layer as usize;
    let win_ptr = win as usize;
    std::thread::spawn(move || {
        render_loop(layer_ptr, win_ptr, rx, win_w, win_h);
    });

    Ok(())
}

// 【補足】描画スレッド本体（start_appkit() が std::thread::spawn で起動）。1 周の流れ:
// 0. 待機: アニメーション中でなければ rx.recv() でコマンドが来るまでブロック（アイドル時の CPU 節約）。
//    ホバー確認が必要なら 80 ms のタイムアウト付きで待つ
// 1. 段階 1: RENDER をロックし、溜まったコマンドを全部適用して全カーソルの時間を進める
// 2. 到着したカーソルの animate_cursor_to() に通知し、必要なら重なり順を再設定（pin）する
// 3. 段階 2: 全カーソルを 1 枚の pixmap に合成し、CGImage に変換してメインスレッドで CALayer に反映
// 4. フレーム周期（16 ms）に合わせて sleep
// チャネルの送信側がすべて破棄されたら（Disconnected）ループを抜ける。
fn render_loop(
    layer_ptr: usize,
    win_ptr: usize,
    rx: std::sync::mpsc::Receiver<OverlayEnvelope>,
    _win_w: f64,
    _win_h: f64,
) {
    let target_frame_ms = Duration::from_millis(16); // ~60 fps while pixels can change
                                                     // ピクセルが変化し得る間は約 60 fps で更新する。
    let hover_poll_ms = Duration::from_millis(80);
    let mut last_tick = Instant::now();
    let mut frame_tick_needed = false;
    let mut hover_poll_needed = false;
    // Repin bookkeeping: track last pinned wid and a frame counter for
    // the periodic defensive-repin (every ~60 active frames ≈ 1 s).
    // 再配置のために最後の固定先ウィンドウ ID とフレーム数を記録する。
    // 描画中は念のため約 60 フレーム、すなわち約 1 秒ごとに固定し直す。
    let mut last_pinned: Option<u64> = None;
    let mut repin_frames: u32 = 0;

    loop {
        let mut flushes = Vec::new();
        // When no cursor animation/fade is active, block until the MCP side
        // sends a command. This is the idle-server fast path: no fullscreen
        // pixmap allocation, no CGImage conversion, no 60fps wakeup.
        // どのカーソルでもアニメーションやフェードが動いていない間は、MCP 側からコマンドが来るまで待機する。
        // アイドル時は全画面 pixmap を確保せず、CGImage にも
        // 変換せず、60 fps の周期でスレッドを起こすこともない。
        let (first_msg, hover_poll_tick) = if frame_tick_needed {
            (None, hover_poll_needed)
        } else if hover_poll_needed {
            match rx.recv_timeout(hover_poll_ms) {
                Ok(msg) => (Some(msg), true),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => (None, true),
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
        } else {
            match rx.recv() {
                Ok(msg) => (Some(msg), false),
                Err(_) => break,
            }
        };

        let woke_from_idle = first_msg.is_some();
        let now = Instant::now();
        let dt = if woke_from_idle {
            // The blocking recv() above can span an arbitrarily long idle period.
            // Do not charge that time to the first animation tick after a command;
            // let the wake-up frame render the newly-applied state at t=0.
            // 上の recv() はアイドルの間いくらでも待機し得る。
            // その待機時間をコマンド到着後の最初のアニメーション更新に含めず、
            // 起きたフレームではコマンドを適用した新しい状態を t=0 で描画する。
            0.0
        } else {
            now.duration_since(last_tick).as_secs_f64().min(0.05)
        };
        last_tick = now;

        // ── Phase 1: drain + tick all cursors (one lock acquisition) ──────
        // `pinned_wid` follows the most-recently-updated cursor: a single
        // NSWindow can occupy only one z-band, so the last-active cursor's
        // target wins. `arrived` collects the keys whose path just ended.
        // 段階 1。
        // ロックを一度だけ取得し、コマンドを読み切って全カーソルの時間を進める。
        // 一つの NSWindow が占められる重なり順は一つだけなので、
        // pinned_wid は最後に更新したカーソルの対象に合わせる。
        // 今回経路が終了したカーソルのキーを arrived に集める。
        let (
            pinned_wid,
            raise_unpinned,
            arrived,
            win_w,
            win_h,
            had_msg,
            hover_changed,
            next_frame_tick_needed,
            next_hover_poll_needed,
        ) = {
            let mut guard = RENDER.lock().unwrap();
            match guard.as_mut() {
                Some(map) => {
                    // Drain via get-or-create; track the last-touched key so we
                    // can read its pinned_wid after ticking.
                    // コマンドを読み出し、必要ならカーソルを作成する。
                    // 更新後に該当する pinned_wid を読めるよう、最後に操作したキーを記録する。
                    let mut last_key: Option<CursorKey> = None;
                    let mut had_msg = false;
                    let mut apply = |message| {
                        had_msg = true;
                        if let Some(key) = apply_envelope(map, message, &mut flushes) {
                            last_key = Some(key);
                        }
                    };
                    if let Some(message) = first_msg {
                        apply(message);
                    }
                    while let Ok(message) = rx.try_recv() {
                        apply(message);
                    }
                    // Tick every cursor while an animation/fade is in progress
                    // or immediately after a command changed render state. The
                    // latter lets a just-created path/click/focus rect start on
                    // this frame without waiting for the next 16ms tick.
                    // アニメーションやフェードの進行中、またはコマンドで
                    // 描画状態が変わった直後は、すべてのカーソルの時間を進める。
                    // 新しい移動経路、クリック、フォーカス矩形を次の 16 ms 後まで待たず、このフレームから表示できる。
                    let mut arrived: Vec<CursorKey> = Vec::new();
                    if frame_tick_needed || had_msg {
                        for (k, rs) in map.cursors.iter_mut() {
                            if rs.tick(dt) {
                                arrived.push(k.clone());
                            }
                        }
                    }
                    let pointer = if hover_poll_tick
                        || map
                            .cursors
                            .values()
                            .any(|rs| rs.core.session_badge_needs_hover_poll())
                    {
                        hardware_cursor_position()
                    } else {
                        None
                    };
                    let mut hover_changed = false;
                    if pointer.is_some() || hover_poll_tick {
                        for rs in map.cursors.values_mut() {
                            hover_changed |= rs.core.update_session_badge_hover(pointer);
                        }
                    }
                    let pinned = last_key
                        .as_ref()
                        .and_then(|k| map.cursors.get(k))
                        .map(|rs| rs.core.pinned_wid)
                        .unwrap_or(last_pinned);
                    let raise_unpinned = last_key
                        .as_ref()
                        .and_then(|k| map.cursors.get(k))
                        .is_some_and(cursor_is_externally_visible)
                        && pinned.is_none();
                    let next_frame_tick_needed = render_map_needs_frame_tick(map);
                    let next_hover_poll_needed = map
                        .cursors
                        .values()
                        .any(|rs| rs.core.session_badge_needs_hover_poll());
                    (
                        pinned,
                        raise_unpinned,
                        arrived,
                        map.win_w,
                        map.win_h,
                        had_msg,
                        hover_changed,
                        next_frame_tick_needed,
                        next_hover_poll_needed,
                    )
                }
                None => break,
            }
        };

        // Fire arrival signals so each session's animate_cursor_to() unblocks.
        // 到着通知を送り、各セッションの animate_cursor_to() の待機を解除する。
        for k in &arrived {
            arrival_fire(k);
        }

        // Repin: immediately on target change, then defensive every ~1 s while
        // the render loop is active. When quiescent, z-order is left unchanged
        // until the next command wakes the loop.
        // 対象が変わった直後にウィンドウを配置し直し、描画ループが動いている間は念のため約 1 秒ごとに繰り返す。
        // 静止中は次のコマンドでループが起きるまで重なり順を変えない。
        if frame_tick_needed || had_msg {
            repin_frames += 1;
            let pin_changed = pinned_wid != last_pinned;
            last_pinned = pinned_wid;
            if pinned_wid.is_some() && (pin_changed || repin_frames >= 60) {
                MacZOrderEnforcer { win_ptr }.reassert(pinned_wid);
                repin_frames = 0;
            } else if raise_unpinned {
                // A direct move_cursor has no target window to pin against.
                // Raise the normal-level, click-through overlay without
                // activating the driver so a later foreground application
                // cannot cover a standalone session cursor.
                // move_cursor を直接呼んだ場合は固定先のウィンドウがない。
                // 他のアプリが後から前面に出ても単独のセッションカーソルが隠れないよう、ドライバーを
                // アクティブ化せず、クリックを透過する通常レベルのオーバーレイを前へ出す。
                dispatch_order_front(win_ptr);
                repin_frames = 0;
            } else if repin_frames >= 60 {
                repin_frames = 0;
            }
        }

        // ── Phase 2: composite every cursor into ONE pixmap ───────────────
        // Render only when a command arrived or the previous/next tick can
        // change pixels. A final frame is emitted as animations/fades finish so
        // the layer is left in the completed/cleared state before blocking.
        // 段階 2。
        // 全カーソルを一つの pixmap に合成する。
        // 描画するのはコマンドを受け取った場合や、前回または今回の更新でピクセルが変わり得る場合だけ。
        // アニメーションやフェードが終了する際も最終フレームを出力し、
        // レイヤーに完了時または消去済みの状態を残してから待機する。
        if had_msg || hover_changed || frame_tick_needed || next_frame_tick_needed {
            let pixmap = {
                let guard = RENDER.lock().unwrap();
                if let Some(map) = guard.as_ref() {
                    // Allocate the pixmap at the screen's PHYSICAL pixel
                    // dimensions so the cursor rasterises at retina resolution.
                    // The cursor's logical coordinates are scaled into pixmap
                    // pixels inside `paint_cursor` (it multiplies px/py/sizes
                    // by `backing_scale`).
                    // Retina の解像度でカーソルをラスタライズするため、画面の物理ピクセル寸法で pixmap を確保する。
                    // カーソルの論理座標から pixmap のピクセルへの変換は paint_cursor が
                    // 行い、px、py と各サイズに backing_scale を掛ける。
                    let scale = map.backing_scale.max(1.0);
                    let w = (win_w * scale).max(1.0) as u32;
                    let h = (win_h * scale).max(1.0) as u32;
                    let mut pm = tiny_skia::Pixmap::new(w.max(1), h.max(1))
                        .unwrap_or_else(|| tiny_skia::Pixmap::new(1, 1).unwrap());
                    let backing_scale_f32 = scale as f32;
                    for (_k, rs) in &map.cursors {
                        let focus = rs.focus_rect.map(|rect| FocusRect {
                            rect,
                            t: rs.focus_rect_t,
                        });
                        cursor_overlay::paint_cursor(
                            &mut pm,
                            &rs.core,
                            0.0,
                            0.0, // macOS uses screen-local coords (no origin offset)
                            // macOS では画面相対の座標を使うため、原点のオフセットは不要。
                            focus,
                            backing_scale_f32,
                        );
                    }
                    pm
                } else {
                    break;
                }
            };

            // Convert to CGImage and update layer on the main queue.
            // CGImage に変換し、メインキューでレイヤーを更新する。
            dispatch_set_layer_contents(layer_ptr, pixmap, flushes);
        }

        frame_tick_needed = next_frame_tick_needed;
        hover_poll_needed = next_hover_poll_needed;
        if frame_tick_needed {
            // Sleep remainder of frame budget.
            // 1 フレームの持ち時間のうち、処理後に残った時間だけスリープする。
            let elapsed = Instant::now().duration_since(last_tick);
            if let Some(remaining) = target_frame_ms.checked_sub(elapsed) {
                std::thread::sleep(remaining);
            }
        }
    }
}

// 【補足】実際のマウスカーソル（ユーザーのカーソル）の現在位置を、空の CGEvent から取得する。
fn hardware_cursor_position() -> Option<(f64, f64)> {
    use core_graphics::event::CGEvent;

    let source = crate::input::new_event_source().ok()?;
    let event = CGEvent::new(source).ok()?;
    let location = event.location();
    Some((location.x, location.y))
}

// 【補足】ユーザーの目に実際に見えている状態か（有効・表示中・画面内・フェードで消えていない）。
// is_visible_for_session() などで使う。-50 は番兵座標（-200, -200）と画面内を区別するための閾値。
fn cursor_is_externally_visible(state: &RenderState) -> bool {
    state.core.cfg.enabled
        && state.core.visible
        && state.core.pos.0 > -50.0
        && state.core.pos.1 > -50.0
        && state.core.idle_alpha >= 0.004
}

/// Convert a `tiny_skia::Pixmap` to a `CGImage` and set it as the contents
/// of the given `CALayer` via `dispatch_async(main_queue, ...)`.
///
/// tiny_skia::Pixmap を CGImage に変換し、dispatch_async で
/// メインキューへ処理を送って、指定した CALayer のコンテンツに設定する。
fn dispatch_set_layer_contents(
    layer_ptr: usize,
    pixmap: tiny_skia::Pixmap,
    flushes: Vec<FlushSender>,
) {
    // Build the CGImage from the pixmap bytes.
    // pixmap のバイト列から CGImage を作る。
    let cg_image_ptr = match pixmap_to_cgimage(&pixmap) {
        Some(p) => p,
        None => {
            for sender in flushes {
                let _ = sender.send(Err("cursor frame could not be converted to CGImage".into()));
            }
            return;
        }
    };

    // Box the payload for the C callback.
    // C のコールバックに渡すペイロードを Box で確保する。
    let payload = Box::new((layer_ptr, cg_image_ptr, flushes));

    // GCD symbols from libdispatch (part of the macOS system library stubs).
    // `dispatch_get_main_queue()` is an inline C function; the underlying
    // symbol is `_dispatch_main_q`, a *struct* (not a pointer).
    // We declare it as `u8` (opaque placeholder) and take its ADDRESS to
    // obtain the `dispatch_queue_t` (pointer to the struct).
    // macOS のシステムライブラリのスタブに含まれる libdispatch の GCD シンボル。
    // dispatch_get_main_queue() は C のインライン関数で、
    // 実体の _dispatch_main_q はポインターではなく構造体である。
    // ここでは不透明な仮の型 u8 として宣言し、そのアドレスを取って構造体を指す dispatch_queue_t を得る。
    #[link(name = "dispatch", kind = "dylib")]
    extern "C" {
        // Opaque placeholder — we only ever take &_dispatch_main_q, never read it.
        // 不透明な仮の型。
        // _dispatch_main_q はアドレスだけを取得し、値を読み取ることはない。
        static _dispatch_main_q: u8;
        fn dispatch_async_f(
            queue: *const c_void,
            context: *mut c_void,
            work: unsafe extern "C" fn(*mut c_void),
        );
    }

    unsafe extern "C" fn set_contents_cb(ctx: *mut c_void) {
        let (layer_ptr, cg_image_ptr, flushes): (usize, usize, Vec<FlushSender>) =
            *Box::from_raw(ctx as *mut _);
        let layer = layer_ptr as *mut objc2::runtime::AnyObject;
        // setContents: expects an `id` (type '@'), not a raw void pointer.
        // CGImageRef is toll-free bridged to NSObject, so we cast it to *mut AnyObject.
        // setContents: が要求するのは Objective-C の id（型エンコーディングは @）。
        // 生の void ポインターを直接渡すのではなく、CGImageRef は NSObject と
        // 相互に扱えるため、可変の AnyObject ポインターにキャストする。
        let cg_id = cg_image_ptr as *mut objc2::runtime::AnyObject;
        let _: () = objc2::msg_send![layer, setContents: cg_id];
        if !flushes.is_empty() {
            let _: () = objc2::msg_send![objc2::class!(CATransaction), flush];
        }
        // Release the CGImage ref we retained in pixmap_to_cgimage.
        // pixmap_to_cgimage で保持した CGImage の参照を解放する。
        CGImageRelease(cg_image_ptr as *mut c_void);
        for sender in flushes {
            let _ = sender.send(Ok(()));
        }
    }

    extern "C" {
        fn CGImageRelease(image: *mut c_void);
    }

    unsafe {
        // &_dispatch_main_q is the queue pointer (same as dispatch_get_main_queue()).
        // _dispatch_main_q のアドレスがキューのポインターで、dispatch_get_main_queue() の返す値と同じ。
        let main_queue = &raw const _dispatch_main_q as *const c_void;
        dispatch_async_f(
            main_queue,
            Box::into_raw(payload) as *mut c_void,
            set_contents_cb,
        );
    }
}

// 【補足】GCD（Grand Central Dispatch）のメインキューに処理を送り、そこで CATransaction.flush で
// 保留中の描画を反映してから完了を通知する。Box::into_raw で sender をヒープに置いて C の void* として渡し、
// コールバック側で Box::from_raw で所有権を取り戻す（Rust の値を C の API に通す定番の手法）。
fn dispatch_flush(sender: FlushSender) {
    #[link(name = "dispatch", kind = "dylib")]
    extern "C" {
        static _dispatch_main_q: u8;
        fn dispatch_async_f(
            queue: *const c_void,
            context: *mut c_void,
            work: unsafe extern "C" fn(*mut c_void),
        );
    }
    unsafe extern "C" fn acknowledge(ctx: *mut c_void) {
        let sender: FlushSender = *Box::from_raw(ctx as *mut _);
        let _: () = objc2::msg_send![objc2::class!(CATransaction), flush];
        let _ = sender.send(Ok(()));
    }
    unsafe {
        dispatch_async_f(
            &raw const _dispatch_main_q as *const c_void,
            Box::into_raw(Box::new(sender)) as *mut c_void,
            acknowledge,
        );
    }
}

/// Raise the normal-level overlay without activating the driver application.
///
/// This is used only for an externally visible cursor with no target window.
/// Target-bound actions continue to use [`dispatch_pin_above`] so background
/// delivery remains below unrelated foreground applications.
///
/// ドライバーアプリケーションをアクティブ化せず、通常レベルのオーバーレイを手前に出す。
///
/// 外から見えるカーソルに対象ウィンドウがない場合にだけ使う。
/// 対象が決まっている操作では引き続き dispatch_pin_above を使い、
/// バックグラウンド操作のオーバーレイが、無関係な前面アプリの上に出ないようにする。
fn dispatch_order_front(win_ptr: usize) {
    use std::ffi::c_void;

    #[link(name = "dispatch", kind = "dylib")]
    extern "C" {
        static _dispatch_main_q: u8;
        fn dispatch_async_f(
            queue: *const c_void,
            context: *mut c_void,
            work: unsafe extern "C" fn(*mut c_void),
        );
    }

    unsafe extern "C" fn order_front_cb(ctx: *mut c_void) {
        let win_ptr = *Box::from_raw(ctx as *mut usize);
        let win = win_ptr as *mut objc2::runtime::AnyObject;
        let _: () = objc2::msg_send![win, orderFrontRegardless];
    }

    let payload = Box::new(win_ptr);
    unsafe {
        let main_queue = &raw const _dispatch_main_q as *const c_void;
        dispatch_async_f(
            main_queue,
            Box::into_raw(payload) as *mut c_void,
            order_front_cb,
        );
    }
}

/// Order the overlay NSWindow just above `target_wid` in the global window
/// server list.  Called from the render thread; dispatches to the main queue
/// (AppKit must be used on the main thread).
///
/// `NSWindowAbove = 1`; `orderWindow:relativeTo:` accepts any CGWindowID as
/// the `relativeTo` argument — it works cross-application via CGS.
///
/// Window Server のグローバルな重なり順で、オーバーレイの NSWindow を target_wid のすぐ上に置く。
/// 描画スレッドから呼ぶが、AppKit はメインスレッドで使う必要があるので、実際の処理はメインキューに送る。
///
/// NSWindowAbove の値は 1。
/// orderWindow:relativeTo: の relativeTo には任意の CGWindowID を
/// 指定でき、CGS を介して別アプリケーションのウィンドウにも対応する。
fn target_is_frontmost_visible_window(
    target_wid: u64,
    frontmost_pid: Option<i32>,
    windows: &[crate::windows::WindowInfo],
) -> bool {
    let Some(target) = windows
        .iter()
        .find(|window| u64::from(window.window_id) == target_wid)
    else {
        return false;
    };
    if !target.is_on_screen || target.layer != 0 || frontmost_pid != Some(target.pid) {
        return false;
    }

    windows
        .iter()
        .filter(|window| {
            window.is_on_screen
                && window.layer == 0
                && window.pid == target.pid
                && window.bounds.width > 1.0
                && window.bounds.height > 1.0
        })
        .max_by_key(|window| window.z_index)
        .is_some_and(|window| u64::from(window.window_id) == target_wid)
}

fn dispatch_pin_above(win_ptr: usize, target_wid: u64) {
    use std::ffi::c_void;

    #[link(name = "dispatch", kind = "dylib")]
    extern "C" {
        static _dispatch_main_q: u8;
        fn dispatch_async_f(
            queue: *const c_void,
            context: *mut c_void,
            work: unsafe extern "C" fn(*mut c_void),
        );
    }

    unsafe extern "C" fn reorder_cb(ctx: *mut c_void) {
        let (win_ptr, target_wid, raise_front): (usize, u64, bool) =
            *Box::from_raw(ctx as *mut (usize, u64, bool));
        let win = win_ptr as *mut objc2::runtime::AnyObject;
        // NSWindowAbove = 1; relativeTo: takes NSInteger (i64 on 64-bit)
        // NSWindowAbove の値は 1。
        // relativeTo: が取るのは NSInteger で、64 ビット環境では i64 に相当する。
        let _: () = objc2::msg_send![win, orderWindow: 1i64 relativeTo: target_wid as i64];

        // Tahoe can leave a normal-level transparent window behind an
        // already-frontmost cross-process target even after the relative
        // ordering request. `orderFrontRegardless` does not activate the
        // driver app. Use it only when the exact target is already the
        // frontmost visible normal window, so background browser actions do
        // not put the overlay above the user's foreground app.
        // Tahoe では、別プロセスの対象がすでに最前面でも、相対位置を指示した
        // 後になお通常レベルの透明ウィンドウがその後ろに残る場合がある。
        // orderFrontRegardless はドライバーアプリをアクティブ化しない。
        // バックグラウンドのブラウザー操作でユーザーの前面アプリまで覆わないよう、
        // 指定された対象そのものが、可視の通常ウィンドウの中ですでに最前面の場合だけ使う。
        if raise_front {
            let _: () = objc2::msg_send![win, orderFrontRegardless];
        }
    }

    let windows = crate::windows::visible_windows();
    let raise_front =
        target_is_frontmost_visible_window(target_wid, crate::apps::frontmost_pid(), &windows);
    let payload = Box::new((win_ptr, target_wid, raise_front));
    unsafe {
        let main_queue = &raw const _dispatch_main_q as *const c_void;
        dispatch_async_f(
            main_queue,
            Box::into_raw(payload) as *mut c_void,
            reorder_cb,
        );
    }
}

// ── Z-order enforcer (macOS impl of cursor_overlay::ZOrderEnforcer) ──────
// 重なり順の制御（cursor_overlay::ZOrderEnforcer の macOS 実装）

/// macOS implementation of [`cursor_overlay::ZOrderEnforcer`].
///
/// Holds the NSWindow pointer as a `usize` and dispatches the
/// `orderWindow:relativeTo:` call to the main queue (AppKit must run on
/// the main thread).
///
/// `target = None` is treated as a no-op here. Direct unpinned cursor commands
/// raise the overlay once in the render loop, while this enforcer remains
/// responsible only for target-relative ordering.
///
/// cursor_overlay::ZOrderEnforcer の macOS 実装。
///
/// NSWindow のポインターを usize として保持する。
/// AppKit はメインスレッドで実行する必要があるため、
/// orderWindow:relativeTo: の呼び出しはメインキューに送る。
///
/// target が None ならここでは何もしない。
/// 固定先のないカーソル操作は描画ループで一度だけ手前に出し、
/// この処理は対象ウィンドウとの相対的な重なり順だけを管理する。
struct MacZOrderEnforcer {
    win_ptr: usize,
}

impl ZOrderEnforcer for MacZOrderEnforcer {
    fn reassert(&self, target: Option<u64>) {
        if let Some(wid) = target {
            dispatch_pin_above(self.win_ptr, wid);
        }
        // target = None → no-op; see struct doc comment.
        // target が None なら何もしない。
        // 構造体の説明を参照。
    }
}

/// Create a `CGImage` from a `tiny_skia::Pixmap` (premultiplied RGBA).
/// Returns a `+1` retained pointer that the caller must release.
///
/// 乗算済み RGBA の tiny_skia::Pixmap から CGImage を作成する。
/// 保持参照が一つ増えたポインターを返すので、呼び出し元が解放しなければならない。
// 【補足】tiny_skia（Rust 製 2D 描画ライブラリ）の画像を macOS の CGImage に変換する。
// 戻り値の usize は CGImage への生ポインタ（スレッド間で受け渡すため整数で持つ）。
// ピクセルデータはコピーして CGDataProvider に所有させ、CGImage 解放時にコールバックで解放する。
fn pixmap_to_cgimage(pixmap: &tiny_skia::Pixmap) -> Option<usize> {
    let w = pixmap.width() as usize;
    let h = pixmap.height() as usize;
    if w == 0 || h == 0 {
        return None;
    }

    let data = pixmap.data();
    let bytes_per_row = w * 4;

    // tiny-skia produces premultiplied RGBA with bytes in memory order [R, G, B, A].
    // CGImage flag breakdown (Apple CGBitmapInfo / CGImageAlphaInfo enums):
    //   kCGImageAlphaPremultipliedLast = 0x0001  → alpha is the LAST channel  (RGBA)
    //   kCGImageAlphaPremultipliedFirst = 0x0002 → alpha is the FIRST channel (ARGB)  ← NOT what we want
    //   kCGBitmapByteOrder32Big        = 0x4000  → big-endian 32-bit pixel,
    //     so memory order is the same as component order (bytes = [R, G, B, A]).
    // Combined: kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big = 0x4001
    // This correctly maps tiny-skia's [R, G, B, A] bytes to the display RGB channels.
    // tiny-skia が出力する乗算済み RGBA は、メモリ上で赤、緑、青、アルファの順に並ぶ。
    // Apple の CGBitmapInfo と CGImageAlphaInfo では、0x0001 が
    // 乗算済みアルファを最後に置く RGBA、0x0002 が先頭に置く ARGB を表す。
    // 今回は前者を使う。
    // 0x4000 の 32 ビットビッグエンディアン指定では、メモリ内のバイト順が成分順と一致する。
    // 合わせた値 0x4001 により tiny-skia のバイト列が正しい RGB チャンネルに対応する。
    const BITMAP_INFO: u32 = 0x0001 | 0x4000; // kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big （乗算済み RGBA かつビッグエンディアン）

    // Release callback: CGDataProvider calls this when it is done with the buffer.
    // `info` is the Box<Vec<u8>> we passed as the `info` argument below.
    // CGDataProvider がバッファーを使い終えたときに呼ぶ解放用コールバック。
    // info は下で不透明な引数として渡した、バイト列を所有する Box である。
    unsafe extern "C" fn release_pixel_data(info: *mut c_void, _data: *const c_void, _size: usize) {
        // Re-box and drop to free the buffer.
        // 生ポインターを再び Box に戻し、破棄してバッファーを解放する。
        drop(Box::from_raw(info as *mut Vec<u8>));
    }

    unsafe {
        extern "C" {
            fn CGColorSpaceCreateDeviceRGB() -> *mut c_void;
            fn CGColorSpaceRelease(cs: *mut c_void);
            fn CGDataProviderCreateWithData(
                info: *mut c_void,
                data: *const c_void,
                size: usize,
                release_data: Option<unsafe extern "C" fn(*mut c_void, *const c_void, usize)>,
            ) -> *mut c_void;
            fn CGDataProviderRelease(provider: *mut c_void);
            fn CGImageCreate(
                width: usize,
                height: usize,
                bits_per_component: usize,
                bits_per_pixel: usize,
                bytes_per_row: usize,
                color_space: *mut c_void,
                bitmap_info: u32,
                provider: *mut c_void,
                decode: *const f64,
                should_interpolate: bool,
                intent: u32,
            ) -> *mut c_void;
        }

        // Copy the pixel data into a heap Vec; the data provider will own it
        // and free it via release_pixel_data when the CGImage is released.
        // ピクセルデータをヒープ上の Vec にコピーする。
        // データプロバイダーが所有し、CGImage の解放時に release_pixel_data を通して解放する。
        let copied: Vec<u8> = data.to_vec();
        let len = copied.len();
        let ptr = copied.as_ptr();
        // Leak the Vec into a raw Box so we can pass it as the `info` opaque pointer.
        // Vec を格納した Box を生ポインターに変換し、ここでは解放しない。
        // 不透明な info ポインターとして渡し、後で解放するため。
        let copied_box: *mut Vec<u8> = Box::into_raw(Box::new(copied));

        let cs = CGColorSpaceCreateDeviceRGB();
        let provider = CGDataProviderCreateWithData(
            copied_box as *mut c_void,
            ptr as *const c_void,
            len,
            Some(release_pixel_data), // frees copied_box when provider is released
                                      // プロバイダーの解放時に copied_box も解放する。
        );
        let img = CGImageCreate(
            w,
            h,
            8,  // bits_per_component （1 成分あたりのビット数）
            32, // bits_per_pixel （1 ピクセルあたりのビット数）
            bytes_per_row,
            cs,
            BITMAP_INFO,
            provider,
            std::ptr::null(),
            false,
            0, // kCGRenderingIntentDefault （既定のレンダリングインテント）
        );

        CGColorSpaceRelease(cs);
        CGDataProviderRelease(provider);
        // Do NOT drop copied_box here — release_pixel_data owns it now.
        // ここでは copied_box を破棄しない。
        // すでに release_pixel_data に解放を任せている。

        if img.is_null() {
            None
        } else {
            Some(img as usize)
        }
    }
}

// ── Headless unit tests for the keyed render collection ───────────────────
//
// These prove the per-session ownership data model, the session_end removal
// lifecycle, the "default" guard, and per-key arrival isolation WITHOUT any
// AppKit / NSWindow. The on-screen rendering (CGImage / CALayer setContents)
// still needs a real display and is verified separately on the macOS VM.
// キー別の描画状態のヘッドレス単体テスト
//
// AppKit や NSWindow を使わず、セッション別の所有関係、session_end による削除、
// default の保護、キー別の到着通知が干渉しないことを検証する。
// CGImage を CALayer の setContents に渡す実画面の描画は
// ディスプレイが必要なので、macOS 仮想マシンで別途確認する。

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    // 【補足】メインスレッド以外から起動しようとすると、AppKit に触れる前にエラーで拒否されることを確認する。
    #[test]
    fn embedded_start_rejects_a_non_main_thread_before_appkit() {
        let result = std::thread::spawn(start_on_main_thread).join().unwrap();
        assert_eq!(
            result,
            Err("cursor overlay requires the OS main thread".into())
        );
    }

    // 【補足】遅延作成されるカーソルの設定に、セッションのキーが cursor_id として引き継がれることを確認する
    // （色などセッション固有の見た目はこの ID から決まる）。
    #[test]
    fn keyed_render_state_carries_the_session_color_identity() {
        let state = render_state_for_key(&CursorConfig::default(), "session-blueprint");
        assert_eq!(state.core.cfg.cursor_id, "session-blueprint");
    }

    fn window(window_id: u32, pid: i32, z_index: usize) -> crate::windows::WindowInfo {
        crate::windows::WindowInfo {
            window_id,
            pid,
            app_name: format!("app-{pid}"),
            title: String::new(),
            bounds: crate::windows::WindowBounds {
                x: 0.0,
                y: 0.0,
                width: 800.0,
                height: 600.0,
            },
            layer: 0,
            z_index,
            is_on_screen: true,
            current_space_id: None,
            on_current_space: None,
            space_ids: None,
        }
    }

    // 【補足】テスト用ヘルパー。window() は重なり順判定用のウィンドウ情報、empty_map() は
    // default カーソルだけを持つ 100×100 の RenderMap を作る（グローバルの RENDER や AppKit を使わない）。
    fn empty_map() -> RenderMap {
        let mut cursors = IndexMap::new();
        cursors.insert(
            "default".to_owned(),
            RenderState::new(CursorConfig::default()),
        );
        RenderMap {
            cursors,
            win_w: 100.0,
            win_h: 100.0,
            backing_scale: 1.0,
            template: CursorConfig::default(),
            ended: std::collections::HashSet::new(),
        }
    }

    // 【補足】Remove の後に Flush を送ったとき、カーソルは即座に消えるが、Flush の完了通知は
    // フレームの反映（flushes の送信）まで保留されることを確認する。
    #[test]
    fn flush_receipt_stays_pending_until_the_removed_cursor_frame_is_applied() {
        let mut map = empty_map();
        apply_msg(&mut map, move_msg("retired", 20.0, 30.0));
        let (sender, mut receipt) = tokio::sync::oneshot::channel();
        let mut flushes = Vec::new();
        for message in [
            OverlayEnvelope::Command(OverlayMsg::Remove("retired".into())),
            OverlayEnvelope::Flush(sender),
        ] {
            apply_envelope(&mut map, message, &mut flushes);
        }
        assert!(!map.cursors.contains_key("retired"));
        assert_eq!(
            receipt.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        );
        for sender in flushes {
            sender.send(Ok(())).unwrap();
        }
        assert_eq!(receipt.try_recv(), Ok(Ok(())));
    }

    #[test]
    fn frontmost_target_can_raise_overlay_without_covering_another_app() {
        let target_pid = 100;
        let mut windows = vec![window(10, target_pid, 20), window(11, 200, 10)];
        // WindowServer may retain another app's window ahead in its global
        // list; the active app identity is the authoritative cross-app guard.
        // WindowServer のグローバルな一覧で、別のアプリのウィンドウが前に残っていることがある。
        // 異なるアプリ間で判定する際は、アクティブなアプリの識別情報を根拠にする。
        windows[1].z_index = 30;
        assert!(target_is_frontmost_visible_window(
            10,
            Some(target_pid),
            &windows,
        ));

        // A different foreground app blocks the fallback raise.
        // 別のアプリが前面にある場合は、代替経路でもオーバーレイを手前に出さない。
        assert!(!target_is_frontmost_visible_window(10, Some(200), &windows,));

        // So does another visible window belonging to the active target app.
        // 同じく、アクティブな対象アプリの別の可視ウィンドウが前にある場合も、手前には出さない。
        windows.push(window(13, target_pid, 40));
        assert!(!target_is_frontmost_visible_window(
            10,
            Some(target_pid),
            &windows,
        ));
    }

    fn move_msg(key: &str, x: f64, y: f64) -> OverlayMsg {
        OverlayMsg::Cmd(KeyedOverlayCommand {
            key: key.to_owned(),
            cmd: OverlayCommand::MoveTo {
                x,
                y,
                end_heading_radians: 0.0,
            },
        })
    }

    #[test]
    fn two_sessions_produce_two_distinct_render_entries() {
        let mut map = empty_map();
        apply_msg(
            &mut map,
            OverlayMsg::Cmd(KeyedOverlayCommand {
                key: "sessA".to_owned(),
                cmd: OverlayCommand::SetEnabled(true),
            }),
        );
        apply_msg(&mut map, move_msg("sessB", 42.0, 24.0));
        // default + sessA + sessB = 3 distinct owned cursors (the core
        // regression today is that they would clobber to one).
        // default、sessA、sessB はそれぞれ独立して所有される計 3 個のカーソル。
        // 互いに上書きして 1 個になる回帰を検出する。
        assert_eq!(map.cursors.len(), 3);
        assert!(map.cursors.contains_key("sessA"));
        assert!(map.cursors.contains_key("sessB"));
        assert!(map.cursors.contains_key("default"));
    }

    #[test]
    fn session_end_removes_only_that_session() {
        let mut map = empty_map();
        apply_msg(&mut map, move_msg("sessA", 10.0, 10.0));
        apply_msg(&mut map, move_msg("sessB", 20.0, 20.0));
        assert_eq!(map.cursors.len(), 3);

        // session_end(A): A gone, B + default retained.
        // A のセッションを終了すると A だけが消え、B と default は残る。
        apply_msg(&mut map, OverlayMsg::Remove("sessA".to_owned()));
        assert!(!map.cursors.contains_key("sessA"));
        assert!(map.cursors.contains_key("sessB"));
        assert!(map.cursors.contains_key("default"));
        assert_eq!(map.cursors.len(), 2);

        // Remove("default") is guarded — default survives.
        // default を指定した Remove は削除を防ぐので、default は残る。
        apply_msg(&mut map, OverlayMsg::Remove("default".to_owned()));
        assert!(map.cursors.contains_key("default"));

        // Remove of an absent key (anonymous session that never created a
        // cursor) is a harmless no-op.
        // カーソルを作らなかった匿名セッションなど、存在しないキーを削除しても何も起きず、エラーにもならない。
        let before = map.cursors.len();
        apply_msg(&mut map, OverlayMsg::Remove("never-existed".to_owned()));
        assert_eq!(map.cursors.len(), before);
    }

    // 【補足】後から作られるセッションカーソルが、起動時に選ばれたテーマを引き継ぐことを確認する。
    #[test]
    fn lazily_created_cursors_inherit_the_selected_theme() {
        let mut map = empty_map();
        apply_msg(&mut map, move_msg("sessA", 10.0, 10.0));
        apply_msg(&mut map, move_msg("sessB", 20.0, 20.0));
        assert_eq!(
            map.cursors["sessA"].core.cfg.theme_id,
            map.cursors["default"].core.cfg.theme_id
        );
        assert_eq!(
            map.cursors["sessB"].core.cfg.theme_id,
            map.cursors["default"].core.cfg.theme_id
        );
    }

    #[test]
    fn insertion_order_is_stable_z_order() {
        let mut map = empty_map();
        apply_msg(&mut map, move_msg("first", 1.0, 1.0));
        apply_msg(&mut map, move_msg("second", 2.0, 2.0));
        // Re-touching "first" must NOT move it to the back (IndexMap keeps the
        // original insertion slot), so z-order is stable frame to frame.
        // first をもう一度操作しても、元の挿入位置を保持する IndexMap では末尾に移動しない。
        // これによりフレームをまたいで重なり順が安定する。
        apply_msg(&mut map, move_msg("first", 3.0, 3.0));
        let keys: Vec<&String> = map.cursors.keys().collect();
        assert_eq!(keys, vec!["default", "first", "second"]);
    }

    #[test]
    fn tombstone_blocks_resurrection_after_remove() {
        // The resurrection race: a Cmd for a session lands AFTER its Remove
        // (an in-flight click from another task as the session dies). The
        // tombstone must drop it so the just-removed cursor is NOT re-created.
        // 再作成の競合を検証する。
        // セッションの終了と競合した別タスクのクリックなどで、
        // そのセッション宛ての Cmd が Remove の後に届く場合がある。
        // 終了済みの記録に従ってコマンドを捨て、削除したカーソルを作り直さない。
        let mut map = empty_map();
        apply_msg(&mut map, move_msg("sessA", 10.0, 10.0));
        assert_eq!(map.cursors.len(), 2); // default + sessA
                                          // この時点のカーソルは default と sessA の二つ。

        // Session ends → cursor removed, key tombstoned.
        // セッションが終了したらカーソルを削除し、キーを終了済みとして記録する。
        apply_msg(&mut map, OverlayMsg::Remove("sessA".to_owned()));
        assert!(!map.cursors.contains_key("sessA"));
        assert_eq!(map.cursors.len(), 1);

        // A late in-flight Cmd for the ended session must be dropped WITHOUT
        // re-inserting (no get-or-create resurrection).
        // 終了済みのセッションに向けて遅れて届いた Cmd は、新しい項目を作成せずに破棄する。
        // 削除したカーソルを再登録してはならない。
        let resolved = apply_msg(&mut map, move_msg("sessA", 99.0, 99.0));
        assert!(
            resolved.is_none(),
            "ended-session Cmd must be dropped, not resolved"
        );
        assert!(
            !map.cursors.contains_key("sessA"),
            "tombstone must block resurrection"
        );
        assert_eq!(
            map.cursors.len(),
            1,
            "render map length must stay at default only"
        );
    }

    // 【補足】終了済みキーへのコマンドは捨てられ、Revive で終了済み記録が消えること、
    // Revive 直後はまだカーソルを作らず（遅延作成）、次のコマンドで初めて作られることを確認する。
    #[test]
    fn explicit_revival_clears_tombstone_and_recreates_lazily() {
        let mut map = empty_map();
        apply_msg(&mut map, move_msg("sessA", 10.0, 10.0));
        apply_msg(&mut map, OverlayMsg::Remove("sessA".to_owned()));
        assert!(apply_msg(&mut map, move_msg("sessA", 20.0, 20.0)).is_none());

        apply_msg(&mut map, OverlayMsg::Revive("sessA".to_owned()));
        assert!(!map.cursors.contains_key("sessA"));
        assert!(!map.ended.contains("sessA"));

        let resolved = apply_msg(&mut map, move_msg("sessA", 30.0, 30.0));
        assert_eq!(resolved.as_deref(), Some("sessA"));
        assert!(map.cursors.contains_key("sessA"));
    }

    #[test]
    fn default_is_never_tombstoned() {
        // Remove("default") is guarded, so default is never tombstoned and a
        // subsequent Cmd on default still renders.
        // default の削除要求は無視するため、default を終了済みとして記録する
        // ことはなく、その後 default に届いた Cmd でも引き続き描画できる。
        let mut map = empty_map();
        apply_msg(&mut map, OverlayMsg::Remove("default".to_owned()));
        assert!(map.cursors.contains_key("default"));
        assert!(!map.ended.contains("default"));

        let resolved = apply_msg(&mut map, move_msg("default", 5.0, 5.0));
        assert_eq!(resolved.as_deref(), Some("default"));
        assert!(map.cursors.contains_key("default"));
    }

    #[test]
    fn seed_moves_sentinel_cursor_on_screen_for_first_action() {
        // BUG 2 regression: a brand-new session cursor at the sentinel must be
        // seeded on-screen (pos.0 > -50) so the immediately-following MoveTo
        // glides instead of silently snapping via ClickPulse.
        // BUG 2 の回帰テスト。
        // 作成直後で座標が番兵値のセッションカーソルは、最初に画面内（pos.0 > -50）に置く必要がある。
        // その直後の MoveTo で滑らかに動き、ClickPulse による瞬時の移動だけで終わらないようにする。
        let mut map = empty_map(); // 100x100 frame
                                   // 画面サイズは 100×100。
                                   // No "sessA" cursor exists yet — the seed must get-or-create it.
                                   // sessA のカーソルはまだないので、開始位置の設定時に必要に応じて作成する。
        let seeded = seed_start_in_map(&mut map, &"sessA".to_owned(), 60.0, 60.0);
        assert!(seeded, "sentinel cursor must be seeded");
        let pos = map.cursors["sessA"].core.pos;
        assert!(
            pos.0 > -50.0 && pos.1 > -50.0,
            "seed must be on-screen, got {pos:?}"
        );
        // And it must be a DIFFERENT point from the target so there is a glide.
        // 移動が目に見えるように、開始点は目的地と異なる座標でなければならない。
        assert!(
            (pos.0 - 60.0).abs() > 4.0 || (pos.1 - 60.0).abs() > 4.0,
            "seed must differ from target to produce a visible glide, got {pos:?}"
        );
    }

    #[test]
    fn seed_is_noop_when_cursor_already_on_screen() {
        // A second action: the cursor already landed somewhere on-screen, so the
        // seed must NOT move it (the MoveTo path should start from where it is).
        // 2 回目の操作ではカーソルはすでに画面上のどこかに到着している。
        // 開始点の設定でそこから動かさず、MoveTo の移動経路は現在位置から始める必要がある。
        let mut map = empty_map();
        // Put sessA on-screen first.
        // 先に sessA を画面内に置く。
        seed_start_in_map(&mut map, &"sessA".to_owned(), 60.0, 60.0);
        map.cursors.get_mut("sessA").unwrap().core.pos = (30.0, 30.0);
        let seeded_again = seed_start_in_map(&mut map, &"sessA".to_owned(), 80.0, 80.0);
        assert!(!seeded_again, "on-screen cursor must not be re-seeded");
        assert_eq!(
            map.cursors["sessA"].core.pos,
            (30.0, 30.0),
            "pos must be untouched"
        );
    }

    #[test]
    fn seed_does_not_resurrect_ended_session() {
        // The seed shares the resurrection guard: it must not re-create a cursor
        // whose session already ended.
        // 開始点の設定でも終了後の再作成を防ぐ必要がある。
        // 終了済みのセッションのカーソルを作り直してはならない。
        let mut map = empty_map();
        map.ended.insert("sessA".to_owned());
        let seeded = seed_start_in_map(&mut map, &"sessA".to_owned(), 60.0, 60.0);
        assert!(!seeded, "ended session must not be seeded");
        assert!(
            !map.cursors.contains_key("sessA"),
            "ended session must not be resurrected"
        );
    }

    #[test]
    fn sentinel_default_cursor_does_not_require_frame_ticks() {
        // Regression for idle CPU: a freshly-started serve daemon seeds only the
        // off-screen default cursor. With no commands in flight, the render loop
        // should be able to block on rx.recv() instead of repainting at 60fps.
        // アイドル時の CPU 使用量の回帰テスト。
        // 起動直後の serve デーモンが持つのは、画面外に置いた default カーソルだけ。
        // 進行中のコマンドがなければ、描画ループは毎秒 60 回描き直さず rx.recv() で待機できる必要がある。
        let map = empty_map();
        assert!(!render_map_needs_frame_tick(&map));
    }

    #[test]
    fn only_enabled_on_screen_cursor_is_externally_visible() {
        let mut map = empty_map();
        assert!(!cursor_is_externally_visible(&map.cursors["default"]));

        seed_start_in_map(&mut map, &"sessA".to_owned(), 60.0, 60.0);
        assert!(cursor_is_externally_visible(&map.cursors["sessA"]));

        map.cursors.get_mut("sessA").unwrap().core.cfg.enabled = false;
        assert!(!cursor_is_externally_visible(&map.cursors["sessA"]));
    }

    #[test]
    fn active_or_fading_cursor_requires_frame_ticks() {
        let mut map = empty_map();
        seed_start_in_map(&mut map, &"sessA".to_owned(), 60.0, 60.0);
        apply_msg(&mut map, move_msg("sessA", 80.0, 80.0));
        assert!(
            render_map_needs_frame_tick(&map),
            "planned path should tick"
        );

        let rs = map.cursors.get_mut("sessA").unwrap();
        rs.core.path = None;
        rs.core.spring = None;
        rs.core.click_t = None;
        rs.focus_rect = None;
        rs.core.idle_alpha = 0.0;
        assert!(
            !render_map_needs_frame_tick(&map),
            "fully hidden idle cursor should quiesce"
        );
    }

    #[test]
    fn per_key_arrival_isolation() {
        // Two concurrent waiters keyed A and B; firing A must not cancel B.
        // This mirrors the ARRIVAL_TX HashMap logic in isolation (no statics).
        // A、B の二つのキーに待機者を同時に登録し、A に到着を通知しても B が取り消されないことを確かめる。
        // グローバル変数を使わず、ARRIVAL_TX の HashMap の動作を単独で再現する。
        let mut waiters: HashMap<CursorKey, tokio::sync::oneshot::Sender<()>> = HashMap::new();
        let (txa, mut rxa) = tokio::sync::oneshot::channel::<()>();
        let (txb, mut rxb) = tokio::sync::oneshot::channel::<()>();
        waiters.insert("A".to_owned(), txa);
        waiters.insert("B".to_owned(), txb);

        // Fire A's arrival.
        // A の到着を通知する。
        if let Some(tx) = waiters.remove("A") {
            let _ = tx.send(());
        }
        // A resolved, B still pending.
        // A は到着済みで、B の待機はまだ続いている。
        assert!(matches!(rxa.try_recv(), Ok(())));
        assert!(matches!(
            rxb.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ));
    }
}
