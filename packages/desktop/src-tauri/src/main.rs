#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// 【補足】このファイルの役割: Qwen Code デスクトップアプリ（Tauri 2 製、旧 Electron 版の後継）の
// Rust 側エントリポイント。メインウィンドウ（WebView）を作り、同梱の Node.js ランタイムで
// `qwen serve` デーモンを起動して（runtime.rs の DesktopRuntime）、その Web Shell を WebView に表示する。
// - 起動直後やエラー時は bootstrap/index.html（起動画面、bootstrap/bootstrap.js）を表示し、
//   そこから #[tauri::command] の各コマンド（choose_workspace / restart_runtime など）を invoke で呼ぶ。
// - ウィンドウ位置・サイズ・ズーム倍率・ワークスペースは desktop_state.rs の SettingsStore で永続化する。
// - ナビゲーション先を起動画面とデーモンのオリジン（127.0.0.1）に制限するなど、WebView のセキュリティ境界もここで管理する。
// - 先頭の #![cfg_attr(...)] はリリースビルドの Windows でコンソール窓を出さないための属性（クレート全体に効く内部属性）。
// テストは末尾の mod tests にあり、`npm test`（cargo test）で実行される。

mod desktop_state;
mod runtime;

use command_group::GroupChild;
use desktop_state::{default_window_size, restore_window, zoom_after, SettingsStore, DEFAULT_ZOOM};
use runtime::{resolve_workspace, stop_runtime_handle, DesktopRuntime};
use serde::{Deserialize, Serialize};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewWindowBuilder};
use tauri::{
    AppHandle, Emitter, Listener, Manager, RunEvent, State, WebviewUrl, WebviewWindow,
    WindowEvent,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};
use url::Url;

// 【補足】起動画面（アプリ同梱の静的ページ）のオリジン。Tauri は OS ごとにカスタムスキームの表し方が違い、
// Windows の WebView2 では http://tauri.localhost、それ以外では tauri://localhost になる。
// #[cfg(...)] は Java にはない条件付きコンパイルで、対象 OS 向けのどちらか一方だけがビルドされる。
#[cfg(target_os = "windows")]
const BOOTSTRAP_URL: &str = "http://tauri.localhost"; // 【補足】Windows 用の起動画面 URL
#[cfg(not(target_os = "windows"))]
const BOOTSTRAP_URL: &str = "tauri://localhost"; // 【補足】macOS / Linux 用の起動画面 URL
// 【補足】macOS でフルスクリーン中にウィンドウを閉じた場合の「解除後に隠す」処理の状態。
// PENDING は隠す予約があるか、GENERATION は予約の世代番号で、古い予約が後から実行されるのを防ぐ。
// static + Atomic* はスレッド間で共有できるロック不要のグローバル変数（Java の AtomicBoolean に相当）。
#[cfg(target_os = "macos")]
static FULLSCREEN_HIDE_PENDING: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "macos")]
static FULLSCREEN_HIDE_GENERATION: AtomicU64 = AtomicU64::new(0);
// Keep the default first-launch workspace aligned with the Electron shell's
// getDefaultConversationWorkspacePath(), in the removed Electron package's
// packages/shared/src/config/storage.ts (PR 9085): ~/Documents/Qwen,
// relocatable through QWEN_DEFAULT_WORKSPACE_DIR (see default_workspace).
// 初回のワークスペースは旧 Electron 版の getDefaultConversationWorkspacePath()
// （旧 packages/shared/src/config/storage.ts、PR 9085）と同じ ~/Documents/Qwen にする。
// QWEN_DEFAULT_WORKSPACE_DIR で変更できる（default_workspace を参照）。
const DEFAULT_WORKSPACE_DIRECTORY: &str = "Qwen";
const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(3);
// Managed deployments pin the app version and apply updates themselves; this
// is their hard off-switch for the startup update check (#12575).
// 管理者がバージョンを固定して更新を配布する環境では、この設定で起動時の更新確認を完全に無効化する（#12575）。
const DISABLE_UPDATES_ENV: &str = "QWEN_DESKTOP_DISABLE_UPDATES";
// The webview engines expose no zoom UI, and the daemon-served Web Shell has
// no zoom setting of its own, so the shortcuts are captured in the page and
// handed to the shell, which owns and persists the factor. Tauri's own
// zoom_hotkeys_enabled polyfill is deliberately not used: it tracks the level
// in page-local state that resets on every document load and cannot be seeded
// with the persisted value.
// WebView とデーモン配信の Web Shell には倍率を操作する UI がないため、ページがショートカットを受け取り、
// 倍率を管理・保存するシェルに渡す。Tauri の zoom_hotkeys_enabled はページの読み込みごとに倍率をリセットし、
// 保存値で初期化できないためここでは使わない。
//
// 【補足】この文字列は WebView の各文書に注入される JavaScript（initialization_script で setup_app から登録）。
// 文字列の中身は実行時の値なので、中の英語コメントの訳はここに書く:
// - 「A trackpad pinch ...」: トラックパッドのピンチ操作は deltaY の小さい ctrlKey 付き wheel イベントが
//   連続して届き、マウスホイールは 1 ノッチで大きな値が 1 回届く。差分を累積し、1 ノッチ分の移動で
//   1 段階ズームさせる。イベントごとに 1 段階動かすと、軽いピンチでも上限まで振り切って保存されてしまう。
// - 「A horizontal swipe ...」: 横スワイプは deltaY を持たないので、そのイベントとスクロールには手を出さない。
// - 「The gesture is ours ...」: ズームと判定した最初のイベントから、そのジェスチャー全体をシェルが扱う。
//   preventDefault はネイティブのスクロールを止めるだけなので、stopPropagation もしないとページ側の
//   wheel ハンドラーが実際には起きないスクロールとして解釈し、トランスクリプトの選択やアンカーを外したり
//   履歴を読み込んだりしてしまう。対象外の操作は前の早期 return で抜けるので、そのまま伝播する。
// 【補足】Ctrl/Cmd + '-' / '=' / '+' / '0' とピンチを捕捉し、change_zoom コマンドを invoke する。
// iframe（window.self !== window.top）では何もしない。
const ZOOM_HOTKEY_SCRIPT: &str = r#"
(() => {
  if (window.self !== window.top) return;
  const send = (action) => {
    window.__TAURI__?.core?.invoke('change_zoom', { action })?.catch(() => {});
  };
  const zoomFor = (key) => {
    if (key === '-') return 'out';
    if (key === '=' || key === '+') return 'in';
    if (key === '0') return 'reset';
    return undefined;
  };
  window.addEventListener(
    'keydown',
    (event) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const action = zoomFor(event.key);
      if (!action) return;
      event.preventDefault();
      send(action);
    },
    true,
  );
  // A trackpad pinch reaches the page as a burst of ctrlKey wheel events whose
  // per-event deltaY is small, while a mouse notch arrives as a single large
  // one. Accumulate the deltas so one zoom step corresponds to one notch worth
  // of movement instead of one step per event: a gentle pinch would otherwise
  // sweep the factor to the clamp and persist it.
  const WHEEL_ZOOM_THRESHOLD = 60;
  let wheelDelta = 0;
  window.addEventListener(
    'wheel',
    (event) => {
      if (!event.ctrlKey || event.shiftKey) {
        wheelDelta = 0;
        return;
      }
      // A horizontal swipe carries no deltaY: leave it and its scroll alone.
      if (event.deltaY === 0) return;
      wheelDelta += event.deltaY;
      // The gesture is ours from its first owned event, not only from the one
      // that commits a step. preventDefault just cancels the native scroll, so
      // without this the page's own wheel consumers still read the pinch - and
      // every sub-threshold accumulation event inside it - as a scroll that
      // provably will not happen: they drop the transcript selection and
      // anchor, and page older/newer history in. Both unowned early returns
      // sit above this, so a gesture the shell does not zoom on keeps
      // propagating untouched.
      event.preventDefault();
      event.stopPropagation();
      if (Math.abs(wheelDelta) < WHEEL_ZOOM_THRESHOLD) return;
      send(wheelDelta < 0 ? 'in' : 'out');
      wheelDelta = 0;
    },
    { capture: true, passive: false },
  );
})();
"#;
// 【補足】macOS ではタイトルバーをコンテンツに重ねる（TitleBarStyle::Overlay）ため、
// ページ側がこのフラグを見てタイトルバー代わりのドラッグ領域を出す
// （bootstrap/bootstrap.js の #macos-titlebar-drag-region、packages/web-shell/client/main.tsx が参照）。
#[cfg(target_os = "macos")]
const MACOS_TITLEBAR_INIT_SCRIPT: &str = "window.__QWEN_CODE_MACOS_TITLEBAR__ = true;";

// 【補足】bootstrap_state コマンドが起動画面（bootstrap/bootstrap.js）へ返す状態。
// #[derive(Serialize)] + rename_all = "camelCase" で desktopVersion のような JSON キーに変換される
// （Java の Jackson のアノテーションに近い）。status は "ready" / "starting" / "idle" のいずれか。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BootstrapState {
    desktop_version: String,
    status: &'static str,
    workspace: Option<String>,
    error: Option<String>,
}

// The wire names are the strings ZOOM_HOTKEY_SCRIPT sends.
// 通信に使う名前は ZOOM_HOTKEY_SCRIPT が送る文字列と合わせる。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum ZoomAction {
    In,
    Out,
    Reset,
}

// 【補足】runtime.rs の monitor_runtime がデーモン終了時に送る "runtime-process-stopped" イベントのペイロード。
// setup_app のリスナーで受け取り、現在のランタイムの ID と一致するときだけ起動画面に戻す。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeStopped {
    runtime_id: u64,
    status: String,
}

// A runtime that has spawned but may still be inside DesktopRuntime::start's
// startup wait. Shares the child handle with the DesktopRuntime it becomes,
// so a stop during that window kills the in-flight daemon instead of
// orphaning it in its own process group.
// 生成済みで DesktopRuntime::start の起動待ちにある可能性があるランタイム。
// 起動完了後の DesktopRuntime と子プロセスのハンドルを共有し、途中で停止してもデーモンを孤立させない。
struct PendingRuntime {
    generation: u64,
    child: Arc<Mutex<Option<GroupChild>>>,
    stopping: Arc<AtomicBool>,
}

impl PendingRuntime {
    fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        stop_runtime_handle(&self.child);
    }
}

// 【補足】アプリ全体で共有する状態。setup_app で handle.manage() により Tauri に登録し、
// コマンドの引数 State<'_, ApplicationState> や app.state::<ApplicationState>() で取り出す（DI コンテナのシングルトンに近い）。
// - runtime: 起動完了したデーモン / pending_runtime: 起動待ち中のデーモン
// - origin: 表示を許可するデーモンのオリジン（is_allowed_navigation で参照）
// - last_error / last_workspace: 起動画面に表示するエラーと、最後に起動を試みたワークスペース（作成要否フラグ付き）
// - window_dirty: ウィンドウ移動・リサイズ・ズーム変更があったか（spawn_window_state_flusher が保存）
// - start_generation: 起動要求ごとに増える世代番号。古い起動処理の結果を捨てるのに使う
// - starting: 起動中の世代番号（0 なら起動中でない）
struct ApplicationState {
    runtime: Mutex<Option<DesktopRuntime>>,
    pending_runtime: Mutex<Option<PendingRuntime>>,
    settings: SettingsStore,
    log_path: PathBuf,
    origin: Arc<Mutex<Option<Url>>>,
    last_error: Mutex<Option<String>>,
    last_workspace: Mutex<Option<(PathBuf, bool)>>,
    window_dirty: AtomicBool,
    start_generation: AtomicU64,
    starting: AtomicU64,
}

// 【補足】アプリのエントリポイント。処理の流れ:
// 1. tauri::Builder にプラグイン（多重起動防止、ダイアログ、外部オープン、自動更新）と
//    JS から invoke できるコマンド一覧（generate_handler!）を登録し、setup_app を初期化処理に指定する。
// 2. build() でアプリを構築し、run() のクロージャでイベントループのイベントを処理する。
//    - ウィンドウの移動・リサイズ: window_dirty を立てる（保存は spawn_window_state_flusher が 300ms 周期で行う）
//    - 閉じる要求: 状態を保存。macOS ではアプリを終了せずウィンドウを隠す（Dock から再表示できる）
//    - 終了: 状態を保存し、デーモンを停止する
fn main() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            focus_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            bootstrap_state,
            change_zoom,
            choose_workspace,
            open_logs,
            restart_runtime,
            install_update,
        ])
        .setup(setup_app);

    let app = match builder.build(tauri::generate_context!()) {
        Ok(app) => app,
        Err(error) => {
            eprintln!("Failed to initialize Qwen Code desktop: {error}");
            return;
        }
    };

    app.run(|app_handle, event| match event {
        RunEvent::WindowEvent { label, event, .. } if label == "main" => match event {
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                app_handle
                    .state::<ApplicationState>()
                    .window_dirty
                    .store(true, Ordering::Relaxed);
            }
            #[cfg(target_os = "macos")]
            WindowEvent::Focused(true) => {
                cancel_pending_fullscreen_hide();
            }
            #[cfg(target_os = "macos")]
            WindowEvent::CloseRequested { api, .. } => {
                save_window_state(app_handle);
                api.prevent_close();
                if let Some(window) = app_handle.get_webview_window("main") {
                    if FULLSCREEN_HIDE_PENDING.load(Ordering::Acquire) {
                        return;
                    }
                    // 【補足】フルスクリーン中なら先にフルスクリーンを解除し（【推測】そのまま隠すと空のスペースが残るため）、
                    // 解除アニメーションを待って（2 秒後）から隠す。待機中に再フォーカスされたら
                    // cancel_pending_fullscreen_hide で世代番号を進め、この予約を無効にする。
                    if window.is_fullscreen().unwrap_or(false) {
                        if window.set_fullscreen(false).is_err() {
                            FULLSCREEN_HIDE_PENDING.store(false, Ordering::Release);
                            return;
                        }
                        let hide_generation =
                            FULLSCREEN_HIDE_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
                        FULLSCREEN_HIDE_PENDING.store(true, Ordering::Release);
                        let app = app_handle.clone();
                        let win = window.clone();
                        // ponytail: remove this delay when Tauri exposes fullscreen-exit events.
                        // Tauri がフルスクリーン解除イベントを提供したら、この待機を削除する。
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_secs(2));
                            let _ = app.run_on_main_thread(move || {
                                if take_pending_fullscreen_hide(hide_generation) {
                                    let _ = win.hide();
                                }
                            });
                        });
                    } else {
                        let _ = window.hide();
                    }
                }
            }
            #[cfg(not(target_os = "macos"))]
            WindowEvent::CloseRequested { .. } => save_window_state(app_handle),
            _ => {}
        },
        RunEvent::Exit | RunEvent::ExitRequested { .. } => {
            save_window_state(app_handle);
            stop_runtime(app_handle);
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } if should_restore_main_window(
            has_visible_windows,
            app_handle.get_webview_window("main").is_some_and(|window| {
                !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false)
            }),
        ) =>
        {
            focus_main_window(app_handle)
        }
        _ => {}
    });
}

// 【補足】Tauri の setup フックで 1 回だけ呼ばれる初期化処理:
// 1. 設定（desktop-state.json）を読み込み、ログファイル desktop-runtime.log を空にする
// 2. デーモン終了イベント "runtime-process-stopped" のリスナーを登録する
// 3. メインウィンドウを作成する（ズーム用スクリプト注入、ナビゲーション・新規ウィンドウ・ダウンロードの制限）
// 4. ApplicationState を登録し、初期ワークスペースでランタイムを非同期起動する
// 5. 更新確認とウィンドウ状態の定期保存スレッドを開始する
// 戻り値の Box<dyn std::error::Error> は「任意のエラー型」を表す（Java の throws Exception に近い）。
fn setup_app(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let settings = SettingsStore::load(&handle).map_err(std::io::Error::other)?;
    let window_state = settings.window();
    let zoom = settings.zoom().unwrap_or(DEFAULT_ZOOM);
    let log_path = desktop_log_path(&handle).map_err(std::io::Error::other)?;
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(&log_path, b"");
    // 【補足】origin は ApplicationState と on_navigation のクロージャで共有するため Arc（参照カウント付き共有ポインタ）で包む。
    let origin = Arc::new(Mutex::new(None));
    let navigation_origin = Arc::clone(&origin);
    let runtime_exit_handle = handle.clone();
    handle.listen("runtime-process-stopped", move |event| {
        let Ok(stopped) = serde_json::from_str::<RuntimeStopped>(event.payload()) else {
            return;
        };
        let state = runtime_exit_handle.state::<ApplicationState>();
        if lock(&state.runtime).as_ref().map(DesktopRuntime::id) != Some(stopped.runtime_id) {
            return;
        }
        stop_runtime(&runtime_exit_handle);
        *lock(&state.origin) = None;
        let message = format!("Qwen Code stopped: {}", stopped.status);
        *lock(&state.last_error) = Some(message.clone());
        let _ = navigate_to_bootstrap(&runtime_exit_handle);
        let _ = runtime_exit_handle.emit("runtime-failed", message);
    });
    let (width, height) = default_window_size();

    let window_builder = WebviewWindowBuilder::new(
        &handle,
        "main",
        WebviewUrl::App("index.html".into()),
    )
        .title("Qwen Code")
        .inner_size(width, height)
        .min_inner_size(900.0, 600.0)
        // The native handler swallows OS file drops before the page sees them;
        // Web Shell owns drag-and-drop through HTML5 events.
        // ネイティブのハンドラーは OS からのファイルドロップを先に消費する。Web Shell には HTML5 のドラッグイベントを渡す。
        .disable_drag_drop_handler()
        .initialization_script(ZOOM_HOTKEY_SCRIPT)
        .on_page_load(|webview, payload| {
            // Re-apply on every document: the bootstrap page and the
            // daemon-served Web Shell are separate loads of the same webview.
            // 起動画面とデーモンが配信する Web Shell は同じ WebView で別々に読み込まれるため、各文書に適用し直す。
            if !matches!(payload.event(), PageLoadEvent::Finished) {
                return;
            }
            if let Some(state) = webview.try_state::<ApplicationState>() {
                let _ = webview.set_zoom(state.settings.zoom().unwrap_or(DEFAULT_ZOOM));
            }
        })
        // 【補足】以下はセキュリティ上の制限。ページ遷移は起動画面・デーモンのオリジン・srcdoc のみ許可し、
        // 新規ウィンドウ（target=_blank 等）は安全なスキームなら既定ブラウザで開いてアプリ内では常に拒否する。
        // ダウンロードは、デーモンのページ自身が作った blob: URL のみ許可する。
        .on_navigation(move |url| is_allowed_navigation(url, &navigation_origin))
        .on_new_window(|url, _features| {
            if is_safe_external_url(&url) {
                let _ = open::that_detached(url.as_str());
            }
            NewWindowResponse::Deny
        })
        .on_download(|webview, event| match event {
            DownloadEvent::Requested { url, .. } => webview
                .url()
                .ok()
                .and_then(|current| origin_of(&current).ok())
                .is_some_and(|current_origin| {
                    url.scheme() == "blob"
                        && lock(&webview.app_handle().state::<ApplicationState>().origin)
                            .as_ref()
                            .is_some_and(|runtime_origin| current_origin == *runtime_origin)
                }),
            DownloadEvent::Finished { .. } => true,
            _ => false,
        });
    #[cfg(target_os = "macos")]
    let window_builder = window_builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .initialization_script(MACOS_TITLEBAR_INIT_SCRIPT);
    let window = window_builder.build()?;
    restore_window(&window, window_state.as_ref());
    // Applied before the first document loads; on_page_load re-applies it for
    // every later document, including the daemon-served Web Shell.
    // 初回は文書の読み込み前に適用する。デーモンが配信する Web Shell など後続の文書には on_page_load で適用し直す。
    let _ = window.set_zoom(zoom);

    handle.manage(ApplicationState {
        runtime: Mutex::new(None),
        pending_runtime: Mutex::new(None),
        settings,
        log_path,
        origin,
        last_error: Mutex::new(None),
        last_workspace: Mutex::new(None),
        window_dirty: AtomicBool::new(false),
        start_generation: AtomicU64::new(0),
        starting: AtomicU64::new(0),
    });

    // 【補足】初期ワークスペースが決まればランタイムを別スレッドで起動する。決まらなければ
    // エラーを記録し "runtime-failed" イベントで起動画面に知らせる（起動画面は bootstrap_state でも取得できる）。
    match initial_workspace(&handle) {
        Ok((workspace, create_if_missing)) => {
            start_runtime_async(handle.clone(), workspace, create_if_missing)
        }
        Err(error) => {
            *lock(&handle.state::<ApplicationState>().last_error) = Some(error.clone());
            let _ = handle.emit("runtime-failed", error);
        }
    }
    check_updates_silently(handle.clone());
    spawn_window_state_flusher(handle);
    Ok(())
}

// 【補足】以下の #[tauri::command] 関数は JS から invoke('コマンド名') で呼べる IPC エンドポイント。
// bootstrap_state は起動画面（bootstrap/bootstrap.js）が初期表示時に現在の状態を取得するために呼ぶ。
// 冒頭の require_bootstrap_origin で、起動画面以外（デーモンが配信する Web Shell など）からの呼び出しを拒否する。
#[tauri::command]
fn bootstrap_state(
    webview: WebviewWindow,
    state: State<'_, ApplicationState>,
) -> Result<BootstrapState, String> {
    require_bootstrap_origin(&webview)?;
    let starting = state.starting.load(Ordering::SeqCst) != 0;
    let running = lock(&state.runtime).is_some();
    let workspace = bootstrap_workspace(
        lock(&state.last_workspace).clone(),
        state.settings.workspace(),
    );
    Ok(BootstrapState {
        desktop_version: env!("CARGO_PKG_VERSION").to_string(),
        status: if running {
            "ready"
        } else if starting {
            "starting"
        } else {
            "idle"
        },
        workspace: workspace.map(|path| path.to_string_lossy().into_owned()),
        error: lock(&state.last_error).clone(),
    })
}

// 【補足】起動画面に表示するワークスペースを決める。起動を試みた（または試行中の）ワークスペースを優先し、
// なければ設定ファイルに保存されたものを使う。
fn bootstrap_workspace(
    last_workspace: Option<(PathBuf, bool)>,
    persisted_workspace: Option<PathBuf>,
) -> Option<PathBuf> {
    last_workspace
        .map(|(workspace, _)| workspace)
        .or(persisted_workspace)
}

// Unlike the commands above, this one is reachable from the daemon-served Web
// Shell as well as the bootstrap page: the shortcuts are captured inside
// whichever document currently fills the window. Both origins are listed in
// capabilities/, which is what keeps other pages from reaching it.
// このコマンドは起動画面とデーモンが配信する Web Shell の両方から呼び出す。
// ウィンドウに表示している文書がショートカットを受け取るため、capabilities/ で両オリジンだけを許可している。
#[tauri::command]
fn change_zoom(
    webview: WebviewWindow,
    state: State<'_, ApplicationState>,
    action: ZoomAction,
) -> Result<(), String> {
    // 【補足】新しい倍率を WebView に適用し、設定はメモリ上で更新するだけにして window_dirty を立てる。
    // ファイルへの書き込みは spawn_window_state_flusher がまとめて行う（stage_zoom の説明を参照）。
    let current = state.settings.zoom().unwrap_or(DEFAULT_ZOOM);
    let zoom = match action {
        ZoomAction::In => zoom_after(current, 1),
        ZoomAction::Out => zoom_after(current, -1),
        ZoomAction::Reset => DEFAULT_ZOOM,
    };
    webview
        .set_zoom(zoom)
        .map_err(|error| format!("Failed to set zoom: {error}"))?;
    state.settings.stage_zoom(zoom);
    state.window_dirty.store(true, Ordering::Relaxed);
    Ok(())
}

// 【補足】起動画面の「ワークスペースを選択」から呼ばれる。フォルダー選択ダイアログはブロッキング API なので
// spawn_blocking で別スレッドに逃がし、.await で結果を待つ。キャンセル時は Ok(None)、選択されたら
// そのフォルダーでランタイムを起動し直し、パスを返す。
#[tauri::command]
async fn choose_workspace(
    webview: WebviewWindow,
    app: AppHandle,
) -> Result<Option<String>, String> {
    require_bootstrap_origin(&webview)?;
    let folder = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || {
            app.dialog()
                .file()
                .set_title("Choose a Qwen Code workspace")
                .blocking_pick_folder()
        }
    })
    .await
    .map_err(|error| format!("Failed to show workspace picker: {error}"))?;
    let Some(folder) = folder else {
        return Ok(None);
    };
    let workspace = folder
        .into_path()
        .map_err(|error| format!("Failed to read selected workspace: {error}"))?;
    start_runtime_async(app, workspace.clone(), false);
    Ok(Some(workspace.to_string_lossy().into_owned()))
}

// 【補足】起動画面の「再試行」から呼ばれる。最後に試したワークスペースがあればそれで、なければ初期ワークスペースで起動し直す。
#[tauri::command]
fn restart_runtime(webview: WebviewWindow, app: AppHandle) -> Result<(), String> {
    require_bootstrap_origin(&webview)?;
    let last_workspace = lock(&app.state::<ApplicationState>().last_workspace).clone();
    let (workspace, create_if_missing) = match last_workspace {
        Some(workspace) => workspace,
        None => initial_workspace(&app)?,
    };
    start_runtime_async(app, workspace, create_if_missing);
    Ok(())
}

// 【補足】起動画面の「ログを開く」から呼ばれる。デーモンの出力を記録した desktop-runtime.log を
// OS の既定アプリで開く（ファイルが無ければ空ファイルを作ってから開く）。
#[tauri::command]
fn open_logs(
    webview: WebviewWindow,
    state: State<'_, ApplicationState>,
) -> Result<(), String> {
    require_bootstrap_origin(&webview)?;
    if let Some(parent) = state.log_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create desktop log directory: {error}"))?;
    }
    if !state.log_path.exists() {
        fs::write(&state.log_path, b"")
            .map_err(|error| format!("Failed to create desktop log: {error}"))?;
    }
    open::that_detached(&state.log_path)
        .map_err(|error| format!("Failed to open desktop logs: {error}"))
}

// 【補足】起動画面の「更新」ボタンから呼ばれる。更新を再確認し、確認ダイアログで承認されたら
// ダウンロード・インストールしてアプリを再起動する（tauri_plugin_updater を利用）。
#[tauri::command]
async fn install_update(webview: WebviewWindow, app: AppHandle) -> Result<(), String> {
    require_bootstrap_origin(&webview)?;
    let update = check_for_update(&app)
        .await?
        .ok_or_else(|| "No desktop update is available.".to_string())?;
    let version = update.version.clone();
    let confirmed = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || {
            app.dialog()
                .message(format!(
                    "Install Qwen Code Desktop {version} and restart now?"
                ))
                .title("Qwen Code update")
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Install and restart".to_string(),
                    "Cancel".to_string(),
                ))
                .blocking_show()
        }
    })
    .await
    .map_err(|error| format!("Failed to show update confirmation: {error}"))?;
    if !confirmed {
        return Ok(());
    }
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|error| format!("Failed to install update: {error}"))?;
    app.request_restart();
    Ok(())
}

// 【補足】ランタイム（qwen serve デーモン）を別スレッドで起動し、成功したら WebView を Web Shell へ遷移させる。
// setup_app / choose_workspace / restart_runtime から呼ばれる。手順:
// 1. 既存のランタイムを止め、世代番号 generation を採番して starting に記録し、"runtime-starting" を通知する
// 2. spawn_blocking のスレッドで、必要ならワークスペースを作成し、正規化して設定に保存する
// 3. DesktopRuntime::start でデーモンを起動する。プロセス生成直後のコールバックで PendingRuntime を登録し、
//    起動待ちの間に停止要求が来ても止められるようにする
// 4. 起動後、オリジン（127.0.0.1 限定）を記録し、トークン付き URL へ navigate する
// 5. runtime に保存して "runtime-ready" を通知する
// 各段階で start_generation が変わっていたら（より新しい起動要求や停止が来た）、自分の結果を破棄して止める。
// これにより、素早く連続して起動し直しても古いデーモンが残ったり、古い結果で上書きしたりしない。
fn start_runtime_async(app: AppHandle, workspace: PathBuf, create_if_missing: bool) {
    stop_runtime(&app);
    let generation = {
        let state = app.state::<ApplicationState>();
        *lock(&state.last_workspace) = Some((workspace.clone(), create_if_missing));
        let generation = state.start_generation.fetch_add(1, Ordering::SeqCst) + 1;
        state.starting.store(generation, Ordering::SeqCst);
        generation
    };
    *lock(&app.state::<ApplicationState>().last_error) = None;
    let _ = app.emit("runtime-starting", workspace.to_string_lossy().into_owned());
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<ApplicationState>();
        // Creating the default workspace touches ~/Documents, which can raise
        // the macOS TCC prompt, so it runs here (off the main thread) instead
        // of during setup.
        // 既定のワークスペースを作成すると ~/Documents へのアクセスで macOS の TCC 確認が出ることがある。
        // セットアップ時を避け、ここでメインスレッドの外から作成する。
        if create_if_missing {
            if let Err(error) = ensure_workspace_dir(&workspace) {
                emit_runtime_failure(&app, generation, error);
                return;
            }
        }
        let canonical = match resolve_workspace(&workspace) {
            Ok(path) => path,
            Err(error) => {
                emit_runtime_failure(&app, generation, error);
                return;
            }
        };
        if let Err(error) = state.settings.set_workspace(canonical.clone()) {
            emit_runtime_failure(&app, generation, error);
            return;
        }
        let registered = app.clone();
        match DesktopRuntime::start(&app, &canonical, &state.log_path, move |child, stopping| {
            let state = registered.state::<ApplicationState>();
            let pending = PendingRuntime {
                generation,
                child,
                stopping,
            };
            let mut slot = lock(&state.pending_runtime);
            if state.start_generation.load(Ordering::SeqCst) == generation {
                *slot = Some(pending);
            } else {
                drop(slot);
                pending.stop();
            }
        }) {
            Ok(runtime) => {
                if state.start_generation.load(Ordering::SeqCst) != generation {
                    runtime.stop();
                    clear_pending_runtime(&state, generation);
                    return;
                }
                let origin = match origin_of(runtime.base_url()) {
                    Ok(origin) => origin,
                    Err(error) => {
                        runtime.stop();
                        clear_pending_runtime(&state, generation);
                        emit_runtime_failure(&app, generation, error);
                        return;
                    }
                };
                *lock(&state.origin) = Some(origin);
                let Some(window) = app.get_webview_window("main") else {
                    runtime.stop();
                    clear_pending_runtime(&state, generation);
                    emit_runtime_failure(
                        &app,
                        generation,
                        "Desktop window is unavailable.".to_string(),
                    );
                    return;
                };
                if let Err(error) = window.navigate(runtime.authenticated_web_url()) {
                    runtime.stop();
                    clear_pending_runtime(&state, generation);
                    emit_runtime_failure(
                        &app,
                        generation,
                        format!("Failed to authenticate and load Web Shell: {error}"),
                    );
                    return;
                }
                // 【補足】ロックを取ってから世代を再確認し、確認と保存の間に stop_runtime が割り込まないようにする。
                let mut runtime_slot = lock(&state.runtime);
                if state.start_generation.load(Ordering::SeqCst) != generation {
                    drop(runtime_slot);
                    runtime.stop();
                    clear_pending_runtime(&state, generation);
                    return;
                }
                *runtime_slot = Some(runtime);
                drop(runtime_slot);
                clear_pending_runtime(&state, generation);
                if state
                    .starting
                    .compare_exchange(generation, 0, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
                {
                    let _ = app.emit("runtime-ready", canonical.to_string_lossy().into_owned());
                }
            }
            Err(error) => {
                clear_pending_runtime(&state, generation);
                emit_runtime_failure(&app, generation, error);
            }
        }
    });
}

// 【補足】起動失敗を通知する。古い世代の失敗は無視し、最新の起動要求の失敗だけを
// last_error に記録して起動画面へ戻し、"runtime-failed" イベントを送る。
fn emit_runtime_failure(app: &AppHandle, generation: u64, error: String) {
    let state = app.state::<ApplicationState>();
    if state.start_generation.load(Ordering::SeqCst) != generation {
        return;
    }
    state
        .starting
        .compare_exchange(generation, 0, Ordering::SeqCst, Ordering::SeqCst)
        .ok();
    *lock(&state.origin) = None;
    *lock(&state.last_error) = Some(error.clone());
    let _ = navigate_to_bootstrap(app);
    let _ = app.emit("runtime-failed", error);
}

// 【補足】稼働中・起動待ちのランタイムをすべて止める。世代番号を進めるので、
// 実行中の start_runtime_async は以降の確認で自分が古いと判断して処理を打ち切る。
// アプリ終了時（main の RunEvent::Exit）やデーモン異常終了時、新しい起動の前に呼ばれる。
fn stop_runtime(app: &AppHandle) {
    let state = app.state::<ApplicationState>();
    state.start_generation.fetch_add(1, Ordering::SeqCst);
    state.starting.store(0, Ordering::SeqCst);
    let runtime = lock(&state.runtime).take();
    if let Some(runtime) = runtime {
        runtime.stop();
    }
    // Kill any daemon still inside DesktopRuntime::start's startup wait.
    // Shares the child handle with a live runtime, so the take() inside
    // stop_runtime_handle keeps this idempotent.
    // DesktopRuntime::start で起動待ちのデーモンも停止する。稼働中のランタイムと同じ子プロセスのハンドルを使い、
    // stop_runtime_handle 内の take() で二重停止を防ぐ。
    let pending = lock(&state.pending_runtime).take();
    if let Some(pending) = pending {
        pending.stop();
    }
}

// 【補足】起動待ちスロットが自分の世代のものなら空にする（新しい世代の登録は消さない）。
fn clear_pending_runtime(state: &ApplicationState, generation: u64) {
    let mut pending = lock(&state.pending_runtime);
    if pending.as_ref().map(|runtime| runtime.generation) == Some(generation) {
        pending.take();
    }
}

// Resolves the initial workspace and whether it is the derived first-launch
// default that must be created before starting the runtime. Path resolution
// only: directory creation happens off the main thread in start_runtime_async
// because the first touch of ~/Documents can trigger the macOS TCC prompt.
// 初期ワークスペースのパスと、起動前に作成が必要な初回既定値かを返す。
// ~/Documents に初めて触れると macOS の TCC 確認が出るため、ディレクトリは start_runtime_async でメインスレッドの外から作成する。
// 【補足】優先順位: 環境変数 QWEN_DESKTOP_WORKSPACE → 保存済みのワークスペース → 既定（~/Documents/Qwen）。
// 戻り値の bool が true のときだけ、起動前にディレクトリを作成する。
fn initial_workspace(app: &AppHandle) -> Result<(PathBuf, bool), String> {
    if let Some(workspace) = std::env::var_os("QWEN_DESKTOP_WORKSPACE") {
        return Ok((PathBuf::from(workspace), false));
    }
    if let Some(workspace) = app.state::<ApplicationState>().settings.workspace() {
        return Ok((workspace, false));
    }
    default_workspace(app)
}

fn default_workspace(app: &AppHandle) -> Result<(PathBuf, bool), String> {
    // Matches the Electron shell, where an empty override falls back to the
    // ~/Documents/Qwen default.
    // Electron 版と同じく、空の上書き値には既定の ~/Documents/Qwen を使う。
    let override_dir =
        default_workspace_override_dir(std::env::var_os("QWEN_DEFAULT_WORKSPACE_DIR"));
    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("Failed to resolve the home directory: {error}"))?;
    Ok((
        default_workspace_path(&home, override_dir.as_deref()),
        true,
    ))
}

// An empty override is treated as unset so the ~/Documents/Qwen default wins,
// mirroring the Electron shell's `||` fallback.
// Electron 版の || に合わせ、空の値を未設定とみなして ~/Documents/Qwen を使う。
fn default_workspace_override_dir(value: Option<OsString>) -> Option<PathBuf> {
    value
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
}

fn default_workspace_path(home: &Path, override_dir: Option<&Path>) -> PathBuf {
    match override_dir {
        Some(dir) => dir.to_path_buf(),
        None => home.join("Documents").join(DEFAULT_WORKSPACE_DIRECTORY),
    }
}

// Creates the default workspace directory. Kept separate from path
// resolution so it can run off the main thread and be tested on its own.
// 既定のワークスペースを作成する。メインスレッドの外で実行し、個別にテストできるようパスの解決と分けている。
fn ensure_workspace_dir(workspace: &Path) -> Result<(), String> {
    fs::create_dir_all(workspace).map_err(|error| {
        format!(
            "Failed to create the default workspace {}: {error}",
            workspace.display()
        )
    })
}

fn desktop_log_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_log_dir()
        .map(|path| path.join("desktop-runtime.log"))
        .map_err(|error| format!("Failed to resolve desktop log directory: {error}"))
}

fn save_window_state(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = app
            .state::<ApplicationState>()
            .settings
            .save_window(&window);
    }
}

// 【補足】300ms ごとに window_dirty を確認し、立っていればウィンドウ状態（とステージ済みのズーム）を保存する
// バックグラウンドスレッド。swap(false) で「読み取りとクリア」を不可分に行う。移動・リサイズ・ズームの
// 連続イベントのたびにファイルを書かないための間引き（debounce に近い）。
fn spawn_window_state_flusher(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(300));
        let state = app.state::<ApplicationState>();
        if state.window_dirty.swap(false, Ordering::Relaxed) {
            save_window_state(&app);
        }
    });
}

// 【補足】メインウィンドウを前面に出す。二重起動時（single_instance プラグイン）や macOS の Dock からの再表示で呼ばれる。
fn focus_main_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    cancel_pending_fullscreen_hide();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg(target_os = "macos")]
fn cancel_pending_fullscreen_hide() {
    FULLSCREEN_HIDE_GENERATION.fetch_add(1, Ordering::AcqRel);
    FULLSCREEN_HIDE_PENDING.store(false, Ordering::Release);
}

// 【補足】予約時の世代が最新で、かつ予約が残っている場合だけ true を返して予約を消費する。
// 待機中に cancel_pending_fullscreen_hide が呼ばれていれば世代が変わるので false になる。
#[cfg(target_os = "macos")]
fn take_pending_fullscreen_hide(generation: u64) -> bool {
    FULLSCREEN_HIDE_GENERATION.load(Ordering::Acquire) == generation
        && FULLSCREEN_HIDE_PENDING.swap(false, Ordering::AcqRel)
}

// 【補足】Dock アイコンのクリック（RunEvent::Reopen）でメインウィンドウを再表示すべきかを判定する。
// 表示中のウィンドウが無い、メインウィンドウが隠れている・最小化されている、または隠す予約中なら true。
#[cfg(target_os = "macos")]
fn should_restore_main_window(has_visible_windows: bool, main_needs_restore: bool) -> bool {
    !has_visible_windows || main_needs_restore || FULLSCREEN_HIDE_PENDING.load(Ordering::Relaxed)
}

// 【補足】メインウィンドウを起動画面へ戻す（デーモンの停止・起動失敗時の復旧画面として使う）。
fn navigate_to_bootstrap(app: &AppHandle) -> Result<(), String> {
    let url = Url::parse(BOOTSTRAP_URL)
        .map_err(|error| format!("Failed to construct bootstrap URL: {error}"))?;
    app.get_webview_window("main")
        .ok_or_else(|| "Desktop window is unavailable.".to_string())?
        .navigate(url)
        .map_err(|error| format!("Failed to show desktop recovery page: {error}"))
}

// 【補足】認可チェック。呼び出し元 WebView の現在 URL が起動画面のときだけ Ok を返す。
// デーモンが配信する Web Shell（外部からの入力を表示しうるページ）にワークスペース変更や
// 更新インストールなどの強い操作をさせないための防御。
fn require_bootstrap_origin(webview: &WebviewWindow) -> Result<(), String> {
    let url = webview
        .url()
        .map_err(|error| format!("Failed to read calling webview URL: {error}"))?;
    if is_bootstrap_url(&url) {
        Ok(())
    } else {
        Err("This command is only available from the desktop shell.".to_string())
    }
}

// 【補足】メインウィンドウ内の遷移を許可するかの判定（on_navigation から呼ばれる）。
// 許可するのは 起動画面 / about:srcdoc / 記録済みのデーモンのオリジンと同一オリジン の 3 種類だけ。
fn is_allowed_navigation(url: &Url, origin: &Mutex<Option<Url>>) -> bool {
    is_bootstrap_url(url)
        // Untrusted srcdoc previews in packages/web-shell rely on CSP and
        // sandbox="allow-scripts" without allow-same-origin; keep their origin
        // isolated from the daemon-served shell.
        // packages/web-shell の信頼できない srcdoc プレビューは CSP と sandbox="allow-scripts" を使う。
        // allow-same-origin を付与せず、デーモン配信のシェルとオリジンを分離する。
        || url.as_str() == "about:srcdoc"
        || lock(origin)
            .as_ref()
            .is_some_and(|allowed| is_same_origin(url, allowed))
}

fn is_bootstrap_url(url: &Url) -> bool {
    if url.scheme() == "tauri" && url.host_str() == Some("localhost") {
        return true;
    }
    cfg!(target_os = "windows")
        && matches!(url.scheme(), "http" | "https")
        && url.host_str() == Some("tauri.localhost")
}

// 【補足】URL からパス・クエリ・フラグメントを除いたオリジンを作る。デーモンは必ずループバック
// （http://127.0.0.1）で待ち受ける前提なので、それ以外はエラーにして外部ホストを信頼しない。
fn origin_of(url: &Url) -> Result<Url, String> {
    let mut origin = url.clone();
    origin.set_path("/");
    origin.set_query(None);
    origin.set_fragment(None);
    if origin.scheme() != "http" || origin.host_str() != Some("127.0.0.1") {
        return Err(format!("Refusing non-loopback runtime URL: {origin}"));
    }
    Ok(origin)
}

// 【補足】スキーム・ホスト・ポートがすべて一致すれば同一オリジン（ポート省略時は既定ポートで比較）。
fn is_same_origin(url: &Url, origin: &Url) -> bool {
    url.scheme() == origin.scheme()
        && url.host_str() == origin.host_str()
        && url.port_or_known_default() == origin.port_or_known_default()
}

fn updates_disabled() -> bool {
    updates_disabled_value(std::env::var_os(DISABLE_UPDATES_ENV).as_deref())
}

// 【補足】値がちょうど "1" のときだけ無効化する（"0" や空文字は無効化しない）。テストしやすいよう環境変数の読み取りと分けている。
fn updates_disabled_value(value: Option<&OsStr>) -> bool {
    value == Some(OsStr::new("1"))
}

// 【補足】起動時の自動更新確認（setup_app から呼ばれる）。デバッグビルドや QWEN_DESKTOP_DISABLE_UPDATES=1 では行わない。
// 非同期タスクで更新を確認し、あれば "update-available" を起動画面に通知したうえで確認ダイアログを出す。
// 承認されればインストールして再起動し、失敗したらエラーダイアログを表示する。確認失敗は黙って無視する。
fn check_updates_silently(app: AppHandle) {
    if cfg!(debug_assertions) || updates_disabled() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let Ok(Some(update)) = check_for_update(&app).await else {
            return;
        };
        let _ = app.emit("update-available", update.version.clone());
        let version = update.version.clone();
        let confirmed = tauri::async_runtime::spawn_blocking({
            let app = app.clone();
            let version = version.clone();
            move || {
                app.dialog()
                    .message(format!(
                        "Qwen Code Desktop {version} is available. Install and restart now?"
                    ))
                    .title("Qwen Code update")
                    .kind(MessageDialogKind::Info)
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        "Install and restart".to_string(),
                        "Later".to_string(),
                    ))
                    .blocking_show()
            }
        })
        .await;
        if !matches!(confirmed, Ok(true)) {
            return;
        }
        if let Err(error) = update.download_and_install(|_, _| {}, || {}).await {
            let _ = tauri::async_runtime::spawn_blocking({
                let app = app.clone();
                let version = version.clone();
                move || {
                    app.dialog()
                        .message(format!(
                            "Qwen Code Desktop {version} could not be installed.\n\n{error}\n\nSave your work before quitting. Reinstall Qwen Code if it does not reopen."
                        ))
                        .title("Qwen Code update failed")
                        .kind(MessageDialogKind::Error)
                        .blocking_show()
                }
            })
            .await;
            return;
        }
        app.request_restart();
    });
}

async fn check_for_update(app: &AppHandle) -> Result<Option<Update>, String> {
    app.updater_builder()
        .timeout(UPDATE_CHECK_TIMEOUT)
        .build()
        .map_err(|error| format!("Failed to initialize updater: {error}"))?
        .check()
        .await
        .map_err(|error| format!("Failed to check for updates: {error}"))
}

// 【補足】外部ブラウザで開いてよいスキームの許可リスト。file: や javascript: などは開かない。
fn is_safe_external_url(url: &Url) -> bool {
    matches!(url.scheme(), "https" | "http" | "mailto")
}

// 【補足】Mutex をロックするヘルパー。別スレッドがロック保持中にパニックすると Mutex は「毒された（poisoned）」
// 状態になり lock() が Err を返すが、ここでは中身をそのまま取り出して処理を続ける。
fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

// 【補足】main.rs のユニットテスト。Tauri のウィンドウを使わずに検証できる純粋関数
// （ワークスペース解決、URL・オリジン判定、更新無効化、フルスクリーン隠し予約の状態遷移）を確認する。
// #[cfg(test)] で `cargo test` 時のみコンパイルされる（Java の src/test に相当するが同じファイル内に書く）。
#[cfg(test)]
mod tests {
    #[cfg(target_os = "macos")]
    use super::{
        cancel_pending_fullscreen_hide, should_restore_main_window, take_pending_fullscreen_hide,
        FULLSCREEN_HIDE_GENERATION, FULLSCREEN_HIDE_PENDING,
    };
    use super::{
        bootstrap_workspace, default_workspace_override_dir, default_workspace_path,
        ensure_workspace_dir, is_allowed_navigation, is_bootstrap_url, is_safe_external_url,
        is_same_origin, origin_of, updates_disabled_value, BOOTSTRAP_URL,
    };
    use std::ffi::{OsStr, OsString};
    use std::fs;
    use std::path::PathBuf;
    #[cfg(target_os = "macos")]
    use std::sync::atomic::Ordering;
    use std::sync::Mutex;
    use url::Url;

    // 【補足】起動画面に表示するワークスペースは、起動を試みているものが保存済みより優先されることを検証する
    // （起動失敗時に、失敗したワークスペースではなく古い保存値を表示してしまわないため）。
    #[test]
    fn bootstrap_prefers_the_workspace_being_started() {
        let attempted = PathBuf::from("/tmp/attempted");
        let persisted = PathBuf::from("/tmp/persisted");
        assert_eq!(
            bootstrap_workspace(Some((attempted.clone(), false)), Some(persisted.clone())),
            Some(attempted),
        );
        assert_eq!(
            bootstrap_workspace(None, Some(persisted.clone())),
            Some(persisted)
        );
        assert_eq!(
            bootstrap_workspace(Some((PathBuf::from("/tmp/first-launch"), true)), None),
            Some(PathBuf::from("/tmp/first-launch")),
        );
        assert_eq!(bootstrap_workspace(None, None), None);
    }

    // 【補足】macOS 専用。(1) Dock 再表示の判定 should_restore_main_window の全 8 通りの組み合わせと、
    // (2) 隠す予約をキャンセルした後は古い世代の予約が実行されず、新しい世代の予約だけが消費されることを検証する。
    #[cfg(target_os = "macos")]
    #[test]
    fn fullscreen_hide_lifecycle_state() {
        // has_visible, main_needs_restore, FULLSCREEN_PENDING → expected
        // has_visible、main_needs_restore、FULLSCREEN_PENDING → 期待する結果
        let cases: &[(bool, bool, bool, bool)] = &[
            (true, false, false, false),
            (true, false, true, true),
            (true, true, false, true),
            (true, true, true, true),
            (false, false, false, true),
            (false, false, true, true),
            (false, true, false, true),
            (false, true, true, true),
        ];
        for (has_visible, needs_restore, pending, expected) in cases {
            FULLSCREEN_HIDE_PENDING.store(*pending, Ordering::Relaxed);
            assert_eq!(
                should_restore_main_window(*has_visible, *needs_restore),
                *expected,
                "has_visible={}, needs_restore={}, pending={}",
                has_visible,
                needs_restore,
                pending,
            );
        }
        FULLSCREEN_HIDE_PENDING.store(false, Ordering::Relaxed);

        FULLSCREEN_HIDE_GENERATION.store(0, Ordering::Relaxed);
        let first_hide = FULLSCREEN_HIDE_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
        FULLSCREEN_HIDE_PENDING.store(true, Ordering::Release);
        cancel_pending_fullscreen_hide();
        let second_hide = FULLSCREEN_HIDE_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
        FULLSCREEN_HIDE_PENDING.store(true, Ordering::Release);
        assert!(!take_pending_fullscreen_hide(first_hide));
        assert!(FULLSCREEN_HIDE_PENDING.load(Ordering::Relaxed));
        assert!(take_pending_fullscreen_hide(second_hide));
    }

    // 【補足】is_same_origin が、パスが違っても同じホスト・ポートなら同一、ポートやホストが違えば別オリジンと判定することを検証する。
    #[test]
    fn allows_only_the_daemon_origin_in_the_main_window() {
        let origin = Url::parse("http://127.0.0.1:49152/").expect("origin"); // 【補足】デーモンのオリジン
        assert!(is_same_origin(
            &Url::parse("http://127.0.0.1:49152/session/123").expect("same origin"), // 【補足】パス違いは同一
            &origin,
        ));
        assert!(!is_same_origin(
            &Url::parse("http://127.0.0.1:49153/").expect("different port"), // 【補足】ポート違いは別
            &origin,
        ));
        assert!(!is_same_origin(
            &Url::parse("https://example.com/").expect("external"), // 【補足】外部サイトは別
            &origin,
        ));
    }

    // 【補足】既定ワークスペースが <home>/Documents/Qwen になり、作成が冪等（2 回目もエラーにならない）であることを
    // 一時ディレクトリで検証する。
    #[test]
    fn creates_and_reuses_the_default_workspace() {
        let home = std::env::temp_dir().join(format!(
            "qwen-desktop-default-workspace-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&home);

        let workspace = default_workspace_path(&home, None);
        assert_eq!(workspace, home.join("Documents/Qwen"));
        ensure_workspace_dir(&workspace).expect("create workspace");
        ensure_workspace_dir(&workspace).expect("reuse workspace");

        assert!(workspace.is_dir());
        fs::remove_dir_all(home).expect("cleanup");
    }

    // 【補足】Documents が通常ファイルでディレクトリを作れない場合に、ensure_workspace_dir がエラーを返す
    // （パニックや無視をしない）ことを検証する。
    #[test]
    fn reports_an_uncreatable_default_workspace() {
        let home = std::env::temp_dir().join(format!(
            "qwen-desktop-default-workspace-error-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).expect("create home");
        fs::write(home.join("Documents"), b"not a directory").expect("block Documents");

        let workspace = default_workspace_path(&home, None);
        assert!(ensure_workspace_dir(&workspace).is_err());
        fs::remove_dir_all(home).expect("cleanup");
    }

    // 【補足】QWEN_DEFAULT_WORKSPACE_DIR が未設定・空文字なら上書きなしとして扱うことを検証する（Electron 版の || と同じ挙動）。
    #[test]
    fn treats_an_unset_or_empty_workspace_override_as_absent() {
        assert_eq!(default_workspace_override_dir(None), None);
        assert_eq!(default_workspace_override_dir(Some(OsString::new())), None);
    }

    // 【補足】空でない上書き値は加工せずそのままのパスとして使うことを検証する。
    #[test]
    fn uses_a_non_empty_workspace_override_verbatim() {
        let custom = PathBuf::from("/tmp/qwen-custom-workspace");
        assert_eq!(
            default_workspace_override_dir(Some(OsString::from(custom.clone()))),
            Some(custom)
        );
    }

    // 【補足】上書き先が指定されたら、そこにワークスペースを作り、~/Documents には何も作らないことを検証する。
    #[test]
    fn honors_the_default_workspace_directory_override() {
        let home = std::env::temp_dir().join(format!(
            "qwen-desktop-default-workspace-override-home-{}",
            std::process::id()
        ));
        let custom = std::env::temp_dir().join(format!(
            "qwen-desktop-default-workspace-override-target-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&home);
        let _ = fs::remove_dir_all(&custom);
        fs::create_dir_all(&home).expect("create home");

        let workspace = default_workspace_path(&home, Some(&custom));
        assert_eq!(workspace, custom);
        ensure_workspace_dir(&workspace).expect("create override workspace");

        assert!(custom.is_dir());
        assert!(!home.join("Documents").exists());
        fs::remove_dir_all(home).expect("cleanup home");
        fs::remove_dir_all(custom).expect("cleanup override");
    }

    // 【補足】QWEN_DESKTOP_DISABLE_UPDATES は "1" のときだけ更新確認を止めることを検証する。
    #[test]
    fn disables_updates_only_on_explicit_opt_out() {
        assert!(!updates_disabled_value(None));
        assert!(!updates_disabled_value(Some(OsStr::new(""))));
        assert!(!updates_disabled_value(Some(OsStr::new("0"))));
        assert!(updates_disabled_value(Some(OsStr::new("1"))));
    }

    // 【補足】起動画面 URL の判定が OS ごとに正しいこと（http://tauri.localhost は Windows でだけ起動画面扱い）を検証する。
    #[test]
    fn allows_platform_bootstrap_origins() {
        assert!(is_bootstrap_url(
            &Url::parse("tauri://localhost/").expect("tauri bootstrap") // 【補足】全 OS で起動画面
        ));
        if cfg!(target_os = "windows") {
            assert!(is_bootstrap_url(
                &Url::parse("http://tauri.localhost/").expect("windows bootstrap") // 【補足】Windows では起動画面
            ));
        } else {
            assert!(!is_bootstrap_url(
                &Url::parse("http://tauri.localhost/").expect("not a bootstrap origin") // 【補足】他 OS では対象外
            ));
        }
    }

    // 【補足】復旧時に戻る BOOTSTRAP_URL が、ビルド対象 OS に合った値になっていることを検証する。
    #[test]
    fn recovery_uses_the_platform_bootstrap_origin() {
        let expected = if cfg!(windows) {
            "http://tauri.localhost" // 【補足】Windows の期待値
        } else {
            "tauri://localhost" // 【補足】それ以外の期待値
        };
        assert_eq!(BOOTSTRAP_URL, expected);
    }

    // 【補足】0.0.0.0 のようなループバック以外のアドレスをデーモンのオリジンとして受け入れないことを検証する。
    #[test]
    fn rejects_non_loopback_runtime_origins() {
        let error = origin_of(&Url::parse("http://0.0.0.0:4170/").expect("url")) // 【補足】全インターフェース待ち受けは拒否
            .expect_err("non-loopback origin");
        assert!(error.contains("non-loopback"));
    }

    // 【補足】新規ウィンドウ要求を外部ブラウザで開くのは https/http/mailto だけで、file: や javascript: は拒否することを検証する。
    #[test]
    fn new_windows_allow_only_browser_safe_schemes() {
        assert!(is_safe_external_url(
            &Url::parse("https://qwen.ai/").expect("https") // 【補足】https は許可
        ));
        assert!(is_safe_external_url(
            &Url::parse("mailto:test@example.com").expect("mailto")
        ));
        assert!(!is_safe_external_url(
            &Url::parse("file:///etc/passwd").expect("file") // 【補足】ローカルファイルは拒否
        ));
        assert!(!is_safe_external_url(
            &Url::parse("javascript:alert(1)").expect("javascript")
        ));
    }

    // 【補足】デーモンのオリジンが未記録の間は、起動画面だけが許可されループバックのデーモン URL でも拒否されることを検証する。
    #[test]
    fn allows_bootstrap_but_not_a_runtime_url_before_origin_is_set() {
        let origin = Mutex::new(None);
        assert!(is_allowed_navigation(
            &Url::parse(BOOTSTRAP_URL).expect("bootstrap"),
            &origin,
        ));
        assert!(!is_allowed_navigation(
            &Url::parse("http://127.0.0.1:49152/").expect("runtime"), // 【補足】未記録なので拒否
            &origin,
        ));
    }

    // 【補足】オリジン記録後は、そのオリジンと同一（ポートまで一致）の URL だけが許可されることを検証する。
    #[test]
    fn allows_only_the_recorded_origin_once_it_is_set() {
        let origin = Mutex::new(Some(
            Url::parse("http://127.0.0.1:49152/").expect("origin"), // 【補足】記録済みのデーモンのオリジン
        ));
        assert!(is_allowed_navigation(
            &Url::parse("http://127.0.0.1:49152/session/123").expect("same origin"), // 【補足】同一オリジンなので許可される
            &origin,
        ));
        assert!(!is_allowed_navigation(
            &Url::parse("http://127.0.0.1:49153/").expect("different port"), // 【補足】ポート違いは拒否
            &origin,
        ));
        assert!(!is_allowed_navigation(
            &Url::parse("https://example.com/").expect("external"), // 【補足】外部サイトは拒否
            &origin,
        ));
    }

    // 【補足】デーモン稼働中でも起動画面へは戻れる（復旧画面への遷移が拒否されない）ことを検証する。
    #[test]
    fn allows_bootstrap_even_after_origin_is_set() {
        let origin = Mutex::new(Some(
            Url::parse("http://127.0.0.1:49152/").expect("origin"), // 【補足】記録済みのオリジン
        ));
        assert!(is_allowed_navigation(
            &Url::parse(BOOTSTRAP_URL).expect("bootstrap"),
            &origin,
        ));
    }

    // 【補足】Web Shell のプレビュー用 iframe（about:srcdoc）は、オリジン記録の有無にかかわらず許可されることを検証する。
    #[test]
    fn allows_saved_preview_srcdoc_frames() {
        for runtime_origin in [
            None,
            Some(Url::parse("http://127.0.0.1:49152/").expect("origin")), // 【補足】記録済みの場合
        ] {
            assert!(is_allowed_navigation(
                &Url::parse("about:srcdoc").expect("srcdoc"),
                &Mutex::new(runtime_origin),
            ));
        }
    }

    // 【補足】srcdoc の例外が完全一致に限られ、他の about: / data: / blob: / file: / javascript: への遷移は
    // 拒否されることを検証する（例外を前方一致などで広げてしまう退行を防ぐ）。
    #[test]
    fn srcdoc_exception_does_not_allow_other_navigation() {
        let origin = Mutex::new(Some(Url::parse("http://127.0.0.1:49152/").expect("origin"))); // 【補足】記録済みのオリジン
        for url in [
            "about:blank",
            "about:config",
            "about:srcdoc/other",
            "data:text/html,<p>preview</p>",
            "blob:http://127.0.0.1:49152/preview", // 【補足】同じホストでも blob: は遷移先として拒否
            "file:///etc/passwd", // 【補足】ローカルファイルは拒否
            "javascript:alert(1)",
        ] {
            assert!(
                !is_allowed_navigation(&Url::parse(url).expect("url"), &origin),
                "unexpectedly allowed {url}",
            );
        }
    }

    // 【補足】require_bootstrap_origin の判定（is_bootstrap_url）が起動画面だけを通し、デーモンの Web Shell・
    // 外部サイト・srcdoc からのコマンド呼び出しを拒否することを検証する。
    #[test]
    fn command_origin_gate_accepts_only_bootstrap() {
        assert!(is_bootstrap_url(
            &Url::parse(BOOTSTRAP_URL).expect("bootstrap")
        ));
        assert!(!is_bootstrap_url(
            &Url::parse("http://127.0.0.1:49152/").expect("runtime") // 【補足】Web Shell からは不可
        ));
        assert!(!is_bootstrap_url(
            &Url::parse("https://example.com/").expect("external") // 【補足】外部サイトからは不可
        ));
        assert!(!is_bootstrap_url(
            &Url::parse("about:srcdoc").expect("srcdoc")
        ));
    }
}
