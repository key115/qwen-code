//! Trajectory recording session.
//!
//! When enabled, every non-read-only, non-recording tool call writes a
//! `turn-NNNNN/action.json` file to the configured output directory. Targeted
//! turns also persist explicit before/after state and image evidence. The
//! legacy `app_state.json` and `screenshot.png` names remain post-action aliases.
//!
//! Schema mirrors the Swift/Windows reference `action.json`:
//!   { tool, arguments, result_summary, result_error, timestamp,
//!     t_ms_from_session_start, t_start_ms_from_session_start }
//!
//! 操作履歴の記録セッション。
//!
//! 記録が有効なら、読み取り専用ツールと記録ツール以外の呼び出しごとに、
//! 設定済み出力ディレクトリに `turn-NNNNN/action.json` を書き込む。
//! 対象があるターンでは操作前後の状態と画像も個別に保存する。従来の
//! `app_state.json` と `screenshot.png` は操作後のデータを指す別名として残す。
//!
//! スキーマは Swift／Windows の参照実装の `action.json` と同じ。

// 【補足】このファイルの役割: 「録画（trajectory recording）」の中核。AI エージェントが
// デスクトップ操作ツール（click、type_text など）を呼ぶたびに、操作前後のスクリーンショット・
// アクセシビリティ状態（AX/UIA/AT-SPI のツリー）・action.json を turn-NNNNN/ に保存する。
// 必要なら画面全体の動画（video.rs）とカーソル位置（cursor_sampler.rs）も並行して記録する。
// 主な呼び出し元:
//   - `tool.rs` の ToolRegistry のディスパッチ処理: ツール実行前に begin_turn()、
//     実行後に finish_turn_with_outcome() を呼ぶ（1 回の操作 = 1 ターン）。
//   - `recording_tools.rs` の start_recording / stop_recording ツール: start() / stop_owner()。
//   - 各 OS のクレート（例: `cua-driver-sdk/src/runtime.rs`）: 起動時に set_*_fn() で
//     スクリーンショット等の OS 依存処理をコールバックとして登録する。
// 書き出したディレクトリは `recording_loader.rs` / `recording_render.rs` や replay_trajectory が読む。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use std::time::Instant;

use serde_json::Value;

use crate::cursor_sampler::CursorSampler;
use crate::video::{self, VideoBackend, VideoMetadata};

// ── Platform screenshot callback ─────────────────────────────────────────────
//
// Registered once at startup by each platform crate. Takes (window_id, pid)
// and returns raw PNG bytes, or None if capture fails. The callback is called
// synchronously from write_turn (a blocking context).
// ── プラットフォーム別のスクリーンショット用コールバック ──
//
// 各プラットフォームのクレートが起動時に一度だけ登録する。
// (window_id, pid) を取り、PNG の生バイト列を、取得失敗時は None を
// 返す。ブロッキング処理の write_turn から同期的に呼び出す。

// 【補足】スクリーンショット取得の結果。成功なら png に画像、失敗なら classification に
// 「なぜ取れなかったか」の固定文字列（例: "capture_failed"）が入り、evidence.json に記録される。
// `&'static str` はプログラム全体の寿命を持つ文字列定数への参照（Java の String 定数に近い）。
pub struct ScreenshotCapture {
    pub png: Option<Vec<u8>>,
    pub classification: Option<&'static str>,
}

impl ScreenshotCapture {
    pub fn captured(png: Vec<u8>) -> Self {
        Self {
            png: Some(png),
            classification: None,
        }
    }

    pub fn unavailable(classification: &'static str) -> Self {
        Self {
            png: None,
            classification: Some(classification),
        }
    }
}

// 【補足】`Box<dyn Fn(...)>` はヒープ上に置いた任意のクロージャ（Java のラムダ / 関数型インターフェースに相当）。
// `Send + Sync` は複数スレッドから安全に共有・呼び出しできることの型レベルの保証。
// コア（このクレート）は OS 依存コードを持たないため、OS 側がこの「差し込み口」に実装を登録する
// （依存性逆転。Java でいえばインターフェースを定義して実装を外から注入する形）。
type ScreenshotFnBox = Box<dyn Fn(Option<u64>, Option<i64>) -> ScreenshotCapture + Send + Sync>;
static SCREENSHOT_FN: OnceLock<ScreenshotFnBox> = OnceLock::new();

/// Register the platform-specific screenshot callback. Call once at startup
/// before any tool invocations. Subsequent calls are silently ignored.
///
/// プラットフォーム固有のスクリーンショット用コールバックを登録する。
/// ツール呼び出し前の起動時に一度実行する。2 回目以降は何もせずに戻る。
pub fn set_screenshot_fn(
    f: impl Fn(Option<u64>, Option<i64>) -> Option<Vec<u8>> + Send + Sync + 'static,
) {
    set_classified_screenshot_fn(move |window_id, pid| {
        f(window_id, pid)
            .map(ScreenshotCapture::captured)
            .unwrap_or_else(|| ScreenshotCapture::unavailable("capture_failed"))
    });
}

/// Register a screenshot callback that preserves a stable unavailable-capture
/// classification for the turn evidence manifest.
///
/// キャプチャできない理由の区分を固定して、ターンの証拠マニフェストに
/// 記録できるスクリーンショット用コールバックを登録する。
pub fn set_classified_screenshot_fn(
    f: impl Fn(Option<u64>, Option<i64>) -> ScreenshotCapture + Send + Sync + 'static,
) {
    let _ = SCREENSHOT_FN.set(Box::new(f));
}

/// Invoke the registered screenshot callback. Returns `None` when no
/// callback was registered or when the platform capture failed. Used
/// by the PiP push hook (and by anything else that wants to share the
/// per-turn screenshot pipeline without duplicating the platform glue).
///
/// 登録済みのスクリーンショット用コールバックを呼ぶ。未登録か、
/// プラットフォーム側で取得に失敗したら `None` を返す。
/// PiP へのプッシュ通知など、OS 固有の接続処理を複製せずに
/// ターンごとのスクリーンショット経路を共用したい箇所が使う。
pub fn screenshot_for(window_id: Option<u64>, pid: Option<i64>) -> Option<Vec<u8>> {
    SCREENSHOT_FN
        .get()
        .and_then(|capture| capture(window_id, pid).png)
}

// ── Platform click-marker callback ───────────────────────────────────────────
//
// Takes (png_bytes, cx, cy) and returns modified PNG bytes with a red crosshair
// at (cx, cy), or None if drawing fails. Used to produce click.png alongside
// before.png when a click-family tool is recorded, producing click.png.
// ── プラットフォーム別のクリック位置マーカー用コールバック ──
//
// (png_bytes, cx, cy) を受け取り、(cx, cy) に赤い照準を描いた PNG バイト列を
// 返す。描画に失敗したら None。クリック系ツールの操作を記録する
// とき、before.png とともに click.png を書き出すために使う。

type ClickMarkerFnBox = Box<dyn Fn(&[u8], f64, f64) -> Option<Vec<u8>> + Send + Sync>;
static CLICK_MARKER_FN: OnceLock<ClickMarkerFnBox> = OnceLock::new();

/// Register the platform-specific click-marker callback. Call once at startup.
///
/// クリック位置マーカー用のプラットフォーム固有コールバックを、起動時に一度だけ登録する。
pub fn set_click_marker_fn(f: impl Fn(&[u8], f64, f64) -> Option<Vec<u8>> + Send + Sync + 'static) {
    let _ = CLICK_MARKER_FN.set(Box::new(f));
}

// ── Platform AX-snapshot callback ────────────────────────────────────────────
//
// Takes (window_id, pid) and returns JSON bytes for the phase's application
// state. The post-action bytes are also kept as legacy `app_state.json`.
// ── プラットフォーム別の AX スナップショット用コールバック ──
//
// (window_id, pid) を受け取り、この段階でのアプリの状態を JSON のバイト列で
// 返す。操作後のバイト列は従来の `app_state.json` としても保存する。

type AxSnapshotFnBox = Box<dyn Fn(Option<u64>, Option<i64>) -> Option<Vec<u8>> + Send + Sync>;
static AX_SNAPSHOT_FN: OnceLock<AxSnapshotFnBox> = OnceLock::new();

/// Register the platform-specific AX/UIA snapshot callback. Call once at startup.
///
/// プラットフォーム固有の AX／UIA スナップショット用コールバックを、起動時に一度だけ登録する。
pub fn set_ax_snapshot_fn(
    f: impl Fn(Option<u64>, Option<i64>) -> Option<Vec<u8>> + Send + Sync + 'static,
) {
    let _ = AX_SNAPSHOT_FN.set(Box::new(f));
}

/// Cooperative native walk budget; the callback backstop also bounds providers
/// that do not return control to their walker.
///
/// ネイティブの走査処理が自発的に守る上限。走査処理に制御を
/// 返さないプロバイダーには、コールバック側でも最終的な上限を設ける。
// 【補足】アクセシビリティツリーの取得（AX walk）は、応答しないアプリがあると長時間ブロックし得る。
// そのため (1) 走査側が自主的に 1 秒で打ち切る、(2) それでも返らない場合に備え呼び出し側が
// 2 秒で待つのをやめる（AX_CAPTURE_BACKSTOP）、(3) 同時実行中の取得は最大 4 件・同じ pid は 1 件まで
// （MAX_AX_CAPTURE_WORKERS）、の 3 段構えで記録処理がツール実行を止めないようにしている。
pub const RECORDING_AX_WALK_BUDGET: Duration = Duration::from_secs(1);
const AX_CAPTURE_BACKSTOP: Duration = Duration::from_secs(2);
const MAX_AX_CAPTURE_WORKERS: usize = 4;

fn active_ax_captures() -> &'static Mutex<HashSet<Option<i64>>> {
    static ACTIVE: OnceLock<Mutex<HashSet<Option<i64>>>> = OnceLock::new();
    ACTIVE.get_or_init(|| Mutex::new(HashSet::new()))
}

// 【補足】同時実行数を制限するための「枠」。acquire() で枠を確保し、値が破棄（drop）されると
// Drop 実装で自動的に枠を返す（RAII。Java の try-with-resources の close() に相当）。
// 同じ pid の取得が既に走っていれば insert が false になり None（＝枠なし）を返す。
struct AxCaptureSlot(Option<i64>);

impl AxCaptureSlot {
    fn acquire(pid: Option<i64>) -> Option<Self> {
        let mut active = active_ax_captures()
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if active.len() >= MAX_AX_CAPTURE_WORKERS || !active.insert(pid) {
            return None;
        }
        Some(Self(pid))
    }
}

impl Drop for AxCaptureSlot {
    fn drop(&mut self) {
        active_ax_captures()
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.0);
    }
}

// 【補足】AX 状態を別スレッドで取得し、最大 AX_CAPTURE_BACKSTOP だけ待つ。
// 1. コールバック未登録なら "capture_hook_unavailable"、枠が取れなければ "state_capture_busy" で即戻る。
// 2. 呼び出し元のディスパッチ文脈（CapturedDispatchContext）を引き継いだワーカースレッドで hook を実行。
// 3. 容量 1 のチャネル（Java の BlockingQueue に相当）で結果を受け取り、タイムアウトなら
//    "state_capture_timeout"。ワーカーはタイムアウト後も走り続け得るが、枠は終了時に解放される。
// 戻り値は (取得した JSON バイト列, 取得できなかった理由) の組。
fn capture_ax_state(
    window_id: Option<u64>,
    pid: Option<i64>,
) -> (Option<Vec<u8>>, Option<&'static str>) {
    let Some(hook) = AX_SNAPSHOT_FN.get() else {
        return (None, Some("capture_hook_unavailable"));
    };
    let Some(slot) = AxCaptureSlot::acquire(pid) else {
        return (None, Some("state_capture_busy"));
    };
    let context = crate::tool::CapturedDispatchContext::capture();
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let worker = std::thread::Builder::new()
        .name("cua-recording-state".into())
        .spawn(move || {
            let result = context.run_sync(|| hook(window_id, pid));
            drop(slot);
            let _ = sender.send(result);
        });
    if worker.is_err() {
        return (None, Some("capture_failed"));
    }
    match receiver.recv_timeout(AX_CAPTURE_BACKSTOP) {
        Ok(Some(bytes)) => (Some(bytes), None),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => (None, Some("state_capture_timeout")),
        _ => (None, Some("capture_failed")),
    }
}

// ── Platform element-bounds callback ─────────────────────────────────────────
//
// Resolves an element_index to its center point in window-local screenshot
// pixels (the same coordinate space as the existing `(cx, cy)` arg to
// `CLICK_MARKER_FN`). Used so click.png is also written on element-indexed
// clicks, not just pixel-addressed ones.
// ── プラットフォーム別の要素領域用コールバック ──
//
// element_index が指す要素の中心を、ウィンドウ内スクリーンショットの
// ピクセル座標に変換する。`CLICK_MARKER_FN` の既存の引数 `(cx, cy)` と
// 同じ座標系である。ピクセル指定だけでなく、要素のインデックスを
// 指定したクリックでも click.png を書き出すために使う。

type ElementBoundsFnBox = Box<
    dyn Fn(u64, i64, u32, &crate::element_token::SnapshotBinding) -> Option<(f64, f64)>
        + Send
        + Sync,
>;
static ELEMENT_BOUNDS_FN: OnceLock<ElementBoundsFnBox> = OnceLock::new();

/// Register the platform-specific element-bounds resolver. Args: (window_id, pid, element_index, snapshot_binding).
///
/// プラットフォーム固有の要素領域の解決処理を登録する。引数は (window_id, pid, element_index, snapshot_binding)。
pub fn set_element_bounds_fn(
    f: impl Fn(u64, i64, u32, &crate::element_token::SnapshotBinding) -> Option<(f64, f64)>
        + Send
        + Sync
        + 'static,
) {
    let _ = ELEMENT_BOUNDS_FN.set(Box::new(f));
}

// 【補足】1 つの段階（操作前 before / 操作後 after）で取得したデータ一式。
// state は AX/UIA の JSON、screenshot は PNG。それぞれ取れなかった理由も保持する。
#[derive(Default)]
struct TurnCapture {
    state: Option<Vec<u8>>,
    state_classification: Option<&'static str>,
    screenshot: Option<Vec<u8>>,
    screenshot_classification: Option<&'static str>,
}

/// A reserved recording turn captured immediately before tool dispatch.
/// `ToolRegistry` passes this token back after dispatch so both phases share
/// one stable `turn-NNNNN` directory even when calls complete out of order.
///
/// ツールに処理を渡す直前に予約・取得する記録ターン。`ToolRegistry` が
/// 処理後にこのトークンを返すので、複数の呼び出しが順不同に
/// 終わっても、操作前後で同じ `turn-NNNNN` ディレクトリを使える。
pub struct PendingTurn {
    generation: u64,
    owner: Option<String>,
    turn_dir: PathBuf,
    tool_name: String,
    args: Value,
    start_ms: u64,
    session_start_ms: u64,
    window_id: Option<u64>,
    pid: Option<i64>,
    click_point: Option<(f64, f64)>,
    capture_visual_state: bool,
    before: TurnCapture,
}

// 【補足】ツール呼び出し元の識別情報。session は名前付きセッション ID、transport は接続（トランスポート）ID。
// 録画に所有者（owner）がいる場合、どちらかが owner と一致する呼び出しだけを記録する（begin_turn_with_capture 参照）。
// `<'a>` はライフタイム引数で、「借用した文字列の寿命より長く生きない」ことをコンパイラに伝える
// （Java にはない概念。GC の代わりにコンパイル時に参照の有効性を検査する仕組み）。
#[derive(Debug, Clone, Copy, Default)]
pub struct RecordingCaller<'a> {
    pub session: Option<&'a str>,
    pub transport: Option<&'a str>,
}

/// Persistent recording session state owned by one tool registry.
///
/// 一つのツールレジストリが所有する、記録セッションの継続的な状態。
// 【補足】可変状態は全て RecordingInner にまとめ、Mutex 1 つで保護する（Java の synchronized で
// 守るフィールド群に相当）。RecordingSession 自体は Arc で共有され、各ツールから参照される。
pub struct RecordingSession {
    inner: Mutex<RecordingInner>,
}

struct RecordingInner {
    enabled: bool,
    // 【補足】start() のたびに 1 増える世代番号。begin_turn で予約したターンを finish_turn で
    // 確定する前に録画が再開始・停止されていたら、世代が変わっているので書き込まずに捨てる。
    generation: u64,
    /// Session that owns the live recording, stamped on every successful
    /// `start()` from the daemon-injected `_session_id`. The daemon-global
    /// recorder is a singleton, so when session A starts a recording and
    /// session B later starts another (clobbering A's), A's disconnect must
    /// NOT stop B's recording. The proxy-exit `session_end` hook passes its
    /// own session id to `stop_owner()`, which no-ops when the live owner has
    /// moved on. `None` means the recording was started anonymously (CLI
    /// one-shot / legacy `configure()` shim) and is owned by nobody — only an
    /// unconditional `stop_owner(None)` can tear it down. Supersedes the
    /// #1775 generation token: a session id is a stable owner identity rather
    /// than a monotonic counter, and it doubles as the config-override key.
    ///
    /// 現在の記録を所有するセッション。`start()` が成功するたび、
    /// デーモンが注入した `_session_id` を設定する。デーモン全体の
    /// 記録器は一つなので、A の後に B が記録を開始すると B が
    /// 所有者になる。A が切断されても B の記録を止めてはならない。
    /// プロキシ終了時の `session_end` フックは自分のセッション
    /// ID を `stop_owner()` に渡し、所有者が変わっていれば何も
    /// しない。`None` は匿名での開始（CLI の単発実行または
    /// 従来の `configure()`）を表し、所有者はいない。これを終了できるの
    /// は無条件の `stop_owner(None)` だけである。以前の方式との違いは
    /// #1775 の世代トークンを置き換えた点にある。セッション ID は単調増加するカウンターではなく、
    /// 所有者の安定した識別子であり、設定を上書きするキーも兼ねる。
    owner: Option<String>,
    output_dir: Option<PathBuf>,
    next_turn: u32,
    session_start_ms: u64,
    /// Monotonic clock anchor for the cursor sampler so its `t_ms`
    /// matches the action-timeline anchor in `action.json`.
    ///
    /// カーソルサンプラーの単調時計の起点。サンプルの `t_ms` が
    /// `action.json` の操作タイムラインと同じ起点を使うようにする。
    session_monotonic_start: Option<Instant>,
    last_error: Option<String>,
    /// Live video backend when capture is active. Recreated per
    /// session. The concrete type is platform-determined (SCKit on
    /// macOS, ffmpeg subprocess elsewhere).
    ///
    /// キャプチャ中に稼働する映像バックエンド。
    /// セッションごとに作り直し、macOS は SCKit、
    /// 他の OS は ffmpeg の子プロセスを使う。
    video: Option<Box<dyn VideoBackend>>,
    /// Recorded after `stop()` until the next start — exposed in
    /// `current_state()` so callers can read the finalized video info
    /// after stopping.
    ///
    /// `stop()` の後、次の開始まで保持する
    /// 確定済みの映像情報。停止後も呼び出し元が
    /// 取得できるよう `current_state()` で公開する。
    last_video: Option<VideoMetadata>,
    /// Cursor sampler thread. Runs alongside video so the renderer has
    /// per-frame cursor positions for smooth pan-between-clicks
    /// behavior. Stopped on `stop()` along with video.
    ///
    /// カーソルサンプラーのスレッド。映像と並行して動き、フレームごと
    /// のカーソル位置をレンダラーに提供して、クリック間を滑らかに
    /// パンできるようにする。`stop()` で映像と一緒に停止する。
    cursor: Option<CursorSampler>,
    /// Sample count from the last finalized cursor sampler; exposed in
    /// `session.json` after stop so the renderer can confirm the
    /// sampler ran.
    ///
    /// 直近に停止・確定したカーソルサンプラーが
    /// 書いたサンプル数。レンダラーがサンプラーの動作を
    /// 確認できるよう、停止後に `session.json` で公開する。
    last_cursor_samples: usize,
}

/// Snapshot of the current recording state (cheap to clone).
///
/// 現在の記録状態のスナップショット。低コストで複製できる。
#[derive(Debug, Clone)]
pub struct RecordingState {
    pub enabled: bool,
    pub output_dir: Option<String>,
    pub next_turn: u32,
    pub last_error: Option<String>,
    /// Whether a video subprocess is currently running.
    ///
    /// 映像の子プロセスが現在稼働中かどうか。
    pub video_active: bool,
    /// Path to the most recently finalized video file, if any. Populated
    /// after a stop; cleared on next start.
    ///
    /// 最後に確定した映像ファイルのパス。停止後に値を入れ、
    /// 次の開始時にクリアする。ファイルがなければ値を持たない。
    pub last_video_path: Option<String>,
    /// Session id that owns the current (or most recent) recording, stamped on
    /// `start()` from the daemon-injected `_session_id`. `None` for an
    /// anonymously-started recording (CLI one-shot / legacy shim). Surfaced so
    /// callers can see who owns the live recording; the proxy-exit teardown
    /// drives ownership via `session_end` (it already knows its own id) rather
    /// than reading this back.
    ///
    /// 現在または直近の記録を所有するセッション ID。
    /// `start()` でデーモンが注入した `_session_id` を
    /// 設定する。匿名で開始した記録（CLI 単発実行／従来の
    /// 互換処理）では `None`。現在の所有者の参照用に公開する
    /// が、プロキシ終了時の後始末にはこの値を読み戻さず、
    /// すでに自身の ID を知っている `session_end` を使う。
    pub owner: Option<String>,
}

impl RecordingSession {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(RecordingInner {
                enabled: false,
                generation: 0,
                owner: None,
                output_dir: None,
                next_turn: 1,
                session_start_ms: 0,
                session_monotonic_start: None,
                last_error: None,
                video: None,
                last_video: None,
                cursor: None,
                last_cursor_samples: 0,
            }),
        }
    }

    /// Enable recording at `output_dir`, optionally with video capture.
    /// Counterpart to `stop()`. Returns the resulting state.
    ///
    /// `record_video=true` spawns ffmpeg writing `<output_dir>/recording.mp4`
    /// for the lifetime of the session. NOTE: the MCP `start_recording` tool
    /// now defaults `record_video` to *false* (opt-in) — see
    /// `recording_tools.rs` — so video only records when explicitly requested.
    /// The legacy CLI `recording start` path via `configure()` still forces
    /// video on. If ffmpeg isn't on PATH the start still succeeds —
    /// the per-turn capture (action.json + pre/post evidence) is independent
    /// of video — but the structured state carries the ffmpeg error so
    /// the caller can surface it.
    ///
    /// `owner` stamps the session that owns this recording (the daemon-injected
    /// `_session_id`). `None` marks an anonymous start (CLI one-shot / legacy
    /// `configure()` shim) owned by nobody. See `stop_owner()` for how this
    /// gates teardown.
    ///
    /// `output_dir` で操作の記録を開始し、希望に応じて映像も
    /// 取得する。`stop()` と対になる操作で、開始後の状態を返す。
    ///
    /// `record_video=true` なら ffmpeg を起動し、セッションが
    /// 続く間 `<output_dir>/recording.mp4` に書き込む。現在、
    /// MCP の `start_recording` ツールでは `record_video` の既定値は *false* で、
    /// 明示的に要求したときだけ録画する（`recording_tools.rs` 参照）。
    /// 従来の CLI の `recording start` から `configure()` を
    /// 経由する場合は常に録画する。ffmpeg が PATH になくても、
    /// ターンごとの action.json と操作前後の証拠の取得は映像に
    /// 依存しないので記録の開始は成功する。構造化された状態に ffmpeg の
    /// エラーを含め、呼び出し元が知らせられるようにする。
    ///
    /// `owner` には記録の所有者となるセッション（デーモンが
    /// 注入した `_session_id`）を設定する。`None` は所有者の
    /// いない匿名の開始（CLI 単発実行／従来の `configure()`）を表す。
    /// 所有者によって停止を制御する方法は `stop_owner()` を参照。
    ///
    /// 【補足】処理の流れ: (1) 所有セッションが終了済みなら拒否 → (2) 前回の動画・カーソル記録を停止
    /// → (3) 出力ディレクトリ作成 → (4) 動画（任意）とカーソルサンプラーを起動 → (5) 初期 session.json を書く
    /// → (6) owner・世代番号・ターン番号などの状態を更新。Mutex のロックは関数全体で保持する。
    pub fn start(
        &self,
        output_dir: &str,
        record_video: bool,
        owner: Option<&str>,
    ) -> anyhow::Result<()> {
        let mut inner = self.inner.lock().unwrap();
        // Write-boundary resurrection guard — checked INSIDE the lock so the
        // is_session_ended test is atomic with the enabled/owner write below.
        // An in-flight start_recording that lands after its owning session ended
        // (passed the dispatch gate, then the proxy died) must not create a
        // recording owned by a dead session — a leaked ffmpeg/SCStream. The
        // teardown sites call `fire_session_end` (which marks ENDED_SESSIONS)
        // BEFORE `stop_owner`, so either the mark is already set and we bail
        // here, or we win the lock first and the reaper's later stop_owner(owner)
        // reaps what we started. Anonymous starts (owner = None: CLI one-shot /
        // legacy shim) are never gated.
        // 終了したセッションが書き込み時に復活するのを防ぐ。
        // ロック内で is_session_ended を調べ、下の enabled/owner の
        // 更新と一体にする。ディスパッチを通過してからプロキシが
        // 終了した場合、遅れて到達する start_recording が
        // 終了済みセッションの ffmpeg や SCStream を残してはならない。
        // 終了処理は `stop_owner` より先に `fire_session_end` を
        // 呼び、ENDED_SESSIONS に印を付ける。印が先ならここで戻り、
        // こちらが先にロックを取ったなら後続の stop_owner(owner) が
        // 開始した記録を回収する。匿名の開始（owner = None、
        // CLI 単発実行または従来の互換処理）は制限しない。
        if let Some(o) = owner {
            if crate::session::is_session_ended(o) {
                anyhow::bail!(
                    "session {o} has ended; refusing to start a recording owned by a dead session"
                );
            }
        }
        // If a previous session is still open, gracefully tear it down
        // first so the caller doesn't accidentally leak an ffmpeg process.
        // 以前のセッションがまだ開いていれば先に正常終了させ、
        // 意図せず ffmpeg プロセスを残さないようにする。
        if let Some(rec) = inner.video.take() {
            let _ = rec.stop();
        }
        if let Some(cur) = inner.cursor.take() {
            let _ = cur.stop();
        }

        let dir = expand_tilde(output_dir);
        std::fs::create_dir_all(&dir)?;

        // Single monotonic anchor shared by video, cursor sampler, and
        // per-turn `t_ms_from_session_start` math in `record()` — so all
        // three timelines line up at the millisecond.
        // 映像、カーソルサンプラー、`record()` 内のターンごと
        // の `t_ms_from_session_start` の計算には、同じ単調時計の起点を
        // 使う。三つのタイムラインをミリ秒単位で一致させるためである。
        // 【注意: 実装との差異】実際には write_turn() の t_ms_from_session_start は単調時計ではなく
        // 実時間 now_ms() と session_start_ms の差で計算しており、この Instant を使うのはカーソルサンプラーだけ。
        // また session.json の "started_at_monotonic_ms" にも実時間（now_ms()）が入る。
        let monotonic_start = Instant::now();

        let mut video_present = false;
        let mut video_error: Option<String> = None;
        if record_video {
            let path = dir.join("recording.mp4");
            match video::start_video(&path) {
                Ok(rec) => {
                    inner.video = Some(rec);
                    video_present = true;
                }
                Err(e) => {
                    video_error = Some(e.to_string());
                    tracing::warn!(target: "recording",
                        "Video capture failed to start; per-turn recording will \
                         continue without video: {e}");
                }
            }
        }

        // Cursor sampler always runs alongside video. Cheap (30 Hz
        // GetCursorPos / CGEventGetLocation poll) and the renderer
        // wants the data for smooth pan-between-clicks. When video is
        // off (record_video=false), the sampler is still useful for
        // post-hoc analysis, so we run it anyway — the cost is one
        // background thread + a small jsonl file.
        // 映像を録るときは常にカーソルサンプラーも動かす。
        // 30 Hz で GetCursorPos / CGEventGetLocation を調べる負荷は
        // 小さく、クリック間の滑らかなパンに必要な位置が
        // 得られる。映像が無効（record_video=false）でも
        // 事後分析に使えるのでサンプラーは動かす。必要なのは
        // バックグラウンドスレッド一つと小さな jsonl ファイルだけである。
        let cursor_path = dir.join("cursor.jsonl");
        match CursorSampler::start(cursor_path, monotonic_start) {
            Ok(s) => {
                inner.cursor = Some(s);
            }
            Err(e) => {
                tracing::warn!(target: "recording",
                    "Cursor sampler failed to start: {e}");
            }
        }

        // Write initial session.json — final video metadata is rewritten on
        // stop. We mark `present` based on whether ffmpeg actually started,
        // not just whether the caller asked for video.
        // 初期の session.json を書く。停止時に最終的な映像メタデータで
        // 書き直す。`present` は呼び出し元が希望した
        // かどうかでなく、実際に ffmpeg が起動したかで決める。
        let started_at_ms = now_ms();
        let session_payload = serde_json::json!({
            "schema_version": 1,
            "started_at_monotonic_ms": started_at_ms,
            "video": video_session_payload(video_present, video_error.as_deref(), None),
            "cursor": { "present": inner.cursor.is_some(), "sample_count": 0 }
        });
        let _ = write_json_atomic(&dir.join("session.json"), &session_payload);

        // Stamp the owning session on every successful start (reached only on
        // the success path — start() returns early via `?` on `create_dir_all`
        // failure above). `owner` clobbers any previous owner, which is correct:
        // the daemon-global recorder is a singleton, so the latest start() owns
        // it. The previous owner's disconnect then no-ops in stop_owner().
        // 成功した開始処理ごとに所有者を記録する。上で `create_dir_all` に
        // 失敗すると start() は `?` で早期に戻るので、ここに達する
        // のは成功時だけである。記録器はデーモン全体で一つなので、
        // 最新の start() の `owner` で前の所有者を上書きする。
        // 旧所有者が切断されても stop_owner() は何もしない。
        inner.owner = owner.map(str::to_owned);
        inner.generation = inner.generation.wrapping_add(1);
        inner.enabled = true;
        inner.output_dir = Some(dir);
        inner.next_turn = 1;
        inner.session_start_ms = started_at_ms;
        inner.session_monotonic_start = Some(monotonic_start);
        inner.last_error = video_error;
        inner.last_video = None;
        inner.last_cursor_samples = 0;
        Ok(())
    }

    /// Disable recording. Idempotent — calling stop on an already-stopped
    /// session is a no-op. If a video subprocess is running, it's
    /// gracefully terminated and the finalized metadata is folded into
    /// `session.json`.
    ///
    /// `requester` is the ownership guard for session-driven teardown
    /// (`session_end` / proxy-exit). Semantics:
    ///   - `None` — unconditional stop. Manual `stop_recording`, the legacy
    ///     `configure()` shim, the CLI one-shot path, and the idle-TTL backstop
    ///     all pass `None` to preserve today's manual-stop behavior.
    ///   - `Some(sid)` where `sid` owns the live recording — stop + clear owner.
    ///   - `Some(sid)` where `sid` does NOT own it (a disconnecting session
    ///     whose recording was already clobbered by a newer `start()`, or which
    ///     never started a recording) — silent no-op, leaving the current
    ///     owner's recording running.
    ///
    /// The guard lives inside the lock so it is race-free against a concurrent
    /// `start()`. Supersedes the #1775 generation-token `stop()`.
    ///
    /// 記録を停止する。すでに停止していれば何も
    /// しないので冪等である。映像の子プロセスが
    /// 動いていれば正常終了させ、確定した
    /// メタデータを `session.json` にまとめる。
    ///
    /// `requester` は、セッション終了時（`session_end` または
    /// プロキシ終了時）に所有者を確かめるための引数。次の規則で扱う。
    ///   - `None` は無条件の停止。手動の `stop_recording`、
    /// 従来の `configure()`、CLI 単発実行、最後の備えであるアイドル TTL は
    /// すべて `None` を渡し、現在の手動停止の挙動を維持する。
    ///   - `Some(sid)` で `sid` が実行中の記録を所有していれば、停止して所有者をクリアする。
    ///   - `Some(sid)` で `sid` が所有者ではない場合は何もせず、
    /// 現在の所有者の記録を続ける。後から別の `start()` が
    /// 記録を置き換えた場合や、切断するセッション自身が
    /// 一度も記録を開始していない場合が該当する。
    ///
    /// 所有者はロック内で確認するため、同時に走る `start()` と
    /// 競合しない。#1775 の世代トークンを使う `stop()` を置き換える。
    pub fn stop_owner(&self, requester: Option<&str>) -> anyhow::Result<()> {
        let mut inner = self.inner.lock().unwrap();
        if !inner.enabled {
            return Ok(());
        }
        if let Some(req) = requester {
            // A targeted stop only acts when the requester owns the live
            // recording. An anonymously-owned recording (owner == None) is
            // never torn down by a session-scoped stop — only an unconditional
            // `stop_owner(None)` reaches it.
            // 所有者指定の停止は、要求元が実行中の記録を所有する
            // ときだけ作用する。匿名の記録（owner == None）は
            // セッション単位の停止では終了できず、
            // 無条件の `stop_owner(None)` だけが停止できる。
            if inner.owner.as_deref() != Some(req) {
                return Ok(());
            }
        }
        inner.owner = None;
        let dir = inner.output_dir.clone();
        let started_at_ms = inner.session_start_ms;
        let (video_meta, stop_error) = match inner.video.take().map(|rec| rec.stop()) {
            Some(Ok(meta)) => match validate_video_metadata(meta) {
                Ok(meta) => (Some(meta), None),
                Err(error) => (None, Some(error.to_string())),
            },
            Some(Err(error)) => (None, Some(error.to_string())),
            None => (None, None),
        };
        let cursor_samples = inner.cursor.take().map(|c| c.stop()).unwrap_or(0);

        inner.enabled = false;
        inner.output_dir = None;
        inner.next_turn = 1;
        inner.session_start_ms = 0;
        inner.session_monotonic_start = None;
        if let Some(error) = &stop_error {
            inner.last_error = Some(error.clone());
        } else if video_meta.is_some() {
            inner.last_error = None;
        }
        inner.last_video = video_meta.clone();
        inner.last_cursor_samples = cursor_samples;
        let final_video_error = inner.last_error.clone();

        // Rewrite session.json with final video metadata + cursor count
        // so the renderer (and any external analysis) sees what actually
        // landed.
        // session.json に最終的な映像メタデータと
        // カーソルサンプル数を書き直し、レンダラーや外部の
        // 分析処理に実際に保存された内容を伝える。
        if let Some(dir) = dir {
            let video_block = if let Some(ref m) = video_meta {
                video_session_payload(true, None, Some(m))
            } else {
                video_session_payload(false, final_video_error.as_deref(), None)
            };
            let session_payload = serde_json::json!({
                "schema_version": 1,
                "started_at_monotonic_ms": started_at_ms,
                "video": video_block,
                "cursor": { "present": cursor_samples > 0, "sample_count": cursor_samples }
            });
            let _ = write_json_atomic(&dir.join("session.json"), &session_payload);
        }
        if let Some(error) = stop_error {
            anyhow::bail!("video finalization failed: {error}");
        }
        Ok(())
    }

    /// Legacy toggle API kept as a thin shim over `start()`/`stop()` so
    /// existing callers (CLI subcommand, tests) keep compiling during the
    /// rename window. Forces `record_video` on for this legacy CLI path — the
    /// MCP `start_recording` tool now defaults video OFF (see
    /// `recording_tools.rs`), but the CLI `recording start` keeps video on.
    ///
    /// 名称の移行期間中も既存の CLI サブコマンドやテストをコンパイルできるよう、
    /// 従来の切り替え API を `start()` と `stop()` の薄い互換層として
    /// 残す。この CLI 経路では `record_video` を強制的に有効にする。
    /// MCP の `start_recording` は映像が既定で無効（`recording_tools.rs`
    /// 参照）だが、CLI の `recording start` は引き続き有効である。
    pub fn configure(&self, enabled: bool, output_dir: Option<&str>) -> anyhow::Result<()> {
        if !enabled {
            return self.stop_owner(None);
        }
        let dir = output_dir
            .ok_or_else(|| anyhow::anyhow!("output_dir is required when enabling recording"))?;
        // Legacy CLI path: anonymous owner (no MCP session id available here).
        // 従来の CLI 経路。この時点で MCP セッション ID は得られないため匿名の開始となる。
        self.start(dir, true, None)
    }

    /// Return a snapshot of the current state (non-blocking).
    ///
    /// 現在の状態のスナップショットを、ブロックせずに返す。
    pub fn current_state(&self) -> RecordingState {
        let inner = self.inner.lock().unwrap();
        RecordingState {
            enabled: inner.enabled,
            output_dir: inner
                .output_dir
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
            next_turn: inner.next_turn,
            last_error: inner.last_error.clone(),
            video_active: inner.video.is_some(),
            last_video_path: inner
                .last_video
                .as_ref()
                .map(|m| m.path.to_string_lossy().into_owned()),
            owner: inner.owner.clone(),
        }
    }

    /// Reserve a turn and capture its target immediately before tool dispatch.
    /// No-op when recording is disabled.
    ///
    /// ターンを予約し、ツールに処理を渡す直前に対象の
    /// 状態を取得する。記録が無効なら何もしない。
    pub fn begin_turn(
        &self,
        tool_name: &str,
        args: &Value,
        start_ms: u64,
        caller: RecordingCaller<'_>,
    ) -> Option<PendingTurn> {
        self.begin_turn_with_capture(tool_name, args, start_ms, caller, true)
    }

    /// Reserve a turn while deliberately suppressing visual and accessibility
    /// capture. Used for consent-bearing operations where the target may be an
    /// authenticated browser profile: action metadata and the structured result
    /// remain auditable without persisting page or dialog contents.
    ///
    /// 画像とアクセシビリティ情報を取得せずに、ターンだけを
    /// 予約する。認証済みのブラウザープロファイルなどを対象にし、
    /// 同意を伴う操作で使う。ページやダイアログの内容を
    /// 保存せず、操作のメタデータと構造化結果を監査できる。
    pub fn begin_private_turn(
        &self,
        tool_name: &str,
        args: &Value,
        start_ms: u64,
        caller: RecordingCaller<'_>,
    ) -> Option<PendingTurn> {
        self.begin_turn_with_capture(tool_name, args, start_ms, caller, false)
    }

    fn begin_turn_with_capture(
        &self,
        tool_name: &str,
        args: &Value,
        start_ms: u64,
        caller: RecordingCaller<'_>,
        capture_visual_state: bool,
    ) -> Option<PendingTurn> {
        // 【補足】ターン予約の流れ:
        // 1. ロック内で「録画中か」「呼び出し元が所有者か」を確認し、ターン番号を採番する。
        //    このブロック `{ ... }` を抜けるとロックが解放される（スコープ終了で自動 unlock）。
        // 2. ロック外で引数を整え、クリック座標の解決とスクリーンショット/AX 取得を行う
        //    （時間がかかるので、ロックを持ったままにしない）。
        // 3. 再度ロックを取り、その間に録画が止まったり世代が変わっていないか確認してから before_* を書く。
        // 4. 操作後に finish_turn() へ渡す PendingTurn を返す。
        let (turn_dir, session_start_ms, generation, owner) = {
            let mut inner = self.inner.lock().unwrap();
            if !inner.enabled {
                return None;
            }
            if inner.owner.as_deref().is_some_and(|owner| {
                caller.session != Some(owner) && caller.transport != Some(owner)
            }) {
                return None;
            }
            let out = inner.output_dir.clone()?;
            let idx = inner.next_turn;
            inner.next_turn += 1;
            (
                out.join(format!("turn-{idx:05}")),
                inner.session_start_ms,
                inner.generation,
                inner.owner.clone(),
            )
        };

        // Strip the daemon-injected `_session_id` (and any other reserved
        // `_`-prefixed internal keys) before recording so the UUID never lands
        // in action.json's `arguments`. The injection point is the daemon
        // `call` branch (serve.rs); recording is the single chokepoint where
        // those internal keys must not leak into the persisted trajectory.
        // デーモンが追加した `_session_id` など、先頭が `_` の
        // 内部予約キーは記録前に除去し、action.json の
        // `arguments` に UUID を残さない。デーモンがこの値を注入する
        // のは serve.rs の `call` 分岐であり、永続化する操作履歴から
        // 内部キーを除く箇所は、この記録処理に集約している。
        let args = strip_internal_keys(args).into_owned();
        use crate::tool_args::ArgsExt;
        let mut window_id = args.opt_u64("window_id");
        let pid = args.opt_i64("pid");
        let mut element_index = args.opt_u64("element_index");
        let mut binding = None;
        if let Some(pid) = pid.and_then(|pid| i32::try_from(pid).ok()) {
            if let Ok(resolved) = crate::element_token::resolve_element_args(
                pid,
                element_index.and_then(|index| usize::try_from(index).ok()),
                args.get("element_token").and_then(Value::as_str),
                args.get("snapshot_id").and_then(Value::as_str),
                window_id.and_then(|window| u32::try_from(window).ok()),
                tool_name,
            ) {
                binding = resolved.binding();
                if let crate::element_token::ResolvedElement::Element {
                    window_id: Some(window),
                    element_index: index,
                    ..
                } = resolved
                {
                    window_id = Some(u64::from(window));
                    element_index = u64::try_from(index).ok();
                }
            }
        }
        let click_point = resolve_click_point(
            tool_name,
            &args,
            window_id,
            pid,
            element_index,
            binding.as_ref(),
        );
        let before = if capture_visual_state {
            capture_turn(window_id, pid)
        } else {
            TurnCapture {
                screenshot_classification: Some("privacy_suppressed"),
                ..Default::default()
            }
        };

        let mut inner = self.inner.lock().unwrap();
        if !inner.enabled || inner.generation != generation || inner.owner != owner {
            return None;
        }
        if let Err(error) = write_phase_artifacts(&turn_dir, "before", &before) {
            inner.last_error = Some(error.to_string());
        }
        drop(inner);

        Some(PendingTurn {
            generation,
            owner,
            turn_dir,
            tool_name: tool_name.to_owned(),
            args,
            start_ms,
            session_start_ms,
            window_id,
            pid,
            click_point,
            capture_visual_state,
            before,
        })
    }

    /// Finalize a previously reserved turn after tool dispatch.
    ///
    /// ツールへのディスパッチが終わった後、予約済みのターンを確定する。
    pub fn finish_turn(&self, pending: PendingTurn, result_text: &str) {
        self.finish_turn_with_action(pending, result_text, None);
    }

    /// Finalize a turn while retaining the daemon's rich, non-wire action
    /// truth in the recording artifact. Existing trajectory readers can ignore
    /// the additive `action_truth` key.
    ///
    /// ターンを確定し、通信形式には含まれないデーモン内部の
    /// 詳しい実行記録も成果物に保存する。既存の
    /// 読み取り処理は追加キー `action_truth` を無視できる。
    pub fn finish_turn_with_action(
        &self,
        pending: PendingTurn,
        result_text: &str,
        action_record: Option<&crate::action_record::ActionExecutionRecord>,
    ) {
        self.finish_turn_with_outcome(pending, result_text, action_record, false);
    }

    /// Finalize a turn while also recording whether dispatch returned an
    /// error. A click-family call rejected before its target can be resolved
    /// has no click point to annotate; retaining this bit lets the evidence
    /// manifest distinguish that honest non-action from a missing marker on a
    /// dispatched click.
    ///
    /// ターンを確定し、ディスパッチがエラーを返したかも
    /// 記録する。クリック系ツールが対象を特定する前に
    /// 拒否された場合、記号を描けるクリック位置はない。
    /// このフラグがあれば、未実行と、実行済みクリックの
    /// 記号が欠けた場合とを証拠マニフェストで区別できる。
    pub fn finish_turn_with_outcome(
        &self,
        pending: PendingTurn,
        result_text: &str,
        action_record: Option<&crate::action_record::ActionExecutionRecord>,
        result_is_error: bool,
    ) {
        // 【補足】「予約時と同じ録画がまだ続いているか」を判定するクロージャ。
        // 操作後の取得（capture_turn）の前後で 2 回確認する。取得中に停止・再開始されたら破棄する。
        let is_live = |inner: &RecordingInner| {
            inner.enabled && inner.generation == pending.generation && inner.owner == pending.owner
        };
        if !is_live(&self.inner.lock().unwrap()) {
            return;
        }
        let after = if pending.capture_visual_state {
            capture_turn(pending.window_id, pending.pid)
        } else {
            TurnCapture {
                screenshot_classification: Some("privacy_suppressed"),
                ..Default::default()
            }
        };
        let mut inner = self.inner.lock().unwrap();
        if !is_live(&inner) {
            tracing::warn!(target: "recording", "discarding a turn from an inactive recording generation");
            return;
        }
        if let Err(error) = write_turn(pending, after, result_text, action_record, result_is_error)
        {
            inner.last_error = Some(error.to_string());
        }
    }

    /// Compatibility helper for callers that only report completed calls.
    /// New dispatch paths should use `begin_turn` and `finish_turn` so the
    /// before phase is captured before the action changes application state.
    ///
    /// 完了した呼び出しだけを報告する従来の利用側向けの互換処理。
    /// 新しいディスパッチ経路では、アクションがアプリの状態を変える前に
    /// 操作前の状態を取得できるよう、`begin_turn` と `finish_turn` を使う。
    pub fn record(
        &self,
        tool_name: &str,
        args: &Value,
        result_text: &str,
        start_ms: u64,
        caller: RecordingCaller<'_>,
    ) {
        let Some(pending) = self.begin_turn(tool_name, args, start_ms, caller) else {
            return;
        };
        self.finish_turn(pending, result_text);
    }
}

impl Default for RecordingSession {
    fn default() -> Self {
        Self::new()
    }
}

// ── helpers ───────────────────────────────────────────────────────────────────
// ── 補助となる処理 ──

// 【補足】1 段階分のスクリーンショットと AX 状態をまとめて取得する。
fn capture_turn(window_id: Option<u64>, pid: Option<i64>) -> TurnCapture {
    let screenshot = SCREENSHOT_FN
        .get()
        .map(|capture| capture(window_id, pid))
        .unwrap_or_else(|| ScreenshotCapture::unavailable("capture_hook_unavailable"));
    let (state, state_classification) = capture_ax_state(window_id, pid);
    TurnCapture {
        state,
        state_classification,
        screenshot: screenshot.png,
        screenshot_classification: screenshot.classification,
    }
}

// 【補足】クリック系ツールのとき、click.png の印を描く座標を決める。
// 引数に x, y があればそれを使い、無ければ要素インデックス（element_index）から
// OS 側コールバック（ELEMENT_BOUNDS_FN）で要素中心を求める。クリック系以外は None。
fn resolve_click_point(
    tool_name: &str,
    args: &Value,
    window_id: Option<u64>,
    pid: Option<i64>,
    element_index: Option<u64>,
    binding: Option<&crate::element_token::SnapshotBinding>,
) -> Option<(f64, f64)> {
    use crate::tool_args::ArgsExt;
    if !matches!(tool_name, "click" | "double_click" | "right_click") {
        return None;
    }
    match (args.opt_f64("x"), args.opt_f64("y")) {
        (Some(x), Some(y)) => Some((x, y)),
        _ => match (window_id, pid, element_index, ELEMENT_BOUNDS_FN.get()) {
            (Some(wid), Some(pid), Some(index), Some(resolve)) => u32::try_from(index)
                .ok()
                .and_then(|index| resolve(wid, pid, index, binding?)),
            _ => None,
        },
    }
}

// 【補足】段階名（"before" / "after"）を付けて <phase>_state.json と <phase>.png を書く。
fn write_phase_artifacts(
    turn_dir: &Path,
    phase: &str,
    capture: &TurnCapture,
) -> anyhow::Result<()> {
    std::fs::create_dir_all(turn_dir)?;
    if let Some(state) = &capture.state {
        std::fs::write(turn_dir.join(format!("{phase}_state.json")), state)?;
    }
    if let Some(screenshot) = &capture.screenshot {
        std::fs::write(turn_dir.join(format!("{phase}.png")), screenshot)?;
    }
    Ok(())
}

// 【補足】evidence.json の 1 項目を作る。取れた → captured、取れるはずだったが取れない → unavailable
// （理由付き）、そもそも対象 pid が無く取得対象外 → not_applicable。
fn capture_status(captured: bool, expected: bool, classification: Option<&'static str>) -> Value {
    if captured {
        serde_json::json!({ "status": "captured" })
    } else if expected {
        serde_json::json!({
            "status": "unavailable",
            "classification": classification.unwrap_or("capture_failed")
        })
    } else {
        serde_json::json!({
            "status": "not_applicable",
            "classification": "no_target_pid"
        })
    }
}

// 【補足】ターンの証拠マニフェスト evidence.json を書く。後から「どの画像・状態が取れて、
// 取れなかったものは何故か」を機械的に判断できるようにするためのもの。
fn write_evidence_manifest(
    turn_dir: &Path,
    before: &TurnCapture,
    after: &TurnCapture,
    state_expected: bool,
    click_expected: bool,
    click_captured: bool,
    click_not_applicable_classification: &'static str,
) -> anyhow::Result<()> {
    let manifest = serde_json::json!({
        "schema": "cua-turn-evidence/v1",
        "before": {
            "state": capture_status(before.state.is_some(), state_expected, before.state_classification),
            "screenshot": capture_status(
                before.screenshot.is_some(),
                true,
                before.screenshot_classification,
            ),
        },
        "after": {
            "state": capture_status(after.state.is_some(), state_expected, after.state_classification),
            "screenshot": capture_status(
                after.screenshot.is_some(),
                true,
                after.screenshot_classification,
            ),
        },
        "click": if click_expected {
            capture_status(click_captured, true, None)
        } else {
            serde_json::json!({
                "status": "not_applicable",
                "classification": click_not_applicable_classification,
            })
        },
    });
    write_json_atomic(&turn_dir.join("evidence.json"), &manifest)
}

/// Drop reserved internal keys (any `_`-prefixed key, e.g. the daemon-injected
/// `_session_id`) from a tool-call args object so they never persist into a
/// recorded `action.json`. Returns the value unchanged when it isn't an object
/// or carries no internal keys (cheap clone-free fast path).
///
/// ツール引数のオブジェクトから、先頭が `_` の内部予約キー
/// （デーモンが追加した `_session_id` など）を取り除き、
/// 記録先の `action.json` に残さない。オブジェクト以外の
/// 値や予約キーを含まない値は、複製せずそのまま返す。
fn strip_internal_keys(args: &Value) -> std::borrow::Cow<'_, Value> {
    match args.as_object() {
        Some(map) if map.keys().any(|k| k.starts_with('_')) => {
            let cleaned: serde_json::Map<String, Value> = map
                .iter()
                .filter(|(k, _)| !k.starts_with('_'))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            std::borrow::Cow::Owned(Value::Object(cleaned))
        }
        _ => std::borrow::Cow::Borrowed(args),
    }
}

// 【補足】ターンを確定し、操作後のファイル群を書き出す。
// 1. PendingTurn を分割代入（destructuring）で各変数に取り出す（`_` は使わない項目）。
// 2. クリック系で、対象解決前に拒否された／送信前に拒否された場合は click.png を作らない。
// 3. action.json（ツール名・引数・結果・時刻・クリック座標・action_truth）を書く。
// 4. after_state.json / after.png と、互換用の app_state.json / screenshot.png を書く。
// 5. 操作前画像にクリック位置の印を描いた click.png を書く。
// 6. evidence.json を書く。
fn write_turn(
    pending: PendingTurn,
    after: TurnCapture,
    result_text: &str,
    action_record: Option<&crate::action_record::ActionExecutionRecord>,
    result_is_error: bool,
) -> anyhow::Result<()> {
    let PendingTurn {
        generation: _,
        owner: _,
        turn_dir,
        tool_name,
        args,
        start_ms,
        session_start_ms,
        window_id: _,
        pid,
        click_point,
        capture_visual_state,
        before,
    } = pending;
    std::fs::create_dir_all(&turn_dir)?;
    let now = now_ms();
    let click_family = matches!(tool_name.as_str(), "click" | "double_click" | "right_click");
    let action_refused = action_record
        .is_some_and(|record| record.effect == crate::action_record::ActionEffect::Refused);
    let refused_before_target_resolution = click_family && result_is_error && click_point.is_none();
    // A target may resolve successfully and still be refused before input
    // dispatch (for example, a minimized Windows element). Retaining the
    // resolved point in action.json is useful diagnostic context, but a
    // crosshair would falsely imply that a click was delivered.
    // 対象を特定できても、入力を送る直前に拒否する場合が
    // ある（Windows の最小化された要素など）。特定済みの
    // 座標は診断に役立つので action.json に残すが、
    // 照準まで描くとクリックが届いたという誤った記録になる。
    let refused_before_dispatch = click_family && result_is_error && action_refused;
    let click_expected =
        click_family && !refused_before_target_resolution && !refused_before_dispatch;

    let mut payload = serde_json::json!({
        "tool": tool_name,
        "arguments": args,
        "result_summary": result_text,
        "result_error": result_is_error,
        "timestamp": iso8601_utc_from_unix_ms(now),
        "t_ms_from_session_start": now.saturating_sub(session_start_ms),
        "t_start_ms_from_session_start": start_ms.saturating_sub(session_start_ms),
    });
    if let Some((cx, cy)) = click_point {
        payload["click_point"] = serde_json::json!({"x": cx, "y": cy});
    }
    if let Some(action_record) = action_record {
        payload["action_truth"] = action_record.debug_json();
    }
    write_json_atomic(&turn_dir.join("action.json"), &payload)?;
    write_phase_artifacts(&turn_dir, "after", &after)?;

    // Preserve the original post-action names for existing trajectory readers.
    // 既存の操作履歴の読み取り処理に合わせ、操作後のファイルには元の名前も残す。
    if let Some(state) = &after.state {
        std::fs::write(turn_dir.join("app_state.json"), state)?;
    }
    if let Some(screenshot) = &after.screenshot {
        std::fs::write(turn_dir.join("screenshot.png"), screenshot)?;
    }

    // A click marker describes where the action was aimed, so ground it on
    // the pre-action image. This also keeps modal-dismiss evidence available
    // after the modal HWND has closed.
    // クリックマーカーは操作を向けた位置を示すため、
    // 操作前の画像に重ねる。これなら、モーダルの HWND が
    // 閉じた後にも、モーダルを閉じた操作の証拠が残る。
    let mut click_captured = false;
    if click_expected {
        if let (Some((cx, cy)), Some(screenshot), Some(marker)) = (
            click_point,
            before.screenshot.as_deref(),
            CLICK_MARKER_FN.get(),
        ) {
            if let Some(click_png) = marker(screenshot, cx, cy) {
                std::fs::write(turn_dir.join("click.png"), click_png)?;
                click_captured = true;
            }
        }
    }
    write_evidence_manifest(
        &turn_dir,
        &before,
        &after,
        pid.is_some() && capture_visual_state,
        click_expected,
        click_captured,
        if refused_before_target_resolution {
            "action_refused_before_target_resolution"
        } else if refused_before_dispatch {
            "action_refused_before_dispatch"
        } else {
            "not_a_click_action"
        },
    )?;

    Ok(())
}

// 【補足】一時ファイル（*.tmp）に書いてから rename で置き換える。rename は同一ファイルシステム上では
// 原子的なので、読み手（レンダラーなど）が書きかけの JSON を読むことを防げる。
fn write_json_atomic(path: &Path, value: &Value) -> anyhow::Result<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(value)?)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// Current wall-clock time as milliseconds since Unix epoch.
///
/// 現在の実時間を Unix エポックからのミリ秒で返す。
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

// 【補足】Unix ミリ秒を "2026-01-01T00:00:00.999Z" 形式（ISO-8601、UTC）の文字列にする。action.json の timestamp 用。
fn iso8601_utc_from_unix_ms(ms: u64) -> String {
    let t = time::OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .unwrap_or(time::OffsetDateTime::UNIX_EPOCH);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        t.year(),
        u8::from(t.month()),
        t.day(),
        t.hour(),
        t.minute(),
        t.second(),
        t.millisecond()
    )
}

/// Build the `session.json` `video` field. Three shapes:
///   - not requested or ffmpeg missing: `{ present: false, error?: "..." }`
///   - in-flight session before stop: `{ present: true, path: "recording.mp4" }`
///   - finalized session after stop: full metadata
///
/// `session.json` の `video` フィールドを、次の 3 形式のいずれかで構築する。
///   - 要求がない場合、または ffmpeg がない場合は `{ present: false, error?: "..." }`。
///   - まだ停止していないセッションは `{ present: true, path: "recording.mp4" }`。
///   - 停止して確定したセッションはメタデータをすべて含める。
fn video_session_payload(
    present: bool,
    error: Option<&str>,
    meta: Option<&VideoMetadata>,
) -> Value {
    if !present {
        let mut o = serde_json::json!({ "present": false });
        if let Some(err) = error {
            o["error"] = serde_json::Value::String(err.to_owned());
        }
        return o;
    }
    if let Some(meta) = meta {
        return serde_json::json!({
            "present": true,
            "path": "recording.mp4",
            "absolute_path": meta.path.to_string_lossy(),
            "duration_ms": meta.duration_ms,
            "finalized": meta.finalized,
        });
    }
    serde_json::json!({
        "present": true,
        "path": "recording.mp4",
    })
}

// 【補足】"~/foo" を "$HOME/foo" に展開する。シェルを経由しないので Rust 側で自前展開が必要。
fn expand_tilde(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/") {
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(path)
}

// 【補足】動画バックエンドが「確定済み（finalized）」と報告し、かつファイルが存在して空でないことを確認する。
// 停止処理が失敗したのに壊れた mp4 を成功扱いしないための検査。
fn validate_video_metadata(meta: VideoMetadata) -> anyhow::Result<VideoMetadata> {
    if !meta.finalized {
        anyhow::bail!("video backend did not finalize {}", meta.path.display());
    }
    let output = std::fs::metadata(&meta.path).map_err(|error| {
        anyhow::anyhow!(
            "finalized video is missing at {}: {error}",
            meta.path.display()
        )
    })?;
    if output.len() == 0 {
        anyhow::bail!("finalized video is empty at {}", meta.path.display());
    }
    Ok(meta)
}

// 【補足】以下はユニットテスト。`#[cfg(test)]` によりテストビルド時だけコンパイルされる
// （JUnit のテストクラスを同じファイル内に置くイメージ）。
#[cfg(test)]
mod tests {
    // 【補足】所有者付きの録画では、セッション ID か接続 ID が所有者と一致する呼び出しだけが
    // ターンを予約できることを検証する。無関係な呼び出しではターン番号も進まないこと、
    // 所有者が None（匿名）なら誰の呼び出しでも記録されることも確認する。
    #[test]
    fn recording_turns_require_the_owner_session_or_connection() {
        let root = tempfile::tempdir().unwrap();
        let session = RecordingSession::new();
        {
            let mut inner = session.inner.lock().unwrap();
            inner.enabled = true;
            inner.output_dir = Some(root.path().to_owned());
            inner.owner = Some("owner".to_owned());
        }
        for caller in [
            RecordingCaller {
                session: Some("foreign"),
                transport: Some("other"),
            },
            RecordingCaller::default(),
        ] {
            assert!(session
                .begin_private_turn("type_text", &serde_json::json!({}), 0, caller)
                .is_none());
            assert_eq!(session.current_state().next_turn, 1);
        }
        for caller in [
            RecordingCaller {
                session: Some("owner"),
                transport: Some("connection"),
            },
            RecordingCaller {
                session: Some("named-on-owner-connection"),
                transport: Some("owner"),
            },
        ] {
            assert!(session
                .begin_private_turn("type_text", &serde_json::json!({}), 0, caller)
                .is_some());
        }
        assert_eq!(session.current_state().next_turn, 3);
        session.inner.lock().unwrap().owner = None;
        assert!(session
            .begin_private_turn(
                "type_text",
                &serde_json::json!({}),
                0,
                RecordingCaller::default()
            )
            .is_some());
    }

    // 【補足】ISO-8601 変換（うるう日やミリ秒を含む）と、action.json の timestamp が
    // 「session.json の開始時刻 + t_ms_from_session_start」と一致すること、停止時に
    // session.json を書き直しても開始時刻が変わらないことを検証する。
    #[test]
    fn recording_timestamps_use_iso8601_and_keep_the_start_baseline() {
        for (ms, expected) in [
            (0, "1970-01-01T00:00:00.000Z"),
            (951_782_400_123, "2000-02-29T00:00:00.123Z"),
            (1_767_225_600_999, "2026-01-01T00:00:00.999Z"),
        ] {
            assert_eq!(iso8601_utc_from_unix_ms(ms), expected);
        }
        let root = tempfile::tempdir().unwrap();
        let session = RecordingSession::new();
        session
            .start(root.path().to_str().unwrap(), false, None)
            .unwrap();
        let manifest = || -> Value {
            serde_json::from_slice(&std::fs::read(root.path().join("session.json")).unwrap())
                .unwrap()
        };
        let started = manifest()["started_at_monotonic_ms"].as_u64().unwrap();
        let pending = session
            .begin_private_turn(
                "type_text",
                &serde_json::json!({}),
                now_ms(),
                RecordingCaller::default(),
            )
            .unwrap();
        session.finish_turn(pending, "fixture");
        let action: Value = serde_json::from_slice(
            &std::fs::read(root.path().join("turn-00001/action.json")).unwrap(),
        )
        .unwrap();
        let finished = started + action["t_ms_from_session_start"].as_u64().unwrap();
        assert_eq!(action["timestamp"], iso8601_utc_from_unix_ms(finished));
        std::thread::sleep(std::time::Duration::from_millis(10));
        session.stop_owner(None).unwrap();
        assert_eq!(manifest()["started_at_monotonic_ms"], started);
    }

    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    // 【補足】停止時に必ず失敗する偽の動画バックエンド（テスト用のスタブ）。
    struct FailingVideo;

    impl VideoBackend for FailingVideo {
        fn stop(self: Box<Self>) -> anyhow::Result<VideoMetadata> {
            anyhow::bail!("recorder did not finalize")
        }
    }

    // 【補足】1 つのテストで 4 ターン分を検証する:
    //   turn-00001: 座標指定クリック。before.png は begin_turn 時点で書かれ、after.png は finish 後に書かれること、
    //               互換名（screenshot.png / app_state.json）が after と同内容であること、action_truth が保存されること。
    //   turn-00002: element_token だけのクリックでも要素中心（モックの bounds）から click_point と click.png が作られること。
    //   turn-00003: 古いスナップショットのトークン（stale）で対象解決前に拒否された場合、click_point も click.png も無いこと。
    //   turn-00004: 対象は解決できたが送信前に拒否された（Refused）場合、click_point は残すが click.png は作らないこと。
    // OS 依存のコールバックはすべて固定バイト列を返すモックに差し替えている。
    #[test]
    fn turn_capture_brackets_action_and_preserves_post_action_aliases() {
        static SCREENSHOTS: AtomicUsize = AtomicUsize::new(0);
        static STATES: AtomicUsize = AtomicUsize::new(0);
        set_screenshot_fn(|window_id, pid| {
            if (window_id, pid) == (Some(2), Some(1)) {
                let phase = SCREENSHOTS.fetch_add(1, Ordering::SeqCst);
                return Some(if phase == 0 {
                    b"before".to_vec()
                } else {
                    b"after".to_vec()
                });
            }
            // Other recording tests share this process-global hook and may run
            // concurrently. Give them stable bytes without advancing this
            // test's before/after phase counter.
            // 他の記録テストもプロセス全体でこのフックを共有し、
            // 同時に実行されることがある。それらには固定のバイト列を
            // 返し、このテストの操作前／後のカウンターは進めない。
            Some(b"after".to_vec())
        });
        set_ax_snapshot_fn(|_, _| {
            let phase = STATES.fetch_add(1, Ordering::SeqCst);
            Some(format!(r#"{{"phase":{phase}}}"#).into_bytes())
        });
        set_click_marker_fn(|_, _, _| Some(b"click".to_vec()));
        set_element_bounds_fn(|window_id, pid, element_index, _binding| {
            Some((window_id as f64 + element_index as f64, pid as f64))
        });

        let output_dir = std::env::temp_dir().join(format!(
            "cua-recording-turn-evidence-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let session = RecordingSession::new();
        {
            let mut inner = session.inner.lock().expect("recording lock");
            inner.enabled = true;
            inner.output_dir = Some(output_dir.clone());
            inner.session_start_ms = now_ms();
        }
        let pending = session
            .begin_turn(
                "click",
                &serde_json::json!({"pid": 1, "window_id": 2, "x": 3, "y": 4}),
                now_ms(),
                RecordingCaller::default(),
            )
            .expect("recording should reserve a turn");
        let turn = output_dir.join("turn-00001");
        assert_eq!(std::fs::read(turn.join("before.png")).unwrap(), b"before");
        assert!(!turn.join("after.png").exists());

        let action_record = crate::action_record::ActionExecutionRecord::builder(
            crate::action_record::ActionEffect::Unverifiable,
            crate::action_record::ActionTransport::MacosCgEventPid,
            crate::action_record::RequestedDelivery::Background,
        )
        .actual_delivery(crate::action_record::ActualDelivery::Background)
        .build()
        .expect("valid action record");
        session.finish_turn_with_action(pending, "clicked", Some(&action_record));
        assert_eq!(std::fs::read(turn.join("after.png")).unwrap(), b"after");
        assert_eq!(
            std::fs::read(turn.join("screenshot.png")).unwrap(),
            std::fs::read(turn.join("after.png")).unwrap()
        );
        assert_eq!(
            std::fs::read(turn.join("app_state.json")).unwrap(),
            std::fs::read(turn.join("after_state.json")).unwrap()
        );
        assert_eq!(std::fs::read(turn.join("click.png")).unwrap(), b"click");
        let action: Value = serde_json::from_slice(
            &std::fs::read(turn.join("action.json")).expect("read action truth"),
        )
        .expect("parse action truth");
        assert_eq!(action["action_truth"]["effect"], "unverifiable");
        assert_eq!(action["action_truth"]["route"], "synthetic_events");
        assert_eq!(action["action_truth"]["requested_delivery"], "background");

        let snapshot_id = crate::element_token::global().register_snapshot_payload(
            1,
            77,
            [0],
            std::sync::Arc::new(()),
        );
        let token = crate::element_token::token_for(snapshot_id, 0);
        let pending = session
            .begin_turn(
                "click",
                &serde_json::json!({"pid": 1, "element_token": token}),
                now_ms(),
                RecordingCaller::default(),
            )
            .expect("token-only click should reserve a targeted turn");
        session.finish_turn(pending, "token click");
        let token_turn = output_dir.join("turn-00002");
        let token_action: Value = serde_json::from_slice(
            &std::fs::read(token_turn.join("action.json")).expect("read token action"),
        )
        .expect("parse token action");
        assert_eq!(token_action["click_point"]["x"], 77.0);
        assert_eq!(token_action["click_point"]["y"], 1.0);
        assert!(token_turn.join("click.png").exists());

        let stale_snapshot = crate::element_token::global().register_snapshot(1, 88, 1);
        let stale_token = crate::element_token::token_for(stale_snapshot, 0);
        let _newer_snapshot = crate::element_token::global().register_snapshot(1, 88, 1);
        let pending = session
            .begin_turn(
                "click",
                &serde_json::json!({"pid": 1, "element_token": stale_token}),
                now_ms(),
                RecordingCaller::default(),
            )
            .expect("stale-token refusal should reserve an evidence turn");
        session.finish_turn_with_outcome(pending, "stale token", None, true);
        let refused_turn = output_dir.join("turn-00003");
        let refused_action: Value = serde_json::from_slice(
            &std::fs::read(refused_turn.join("action.json")).expect("read refused action"),
        )
        .expect("parse refused action");
        assert_eq!(refused_action["result_error"], true);
        assert!(refused_action.get("click_point").is_none());
        assert!(!refused_turn.join("click.png").exists());
        let refused_manifest: Value = serde_json::from_slice(
            &std::fs::read(refused_turn.join("evidence.json")).expect("read refused evidence"),
        )
        .expect("parse refused evidence");
        assert_eq!(refused_manifest["click"]["status"], "not_applicable");
        assert_eq!(
            refused_manifest["click"]["classification"],
            "action_refused_before_target_resolution"
        );

        let pending = session
            .begin_turn(
                "click",
                &serde_json::json!({"pid": 1, "window_id": 2, "x": 3, "y": 4}),
                now_ms(),
                RecordingCaller::default(),
            )
            .expect("resolved refusal should reserve an evidence turn");
        let refusal_record = crate::action_record::ActionExecutionRecord::builder(
            crate::action_record::ActionEffect::Refused,
            crate::action_record::ActionTransport::WindowsTargetedInjection,
            crate::action_record::RequestedDelivery::Background,
        )
        .build()
        .expect("valid refusal record");
        session.finish_turn_with_outcome(
            pending,
            "refused before dispatch",
            Some(&refusal_record),
            true,
        );
        let resolved_refusal_turn = output_dir.join("turn-00004");
        let resolved_refusal_action: Value = serde_json::from_slice(
            &std::fs::read(resolved_refusal_turn.join("action.json"))
                .expect("read resolved refusal action"),
        )
        .expect("parse resolved refusal action");
        assert_eq!(resolved_refusal_action["click_point"]["x"], 3.0);
        assert_eq!(resolved_refusal_action["action_truth"]["effect"], "refused");
        assert!(!resolved_refusal_turn.join("click.png").exists());
        let resolved_refusal_manifest: Value = serde_json::from_slice(
            &std::fs::read(resolved_refusal_turn.join("evidence.json"))
                .expect("read resolved refusal evidence"),
        )
        .expect("parse resolved refusal evidence");
        assert_eq!(
            resolved_refusal_manifest["click"]["status"],
            "not_applicable"
        );
        assert_eq!(
            resolved_refusal_manifest["click"]["classification"],
            "action_refused_before_dispatch"
        );

        let files = [
            "action.json",
            "app_state.json",
            "screenshot.png",
            "click.png",
            "before_state.json",
            "before.png",
            "after_state.json",
            "after.png",
            "evidence.json",
        ];
        for directory in [&turn, &token_turn] {
            for file in files {
                std::fs::remove_file(directory.join(file)).expect("remove turn fixture file");
            }
            std::fs::remove_dir(directory).expect("remove turn fixture directory");
        }
        for directory in [&refused_turn, &resolved_refusal_turn] {
            for file in files.iter().copied().filter(|file| *file != "click.png") {
                std::fs::remove_file(directory.join(file))
                    .expect("remove refused turn fixture file");
            }
            std::fs::remove_dir(directory).expect("remove refused turn fixture directory");
        }
        std::fs::remove_dir(&output_dir).expect("remove recording fixture directory");
    }

    // 【補足】ターン予約後に世代番号が変わった（＝録画が再開始された）場合、finish_turn が
    // action.json を書かずに破棄することを検証する。古い録画のターンが新しい録画に混ざるのを防ぐ。
    #[test]
    fn stale_recording_generation_cannot_finalize_a_reserved_turn() {
        let output_dir = std::env::temp_dir().join(format!(
            "cua-recording-generation-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let session = RecordingSession::new();
        {
            let mut inner = session.inner.lock().expect("recording lock");
            inner.enabled = true;
            inner.generation = 1;
            inner.output_dir = Some(output_dir.clone());
            inner.session_start_ms = now_ms();
        }
        let pending = session
            .begin_turn(
                "click",
                &serde_json::json!({"x": 1, "y": 2}),
                now_ms(),
                RecordingCaller::default(),
            )
            .expect("reserve first generation turn");
        session.inner.lock().unwrap().generation = 2;
        session.finish_turn(pending, "must be discarded");

        let turn = output_dir.join("turn-00001");
        assert!(!turn.join("action.json").exists());
        for entry in std::fs::read_dir(&turn).expect("read partial turn") {
            std::fs::remove_file(entry.expect("turn entry").path()).expect("remove partial file");
        }
        std::fs::remove_dir(&turn).expect("remove partial turn");
        std::fs::remove_dir(&output_dir).expect("remove recording directory");
    }

    // 【補足】begin_private_turn（同意を伴うブラウザー操作など）では action.json と evidence.json だけが残り、
    // 画像・AX 状態は一切保存されず、理由が "privacy_suppressed" と記録されることを検証する。
    #[test]
    fn private_turn_records_metadata_without_visual_or_ax_artifacts() {
        let output_dir = std::env::temp_dir().join(format!(
            "cua-recording-private-turn-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let session = RecordingSession::new();
        {
            let mut inner = session.inner.lock().expect("recording lock");
            inner.enabled = true;
            inner.output_dir = Some(output_dir.clone());
            inner.session_start_ms = now_ms();
        }
        let pending = session
            .begin_private_turn(
                "browser_prepare",
                &serde_json::json!({"pid": 1, "window_id": 2}),
                now_ms(),
                RecordingCaller::default(),
            )
            .expect("reserve private consent turn");
        session.finish_turn(pending, "attached");

        let turn = output_dir.join("turn-00001");
        assert!(turn.join("action.json").exists());
        assert!(turn.join("evidence.json").exists());
        for private_artifact in [
            "before.png",
            "after.png",
            "screenshot.png",
            "before_state.json",
            "after_state.json",
            "app_state.json",
        ] {
            assert!(!turn.join(private_artifact).exists(), "{private_artifact}");
        }
        let evidence: Value = serde_json::from_slice(
            &std::fs::read(turn.join("evidence.json")).expect("read private evidence"),
        )
        .expect("parse private evidence");
        assert_eq!(
            evidence["before"]["screenshot"]["classification"],
            "privacy_suppressed"
        );
        assert_eq!(
            evidence["after"]["screenshot"]["classification"],
            "privacy_suppressed"
        );

        for file in ["action.json", "evidence.json"] {
            std::fs::remove_file(turn.join(file)).expect("remove private turn artifact");
        }
        std::fs::remove_dir(&turn).expect("remove private turn directory");
        std::fs::remove_dir(&output_dir).expect("remove private recording directory");
    }

    // 【補足】動画の確定に失敗したとき、stop_owner がエラーを返しつつ録画自体は停止し、
    // last_error と session.json の video.error に理由が残ることを検証する。
    #[test]
    fn stop_owner_surfaces_video_finalization_failure() {
        let output_dir = std::env::temp_dir().join(format!(
            "cua-recording-stop-failure-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&output_dir).expect("create recording test directory");
        let session = RecordingSession::new();
        {
            let mut inner = session.inner.lock().expect("recording lock");
            inner.enabled = true;
            inner.output_dir = Some(output_dir.clone());
            inner.video = Some(Box::new(FailingVideo));
        }

        let error = session
            .stop_owner(None)
            .expect_err("video finalization failure must reach the caller");
        assert!(error.to_string().contains("recorder did not finalize"));
        let state = session.current_state();
        assert!(!state.enabled);
        assert!(state.last_video_path.is_none());
        assert_eq!(
            state.last_error.as_deref(),
            Some("recorder did not finalize")
        );

        let manifest: Value = serde_json::from_slice(
            &std::fs::read(output_dir.join("session.json")).expect("read session manifest"),
        )
        .expect("parse session manifest");
        assert_eq!(manifest["video"]["present"], false);
        assert_eq!(manifest["video"]["error"], "recorder did not finalize");
        let _ = std::fs::remove_dir_all(output_dir);
    }

    // 【補足】validate_video_metadata が「未確定」「空ファイル」を拒否し、確定済みかつ非空のみ通すことを検証する。
    #[test]
    fn video_metadata_requires_finalized_nonempty_output() {
        let output_dir = std::env::temp_dir().join(format!(
            "cua-recording-metadata-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&output_dir).expect("create video metadata test directory");
        let path = output_dir.join("recording.mp4");
        std::fs::write(&path, b"video").expect("write video fixture");

        let error = validate_video_metadata(VideoMetadata {
            path: path.clone(),
            duration_ms: 1,
            finalized: false,
        })
        .expect_err("unfinalized output must fail");
        assert!(error.to_string().contains("did not finalize"));

        std::fs::write(&path, []).expect("empty video fixture");
        let error = validate_video_metadata(VideoMetadata {
            path: path.clone(),
            duration_ms: 1,
            finalized: true,
        })
        .expect_err("empty finalized output must fail");
        assert!(error.to_string().contains("is empty"));

        std::fs::write(&path, b"video").expect("restore video fixture");
        validate_video_metadata(VideoMetadata {
            path,
            duration_ms: 1,
            finalized: true,
        })
        .expect("finalized nonempty output must pass");
        let _ = std::fs::remove_dir_all(output_dir);
    }
}
