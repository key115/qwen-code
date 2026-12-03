//! Platform-independent recording / replay tools.
//!
//! Registered on all platforms via `ToolRegistry::register_recording_tools()`.
//!
//! - `start_recording`     — enable trajectory recording to disk (+ optional video)
//! - `stop_recording`      — disable trajectory recording, finalize video
//! - `get_recording_state` — query current recording state
//! - `replay_trajectory`   — replay a previously recorded trajectory
//!
//! Renamed from the older `set_recording(enabled: bool)` toggle in
//! `02f1f033..` — see `JOURNAL_VIDEO.md` for rationale. The split makes
//! the verbs match the CLI subcommand names (`cua-driver recording start|
//! stop|status`) and removes the "is this a setting write?" ambiguity of
//! the old `set_*` name.
//!
//! 操作履歴の記録・再生に使う、プラットフォーム共通のツール。
//!
//! `ToolRegistry::register_recording_tools()` を通じて全プラットフォームで登録する。
//!
//! - `start_recording` はディスクへの操作履歴の記録を開始する。必要なら映像も録る。
//! - `stop_recording` は履歴の記録を停止し、映像ファイルを確定する。
//! - `get_recording_state` は現在の記録状態を問い合わせる。
//! - `replay_trajectory` は以前に記録した操作履歴を再生する。
//!
//! `02f1f033..` で従来の切り替え式の `set_recording(enabled: bool)`
//! から名称を変更した。理由は `JOURNAL_VIDEO.md` を
//! 参照。操作を分けると CLI のサブコマンド
//! （`cua-driver recording start| stop|status`）と動詞が揃い、
//! 従来の `set_*` が設定の書き込みなのか分かりにくい問題も解消する。

// 【補足】このファイルの役割: AI エージェント（MCP クライアント）や CLI から呼ばれる
// 録画関連の「ツール」（Tool Calling で呼び出せる機能単位）を定義する。
// 各ツールは `tool.rs` の `Tool` トレイト（Java のインターフェースに相当）を実装し、
// `def()` でツール名・説明文・入力 JSON Schema を返し、`invoke()` で実処理を行う。
// 実際の録画状態の管理は `recording.rs` の `RecordingSession` に委譲しており、
// ここは「引数の検証 → RecordingSession の呼び出し → 結果テキストと構造化 JSON の整形」を担う。
// 登録は `tool.rs` の `ToolRegistry::register_recording_tools()` が行う
// （ここにある install_ffmpeg を含めて 5 個）。

use std::sync::{Arc, Mutex, OnceLock, Weak};

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::{
    protocol::ToolResult,
    recording::{RecordingSession, RecordingState},
    tool::{Tool, ToolDef, ToolRegistry},
};

// 【補足】replay_trajectory ツールが「自分を登録しているレジストリ」を参照するための入れ物。
// レジストリ → ツール → レジストリ と強参照（Arc）で循環すると参照カウントが 0 にならず
// メモリが解放されないため、弱参照（Weak、Java の WeakReference に相当）で持つ。
// レジストリ生成直後は空で、`tool.rs` の `ToolRegistry::init_self_weak()` が後から中身を設定する。
pub type ReplayRegistrySlot = Arc<Mutex<Weak<ToolRegistry>>>;

// ── start_recording ──────────────────────────────────────────────────────────
// ── start_recording（録画を開始するツール） ──

pub struct StartRecordingTool {
    session: Arc<RecordingSession>,
}

impl StartRecordingTool {
    pub fn new(session: Arc<RecordingSession>) -> Self {
        Self { session }
    }
}

// 【補足】ツール定義（ToolDef）は不変なので、初回の def() 呼び出し時に 1 回だけ作って
// プロセス全体で共有する。`OnceLock` はスレッド安全な遅延初期化（Java の
// ダブルチェックロッキングによるシングルトンに相当）。以下の *_DEF も同じ目的。
static START_REC_DEF: OnceLock<ToolDef> = OnceLock::new();

#[async_trait]
impl Tool for StartRecordingTool {
    fn def(&self) -> &ToolDef {
        START_REC_DEF.get_or_init(|| ToolDef {
            name: "start_recording".into(),
            description: "Start trajectory recording for the calling session. Each action-tool \
                invocation (click, right_click, scroll, type_text, press_key, hotkey, \
                set_value) from that session writes a turn folder under `output_dir`. \
                Without `session`, calls on the same connection are recorded, including \
                named-session calls. Other connections and session lifecycle calls \
                (`start_session` / `end_session`) are not recorded. CLI recordings started \
                with `cua-driver recording start` are daemon-wide.\n\n\
                - `before_state.json` / `after_state.json` — application AX/UIA/AT-SPI \
                  state immediately before and after the action.\n\
                - `before.png` / `after.png` — target-window screenshots immediately \
                  before and after the action.\n\
                - `evidence.json` — capture status and a stable classification when an \
                  expected artifact could not be captured.\n\
                - `app_state.json` — post-action AX/UIA snapshot for the target pid.\n\
                - `screenshot.png` — compatibility alias of `after.png`.\n\
                - `action.json` — tool name, full input arguments, result summary, \
                  result-error flag, pid, click point (when applicable), ISO-8601 \
                  timestamp.\n\
                - `click.png` — for dispatched click-family actions only, `before.png` \
                  with a red marker at the click point. A call refused before target \
                  resolution is explicitly not applicable instead.\n\n\
                Turn folders are named `turn-00001/`, `turn-00002/`, etc.  Turn \
                numbering restarts at 1 each time recording is (re-)started.\n\n\
                **Video is off by default.** Pass `record_video: true` to also \
                capture the main display to `<output_dir>/recording.mp4` (H.264 / \
                30 fps) for the lifetime of the session. The recording is torn \
                down automatically when the MCP client disconnects.\n\n\
                **macOS uses native ScreenCaptureKit** (daemon-owned SCStream + \
                SCRecordingOutput) so video inherits the daemon's Screen \
                Recording grant — no extra TCC prompt, no ffmpeg subprocess. \
                Requires macOS 15.0+.\n\n\
                **Windows + Linux use an ffmpeg subprocess** (`gdigrab` / \
                `x11grab` + libx264). Requires ffmpeg on PATH (winget install \
                Gyan.FFmpeg / apt install ffmpeg); when ffmpeg is missing or \
                fails on startup the per-turn capture (screenshots + \
                action.json) still runs and the session's `last_error` field \
                carries the diagnostic.\n\n\
                State persists for the life of the daemon; a restart \
                resets to disabled with no on-disk state. Call `stop_recording` to \
                disable + finalize the mp4."
                .into(),
            input_schema: json!({
                "type": "object",
                "required": ["output_dir"],
                "properties": {
                    "output_dir": {
                        "type": "string",
                        "description": "Absolute or ~-rooted directory where turn folders \
                            and (when enabled) the video file are written."
                    },
                    "session": {
                        "type": "string",
                        "description": "Public session label to record. Omit to record calls on the authenticated connection."
                    },
                    "record_video": {
                        "type": "boolean",
                        "description": "Capture the main display to <output_dir>/recording.mp4. \
                            Default: false. Set to true to also capture the main \
                            display to recording.mp4 (otherwise only the per-turn \
                            screenshots + JSON are recorded). On macOS this uses native \
                            ScreenCaptureKit (no extra TCC prompt, macOS 15.0+); on \
                            Windows + Linux it requires ffmpeg on PATH."
                    }
                },
                "additionalProperties": false
            }),
            read_only: false,
            destructive: false,
            idempotent: true,
            open_world: false,
        })
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        use crate::tool_args::ArgsExt;
        let output_dir = args.opt_str("output_dir");
        if output_dir.as_deref().map(str::is_empty).unwrap_or(true) {
            return ToolResult::error("`output_dir` is required.");
        }
        let record_video = args.bool_or("record_video", false);
        // Use the trusted connection when no named lifecycle was selected.
        // CLI recording commands without either key remain daemon-wide.
        // 名前付きライフサイクルが選択されなければ信頼済みの接続を使う。
        // どちらのキーもない CLI の録画コマンドは引き続きデーモン全体に作用する。
        // 【補足】`_session_id` / `_transport_session_id` は利用者が渡す引数ではなく、
        // デーモン（`server.rs` など）が呼び出し元の接続・セッションを識別するために注入する内部キー。
        // owner が None のまま開始すると、どの接続の操作も記録する「デーモン全体」の録画になる。
        let owner = args
            .opt_str("_session_id")
            .or_else(|| args.opt_str("_transport_session_id"));

        match self.session.start(
            output_dir.as_deref().unwrap(),
            record_video,
            owner.as_deref(),
        ) {
            Ok(()) => {
                let state = self.session.current_state();
                // When the caller asked for video and it failed (e.g. macOS
                // ffmpeg TCC prompt deadlock), surface the actual error
                // prominently — the per-turn capture still runs, but the
                // caller deserves to know the mp4 won't materialize.
                // 映像を要求して失敗した場合（macOS の ffmpeg で TCC
                // プロンプトがデッドロックした場合など）は、実際の
                // エラーを目立つ形で示す。ターンごとのキャプチャは
                // 続くが、mp4 が生成されないことは呼び出し元に伝える。
                let video_failed = record_video && !state.video_active;
                let video_note = if record_video && state.video_active {
                    " (video → recording.mp4)".to_string()
                } else if video_failed {
                    let err = state.last_error.clone().unwrap_or_else(|| "unknown".into());
                    let hint = if crate::video_ffmpeg::find_ffmpeg().is_none() {
                        "\n\nffmpeg was not found. Call install_ffmpeg (then again with \
                         confirm=true) to install it, then restart recording."
                    } else {
                        ""
                    };
                    format!("\n\n⚠️ Video capture failed (per-turn JSON+screenshot still running):\n{err}{hint}")
                } else {
                    String::new()
                };
                let msg = format!(
                    "✅ Recording started -> {}{}",
                    state.output_dir.as_deref().unwrap_or("?"),
                    video_note
                );
                ToolResult::text(msg).with_structured(recording_state_json(&state))
            }
            Err(e) => ToolResult::error(format!("Failed to start recording: {e}")),
        }
    }
}

// ── stop_recording ───────────────────────────────────────────────────────────
// ── stop_recording（録画を停止するツール） ──

pub struct StopRecordingTool {
    session: Arc<RecordingSession>,
}

impl StopRecordingTool {
    pub fn new(session: Arc<RecordingSession>) -> Self {
        Self { session }
    }
}

static STOP_REC_DEF: OnceLock<ToolDef> = OnceLock::new();

#[async_trait]
impl Tool for StopRecordingTool {
    fn def(&self) -> &ToolDef {
        STOP_REC_DEF.get_or_init(|| ToolDef {
            name: "stop_recording".into(),
            description: "Stop trajectory recording. Disables further per-turn capture \
                and, when video was enabled, gracefully terminates the ffmpeg subprocess \
                so the mp4's moov atom is finalized (the file is playable). Calling \
                stop on an already-stopped session is a no-op. The response carries \
                `last_video_path` pointing at the finalized mp4 (when video was on).\n\n\
                A manual `stop_recording` is **unconditional** — it stops whatever \
                recording is active regardless of which session started it. \
                Ownership-scoped teardown (so one client disconnecting can't stop a \
                recording a later client started) is handled by the registry's \
                `session_end` lifecycle hook, not by this tool."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
            read_only: false,
            destructive: false,
            idempotent: true,
            open_world: false,
        })
    }

    async fn invoke(&self, _args: Value) -> ToolResult {
        // Manual stop is unconditional — `None` requester tears down whatever
        // recording is active. Session-scoped teardown is driven by the
        // registry-owned session-end hook, which calls `stop_owner(sid)`.
        // 手動停止は無条件。要求元が `None` なら実行中の記録を
        // すべて停止する。セッション単位での終了はレジストリの
        // セッション終了フックが `stop_owner(sid)` を呼んで行う。
        match self.session.stop_owner(None) {
            Ok(()) => {
                let state = self.session.current_state();
                let video_note = state
                    .last_video_path
                    .as_deref()
                    .map(|p| format!(" (video → {p})"))
                    .unwrap_or_default();
                ToolResult::text(format!("✅ Recording stopped.{video_note}"))
                    .with_structured(recording_state_json(&state))
            }
            Err(e) => ToolResult::error(format!("Failed to stop recording: {e}")),
        }
    }
}

// ── get_recording_state ───────────────────────────────────────────────────────
// ── get_recording_state（録画状態を返すツール） ──

pub struct GetRecordingStateTool {
    session: Arc<RecordingSession>,
}

impl GetRecordingStateTool {
    pub fn new(session: Arc<RecordingSession>) -> Self {
        Self { session }
    }
}

static GET_REC_DEF: OnceLock<ToolDef> = OnceLock::new();

#[async_trait]
impl Tool for GetRecordingStateTool {
    fn def(&self) -> &ToolDef {
        GET_REC_DEF.get_or_init(|| ToolDef {
            name: "get_recording_state".into(),
            // Description ported from Swift `GetRecordingStateTool.swift`.
            // Swift の `GetRecordingStateTool.swift` から移植した説明文。
            description: "Report the current trajectory recorder state: whether recording \
                is enabled, the output directory (when enabled), and the 1-based counter \
                for the next turn folder that will be written. Counter increments on every \
                recorded action tool call and resets to 1 each time recording is \
                (re-)enabled.\n\n\
                Pure read-only.".into(),
            input_schema: json!({ "type": "object", "properties": {}, "additionalProperties": false }),
            read_only: true,
            destructive: false,
            idempotent: true,
            open_world: false,
        })
    }

    async fn invoke(&self, _args: Value) -> ToolResult {
        let state = self.session.current_state();
        // Match Swift text format 1:1:
        //   "✅ recording: enabled output_dir=<path> next_turn=<N>"
        //   "✅ recording: disabled"
        // Swift と同じテキスト形式で出力する。
        let summary = if state.enabled {
            format!(
                "recording: enabled output_dir={} next_turn={}",
                state.output_dir.as_deref().unwrap_or("?"),
                state.next_turn
            )
        } else {
            "recording: disabled".to_owned()
        };
        ToolResult::text(format!("✅ {summary}")).with_structured(recording_state_json(&state))
    }
}

// ── replay_trajectory ─────────────────────────────────────────────────────────
// ── replay_trajectory（記録した操作を再実行するツール） ──

pub struct ReplayTrajectoryTool {
    registry: ReplayRegistrySlot,
}

impl ReplayTrajectoryTool {
    pub fn new(registry: ReplayRegistrySlot) -> Self {
        Self { registry }
    }
}

static REPLAY_DEF: OnceLock<ToolDef> = OnceLock::new();

#[async_trait]
impl Tool for ReplayTrajectoryTool {
    fn def(&self) -> &ToolDef {
        REPLAY_DEF.get_or_init(|| ToolDef {
            name: "replay_trajectory".into(),
            // Description ported from Swift `ReplayTrajectoryTool.swift`
            // with its caveats about element-indexed actions and recording-
            // during-replay semantics.
            // 説明文は Swift の `ReplayTrajectoryTool.swift` から
            // 移植した。要素インデックス指定の操作と、
            // 再生中に記録した場合の挙動に関する注意も含む。
            description: "Replay a recorded trajectory by re-invoking every turn's tool call \
                in lexical order. `dir` must point at a directory previously written by \
                `start_recording`. Each `turn-NNNNN/` is parsed for `action.json`, and the \
                recorded tool is called with its recorded `arguments` via the same dispatch \
                path an MCP / CLI call uses.\n\n\
                Caveats:\n\
                - Element-indexed actions (`click({pid, element_index})` etc.) will fail \
                  because element indices are per-snapshot and don't survive across \
                  sessions. Pixel clicks (`click({pid, x, y})`) and all keyboard tools \
                  replay cleanly. Failures are reported but don't stop replay unless \
                  `stop_on_error` is true.\n\
                - `get_window_state` and other read-only tools are NOT currently recorded, \
                  so replays do not re-populate the per-(pid, window_id) element cache.\n\
                - If recording is ENABLED while replay runs, the replay itself is recorded \
                  into the currently configured output directory.  That's deliberate: \
                  recording a replay against a new build and diffing the two trajectories \
                  is the regression-test workflow.".into(),
            input_schema: json!({
                "type": "object",
                "required": ["dir"],
                "properties": {
                    "dir":           { "type": "string",  "description": "Trajectory directory previously written by `start_recording`. Absolute or ~-rooted." },
                    "delay_ms":      { "type": "integer", "minimum": 0, "maximum": 10000, "description": "Milliseconds to sleep between turns, for human-observable pacing. Default 500." },
                    "stop_on_error": { "type": "boolean", "description": "Stop replay on the first tool-call error. Default true — set false to best-effort through the full trajectory." }
                },
                "additionalProperties": false
            }),
            read_only: false,
            destructive: true,
            idempotent: false,
            open_world: false,
        })
    }

    // 【補足】再生の手順:
    // 1. 引数 dir を取り出し、先頭の `~/` をホームディレクトリに展開する。
    // 2. dir 直下の `turn-` で始まるディレクトリを集め、名前順（＝ターン番号順）に並べる。
    // 3. 弱参照からレジストリを取り出す（未初期化ならエラー）。
    // 4. 各ターンの action.json から tool 名と arguments を読み、`registry.invoke()` で
    //    MCP/CLI と同じ経路でツールを再実行する。結果は turns 配列に積む。
    // 5. 失敗時は stop_on_error が true なら中断、false なら続行。ターン間で delay_ms だけ待つ。
    // 6. 試行数・成功数・失敗数・最初の失敗を、テキストと構造化 JSON で返す。
    async fn invoke(&self, args: Value) -> ToolResult {
        // Swift error wording 1:1.
        // Swift と同じエラー文を使う。
        let dir_str = match args.get("dir").and_then(|v| v.as_str()) {
            Some(v) if !v.is_empty() => v.to_owned(),
            _ => return ToolResult::error("Missing required string field `dir`."),
        };
        use crate::tool_args::ArgsExt;
        let delay_ms = args.u64_or("delay_ms", 500).min(10_000);
        let stop_on_error = args.bool_or("stop_on_error", true);

        // Expand ~/
        // ~/ を展開する。
        let dir = {
            let p = std::path::PathBuf::from(&dir_str);
            if let Some(relative) = dir_str.strip_prefix("~/") {
                if let Ok(home) = std::env::var("HOME") {
                    std::path::PathBuf::from(home).join(relative)
                } else {
                    p
                }
            } else {
                p
            }
        };

        if !dir.exists() {
            return ToolResult::error(format!(
                "Trajectory directory does not exist: {}",
                dir.display()
            ));
        }

        // Collect and sort turn-NNNNN directories.
        // turn-NNNNN ディレクトリを集めてソートする。
        let mut turn_dirs: Vec<_> = std::fs::read_dir(&dir)
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .map(|e| e.path())
                    .filter(|p| {
                        p.is_dir()
                            && p.file_name()
                                .and_then(|n| n.to_str())
                                .map(|n| n.starts_with("turn-"))
                                .unwrap_or(false)
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        turn_dirs.sort();

        if turn_dirs.is_empty() {
            return ToolResult::error(format!(
                "No turn-NNNNN folders found under {}",
                dir.display()
            ));
        }

        // 【補足】`upgrade()` は Weak を一時的な強参照 Arc に変換する。レジストリが既に
        // 破棄されているか init_self_weak() 前なら None になる。
        let registry = match self.registry.lock().unwrap().upgrade() {
            Some(r) => r,
            None => {
                return ToolResult::error("Replay not available: registry not initialised yet.")
            }
        };

        let mut attempted = 0u32;
        let mut succeeded = 0u32;
        let mut failed = 0u32;
        let mut turns_json = Vec::new();
        let mut first_failure: Option<(String, String, String)> = None;

        for turn_dir in &turn_dirs {
            let turn_name = turn_dir
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("?")
                .to_owned();

            let action_path = turn_dir.join("action.json");
            let (tool_name, tool_args) = match parse_action_json(&action_path) {
                Ok(v) => v,
                Err(e) => {
                    failed += 1;
                    if first_failure.is_none() {
                        first_failure =
                            Some((turn_name.clone(), "action.json".into(), e.to_string()));
                    }
                    turns_json.push(json!({
                        "turn": turn_name,
                        "ok": false,
                        "parse_error": e.to_string()
                    }));
                    if stop_on_error {
                        break;
                    }
                    continue;
                }
            };

            attempted += 1;
            let result = registry.invoke(&tool_name, tool_args).await;
            let is_err = result.is_error.unwrap_or(false);
            let summary = result
                .content
                .iter()
                .find_map(|c| {
                    if let crate::protocol::Content::Text { text, .. } = c {
                        Some(text.as_str())
                    } else {
                        None
                    }
                })
                .unwrap_or("")
                .to_owned();

            turns_json.push(json!({
                "turn": turn_name,
                "tool": &tool_name,
                "ok": !is_err,
                "result_summary": &summary,
            }));

            if is_err {
                failed += 1;
                if first_failure.is_none() {
                    first_failure = Some((turn_name.clone(), tool_name.clone(), summary));
                }
                if stop_on_error {
                    break;
                }
            } else {
                succeeded += 1;
            }

            // 【補足】tokio::time::sleep は非同期の待機で、スレッドをブロックしない
            // （JavaScript の `await new Promise(r => setTimeout(r, ms))` に近い）。
            if delay_ms > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
            }
        }

        let dir_name = dir.file_name().and_then(|n| n.to_str()).unwrap_or("?");
        let mut summary_text = format!(
            "replay {dir_name}: attempted={attempted} succeeded={succeeded} failed={failed}"
        );
        if let Some((ref turn, ref tool, _)) = first_failure {
            summary_text.push_str(&format!(" first_failure={turn}:{tool}"));
        }

        let mut structured = json!({
            "directory": dir.to_string_lossy(),
            "attempted": attempted,
            "succeeded": succeeded,
            "failed": failed,
            "stop_on_error": stop_on_error,
            "turns": turns_json,
        });
        if let Some((turn, tool, error)) = first_failure {
            structured["first_failure"] = json!({ "turn": turn, "tool": tool, "error": error });
        }

        ToolResult::text(summary_text).with_structured(structured)
    }
}

// ── helpers ───────────────────────────────────────────────────────────────────
// ── 補助となる処理 ──

// 【補足】RecordingState を、各ツールの structuredContent（機械可読な結果 JSON）に変換する。
fn recording_state_json(state: &RecordingState) -> Value {
    json!({
        // "recording" mirrors the Swift field name for parity.
        // 「recording」は互換性を保つため Swift のフィールド名に合わせている。
        "recording": state.enabled,
        "enabled": state.enabled,
        "output_dir": state.output_dir,
        "next_turn": state.next_turn,
        "last_error": state.last_error,
        "video_active": state.video_active,
        "last_video_path": state.last_video_path,
        // Session that owns the live recording (the daemon-injected
        // `_session_id`), or null when started anonymously. Informational; the
        // proxy-exit teardown drives ownership via the daemon `session_end`
        // signal rather than reading this back.
        // 実行中の記録を所有するセッション（デーモンが注入した
        // `_session_id`）。匿名で開始した場合は null。参照用の情報であり、
        // プロキシ終了時にこれを読み戻すことはない。所有関係を確認し
        // て終了する際は、デーモンの `session_end` シグナルを使う。
        "owner": state.owner,
    })
}

// 【補足】action.json から (ツール名, 引数 JSON) を取り出す。arguments が無ければ空オブジェクト `{}`。
// 書き出し側は `recording.rs` の RecordingSession（ターン完了時に action.json を保存する）。
fn parse_action_json(path: &std::path::Path) -> anyhow::Result<(String, Value)> {
    if !path.exists() {
        anyhow::bail!("Missing action.json");
    }
    let text = std::fs::read_to_string(path)?;
    let obj: Value = serde_json::from_str(&text)?;
    let tool = obj
        .get("tool")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow::anyhow!("action.json missing 'tool' string field"))?
        .to_owned();
    let tool_args = obj
        .get("arguments")
        .cloned()
        .unwrap_or(Value::Object(Default::default()));
    Ok((tool, tool_args))
}

// ── install_ffmpeg ────────────────────────────────────────────────────────────
//
// Confirmation-gated installer for the ffmpeg binary that the Linux/Windows
// video backend shells out to. Called without `confirm` it only REPORTS the
// command it would run (read-only preview); `confirm: true` runs it. Marked
// destructive + open_world so conforming MCP clients also gate it behind a
// human approval. ffmpeg is invoked as a separate process, never linked.
// Linux／Windows の映像バックエンドが外部プロセスとして呼び出す ffmpeg 用の、
// 確認を必要とするインストーラー。`confirm` を指定しなければ、実行予定の
// コマンドを表示するだけの読み取り専用プレビューとなり、`confirm: true` で
// 実行する。MCP 準拠のクライアントでも利用者の承認を求められるよう、
// destructive と open_world を付ける。ffmpeg は別プロセスとして実行し、リンクはしない。

// 【補足】フィールドを持たない構造体（unit struct）。状態が不要なのでこれで十分。
pub struct InstallFfmpegTool;
static INSTALL_FFMPEG_DEF: OnceLock<ToolDef> = OnceLock::new();

#[async_trait]
impl Tool for InstallFfmpegTool {
    fn def(&self) -> &ToolDef {
        INSTALL_FFMPEG_DEF.get_or_init(|| ToolDef {
            name: "install_ffmpeg".into(),
            description: "Install the ffmpeg binary used by start_recording's video \
                capture (Linux/Windows; macOS records natively and needs no ffmpeg). \
                Two-step and confirmed: called without `confirm` it only REPORTS the \
                exact install command for this platform's package manager; pass \
                `confirm: true` to actually run it. No-op if ffmpeg is already on PATH. \
                ffmpeg is run as a separate process, never linked into the driver."
                .into(),
            input_schema: json!({"type":"object","properties":{
                "confirm":{"type":"boolean","description":"Run the install command. Without it, only the planned command is reported."}
            },"additionalProperties":false}),
            read_only: false,
            destructive: true,
            idempotent: false,
            open_world: true,
        })
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        use crate::tool_args::ArgsExt;

        if let Some(path) = crate::video_ffmpeg::find_ffmpeg() {
            return ToolResult::text(format!(
                "✅ ffmpeg already available ({}). Nothing to install.",
                path.display()
            ))
            .with_structured(json!({
                "installed": true, "ran": false, "path": path.display().to_string()
            }));
        }

        let Some(plan) = crate::ffmpeg_install::install_plan() else {
            return ToolResult::error(
                "ffmpeg is not installed and no supported package manager was found to \
                 install it automatically. Install ffmpeg manually and put it on PATH \
                 (Linux: apt/dnf/pacman/zypper/apk/snap; macOS: `brew install ffmpeg`; \
                 Windows: `winget install Gyan.FFmpeg`).",
            );
        };

        if !args.bool_or("confirm", false) {
            return ToolResult::text(format!(
                "ffmpeg is not installed. To install it via {}, re-call install_ffmpeg \
                 with confirm=true.\n\nCommand that will run:\n  {}",
                plan.manager,
                plan.display()
            ))
            .with_structured(json!({
                "installed": false, "ran": false,
                "manager": plan.manager, "command": plan.display()
            }));
        }

        // 【補足】パッケージマネージャーの実行は同期処理（終了まで待つ）なので、
        // `spawn_blocking` で専用スレッドに逃がし、非同期ランタイム（tokio）のワーカーを止めない。
        // 結果は二重の Result: 外側はスレッド実行自体の失敗（パニック等）、内側はインストール処理の失敗。
        // 最後に PATH を再検索し、本当に ffmpeg が見つかったかで成否を判定する。
        let display = plan.display();
        let result =
            tokio::task::spawn_blocking(move || crate::ffmpeg_install::run_install(&plan)).await;
        match result {
            Ok(Ok((cmd_ok, output))) => match crate::video_ffmpeg::find_ffmpeg() {
                Some(path) => ToolResult::text(format!("✅ ffmpeg installed via `{display}`."))
                    .with_structured(json!({
                        "installed": true, "ran": true,
                        "command": display, "path": path.display().to_string()
                    })),
                None => ToolResult::error(format!(
                    "Ran the install command but ffmpeg is still not found.\n\
                     Command: {display}\ncommand_succeeded={cmd_ok}\nOutput tail:\n{output}"
                )),
            },
            Ok(Err(e)) => {
                ToolResult::error(format!("ffmpeg install failed: {e}\nCommand: {display}"))
            }
            Err(e) => ToolResult::error(format!("install task error: {e}")),
        }
    }
}
