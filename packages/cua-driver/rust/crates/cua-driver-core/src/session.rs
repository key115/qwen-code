//! Session lifecycle hooks.
//!
//! The public SDK runtime owns one shared platform registry; the cua-driver
//! daemon and every `cua-driver mcp` proxy consume that runtime downstream. A
//! proxy-minted `session_id` (carried in the daemon request envelope) lets the
//! daemon OWN and CLEAN UP per-session state.
//!
//! Recording ownership lives on the core `RecordingSession` directly. But some
//! session-scoped state is platform-specific (e.g. macOS per-session config
//! overrides in `platform-macos::tools::SessionConfigRegistry`) and the daemon
//! cannot reach into a platform crate's private `ToolState`. This module
//! bridges that gap with a small process-global list
//! of cleanup callbacks: each platform registers a `Fn(&str)` once at startup,
//! and the daemon's `session_end` arm fans the disconnecting `session_id` out
//! to all of them.
//!
//! This mirrors the existing screenshot/AX-snapshot callback pattern in
//! `recording.rs` — a registry-free, platform-pluggable hook set with no
//! reverse coupling from core into the platform crates.
//!
//! セッションのライフサイクルに合わせて呼ぶフック。
//!
//! 公開 SDK ランタイムがプラットフォームのレジストリを一つ所有し、
//! cua-driver デーモンと各 `cua-driver mcp` プロキシはそのランタイムを
//! 利用する。プロキシが発行する `session_id` をデーモンへの要求エンベロープに
//! 含めることで、デーモンがセッション別の状態を所有し、終了時に解放できる。
//!
//! 記録の所有権はコアの `RecordingSession` が直接管理する。一方、
//! macOS の `platform-macos::tools::SessionConfigRegistry` に
//! あるセッション別設定などはプラットフォーム固有で、
//! デーモンから各プラットフォームクレートの非公開 `ToolState` は
//! 参照できない。そこで、このモジュールが終了処理のコールバックを
//! プロセス共通の小さなリストにまとめる。各プラットフォームは
//! 起動時に `Fn(&str)` を一度登録し、デーモンは `session_end` の
//! 処理で切断する `session_id` をすべてに通知する。
//!
//! `recording.rs` のスクリーンショット／AX スナップショット用コールバックと
//! 同じ構成。専用のレジストリを設けず、プラットフォームからフックを差し
//! 込める。コアからプラットフォームのクレートへの逆向きの依存を作らない。

// 【補足】このファイルの役割: cua-driver（デスクトップ操作エージェント用ドライバー）における
// 「セッション」のライフサイクル（開始・実行中・アイドル・終了・復活）をプロセス全体で一元管理する。
// - 生存中のセッション: LIFECYCLE_RECORDS（所有者・TTL・実行中の呼び出し数）と SESSION_ACTIVITY（最終操作時刻）
// - 終了済みセッション: ENDED_SESSIONS（「墓標（tombstone）」。同じ ID の再利用や復活の可否を判断する）
// - 終了時の後始末: SESSION_END_HOOKS（プラットフォームが登録するクリーンアップ関数）と
//   SESSION_CLEANUP_PROGRESS（どのフックが成功／失敗したかの進捗。失敗分だけ再試行できる）
// - テレメトリ: SessionObserver（cua-driver/src/telemetry.rs が登録）へ件数・区分だけを通知する
// 主な呼び出し元: cua-driver-core/src/tool.rs（ツール呼び出しのディスパッチ）、session_tools.rs
// （start_session / end_session ツール）、cua-driver/src/sdk_adapter.rs、cua-driver-sdk/src/runtime.rs。
// 【補足】Rust の `static X: OnceLock<Mutex<HashMap<..>>>` は Java の
// 「遅延初期化される static final な ConcurrentHashMap」に近い。Mutex は lock() でガードを得て、
// ガードがスコープを抜けると自動でロック解放される（try-with-resources 相当）。

use std::collections::{HashMap, HashSet};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex, OnceLock,
};
use std::time::{Duration, Instant};

use cua_driver_contract::{CaptureScope, EscalationReason};

// 【補足】無操作のセッションをアイドル回収（evict_idle）で終了させるまでの既定時間（5 分）。
// セッションごとに idle_ttl が指定されていればそちらが優先される。
pub const DEFAULT_SESSION_IDLE_TTL: Duration = Duration::from_secs(5 * 60);

// 【補足】終了フック／復活フックの関数型。`Arc<dyn Fn ... + Send + Sync>` は
// 「スレッド間で共有できる関数オブジェクトへの参照カウント付きポインタ」で、
// Java の `Function<String, ...>` をスレッド安全に共有するイメージ。
// 終了フックは Result を返し、失敗するとそのフックだけ後で再試行される（retry_session_cleanup）。
type SessionEndHook = Arc<dyn Fn(&str) -> Result<(), String> + Send + Sync>;
type SessionReviveHook = Arc<dyn Fn(&str) + Send + Sync>;

// 【補足】後始末に失敗したフックの名前とエラー内容。SessionCleanupReport の一部として
// end_session ツールなどの呼び出し元へ返され、利用者に再試行を促すのに使われる。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionCleanupFailure {
    pub hook: String,
    pub error: String,
}

// 【補足】後始末の結果。complete=全フック成功済み、in_progress=別スレッドが実行中、
// failures=直近の実行で失敗したフック一覧。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionCleanupReport {
    pub complete: bool,
    pub in_progress: bool,
    pub failures: Vec<SessionCleanupFailure>,
}

#[derive(Clone)]
struct RegisteredSessionEndHook {
    name: String,
    callback: SessionEndHook,
}

// 【補足】1 セッション分の後始末の進捗。終了時点で登録されていたフックを hooks にスナップショット
// しておき、成功したフック ID を completed に貯める。running は同時に 2 スレッドが同じ後始末を
// 実行しないためのフラグ（二重実行防止）。全フックが completed になったらエントリごと削除される。
struct SessionCleanupProgress {
    hooks: Vec<(u64, RegisteredSessionEndHook)>,
    completed: HashSet<u64>,
    failures: Vec<SessionCleanupFailure>,
    running: bool,
}

// 【補足】以下の enum 群はテレメトリ用の「固定の区分」。自由文字列ではなく列挙値に限定することで、
// 個人情報や生の値が外部へ漏れないようにしている。
// SessionDeclaration: start_session で明示的に開始したか、最初の操作で暗黙に開始したか。
// SessionEndReason: 明示終了／アイドルタイムアウト／プロセス終了／不明。
// CaptureModality: 画面取得がウィンドウ単位かデスクトップ全体か。
// SessionTransport: CLI／デーモン直結／MCP(stdio)／MCP(HTTP) のどの通信経路か。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionDeclaration {
    StartSession,
    ImplicitFirstAction,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionEndReason {
    Explicit,
    IdleTimeout,
    ProcessExit,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureModality {
    Window,
    Desktop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionTransport {
    Cli,
    Daemon,
    McpStdio,
    McpHttp,
}

/// Closed entry-surface category for one explicit session episode. This is
/// deliberately independent from transport: Python and TypeScript SDKs both
/// use the direct daemon transport, while MCP can use stdio or HTTP.
///
/// 明示的なセッションの一回の開始から終了までについて、どの入口から開始したかを
/// 表す固定の区分。通信方式とは意図的に区別する。Python と TypeScript の SDK は
/// どちらもデーモンへの直接通信を使うが、MCP は標準入出力でも HTTP でも動作する。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionClientKind {
    Cli,
    Direct,
    Mcp,
    PythonSdk,
    TypescriptSdk,
}

// 【補足】所有者文字列（owner_transport。接続ごとに発行される ID）に含まれる目印
// （":http-" / ":mcp-" / ":cli-"）から通信経路と入口の区分を推定する。どれにも当たらなければ
// デーモン直結（SDK など）とみなす。session_tools.rs や tool.rs から呼ばれる。
pub fn infer_transport_metadata(owner: &str) -> (SessionTransport, SessionClientKind) {
    if owner.contains(":http-") {
        (SessionTransport::McpHttp, SessionClientKind::Mcp)
    } else if owner.contains(":mcp-") {
        (SessionTransport::McpStdio, SessionClientKind::Mcp)
    } else if owner.contains(":cli-") {
        (SessionTransport::Cli, SessionClientKind::Cli)
    } else {
        (SessionTransport::Daemon, SessionClientKind::Direct)
    }
}

// 【補足】セッション開始時に SessionObserver::on_session_started へ渡す観測値。revived は
// 終了済み（墓標あり）の ID を start_session で再開したかどうか。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionStartObservation {
    pub declaration: SessionDeclaration,
    pub revived: bool,
    pub transport: SessionTransport,
    pub client_kind: SessionClientKind,
    pub capture_scope: CaptureScope,
}

// 【補足】呼び出し元（sdk_adapter.rs など）が既に把握しているセッション状態を
// begin_tool_call_with_state に渡すための値。渡されなければこのモジュールのグローバル状態を参照する。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionObservationState {
    pub ended: bool,
    pub capture_scope: CaptureScope,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CursorThemeCategory {
    Default,
    Custom,
    Unknown,
}

/// Platform-neutral, content-free cursor state captured immediately before a
/// session's platform cleanup hooks remove the underlying cursor entry.
///
/// プラットフォームの終了フックがセッションのカーソル項目を取り除く直前に
/// 取得する、OS に依存せずコンテンツも含まないカーソルの状態。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CursorOutcomeObservation {
    pub observed: bool,
    pub enabled: bool,
    /// True only when the platform render state currently reports visible
    /// pixels for this exact session cursor.
    ///
    /// このセッションのカーソルに対応する可視ピクセルがあると、
    /// その時点のプラットフォームの描画状態で確認できる場合だけ true。
    pub visible: bool,
    pub theme: CursorThemeCategory,
    pub motion_customized: bool,
    pub active_cursor_count: usize,
}

/// Convert platform cursor fields to fixed categories without retaining any
/// raw theme identifier or motion value.
///
/// プラットフォームのカーソルの各値を固定の区分へ変換する。
/// テーマの生の識別子や動きの設定値は保持しない。
pub fn bounded_cursor_outcome(
    observed: bool,
    enabled: bool,
    visible: bool,
    theme_id: Option<&str>,
    motion_customized: bool,
    active_cursor_count: usize,
) -> CursorOutcomeObservation {
    // 【補足】例: theme_id が None / 空白 / "cua.default" → Default、それ以外の任意文字列 → Custom。
    // observed=false（カーソル項目が見つからない）の場合は他のフラグもすべて false に倒す。
    let theme = if !observed {
        CursorThemeCategory::Unknown
    } else {
        match theme_id.map(str::trim).filter(|value| !value.is_empty()) {
            None | Some("cua.default") => CursorThemeCategory::Default,
            Some(_) => CursorThemeCategory::Custom,
        }
    };
    CursorOutcomeObservation {
        observed,
        enabled: observed && enabled,
        visible: observed && enabled && visible,
        theme,
        motion_customized: observed && motion_customized,
        active_cursor_count,
    }
}

/// Process-local sink for bounded session telemetry.
///
/// `session_id` is supplied only so an observer can update private in-memory
/// state. Implementations must never serialize, hash, log, or otherwise export
/// it. The observation structs and completion outcome contain the complete
/// allowlisted telemetry boundary.
///
/// 収集項目を制限したセッションテレメトリを受け取る、プロセス内の通知先。
///
/// `session_id` を渡すのは、観測側がプロセス内の非公開状態を
/// 更新するためだけである。実装はこの値をシリアライズ、ハッシュ化、
/// ログ記録するなどして外部に出してはならない。テレメトリで許可される
/// 情報は観測用構造体と完了結果に含まれるものですべてである。
pub trait SessionObserver: Send + Sync + 'static {
    fn on_session_started(&self, session_id: &str, observation: SessionStartObservation);
    fn on_tool_completed(
        &self,
        session_id: &str,
        transport: SessionTransport,
        computer_action: bool,
        capture_modality: Option<CaptureModality>,
        escalation_reason: Option<EscalationReason>,
        outcome: &crate::server::ToolCompletionObservation,
    );
    fn on_session_ended(
        &self,
        session_id: &str,
        reason: SessionEndReason,
        cursor: Option<CursorOutcomeObservation>,
    );
}

// 【補足】プロセス全体のグローバル登録先。
// - SESSION_OBSERVER: テレメトリ通知先。OnceLock なので一度しか設定できない（2 回目は失敗）。
// - CURSOR_OUTCOME_READERS / RECORDING_STATE_READERS: プラットフォーム側が登録する「状態の読み取り関数」。
//   キーは登録 ID（u64）で、NEXT_*_ID の AtomicU64 で採番する（Java の AtomicLong.getAndIncrement 相当）。
static SESSION_OBSERVER: OnceLock<Arc<dyn SessionObserver>> = OnceLock::new();
type CursorOutcomeReader = Arc<dyn Fn(&str) -> CursorOutcomeObservation + Send + Sync>;
static CURSOR_OUTCOME_READERS: OnceLock<Mutex<HashMap<u64, CursorOutcomeReader>>> = OnceLock::new();
static NEXT_CURSOR_OUTCOME_READER_ID: AtomicU64 = AtomicU64::new(1);
type RecordingStateReader = Arc<dyn Fn(&str) -> bool + Send + Sync>;
static RECORDING_STATE_READERS: OnceLock<Mutex<HashMap<u64, RecordingStateReader>>> =
    OnceLock::new();
static NEXT_RECORDING_STATE_READER_ID: AtomicU64 = AtomicU64::new(1);

// 【補足】テレメトリの通知先を登録する（cua-driver/src/telemetry.rs から呼ばれる）。
// 既に登録済みなら false を返し、上書きはしない。
pub fn set_session_observer(observer: Arc<dyn SessionObserver>) -> bool {
    SESSION_OBSERVER.set(observer).is_ok()
}

/// Register the platform's bounded cursor-state reader. The raw session key is
/// used only for the synchronous process-local lookup; the callback returns a
/// struct that cannot contain raw cursor values.
///
/// プラットフォームから許可された範囲のカーソル状態を読む処理を
/// 登録する。生のセッションキーはプロセス内の同期検索にだけ使い、
/// コールバックは生のカーソル値を格納できない構造体を返す。
pub fn set_cursor_outcome_reader(reader: CursorOutcomeReader) -> bool {
    CURSOR_OUTCOME_READERS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap()
        .insert(0, reader);
    true
}

// 【補足】set_cursor_outcome_reader は固定キー 0 に登録（プロセス終了まで残る）するのに対し、
// こちらは新しい ID で登録し、戻り値の Registration が破棄（drop）されると自動で登録解除される。
// Rust の Drop は Java の AutoCloseable#close がスコープ終了時に必ず呼ばれるイメージ（RAII）。
// SDK ランタイムのように生成・破棄を繰り返す利用者が、古い読み取り関数を残さないために使う。
pub fn register_scoped_cursor_outcome_reader(
    reader: CursorOutcomeReader,
) -> CursorOutcomeReaderRegistration {
    let id = NEXT_CURSOR_OUTCOME_READER_ID.fetch_add(1, Ordering::Relaxed);
    CURSOR_OUTCOME_READERS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap()
        .insert(id, reader);
    CursorOutcomeReaderRegistration { id }
}

pub struct CursorOutcomeReaderRegistration {
    id: u64,
}

impl Drop for CursorOutcomeReaderRegistration {
    fn drop(&mut self) {
        if let Some(readers) = CURSOR_OUTCOME_READERS.get() {
            readers.lock().unwrap().remove(&self.id);
        }
    }
}

// 【補足】録画中かどうかを返す読み取り関数を登録する。仕組みは上のカーソル用と同じ（drop で解除）。
pub fn register_scoped_recording_state_reader(
    reader: RecordingStateReader,
) -> RecordingStateReaderRegistration {
    let id = NEXT_RECORDING_STATE_READER_ID.fetch_add(1, Ordering::Relaxed);
    RECORDING_STATE_READERS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap()
        .insert(id, reader);
    RecordingStateReaderRegistration { id }
}

pub struct RecordingStateReaderRegistration {
    id: u64,
}

impl Drop for RecordingStateReaderRegistration {
    fn drop(&mut self) {
        if let Some(readers) = RECORDING_STATE_READERS.get() {
            readers.lock().unwrap().remove(&self.id);
        }
    }
}

// 【補足】登録済みの読み取り関数のどれか 1 つでも「このセッションのカーソルが見えている」と
// 答えれば true。何も登録されていなければ false。recording_active も同じ考え方で録画状態を返す。
pub fn cursor_visible(session_id: &str) -> bool {
    CURSOR_OUTCOME_READERS
        .get()
        .map(|readers| {
            readers.lock().unwrap().values().any(|reader| {
                let outcome = reader(session_id);
                outcome.visible
            })
        })
        .unwrap_or(false)
}

pub fn recording_active(session_id: &str) -> bool {
    RECORDING_STATE_READERS
        .get()
        .map(|readers| {
            readers
                .lock()
                .unwrap()
                .values()
                .any(|reader| reader(session_id))
        })
        .unwrap_or(false)
}

/// Private per-call context. The raw caller session id never crosses into a
/// serialized observation; it is retained only until the bounded completion
/// callback updates the process-local aggregate.
///
/// 呼び出しごとの非公開コンテキスト。呼び出し元の生の
/// セッション ID をシリアライズする観測情報に含めない。完了時の
/// コールバックがプロセス内の集計を更新するまでだけ保持する。
pub struct SessionToolContext {
    session_id: String,
    transport: SessionTransport,
    computer_action: bool,
    capture_modality: Option<CaptureModality>,
    escalation_reason: Option<EscalationReason>,
}

impl SessionToolContext {
    // 【補足】ツール呼び出しの完了時に呼ぶ。`self`（所有権ごと）を受け取るので 1 回しか呼べず、
    // 呼んだ後はコンテキストが消費される（生のセッション ID もここで破棄される）。
    pub fn complete(self, outcome: &crate::server::ToolCompletionObservation) {
        if let Some(observer) = SESSION_OBSERVER.get() {
            observer.on_tool_completed(
                &self.session_id,
                self.transport,
                self.computer_action,
                self.capture_modality,
                self.escalation_reason,
                outcome,
            );
        }
    }
}

// 【補足】終了フック・後始末の進捗・復活フックのグローバル登録表。
// アクセスは下の hooks() / cleanup_progress() / revive_hooks() 経由で行う。
static SESSION_END_HOOKS: OnceLock<Mutex<HashMap<u64, RegisteredSessionEndHook>>> = OnceLock::new();
static NEXT_SESSION_END_HOOK_ID: AtomicU64 = AtomicU64::new(1);
static SESSION_CLEANUP_PROGRESS: OnceLock<Mutex<HashMap<String, SessionCleanupProgress>>> =
    OnceLock::new();
static SESSION_REVIVE_HOOKS: OnceLock<Mutex<HashMap<u64, SessionReviveHook>>> = OnceLock::new();
static NEXT_SESSION_REVIVE_HOOK_ID: AtomicU64 = AtomicU64::new(1);

/// Last-activity timestamp per live lifecycle session. Only an admitted,
/// session-requiring call that reaches dispatch refreshes this timestamp.
/// Transport close remains an immediate cleanup path; idle eviction is the
/// crash and inactivity fallback. `"default"` and empty ids are never tracked.
///
/// 実行中のライフサイクルセッションごとの最終操作時刻。セッションを
/// 必要とし、受け付けた後ディスパッチまで到達した呼び出しだけ
/// が更新する。通信終了時は即座に後始末し、異常終了や無操作の
/// 際はアイドル回収を使う。`"default"` や空の ID は追跡しない。
static SESSION_ACTIVITY: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();

// 【補足】生存中セッション 1 件分の管理情報（キーは内部のランタイム ID）。
// - public_label: 利用者が start_session で付けた公開名（暗黙セッションなら None）
// - implicit: 明示的な start_session なしに最初の操作で自動作成されたか
// - owner_transport: このセッションを所有する接続の ID。別接続からの操作は拒否される
// - in_flight: 実行中のディスパッチ数。0 でない間はアイドル回収・終了処理を保留する
// - pending_end: 実行中に終了要求が来た場合の保留理由。最後のディスパッチ完了時に終了を完了させる
#[derive(Debug, Clone)]
struct LifecycleRecord {
    public_label: Option<String>,
    implicit: bool,
    owner_transport: String,
    transport: SessionTransport,
    client_kind: SessionClientKind,
    started_at: Instant,
    /// Trusted host override. Ordinary sessions use the runtime sweep's
    /// default TTL so tests and process-level configuration can still supply
    /// that fallback.
    ///
    /// 信頼済みホストによる上書き。通常のセッションは
    /// ランタイムの定期回収で用いる既定 TTL を使うため、
    /// テストやプロセス単位の設定で代替値を指定できる。
    idle_ttl: Option<Duration>,
    in_flight: usize,
    pending_end: Option<SessionEndReason>,
}

static LIFECYCLE_RECORDS: OnceLock<Mutex<HashMap<String, LifecycleRecord>>> = OnceLock::new();

fn lifecycle_records() -> &'static Mutex<HashMap<String, LifecycleRecord>> {
    LIFECYCLE_RECORDS.get_or_init(|| Mutex::new(HashMap::new()))
}

// 【補足】セッション一覧表示（list_sessions 系のツール）向けの読み取り専用スナップショット。
// started_for=開始からの経過時間、idle=最終操作からの経過時間、expires_in=アイドル回収までの残り時間。
#[derive(Debug, Clone)]
pub struct LifecycleSessionSnapshot {
    pub runtime_id: String,
    pub public_label: Option<String>,
    pub implicit: bool,
    pub transport: SessionTransport,
    pub client_kind: SessionClientKind,
    pub owner_transport: String,
    pub ending: bool,
    pub started_for: Duration,
    pub idle: Duration,
    pub expires_in: Duration,
}

/// RAII protection for one admitted session-requiring dispatch. Idle eviction
/// cannot end the session while this guard is alive. Dropping it refreshes the
/// idle clock at platform-dispatch completion and completes any end that raced
/// the call.
///
/// セッションを必要とする受付済みディスパッチを RAII で保護する。
/// このガードが存続する間は、アイドル回収でセッションを終了できない。
/// 破棄時にプラットフォーム側のディスパッチ完了時刻でアイドル時計を
/// 更新し、呼び出しと競合した終了要求があれば完了させる。
pub struct SessionDispatchGuard {
    session_id: String,
}

impl Drop for SessionDispatchGuard {
    fn drop(&mut self) {
        // 【補足】処理の流れ:
        // 1. in_flight を 1 減らし、最終操作時刻を「今」に更新する（長い操作直後に即回収されないように）。
        // 2. 実行中の呼び出しが 0 になり、かつ保留中の終了要求があれば取り出す。
        // 3. ロックを外してから finish_session_end を呼ぶ（フック内で再ロックしてもデッドロックしないため）。
        let pending = {
            let mut records = lifecycle_records().lock().unwrap();
            let Some(record) = records.get_mut(&self.session_id) else {
                return;
            };
            record.in_flight = record.in_flight.saturating_sub(1);
            activity()
                .lock()
                .unwrap()
                .insert(self.session_id.clone(), Instant::now());
            (record.in_flight == 0)
                .then(|| record.pending_end.take())
                .flatten()
        };
        if let Some(reason) = pending {
            finish_session_end(&self.session_id, reason);
        }
    }
}

// 【補足】セッションを必要とするツール呼び出しを実行する直前に呼ぶ入口
// （cua-driver-core/src/tool.rs から呼ばれる）。成功すると SessionDispatchGuard を返し、
// ガードが生きている間はそのセッションがアイドル回収されない。
// _with_ttl 版は信頼済みホストがアイドル TTL を上書きする場合に使う。
// エラー時は利用者向けの固定メッセージ（&'static str）を返す。
#[allow(clippy::too_many_arguments)]
pub fn begin_session_dispatch(
    session_id: &str,
    public_label: Option<&str>,
    owner_transport: &str,
    implicit: bool,
    transport: SessionTransport,
    client_kind: SessionClientKind,
) -> Result<SessionDispatchGuard, &'static str> {
    begin_session_dispatch_inner(
        session_id,
        public_label,
        owner_transport,
        implicit,
        transport,
        client_kind,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn begin_session_dispatch_with_ttl(
    session_id: &str,
    public_label: Option<&str>,
    owner_transport: &str,
    implicit: bool,
    transport: SessionTransport,
    client_kind: SessionClientKind,
    idle_ttl: Duration,
) -> Result<SessionDispatchGuard, &'static str> {
    begin_session_dispatch_inner(
        session_id,
        public_label,
        owner_transport,
        implicit,
        transport,
        client_kind,
        Some(idle_ttl),
    )
}

#[allow(clippy::too_many_arguments)]
fn begin_session_dispatch_inner(
    session_id: &str,
    public_label: Option<&str>,
    owner_transport: &str,
    implicit: bool,
    transport: SessionTransport,
    client_kind: SessionClientKind,
    idle_ttl: Option<Duration>,
) -> Result<SessionDispatchGuard, &'static str> {
    if !is_trackable(session_id) {
        return Err("session has ended");
    }
    let now = Instant::now();
    // 【補足】処理の流れ:
    // 1. ID が終了済み（墓標あり）なら、「暗黙セッション・公開名なし・同じ所有者・アイドル終了」の
    //    場合に限って再作成（recreated）を許す。それ以外は "session has ended" で拒否。
    // 2. 前回の後始末が未完了なら、ロックを外して retry_session_cleanup を試し、成功したらループし直す
    //    （失敗なら利用者に再試行を求める）。ロックを持ったままフックを呼ぶとデッドロックし得るため。
    // 3. LifecycleRecord を取得または作成し、所有者違い・終了処理中なら拒否する。
    // 4. in_flight を増やし、墓標を消す。ロック順序は ended_sessions → lifecycle_records で統一している。
    // 5. 最終操作時刻を更新し、再作成ならプラットフォームの復活フックを呼ぶ。
    let recreated = loop {
        // Match termination's lock order and recheck after cleanup: a transport
        // close or explicit end racing that work must stay terminal.
        // 終了処理と同じ順序でロックを取り、後始末後に再確認する。並行して通信が
        // 閉じるか明示的な終了が起きた場合、その終了状態を維持する必要がある。
        let mut ended = ended_sessions().lock().unwrap();
        let recreated = if let Some(episode) = ended.get(session_id) {
            if !implicit
                || public_label.is_some()
                || !episode.recreates_for(session_id, owner_transport)
            {
                return Err("session has ended");
            }
            if cleanup_progress().lock().unwrap().contains_key(session_id) {
                drop(ended);
                if !retry_session_cleanup(session_id).complete {
                    return Err("session cleanup is incomplete; retry the call");
                }
                continue;
            }
            true
        } else {
            false
        };
        let mut records = lifecycle_records().lock().unwrap();
        let record = records
            .entry(session_id.to_owned())
            .or_insert_with(|| LifecycleRecord {
                public_label: public_label.map(str::to_owned),
                implicit,
                owner_transport: owner_transport.to_owned(),
                transport,
                client_kind,
                started_at: now,
                idle_ttl,
                in_flight: 0,
                pending_end: None,
            });
        if record.owner_transport != owner_transport {
            return Err("session is not available to this transport");
        }
        if record.pending_end.is_some() {
            return Err("session is ending");
        }
        if idle_ttl.is_some() {
            record.idle_ttl = idle_ttl;
        }
        record.in_flight += 1;
        if recreated {
            ended.remove(session_id);
        }
        break recreated;
    };
    activity()
        .lock()
        .unwrap()
        .insert(session_id.to_owned(), now);
    if recreated {
        fire_session_revive_for_owner(session_id, owner_transport);
    }
    Ok(SessionDispatchGuard {
        session_id: session_id.to_owned(),
    })
}

// 【補足】ディスパッチのガードを取らずに、セッションを「生存中」として登録・更新する。
// begin_session_dispatch と違い、墓標（終了済み）のチェックや in_flight の加算は行わない。
// 既に別の所有者のレコードがあれば拒否する。
#[allow(clippy::too_many_arguments)]
pub fn activate_session(
    session_id: &str,
    public_label: Option<&str>,
    owner_transport: &str,
    implicit: bool,
    transport: SessionTransport,
    client_kind: SessionClientKind,
) -> Result<(), &'static str> {
    activate_session_inner(
        session_id,
        public_label,
        owner_transport,
        implicit,
        transport,
        client_kind,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn activate_session_with_ttl(
    session_id: &str,
    public_label: Option<&str>,
    owner_transport: &str,
    implicit: bool,
    transport: SessionTransport,
    client_kind: SessionClientKind,
    idle_ttl: Duration,
) -> Result<(), &'static str> {
    activate_session_inner(
        session_id,
        public_label,
        owner_transport,
        implicit,
        transport,
        client_kind,
        Some(idle_ttl),
    )
}

#[allow(clippy::too_many_arguments)]
fn activate_session_inner(
    session_id: &str,
    public_label: Option<&str>,
    owner_transport: &str,
    implicit: bool,
    transport: SessionTransport,
    client_kind: SessionClientKind,
    idle_ttl: Option<Duration>,
) -> Result<(), &'static str> {
    let now = Instant::now();
    {
        let mut records = lifecycle_records().lock().unwrap();
        if let Some(record) = records.get_mut(session_id) {
            if record.owner_transport != owner_transport {
                return Err("session is not available to this transport");
            }
            if record.pending_end.is_some() {
                return Err("session is ending");
            }
            if idle_ttl.is_some() {
                record.idle_ttl = idle_ttl;
            }
        } else {
            records.insert(
                session_id.to_owned(),
                LifecycleRecord {
                    public_label: public_label.map(str::to_owned),
                    implicit,
                    owner_transport: owner_transport.to_owned(),
                    transport,
                    client_kind,
                    started_at: now,
                    idle_ttl,
                    in_flight: 0,
                    pending_end: None,
                },
            );
        }
    }
    activity()
        .lock()
        .unwrap()
        .insert(session_id.to_owned(), now);
    Ok(())
}

/// Atomically declare a lifecycle episode for one authenticated transport.
///
/// Unlike calling `revive_session_for_owner` and `activate_session` in two
/// steps, this does not leave a gap where another transport can claim a
/// recycled public label after its tombstone is cleared. Cleanup is completed
/// before the transition, then the tombstone removal and live owner binding
/// happen under one lock order.
///
/// 認証済みの通信接続に属するセッションの一回のライフサイクルを、不可分な操作として宣言する。
///
/// `revive_session_for_owner` と `activate_session` を
/// 別々に呼ぶときと異なり、削除印を消した直後に別接続が
/// 再利用した公開ラベルを取得できる隙間を作らない。
/// 遷移前に後始末を完了し、一貫したロック順序のも
/// とで削除印の解除と有効な所有者への紐付けを行う。
// 【補足】start_session ツール（session_tools.rs）から呼ばれる。セッションを有効化し、
// 終了済みの ID であれば同じ所有者に限り復活させる。戻り値の bool は「復活したか」。
// 墓標の owner が None（所有者不明）の場合は、所有者 ID とセッション ID が一致するときだけ許可する。
// 前回の後始末が残っていれば先に再試行し、完了しない限り復活させない
// （古い状態が残ったまま同じ ID を再利用するのを防ぐ）。
#[allow(clippy::too_many_arguments)]
pub fn activate_or_revive_session_for_owner(
    session_id: &str,
    public_label: Option<&str>,
    owner_transport: &str,
    implicit: bool,
    transport: SessionTransport,
    client_kind: SessionClientKind,
    idle_ttl: Option<Duration>,
) -> Result<bool, &'static str> {
    if !is_trackable(session_id) {
        return Err("session is not available to this transport");
    }

    let now = Instant::now();
    loop {
        let mut ended = ended_sessions().lock().unwrap();
        let revived = match ended.get(session_id).map(|ended| ended.owner.as_deref()) {
            Some(Some(owner)) if owner != owner_transport => {
                return Err("session is not available to this transport");
            }
            Some(None) if owner_transport != session_id => {
                return Err("session is not available to this transport");
            }
            Some(_) => true,
            None => false,
        };
        let cleanup_pending =
            revived && cleanup_progress().lock().unwrap().contains_key(session_id);
        if cleanup_pending {
            drop(ended);
            if !retry_session_cleanup(session_id).complete {
                return Err("session cleanup is incomplete; retry end_session before revival");
            }
            continue;
        }

        let mut records = lifecycle_records().lock().unwrap();
        if let Some(record) = records.get_mut(session_id) {
            if record.owner_transport != owner_transport || record.pending_end.is_some() {
                return Err("session is not available to this transport");
            }
            if idle_ttl.is_some() {
                record.idle_ttl = idle_ttl;
            }
        } else {
            records.insert(
                session_id.to_owned(),
                LifecycleRecord {
                    public_label: public_label.map(str::to_owned),
                    implicit,
                    owner_transport: owner_transport.to_owned(),
                    transport,
                    client_kind,
                    started_at: now,
                    idle_ttl,
                    in_flight: 0,
                    pending_end: None,
                },
            );
        }
        if revived {
            ended.remove(session_id);
        }
        drop(records);
        drop(ended);
        activity()
            .lock()
            .unwrap()
            .insert(session_id.to_owned(), now);
        return Ok(revived);
    }
}

// 【補足】所有者が一致する生存中セッションのスナップショットを返す。所有者違いは None
// （他の接続のセッションの存在を明かさない）。ttl はセッション固有 TTL が無いときの既定値。
pub fn session_snapshot(
    session_id: &str,
    owner_transport: &str,
    ttl: Duration,
) -> Option<LifecycleSessionSnapshot> {
    let record = lifecycle_records().lock().unwrap().get(session_id)?.clone();
    if record.owner_transport != owner_transport {
        return None;
    }
    let idle = session_idle_duration(session_id).unwrap_or_default();
    let ttl = record.idle_ttl.unwrap_or(ttl);
    Some(LifecycleSessionSnapshot {
        runtime_id: session_id.to_owned(),
        public_label: record.public_label.clone(),
        implicit: record.implicit,
        transport: record.transport,
        client_kind: record.client_kind,
        owner_transport: record.owner_transport.clone(),
        ending: record.pending_end.is_some(),
        started_for: record.started_at.elapsed(),
        idle,
        expires_in: ttl.saturating_sub(idle),
    })
}

// 【補足】生存中レコードまたは墓標のどちらかで、所有者が一致すれば true。
// end_session_for_owner はこれで所有者を確認してから終了するので、他接続のセッションは終了できない。
fn session_owner_matches(session_id: &str, owner_transport: &str) -> bool {
    if lifecycle_records()
        .lock()
        .unwrap()
        .get(session_id)
        .is_some_and(|record| record.owner_transport == owner_transport)
    {
        return true;
    }
    ended_sessions()
        .lock()
        .unwrap()
        .get(session_id)
        .is_some_and(|ended| ended.owner.as_deref() == Some(owner_transport))
}

/// End a lifecycle episode only when it belongs to the authenticated
/// transport. Returns `false` for unknown and foreign ids alike so callers can
/// provide one non-enumerating response.
///
/// 認証済みの通信接続が所有する場合だけ、そのセッションのライフサイクルを
/// 終了する。未知の ID と他の所有者の ID はどちらも `false` とし、
/// 呼び出し元が他者の ID の存在を調べられない同一の応答を返せるようにする。
pub fn end_session_for_owner(session_id: &str, owner_transport: &str) -> bool {
    if !session_owner_matches(session_id, owner_transport) {
        return false;
    }
    end_session(session_id);
    true
}

// 【補足】指定した所有者のセッションを開始時刻順（同時刻なら ID 順）に並べて返す。
// _with_prefix 版は所有者ではなくランタイム ID の接頭辞（SDK ランタイム単位）で絞り込む。
pub fn list_session_snapshots(
    owner_transport: &str,
    ttl: Duration,
) -> Vec<LifecycleSessionSnapshot> {
    let mut ids = lifecycle_records()
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, record)| record.owner_transport == owner_transport)
        .map(|(id, record)| (record.started_at, id.clone()))
        .collect::<Vec<_>>();
    ids.sort_by_key(|(started, id)| (*started, id.clone()));
    ids.into_iter()
        .filter_map(|(_, id)| session_snapshot(&id, owner_transport, ttl))
        .collect()
}

/// Trusted local-host view scoped to one runtime generation. This is not used
/// by agent tools; the operator adapter applies redaction before serialization.
///
/// 一つのランタイム世代に限定した、信頼済みのローカルホスト向けのビュー。エージェントツールは
/// 使わない。運用者向けアダプターが秘匿すべき部分を取り除いてからシリアライズする。
pub fn list_session_snapshots_with_prefix(
    runtime_prefix: &str,
    ttl: Duration,
) -> Vec<LifecycleSessionSnapshot> {
    let mut records = lifecycle_records()
        .lock()
        .unwrap()
        .iter()
        .filter(|(id, _)| id.starts_with(runtime_prefix))
        .map(|(id, record)| (record.started_at, id.clone(), record.clone()))
        .collect::<Vec<_>>();
    records.sort_by_key(|(started, id, _)| (*started, id.clone()));
    records
        .into_iter()
        .map(|(_, runtime_id, record)| {
            let idle = session_idle_duration(&runtime_id).unwrap_or_default();
            LifecycleSessionSnapshot {
                runtime_id,
                public_label: record.public_label,
                implicit: record.implicit,
                transport: record.transport,
                client_kind: record.client_kind,
                owner_transport: record.owner_transport,
                ending: record.pending_end.is_some(),
                started_for: record.started_at.elapsed(),
                idle,
                expires_in: record.idle_ttl.unwrap_or(ttl).saturating_sub(idle),
            }
        })
        .collect()
}

// 【補足】接続（所有者）が切断されたときに、その接続のセッションをまとめて終了する
// （cua-driver/src/sdk_adapter.rs から呼ばれる）。生存中のものに加え、アイドル終了で
// 「次の呼び出しで再作成できる」状態の墓標も対象にし、再作成の可能性を断つ。戻り値は対象件数。
pub fn end_sessions_for_owner(owner_transport: &str, reason: SessionEndReason) -> usize {
    let mut ids = lifecycle_records()
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, record)| record.owner_transport == owner_transport)
        .map(|(id, _)| id.clone())
        .collect::<Vec<_>>();
    ids.extend(
        ended_sessions()
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, ended)| {
                ended.recreate_after_idle && ended.owner.as_deref() == Some(owner_transport)
            })
            .map(|(id, _)| id.clone()),
    );
    ids.sort();
    ids.dedup();
    for id in &ids {
        end_session_with_reason(id, reason);
    }
    ids.len()
}

fn activity() -> &'static Mutex<HashMap<String, Instant>> {
    SESSION_ACTIVITY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Whether `id` is a real, trackable session id (not the anonymous fallback).
///
/// `id` が、匿名の代替値ではなく、追跡可能な実際のセッション ID かどうか。
// 【補足】空文字列と "default" は「匿名（セッション指定なし）」扱いで、ライフサイクル管理の対象外。
fn is_trackable(id: &str) -> bool {
    !id.is_empty() && id != "default"
}

/// Begin bounded observation for a known tool call carrying a public,
/// caller-declared `session`. Reserved `_session_id` fallbacks and anonymous
/// identities are deliberately ignored.
///
/// 公開引数 `session` を呼び出し元が指定した既知のツール呼び出し
/// について、情報を限定した観測を始める。予約済みの `_session_id` への
/// フォールバックや匿名の識別情報は対象外とする。
// 【補足】ツール呼び出しの開始をテレメトリに記録する入口（cua-driver/src/sdk_adapter.rs など）。
// 引数 JSON の "session" または "_session_id" からセッション ID を取り出し、
// 1. 未知のツール・匿名セッション・終了済みセッション（start_session 以外）なら None（記録しない）
// 2. end_session 以外なら on_session_started を通知（観測側で初回かどうかを判定する）
// 3. Observer が登録されていれば、完了時に complete() を呼ぶための SessionToolContext を返す
// 戻り値 Option は Java の Optional に相当し、`?` 演算子は None なら即 return None する。
pub fn begin_tool_call(
    tool_name: &str,
    args: &serde_json::Value,
    known_tool: bool,
    transport: SessionTransport,
    client_kind: SessionClientKind,
) -> Option<SessionToolContext> {
    begin_tool_call_with_state(tool_name, args, known_tool, transport, client_kind, None)
}

/// Begin observation with a runtime-owner-provided view of session
/// state. Runtime owners use this seam because their mutable scope and
/// tombstone state is keyed by a private runtime generation, while telemetry
/// must continue to report the caller's stable public session label.
///
/// ランタイム所有者から渡されたセッション状態のビューで
/// 観測を始める。変更可能なスコープと削除印は非公開の
/// ランタイム世代をキーに管理する一方、テレメトリは呼び出し元の
/// 安定した公開ラベルを扱う必要があるため、この入口を使う。
pub fn begin_tool_call_with_state(
    tool_name: &str,
    args: &serde_json::Value,
    known_tool: bool,
    transport: SessionTransport,
    client_kind: SessionClientKind,
    observed_state: Option<SessionObservationState>,
) -> Option<SessionToolContext> {
    if !known_tool {
        return None;
    }
    let session_id = ["session", "_session_id"].into_iter().find_map(|key| {
        args.get(key)
            .and_then(serde_json::Value::as_str)
            .filter(|id| is_trackable(id))
    })?;
    let is_start = tool_name == "start_session";
    let is_end = tool_name == "end_session";
    let ended = observed_state
        .map(|state| state.ended)
        .unwrap_or_else(|| is_session_ended(session_id));
    let revived = is_start && ended;
    if ended && !is_start {
        return None;
    }

    let capture_scope = if is_start {
        args.get("capture_scope")
            .cloned()
            .and_then(|value| serde_json::from_value(value).ok())
            .unwrap_or_default()
    } else {
        observed_state
            .map(|state| state.capture_scope)
            .or_else(|| crate::capture_scope::get_session(session_id).map(|state| state.policy))
            .unwrap_or_default()
    };
    let escalation_reason = (tool_name == "escalate_session")
        .then(|| args.get("reason").cloned())
        .flatten()
        .and_then(|value| serde_json::from_value(value).ok());
    let capture_modality = capture_modality_for(tool_name, args);
    if !is_end {
        if let Some(observer) = SESSION_OBSERVER.get() {
            observer.on_session_started(
                session_id,
                SessionStartObservation {
                    declaration: if is_start {
                        SessionDeclaration::StartSession
                    } else {
                        SessionDeclaration::ImplicitFirstAction
                    },
                    revived,
                    transport,
                    client_kind,
                    capture_scope,
                },
            );
        }
    }

    SESSION_OBSERVER.get().map(|_| SessionToolContext {
        session_id: session_id.to_owned(),
        transport,
        computer_action: crate::server::is_computer_action(
            tool_name,
            crate::server::tool_operation(tool_name, Some(args)),
        ),
        capture_modality,
        escalation_reason,
    })
}

// 【補足】ツールの引数から画面取得の対象範囲を推定する。優先順位:
// 1. target.kind（"window" / "desktop"）  2. scope  3. pid や window_id があればウィンドウ単位
// 4. ツール名から既定を決める（get_window_state → Window、get_desktop_state など → Desktop）
// 判定できなければ None（テレメトリ上は「画面取得なし」）。
fn capture_modality_for(tool_name: &str, args: &serde_json::Value) -> Option<CaptureModality> {
    if let Some(kind) = args
        .get("target")
        .and_then(serde_json::Value::as_object)
        .and_then(|target| target.get("kind"))
        .and_then(serde_json::Value::as_str)
    {
        return match kind {
            "window" => Some(CaptureModality::Window),
            "desktop" => Some(CaptureModality::Desktop),
            _ => None,
        };
    }
    if let Some(scope) = args.get("scope").and_then(serde_json::Value::as_str) {
        return match scope {
            "window" => Some(CaptureModality::Window),
            "desktop" => Some(CaptureModality::Desktop),
            _ => None,
        };
    }
    if args.get("pid").is_some_and(serde_json::Value::is_number)
        || args
            .get("window_id")
            .is_some_and(serde_json::Value::is_number)
    {
        return Some(CaptureModality::Window);
    }
    match tool_name {
        "get_window_state" => Some(CaptureModality::Window),
        "get_desktop_state" | "get_screen_size" | "get_cursor_position" => {
            Some(CaptureModality::Desktop)
        }
        _ => None,
    }
}

/// Session ids that have already had their `session_end` fired. Dedupes the
/// control-connection EOF teardown (the reaper) against any stray legacy
/// `session_end` method that a mixed-version (new proxy / old proxy) rollout
/// might still send — `fire_session_end` is the single fan-out point and must
/// be idempotent because the overlay Remove + recording stop must run exactly
/// once. Growth is bounded (one short string per ended session over the
/// daemon's lifetime); eviction is a deliberate non-blocking follow-up.
///
/// すでに `session_end` を通知したセッション ID。
/// 制御接続の EOF による回収と、新旧のプロキシが混在する
/// 移行時に古い `session_end` が遅れて届く場合の重複を防ぐ。
/// 通知を一元化する `fire_session_end` は冪等でなければならない。
/// オーバーレイの削除と記録の停止は厳密に一度だけ行うため
/// である。デーモンの存続中、終了セッションにつき短い文字列を
/// 一つ保持する。これを回収する仕組みは後続作業としている。
// 【補足】owner は終了させた接続の ID（古い墓標では None）、recreate_after_idle は
// 「アイドル終了した暗黙セッションなので、所有者の次の呼び出しで再作成してよい」印。
// 明示終了や取り消しが後から来るとこの印は false に落とされ、再作成できなくなる。
// 【注意: 実装との差異】上の英語コメントは「回収は後続作業」としているが、現在は
// revive_session* による削除や forget_ended_sessions_with_prefix（ランタイム破棄時）で墓標が消える経路がある。
struct EndedSession {
    owner: Option<String>,
    recreate_after_idle: bool,
}

impl EndedSession {
    // 【補足】次の呼び出しで自動再作成してよいか。アイドル終了の暗黙セッションで、
    // セッション ID が所有者 ID そのもの（接続ごとの既定セッション）かつ所有者一致の場合だけ true。
    fn recreates_for(&self, session_id: &str, owner_transport: &str) -> bool {
        self.recreate_after_idle
            && session_id == owner_transport
            && self.owner.as_deref() == Some(owner_transport)
    }
}

static ENDED_SESSIONS: OnceLock<Mutex<HashMap<String, EndedSession>>> = OnceLock::new();
/// Runtime generations that have received terminal revoke-all.
///
/// This latch is intentionally independent of grants and public session
/// labels. Once set, every later dispatch owned by the same runtime
/// generation fails closed until that runtime is destroyed.
///
/// すべての権限を最終的に取り消す指示が届いたランタイム世代。
///
/// この停止状態は許可や公開セッションラベルから独立し
/// ている。一度設定すると、ランタイムが破棄されるまで、
/// 以降の同一世代のディスパッチをすべて拒否する。
static SUSPENDED_RUNTIME_SCOPES: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

// 【補足】以下の小さな関数群は、各グローバル表を初回アクセス時に初期化して返すアクセサ。
fn hooks() -> &'static Mutex<HashMap<u64, RegisteredSessionEndHook>> {
    SESSION_END_HOOKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cleanup_progress() -> &'static Mutex<HashMap<String, SessionCleanupProgress>> {
    SESSION_CLEANUP_PROGRESS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn revive_hooks() -> &'static Mutex<HashMap<u64, SessionReviveHook>> {
    SESSION_REVIVE_HOOKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn ended_sessions() -> &'static Mutex<HashMap<String, EndedSession>> {
    ENDED_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn suspended_runtime_scopes() -> &'static Mutex<HashSet<String>> {
    SUSPENDED_RUNTIME_SCOPES.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Terminally suspend authorization for one private runtime generation.
///
/// The opaque scope is generated inside Cua and is never accepted from a
/// public tool argument.
///
/// 非公開のランタイム世代一つに対する認可を、復元できない形で停止する。
///
/// 内部構造を公開しないスコープは Cua 内部で
/// 生成する。公開ツールの引数からは受け付けない。
// 【補足】tool.rs や cua-driver/src/sdk_adapter.rs の「全取り消し（revoke-all）」処理から呼ばれ、
// 以降のディスパッチは is_runtime_scope_suspended で拒否される。戻り値は新規に登録したら true。
pub fn suspend_runtime_scope(runtime_scope: &str) -> bool {
    suspended_runtime_scopes()
        .lock()
        .unwrap()
        .insert(runtime_scope.to_owned())
}

pub fn is_runtime_scope_suspended(runtime_scope: &str) -> bool {
    suspended_runtime_scopes()
        .lock()
        .unwrap()
        .contains(runtime_scope)
}

/// Forget a suspend latch only when its owning runtime is being destroyed.
///
/// 停止状態を忘れてよいのは、所有するランタイム自体を破棄するときだけである。
pub fn forget_suspended_runtime_scope(runtime_scope: &str) -> bool {
    suspended_runtime_scopes()
        .lock()
        .unwrap()
        .remove(runtime_scope)
}

// 【補足】内部のランタイム ID から利用者向けの公開ラベルを取り出す。内部 ID は
// "__cua_runtime_<32 桁の 16 進スコープ>:<公開ラベル>" の形をしている。
// 例: "__cua_runtime_0123...cdef:my-task" → "my-task"。形式が合わなければ入力をそのまま返す。
// テレメトリやエラーメッセージに内部のスコープ値を出さないために使う（tool.rs, session_tools.rs など）。
pub(crate) fn public_session_label(session_id: &str) -> &str {
    let Some(rest) = session_id.strip_prefix("__cua_runtime_") else {
        return session_id;
    };
    let Some((scope, public)) = rest.split_once(':') else {
        return session_id;
    };
    if scope.len() == 32 && scope.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        public
    } else {
        session_id
    }
}

/// Register a callback invoked with the disconnecting `session_id` whenever a
/// session ends (graceful proxy EOF → daemon `session_end`). Each platform
/// registers its session-scoped cleanup here once at startup. Idempotency and
/// "unknown session id" tolerance are the hook's responsibility — `session_end`
/// fires once per proxy exit, but a hook should treat a clear of an unseen id
/// as a no-op.
///
/// セッション終了時（正常なプロキシ EOF からデーモンの `session_end`
/// へ至る際）に切断元の `session_id` で呼ぶコールバックを
/// 登録する。各プラットフォームはセッション単位の終了処理を
/// 起動時に一度登録する。冪等性と未知の ID の扱いはフックが
/// 担う。`session_end` はプロキシ終了ごとに一度通知するが、
/// 未登録の ID の削除を求められても何もしないようにする。
// 【補足】std::mem::forget でガードを「破棄しないまま捨てる」ため Drop が走らず、
// フックはプロセス終了まで登録されたままになる（起動時に一度だけ登録するプラットフォーム向け）。
pub fn register_session_end_hook(hook: impl Fn(&str) + Send + Sync + 'static) {
    std::mem::forget(register_scoped_session_end_hook(hook));
}

/// Register a runtime-owned cleanup hook. Dropping the returned guard removes
/// the callback, preventing create/shutdown cycles from accumulating stale
/// platform and browser hooks.
///
/// ランタイムが所有する終了フックを登録する。返されたガードを
/// 破棄するとコールバックも外れ、起動・停止を繰り返しても
/// 古いプラットフォームフックやブラウザーフックがたまらない。
pub fn register_scoped_session_end_hook(
    hook: impl Fn(&str) + Send + Sync + 'static,
) -> SessionEndHookRegistration {
    register_scoped_fallible_session_end_hook("session_state", move |session_id| {
        hook(session_id);
        Ok(())
    })
}

/// Register a named cleanup hook whose failure is retained for bounded retry.
/// A successful hook is never run twice for the same lifecycle episode.
///
/// 名前付きの終了フックを登録する。失敗を保持して限られた範囲で再試行できるようにし、
/// 同じライフサイクル中に成功済みのフックを二度実行することはない。
pub fn register_scoped_fallible_session_end_hook(
    name: impl Into<String>,
    hook: impl Fn(&str) -> Result<(), String> + Send + Sync + 'static,
) -> SessionEndHookRegistration {
    // 【補足】ID は単調増加。後始末ではこの ID 順にフックを実行するので、登録順が実行順になる。
    let id = NEXT_SESSION_END_HOOK_ID.fetch_add(1, Ordering::Relaxed);
    hooks().lock().unwrap().insert(
        id,
        RegisteredSessionEndHook {
            name: name.into(),
            callback: Arc::new(hook),
        },
    );
    SessionEndHookRegistration { id }
}

pub struct SessionEndHookRegistration {
    id: u64,
}

impl Drop for SessionEndHookRegistration {
    fn drop(&mut self) {
        hooks().lock().unwrap().remove(&self.id);
    }
}

/// Register a runtime-owned callback for a successful explicit revival.
/// Dropping the returned guard removes the callback.
///
/// 明示的な再開の成功時に呼ぶ、ランタイム所有のコールバックを
/// 登録する。返されたガードを破棄すると登録を解除する。
pub fn register_scoped_session_revive_hook(
    hook: impl Fn(&str) + Send + Sync + 'static,
) -> SessionReviveHookRegistration {
    let id = NEXT_SESSION_REVIVE_HOOK_ID.fetch_add(1, Ordering::Relaxed);
    revive_hooks().lock().unwrap().insert(id, Arc::new(hook));
    SessionReviveHookRegistration { id }
}

pub struct SessionReviveHookRegistration {
    id: u64,
}

impl Drop for SessionReviveHookRegistration {
    fn drop(&mut self) {
        revive_hooks().lock().unwrap().remove(&self.id);
    }
}

/// Notify session-owned subsystems after `start_session` has successfully
/// revived and rebound a recycled id. Unlike [`revive_session`], this does not
/// alter core lifecycle state; it fans the completed transition out to
/// platform-owned tombstones.
///
/// `start_session` が再利用 ID の再開と所有者への再紐付けに
/// 成功した後、セッション所有の各サブシステムに通知する。
/// [`revive_session`] のようにコアのライフサイクル状態を変えるもの
/// ではなく、完了した遷移をプラットフォーム側の削除印に伝える。
pub fn fire_session_revive(session_id: &str) {
    let owner = lifecycle_records()
        .lock()
        .unwrap()
        .get(session_id)
        .map(|record| record.owner_transport.clone());
    if let Some(owner) = owner {
        let _ = fire_session_revive_for_owner(session_id, &owner);
    }
}

/// Notify render-side owners only while the revived episode is still live and
/// owned by the same transport. Holding the tombstone lock across callbacks
/// orders a racing end after revival, so its cleanup cannot be followed by a
/// late overlay resurrection.
///
/// 再開後も同じ接続がそのライフサイクルを所有し、有効な間だけ
/// 描画側の所有者に通知する。通知の間は削除印のロックを
/// 保持するため、競合する終了処理は再開の後に並ぶ。終了処理の
/// 後で遅れた通知がオーバーレイを復活させることはない。
pub fn fire_session_revive_for_owner(session_id: &str, owner_transport: &str) -> bool {
    // 【補足】まずフック一覧を複製してから、墓標のロック（ended）を取り、
    // 「墓標が無い・同じ所有者の生存中レコードがある・終了保留中でない」を確認してから通知する。
    // ended のロックは関数の最後まで保持され、通知中に終了処理が割り込めない。
    let registered = revive_hooks()
        .lock()
        .unwrap()
        .values()
        .cloned()
        .collect::<Vec<_>>();
    let ended = ended_sessions().lock().unwrap();
    if ended.contains_key(session_id)
        || !lifecycle_records()
            .lock()
            .unwrap()
            .get(session_id)
            .is_some_and(|record| {
                record.owner_transport == owner_transport && record.pending_end.is_none()
            })
    {
        return false;
    }
    for hook in registered {
        hook(session_id);
    }
    true
}

#[doc(hidden)]
pub fn session_end_hook_count() -> usize {
    hooks().lock().unwrap().len()
}

/// Fan a session-end out to every registered cleanup hook. Called by the daemon
/// on control-connection EOF (the reaper) and by the legacy `session_end` method
/// arm. Idempotent: the FIRST fire for a given `session_id` runs every hook; any
/// later fire for the same id is a no-op. This dedupes the EOF path against a
/// stray legacy `session_end` (mixed-version rollout) so cursor-remove +
/// recording-stop run exactly once. Returns `true` only for that first fire;
/// later calls return `false`. The first fire still returns `true` when no
/// hooks are registered.
///
/// 登録済みの全終了フックにセッション終了を通知する。
/// 制御接続の EOF でデーモンの回収処理が呼び、
/// 従来の `session_end` メソッドからも呼ぶ。
/// 同じ `session_id` について最初の呼び出しだけが全フックを
/// 実行し、以後は何もしない。移行中に古い `session_end` が
/// 遅れても、EOF による回収と重複せず、カーソルの削除と記録の
/// 停止を一度だけ実行する。最初だけ `true`、以後は `false` を
/// 返す。フックが一つもなくても最初は `true` になる。
pub fn fire_session_end(session_id: &str) -> bool {
    fire_session_end_for_owner(session_id, None)
}

// 【補足】墓標を立て（初回のみ true）、続けて未完了の終了フックを実行する。
// 【注意: 実装との差異】fire_session_end の英語コメントは「2 回目以降は何もしない」とあるが、
// 実際は 2 回目以降も retry_session_cleanup を呼ぶため、前回失敗したフックだけは再実行される
// （成功済みフックは再実行されないので、カーソル削除などが二重に行われることはない）。
fn fire_session_end_for_owner(session_id: &str, owner_transport: Option<&str>) -> bool {
    let first_fire = mark_session_ended(session_id, owner_transport, SessionEndReason::Unknown);
    let _ = retry_session_cleanup(session_id);
    first_fire
}

/// Atomically remove a live lifecycle record and install its tombstone.
///
/// Hooks run after this short critical section. Keeping this transition under
/// the same lock order as dispatch admission prevents a racing first action
/// from recreating a record immediately before or after termination.
///
/// 有効なライフサイクル記録の削除と、削除印の登録を不可分に行う。
///
/// 短いクリティカルセクションを抜けてからフックを実行する。
/// ディスパッチ受付時と同じロック順序で遷移させることで、
/// 終了の直前や直後に並行する最初の操作が記録を作り直すのを防ぐ。
fn mark_session_ended(
    session_id: &str,
    owner_transport: Option<&str>,
    reason: SessionEndReason,
) -> bool {
    // 【補足】処理の流れ:
    // 1. 最終操作時刻と生存中レコードを取り除く（以後アイドル回収・一覧の対象外）。
    // 2. アイドル終了かつ「暗黙セッション・ID＝所有者 ID」なら再作成可能（recreate_after_idle）とする。
    // 3. 既に墓標があれば（2 回目以降の終了）、アイドル以外の理由なら再作成可能の印を消して false。
    // 4. 初回なら、キャプチャ範囲の設定を消し、この時点の終了フック一覧を ID 順に
    //    SessionCleanupProgress へ記録してから墓標を立てて true。フック本体はここでは実行しない。
    activity().lock().unwrap().remove(session_id);
    let mut ended = ended_sessions().lock().unwrap();
    let record = lifecycle_records().lock().unwrap().remove(session_id);
    let recreate_after_idle = reason == SessionEndReason::IdleTimeout
        && record
            .as_ref()
            .is_some_and(|record| record.implicit && record.owner_transport == session_id);
    if let Some(ended) = ended.get_mut(session_id) {
        if reason != SessionEndReason::IdleTimeout {
            ended.recreate_after_idle = false;
        }
        false
    } else {
        crate::capture_scope::clear_session(session_id);
        let mut registered = hooks()
            .lock()
            .unwrap()
            .iter()
            .map(|(id, hook)| (*id, hook.clone()))
            .collect::<Vec<_>>();
        registered.sort_by_key(|(id, _)| *id);
        cleanup_progress().lock().unwrap().insert(
            session_id.to_owned(),
            SessionCleanupProgress {
                hooks: registered,
                completed: HashSet::new(),
                failures: Vec::new(),
                running: false,
            },
        );
        ended.insert(
            session_id.to_owned(),
            EndedSession {
                owner: owner_transport
                    .map(str::to_owned)
                    .or(record.map(|record| record.owner_transport)),
                recreate_after_idle,
            },
        );
        true
    }
}

/// Retry only the cleanup hooks that have not yet succeeded for this ended
/// lifecycle episode. Panics are converted to structured failures so another
/// explicit end can retry them instead of losing cleanup state.
///
/// この終了済みライフサイクルでまだ成功していない終了フックだけ
/// を再試行する。パニックは構造化された失敗に変換し、終了処理の
/// 状態を失わず、後続の明示的な終了要求で再試行できるようにする。
pub fn retry_session_cleanup(session_id: &str) -> SessionCleanupReport {
    // 【補足】処理の流れ:
    // 1. ロック下で進捗を確認。進捗が無ければ「完了済み」、他スレッドが実行中なら in_progress を返す。
    //    そうでなければ running=true にして、未完了フックの一覧だけを取り出す。
    // 2. ロックを外した状態で各フックを実行する（フックが重い処理や別ロックを取ってもよいように）。
    //    catch_unwind でパニック（Java の未チェック例外に相当）を捕まえ、失敗として記録する。
    // 3. 再びロックを取り、成功分を completed に加え、全フック成功なら進捗エントリを削除する。
    let work = {
        let mut all = cleanup_progress().lock().unwrap();
        let Some(progress) = all.get_mut(session_id) else {
            return SessionCleanupReport {
                complete: true,
                in_progress: false,
                failures: Vec::new(),
            };
        };
        if progress.running {
            return SessionCleanupReport {
                complete: false,
                in_progress: true,
                failures: progress.failures.clone(),
            };
        }
        progress.running = true;
        progress
            .hooks
            .iter()
            .filter(|(id, _)| !progress.completed.contains(id))
            .cloned()
            .collect::<Vec<_>>()
    };

    let mut successes = Vec::new();
    let mut failures = Vec::new();
    for (id, hook) in work {
        let result =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (hook.callback)(session_id)));
        match result {
            Ok(Ok(())) => successes.push(id),
            Ok(Err(error)) => failures.push(SessionCleanupFailure {
                hook: hook.name,
                error,
            }),
            Err(_) => failures.push(SessionCleanupFailure {
                hook: hook.name,
                error: "cleanup hook panicked".into(),
            }),
        }
    }

    let mut all = cleanup_progress().lock().unwrap();
    let Some(progress) = all.get_mut(session_id) else {
        return SessionCleanupReport {
            complete: true,
            in_progress: false,
            failures: Vec::new(),
        };
    };
    progress.completed.extend(successes);
    progress.failures = failures;
    progress.running = false;
    let complete = progress.completed.len() == progress.hooks.len();
    let failures = progress.failures.clone();
    if complete {
        all.remove(session_id);
    }
    SessionCleanupReport {
        complete,
        in_progress: false,
        failures,
    }
}

/// Inspect cleanup progress without starting another attempt.
///
/// Lifecycle tools use this after requesting an end so one public call runs
/// each unfinished hook at most once. A later explicit `end_session` call is
/// the bounded retry boundary for hooks that failed.
///
/// 新たな試行を始めずに終了処理の進行状況を調べる。
///
/// ライフサイクルツールが終了要求の後に使う。1 回の公開呼び出しで
/// 未完了のフックを実行するのは各 1 回までとし、失敗したフックは
/// 後から明示的に `end_session` を呼んだときに再試行する。
pub fn session_cleanup_status(session_id: &str) -> SessionCleanupReport {
    let all = cleanup_progress().lock().unwrap();
    let Some(progress) = all.get(session_id) else {
        return SessionCleanupReport {
            complete: true,
            in_progress: false,
            failures: Vec::new(),
        };
    };
    SessionCleanupReport {
        complete: progress.completed.len() == progress.hooks.len(),
        in_progress: progress.running,
        failures: progress.failures.clone(),
    }
}

/// Revoke every currently tracked session. This is intentionally callable by
/// a local operator control path without requiring an authorization grant:
/// revocation can only remove authority, never create it.
///
/// 追跡中の全セッションを取り消す。ローカル運用者の
/// 制御経路からは認可の付与なしに呼べるようにしている。
/// 取り消しでは既存の権限を減らすことしかできないためである。
// 【補足】生存中のセッションに加えて、アイドル終了で再作成可能な墓標も対象にする。
// end_session（明示終了）を通すことで再作成可能の印が消え、取り消し後に同じ ID が自動復活しない。
pub fn revoke_all_sessions() -> usize {
    let mut sessions: Vec<String> = activity().lock().unwrap().keys().cloned().collect();
    sessions.extend(
        ended_sessions()
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, ended)| ended.recreate_after_idle)
            .map(|(id, _)| id.clone()),
    );
    sessions.sort();
    sessions.dedup();
    for session in &sessions {
        end_session(session);
    }
    sessions.len()
}

/// Revoke only sessions owned by one runtime-private namespace.
///
/// 一つのランタイム専用名前空間が所有するセッションだけを取り消す。
pub fn revoke_sessions_with_prefix(prefix: &str) -> usize {
    let mut sessions: Vec<String> = activity()
        .lock()
        .unwrap()
        .keys()
        .filter(|session| session.starts_with(prefix))
        .cloned()
        .collect();
    sessions.extend(
        ended_sessions()
            .lock()
            .unwrap()
            .iter()
            .filter(|(id, ended)| ended.recreate_after_idle && id.starts_with(prefix))
            .map(|(id, _)| id.clone()),
    );
    sessions.sort();
    sessions.dedup();
    for session in &sessions {
        end_session(session);
    }
    sessions.len()
}

/// Forget terminal tombstones owned by a runtime generation that is itself
/// being destroyed. Live runtimes must retain tombstones until an explicit
/// `start_session` revival; otherwise an operator revocation could be bypassed
/// by reusing the same public session label on another transport.
///
/// ランタイム世代自体を破棄する際、そこに属する終了済みセッションの
/// 削除印を解放する。稼働中のランタイムは明示的な `start_session` で
/// 再開するまで削除印を保持し、別接続で公開ラベルを再利用し
/// ても運用者による取り消しが解除されないようにする。
pub fn forget_ended_sessions_with_prefix(prefix: &str) -> usize {
    let mut ended = ended_sessions().lock().unwrap();
    let before = ended.len();
    ended.retain(|session, _| !session.starts_with(prefix));
    let forgotten = before - ended.len();
    drop(ended);
    cleanup_progress()
        .lock()
        .unwrap()
        .retain(|session, _| !session.starts_with(prefix));
    crate::capture_scope::clear_sessions_with_prefix(prefix);
    forgotten
}

/// Whether `fire_session_end` has already run for this `session_id`. The
/// daemon-side authority for "this session is permanently gone"; the macOS
/// overlay keeps its own render-side tombstone keyed on the same id.
///
/// この `session_id` に対して `fire_session_end` をすでに実行したかどうか。
/// デーモン側はこれを基準にセッションが完全に終了したと判断する。
/// macOS のオーバーレイも同じ ID をキーに描画側の削除印を保持する。
pub fn is_session_ended(session_id: &str) -> bool {
    ended_sessions().lock().unwrap().contains_key(session_id)
}

/// Only an idle-reclaimed implicit lifecycle may restart on its owner's call.
/// Admission rechecks this state and requires completed cleanup before revival.
///
/// 所有者からの呼び出しで再開できるのは、アイドル回収された暗黙のライフサイクルだけ
/// である。受付時に状態を再確認し、終了処理が完了してから再開する。
pub fn recreates_on_next_call(session_id: &str, owner_transport: &str) -> bool {
    ended_sessions()
        .lock()
        .unwrap()
        .get(session_id)
        .is_some_and(|ended| ended.recreates_for(session_id, owner_transport))
}

/// Revive a previously-ended session id by clearing its tombstone, so a fresh
/// `start_session` with a recycled id works as a caller would expect: the id
/// becomes live again and its actions stop being rejected by the resurrection
/// guard. Returns whether the id had actually been ended (i.e. was revived).
///
/// This is the deliberate, EXPLICIT counterpart to the resurrection guard. The
/// guard exists so a *stray late action* on a dead id can't silently re-create
/// session-owned state; reviving requires an explicit `start_session` re-declare
/// of the same id, which is exactly what a caller reusing an id intends. No-op
/// for the anonymous fallback (`"default"` / empty), which is never tracked.
///
/// 終了済みのセッション ID の削除印を消し、再開する。
/// 再利用した ID を新たな `start_session` で明示すれば再び
/// 有効となり、復活を防ぐ検査もその操作を拒否しなくなる。
/// ID が実際に終了済みで再開されたかどうかを返す。
///
/// これは意図しない復活を防ぐ検査と対になる、**明示的な**再開
/// 操作である。終了済み ID に遅れて届いた*操作*がセッションの
/// 状態を黙って作り直すのを防ぎつつ、ID を再利用する意図は
/// 同じ ID の `start_session` を明示的に再宣言して示す。
/// 追跡しない匿名の代替値（`"default"` または空文字列）では何もしない。
pub fn revive_session(session_id: &str) -> bool {
    if !is_trackable(session_id) {
        return false;
    }
    // 【補足】後始末が残っている間は復活させない。ロックを外して再試行し、完了したらループの先頭で
    // 墓標の状態を確認し直す（再試行中に他スレッドが状態を変えている可能性があるため）。
    loop {
        let mut ended = ended_sessions().lock().unwrap();
        if !ended.contains_key(session_id) {
            return false;
        }
        if cleanup_progress().lock().unwrap().contains_key(session_id) {
            drop(ended);
            if !retry_session_cleanup(session_id).complete {
                return false;
            }
            continue;
        }
        return ended.remove(session_id).is_some();
    }
}

/// Owner-checked revival used by the public `start_session` tool. A public
/// label is never proof that a new transport owns a prior episode: only the
/// transport that ended the episode may revive it without a separate trusted
/// host resume proof.
///
/// 公開 `start_session` ツールで、所有者を確認してから再開する。
/// 公開ラベルを知っているだけでは、新しい通信接続が以前の
/// セッションを所有する根拠にならない。信頼済みホストの別途の
/// 再開証明がない限り、終了させた通信接続だけが再開できる。
pub fn revive_session_for_owner(
    session_id: &str,
    owner_transport: &str,
) -> Result<bool, &'static str> {
    if !is_trackable(session_id) {
        return Ok(false);
    }

    loop {
        let mut ended = ended_sessions().lock().unwrap();
        let Some(ended_owner) = ended.get(session_id) else {
            return Ok(false);
        };
        match ended_owner.owner.as_deref() {
            Some(owner) if owner != owner_transport => {
                return Err("session is not available to this transport");
            }
            // Legacy tombstones did not retain ownership. Allow only the
            // direct runtime shape where the trusted owner key and lifecycle
            // id coincide; transport-backed callers fail closed.
            // 従来の削除印は所有者を保存していなかった。信頼済みの
            // 所有者キーとライフサイクル ID が一致する直接実行型
            // ランタイムだけを認め、通信接続経由の呼び出しは拒否する。
            None if owner_transport != session_id => {
                return Err("session is not available to this transport");
            }
            _ => {}
        }
        if cleanup_progress().lock().unwrap().contains_key(session_id) {
            drop(ended);
            if !retry_session_cleanup(session_id).complete {
                return Err("session cleanup is incomplete; retry end_session before revival");
            }
            continue;
        }
        ended.remove(session_id);
        return Ok(true);
    }
}

/// Record activity for an explicit runtime-private session id, resetting its
/// idle-TTL clock. Called at the authorized registry boundary after public
/// arguments have been mapped into their owning runtime namespace. No-op for
/// the anonymous fallback (`"default"` / empty) and for a session that has
/// already ended (so a late in-flight call can't resurrect a reaped session's
/// TTL entry).
///
/// 明示したランタイム専用のセッション ID について活動を記録し、
/// アイドル TTL の時計をリセットする。公開引数を所有元ランタイムの
/// 名前空間に対応付けた後、認可済みのレジストリ境界で呼ぶ。匿名の
/// 代替値（`"default"` または空文字列）や終了済みセッションでは
/// 何もしない。進行中だった呼び出しが遅れて戻っても、
/// 回収済みセッションの TTL 項目を復活させないためである。
pub fn touch_session(session_id: &str) {
    if !is_trackable(session_id) || is_session_ended(session_id) {
        return;
    }
    activity()
        .lock()
        .unwrap()
        .insert(session_id.to_owned(), Instant::now());
}

#[doc(hidden)]
pub fn has_session_activity(session_id: &str) -> bool {
    activity().lock().unwrap().contains_key(session_id)
}

#[doc(hidden)]
pub fn session_idle_duration(session_id: &str) -> Option<Duration> {
    activity()
        .lock()
        .unwrap()
        .get(session_id)
        .map(Instant::elapsed)
}

/// End a session explicitly (the `end_session` tool / `session end` CLI verb):
/// drop its idle-TTL entry and fan `fire_session_end` out to every cleanup hook
/// (overlay remove, recording stop, config-override clear). Idempotent via
/// `fire_session_end`'s dedupe. No-op for the anonymous fallback.
///
/// セッションを明示的に終了する（`end_session` ツールまたは CLI の `session end`）。
/// アイドル TTL の項目を削除し、`fire_session_end` ですべての終了フックに
/// 通知する。フックはオーバーレイの削除、記録の停止、設定上書きの解除を行う。
/// `fire_session_end` が重複を除くため冪等で、匿名の代替 ID に対しては何もしない。
pub fn end_session(session_id: &str) {
    end_session_with_reason(session_id, SessionEndReason::Explicit);
}

// 【補足】実行中のディスパッチ（in_flight > 0）があれば、終了理由を pending_end に記録して保留し、
// 最後の SessionDispatchGuard が drop されたときに終了を完了させる。実行中でなければ即時に終了する。
// これにより、操作の途中でカーソル削除や録画停止のフックが走ることを防ぐ。
fn end_session_with_reason(session_id: &str, reason: SessionEndReason) {
    if !is_trackable(session_id) {
        return;
    }
    let defer = {
        let mut records = lifecycle_records().lock().unwrap();
        match records.get_mut(session_id) {
            Some(record) if record.in_flight > 0 => {
                record.pending_end.get_or_insert(reason);
                true
            }
            _ => false,
        }
    };
    if defer {
        return;
    }
    finish_session_end(session_id, reason);
}

// 【補足】終了の本処理。
// 1. mark_session_ended で墓標を立てる。
// 2. フックがカーソル項目を消す前に、登録順でカーソル状態を読み取る（observed=true の最初の結果を
//    採用し、無ければ最初の未観測結果を代わりに使う）。
// 3. 終了フックを実行する。
// 4. 初回の終了だけ、公開ラベルに変換した ID でテレメトリへ on_session_ended を通知する。
fn finish_session_end(session_id: &str, reason: SessionEndReason) {
    let first_fire = mark_session_ended(session_id, None, reason);
    let mut cursor_readers = CURSOR_OUTCOME_READERS
        .get()
        .map(|readers| {
            readers
                .lock()
                .unwrap()
                .iter()
                .map(|(id, reader)| (*id, reader.clone()))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    cursor_readers.sort_by_key(|(id, _)| *id);
    let mut fallback = None;
    let cursor = cursor_readers.into_iter().find_map(|(_, reader)| {
        let outcome = reader(session_id);
        if outcome.observed {
            Some(outcome)
        } else {
            fallback.get_or_insert(outcome);
            None
        }
    });
    let cursor = cursor.or(fallback);
    let _ = retry_session_cleanup(session_id);
    if first_fire {
        if let Some(observer) = SESSION_OBSERVER.get() {
            observer.on_session_ended(public_session_label(session_id), reason, cursor);
        }
    }
}

/// End every session whose last activity is older than `ttl`, returning the ids
/// ended. This is the idle-TTL sweep the daemon runs periodically: a
/// caller-declared session is no longer tied to a connection's lifetime, so a
/// run that finishes (or crashes) without calling `end_session` is reclaimed
/// here instead of leaking its cursor / recording. Sessions touched within the
/// TTL are left untouched.
///
/// 最終活動から `ttl` を超えたセッションをすべて終了し、
/// 終了した ID を返す。デーモンが定期的に行うアイドル TTL の
/// 回収である。呼び出し元が宣言したセッションは接続の寿命に
/// は連動しないため、`end_session` を呼ばず正常終了または
/// 異常終了した場合も、ここでカーソルや記録を回収する。
/// TTL 内に利用されたセッションはそのまま保つ。
// 【補足】実際の判定では、セッション固有の idle_ttl があればそれを優先し、
// 実行中のディスパッチ（in_flight > 0）があるセッションは対象外にする。
// ttl に Duration::ZERO を渡すと「実行中でない全セッションを即終了」になり、
// 接続切断時の一括回収（tool.rs、sdk_adapter.rs の evict_idle_with_prefix(Duration::ZERO, ..)）で使われる。
pub fn evict_idle(ttl: Duration) -> Vec<String> {
    let now = Instant::now();
    let lifecycle = lifecycle_records()
        .lock()
        .unwrap()
        .iter()
        .map(|(id, record)| (id.clone(), (record.in_flight, record.idle_ttl)))
        .collect::<HashMap<_, _>>();
    let stale: Vec<String> = {
        let map = activity().lock().unwrap();
        map.iter()
            .filter(|(id, last)| {
                let (in_flight, session_ttl) = lifecycle.get(*id).copied().unwrap_or_default();
                now.duration_since(**last) >= session_ttl.unwrap_or(ttl) && in_flight == 0
            })
            .map(|(id, _)| id.clone())
            .collect()
    };
    for id in &stale {
        end_session_with_reason(id, SessionEndReason::IdleTimeout);
    }
    stale
}

/// Runtime-scoped form of [`evict_idle`]. The namespace prefix is minted by
/// the trusted runtime and never accepted from a tool argument.
///
/// [`evict_idle`] をランタイム単位に限定した形。名前空間の接頭辞は
/// 信頼済みのランタイムが生成し、ツール引数からは受け付けない。
pub fn evict_idle_with_prefix(ttl: Duration, prefix: &str) -> Vec<String> {
    let now = Instant::now();
    let lifecycle = lifecycle_records()
        .lock()
        .unwrap()
        .iter()
        .map(|(id, record)| (id.clone(), (record.in_flight, record.idle_ttl)))
        .collect::<HashMap<_, _>>();
    let stale: Vec<String> = {
        let map = activity().lock().unwrap();
        map.iter()
            .filter(|(id, last)| {
                let (in_flight, session_ttl) = lifecycle.get(*id).copied().unwrap_or_default();
                id.starts_with(prefix)
                    && now.duration_since(**last) >= session_ttl.unwrap_or(ttl)
                    && in_flight == 0
            })
            .map(|(id, _)| id.clone())
            .collect()
    };
    for id in &stale {
        end_session_with_reason(id, SessionEndReason::IdleTimeout);
    }
    stale
}

/// Number of sessions with a live idle-TTL entry. Diagnostics only.
///
/// 有効なアイドル TTL 項目を持つセッション数。診断専用。
pub fn active_session_count() -> usize {
    activity().lock().unwrap().len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Barrier};

    // 【補足】このテストモジュールの前提: 状態はすべてプロセス全体の static に置かれ、
    // テストは並列に実行されるため、各テストは固有のセッション ID（プロセス ID や乱数風の接尾辞付き）を使い、
    // フックも「自分の ID のときだけ数える」ようにして他テストとの干渉を避けている。

    // 【補足】アイドル回収後の「自動再作成」が許されるのは、所有者本人・暗黙セッション（公開ラベルなし）・
    // 後始末完了済み、の 3 条件がそろったときだけであることを検証する。
    // フックはわざと 2 回失敗するように作り、後始末未完了の間は再作成が拒否され、3 回目で成功することを確かめる。
    // 最後に明示終了すると再作成可能の印が消えることも確認する。
    #[test]
    fn idle_recreation_requires_owner_implicit_episode_and_complete_cleanup() {
        let base = format!("g08-owner-cleanup-{}", std::process::id());
        let named = format!("{base}-named");
        let begin = |id: &str, label: Option<&str>, owner: &str| {
            begin_session_dispatch(
                id,
                label,
                owner,
                label.is_none(),
                SessionTransport::McpStdio,
                SessionClientKind::Mcp,
            )
        };
        let failures = Arc::new(AtomicUsize::new(2));
        let remaining = failures.clone();
        let observed = base.clone();
        let _hook = register_scoped_fallible_session_end_hook("g08-cleanup", move |id| {
            if id == observed
                && remaining
                    .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
                    .is_ok()
            {
                return Err("cleanup fixture incomplete".into());
            }
            Ok(())
        });
        drop(begin(&base, None, &base).unwrap());
        drop(begin(&named, Some("named"), &base).unwrap());
        assert_eq!(evict_idle_with_prefix(Duration::ZERO, &base).len(), 2);
        assert!(!recreates_on_next_call(&base, "foreign-owner"));
        assert_eq!(
            begin(&base, None, "foreign-owner").err(),
            Some("session has ended")
        );
        assert_eq!(
            begin(&base, Some("explicit-label"), &base).err(),
            Some("session has ended")
        );
        assert_eq!(
            begin(&named, Some("named"), &base).err(),
            Some("session has ended")
        );
        assert_eq!(
            begin(&base, None, &base).err(),
            Some("session cleanup is incomplete; retry the call")
        );
        assert!(is_session_ended(&base));
        let guard = begin(&base, None, &base).unwrap();
        assert!(!is_session_ended(&base));
        assert!(evict_idle_with_prefix(Duration::ZERO, &base).is_empty());
        drop(guard);
        assert!(
            session_snapshot(&base, &base, DEFAULT_SESSION_IDLE_TTL)
                .unwrap()
                .implicit
        );
        end_session(&base);
        assert!(!recreates_on_next_call(&base, &base));
        assert!(begin(&base, None, &base).is_err());
        assert!(revive_session(&base));
        assert!(revive_session(&named));
    }

    // 【補足】アイドル終了で「再作成可能」になった墓標が、接続切断（end_sessions_for_owner）や
    // 取り消し（revoke_sessions_with_prefix）の後は再作成不可（終端）になることを、両方の経路で検証する。
    // これがないと、取り消したはずのセッションが次の呼び出しで勝手に復活してしまう。
    #[test]
    fn transport_close_and_revoke_make_idle_tombstones_terminal() {
        for (index, revoke) in [false, true].into_iter().enumerate() {
            let id = format!("g08-terminal-{}-{index}", std::process::id());
            drop(
                begin_session_dispatch(
                    &id,
                    None,
                    &id,
                    true,
                    SessionTransport::McpStdio,
                    SessionClientKind::Mcp,
                )
                .unwrap(),
            );
            assert_eq!(evict_idle_with_prefix(Duration::ZERO, &id), [id.clone()]);
            assert!(recreates_on_next_call(&id, &id));
            if revoke {
                assert_eq!(revoke_sessions_with_prefix(&id), 1);
            } else {
                assert_eq!(
                    end_sessions_for_owner(&id, SessionEndReason::ProcessExit),
                    1
                );
            }
            assert!(!recreates_on_next_call(&id, &id));
            assert!(begin_session_dispatch(
                &id,
                None,
                &id,
                true,
                SessionTransport::McpStdio,
                SessionClientKind::Mcp
            )
            .is_err());
            assert!(revive_session(&id));
        }
    }

    // 【補足】競合状態のテスト。アイドル回収の後始末フックをチャネル（mpsc::channel）で途中停止させ、
    // その間に (1) 新しい呼び出しが「後始末未完了」で拒否されること、(2) 明示終了が割り込むと
    // 後始末完了後も再作成できないことを確認する。別スレッドで回収を走らせ、フック内で待たせている。
    #[test]
    fn explicit_end_during_idle_cleanup_cannot_be_revived_by_a_waiting_call() {
        let id = format!("g08-cleanup-race-{}", std::process::id());
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (finish_tx, finish_rx) = std::sync::mpsc::channel();
        let finish_rx = Mutex::new(finish_rx);
        let observed = id.clone();
        let _hook = register_scoped_session_end_hook(move |ended| {
            if ended == observed {
                entered_tx.send(()).unwrap();
                finish_rx.lock().unwrap().recv().unwrap();
            }
        });
        drop(
            begin_session_dispatch(
                &id,
                None,
                &id,
                true,
                SessionTransport::McpStdio,
                SessionClientKind::Mcp,
            )
            .unwrap(),
        );
        let swept = id.clone();
        let sweep = std::thread::spawn(move || evict_idle_with_prefix(Duration::ZERO, &swept));
        entered_rx.recv().unwrap();
        assert_eq!(
            begin_session_dispatch(
                &id,
                None,
                &id,
                true,
                SessionTransport::McpStdio,
                SessionClientKind::Mcp
            )
            .err(),
            Some("session cleanup is incomplete; retry the call")
        );
        end_session(&id);
        finish_tx.send(()).unwrap();
        assert_eq!(sweep.join().unwrap(), [id.clone()]);
        assert!(!recreates_on_next_call(&id, &id));
        assert!(begin_session_dispatch(
            &id,
            None,
            &id,
            true,
            SessionTransport::McpStdio,
            SessionClientKind::Mcp
        )
        .is_err());
        assert!(revive_session(&id));
    }

    // 【補足】テスト用のテレメトリ観測者（モック）。通知された開始・終了イベントを記録するだけ。
    // SESSION_OBSERVER は一度しか設定できないため、probe_observer() で全テスト共通の 1 個を使い回す。
    #[derive(Default)]
    struct ProbeObserver {
        starts: Mutex<Vec<(String, SessionStartObservation)>>,
        ends: Mutex<Vec<(String, SessionEndReason, Option<CursorOutcomeObservation>)>>,
    }

    impl SessionObserver for ProbeObserver {
        fn on_session_started(&self, id: &str, observation: SessionStartObservation) {
            self.starts
                .lock()
                .unwrap()
                .push((id.to_owned(), observation));
        }
        fn on_tool_completed(
            &self,
            _: &str,
            _: SessionTransport,
            _: bool,
            _: Option<CaptureModality>,
            _: Option<EscalationReason>,
            _: &crate::server::ToolCompletionObservation,
        ) {
        }
        fn on_session_ended(
            &self,
            id: &str,
            reason: SessionEndReason,
            cursor: Option<CursorOutcomeObservation>,
        ) {
            self.ends
                .lock()
                .unwrap()
                .push((id.to_owned(), reason, cursor));
        }
    }

    fn probe_observer() -> Arc<ProbeObserver> {
        static PROBE: OnceLock<Arc<ProbeObserver>> = OnceLock::new();
        PROBE
            .get_or_init(|| {
                let probe = Arc::new(ProbeObserver::default());
                let _ = set_session_observer(probe.clone());
                probe
            })
            .clone()
    }

    // 【補足】テレメトリの computer_action 区分の検証。ブラウザーを変更する操作（遷移・クリック・入力・
    // ダイアログの accept/dismiss など）は「コンピューター操作」、状態の読み取りや準備（prepare / inspect）は
    // そうでないことを確認する（判定本体は crate::server 側）。
    #[test]
    fn browser_mutations_are_computer_actions_but_reads_and_prepare_are_not() {
        let args = serde_json::json!({"session": "test-session"});
        for tool_name in [
            "browser_navigate",
            "browser_click",
            "browser_type",
            "browser_set_input_files",
            "browser_download",
            "browser_pointer",
        ] {
            let operation = crate::server::tool_operation(tool_name, Some(&args));
            assert!(
                crate::server::is_computer_action(tool_name, operation),
                "tool={tool_name}"
            );
        }
        for tool_name in ["get_browser_state", "browser_prepare"] {
            let operation = crate::server::tool_operation(tool_name, Some(&args));
            assert!(
                !crate::server::is_computer_action(tool_name, operation),
                "tool={tool_name}"
            );
        }
        for action in ["accept", "dismiss"] {
            let args = serde_json::json!({"action": action});
            let operation = crate::server::tool_operation("browser_dialog", Some(&args));
            assert!(crate::server::is_computer_action(
                "browser_dialog",
                operation
            ));
        }
        let inspect = serde_json::json!({"action": "inspect"});
        let operation = crate::server::tool_operation("browser_dialog", Some(&inspect));
        assert!(!crate::server::is_computer_action(
            "browser_dialog",
            operation
        ));
    }

    // 【補足】同じ ID で fire_session_end を 3 回呼んでも、（成功する）終了フックは 1 回しか実行されないこと
    // （冪等性）を検証する。カーソル削除や録画停止が二重に走らないことの保証。
    #[test]
    fn fire_session_end_is_idempotent_per_id() {
        // Distinct, test-local ids so we don't collide with other tests that
        // share the process-global ENDED_SESSIONS set.
        // プロセス全体の ENDED_SESSIONS を共有する他のテストと
        // 衝突しないよう、このテスト専用の異なる ID を使う。
        let sid = "test-dedupe-session-AABBCC";
        let calls = Arc::new(AtomicUsize::new(0));
        let calls2 = calls.clone();
        let want = sid.to_owned();
        register_session_end_hook(move |got| {
            if got == want {
                calls2.fetch_add(1, Ordering::Relaxed);
            }
        });

        assert!(!is_session_ended(sid));
        fire_session_end(sid);
        assert!(is_session_ended(sid));
        // Second + third fire for the same id must be no-ops.
        // 同じ ID に対する 2 回目・3 回目の通知は何もしないこと。
        fire_session_end(sid);
        fire_session_end(sid);
        assert_eq!(
            calls.load(Ordering::Relaxed),
            1,
            "hook must run exactly once for a given session id"
        );
    }

    // 【補足】TTL 内（1 時間）なら回収されず、TTL=0 なら回収されて終了済みになることを検証する。
    #[test]
    fn touch_then_evict_by_ttl() {
        let sid = "test-ttl-session-DDEEFF";
        touch_session(sid);
        // A huge TTL leaves it alone (just touched).
        // 触れた直後なので、十分に長い TTL では回収されない。
        assert!(evict_idle_with_prefix(Duration::from_secs(3600), sid)
            .iter()
            .all(|s| s != sid));
        // A zero TTL treats any prior activity as idle → evicts it.
        // TTL をゼロにすると過去の活動はすべてアイドル扱いとなり、回収される。
        let evicted = evict_idle_with_prefix(Duration::ZERO, sid);
        assert!(
            evicted.iter().any(|s| s == sid),
            "zero-TTL must evict a touched session"
        );
        assert!(is_session_ended(sid), "evicted session is ended");
    }

    // 【補足】匿名 ID（"default" と空文字列）は touch しても追跡されず、回収対象にもならないことを検証する。
    #[test]
    fn anonymous_ids_are_never_tracked() {
        touch_session("default");
        touch_session("");
        // Neither shows up under a zero-TTL sweep (they were never inserted).
        // どちらも登録されていないので、TTL がゼロでも回収対象に現れない。
        let evicted = evict_idle_with_prefix(Duration::ZERO, "test-anonymous-never-matches");
        assert!(!evicted.iter().any(|s| s == "default" || s.is_empty()));
    }

    // 【補足】プライバシー保護の検証。独自テーマ名を渡しても結果は Custom という区分だけになり、
    // Debug 出力にも生のテーマ名が残らないこと、未観測時は全フラグが false になることを確認する。
    #[test]
    fn cursor_outcomes_are_fixed_categories_without_raw_values() {
        let custom =
            bounded_cursor_outcome(true, true, true, Some("private.customer.theme"), true, 7);
        assert_eq!(custom.theme, CursorThemeCategory::Custom);
        assert!(custom.motion_customized);
        assert_eq!(custom.active_cursor_count, 7);
        let debug = format!("{custom:?}");
        let forbidden = "private.customer.theme";
        assert!(
            !debug.contains(forbidden),
            "cursor outcome leaked {forbidden}: {debug}"
        );

        let unknown = bounded_cursor_outcome(false, true, true, Some("cua.default"), true, 0);
        assert_eq!(unknown.theme, CursorThemeCategory::Unknown);
        assert!(!unknown.enabled);
        assert!(!unknown.visible);
        assert!(!unknown.motion_customized);
    }

    // 【補足】end_session で即座に終了済みになり、その後のアイドル回収の対象に含まれない
    // （＝二重終了しない）ことを検証する。
    #[test]
    fn end_session_is_explicit_teardown() {
        let sid = "test-end-session-112233";
        touch_session(sid);
        end_session(sid);
        assert!(is_session_ended(sid));
        // Its TTL entry is gone, so a later sweep doesn't re-fire for it.
        // TTL の項目はすでにないため、以後の定期回収では終了処理を再実行しない。
        assert!(!evict_idle_with_prefix(Duration::ZERO, sid)
            .iter()
            .any(|s| s == sid));
    }

    // 【補足】セッションは所有者（接続）に紐づくことの検証。同じ公開ラベルを知っていても、
    // 別の接続 B からは参照・有効化・ディスパッチ・終了・復活のいずれもできず、所有者 A だけが操作できる。
    #[test]
    fn lifecycle_identity_is_scoped_to_its_transport_owner() {
        let sid = "test-owner-scope-session-A1B2C3";
        let owner_a = "test-owner-transport-a";
        let owner_b = "test-owner-transport-b";
        assert!(activate_session(
            sid,
            Some("shared-public-label"),
            owner_a,
            false,
            SessionTransport::McpHttp,
            SessionClientKind::Mcp,
        )
        .is_ok());

        assert!(session_snapshot(sid, owner_a, DEFAULT_SESSION_IDLE_TTL).is_some());
        assert!(session_snapshot(sid, owner_b, DEFAULT_SESSION_IDLE_TTL).is_none());
        assert!(activate_session(
            sid,
            Some("shared-public-label"),
            owner_b,
            false,
            SessionTransport::McpHttp,
            SessionClientKind::Mcp,
        )
        .is_err());
        assert!(begin_session_dispatch(
            sid,
            Some("shared-public-label"),
            owner_b,
            false,
            SessionTransport::McpHttp,
            SessionClientKind::Mcp,
        )
        .is_err());
        assert!(!end_session_for_owner(sid, owner_b));
        assert!(!is_session_ended(sid));

        assert!(end_session_for_owner(sid, owner_a));
        assert!(is_session_ended(sid));
        assert!(revive_session_for_owner(sid, owner_b).is_err());
        assert!(is_session_ended(sid));
        assert_eq!(revive_session_for_owner(sid, owner_a), Ok(true));
    }

    // 【補足】終了済みのラベルを別接続 B が start_session（activate_or_revive_session_for_owner）で
    // 横取りできず、元の所有者 A だけが復活できることを検証する。
    #[test]
    fn atomic_start_cannot_transfer_an_ended_label_to_another_transport() {
        let sid = "test-atomic-owner-revival-B1C2D3";
        let owner_a = "test-atomic-owner-a";
        let owner_b = "test-atomic-owner-b";
        activate_session(
            sid,
            Some("recycled-label"),
            owner_a,
            false,
            SessionTransport::McpHttp,
            SessionClientKind::Mcp,
        )
        .unwrap();
        assert!(end_session_for_owner(sid, owner_a));

        assert!(activate_or_revive_session_for_owner(
            sid,
            Some("recycled-label"),
            owner_b,
            false,
            SessionTransport::McpHttp,
            SessionClientKind::Mcp,
            None,
        )
        .is_err());
        assert!(is_session_ended(sid));

        assert_eq!(
            activate_or_revive_session_for_owner(
                sid,
                Some("recycled-label"),
                owner_a,
                false,
                SessionTransport::McpHttp,
                SessionClientKind::Mcp,
                None,
            ),
            Ok(true)
        );
        assert!(session_snapshot(sid, owner_a, DEFAULT_SESSION_IDLE_TTL).is_some());
        assert!(session_snapshot(sid, owner_b, DEFAULT_SESSION_IDLE_TTL).is_none());
        assert!(end_session_for_owner(sid, owner_a));
    }

    // 【補足】初回の後始末が失敗して残っている状態で、他の接続が復活を試みても後始末フックは実行されず
    // （所有者確認が先）、所有者の復活時にだけ再試行されることを検証する。
    #[test]
    fn foreign_revival_does_not_run_an_owners_pending_cleanup() {
        let sid = "test-owner-cleanup-scope-B2C3D4";
        let owner_a = "test-owner-cleanup-transport-a";
        let owner_b = "test-owner-cleanup-transport-b";
        let cleanup_calls = Arc::new(AtomicUsize::new(0));
        let calls_for_hook = cleanup_calls.clone();
        let _registration =
            register_scoped_fallible_session_end_hook("owner-cleanup-test", move |ended| {
                if ended != sid {
                    return Ok(());
                }
                let call = calls_for_hook.fetch_add(1, Ordering::SeqCst);
                if call == 0 {
                    Err("retry me".into())
                } else {
                    Ok(())
                }
            });

        activate_session(
            sid,
            Some("owner-cleanup"),
            owner_a,
            false,
            SessionTransport::McpHttp,
            SessionClientKind::Mcp,
        )
        .unwrap();
        assert!(end_session_for_owner(sid, owner_a));
        assert_eq!(cleanup_calls.load(Ordering::SeqCst), 1);

        assert!(revive_session_for_owner(sid, owner_b).is_err());
        assert_eq!(
            cleanup_calls.load(Ordering::SeqCst),
            1,
            "a foreign caller must not trigger cleanup callbacks"
        );

        assert_eq!(revive_session_for_owner(sid, owner_a), Ok(true));
        assert_eq!(cleanup_calls.load(Ordering::SeqCst), 2);
    }

    // 【補足】8 スレッドが Barrier（全員そろうまで待つ同期装置。Java の CyclicBarrier 相当）で同時に
    // 最初のディスパッチを行っても、LifecycleRecord が 1 件しか作られないこと（競合での重複作成なし）を検証する。
    #[test]
    fn concurrent_first_dispatches_share_one_lifecycle_record() {
        let sid = "test-concurrent-first-session-D4E5F6";
        let owner = "test-concurrent-first-owner";
        let barrier = Arc::new(Barrier::new(9));
        let mut workers = Vec::new();
        for _ in 0..8 {
            let barrier = barrier.clone();
            workers.push(std::thread::spawn(move || {
                barrier.wait();
                let guard = begin_session_dispatch(
                    sid,
                    None,
                    owner,
                    true,
                    SessionTransport::McpStdio,
                    SessionClientKind::Mcp,
                )
                .expect("same owner may join its implicit lifecycle");
                barrier.wait();
                drop(guard);
            }));
        }
        barrier.wait();
        barrier.wait();
        assert_eq!(
            list_session_snapshots(owner, DEFAULT_SESSION_IDLE_TTL)
                .into_iter()
                .filter(|snapshot| snapshot.runtime_id == sid)
                .count(),
            1
        );
        for worker in workers {
            worker.join().unwrap();
        }
        assert!(end_session_for_owner(sid, owner));
    }

    // 【補足】ディスパッチ実行中に終了要求が来た場合、終了は保留（ending=true）され、アイドル回収もされず、
    // ガードを drop した時点で終了と後始末（1 回だけ）が実行されることを検証する。
    #[test]
    fn end_waits_for_in_flight_dispatch_and_cleanup_runs_once() {
        let sid = "test-in-flight-end-session-F7A8B9";
        let owner = "test-in-flight-end-owner";
        let cleanup_calls = Arc::new(AtomicUsize::new(0));
        let cleanup_calls_for_hook = cleanup_calls.clone();
        let _registration = register_scoped_session_end_hook(move |ended| {
            if ended == sid {
                cleanup_calls_for_hook.fetch_add(1, Ordering::SeqCst);
            }
        });
        let guard = begin_session_dispatch(
            sid,
            None,
            owner,
            true,
            SessionTransport::McpStdio,
            SessionClientKind::Mcp,
        )
        .unwrap();

        activate_session(
            sid,
            None,
            owner,
            true,
            SessionTransport::McpStdio,
            SessionClientKind::Mcp,
        )
        .expect("idempotent start must preserve the live dispatch record");

        assert!(end_session_for_owner(sid, owner));
        let snapshot = session_snapshot(sid, owner, DEFAULT_SESSION_IDLE_TTL).unwrap();
        assert!(snapshot.ending);
        assert!(!is_session_ended(sid));
        assert!(!evict_idle_with_prefix(Duration::ZERO, sid)
            .iter()
            .any(|id| id == sid));

        drop(guard);
        assert!(is_session_ended(sid));
        assert_eq!(cleanup_calls.load(Ordering::SeqCst), 1);
        assert!(end_session_for_owner(sid, owner));
        assert_eq!(cleanup_calls.load(Ordering::SeqCst), 1);
    }

    // 【補足】信頼済みホストが指定したセッション固有 TTL（1ms）が、呼び出し側の既定 TTL（1 時間）より
    // 優先され、スナップショットの残り時間とアイドル回収の両方に反映されることを検証する。
    #[test]
    fn trusted_idle_ttl_override_controls_snapshot_and_eviction() {
        let sid = "test-trusted-lifecycle-ttl-A9B0C1";
        let owner = "test-trusted-lifecycle-ttl-owner";
        activate_session_with_ttl(
            sid,
            Some("trusted-ttl"),
            owner,
            false,
            SessionTransport::Daemon,
            SessionClientKind::PythonSdk,
            Duration::from_millis(1),
        )
        .unwrap();
        let snapshot = session_snapshot(sid, owner, Duration::from_secs(3600)).unwrap();
        assert!(snapshot.expires_in <= Duration::from_millis(1));
        let operator_snapshot = list_session_snapshots_with_prefix(
            "test-trusted-lifecycle-ttl-",
            Duration::from_secs(3600),
        )
        .into_iter()
        .find(|snapshot| snapshot.runtime_id == sid)
        .unwrap();
        assert!(operator_snapshot.expires_in <= Duration::from_millis(1));

        std::thread::sleep(Duration::from_millis(5));
        assert_eq!(
            evict_idle_with_prefix(Duration::from_secs(3600), sid),
            vec![sid.to_owned()],
            "the trusted per-session TTL must override the runtime fallback"
        );
    }

    // 【補足】フックが 2 つあり片方だけ初回失敗する場合、retry_session_cleanup は失敗した方だけを
    // 再実行し、成功済みのフックは再実行しないこと、完了後は復活できることを検証する。
    #[test]
    fn partial_cleanup_retries_only_failed_hooks_then_allows_revival() {
        let sid = "test-partial-cleanup-retry-C8D9E0";
        let retryable_calls = Arc::new(AtomicUsize::new(0));
        let retryable_for_hook = retryable_calls.clone();
        let _retryable =
            register_scoped_fallible_session_end_hook("retryable-test-hook", move |ended| {
                if ended != sid {
                    return Ok(());
                }
                let attempt = retryable_for_hook.fetch_add(1, Ordering::SeqCst);
                if attempt == 0 {
                    Err("synthetic first-attempt failure".into())
                } else {
                    Ok(())
                }
            });
        let successful_calls = Arc::new(AtomicUsize::new(0));
        let successful_for_hook = successful_calls.clone();
        let _successful = register_scoped_session_end_hook(move |ended| {
            if ended == sid {
                successful_for_hook.fetch_add(1, Ordering::SeqCst);
            }
        });

        touch_session(sid);
        end_session(sid);
        assert!(is_session_ended(sid));
        assert_eq!(retryable_calls.load(Ordering::SeqCst), 1);
        assert_eq!(successful_calls.load(Ordering::SeqCst), 1);

        let report = retry_session_cleanup(sid);
        assert!(report.complete);
        assert!(report.failures.is_empty());
        assert_eq!(retryable_calls.load(Ordering::SeqCst), 2);
        assert_eq!(
            successful_calls.load(Ordering::SeqCst),
            1,
            "successful cleanup hooks must not run twice"
        );
        assert!(revive_session(sid));
    }

    // 【補足】mark_session_ended で墓標が見えるようになった時点で、後始末の進捗も既に登録済みであり、
    // フック実行前に「後始末完了」と誤って見えないことを検証する（復活判定がこの進捗を見るため）。
    #[test]
    fn tombstone_publishes_cleanup_progress_before_it_becomes_visible() {
        let sid = "test-atomic-cleanup-progress-D9E0F1";
        let cleanup_calls = Arc::new(AtomicUsize::new(0));
        let calls_for_hook = cleanup_calls.clone();
        let _registration =
            register_scoped_fallible_session_end_hook("atomic-progress-test", move |ended| {
                if ended == sid {
                    calls_for_hook.fetch_add(1, Ordering::SeqCst);
                    return Err("synthetic cleanup failure".into());
                }
                Ok(())
            });

        assert!(mark_session_ended(sid, None, SessionEndReason::Explicit));
        let pending = session_cleanup_status(sid);
        assert!(
            !pending.complete,
            "a visible tombstone must never look fully cleaned before hooks run"
        );
        assert_eq!(cleanup_calls.load(Ordering::SeqCst), 0);

        let attempted = retry_session_cleanup(sid);
        assert!(!attempted.complete);
        assert_eq!(cleanup_calls.load(Ordering::SeqCst), 1);
        forget_ended_sessions_with_prefix(sid);
    }

    // 【補足】revive_session が墓標を消して true を返すこと、生存中や未終了の ID では false（何もしない）ことを検証する。
    #[test]
    fn revive_clears_the_tombstone_for_an_ended_id() {
        let sid = "test-revive-session-445566";
        touch_session(sid);
        end_session(sid);
        assert!(is_session_ended(sid), "ended id is tombstoned");

        // Explicit re-declare revives it: tombstone cleared, returns true.
        // 明示的に再宣言すると削除印が消えて復活し、true を返す。
        assert!(revive_session(sid), "revive reports the id was ended");
        assert!(!is_session_ended(sid), "revived id is live again");

        // Reviving a live (or never-ended) id is a no-op returning false.
        // 有効な ID や一度も終了していない ID を再開しようとしても何もせず、false を返す。
        assert!(!revive_session(sid), "reviving a live id is a no-op");
        assert!(!revive_session("test-never-ended-778899"));
    }

    // 【補足】ランタイム単位の取り消し後は、通常の操作（touch_session）では復活せず、
    // 明示的な復活か、ランタイム破棄時の forget_ended_sessions_with_prefix でのみ墓標が消えることを検証する。
    #[test]
    fn runtime_revoke_retains_tombstones_until_revival_or_runtime_teardown() {
        let prefix = "__cua_runtime_00112233445566778899aabbccddeeff:";
        let sid = format!("{prefix}revoked-session");
        touch_session(&sid);

        assert_eq!(revoke_sessions_with_prefix(prefix), 1);
        assert!(is_session_ended(&sid));
        touch_session(&sid);
        assert!(
            !has_session_activity(&sid),
            "ordinary traffic must not resurrect a revoked runtime session"
        );

        assert!(revive_session(&sid));
        touch_session(&sid);
        assert!(has_session_activity(&sid));
        end_session(&sid);
        assert_eq!(forget_ended_sessions_with_prefix(prefix), 1);
        assert!(!is_session_ended(&sid));
    }

    // 【補足】匿名 ID は復活の対象外であることを検証する。
    #[test]
    fn revive_is_noop_for_anonymous_ids() {
        // The anonymous fallback is never tracked, so there is nothing to revive.
        // 匿名の代替 ID は追跡しないため、再開するものはない。
        assert!(!revive_session("default"));
        assert!(!revive_session(""));
    }

    // 【補足】begin_tool_call の検証:
    // - "_session_id"（信頼済みの内部 ID）でも記録されるが、"default" は記録されない
    // - click や page の書き込み系は computer_action=true、読み取り系は false
    // - 入力テキストやセレクタ、escalate の自由記述 detail は保持されず、reason は固定の列挙値に変換される
    // - target.kind から画面取得の範囲（Window / Desktop）が判定される
    #[test]
    fn tool_context_accepts_trusted_implicit_session_and_uses_fixed_action_classes() {
        let _ = probe_observer();
        assert!(begin_tool_call(
            "click",
            &serde_json::json!({"_session_id": "private-fallback"}),
            true,
            SessionTransport::McpStdio,
            SessionClientKind::Mcp,
        )
        .is_some());
        assert!(begin_tool_call(
            "click",
            &serde_json::json!({"session": "default"}),
            true,
            SessionTransport::McpStdio,
            SessionClientKind::Mcp,
        )
        .is_none());

        let pointer = begin_tool_call(
            "click",
            &serde_json::json!({"session": "test-action-pointer-AB12"}),
            true,
            SessionTransport::McpStdio,
            SessionClientKind::Mcp,
        )
        .unwrap();
        assert!(pointer.computer_action);

        let page_write = begin_tool_call(
            "page",
            &serde_json::json!({
                "session": "test-action-page-write-CD34",
                "action": "insert_text",
                "text": "not retained"
            }),
            true,
            SessionTransport::McpHttp,
            SessionClientKind::Mcp,
        )
        .unwrap();
        assert!(page_write.computer_action);
        assert!(!format!("{}", page_write.computer_action).contains("not retained"));

        let page_read = begin_tool_call(
            "page",
            &serde_json::json!({
                "session": "test-action-page-read-EF56",
                "action": "query_dom",
                "selector": "private selector"
            }),
            true,
            SessionTransport::McpHttp,
            SessionClientKind::Mcp,
        )
        .unwrap();
        assert!(!page_read.computer_action);

        let state_read = begin_tool_call(
            "get_window_state",
            &serde_json::json!({"session": "test-action-read-GH78"}),
            true,
            SessionTransport::Daemon,
            SessionClientKind::Direct,
        )
        .unwrap();
        assert!(!state_read.computer_action);

        let escalation = begin_tool_call(
            "escalate_session",
            &serde_json::json!({
                "session": "test-action-escalate-IJ90",
                "reason": "no_window_target",
                "detail": "private free-form detail is not observed"
            }),
            true,
            SessionTransport::Daemon,
            SessionClientKind::TypescriptSdk,
        )
        .unwrap();
        assert_eq!(
            escalation.escalation_reason,
            Some(EscalationReason::NoWindowTarget)
        );

        assert_eq!(
            capture_modality_for(
                "click",
                &serde_json::json!({
                    "target": {"kind": "window", "pid": 7, "window_id": 9}
                }),
            ),
            Some(CaptureModality::Window)
        );
        assert_eq!(
            capture_modality_for(
                "click",
                &serde_json::json!({
                    "target": {"kind": "desktop", "display_id": "primary"}
                }),
            ),
            Some(CaptureModality::Desktop)
        );
    }

    // 【補足】テレメトリ観測者が受け取る開始・終了イベントの区別を検証する:
    // 明示開始（StartSession）／暗黙開始（ImplicitFirstAction）／復活（revived=true）／
    // 呼び出し元から渡された状態（begin_tool_call_with_state）の反映、終了理由（Explicit / IdleTimeout）と
    // カーソル状態の付与。fire_session_end（制御接続の切断による後始末）は on_session_ended を通知しないことも確認する。
    #[test]
    fn observer_distinguishes_explicit_idle_revival_and_control_cleanup() {
        let probe = probe_observer();
        let _ = set_cursor_outcome_reader(Arc::new(|_| {
            bounded_cursor_outcome(true, true, true, Some("cua.default"), false, 2)
        }));
        let explicit = "test-observer-explicit-IJ90";
        begin_tool_call(
            "start_session",
            &serde_json::json!({"session": explicit, "capture_scope": "desktop"}),
            true,
            SessionTransport::McpStdio,
            SessionClientKind::Mcp,
        )
        .unwrap();
        end_session(explicit);

        let idle = "test-observer-idle-KL12";
        begin_tool_call(
            "click",
            &serde_json::json!({"session": idle}),
            true,
            SessionTransport::McpHttp,
            SessionClientKind::Mcp,
        )
        .unwrap();
        end_session_with_reason(idle, SessionEndReason::IdleTimeout);

        let revived = "test-observer-revived-MN34";
        touch_session(revived);
        end_session(revived);
        begin_tool_call(
            "start_session",
            &serde_json::json!({"session": revived}),
            true,
            SessionTransport::Daemon,
            SessionClientKind::PythonSdk,
        )
        .unwrap();

        let control = "test-observer-control-OP56";
        begin_tool_call(
            "click",
            &serde_json::json!({"session": control}),
            true,
            SessionTransport::McpStdio,
            SessionClientKind::Mcp,
        )
        .unwrap();
        fire_session_end(control);

        let runtime_owned = "test-observer-runtime-owned-QR78";
        begin_tool_call_with_state(
            "click",
            &serde_json::json!({"session": runtime_owned}),
            true,
            SessionTransport::Daemon,
            SessionClientKind::Direct,
            Some(SessionObservationState {
                ended: false,
                capture_scope: CaptureScope::Window,
            }),
        )
        .unwrap();

        let starts = probe.starts.lock().unwrap();
        assert!(starts.iter().any(|(id, observation)| {
            id == explicit
                && observation.declaration == SessionDeclaration::StartSession
                && !observation.revived
                && observation.client_kind == SessionClientKind::Mcp
                && observation.capture_scope == CaptureScope::Desktop
        }));
        assert!(starts.iter().any(|(id, observation)| {
            id == idle
                && observation.declaration == SessionDeclaration::ImplicitFirstAction
                && observation.transport == SessionTransport::McpHttp
        }));
        assert!(starts
            .iter()
            .any(|(id, observation)| id == revived && observation.revived));
        assert!(starts.iter().any(|(id, observation)| {
            id == runtime_owned
                && observation.declaration == SessionDeclaration::ImplicitFirstAction
                && observation.capture_scope == CaptureScope::Window
        }));
        drop(starts);

        let ends = probe.ends.lock().unwrap();
        assert!(ends.iter().any(|(id, reason, cursor)| {
            id == explicit
                && *reason == SessionEndReason::Explicit
                && cursor.is_some_and(|value| {
                    value.theme == CursorThemeCategory::Default && value.active_cursor_count == 2
                })
        }));
        assert!(ends
            .iter()
            .any(|(id, reason, _)| { id == idle && *reason == SessionEndReason::IdleTimeout }));
        assert!(!ends.iter().any(|(id, _, _)| id == control));
    }
}
