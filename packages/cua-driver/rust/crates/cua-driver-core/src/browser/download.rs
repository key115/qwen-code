//! Approval-gated downloads for exact browser tab and element capabilities.
//!
//! Chromium's download behavior is browser-wide, so this tool enables it only
//! for the bounded interval around one exact ref mutation and restores the
//! default before returning. Output deliberately omits URLs, filenames, and
//! local paths.
//!
//! ブラウザーのタブと要素を厳密に指定する権限に基づき、承認を経てダウンロードを行う。
//!
//! Chromium のダウンロード動作はブラウザー全体に適用される。このツールは、
//! 厳密に指定した参照先を1回操作する短い期間だけダウンロードを有効にし、戻る前に
//! 既定値へ戻す。出力には意図的に URL、ファイル名、ローカルパスを含めない。

// 【補足】このファイルの役割: MCP ツール `browser_download` の実装。
// AI エージェントが「このページのこのボタン（ref）を押してファイルを保存して」と
// 指示したときに、Chrome DevTools Protocol（CDP）経由でクリックを発生させ、
// 承認済みディレクトリにだけ保存させる。
// - 登録元: browser/tools.rs（registry.register(BrowserDownloadTool::new(...))）
// - 承認フラグの付与元: server.rs / tool.rs / cua-driver の serve.rs が、MCP ホストの
//   承認を経た呼び出しにだけ MCP_HOST_DOWNLOAD_APPROVAL_ARG=true を注入する。
// - 依存: cdp_ws.rs（CDP 接続とイベント購読）、engine.rs（セッション/タブの検証と排他）。
// セキュリティ上の要点は「保存先の厳格な検証」「ブラウザー全体設定の短時間だけの変更」
// 「完了ファイルが本当に保存先直下にあるかの再確認」「失敗時の部分ファイル削除」の 4 点。

use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Value};

use crate::protocol::ToolResult;
use crate::tool::{Tool, ToolDef};
use crate::tool_args::ArgsExt;

use super::cdp_ws::CdpConnection;
use super::engine::BrowserEngine;
use super::refusal::{BrowserRefusal, BrowserRefusalCode};
use super::required_session_schema;
use super::store::BrowserActionKind;

/// Injected by an MCP host only after its destructive-tool approval flow.
/// It is intentionally absent from the public input schema.
///
/// 変更を伴うツールに対する承認手続きを終えた MCP ホストだけ
/// が設定する。意図的に公開入力スキーマには含めていない。
pub const MCP_HOST_DOWNLOAD_APPROVAL_ARG: &str = "_cua_browser_download_mcp_host_approved";

// 【補足】ダウンロード完了イベントを待つ上限時間。超えたら部分ファイルを消して拒否する。
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30);

// 【補足】プロセス全体で 1 つだけのダウンロード用ロックを返す。
// OnceLock は Java の「遅延初期化される static シングルトン」に相当し、初回呼び出し時に
// 一度だけ Mutex を生成する。tokio::sync::Mutex は await を跨いで保持できる非同期ロック。
// Browser.setDownloadBehavior はブラウザー全体の設定なので、同時に 2 つのダウンロードが
// 走ると保存先が上書きされ合う。これを防ぐため invoke() 内で必ずこのロックを取る。
fn browser_download_gate() -> &'static tokio::sync::Mutex<()> {
    static GATE: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    GATE.get_or_init(|| tokio::sync::Mutex::new(()))
}

pub struct BrowserDownloadTool {
    def: ToolDef,
    engine: Arc<BrowserEngine>,
}

impl BrowserDownloadTool {
    pub fn new(engine: Arc<BrowserEngine>) -> Self {
        Self {
            def: ToolDef {
                name: "browser_download".into(),
                description: "Trigger one download through an exact live browser ref and save it inside an explicitly approved directory. Requires MCP-host destructive-tool approval, refuses ambiguous or stale capabilities, and never returns the source URL, filename, or destination path.".into(),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "session": required_session_schema(),
                        "target_id": {
                            "type": "string",
                            "description": "Opaque exact browser target id from get_browser_state."
                        },
                        "tab_id": {
                            "type": "string",
                            "description": "Opaque exact tab id from get_browser_state."
                        },
                        "ref": {
                            "type": "string",
                            "description": "Live page ref whose activation initiates the download."
                        },
                        "destination_root": {
                            "type": "string",
                            "description": "Absolute, existing, canonical directory approved to receive the download."
                        }
                    },
                    "required": ["session", "target_id", "tab_id", "ref", "destination_root"],
                    "additionalProperties": true
                }),
                read_only: false,
                destructive: true,
                idempotent: false,
                open_world: true,
            },
            engine,
        }
    }
}

// 【補足】承認フラグが無い呼び出しに返す拒否結果。エージェントが引数に承認フラグを
// 自分で書き込んでも、上位層（tool.rs の予約引数の除去処理）で取り除かれる想定のため、
// 正規の承認手続きを経ていない呼び出しは必ずここに来る。
fn consent_required() -> ToolResult {
    BrowserRefusal::new(
        BrowserRefusalCode::BrowserConsentRequired,
        "browser_download requires approval through the MCP host's destructive-tool confirmation flow",
    )
    .to_tool_result()
}

// 【補足】`session` 引数を取り出し、空文字や "default" を拒否する。
// 破壊的な操作なので、どのブラウザーセッションを対象にするかを呼び出し側に明示させる。
// Result<T, E> は Rust の「成功値かエラー値のどちらか」を表す型で、Java の checked 例外の
// 代わりに戻り値でエラーを返す。`?` 演算子は Err ならその場で return する糖衣構文。
fn explicit_session(args: &Value) -> Result<String, ToolResult> {
    let session = args.require_str("session")?;
    if session.trim().is_empty() || session == "default" {
        return Err(ToolResult::error(
            "browser_download requires an explicit non-default session",
        ));
    }
    Ok(session)
}

// 【補足】保存先ディレクトリを検証する。次のすべてを満たさないと拒否する。
//   1. 絶対パスである（相対パスはカレントディレクトリ次第で意味が変わるため）
//   2. 存在するディレクトリである
//   3. それ自体がシンボリックリンクではない（リンク先の差し替え攻撃を防ぐ）
//   4. canonicalize（`..` やリンクを解決した正規形）と完全一致する
// 正規形を要求することで、承認時にユーザーが見たパスと実際の保存先が食い違わないことを保証する。
fn validate_destination_root(raw: &str) -> Result<PathBuf, ToolResult> {
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(ToolResult::error("destination_root must be absolute"));
    }

    let metadata = std::fs::symlink_metadata(path)
        .map_err(|_| ToolResult::error("destination_root must be an existing directory"))?;
    if metadata.file_type().is_symlink() {
        return Err(ToolResult::error(
            "destination_root must name the directory directly, not a symlink",
        ));
    }
    if !metadata.is_dir() {
        return Err(ToolResult::error(
            "destination_root must be an existing directory",
        ));
    }

    let canonical = std::fs::canonicalize(path)
        .map_err(|_| ToolResult::error("destination_root could not be canonicalized"))?;
    if canonical != path {
        return Err(ToolResult::error(
            "destination_root must already be in canonical form",
        ));
    }
    Ok(canonical)
}

// 【補足】検証済みのパスを CDP（Browser.setDownloadBehavior の downloadPath）に渡す文字列へ変換する。
// Windows 以外ではそのまま。`#[cfg(target_os = "windows")]` は Windows ビルド時だけ
// コンパイルされるブロック（Java には無い条件付きコンパイル）。
fn download_path_for_cdp(path: &Path) -> String {
    let raw = path.to_string_lossy();
    #[cfg(target_os = "windows")]
    {
        // `canonicalize` deliberately gives containment checks a verbatim
        // Windows path. Chromium's download API does not accept that transport
        // spelling, so remove only the namespace prefix after validation.
        // `canonicalize` は、指定範囲内に収まるかを検証するため、Windows の
        // verbatim 形式のパスを意図的に返す。Chromium のダウンロード API はその
        // 表記を受け付けないので、検証の後に名前空間の接頭辞だけを取り除く。
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(local) = raw.strip_prefix(r"\\?\") {
            return local.to_owned();
        }
    }
    raw.into_owned()
}

// 【補足】Page.getFrameTree の応答 JSON から最上位フレーム（メインフレーム）の ID を取り出す。
// 途中のキーが欠けていれば `?` で None を返す（Java の Optional チェーンに近い）。
fn main_frame_id(frame_tree: &Value) -> Option<&str> {
    frame_tree
        .get("frameTree")?
        .get("frame")?
        .get("id")?
        .as_str()
}

// 【補足】ブラウザーが返したダウンロード GUID が「単一の通常のパス要素」かを確認する。
// behavior=allowAndName ではファイルが GUID 名で保存されるため、GUID をそのまま
// root.join(guid) に使う。"../escape" や "/abs" のような値が来ても保存先の外を
// 参照・削除しないよう、パス要素が Normal 1 個だけのときに限り安全とみなす。
fn is_safe_guid(guid: &str) -> bool {
    let mut components = Path::new(guid).components();
    matches!(components.next(), Some(Component::Normal(_))) && components.next().is_none()
}

// 【補足】完了したダウンロードファイルが承認済みディレクトリの「直下」にある通常ファイル
// であることを確かめ、そのバイト数を返す。結果に載せるのはサイズと GUID だけで、
// ファイル名や URL は返さない（ファイル冒頭の方針どおり情報を漏らさない）。
fn completed_download_size(root: &Path, guid: &str) -> Result<u64, BrowserRefusal> {
    if !is_safe_guid(guid) {
        return Err(BrowserRefusal::new(
            BrowserRefusalCode::BrowserActionUnavailable,
            "the browser returned an invalid opaque download id",
        ));
    }
    let file = root.join(guid);
    let metadata = std::fs::symlink_metadata(&file).map_err(|_| {
        BrowserRefusal::new(
            BrowserRefusalCode::BrowserActionUnavailable,
            "the completed download could not be proven inside the approved directory",
        )
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(BrowserRefusal::new(
            BrowserRefusalCode::BrowserActionUnavailable,
            "the completed download is not a direct regular file",
        ));
    }
    let canonical = std::fs::canonicalize(&file).map_err(|_| {
        BrowserRefusal::new(
            BrowserRefusalCode::BrowserActionUnavailable,
            "the completed download could not be canonicalized",
        )
    })?;
    if canonical.parent() != Some(root) {
        return Err(BrowserRefusal::new(
            BrowserRefusalCode::BrowserActionUnavailable,
            "the completed download escaped the approved directory",
        ));
    }
    Ok(metadata.len())
}

// 【補足】ブラウザー全体のダウンロード設定を既定（default）に戻し、イベント送信も止める。
// 成功・失敗・タイムアウトのどの経路でも invoke() から必ず呼ばれる。戻せなかった場合の
// エラーは `let _ =` で意図的に無視する（後始末で失敗しても元の結果を優先するため）。
async fn reset_download_behavior(conn: &CdpConnection) {
    let _ = conn
        .call(
            None,
            "Browser.setDownloadBehavior",
            json!({ "behavior": "default", "eventsEnabled": false }),
        )
        .await;
}

// 【補足】await_download() の結果。Rust の enum は各バリアントがデータを持てる
// （Java の sealed interface + record に近い）。
enum DownloadEventOutcome {
    Completed { guid: String },
    Canceled { guid: String },
    EventStreamClosed,
}

// 【補足】CDP イベントを順に受け取り、今回のダウンロードの完了/キャンセルを待つ。
//   1. Browser.downloadWillBegin のうち、期待するフレーム（ref が属するフレーム）から
//      始まった最初の 1 件の GUID を observed_guid に記録する（他タブのダウンロードは無視）。
//   2. 以降は Browser.downloadProgress のうち同じ GUID のものだけを見て、
//      state が completed / canceled になったら結果を返す。
//   3. 接続が閉じてイベントが来なくなったら EventStreamClosed を返す。
// observed_guid を &mut で外から受け取るのは、呼び出し側でタイムアウトした場合にも
// 途中まで分かった GUID を使って部分ファイルを削除できるようにするため。
async fn await_download(
    events: &mut tokio::sync::mpsc::UnboundedReceiver<super::cdp_ws::CdpEvent>,
    expected_frame_id: &str,
    observed_guid: &mut Option<String>,
) -> DownloadEventOutcome {
    while let Some(event) = events.recv().await {
        match event.method.as_str() {
            "Browser.downloadWillBegin" if observed_guid.is_none() => {
                if event.params.get("frameId").and_then(Value::as_str) != Some(expected_frame_id) {
                    continue;
                }
                *observed_guid = event
                    .params
                    .get("guid")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
            }
            "Browser.downloadProgress" => {
                let Some(guid) = observed_guid.as_deref() else {
                    continue;
                };
                if event.params.get("guid").and_then(Value::as_str) != Some(guid) {
                    continue;
                }
                match event.params.get("state").and_then(Value::as_str) {
                    Some("completed") => {
                        return DownloadEventOutcome::Completed {
                            guid: guid.to_owned(),
                        }
                    }
                    Some("canceled") => {
                        return DownloadEventOutcome::Canceled {
                            guid: guid.to_owned(),
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    DownloadEventOutcome::EventStreamClosed
}

// 【補足】失敗・キャンセル・タイムアウト時に、書きかけのファイルを削除する。
// 削除してよいと証明できた場合（安全な GUID、通常ファイル、正規化後も root 直下）だけ
// 消し、それ以外は何もしない。誤って保存先の外のファイルを消さないための多重チェック。
fn remove_proven_partial(root: &Path, guid: Option<&str>) {
    let Some(guid) = guid.filter(|guid| is_safe_guid(guid)) else {
        return;
    };
    let path = root.join(guid);
    let Ok(metadata) = std::fs::symlink_metadata(&path) else {
        return;
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return;
    }
    let Ok(canonical) = std::fs::canonicalize(&path) else {
        return;
    };
    if canonical.parent() == Some(root) {
        let _ = std::fs::remove_file(canonical);
    }
}

#[async_trait]
impl Tool for BrowserDownloadTool {
    fn def(&self) -> &ToolDef {
        &self.def
    }

    // 【補足】ツール本体。処理の流れは次のとおり。
    //   1. 必須引数を取り出す（どれか 1 つでも欠ければそのエラーを返す）
    //   2. MCP ホストの承認フラグと保存先ディレクトリを検証する
    //   3. 対象タブの変更ロックと、プロセス全体のダウンロードロックを取る
    //   4. セッション/タブ/ref がまだ有効かを再検証し、ref の DOM ノードを解決する
    //   5. イベント購読 → ダウンロード許可設定 → 要素のクリック
    //   6. 完了イベントを最大 30 秒待ち、設定を既定に戻してから結果を判定する
    async fn invoke(&self, args: Value) -> ToolResult {
        let (session, target_id, tab_id, ext_ref, destination_raw) = match (
            explicit_session(&args),
            args.require_str("target_id"),
            args.require_str("tab_id"),
            args.require_str("ref"),
            args.require_str("destination_root"),
        ) {
            (Ok(session), Ok(target), Ok(tab), Ok(ext_ref), Ok(destination)) => {
                (session, target, tab, ext_ref, destination)
            }
            (Err(error), _, _, _, _)
            | (_, Err(error), _, _, _)
            | (_, _, Err(error), _, _)
            | (_, _, _, Err(error), _)
            | (_, _, _, _, Err(error)) => return error,
        };

        // 【補足】承認フラグは MCP ホストの承認経路だけが注入する（server.rs / serve.rs 参照）。
        // true 以外（未指定・false・文字列など）はすべて未承認として扱う。
        if args
            .get(MCP_HOST_DOWNLOAD_APPROVAL_ARG)
            .and_then(Value::as_bool)
            != Some(true)
        {
            return consent_required();
        }
        let destination_root = match validate_destination_root(&destination_raw) {
            Ok(root) => root,
            Err(error) => return error,
        };

        // 【補足】`_mutation` は関数を抜けるまでロックを保持するためのガード変数。
        // Rust では変数がスコープを外れると自動で解放（Drop）されるので、明示的な unlock は不要
        // （Java の try-with-resources に近い）。`_` だけにすると即座に破棄されるため名前を付けている。
        let _mutation = match self
            .engine
            .lock_mutation(&session, &target_id, &tab_id)
            .await
        {
            Ok(guard) => guard,
            Err(refusal) => return refusal.to_tool_result(),
        };
        // Download routing is browser-wide rather than tab-scoped. Serialize
        // these bounded mutations process-wide so two exact tabs cannot race
        // to replace each other's approved destination.
        // ダウンロード先の設定はタブ単位ではなくブラウザー全体に及ぶ。
        // 厳密に指定した別々のタブが、互いに承認された保存先を競合して
        // 置き換えないよう、期間を限定したこれらの変更をプロセス単位で直列化する。
        let _download_mutation = browser_download_gate().lock().await;
        let validated = match self
            .engine
            .revalidate_for_mutation(&session, &target_id, Some(&tab_id))
            .await
        {
            Ok(validated) => validated,
            Err(refusal) => return refusal.to_tool_result(),
        };
        let entry = match self
            .engine
            .store
            .resolve_ref(&session, &target_id, &tab_id, &ext_ref)
        {
            Ok(entry) => entry,
            Err(refusal) => return refusal.to_tool_result(),
        };
        // 【補足】アクセシビリティ情報由来の ref（semantic）で、クリック操作を宣言していない
        // 要素は押下対象として不適切なので拒否する。
        if entry.semantic && !entry.actions.contains(&BrowserActionKind::Click) {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserActionUnavailable,
                "the semantic ref does not declare an activation action",
            )
            .to_tool_result();
        }
        let ref_session = match self
            .engine
            .frame_session_for_mutation(&session, &target_id, &tab_id, &validated, &entry.frame)
            .await
        {
            Ok(session) => session,
            Err(refusal) => return refusal.to_tool_result(),
        };

        let frame_tree = match validated
            .conn
            .call(Some(&validated.cdp_session), "Page.getFrameTree", json!({}))
            .await
        {
            Ok(tree) => tree,
            Err(_) => {
                return BrowserRefusal::new(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    "the exact tab's main frame could not be proven",
                )
                .to_tool_result()
            }
        };
        let Some(main_frame_id) = main_frame_id(&frame_tree).map(str::to_owned) else {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserRouteUnavailable,
                "Page.getFrameTree did not identify the exact tab's main frame",
            )
            .to_tool_result();
        };
        // 【補足】ダウンロードイベントを照合するフレーム ID。ref が iframe 内の要素なら
        // そのフレーム ID、そうでなければメインフレームの ID を使う。
        let expected_frame_id = entry
            .frame
            .identity
            .as_ref()
            .map(|identity| identity.frame_id.clone())
            .unwrap_or(main_frame_id);

        // 【補足】ref が保持している backendNodeId から、JavaScript 側のオブジェクト参照
        // （objectId）を得る。ページが再描画されてノードが消えていれば stale（古い ref）として拒否。
        let resolved = match validated
            .conn
            .call(
                Some(&ref_session),
                "DOM.resolveNode",
                json!({ "backendNodeId": entry.backend_node_id }),
            )
            .await
        {
            Ok(resolved) => resolved,
            Err(_) => {
                return BrowserRefusal::new(
                    BrowserRefusalCode::BrowserRefStale,
                    "the download ref no longer resolves in the live page",
                )
                .to_tool_result()
            }
        };
        let Some(object_id) = resolved
            .get("object")
            .and_then(|object| object.get("objectId"))
            .and_then(Value::as_str)
            .map(str::to_owned)
        else {
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserRefStale,
                "the download ref has no live page object",
            )
            .to_tool_result();
        };

        // Browser events are endpoint-wide. Subscribe before enabling and
        // triggering so no matching event can be lost between command replies.
        // ブラウザーのイベントはエンドポイント全体で発生する。コマンドの応答の
        // 合間に対応するイベントを取りこぼさないよう、有効化や実行の前に購読する。
        let mut events = validated.conn.subscribe();
        if validated
            .conn
            .call(
                None,
                "Browser.setDownloadBehavior",
                json!({
                    "behavior": "allowAndName",
                    "downloadPath": download_path_for_cdp(&destination_root),
                    "eventsEnabled": true
                }),
            )
            .await
            .is_err()
        {
            reset_download_behavior(&validated.conn).await;
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserActionUnavailable,
                "the browser could not configure the approved download",
            )
            .to_tool_result();
        }

        // 【補足】要素の click() を JavaScript で実行する。userGesture: true にしないと、
        // ブラウザーが「ユーザー操作ではない」と判断してダウンロードをブロックすることがある。
        // awaitPromise: false なのはクリック後の処理完了を待たず、ダウンロードイベントで判定するため。
        let trigger = validated
            .conn
            .call(
                Some(&ref_session),
                "Runtime.callFunctionOn",
                json!({
                    "objectId": object_id,
                    "functionDeclaration": "function() { this.click(); }",
                    "userGesture": true,
                    "awaitPromise": false
                }),
            )
            .await;
        let trigger_failed = trigger
            .as_ref()
            .map_or(true, |result| result.get("exceptionDetails").is_some());
        if trigger_failed {
            reset_download_behavior(&validated.conn).await;
            return BrowserRefusal::new(
                BrowserRefusalCode::BrowserRefStale,
                "the exact download ref could not be activated",
            )
            .to_tool_result();
        }

        // 【補足】tokio::time::timeout で待機全体に 30 秒の上限を付ける。結果に関係なく
        // 直後に reset_download_behavior() でブラウザー全体の設定を必ず元に戻す。
        let mut observed_guid = None;
        let outcome = tokio::time::timeout(
            DOWNLOAD_TIMEOUT,
            await_download(&mut events, &expected_frame_id, &mut observed_guid),
        )
        .await;
        reset_download_behavior(&validated.conn).await;

        match outcome {
            Ok(DownloadEventOutcome::Completed { guid }) => {
                match completed_download_size(&destination_root, &guid) {
                    Ok(bytes) => ToolResult::text("browser download completed").with_structured(
                        json!({ "status": "completed", "download_id": guid, "bytes": bytes }),
                    ),
                    Err(refusal) => refusal.to_tool_result(),
                }
            }
            Ok(DownloadEventOutcome::Canceled { guid }) => {
                remove_proven_partial(&destination_root, Some(&guid));
                BrowserRefusal::new(
                    BrowserRefusalCode::BrowserActionUnavailable,
                    "the approved browser download was canceled",
                )
                .to_tool_result()
            }
            Ok(DownloadEventOutcome::EventStreamClosed) => {
                remove_proven_partial(&destination_root, observed_guid.as_deref());
                BrowserRefusal::new(
                    BrowserRefusalCode::BrowserActionUnavailable,
                    "the browser connection closed before the approved download completed",
                )
                .to_tool_result()
            }
            Err(_) => {
                remove_proven_partial(&destination_root, observed_guid.as_deref());
                BrowserRefusal::new(
                    BrowserRefusalCode::BrowserActionUnavailable,
                    "the approved browser download did not complete within 30 seconds",
                )
                .to_tool_result()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    // 【補足】ここでは CDP を使わない純粋なファイルシステム検証だけを単体テストする。
    // tempfile::tempdir() はテスト終了時に自動削除される一時ディレクトリを作る。
    use super::*;

    // 【補足】相対パス・存在しないパスは拒否し、正規化済みの実在ディレクトリだけ受け入れることを確認。
    #[test]
    fn destination_must_be_absolute_existing_canonical_directory() {
        assert!(validate_destination_root("relative").is_err());
        let parent = tempfile::tempdir().unwrap();
        let missing = parent.path().join("does-not-exist");
        assert!(validate_destination_root(missing.to_str().unwrap()).is_err());

        let root = tempfile::tempdir().unwrap();
        let canonical = std::fs::canonicalize(root.path()).unwrap();
        assert_eq!(
            validate_destination_root(canonical.to_str().unwrap()).unwrap(),
            canonical
        );
    }

    // 【補足】保存先に通常ファイルを指定した場合に拒否されることを確認。
    #[test]
    fn destination_rejects_regular_files() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("not-a-directory");
        std::fs::write(&file, b"x").unwrap();
        assert!(validate_destination_root(file.to_str().unwrap()).is_err());
    }

    // 【補足】保存先がシンボリックリンクなら、リンク先が正当なディレクトリでも拒否することを確認
    // （Unix 系のみ実行）。
    #[cfg(unix)]
    #[test]
    fn destination_rejects_symlink_root() {
        use std::os::unix::fs::symlink;

        let parent = tempfile::tempdir().unwrap();
        let real = parent.path().join("real");
        let link = parent.path().join("link");
        std::fs::create_dir(&real).unwrap();
        symlink(&real, &link).unwrap();
        assert!(validate_destination_root(link.to_str().unwrap()).is_err());
    }

    // 【補足】完了確認が「保存先直下の GUID 名ファイル」だけを認め、"../escape" のような
    // パストラバーサルや存在しないファイルを拒否することを確認。
    #[test]
    fn completion_proof_accepts_only_direct_regular_guid_file() {
        let root = tempfile::tempdir().unwrap();
        let canonical = std::fs::canonicalize(root.path()).unwrap();
        std::fs::write(canonical.join("opaque-guid"), b"abc").unwrap();
        assert_eq!(
            completed_download_size(&canonical, "opaque-guid").unwrap(),
            3
        );
        assert!(completed_download_size(&canonical, "../escape").is_err());
        assert!(completed_download_size(&canonical, "missing").is_err());
    }

    // 【補足】部分ファイル削除が不正な GUID では何も消さず、正当な GUID のファイルだけを
    // 消すことを確認（誤削除防止の回帰テスト）。
    #[test]
    fn partial_cleanup_is_confined_to_a_direct_guid_file() {
        let root = tempfile::tempdir().unwrap();
        let canonical = std::fs::canonicalize(root.path()).unwrap();
        let partial = canonical.join("opaque-guid");
        std::fs::write(&partial, b"partial").unwrap();

        remove_proven_partial(&canonical, Some("../escape"));
        assert!(partial.exists());

        remove_proven_partial(&canonical, Some("opaque-guid"));
        assert!(!partial.exists());
    }

    // 【補足】通常のパスは CDP 向け変換で変化しないことを確認。
    #[test]
    fn cdp_download_path_preserves_ordinary_paths() {
        let path = Path::new("/tmp/approved-downloads");
        assert_eq!(download_path_for_cdp(path), path.to_string_lossy());
    }

    // 【補足】Windows の verbatim 接頭辞（\\?\ と \\?\UNC\）だけが除去されることを確認。
    #[cfg(target_os = "windows")]
    #[test]
    fn cdp_download_path_removes_only_windows_verbatim_prefixes() {
        assert_eq!(
            download_path_for_cdp(Path::new(r"\\?\C:\approved\downloads")),
            r"C:\approved\downloads"
        );
        assert_eq!(
            download_path_for_cdp(Path::new(r"\\?\UNC\server\share\downloads")),
            r"\\server\share\downloads"
        );
    }
}
