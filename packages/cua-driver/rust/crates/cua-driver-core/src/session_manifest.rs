//! Immutable capability manifest loaded at trusted daemon startup.
//!
//! The agent may propose this file, but selecting and approving it is a
//! launcher responsibility. The manifest only narrows the built-in,
//! managed, and user policy layers; it cannot introduce unreviewed tools.
//!
//! 信頼済みのデーモン起動時に読み込む、変更不能な機能マニフェスト。
//!
//! エージェントはこのファイルを提案できるが、選択と承認はランチャーが
//! 担う。マニフェストができるのは組み込み・管理者・利用者の
//! 各ポリシーをさらに絞ることだけで、未レビューのツールは導入できない。

// 【補足】このファイルの役割:
// 「機能マニフェスト（capability manifest）」という YAML ファイルを読み込み、
// 「このデーモンで使ってよいツール」と「触ってよいリソース（ブラウザーのオリジン、
// ウィンドウ、ファイルパス、終了してよいプロセス、変更してよい設定値）」を判定する。
// - 読み込み: 環境変数 CUA_DRIVER_CAPABILITY_MANIFEST_FILE（旧名 CUA_DRIVER_SESSION_POLICY_FILE）
//   のパスを configured_capability_manifest() が一度だけ読み、プロセス全体で共有する。
// - ツール単位の判定: authorization.rs の認可処理が decision() と authorize_call() を呼ぶ。
// - リソース単位の判定: consent.rs や tool.rs が authorize_protected_resource() を呼ぶ。
// - 有効期限: session_authorization.rs が check_lifetime() / commit_authorized_dispatch() を呼ぶ。
// 方針は「宣言されていないものはすべて拒否（fail closed）」で、マニフェストは権限を狭めるだけで広げない。
// Java でいえば、起動時に一度だけ組み立てる不変（immutable）なセキュリティポリシーオブジェクトに相当する。

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(feature = "yaml")]
use serde::Deserialize;
#[cfg(feature = "yaml")]
use sha2::{Digest, Sha256};

// 【補足】マニフェストを指定・承認するための環境変数名。
// *_FILE はマニフェストのパス、*_APPROVED はランチャーが内容を承認済みであることを示すフラグ
// （"1"/"true"/"yes"/"on"）。SESSION_POLICY_* は旧名で、互換のために残っている。
pub const SESSION_POLICY_FILE_ENV: &str = "CUA_DRIVER_SESSION_POLICY_FILE";
pub const SESSION_POLICY_APPROVED_ENV: &str = "CUA_DRIVER_SESSION_POLICY_APPROVED";
pub const CAPABILITY_MANIFEST_FILE_ENV: &str = "CUA_DRIVER_CAPABILITY_MANIFEST_FILE";
pub const CAPABILITY_MANIFEST_APPROVED_ENV: &str = "CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED";

// 【補足】ツール名ごとのマニフェスト判定結果。
// Allow=許可リストにある / Deny=拒否リストにある / Ask=確認が必要（現在は読み込み時に Deny へ
// 変換されるため実際には返らない）/ Undeclared=どこにも書かれていない（呼び出し側で拒否される）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManifestDecision {
    Allow,
    Deny,
    Ask,
    Undeclared,
}

// 【補足】検証済みのマニフェスト本体。load_manifest() でのみ生成される。
// 主なフィールドの意味:
// - sha256: 監査ログ用のマニフェストのハッシュ値（どのマニフェストで動いたかを記録する）
// - expires_unix_ms / idle_timeout: 絶対的な有効期限と、無操作で失効するまでの時間
// - allow / deny / ask: ツール名の集合
// - existing_profiles / desktop_windows: 許可された (pid, window_id) の組
// - browser_origins: 許可されたオリジン（例: "https://app.example.com"）
// - readable_* / writable_*: 読み書きを許可されたパス（完全一致の集合と、ディレクトリ単位の許可）
// - last_authorized_dispatch / idle_expired: アイドル判定用の可変状態。
//   Clone してもカウンターを共有できるよう Arc（参照カウント付き共有ポインター）で包んでいる。
#[derive(Debug, Clone)]
pub struct SessionManifest {
    version: u32,
    sha256: String,
    expires_unix_ms: Option<u128>,
    idle_timeout: Option<Duration>,
    allow: HashSet<String>,
    deny: HashSet<String>,
    ask: HashSet<String>,
    existing_profiles: HashSet<(i64, u64)>,
    existing_profile_kind: bool,
    browser_origins: HashSet<String>,
    applications: Vec<ApplicationGrant>,
    desktop_applications: HashSet<i64>,
    desktop_windows: HashSet<(i64, u64)>,
    desktop_display: bool,
    readable_paths: HashSet<String>,
    writable_paths: HashSet<String>,
    readable_roots: Vec<PathGrant>,
    writable_roots: Vec<PathGrant>,
    terminable_pids: HashSet<i64>,
    configuration_changes: Vec<(String, serde_json::Value)>,
    last_authorized_dispatch: Arc<Mutex<Instant>>,
    idle_expired: Arc<AtomicBool>,
}

// 【補足】マニフェスト v2 以降の `resources.apps` 1 件分。pid ではなく、起動前でも分かる
// アプリの識別子（macOS の bundle_id か実行ファイルの絶対パスのどちらか一方）で許可を与える。
// terminate は、そのアプリのプロセスを終了してよい範囲（禁止 / ドライバーが起動したものだけ / すべて）。
#[derive(Debug, Clone)]
struct ApplicationGrant {
    bundle_id: Option<String>,
    executable: Option<String>,
    #[allow(dead_code)]
    launch: bool,
    all_windows: bool,
    terminate: TerminationGrant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TerminationGrant {
    Deny,
    DriverLaunched,
    Any,
}

// 【補足】ディレクトリ単位のパス許可。recursive=true なら配下すべて、false なら直下のみ許可する
// （判定は path_allowed() を参照）。
#[derive(Debug, Clone)]
struct PathGrant {
    root: PathBuf,
    recursive: bool,
}

impl SessionManifest {
    pub fn version(&self) -> u32 {
        self.version
    }

    pub fn sha256(&self) -> &str {
        &self.sha256
    }

    pub fn expires_unix_ms(&self) -> Option<u128> {
        self.expires_unix_ms
    }

    pub fn idle_timeout(&self) -> Option<Duration> {
        self.idle_timeout
    }

    pub fn counts(&self) -> (usize, usize, usize) {
        (self.allow.len(), self.deny.len(), self.ask.len())
    }

    // 【補足】ツール名に対する判定。deny → ask → allow の順に調べるので、拒否が常に優先される。
    // 別名（type_text_chars など）は canonical_tool_name() で正式名にそろえてから比較する。
    // authorization.rs の認可処理から呼ばれ、Undeclared は呼び出し側で拒否扱いになる。
    pub fn decision(&self, tool: &str) -> ManifestDecision {
        let tool = canonical_tool_name(tool);
        if self.deny.contains(tool) {
            ManifestDecision::Deny
        } else if self.ask.contains(tool) {
            ManifestDecision::Ask
        } else if self.allow.contains(tool) {
            ManifestDecision::Allow
        } else {
            ManifestDecision::Undeclared
        }
    }

    /// Enforce resource fields for adapters that have completed migration.
    /// An allow-list entry for a tool never implies access to an undeclared
    /// browser process, native window, or origin.
    ///
    /// 移行が完了したアダプターにはリソースフィールドの制約を適用する。
    /// ツールが許可リストに入っていても、未宣言のブラウザープロセス、
    /// ネイティブウィンドウ、オリジンへのアクセスは許可しない。
    ///
    /// 【補足】decision() が Allow になった後に、引数の中身まで確認する第二段階のチェック。
    /// 現在は次の 2 つだけを見る（それ以外のツールは素通しで Ok）:
    /// 1. browser_prepare で strategy.kind が "existing_profile"（利用者の既存ブラウザーを操作）
    ///    → 引数の (pid, window_id) がマニフェストに列挙されているか、profiles に existing_profile 種別が許可されているか。
    /// 2. browser_navigate → 移動先 URL のオリジンが browser_origins に含まれるか。
    ///
    /// `args.pointer("/strategy/kind")` は JSON Pointer 記法で入れ子の値を取り出す serde_json の機能。
    pub fn authorize_call(&self, tool: &str, args: &serde_json::Value) -> Result<(), String> {
        match tool {
            "browser_prepare"
                if args
                    .pointer("/strategy/kind")
                    .and_then(serde_json::Value::as_str)
                    == Some("existing_profile") =>
            {
                let pid = args
                    .get("pid")
                    .and_then(serde_json::Value::as_i64)
                    .ok_or_else(|| "bounded existing-profile access requires pid".to_owned())?;
                let window_id = args
                    .get("window_id")
                    .and_then(serde_json::Value::as_u64)
                    .ok_or_else(|| {
                        "bounded existing-profile access requires window_id".to_owned()
                    })?;
                if !self.existing_profile_kind
                    && !self.existing_profiles.contains(&(pid, window_id))
                {
                    return Err(format!(
                        "browser pid {pid} window {window_id} is outside the capability manifest"
                    ));
                }
            }
            "browser_navigate" => {
                let url = args
                    .get("url")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(|| "bounded browser navigation requires url".to_owned())?;
                self.authorize_browser_url(url)?;
            }
            _ => {}
        }
        Ok(())
    }

    /// Validate a live top-level document after redirects and before input.
    ///
    /// リダイレクト後、入力の送信前に、現在のトップレベル文書を検証する。
    pub fn authorize_browser_url(&self, raw: &str) -> Result<(), String> {
        let origin = canonical_origin(raw)?;
        if self.browser_origins.contains(&origin) {
            Ok(())
        } else {
            Err("the live browser origin is outside the capability manifest".to_owned())
        }
    }

    /// Match the implementation-attested resource of an active adapter
    /// against the immutable capability manifest. A tool allow-list entry alone
    /// never widens the resources approved at launch.
    ///
    /// 有効なアダプターの実装が確認したリソースを、変更不能な機能
    /// マニフェストと照合する。ツールが許可リストに入っているだけ
    /// で、起動時に承認したリソースの範囲が広がることはない。
    ///
    /// 【補足】consent.rs（保護リソースの同意処理）や tool.rs から呼ばれる。
    /// `adapter_id` は保護リソースを扱うアダプターの種類、`resource` はアダプターが
    /// 「これから触る対象」として申告（attest）した JSON で、`kind` フィールドで細分類される。
    /// adapter_id × kind の組ごとに、対応するマニフェストの許可と照合する:
    /// - private_observation（画面の観察）→ ウィンドウ / アプリ / ディスプレイ全体 / ブラウザーのオリジン
    /// - desktop_input（入力操作）→ ウィンドウ / アプリ / ディスプレイ全体
    /// - file_transfer_and_output → ファイルパス（authorize_file_resource）
    /// - browser_bound_input / browser_consequential_action → ブラウザーのオリジン
    /// - process_control → 終了してよい pid か、アプリ識別子 + terminate 許可
    /// - driver_configuration → 許可された「キーと値の完全一致」の変更か
    /// どれにも該当しない組み合わせは refused() で拒否する（fail closed）。
    pub fn authorize_protected_resource(
        &self,
        adapter_id: &str,
        resource: &serde_json::Value,
    ) -> Result<(), String> {
        let kind = resource
            .get("kind")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| format!("{adapter_id} did not attest a resource kind"))?;
        // 【補足】共通の拒否レスポンスを作るクロージャー（Java のラムダに相当）。
        let refused = || {
            Err(format!(
                "{adapter_id} resource kind '{kind}' is outside the capability manifest"
            ))
        };
        match adapter_id {
            "private_observation" => match kind {
                "window" => self.authorize_desktop_window(resource),
                "application" => self.authorize_desktop_application(resource),
                "display" => self.desktop_display.then_some(()).ok_or_else(|| {
                    "desktop display observation is outside the capability manifest".to_owned()
                }),
                "browser_target" | "authenticated_browser_tab" => {
                    self.authorize_resource_origin(resource)
                }
                // `escalate_session` always expands a browser-scoped session
                // to desktop scope; it has no caller-selectable capture_scope
                // argument. Require the immutable manifest's display grant
                // directly instead of keying enforcement on a field the tool
                // can never send.
                // `escalate_session` はブラウザー限定の
                // セッションを必ずデスクトップスコープへ拡張し、
                // 呼び出し元が capture_scope を選ぶ引数はない。
                // ツールから送れないフィールドで判断せず、変更不能な
                // マニフェストのディスプレイに対する許可を直接求める。
                "session_capture_scope" => self.desktop_display.then_some(()).ok_or_else(|| {
                    "desktop capture escalation is outside the capability manifest".to_owned()
                }),
                "session_trajectory_recording" => Ok(()),
                _ => refused(),
            },
            "desktop_input" => match kind {
                "window_input" => self.authorize_desktop_window(resource),
                "application_input" => self.authorize_desktop_application(resource),
                "display_input" => self.desktop_display.then_some(()).ok_or_else(|| {
                    "desktop-wide input is outside the capability manifest".to_owned()
                }),
                _ => refused(),
            },
            "file_transfer_and_output" => self.authorize_file_resource(kind, resource),
            "browser_bound_input" | "browser_consequential_action" => {
                self.authorize_resource_origin(resource)
            }
            // 【補足】プロセス終了の許可。次のいずれかなら許可する:
            // (a) processes.terminate に pid が直接列挙されている
            // (b) apps の executable が一致し、terminate が any、または driver_launched かつ
            //     このプロセスをドライバー自身が起動した（driver_owned=true）
            // `Option::zip` は両方が Some のときだけ組 (a, b) を作るので、片方が欠けていれば不一致になる。
            "process_control" => {
                let pid = resource
                    .pointer("/fingerprint/pid")
                    .and_then(serde_json::Value::as_i64)
                    .ok_or_else(|| "process control did not attest a pid".to_owned())?;
                let driver_owned = resource
                    .get("driver_owned")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
                let app_allowed = self.applications.iter().any(|application| {
                    let identity_matches = application
                        .executable
                        .as_deref()
                        .zip(
                            resource
                                .pointer("/fingerprint/executable")
                                .and_then(serde_json::Value::as_str),
                        )
                        .is_some_and(|(allowed, actual)| allowed == actual);
                    identity_matches
                        && match application.terminate {
                            TerminationGrant::Deny => false,
                            TerminationGrant::DriverLaunched => driver_owned,
                            TerminationGrant::Any => true,
                        }
                });
                if self.terminable_pids.contains(&pid) || app_allowed {
                    Ok(())
                } else {
                    Err(format!(
                        "process pid {pid} is outside the capability manifest"
                    ))
                }
            }
            // 【補足】設定変更の許可。変更されるすべてのキーについて、マニフェストに
            // 「同じキーかつ同じ値」の組があることを求める（値の範囲指定はできない）。
            "driver_configuration" => {
                let changes = resource
                    .get("exact_changes")
                    .and_then(serde_json::Value::as_object)
                    .ok_or_else(|| {
                        "driver configuration did not attest exact changes".to_owned()
                    })?;
                for (key, value) in changes {
                    if !self
                        .configuration_changes
                        .iter()
                        .any(|(allowed_key, allowed_value)| {
                            allowed_key == key && allowed_value == value
                        })
                    {
                        return Err(format!(
                            "driver configuration change '{key}' is outside the capability manifest"
                        ));
                    }
                }
                Ok(())
            }
            _ => refused(),
        }
    }

    // 【補足】ウィンドウ単位の許可判定。desktop.windows、browser.existing_profiles に (pid, window_id) が
    // あるか、全ウィンドウを許可された（windows: all）アプリの識別子に一致すれば許可。
    fn authorize_desktop_window(&self, resource: &serde_json::Value) -> Result<(), String> {
        let pid = resource
            .get("pid")
            .and_then(serde_json::Value::as_i64)
            .ok_or_else(|| "window resource did not attest a pid".to_owned())?;
        let window_id = resource
            .get("window_id")
            .and_then(serde_json::Value::as_u64)
            .ok_or_else(|| "window resource did not attest a window_id".to_owned())?;
        if self.desktop_windows.contains(&(pid, window_id))
            || self.existing_profiles.contains(&(pid, window_id))
            || self.resource_matches_application(resource, true)
        {
            Ok(())
        } else {
            Err(format!(
                "desktop pid {pid} window {window_id} is outside the capability manifest"
            ))
        }
    }

    // 【補足】アプリ（プロセス）単位の許可判定。desktop.applications に pid がある、
    // existing_profiles のいずれかと pid が一致する、またはアプリの識別子が一致すれば許可。
    fn authorize_desktop_application(&self, resource: &serde_json::Value) -> Result<(), String> {
        let pid = resource
            .get("pid")
            .and_then(serde_json::Value::as_i64)
            .ok_or_else(|| "application resource did not attest a pid".to_owned())?;
        if self.desktop_applications.contains(&pid)
            || self
                .existing_profiles
                .iter()
                .any(|(profile_pid, _)| *profile_pid == pid)
            || self.resource_matches_application(resource, false)
        {
            Ok(())
        } else {
            Err(format!(
                "desktop application pid {pid} is outside the capability manifest"
            ))
        }
    }

    // 【補足】リソースが申告したアプリ識別子（bundle_id、または実行ファイルパス）が
    // マニフェストの apps のどれかと一致するか。実行ファイルパスは fingerprint.executable →
    // executable → launch_path の順で最初に見つかったものを使う。
    // require_all_windows=true のときは windows: all のアプリだけを対象にする。
    fn resource_matches_application(
        &self,
        resource: &serde_json::Value,
        require_all_windows: bool,
    ) -> bool {
        let bundle_id = resource
            .get("bundle_id")
            .and_then(serde_json::Value::as_str);
        let executable = resource
            .pointer("/fingerprint/executable")
            .or_else(|| resource.get("executable"))
            .or_else(|| resource.get("launch_path"))
            .and_then(serde_json::Value::as_str);
        self.applications.iter().any(|application| {
            (!require_all_windows || application.all_windows)
                && (application
                    .bundle_id
                    .as_deref()
                    .zip(bundle_id)
                    .is_some_and(|(allowed, actual)| allowed == actual)
                    || application
                        .executable
                        .as_deref()
                        .zip(executable)
                        .is_some_and(|(allowed, actual)| allowed == actual))
        })
    }

    fn authorize_resource_origin(&self, resource: &serde_json::Value) -> Result<(), String> {
        let origin = resource
            .get("live_origin")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| "browser resource did not attest a live origin".to_owned())?;
        if self.browser_origins.contains(origin) {
            Ok(())
        } else {
            Err("the live browser origin is outside the capability manifest".to_owned())
        }
    }

    // 【補足】ファイル入出力の許可判定。kind ごとに「どのフィールドのパスを、読み取り許可と
    // 書き込み許可のどちらで照合するか」が決まっている:
    // - browser_upload（アップロード）: canonical_paths の全要素を読み取り許可で照合（空配列は不可）
    // - trajectory_replay（操作記録の再生）: 読み込むディレクトリを読み取り許可で照合
    // - browser_download / screenshot_output / recording_*: 出力先を書き込み許可で照合
    // パスは呼び出し側で正規化（シンボリックリンク解決済み）された値である前提。
    fn authorize_file_resource(
        &self,
        kind: &str,
        resource: &serde_json::Value,
    ) -> Result<(), String> {
        let all_allowed =
            |values: &serde_json::Value, allowed: &HashSet<String>, roots: &[PathGrant]| {
                values.as_array().is_some_and(|values| {
                    !values.is_empty()
                        && values.iter().all(|value| {
                            value
                                .as_str()
                                .is_some_and(|path| path_allowed(path, allowed, roots))
                        })
                })
            };
        match kind {
            "browser_upload" => {
                if all_allowed(
                    &resource["canonical_paths"],
                    &self.readable_paths,
                    &self.readable_roots,
                ) {
                    Ok(())
                } else {
                    Err("one or more upload paths are outside the capability manifest".to_owned())
                }
            }
            "trajectory_replay" => self.authorize_exact_path(
                resource,
                "canonical_source_directory",
                &self.readable_paths,
                &self.readable_roots,
            ),
            "browser_download" => self.authorize_exact_path(
                resource,
                "canonical_destination_root",
                &self.writable_paths,
                &self.writable_roots,
            ),
            "screenshot_output" => self.authorize_exact_path(
                resource,
                "canonical_output_path",
                &self.writable_paths,
                &self.writable_roots,
            ),
            "recording_output" | "recording_finalize" => self.authorize_exact_path(
                resource,
                "canonical_output_directory",
                &self.writable_paths,
                &self.writable_roots,
            ),
            // The exact dependency and confirmation bit are fixed by the
            // typed install_ffmpeg route; the manifest's tool allow is the
            // reviewed bounded decision.
            // 必要な依存関係と確認フラグは型付きの install_ffmpeg
            // 経路で確定する。マニフェストのツール許可が、
            // レビュー済みの範囲に限定した判断を表す。
            "dependency_install" => Ok(()),
            _ => Err(format!(
                "file resource kind '{kind}' is outside the capability manifest"
            )),
        }
    }

    fn authorize_exact_path(
        &self,
        resource: &serde_json::Value,
        key: &str,
        allowed: &HashSet<String>,
        roots: &[PathGrant],
    ) -> Result<(), String> {
        let path = resource
            .get(key)
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| format!("file resource did not attest {key}"))?;
        if path_allowed(path, allowed, roots) {
            Ok(())
        } else {
            Err("the exact path is outside the capability manifest".to_owned())
        }
    }

    // 【補足】expires_after から計算した絶対期限（UNIX エポックからのミリ秒）を過ぎたか。
    pub fn is_expired(&self) -> bool {
        self.expires_unix_ms
            .is_some_and(|expires_unix_ms| expires_unix_ms < now_unix_ms())
    }

    pub fn is_idle_expired(&self) -> bool {
        self.idle_expired.load(Ordering::Acquire)
    }

    /// Check the optional idle lease without refreshing it.
    ///
    /// 任意のアイドルリースを、有効期間を更新せずに確認する。
    ///
    /// 【補足】判定の順序: 1) 絶対期限切れ → 2) idle_timeout 未設定なら OK →
    /// 3) すでにアイドル失効済み → 4) 最後に許可した呼び出しから idle_timeout を超えた。
    /// 4 に該当すると idle_expired を true にして、以後は二度と復活しない。
    /// AtomicBool の Acquire/Release は、別スレッドから書いた値を確実に読むためのメモリ順序指定
    /// （Java の volatile に近い）。
    pub fn check_lifetime(&self) -> Result<(), String> {
        if self.is_expired() {
            return Err("capability manifest expired".to_owned());
        }
        let Some(idle_timeout) = self.idle_timeout else {
            return Ok(());
        };
        if self.is_idle_expired() {
            return Err("capability manifest idle timeout exceeded".to_owned());
        }
        let last = self.last_authorized_dispatch.lock().unwrap();
        if Instant::now().duration_since(*last) > idle_timeout {
            self.idle_expired.store(true, Ordering::Release);
            return Err("capability manifest idle timeout exceeded".to_owned());
        }
        Ok(())
    }

    /// Refresh the capability-manifest idle lease only after a call passed every
    /// manifest decision and resource check. Once the idle lease expires it is
    /// terminal for this daemon instance; a tool call cannot revive it.
    ///
    /// マニフェストのすべての判断とリソース検査を呼び出しが通過してから、
    /// 機能マニフェストのアイドルリースを更新する。一度期限が切れたら、この
    /// デーモンインスタンスでは失効が確定し、ツール呼び出しで復活させることはできない。
    ///
    /// 【補足】session_authorization.rs の commit_authorized_dispatch() 経由で、tool.rs が
    /// ツール実行を確定する直前に呼ぶ。Mutex のロックを取ったまま「期限超過の再確認」と
    /// 「最終時刻の更新」を行うので、並行した呼び出しが期限切れ後に時刻を更新してしまうことはない。
    pub fn commit_authorized_dispatch(&self) -> Result<(), String> {
        self.check_lifetime()?;
        let Some(idle_timeout) = self.idle_timeout else {
            return Ok(());
        };
        let now = Instant::now();
        let mut last = self.last_authorized_dispatch.lock().unwrap();
        if now.duration_since(*last) > idle_timeout {
            self.idle_expired.store(true, Ordering::Release);
            return Err("capability manifest idle timeout exceeded".to_owned());
        }
        *last = now;
        Ok(())
    }

    /// Compatibility alias retained for downstream callers during migration.
    ///
    /// 移行期間中、下流の呼び出し元向けに残す互換用の別名。
    pub fn authorize_dispatch(&self) -> Result<(), String> {
        self.commit_authorized_dispatch()
    }

    // 【補足】権限モード（PermissionMode）との整合性チェック。Bounded（制限付き自律）モードでは
    // 有効期限とアイドルタイムアウトの両方を必須とし、その上で現在も有効期間内かを確認する。
    pub fn validate_for_mode(
        &self,
        mode: crate::authorization::PermissionMode,
    ) -> Result<(), String> {
        if mode == crate::authorization::PermissionMode::Bounded
            && (self.expires_unix_ms.is_none() || self.idle_timeout.is_none())
        {
            return Err(
                "bounded mode requires capability manifest expires_after and idle_timeout"
                    .to_owned(),
            );
        }
        self.check_lifetime()
    }
}

// 【補足】ここから下の Raw* 構造体は、YAML をそのまま受け取るための「生の」型（DTO に相当）。
// serde の Deserialize で自動的にマッピングされ、load_manifest() で検証・変換されて
// SessionManifest になる。`deny_unknown_fields` は未知のキーがあれば解析エラーにする指定で、
// タイプミスした制限が黙って無視される（＝意図より広い権限になる）ことを防ぐ。
// `#[serde(default)]` は省略時に Default 値（空の Vec や None）を使う指定。
// `#[cfg(feature = "yaml")]` は Cargo の "yaml" 機能が有効なときだけコンパイルする条件付きコンパイル。
//
// YAML の例:
//   version: 3
//   expires_after: 8h
//   idle_timeout: 30m
//   resources:
//     browser: { origins: [https://app.example.com] }
//   allow: { tools: [browser_navigate] }
#[cfg(feature = "yaml")]
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawManifest {
    version: u32,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    expires_after: Option<String>,
    #[serde(default)]
    idle_timeout: Option<String>,
    #[serde(default)]
    resources: RawResources,
    #[serde(default)]
    allow: RawToolSet,
    #[serde(default)]
    deny: RawToolSet,
    #[serde(default)]
    ask: Option<RawToolSet>,
}

#[cfg(feature = "yaml")]
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawResources {
    #[serde(default)]
    apps: Vec<RawApplicationResource>,
    #[serde(default)]
    browser: RawBrowserResources,
    #[serde(default)]
    desktop: RawDesktopResources,
    #[serde(default)]
    files: RawFileResources,
    #[serde(default)]
    processes: RawProcessResources,
    #[serde(default)]
    driver_configuration: RawDriverConfigurationResources,
}

#[cfg(feature = "yaml")]
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawBrowserResources {
    #[serde(default)]
    existing_profiles: Vec<RawExistingProfile>,
    #[serde(default)]
    profiles: Vec<RawBrowserProfile>,
    #[serde(default)]
    origins: Vec<String>,
}

#[cfg(feature = "yaml")]
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawBrowserProfile {
    kind: String,
}

#[cfg(feature = "yaml")]
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawApplicationResource {
    #[serde(default)]
    bundle_id: Option<String>,
    #[serde(default)]
    executable: Option<String>,
    #[serde(default)]
    launch: bool,
    #[serde(default)]
    windows: Option<String>,
    #[serde(default)]
    terminate: Option<String>,
}

#[cfg(feature = "yaml")]
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawExistingProfile {
    pid: i64,
    window_id: u64,
}

#[cfg(feature = "yaml")]
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawDesktopResources {
    #[serde(default)]
    applications: Vec<i64>,
    #[serde(default)]
    windows: Vec<RawDesktopWindow>,
    #[serde(default)]
    display: bool,
}

#[cfg(feature = "yaml")]
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawDesktopWindow {
    pid: i64,
    window_id: u64,
}

#[cfg(feature = "yaml")]
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawFileResources {
    #[serde(default)]
    read: Vec<RawPathResource>,
    #[serde(default)]
    write: Vec<RawPathResource>,
}

// 【補足】`untagged` により、YAML 上の書き方で型を判別する。
// 文字列 "/path/to/file" なら Exact（完全一致のパス）、
// `{ dir: /path, recursive: true }` のようなマップなら Directory（ディレクトリ単位の許可）になる。
#[cfg(feature = "yaml")]
#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RawPathResource {
    Exact(String),
    Directory {
        dir: String,
        #[serde(default)]
        recursive: bool,
    },
}

#[cfg(feature = "yaml")]
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawProcessResources {
    #[serde(default)]
    terminate: Vec<i64>,
}

#[cfg(feature = "yaml")]
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawDriverConfigurationResources {
    #[serde(default)]
    changes: Vec<RawConfigurationChange>,
}

#[cfg(feature = "yaml")]
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawConfigurationChange {
    key: String,
    value: serde_json::Value,
}

#[cfg(feature = "yaml")]
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawToolSet {
    #[serde(default)]
    tools: Vec<String>,
}

// 【補足】環境変数で指定されたマニフェストを、プロセス内で一度だけ読み込んで保持する。
// OnceLock はスレッド安全な遅延初期化（Java の「初回アクセス時に一度だけ初期化する static フィールド」）。
// 読み込み失敗（Err）もキャッシュされるため、途中でファイルを差し替えても反映されない（＝不変性の保証）。
// 値の意味: Ok(None)=マニフェスト未指定 / Ok(Some)=読み込み成功 / Err=指定されたが不正。
static CONFIGURED_MANIFEST: OnceLock<Result<Option<SessionManifest>, String>> = OnceLock::new();

// 【補足】authorization.rs や session_authorization.rs から呼ばれる取得口。
// `&'static` はプログラム終了まで有効な参照で、OnceLock に格納済みの値を指す。
pub fn configured_session_manifest() -> Result<Option<&'static SessionManifest>, String> {
    match CONFIGURED_MANIFEST.get_or_init(load_configured_manifest) {
        Ok(manifest) => Ok(manifest.as_ref()),
        Err(error) => Err(error.clone()),
    }
}

// 【補足】新しい名前の別名。中身は configured_session_manifest() と同じ。
pub fn configured_capability_manifest() -> Result<Option<&'static SessionManifest>, String> {
    configured_session_manifest()
}

// 【補足】マニフェストのパスが環境変数で指定されているか（読み込みはしない）。
pub fn capability_manifest_configured() -> bool {
    std::env::var_os(CAPABILITY_MANIFEST_FILE_ENV).is_some()
        || std::env::var_os(SESSION_POLICY_FILE_ENV).is_some()
}

// 【補足】ランチャーがマニフェストを承認済みかを、*_APPROVED 環境変数で判定する。
// authorization.rs の起動時の検査と、状態表示（capability_manifest_approved_at_startup）で使われる。
pub fn capability_manifest_approved() -> bool {
    [
        CAPABILITY_MANIFEST_APPROVED_ENV,
        SESSION_POLICY_APPROVED_ENV,
    ]
    .into_iter()
    .any(|name| {
        std::env::var(name).is_ok_and(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
    })
}

// 【補足】新旧 2 つの環境変数からマニフェストのパスを決める。両方が別々のパスを指していれば
// どちらを信じるべきか分からないためエラー。どちらも無ければマニフェストなし（Ok(None)）。
fn load_configured_manifest() -> Result<Option<SessionManifest>, String> {
    let capability_path = std::env::var_os(CAPABILITY_MANIFEST_FILE_ENV);
    let legacy_path = std::env::var_os(SESSION_POLICY_FILE_ENV);
    if capability_path.is_some() && legacy_path.is_some() && capability_path != legacy_path {
        return Err(format!(
            "{CAPABILITY_MANIFEST_FILE_ENV} conflicts with deprecated {SESSION_POLICY_FILE_ENV}"
        ));
    }
    let Some(path) = capability_path.or(legacy_path) else {
        return Ok(None);
    };
    load_manifest(Path::new(&path)).map(Some)
}

/// Load and validate an immutable capability manifest for a trusted
/// runtime/session constructor.
///
/// 信頼済みランタイムまたはセッションのコンストラクター用に、
/// 変更不能な機能マニフェストを読み込んで検証する。
///
/// 【補足】処理の流れ:
/// 1. ファイルを読み、空でないことを確認して YAML を RawManifest に変換する
///    （"yaml" 機能なしでビルドした場合は常にエラー）。
/// 2. 分割代入（destructuring）で Raw* の各フィールドを取り出す。
/// 3. バージョン別の規則を検査する（v1/v2 は mode・期限が必須、v3 は mode と ask を禁止）。
/// 4. 期限（最大 24h）、ツール集合（既知ツールのみ・重複なし・判定集合の重なりなし）を検証する。
/// 5. 各リソース（ブラウザー、アプリ、デスクトップ、ファイル、プロセス、設定変更）を検証・正規化する。
/// 6. オリジン制限がある場合、オリジン検査を迂回できる汎用入力ツールの許可を禁止する。
/// 7. ドメイン文字列＋ファイル内容の SHA-256 を計算し、SessionManifest を組み立てる。
/// どこかで不正があれば即座に Err を返し、部分的に有効なマニフェストは作らない。
pub fn load_manifest(path: &Path) -> Result<SessionManifest, String> {
    let bytes = std::fs::read(path).map_err(|error| {
        format!(
            "failed to read capability manifest {}: {error}",
            path.display()
        )
    })?;
    if bytes.is_empty() {
        return Err(format!("capability manifest {} is empty", path.display()));
    }
    #[cfg(feature = "yaml")]
    let raw: RawManifest = serde_yaml_ng::from_slice(&bytes).map_err(|error| {
        format!(
            "failed to parse capability manifest {}: {error}",
            path.display()
        )
    })?;
    #[cfg(not(feature = "yaml"))]
    return Err("capability manifest support requires the yaml feature".to_owned());

    #[cfg(feature = "yaml")]
    {
        let RawManifest {
            version,
            mode,
            expires_after,
            idle_timeout,
            resources,
            allow,
            deny,
            ask,
        } = raw;
        let RawResources {
            apps: raw_applications,
            browser,
            desktop,
            files,
            processes,
            driver_configuration,
        } = resources;
        let RawBrowserResources {
            existing_profiles: raw_existing_profiles,
            profiles: raw_browser_profiles,
            origins: raw_browser_origins,
        } = browser;
        let RawDesktopResources {
            applications: raw_desktop_applications,
            windows: raw_desktop_windows,
            display: desktop_display,
        } = desktop;
        let RawFileResources {
            read: raw_readable_paths,
            write: raw_writable_paths,
        } = files;
        let RawProcessResources {
            terminate: raw_terminable_pids,
        } = processes;
        let RawDriverConfigurationResources {
            changes: raw_configuration_changes,
        } = driver_configuration;

        // 【補足】バージョン別の規則:
        // - v1/v2（旧形式）: mode は "bounded"（旧名 "autonomous" も可）が必須、expires_after と idle_timeout も必須。
        // - v3: mode は書けない（権限モードは別の設定で決める）、期限は任意、ask.tools は使えない。
        if !matches!(version, 1..=3) {
            return Err(format!(
                "unsupported capability manifest version {}; expected 1, 2, or 3",
                version
            ));
        }
        if version < 3 {
            if !mode
                .as_deref()
                .is_some_and(|mode| matches!(mode, "bounded" | "autonomous"))
            {
                return Err("legacy capability manifest mode must be bounded".to_owned());
            }
        } else if mode.is_some() {
            return Err("capability manifest version 3 must not declare mode".to_owned());
        }
        if version < 3 && (expires_after.is_none() || idle_timeout.is_none()) {
            return Err(
                "legacy capability manifests require expires_after and idle_timeout".to_owned(),
            );
        }
        // 【補足】`Option<&str>` → `Option<Result<Duration>>` → `transpose()` で
        // `Result<Option<Duration>>` に入れ替え、`?` で解析エラーだけを即座に返す定番の書き方。
        let expires_after = expires_after.as_deref().map(parse_duration).transpose()?;
        let idle_timeout = idle_timeout.as_deref().map(parse_duration).transpose()?;
        if expires_after.is_some_and(|duration| {
            duration.is_zero() || duration > Duration::from_secs(24 * 60 * 60)
        }) {
            return Err("expires_after must be greater than zero and no more than 24h".to_owned());
        }
        if idle_timeout.is_some_and(|idle| {
            idle.is_zero() || expires_after.is_some_and(|expires| idle > expires)
        }) {
            return Err("idle_timeout must be greater than zero and no more than expires_after when both are declared".to_owned());
        }
        // 【補足】ツール集合の検証。旧形式の ask.tools は「確認が必要」ではなく deny に統合する
        // （無人で動くデーモンでは確認ダイアログを出せないため、安全側の拒否に倒す）。
        // そのため最終的な ask は常に空集合になる。同じツールが複数の集合にあればエラー。
        let allow = validate_tools("allow", allow.tools)?;
        let mut deny = validate_tools("deny", deny.tools)?;
        let legacy_ask = if version < 3 {
            validate_tools("ask", ask.unwrap_or_default().tools)?
        } else if ask.is_some() {
            return Err("capability manifest version 3 does not support ask.tools".to_owned());
        } else {
            HashSet::new()
        };
        for tool in legacy_ask {
            if !deny.insert(tool.clone()) {
                return Err(format!(
                    "capability manifest tool '{tool}' appears in more than one decision set"
                ));
            }
        }
        let ask = HashSet::new();
        if allow.is_empty() {
            return Err("capability manifest allow.tools must not be empty".to_owned());
        }
        for tool in &allow {
            if deny.contains(tool) || ask.contains(tool) {
                return Err(format!(
                    "capability manifest tool '{tool}' appears in more than one decision set"
                ));
            }
        }
        for tool in &deny {
            if ask.contains(tool) {
                return Err(format!(
                    "capability manifest tool '{tool}' appears in more than one decision set"
                ));
            }
        }
        // 【補足】既存ブラウザープロファイル（利用者がログイン済みのブラウザー）の
        // (pid, window_id) を検証する。0 以下の pid や 0 の window_id、重複は拒否。
        let mut existing_profiles = HashSet::new();
        for profile in raw_existing_profiles {
            if profile.pid <= 0 || profile.window_id == 0 {
                return Err(
                    "browser existing_profiles entries require positive pid and window_id"
                        .to_owned(),
                );
            }
            if !existing_profiles.insert((profile.pid, profile.window_id)) {
                return Err(format!(
                    "browser existing_profiles repeats pid {} window {}",
                    profile.pid, profile.window_id
                ));
            }
        }
        if version == 1 && !raw_browser_profiles.is_empty() {
            return Err(
                "browser profiles require capability manifest version 2 or later".to_owned(),
            );
        }
        let mut existing_profile_kind = false;
        for profile in raw_browser_profiles {
            match profile.kind.trim() {
                "isolated" | "isolated_new" => {}
                "existing_profile" => existing_profile_kind = true,
                other => {
                    return Err(format!(
                        "unsupported browser profile kind '{other}'; expected isolated or existing_profile"
                    ))
                }
            }
        }
        // 【補足】オリジンは「正規形そのもの」で書くことを要求する。
        // 例: "https://app.example.com" は OK、"https://app.example.com/path" はパス付きなのでエラー。
        // 曖昧な書き方を許すと、書いた人の意図と実際に許可される範囲がずれるため。
        let mut browser_origins = HashSet::new();
        for raw_origin in raw_browser_origins {
            let origin = canonical_origin(&raw_origin)?;
            if origin != raw_origin.trim().trim_end_matches('/') {
                return Err(format!(
                    "browser origin '{raw_origin}' must be an exact canonical origin without a path"
                ));
            }
            if !browser_origins.insert(origin.clone()) {
                return Err(format!("browser origins repeats '{origin}'"));
            }
        }
        let desktop_applications =
            validate_positive_pids("desktop applications", raw_desktop_applications)?;
        if version == 1 && !raw_applications.is_empty() {
            return Err(
                "application identity resources require capability manifest version 2 or later"
                    .to_owned(),
            );
        }
        let applications = validate_applications(raw_applications)?;
        let mut desktop_windows = HashSet::new();
        for window in raw_desktop_windows {
            if window.pid <= 0 || window.window_id == 0 {
                return Err("desktop windows entries require positive pid and window_id".to_owned());
            }
            if !desktop_windows.insert((window.pid, window.window_id)) {
                return Err(format!(
                    "desktop windows repeats pid {} window {}",
                    window.pid, window.window_id
                ));
            }
        }
        let (readable_paths, readable_roots) =
            validate_manifest_path_resources("files.read", raw_readable_paths, version)?;
        let (writable_paths, writable_roots) =
            validate_manifest_path_resources("files.write", raw_writable_paths, version)?;
        let terminable_pids = validate_positive_pids("processes.terminate", raw_terminable_pids)?;
        // 【補足】許可する設定変更（キーと値の組）。capture_scope は廃止済みの設定キーなので拒否する
        // （キャプチャ範囲はセッション単位のツールで扱う。session_tools.rs 参照）。
        let mut configuration_changes = Vec::new();
        for change in raw_configuration_changes {
            let key = change.key.trim();
            if key.is_empty() || key == "capture_scope" {
                return Err(
                    "driver_configuration changes require a non-retired config key".to_owned(),
                );
            }
            if configuration_changes
                .iter()
                .any(|(existing_key, existing_value)| {
                    existing_key == key && existing_value == &change.value
                })
            {
                return Err(format!(
                    "driver_configuration changes repeats exact change '{key}'"
                ));
            }
            configuration_changes.push((key.to_owned(), change.value));
        }
        // 【補足】オリジン制限付きマニフェストでの禁止ツール。
        // click や type_text などの汎用ツールは座標やウィンドウを直接操作し、「今どのサイトを
        // 開いているか」を確認する型付きブラウザーアダプターを経由しない。これらを許可すると
        // オリジン制限を迂回して別サイトを操作できてしまうため、組み合わせ自体を読み込み時に拒否する。
        if !browser_origins.is_empty() {
            const ORIGIN_BYPASS_TOOLS: &[&str] = &[
                "page",
                "click",
                "double_click",
                "right_click",
                "drag",
                "scroll",
                "type_text",
                "press_key",
                "hotkey",
                "set_value",
                "paste",
                "select_text",
                "mouse_button_down",
                "mouse_button_up",
                "mouse_drag",
                "parallel_mouse_drag",
                "get_accessibility_tree",
                "get_window_state",
                "verify_state",
                "get_desktop_state",
            ];
            if let Some(tool) = ORIGIN_BYPASS_TOOLS
                .iter()
                .find(|tool| allow.contains(**tool))
            {
                return Err(format!(
                    "origin-scoped capability manifests cannot allow '{tool}' because it bypasses the typed browser origin adapter"
                ));
            }
        }

        // 【補足】ハッシュの計算。先頭に「用途とバージョンを表すドメイン文字列 + NUL」を混ぜることで、
        // 同じバイト列でも別形式として解釈された場合に別のハッシュ値になるようにしている（ドメイン分離）。
        // expires_unix_ms は「読み込んだ時刻 + expires_after」で決まる。
        let mut digest = Sha256::new();
        let digest_domain = if version == 3 {
            "cua-driver-capability-manifest"
        } else {
            "cua-driver-session-policy"
        };
        digest.update(format!("{digest_domain}-v{version}\0").as_bytes());
        digest.update(&bytes);
        Ok(SessionManifest {
            version,
            sha256: format!("{:x}", digest.finalize()),
            expires_unix_ms: expires_after.map(|duration| now_unix_ms() + duration.as_millis()),
            idle_timeout,
            allow,
            deny,
            ask,
            existing_profiles,
            existing_profile_kind,
            browser_origins,
            applications,
            desktop_applications,
            desktop_windows,
            desktop_display,
            readable_paths,
            writable_paths,
            readable_roots,
            writable_roots,
            terminable_pids,
            configuration_changes,
            last_authorized_dispatch: Arc::new(Mutex::new(Instant::now())),
            idle_expired: Arc::new(AtomicBool::new(false)),
        })
    }
}

// 【補足】ツール名リストを検証して集合にする。authorization.rs のリスク分類表
// （advertised_risk_for）に載っていない＝レビューされていないツール名はエラーにする。
// これにより、マニフェストで未知の（将来追加される）ツールを先回りして許可することはできない。
#[cfg(feature = "yaml")]
fn validate_tools(section: &str, tools: Vec<String>) -> Result<HashSet<String>, String> {
    let mut validated = HashSet::new();
    for tool in tools {
        let canonical = canonical_tool_name(tool.trim()).to_owned();
        if canonical.is_empty()
            || crate::authorization::advertised_risk_for(&canonical).class
                == crate::authorization::RiskClass::Unclassified
        {
            return Err(format!(
                "capability manifest {section}.tools contains unknown or unreviewed tool '{tool}'"
            ));
        }
        if !validated.insert(canonical.clone()) {
            return Err(format!(
                "capability manifest {section}.tools repeats '{canonical}'"
            ));
        }
    }
    Ok(validated)
}

// 【補足】ツールの別名を正式名にそろえる。type_text_chars は type_text と同じ権限として扱う。
fn canonical_tool_name(tool: &str) -> &str {
    match tool {
        "type_text_chars" => "type_text",
        other => other,
    }
}

#[cfg(feature = "yaml")]
fn validate_positive_pids(section: &str, pids: Vec<i64>) -> Result<HashSet<i64>, String> {
    let mut validated = HashSet::new();
    for pid in pids {
        if pid <= 0 {
            return Err(format!("{section} entries must be positive pids"));
        }
        if !validated.insert(pid) {
            return Err(format!("{section} repeats pid {pid}"));
        }
    }
    Ok(validated)
}

// 【補足】apps の各要素を検証して ApplicationGrant に変換する。
// - bundle_id と executable は「ちょうど一方だけ」指定する。
// - executable は絶対パスで、canonical_manifest_path() で正規化する。
// - windows は現状 "all" のみ（省略時も all）。terminate は省略時 deny。
#[cfg(feature = "yaml")]
fn validate_applications(
    applications: Vec<RawApplicationResource>,
) -> Result<Vec<ApplicationGrant>, String> {
    let mut validated = Vec::new();
    for raw in applications {
        let bundle_id = raw
            .bundle_id
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
        let executable = raw
            .executable
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
        if bundle_id.is_some() == executable.is_some() {
            return Err(
                "each application resource must declare exactly one of bundle_id or executable"
                    .to_owned(),
            );
        }
        let executable = executable
            .map(|path| {
                let path = Path::new(&path);
                if !path.is_absolute() {
                    return Err(
                        "application executable identities must be canonical absolute paths"
                            .to_owned(),
                    );
                }
                canonical_manifest_path(path)
            })
            .transpose()?;
        let all_windows = match raw.windows.as_deref().unwrap_or("all") {
            "all" => true,
            other => {
                return Err(format!(
                    "unsupported application windows scope '{other}'; expected all"
                ))
            }
        };
        let terminate = match raw.terminate.as_deref().unwrap_or("deny") {
            "deny" => TerminationGrant::Deny,
            "driver_launched" => TerminationGrant::DriverLaunched,
            "any" => TerminationGrant::Any,
            other => {
                return Err(format!(
                    "unsupported application terminate scope '{other}'; expected deny, driver_launched, or any"
                ))
            }
        };
        if validated.iter().any(|application: &ApplicationGrant| {
            application.bundle_id == bundle_id && application.executable == executable
        }) {
            return Err("application resources repeat an identity".to_owned());
        }
        validated.push(ApplicationGrant {
            bundle_id,
            executable,
            launch: raw.launch,
            all_windows,
            terminate,
        });
    }
    Ok(validated)
}

// 【補足】files.read / files.write を、完全一致パスの集合とディレクトリ許可の一覧に分ける。
// ディレクトリ許可は v2 以降のみ。既存のパスがディレクトリでなければエラー。
#[cfg(feature = "yaml")]
fn validate_manifest_path_resources(
    section: &str,
    resources: Vec<RawPathResource>,
    version: u32,
) -> Result<(HashSet<String>, Vec<PathGrant>), String> {
    let mut exact = HashSet::new();
    let mut roots = Vec::new();
    for resource in resources {
        match resource {
            RawPathResource::Exact(path) => {
                exact.extend(validate_manifest_paths(section, vec![path])?);
            }
            RawPathResource::Directory { dir, recursive } => {
                if version < 2 {
                    return Err(format!(
                        "{section} directory roots require capability manifest version 2 or later"
                    ));
                }
                let canonical = validate_manifest_paths(section, vec![dir])?
                    .into_iter()
                    .next()
                    .expect("one validated path");
                let root = PathBuf::from(&canonical);
                if root.exists() && !root.is_dir() {
                    return Err(format!("{section} directory root must name a directory"));
                }
                if roots
                    .iter()
                    .any(|grant: &PathGrant| grant.root == root && grant.recursive == recursive)
                {
                    return Err(format!("{section} repeats directory root '{canonical}'"));
                }
                roots.push(PathGrant { root, recursive });
            }
        }
    }
    Ok((exact, roots))
}

// 【補足】マニフェストに書かれたパスを厳格に検証して正規化する。拒否する例:
// - 相対パス、`..` や `.` を含むパス（パストラバーサル対策）
// - "/" のようなファイルシステムのルート（全体を許可してしまうため）
// - 末尾が区切り文字のパスや、正規形と異なる綴り
// 最後に canonical_manifest_path() でシンボリックリンクを解決した実体パスにそろえる。
#[cfg(feature = "yaml")]
fn validate_manifest_paths(section: &str, paths: Vec<String>) -> Result<HashSet<String>, String> {
    let mut validated = HashSet::new();
    for raw in paths {
        let trimmed = raw.trim();
        let path = Path::new(trimmed);
        if !path.is_absolute()
            || path.components().any(|component| {
                matches!(
                    component,
                    std::path::Component::ParentDir | std::path::Component::CurDir
                )
            })
        {
            return Err(format!(
                "{section} path '{raw}' must be absolute and contain no '..' components"
            ));
        }
        if path.parent().is_none() {
            return Err(format!(
                "{section} path '{raw}' must not name a filesystem root"
            ));
        }
        if trimmed.len()
            > path
                .components()
                .next()
                .map_or(0, |root| root.as_os_str().len())
            && (trimmed.ends_with('/') || trimmed.ends_with('\\'))
        {
            return Err(format!(
                "{section} path '{raw}' must not end with a directory separator"
            ));
        }
        let normalized = path.to_string_lossy().into_owned();
        if normalized != trimmed {
            return Err(format!(
                "{section} path '{raw}' must use its normalized spelling"
            ));
        }
        let canonical = canonical_manifest_path(path).map_err(|error| {
            format!("{section} path '{raw}' could not be resolved safely: {error}")
        })?;
        if !validated.insert(canonical.clone()) {
            return Err(format!("{section} repeats path '{canonical}'"));
        }
    }
    Ok(validated)
}

// 【補足】パスが許可範囲内かを判定する。
// 1. 完全一致の集合にあれば許可。
// 2. ディレクトリ許可については、ディレクトリ自身に一致するか、
//    recursive なら配下のどこか（starts_with はパス要素単位の前方一致）、
//    非 recursive なら直下（親ディレクトリが一致）であれば許可。
// 例: root=/out, recursive=false → /out/a.png は可、/out/sub/a.png は不可。
fn path_allowed(path: &str, exact: &HashSet<String>, roots: &[PathGrant]) -> bool {
    if exact.contains(path) {
        return true;
    }
    let candidate = Path::new(path);
    roots.iter().any(|grant| {
        candidate == grant.root
            || if grant.recursive {
                candidate.starts_with(&grant.root)
            } else {
                candidate.parent() == Some(grant.root.as_path())
            }
    })
}

// 【補足】まだ存在しないかもしれないパス（例: これから書き出すスクリーンショット）を正規化する。
// 1. パスが存在すれば std::fs::canonicalize でシンボリックリンクを解決して返す。
// 2. 存在しなければ、存在する祖先ディレクトリまで遡りながら、途中の名前を suffix に積む。
//    途中に壊れたシンボリックリンクやディレクトリでない祖先があればエラー。
// 3. 最も深い既存の祖先を canonicalize し、積んだ名前を逆順に付け直す。
// こうしておくと、実行時に申告されるパス（同様に正規化済み）と文字列比較できる。
#[cfg(feature = "yaml")]
fn canonical_manifest_path(path: &Path) -> Result<String, String> {
    if path.exists() {
        return std::fs::canonicalize(path)
            .map(|path| path.to_string_lossy().into_owned())
            .map_err(|error| error.to_string());
    }

    let mut existing = path;
    let mut suffix = Vec::new();
    while !existing.exists() {
        match std::fs::symlink_metadata(existing) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err("path contains a broken symbolic link".to_owned())
            }
            Ok(_) => return Err("path contains an unavailable filesystem entry".to_owned()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotADirectory => {
                return Err("an ancestor of the path is not a directory".to_owned())
            }
            Err(error) => return Err(error.to_string()),
        }
        let name = existing
            .file_name()
            .ok_or_else(|| "path has no existing ancestor".to_owned())?;
        suffix.push(name.to_os_string());
        existing = existing
            .parent()
            .ok_or_else(|| "path has no existing ancestor".to_owned())?;
    }
    // Follow a symlinked deepest ancestor (macOS `/tmp` -> `/private/tmp`);
    // `canonicalize` below records its resolved target.
    // 最も深い既存の祖先がシンボリックリンクならたどる（macOS の `/tmp`
    // → `/private/tmp`）。下の `canonicalize` が解決後のパスを記録する。
    let metadata = std::fs::metadata(existing).map_err(|error| error.to_string())?;
    if !metadata.is_dir() {
        return Err("deepest existing ancestor is not a directory".to_owned());
    }
    let mut canonical = std::fs::canonicalize(existing).map_err(|error| error.to_string())?;
    for component in suffix.into_iter().rev() {
        let component_path = PathBuf::from(&component);
        if !matches!(
            component_path.components().next(),
            Some(Component::Normal(_))
        ) || component_path.components().count() != 1
        {
            return Err("path contains an unsafe component".to_owned());
        }
        canonical.push(component);
    }
    Ok(canonical.to_string_lossy().into_owned())
}

// 【補足】URL またはオリジン文字列から「スキーム://ホスト[:ポート]」形式のオリジンを取り出す。
// about:blank は特別扱いでそのまま返す。http/https 以外（file: など）は拒否する。
// url クレートの port() は既定ポート（https の 443 など）を None にするため、既定ポートは表記されない。
fn canonical_origin(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value == "about:blank" {
        return Ok(value.to_owned());
    }
    let parsed =
        url::Url::parse(value).map_err(|_| format!("invalid browser URL or origin '{raw}'"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!(
            "browser URL or origin '{raw}' must use http or https"
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| format!("browser URL or origin '{raw}' has no host"))?;
    let mut origin = format!("{}://{}", parsed.scheme(), host); // 【補足】たとえば "https://app.example.com" になる
    if let Some(port) = parsed.port() {
        origin.push(':');
        origin.push_str(&port.to_string());
    }
    Ok(origin)
}

// 【補足】"30m" や "8h" のような「整数 + 単位 1 文字（s/m/h）」の期間文字列を解析する。
// 日（d）や単位なしは受け付けない。saturating_mul は桁あふれ時に最大値で止める乗算。
#[cfg(any(feature = "yaml", test))]
fn parse_duration(raw: &str) -> Result<Duration, String> {
    let value = raw.trim();
    if value.len() < 2 {
        return Err(format!(
            "invalid duration '{raw}'; use forms such as 30m or 8h"
        ));
    }
    let (number, unit) = value.split_at(value.len() - 1);
    let number = number
        .parse::<u64>()
        .map_err(|_| format!("invalid duration '{raw}'; use forms such as 30m or 8h"))?;
    let seconds = match unit {
        "s" => number,
        "m" => number.saturating_mul(60),
        "h" => number.saturating_mul(60 * 60),
        _ => {
            return Err(format!(
                "invalid duration unit in '{raw}'; expected s, m, or h"
            ))
        }
    };
    Ok(Duration::from_secs(seconds))
}

fn now_unix_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

// 【補足】単体テスト。YAML 文字列を一時ファイルに書いて load_manifest() で読み込み、
// 読み込み時の検証と、ツール・リソースの許可判定が仕様どおりかを確認する。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】テスト用ヘルパー。YAML を一時ディレクトリのファイルに書き出して読み込む。
    #[cfg(feature = "yaml")]
    fn manifest(source: &str) -> Result<SessionManifest, String> {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("manifest.yaml");
        std::fs::write(&path, source).unwrap();
        load_manifest(&path)
    }

    // 【補足】旧形式（v1）の ask.tools が deny と同じ扱いになること、
    // どこにも書かれていないツールが Undeclared（＝呼び出し側で拒否）になることを確認する。
    #[cfg(feature = "yaml")]
    #[test]
    fn legacy_ask_is_deny_and_undeclared_tools_fail_closed() {
        let loaded = manifest(
            r#"
version: 1
mode: bounded
expires_after: 8h
idle_timeout: 30m
resources: {}
allow:
  tools: [start_session, get_browser_state]
deny:
  tools: [page]
ask:
  tools: [browser_download]
"#,
        )
        .unwrap();
        assert_eq!(loaded.decision("start_session"), ManifestDecision::Allow);
        assert_eq!(loaded.decision("page"), ManifestDecision::Deny);
        assert_eq!(loaded.decision("browser_download"), ManifestDecision::Deny);
        assert_eq!(loaded.decision("click"), ManifestDecision::Undeclared);
    }

    // 【補足】v3 では期限なしでも読み込めるが Bounded モードでは不合格になること、
    // および v3 で mode や ask.tools を書くと読み込みエラーになることを確認する。
    #[cfg(feature = "yaml")]
    #[test]
    fn version_three_removes_mode_and_ask_and_allows_optional_lifetimes() {
        let loaded =
            manifest("version: 3\nallow:\n  tools: [get_config]\ndeny:\n  tools: [page]\n")
                .unwrap();
        assert_eq!(loaded.version(), 3);
        assert_eq!(loaded.expires_unix_ms(), None);
        assert_eq!(loaded.idle_timeout(), None);
        assert!(loaded
            .validate_for_mode(crate::authorization::PermissionMode::Standard)
            .is_ok());
        assert!(loaded
            .validate_for_mode(crate::authorization::PermissionMode::Unrestricted)
            .is_ok());
        assert!(loaded
            .validate_for_mode(crate::authorization::PermissionMode::Bounded)
            .is_err());

        assert!(
            manifest("version: 3\nmode: bounded\nallow:\n  tools: [get_config]\n")
                .unwrap_err()
                .contains("must not declare mode")
        );
        assert!(
            manifest("version: 3\nallow:\n  tools: [get_config]\nask:\n  tools: [page]\n")
                .unwrap_err()
                .contains("does not support ask.tools")
        );
    }

    // 【補足】v3 でも期限を宣言すれば反映され、Bounded モードの要件を満たすことを確認する。
    #[cfg(feature = "yaml")]
    #[test]
    fn version_three_lifetimes_are_enforced_when_declared() {
        let loaded = manifest(
            "version: 3\nexpires_after: 1h\nidle_timeout: 5m\nallow:\n  tools: [get_config]\n",
        )
        .unwrap();
        assert!(loaded.expires_unix_ms().is_some());
        assert_eq!(loaded.idle_timeout(), Some(Duration::from_secs(5 * 60)));
        assert!(loaded
            .validate_for_mode(crate::authorization::PermissionMode::Bounded)
            .is_ok());
    }

    // 【補足】旧形式の mode: autonomous が bounded の別名として引き続き読み込めることを確認する（後方互換）。
    #[cfg(feature = "yaml")]
    #[test]
    fn autonomous_manifest_mode_remains_a_compatibility_alias() {
        let loaded = manifest(
            "version: 1\nmode: autonomous\nexpires_after: 1h\nidle_timeout: 5m\nallow:\n  tools: [get_config]\n",
        )
        .unwrap();
        assert_eq!(loaded.decision("get_config"), ManifestDecision::Allow);
        assert_eq!(loaded.version(), 1);
    }

    // 【補足】v2 の新機能をまとめて確認する:
    // - apps の executable（テスト実行ファイル自身のパスを使用）でウィンドウ観察を許可できる
    // - terminate: driver_launched ではドライバーが起動したプロセスだけ終了できる
    // - profiles の existing_profile 種別で、pid を列挙せずに既存プロファイルを許可できる
    // - dir の recursive=true は配下すべて、false は直下のみを許可する
    #[cfg(feature = "yaml")]
    #[test]
    fn version_two_supports_prelaunch_identities_profile_kinds_and_directory_roots() {
        let root = tempfile::tempdir().unwrap();
        let input = root.path().join("input");
        let output = root.path().join("output");
        std::fs::create_dir_all(input.join("nested")).unwrap();
        std::fs::create_dir_all(&output).unwrap();
        let executable = std::fs::canonicalize(std::env::current_exe().unwrap()).unwrap();
        let input = std::fs::canonicalize(input).unwrap();
        let output = std::fs::canonicalize(output).unwrap();
        let loaded = manifest(&format!(
            r#"
version: 2
mode: bounded
expires_after: 8h
idle_timeout: 30m
resources:
  apps:
    - executable: {executable:?}
      launch: true
      windows: all
      terminate: driver_launched
  browser:
    profiles:
      - kind: isolated
      - kind: existing_profile
  files:
    read:
      - dir: {input:?}
        recursive: true
    write:
      - dir: {output:?}
        recursive: false
allow:
  tools:
    - browser_prepare
    - get_window_state
    - kill_app
    - browser_set_input_files
    - get_desktop_state
"#,
            executable = executable.to_string_lossy(),
            input = input.to_string_lossy(),
            output = output.to_string_lossy(),
        ))
        .unwrap();

        assert_eq!(loaded.version(), 2);
        loaded
            .authorize_call(
                "browser_prepare",
                &serde_json::json!({
                    "pid": 42,
                    "window_id": 7,
                    "strategy": {"kind": "existing_profile"}
                }),
            )
            .unwrap();
        loaded
            .authorize_protected_resource(
                "private_observation",
                &serde_json::json!({
                    "kind": "window",
                    "pid": 42,
                    "window_id": 7,
                    "fingerprint": {
                        "pid": 42,
                        "start_time": 1,
                        "executable": executable
                    }
                }),
            )
            .unwrap();
        loaded
            .authorize_protected_resource(
                "process_control",
                &serde_json::json!({
                    "kind": "process_instance",
                    "driver_owned": true,
                    "fingerprint": {
                        "pid": 42,
                        "start_time": 1,
                        "executable": executable
                    }
                }),
            )
            .unwrap();
        assert!(loaded
            .authorize_protected_resource(
                "process_control",
                &serde_json::json!({
                    "kind": "process_instance",
                    "driver_owned": false,
                    "fingerprint": {
                        "pid": 42,
                        "start_time": 1,
                        "executable": executable
                    }
                }),
            )
            .is_err());
        loaded
            .authorize_protected_resource(
                "file_transfer_and_output",
                &serde_json::json!({
                    "kind": "browser_upload",
                    "canonical_paths": [input.join("nested").join("fixture.txt")]
                }),
            )
            .unwrap();
        loaded
            .authorize_protected_resource(
                "file_transfer_and_output",
                &serde_json::json!({
                    "kind": "screenshot_output",
                    "canonical_output_path": output.join("capture.png")
                }),
            )
            .unwrap();
        assert!(loaded
            .authorize_protected_resource(
                "file_transfer_and_output",
                &serde_json::json!({
                    "kind": "screenshot_output",
                    "canonical_output_path": output.join("nested").join("capture.png")
                }),
            )
            .is_err());
    }

    // 【補足】既存プロファイルの (pid, window_id) とオリジンの制限が効くことを確認する。
    // 許可したウィンドウ以外や、リダイレクト先の別オリジンは拒否されなければならない。
    #[cfg(feature = "yaml")]
    #[test]
    fn browser_resources_bind_existing_profile_and_origins() {
        let manifest = manifest(
            r#"
version: 1
mode: bounded
expires_after: 8h
idle_timeout: 30m
resources:
  browser:
    existing_profiles:
      - pid: 42
        window_id: 7
    origins:
      - https://app.example.com
allow:
  tools: [browser_prepare, browser_navigate]
"#,
        )
        .unwrap();

        manifest
            .authorize_call(
                "browser_prepare",
                &serde_json::json!({
                    "pid": 42,
                    "window_id": 7,
                    "strategy": {"kind": "existing_profile"}
                }),
            )
            .unwrap();
        assert!(manifest
            .authorize_call(
                "browser_prepare",
                &serde_json::json!({
                    "pid": 42,
                    "window_id": 8,
                    "strategy": {"kind": "existing_profile"}
                }),
            )
            .is_err());
        manifest
            .authorize_browser_url("https://app.example.com/work?q=1") // 【補足】パスやクエリは無視しオリジンで照合
            .unwrap();
        manifest
            .authorize_protected_resource(
                "private_observation",
                &serde_json::json!({"kind": "window", "pid": 42, "window_id": 7}),
            )
            .unwrap();
        manifest
            .authorize_protected_resource(
                "desktop_input",
                &serde_json::json!({"kind": "application_input", "pid": 42}),
            )
            .unwrap();
        assert!(manifest
            .authorize_browser_url("https://evil.example/redirect") // 【補足】未許可オリジンは拒否
            .is_err());
    }

    // 【補足】about:blank（空ページ）をオリジンとして許可した場合に、URL 判定と
    // 保護リソース判定の両方で同じ綴り "about:blank" が通ることを確認する。
    #[cfg(feature = "yaml")]
    #[test]
    fn about_blank_uses_one_manifest_and_protected_resource_spelling() {
        let manifest = manifest(
            r#"
version: 1
mode: bounded
expires_after: 8h
idle_timeout: 30m
resources:
  browser:
    origins: [about:blank]
allow:
  tools: [browser_click]
"#,
        )
        .unwrap();

        manifest.authorize_browser_url("about:blank").unwrap();
        manifest
            .authorize_protected_resource(
                "browser_bound_input",
                &serde_json::json!({
                    "kind": "authenticated_browser_tab",
                    "live_origin": "about:blank"
                }),
            )
            .unwrap();
    }

    // 【補足】escalate_session（デスクトップ全体への拡張）は、escalate_session ツールが
    // 許可されているだけでは足りず、desktop.display: true の許可も必要であることを確認する。
    #[cfg(feature = "yaml")]
    #[test]
    fn desktop_escalation_requires_the_manifest_display_grant() {
        let without_display = manifest(
            r#"
version: 1
mode: bounded
expires_after: 8h
idle_timeout: 30m
resources: {}
allow:
  tools: [escalate_session]
"#,
        )
        .unwrap();
        assert!(without_display
            .authorize_protected_resource(
                "private_observation",
                &serde_json::json!({
                    "kind": "session_capture_scope",
                    "capture_scope": "desktop"
                }),
            )
            .is_err());

        let with_display = manifest(
            r#"
version: 1
mode: bounded
expires_after: 8h
idle_timeout: 30m
resources:
  desktop:
    display: true
allow:
  tools: [escalate_session]
"#,
        )
        .unwrap();
        with_display
            .authorize_protected_resource(
                "private_observation",
                &serde_json::json!({
                    "kind": "session_capture_scope",
                    "capture_scope": "desktop"
                }),
            )
            .unwrap();
    }

    // 【補足】まだ存在しないファイルのパスでも、祖先のシンボリックリンク（macOS の /tmp 相当）を
    // 解決して正規化できること、祖先がファイルへのリンクならエラーになることを確認する（Unix のみ）。
    #[cfg(all(feature = "yaml", unix))]
    #[test]
    fn manifest_paths_resolve_a_symlinked_deepest_ancestor() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("private-tmp");
        std::fs::create_dir(&target).unwrap();
        let link = root.path().join("tmp");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert_eq!(
            canonical_manifest_path(&link.join("out.png")).unwrap(),
            std::fs::canonicalize(&target)
                .unwrap()
                .join("out.png")
                .to_string_lossy()
        );
        let file = root.path().join("file");
        std::fs::write(&file, b"").unwrap();
        let file_link = root.path().join("file-link");
        std::os::unix::fs::symlink(&file, &file_link).unwrap();
        assert_eq!(
            canonical_manifest_path(&file_link.join("out.png")).unwrap_err(),
            "an ancestor of the path is not a directory"
        );
    }

    // 【補足】保護リソースの種類ごとに「許可したもの」は通り「1 つでもずれたもの」は拒否されることを、
    // ウィンドウ、ディスプレイ、オリジン、ファイル、プロセス、設定変更のすべてで対にして確認する。
    #[cfg(feature = "yaml")]
    #[test]
    fn protected_resources_are_exactly_bounded_by_the_manifest() {
        let root = tempfile::tempdir().unwrap();
        let input = root.path().join("cua-input.txt");
        let output = root.path().join("cua-output.png");
        let outside = root.path().join("other.png");
        let input_yaml = serde_json::to_string(&input.to_string_lossy()).unwrap();
        let output_yaml = serde_json::to_string(&output.to_string_lossy()).unwrap();
        let canonical_input = canonical_manifest_path(&input).unwrap();
        let canonical_outside = canonical_manifest_path(&outside).unwrap();
        let loaded = manifest(&format!(
            r#"
version: 1
mode: bounded
expires_after: 8h
idle_timeout: 30m
resources:
  browser:
    origins: [https://app.example.com]
  desktop:
    applications: [42]
    windows:
      - pid: 42
        window_id: 7
    display: false
  files:
    read: [{}]
    write: [{}]
  processes:
    terminate: [42]
  driver_configuration:
    changes:
      - key: max_image_dimension
        value: 1200
allow:
  tools:
    - browser_click
    - browser_set_input_files
    - kill_app
    - set_config
"#,
            input_yaml, output_yaml
        ))
        .unwrap();

        loaded
            .authorize_protected_resource(
                "private_observation",
                &serde_json::json!({"kind": "window", "pid": 42, "window_id": 7}),
            )
            .unwrap();
        assert!(loaded
            .authorize_protected_resource(
                "private_observation",
                &serde_json::json!({"kind": "window", "pid": 42, "window_id": 8}),
            )
            .is_err());
        assert!(loaded
            .authorize_protected_resource(
                "private_observation",
                &serde_json::json!({"kind": "display"}),
            )
            .is_err());

        loaded
            .authorize_protected_resource(
                "browser_bound_input",
                &serde_json::json!({
                    "kind": "authenticated_browser_tab",
                    "live_origin": "https://app.example.com" // 【補足】許可済みオリジン
                }),
            )
            .unwrap();
        assert!(loaded
            .authorize_protected_resource(
                "browser_bound_input",
                &serde_json::json!({
                    "kind": "authenticated_browser_tab",
                    "live_origin": "https://other.example.com" // 【補足】未許可オリジン
                }),
            )
            .is_err());

        loaded
            .authorize_protected_resource(
                "file_transfer_and_output",
                &serde_json::json!({
                    "kind": "browser_upload",
                    "canonical_paths": [canonical_input]
                }),
            )
            .unwrap();
        assert!(loaded
            .authorize_protected_resource(
                "file_transfer_and_output",
                &serde_json::json!({
                    "kind": "screenshot_output",
                    "canonical_output_path": canonical_outside
                }),
            )
            .is_err());

        loaded
            .authorize_protected_resource(
                "process_control",
                &serde_json::json!({
                    "kind": "process_instance",
                    "fingerprint": {"pid": 42}
                }),
            )
            .unwrap();
        assert!(loaded
            .authorize_protected_resource(
                "process_control",
                &serde_json::json!({
                    "kind": "process_instance",
                    "fingerprint": {"pid": 43}
                }),
            )
            .is_err());

        loaded
            .authorize_protected_resource(
                "driver_configuration",
                &serde_json::json!({
                    "kind": "driver_configuration",
                    "exact_changes": {"max_image_dimension": 1200}
                }),
            )
            .unwrap();
        assert!(loaded
            .authorize_protected_resource(
                "driver_configuration",
                &serde_json::json!({
                    "kind": "driver_configuration",
                    "exact_changes": {"max_image_dimension": 800}
                }),
            )
            .is_err());
    }

    // 【補足】"/"（Windows ならドライブのルート）のようなルートをファイル許可に書けないことを確認する。
    #[cfg(feature = "yaml")]
    #[test]
    fn manifest_file_resources_reject_filesystem_roots() {
        let current_dir = std::env::current_dir().unwrap();
        let root = current_dir
            .ancestors()
            .last()
            .expect("an absolute current directory has a filesystem root")
            .to_string_lossy()
            .into_owned();
        let error = validate_manifest_paths("files.write", vec![root]).unwrap_err();
        assert!(error.contains("must not name a filesystem root"));
    }

    // 【補足】リンク先が存在しないシンボリックリンクを許可パスに書けないことを確認する。
    // 後からリンク先が作られると、承認時とは別の場所へ書き込める恐れがあるため。
    #[cfg(all(feature = "yaml", unix))]
    #[test]
    fn manifest_file_resources_reject_broken_symlink_leaves() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("broken-output");
        symlink(dir.path().join("missing-target"), &link).unwrap();
        let error =
            validate_manifest_paths("files.write", vec![link.to_string_lossy().into_owned()])
                .unwrap_err();
        assert!(error.contains("broken symbolic link"));
    }

    // 【補足】前半: 最終呼び出し時刻を 2 秒前に書き換えて idle_timeout(1s) を超えさせ、
    // どの権限モードでも失効扱いになり、以後 commit しても復活しないことを確認する。
    // 後半: オリジン制限付きのマニフェストで page / verify_state を許可すると読み込みエラーになることを確認する。
    #[cfg(feature = "yaml")]
    #[test]
    fn idle_timeout_is_terminal_and_origin_bypass_tools_are_rejected() {
        let loaded = manifest(
            r#"
version: 1
mode: bounded
expires_after: 1h
idle_timeout: 1s
resources: {}
allow:
  tools: [get_config]
"#,
        )
        .unwrap();
        *loaded.last_authorized_dispatch.lock().unwrap() =
            Instant::now().checked_sub(Duration::from_secs(2)).unwrap();
        for mode in [
            crate::authorization::PermissionMode::Standard,
            crate::authorization::PermissionMode::Bounded,
            crate::authorization::PermissionMode::Unrestricted,
        ] {
            assert!(
                loaded.validate_for_mode(mode).is_err(),
                "declared idle timeout must be enforced in {mode:?}"
            );
        }
        assert!(loaded.commit_authorized_dispatch().is_err());
        assert!(loaded.is_idle_expired());
        assert!(loaded.commit_authorized_dispatch().is_err());

        for bypass_tool in ["page", "verify_state"] {
            let policy = format!(
                r#"
version: 1
mode: bounded
expires_after: 1h
idle_timeout: 10m
resources:
  browser:
    origins: [https://app.example.com]
allow:
  tools: [browser_navigate, {bypass_tool}]
"#
            );
            assert!(
                manifest(&policy)
                    .unwrap_err()
                    .contains("bypasses the typed browser origin adapter"),
                "{bypass_tool} must not bypass origin-scoped browser policy"
            );
        }
    }

    // 【補足】未レビューのツール名と、allow と deny の両方に現れるツールが読み込み時に拒否されることを確認する。
    #[cfg(feature = "yaml")]
    #[test]
    fn unknown_and_overlapping_tools_are_rejected() {
        let unknown = manifest(
            "version: 1\nmode: bounded\nexpires_after: 1h\nidle_timeout: 5m\nallow:\n  tools: [future_tool]\n",
        )
        .unwrap_err();
        assert!(unknown.contains("unknown or unreviewed"));

        let overlap = manifest(
            "version: 1\nmode: bounded\nexpires_after: 1h\nidle_timeout: 5m\nallow:\n  tools: [click]\ndeny:\n  tools: [click]\n",
        )
        .unwrap_err();
        assert!(overlap.contains("more than one decision set"));
    }

    // 【補足】期間の解析は単位必須で、s/m/h 以外（例: 1d）を受け付けないことを確認する。
    #[test]
    fn duration_parser_is_bounded_and_explicit() {
        assert_eq!(parse_duration("30m").unwrap(), Duration::from_secs(1800));
        assert!(parse_duration("30").is_err());
        assert!(parse_duration("1d").is_err());
    }
}
