//! Win32 agent-cursor overlay — transparent, click-through layered window.
//!
//! Matches the C# reference in CuaDriver.Win/Cursor/AgentCursorOverlay.cs:
//!
//! - Extended style: `WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW`
//! - Spans the virtual screen (all monitors).
//! - Render loop: dedicated STA thread, ~125 Hz (8ms timer via `SetTimer`).
//! - Pixel pipeline: `tiny-skia` → BGRA DIB → `UpdateLayeredWindow` per-pixel alpha.
//! - Z-ordering: every 80ms call `SetWindowPos` to stay just above the pinned target.
//! - Idle-hide: fade out over 180ms once `idle_hide_ms` has elapsed with no activity.
//!
//! ## Per-session cursors (2026-06 port from platform-macos #1779)
//!
//! Before this, the overlay was a process-wide singleton (one `RenderState`),
//! so concurrent MCP sessions clobbered each other last-writer-wins → one
//! shared cursor. It now keeps a keyed [`RenderMap`] (`IndexMap<CursorKey,
//! RenderState>`): each declared `session` owns its own cursor with its own
//! visual state, and the ~125 Hz tick composites them all into the single layered
//! window. `IndexMap` gives deterministic insertion-ordered iteration = stable
//! per-session z-order frame to frame. The lifecycle (lazy create, per-key
//! arrival isolation, `session_end` removal, resurrection tombstone) mirrors
//! `platform_macos::cursor::overlay` so the two platforms behave identically;
//! the shared `cursor_overlay::{CursorKey, KeyedOverlayCommand, OverlayMsg}`
//! types are the same ones macOS uses.
//!
//! ## Cross-platform note (2026-05 dedup audit)
//!
//! Animation state + render pipeline live in `cursor_overlay::render_state`
//! (`RenderStateCore`, `tick_motion`, `apply_command_base`, `paint_cursor`).
//! What stays here is purely the Win32 window plumbing: message loop,
//! UpdateLayeredWindow paint, virtual-screen offset, z-order maintenance.
//!
//! Win32 のエージェントカーソルは、クリックを背後に通す透明なレイヤードウィンドウに描画する。
//!
//! CuaDriver.Win/Cursor/AgentCursorOverlay.cs の C# 参照実装と同じ構成を取る。
//!
//! - 拡張ウィンドウスタイルで、入力の透過、ピクセルごとのアルファ、
//!   非アクティブ表示、ツールウィンドウとしての扱いを指定する。
//! - すべてのモニターを含む仮想画面全体を覆う。
//! - 描画ループは専用の STA スレッドで動かし、SetTimer の 8 ms タイマーで約 125 Hz にする。
//! - tiny-skia のピクセルを BGRA の DIB に変換し、
//!   UpdateLayeredWindow でピクセルごとのアルファを反映する。
//! - 80 ms ごとに SetWindowPos を呼び、固定先ウィンドウのすぐ上に重なり順を保つ。
//! - 操作のないまま idle_hide_ms が経過したら、180 ms かけてフェードアウトする。
//!
//! ## セッションごとのカーソル（2026 年 6 月、platform-macos の #1779 から移植）
//!
//! 以前はプロセス全体で RenderState を一つだけ持っていたので、並行する MCP
//! セッションが同じカーソルを使い、最後の書き込みで互いの状態を上書きしていた。
//! 現在はキー付きの RenderMap（`IndexMap<CursorKey, RenderState>`）を使う。
//! 宣言されたセッションごとにカーソルと描画状態を持ち、約 125 Hz の
//! 更新で全カーソルを一つのレイヤードウィンドウに合成する。
//! IndexMap は挿入順に走査するため、セッション間の重なり順はフレームをまたいでも一定。
//! 必要時の作成、キーごとの到着通知、session_end での削除、終了後の再作成防止は platform_macos::cursor::overlay と
//! 共通で、CursorKey、KeyedOverlayCommand、OverlayMsg の各型も macOS と同じものを使う。
//!
//! ## プラットフォーム間での共通化（2026 年 5 月の重複調査）
//!
//! アニメーション状態と描画処理は cursor_overlay::render_state の
//! RenderStateCore、tick_motion、apply_command_base、paint_cursor にある。
//! ここでは Win32 のメッセージループ、UpdateLayeredWindow による描画、
//! 仮想画面のオフセット、ウィンドウの重なり順を扱う。

#![allow(non_snake_case, non_upper_case_globals)]

// 【補足】このファイルの役割: エージェントがクリックや入力を行う位置を利用者に見せるため、
// 画面全体を覆う透明なウィンドウ（オーバーレイ）に「エージェント用カーソル」を描く。
// 全体の構成:
//   1. lib.rs の register_tools_with_cursor_and_provider() が init()（チャネル等の準備）と
//      run_on_thread()（描画用スレッドの起動）を呼ぶ。
//   2. tools/impl_.rs などのツール実装は、操作の前に animate_cursor_to() でカーソルを
//      目的地まで動かして到着を await し、send_command() でクリックの波紋などを送る。
//   3. コマンドはチャネル（std::sync::mpsc、Java の BlockingQueue に相当）を通り、
//      描画スレッドの wnd_proc（WM_TIMER の処理）で取り出されて RenderMap に反映される。
//   4. WM_TIMER ごとにアニメーションを進め、変化した矩形だけを UpdateLayeredWindowIndirect で
//      画面に転送する。静止中はタイマーを遅くして CPU 使用を抑える。
// セッション（MCP クライアントの接続単位）ごとに別のカーソルを持てる点が特徴。

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use cursor_overlay::{
    CursorConfig, CursorKey, KeyedOverlayCommand, MotionConfig, OverlayCommand, OverlayMsg,
    RenderStateCore, ZOrderEnforcer,
};
use indexmap::IndexMap;

// ── Global channel ────────────────────────────────────────────────────────
// グローバルチャネル

// 【補足】CMD_TX: ツール側のスレッドがコマンドを送る送信口（容量付きチャネル）。
// CMD_RX_CELL: init() で作った受信口を、run_on_thread() が描画スレッドへ渡すまで一時保管する場所。
// RENDER: 全カーソルの描画状態。ツール側（状態の参照）と描画スレッド（更新）の両方から
// Mutex（Java の synchronized に相当する排他ロック）越しにアクセスされる。
static CMD_TX: OnceLock<std::sync::mpsc::SyncSender<OverlayMsg>> = OnceLock::new();
static CMD_RX_CELL: Mutex<Option<std::sync::mpsc::Receiver<OverlayMsg>>> = Mutex::new(None);
static RENDER: Mutex<Option<RenderMap>> = Mutex::new(None);

// ── Arrival-signal channels (one waiter slot per cursor key) ──────────────
//
// Each session's `animate_cursor_to` registers an arrival oneshot keyed by its
// own cursor key. A new animation only supersedes the SAME key's prior waiter,
// so concurrent sessions never cross-cancel each other's arrivals. Mirrors
// macOS so click handlers can `.await` until the cursor visually lands before
// dispatching the actual UIA / PostMessage action.
// 到着通知のチャネル（カーソルキーごとに待機者 1 件）
//
// 各セッションの animate_cursor_to が、自分のカーソルキーで一度限りの到着通知を登録する。
// 新しいアニメーションが置き換えるのは同じキーの待機者だけ
// なので、別セッションの到着待ちは取り消されない。
// macOS と同じく、クリック処理はカーソルが目的地点に表示される
// まで await してから実際の UIA／PostMessage 操作を送れる。
static ARRIVAL_TX: Mutex<Option<HashMap<CursorKey, tokio::sync::oneshot::Sender<()>>>> =
    Mutex::new(None);

// 【補足】到着通知の受け口を登録する。oneshot は「1 回だけ値を送れるチャネル」で、
// Java の CompletableFuture の complete() に近い使い方をしている。
// 同じキーの古い待機者には即座に通知して待ちを解除する（取り残しを防ぐため）。
fn arrival_register(key: CursorKey, tx: tokio::sync::oneshot::Sender<()>) {
    let mut guard = ARRIVAL_TX.lock().unwrap();
    let map = guard.get_or_insert_with(HashMap::new);
    // Cancel only the same key's previous waiter (superseded by new animation).
    // 新しいアニメーションで置き換えられる、同じキーの前の待機者だけを取り消す。
    if let Some(old_tx) = map.insert(key, tx) {
        let _ = old_tx.send(());
    }
}

// 【補足】描画スレッドが、カーソルが目的地に着いた時点で呼ぶ。待機中の animate_cursor_to() が再開する。
fn arrival_fire(key: &CursorKey) {
    if let Ok(mut guard) = ARRIVAL_TX.lock() {
        if let Some(map) = guard.as_mut() {
            if let Some(tx) = map.remove(key) {
                let _ = tx.send(());
            }
        }
    }
}

// ── Keyed render collection ───────────────────────────────────────────────
// キー別の描画状態

/// The keyed, insertion-ordered collection of owned cursors that the render
/// loop composites every tick. Insertion order = stable z-order (later keys
/// paint on top). Virtual-screen geometry + the `WM_TIMER` dt stamp are
/// hoisted here (screen-global, written once in `run_overlay_thread`).
///
/// カーソルをキー別かつ挿入順に保持し、描画ループが更新ごとにすべてを合成する。
/// 後から挿入したキーほど上に描くため、重なり順は安定する。
/// 画面共通の仮想画面の寸法や位置と、WM_TIMER で経過時間を
/// 求めるための時刻はここで管理し、run_overlay_thread で初期化する。
struct RenderMap {
    cursors: IndexMap<CursorKey, RenderState>,
    /// Virtual screen dimensions set after window creation (Win32 DIPs).
    /// `virt_x/y` are subtracted from each cursor's `core.pos` when rendering
    /// so the pixmap is laid out in window-local coordinates.
    ///
    /// ウィンドウ作成後に設定する仮想画面の寸法（Win32 の DIP 単位）。
    /// 描画時は各カーソルの core.pos から virt_x/y を引き、pixmap 内の位置をウィンドウ相対の座標にする。
    virt_x: i32,
    virt_y: i32,
    virt_w: i32,
    virt_h: i32,
    /// Last WM_TIMER wall-clock stamp; used to compute real `dt` (Windows
    /// timer resolution defaults to 15ms so a hardcoded 8ms would run the
    /// animation at half speed).
    ///
    /// 直近の WM_TIMER を受けた実時刻。
    /// 実際の経過時間 dt の計算に使う。
    /// Windows タイマーの既定の分解能は 15 ms なので、8 ms 固定とするとアニメーションが約半分の速さになる。
    last_tick: Instant,
    /// Frozen launch-time config used as the template for lazily-created cursors.
    ///
    /// 起動時の設定を変更せずに保持し、必要になってから作るカーソルのひな型にする。
    template: CursorConfig,
    /// Render-side tombstone of ended session cursor keys. A `Cmd`
    /// for a key in here is dropped WITHOUT get-or-create, so an in-flight
    /// click/move from another task that lands AFTER the owning session's
    /// `Remove` can never resurrect the just-removed cursor. An explicit
    /// owner-checked revival clears the tombstone. "default" is never
    /// tombstoned for legacy direct platform calls.
    ///
    /// セッションが終了したカーソルキーの描画側の記録。
    /// 該当キーの Cmd は項目を作り直さず破棄するので、別タスクで進行中だったクリックや移動が
    /// 所有セッションの Remove より後に届いても、削除済みのカーソルは復活しない。
    /// 所有者を確認してセッションを明示的に復活させれば記録を解除する。
    /// 従来のプラットフォーム直接呼び出しを支える default は終了扱いにしない。
    ended: HashSet<CursorKey>,
    /// Cursor key whose target the overlay should currently sit above. A single
    /// layered window can occupy only one z-band, so the most-recently-touched
    /// cursor wins (mirrors macOS). `None` until the first PinAbove/Cmd.
    ///
    /// オーバーレイをすぐ上に置く対象に対応するカーソルキー。
    /// 一つのレイヤードウィンドウが占められる重なり順は一つだけ
    /// なので、macOS と同じく最後に操作されたカーソルを優先する。
    /// 最初の PinAbove または Cmd までは None。
    last_active: Option<CursorKey>,
}

/// Build the `RenderState` for a lazily-created session cursor from the
/// process launch template.
///
/// 必要時に作成するセッションカーソルの RenderState を、プロセス起動時の設定から組み立てる。
fn render_state_for_key(template: &CursorConfig, key: &str) -> RenderState {
    let mut config = template.clone();
    config.cursor_id = key.to_owned();
    RenderState::new(config)
}

/// Apply one inbound [`OverlayMsg`] to the render map (drain step). Factored
/// out as a pure function so the per-session ownership + removal lifecycle is
/// unit-testable without any Win32 window.
///
/// Returns the resolved cursor key for a `Cmd` (so the caller can track the
/// last-active key for z-order pinning); `None` for a lifecycle message.
///
/// 受信した OverlayMsg を 1 件取り出し、描画マップに適用する。
/// Win32 ウィンドウを作らなくても、セッションごとの所有関係と削除の
/// 流れを単体テストできるよう、処理を独立した関数に分けている。
///
/// Cmd なら解決したカーソルキーを返す。
/// 呼び出し元はこれで最後に操作されたキーを記録し、ウィンドウの重なり順を決められる。
/// ライフサイクルを管理するメッセージの場合は None を返す。
fn apply_msg(map: &mut RenderMap, msg: OverlayMsg) -> Option<CursorKey> {
    match msg {
        OverlayMsg::Remove(key) => {
            // The "default" cursor backs the anonymous / one-shot path and must
            // survive every session_end + the daemon lifetime.
            // default カーソルは匿名・単発の実行に使う。
            // どのセッションが終了しても削除せず、デーモンの存続中は保持し続ける。
            if key != "default" {
                map.cursors.shift_remove(&key);
                if let Ok(mut guard) = ARRIVAL_TX.lock() {
                    if let Some(m) = guard.as_mut() {
                        m.remove(&key);
                    }
                }
                if map.last_active.as_deref() == Some(key.as_str()) {
                    map.last_active = None;
                }
                // Tombstone the key so a late in-flight Cmd from another task
                // cannot re-create the just-removed cursor.
                // 終了済みのキーとして記録し、別タスクで進行中だった Cmd が
                // 遅れて届いても、削除直後のカーソルを作り直さないようにする。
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
            // 終了済みセッションのコマンドは、カーソルを取得・作成する前に破棄する。
            // この確認がないと、Remove 後に ClickPulse や MoveTo が
            // 届いたときに再登録され、再び回収されずに残ってしまう。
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

// 【補足】オーバーレイの初期化（プロセスで 1 回だけ。2 回目以降の呼び出しは OnceLock により無視）。
// 1. 容量 4096 のコマンドチャネルを作り、送信口を CMD_TX、受信口を CMD_RX_CELL に置く。
// 2. "default" カーソルだけを持つ RenderMap を作る（仮想画面の寸法は後で
//    run_overlay_thread() が実際の値に更新する。ここの 1920x1080 は仮の値）。
// 3. OS 共通部（cua_driver_core::cursor_events）から届くイベント（セッション名の表示、
//    操作の開始/終了、テーマ選択）を OverlayCommand に変換して send_command() へ流す受け口を登録する。
//    【注意】この登録は OnceLock の外にあるため、init() を呼ぶたびに再登録される。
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
            virt_x: 0,
            virt_y: 0,
            virt_w: 1920,
            virt_h: 1080,
            last_tick: Instant::now(),
            template: cfg,
            ended: HashSet::new(),
            last_active: None,
        });
    });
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

/// Send a keyed command from any thread (MCP tool, etc.). Non-blocking; drops
/// if the channel is full (old commands are less important than new ones).
///
/// Empty key = anonymous (no session declared) → no cursor; the command is
/// dropped so a cursor-less run never paints. See `tools::resolve_cursor_key`.
///
/// MCP ツールなど任意のスレッドから、キー付きのコマンドを送る。
/// 送信は待たず、チャネルが満杯なら破棄する。
/// 古いコマンドより新しいコマンドを重視するため。
///
/// 空のキーはセッションを宣言していない匿名の実行を表す。
/// カーソルなしの実行で何も描かないよう、コマンドを捨てる。
/// tools::resolve_cursor_key を参照。
// 【補足】try_send は満杯でも待たずに失敗する送信（Java の BlockingQueue.offer に相当）。
// ツールの処理をカーソル描画のために止めないための設計。送信後に wake_overlay() で
// 描画タイマーを高速周期へ戻し、すぐに反映されるようにする。
pub fn send_command(key: CursorKey, cmd: OverlayCommand) {
    if key.is_empty() {
        return;
    }
    if let Some(tx) = CMD_TX.get() {
        let _ = tx.try_send(OverlayMsg::Cmd(KeyedOverlayCommand { key, cmd }));
        wake_overlay();
    }
}

/// Kick the overlay render timer back to the ACTIVE cadence immediately so a
/// command enqueued while the loop is parked in the slow IDLE heartbeat is
/// picked up within ~8ms instead of waiting out the full idle period (issue
/// #1808). `SetTimer` may be called cross-thread for a window owned by another
/// thread, so this is safe to invoke from the MCP tool threads. No-op until the
/// overlay window exists and a no-op when already ACTIVE.
///
/// 描画タイマーをすぐ ACTIVE 周期に戻す。
/// 遅い IDLE 周期で待機中にコマンドがキューに入っても、アイドル周期全体を
/// 待たず、約 8 ms 以内に取り出せるようにする（#1808）。
/// SetTimer は別スレッドが所有するウィンドウに対しても呼び出せるため、
/// MCP ツールのスレッドから使っても安全。
/// オーバーレイウィンドウを作る前と、すでに ACTIVE 周期のときは何もしない。
#[cfg(target_os = "windows")]
fn wake_overlay() {
    use std::sync::atomic::Ordering::Relaxed;
    if TIMER_PERIOD_MS.load(Relaxed) == TIMER_MS_ACTIVE {
        return; // already ticking at frame cadence
                // すでにフレーム周期で更新しているため戻る。
    }
    let hwnd_isize = OVERLAY_HWND.load(Relaxed);
    if hwnd_isize == 0 {
        return; // overlay window not created yet
                // オーバーレイウィンドウがまだないので戻る。
    }
    // Flip the cadence flag first so a racing WM_TIMER doesn't re-park us, then
    // arm the ACTIVE-period timer. The WM_TIMER handler re-confirms the cadence
    // from render state, so an over-eager wake just costs one cheap idle tick.
    // 並行する WM_TIMER が再び休止させないよう、先に周期の
    // フラグを変更してから ACTIVE 周期のタイマーを設定する。
    // WM_TIMER のハンドラーでも描画状態から周期を確認し直すため、
    // 必要より早く起こしても軽いアイドル更新が 1 回増えるだけで済む。
    TIMER_PERIOD_MS.store(TIMER_MS_ACTIVE, Relaxed);
    // Raise the 1 ms timer resolution alongside the ACTIVE arm — this is the
    // only wake path that bypasses the WM_TIMER re-arm (it pre-stores ACTIVE,
    // so the handler's cadence flip won't fire). `timeBeginPeriod` is
    // process-global and thread-safe; the atomic in the helper keeps the
    // begin/end calls balanced across this and the render thread.
    // ACTIVE 周期に切り替えるのと同時にタイマー分解能を 1 ms に上げる。
    // この経路だけは ACTIVE を先に記録するので、WM_TIMER ハンドラー内の周期変更による再設定が行われない。
    // timeBeginPeriod はプロセス全体に作用し、スレッドセーフ。
    // 補助関数のアトミック操作で、このスレッドと描画スレッドとの間でも開始・終了の呼び出し回数をそろえる。
    set_timer_resolution_raised(true);
    unsafe {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::SetTimer;
        let hwnd = HWND(hwnd_isize as *mut _);
        SetTimer(hwnd, TIMER_ID, TIMER_MS_ACTIVE, None);
    }
}

#[cfg(not(target_os = "windows"))]
fn wake_overlay() {}

/// Convenience for callsites not yet threaded with a session key: drives the
/// seeded `"default"` cursor (the anonymous / one-shot identity).
///
/// まだセッションキーを受け渡していない呼び出し元向け。
/// 初期登録された default カーソル（匿名・単発実行用）を操作する。
pub fn send_command_default(cmd: OverlayCommand) {
    send_command("default".to_owned(), cmd);
}

/// Remove a session's owned cursor from the render collection (fired from the
/// `session_end` hook). The `"default"` key is guarded against removal on the
/// render side, so this is a no-op for it; removing an absent key (anonymous
/// session that never created a cursor) is a harmless no-op.
///
/// session_end フックから呼び、セッション所有のカーソルを描画対象から取り除く。
/// default キーは描画側で削除を防ぐので何も起きない。
/// カーソルを作成しなかった匿名セッションなど、存在しないキーを削除しても問題ない。
pub fn remove_cursor(key: CursorKey) {
    if key.is_empty() {
        return;
    }
    if let Some(tx) = CMD_TX.get() {
        let _ = tx.try_send(OverlayMsg::Remove(key));
        wake_overlay();
    }
}

/// Clear the render-side tombstone after a successful explicit session
/// revival. Cursor recreation remains lazy until the next render command.
///
/// 明示的なセッションの復活に成功したら、描画側の終了済み記録を解除する。
/// カーソルの再作成は次の描画コマンドが来るまで行わない。
pub fn revive_cursor(key: CursorKey) {
    if key.is_empty() {
        return;
    }
    if let Some(tx) = CMD_TX.get() {
        let _ = tx.try_send(OverlayMsg::Revive(key));
        wake_overlay();
    }
}

/// Returns true if the cursor for `key` is currently enabled/visible. A session
/// with no own cursor yet falls back to the seeded `"default"` cursor.
///
/// key のカーソルが現在有効で表示対象なら真を返す。
/// セッション固有のカーソルがまだなければ、初期登録済みの default を使う。
pub fn is_enabled(key: &str) -> bool {
    RENDER
        .lock()
        .ok()
        .and_then(|g| {
            g.as_ref().and_then(|m| {
                m.cursors
                    .get(key)
                    .or_else(|| m.cursors.get("default"))
                    .map(|rs| rs.core.visible)
            })
        })
        .unwrap_or(false)
}

/// Truthful render acknowledgement for lifecycle inspection. Unlike
/// [`is_enabled`], this checks the exact session key and never falls back to
/// the seeded default cursor.
///
/// ライフサイクル検査向けに、実際の描画状態を確認する。
/// is_enabled と違い、指定のセッションキーそのものを調べるため、
/// 固有カーソルがなければ既定カーソルの状態で代用しない。
pub fn is_visible_for_session(key: &str) -> bool {
    RENDER
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .as_ref()
                .and_then(|map| map.cursors.get(key))
                .map(|rs| {
                    rs.core.cfg.enabled
                        && rs.core.visible
                        && rs.core.idle_alpha >= 0.004
                        && rs.core.pos.0 >= -100.0
                })
        })
        .unwrap_or(false)
}

/// Snapshot the current motion config for `key`, falling back to the
/// `"default"` cursor's motion when that key has no own entry yet.
///
/// key のカーソルの現在の動作設定を取得する。
/// そのキーの項目がまだなければ default カーソルの設定を使う。
pub fn current_motion(key: &str) -> MotionConfig {
    RENDER
        .lock()
        .ok()
        .and_then(|g| {
            g.as_ref().and_then(|m| {
                m.cursors
                    .get(key)
                    .or_else(|| m.cursors.get("default"))
                    .map(|rs| rs.core.motion.clone())
            })
        })
        .unwrap_or_default()
}

pub fn current_theme_state(
    key: &str,
) -> Option<(
    String,
    String,
    String,
    Option<String>,
    cursor_overlay::CursorVisualState,
)> {
    let guard = RENDER.lock().ok()?;
    let map = guard.as_ref()?;
    let state = map
        .cursors
        .get(key)
        .or_else(|| map.cursors.get("default"))?;
    let (id, version, profile, fallback) = state.core.active_theme_metadata();
    Some((id, version, profile, fallback, state.core.visual.clone()))
}

/// Current screen position of the cursor for `key` (the off-screen sentinel
/// `(-200, -200)` if it has never been placed). A session with no own cursor
/// yet reports the sentinel so the click path treats it as first-placement.
///
/// key のカーソルの現在の画面座標。
/// 一度も配置されていなければ画面外の番兵値 (-200, -200) を返す。
/// セッション独自のカーソルがまだないときもこの値を返し、
/// クリック処理が初回の配置として扱えるようにする。
pub fn current_position(key: &str) -> (f64, f64) {
    RENDER
        .lock()
        .ok()
        .and_then(|g| {
            g.as_ref()
                .and_then(|m| m.cursors.get(key))
                .map(|rs| rs.core.pos)
        })
        .unwrap_or((-200.0, -200.0))
}

/// Seed a brand-new (sentinel-positioned) cursor at an on-screen start point
/// offset up-left of `(target_x, target_y)` so the immediately-following
/// `MoveTo` glides INTO the target instead of silently snapping. No-op when the
/// cursor is already on-screen or its session already ended. Returns true if a
/// seed was applied. Mirrors `platform_macos::cursor::overlay::seed_start_*`.
///
/// 座標が番兵値の新しいカーソルを、(target_x, target_y) の左上にずらした画面内の開始点に置く。
/// 直後の MoveTo が目的地に瞬間移動せず、滑らかに移動するようにする。
/// すでに画面内にある場合やセッション終了済みの場合は何もしない。
/// 開始点を設定したときは真を返す。
/// platform_macos::cursor::overlay::seed_start_* と同じ処理。
fn seed_start_if_sentinel(key: &CursorKey, target_x: f64, target_y: f64) -> bool {
    let mut guard = RENDER.lock().unwrap();
    let Some(map) = guard.as_mut() else {
        return false;
    };
    seed_start_in_map(map, key, target_x, target_y)
}

/// Pure seed step operating on a borrowed [`RenderMap`] — factored out so the
/// get-or-create + clamp logic is unit-testable without the global `RENDER`
/// static or a Win32 window.
///
/// 借用した RenderMap を使って初期位置を設定する独立した処理。
/// グローバルの RENDER や Win32 ウィンドウを使わず、必要に応じた項目の
/// 作成と画面内への座標制限を単体テストできるよう切り出してある。
// 【補足】具体例: 目的地が (500, 400) なら開始点は (360, 260)。目的地が画面左上の隅 (5, 5) で、
// 開始点を画面内に収めた結果ほぼ目的地と重なる場合は、反対側の (145, 145) から動かし始める。
// `rs.core.pos.0 < -50.0` は「まだ画面外の初期位置（番兵値 -200）にある」ことの判定。
fn seed_start_in_map(map: &mut RenderMap, key: &CursorKey, target_x: f64, target_y: f64) -> bool {
    const SEED_OFFSET: f64 = 140.0;
    let (virt_x, virt_y) = (map.virt_x as f64, map.virt_y as f64);
    let (virt_w, virt_h) = (map.virt_w as f64, map.virt_h as f64);
    // Respect the resurrection guard: never seed (and thus re-create) a cursor
    // whose session already ended.
    // 終了済みのセッションのカーソルは、開始位置の設定でも再作成してはならない。
    if map.ended.contains(key) {
        return false;
    }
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
    // Clamp into the virtual-screen frame so the seed never starts off-display.
    // 開始位置を仮想画面の範囲に収め、ディスプレイ外から移動し始めないようにする。
    if virt_w > 0.0 && virt_h > 0.0 {
        sx = sx.clamp(virt_x + 2.0, virt_x + virt_w - 2.0);
        sy = sy.clamp(virt_y + 2.0, virt_y + virt_h - 2.0);
        // If clamping collapsed the seed onto the target (target in a corner),
        // nudge the other way so there is still a visible glide distance.
        // 目的地が隅にあって、画面内に収めた結果開始点と目的地が一致した
        // 場合は、反対方向へ少しずらして目に見える移動距離を確保する。
        if (sx - target_x).abs() < 8.0 && (sy - target_y).abs() < 8.0 {
            sx = (target_x + SEED_OFFSET).min(virt_x + virt_w - 2.0);
            sy = (target_y + SEED_OFFSET).min(virt_y + virt_h - 2.0);
        }
    }
    rs.core.pos = (sx, sy);
    true
}

/// Animate the overlay cursor for `key` to `(x, y)` and suspend until the
/// planned path completes (the spring-settle phase that follows is allowed to
/// keep running — we only wait for the visible glide to land).
///
/// Returns immediately (no animation, no wait) when:
/// - the key is empty (anonymous run → no cursor), or
/// - the cursor for `key` is disabled.
///
/// A brand-new cursor still at the off-screen sentinel is first seeded
/// on-screen via [`seed_start_if_sentinel`] so its FIRST action glides in.
/// Mirrors `platform_macos::cursor::overlay::animate_cursor_to`.
///
/// key のカーソルを (x, y) まで動かし、計画した移動経路が完了するまで待つ。
/// 目に見える移動が着地するまでが待機範囲なので、その後にばねの揺れが収まる過程は続いてよい。
///
/// 以下の場合はアニメーションも待機も行わずに戻る。
/// - キーが空の場合。
///   匿名の実行にはカーソルがない。
/// - key のカーソルが無効になっている場合。
///
/// 作成直後でまだ画面外の番兵座標にあるカーソルは、seed_start_if_sentinel で先に画面内に置く。
/// これにより最初の操作から滑らかに移動する。
/// platform_macos::cursor::overlay::animate_cursor_to と同じ挙動。
// 【補足】処理手順:
// 1. 新しいカーソルなら開始点を画面内に置く（seed_start_if_sentinel）。
// 2. カーソルが無効/画面外なら何もせず戻る（待つ対象がないため）。
// 3. 到着通知の受け口（oneshot）を先に登録してから MoveTo を送る。
// 4. 描画スレッドが経路の完了時に arrival_fire() を呼ぶまで `rx.await` で待つ。
// 呼び出し元（tools/impl_.rs のクリック系ツールなど）は、この await の後に実際の操作を送るので、
// 「カーソルが着いてからクリックされる」見た目になる。`async fn` は Java の
// CompletableFuture を返すメソッドに近く、await で非同期に完了を待つ。
pub async fn animate_cursor_to(key: CursorKey, x: f64, y: f64) {
    if key.is_empty() {
        return;
    }
    // Seed a sentinel cursor on-screen so the MoveTo below glides instead of
    // being short-circuited.
    // 画面外の初期状態なら画面内に置いてから下の MoveTo に
    // 渡し、移動のアニメーションが省略されないようにする。
    seed_start_if_sentinel(&key, x, y);

    let should_animate = {
        let guard = RENDER.lock().unwrap();
        match guard.as_ref().and_then(|m| m.cursors.get(&key)) {
            Some(rs) if rs.core.cfg.enabled && rs.core.pos.0 > -50.0 => true,
            _ => false,
        }
    };
    if !should_animate {
        return;
    }

    // Install the keyed oneshot sender BEFORE issuing MoveTo, so the render
    // thread's arrival-fire can never lose a race against an immediate
    // path-end (e.g. zero-length glide).
    // MoveTo を送る前にキー別の到着通知の送信側を登録する。
    // 移動距離がゼロなどで経路が即時に完了しても、描画スレッドが先に通知して受信を取りこぼすことがない。
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    arrival_register(key.clone(), tx);

    send_command(
        key,
        OverlayCommand::MoveTo {
            x,
            y,
            // Arrive pointing upper-left (45°) — same convention as macOS /
            // Swift reference (`endAngleDegrees: 45`).
            // 到着時は左上（45°）を向く。
            // macOS／Swift 参照実装の endAngleDegrees: 45 と同じ規約。
            end_heading_radians: std::f64::consts::FRAC_PI_4,
        },
    );

    let _ = rx.await;
}

/// Spin up the overlay on a dedicated thread (STA for Win32 message loop).
/// This is a non-blocking call — the overlay runs on its own thread.
///
/// 専用スレッドでオーバーレイを起動する。
/// Win32 のメッセージループは STA 上で動き、呼び出し元は起動完了を待たずに戻る。
// 【補足】init() で保管した受信口を取り出し、"cua-overlay-win" という名前の専用スレッドで
// run_overlay_thread() を動かす。受信口は take() で取り出すので、2 回目以降の呼び出しは何もしない。
pub fn run_on_thread() {
    let rx = match CMD_RX_CELL.lock().unwrap().take() {
        Some(r) => r,
        None => return, // init() not called; overlay disabled
                        // init() が呼ばれていなければオーバーレイは無効。
    };

    let cfg = {
        let guard = RENDER.lock().unwrap();
        match &*guard {
            Some(m) => m.template.clone(),
            None => return,
        }
    };

    if !cfg.enabled {
        return;
    }

    std::thread::Builder::new()
        .name("cua-overlay-win".into())
        .spawn(move || {
            // Windows message loops must run on the same thread that created the window.
            // Windows のメッセージループは、ウィンドウを作成したのと同じスレッドで実行する必要がある。
            run_overlay_thread(cfg, rx);
        })
        .expect("spawn overlay thread");
}

// ── Animation / render state ──────────────────────────────────────────────
//
// The platform-agnostic fields + tick + apply_command + render pipeline live
// in `cursor_overlay::render_state`. What stays here is just the per-cursor
// wrapper; the virtual-screen geometry + dt stamp moved up to `RenderMap`.
// アニメーションと描画の状態
//
// プラットフォーム共通のフィールド、tick、apply_command、
// 描画処理は cursor_overlay::render_state にある。
// ここに残るのは各カーソルの状態を包む部分で、仮想画面の
// 位置・寸法と経過時間を求める時刻は RenderMap に移した。

// 【補足】カーソル 1 個分の状態。実体は OS 共通の RenderStateCore（位置、移動経路、ばね、
// クリック波紋、透明度など）で、ここでは Windows 固有の判定メソッドを足しているだけ。
struct RenderState {
    core: RenderStateCore,
}

impl RenderState {
    fn new(cfg: CursorConfig) -> Self {
        RenderState {
            core: RenderStateCore::new(cfg),
        }
    }

    /// Advance the motion state by `dt`. Returns `true` the tick the planned
    /// path completes, so the WM_TIMER handler can fire the arrival oneshot
    /// that unblocks `animate_cursor_to`.
    ///
    /// 動作状態を dt だけ進める。
    /// 計画経路が完了した更新で true を返し、WM_TIMER ハンドラーから
    /// 到着通知を送って animate_cursor_to の待機を解除できるようにする。
    fn tick(&mut self, dt: f64) -> bool {
        self.core.tick_motion(dt)
    }

    fn apply_command(&mut self, cmd: OverlayCommand) {
        // Windows uses the non-sentinel-snap behaviour for both MoveTo and
        // ClickPulse: every command updates `self.pos` unconditionally.
        // `ShowFocusRect` is not rendered on Windows — `apply_command_base`
        // returns `false` for it and we silently drop it here.
        // Windows では MoveTo と ClickPulse のどちらでも座標の番兵値を特別扱いせず、常に self.pos を更新する。
        // ShowFocusRect は Windows で描画せず、apply_command_base が
        // false を返したらここでエラーにせず破棄する。
        let _ = self.core.apply_command_base(cmd, false, false);
    }

    /// True while the render loop must keep ticking at frame cadence because
    /// the next tick can still change pixels: an in-flight glide path, a
    /// spring-settle, a click pulse, or an idle-fade actively fading
    /// (`0.004 <= idle_alpha < 1.0`). A brand-new sentinel cursor (off-screen
    /// at `(-200, -200)`), a cursor that has already faded to
    /// `idle_alpha ≈ 0`, AND a cursor resting at constant `idle_alpha == 1.0`
    /// waiting out the idle-hide countdown are all non-rendering states: the
    /// countdown phase leaves every frame pixel-identical, so compositing a
    /// full virtual-screen pixmap through it burned ~1 core for the whole
    /// `idle_hide_ms` window after every action (render-gate fix; the
    /// countdown itself is advanced by [`RenderState::in_idle_countdown`]
    /// ticks at the slow cadence).
    ///
    /// 次の更新でピクセルが変わる可能性があり、フレーム周期を維持する必要がある間は真。
    /// 移動中の経路、ばねの揺れ、クリックの波紋、進行中の
    /// アイドルフェード（0.004 <= idle_alpha < 1.0）が該当する。
    /// 作成直後で画面外の (-200, -200) にいるとき、idle_alpha がほぼ 0 まで下が
    /// ったとき、idle_alpha == 1.0 のまま自動非表示の開始を待つときには描画しない。
    /// 待機中の全フレームは同一なのに、以前は操作のたびに idle_hide_ms の
    /// 期間中ずっと仮想画面全体を合成し、CPU 約 1 コアを使っていた。
    /// カウントダウンの時間は RenderState::in_idle_countdown に該当するカーソルを遅い周期で更新して進める。
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    fn needs_frame_tick(&self) -> bool {
        self.core.path.is_some()
            || self.core.spring.is_some()
            || self.core.click_t.is_some()
            || self.core.session_badge_needs_frame_tick()
            || (self.core.motion.idle_hide_ms > 0.0
                && self.core.visible
                && self.core.pos.0 >= -100.0
                && self.core.idle_alpha >= 0.004
                && self.core.idle_alpha < 1.0)
    }

    /// True while the cursor rests on-screen at full alpha with idle-hide
    /// pending: pixels are static (alpha pinned at 1.0) but `idle_secs` must
    /// keep accruing wall-clock time so the fade still starts on schedule.
    /// Ticked at the slow IDLE cadence; see the `real_dt` catch-up in the
    /// WM_TIMER handler, which compensates for the 0.05 s motion-dt clamp.
    ///
    /// 非表示にするまでの待機中で、カーソルが完全に不透明なまま画面上に静止している間は真。
    /// ピクセルは変化しないが、予定時刻にフェードが始まるよう idle_secs に実時間を加算する。
    /// 遅い IDLE 周期で更新し、移動計算用の dt に 0.05 秒の上限を
    /// 設けた分は WM_TIMER ハンドラー内で real_dt を使って補う。
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    fn in_idle_countdown(&self) -> bool {
        self.core.path.is_none()
            && self.core.spring.is_none()
            && self.core.click_t.is_none()
            && self.core.motion.idle_hide_ms > 0.0
            && self.core.visible
            && self.core.pos.0 >= -100.0
            && self.core.idle_alpha >= 1.0
    }
}

/// True if ANY owned cursor still needs frame ticks (animation / fade in
/// progress). When this is false the render loop is fully quiescent: the last
/// emitted frame already left the layered window in its resting / cleared
/// state, so the timer can drop to a slow idle cadence and skip the expensive
/// composite + `UpdateLayeredWindow` until the next command wakes it.
///
/// 所有するカーソルのどれかでアニメーションまたはフェードが進行中で、フレーム更新が必要なら真。
/// すべて静止すると、直前のフレームでレイヤードウィンドウは静止時または消去済みの状態になる。
/// 次のコマンドで起きるまでタイマーを遅いアイドル周期に下げ、
/// 負荷の大きい合成と UpdateLayeredWindow を省略できる。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn render_map_needs_frame_tick(map: &RenderMap) -> bool {
    map.cursors.values().any(RenderState::needs_frame_tick)
}

// ── Win32 message-loop thread ─────────────────────────────────────────────
// Win32 のメッセージループ用スレッド

// 【補足】描画スレッドの本体。処理手順:
// 1. 全モニターを含む仮想画面の位置と大きさを取得し、RenderMap に反映する。
// 2. ウィンドウクラスを登録し、仮想画面全体を覆うポップアップウィンドウを作る。
//    拡張スタイルの意味: TRANSPARENT=マウス入力を下のウィンドウへ素通しする、
//    LAYERED=ピクセル単位の透明度を使う、NOACTIVATE=クリックされてもアクティブにならない、
//    TOOLWINDOW=タスクバーや Alt+Tab に出さない。
// 3. 描画タイマー（SetTimer）を高速周期で開始し、hwnd と受信口をグローバル変数に保存する
//    （wnd_proc はコールバックなので引数で状態を受け取れないため）。
// 4. GetMessageW のループでメッセージを処理し続ける。WM_TIMER が来るたびに wnd_proc で描画する。
#[cfg(target_os = "windows")]
fn run_overlay_thread(cfg: CursorConfig, rx: std::sync::mpsc::Receiver<OverlayMsg>) {
    use windows::core::PCWSTR;
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::*;

    // NOTE: the 1 ms multimedia timer resolution (`timeBeginPeriod`) is NOT
    // raised unconditionally here any more — it is scoped to the ACTIVE
    // render cadence via `set_timer_resolution_raised` so an idle daemon no
    // longer holds the global resolution at 1 ms for its whole lifetime
    // (it raises system-wide timer-interrupt/wakeup rates and power draw).
    // ここで常に timeBeginPeriod を呼んでマルチメディアタイマーの分解能を 1 ms に上げるのはやめた。
    // set_timer_resolution_raised により ACTIVE の描画期間だけに限定する。
    // デーモンがアイドルでも常に 1 ms を要求していると、システム全体で
    // タイマー割り込みや CPU のウェイクアップが増え、消費電力が上がるため。

    // Collect virtual screen bounds (all monitors).
    // すべてのモニターを含む仮想画面の範囲を取得する。
    let virt_x = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let virt_y = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let virt_w = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) };
    let virt_h = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) };

    // Update render map with virtual screen bounds.
    // 仮想画面の範囲を描画マップに反映する。
    {
        let mut guard = RENDER.lock().unwrap();
        if let Some(map) = guard.as_mut() {
            map.virt_x = virt_x;
            map.virt_y = virt_y;
            map.virt_w = virt_w;
            map.virt_h = virt_h;
            map.last_tick = Instant::now();
        }
    }

    // Register window class. Class + title use the `Cua.` namespace.
    // ウィンドウクラスを登録する。
    // クラス名とタイトルには Cua. 名前空間を使う。
    let class_name_w: Vec<u16> = "Cua.AgentCursorOverlay\0".encode_utf16().collect();
    let title_w: Vec<u16> = format!("Cua.AgentCursorOverlay.{}\0", cfg.cursor_id)
        .encode_utf16()
        .collect();

    let hinstance = unsafe { GetModuleHandleW(PCWSTR::null()).unwrap_or_default() };

    let wc = WNDCLASSEXW {
        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
        style: CS_HREDRAW | CS_VREDRAW,
        lpfnWndProc: Some(wnd_proc),
        hInstance: hinstance.into(),
        lpszClassName: PCWSTR(class_name_w.as_ptr()),
        ..Default::default()
    };
    unsafe {
        RegisterClassExW(&wc);
    } // ignore error if already registered
      // クラスがすでに登録されている場合のエラーは無視する。

    // WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
    // 入力透過・レイヤード・非アクティブ・ツールウィンドウの 4 つの拡張スタイルを組み合わせる。
    let ex_style = WS_EX_TRANSPARENT | WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;
    let style = WS_POPUP;

    let hwnd = unsafe {
        CreateWindowExW(
            ex_style,
            PCWSTR(class_name_w.as_ptr()),
            PCWSTR(title_w.as_ptr()),
            style,
            virt_x,
            virt_y,
            virt_w,
            virt_h,
            None,
            None,
            hinstance,
            None,
        )
    };

    if hwnd.is_err() {
        tracing::error!("Win32 overlay: CreateWindowExW failed");
        return;
    }
    let hwnd = hwnd.unwrap();

    // Show without activation (mirrors ShowWithoutActivation in C# ref).
    // アクティブ化せずに表示する。
    // C# 参照実装の ShowWithoutActivation と同じ。
    unsafe {
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }

    // Arm the render timer in the ACTIVE cadence (~125 Hz) so the very first
    // frames (seed glide / startup) are smooth. The WM_TIMER handler drops it
    // to the slow IDLE cadence as soon as every cursor goes quiescent and
    // re-arms ACTIVE the instant a command arrives (issue #1808).
    // 起動直後の移動など、最初のフレームから滑らかに表示する
    // ため、描画タイマーを ACTIVE 周期（約 125 Hz）で開始する。
    // 全カーソルが静止すると WM_TIMER ハンドラーが遅い IDLE 周期に
    // 落とし、コマンドが来たら直ちに ACTIVE に戻す（#1808）。
    unsafe {
        SetTimer(hwnd, TIMER_ID, TIMER_MS_ACTIVE, None);
    }
    TIMER_PERIOD_MS.store(TIMER_MS_ACTIVE, std::sync::atomic::Ordering::Relaxed);
    // Timer starts ACTIVE, so the 1 ms resolution is needed until the first
    // quiescent tick parks the loop (and lowers it again).
    // タイマーは ACTIVE で起動するので、最初に全カーソルが
    // 静止してループが休止するまでは 1 ms の分解能が必要。
    // その時点で分解能も戻す。
    set_timer_resolution_raised(true);

    // Store hwnd and rx globally for the wnd_proc callback.
    // wnd_proc コールバックから使えるよう hwnd と rx をグローバルに保存する。
    OVERLAY_HWND.store(hwnd.0 as isize, std::sync::atomic::Ordering::Relaxed);
    *CMD_RX_WIN.lock().unwrap() = Some(rx);
    LAST_ZTICK.store(0, std::sync::atomic::Ordering::Relaxed);
    let _ = Z_ORDER.set(WinZOrderEnforcer {
        hwnd_isize: hwnd.0 as isize,
    });

    // Standard Win32 message loop.
    // 標準の Win32 メッセージループ。
    let mut msg = MSG::default();
    unsafe {
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }

    // Message loop ended (WM_DESTROY): release the raised timer resolution
    // if the loop went down while still at the ACTIVE cadence.
    // WM_DESTROY でメッセージループが終了した。
    // まだ ACTIVE 周期で分解能を上げていた場合は要求を解除する。
    set_timer_resolution_raised(false);
}

#[cfg(not(target_os = "windows"))]
fn run_overlay_thread(_cfg: CursorConfig, _rx: std::sync::mpsc::Receiver<OverlayMsg>) {
    // No-op on non-Windows targets (cross-compile guard).
    // Windows 以外のターゲットでは何もしない。
    // プラットフォームをまたいでコンパイルできるようにするため。
}

// ── Win32 globals (only used on Windows) ─────────────────────────────────
// Win32 専用のグローバル状態

// 【補足】OVERLAY_HWND: オーバーレイウィンドウのハンドル（0 なら未作成）。wake_overlay() が参照する。
// CMD_RX_WIN: 描画スレッドが WM_TIMER ごとに読むコマンド受信口。
// LAST_ZTICK: 最後に重なり順を補正した時刻（ms）。80ms 間隔の制御に使う。
// Z_ORDER: 重なり順を補正する WinZOrderEnforcer（ウィンドウ作成後に 1 回だけ設定）。
static OVERLAY_HWND: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);
static CMD_RX_WIN: Mutex<Option<std::sync::mpsc::Receiver<OverlayMsg>>> = Mutex::new(None);
static LAST_ZTICK: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static Z_ORDER: OnceLock<WinZOrderEnforcer> = OnceLock::new();

// ── Scoped multimedia timer resolution ────────────────────────────────────
//
// `timeBeginPeriod(1)` raises the GLOBAL Windows timer resolution to 1 ms —
// more timer interrupts and CPU wakeups machine-wide. The overlay only needs
// it while WM_TIMER runs at the 8 ms ACTIVE cadence, so it is raised on the
// IDLE→ACTIVE flip and released on ACTIVE→IDLE instead of being held for the
// daemon's whole lifetime (the old behaviour leaked it: `timeBeginPeriod` at
// thread start with no `timeEndPeriod` anywhere).
// 必要な期間だけ変更するマルチメディアタイマーの分解能
//
// timeBeginPeriod(1) で Windows のタイマー分解能を 1 ms に上げると、
// マシン全体のタイマー割り込みと CPU のウェイクアップが増える。
// オーバーレイが必要とするのは WM_TIMER が 8 ms の ACTIVE 周期で動いている間だけ
// なので、IDLE から ACTIVE に変わる時点で要求し、逆の切り替えで解除する。
// 以前はスレッド起動時に timeBeginPeriod を呼ぶだけ
// で timeEndPeriod がなく、デーモンの存続中ずっと要求が残っていた。
/// Tracks whether we currently hold a `timeBeginPeriod(1)` request. The lock
/// covers both the state transition and the WinMM call: an atomic swap alone
/// permits `timeEndPeriod` on one thread to overtake a delayed
/// `timeBeginPeriod` on another, leaving the process raised while the flag
/// says it is not.
///
/// 現在 timeBeginPeriod(1) の要求を保持しているかを記録する。
/// 状態の切り替えと WinMM 呼び出しを同じロックで保護する。
/// フラグをアトミックに更新するだけでは、あるスレッドで遅れた timeBeginPeriod より先に別の
/// スレッドの timeEndPeriod が実行され、フラグは解除済みなのに実際の分解能は上がったままになる。
static TIMER_RES_RAISED: Mutex<bool> = Mutex::new(false);

#[cfg(target_os = "windows")]
fn set_timer_resolution_raised(raise: bool) {
    use windows::Win32::Media::{timeBeginPeriod, timeEndPeriod};
    let mut raised = TIMER_RES_RAISED
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if *raised == raise {
        return;
    }
    unsafe {
        if raise {
            let _ = timeBeginPeriod(1);
        } else {
            let _ = timeEndPeriod(1);
        }
    }
    *raised = raise;
}

#[cfg(not(target_os = "windows"))]
fn set_timer_resolution_raised(_raise: bool) {}

// ── Dirty-rect render surface ─────────────────────────────────────────────
//
// The composite path used to rebuild everything per frame: allocate + zero a
// full virtual-screen RGBA pixmap (~28 MB on a large desktop), create a full
// DIB section, swizzle EVERY pixel RGBA→BGRA, `UpdateLayeredWindow` the whole
// surface, then free it all — ~52 ms/frame measured, which saturated a core
// whenever the loop ran at frame cadence. Cursors only ever touch a tiny
// region, so the surface is now persistent and only the union of last frame's
// and this frame's cursor bounds is cleared, repainted, swizzled, and pushed
// via `UpdateLayeredWindowIndirect(prcDirty)`. The surface is freed whenever
// the loop parks at the IDLE cadence (the DWM keeps its own copy of the
// layered surface), so idle memory returns to baseline.
// 更新が必要な矩形だけを描くための描画面
//
// 従来は毎フレーム、仮想画面全体の RGBA pixmap（大きなデスクトップでは約 28 MB）を
// 確保してゼロで埋め、同じ寸法の DIB セクションを作り、全ピクセルを RGBA から BGRA に
// 並べ替えて UpdateLayeredWindow で全体を転送し、すべて解放していた。
// 実測で 1 フレーム約 52 ms を要し、描画中は CPU の 1 コアを使い切った。
// カーソルが占めるのはごく小さな領域なので、現在は描画面を保持し、前のフレームと現在のフレームの
// カーソルを囲む矩形の和だけを消去・再描画・変換して UpdateLayeredWindowIndirect(prcDirty) で転送する。
// ループが IDLE 周期で休止したら描画面は解放し、メモリ使用量を元に戻す。
// DWM はレイヤードウィンドウの内容のコピーを保持している。

/// Half-open pixel rect `[x0, x1) × [y0, y1)` in overlay-window-local
/// coordinates.
///
/// オーバーレイウィンドウ内のピクセル単位の矩形。
/// 横は [x0, x1)、縦は [y0, y1) の半開区間で表す。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq)]
struct DirtyRect {
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
}

// 【補足】union は 2 つの矩形をどちらも含む最小の矩形を返す（片方が None ならもう片方をそのまま返す）。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
impl DirtyRect {
    fn union(a: Option<DirtyRect>, b: Option<DirtyRect>) -> Option<DirtyRect> {
        match (a, b) {
            (Some(a), Some(b)) => Some(DirtyRect {
                x0: a.x0.min(b.x0),
                y0: a.y0.min(b.y0),
                x1: a.x1.max(b.x1),
                y1: a.y1.max(b.y1),
            }),
            (r, None) | (None, r) => r,
        }
    }

    /// Clamp to `[0, w) × [0, h)`; `None` if nothing remains.
    ///
    /// 幅 [0, w)、高さ [0, h) の範囲に収める。
    /// 残る部分がなければ None を返す。
    fn clamped(self, w: i32, h: i32) -> Option<DirtyRect> {
        let r = DirtyRect {
            x0: self.x0.max(0),
            y0: self.y0.max(0),
            x1: self.x1.min(w),
            y1: self.y1.min(h),
        };
        (r.x1 > r.x0 && r.y1 > r.y0).then_some(r)
    }
}

/// Conservative half-extent for the checked-in theme plus the session badge.
/// The badge is up to 188 px wide and clamps independently at display edges,
/// so a cursor at an edge can have badge pixels almost 188 px to one side.
/// Custom themes use a full-surface dirty rect because their bounded artifact
/// coordinates can legitimately extend beyond this default-theme envelope.
///
/// 同梱テーマとセッションバッジがカーソルから各方向に広がる範囲を、余裕を持って見積もる。
/// バッジの幅は最大 188 px で、画面端ではカーソルと独立して画面内に
/// 収めるため、端のカーソルの片側に 188 px 近く広がる場合がある。
/// カスタムテーマの素材は許された座標範囲内でもこの既定テーマの
/// 領域からはみ出し得るので、画面全体を更新対象にする。
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const CURSOR_PAD: i32 = cursor_overlay::session_badge::BADGE_MAX_WIDTH as i32 + 12;

// 【補足】再利用する描画面。tiny-skia の pixmap（RGBA の作業用画像）に描き、変化した部分だけを
// GDI の DIB セクション（Windows が扱える BGRA のビットマップ）へコピーして画面に送る。
// GDI のハンドルは Drop で解放する（Java の close() を自動で呼ぶイメージ）。
#[cfg(target_os = "windows")]
struct WinSurface {
    pixmap: tiny_skia::Pixmap,
    /// Memory DC with the DIB selected, stored as isize (HDC is !Send).
    ///
    /// DIB を選択したメモリ DC。
    /// HDC は Send ではないため isize として保持する。
    hdc_mem: isize,
    /// The DIB section bitmap handle.
    ///
    /// DIB セクションのビットマップハンドル。
    hbmp: isize,
    /// Pointer to the DIB's BGRA pixel bits (owned by the DIB section).
    ///
    /// DIB セクションが所有する BGRA ピクセルデータへのポインター。
    bits: *mut u8,
    w: i32,
    h: i32,
    virt_x: i32,
    virt_y: i32,
}

#[cfg(target_os = "windows")]
impl WinSurface {
    unsafe fn create(virt_x: i32, virt_y: i32, w: i32, h: i32) -> Option<WinSurface> {
        use windows::Win32::Graphics::Gdi::*;

        let pixmap = tiny_skia::Pixmap::new(w.max(1) as u32, h.max(1) as u32)?;
        let hdc_screen = GetDC(None);
        let hdc_mem = CreateCompatibleDC(hdc_screen);
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h, // negative = top-down
                // 高さを負にすると上の行から順に格納する。
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits_ptr = std::ptr::null_mut::<std::ffi::c_void>();
        let hbmp = CreateDIBSection(hdc_mem, &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0);
        ReleaseDC(None, hdc_screen);
        let Ok(hbmp) = hbmp else {
            let _ = DeleteDC(hdc_mem);
            return None;
        };
        if bits_ptr.is_null() {
            let _ = DeleteObject(hbmp);
            let _ = DeleteDC(hdc_mem);
            return None;
        }
        SelectObject(hdc_mem, hbmp);
        Some(WinSurface {
            pixmap,
            hdc_mem: hdc_mem.0 as isize,
            hbmp: hbmp.0 as isize,
            bits: bits_ptr as *mut u8,
            w,
            h,
            virt_x,
            virt_y,
        })
    }

    /// Zero the pixmap pixels inside `r` (rect must already be clamped).
    ///
    /// pixmap のうち矩形 r 内のピクセルをゼロで埋める。
    /// r はあらかじめ描画範囲に収めておく。
    fn clear_rect(&mut self, r: DirtyRect) {
        let w = self.w as usize;
        let data = self.pixmap.data_mut();
        let row_len = (r.x1 - r.x0) as usize * 4;
        for y in r.y0..r.y1 {
            let start = (y as usize * w + r.x0 as usize) * 4;
            data[start..start + row_len].fill(0);
        }
    }

    /// Copy the pixels inside `r` from the pixmap (premultiplied RGBA) into
    /// the DIB bits (premultiplied BGRA). Only the dirty region is touched —
    /// this replaces the old full-surface per-frame swizzle.
    ///
    /// 矩形 r のピクセルだけを pixmap の乗算済み RGBA から DIB の乗算済み BGRA へコピーする。
    /// 更新領域だけを処理し、毎フレーム描画面全体の成分を並べ替えていた処理を置き換える。
    fn swizzle_rect(&mut self, r: DirtyRect) {
        let w = self.w as usize;
        let src = self.pixmap.data();
        // SAFETY: `bits` points at a live DIB section of exactly w*h*4 bytes;
        // the DIB outlives `self` (freed only in Drop) and only this (overlay)
        // thread touches it.
        // bits は有効な DIB セクションの正確に w*h*4 バイトの領域を指す。
        // DIB は Drop でのみ解放するため self の使用中は存続し、このオーバーレイスレッドだけがアクセスする。
        let dst = unsafe { std::slice::from_raw_parts_mut(self.bits, w * self.h as usize * 4) };
        for y in r.y0..r.y1 {
            let row = (y as usize * w + r.x0 as usize) * 4;
            let row_end = (y as usize * w + r.x1 as usize) * 4;
            let (s, d) = (&src[row..row_end], &mut dst[row..row_end]);
            for i in (0..s.len()).step_by(4) {
                d[i] = s[i + 2]; // B
                d[i + 1] = s[i + 1]; // G
                d[i + 2] = s[i]; // R
                d[i + 3] = s[i + 3]; // A
            }
        }
    }
}

#[cfg(target_os = "windows")]
impl Drop for WinSurface {
    fn drop(&mut self) {
        use windows::Win32::Graphics::Gdi::{DeleteDC, DeleteObject, HBITMAP, HDC};
        unsafe {
            let _ = DeleteObject(HBITMAP(self.hbmp as *mut _));
            let _ = DeleteDC(HDC(self.hdc_mem as *mut _));
        }
    }
}

// 【補足】thread_local! はスレッドごとに独立した変数（Java の ThreadLocal に相当）。
// 描画スレッドだけが使うのでロックが不要になる。RefCell/Cell は実行時に借用を検査する
// 内部可変の入れ物で、単一スレッド内で値を書き換えるために使う。
#[cfg(target_os = "windows")]
thread_local! {
    /// The persistent render surface. Overlay-thread only. `None` while the
    /// loop is parked at the IDLE cadence (freed to keep idle memory flat).
    ///
    /// オーバーレイスレッドだけが使う、再利用可能な描画面。
    /// ループが IDLE 周期で休止している間はメモリ使用量が増えないよう解放し、None とする。
    static SURFACE: std::cell::RefCell<Option<WinSurface>> =
        const { std::cell::RefCell::new(None) };
    /// Window-local region painted by the previous rendered frame. Survives
    /// surface teardown so the first frame after a re-park correctly clears
    /// the stale cursor pixels the DWM is still displaying.
    ///
    /// 前に描画したフレームがウィンドウ内で占めた領域。
    /// 描画面を解放した後も保持し、休止から復帰した最初のフレームで、DWM が
    /// まだ表示している古いカーソルのピクセルを正しく消去できるようにする。
    static PREV_DIRTY: std::cell::Cell<Option<DirtyRect>> =
        const { std::cell::Cell::new(None) };
    /// The first `UpdateLayeredWindowIndirect` for each newly-created surface
    /// must push the full surface to establish the layered-window backing
    /// store. Surface recreation and idle teardown reset this flag.
    ///
    /// 新しい描画面で最初に UpdateLayeredWindowIndirect を呼ぶときは、
    /// レイヤードウィンドウの保存領域を初期化するために面全体を転送する。
    /// 描画面を再作成したとき、またはアイドル時に解放したときは、このフラグを戻す。
    static FIRST_PRESENT: std::cell::Cell<bool> = const { std::cell::Cell::new(true) };
}

/// Paint this frame's cursors into the persistent surface and return the
/// window-local region that must be pushed to the screen (`None` = nothing
/// painted and nothing stale to erase — skip the present entirely).
///
/// 今回のカーソルを保持中の描画面に描き、画面に転送すべきウィンドウ相対の領域を返す。
/// 描くものも消すべき古いピクセルもなければ None とし、画面への転送を丸ごと省く。
// 【補足】処理手順:
// 1. 仮想画面の大きさが変わった（またはまだない）なら描画面を作り直す。
// 2. 表示中の各カーソルの周囲 CURSOR_PAD ピクセル（カスタムテーマなら画面全体）を合わせた
//    「今回の領域」を求める。
// 3. 前回の領域と今回の領域を消去し、全カーソルを描き直す。
// 4. 前回 ∪ 今回 の範囲だけ RGBA→BGRA 変換して、その範囲を返す（前回の位置に残った古い
//    カーソルを消すため、前回分も転送対象に含める）。
#[cfg(target_os = "windows")]
fn composite_dirty(map: &RenderMap) -> Option<DirtyRect> {
    let (w, h) = (map.virt_w.max(1), map.virt_h.max(1));
    SURFACE.with(|cell| {
        let mut slot = cell.borrow_mut();
        if slot.as_ref().map(|s| (s.virt_x, s.virt_y, s.w, s.h))
            != Some((map.virt_x, map.virt_y, w, h))
        {
            *slot = unsafe { WinSurface::create(map.virt_x, map.virt_y, w, h) };
            FIRST_PRESENT.with(|first| first.set(true));
        }
        let surf = slot.as_mut()?;

        // Union of every cursor that will produce pixels this frame
        // (mirrors paint_cursor's own visibility early-return).
        // このフレームでピクセルを描く全カーソルの領域の和。
        // paint_cursor が表示対象でない場合にすぐ戻る判定と一致させる。
        let mut current: Option<DirtyRect> = None;
        for rs in map.cursors.values() {
            if !rs.core.visible || rs.core.pos.0 < -100.0 || rs.core.idle_alpha < 0.004 {
                continue;
            }
            let cx = (rs.core.pos.0 - map.virt_x as f64).round() as i32;
            let cy = (rs.core.pos.1 - map.virt_y as f64).round() as i32;
            let custom_theme = rs
                .core
                .theme
                .as_deref()
                .is_some_and(|theme| theme.id != cursor_overlay::DEFAULT_THEME_ID);
            let r = if custom_theme {
                Some(DirtyRect {
                    x0: 0,
                    y0: 0,
                    x1: w,
                    y1: h,
                })
            } else {
                DirtyRect {
                    x0: cx - CURSOR_PAD,
                    y0: cy - CURSOR_PAD,
                    x1: cx + CURSOR_PAD,
                    y1: cy + CURSOR_PAD,
                }
                .clamped(w, h)
            };
            current = DirtyRect::union(current, r);
        }

        let prev = PREV_DIRTY.with(std::cell::Cell::get);
        for r in [prev, current].into_iter().flatten() {
            surf.clear_rect(r);
        }
        for rs in map.cursors.values() {
            cursor_overlay::paint_cursor(
                &mut surf.pixmap,
                &rs.core,
                map.virt_x as f64,
                map.virt_y as f64,
                None, // focus-rect is macOS-only
                // フォーカス矩形は macOS だけで描画する。
                1.0,
            );
        }
        PREV_DIRTY.with(|p| p.set(current));

        let upload = DirtyRect::union(prev, current)?;
        surf.swizzle_rect(upload);
        Some(upload)
    })
}

/// Push `dirty` from the persistent surface to the layered window via
/// `UpdateLayeredWindowIndirect`. The DWM copies the region into its own
/// backing store, so the surface itself may be freed afterwards.
///
/// 保持中の描画面から dirty の領域を UpdateLayeredWindowIndirect でレイヤードウィンドウに転送する。
/// DWM はその領域を自分の保存領域にコピーするので、転送後にこちらの描画面を解放してもよい。
#[cfg(target_os = "windows")]
unsafe fn present_surface(hwnd: windows::Win32::Foundation::HWND, dirty: DirtyRect) {
    use windows::Win32::Foundation::{COLORREF, POINT, RECT, SIZE};
    use windows::Win32::Graphics::Gdi::{GetDC, ReleaseDC, BLENDFUNCTION, HDC};
    use windows::Win32::UI::WindowsAndMessaging::{
        UpdateLayeredWindowIndirect, ULW_ALPHA, UPDATELAYEREDWINDOWINFO,
    };

    SURFACE.with(|cell| {
        let slot = cell.borrow();
        let Some(surf) = slot.as_ref() else { return };
        let dirty = if FIRST_PRESENT.with(std::cell::Cell::get) {
            DirtyRect {
                x0: 0,
                y0: 0,
                x1: surf.w,
                y1: surf.h,
            }
        } else {
            dirty
        };
        let hdc_screen = GetDC(None);
        let pt_dst = POINT {
            x: surf.virt_x,
            y: surf.virt_y,
        };
        let sz = SIZE {
            cx: surf.w,
            cy: surf.h,
        };
        let pt_src = POINT { x: 0, y: 0 };
        let blend = BLENDFUNCTION {
            BlendOp: 0, // AC_SRC_OVER （元画像を上に重ねる合成）
            BlendFlags: 0,
            SourceConstantAlpha: 255,
            AlphaFormat: 1, // AC_SRC_ALPHA （ピクセルごとのアルファ値を使う）
        };
        let rc_dirty = RECT {
            left: dirty.x0,
            top: dirty.y0,
            right: dirty.x1,
            bottom: dirty.y1,
        };
        let info = UPDATELAYEREDWINDOWINFO {
            cbSize: std::mem::size_of::<UPDATELAYEREDWINDOWINFO>() as u32,
            hdcDst: hdc_screen,
            pptDst: &pt_dst,
            psize: &sz,
            hdcSrc: HDC(surf.hdc_mem as *mut _),
            pptSrc: &pt_src,
            crKey: COLORREF(0),
            pblend: &blend,
            dwFlags: ULW_ALPHA,
            prcDirty: &rc_dirty,
        };
        if UpdateLayeredWindowIndirect(hwnd, &info).as_bool() {
            FIRST_PRESENT.with(|f| f.set(false));
        }
        ReleaseDC(None, hdc_screen);
    });
}

// ── Idle render gate (issue #1808) ────────────────────────────────────────
//
// The overlay window timer is re-armed between three cadences:
//   * ACTIVE  (`TIMER_MS_ACTIVE`, ~125 Hz) while any cursor is animating /
//     fading — this is what produces a smooth glide + click pulse.
//   * HOVER   (`TIMER_MS_HOVER`, 12.5 Hz) while a revealed cursor can show its
//     session badge again under the user's hardware pointer.
//   * IDLE    (`TIMER_MS_IDLE`, a slow heartbeat) when every cursor is
//     quiescent — the handler then only drains the command channel cheaply
//     and re-arms ACTIVE the instant a command arrives. No full-screen pixmap
//     allocation, no RGBA→BGRA copy, no UpdateLayeredWindow while idle.
//
// Before this gate the timer ran at ~125 Hz unconditionally and every tick
// allocated a virtual-screen pixmap, swizzled it pixel-by-pixel, and blitted
// it with UpdateLayeredWindow — burning 60–85% of a core with the cursor
// static (issue #1808). `TIMER_PERIOD_MS` is the cadence the timer is currently
// armed at; the WM_TIMER handler flips it based on `render_map_needs_frame_tick`.
// アイドル時の再描画の判定（#1808）
//
// オーバーレイウィンドウのタイマーは次の 3 周期を切り替える。
// ACTIVE（TIMER_MS_ACTIVE、約 125 Hz）は、いずれかのカーソルがアニメーションまたは
// フェードの途中にある間に使い、滑らかな移動とクリックの波紋を描く。
// HOVER（TIMER_MS_HOVER、12.5 Hz）は、表示済みのカーソルがユーザーの
// ハードウェアポインターの下でセッションバッジを再表示できる間に使う。
// IDLE（TIMER_MS_IDLE、遅い定期更新）は、すべてのカーソルが静止した場合に使う。
// コマンドチャネルだけを低コストで読み、コマンドが届けばすぐ ACTIVE に戻す。
// アイドル中は全画面 pixmap の確保、RGBA から BGRA へのコピー、UpdateLayeredWindow を行わない。
//
// この判定を導入する前は常に約 125 Hz でタイマーを動かし、毎回、仮想画面サイズの pixmap の
// 確保、全ピクセルの成分の並べ替え、UpdateLayeredWindow による転送を行っていた。
// カーソルが静止していても CPU の 1 コアの 60～85% を消費していた（#1808）。
// 現在設定中の周期を TIMER_PERIOD_MS に保持し、WM_TIMER
// ハンドラーが render_map_needs_frame_tick の結果に応じて切り替える。
const TIMER_ID: usize = 1;
const TIMER_MS_ACTIVE: u32 = 8; // ~125 Hz, matches the C# reference render rate
                                // 約 125 Hz。
                                // C# 参照実装の描画周期とそろえる。
const TIMER_MS_HOVER: u32 = 80; // low-cost hardware-pointer hover sampling
                                // ハードウェアポインターが上にあるかを低コストで確認する周期。
const TIMER_MS_IDLE: u32 = 250; // slow heartbeat: drain channel, stay responsive
                                // チャネルを定期的に読み、応答性を保つための遅い周期。
/// Current armed timer cadence in ms. Compared against the desired cadence each
/// WM_TIMER so we only call `SetTimer` when the desired cadence changes.
///
/// 現在設定しているタイマー周期（ms）。
/// WM_TIMER ごとに必要な周期と比較し、変更時にだけ SetTimer を呼ぶ。
static TIMER_PERIOD_MS: std::sync::atomic::AtomicU32 =
    std::sync::atomic::AtomicU32::new(TIMER_MS_ACTIVE);

// ── Window procedure ──────────────────────────────────────────────────────
// ウィンドウプロシージャー

// 【補足】ウィンドウプロシージャー: Windows がこのウィンドウ宛てのメッセージごとに呼ぶコールバック
// （Java の Swing でいうイベントリスナーに近い）。`extern "system"` は Win32 の呼び出し規約で
// 呼べる関数にする指定。主要な処理は WM_TIMER で、1 回の呼び出しで次を行う:
//   1. （任意）FPS 計測ファイルへの記録。
//   2. コマンドチャネルを空になるまで読み、apply_msg() で RenderMap に反映する。
//   3. 経過時間 dt で全カーソルのアニメーションを進め、到着したカーソルを記録する。
//   4. 変化があり得るときだけ、重なり順の基準ウィンドウを決め、composite_dirty() で描画する。
//   5. 描画した場合は present_surface() で画面に転送し、80ms ごとに重なり順を補正する。
//   6. 到着したカーソルの arrival_fire() を呼び、animate_cursor_to() の待機を解除する。
//   7. 次のタイマー周期（ACTIVE/HOVER/IDLE）を決め、IDLE に落ちたら描画面を解放する。
// WM_DESTROY ではメッセージループを終了させ、それ以外は既定の処理（DefWindowProcW）に任せる。
#[cfg(target_os = "windows")]
unsafe extern "system" fn wnd_proc(
    hwnd: windows::Win32::Foundation::HWND,
    msg: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::Foundation::*;
    use windows::Win32::UI::WindowsAndMessaging::*;

    match msg {
        WM_TIMER => {
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;

            // ── Optional overlay-FPS probe ───────────────────────────────────
            // Set CUA_DRIVER_RS_OVERLAY_FPS_FILE=<path> to append a measured
            // render-FPS line ~once/sec. Diagnostic only; when the env var is
            // unset this is a single OnceLock read + branch (no behaviour change).
            // オーバーレイのフレームレートを任意で計測する。
            // CUA_DRIVER_RS_OVERLAY_FPS_FILE にパスを設定すると、約 1 秒ごとに描画 FPS の実測値を 1 行追記する。
            // 診断専用で、未設定時は OnceLock の読み出しと分岐が 1 回あるだけで動作に影響しない。
            {
                use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
                static FPS_PATH: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
                static FPS_FRAMES: AtomicU64 = AtomicU64::new(0);
                static FPS_LAST: AtomicU64 = AtomicU64::new(0);
                if let Some(path) =
                    FPS_PATH.get_or_init(|| std::env::var("CUA_DRIVER_RS_OVERLAY_FPS_FILE").ok())
                {
                    let n = FPS_FRAMES.fetch_add(1, Relaxed) + 1;
                    let last = FPS_LAST.load(Relaxed);
                    if last == 0 {
                        FPS_LAST.store(now_ms, Relaxed);
                    } else if now_ms.wrapping_sub(last) >= 1000 {
                        let secs = (now_ms - last) as f64 / 1000.0;
                        let fps = n as f64 / secs.max(1e-3);
                        let cursors = RENDER
                            .lock()
                            .ok()
                            .and_then(|g| g.as_ref().map(|m| m.cursors.len()))
                            .unwrap_or(0);
                        if let Ok(mut f) = std::fs::OpenOptions::new()
                            .create(true)
                            .append(true)
                            .open(path)
                        {
                            use std::io::Write;
                            let _ = writeln!(
                                f,
                                "overlay fps={fps:.1} avg_dt_ms={:.1} cursors={cursors}",
                                secs * 1000.0 / n as f64
                            );
                        }
                        FPS_FRAMES.store(0, Relaxed);
                        FPS_LAST.store(now_ms, Relaxed);
                    }
                }
            }

            // ── Drain commands, tick all cursors, maybe composite one pixmap ─
            // Measure real dt from last tick — Windows timer resolution defaults
            // to 15ms so the hardcoded 8ms ran the animation at half speed.
            //
            // Idle gate (issue #1808): the full-screen composite + RGBA→BGRA
            // swizzle + UpdateLayeredWindow only runs when a command arrived
            // this tick, when a previous tick left an animation in flight
            // (`was_active`), or when a cursor is still animating/fading after
            // this tick (`needs_tick`). When all three are false every cursor is
            // quiescent and the layered window already holds its resting frame,
            // so we skip the expensive work entirely and let the timer drop to
            // the slow IDLE cadence below.
            // コマンドを読み切り、全カーソルの時間を進め、必要なら一つの pixmap に合成する。
            // 直前の更新からの実時間 dt を測る。
            // Windows のタイマー分解能は既定で 15 ms なので、以前の
            // ように 8 ms 固定にするとアニメーションが約半速になってしまう。
            //
            // アイドル時の描画条件（#1808）。
            // 全画面の合成、RGBA から BGRA への変換、UpdateLayeredWindow を実行するのは、
            // 今回コマンドを受け取った場合、前の更新後もアニメーションが続いていた場合（was_active）、
            // または今回の更新後にもアニメーションやフェードが続く場合（needs_tick）だけ。
            // どれにも当てはまらなければ、全カーソルは静止しており、
            // レイヤードウィンドウにはすでに最終フレームがある。
            // 重い描画を省き、以下でタイマーを遅い IDLE 周期に落とせる。
            let was_active =
                TIMER_PERIOD_MS.load(std::sync::atomic::Ordering::Relaxed) == TIMER_MS_ACTIVE;
            let (upload, arrived, pinned_wid, needs_tick, needs_hover_poll) = {
                let mut guard = RENDER.lock().unwrap();
                if let Some(map) = guard.as_mut() {
                    // Drain the channel via get-or-create; track the last-touched
                    // key so the z-order pin follows the most-recent cursor.
                    // チャネルのコマンドを読み切り、必要に応じてカーソルを作成する。
                    // 最後に操作したキーを記録し、重なり順の固定先を最新のカーソルに合わせる。
                    let mut had_msg = false;
                    if let Ok(rx_guard) = CMD_RX_WIN.try_lock() {
                        if let Some(ref rx) = *rx_guard {
                            while let Ok(m) = rx.try_recv() {
                                had_msg = true;
                                if let Some(k) = apply_msg(map, m) {
                                    map.last_active = Some(k);
                                }
                            }
                        }
                    }

                    let now = Instant::now();
                    let real_dt = now.duration_since(map.last_tick).as_secs_f64();
                    // Clamped dt for the motion physics: a large gap between
                    // ticks must not teleport an in-flight glide.
                    // 移動の物理計算には上限を設けた dt を使う。
                    // 更新間隔が大きく空いても、移動中のカーソルが急に飛ばないようにする。
                    let dt = real_dt.clamp(0.0, 0.05);
                    map.last_tick = now;

                    // Tick every cursor; record the ones that just arrived.
                    // すべてのカーソルの時間を進め、今目的地に到達したものを記録する。
                    let mut arrived: Vec<CursorKey> = Vec::new();
                    for (k, rs) in map.cursors.iter_mut() {
                        if rs.tick(dt) {
                            arrived.push(k.clone());
                        }
                        // Idle-countdown wall-clock catch-up (render-gate fix):
                        // cursors parked in the constant-alpha countdown tick at
                        // the slow IDLE cadence, where the 0.05 s motion clamp
                        // would stretch the `idle_hide_ms` countdown ~5x. Credit
                        // the unclamped remainder so the fade starts on real
                        // time — but never advance past `fade_start`, so the
                        // 180 ms fade itself always plays out at frame cadence
                        // (a single 250 ms step would otherwise skip the fade
                        // and pop the cursor out).
                        // アイドル時の待機時間に実時間との差を補う。
                        // 不透明なまま非表示まで待つカーソルは遅い IDLE 周期で更新するため、
                        // 移動計算用の 0.05 秒の上限をそのまま使うと idle_hide_ms の待機時間が約 5 倍に延びる。
                        // 上限で切り捨てた時間も加算し、実時間どおりにフェードを始める。
                        // ただし fade_start より先には一度に進めず、180 ms のフェード自体はフレーム周期で描く。
                        // 250 ms まとめて進めるとフェードを飛ばして突然消えてしまう。
                        if real_dt > dt && rs.in_idle_countdown() {
                            let fade_start = rs.core.motion.idle_hide_ms / 1000.0;
                            rs.core.idle_secs =
                                (rs.core.idle_secs + (real_dt - dt)).min(fade_start);
                        }
                    }
                    let mut pointer = POINT::default();
                    let pointer = GetCursorPos(&mut pointer)
                        .ok()
                        .map(|_| (f64::from(pointer.x), f64::from(pointer.y)));
                    let mut hover_changed = false;
                    for rs in map.cursors.values_mut() {
                        hover_changed |= rs.core.update_session_badge_hover(pointer);
                    }

                    // After ticking: does any cursor still need frame ticks?
                    // 今回の更新後も、フレームごとの更新が必要なカーソルがあるか。
                    let needs_tick = render_map_needs_frame_tick(map);
                    let needs_hover_poll = map
                        .cursors
                        .values()
                        .any(|rs| rs.core.session_badge_needs_hover_poll());

                    // Render only when something can have changed pixels this
                    // frame: a fresh command, a still-running animation, or the
                    // final settle frame as the previous animation winds down
                    // (`was_active && !needs_tick`). A fully-quiescent idle tick
                    // returns `None` here and does no compositing at all.
                    // 新しいコマンドがある、アニメーションがまだ続いている、または以前のアニメーションが落ち着く最後の
                    // フレームである（was_active && !needs_tick）という、ピクセルが変化し得る場合だけ描画する。
                    // 完全に静止しているアイドル更新では None を返し、合成も行わない。
                    let should_render = had_msg || hover_changed || needs_tick || was_active;

                    if !should_render {
                        (None, arrived, None, needs_tick, needs_hover_poll)
                    } else {
                        // Decide where to pin the single overlay window in z.
                        //
                        // The overlay is ONE full-virtual-screen layered window,
                        // so it can occupy only one z-slot. It must sit ABOVE
                        // every window a live cursor is actuating, but NOT above
                        // whatever sits above those (the user's foreground). The
                        // right slot is therefore "just above the HIGHEST-z
                        // actuating window": the overlay is full-screen, so being
                        // above the topmost driven window puts it above all of
                        // them while still below anything stacked above them.
                        // Pinning above one fixed window (the old last-active
                        // behaviour) instead let any other driven window stacked
                        // above it occlude its cursors — the blink-out. NB: this
                        // is a RELATIVE z move (insert above a specific window),
                        // which works from this non-foreground thread; an
                        // absolute HWND_TOP can be refused by the foreground lock
                        // and sink the overlay behind everything.
                        // 一つのオーバーレイウィンドウを重なり順のどこに固定するか決める。
                        //
                        // オーバーレイは仮想画面大のレイヤードウィンドウ一つなので、占められる重なり順は一つだけ。
                        // 動作中の各カーソルが操作する全ウィンドウの上にありながら、さらに手前にあるユーザーの
                        // アプリより下に置くには、操作対象の中で最も手前のウィンドウのすぐ上が適切。
                        // 以前のように直近の特定ウィンドウの上に固定すると、その前に
                        // ある別の操作対象が自分のカーソルまで隠し、表示が途切れていた。
                        // ここでは特定のウィンドウとの相対位置を変えるので、前面にないスレッドからも実行できる。
                        // 絶対位置 HWND_TOP への移動はフォアグラウンドロックに
                        // 拒否され、オーバーレイが全ウィンドウの背後に残ることがある。
                        let mut driven: Vec<u64> = Vec::new();
                        for rs in map.cursors.values() {
                            if !rs.core.visible || rs.core.idle_alpha < 0.004 {
                                continue;
                            }
                            if let Some(w) = rs.core.pinned_wid {
                                if !driven.contains(&w) {
                                    driven.push(w);
                                }
                            }
                        }
                        let pinned = unsafe { topmost_of(&driven) };

                        // Dirty-rect composite: paint only the union of last
                        // frame's and this frame's cursor bounds into the
                        // persistent surface (see `composite_dirty`). The old
                        // path re-allocated, fully repainted, and fully
                        // swizzled a virtual-screen pixmap every frame —
                        // ~52 ms/frame on a large desktop.
                        //
                        // TODO: thread `GetDpiForWindow` / per-monitor DPI
                        // awareness into the paint so cursors render crisp on
                        // HiDPI Windows displays (backing_scale stays 1.0 —
                        // preserves pre-retina-fix behaviour on Windows).
                        // 更新領域の合成では、前のフレームと現在のフレームでカーソルを囲む領域の和だけを保持中の描画面に描く。
                        // composite_dirty を参照。
                        // 以前は毎フレーム、仮想画面大の pixmap を確保し直して全体を再描画・変換し
                        // ていたため、大きなデスクトップでは 1 フレームに約 52 ms かかった。
                        //
                        // 今後は GetDpiForWindow とモニター別の DPI 対応を描画処理に反映し、
                        // Windows の高 DPI ディスプレイでもカーソルを鮮明に描きたい。
                        // 現状は backing_scale を 1.0 に保ち、Windows では Retina 対応の修正前の動作を維持している。
                        let upload = composite_dirty(map);

                        (upload, arrived, pinned, needs_tick, needs_hover_poll)
                    }
                } else {
                    (None, Vec::new(), None, false, false)
                }
            };

            if let Some(dirty) = upload {
                unsafe { present_surface(hwnd, dirty) };

                // Z-order maintenance every 80ms — delegate to the cross-platform
                // ZOrderEnforcer so the contract for "z+1 of the application under
                // test" is documented once in `cursor_overlay::z_order`. Only run
                // while we actually rendered: a quiescent overlay leaves its z-slot
                // untouched until the next command wakes the loop.
                // 80 ms ごとの重なり順の維持を、プラットフォーム共通の ZOrderEnforcer に任せる。
                // 「テスト対象アプリの一つ上」という取り決めは cursor_overlay::z_order に集約する。
                // 実際に描画した場合だけ実行し、静止したオーバーレイは
                // 次のコマンドでループが起きるまで今の位置にとどまる。
                let last = LAST_ZTICK.load(std::sync::atomic::Ordering::Relaxed);
                if now_ms.wrapping_sub(last) >= 80 {
                    LAST_ZTICK.store(now_ms, std::sync::atomic::Ordering::Relaxed);
                    if let Some(enforcer) = Z_ORDER.get() {
                        enforcer.reassert(pinned_wid);
                    }
                }
            }

            // Fire arrival oneshots for cursors whose path just ended — unblocks
            // each session's `animate_cursor_to(...).await` so the click action
            // only dispatches once that cursor has visually landed.
            // 経路の終点に着いたカーソルごとに一度限りの到着通知を送り、
            // 各セッションの animate_cursor_to の待機を解除する。
            // カーソルが目的地に表示されてからクリック操作を送るため。
            for k in &arrived {
                arrival_fire(k);
            }

            // ── Re-arm the render timer at the cadence the current state needs ─
            // ACTIVE (~125 Hz) while animating/fading; IDLE (slow heartbeat) once
            // quiescent so a static cursor stops burning CPU (issue #1808). We
            // only call SetTimer on an actual cadence flip — re-arming with the
            // same period every tick would itself be needless work.
            // 現在の状態に必要な周期に描画タイマーを合わせる。
            // アニメーションやフェード中は ACTIVE（約 125 Hz）、静止後は IDLE
            // （遅い定期更新）を使い、静止カーソルの CPU 負荷を抑える（#1808）。
            // 毎回同じ値で設定し直すのは無駄なので、実際に周期が変わる場合だけ SetTimer を呼ぶ。
            let desired_ms = if needs_tick {
                TIMER_MS_ACTIVE
            } else if needs_hover_poll {
                TIMER_MS_HOVER
            } else {
                TIMER_MS_IDLE
            };
            // Hold the 1 ms global timer resolution only while at the ACTIVE
            // cadence (the helper no-ops unless the raised state changes).
            // 1 ms のシステム全体のタイマー分解能は ACTIVE 周期中だけ要求する。
            // すでに指定の状態にあれば補助関数は何もしない。
            set_timer_resolution_raised(desired_ms == TIMER_MS_ACTIVE);
            if TIMER_PERIOD_MS.swap(desired_ms, std::sync::atomic::Ordering::Relaxed) != desired_ms
            {
                unsafe {
                    SetTimer(hwnd, TIMER_ID, desired_ms, None);
                }
                if desired_ms == TIMER_MS_IDLE {
                    // Parked: free the render surface (pixmap + DIB, tens of
                    // MB on a large desktop). The DWM keeps its own copy of
                    // the layered window's contents, and PREV_DIRTY survives
                    // so the next rendered frame clears any stale cursor
                    // pixels before presenting.
                    // 休止時は pixmap と DIB を含む描画面を解放する。
                    // 大きなデスクトップでは数十 MB を占める。
                    // DWM はレイヤードウィンドウの内容のコピーを保持し、PREV_DIRTY は残るので、
                    // 次の描画時には画面に出す前に古いカーソルのピクセルを消去できる。
                    SURFACE.with(|cell| {
                        cell.borrow_mut().take();
                    });
                    FIRST_PRESENT.with(|first| first.set(true));
                }
            }

            LRESULT(0)
        }
        WM_DESTROY => {
            PostQuitMessage(0);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

// ── Z-order enforcer (Windows impl of cursor_overlay::ZOrderEnforcer) ────
// 重なり順の制御（cursor_overlay::ZOrderEnforcer の Windows 実装）

/// Win32 implementation of [`cursor_overlay::ZOrderEnforcer`].
///
/// Stores the overlay HWND as an `isize` (HWND is `*mut c_void` and not
/// `Send`/`Sync`) and rehydrates it inside `reassert`. Driven by the
/// `WM_TIMER` branch in `wnd_proc` on the overlay STA thread.
///
/// cursor_overlay::ZOrderEnforcer の Win32 実装。
///
/// HWND は可変の生ポインターで Send でも Sync でもないため、
/// オーバーレイの HWND は isize で保持し、reassert 内でハンドルに戻す。
/// オーバーレイの STA スレッド上で wnd_proc の WM_TIMER 分岐から呼ぶ。
// 【補足】hwnd_isize はオーバーレイウィンドウのハンドルを整数で持ったもの。
struct WinZOrderEnforcer {
    hwnd_isize: isize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WinZOrderPlacement {
    AboveTarget,
    ForceFrontNonTopmost,
}

// 【補足】重なり順の方針を決める純粋関数。操作対象のウィンドウが生きていれば「その直上」、
// なければ「通常ウィンドウ群の最前面」に置く。Win32 なしでテストできるよう分離している。
fn win_z_order_placement(has_live_target: bool) -> WinZOrderPlacement {
    if has_live_target {
        WinZOrderPlacement::AboveTarget
    } else {
        WinZOrderPlacement::ForceFrontNonTopmost
    }
}

/// Of the given window ids, return the one highest in the current z-order (the
/// first encountered walking top→bottom), or `None` if none are present. Used to
/// pick the single window the overlay should pin just above so it covers every
/// actuating window without rising above whatever sits above them.
///
/// 指定のウィンドウ ID のうち、現在の重なり順で最も手前の
/// もの（上から下へたどって最初に見つかるもの）を返す。
/// 一つもなければ None。
/// 操作対象のすべてを覆い、それより手前のウィンドウは覆わないよう、
/// オーバーレイのすぐ下に置く対象を一つ選ぶために使う。
#[cfg(target_os = "windows")]
unsafe fn topmost_of(ids: &[u64]) -> Option<u64> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{GetTopWindow, GetWindow, GW_HWNDNEXT};
    if ids.is_empty() {
        return None;
    }
    let mut h = GetTopWindow(None).unwrap_or(HWND(std::ptr::null_mut()));
    while !h.0.is_null() {
        if ids.contains(&(h.0 as u64)) {
            return Some(h.0 as u64);
        }
        h = GetWindow(h, GW_HWNDNEXT).unwrap_or(HWND(std::ptr::null_mut()));
    }
    ids.first().copied()
}

impl ZOrderEnforcer for WinZOrderEnforcer {
    fn reassert(&self, target: Option<u64>) {
        #[cfg(target_os = "windows")]
        unsafe {
            use windows::Win32::Foundation::HWND;
            use windows::Win32::UI::WindowsAndMessaging::*;

            let hwnd = HWND(self.hwnd_isize as *mut _);

            let pinned_target = target.and_then(|wid| {
                let h = HWND(wid as *mut _);
                if IsWindow(h).as_bool() {
                    Some(h)
                } else {
                    None
                }
            });

            // The overlay must sit JUST above the pinned target window so the
            // user's foreground app (a different non-topmost window — say their
            // terminal) renders on top of the overlay. Three Win32 pitfalls:
            //
            //   1. HWND_TOPMOST was the previous fallback. Once Windows promotes
            //      a window into the topmost band (sets WS_EX_TOPMOST), a later
            //      SetWindowPos with a normal target_hwnd does NOT drop it back
            //      out — the overlay stays above EVERYTHING non-topmost (incl.
            //      the user's foreground). That was the symptom in #1688-style
            //      reports.
            //   2. To drop out of the topmost band, we need an explicit
            //      SetWindowPos(hwnd, HWND_NOTOPMOST, …) call before the real
            //      z-order placement.
            //   3. `SetWindowPos(hwnd, target_hwnd, …)` does NOT mean "put hwnd
            //      above target_hwnd" — Win32 semantics are "insert hwnd
            //      *after* target_hwnd in z-order" (i.e. one slot BELOW
            //      target). To land overlay *above* target we have to insert
            //      it after target's previous sibling instead — the window
            //      currently just above target. `GetWindow(target, GW_HWNDPREV)`
            //      returns that (or null when target is already the topmost
            //      non-topmost window, in which case HWND_TOP raises overlay
            //      to the top and pushes target one slot down). This is the
            //      pitfall macOS / Linux dodge by virtue of their explicit
            //      `orderWindow:above:` / `StackMode::ABOVE` APIs.
            //
            // オーバーレイは固定した対象ウィンドウのちょうど一つ上に置く。
            // ユーザーの前面アプリ（ターミナルなど、常時最前面では
            // ない別のウィンドウ）がその上に表示されるようにするため。
            // Win32 では次の 3 点に注意する。
            //
            // 1. 以前は代替に HWND_TOPMOST を使っていた。
            // いったん Windows が WS_EX_TOPMOST を設定してウィンドウを常時最前面グループに
            // 入れると、その後通常の target_hwnd を指定して SetWindowPos を呼んでも元に戻らない。
            // ユーザーの前面アプリも含め、常時最前面以外の全ウィンドウより上に
            // 残ってしまい、#1688 と同種の症状になっていた。
            // 2. 常時最前面グループから外すには、目的の重なり順を設定する
            // 前に HWND_NOTOPMOST を指定して SetWindowPos を明示的に呼ぶ必要がある。
            // 3. SetWindowPos で挿入先に target_hwnd を指定すると、Win32 では
            // 「重なり順で target_hwnd の次に挿入する」、すなわち対象の一つ下に置く意味になる。
            // 一つ上にするには、現在対象のすぐ上にある兄弟を求め、その次に挿入する。
            // 直前の兄弟は GetWindow(target, GW_HWNDPREV) で取得でき、対象が通常グループの
            // 最前面なら null が返るので HWND_TOP でオーバーレイを先頭に上げ、対象を一つ下げる。
            // macOS や Linux には orderWindow:above: や StackMode::ABOVE の
            // ように上を明示できる API があるため、この違いは生じない。
            match (
                win_z_order_placement(pinned_target.is_some()),
                pinned_target,
            ) {
                (WinZOrderPlacement::AboveTarget, Some(target)) => {
                    // Preserve the target-bound contract: normalize out of the
                    // topmost band, then insert exactly one slot above target.
                    // 対象との相対位置を守るため、常時最前面グループから
                    // 通常グループに戻したうえで、対象のちょうど一つ上に挿入する。
                    let _ = SetWindowPos(
                        hwnd,
                        HWND_NOTOPMOST,
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                    );
                    let prev = GetWindow(target, GW_HWNDPREV).unwrap_or(HWND(std::ptr::null_mut()));
                    let insert_after = if !prev.0.is_null() { prev } else { HWND_TOP };
                    let _ = SetWindowPos(
                        hwnd,
                        insert_after,
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE
                            | SWP_NOSIZE
                            | SWP_NOACTIVATE
                            | SWP_SHOWWINDOW
                            | SWP_NOOWNERZORDER,
                    );
                }
                (WinZOrderPlacement::ForceFrontNonTopmost, None) => {
                    // HWND_TOP is subject to the foreground lock and can leave
                    // the overlay in a stale ordinary-band slot. A temporary
                    // topmost transition is lock-free; immediately demoting it
                    // lands at the reliable front of the ordinary band. Both
                    // calls are non-activating, and the final state is never
                    // persistent topmost.
                    // HWND_TOP はフォアグラウンドロックの制約を受け、
                    // 通常グループ内の古い位置にオーバーレイが残ることがある。
                    // 一時的な常時最前面への切り替えはこのロックの制約を受けず、
                    // すぐ通常グループに戻せばその最前面に確実に配置できる。
                    // どちらの呼び出しでもアクティブ化せず、最終状態が常時最前面になることはない。
                    let flags = SWP_NOMOVE
                        | SWP_NOSIZE
                        | SWP_NOACTIVATE
                        | SWP_SHOWWINDOW
                        | SWP_NOOWNERZORDER;
                    let _ = SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags);
                    let _ = SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, flags);
                }
                _ => unreachable!("z-order placement must match target liveness"),
            }

            let _ = target;
        }
    }
}

// ── Headless unit tests for the keyed render collection ───────────────────
//
// These prove the per-session ownership data model, the session_end removal
// lifecycle, the "default" guard, the resurrection tombstone, and the
// sentinel seed WITHOUT any Win32 window. The on-screen rendering
// (UpdateLayeredWindow) still needs a real display and is verified separately.
// キー別の描画状態のヘッドレス単体テスト
//
// Win32 ウィンドウを作成せず、セッションごとの所有関係、session_end による削除、
// default の保護、終了後の再作成防止、番兵座標からの初期配置を検証する。
// UpdateLayeredWindow による実画面の描画はディスプレイが必要なので別途確認する。

// 【補足】ここでのテストはすべて Win32 ウィンドウを作らず、RenderMap と RenderState の
// 純粋な状態遷移だけを検証する。そのため macOS/Linux の CI でも実行できる。
// empty_map() で小さな仮想画面（100x100）の RenderMap を作り、move_msg() で MoveTo コマンドを作る。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】セッション用に作ったカーソルの cursor_id がセッションキーになることを確認する
    // （cursor_id からセッションごとの色が決まるため）。
    #[test]
    fn keyed_render_state_carries_the_session_color_identity() {
        let state = render_state_for_key(&CursorConfig::default(), "session-blueprint");
        assert_eq!(state.core.cfg.cursor_id, "session-blueprint");
    }

    // 【補足】対象ウィンドウの有無で重なり順の方針が切り替わることを確認する。
    #[test]
    fn windows_z_order_branch_tracks_live_target_presence() {
        assert_eq!(win_z_order_placement(true), WinZOrderPlacement::AboveTarget);
        assert_eq!(
            win_z_order_placement(false),
            WinZOrderPlacement::ForceFrontNonTopmost
        );
    }

    fn empty_map() -> RenderMap {
        let mut cursors = IndexMap::new();
        cursors.insert(
            "default".to_owned(),
            RenderState::new(CursorConfig::default()),
        );
        RenderMap {
            cursors,
            virt_x: 0,
            virt_y: 0,
            virt_w: 100,
            virt_h: 100,
            last_tick: Instant::now(),
            template: CursorConfig::default(),
            ended: HashSet::new(),
            last_active: None,
        }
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

    // 【補足】更新領域の余白 CURSOR_PAD が、画面端で片側に寄るセッションバッジまで覆えるだけの
    // 大きさであることを確認する（足りないとバッジの描き残しが出る）。
    #[test]
    fn default_dirty_envelope_covers_edge_clamped_session_badges() {
        assert!(
            CURSOR_PAD as f32 >= cursor_overlay::session_badge::BADGE_MAX_WIDTH + 8.0,
            "a cursor at a display edge can have the entire badge on one side"
        );
    }

    #[test]
    fn idle_countdown_does_not_request_frame_ticks_but_fade_does() {
        let mut map = empty_map();
        apply_msg(&mut map, move_msg("sessA", 10.0, 10.0));

        // Run the glide + spring settle to completion.
        // 滑らかな移動と、その後のばねの揺れが収まるまで時間を進める。
        for _ in 0..2000 {
            for rs in map.cursors.values_mut() {
                rs.tick(0.016);
            }
            if !render_map_needs_frame_tick(&map) {
                break;
            }
        }
        let rs = &map.cursors["sessA"];
        assert!(
            rs.core.path.is_none() && rs.core.spring.is_none(),
            "glide must have completed"
        );

        // Landed cursor at constant alpha 1.0, idle-hide pending: this is the
        // countdown phase. Pixels cannot change, so it must NOT demand frame
        // ticks (the render-gate fix — previously this phase composited the
        // full virtual screen at frame cadence for the whole idle_hide_ms
        // window), but it must still be ticked for wall-clock accrual.
        // 到着済みのカーソルは、アイドル時の非表示を待つ間、アルファ 1.0 一定のカウントダウン段階にある。
        // ピクセルが変わらないため、フレーム周期での描画を要求してはならない。
        // 以前は idle_hide_ms の間ずっと仮想画面全体を合成していた。
        // 実時間を加算するための更新はこの間も必要。
        assert!((rs.core.idle_alpha - 1.0).abs() < f64::EPSILON);
        assert!(
            !render_map_needs_frame_tick(&map),
            "constant-alpha countdown must not request frame ticks"
        );
        assert!(
            rs.in_idle_countdown(),
            "landed cursor with idle-hide pending must report in_idle_countdown"
        );

        // Advance idle_secs to the fade window: the fade animates pixels, so
        // frame ticks are required again until alpha reaches ~0.
        // idle_secs をフェード期間に進める。
        // フェードではピクセルが変わるため、アルファがほぼ 0 になるまで再びフレームごとの更新が必要になる。
        let fade_start = map.cursors["sessA"].core.motion.idle_hide_ms / 1000.0;
        for rs in map.cursors.values_mut() {
            rs.core.idle_secs = fade_start;
        }
        for rs in map.cursors.values_mut() {
            rs.tick(0.016);
        }
        let rs = &map.cursors["sessA"];
        assert!(rs.core.idle_alpha < 1.0 && rs.core.idle_alpha >= 0.004);
        assert!(
            rs.needs_frame_tick(),
            "an actively fading cursor must request frame ticks"
        );
        assert!(!rs.in_idle_countdown());

        // Run the fade out: fully hidden must be quiescent again.
        // フェードアウトを最後まで進める。
        // 完全に非表示になれば再び休止できなければならない。
        for _ in 0..60 {
            for rs in map.cursors.values_mut() {
                rs.tick(0.016);
            }
        }
        assert!(
            !render_map_needs_frame_tick(&map),
            "fully faded cursor must be quiescent"
        );
    }

    #[test]
    fn two_sessions_produce_two_distinct_render_entries() {
        let mut map = empty_map();
        apply_msg(&mut map, move_msg("sessA", 10.0, 10.0));
        apply_msg(&mut map, move_msg("sessB", 42.0, 24.0));
        // default + sessA + sessB = 3 distinct owned cursors. The pre-port
        // regression: a single RenderState would clobber these to one cursor.
        // default、sessA、sessB は別々に所有される計 3 個のカーソル。
        // 移植前の単一 RenderState では互いに上書きし、1 個しか残らなかった。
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

        // Remove of an absent key is a harmless no-op.
        // 存在しないキーの Remove は何もせず、エラーにもならない。
        let before = map.cursors.len();
        apply_msg(&mut map, OverlayMsg::Remove("never-existed".to_owned()));
        assert_eq!(map.cursors.len(), before);
    }

    // 【補足】後から作られるセッションカーソルが、起動時に選ばれたテーマ設定を引き継ぐことを確認する。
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
        // original slot), so z-order is stable frame to frame.
        // first をもう一度操作しても、元の位置を保持する IndexMap では末尾に移動しない。
        // これによりフレームをまたいで重なり順が安定する。
        apply_msg(&mut map, move_msg("first", 3.0, 3.0));
        let keys: Vec<&String> = map.cursors.keys().collect();
        assert_eq!(keys, vec!["default", "first", "second"]);
    }

    #[test]
    fn tombstone_blocks_resurrection_after_remove() {
        let mut map = empty_map();
        apply_msg(&mut map, move_msg("sessA", 10.0, 10.0));
        assert_eq!(map.cursors.len(), 2); // default + sessA
                                          // この時点のカーソルは default と sessA の二つ。

        apply_msg(&mut map, OverlayMsg::Remove("sessA".to_owned()));
        assert!(!map.cursors.contains_key("sessA"));
        assert_eq!(map.cursors.len(), 1);

        // A late in-flight Cmd for the ended session must be dropped WITHOUT
        // re-inserting (no get-or-create resurrection).
        // 終了済みのセッションに向けて遅れて届いた Cmd は、カーソルを取得・作成する前に捨てる。
        // 削除した項目を再登録してはならない。
        let resolved = apply_msg(&mut map, move_msg("sessA", 99.0, 99.0));
        assert!(
            resolved.is_none(),
            "ended-session Cmd must be dropped, not resolved"
        );
        assert!(
            !map.cursors.contains_key("sessA"),
            "tombstone must block resurrection"
        );
        assert_eq!(map.cursors.len(), 1);
    }

    // 【補足】Revive で終了済み記録が消え、その後のコマンドでカーソルが再び作られることを確認する。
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

    // 【補足】"default" は Remove しても終了済み扱いにならず、以後のコマンドも受け付けることを確認する。
    #[test]
    fn default_is_never_tombstoned() {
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
        let mut map = empty_map(); // 100x100 frame at origin
                                   // 原点を始点とする 100×100 の画面。
                                   // No "sessA" cursor exists yet — the seed must get-or-create it.
                                   // sessA のカーソルはまだないので、開始位置の設定時に必要に応じて作成する。
        let seeded = seed_start_in_map(&mut map, &"sessA".to_owned(), 60.0, 60.0);
        assert!(seeded, "sentinel cursor must be seeded");
        let pos = map.cursors["sessA"].core.pos;
        assert!(
            pos.0 > -50.0 && pos.1 > -50.0,
            "seed must be on-screen, got {pos:?}"
        );
        assert!(
            (pos.0 - 60.0).abs() > 4.0 || (pos.1 - 60.0).abs() > 4.0,
            "seed must differ from target to produce a visible glide, got {pos:?}"
        );
    }

    // 【補足】既に画面内にいるカーソルは開始点を上書きされない（現在地から移動を始める）ことを確認する。
    #[test]
    fn seed_is_noop_when_cursor_already_on_screen() {
        let mut map = empty_map();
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

    // 【補足】終了済みセッションに対して開始点設定を呼んでも、カーソルが復活しないことを確認する。
    #[test]
    fn seed_does_not_resurrect_ended_session() {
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
    fn sentinel_cursor_is_quiescent_no_frame_tick() {
        // A brand-new `mcp`/`serve` with no agent activity holds only the
        // "default" cursor at the off-screen sentinel (-200, -200). It must NOT
        // request frame ticks, so the render timer can drop to the slow idle
        // cadence instead of compositing a full-screen pixmap at ~125 Hz
        // (issue #1808 idle-CPU burn).
        // mcp／serve を起動したばかりでエージェントが何もしていなければ、
        // 画面外の番兵座標 (-200, -200) に default カーソルがあるだけ。
        // フレーム周期の更新を要求しないので、全画面の pixmap を約 125 Hz で
        // 合成せず遅いアイドル周期に落とせる（#1808 のアイドル時 CPU 使用問題）。
        let map = empty_map();
        assert!(
            !render_map_needs_frame_tick(&map),
            "an untouched sentinel-only overlay must be quiescent"
        );
    }

    #[test]
    fn animating_cursor_requests_frame_ticks() {
        // After a MoveTo, the cursor has an in-flight path → the loop must keep
        // ticking at frame cadence so the glide actually animates.
        // MoveTo の後はカーソルが経路上を移動中なので、実際に滑らかに
        // 表示されるようループがフレーム周期で更新を続ける必要がある。
        let mut map = empty_map();
        apply_msg(&mut map, move_msg("sessA", 60.0, 60.0));
        assert!(
            render_map_needs_frame_tick(&map),
            "a cursor with an in-flight glide must request frame ticks"
        );
        assert!(
            map.cursors["sessA"].needs_frame_tick(),
            "the animating cursor itself must report needs_frame_tick"
        );
    }

    #[test]
    fn click_pulse_requests_frame_ticks_then_goes_quiescent() {
        let mut map = empty_map();
        // ClickPulse seeds click_t = Some(0.0) → active.
        // ClickPulse は click_t に Some(0.0) を設定するため、カーソルが動作中になる。
        apply_msg(
            &mut map,
            OverlayMsg::Cmd(KeyedOverlayCommand {
                key: "sessA".to_owned(),
                cmd: OverlayCommand::ClickPulse { x: 10.0, y: 10.0 },
            }),
        );
        assert!(
            render_map_needs_frame_tick(&map),
            "click pulse must keep ticking"
        );

        // Disable idle-hide so the only activity source is the click pulse, then
        // advance time past the pulse: the cursor must fall quiescent so the
        // loop can park.
        // アイドル時の非表示を無効にし、動作の要因をクリックの波紋だけにする。
        // 波紋が終わる時刻まで進めたら、ループが休止できるようカーソルも静止状態にならなければならない。
        for rs in map.cursors.values_mut() {
            rs.core.motion.idle_hide_ms = 0.0;
        }
        for _ in 0..120 {
            for rs in map.cursors.values_mut() {
                rs.tick(0.016);
            }
        }
        assert!(
            !render_map_needs_frame_tick(&map),
            "after the click pulse finishes the overlay must go quiescent"
        );
    }

    // 【補足】削除したセッションが「最後に操作されたキー」として残らないことを確認する
    // （残ると、存在しないカーソルを基準に重なり順を決めてしまう）。
    #[test]
    fn remove_clears_last_active_for_that_key() {
        let mut map = empty_map();
        let k = apply_msg(&mut map, move_msg("sessA", 10.0, 10.0));
        map.last_active = k;
        assert_eq!(map.last_active.as_deref(), Some("sessA"));
        apply_msg(&mut map, OverlayMsg::Remove("sessA".to_owned()));
        assert_eq!(
            map.last_active, None,
            "removing the active cursor must clear last_active"
        );
    }
}
