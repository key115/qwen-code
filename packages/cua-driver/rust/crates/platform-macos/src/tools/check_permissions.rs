use async_trait::async_trait;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{ProtectedResourceOwnership, Tool, ToolDef},
};
use serde_json::Value;
use std::{future::Future, sync::Arc, time::Duration};

use super::ToolState;
use crate::permissions::status::{
    accessibility_granted, request_accessibility, request_screen_recording,
    screen_recording_granted,
};

// 【補足】このファイルの役割:
// - MCP ツール `check_permissions` の macOS 実装。macOS の TCC（Transparency, Consent, and Control:
//   アプリごとの権限管理の仕組み）で、アクセシビリティ（他アプリの操作）と画面収録（スクリーンショット）が
//   許可されているかを返す。必要なら許可ダイアログも出せる。
// - 呼び出し経路は 2 つ:
//   1. エージェント（LLM）からの通常呼び出し: 既定で読み取り専用（ダイアログは出さない）。
//   2. `qwen-cua-driver permissions grant` コマンド: cua-driver/src/cli.rs がアプリバンドルを
//      LaunchServices 経由で起動し、request_from_launchservices_host() で prompt=true として呼ぶ。
// - 結果には「その許可状態が誰（デーモン本体/起動元の端末/埋め込み先ホスト）のものか」も含める。
//   macOS は権限を実行ファイルではなく「責任プロセス（responsible process）」に紐付けるため、
//   端末から直接実行すると端末アプリの権限が見えてしまい、利用者が混乱しやすいから。
// - 低レベルの判定関数は permissions/status.rs にある。

/// Private argv sentinel shared by the trusted CLI launcher and the public
/// launch_app refusal.
///
/// 信頼された CLI ランチャーと、公開の launch_app が
/// 呼び出しを拒否する判定とで共有する非公開の argv の目印。
pub const PERMISSIONS_HOST_REQUEST_ARG: &str = "__permissions-host-request";

pub struct CheckPermissionsTool {
    state: Arc<ToolState>,
}

impl CheckPermissionsTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

/// LaunchServices-hosted permission setup entrypoint. This is deliberately
/// not registered as an agent tool or exposed on the daemon socket: the
/// standalone `permissions grant` command launches the app bundle and macOS
/// owns the actual approval UI.
///
/// LaunchServices から実行する権限設定のエントリーポイント。意図的に
/// エージェントツールとしての登録やデーモンソケットへの公開は行わない。単独の
/// `permissions grant` コマンドがアプリバンドルを起動し、承認用の画面は macOS が管理する。
pub async fn request_from_launchservices_host(probe_direct_capture: bool) -> ToolResult {
    let tool = CheckPermissionsTool::new(Arc::new(ToolState::new(false, false, None)));
    tool.invoke(serde_json::json!({
        "prompt": true,
        "probe_direct_capture": probe_direct_capture,
    }))
    .await
}

// 【補足】実行ファイルのパスが正規のアプリバンドル（リリース版/ローカル版）内にあれば、そのバンドル ID を返す。
// permission_source() で「デーモン本体として権限を持っているか」を判断する最も信頼できる材料になる。
fn driver_bundle_id_for_executable(executable: &str) -> Option<&'static str> {
    if executable.contains("/QwenCuaDriverLocal.app/Contents/MacOS/") {
        Some("com.qwencode.cua-driver.local")
    } else if executable.contains("/QwenCuaDriver.app/Contents/MacOS/") {
        Some("com.qwencode.cua-driver")
    } else {
        None
    }
}

/// (A) Real ScreenCaptureKit capability probe — what THIS process can
/// actually capture right now, independent of the CGPreflight cache.
///
/// `CGPreflightScreenCaptureAccess()` (used by `screen_recording_granted`)
/// answers from a per-process cache that goes stale after `tccutil reset`
/// and is unreliable for CLI / child processes — the same finding Peekaboo
/// documents. `SCShareableContent::get()` does a live query: it only
/// returns displays when the answering process can genuinely capture. When
/// it disagrees with the preflight boolean, the preflight one is lying.
///
/// （A）ScreenCaptureKit で実際の能力を調べる。このプロセスが
/// 今キャプチャできる対象を CGPreflight のキャッシュに依存せずに確認する。
///
/// `CGPreflightScreenCaptureAccess()`（`screen_recording_granted` が使用）はプロセスごとの
/// キャッシュを参照する。このキャッシュは `tccutil reset` の後に古くなり、CLI や子プロセスでは
/// 信頼できない。Peekaboo の記録にも同じ結果がある。`SCShareableContent::get()` は現在の
/// 状態を問い合わせ、応答するプロセスが実際にキャプチャできる場合に限ってディスプレイを
/// 返す。事前チェックの真偽値と結果が異なる場合は、事前チェックの値が誤っている。
fn screen_recording_capturable() -> bool {
    use screencapturekit::prelude::SCShareableContent;
    SCShareableContent::get()
        .map(|c| !c.displays().is_empty())
        .unwrap_or(false)
}

// 【補足】ScreenCaptureKit の実キャプチャ確認（直接キャプチャ検査）は応答が返らないことがあるため、
// 最大 10 秒で打ち切る。結果は 4 種類: Ready=取得可能、Unavailable=取得不可、TimedOut=時間切れ、Failed=実行失敗。
const DIRECT_CAPTURE_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DirectCaptureProbeResult {
    Ready,
    Unavailable,
    TimedOut,
    Failed,
}

impl DirectCaptureProbeResult {
    // 【補足】結果を JSON 応答の 3 項目 (screen_recording_capturable, direct_capture_status,
    // direct_capture_error) に変換する。時間切れ/失敗のときは可否不明として None と構造化エラーを返す。
    fn response_fields(self) -> (Option<bool>, &'static str, Option<Value>) {
        match self {
            Self::Ready => (Some(true), "ready", None),
            Self::Unavailable => (Some(false), "unavailable", None),
            Self::TimedOut => (
                None,
                "timed_out",
                Some(serde_json::json!({
                    "code": "direct_capture_probe_timed_out",
                    "message": "The ScreenCaptureKit capability probe did not complete within 10 seconds.",
                })),
            ),
            Self::Failed => (
                None,
                "probe_failed",
                Some(serde_json::json!({
                    "code": "direct_capture_probe_failed",
                    "message": "The ScreenCaptureKit capability probe could not complete.",
                })),
            ),
        }
    }
}

// 【補足】任意の Future（検査処理）をタイムアウト付きで待ち、結果を分類する。
// テストで「永遠に終わらない検査」を差し込めるよう、検査本体を引数で受け取る形にしている。
async fn run_direct_capture_probe<F>(timeout: Duration, probe: F) -> DirectCaptureProbeResult
where
    F: Future<Output = Result<bool, tokio::task::JoinError>>,
{
    match tokio::time::timeout(timeout, probe).await {
        Ok(Ok(true)) => DirectCaptureProbeResult::Ready,
        Ok(Ok(false)) => DirectCaptureProbeResult::Unavailable,
        Ok(Err(error)) => {
            tracing::warn!(%error, "direct ScreenCaptureKit capability probe failed");
            DirectCaptureProbeResult::Failed
        }
        Err(_) => DirectCaptureProbeResult::TimedOut,
    }
}

// 【補足】同期（ブロッキング）関数 screen_recording_capturable を spawn_blocking で専用スレッドに逃がし、
// 非同期ランタイムのワーカースレッドを塞がないようにしたうえで、10 秒の上限付きで実行する。
async fn bounded_screen_recording_capturable() -> DirectCaptureProbeResult {
    run_direct_capture_probe(
        DIRECT_CAPTURE_PROBE_TIMEOUT,
        tokio::task::spawn_blocking(screen_recording_capturable),
    )
    .await
}

// 【補足】直接キャプチャ検査を実行してよい条件: ダイアログ表示が許可されている かつ 画面収録が許可済み
// かつ 呼び出し側が検査を望んでいる。読み取り専用の呼び出しでは決して実行しない（検査自体がダイアログを出しうるため）。
fn should_probe_direct_capture(
    should_prompt: bool,
    screen_recording: bool,
    probe_direct_capture: bool,
) -> bool {
    should_prompt && screen_recording && probe_direct_capture
}

// 【補足】許可ダイアログを出してよいか。要求されており、埋め込みモードでなく、
// ホストが権限 UI を管理していない場合だけ true。埋め込み時にドライバーが勝手にダイアログを出すのを防ぐ。
fn should_prompt_permissions(requested: bool, host_owns_permission_ux: bool) -> bool {
    requested && !cua_driver_core::embedded_mode() && !host_owns_permission_ux
}

/// (B) Which TCC identity the booleans in this response reflect.
///
/// macOS attributes Accessibility / Screen-Recording to the *responsible
/// process* (the LaunchServices launching app), not the executable path.
/// So `check_permissions` answered by the daemon reflects:
///   - the **Qwen Cua Driver daemon** (`com.qwencode.cua-driver`) when this process is
///     its own responsible process — the real driver status.
///   - the **embedding host** otherwise. That is intentional only when the
///     host directly spawned `qwen-cua-driver serve --embedded`.
///
/// （B）応答の真偽値は、どの TCC 権限主体の状態を表すか。
///
/// macOS はアクセシビリティと画面収録の権限を、実行ファイルのパスではなく、
/// 起動に責任を持つプロセス（LaunchServices 経由で起動するアプリ）に関連付ける。
/// このため、デーモンが返す `check_permissions` の結果が表す権限主体は次のとおり。
/// このプロセス自身が起動の責任主体である場合は Qwen Cua Driver デーモン
/// （`com.qwencode.cua-driver`）。これがドライバー自身の権限状態である。
/// それ以外は埋め込み先のホスト。これが意図した結果となるのは、
/// ホストが `qwen-cua-driver serve --embedded` を直接起動した場合だけである。
// 【補足】判定の流れ:
// 1. ホストが権限 UI を管理する、または埋め込みモード → attribution="host"。
// 2. 正規バンドル内で実行中 かつ（親が launchd（ppid==1）または責任放棄で再実行済み）→ "driver-daemon"。
// 3. それ以外 → "caller"（起動元の端末/IDE の権限が見えている）。
// 環境変数は呼び出し元が自由に設定できるため、帰属を「格上げ」する根拠には使わない（なりすまし対策）。
fn permission_source(
    host_owns_permission_ux: bool,
    configured_host_bundle_id: Option<&str>,
) -> serde_json::Value {
    let pid = unsafe { libc::getpid() };
    let ppid = unsafe { libc::getppid() };
    let exe = std::env::current_exe()
        .ok()
        .and_then(|p| std::fs::canonicalize(p).ok())
        .and_then(|p| p.to_str().map(str::to_owned))
        .unwrap_or_default();
    let disclaimed = std::env::var_os(cua_driver_core::RESPONSIBILITY_DISCLAIMED_ENV).is_some();
    // Embedded mode: the driver is a child in a host app's responsibility
    // chain, so the probes already answer for the host's TCC identity.
    // This branch only ever downgrades attribution (host, never
    // driver-daemon), so the caller-controlled env var can't spoof an
    // elevated identity. `host_bundle_id` is advisory, not a trust signal.
    // 埋め込みモードではドライバーがホストアプリの責任下にある子プロセスなので、
    // 検査はすでにホストの TCC 権限主体についての結果を返す。この分岐では結果の
    // 帰属をホストに限定するだけで、ドライバーデーモンに格上げすることはない。
    // したがって呼び出し元が制御する環境変数で、より強い権限主体を装うことは
    // できない。`host_bundle_id` は参考情報であり、信頼を判定する材料にはしない。
    if host_owns_permission_ux || cua_driver_core::embedded_mode() {
        let host_bundle_id = configured_host_bundle_id
            .map(str::to_owned)
            .or_else(|| std::env::var(cua_driver_core::HOST_BUNDLE_ID_ENV).ok())
            .unwrap_or_default();
        return serde_json::json!({
            "attribution": "host",
            "host_bundle_id": host_bundle_id,
            "embedded": cua_driver_core::embedded_mode(),
            "direct_runtime": host_owns_permission_ux && !cua_driver_core::embedded_mode(),
            "pid": pid,
            "responsible_ppid": ppid,
            "executable": exe,
            "disclaim_env": disclaimed,
            "note": "Embedded mode: these booleans reflect the HOST app's TCC \
                     grant (the driver is a child in the host's responsibility \
                     chain). No separate driver grant exists or is needed. If a \
                     permission is NOT granted, the host app must request it — \
                     the driver never raises its own prompt.",
        });
    }
    // The trustworthy, non-spoofable signal is the executable path: a caller
    // can't run from inside the code-signed `QwenCuaDriver.app` bundle without
    // controlling that install. The disclaim env var is caller-controlled, so
    // it is treated only as a corroborating signal that explains why a
    // bundle-resident daemon has `ppid != 1` (it re-exec'd itself with
    // responsibility disclaim, so launchd is no longer its parent). On its own
    // — outside the bundle — the env var must NOT grant daemon attribution, or
    // a caller could pre-set it and spoof the TCC source. Fail closed to
    // "caller" whenever the bundle signal is absent.
    // 信頼できる判定材料は実行ファイルのパスである。コード署名済みの `QwenCuaDriver.app`
    // バンドル内から実行するには、そのインストール先を制御できなければならない。
    // 呼び出し側が設定できる責任放棄の環境変数は、バンドル内のデーモンで `ppid != 1` に
    // なり得る理由を裏付ける情報としてのみ扱う（責任を放棄して再実行したため launchd は
    // 親ではない）。バンドル外で環境変数だけを根拠にデーモンの状態として扱うと、
    // 呼び出し元が事前に設定するだけで TCC の権限主体を偽装できてしまう。
    // バンドル内での実行を確認できなければ、安全側の「caller」と判定する。
    let driver_bundle_id = driver_bundle_id_for_executable(&exe);
    let is_driver_daemon = driver_bundle_id.is_some() && (ppid == 1 || disclaimed);

    let (attribution, note) = if is_driver_daemon {
        (
            "driver-daemon",
            format!(
                "These booleans reflect the Qwen Cua Driver daemon's own TCC identity \
                 ({}) because this process is its own responsible process.",
                driver_bundle_id.expect("driver daemon must have a bundle id")
            ),
        )
    } else {
        (
            "caller",
            "These booleans reflect the TCC identity of the app that launched \
             this process (e.g. your terminal/IDE), NOT an installed QwenCuaDriver \
             app bundle. A standalone check can read `true` here while the \
             driver's bundle has no grant. To grant for the driver, run \
             `qwen-cua-driver permissions grant`."
                .to_owned(),
        )
    };

    serde_json::json!({
        "attribution": attribution,
        "pid": pid,
        "responsible_ppid": ppid,
        "executable": exe,
        "disclaim_env": disclaimed,
        "bundle_id": driver_bundle_id,
        "note": note,
    })
}

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        // 【補足】description は LLM 向けの英語プロンプトなので変更しない。要旨: アクセシビリティと画面収録の
        // 許可状態を報告する。返す項目は accessibility / screen_recording（事前確認 API の結果）、
        // screen_recording_capturable（prompt=true 時の実キャプチャ検査結果）、direct_capture_status、
        // direct_capture_error、source（状態がデーモン本体と起動元の端末/IDE のどちらのものか）。
        // 【注意: 実装との差異】description には「既定で不足している許可のダイアログも出す」とあるが、
        // 実装（invoke の bool_or("prompt", false)）と input_schema の default は false で、
        // 既定では読み取り専用になっている。
        // Matches Swift `CheckPermissionsTool.swift` description verbatim.
        // Swift の `CheckPermissionsTool.swift` の説明文に一字一句合わせる。
        name: "check_permissions".into(),
        description: "Report TCC permission status for Accessibility and Screen Recording. \
            By default also raises the system permission dialogs for any missing grants — \
            Apple's request APIs are no-ops when the grant is already active, so this is \
            safe to call repeatedly. Pass {\"prompt\": false} for a purely read-only \
            status check.\n\n\
            Returns: `accessibility` + `screen_recording` (booleans from the TCC \
            preflight APIs), `screen_recording_capturable` (a live ScreenCaptureKit \
            probe when `prompt` is true; null on read-only calls), \
            `direct_capture_status` (`ready`, `unavailable`, `timed_out`, `probe_failed`, \
            `blocked_by_screen_recording`, or `not_checked`), `direct_capture_error` (a structured \
            timeout/probe failure when applicable), and `source` (which TCC identity the \
            booleans reflect: the CuaDriver daemon vs the launching terminal/IDE). \
            macOS attributes grants to the responsible process, so a standalone call \
            from a terminal reports the terminal's grants, not the driver's. The \
            prompt-capable ScreenCaptureKit probe never runs when `prompt` is false. \
            Pass `probe_direct_capture:false` with `prompt:true` to register/request only \
            the two required TCC grants before separately explaining Tahoe's direct-capture \
            consent.".into(),
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {
                "prompt": {
                    "type": "boolean",
                    "description": "Raise the system permission prompts for missing grants. Default false; only a trusted host setup route may set true.",
                    "default": false,
                },
                "probe_direct_capture": {
                    "type": "boolean",
                    "description": "When prompting and Screen Recording is granted, also run the live ScreenCaptureKit probe that may raise Tahoe's direct-capture consent. Default true. Set false for a staged Accessibility/Screen Recording request.",
                }
            },
            "additionalProperties": false,
        }),
        // Not read_only because an explicit prompt=true would raise a modal
        // dialog if invoked by the trusted host helper. The public registry
        // refuses that shape before platform dispatch.
        // 信頼されたホストの補助プロセスが明示的に prompt=true で呼ぶと
        // モーダルダイアログが出るため、read_only にはしない。公開の
        // レジストリはこの指定をプラットフォーム側に送る前に拒否する。
        read_only: false,
        destructive: false,
        idempotent: true,
        open_world: false,
    })
}

#[async_trait]
impl Tool for CheckPermissionsTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    // 【補足】OS の権限ダイアログ（os_permission_prompt）という資源を誰が管理するかを core に伝える。
    // ダイアログを出せない状況（埋め込み/ホスト管理）ならドライバー管理、それ以外は利用者管理とする。
    // 【推測】core 側はこの値を見て、利用者の画面に影響する操作の許可判定に使う。
    async fn protected_resource_ownership(
        &self,
        adapter_id: &str,
        _args: &Value,
    ) -> ProtectedResourceOwnership {
        if adapter_id == "os_permission_prompt"
            && !should_prompt_permissions(true, self.state.host_owns_permission_ux)
        {
            ProtectedResourceOwnership::DriverOwned
        } else {
            ProtectedResourceOwnership::UserOwned
        }
    }

    // 【補足】ツール本体の流れ:
    // 1. prompt 引数と実行モードから、ダイアログを出すか決める（出すなら request_* を呼ぶ）。
    // 2. TCC の事前確認 API でアクセシビリティ/画面収録の状態を読む。
    // 3. 条件を満たすときだけ直接キャプチャ検査を行い、事前確認の結果が実態と食い違っていないか確かめる。
    // 4. 状態の帰属（source）を求め、人間向けの要約文と JSON（structured）を返す。
    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        // Public calls default to read-only inspection. Only the
        // LaunchServices-hosted setup route passes prompt=true.
        // Embedded mode hard-disables prompting regardless of the arg (the
        // host owns the grant flow). This and the startup gate are the only
        // `request_*` call sites, so both being gated makes prompts
        // unreachable when embedded.
        // 公開の呼び出しは既定で読み取り専用の状態照会を行う。prompt=true を渡すの
        // は LaunchServices から実行する設定経路だけである。埋め込みモードでは許可手続きを
        // ホストが管理するため、引数の値にかかわらずプロンプトを無効にする。`request_*` を呼ぶの
        // はここと起動時の判定だけなので、両方を制限すれば埋め込み時にプロンプトは表示されない。
        let should_prompt = should_prompt_permissions(
            args.bool_or("prompt", false),
            self.state.host_owns_permission_ux,
        );
        let probe_direct_capture = args.bool_or("probe_direct_capture", true);
        if should_prompt {
            let _ = request_accessibility();
            let _ = request_screen_recording();
        }
        let accessibility = accessibility_granted();
        let screen_recording = screen_recording_granted();
        // (A) Authoritative live probe — see `screen_recording_capturable`.
        // SCShareableContent::get() can itself raise Tahoe's separate
        // private-window-picker bypass consent. A status/read-only call must
        // therefore never execute it. The explicit grant path opts in with
        // `prompt:true`, explains the dialog first, and verifies the result.
        // （A）現在の状態を直接確かめる検査。`screen_recording_capturable` を参照。
        // SCShareableContent::get() を実行するだけでも、Tahoe では非公開のウィンドウ選択画面を
        // 省略するための同意を別途求められることがある。このため読み取り専用の
        // 状態照会では決して実行しない。明示的な許可の手続きでは `prompt:true` で
        // 検査を有効にし、先にダイアログについて説明してから結果を確認する。
        let (screen_recording_capturable, direct_capture_status, direct_capture_error) =
            if !should_prompt {
                (None, "not_checked", None)
            } else if !screen_recording {
                (None, "blocked_by_screen_recording", None)
            } else if should_probe_direct_capture(
                should_prompt,
                screen_recording,
                probe_direct_capture,
            ) {
                bounded_screen_recording_capturable()
                    .await
                    .response_fields()
            } else {
                (None, "not_checked", None)
            };
        // (B) Which identity the booleans above belong to.
        // （B）上記の真偽値がどの権限主体に属するか。
        let source = permission_source(
            self.state.host_owns_permission_ux,
            self.state.host_bundle_id.as_deref(),
        );
        let is_caller = source.get("attribution").and_then(|v| v.as_str()) == Some("caller");

        // Text format mirrors Swift 1:1:
        //   "✅ Accessibility: granted.\n✅ Screen Recording: granted."
        // アクセシビリティと画面収録の許可状態を示すテキストの
        // 形式は、改行も含めて Swift と完全に一致する。
        let ax_prefix = if accessibility { "✅" } else { "❌" };
        let sr_prefix = if screen_recording { "✅" } else { "❌" };
        let ax_state = if accessibility {
            "granted"
        } else {
            "NOT granted"
        };
        let sr_state = if screen_recording {
            "granted"
        } else {
            "NOT granted"
        };
        let mut summary = format!(
            "{ax_prefix} Accessibility: {ax_state}.\n{sr_prefix} Screen Recording: {sr_state}."
        );
        // Flag a preflight/probe disagreement (the false-positive tell).
        // 事前チェックと直接検査が食い違う場合に印を付ける。これは偽陽性の兆候である。
        if screen_recording_capturable == Some(false) {
            summary.push_str(
                "\n⚠️  Screen Recording reads granted but a live capture probe failed — \
                 the grant likely belongs to a different process, not this one.",
            );
        } else if direct_capture_status == "timed_out" {
            summary.push_str(
                "\n⚠️  The direct ScreenCaptureKit readiness probe timed out; the permission \
                 check returned without waiting indefinitely.",
            );
        } else if direct_capture_status == "probe_failed" {
            summary.push_str(
                "\n⚠️  The direct ScreenCaptureKit readiness probe failed; see \
                 direct_capture_error for the bounded failure code.",
            );
        } else if screen_recording_capturable.is_none() && (!should_prompt || !probe_direct_capture)
        {
            summary.push_str(
                "\nℹ️  Direct ScreenCaptureKit readiness was not probed because this is a \
                 staged or read-only check. Run `qwen-cua-driver permissions grant` to request \
                 and verify direct capture explicitly.",
            );
        }
        // Make the attribution explicit when answering for a host or caller
        // (not the daemon).
        // ホストまたは呼び出し元の状態を返す場合は、
        // その結果がデーモンではなく誰のものかを明示する。
        if source.get("attribution").and_then(|v| v.as_str()) == Some("host") {
            summary.push_str(
                "\nℹ️  Embedded mode: status reflects the HOST app's TCC grant. \
                 If a permission is missing, the host must request it — the \
                 driver will not prompt.",
            );
        }
        if is_caller {
            summary.push_str(
                "\nℹ️  Status reflects the launching app's TCC identity, not the CuaDriver \
                 daemon (com.qwencode.cua-driver). See `source` for details.",
            );
        }

        ToolResult::text(summary).with_structured(serde_json::json!({
            "accessibility":               accessibility,
            "screen_recording":            screen_recording,
            "screen_recording_capturable": screen_recording_capturable,
            "direct_capture_status":        direct_capture_status,
            "direct_capture_error":         direct_capture_error,
            "source":                      source,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】環境変数はプロセス全体で共有されるため、変更するテストは permissions/mod.rs の
    // 共通ロックで直列化する（並列実行されるテスト同士で値が混ざるのを防ぐ）。
    fn env_lock() -> std::sync::MutexGuard<'static, ()> {
        crate::permissions::test_env_lock()
    }

    /// Set/remove `var`, returning the original for restore. Callers must
    /// hold `env_lock()`.
    ///
    /// `var` を設定または削除し、復元用に元の値を返す。
    /// 呼び出し元は `env_lock()` を保持している必要がある。
    fn swap_env(var: &str, value: Option<&str>) -> Option<std::ffi::OsString> {
        let original = std::env::var_os(var);
        match value {
            Some(v) => std::env::set_var(var, v),
            None => std::env::remove_var(var),
        }
        original
    }

    // 【補足】swap_env で退避した元の値に戻す（元々なければ削除）。
    fn restore_env(var: &str, original: Option<std::ffi::OsString>) {
        match original {
            Some(value) => std::env::set_var(var, value),
            None => std::env::remove_var(var),
        }
    }

    // 【補足】リリース版/ローカル版のバンドル内パスだけが認識され、バンドル外のバイナリは None になることを検証する。
    #[test]
    fn recognizes_release_and_local_driver_bundles() {
        assert_eq!(
            driver_bundle_id_for_executable(
                "/Applications/QwenCuaDriver.app/Contents/MacOS/qwen-cua-driver"
            ),
            Some("com.qwencode.cua-driver")
        );
        assert_eq!(
            driver_bundle_id_for_executable(
                "/Applications/QwenCuaDriverLocal.app/Contents/MacOS/qwen-cua-driver-local"
            ),
            Some("com.qwencode.cua-driver.local")
        );
        assert_eq!(
            driver_bundle_id_for_executable("/Users/test/.local/bin/qwen-cua-driver-local"),
            None
        );
    }

    // 【補足】ダイアログ表示が許可されていない（読み取り専用）か画面収録が未許可なら、
    // 直接キャプチャ検査を実行しないことを検証する。
    #[test]
    fn read_only_checks_never_run_the_prompt_capable_direct_capture_probe() {
        assert!(!should_probe_direct_capture(false, false, true));
        assert!(!should_probe_direct_capture(false, true, true));
        assert!(!should_probe_direct_capture(true, false, true));
        assert!(should_probe_direct_capture(true, true, true));
    }

    // 【補足】単独起動ならダイアログを出せるが、ホストが権限 UI を管理する実行形態では出せないことを検証する。
    #[test]
    fn direct_host_runtime_cannot_raise_permission_prompts() {
        let _guard = env_lock();
        let original = swap_env(cua_driver_core::EMBEDDED_ENV, None);
        assert!(
            should_prompt_permissions(true, false),
            "standalone Cua-owned runtime retains its explicit prompt path"
        );
        assert!(
            !should_prompt_permissions(true, true),
            "direct host-owned runtime must force read-only permission checks"
        );
        restore_env(cua_driver_core::EMBEDDED_ENV, original);
    }

    // 【補足】ホスト管理の実行形態（埋め込みモードではない）でも帰属が "host"、direct_runtime=true になることを検証する。
    #[test]
    fn direct_runtime_reports_host_attribution() {
        let _guard = env_lock();
        let original = swap_env(cua_driver_core::EMBEDDED_ENV, None);
        let source = permission_source(true, None);
        assert_eq!(
            source.get("attribution").and_then(|value| value.as_str()),
            Some("host")
        );
        assert_eq!(
            source
                .get("direct_runtime")
                .and_then(serde_json::Value::as_bool),
            Some(true)
        );
        restore_env(cua_driver_core::EMBEDDED_ENV, original);
    }

    // 【補足】起動時に設定されたホストのバンドル ID が、後から変わりうる環境変数より優先されることを検証する。
    #[test]
    fn immutable_runtime_host_label_wins_over_process_environment() {
        let _guard = env_lock();
        let original_host = swap_env(
            cua_driver_core::HOST_BUNDLE_ID_ENV,
            Some("com.example.stale"),
        );
        let source = permission_source(true, Some("com.example.runtime"));
        assert_eq!(source["host_bundle_id"], "com.example.runtime");
        restore_env(cua_driver_core::HOST_BUNDLE_ID_ENV, original_host);
    }

    // 【補足】段階的な許可要求（probe_direct_capture=false）では直接キャプチャ検査を行わないことを検証する。
    #[test]
    fn staged_prompt_never_runs_the_direct_capture_probe() {
        assert!(!should_probe_direct_capture(true, false, false));
        assert!(!should_probe_direct_capture(true, true, false));
    }

    // 【補足】終わらない検査（pending）を渡しても 10ms で TimedOut を返し、応答項目が正しく作られることを検証する。
    // これがないと、ScreenCaptureKit が固まったときに check_permissions 全体が返らなくなる。
    #[tokio::test]
    async fn direct_capture_probe_returns_before_a_hung_probe() {
        let result = run_direct_capture_probe(
            std::time::Duration::from_millis(10),
            std::future::pending::<Result<bool, tokio::task::JoinError>>(),
        )
        .await;

        assert_eq!(result, DirectCaptureProbeResult::TimedOut);
        let (capturable, status, error) = result.response_fields();
        assert_eq!(capturable, None);
        assert_eq!(status, "timed_out");
        assert_eq!(error.unwrap()["code"], "direct_capture_probe_timed_out");
    }

    // 【補足】検査が正常に true/false を返した場合は、それぞれ Ready/Unavailable に対応することを検証する。
    #[tokio::test]
    async fn direct_capture_probe_preserves_successful_results() {
        let ready = run_direct_capture_probe(
            std::time::Duration::from_secs(1),
            std::future::ready(Ok(true)),
        )
        .await;
        let unavailable = run_direct_capture_probe(
            std::time::Duration::from_secs(1),
            std::future::ready(Ok(false)),
        )
        .await;

        assert_eq!(ready, DirectCaptureProbeResult::Ready);
        assert_eq!(unavailable, DirectCaptureProbeResult::Unavailable);
    }

    #[test]
    fn disclaim_env_var_alone_does_not_grant_daemon_attribution() {
        // The disclaim env var is caller-controlled, so on its own it must not
        // make `check_permissions` claim the booleans reflect the daemon's TCC
        // identity. Daemon attribution additionally requires the binary to live
        // inside the code-signed `QwenCuaDriver.app` bundle — the test runner does
        // not, so even with the env var present we must fail closed to "caller".
        // 責任放棄の環境変数は呼び出し元が設定できるので、その値だけで `check_permissions` の
        // 真偽値をデーモンの TCC 権限状態として扱ってはならない。デーモンに帰属させるには、バイナリが
        // コード署名済みの `QwenCuaDriver.app` バンドル内にあることも条件となる。テストランナーは
        // バンドル外にあるため、環境変数があっても安全側の「caller」と判定する必要がある。
        let _guard = env_lock();
        let name = cua_driver_core::RESPONSIBILITY_DISCLAIMED_ENV;
        let original = swap_env(name, Some("1"));
        let embedded = swap_env(cua_driver_core::EMBEDDED_ENV, None);

        let source = permission_source(false, None);
        assert_eq!(
            source.get("attribution").and_then(|v| v.as_str()),
            Some("caller"),
            "env-var presence alone must not yield daemon attribution"
        );

        restore_env(cua_driver_core::EMBEDDED_ENV, embedded);
        restore_env(name, original);
    }

    // 【補足】CUA_DRIVER_EMBEDDED=1 のとき帰属が "host" になり、ホストのバンドル ID と embedded=true が出ることを検証する。
    #[test]
    fn embedded_mode_reports_host_attribution() {
        let _guard = env_lock();
        let embedded = swap_env(cua_driver_core::EMBEDDED_ENV, Some("1"));
        let host = swap_env(
            cua_driver_core::HOST_BUNDLE_ID_ENV,
            Some("com.example.host"),
        );

        let source = permission_source(false, None);
        assert_eq!(
            source.get("attribution").and_then(|v| v.as_str()),
            Some("host"),
        );
        assert_eq!(
            source.get("host_bundle_id").and_then(|v| v.as_str()),
            Some("com.example.host"),
        );
        assert_eq!(source.get("embedded").and_then(|v| v.as_bool()), Some(true));

        restore_env(cua_driver_core::HOST_BUNDLE_ID_ENV, host);
        restore_env(cua_driver_core::EMBEDDED_ENV, embedded);
    }

    #[test]
    fn embedded_plus_disclaim_env_never_yields_daemon_attribution() {
        // Both caller-controlled env vars together must still not produce
        // "driver-daemon" — embedded mode may only DOWNGRADE attribution.
        // 呼び出し元が設定できる二つの環境変数を併用しても、結果は「driver-daemon」に
        // なってはならない。埋め込みモードは帰属先をホストに限定する方向にだけ作用する。
        let _guard = env_lock();
        let embedded = swap_env(cua_driver_core::EMBEDDED_ENV, Some("1"));
        let disclaim = swap_env(cua_driver_core::RESPONSIBILITY_DISCLAIMED_ENV, Some("1"));

        let source = permission_source(false, None);
        assert_eq!(
            source.get("attribution").and_then(|v| v.as_str()),
            Some("host"),
        );

        restore_env(cua_driver_core::RESPONSIBILITY_DISCLAIMED_ENV, disclaim);
        restore_env(cua_driver_core::EMBEDDED_ENV, embedded);
    }

    // 【補足】埋め込みモードは値がちょうど "1" のときだけ有効で、"true" などでは有効にならないことを検証する。
    #[test]
    fn embedded_env_requires_exact_value_one() {
        let _guard = env_lock();
        let embedded = swap_env(cua_driver_core::EMBEDDED_ENV, Some("true"));
        let source = permission_source(false, None);
        assert_ne!(
            source.get("attribution").and_then(|v| v.as_str()),
            Some("host"),
            "only CUA_DRIVER_EMBEDDED=1 may enable embedded mode"
        );
        restore_env(cua_driver_core::EMBEDDED_ENV, embedded);
    }
}
