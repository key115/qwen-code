//! Acting `browser_prepare` implementation for driver-owned Chromium profiles.
//!
//! ドライバーが所有する Chromium プロファイルの
//! ために実際の準備を行う `browser_prepare` の実装。

// 【補足】このファイルの役割: MCP ツール `browser_prepare` の実処理（BrowserEngine::prepare_browser）。
// CDP で操作できるブラウザーのエンドポイント（DevTools の WebSocket URL）を用意する。経路は 3 つ:
//   1. プラットフォームアダプター（platform.rs の BrowserPlatform 実装）が既存の所有済みエンドポイントを見つけられればそれを使う。
//   2. 見つからず allow_launch=true なら、ドライバー専用の「分離プロファイル」で新しい Chromium を起動する
//      （ユーザーの普段のブラウザーには触れない。ManagedBrowser としてセッション終了時に後片付けする）。
//   3. strategy=existing_profile なら、ユーザーがログイン済みの既存プロファイルへ接続する（attach_existing_profile）。
//      権限モード・承認・リモートデバッグ有効化の UI 操作・同意ダイアログ処理などを厳密な順序で行う。
// - 呼び出し元: tools.rs の browser_prepare ツール（`self.engine.prepare_browser(request)`）。
// - 後片付け: engine.rs のセッション終了フックから cleanup_prepared_session() が呼ばれる。

use std::fs::{self, OpenOptions};
use std::future::Future;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::engine::unsupported_engine_refusal;
use super::platform::{
    BrowserConsentOutcome, BrowserConsentRequest, ExistingProfileSetupOutcome,
    ExistingProfileSetupRequest, PrepareAction, PrepareAttachment, PrepareAttachmentKind,
    PrepareOutcome, PrepareProfile, PrepareProfileMode, PrepareRequest, PrepareSideEffects,
    PrepareStrategy,
};
use super::refusal::{BrowserRefusal, BrowserRefusalCode};
use super::types::{
    BrowserEngineFamily, EndpointOwnershipMethod, EndpointOwnershipProof, OwnedEndpoint,
};
use super::BrowserEngine;

// 【補足】ドライバーが作成したプロファイルディレクトリに置く「所有の目印」ファイル名とその形式名。
// 削除や再利用の前にこのマーカーを確認し、ユーザーの本物のプロファイルを誤って消さないようにする。
const PROFILE_MARKER: &str = ".qwen-cua-driver-owned-profile.json";
const PROFILE_SCHEMA: &str = "qwen-cua-driver-browser-profile-v1";

// 【補足】プロファイル指定の検証。
// - isolated_new: 毎回新規の使い捨てプロファイル。name は指定不可。
// - isolated_named: 名前付きで再利用されるプロファイル。name は 1〜64 文字の英数字・'-'・'_' のみ
//   （パス区切りや ".." を含めさせず、ディレクトリトラバーサルを防ぐため）。
fn validate_profile(profile: &PrepareProfile) -> Result<(), BrowserRefusal> {
    match profile.mode {
        PrepareProfileMode::IsolatedNew => {
            if profile.name.is_some() {
                return Err(refusal(
                    BrowserRefusalCode::BrowserConsentRequired,
                    "profile.name is not valid with mode=isolated_new",
                ));
            }
        }
        PrepareProfileMode::IsolatedNamed => {
            let Some(name) = profile.name.as_deref() else {
                return Err(refusal(
                    BrowserRefusalCode::BrowserConsentRequired,
                    "profile.name is required with mode=isolated_named",
                ));
            };
            if name.is_empty()
                || name.len() > 64
                || !name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            {
                return Err(refusal(
                    BrowserRefusalCode::BrowserConsentRequired,
                    "profile.name must be 1-64 ASCII letters, digits, '-' or '_'",
                ));
            }
        }
    }
    Ok(())
}

// 【補足】ソケット獲得（claim）と、ブラウザーが出すかもしれない同意ダイアログの処理（consent）を並行して待つ。
// `tokio::select!` は複数の Future のうち先に完了したほうを採用する（Java の CompletableFuture.anyOf に近い）。
//   - claim が先に終われば、その結果を返す（同意画面は表示されなかった扱い＝false）。
//   - consent が先に終わり Accepted なら、同じ claim の完了を待って返す（表示あり＝true）。
//   - NotPresent（同意画面がなかった）なら claim を待つ（表示なし＝false）。consent がエラーなら拒否を返す。
// claim を `&mut Pin<Box<..>>` で受けるのは、select! で途中まで進んだ同じ Future を後で続けて await するため。
async fn claim_with_optional_consent<T, Claim, Consent>(
    claim: &mut Pin<Box<Claim>>,
    consent: Consent,
) -> Result<(anyhow::Result<T>, bool), BrowserRefusal>
where
    Claim: Future<Output = anyhow::Result<T>>,
    Consent: Future<Output = Result<BrowserConsentOutcome, BrowserRefusal>>,
{
    let mut consent = Box::pin(consent);
    tokio::select! {
        result = claim.as_mut() => Ok((result, false)),
        outcome = consent.as_mut() => match outcome? {
            BrowserConsentOutcome::Accepted => Ok((claim.as_mut().await, true)),
            BrowserConsentOutcome::NotPresent => Ok((claim.as_mut().await, false)),
        },
    }
}

// 【補足】同意を受け入れた後に限り、失敗した claim を 1 回だけ新しい接続で再試行する（下の Windows Chrome のコメント参照）。
// 戻り値は（最終結果, 最初の失敗エラー）。同意なし、または初回成功なら retry の Future は一度も await されない。
async fn retry_claim_after_accepted_consent<T, Retry>(
    initial: anyhow::Result<T>,
    accepted_consent: bool,
    retry: Retry,
) -> (anyhow::Result<T>, Option<anyhow::Error>)
where
    Retry: Future<Output = anyhow::Result<T>>,
{
    match initial {
        Ok(value) => (Ok(value), None),
        Err(initial_error) if accepted_consent => (retry.await, Some(initial_error)),
        Err(error) => (Err(error), None),
    }
}

// 【補足】既存プロファイルのセットアップで既に起きた副作用（設定ページを開いた、リモートデバッグを有効化した、
// ウィンドウを前面化した等）を、拒否の detail に記録する。失敗しても「何が変わったか」を呼び出し側
// （AI エージェントやユーザー）が把握できるようにするため。副作用が一つもなければ元の拒否をそのまま返す。
// 元の detail は "cause" に退避される。
fn with_setup_side_effects(
    mut error: BrowserRefusal,
    setup: &ExistingProfileSetupOutcome,
) -> BrowserRefusal {
    if !setup.opened_setup_page
        && !setup.closed_setup_page
        && !setup.enabled_remote_debugging
        && !setup.used_bounded_pixel_fallback
        && !setup.focused_setup_address_field
        && !setup.foregrounded_window
        && !setup.injected_global_input
    {
        return error;
    }
    let cause = error.detail.take();
    error.detail = Some(serde_json::json!({
        "setup_side_effects": {
            "opened_setup_page": setup.opened_setup_page,
            "closed_setup_page": setup.closed_setup_page,
            "focused_setup_address_field": setup.focused_setup_address_field,
            "enabled_remote_debugging": setup.enabled_remote_debugging,
            "used_bounded_pixel_fallback": setup.used_bounded_pixel_fallback,
            "foregrounded_window": setup.foregrounded_window,
            "injected_global_input": setup.injected_global_input,
        },
        "cause": cause,
    }));
    error
}

// 【補足】上の with_setup_side_effects に加え、同意ダイアログを表示した事実（displayed_consent_prompt）も detail に追記する。
fn with_prepare_side_effects(
    mut error: BrowserRefusal,
    setup: &ExistingProfileSetupOutcome,
    displayed_consent_prompt: bool,
) -> BrowserRefusal {
    error = with_setup_side_effects(error, setup);
    if !displayed_consent_prompt {
        return error;
    }
    let mut detail = match error.detail.take() {
        Some(serde_json::Value::Object(detail)) => detail,
        Some(cause) => {
            let mut detail = serde_json::Map::new();
            detail.insert("cause".to_owned(), cause);
            detail
        }
        None => serde_json::Map::new(),
    };
    detail.insert(
        "displayed_consent_prompt".to_owned(),
        serde_json::Value::Bool(true),
    );
    error.detail = Some(serde_json::Value::Object(detail));
    error
}

// 【補足】既存プロファイルのセットアップを「確定（commit）するか取り消す（abort）か」まで管理するガード。
// Java の try-with-resources / finally に近い考え方で、確定前にスコープを抜けると Drop で自動的にロールバックする。
// request が Some の間は未確定、commit/abort 後は None になる。
struct PendingExistingProfileSetup {
    platform: Arc<dyn super::platform::BrowserPlatform>,
    request: Option<ExistingProfileSetupRequest>,
}

impl PendingExistingProfileSetup {
    fn new(
        platform: Arc<dyn super::platform::BrowserPlatform>,
        request: ExistingProfileSetupRequest,
    ) -> Self {
        Self {
            platform,
            request: Some(request),
        }
    }

    // 【補足】セットアップを取り消す（例: 有効化したリモートデバッグ設定を元に戻す）。プラットフォーム側が
    // 最終的な拒否（取り消し結果を反映したもの）を返す。既に確定済みなら元の error をそのまま返す。
    async fn abort(&mut self, error: BrowserRefusal) -> BrowserRefusal {
        let Some(request) = self.request.clone() else {
            return error;
        };
        let result = self
            .platform
            .abort_existing_profile_setup(request, error)
            .await;
        self.request = None;
        result
    }

    // 【補足】セットアップを確定する（platform.rs の commit_existing_profile_setup。実装は自分が開いた一時設定タブを閉じる）。
    // 戻り値の bool は設定タブを閉じたかどうかで、呼び出し側で setup.closed_setup_page に代入される。失敗時は request を残し、Drop でロールバックされる。
    async fn commit(&mut self) -> Result<bool, BrowserRefusal> {
        let request = self.request.clone().ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserBindingStale,
                "the pending browser setup was already finalized",
            )
        })?;
        let result = self.platform.commit_existing_profile_setup(request).await;
        if result.is_ok() {
            self.request = None;
        }
        result
    }
}

// 【補足】Drop（Java のデストラクタ的なもの。スコープ終了時に自動で呼ばれる）は async にできないため、
// 現在の tokio ランタイムに取り消し処理を spawn して非同期に実行させる（結果は待たない）。
// ランタイム外で drop された場合は何もしない。
impl Drop for PendingExistingProfileSetup {
    fn drop(&mut self) {
        let Some(request) = self.request.take() else {
            return;
        };
        let platform = self.platform.clone();
        let error = refusal(
            BrowserRefusalCode::BrowserBindingStale,
            "the existing-profile setup request ended before commit; rolling back its exact pending setup",
        );
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _ = platform.abort_existing_profile_setup(request, error).await;
            });
        }
    }
}

// 【補足】マーカーファイルの JSON 内容。schema・mode・name がすべて一致したときだけ「ドライバー所有」と認める。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct ProfileMarker {
    schema: String,
    mode: PrepareProfileMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
}

// 【補足】prepare_profile() の結果。created は今回新規作成したか、delete_on_cleanup は後片付け時に削除するか
// （isolated_new のときだけ true。名前付きは再利用するので残す）。
struct PreparedProfile {
    path: PathBuf,
    created: bool,
    delete_on_cleanup: bool,
    marker: ProfileMarker,
}

// 【補足】ドライバーが起動した分離ブラウザー 1 つ分の管理情報。engine.rs の managed_browsers に保持され、
// 所有セッション（owner_sessions）が終了して Vec から取り除かれると Drop でプロセス終了とプロファイル削除が行われる。
// owned_pid は Child の PID と異なる場合がある（Windows ARM の Edge のようにランチャーから役割が移る場合）。
pub(crate) struct ManagedBrowser {
    child: Child,
    owned_pid: i64,
    profile: PathBuf,
    delete_profile: bool,
    marker: ProfileMarker,
    owner_sessions: Vec<String>,
}

// 【補足】後片付けの手順:
//   1. Unix: プロセスグループごと SIGKILL（`-pgid` を kill に渡すとグループ全体が対象）。
//   2. Windows: owned_pid が Child と違えば taskkill /T でそのプロセスツリーを終了。
//   3. Child 自体を kill して wait（ゾンビプロセスを残さない）。
//   4. delete_profile かつマーカーが一致する場合だけプロファイルディレクトリを削除する。
impl Drop for ManagedBrowser {
    fn drop(&mut self) {
        #[cfg(unix)]
        unsafe {
            // The isolated browser is spawned as its own process group. Chrome
            // fans out into renderer/utility descendants, so killing only the
            // root Child can leave profile writers alive after cleanup.
            // 分離したブラウザーは独立のプロセスグループとして起動する。Chrome が
            // レンダラーやユーティリティーの子孫プロセスを起動するため、ルートの Child だけを
            // 終了すると後片付けの後もプロファイルへの書き込みを行うプロセスが残ることがある。
            libc::kill(-(self.child.id() as i32), libc::SIGKILL);
        }
        #[cfg(target_os = "windows")]
        if self.owned_pid != i64::from(self.child.id()) {
            // Edge on Windows ARM may use a short-lived launcher process and
            // transfer the browser role to a descendant. The listener owner
            // was attested inside that driver-spawned process tree, so reap
            // that exact process tree when its owning session ends.
            // Windows ARM 版 Edge は短時間だけ動くランチャープロセスを使い、子孫へブラウザーの役割を
            // 引き継ぐことがある。リスナーの所有者がドライバー自身の起動したプロセスツリー内にあることを
            // 確認済みなので、所有セッションの終了時にはそのツリーを対象にプロセスを回収する。
            let _ = Command::new("taskkill.exe")
                .args(["/PID", &self.owned_pid.to_string(), "/T", "/F"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        if self.delete_profile && profile_matches_marker(&self.profile, &self.marker) {
            let _ = fs::remove_dir_all(&self.profile);
        }
    }
}

// 【補足】engine.rs の BrowserEngine.managed_browsers の型。複数タスクから触るため Mutex で保護する。
pub(crate) type ManagedBrowsers = Mutex<Vec<ManagedBrowser>>;

fn refusal(code: BrowserRefusalCode, message: impl Into<String>) -> BrowserRefusal {
    BrowserRefusal::new(code, message)
}

// 【補足】分離プロファイルを置くルートディレクトリを決める。環境変数 CUA_DRIVER_BROWSER_PROFILE_ROOT が最優先。
// 既定値は OS ごと: Windows は %LOCALAPPDATA%\QwenCuaDriver\BrowserProfiles、
// macOS は ~/Library/Application Support/QwenCuaDriver/BrowserProfiles、
// その他 Unix は $XDG_STATE_HOME（なければ ~/.local/state）/qwen-cua-driver/browser-profiles。
// `#[cfg(...)]` はコンパイル時の条件分岐で、対象 OS 向けの `let root` だけがビルドに含まれる。
fn profile_root() -> Result<PathBuf, BrowserRefusal> {
    if let Some(root) = std::env::var_os("CUA_DRIVER_BROWSER_PROFILE_ROOT") {
        return Ok(PathBuf::from(root));
    }
    #[cfg(target_os = "windows")]
    let root = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .map(|path| path.join("QwenCuaDriver").join("BrowserProfiles"));
    #[cfg(target_os = "macos")]
    let root = std::env::var_os("HOME").map(PathBuf::from).map(|path| {
        path.join("Library")
            .join("Application Support")
            .join("QwenCuaDriver")
            .join("BrowserProfiles")
    });
    #[cfg(all(unix, not(target_os = "macos")))]
    let root = std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .map(|path| path.join(".local").join("state"))
        })
        .map(|path| path.join("qwen-cua-driver").join("browser-profiles"));
    root.ok_or_else(|| {
        refusal(
            BrowserRefusalCode::BrowserRouteUnavailable,
            "could not resolve the current user's driver-owned profile directory",
        )
    })
}

// 【補足】マーカーを読む。パスがシンボリックリンクだったり実ディレクトリでなければ None
// （symlink を辿らせて別の場所を削除させる攻撃を防ぐため、symlink_metadata で確認している）。
fn read_profile_marker(path: &Path) -> Option<ProfileMarker> {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return None;
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return None;
    }
    let Ok(bytes) = fs::read(path.join(PROFILE_MARKER)) else {
        return None;
    };
    serde_json::from_slice::<ProfileMarker>(&bytes)
        .ok()
        .filter(|marker| marker.schema == PROFILE_SCHEMA)
}

fn profile_matches_marker(path: &Path, expected: &ProfileMarker) -> bool {
    read_profile_marker(path).is_some_and(|marker| marker == *expected)
}

// 【補足】起動失敗時などに、今回作った使い捨てプロファイルをマーカー確認のうえ削除する。
fn cleanup_created_profile(profile: &PreparedProfile) {
    if profile.delete_on_cleanup && profile_matches_marker(&profile.path, &profile.marker) {
        let _ = fs::remove_dir_all(&profile.path);
    }
}

// 【補足】Linux 用の追加起動オプション。--password-store=basic は OS のキーリング連携を避ける（パスワード入力ダイアログ防止）、
// --ozone-platform=x11 は X11 で動かす指定。--no-sandbox はテスト VM 用（CUA_E2E_BROWSER_NO_SANDBOX=1 のときのみ）。
#[cfg(target_os = "linux")]
fn configure_linux_isolated_browser_command(command: &mut Command, no_sandbox: bool) {
    command.arg("--password-store=basic");
    command.arg("--ozone-platform=x11");
    if no_sandbox {
        command.arg("--no-sandbox");
    }
}

// 【補足】分離ブラウザーの起動コマンドを組み立てる。
// - process_group(0): Unix で新しいプロセスグループにする（ManagedBrowser::drop でグループごと終了できるように）。
// - --remote-debugging-port=0: 空いているポートを OS に選ばせ、実際のポートはプロファイル内の DevToolsActivePort に書かれる。
// - --user-data-dir: 専用プロファイル。その他は初回起動画面・拡張機能・バックグラウンド通信などを無効化し、決定的な状態にする。
// - CUA_E2E_BROWSER_STDERR が設定されていれば stderr を親に流す（デバッグ用）。
fn isolated_browser_command(executable: &str, profile: &Path) -> Command {
    let mut command = Command::new(executable);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    command
        .arg("--remote-debugging-port=0")
        .arg(format!("--user-data-dir={}", profile.display()))
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--disable-background-networking")
        .arg("--disable-component-update")
        .arg("--disable-default-apps")
        .arg("--disable-extensions");
    #[cfg(target_os = "windows")]
    command
        .arg("--window-position=40,40")
        .arg("--window-size=900,640");
    #[cfg(target_os = "linux")]
    {
        let no_sandbox = std::env::var("CUA_E2E_BROWSER_NO_SANDBOX").as_deref() == Ok("1");
        configure_linux_isolated_browser_command(&mut command, no_sandbox);
    }
    let stderr = if std::env::var_os("CUA_E2E_BROWSER_STDERR").is_some() {
        Stdio::inherit()
    } else {
        Stdio::null()
    };
    command
        .arg("about:blank")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(stderr);
    command
}

// 【補足】起動したプロセスが正常終了しても「ランチャーが子孫に役割を渡しただけ」とみなしてよいか。
// Windows だけ true になりうる（Windows ARM の Edge 対策）。他の OS では正常終了も失敗扱い。
fn clean_spawn_exit_can_be_launcher_handoff(status: &ExitStatus) -> bool {
    #[cfg(target_os = "windows")]
    {
        status.success()
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = status;
        false
    }
}

// 【補足】マーカーファイルを作成する。create_new(true) で既存ファイルがあれば失敗させ（上書き・競合防止）、
// Unix ではパーミッション 0600 にする。sync_all() でディスクへの書き込みを確定させる。
fn write_profile_marker(path: &Path, marker: &ProfileMarker) -> Result<(), BrowserRefusal> {
    let marker_path = path.join(PROFILE_MARKER);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&marker_path).map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserRouteUnavailable,
            format!("could not create the isolated profile ownership marker: {error}"),
        )
    })?;
    let bytes = serde_json::to_vec(marker).expect("serialize profile marker");
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not persist the isolated profile ownership marker: {error}"),
            )
        })
}

// 【補足】分離プロファイルのディレクトリを用意する。手順:
//   1. 指定を検証し、ルートを作成（Unix では 0700 に制限）。ルートが symlink や非ディレクトリなら拒否。
//   2. ディレクトリ名を決める: isolated_new は `isolated-<UUID>`、isolated_named は指定名。
//   3. 既存なら、名前付きモードかつマーカー一致の場合だけ再利用（created=false）。それ以外は拒否。
//   4. 新規なら作成→権限制限→空であることを確認→マーカーを書き込む（失敗時は作ったディレクトリを消す）。
fn prepare_profile(profile: &PrepareProfile) -> Result<PreparedProfile, BrowserRefusal> {
    validate_profile(profile)?;
    let root = profile_root()?;
    fs::create_dir_all(&root).map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserRouteUnavailable,
            format!("could not create the driver-owned profile root: {error}"),
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not restrict the driver-owned profile root: {error}"),
            )
        })?;
    }
    let root_metadata = fs::symlink_metadata(&root).map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserRouteUnavailable,
            format!("could not inspect the driver-owned profile root: {error}"),
        )
    })?;
    if root_metadata.file_type().is_symlink() || !root_metadata.is_dir() {
        return Err(refusal(
            BrowserRefusalCode::BrowserRouteUnavailable,
            "the driver-owned profile root is not a real directory",
        ));
    }
    let leaf = match profile.mode {
        PrepareProfileMode::IsolatedNew => format!("isolated-{}", uuid::Uuid::new_v4()),
        PrepareProfileMode::IsolatedNamed => profile.name.clone().expect("validated profile name"),
    };
    let path = root.join(leaf);
    let marker = ProfileMarker {
        schema: PROFILE_SCHEMA.to_owned(),
        mode: profile.mode,
        name: profile.name.clone(),
    };
    let created = if path.exists() {
        if profile.mode != PrepareProfileMode::IsolatedNamed
            || !profile_matches_marker(&path, &marker)
        {
            return Err(refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                "the requested profile directory exists but is not proven driver-owned",
            ));
        }
        false
    } else {
        fs::create_dir(&path).map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not create an isolated browser profile: {error}"),
            )
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Err(error) = fs::set_permissions(&path, fs::Permissions::from_mode(0o700)) {
                let _ = fs::remove_dir(&path);
                return Err(refusal(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    format!("could not restrict the isolated browser profile: {error}"),
                ));
            }
        }
        let is_empty = fs::read_dir(&path)
            .map_err(|error| {
                refusal(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    format!("could not verify the isolated browser profile: {error}"),
                )
            })?
            .next()
            .is_none();
        if !is_empty {
            return Err(refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                "new isolated browser profile was not empty",
            ));
        }
        if let Err(error) = write_profile_marker(&path, &marker) {
            let _ = fs::remove_dir(&path);
            return Err(error);
        }
        true
    };
    Ok(PreparedProfile {
        path,
        created,
        delete_on_cleanup: profile.mode == PrepareProfileMode::IsolatedNew,
        marker,
    })
}

// 【補足】起動したブラウザーが DevTools エンドポイントを公開するまで最大 20 秒、100ms 間隔でポーリングする。
// プロファイル内の `DevToolsActivePort` ファイル（1 行目: ポート番号、2 行目: `/devtools/browser/<id>`）を読み、
// 127.0.0.1 のそのポートへ TCP 接続できたら OwnedEndpoint（所有証明 = SpawnedByDriver）を返す。
// プロセスが早期終了した場合は（Windows のランチャー引き継ぎを除き）即座に拒否する。
async fn wait_for_spawned_endpoint(
    child: &mut Child,
    profile: &Path,
) -> Result<OwnedEndpoint, BrowserRefusal> {
    let deadline = Instant::now() + Duration::from_secs(20);
    let port_file = profile.join("DevToolsActivePort");
    let mut observed_clean_launcher_exit = false;
    loop {
        if let Some(status) = child.try_wait().map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not inspect the isolated browser process: {error}"),
            )
        })? {
            if clean_spawn_exit_can_be_launcher_handoff(&status) {
                // Edge on Windows ARM can transfer the browser role to a
                // descendant and let its launcher exit successfully. Keep
                // waiting for the driver-owned profile's port file; the live
                // listener and its descendant ownership are attested below.
                // Windows ARM 版 Edge は子孫にブラウザーの役割を引き継いだ後、ランチャーが
                // 正常終了する場合がある。ドライバー所有のプロファイルのポートファイルを待ち続け、
                // 後続の処理で稼働中のリスナーと、その所有者が子孫であることを確認する。
                observed_clean_launcher_exit = true;
            } else {
                return Err(refusal(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    format!("isolated browser exited before exposing DevTools ({status})"),
                ));
            }
        }
        if let Ok(text) = fs::read_to_string(&port_file) {
            let mut lines = text.lines();
            if let (Some(port), Some(path)) = (lines.next(), lines.next()) {
                if let Ok(port) = port.parse::<u16>() {
                    if path.starts_with("/devtools/browser/")
                        && tokio::net::TcpStream::connect(("127.0.0.1", port))
                            .await
                            .is_ok()
                    {
                        return Ok(OwnedEndpoint {
                            ws_url: format!("ws://127.0.0.1:{port}{path}"),
                            http_port: Some(port),
                            ownership: EndpointOwnershipProof {
                                method: EndpointOwnershipMethod::SpawnedByDriver,
                                owner_pid: i64::from(child.id()),
                                listener_pid: None,
                                detail: Some(
                                    "driver-spawned process and private profile port file"
                                        .to_owned(),
                                ),
                            },
                        });
                    }
                }
            }
        }
        if Instant::now() >= deadline {
            return Err(refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                if observed_clean_launcher_exit {
                    "isolated browser launcher exited cleanly, but its process tree did not expose a loopback DevTools endpoint before timeout"
                } else {
                    "isolated browser did not expose a loopback DevTools endpoint before timeout"
                },
            ));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

// 【補足】ポートファイルから得たエンドポイントが、本当に起動したプロセス（またはその子孫）のものかを
// プラットフォームアダプター（discover_spawned_endpoint）で最大 5 秒確認する。別プロセスが同じポートを
// 偽装していないことを保証するための二重確認。一致しなければ BrowserEndpointOwnerMismatch。
async fn attest_spawned_endpoint(
    engine: &BrowserEngine,
    child_pid: i64,
    profile_endpoint: OwnedEndpoint,
) -> Result<OwnedEndpoint, BrowserRefusal> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(live) = engine
            .platform
            .discover_spawned_endpoint(child_pid, &profile_endpoint.ws_url)
            .await?
        {
            if live.http_port == profile_endpoint.http_port
                && live.ws_url == profile_endpoint.ws_url
            {
                let runtime_pid = spawned_runtime_pid(&live.ownership);
                return Ok(OwnedEndpoint {
                    ws_url: live.ws_url,
                    http_port: live.http_port,
                    ownership: EndpointOwnershipProof {
                        method: EndpointOwnershipMethod::SpawnedByDriver,
                        // The platform already proved the exact listener is in
                        // child_pid's process tree. Promote that live process
                        // to the prepared-browser identity so ARM64 launcher
                        // handoffs remain bindable and reapable. Later Windows
                        // reproof normalizes ownership to this stable pid while
                        // retaining any new exact listener separately.
                        // プラットフォームは対象のリスナーが child_pid のプロセスツリー内にあることをすでに確認し
                        // ている。ARM64 ランチャーからの引き継ぎ後にもバインドと回収ができるよう、その稼働中の
                        // プロセスを準備済みブラウザーの識別情報として採用する。Windows で再検証するときも、
                        // この安定した PID に所有情報をそろえ、新たに実際のリスナーが見つかれば別に保持する。
                        owner_pid: runtime_pid,
                        listener_pid: live.ownership.listener_pid,
                        detail: Some(if runtime_pid == child_pid {
                            "driver-owned profile port file plus live loopback socket owner"
                                .to_owned()
                        } else {
                            "driver-owned profile port file plus live loopback socket owner promoted from a short-lived launcher process"
                                    .to_owned()
                        }),
                    },
                });
            }
        }
        if Instant::now() >= deadline {
            return Err(refusal(
                BrowserRefusalCode::BrowserEndpointOwnerMismatch,
                "the isolated browser profile endpoint did not match live loopback socket ownership",
            ));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

// 【補足】実際にリスナーを持つプロセスの PID（あれば）を優先し、なければ所有者 PID を返す。
fn spawned_runtime_pid(ownership: &EndpointOwnershipProof) -> i64 {
    ownership.listener_pid.unwrap_or(ownership.owner_pid)
}

impl BrowserEngine {
    // 【補足】指定 PID が、このセッションのためにドライバーが起動した分離ブラウザーかを判定する。
    // tools.rs から呼ばれ、ドライバー所有のブラウザーかどうかで権限上の扱いを変えるのに使われる。
    pub(crate) fn is_driver_owned_pid_for_session(&self, session: &str, pid: i64) -> bool {
        self.managed_browsers.lock().unwrap().iter().any(|browser| {
            browser.owned_pid == pid && browser.owner_sessions.iter().any(|owner| owner == session)
        })
    }

    // 【補足】セッション終了時の後片付け（engine.rs のセッション終了フックから呼ばれる）。
    // 保護リソースの所有記録を消し、このセッションが所有する ManagedBrowser を Vec から除去する。
    // 除去された要素は drop されるので、ManagedBrowser::drop によりプロセス終了とプロファイル削除が走る。
    pub(crate) fn cleanup_prepared_session(&self, session: &str) {
        self.protected_resource_ownership.remove_session(session);
        self.managed_browsers
            .lock()
            .unwrap()
            .retain(|browser| !browser.owner_sessions.iter().any(|owner| owner == session));
    }

    // 【補足】browser_prepare の本体。手順:
    //   1. strategy=existing_profile なら attach_existing_profile() へ。他の strategy は未対応として拒否。
    //   2. プラットフォームの prepare_endpoint() を試し、成功ならそれを返す。BrowserRequiresSetup 以外の拒否はそのまま返す。
    //   3. allow_launch=false なら「セットアップが必要」で拒否。true なら分離プロファイル指定を検証する。
    //   4. 対象 PID が CDP 対応の Chromium 系かを分類し、実行ファイルのパスを取得する（同じブラウザー製品を起動するため）。
    //   5. プロファイルを用意して起動し、エンドポイントの公開と所有を確認する（失敗時はプロセス終了＋プロファイル削除）。
    //   6. 所有セッション（session と transport_session）にドライバー所有プロセスとして登録し、managed_browsers に追加する。
    // 元の（ユーザーの）ブラウザープロセスは変更も終了もしない。
    pub(crate) async fn prepare_browser(
        &self,
        request: PrepareRequest,
    ) -> Result<PrepareOutcome, BrowserRefusal> {
        if request.strategy == Some(PrepareStrategy::ExistingProfile) {
            return self.attach_existing_profile(request).await;
        }
        if request.strategy.is_some() {
            return Err(refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                "the requested browser preparation strategy is unsupported",
            ));
        }

        match self.platform.prepare_endpoint(request.clone()).await {
            Ok(mut outcome) => {
                if outcome.prepared_pid.is_none() {
                    outcome.prepared_pid = outcome
                        .endpoint
                        .as_ref()
                        .map(|endpoint| endpoint.ownership.owner_pid);
                }
                return Ok(outcome);
            }
            Err(error) if error.code != BrowserRefusalCode::BrowserRequiresSetup => {
                return Err(error)
            }
            Err(_) => {}
        }

        if !request.allow_launch {
            return Err(refusal(
                BrowserRefusalCode::BrowserRequiresSetup,
                "no owned endpoint is available; pass allow_launch=true with an isolated profile and verified approval",
            ));
        }
        let profile_request = request.profile.as_ref().ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserConsentRequired,
                "acting setup requires profile.mode=isolated_new or isolated_named",
            )
        })?;
        validate_profile(profile_request)?;
        let classification = self.platform.classify_browser(request.pid).await?;
        if !classification.supports_cdp || classification.engine != BrowserEngineFamily::Chromium {
            return Err(unsupported_engine_refusal(
                &classification,
                "prepare_isolated_profile",
            ));
        }
        let fingerprint = self.platform.process_fingerprint(request.pid).await?;
        let executable = fingerprint.executable.ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                "could not prove the requested browser executable for isolated launch",
            )
        })?;
        let prepared_profile = prepare_profile(profile_request)?;
        let mut command = isolated_browser_command(&executable, &prepared_profile.path);
        let mut child = command.spawn().map_err(|error| {
            cleanup_created_profile(&prepared_profile);
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not launch an isolated browser process: {error}"),
            )
        })?;
        let endpoint = match wait_for_spawned_endpoint(&mut child, &prepared_profile.path).await {
            Ok(endpoint) => {
                match attest_spawned_endpoint(self, i64::from(child.id()), endpoint).await {
                    Ok(endpoint) => endpoint,
                    Err(error) => {
                        let _ = child.kill();
                        let _ = child.wait();
                        cleanup_created_profile(&prepared_profile);
                        return Err(error);
                    }
                }
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                cleanup_created_profile(&prepared_profile);
                return Err(error);
            }
        };
        let prepared_pid = endpoint.ownership.owner_pid;
        let mut owner_sessions = vec![request.session];
        if let Some(transport_session) = request.transport_session {
            if !owner_sessions.contains(&transport_session) {
                owner_sessions.push(transport_session);
            }
        }
        if let Ok(fingerprint) = self.platform.process_fingerprint(prepared_pid).await {
            for owner in &owner_sessions {
                self.protected_resource_ownership
                    .mark_driver_owned_process(owner, fingerprint.clone());
            }
        }
        self.managed_browsers.lock().unwrap().push(ManagedBrowser {
            child,
            owned_pid: prepared_pid,
            profile: prepared_profile.path,
            delete_profile: prepared_profile.delete_on_cleanup,
            marker: prepared_profile.marker,
            owner_sessions,
        });
        Ok(PrepareOutcome {
            action: PrepareAction::LaunchedIsolatedBrowser,
            endpoint: Some(endpoint),
            message: "Launched a separate driver-owned isolated Chromium process; the requested browser process was not modified or terminated.".to_owned(),
            prepared_pid: Some(prepared_pid),
            side_effects: PrepareSideEffects {
                launched_browser: true,
                created_profile: prepared_profile.created,
                reused_driver_profile: !prepared_profile.created,
                ..PrepareSideEffects::default()
            },
            attachment: None,
        })
    }

    // 【補足】既存（ログイン済み）プロファイルへの接続。ユーザーの個人データに触れるため最も慎重に扱う。手順:
    //   1. 承認経路（ConsentPath）を権限モードから決める:
    //      - Unrestricted: 無制限モード。追加承認なし。
    //      - BoundedManifest: 限定モード。承認済み権限マニフェストがこの呼び出し（pid/window_id）を許可していること。
    //      - LaunchGrant: 起動時に `--grant existing-profile` が与えられている。
    //      - Protected: 埋め込みホストの承認ブローカーがあり、後でユーザーに承認を求める。
    //      いずれでもなければ拒否する。
    //   2. ブラウザーの分類・ネイティブウィンドウ・プロセス識別情報を確認する。
    //   3. エンドポイントがなければプラットフォームに UI 操作でリモートデバッグを有効化させ（setup）、
    //      ウィンドウとプロセスが変わっていないことを再確認する。以降の失敗は setup_guard.abort() でロールバックする。
    //   4. エンドポイントの所有者が承認対象 PID であることを確認する。
    //   5. Protected 経路ならここで初めてホストに承認を求める。
    //   6. 許可（grant）を新しい世代で発行し、古い許可の接続・承認を解放する。
    //   7. ソケットを claim する。500ms で終わらなければブラウザーの同意ダイアログ処理と並行させる。
    //      同意後に失敗した場合は 1 回だけ再接続する。
    //   8. セットアップを commit し、古い世代の ref などを無効化して、get_browser_state で再バインドするよう案内する。
    async fn attach_existing_profile(
        &self,
        request: PrepareRequest,
    ) -> Result<PrepareOutcome, BrowserRefusal> {
        // 【補足】関数内ローカルの enum（Java のローカルクラスのようにこの関数内でだけ使う）。
        enum ConsentPath {
            Protected,
            BoundedManifest,
            LaunchGrant,
            Unrestricted,
        }

        let window_id = request.window_id.ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserConsentRequired,
                "strategy=existing_profile requires an exact window_id approval anchor",
            )
        })?;
        // 【補足】権限モードは、現在のツール呼び出しに付随する認可コンテキストがあればそれを、なければ設定値を使う。
        let mode = crate::tool::current_dispatch_authorization_context()
            .map(|context| context.mode())
            .map(Ok)
            .unwrap_or_else(crate::authorization::configured_permission_mode)
            .map_err(|error| {
                refusal(
                    BrowserRefusalCode::BrowserConsentRequired,
                    format!("permission mode is unavailable: {error}"),
                )
            })?;
        let consent_path = if mode == crate::authorization::PermissionMode::Unrestricted {
            ConsentPath::Unrestricted
        } else if mode == crate::authorization::PermissionMode::Bounded {
            let context = crate::tool::current_dispatch_authorization_context().ok_or_else(|| {
                refusal(
                    BrowserRefusalCode::BrowserConsentRequired,
                    "bounded existing-profile attachment requires a live session authorization context",
                )
            })?;
            let manifest = context.capability_manifest().ok_or_else(|| {
                refusal(
                    BrowserRefusalCode::BrowserConsentRequired,
                    "bounded existing-profile attachment requires an approved capability manifest",
                )
            })?;
            manifest
                .authorize_call(
                    "browser_prepare",
                    &serde_json::json!({
                        "pid": request.pid,
                        "window_id": window_id,
                        "strategy": {"kind": "existing_profile"},
                    }),
                )
                .map_err(|message| refusal(BrowserRefusalCode::BrowserConsentRequired, message))?;
            ConsentPath::BoundedManifest
        } else if crate::authorization::launch_grant_enabled("existing_profile") {
            ConsentPath::LaunchGrant
        } else if self.approval_broker.provider_id().is_some() {
            ConsentPath::Protected
        } else {
            return Err(refusal(
                BrowserRefusalCode::BrowserConsentRequired,
                "existing-profile attachment in standard mode requires --grant existing-profile or an embedding authorization host; bounded mode requires a matching manifest",
            )
            .with_detail(serde_json::json!({
                "permission_mode": mode.as_str(),
                "authorization_required": true,
                "authorization_host": self.approval_broker.provider_id(),
            })));
        };
        if request.profile.is_some() || request.allow_launch {
            return Err(refusal(
                BrowserRefusalCode::BrowserConsentRequired,
                "strategy=existing_profile cannot be combined with profile or allow_launch",
            ));
        }

        let classification = self.platform.classify_browser(request.pid).await?;
        if !classification.supports_cdp || classification.engine != BrowserEngineFamily::Chromium {
            return Err(unsupported_engine_refusal(
                &classification,
                "attach_existing_profile",
            ));
        }
        self.native_window_checked(request.pid, window_id).await?;
        let fingerprint = self.platform.process_fingerprint(request.pid).await?;
        let mut setup = ExistingProfileSetupOutcome::default();
        let setup_request = ExistingProfileSetupRequest {
            pid: request.pid,
            window_id,
            browser: classification.product_kind,
        };
        let mut setup_pending = false;
        let mut setup_guard = None;
        let mut endpoint = self
            .platform
            .discover_existing_profile_endpoint(request.pid)
            .await?;
        if endpoint.is_none() {
            setup = self
                .platform
                .setup_existing_profile_endpoint(setup_request.clone())
                .await?;
            setup_pending = true;
            setup_guard = Some(PendingExistingProfileSetup::new(
                self.platform.clone(),
                setup_request.clone(),
            ));

            // Setup is allowed to interact only with the already-approved
            // process/window generation. Re-prove both before accepting the
            // newly exposed listener.
            // 設定の操作が許されているのは、すでに承認済みのプロセスとウィンドウの世代だけ
            // である。新たに公開されたリスナーを受け入れる前に、その両方を確認し直す。
            if let Err(error) = self.native_window_checked(request.pid, window_id).await {
                return Err(setup_guard
                    .as_mut()
                    .expect("setup guard exists while setup is pending")
                    .abort(with_setup_side_effects(error, &setup))
                    .await);
            }
            let current_fingerprint = match self.platform.process_fingerprint(request.pid).await {
                Ok(fingerprint) => fingerprint,
                Err(error) => {
                    return Err(setup_guard
                        .as_mut()
                        .expect("setup guard exists while setup is pending")
                        .abort(with_setup_side_effects(error, &setup))
                        .await)
                }
            };
            if current_fingerprint != fingerprint {
                let error = with_setup_side_effects(
                    refusal(
                        BrowserRefusalCode::BrowserBindingStale,
                        "the approved browser process changed while remote debugging was being enabled",
                    ),
                    &setup,
                );
                return Err(setup_guard
                    .as_mut()
                    .expect("setup guard exists while setup is pending")
                    .abort(error)
                    .await);
            }
            endpoint = setup.endpoint.clone();
            if endpoint.is_none() {
                endpoint = match self
                    .platform
                    .discover_existing_profile_endpoint(request.pid)
                    .await
                {
                    Ok(endpoint) => endpoint,
                    Err(error) => {
                        return Err(setup_guard
                            .as_mut()
                            .expect("setup guard exists while setup is pending")
                            .abort(with_setup_side_effects(error, &setup))
                            .await)
                    }
                };
            }
        }
        let endpoint = match endpoint {
            Some(endpoint) => endpoint,
            None => {
                let error = with_setup_side_effects(refusal(
                    BrowserRefusalCode::BrowserRequiresSetup,
                    "the approved browser still has no uniquely proven DevTools endpoint after bounded setup",
                ), &setup);
                if setup_pending {
                    return Err(setup_guard
                        .as_mut()
                        .expect("setup guard exists while setup is pending")
                        .abort(error)
                        .await);
                }
                return Err(error);
            }
        };
        if endpoint.ownership.owner_pid != request.pid {
            let error = with_setup_side_effects(
                refusal(
                    BrowserRefusalCode::BrowserEndpointOwnerMismatch,
                    "the existing-profile endpoint is not owned by the approved browser process",
                ),
                &setup,
            );
            if setup_pending {
                return Err(setup_guard
                    .as_mut()
                    .expect("setup guard exists while setup is pending")
                    .abort(error)
                    .await);
            }
            return Err(error);
        }

        // Host authorization is requested only after the exact process,
        // native window, browser product, and endpoint owner have all been
        // proven. Bounded capability manifests, launch grants, and unrestricted mode
        // never enter this callback path.
        // ホストに承認を求めるのは、対象のプロセス、ネイティブウィンドウ、ブラウザー製品、
        // エンドポイントの所有者のすべてを厳密に確認した後だけである。範囲を限定した
        // 権限マニフェスト、起動時の許可、無制限モードがこのコールバック経路に入ることはない。
        let protected_consent = if matches!(consent_path, ConsentPath::Protected) {
            let transport_session = request
                .transport_session
                .as_deref()
                .unwrap_or(request.session.as_str());
            let approval_request = self.approval_broker.request(
                mode,
                "browser_prepare.existing_profile",
                crate::authorization::RiskClass::R2,
                request.session.clone(),
                transport_session.to_owned(),
                serde_json::json!({
                    "pid": request.pid,
                    "window_id": window_id,
                    "process_fingerprint": fingerprint.clone(),
                    "browser_product": classification.product_kind,
                    "endpoint_owner_pid": endpoint.ownership.owner_pid,
                }),
                format!(
                    "Attach Qwen Cua Driver to {:?} window {} using its logged-in profile",
                    classification.product_kind, window_id
                ),
            );
            Some(
                self.approval_broker
                    .approve(&approval_request)
                    .await
                    .map_err(|error| {
                        refusal(
                            BrowserRefusalCode::BrowserConsentRequired,
                            format!("existing-profile authorization was not granted: {error}"),
                        )
                        .with_detail(serde_json::json!({
                            "permission_mode": mode.as_str(),
                            "trusted_consent_required": true,
                            "provider": self.approval_broker.provider_id(),
                            "approval_request_id": approval_request.nonce,
                        }))
                    })?,
            )
        } else {
            None
        };

        let previous_grant = self
            .existing_profile_grant(
                &request.session,
                request.transport_session.as_deref(),
                request.pid,
            )
            .await;
        let previous_grant = match previous_grant {
            Ok(grant) => grant,
            Err(error) => {
                if let Some(protected) = protected_consent.as_ref() {
                    self.approval_broker.revoke(protected).await;
                }
                let error = with_setup_side_effects(error, &setup);
                if setup_pending {
                    return Err(setup_guard
                        .as_mut()
                        .expect("setup guard exists while setup is pending")
                        .abort(error)
                        .await);
                }
                return Err(error);
            }
        };
        let previous_generation = previous_grant.as_ref().map_or(0, |grant| grant.generation);
        let grant = self.existing_profile_grants.mint(
            &request.session,
            request.transport_session.as_deref(),
            request.pid,
            window_id,
            fingerprint,
            "chromium".to_owned(),
            endpoint.ws_url.clone(),
            protected_consent,
        );
        if let Some(previous) = previous_grant {
            self.pool
                .release_existing(&previous.endpoint_ws_url, previous.generation)
                .await;
            if let Some(protected) = previous.protected_consent.as_ref() {
                self.approval_broker.revoke(protected).await;
            }
            if previous.endpoint_ws_url != endpoint.ws_url {
                self.pool.release_claim_marker(&previous.endpoint_ws_url);
            }
        }
        // 【補足】まず 500ms だけ claim を単独で待つ。その間に終われば同意画面は出なかったとみなす。
        // 終わらなければ、ブラウザーが同意ダイアログを出している可能性があるので、プラットフォームの
        // handle_existing_profile_consent() と並行して待つ（claim_with_optional_consent）。
        let (claimed, displayed_consent_prompt) = {
            let ws_url = endpoint.ws_url.clone();
            let mut claim = Box::pin(self.pool.claim_existing(&ws_url, grant.generation));
            let initial = tokio::select! {
                result = &mut claim => Some(result),
                _ = tokio::time::sleep(Duration::from_millis(500)) => None,
            };
            if let Some(result) = initial {
                (result, false)
            } else {
                match claim_with_optional_consent(
                    &mut claim,
                    self.platform
                        .handle_existing_profile_consent(BrowserConsentRequest {
                            pid: request.pid,
                            window_id,
                            attempt: 1,
                        }),
                )
                .await
                {
                    Ok(result) => result,
                    Err(error) => {
                        // The connection future may hold the pool mutex while
                        // awaiting its WebSocket handshake. Cancel it before
                        // revoking the grant, which also needs that mutex.
                        // 接続の Future は WebSocket のハンドシェイクを待つ間、
                        // 接続プールのミューテックスを保持することがある。許可の取り消しにも
                        // 同じミューテックスが必要なため、その前に Future をキャンセルする。
                        drop(claim);
                        self.revoke_existing_profile_grant(
                            &request.session,
                            request.transport_session.as_deref(),
                            request.pid,
                        )
                        .await;
                        let error = with_setup_side_effects(error, &setup);
                        if setup_pending {
                            return Err(setup_guard
                                .as_mut()
                                .expect("setup guard exists while setup is pending")
                                .abort(error)
                                .await);
                        }
                        return Err(error);
                    }
                }
            }
        };
        // Chrome on Windows can reject the WebSocket handshake that was
        // pending while its native remote-debugging consent prompt was open.
        // After an explicit acceptance, make one fresh, bounded dial to the
        // same attested endpoint under the same grant. The driver does not
        // request consent again or broaden the approved target; the browser
        // still owns any transport-level UI for the fresh connection.
        // Windows の Chrome は、ネイティブのリモートデバッグ同意画面の表示中に
        // 保留されていた WebSocket ハンドシェイクを拒否する場合がある。明示的な許可を得た後、
        // 同じ許可のもと、同じ確認済みエンドポイントに対して時間を制限した新しい接続を
        // 1回だけ試す。ドライバーが再び同意を求めたり承認範囲を広げたりすることはない。
        // 新しい接続に伴うトランスポート側の画面は、引き続きブラウザーが管理する。
        let (claimed, initial_claim_error) = retry_claim_after_accepted_consent(
            claimed,
            displayed_consent_prompt,
            self.pool.claim_existing(&endpoint.ws_url, grant.generation),
        )
        .await;
        if let Err(_final_claim_error) = claimed {
            self.revoke_existing_profile_grant(
                &request.session,
                request.transport_session.as_deref(),
                request.pid,
            )
            .await;
            let error = with_prepare_side_effects(
                refusal(
                    BrowserRefusalCode::BrowserReconnectExhausted,
                    "the approved browser socket could not be claimed",
                )
                .with_detail(serde_json::json!({
                    "retried_after_consent": initial_claim_error.is_some(),
                    "fresh_claim_failed": initial_claim_error.is_some(),
                })),
                &setup,
                displayed_consent_prompt,
            );
            if setup_pending {
                return Err(setup_guard
                    .as_mut()
                    .expect("setup guard exists while setup is pending")
                    .abort(error)
                    .await);
            }
            return Err(error);
        }
        if setup_pending {
            match setup_guard
                .as_mut()
                .expect("setup guard exists while setup is pending")
                .commit()
                .await
            {
                Ok(closed) => setup.closed_setup_page = closed,
                Err(error) => {
                    self.revoke_existing_profile_grant(
                        &request.session,
                        request.transport_session.as_deref(),
                        request.pid,
                    )
                    .await;
                    return Err(with_prepare_side_effects(
                        error,
                        &setup,
                        displayed_consent_prompt,
                    ));
                }
            }
        }
        // 【補足】以前の世代のエンドポイントに紐づくターゲット ID や ref を無効化する。古い接続で発行した参照を
        // 新しい接続で使ってしまう取り違えを防ぐ（結果の capabilities_invalidated: true がこれを示す）。
        self.store
            .invalidate_endpoint_generation(request.pid, previous_generation);

        Ok(PrepareOutcome {
            action: PrepareAction::AttachedExistingProfile,
            endpoint: Some(endpoint),
            message: "Attached to the approved existing Chromium profile. Bind the native window again before using browser capabilities.".to_owned(),
            prepared_pid: Some(request.pid),
            side_effects: PrepareSideEffects {
                displayed_consent_prompt,
                changed_preferences: setup.enabled_remote_debugging,
                opened_setup_page: setup.opened_setup_page,
                closed_setup_page: setup.closed_setup_page,
                enabled_remote_debugging: setup.enabled_remote_debugging,
                used_bounded_pixel_fallback: setup.used_bounded_pixel_fallback,
                focused_setup_address_field: setup.focused_setup_address_field,
                foregrounded_window: setup.foregrounded_window,
                injected_global_input: setup.injected_global_input,
                ..PrepareSideEffects::default()
            },
            attachment: Some(PrepareAttachment {
                kind: PrepareAttachmentKind::ExistingProfile,
                browser: "chromium".to_owned(),
                capabilities_invalidated: true,
                next_action: "get_browser_state".to_owned(),
            }),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】以下は同意処理と claim の競合・再試行ロジック、副作用記録、マーカー、起動引数の単体テスト。
    // claim が先に完了すれば、同意側の結果（ここでは 1 秒後のエラー）を待たずに成功し、表示なし扱いになることを確認する。
    #[tokio::test]
    async fn completed_claim_wins_while_optional_consent_is_absent() {
        let mut claim = Box::pin(async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            Ok::<_, anyhow::Error>(7_u8)
        });
        let consent = async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            Err(refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "no consent surface",
            ))
        };
        let (result, displayed) = claim_with_optional_consent(&mut claim, consent)
            .await
            .expect("the completed claim should win the race");
        assert_eq!(result.unwrap(), 7);
        assert!(!displayed);
    }

    // 【補足】同意が Accepted で先に返った場合、新しい接続を作らず同じ claim の完了を待ち、表示あり扱いになることを確認する。
    #[tokio::test]
    async fn accepted_consent_waits_for_the_same_claim() {
        let mut claim = Box::pin(async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            Ok::<_, anyhow::Error>(9_u8)
        });
        let (result, displayed) =
            claim_with_optional_consent(&mut claim, async { Ok(BrowserConsentOutcome::Accepted) })
                .await
                .expect("accepted consent should resume the existing claim");
        assert_eq!(result.unwrap(), 9);
        assert!(displayed);
    }

    // 【補足】同意後に初回 claim が失敗した場合、新しい接続で再試行し、初回エラーも返されることを確認する。
    #[tokio::test]
    async fn accepted_consent_retries_one_failed_claim_with_a_fresh_dial() {
        let (result, initial_error) = retry_claim_after_accepted_consent(
            Err(anyhow::anyhow!("pre-consent handshake rejected")),
            true,
            async { Ok::<_, anyhow::Error>(11_u8) },
        )
        .await;
        assert_eq!(result.unwrap(), 11);
        assert_eq!(
            initial_error.expect("initial error").to_string(),
            "pre-consent handshake rejected"
        );
    }

    // 【補足】同意がない失敗は再試行しない（retry の Future が一度も実行されない）ことを AtomicBool で確認する。
    // 承認されていない状況で接続を繰り返さないための安全性テスト。
    #[tokio::test]
    async fn claim_failure_without_accepted_consent_is_not_retried() {
        let retry_polled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let retry_marker = retry_polled.clone();
        let (result, initial_error) = retry_claim_after_accepted_consent(
            Err::<u8, _>(anyhow::anyhow!("connection refused")),
            false,
            async move {
                retry_marker.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok::<_, anyhow::Error>(12_u8)
            },
        )
        .await;
        assert_eq!(result.unwrap_err().to_string(), "connection refused");
        assert!(initial_error.is_none());
        assert!(!retry_polled.load(std::sync::atomic::Ordering::SeqCst));
    }

    // 【補足】初回 claim が成功していれば、同意があっても再試行しないことを確認する（余計な接続を作らない）。
    #[tokio::test]
    async fn successful_claim_does_not_retry_after_accepted_consent() {
        let retry_polled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let retry_marker = retry_polled.clone();
        let (result, initial_error) =
            retry_claim_after_accepted_consent(Ok::<_, anyhow::Error>(13_u8), true, async move {
                retry_marker.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok::<_, anyhow::Error>(14_u8)
            })
            .await;
        assert_eq!(result.unwrap(), 13);
        assert!(initial_error.is_none());
        assert!(!retry_polled.load(std::sync::atomic::Ordering::SeqCst));
    }

    // 【補足】再試行も失敗した場合、それ以上は試さず（試行回数 1）、最終エラーと初回エラーの両方を返すことを確認する。
    #[tokio::test]
    async fn accepted_consent_limits_a_failed_fresh_dial_to_one_retry() {
        let attempts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let attempt_counter = attempts.clone();
        let (result, initial_error) = retry_claim_after_accepted_consent(
            Err::<u8, _>(anyhow::anyhow!("pre-consent handshake rejected")),
            true,
            async move {
                attempt_counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Err::<u8, _>(anyhow::anyhow!("fresh handshake rejected"))
            },
        )
        .await;
        assert_eq!(result.unwrap_err().to_string(), "fresh handshake rejected");
        assert_eq!(
            initial_error.expect("initial error").to_string(),
            "pre-consent handshake rejected"
        );
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    // 【補足】拒否に副作用の記録が追加され、元の detail が "cause" に保存されることを確認する。
    #[test]
    fn setup_side_effects_are_preserved_on_refusal() {
        let error = with_setup_side_effects(
            refusal(
                BrowserRefusalCode::BrowserBindingStale,
                "fixture binding changed",
            )
            .with_detail(serde_json::json!({"original": true})),
            &ExistingProfileSetupOutcome {
                opened_setup_page: true,
                closed_setup_page: true,
                enabled_remote_debugging: true,
                used_bounded_pixel_fallback: true,
                focused_setup_address_field: true,
                foregrounded_window: true,
                injected_global_input: true,
                endpoint: None,
            },
        );
        let detail = error.detail.expect("setup detail");
        assert_eq!(detail["setup_side_effects"]["opened_setup_page"], true);
        assert_eq!(
            detail["setup_side_effects"]["enabled_remote_debugging"],
            true
        );
        assert_eq!(
            detail["setup_side_effects"]["used_bounded_pixel_fallback"],
            true
        );
        assert_eq!(detail["cause"]["original"], true);
    }

    // 【補足】マーカーは mode と name が完全一致したときだけ一致とみなし、既存マーカーの上書き作成は失敗することを
    // 一時ディレクトリで確認する。別プロファイルを誤って再利用・削除しないための検証。
    #[test]
    fn profile_marker_must_match_mode_and_name_exactly() {
        let path = std::env::temp_dir().join(format!(
            "cua-driver-profile-marker-test-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir(&path).unwrap();
        let expected = ProfileMarker {
            schema: PROFILE_SCHEMA.to_owned(),
            mode: PrepareProfileMode::IsolatedNamed,
            name: Some("research".to_owned()),
        };
        write_profile_marker(&path, &expected).unwrap();
        assert!(profile_matches_marker(&path, &expected));
        assert!(!profile_matches_marker(
            &path,
            &ProfileMarker {
                name: Some("other".to_owned()),
                ..expected.clone()
            }
        ));
        assert!(!profile_matches_marker(
            &path,
            &ProfileMarker {
                mode: PrepareProfileMode::IsolatedNew,
                name: None,
                ..expected.clone()
            }
        ));
        assert!(write_profile_marker(&path, &expected).is_err());
        fs::remove_dir_all(path).unwrap();
    }

    // 【補足】起動コマンドに、分離プロファイル・ポート自動選択・各種無効化オプションが含まれることを確認する（OS 別の追加引数も）。
    #[test]
    fn isolated_launch_uses_a_deterministic_clean_profile() {
        let profile = Path::new("profile-under-test");
        let command = isolated_browser_command("chromium-under-test", profile);
        let args = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect::<Vec<_>>();

        for required in [
            "--remote-debugging-port=0",
            "--user-data-dir=profile-under-test",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-default-apps",
            "--disable-extensions",
            "about:blank",
        ] {
            assert!(args.iter().any(|arg| arg == required), "missing {required}");
        }
        #[cfg(target_os = "windows")]
        for required in ["--window-position=40,40", "--window-size=900,640"] {
            assert!(args.iter().any(|arg| arg == required), "missing {required}");
        }
        #[cfg(target_os = "linux")]
        assert!(args.iter().any(|arg| arg == "--password-store=basic"));
    }

    // 【補足】正常終了したプロセスを「ランチャー引き継ぎ」とみなすのは Windows だけであることを、実際に exit 0 するコマンドで確認する。
    #[test]
    fn clean_launcher_exit_is_only_deferred_on_windows() {
        let mut command = if cfg!(target_os = "windows") {
            let mut command = Command::new("cmd.exe");
            command.args(["/C", "exit", "0"]);
            command
        } else {
            let mut command = Command::new("sh");
            command.args(["-c", "exit 0"]);
            command
        };
        let status = command.status().unwrap();
        assert_eq!(
            clean_spawn_exit_can_be_launcher_handoff(&status),
            cfg!(target_os = "windows")
        );
    }

    // 【補足】listener_pid があればそれを実行時 PID とし、なければ owner_pid を使うことを確認する。
    #[test]
    fn spawned_runtime_promotes_a_proven_listener_without_losing_the_root() {
        let proof = EndpointOwnershipProof {
            method: EndpointOwnershipMethod::ListeningSocketPid,
            owner_pid: 42,
            listener_pid: Some(43),
            detail: Some("listener 43 proven inside process tree 42".to_owned()),
        };
        assert_eq!(spawned_runtime_pid(&proof), 43);
        assert_eq!(proof.owner_pid, 42);

        let root_owned = EndpointOwnershipProof {
            listener_pid: None,
            ..proof
        };
        assert_eq!(spawned_runtime_pid(&root_owned), 42);
    }

    // 【補足】Linux 専用: X11 指定・basic パスワードストア・（テスト VM 用の）--no-sandbox が付与されることを確認する。
    #[cfg(target_os = "linux")]
    #[test]
    fn isolated_launch_selects_x11_and_test_vm_sandbox_mode() {
        let mut command = Command::new("chromium-under-test");
        configure_linux_isolated_browser_command(&mut command, true);
        let args = command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        assert!(args.iter().any(|arg| arg == "--password-store=basic"));
        assert!(args.iter().any(|arg| arg == "--ozone-platform=x11"));
        assert!(args.iter().any(|arg| arg == "--no-sandbox"));
    }
}
