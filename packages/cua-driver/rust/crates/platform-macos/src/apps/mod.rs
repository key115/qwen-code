//! macOS app enumeration via live Process Manager queries and AppKit metadata.
//!
//! 現在のプロセスを Process Manager で調べ、AppKit の
//! メタデータを使って macOS のアプリを列挙する。

pub mod nsworkspace;
mod process_manager;

use anyhow::Context;
use serde::{Deserialize, Serialize};
use std::{
    ffi::c_void,
    process::Command,
    sync::mpsc::{self, SyncSender},
    time::Duration,
};

// 【補足】このファイルの役割: macOS のアプリ一覧取得・起動・アクティブ化を担うモジュール。
// - 主な呼び出し元: src/tools/launch_app.rs（launch_app ツール）、list_apps ツール、
//   src/browser/*.rs（ブラウザ/Electron アプリの PID 探索）。
// - 下位モジュール: nsworkspace.rs（NSWorkspace による起動の詳細）、
//   process_manager.rs（メインループに依存しない実行中プロセスの列挙）。
// - 「フォーカスを奪わない」ことが一貫した設計方針。エージェントがアプリを起動・操作しても、
//   ユーザーが使っている最前面アプリを切り替えないよう activates=false で起動する。
// - objc2 系クレートで Objective-C の API（NSRunningApplication など）を呼ぶため `unsafe` ブロックが多い。

// 【補足】1 アプリ分の情報。list_apps ツールの結果として JSON にシリアライズされる
// （`#[derive(Serialize, Deserialize)]` は Java の Jackson アノテーションのような自動変換）。
// `pid` は未起動なら 0、`active` は最前面かどうか。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppInfo {
    pub name: String,
    pub pid: i32,
    pub bundle_id: Option<String>,
    pub running: bool,
    pub active: bool,
    /// Per-platform "how launch_app would consume this entry".
    ///
    /// On macOS: filesystem path to the `.app` bundle (e.g. `/Applications/Safari.app`)
    /// when known. `None` for entries that came only from `NSWorkspace`'s
    /// runtime list and whose bundle path could not be resolved.
    ///
    /// この項目を各プラットフォームの launch_app に渡す際の値。
    ///
    /// macOS では、判明していれば `.app` バンドルのファイルシステム上の
    /// パス（例 `/Applications/Safari.app`）。`NSWorkspace` の実行中一覧から
    /// のみ得られ、バンドルパスを解決できなかった項目では `None`。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub launch_path: Option<String>,
    /// Kind discriminator. macOS reports `"desktop"` for every `.app` bundle.
    /// Reserved for future use on platforms with packaged-app distinctions
    /// (e.g. Windows UWP packages).
    ///
    /// アプリの種類を表す識別値。macOS はすべての `.app` バンドルに
    /// `"desktop"` を返す。Windows の UWP のようにパッケージ化の
    /// 有無を区別するプラットフォームでの利用を見越したフィールド。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// RFC3339 timestamp of the launcher's filesystem `LastAccessTime` /
    /// `mtime`, when available. `None` when the field could not be read.
    ///
    /// 取得できる場合は、ランチャーのファイルシステム上の `LastAccessTime`
    /// または `mtime` を RFC3339 形式で返す。読み取れない場合は `None`。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_used: Option<String>,
}

/// Enumerate running apps with NSApplicationActivationPolicyRegular.
///
/// Query process membership directly, then read metadata through AppKit. This
/// does not require System Events or a host-driven AppKit main run loop.
///
/// アクティベーションポリシーが
/// NSApplicationActivationPolicyRegular の実行中アプリを列挙する。
///
/// プロセスの存在は直接問い合わせ、メタデータは AppKit から読む。
/// System Events や、ホストが駆動する AppKit メインイベントループは必要ない。
pub fn list_running_apps() -> Vec<AppInfo> {
    list_running_apps_native().0
}

// 【補足】実行中アプリを起動ポリシー別に 3 つに分けて返す:
// (通常アプリ=Dock に出る Regular, Accessory=メニューバー常駐など, その他=バックグラウンド)。
// 処理: Process Manager で PID を列挙 → 各 PID の NSRunningApplication を取得 →
// 終了済み・名前なしを除外 → AppInfo を作って分類する。
fn list_running_apps_native() -> (Vec<AppInfo>, Vec<AppInfo>, Vec<AppInfo>) {
    use objc2_app_kit::{NSApplicationActivationPolicy, NSRunningApplication};

    let mut apps = Vec::new();
    let mut accessory = Vec::new();
    let mut background = Vec::new();
    let active_pid = frontmost_pid();
    unsafe {
        for pid in process_manager::running_pids() {
            let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            else {
                continue;
            };
            if app.isTerminated() {
                continue;
            }
            let Some(name) = app.localizedName().map(|value| value.to_string()) else {
                continue;
            };
            if name.is_empty() || pid <= 0 {
                continue;
            }
            let info = AppInfo {
                name,
                pid,
                bundle_id: app.bundleIdentifier().map(|value| value.to_string()),
                running: true,
                active: active_pid == Some(pid),
                launch_path: app
                    .bundleURL()
                    .and_then(|url| url.path())
                    .map(|path| canonical_app_path(&path.to_string())),
                kind: Some("desktop".to_owned()),
                last_used: None,
            };
            match app.activationPolicy() {
                NSApplicationActivationPolicy::Regular => apps.push(info),
                NSApplicationActivationPolicy::Accessory => accessory.push(info),
                _ => background.push(info),
            }
        }
    }
    (apps, accessory, background)
}

/// Launch an app by bundle ID via NSWorkspace, background only (no focus
/// steal). Returns the pid on success.
///
/// Replaces a prior `open -g -b` shell-out. The NSWorkspace path:
///   * honors `activates = false` so LaunchServices doesn't bring the
///     target frontmost,
///   * attaches an `aevt/oapp` AppleEvent descriptor so cold-launched
///     apps (Calculator, etc) get their window-creation handler invoked
///     reliably (the shell-out path silently skipped this for state-
///     restored apps),
///   * returns the actual `NSRunningApplication.processIdentifier`
///     without needing a separate `list_running_apps` lookup, so we
///     can't race a same-bundle-id helper that happens to be running.
///
/// NSWorkspace を使ってバンドル ID でアプリを起動する。
/// フォーカスを移さずバックグラウンドで起動し、成功時は PID を返す。
///
/// 従来のシェル経由の `open -g -b` を置き換える。NSWorkspace を使う利点は次のとおり。
/// - `activates = false` を尊重するため、LaunchServices が対象を最前面へ移動しない。
/// - `aevt/oapp` の AppleEvent 記述子を付け、電卓などの
/// 初回起動でもウィンドウ作成ハンドラーを確実に呼ぶ。シェル経由では
/// 状態を復元したアプリでこの処理が実行されないことがあった。
/// - 実際の `NSRunningApplication.processIdentifier` を直接返す。別途 `list_running_apps` で
/// 検索する必要がなく、同じバンドル ID のヘルパーが偶然実行されていても取り違えない。
pub fn launch_app(bundle_id: &str) -> anyhow::Result<i32> {
    // Pass the bundle id straight through — `nsworkspace::resolve_application_url`
    // calls `URLForApplicationWithBundleIdentifier` and uses the resulting
    // NSURL verbatim. Going via a `path` string and back loses the
    // alias/cryptex metadata Safari (and other Cryptex-installed apps)
    // need to relaunch from `/System/Cryptexes/App/...`.
    // バンドル ID はそのまま渡す。`nsworkspace::resolve_application_url` は
    // `URLForApplicationWithBundleIdentifier` を呼び、返された NSURL をそのまま使う。
    // `path` 文字列を介して URL に戻すと、Safari など Cryptex にインストールされたアプリが
    // `/System/Cryptexes/App/...` から再起動するために必要なエイリアス・Cryptex のメタデータが失われる。
    let cfg = nsworkspace::OpenConfig {
        apple_event_bundle_id: Some(bundle_id.to_owned()),
        ..Default::default()
    };
    let running = nsworkspace::open_application(bundle_id, &cfg)
        .with_context(|| format!("Failed to launch {bundle_id}"))?;
    let pid: i32 = unsafe { running.processIdentifier() };
    Ok(pid)
}

/// Launch an app by display name via NSWorkspace. Background-only.
/// Returns the pid on success.
///
/// Mirror of Swift `AppLauncher.locate(name:)`: scan the standard
/// roots for `<Name>.app`, then fall back to a LaunchServices lookup
/// in case the caller passed a bundle identifier in the `name` slot.
///
/// NSWorkspace を使って表示名でアプリを起動する。
/// バックグラウンドでのみ起動し、成功時は PID を返す。
///
/// Swift の `AppLauncher.locate(name:)` と同じ手順。標準ディレクトリ
/// で `<Name>.app` を探し、見つからなければ呼び出し元が `name` に
/// バンドル識別子を指定した可能性を考慮して LaunchServices で検索する。
pub fn launch_app_by_name(name: &str) -> anyhow::Result<i32> {
    let located = locate_by_name(name)
        .ok_or_else(|| anyhow::anyhow!("Could not locate app with name '{name}'"))?;
    let (app_ref, bid) = located.app_ref_and_bundle_id();
    let cfg = nsworkspace::OpenConfig {
        apple_event_bundle_id: bid,
        ..Default::default()
    };
    let running = nsworkspace::open_application(&app_ref, &cfg)
        .with_context(|| format!("Failed to launch '{name}'"))?;
    let pid: i32 = unsafe { running.processIdentifier() };
    Ok(pid)
}

/// Launch a bundle with URL handoff. Mirrors Swift's
/// `NSWorkspace.open(urls:withApplicationAt:configuration:)` flow.
///
/// `additional_args` and `env` are merged into the `OpenConfig`.
/// `creates_new_instance` corresponds to AppKit's
/// `createsNewApplicationInstance = true`.
///
/// URL を渡してバンドルを起動する。Swift の
/// `NSWorkspace.open(urls:withApplicationAt:configuration:)` による処理に合わせる。
///
/// `additional_args` と `env` は `OpenConfig` にまとめる。`creates_new_instance` は
/// AppKit の `createsNewApplicationInstance = true` に相当する。
pub fn launch_with_urls_by_bundle(
    bundle_id: &str,
    urls: &[String],
    additional_args: &[String],
    env: &std::collections::HashMap<String, String>,
    creates_new_instance: bool,
) -> anyhow::Result<i32> {
    if additional_args.is_empty()
        && env.is_empty()
        && !creates_new_instance
        && finder_folder_handoff(bundle_id, urls)
    {
        return open_finder_folders(urls);
    }

    // Pass the bundle id directly — see `launch_app` rationale above
    // (Cryptex-installed apps).
    //
    // Only attach the `oapp` AppleEvent on the no-URL path. With URLs
    // present, the URL-handoff path delivers its own `aevt/odoc` to
    // the target and attaching `oapp` on top causes
    // openURLs:withApplicationAtURL: to bail with "application not
    // found" for Cryptex-installed apps (Safari). Verified empirically.
    // バンドル ID をそのまま渡す。Cryptex に
    // あるアプリについての理由は、上の `launch_app` を参照。
    //
    // `oapp` の AppleEvent を付けるのは URL を渡さない場合だけ。URL を渡す経路は対象に
    // 独自の `aevt/odoc` を送るため、さらに `oapp` も付けると Cryptex にある Safari などで
    // openURLs:withApplicationAtURL: が「application not found」となり失敗する。実機で確認済み。
    let cfg = nsworkspace::OpenConfig {
        activates: false,
        reopens_running_application: false,
        arguments: additional_args.to_vec(),
        environment: env.clone(),
        creates_new_instance,
        apple_event_bundle_id: if urls.is_empty() {
            Some(bundle_id.to_owned())
        } else {
            None
        },
    };
    let running = if urls.is_empty() {
        nsworkspace::open_application(bundle_id, &cfg)
    } else {
        nsworkspace::open_urls_with_application(urls, bundle_id, &cfg)
    }
    .with_context(|| format!("Failed to launch {bundle_id}"))?;
    let pid: i32 = unsafe { running.processIdentifier() };
    Ok(pid)
}

/// Launch by name with URL handoff. Same contract as
/// `launch_with_urls_by_bundle` but resolves the bundle URL by display
/// name first.
///
/// 名前でアプリを起動して URL を渡す。契約は `launch_with_urls_by_bundle` と
/// 同じだが、まず表示名からバンドルの URL を解決する。
pub fn launch_with_urls_by_name(
    name: &str,
    urls: &[String],
    additional_args: &[String],
    env: &std::collections::HashMap<String, String>,
    creates_new_instance: bool,
) -> anyhow::Result<i32> {
    let located = locate_by_name(name)
        .ok_or_else(|| anyhow::anyhow!("Could not locate app with name '{name}'"))?;
    let (app_ref, bid) = located.app_ref_and_bundle_id();
    if additional_args.is_empty()
        && env.is_empty()
        && !creates_new_instance
        && bid
            .as_deref()
            .is_some_and(|bundle_id| finder_folder_handoff(bundle_id, urls))
    {
        return open_finder_folders(urls);
    }
    // See `launch_with_urls_by_bundle` — skip `oapp` AppleEvent on
    // the URL-handoff path.
    // `launch_with_urls_by_bundle` を参照。URL を渡す経路では `oapp` の AppleEvent を省く。
    let cfg = nsworkspace::OpenConfig {
        activates: false,
        reopens_running_application: false,
        arguments: additional_args.to_vec(),
        environment: env.clone(),
        creates_new_instance,
        apple_event_bundle_id: if urls.is_empty() { bid } else { None },
    };
    let running = if urls.is_empty() {
        nsworkspace::open_application(&app_ref, &cfg)
    } else {
        nsworkspace::open_urls_with_application(urls, &app_ref, &cfg)
    }
    .with_context(|| format!("Failed to launch '{name}'"))?;
    let pid: i32 = unsafe { running.processIdentifier() };
    Ok(pid)
}

// 【補足】「Finder でフォルダを開く」特別経路を使うべきか判定する。
// 対象が Finder で、渡された URL がすべて実在するディレクトリの場合だけ true。
// （通常の URL 受け渡しで Finder を起動するとフォーカスが移るなどの問題を避けるため【推測】）
pub(crate) fn finder_folder_handoff(bundle_id: &str, urls: &[String]) -> bool {
    bundle_id == "com.apple.finder"
        && !urls.is_empty()
        && urls.iter().all(|url| std::path::Path::new(url).is_dir())
}

// 【補足】Finder にフォルダを表示させ、Finder の PID を返す。
// AppKit の API はメインスレッドで呼ぶ必要があるため:
// 1. 今がメインスレッドなら（MainThreadMarker::new() が Some）その場で実行する。
// 2. そうでなければ、GCD（Grand Central Dispatch）の dispatch_async_f でメインキューに処理を投げ、
//    sync_channel（容量 1 のチャネル。Java の BlockingQueue に近い）で結果を最大 5 秒待つ。
//    リクエストは Box::into_raw で生ポインターにして C 側へ渡し、コールバック側で Box::from_raw で取り戻す
//    （所有権を C 経由で受け渡すための定石）。
// 3. 最後に実行中アプリ一覧から Finder の PID を探して返す。
fn open_finder_folders(urls: &[String]) -> anyhow::Result<i32> {
    const MAIN_QUEUE_TIMEOUT: Duration = Duration::from_secs(5);

    if objc2_foundation::MainThreadMarker::new().is_some() {
        select_finder_folders(urls)?;
    } else {
        let (tx, rx) = mpsc::sync_channel(1);
        let request = Box::new(FinderFolderRequest {
            folders: urls.to_vec(),
            tx,
        });
        unsafe {
            let main_queue = &raw const _dispatch_main_q as *const c_void;
            dispatch_async_f(
                main_queue,
                Box::into_raw(request) as *mut c_void,
                open_finder_folders_on_main,
            );
        }
        rx.recv_timeout(MAIN_QUEUE_TIMEOUT)
            .context("Timed out waiting for Finder folder handoff on the AppKit main queue")?
            .map_err(anyhow::Error::msg)?;
    }

    list_running_apps()
        .into_iter()
        .find(|app| app.bundle_id.as_deref() == Some("com.apple.finder") && app.pid > 0)
        .map(|app| app.pid)
        .ok_or_else(|| {
            anyhow::anyhow!("Finder accepted the folder open request but is not running")
        })
}

fn select_finder_folders(urls: &[String]) -> anyhow::Result<()> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::NSString;

    let workspace = unsafe { NSWorkspace::sharedWorkspace() };
    for folder in urls {
        let folder = NSString::from_str(folder);
        if !unsafe { workspace.selectFile_inFileViewerRootedAtPath(None, &folder) } {
            anyhow::bail!("Finder refused to open folder: {folder}");
        }
    }
    Ok(())
}

// 【補足】メインキューへ渡す依頼内容。開くフォルダと、結果を返すための送信側チャネル。
struct FinderFolderRequest {
    folders: Vec<String>,
    tx: SyncSender<Result<(), String>>,
}

// 【補足】libdispatch（GCD）の C API 宣言。`_dispatch_main_q` はメインキューの実体で、
// そのアドレスを dispatch_async_f に渡すとメインスレッドで `work` が実行される。
// build.rs で SDK のライブラリ検索パスを追加しているのは、この libdispatch.tbd を見つけるため。
#[link(name = "dispatch", kind = "dylib")]
extern "C" {
    static _dispatch_main_q: u8;
    fn dispatch_async_f(
        queue: *const c_void,
        context: *mut c_void,
        work: unsafe extern "C" fn(*mut c_void),
    );
}

// 【補足】メインスレッドで呼ばれるコールバック。生ポインターから Box を復元して所有権を取り戻し
// （関数終了時に解放される）、処理結果をチャネルで呼び出し元スレッドへ送る。
// 受信側がタイムアウトで既にいない場合は send が失敗するが、`let _ =` で無視する。
unsafe extern "C" fn open_finder_folders_on_main(context: *mut c_void) {
    let request = unsafe { Box::from_raw(context.cast::<FinderFolderRequest>()) };
    let result = select_finder_folders(&request.folders).map_err(|error| error.to_string());
    let _ = request.tx.send(result);
}

// ── Bundle resolution ────────────────────────────────────────────────────────
// ── バンドルの解決 ──

/// What `locate_by_name` resolved a display name into.
///
/// Two shapes because Cryptex-installed apps (Safari on macOS Sonoma+,
/// and a growing set of other system apps) live under
/// `/System/Cryptexes/App/...` — flattening their LaunchServices NSURL
/// to a filesystem path via `-[NSURL path]` loses the
/// alias/cryptex metadata LaunchServices needs to relaunch the bundle.
/// The fix: when the resolver went through LaunchServices, hand the
/// bundle id back to the launch helpers verbatim — they pass it
/// straight through to `URLForApplicationWithBundleIdentifier` and
/// use the resulting NSURL unmodified.
///
/// `locate_by_name` が表示名から解決したアプリの指定方法。
///
/// 2種類あるのは、macOS Sonoma 以降の Safari など、Cryptex にインストールされる
/// システムアプリが `/System/Cryptexes/App/...` 配下にあるため。
/// LaunchServices が返す NSURL を `-[NSURL path]` でファイルパスに変換すると、
/// 再起動時に LaunchServices が必要とするエイリアス・Cryptex のメタデータを失う。
/// LaunchServices で解決した場合は、起動処理にバンドル ID をそのまま返す。起動側は
/// `URLForApplicationWithBundleIdentifier` にその ID を渡し、取得した NSURL を変更せず使う。
pub(crate) enum AppLocator {
    /// Found by filesystem scan (`/Applications/...`, `~/Applications/...`).
    /// Path-based launch is safe here — these apps aren't Cryptex-installed.
    ///
    /// ファイルシステムの走査（`/Applications/...`、`~/Applications/...`）で
    /// 見つかったアプリ。Cryptex にあるアプリではないので、パスを使って安全に起動できる。
    Path(String),
    /// Found via LaunchServices bundle-id lookup. Carry the bundle id
    /// (NOT the lossy `url.path()`) so the launch helpers re-resolve
    /// the live NSURL on demand and preserve cryptex metadata.
    ///
    /// LaunchServices のバンドル ID 検索で見つかったアプリ。情報が
    /// 欠落する `url.path()` を使わずバンドル ID を渡せば、起動時に
    /// 有効な NSURL を必要に応じて解決し、Cryptex のメタデータを保持できる。
    BundleId(String),
}

impl AppLocator {
    /// `(app_ref_for_nsworkspace, optional_bundle_id_for_oapp_event)`.
    ///
    /// `app_ref` is the string the `nsworkspace::*` helpers consume —
    /// a filesystem path or a bundle id; either flows through
    /// `resolve_application_url` correctly. `bundle_id` is `Some(...)`
    /// when known (either because LaunchServices gave it to us or
    /// because we read it from the bundle's Info.plist) and `None`
    /// when it couldn't be determined — callers use it for the `oapp`
    /// AppleEvent attachment on the no-URL launch path.
    ///
    /// NSWorkspace 用のアプリの指定と、oapp イベント用の任意のバンドル ID の
    /// 組 `(app_ref_for_nsworkspace, optional_bundle_id_for_oapp_event)`。
    ///
    /// `app_ref` は `nsworkspace::*` の補助関数が受け取るファイルパスまたはバンドル ID。
    /// どちらも `resolve_application_url` で正しく解決される。`bundle_id` は LaunchServices または
    /// バンドルの Info.plist で判明していれば `Some(...)`、特定できなければ `None`。
    /// 呼び出し元は URL を渡さない起動経路でこれを `oapp` AppleEvent の付加に使う。
    pub(crate) fn app_ref_and_bundle_id(self) -> (String, Option<String>) {
        match self {
            AppLocator::Path(p) => {
                let bid = bundle_id_for_app_path(&p);
                (p, bid)
            }
            AppLocator::BundleId(bid) => (bid.clone(), Some(bid)),
        }
    }
}

/// Resolve a bundle id to its `AppLocator::BundleId` form.
///
/// Returns `None` if LaunchServices can't find an app for the given
/// bundle id. Note: we deliberately do NOT call `-[NSURL path]` on
/// the resolved URL — that's the fix for CodeRabbit #3 (Cryptex
/// relaunch). Callers should pass the bundle id back to the
/// `nsworkspace::*` helpers, which re-resolve the live NSURL.
///
/// バンドル ID を `AppLocator::BundleId` 形式に解決する。
///
/// LaunchServices が指定した ID に対応するアプリを見つけられなければ `None` を
/// 返す。解決した URL に `-[NSURL path]` を呼ばないのは、CodeRabbit #3 で
/// 指摘された Cryptex 上の再起動に対応するため。呼び出し元は
/// バンドル ID を `nsworkspace::*` に渡し、有効な NSURL を再取得する。
pub(crate) fn resolve_bundle_id_to_locator(bundle_id: &str) -> Option<AppLocator> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::NSString;
    unsafe {
        let ws = NSWorkspace::sharedWorkspace();
        let ns = NSString::from_str(bundle_id);
        // We only care about presence here — the live NSURL is
        // re-fetched inside `nsworkspace::resolve_application_url`
        // when the launch actually fires. Returning the bundle id
        // (not a flattened `url.path()`) preserves the alias/cryptex
        // metadata Safari needs to relaunch from `/System/Cryptexes/App/...`.
        // ここで必要なのはアプリの存在だけ。実際の起動時に `nsworkspace::resolve_application_url` で
        // 有効な NSURL を再取得する。単なるパス文字列になった `url.path()` では
        // なくバンドル ID を返すことで、Safari を `/System/Cryptexes/App/...` から
        // 再起動するためのエイリアス・Cryptex のメタデータを維持できる。
        let _url = ws.URLForApplicationWithBundleIdentifier(&ns)?;
        Some(AppLocator::BundleId(bundle_id.to_owned()))
    }
}

/// Mirror of Swift's `AppLauncher.locate(name:)`.
///
/// 1. filesystem lookup by bundle filename in the canonical roots
///    (system first so /Applications wins over ~/Applications);
/// 2. LaunchServices bundle-id lookup, in case the caller passed a
///    bundle identifier in the `name` slot — preserved as
///    `AppLocator::BundleId` so the launch path uses the live NSURL
///    (Cryptex-safe — see CodeRabbit #3);
/// 3. (skipped) full localized-name scan — not yet needed by current
///    integration tests; can be added if we hit a non-English-name app
///    in the wild.
///
/// Swift の `AppLauncher.locate(name:)` と同じ動作。
///
/// 1. 標準の検索先でバンドルのファイル名を探す。システムを先に
/// 検索するので /Applications が ~/Applications に優先する。
/// 2. `name` にバンドル識別子が渡された可能性を考え、LaunchServices で ID を
/// 検索する。`AppLocator::BundleId` として保持するので、起動時には
/// 有効な NSURL を使える（Cryptex 対応。CodeRabbit #3 を参照）。
/// 3. ローカライズされた名前の全件検索は省略する。現在の統合テストには
/// 不要だが、実際に英語以外の名前のアプリが必要になった際に追加できる。
///
/// 【補足】`name` が絶対パスなら、それが実在する `.app` ディレクトリのときだけ採用する。
/// 例: "Safari" → "/Applications/Safari.app" を探し、なければ "Safari" をバンドル ID として検索する。
pub(crate) fn locate_by_name(name: &str) -> Option<AppLocator> {
    let path = std::path::Path::new(name);
    if path.is_absolute() {
        return (path.is_dir() && path.extension().is_some_and(|extension| extension == "app"))
            .then(|| AppLocator::Path(canonical_app_path(name)));
    }
    let app_name = if name.ends_with(".app") {
        name.to_owned()
    } else {
        format!("{name}.app")
    };
    let home = std::env::var("HOME").unwrap_or_default();
    let roots = [
        "/Applications".to_owned(),
        "/System/Applications".to_owned(),
        "/System/Applications/Utilities".to_owned(),
        "/Applications/Utilities".to_owned(),
        format!("{home}/Applications"),
        format!("{home}/Applications/Chrome Apps.localized"),
    ];
    for root in &roots {
        let path = format!("{root}/{app_name}");
        if std::path::Path::new(&path).is_dir() {
            return Some(AppLocator::Path(path));
        }
    }
    // Fallback: maybe caller passed a bundle id as `name`. Use the
    // Cryptex-safe locator (carries the bundle id, never the lossy
    // url.path()).
    // 呼び出し元が `name` にバンドル ID を渡した場合を考慮する。代替の検索でも Cryptex に
    // 対応した指定方法を使い、情報が欠落する url.path() ではなくバンドル ID を保持する。
    resolve_bundle_id_to_locator(name)
}

/// Read `CFBundleIdentifier` from an `.app` bundle's `Info.plist`.
/// Falls back to shelling out to `plutil` (already used elsewhere in
/// this file) to avoid pulling in a plist crate just for this.
///
/// `.app` バンドルの `Info.plist` から `CFBundleIdentifier` を読み取る。
/// この目的だけで plist クレートへの依存を増やさず、このファイルで
/// 既に使用している `plutil` の外部呼び出しを代替として利用する。
fn bundle_id_for_app_path(app_path: &str) -> Option<String> {
    let plist = format!("{app_path}/Contents/Info.plist");
    let out = Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleIdentifier", "raw", "-o", "-", &plist])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let bid = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if bid.is_empty() {
        None
    } else {
        Some(bid)
    }
}

/// Return all apps: running apps merged with installed-but-not-running apps.
///
/// Single flat array. Each entry carries:
///   * `running` (true for currently-live processes, false for installed-only),
///   * `pid` (live pid when running, `0` otherwise),
///   * `launch_path` (filesystem `.app` path when known, else `None`),
///   * `kind` (`"desktop"` on macOS).
///
/// 実行中のアプリと、インストール済みで未起動のアプリをまとめて返す。
///
/// 結果は1つの平坦な配列。各項目は以下を持つ。
/// - `running` は実行中なら true、インストールされているだけなら false。
/// - `pid` は実行中ならその PID、それ以外なら `0`。
/// - `launch_path` は判明していればファイルシステム
/// 上の `.app` パス、そうでなければ `None`。
/// - `kind` は macOS では `"desktop"`。
pub fn list_all_apps() -> Vec<AppInfo> {
    let (running, accessory, background) = list_running_apps_native();
    let installed = scan_installed_apps();
    merge_app_lists(running, accessory, background, installed)
}

// 【補足】実行中アプリとインストール済みアプリを 1 つの一覧にまとめる。手順:
// 1. インストール済みアプリを `.app` パスで引ける HashMap にする。
// 2. 通常アプリにアクセサリーアプリを全部足し、バックグラウンドアプリは
//    「インストール済みフォルダにある `.app`」のものだけ足す（ヘルパープロセス等のノイズを除く）。
// 3. 実行中アプリに、同じパスのインストール済み情報から last_used（最終使用時刻の推定値）を写す。
// 4. まだ一覧にないパスのインストール済みアプリ（＝未起動）を末尾に足す。
//    `paths.insert` は新規なら true を返すので、同じパスの重複追加を防げる。
//    launch_path がない項目は `is_none_or` により常に追加される。
fn merge_app_lists(
    mut running: Vec<AppInfo>,
    accessory: Vec<AppInfo>,
    background: Vec<AppInfo>,
    installed: Vec<AppInfo>,
) -> Vec<AppInfo> {
    let installed_by_path: std::collections::HashMap<_, _> = installed
        .iter()
        .filter_map(|app| app.launch_path.as_ref().map(|path| (path, app)))
        .collect();
    running.extend(accessory);
    running.extend(background.into_iter().filter(|app| {
        app.launch_path
            .as_ref()
            .is_some_and(|path| installed_by_path.contains_key(path))
    }));
    for app in running.iter_mut() {
        if let Some(installed) = app
            .launch_path
            .as_ref()
            .and_then(|path| installed_by_path.get(path))
        {
            app.last_used = installed.last_used.clone();
        }
    }
    let mut paths: std::collections::HashSet<_> = running
        .iter()
        .filter_map(|app| app.launch_path.clone())
        .collect();
    running.extend(installed.into_iter().filter(|app| {
        app.launch_path
            .as_ref()
            .is_none_or(|path| paths.insert(path.clone()))
    }));
    running
}

// 【補足】シンボリックリンクなどを解決した正規パスにし、末尾の "/" を取り除く。
// 実行中アプリとインストール済みアプリのパスを同じ形にそろえて比較できるようにするため。
// 正規化に失敗したら元のパスをそのまま使う。
pub(crate) fn canonical_app_path(path: &str) -> String {
    std::fs::canonicalize(path)
        .unwrap_or_else(|_| std::path::PathBuf::from(path))
        .to_string_lossy()
        .trim_end_matches('/')
        .to_owned()
}

// 【補足】標準のアプリフォルダ（/Applications、/System/Applications、~/Applications など）直下の
// `.app` を列挙し、各 Info.plist から名前とバンドル ID を読んで「未起動」の AppInfo を作る。
// サブフォルダは再帰的には探さない。
fn scan_installed_apps() -> Vec<AppInfo> {
    let dirs = [
        "/Applications",
        "/Applications/Utilities",
        "/System/Applications",
        "/System/Applications/Utilities",
    ];
    let home = std::env::var("HOME").unwrap_or_default();
    let user_apps = format!("{home}/Applications");

    let mut result = Vec::new();
    let mut all_dirs: Vec<&str> = dirs.to_vec();
    let user_apps_str: &str = user_apps.as_str();
    all_dirs.push(user_apps_str);

    for dir in all_dirs {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("app") {
                continue;
            }
            let plist_path = path.join("Contents/Info.plist");
            if let Some(mut info) = read_app_plist(&plist_path) {
                info.launch_path = path.to_str().map(canonical_app_path);
                info.kind = Some("desktop".to_owned());
                info.last_used = fs_last_used(&path);
                result.push(info);
            }
        }
    }
    result
}

/// Read the bundle's filesystem `mtime` and serialize as RFC3339.
/// Used as `last_used` heuristic — macOS doesn't reliably surface
/// LaunchServices' true "last launched" timestamp without entitlements,
/// so we approximate with whichever of `atime`/`mtime` the filesystem
/// preserves (mtime is the more portable of the two).
///
/// バンドルのファイルシステム上の `mtime` を読み、RFC3339 形式にする。
/// `last_used` を推定するための値である。macOS は適切なエンタイトルメントなし
/// では LaunchServices の実際の最終起動時刻を安定して返さないので、ファイルシステムが
/// 保持する `atime` または `mtime` で近似する。mtime のほうが移植性は高い。
fn fs_last_used(path: &std::path::Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let duration = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(unix_secs_to_rfc3339(duration.as_secs() as i64))
}

/// Format a Unix epoch seconds value as `YYYY-MM-DDTHH:MM:SSZ` (UTC).
/// Hand-rolled to avoid pulling in a date/time crate just for this.
///
/// Unix エポックからの秒数を UTC の `YYYY-MM-DDTHH:MM:SSZ` 形式にする。
/// このためだけに日付・時刻クレートに依存しないよう自前で変換する。
pub(crate) fn unix_secs_to_rfc3339(secs: i64) -> String {
    // Days since 1970-01-01 + civil date breakdown per Howard Hinnant's algorithm.
    // 1970-01-01 からの日数を Howard Hinnant のアルゴリズムで暦日に変換する。
    let days = secs.div_euclid(86_400);
    let seconds_of_day = secs.rem_euclid(86_400);
    let hour = seconds_of_day / 3600;
    let minute = (seconds_of_day % 3600) / 60;
    let second = seconds_of_day % 60;

    // 【補足】以下は「日数 → 年月日」の整数演算。3 月始まりの暦（閏日が年末に来る）で計算し、
    // 400 年周期（146,097 日）の「era」に分けることで、負の日数（1970 年以前）も正しく扱える。
    // 行末の [0, 146096] などは各変数が取りうる値の範囲。
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let y = if m <= 2 { y + 1 } else { y };

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        y, m, d, hour, minute, second
    )
}

// 【補足】Info.plist（XML またはバイナリ形式）を CoreFoundation でパースし、未起動アプリの AppInfo を作る。
// - バンドル ID（CFBundleIdentifier）が文字列でなければ None。
// - 名前は CFBundleDisplayName → CFBundleName → `.app` のファイル名の順に、空白除去後に空でないものを使う。
// - `wrap_under_create_rule` は「作成した参照の所有権を引き取る」、`wrap_under_get_rule` は
//   「借りた参照の参照カウントを増やして保持する」という CoreFoundation のメモリ管理規則に対応する。
fn read_app_plist(plist_path: &std::path::Path) -> Option<AppInfo> {
    use core_foundation::{
        base::{CFType, TCFType},
        data::CFData,
        dictionary::CFDictionary,
        propertylist::{create_with_data, kCFPropertyListImmutable},
        string::CFString,
    };

    let bytes = std::fs::read(plist_path).ok()?;
    let (raw, _) = create_with_data(CFData::from_buffer(&bytes), kCFPropertyListImmutable).ok()?;
    let plist: CFType = unsafe { TCFType::wrap_under_create_rule(raw) };
    let dict = plist.downcast::<CFDictionary>()?;
    let string = |key: &str| {
        let value = dict.find(CFString::new(key).as_CFTypeRef())?;
        let value: CFType = unsafe { TCFType::wrap_under_get_rule(*value) };
        let text = value.downcast::<CFString>()?.to_string().trim().to_owned();
        (!text.is_empty()).then_some(text)
    };
    let bundle_id = string("CFBundleIdentifier")?;
    let name = string("CFBundleDisplayName")
        .or_else(|| string("CFBundleName"))
        .unwrap_or_else(|| {
            plist_path
                .parent()
                .and_then(|p| p.parent())
                .and_then(|p| p.file_stem())
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_owned()
        });

    if name.is_empty() {
        return None;
    }

    Some(AppInfo {
        name,
        pid: 0,
        bundle_id: Some(bundle_id),
        running: false,
        active: false,
        launch_path: None,
        kind: None,
        last_used: None,
    })
}

/// Return the live frontmost application's pid, including in embedded hosts
/// without an AppKit main loop. `None` when the system cannot resolve it.
///
/// AppKit のメインループを持たない埋め込みホストでも、現在最前面に
/// あるアプリの PID を返す。システムが解決できないときは `None`。
pub fn frontmost_pid() -> Option<i32> {
    process_manager::frontmost_pid()
}

/// Re-activate the app with `pid` via
/// `NSRunningApplication.runningApplicationWithProcessIdentifier(pid)?.activateWithOptions([])`.
/// Returns `true` if the app was found and activate was attempted.
/// Used as the belt-and-braces step in `LaunchAppTool` when the target
/// has self-activated despite the focus-steal observer.
///
/// `NSRunningApplication.runningApplicationWithProcessIdentifier(pid)?.activateWithOptions([])`
/// で PID `pid` のアプリを再度アクティブにする。アプリが見つかり、
/// アクティベーションを試行したら `true` を返す。フォーカス移動の監視があっても
/// 対象が自らアクティブになった場合に、`LaunchAppTool` の補完策として使う。
pub fn activate_pid(pid: i32) -> bool {
    use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
    unsafe {
        match NSRunningApplication::runningApplicationWithProcessIdentifier(pid) {
            Some(app) => app.activateWithOptions(NSApplicationActivationOptions(0)),
            None => false,
        }
    }
}

// 【補足】アプリのウィンドウを観測（AX ツリー取得やスクリーンショット）する前に、
// 観測可能なウィンドウがある状態を整えてから `body` を実行するラッパー。
// 1. 対象 PID のアプリウィンドウがすでにあれば、そのまま `body` を実行する。
// 2. なければ、アプリが起動途中なら retry_pause の間隔で待ちつつウィンドウの出現を再確認する。
// 3. 起動途中でなければ（例: ウィンドウを全部閉じたアプリ）、activates=false・reopen=true で
//    アプリを「再オープン」させ、最大 400ms ウィンドウの出現を待つ（Dock アイコンをクリックした時と
//    同様にウィンドウを作らせるが、フォーカスは奪わない）。
// どの経路でも最後に必ず `body` を実行する。`<R>` はジェネリクスで、`body` の戻り値型をそのまま返す。
pub fn with_app_observation<R>(
    pid: i32,
    readiness_deadline: Option<std::time::Instant>,
    body: impl FnOnce() -> R,
) -> R {
    let mut attempt_started = std::time::Instant::now();
    let needs_reopen =
        crate::ax::bindings::app_window_id_of_pid_with_readiness(pid, readiness_deadline).is_none();
    if needs_reopen {
        let launch_deadline = crate::ax::launch::lookup_deadline(readiness_deadline);
        if launch_deadline.is_some() && crate::ax::launch::is_still_launching(pid) {
            while let Some(pause) =
                crate::ax::launch::retry_pause(pid, launch_deadline, attempt_started)
            {
                std::thread::sleep(pause);
                if launch_deadline.is_some_and(|limit| std::time::Instant::now() >= limit) {
                    break;
                }
                attempt_started = std::time::Instant::now();
                if crate::ax::bindings::app_window_id_of_pid_with_readiness(pid, readiness_deadline)
                    .is_some()
                {
                    break;
                }
            }
        } else if let Some(app) = list_running_apps().into_iter().find(|app| app.pid == pid) {
            let app_ref = app
                .bundle_id
                .clone()
                .or(app.launch_path)
                .unwrap_or(app.name);
            let config = nsworkspace::OpenConfig {
                activates: false,
                reopens_running_application: true,
                apple_event_bundle_id: app.bundle_id,
                ..Default::default()
            };
            if nsworkspace::open_application(&app_ref, &config).is_ok() {
                let deadline = std::time::Instant::now() + Duration::from_millis(400);
                while crate::ax::bindings::app_window_id_of_pid_with_readiness(
                    pid,
                    readiness_deadline,
                )
                .is_none()
                    && std::time::Instant::now() < deadline
                {
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        }
    }
    let result = body();
    result
}

/// Return the bundle identifier of the running process for `pid`, via
/// `NSRunningApplication.runningApplicationWithProcessIdentifier(pid)?.bundleIdentifier`.
///
/// Returns `None` when:
/// - the pid is unknown to NSWorkspace (non-AppKit processes, e.g. raw
///   command-line tools)
/// - the running app exposes no bundle id (rare: unbundled `.app`-less
///   processes).
///
/// Used by [`crate::terminal::is_terminal_pid`] to route `type_text` past
/// the AX path when the target window belongs to a terminal emulator.
///
/// 実行中のプロセス `pid` のバンドル識別子を
/// `NSRunningApplication.runningApplicationWithProcessIdentifier(pid)?.bundleIdentifier` で取得して返す。
///
/// 次の場合に `None` を返す。
/// - PID を NSWorkspace が認識していない。
/// たとえば AppKit を使わない単体のコマンドラインツール。
/// - 実行中のアプリがバンドル ID を公開していない。
/// まれに `.app` バンドルを持たないプロセスが該当する。
///
/// [`crate::terminal::is_terminal_pid`] が、対象ウィンドウが端末エミュレーターに
/// 属する場合に `type_text` の処理を AX 以外の経路に振り分けるために使う。
pub fn bundle_id_for_pid(pid: i32) -> Option<String> {
    use objc2_app_kit::NSRunningApplication;
    unsafe {
        let app = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)?;
        let ns = app.bundleIdentifier()?;
        Some(ns.to_string())
    }
}

/// Return the localized application name for a running process by PID.
/// Uses `ps -p {pid} -o comm=` which gives the command name without path.
/// Returns `None` if the PID is unknown or the command fails.
///
/// PID を指定して実行中のプロセスのローカライズされたアプリ名を返す。パスを除いたコマンド名を
/// 得るために `ps -p {pid} -o comm=` を使う。未知の PID やコマンド失敗時は `None`。
pub fn get_app_name_for_pid(pid: i32) -> Option<String> {
    let out = Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .output()
        .ok()?;
    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if raw.is_empty() {
        return None;
    }
    // Strip path prefix: "/Applications/Safari.app/Contents/MacOS/Safari" → "Safari"
    // ファイルパスからディレクトリ部分を除き、Safari のような実行ファイル名だけを返す。
    Some(
        std::path::Path::new(&raw)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&raw)
            .to_string(),
    )
}

/// Format the app list in the same text style as packages/cua-driver.
///
/// packages/cua-driver と同じテキスト形式でアプリ一覧を整形する。
pub fn format_app_list(apps: &[AppInfo]) -> String {
    let running: Vec<&AppInfo> = apps.iter().filter(|a| a.running).collect();
    let total = apps.len();
    // Match Swift `ListAppsTool.swift` `summary(_:)` text format 1:1.
    // Swift の `ListAppsTool.swift` の `summary(_:)` とテキスト形式を厳密に合わせる。
    let mut lines = vec![format!(
        "✅ Found {} app(s): {} running, {} installed-not-running.",
        total,
        running.len(),
        total - running.len()
    )];
    for app in &running {
        let bundle = app
            .bundle_id
            .as_deref()
            .map(|b| format!(" [{b}]"))
            .unwrap_or_default();
        lines.push(format!("- {} (pid {}){}", app.name, app.pid, bundle));
    }
    lines.join("\n")
}

// 【補足】単体テスト。一覧の統合ルール、plist の読み取り、Finder 特別経路の判定、
// 自前実装の日時フォーマット（境界値・閏年・年またぎ・1970 年以前）を検証する。
#[cfg(test)]
mod tests {
    use super::{
        finder_folder_handoff, merge_app_lists, read_app_plist, unix_secs_to_rfc3339, AppInfo,
    };

    // 【補足】同じバンドル ID のコピーが複数あっても、パス単位で照合されること。
    // インストール済みフォルダにあるバックグラウンドアプリ（PID 41, 42）は残り、
    // 未インストール場所のヘルパー（PID 9）は除外され、未起動の Copy.app だけが末尾に追加される。
    #[test]
    fn installed_background_apps_keep_all_live_pids_without_matching_other_bundle_copies() {
        let app = |pid: i32, path: &str| AppInfo {
            name: "Fixture".to_owned(),
            pid,
            bundle_id: Some("test.shared.bundle".to_owned()),
            running: pid > 0,
            active: pid == 42,
            launch_path: Some(path.to_owned()),
            kind: Some("desktop".to_owned()),
            last_used: (pid == 0).then(|| "2026-10-18T00:00:00Z".to_owned()),
        };
        let merged = merge_app_lists(
            vec![app(31, "/Apps/Editor.app")],
            Vec::new(),
            vec![
                app(41, "/Apps/Proxy.app"),
                app(42, "/Apps/Proxy.app"),
                app(9, "/Uninstalled/Helper.app"),
            ],
            vec![
                app(0, "/Apps/Editor.app"),
                app(0, "/Apps/Proxy.app"),
                app(0, "/Apps/Copy.app"),
            ],
        );
        assert_eq!(merged.len(), 4);
        assert_eq!(
            merged.iter().map(|app| app.pid).collect::<Vec<_>>(),
            [31, 41, 42, 0]
        );
        assert!(merged[..3].iter().all(|app| app.running));
        assert!(merged.iter().all(|app| app.last_used.is_some()));
        assert!(merged[2].active);
        assert!(!merged[3].running);
        assert_eq!(merged[3].launch_path.as_deref(), Some("/Apps/Copy.app"));
    }

    // 【補足】アクセサリーアプリはインストール場所に関係なく残り、バックグラウンドの
    // 未インストールヘルパーは除外されること。
    #[test]
    fn uninstalled_accessories_keep_live_bundle_identity() {
        let app = |pid, path: &str, bundle_id: &str| AppInfo {
            name: "Menu App".to_owned(),
            pid,
            bundle_id: Some(bundle_id.to_owned()),
            running: true,
            active: false,
            launch_path: Some(path.to_owned()),
            kind: Some("desktop".to_owned()),
            last_used: None,
        };
        let merged = merge_app_lists(
            Vec::new(),
            vec![app(4242, "/Task/reference/app/Menu.app", "test.menu")],
            vec![app(9, "/Uninstalled/Helper.app", "test.helper")],
            Vec::new(),
        );
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].pid, 4242);
        assert_eq!(merged[0].bundle_id.as_deref(), Some("test.menu"));
        assert!(merged[0].running);
        assert!(merged[0].last_used.is_none());
    }

    // 【補足】XML 版とバイナリ版の両方の plist で、名前の代替順と空白除去が効くこと、
    // 壊れた・型が違う plist では None になることを一時ディレクトリ上で確認する。
    #[test]
    fn plist_reader_supports_xml_binary_fallbacks_and_invalid_metadata() {
        use core_foundation::{
            data::CFData,
            propertylist::{
                create_data, create_with_data, kCFPropertyListBinaryFormat_v1_0,
                kCFPropertyListImmutable, CFPropertyList,
            },
        };
        let root = std::env::temp_dir().join(format!("cua-plist-{}", uuid::Uuid::new_v4()));
        let path = root.join("Fallback.app/Contents/Info.plist");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        for (fields, expected) in [
            ("<key>CFBundleDisplayName</key><string> 名称 </string><key>CFBundleName</key><string>Ignored</string>", Some("名称")),
            ("<key>CFBundleDisplayName</key><string> </string><key>CFBundleName</key><string> Name </string>", Some("Name")),
            ("", Some("Fallback")),
        ] {
            let xml = format!("<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string> test.app </string>{fields}</dict></plist>");
            let (raw, _) = create_with_data(CFData::from_buffer(xml.as_bytes()), kCFPropertyListImmutable).unwrap();
            let plist = unsafe { CFPropertyList::wrap_under_create_rule(raw) };
            let binary = create_data(plist.as_CFTypeRef(), kCFPropertyListBinaryFormat_v1_0).unwrap();
            for bytes in [xml.as_bytes(), binary.bytes()] {
                std::fs::write(&path, bytes).unwrap();
                let app = read_app_plist(&path).unwrap();
                assert_eq!(Some(app.name.as_str()), expected);
                assert_eq!(app.bundle_id.as_deref(), Some("test.app"));
                assert!(!app.running);
            }
        }
        for invalid in [
            "garbage",
            "<plist><array/></plist>",
            "<plist><dict/></plist>",
            "<plist><dict><key>CFBundleIdentifier</key><integer>1</integer></dict></plist>",
        ] {
            std::fs::write(&path, invalid).unwrap();
            assert!(read_app_plist(&path).is_none());
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    // 【補足】Finder ＋実在フォルダの組み合わせだけが特別経路になり、他アプリや URL では使われないこと。
    #[test]
    fn finder_folder_handoff_is_narrowly_selected() {
        let folder = std::env::temp_dir().to_string_lossy().into_owned();

        assert!(finder_folder_handoff("com.apple.finder", &[folder.clone()]));
        assert!(!finder_folder_handoff("com.apple.TextEdit", &[folder]));
        assert!(!finder_folder_handoff(
            "com.apple.finder",
            &["https://example.com".to_owned()]
        ));
    }

    // 【補足】以下の rfc3339_* は unix_secs_to_rfc3339 の境界値テスト。
    #[test]
    fn rfc3339_epoch() {
        assert_eq!(unix_secs_to_rfc3339(0), "1970-01-01T00:00:00Z");
    }

    #[test]
    fn rfc3339_negative_pre_epoch() {
        // 1969-12-31T23:59:59Z = epoch - 1 second.
        // 1969-12-31T23:59:59Z はエポックの1秒前。
        assert_eq!(unix_secs_to_rfc3339(-1), "1969-12-31T23:59:59Z");
        // 1969-01-01T00:00:00Z = epoch - 365 days.
        // 1969-01-01T00:00:00Z はエポックの365日前。
        assert_eq!(unix_secs_to_rfc3339(-365 * 86_400), "1969-01-01T00:00:00Z");
    }

    #[test]
    fn rfc3339_leap_day_in_leap_year() {
        // 2020-02-29T12:00:00Z. Days from 1970-01-01:
        //   50 years * 365 + 13 leap days (1972..=2020 inclusive of 13) - 1
        //   (Feb 29 is the 60th day of 2020, so 59 prior days in 2020).
        // Use the known timestamp instead of recomputing.
        // `date -d "2020-02-29T12:00:00Z" +%s` = 1582977600.
        // 2020-02-29T12:00:00Z の例。1970-01-01 から年ごとの 50 × 365 日と、
        // 1972～2020 年の閏日13日を数える。2月29日は2020年の60日目で、
        // その前に59日があることを踏まえて1日を引く。テストでは再計算せず、
        // 既知の `date -d "2020-02-29T12:00:00Z" +%s` の結果 1582977600 を使う。
        assert_eq!(unix_secs_to_rfc3339(1_582_977_600), "2020-02-29T12:00:00Z");
    }

    #[test]
    fn rfc3339_feb_28_non_leap_year() {
        // 2019-02-28T00:00:00Z → 1551312000.
        // 2019-02-28T00:00:00Z は 1551312000 秒。
        assert_eq!(unix_secs_to_rfc3339(1_551_312_000), "2019-02-28T00:00:00Z");
        // The very next second is Mar 1, not Feb 29.
        // その次の秒は2月29日ではなく3月1日になる。
        assert_eq!(
            unix_secs_to_rfc3339(1_551_312_000 + 86_400),
            "2019-03-01T00:00:00Z"
        );
    }

    #[test]
    fn rfc3339_end_of_year_wrap() {
        // 2023-12-31T23:59:59Z = 1704067199; +1 second wraps to 2024-01-01.
        // 2023-12-31T23:59:59Z は 1704067199 秒で、1秒後は 2024-01-01 になる。
        assert_eq!(unix_secs_to_rfc3339(1_704_067_199), "2023-12-31T23:59:59Z");
        assert_eq!(unix_secs_to_rfc3339(1_704_067_200), "2024-01-01T00:00:00Z");
    }

    #[test]
    fn rfc3339_recent_arbitrary_timestamp() {
        // 2024-06-15T13:45:30Z → 1718459130.
        // 2024-06-15T13:45:30Z は 1718459130 秒。
        assert_eq!(unix_secs_to_rfc3339(1_718_459_130), "2024-06-15T13:45:30Z");
    }

    #[test]
    fn rfc3339_known_pre_2000_timestamp() {
        // 1990-07-04T15:30:00Z → 647105400.
        // 1990-07-04T15:30:00Z は 647105400 秒（2000 年より前の例）。
        assert_eq!(unix_secs_to_rfc3339(647_105_400), "1990-07-04T15:30:00Z");
    }
}
