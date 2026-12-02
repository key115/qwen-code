//! Startup "new version available" banner.
//!
//! On the interactive entry points (`mcp`, `serve`, `doctor`) we check the
//! GitHub releases API for a newer `cua-driver-rs-v*` tag, cache the answer
//! on disk for ~20 hours, and print a small two-line banner to **stderr**
//! if a strictly-newer release exists and the user hasn't dismissed it.
//!
//! Design constraints:
//!
//! - **Non-blocking.** [`maybe_announce_update`] returns instantly. The
//!   actual HTTP fetch runs on a background task (`tokio::task::spawn` when
//!   a runtime is already live, else a short-lived OS thread). If the
//!   network is slow, the daemon starts up regardless and the banner
//!   either lands on a later stderr line or appears next launch.
//! - **Silent on failure.** HTTP timeouts, 4xx/5xx, JSON-parse errors,
//!   refusal-to-write-cache — everything is `tracing::debug!` only. Never
//!   pollute the user's stderr with "couldn't check for updates" noise;
//!   the next launch just retries.
//! - **Cache-first.** A 20-hour-old cache short-circuits the network call
//!   entirely. This bounds outbound requests to roughly one per machine
//!   per day even on a hot reload loop.
//! - **Opt-out at three layers.** Env var `CUA_DRIVER_RS_UPDATE_CHECK=false`
//!   (single invocation), persisted config `update_check_enabled = false`
//!   in `~/.cua-driver/config.json` (permanent), and an automatic skip when
//!   `CARGO_PKG_VERSION` carries any pre-release suffix (source / dev
//!   builds — there is no matching published release to recommend).
//! - **Skip in machine-readable contexts.** Only the long-running
//!   entry points call [`maybe_announce_update`]. `--version`,
//!   `list-tools`, `describe`, `call`, `dump-docs`, etc. are routinely
//!   piped through `jq` from scripts; a banner would corrupt parseable
//!   output. The decision lives at the call sites in `main.rs`, not here.
//!
//! 新しいバージョンがあることを起動時に知らせるバナー。
//!
//! mcp、serve、doctor などの対話的な起動時に GitHub の
//! リリース API で、新しい cua-driver-rs-v* タグを調べる。
//! 結果は約 20 時間ディスクにキャッシュする。
//! 現在より新しいリリースがあり、その版の通知をユーザーが
//! 非表示にしていなければ、標準エラーに短い 2 行のバナーを出す。
//!
//! 設計上の制約
//!
//! - 起動を待たせない。
//!   maybe_announce_update はすぐに戻り、HTTP 通信はバックグラウンドに回す。
//!   稼働中の Tokio ランタイムがあれば tokio::task::spawn を使い、なければ短時間だけ OS スレッドを使う。
//!   ネットワークが遅くてもデーモンは起動し、通知はその後の標準エラーか次回の起動時に現れる。
//! - 失敗時は静かに終える。
//!   HTTP のタイムアウト、4xx や 5xx の応答、JSON の解析エラー、
//!   キャッシュを書き込めない場合も、記録するのは tracing::debug! だけ。
//!   ユーザーの標準エラーに更新確認の失敗を繰り返し出さず、次回起動時に再試行する。
//! - キャッシュを優先する。
//!   20 時間前に取得したキャッシュがあれば通信を省く。
//!   ホットリロードで起動を繰り返しても、外部への要求は 1 台につきおおむね 1 日 1 回に収まる。
//! - 更新確認を止める条件は三つ。
//!   環境変数 CUA_DRIVER_RS_UPDATE_CHECK=false は今回の起動だけに適用され、
//!   ~/.cua-driver/config.json の update_check_enabled = false は以後も有効。
//!   CARGO_PKG_VERSION にプレリリース接尾辞が付く場合も、自動的に確認を省く。
//!   ソースビルドや開発ビルドには案内すべき対応リリースがないため。
//! - 機械処理向けの出力には混ぜない。
//!   maybe_announce_update を呼ぶのは長時間動作する入口だけ。
//!   スクリプトは --version、list-tools、describe、call、dump-docs などの
//!   出力を jq に渡すことが多く、通知が混ざれば解析できなくなる。
//!   実行するかは main.rs の各呼び出し箇所で決める。

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

/// Disk-resident cache file (sibling of the telemetry artifacts under
/// `~/.cua-driver/`). Holds the last-seen latest version plus the list
/// of versions the user has actively dismissed.
///
/// ~/.cua-driver/ のテレメトリーファイルと並べて保存するディスクキャッシュ。
/// 直近に確認した最新版と、ユーザーが通知を非表示にしたバージョンの一覧を保持する。
const CACHE_FILE_NAME: &str = "version_check.json";

/// The pre-rename home. [`migrate_legacy_cache`] moves a cache written
/// there by an older build into the canonical home and drops the directory
/// once it is empty — same shape as the telemetry and skill-pack
/// migrations. Nothing in this module writes here.
///
/// 名前変更前のホームディレクトリ。
/// 旧ビルドがここに保存したキャッシュは migrate_legacy_cache が
/// 現在のホームに移し、空になったディレクトリを取り除く。
/// テレメトリーやスキルパックと同じ移行方法で、このモジュールから旧ディレクトリに書き込むことはない。
const LEGACY_HOME_SUBDIRECTORY: &str = ".cua-driver-rs";

/// Single-invocation opt-out env var. Recognised values mirror the
/// telemetry opt-out: `0|false|no|off` disables the check, everything
/// else (including unset) leaves it on.
///
/// 1 回の起動だけ更新確認を止めるための環境変数。
/// テレメトリーの無効化と同じく、0、false、no、off なら確認を無効にする。
/// それ以外の値や未設定の場合は、この環境変数による無効化は行わない。
const ENV_UPDATE_CHECK: &str = "CUA_DRIVER_RS_UPDATE_CHECK";

/// Refresh threshold for the on-disk cache. A fresh cache short-circuits
/// the network call so we hit the GitHub API at most ~1× per machine per
/// day even when the daemon restarts repeatedly.
///
/// ディスクキャッシュを更新するまでの時間。
/// 新しければ通信を省くので、デーモンを繰り返し起動して
/// も GitHub API への照会は 1 台につきおおむね 1 日 1 回までに収まる。
const CACHE_REFRESH_SECONDS: u64 = 20 * 60 * 60; // 20 hours
                                                 // 20 時間。

/// HTTP timeout for the releases API fetch. Kept tight so the background
/// task can't linger past the daemon's normal startup window.
///
/// リリース API への HTTP 要求の制限時間。
/// 通常のデーモン起動時間を超えてバックグラウンドタスクが長く残らないよう、短く設定する。
const HTTP_TIMEOUT_SECONDS: u64 = 4;

/// Tag-name prefix used by the Rust-port releases on the trycua/cua repo.
/// Releases tagged with anything else (e.g. the Swift port's
/// `cua-driver-v*`) are filtered out so we never recommend the wrong binary.
///
/// trycua/cua で Rust 版のリリースを識別するために使うタグの接頭辞。
/// Swift 版の cua-driver-v* など、異なる接頭辞のタグは対象外にし、別のバイナリを勧めないようにする。
pub const RELEASE_TAG_PREFIX: &str = "cua-driver-rs-v";
pub const NIGHTLY_RELEASE_TAG_PREFIX: &str = "nightly-cua-driver-rs-v";

/// GitHub releases API endpoint. Paginates newest-first; 40 entries is
/// plenty of headroom past the most recent stable release even when
/// pre-releases are sprinkled in between.
///
/// GitHub のリリース API の取得先。
/// 新しいリリースから順にページが返る。
/// プレリリースが間にいくつかあっても、40 件あれば直近の安定版までさかのぼれる想定。
const RELEASES_URL: &str = "https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=40";

// ── Public API ───────────────────────────────────────────────────────────
// 公開 API

/// Kick off a background "is there a newer release?" check.
///
/// **Returns immediately.** The actual network round-trip happens on a
/// `tokio::task::spawn` task (when a runtime is live) or a short-lived
/// OS thread (sync entry points). The two-line banner is printed to
/// **stderr** if/when the check completes and finds a strictly-newer
/// non-dismissed version.
///
/// No-op when:
/// - `CUA_DRIVER_RS_UPDATE_CHECK` env var is set to a falsy value
/// - The persisted config flag `update_check_enabled` is `false`
/// - `CARGO_PKG_VERSION` has a pre-release suffix (source / dev build —
///   nothing on GitHub will be "newer" in a meaningful way)
///
/// 新しいリリースがあるかどうかの確認をバックグラウンドで開始する。
///
/// 呼び出し元にはすぐに戻る。
/// 実際の通信は稼働中の Tokio ランタイムの tokio::task::spawn タスク、
/// または同期呼び出し用の短命な OS スレッドで行う。
/// 確認が完了し、現在より新しく、ユーザーが通知を非表示にし
/// ていない版が見つかったら、標準エラーに 2 行のバナーを出す。
///
/// 次のいずれかに当てはまれば確認を省く。
/// - 環境変数 CUA_DRIVER_RS_UPDATE_CHECK に無効化を示す値がある。
/// - 保存済みの設定 update_check_enabled が false である。
/// - CARGO_PKG_VERSION にプレリリース接尾辞が付いている。
///   ソースビルドや開発ビルドでは、GitHub の公開版と比べて新旧を判断しても意味がない。
pub fn maybe_announce_update() {
    if !is_enabled() {
        tracing::debug!(target: "cua_driver::version_check",
                        "update check skipped (opt-out / pre-release build)");
        return;
    }

    let current = env!("CARGO_PKG_VERSION").to_owned();

    let task = move || {
        run_check_and_announce(&current, fetch_latest_version, std::io::stderr(), true);
    };

    if tokio::runtime::Handle::try_current().is_ok() {
        tokio::task::spawn_blocking(task);
    } else {
        std::thread::Builder::new()
            .name("cua-version-check".into())
            .spawn(task)
            .ok();
    }
}

/// Structured snapshot returned by [`check_update_state`] — the canonical
/// payload behind both `qwen-cua-driver check-update --json` and the
/// `check_for_update` MCP tool. Hermes branches on `update_available`.
///
/// Fields mirror the JSON schema documented in the user-facing
/// `getting-started/updating` page; field names use snake_case so a
/// serde-default JSON serialise round-trips cleanly into typed consumers
/// without a Deserialize impl on their side.
///
/// check_update_state が返す構造化されたスナップショット。
/// qwen-cua-driver check-update --json と MCP の check_for_update は
/// どちらもこの形式を使い、Hermes は update_available の値で処理を分ける。
///
/// フィールドは利用者向けの getting-started/updating に記載した JSON スキーマと対応する。
/// snake_case の名前を使うことで、serde の既定の JSON シリアライズでも、
/// 受信側に専用の Deserialize 実装を用意せず型付きデータとして受け渡せる。
#[derive(serde::Serialize, Debug, Clone)]
pub struct UpdateState {
    pub current_version: String,
    pub current_channel: Option<&'static str>,
    pub selected_channel: Option<&'static str>,
    /// `None` when the network fetch failed and no usable cache existed —
    /// the `error` field carries the human-readable reason.
    ///
    /// ネットワークで取得できず、利用できるキャッシュもなければ None。
    /// 理由は error フィールドに人が読める形で入る。
    pub latest_version: Option<String>,
    pub update_available: bool,
    /// Always `"github_releases"` today. A constant on the wire so future
    /// alternate sources (private registries, mirrors) can be slotted in
    /// without breaking existing consumers that key off this string.
    ///
    /// 現在の値は常に "github_releases"。
    /// 通信上の識別子を一定にしておくことで、この値で動作を切り替える既存の利用側を
    /// 保ったまま、将来は非公開レジストリやミラーなど別の取得元も追加できる。
    pub source: &'static str,
    /// ISO-8601 UTC timestamp of when this check ran (NOT when the cached
    /// result was originally fetched — see `cache_hit`).
    ///
    /// 今回の確認を実行した時刻を ISO 8601 の UTC で表す。
    /// キャッシュにある結果を最初に取得した時刻とは異なる（cache_hit を参照）。
    pub checked_at: String,
    /// `true` when we short-circuited via the on-disk cache (no network
    /// round-trip this invocation). `false` when we actually hit GitHub.
    ///
    /// ディスクキャッシュで確認を済ませ、この呼び出しでネットワークに接続していなければ true。
    /// GitHub に実際に問い合わせた場合は false。
    pub cache_hit: bool,
    /// Shell one-liner to apply the update. `None` when already up-to-date
    /// or the check failed.
    ///
    /// 更新を適用するシェルコマンドを 1 行で返す。
    /// すでに最新版である場合や確認に失敗した場合は None。
    pub install_command: Option<String>,
    /// URL of the release notes page on GitHub. `None` when already
    /// up-to-date or the check failed.
    ///
    /// GitHub のリリースノートの URL。
    /// すでに最新版である場合や確認に失敗した場合は None。
    pub release_notes_url: Option<String>,
    /// Human-readable error string when the network fetch failed AND no
    /// cache was available. `None` on success / cache fallback.
    ///
    /// ネットワークで取得できず、利用できるキャッシュもないときの、人が読めるエラーメッセージ。
    /// 成功時やキャッシュで結果を補えた場合は None。
    pub error: Option<String>,
}

/// Emit the bounded result of an explicit update check. The structured state
/// remains the source of truth for CLI/MCP output; telemetry receives only a
/// closed outcome, a strict public release version, and the cache flag.
///
/// 明示的な更新確認の結果から、範囲を限定した情報を記録する。
/// CLI と MCP の出力には構造化された状態を使い、テレメトリーには定義済みの結果区分、
/// 形式を検証した公開リリースのバージョン、キャッシュ利用の有無だけを送る。
pub(crate) fn capture_update_state(
    state: &UpdateState,
    source: crate::telemetry::UpdateCheckSource,
) {
    let outcome = if state.update_available {
        crate::telemetry::UpdateCheckOutcome::Available
    } else if state.latest_version.is_some() {
        crate::telemetry::UpdateCheckOutcome::UpToDate
    } else {
        crate::telemetry::UpdateCheckOutcome::Unavailable
    };
    crate::telemetry::capture_update_checked(
        source,
        outcome,
        state.latest_version.as_deref(),
        state.cache_hit,
    );
}

/// Build the canonical install one-liner for the current target.
///
/// Lives here (rather than in the `cua-driver` crate's `updater.rs`) so the
/// MCP tool in this crate doesn't pull a circular dep. Both call sites
/// emit the same string as the docs' canonical install URL.
///
/// 現在のターゲット用の標準インストールコマンドを 1 行で組み立てる。
///
/// このクレートの MCP ツールに循環依存を持ち込まないよう、updater.rs から分離してここに置く。
/// どちらの呼び出し元でもドキュメントの標準インストール URL と同じ文字列を出力する。
fn install_one_liner() -> String {
    #[cfg(windows)]
    {
        "irm https://raw.githubusercontent.com/QwenLM/qwen-code/main/packages/cua-driver/scripts/install.ps1 | iex".to_owned()
    }
    #[cfg(not(windows))]
    {
        "curl -fsSL https://raw.githubusercontent.com/QwenLM/qwen-code/main/packages/cua-driver/scripts/install.sh | bash".to_owned()
    }
}

/// Run a check and return a structured result.
///
/// Drives the same fetch + cache primitives the launch-time banner uses,
/// so the two paths never disagree on which tag is "latest". Respects the
/// 20-hour `CACHE_REFRESH_SECONDS` unless `no_cache=true`, which forces a
/// fresh GitHub round-trip (and rewrites the cache on success).
///
/// Never panics, never returns an error type — fetch failures land in
/// `UpdateState.error` with a non-empty `current_version` so consumers
/// always get a well-formed payload they can branch on.
///
/// 更新の有無を確認し、構造化された結果を返す。
///
/// 起動時のバナーと同じ取得・キャッシュ処理を使い、どちらでも同じタグが最新版になるようにする。
/// 通常は CACHE_REFRESH_SECONDS の 20 時間を有効期限とし、no_cache=true なら
/// 改めて GitHub に問い合わせ、成功時にキャッシュを書き直す。
///
/// パニックやエラー型の返却で利用側を分岐させない。
/// 取得に失敗したときは UpdateState.error に理由を入れ、current_version には必ず値を設定する。
/// 利用側は常に所定の形式で受け取った結果に基づいて処理できる。
pub fn check_update_state(no_cache: bool) -> UpdateState {
    let current = env!("CARGO_PKG_VERSION").to_owned();
    let now = unix_now();
    let checked_at = iso8601(now);

    let current_channel = crate::release_channel::ReleaseChannel::from_version(&current);
    let selected_channel = match crate::release_channel::selected() {
        Ok(channel) => channel,
        Err(error) => {
            return UpdateState {
                current_version: current,
                current_channel: current_channel.map(|channel| channel.as_str()),
                selected_channel: None,
                latest_version: None,
                update_available: false,
                source: "github_releases",
                checked_at,
                cache_hit: false,
                install_command: None,
                release_notes_url: None,
                error: Some(format!(
                    "{error}; run `qwen-cua-driver channel set stable` or `qwen-cua-driver channel set nightly` to repair it"
                )),
            };
        }
    };

    let cached = read_cache().unwrap_or_default();
    let cache_fresh = cached
        .last_checked_unix
        .map(|t| now.saturating_sub(t) < CACHE_REFRESH_SECONDS)
        .unwrap_or(false);

    // Honour the cache unless caller explicitly asked us to bypass it.
    // Mirrors `npm outdated --no-cache` / `brew update --force` semantics.
    // 呼び出し元が明示的にキャッシュの回避を指定した場合にだけ、キャッシュの利用を省く。
    // npm outdated --no-cache や brew update --force と同様の指定。
    let cache_channel_matches =
        cached.channel.as_deref().unwrap_or("stable") == selected_channel.as_str();
    let use_cache =
        !no_cache && cache_fresh && cache_channel_matches && cached.latest_version.is_some();

    let (latest, cache_hit, fetch_error) = if use_cache {
        (cached.latest_version.clone(), true, None)
    } else {
        match fetch_latest_version_for(selected_channel) {
            Ok(v) => {
                // Persist on success so the next launch can reuse the answer.
                // 取得に成功したら保存して、次回起動時に結果を再利用できるようにする。
                let new_cache = VersionCache {
                    last_checked_unix: Some(now),
                    last_checked_at: Some(checked_at.clone()),
                    latest_version: Some(v.clone()),
                    channel: Some(selected_channel.as_str().to_owned()),
                    dismissed_versions: cached.dismissed_versions.clone(),
                };
                if let Err(e) = write_cache(&new_cache) {
                    tracing::debug!(target: "cua_driver::version_check",
                                    "failed to write cache: {e}");
                }
                (Some(v), false, None)
            }
            Err(e) => {
                // Network failure — fall back to whatever the cache holds
                // (better a slightly-stale answer than nothing). The error
                // surfaces only when no cache is available.
                // 通信に失敗したら、少し古くても利用できるキャッシュがあればその値を返す。
                // 利用できるキャッシュがない場合だけエラーを表に出す。
                tracing::debug!(target: "cua_driver::version_check",
                                "fetch failed: {e}");
                match cached
                    .latest_version
                    .clone()
                    .filter(|_| cache_channel_matches)
                {
                    Some(v) => (Some(v), true, None),
                    None => (None, false, Some(e)),
                }
            }
        }
    };

    let update_available = latest
        .as_deref()
        .map(|latest| update_is_available(latest, &current, current_channel, selected_channel))
        .unwrap_or(false);

    let (install_command, release_notes_url) = if update_available {
        let l = latest.as_deref().unwrap_or("");
        (
            Some(install_one_liner()),
            Some(format!(
                "https://github.com/QwenLM/qwen-code/releases/tag/{}{l}",
                tag_prefix(selected_channel)
            )),
        )
    } else {
        (None, None)
    };

    UpdateState {
        current_version: current,
        current_channel: current_channel.map(|channel| channel.as_str()),
        selected_channel: Some(selected_channel.as_str()),
        latest_version: latest,
        update_available,
        source: "github_releases",
        checked_at,
        cache_hit,
        install_command,
        release_notes_url,
        error: fetch_error,
    }
}

/// Mark `version` as dismissed so the banner stops nagging the user about
/// this specific release. They will see the next banner the moment a
/// strictly-newer tag ships.
///
/// Idempotent. Failures (no HOME, IO error) are logged via
/// `tracing::debug!` and silently dropped — dismissal is a UX nicety, not
/// a correctness boundary.
///
/// Exposed publicly so a future interactive prompt (TUI, GUI helper) can
/// wire it in without re-implementing the persistence layer. No call site
/// in the current binary — the banner today is informational only.
///
/// 指定した version の通知を非表示として記録し、そのリリースのバナーを繰り返さない。
/// さらに新しいタグが公開されたときは、新しい版として案内する。
///
/// 何度呼んでも結果は同じ。
/// ホームがない場合や入出力エラーなどは tracing::debug! に記録するだけ。
/// 通知の非表示は利便性のための機能であり、記録の失敗で処理を止めない。
///
/// 将来の対話プロンプトや TUI、GUI の補助ツールが保存処理を書き直さずに使えるよう公開している。
/// 現在のバイナリに呼び出し箇所はなく、バナーは情報の表示だけを行う。
#[allow(dead_code)]
pub fn dismiss_version(version: &str) {
    let mut cache = read_cache().unwrap_or_default();
    if !cache.dismissed_versions.iter().any(|v| v == version) {
        cache.dismissed_versions.push(version.to_owned());
    }
    if let Err(e) = write_cache(&cache) {
        tracing::debug!(target: "cua_driver::version_check",
                        "failed to persist dismissal: {e}");
    }
}

// ── Core logic (testable seam) ───────────────────────────────────────────
// テストで個別に実行できる更新確認の主要処理

/// Inner routine wired up by [`maybe_announce_update`].
///
/// Split out from the public entry point so tests can drive the check
/// against a stubbed fetcher and capture the banner into an in-memory
/// buffer. Errors here never propagate — the function consumes them
/// and converts to `tracing::debug!` lines.
///
/// maybe_announce_update が呼び出す内部処理。
///
/// テストで取得処理をスタブに置き換え、バナーをメモリ内の
/// バッファーに書き出せるよう、公開関数から切り出した。
/// ここでのエラーは呼び出し元に伝播させず、tracing::debug! に記録する。
fn run_check_and_announce<F, W>(current: &str, fetch: F, mut writer: W, capture_telemetry: bool)
where
    F: FnOnce() -> Result<String, String>,
    W: std::io::Write,
{
    let now = unix_now();
    let Ok(selected_channel) = crate::release_channel::selected() else {
        return;
    };

    // Decide whether the cache is still fresh enough to skip the network.
    // キャッシュがまだ新しく、通信を省略できるかを判定する。
    let cached = read_cache().unwrap_or_default();
    let cache_channel_matches =
        cached.channel.as_deref().unwrap_or("stable") == selected_channel.as_str();
    let needs_refresh = cached
        .last_checked_unix
        .map(|t| now.saturating_sub(t) >= CACHE_REFRESH_SECONDS)
        .unwrap_or(true)
        || !cache_channel_matches;

    let (latest, cache_hit) = if needs_refresh {
        match fetch() {
            Ok(v) => {
                // Persist on success so the next launch re-uses the answer.
                // 成功時の値を保存し、次回の起動でも使えるようにする。
                let new_cache = VersionCache {
                    last_checked_unix: Some(now),
                    last_checked_at: Some(iso8601(now)),
                    latest_version: Some(v.clone()),
                    channel: Some(selected_channel.as_str().to_owned()),
                    dismissed_versions: cached.dismissed_versions.clone(),
                };
                if let Err(e) = write_cache(&new_cache) {
                    tracing::debug!(target: "cua_driver::version_check",
                                    "failed to write cache: {e}");
                }
                (v, false)
            }
            Err(e) => {
                tracing::debug!(target: "cua_driver::version_check",
                                "fetch failed: {e}");
                // Fall back to the cached value if any — better an old
                // banner than none on a brief network blip.
                // 通信が一時的に不調でも、キャッシュに値があれば古い結果でバナーを表示できる。
                match cached
                    .latest_version
                    .clone()
                    .filter(|_| cache_channel_matches)
                {
                    Some(v) => (v, true),
                    None => return,
                }
            }
        }
    } else {
        match cached
            .latest_version
            .clone()
            .filter(|_| cache_channel_matches)
        {
            Some(v) => (v, true),
            None => return,
        }
    };

    // Re-read dismissals: dismiss_version may have run between our cache
    // load and now (e.g. on a separately-spawned task in the same process).
    // キャッシュを読み込んだ後に、同一プロセスの別タスクなどで
    // dismiss_version が実行された可能性があるため、非表示の一覧を読み直す。
    let dismissed = read_cache()
        .map(|c| c.dismissed_versions)
        .unwrap_or(cached.dismissed_versions);

    let current_channel = crate::release_channel::ReleaseChannel::from_version(current);
    if !update_is_available(&latest, current, current_channel, selected_channel) {
        return;
    }
    if dismissed.iter().any(|v| v == &latest) {
        tracing::debug!(target: "cua_driver::version_check",
                        "newer version {latest} dismissed; skipping banner");
        return;
    }

    // Background entry points can be hot-restarted. Record availability only
    // on the freshness-bounded network check, not on every cached banner.
    // バックグラウンド動作の入口は続けて再起動されることがある。
    // 更新があることを記録するのは、キャッシュの期限に従って実際に通信したときだけ。
    // キャッシュから同じバナーを表示するたびには記録しない。
    if capture_telemetry && !cache_hit {
        crate::telemetry::capture_update_checked(
            crate::telemetry::UpdateCheckSource::Background,
            crate::telemetry::UpdateCheckOutcome::Available,
            Some(&latest),
            false,
        );
    }

    let banner = format_banner(&latest, current, selected_channel);
    if let Err(e) = writer.write_all(banner.as_bytes()) {
        tracing::debug!(target: "cua_driver::version_check",
                        "failed to print banner: {e}");
    }
}

/// Format the two-line banner. Plain text, no ANSI colours — terminals
/// without UTF-8 still see the `✨` byte sequence but the text is
/// readable either way.
///
/// 起動時の短い 2 行のバナーをプレーンテキストで整形する。
/// ANSI の色指定は使わない。
/// UTF-8 に対応しない端末では「✨」のバイト列が正しく表示されないことがあっても、案内の文章は読める。
fn format_banner(
    latest: &str,
    current: &str,
    channel: crate::release_channel::ReleaseChannel,
) -> String {
    format!(
        "\n\u{2728} Qwen Cua Driver v{latest} is available (you have v{current}).\n   \
         Update with: {cli} update\n   \
         Release notes: https://github.com/QwenLM/qwen-code/releases/tag/{prefix}{latest}\n\n",
        cli = crate::bundle::cli_name(),
        prefix = tag_prefix(channel),
    )
}

// ── Enable / disable logic ───────────────────────────────────────────────
// 更新確認の有効・無効の判定

/// True when the update check should run on this invocation.
///
/// Order of precedence (any one being "off" wins):
/// 1. Env var `CUA_DRIVER_RS_UPDATE_CHECK` (falsy → off)
/// 2. Persisted config `update_check_enabled` (false → off)
/// 3. Built `CARGO_PKG_VERSION` is a pre-release (`-dev`, `-rc.1`, …) → off
///
/// 今回の起動で更新確認を実行すべきなら真。
///
/// 次の順に確認し、いずれかで無効と判定した時点で更新確認を省く。
///
/// 1. 環境変数 CUA_DRIVER_RS_UPDATE_CHECK に無効を示す値がある。
/// 2. 保存済みの設定 update_check_enabled が false である。
/// 3. ビルド時の CARGO_PKG_VERSION が -dev や -rc.1 などのプレリリースである。
fn is_enabled() -> bool {
    if let Some(false) = parse_env_bool(ENV_UPDATE_CHECK) {
        return false;
    }
    if let Some(false) = read_config_flag() {
        return false;
    }
    if is_prerelease(env!("CARGO_PKG_VERSION"))
        && crate::release_channel::ReleaseChannel::from_version(env!("CARGO_PKG_VERSION"))
            != Some(crate::release_channel::ReleaseChannel::Nightly)
    {
        return false;
    }
    true
}

/// Read the `update_check_enabled` flag out of the same JSON config file
/// the `qwen-cua-driver config set` subcommand writes to. Returns `None` when
/// the file is missing, unreadable, or doesn't have the key.
///
/// qwen-cua-driver config set が書き込む JSON 設定から update_check_enabled を読む。
/// ファイルがない、読み取れない、またはキーがない場合は None。
fn read_config_flag() -> Option<bool> {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    let path = PathBuf::from(home)
        .join(crate::bundle::user_home_subdirectory())
        .join("config.json");
    let raw = std::fs::read_to_string(&path).ok()?;
    let json: serde_json::Value = serde_json::from_str(&raw).ok()?;
    json.get("update_check_enabled").and_then(|v| v.as_bool())
}

fn parse_env_bool(var: &str) -> Option<bool> {
    let raw = std::env::var(var).ok()?;
    match raw.trim().to_ascii_lowercase().as_str() {
        "0" | "false" | "no" | "off" => Some(false),
        "1" | "true" | "yes" | "on" => Some(true),
        _ => None,
    }
}

/// True when `version` carries any semver pre-release suffix.
///
/// Returns `true` (skip the check) for unparseable strings too — better
/// to silently skip than to print a banner against a malformed version.
///
/// version に SemVer のプレリリース接尾辞があれば真。
///
/// 解釈できない文字列も true として確認を省く。
/// 不正なバージョンと比較した通知を出さないため。
pub(crate) fn is_prerelease(version: &str) -> bool {
    match semver::Version::parse(version) {
        Ok(v) => !v.pre.is_empty(),
        Err(_) => true,
    }
}

// ── Semver comparison ────────────────────────────────────────────────────
// SemVer によるバージョン比較

/// True when `latest` is strictly newer than `current` under semver.
///
/// Unparseable inputs return `false` so a broken release tag or
/// `CARGO_PKG_VERSION` quirk can never produce a spurious "update
/// available" banner. We'd rather miss a real update than nag the user
/// about a phantom one.
///
/// SemVer の順序で latest が current より厳密に新しければ真。
///
/// 入力を解釈できなければ false。
/// 不正なリリースタグや想定外の CARGO_PKG_VERSION から、実際には存在しない更新を通知しないようにする。
pub fn is_newer(latest: &str, current: &str) -> bool {
    let Ok(l) = semver::Version::parse(latest) else {
        return false;
    };
    let Ok(c) = semver::Version::parse(current) else {
        return false;
    };
    l > c
}

pub fn update_is_available(
    latest: &str,
    current: &str,
    current_channel: Option<crate::release_channel::ReleaseChannel>,
    selected_channel: crate::release_channel::ReleaseChannel,
) -> bool {
    current_channel
        .map(|channel| channel != selected_channel)
        .unwrap_or(false)
        || is_newer(latest, current)
}

// ── On-disk cache ────────────────────────────────────────────────────────
// ディスクに保存するキャッシュ

/// Serialised shape of `~/.cua-driver/version_check.json`.
///
/// `last_checked_unix` is the source of truth for cache-age decisions;
/// `last_checked_at` is the same instant rendered as ISO-8601 for human
/// inspection of the file. Both fields are optional so we can write
/// partial state (e.g. only a dismissed list) without forcing a sentinel.
///
/// ~/.cua-driver/version_check.json にシリアライズするデータの構造。
///
/// キャッシュの経過時間は last_checked_unix で判定する。
/// last_checked_at は同じ時刻を ISO 8601 で表し、人がファイルを確認しやすくする。
/// どちらも省略可能で、通知を非表示にした一覧だけを
/// 保存する場合などに、特別な時刻を仮に入れる必要がない。
#[derive(Debug, Default, Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct VersionCache {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked_unix: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    #[serde(default)]
    pub dismissed_versions: Vec<String>,
}

/// Read the cache file. Returns `None` when missing / unreadable / not
/// valid JSON — callers fall back to the default (empty) shape.
///
/// キャッシュファイルを読む。
/// 不在、読み取り不能、無効な JSON のいずれも None を返す。
/// 呼び出し元は既定の空のキャッシュを使う。
fn read_cache() -> Option<VersionCache> {
    migrate_legacy_cache();
    let path = cache_path()?;
    let raw = std::fs::read_to_string(&path).ok()?;
    serde_json::from_str(&raw).ok()
}

/// Write the cache file. Creates the parent directory if missing.
/// IO errors propagate so the caller can decide whether to log; the
/// fire-and-forget callers in this module always swallow them.
///
/// キャッシュファイルを書き出し、必要なら親ディレクトリを作る。
/// 入出力エラーは呼び出し元に返して、ログに残すかを選べるようにする。
/// このモジュールで完了を待たずに呼ぶ箇所ではエラーを無視する。
fn write_cache(cache: &VersionCache) -> std::io::Result<()> {
    let path = cache_path().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "no HOME / USERPROFILE — cannot resolve version_check cache path",
        )
    })?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(cache)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    std::fs::write(&path, json)
}

fn home_root() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    Some(PathBuf::from(home))
}

fn cache_path() -> Option<PathBuf> {
    Some(
        home_root()?
            .join(crate::bundle::user_home_subdirectory())
            .join(CACHE_FILE_NAME),
    )
}

/// Pre-rename cache location. `None` for the source-build product, which
/// has always used its own `~/.cua-driver-local/` home and never wrote here.
///
/// 名前変更前のキャッシュ保存先。
/// ソースビルド版は当初から専用の ~/.cua-driver-local/ を使い、旧保存先に書いたことがないため None。
fn legacy_cache_path() -> Option<PathBuf> {
    if crate::bundle::is_local_installation() {
        return None;
    }
    Some(
        home_root()?
            .join(LEGACY_HOME_SUBDIRECTORY)
            .join(CACHE_FILE_NAME),
    )
}

/// Move a pre-rename cache into the canonical home, then remove the legacy
/// directory if nothing else is left in it.
///
/// Best-effort and idempotent: every step is allowed to fail silently, and
/// the caller falls back to an empty cache exactly as it would for a missing
/// file. Keeping the dismissed-version list is the only reason to bother —
/// losing it would re-nag the user about a release they already dismissed.
///
/// 名前変更前のキャッシュを現在のホームに移し、旧ディレクトリに何も残っていなければ取り除く。
///
/// 移行は繰り返し実行でき、各段階で失敗してもエラーを表に出さない。
/// 呼び出し元はファイルがない場合と同じく空のキャッシュで続行する。
/// 移行で守りたいのは非表示のバージョン一覧で、これが
/// 失われるとユーザーが閉じたリリースの通知が再び現れる。
fn migrate_legacy_cache() {
    let (Some(legacy), Some(current)) = (legacy_cache_path(), cache_path()) else {
        return;
    };
    if !legacy.is_file() {
        return;
    }
    if !current.is_file() {
        if let Some(parent) = current.parent() {
            if std::fs::create_dir_all(parent).is_err() {
                return;
            }
        }
        if std::fs::rename(&legacy, &current).is_err() {
            return;
        }
    }
    // The rename already took the source, or a canonical cache was already
    // present and wins. Only the latter path still has a stale copy to remove.
    // リネームで移行元がすでに消えたか、現在の保存先にキャッシュがあったのでそちらを優先したかのいずれか。
    // 旧ファイルの削除が必要なのは後者だけ。
    let _ = std::fs::remove_file(&legacy);
    if let Some(parent) = legacy.parent() {
        let _ = std::fs::remove_dir(parent);
    }
}

// ── HTTP fetch (shared with the `update` subcommand) ─────────────────────
// HTTP による取得。
// update サブコマンドと共有する。

/// Fetch the highest `cua-driver-rs-v*` release tag from GitHub.
///
/// Uses `ureq` (already a dep via telemetry) so we don't shell out to
/// `curl` from a background task and stay cross-platform. Filters out:
///
/// - tags that don't start with `cua-driver-rs-v` (Swift port releases)
/// - draft releases (`"draft": true`)
///
/// Pre-releases (`"prerelease": true`) are NOT filtered — cua-driver-rs
/// is pre-1.0 and the CD pipeline marks every release `prerelease=true`
/// by convention. Stripping them out left the check finding zero
/// candidates.
///
/// Returns the bare version string (e.g. `"0.1.4"`) on success, or a
/// human-readable error string on failure. The caller is expected to
/// downgrade errors to `tracing::debug!`.
///
/// GitHub から、cua-driver-rs-v* のリリースタグのうちバージョンが最も新しいものを取得する。
///
/// テレメトリーがすでに使う ureq を利用し、バックグラウンドタスク
/// から curl を起動せずに各プラットフォームで取得できるようにする。
/// 次は候補から除く。
///
/// - Swift 版など cua-driver-rs-v で始まらないタグ。
/// - draft が true の下書きリリース。
///
/// GitHub の prerelease フラグが true という理由だけでは除外しない。
/// cua-driver-rs はまだ 1.0 未満で、配布パイプラインは慣例ですべての
/// リリースにこのフラグを付けるため、除外すると候補が一件も残らなかった。
///
/// 成功なら 0.1.4 のように接頭辞のないバージョン文字列、失敗なら人が読める理由を返す。
/// 呼び出し元ではエラーを tracing::debug! に記録する想定。
pub fn fetch_latest_version() -> Result<String, String> {
    let channel = crate::release_channel::selected()?;
    fetch_latest_version_for(channel)
}

pub fn fetch_latest_version_for(
    channel: crate::release_channel::ReleaseChannel,
) -> Result<String, String> {
    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(std::time::Duration::from_secs(HTTP_TIMEOUT_SECONDS)))
        .build()
        .new_agent();

    let response = agent
        .get(RELEASES_URL)
        .header("Accept", "application/vnd.github+json")
        .header(
            "User-Agent",
            concat!("cua-driver-rs/", env!("CARGO_PKG_VERSION")),
        )
        .call()
        .map_err(|e| format!("HTTP error: {e}"))?;

    let body: serde_json::Value = response
        .into_body()
        .read_json()
        .map_err(|e| format!("JSON parse error: {e}"))?;

    pick_latest_release(&body, channel)
        .ok_or_else(|| format!("no matching {}* release in response", tag_prefix(channel)))
}

/// Pull the highest non-draft `cua-driver-rs-v*` tag out of the parsed
/// releases response. Split out so unit tests can feed in canned JSON
/// without hitting the network. Pre-release flag is intentionally
/// ignored — see `fetch_latest_version` doc-comment.
///
/// 解析済みのリリース一覧から、下書きではない cua-driver-rs-v
/// * タグのうちバージョンが最も新しいものを取り出す。
/// 通信を行わずテスト用 JSON を与えて検証できるように切り出した。
/// GitHub の prerelease フラグは意図的に選別に使わない。
/// fetch_latest_version の説明を参照。
pub(crate) fn pick_latest_release(
    body: &serde_json::Value,
    channel: crate::release_channel::ReleaseChannel,
) -> Option<String> {
    let releases = body.as_array()?;
    let mut versions: Vec<semver::Version> = releases
        .iter()
        .filter_map(|r| {
            let tag = r.get("tag_name")?.as_str()?;
            let bare = tag.strip_prefix(tag_prefix(channel))?;
            if r.get("draft").and_then(|d| d.as_bool()).unwrap_or(false) {
                return None;
            }
            let version = semver::Version::parse(bare).ok()?;
            match channel {
                crate::release_channel::ReleaseChannel::Stable
                    if !version.pre.is_empty() || !version.build.is_empty() =>
                {
                    return None
                }
                crate::release_channel::ReleaseChannel::Nightly
                    if !is_canonical_nightly(&version) =>
                {
                    return None
                }
                _ => {}
            }
            Some(version)
        })
        .collect();
    versions.sort();
    versions.last().map(|v| v.to_string())
}

fn tag_prefix(channel: crate::release_channel::ReleaseChannel) -> &'static str {
    match channel {
        crate::release_channel::ReleaseChannel::Stable => RELEASE_TAG_PREFIX,
        crate::release_channel::ReleaseChannel::Nightly => NIGHTLY_RELEASE_TAG_PREFIX,
    }
}

fn is_canonical_nightly(version: &semver::Version) -> bool {
    let parts: Vec<&str> = version.pre.as_str().split('.').collect();
    parts.len() == 3
        && parts[0] == "nightly"
        && parts[1].len() == 8
        && parts[1].bytes().all(|byte| byte.is_ascii_digit())
        && parts[2].parse::<u64>().map(|run| run > 0).unwrap_or(false)
        && version.build.is_empty()
}

// ── Time helpers ─────────────────────────────────────────────────────────
// 時刻を扱う補助関数

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Render a unix timestamp as `YYYY-MM-DDTHH:MM:SSZ`. Mirrors the
/// telemetry module's formatter so the on-disk cache file stays
/// human-readable without dragging in `chrono`.
///
/// UNIX タイムスタンプを YYYY-MM-DDTHH:MM:SSZ の形式にする。
/// テレメトリーと同じ書式を使うので、chrono を依存関係に
/// 追加せずに、キャッシュの時刻を人が読める形で保存できる。
fn iso8601(unix_secs: u64) -> String {
    let (year, month, day, hour, minute, second) = civil_from_unix(unix_secs);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn civil_from_unix(unix_secs: u64) -> (i32, u32, u32, u32, u32, u32) {
    let days = (unix_secs / 86_400) as i64;
    let secs_of_day = (unix_secs % 86_400) as u32;
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil_from_days, shifted to 0000-03-01 era epoch.
    // Howard Hinnant の civil_from_days の計算式。
    // 基準日を 0000-03-01 にずらしている。
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u32;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = (y + if m <= 2 { 1 } else { 0 }) as i32;
    (year, m, d, hour, minute, second)
}

// ── Tests ────────────────────────────────────────────────────────────────
// テスト

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// All env-mutating tests serialise on this lock — `std::env::set_var`
    /// is process-global, parallel tests would race.
    ///
    /// 環境変数を書き換えるテストは、すべてこのロックを取得して順番に実行する。
    /// std::env::set_var はプロセス全体に作用するため、並列実行すると競合する。
    static ENV_LOCK: Mutex<()> = Mutex::new(());

    /// Redirect `HOME` / `USERPROFILE` to a fresh temp dir for the body
    /// of `f`, then restore. Ensures the cache file lives in an isolated
    /// directory and never touches the developer's real
    /// `~/.cua-driver/version_check.json`.
    ///
    /// f の実行中だけ HOME と USERPROFILE が新規の一時ディレクトリを指すようにして、終了時に元へ戻す。
    /// キャッシュは隔離された場所に置かれ、開発者が実際に
    /// 使う ~/.cua-driver/version_check.json には触れない。
    fn with_isolated_home<R>(f: impl FnOnce(&std::path::Path) -> R) -> R {
        let tmp = tempfile::tempdir().expect("tempdir");
        let saved_home = std::env::var_os("HOME");
        let saved_userprofile = std::env::var_os("USERPROFILE");
        unsafe {
            std::env::set_var("HOME", tmp.path());
        }
        unsafe {
            std::env::set_var("USERPROFILE", tmp.path());
        }

        let result = f(tmp.path());

        match saved_home {
            Some(s) => unsafe {
                std::env::set_var("HOME", s);
            },
            None => unsafe {
                std::env::remove_var("HOME");
            },
        }
        match saved_userprofile {
            Some(s) => unsafe {
                std::env::set_var("USERPROFILE", s);
            },
            None => unsafe {
                std::env::remove_var("USERPROFILE");
            },
        }
        result
    }

    // ── is_newer ────────────────────────────────────────────────────────
    // is_newer による新旧判定

    #[test]
    fn is_newer_recognises_strict_patch_bump() {
        assert!(is_newer("0.1.4", "0.1.3"));
    }

    #[test]
    fn is_newer_recognises_minor_bump_past_double_digit() {
        // 0.2.0 > 0.1.99 — naive lexicographic compare would fail here.
        // 0.2.0 は 0.1.99 より新しい。
        // 単純な文字列順ではバージョン番号を正しく比較できない。
        assert!(is_newer("0.2.0", "0.1.99"));
    }

    #[test]
    fn is_newer_treats_pre_release_as_lower_than_release() {
        // 0.1.3 > 0.1.3-dev — semver rule: release > pre-release of same triple.
        // 0.1.3 は 0.1.3-dev より新しい。
        // SemVer では、メジャー・マイナー・パッチがすべて等しいなら正式版をプレリリースより上に置く。
        assert!(is_newer("0.1.3", "0.1.3-dev"));
    }

    #[test]
    fn channel_mismatch_is_available_even_when_target_version_is_lower() {
        use crate::release_channel::ReleaseChannel::{Nightly, Stable};
        assert!(update_is_available(
            "0.19.3",
            "0.19.4-nightly.20260812.42",
            Some(Nightly),
            Stable,
        ));
        assert!(!update_is_available(
            "0.19.3",
            "0.19.4",
            Some(Stable),
            Stable,
        ));
    }

    #[test]
    fn is_newer_returns_false_for_equal_versions() {
        assert!(!is_newer("0.1.3", "0.1.3"));
    }

    #[test]
    fn is_newer_returns_false_for_older_candidate() {
        assert!(!is_newer("0.1.2", "0.1.3"));
        assert!(!is_newer("0.0.99", "0.1.0"));
    }

    #[test]
    fn is_newer_returns_false_for_unparseable_input() {
        // Garbage in → false out. Better to miss a real update than nag
        // about a phantom one.
        // 不正な入力なら false。
        // 存在しない更新を通知しないようにする。
        assert!(!is_newer("not-a-version", "0.1.3"));
        assert!(!is_newer("0.1.4", "broken"));
    }

    // ── Pre-release detection ───────────────────────────────────────────
    // プレリリースの判定

    #[test]
    fn is_prerelease_flags_dev_and_rc_suffixes() {
        assert!(is_prerelease("0.1.4-dev"));
        assert!(is_prerelease("0.1.4-rc.1"));
        assert!(is_prerelease("0.1.4-beta"));
    }

    #[test]
    fn is_prerelease_passes_plain_release() {
        assert!(!is_prerelease("0.1.4"));
        assert!(!is_prerelease("1.0.0"));
    }

    #[test]
    fn is_prerelease_returns_true_for_garbage() {
        // Unparseable strings count as "pre-release" so the update check
        // skips them rather than blowing up.
        // 解釈できない文字列もプレリリース扱いにし、エラーで処理を止めずに更新確認を省く。
        assert!(is_prerelease("not-a-version"));
        assert!(is_prerelease(""));
    }

    // ── Cache round-trip ────────────────────────────────────────────────
    // キャッシュの保存と読み戻し

    #[test]
    fn cache_round_trips_through_tempdir() {
        let _g = ENV_LOCK.lock().unwrap();
        with_isolated_home(|_| {
            let original = VersionCache {
                last_checked_unix: Some(1_700_000_000),
                last_checked_at: Some("2023-11-14T22:13:20Z".into()),
                latest_version: Some("0.1.4".into()),
                channel: Some("stable".into()),
                dismissed_versions: vec!["0.1.3".into()],
            };
            write_cache(&original).expect("write_cache");
            let read_back = read_cache().expect("read_cache");
            assert_eq!(read_back.last_checked_unix, Some(1_700_000_000));
            assert_eq!(read_back.latest_version.as_deref(), Some("0.1.4"));
            assert_eq!(read_back.dismissed_versions, vec!["0.1.3".to_owned()]);
        });
    }

    #[test]
    fn cache_lands_in_the_canonical_home() {
        let _g = ENV_LOCK.lock().unwrap();
        with_isolated_home(|home| {
            write_cache(&VersionCache::default()).expect("write_cache");
            assert!(home
                .join(crate::bundle::user_home_subdirectory())
                .join(CACHE_FILE_NAME)
                .is_file());
            // The pre-rename home must not be re-created behind the
            // installer's back — sweeping it is what the installer does.
            // 名前変更前のホームを、インストーラーとは別の経路から作り直してはならない。
            // そこを整理するのはインストーラーの役割。
            assert!(!home.join(LEGACY_HOME_SUBDIRECTORY).exists());
        });
    }

    #[test]
    fn legacy_cache_is_migrated_and_its_home_removed() {
        let _g = ENV_LOCK.lock().unwrap();
        with_isolated_home(|home| {
            let legacy_home = home.join(LEGACY_HOME_SUBDIRECTORY);
            std::fs::create_dir_all(&legacy_home).unwrap();
            std::fs::write(
                legacy_home.join(CACHE_FILE_NAME),
                r#"{"latest_version":"0.1.4","dismissed_versions":["0.1.4"]}"#,
            )
            .unwrap();

            let migrated = read_cache().expect("read_cache");
            assert_eq!(migrated.latest_version.as_deref(), Some("0.1.4"));
            assert_eq!(migrated.dismissed_versions, vec!["0.1.4".to_owned()]);
            assert!(home
                .join(crate::bundle::user_home_subdirectory())
                .join(CACHE_FILE_NAME)
                .is_file());
            assert!(!legacy_home.exists());
        });
    }

    #[test]
    fn migration_leaves_a_legacy_home_that_still_holds_other_files() {
        let _g = ENV_LOCK.lock().unwrap();
        with_isolated_home(|home| {
            let legacy_home = home.join(LEGACY_HOME_SUBDIRECTORY);
            std::fs::create_dir_all(&legacy_home).unwrap();
            std::fs::write(legacy_home.join(CACHE_FILE_NAME), "{}").unwrap();
            std::fs::write(legacy_home.join(".telemetry_id"), "not-ours").unwrap();

            let _ = read_cache();

            // Our file is gone, somebody else's is untouched: the empty-dir
            // removal must never turn into a recursive delete.
            // 移行したキャッシュだけが消え、ほかのファイルは残る。
            // 空ディレクトリの削除から再帰的な削除に変わらないことを確認する。
            assert!(!legacy_home.join(CACHE_FILE_NAME).exists());
            assert!(legacy_home.join(".telemetry_id").is_file());
        });
    }

    #[test]
    fn failed_migration_preserves_the_legacy_cache() {
        let _g = ENV_LOCK.lock().unwrap();
        with_isolated_home(|home| {
            let legacy_home = home.join(LEGACY_HOME_SUBDIRECTORY);
            let legacy_cache = legacy_home.join(CACHE_FILE_NAME);
            let legacy_json = r#"{"latest_version":"0.1.4","dismissed_versions":["0.1.4"]}"#;
            std::fs::create_dir_all(&legacy_home).unwrap();
            std::fs::write(&legacy_cache, legacy_json).unwrap();

            // A regular file at the canonical home prevents parent-directory
            // creation, making migration fail deterministically on every platform.
            // 現在のホームとなるはずのパスに通常ファイルを置いて親ディレクトリを
            // 作れなくし、どのプラットフォームでも確実に移行を失敗させる。
            std::fs::write(
                home.join(crate::bundle::user_home_subdirectory()),
                "not a directory",
            )
            .unwrap();

            assert!(read_cache().is_none());
            assert!(legacy_cache.is_file());
            let preserved = std::fs::read_to_string(legacy_cache).unwrap();
            assert_eq!(preserved, legacy_json);
        });
    }

    #[test]
    fn dismissed_versions_persist_across_writes() {
        let _g = ENV_LOCK.lock().unwrap();
        with_isolated_home(|_| {
            // First dismissal.
            // 最初のバージョンの通知を非表示にする。
            dismiss_version("0.1.4");
            let after_first = read_cache().expect("cache after first");
            assert_eq!(after_first.dismissed_versions, vec!["0.1.4".to_owned()]);

            // Second dismissal of a different version appends, doesn't replace.
            // 二つ目の異なるバージョンを非表示にすると、一覧には上書きでなく追記される。
            dismiss_version("0.1.5");
            let after_second = read_cache().expect("cache after second");
            assert_eq!(
                after_second.dismissed_versions,
                vec!["0.1.4".to_owned(), "0.1.5".to_owned()],
            );

            // Re-dismissing an already-dismissed version is idempotent.
            // すでに非表示にしたバージョンをもう一度指定しても一覧は変わらない。
            dismiss_version("0.1.4");
            let after_dup = read_cache().expect("cache after dup");
            assert_eq!(
                after_dup.dismissed_versions,
                vec!["0.1.4".to_owned(), "0.1.5".to_owned()],
            );
        });
    }

    // ── 20h refresh threshold ───────────────────────────────────────────
    // 20 時間のキャッシュ更新期限

    #[test]
    fn cache_older_than_threshold_triggers_refresh() {
        let _g = ENV_LOCK.lock().unwrap();
        with_isolated_home(|_| {
            // Seed the cache 21 hours in the past.
            // 21 時間前に取得したことにしてキャッシュに初期値を入れる。
            let now = unix_now();
            let stale = VersionCache {
                last_checked_unix: Some(now.saturating_sub(21 * 60 * 60)),
                last_checked_at: Some(iso8601(now.saturating_sub(21 * 60 * 60))),
                latest_version: Some("0.1.3".into()), // stale data
                // 古いキャッシュの値。
                channel: Some("stable".into()),
                dismissed_versions: vec![],
            };
            write_cache(&stale).unwrap();

            let mut buf: Vec<u8> = Vec::new();
            let fetch_calls = std::sync::atomic::AtomicUsize::new(0);
            run_check_and_announce(
                "0.1.3",
                || {
                    fetch_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Ok("0.1.4".to_owned()) // newer version returned by network
                                           // 通信を模した取得処理が返す新しいバージョン。
                },
                &mut buf,
                false,
            );

            assert_eq!(
                fetch_calls.load(std::sync::atomic::Ordering::SeqCst),
                1,
                "stale cache must trigger a fetch",
            );
            let banner = String::from_utf8(buf).unwrap();
            assert!(banner.contains("v0.1.4 is available"), "got: {banner:?}");
            assert!(banner.contains("you have v0.1.3"), "got: {banner:?}");
        });
    }

    #[test]
    fn cache_younger_than_threshold_skips_network() {
        let _g = ENV_LOCK.lock().unwrap();
        with_isolated_home(|_| {
            // Seed the cache 1 hour in the past with a known-newer version.
            // 現在より新しいと分かっているバージョンを、1 時間前に取得したキャッシュとして用意する。
            let now = unix_now();
            let fresh = VersionCache {
                last_checked_unix: Some(now.saturating_sub(60 * 60)),
                last_checked_at: Some(iso8601(now.saturating_sub(60 * 60))),
                latest_version: Some("0.1.4".into()),
                channel: Some("stable".into()),
                dismissed_versions: vec![],
            };
            write_cache(&fresh).unwrap();

            let mut buf: Vec<u8> = Vec::new();
            let fetch_calls = std::sync::atomic::AtomicUsize::new(0);
            run_check_and_announce(
                "0.1.3",
                || {
                    fetch_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Ok("0.1.5".to_owned())
                },
                &mut buf,
                false,
            );

            assert_eq!(
                fetch_calls.load(std::sync::atomic::Ordering::SeqCst),
                0,
                "fresh cache must NOT trigger a fetch",
            );
            let banner = String::from_utf8(buf).unwrap();
            // Banner uses the cached value (0.1.4), not the would-be network value (0.1.5).
            // バナーに表示するのはキャッシュの 0.1.4。
            // 取得処理を呼べば返るはずの 0.1.5 は表示しない。
            assert!(banner.contains("v0.1.4 is available"), "got: {banner:?}");
        });
    }

    #[test]
    fn dismissed_latest_suppresses_banner() {
        let _g = ENV_LOCK.lock().unwrap();
        with_isolated_home(|_| {
            // Cache is fresh and reports a newer version, but the user
            // dismissed exactly that version — banner must stay silent.
            // キャッシュは新しく、現在より新しい版を記録しているが、その版の通知はユーザーが非表示にしている。
            // バナーは表示しない。
            let now = unix_now();
            let cache = VersionCache {
                last_checked_unix: Some(now),
                last_checked_at: Some(iso8601(now)),
                latest_version: Some("0.1.4".into()),
                channel: Some("stable".into()),
                dismissed_versions: vec!["0.1.4".into()],
            };
            write_cache(&cache).unwrap();

            let mut buf: Vec<u8> = Vec::new();
            run_check_and_announce("0.1.3", || Ok("0.1.4".to_owned()), &mut buf, false);
            assert!(buf.is_empty(), "dismissed version must suppress banner");
        });
    }

    // ── Opt-out paths ───────────────────────────────────────────────────
    // 更新確認を無効にする各経路

    #[test]
    fn env_opt_out_short_circuits_enabled_check() {
        let _g = ENV_LOCK.lock().unwrap();
        let saved = std::env::var_os(ENV_UPDATE_CHECK);

        unsafe {
            std::env::set_var(ENV_UPDATE_CHECK, "false");
        }
        // Use a separately-redirected HOME so any config file present on
        // the developer's machine can't influence the result.
        // 開発者のマシンにある設定ファイルが結果に影響しないよう、このテスト専用の一時ホームを使う。
        with_isolated_home(|_| {
            assert!(!is_enabled(), "explicit false env var must disable");
        });

        unsafe {
            std::env::set_var(ENV_UPDATE_CHECK, "0");
        }
        with_isolated_home(|_| {
            assert!(!is_enabled(), "0 must disable");
        });

        unsafe {
            std::env::set_var(ENV_UPDATE_CHECK, "off");
        }
        with_isolated_home(|_| {
            assert!(!is_enabled(), "off must disable");
        });

        // Restore.
        // 以前の状態に戻す。
        match saved {
            Some(s) => unsafe {
                std::env::set_var(ENV_UPDATE_CHECK, s);
            },
            None => unsafe {
                std::env::remove_var(ENV_UPDATE_CHECK);
            },
        }
    }

    #[test]
    fn config_flag_disables_check() {
        let _g = ENV_LOCK.lock().unwrap();
        let saved = std::env::var_os(ENV_UPDATE_CHECK);
        unsafe {
            std::env::remove_var(ENV_UPDATE_CHECK);
        }

        with_isolated_home(|home| {
            // Write a config that disables the check.
            // 更新確認を無効にする設定を書き込む。
            let cfg_dir = home.join(crate::bundle::user_home_subdirectory());
            std::fs::create_dir_all(&cfg_dir).unwrap();
            std::fs::write(
                cfg_dir.join("config.json"),
                r#"{"update_check_enabled": false}"#,
            )
            .unwrap();

            // Build version is a normal release (this crate's pkg version
            // ships as "0.1.3", a stable release — see workspace Cargo.toml).
            // The env var is unset, so the config flag is the only signal.
            // ビルドのバージョンは通常の正式版。
            // このクレートのパッケージバージョンは安定版の 0.1.3 である（ワークスペースの Cargo.toml を参照）。
            // 環境変数を設定していないので、ここで無効化を決めるのは設定ファイルのフラグだけ。
            assert!(
                !is_enabled(),
                "persisted update_check_enabled=false must disable the check"
            );
        });

        match saved {
            Some(s) => unsafe {
                std::env::set_var(ENV_UPDATE_CHECK, s);
            },
            None => unsafe {
                std::env::remove_var(ENV_UPDATE_CHECK);
            },
        }
    }

    #[test]
    fn config_flag_true_or_missing_leaves_check_on() {
        let _g = ENV_LOCK.lock().unwrap();
        let saved = std::env::var_os(ENV_UPDATE_CHECK);
        unsafe {
            std::env::remove_var(ENV_UPDATE_CHECK);
        }

        with_isolated_home(|home| {
            // Case A: no config file at all → enabled.
            // CARGO_PKG_VERSION is "0.1.3" (stable), env unset, no config file.
            // ケース A。
            // 設定ファイルなしなら有効。
            // 前提は CARGO_PKG_VERSION が安定版の 0.1.3 で、環境変数も設定ファイルもない状態。
            assert!(
                is_enabled(),
                "no config file + stable version + no env opt-out → enabled"
            );

            // Case B: config file present but flag = true → still enabled.
            // ケース B。
            // 設定ファイルがあってもフラグが true なら有効のまま。
            let cfg_dir = home.join(crate::bundle::user_home_subdirectory());
            std::fs::create_dir_all(&cfg_dir).unwrap();
            std::fs::write(
                cfg_dir.join("config.json"),
                r#"{"update_check_enabled": true, "other_key": 42}"#,
            )
            .unwrap();
            assert!(
                is_enabled(),
                "explicit update_check_enabled=true must leave check on"
            );
        });

        match saved {
            Some(s) => unsafe {
                std::env::set_var(ENV_UPDATE_CHECK, s);
            },
            None => unsafe {
                std::env::remove_var(ENV_UPDATE_CHECK);
            },
        }
    }

    // ── Banner formatting ───────────────────────────────────────────────
    // バナーの表示形式

    #[test]
    fn banner_contains_required_lines() {
        let banner = format_banner(
            "0.1.4",
            "0.1.3",
            crate::release_channel::ReleaseChannel::Stable,
        );
        // Headline.
        // 見出しの文言。
        assert!(
            banner.contains("Qwen Cua Driver v0.1.4 is available"),
            "got: {banner:?}"
        );
        assert!(banner.contains("you have v0.1.3"), "got: {banner:?}");
        // Update instruction.
        // 更新コマンドの案内。
        assert!(
            banner.contains("Update with: qwen-cua-driver update"),
            "got: {banner:?}"
        );
        // Release notes URL uses the correct tag prefix.
        // リリースノートの URL が正しいタグの接頭辞を使っていること。
        assert!(
            banner
                .contains("https://github.com/QwenLM/qwen-code/releases/tag/cua-driver-rs-v0.1.4"),
            "got: {banner:?}",
        );
    }

    // ── pick_latest_release ─────────────────────────────────────────────
    // pick_latest_release によるタグ選択

    #[test]
    fn pick_latest_release_filters_swift_port_tags() {
        // Releases JSON contains both Swift-port tags and Rust-port tags;
        // only the Rust-port (`cua-driver-rs-v*`) tags must be considered.
        // リリースの JSON には Swift 版と Rust 版の両方のタグが入る。
        // ここで候補に含めるのは Rust 版の cua-driver-rs-v* タグだけ。
        let body = serde_json::json!([
            {"tag_name": "cua-driver-v0.9.0", "draft": false, "prerelease": false},
            {"tag_name": "cua-driver-rs-v0.1.4", "draft": false, "prerelease": false},
            {"tag_name": "cua-driver-rs-v0.1.3", "draft": false, "prerelease": false},
            {"tag_name": "cua-driver-v9.9.9", "draft": false, "prerelease": false},
        ]);
        assert_eq!(
            pick_latest_release(&body, crate::release_channel::ReleaseChannel::Stable).as_deref(),
            Some("0.1.4")
        );
    }

    #[test]
    fn pick_latest_release_skips_drafts_but_accepts_prereleases() {
        // Drafts are always skipped. Pre-releases are accepted — every
        // cua-driver-rs release on `trycua/cua` is published as a
        // pre-release while the project is pre-1.0, so filtering them
        // out left the check finding zero candidates.
        // 下書きは常に除外するが、GitHub 上でプレリリースとされた項目は受け入れる。
        // プロジェクトはまだ 1.0 未満で、trycua/cua の cua-driver-rs リリースは
        // すべてプレリリースとして公開されるため、それを除くと候補が一件も残らなかった。
        let body = serde_json::json!([
            {"tag_name": "cua-driver-rs-v0.2.0", "draft": true,  "prerelease": false},
            {"tag_name": "cua-driver-rs-v0.1.5", "draft": false, "prerelease": true},
            {"tag_name": "cua-driver-rs-v0.1.4", "draft": false, "prerelease": false},
        ]);
        assert_eq!(
            pick_latest_release(&body, crate::release_channel::ReleaseChannel::Stable).as_deref(),
            Some("0.1.5")
        );
    }

    #[test]
    fn pick_latest_release_rejects_every_nightly_shape() {
        let body = serde_json::json!([
            {
                "tag_name": "nightly-cua-driver-rs-v0.2.1-nightly.20260812.42",
                "draft": false,
                "prerelease": true
            },
            {
                "tag_name": "cua-driver-rs-v0.2.1-nightly.20260812.42",
                "draft": false,
                "prerelease": true
            },
            {"tag_name": "cua-driver-rs-v0.2.0", "draft": false, "prerelease": true},
        ]);
        assert_eq!(
            pick_latest_release(&body, crate::release_channel::ReleaseChannel::Stable).as_deref(),
            Some("0.2.0")
        );
    }

    #[test]
    fn nightly_discovery_rejects_stable_and_wrong_prefix_tags() {
        let body = serde_json::json!([
            {"tag_name": "cua-driver-rs-v9.9.9", "draft": false},
            {"tag_name": "cua-driver-rs-v0.20.0-nightly.20260812.99", "draft": false},
            {"tag_name": "nightly-cua-driver-rs-v0.20.0-nightly.20260812.42", "draft": false},
            {"tag_name": "nightly-cua-driver-rs-v0.20.0-nightly.20260812.7", "draft": false}
        ]);
        assert_eq!(
            pick_latest_release(&body, crate::release_channel::ReleaseChannel::Nightly).as_deref(),
            Some("0.20.0-nightly.20260812.42")
        );
    }

    #[test]
    fn pick_latest_release_returns_none_for_empty_array() {
        assert_eq!(
            pick_latest_release(
                &serde_json::json!([]),
                crate::release_channel::ReleaseChannel::Stable
            ),
            None
        );
    }

    #[test]
    fn iso8601_round_trips_against_known_unix_timestamp() {
        // 2023-11-14T22:13:20Z = 1_700_000_000 unix seconds.
        // 2023-11-14T22:13:20Z は UNIX エポックから 1,700,000,000 秒後。
        assert_eq!(iso8601(1_700_000_000), "2023-11-14T22:13:20Z");
    }
}
