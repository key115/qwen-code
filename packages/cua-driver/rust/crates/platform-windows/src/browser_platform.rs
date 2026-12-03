//! Windows identity and endpoint evidence for the first-class browser tools.
//!
//! ブラウザー専用ツールが Windows 上でプロセスの
//! 同一性とエンドポイントの対応を確認するための情報。

// 【補足】このファイルの役割:
// cua-driver-core の BrowserPlatform トレイト（OS ごとの差を吸収するインターフェース）を Windows 向けに
// 実装する。core 側（cua-driver-core/src/browser/engine.rs, tools.rs）がブラウザー操作ツールの中で呼ぶ。
// 主な責務:
//   1. 指定 PID がどのブラウザー（Chrome/Edge/Firefox 等）かを判定する（classify_browser）
//   2. そのブラウザーが開いている CDP（Chrome DevTools Protocol）の WebSocket エンドポイントを探し、
//      「本当にそのプロセスが所有しているポートか」を証明する（discover_*_endpoint）
//   3. 既存プロファイルでリモートデバッグを有効化する UI 操作（browser_setup_ui.rs / browser_consent_ui.rs）を呼ぶ
//   4. ブラウザー操作時にエージェントカーソル（画面上のオーバーレイ）を動かす（visualize_browser_action）
// 設計上の最重要点: localhost のポートは誰でも開けるため、悪意あるプロセスが偽の DevTools を
// 立てても接続しないよう、netstat の所有 PID・プロセス開始時刻（PID 再利用対策）・/json/version の
// 応答を組み合わせて「所有者の証拠」を作る。曖昧なら推測せず BrowserRefusal で拒否する。

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use cua_driver_core::browser::existing_profile_setup_descriptor;
use cua_driver_core::browser::platform::{
    BrowserConsentOutcome, BrowserConsentRequest, BrowserPlatform, BrowserVisualAction,
    BrowserVisualActionKind, ExistingProfileSetupOutcome, ExistingProfileSetupRequest,
    PrepareAction, PrepareOutcome, PrepareRequest,
};
use cua_driver_core::browser::refusal::{BrowserRefusal, BrowserRefusalCode};
use cua_driver_core::browser::types::{
    BrowserClassification, BrowserEngineFamily, BrowserProduct, EndpointOwnershipMethod,
    EndpointOwnershipProof, NativeOwnershipMethod, NativeOwnershipProof, NativeWindowInfo,
    OwnedEndpoint, ProcessFingerprint, Rect,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HWND, RECT};
use windows::Win32::System::SystemInformation::GetSystemDirectoryW;
use windows::Win32::System::Threading::{
    GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetWindowRect, GA_ROOT};

// 【補足】Windows 版 BrowserPlatform 実装。cursor_registry はセッションごとのエージェントカーソル設定、
// browser_cursors は「どのセッションがどのウィンドウ・タブを操作中か」の記録（カーソルの表示切替に使う）。
// Arc<Mutex<..>> は「複数スレッドで共有できる、ロック付きの値」（Java の synchronized な共有オブジェクトに近い）。
// 生成箇所: tools/impl_.rs のツール登録処理（WindowsBrowserPlatform::new(...)）。
#[derive(Clone)]
pub struct WindowsBrowserPlatform {
    cursor_registry: Arc<cursor_overlay::CursorRegistry>,
    browser_cursors: Arc<Mutex<BrowserCursorTracker>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BrowserCursorBinding {
    window_id: u64,
    cdp_target_id: String,
}

#[derive(Debug, Default)]
struct BrowserCursorTracker {
    bindings: HashMap<String, BrowserCursorBinding>,
}

impl BrowserCursorTracker {
    // 【補足】セッションの最新の操作先（ウィンドウ・CDP ターゲット＝タブ）を記録し、
    // 「各セッションのカーソルを表示するか」の一覧 (セッション名, 表示可否) を返す。
    // - 操作したタブが非アクティブ（背面タブ）なら、そのセッションのカーソルだけ非表示
    // - アクティブなら、同じウィンドウを使う全セッションのうち、今操作したセッション＆タブのものだけ表示
    // 同じウィンドウに複数のカーソルが重なって表示されるのを防ぐため。
    fn update(
        &mut self,
        session: &str,
        window_id: u64,
        cdp_target_id: &str,
        tab_is_active: bool,
    ) -> Vec<(String, bool)> {
        self.bindings.insert(
            session.to_owned(),
            BrowserCursorBinding {
                window_id,
                cdp_target_id: cdp_target_id.to_owned(),
            },
        );

        if !tab_is_active {
            return vec![(session.to_owned(), false)];
        }

        self.bindings
            .iter()
            .filter(|(_, binding)| binding.window_id == window_id)
            .map(|(key, binding)| {
                (
                    key.clone(),
                    key == session && binding.cdp_target_id == cdp_target_id,
                )
            })
            .collect()
    }
}

impl WindowsBrowserPlatform {
    pub fn new(cursor_registry: Arc<cursor_overlay::CursorRegistry>) -> Self {
        Self {
            cursor_registry,
            browser_cursors: Arc::new(Mutex::new(BrowserCursorTracker::default())),
        }
    }
}

impl Default for WindowsBrowserPlatform {
    fn default() -> Self {
        Self::new(Arc::new(cursor_overlay::CursorRegistry::new()))
    }
}

fn refusal(code: BrowserRefusalCode, message: impl Into<String>) -> BrowserRefusal {
    BrowserRefusal::new(code, message)
}

// 【補足】プロセス名を英数字以外で区切ったトークンに既知の Chromium 系製品名が含まれるか。
// 部分一致ではなくトークン一致なので、例えば "chromeless" のような名前は誤判定しない。
fn is_chromium(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    let products = [
        "chrome", "chromium", "electron", "msedge", "brave", "vivaldi", "opera", "arc", "thorium",
        "iridium", "yandex",
    ];
    name.split(|ch: char| !ch.is_ascii_alphanumeric())
        .any(|token| products.contains(&token))
}

fn is_firefox(name: &str) -> bool {
    name.to_ascii_lowercase()
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .any(|token| token == "firefox")
}

// 【補足】パスから実行ファイル名を取り出し、拡張子 .exe を除いた名前で製品を特定する。
fn browser_product(name: &str) -> BrowserProduct {
    let executable = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(name)
        .to_ascii_lowercase();
    match executable.trim_end_matches(".exe") {
        "chrome" => BrowserProduct::GoogleChrome,
        "chromium" => BrowserProduct::Chromium,
        "msedge" => BrowserProduct::MicrosoftEdge,
        "brave" => BrowserProduct::Brave,
        "vivaldi" => BrowserProduct::Vivaldi,
        "opera" => BrowserProduct::Opera,
        "arc" => BrowserProduct::Arc,
        "electron" => BrowserProduct::Electron,
        "firefox" => BrowserProduct::Firefox,
        _ => BrowserProduct::Other,
    }
}

// 【補足】ルートプロセスが「既知のブラウザーでも Chromium 系でもない」ネイティブアプリ
// （Tauri/WPF などの WebView2 埋め込みホスト）なら true。この場合に限り、子孫プロセス
// （msedgewebview2.exe）が所有する DevTools ポートを使ってよい。
fn allows_embedded_descendant_endpoint(executable_path: &str) -> bool {
    let executable = executable_path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(executable_path);
    browser_product(executable) == BrowserProduct::Other && !is_chromium(executable)
}

fn is_embedded_webview_runtime(executable_path: &str) -> bool {
    executable_path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(executable_path)
        .eq_ignore_ascii_case("msedgewebview2.exe")
}

// 【補足】子プロセスは親より後に起動しているはず、という性質で PID 再利用を見抜く。
// 親より前に起動したプロセスが「親 PID」として同じ番号を記録していても、それは以前の別プロセスの子。
fn listener_process_belongs_to_root_lifetime(root_started: u64, listener_started: u64) -> bool {
    listener_started >= root_started
}

// 【補足】ルートから辿れる子孫プロセスの PID 一覧と、各 PID の開始時刻（FILETIME を u64 化した値）。
// 開始時刻は後で「同じ PID が同じプロセスのままか」を再確認するために保持する。
#[derive(Debug)]
struct LifetimeScopedProcessTree {
    pids: Vec<u32>,
    started_at: HashMap<u32, u64>,
}

// 【補足】プロセス一覧から root_pid の子孫を幅優先（実際はスタックによる深さ優先）で集める。
// started_at はテストで差し替えられるよう関数引数（FnMut クロージャ）にしている。
// ルートの開始時刻が取れない（既に終了）なら None。開始時刻が取れない子は、その子孫ごと除外する。
fn lifetime_scoped_descendants_from_processes(
    root_pid: u32,
    processes: &[crate::win32::ProcessInfo],
    mut started_at: impl FnMut(u32) -> Option<u64>,
) -> Option<LifetimeScopedProcessTree> {
    let root_started = started_at(root_pid)?;
    let mut pids = vec![root_pid];
    let mut starts = HashMap::from([(root_pid, root_started)]);
    let mut frontier = vec![root_pid];
    while let Some(parent_pid) = frontier.pop() {
        let parent_started = starts[&parent_pid];
        for process in processes {
            if process.parent_pid != parent_pid || starts.contains_key(&process.pid) {
                continue;
            }
            let Some(child_started) = started_at(process.pid) else {
                continue;
            };
            // Toolhelp parent ids are not lifetime-scoped. Validate every
            // parent -> child edge so pid reuse anywhere in the transitive
            // tree cannot graft an older unrelated process onto this root.
            // Toolhelp の親 PID はプロセスの生存期間を区別しない。親子関係を
            // 一つずつ検証し、子孫ツリーのどこかで PID が再利用されても、
            // 古い無関係なプロセスがこのルートの子孫と判定されないようにする。
            if !listener_process_belongs_to_root_lifetime(parent_started, child_started) {
                continue;
            }
            pids.push(process.pid);
            starts.insert(process.pid, child_started);
            frontier.push(process.pid);
        }
    }
    Some(LifetimeScopedProcessTree {
        pids,
        started_at: starts,
    })
}

// 【補足】netstat で見つけた (ポート, 所有 PID) のうち、所有 PID の現在の開始時刻が、
// 事前に記録した開始時刻と一致するものだけを残す。途中で PID が再利用された／消えたものは除外。
// `.zip()` は Option 同士を組にし、どちらかが None なら None になる。
fn retain_identity_matched_listeners(
    observed: Vec<(u16, u32)>,
    expected_starts: &HashMap<u32, u64>,
    mut current_started_at: impl FnMut(u32) -> Option<u64>,
) -> Vec<(u16, u32)> {
    observed
        .into_iter()
        .filter(|(_port, owner_pid)| {
            expected_starts
                .get(owner_pid)
                .zip(current_started_at(*owner_pid))
                .is_some_and(|(expected, current)| *expected == current)
        })
        .collect()
}

// 【補足】URL が prefix（例: ws://127.0.0.1:）で始まる場合に、ポート番号とその後ろのパス部分を返す。
// `<'a>` はライフタイム注釈で、戻り値の &str が引数 url の一部を借用していることを示す。
fn websocket_port_and_suffix<'a>(url: &'a str, prefix: &str) -> Option<(u16, &'a str)> {
    let remainder = url.strip_prefix(prefix)?;
    let path_start = remainder.find('/')?;
    let port = remainder[..path_start].parse::<u16>().ok()?;
    Some((port, &remainder[path_start..]))
}

// 【補足】URL のホストがリテラルのループバック IP（127.0.0.1 か ::1）の場合のみポートを返す。
// "localhost" は名前解決で別アドレスになり得るため、承認済み URL の検証では受け付けない。
fn literal_loopback_websocket_port(url: &str) -> Option<u16> {
    ["ws://127.0.0.1:", "ws://[::1]:"]
        .iter()
        .find_map(|prefix| websocket_port_and_suffix(url, prefix).map(|(port, _)| port))
}

// 【補足】ブラウザーが /json/version で返した webSocketDebuggerUrl を正規化する。
// ホストが 127.0.0.1 / ::1 / localhost のいずれかで、かつポートが実際に問い合わせたポートと一致する
// 場合だけ、ホストを 127.0.0.1 に統一した URL を返す。別ポートや外部ホストを指す応答は捨てる
// （応答の中身を信用して別の場所へ接続させられる攻撃を防ぐ）。
fn canonical_discovered_websocket_url(url: &str, expected_port: u16) -> Option<String> {
    ["ws://127.0.0.1:", "ws://[::1]:", "ws://localhost:"] // 【補足】許可するホスト
        .iter()
        .find_map(|prefix| websocket_port_and_suffix(url, prefix))
        .and_then(|(port, suffix)| {
            // 【補足】ポートが一致したときだけ、ホストを 127.0.0.1 に統一した URL を作る（不一致なら None）。
            (port == expected_port).then(|| format!("ws://127.0.0.1:{expected_port}{suffix}"))
        })
}

// 【補足】PID から (プロセス開始時刻, 実行ファイルのフルパス) を取得する。
// 開始時刻は PID と組み合わせて「プロセスの指紋」として使う（PID だけだと終了後に再利用されるため）。
// パスは取れない場合もあるので Option。プロセスが既に無ければ BrowserBindingStale で拒否。
fn process_identity(pid: u32) -> Result<(u64, Option<String>), BrowserRefusal> {
    let handle =
        unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserBindingStale,
                format!("browser process {pid} is no longer available"),
            )
        })?;
    let mut created = FILETIME::default();
    let mut exited = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    let times =
        unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) };
    let mut path_buf = [0u16; 1024];
    let mut path_len = path_buf.len() as u32;
    let path = unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            windows::core::PWSTR(path_buf.as_mut_ptr()),
            &mut path_len,
        )
    }
    .ok()
    .filter(|_| path_len > 0)
    .map(|_| String::from_utf16_lossy(&path_buf[..path_len as usize]));
    let _ = unsafe { CloseHandle(handle) };
    times.map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserRouteUnavailable,
            format!("could not fingerprint browser process {pid}: {error}"),
        )
    })?;
    let started = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
    Ok((started, path))
}

// 【補足】CDP の Browser.getWindowBounds と比較できる座標系に変換したウィンドウ矩形を返す。
// GetWindowRect は物理ピクセルなので、DPI/96 で割って CSS ピクセル相当（論理座標）にする。
// core 側でネイティブウィンドウと CDP のウィンドウを突き合わせ、同じウィンドウかを確認するのに使う。
fn cdp_comparable_window_bounds(window_id: u64) -> Result<Rect, BrowserRefusal> {
    let hwnd = HWND(window_id as *mut _);
    let mut outer = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut outer) }.map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserBindingStale,
            format!("could not read Windows outer bounds for window {window_id}: {error}"),
        )
    })?;
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    let scale = if dpi == 0 { 1.0 } else { f64::from(dpi) / 96.0 };
    Ok(Rect::new(
        f64::from(outer.left) / scale,
        f64::from(outer.top) / scale,
        f64::from(outer.right - outer.left) / scale,
        f64::from(outer.bottom - outer.top) / scale,
    ))
}

// 【補足】エージェントカーソルのオーバーレイを重ねる対象（トップレベルの祖先ウィンドウ）と、
// CDP の論理座標を物理ピクセルに変換する倍率（DPI/96）を返す。
fn overlay_window_and_scale(window_id: u64) -> Option<(u64, f64)> {
    let hwnd = HWND(window_id as *mut _);
    if hwnd.0.is_null() {
        return None;
    }
    let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
    let overlay_window = if root.0.is_null() {
        window_id
    } else {
        root.0 as u64
    };
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    let scale = if dpi == 0 { 1.0 } else { f64::from(dpi) / 96.0 };
    Some((overlay_window, scale))
}

// 【補足】`netstat -ano -p tcp` の出力を解析し、(ポート, 所有 PID) を返す。
// 対象は「TCP」「LISTENING」「ローカルアドレスがループバック」「所有 PID が allowed_pids に含まれる」行のみ。
// 行の例: `  TCP    127.0.0.1:9222    0.0.0.0:0    LISTENING    1234`
//         fields[0]=TCP, [1]=ローカルアドレス, [2]=外部アドレス, [3]=状態, [4]=PID
fn parse_netstat_loopback_listeners(text: &str, allowed_pids: &[u32]) -> Vec<(u16, u32)> {
    let mut listeners = text
        .lines()
        .filter_map(|line| {
            let fields = line.split_whitespace().collect::<Vec<_>>();
            if fields.len() < 5
                || !fields[0].eq_ignore_ascii_case("TCP")
                || !fields[3].eq_ignore_ascii_case("LISTENING")
            {
                return None;
            }
            let owner_pid = fields[4].parse::<u32>().ok()?;
            if !allowed_pids.contains(&owner_pid) {
                return None;
            }
            let local = fields[1];
            let (host, port) = local.rsplit_once(':')?;
            let host = host.trim_matches(['[', ']']);
            matches!(host, "127.0.0.1" | "::1" | "localhost")
                .then(|| port.parse::<u16>().ok().map(|port| (port, owner_pid)))
                .flatten()
        })
        .collect::<Vec<_>>();
    listeners.sort_unstable();
    listeners.dedup();
    listeners
}

#[cfg(test)]
fn parse_netstat_loopback_ports(text: &str, allowed_pids: &[u32]) -> Vec<u16> {
    let mut ports = parse_netstat_loopback_listeners(text, allowed_pids)
        .into_iter()
        .map(|(port, _owner_pid)| port)
        .collect::<Vec<_>>();
    ports.sort_unstable();
    ports.dedup();
    ports
}

// 【補足】netstat.exe を PATH 検索ではなくシステムディレクトリ（通常 C:\Windows\System32）から
// 絶対パスで起動する。PATH に置かれた偽の netstat.exe に所有者情報を偽装されないため。
fn system_netstat_path() -> Result<PathBuf, BrowserRefusal> {
    let mut buffer = [0u16; 32768];
    let length = unsafe { GetSystemDirectoryW(Some(&mut buffer)) } as usize;
    if length == 0 || length >= buffer.len() {
        return Err(refusal(
            BrowserRefusalCode::BrowserRouteUnavailable,
            "could not resolve the trusted Windows system directory",
        ));
    }
    Ok(PathBuf::from(String::from_utf16_lossy(&buffer[..length])).join("netstat.exe"))
}

// 【補足】netstat を非同期の子プロセスとして実行し（tokio::process）、出力を解析する。
async fn netstat_loopback_listeners(
    allowed_pids: &[u32],
) -> Result<Vec<(u16, u32)>, BrowserRefusal> {
    let netstat = system_netstat_path()?;
    let output = tokio::process::Command::new(netstat)
        .args(["-ano", "-p", "tcp"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .await
        .map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not inspect browser listeners: {error}"),
            )
        })?;
    Ok(parse_netstat_loopback_listeners(
        &String::from_utf8_lossy(&output.stdout),
        allowed_pids,
    ))
}

// 【補足】開始時刻による親子関係の検証をしない「緩い」版。子孫 PID のリスナーのうち、
// 現在も存在するプロセスのものを返す。ルートが既に終了した場合（Windows ARM の Edge のランチャー
// 引き継ぎ）にだけ loopback_listeners_for_spawned_tree() から使われる。
// spawn_blocking は Win32 の同期 API を tokio のワーカースレッドを塞がずに実行するための仕組み。
async fn raw_loopback_listeners_for_process_tree(
    root_pid: u32,
) -> Result<Vec<(u16, u32)>, BrowserRefusal> {
    let allowed_pids =
        tokio::task::spawn_blocking(move || crate::win32::list_descendants(root_pid))
            .await
            .map_err(|error| {
                refusal(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    format!("could not inspect browser process tree: {error}"),
                )
            })?;
    let observed = netstat_loopback_listeners(&allowed_pids).await?;
    tokio::task::spawn_blocking(move || {
        observed
            .into_iter()
            .filter(|(_port, owner_pid)| process_identity(*owner_pid).is_ok())
            .collect::<Vec<_>>()
    })
    .await
    .map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserRouteUnavailable,
            format!("could not inspect spawned browser listener identities: {error}"),
        )
    })
}

// 【補足】厳密版。手順:
// 1. 開始時刻で親子関係を検証しながら子孫ツリーを作る
// 2. そのツリー内 PID が所有するループバックのリスナーを netstat で取得
// 3. 各リスナーの所有 PID の開始時刻を再取得し、手順 1 の記録と一致するものだけ残す
async fn loopback_listeners_for_process_tree(
    root_pid: u32,
) -> Result<Vec<(u16, u32)>, BrowserRefusal> {
    let tree = tokio::task::spawn_blocking(move || {
        let processes = crate::win32::list_processes();
        lifetime_scoped_descendants_from_processes(root_pid, &processes, |pid| {
            process_identity(pid).ok().map(|identity| identity.0)
        })
    })
    .await
    .map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserRouteUnavailable,
            format!("could not inspect browser process lifetimes: {error}"),
        )
    })?
    .ok_or_else(|| {
        refusal(
            BrowserRefusalCode::BrowserBindingStale,
            format!("browser process {root_pid} is no longer available"),
        )
    })?;

    let observed = netstat_loopback_listeners(&tree.pids).await?;
    let expected_starts = tree.started_at;
    tokio::task::spawn_blocking(move || {
        retain_identity_matched_listeners(observed, &expected_starts, |pid| {
            process_identity(pid).ok().map(|identity| identity.0)
        })
    })
    .await
    .map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserRouteUnavailable,
            format!("could not reprove browser listener identities: {error}"),
        )
    })
}

// 【補足】子孫を含めず、その PID 自身が所有するリスナーだけを返す厳密版
// （netstat の前後で開始時刻が変わっていないことも確認する）。
async fn loopback_listeners_for_exact_pid(pid: u32) -> Result<Vec<(u16, u32)>, BrowserRefusal> {
    let expected_started =
        tokio::task::spawn_blocking(move || process_identity(pid).map(|identity| identity.0))
            .await
            .map_err(|error| {
                refusal(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    format!("could not inspect browser process identity: {error}"),
                )
            })??;
    let observed = netstat_loopback_listeners(&[pid]).await?;
    tokio::task::spawn_blocking(move || {
        retain_identity_matched_listeners(
            observed,
            &HashMap::from([(pid, expected_started)]),
            |candidate_pid| {
                process_identity(candidate_pid)
                    .ok()
                    .map(|identity| identity.0)
            },
        )
    })
    .await
    .map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserRouteUnavailable,
            format!("could not reprove browser process identity: {error}"),
        )
    })
}

async fn loopback_ports_for_exact_pid(pid: u32) -> Result<Vec<u16>, BrowserRefusal> {
    let mut ports = loopback_listeners_for_exact_pid(pid)
        .await?
        .into_iter()
        .map(|(port, _owner_pid)| port)
        .collect::<Vec<_>>();
    ports.sort_unstable();
    ports.dedup();
    Ok(ports)
}

// 【補足】開始時刻の再確認をしない版。セットアップ前の「既存ポート一覧」（差分の基準）に使い、
// 取りこぼしのない広めの集合にするため、あえてフィルターしない。
async fn unfiltered_loopback_ports_for_exact_pid(pid: u32) -> Result<Vec<u16>, BrowserRefusal> {
    let mut ports = netstat_loopback_listeners(&[pid])
        .await?
        .into_iter()
        .map(|(port, _owner_pid)| port)
        .collect::<Vec<_>>();
    ports.sort_unstable();
    ports.dedup();
    Ok(ports)
}

// 【補足】指定ポートに生の TCP で HTTP リクエスト `GET /json/version` を送り、Chromium の
// DevTools が返す JSON の webSocketDebuggerUrl を取り出す（HTTP クライアントライブラリを使わない最小実装）。
// - 全体を 2 秒でタイムアウト、応答が 256KB を超えたら打ち切る（悪意ある/無関係なサーバー対策）
// - Content-Length 分の本文が揃ったら読み取りを終える
// - URL は canonical_discovered_websocket_url() で検証・正規化する
// 失敗はすべて None（＝このポートは DevTools ではない）として扱う。
async fn browser_websocket_url(port: u16) -> Option<String> {
    tokio::time::timeout(Duration::from_secs(2), async move {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .ok()?;
        let request = format!(
            "GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).await.ok()?;
        let mut bytes = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let read = stream.read(&mut chunk).await.ok()?;
            if read == 0 {
                break;
            }
            bytes.extend_from_slice(&chunk[..read]);
            if bytes.len() > 256 * 1024 {
                return None;
            }
            if let Some(header_end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&bytes[..header_end]);
                if let Some(length) = headers.lines().find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().ok())
                        .flatten()
                }) {
                    if bytes.len() >= header_end + 4 + length {
                        break;
                    }
                }
            }
        }
        let body_start = bytes.windows(4).position(|part| part == b"\r\n\r\n")? + 4;
        let value: serde_json::Value = serde_json::from_slice(&bytes[body_start..]).ok()?;
        let url = value.get("webSocketDebuggerUrl")?.as_str()?;
        canonical_discovered_websocket_url(url, port)
    })
    .await
    .ok()
    .flatten()
}

// 【補足】エンドポイント探索の再試行回数と間隔（最大でおよそ 4 回 × 100ms）。
// ブラウザー起動直後はまだポートを開いていないことがあるため。
const ENDPOINT_DISCOVERY_ATTEMPTS: usize = 4;
const ENDPOINT_DISCOVERY_RETRY_DELAY: Duration = Duration::from_millis(100);

// 【補足】1 回分の探索。PID 自身のリスナーそれぞれに /json/version を問い合わせ、
// DevTools と確認できたものを (ポート, WebSocket URL, 所有 PID) として返す。
async fn browser_endpoints_once(pid: u32) -> Result<Vec<(u16, String, u32)>, BrowserRefusal> {
    let mut endpoints = Vec::new();
    for (port, owner_pid) in loopback_listeners_for_exact_pid(pid).await? {
        if let Some(ws_url) = browser_websocket_url(port).await {
            // Re-read both the socket owner and process identity after the
            // HTTP probe so pid recycling during discovery cannot become
            // exact ownership evidence.
            // HTTP での確認後に、ソケットの所有者とプロセスの識別情報を再取得する。
            // 検出中の PID の再利用を、所有者が一致した証拠として扱わないため。
            let reproved = loopback_listeners_for_exact_pid(pid).await?;
            if reproved.contains(&(port, owner_pid)) {
                endpoints.push((port, ws_url, owner_pid));
            } else {
                tracing::debug!(
                    browser_pid = pid,
                    listener_pid = owner_pid,
                    port,
                    "discarding browser endpoint whose listener ownership changed during discovery"
                );
            }
        }
    }
    Ok(endpoints)
}

// 【補足】probe を最大 attempts 回呼び、結果が空でなければ即返す汎用リトライ。
// エラーは再試行せずすぐ返す（`?`）。空の結果だけが「まだ準備中」とみなされ再試行対象。
// ジェネリクス F: FnMut() -> Fut, Fut: Future は「呼ぶたびに非同期処理を返す関数」を受け取る型制約。
async fn retry_empty_endpoint_discovery<T, F, Fut>(
    attempts: usize,
    delay: Duration,
    mut probe: F,
) -> Result<Vec<T>, BrowserRefusal>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<Vec<T>, BrowserRefusal>>,
{
    let attempts = attempts.max(1);
    for attempt in 0..attempts {
        let endpoints = probe().await?;
        if !endpoints.is_empty() || attempt + 1 == attempts {
            return Ok(endpoints);
        }
        tokio::time::sleep(delay).await;
    }
    unreachable!("the bounded endpoint-discovery loop always returns")
}

async fn exact_browser_endpoints_for_pid(
    pid: u32,
) -> Result<Vec<(u16, String, u32)>, BrowserRefusal> {
    retry_empty_endpoint_discovery(
        ENDPOINT_DISCOVERY_ATTEMPTS,
        ENDPOINT_DISCOVERY_RETRY_DELAY,
        || browser_endpoints_once(pid),
    )
    .await
}

async fn root_can_use_embedded_descendant_endpoint(pid: u32) -> Result<bool, BrowserRefusal> {
    tokio::task::spawn_blocking(move || {
        let (_started, executable) = process_identity(pid)?;
        Ok(executable.is_some_and(|path| allows_embedded_descendant_endpoint(&path)))
    })
    .await
    .map_err(|error| {
        refusal(
            BrowserRefusalCode::BrowserRouteUnavailable,
            format!("could not classify browser process identity: {error}"),
        )
    })?
}

// 【補足】埋め込み WebView2 用の探索。子孫ツリーのリスナーのうち、所有プロセスが
// msedgewebview2.exe のものだけを候補にし、/json/version の確認後にもう一度所有者を再確認する。
async fn embedded_browser_endpoints_once(
    pid: u32,
) -> Result<Vec<(u16, String, u32)>, BrowserRefusal> {
    let mut endpoints = Vec::new();
    for (port, listener_pid) in loopback_listeners_for_process_tree(pid).await? {
        let is_webview_runtime = tokio::task::spawn_blocking(move || {
            process_identity(listener_pid)
                .ok()
                .and_then(|identity| identity.1)
                .is_some_and(|path| is_embedded_webview_runtime(&path))
        })
        .await
        .map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not classify embedded browser listener: {error}"),
            )
        })?;
        if !is_webview_runtime {
            continue;
        }
        if let Some(ws_url) = browser_websocket_url(port).await {
            let reproved = loopback_listeners_for_process_tree(pid).await?;
            if reproved.contains(&(port, listener_pid)) {
                endpoints.push((port, ws_url, listener_pid));
            }
        }
    }
    Ok(endpoints)
}

// 【補足】既に起動しているブラウザーのエンドポイント探索。まず PID 自身を厳密に探し、
// 見つからず、かつルートが埋め込みホストである場合だけ WebView2 子孫の探索に進む。
async fn browser_endpoints_for_pid(pid: u32) -> Result<Vec<(u16, String, u32)>, BrowserRefusal> {
    let exact = exact_browser_endpoints_for_pid(pid).await?;
    if !exact.is_empty() || !root_can_use_embedded_descendant_endpoint(pid).await? {
        return Ok(exact);
    }
    // Native embedded hosts such as Tauri/WPF own the window while a
    // WebView2 child owns DevTools. Standalone Chromium/Electron executables
    // never enter this fallback: their endpoint must be owned by the exact
    // approved pid.
    // Tauri や WPF などの埋め込みホストでは、ネイティブのホストがウィンドウを、WebView2 の
    // 子プロセスが DevTools を所有する。単体の Chromium や Electron の実行ファイルはこの
    // 代替経路を通らず、承認された PID 自身がエンドポイントを所有していなければならない。
    retry_empty_endpoint_discovery(
        ENDPOINT_DISCOVERY_ATTEMPTS,
        ENDPOINT_DISCOVERY_RETRY_DELAY,
        || embedded_browser_endpoints_once(pid),
    )
    .await
}

async fn loopback_listeners_for_spawned_tree(
    root_pid: u32,
) -> Result<Vec<(u16, u32)>, BrowserRefusal> {
    match loopback_listeners_for_process_tree(root_pid).await {
        Ok(listeners) => Ok(listeners),
        // Edge on Windows ARM can transfer the browser role to a descendant
        // and let its launcher exit. This fallback is used only while core
        // attests the exact private-profile DevTools URL it just read from
        // DevToolsActivePort; ordinary and existing-profile discovery never
        // accept descendant-owned endpoints.
        // Windows ARM の Edge は子孫プロセスにブラウザーの役割を渡して、
        // ランチャーを終了することがある。この代替処理は、コアが専用プロファイルの
        // DevToolsActivePort から読み取った正確な DevTools URL を検証する間に限る。通常の
        // 検出や既存プロファイルの検出では、子孫が所有するエンドポイントを受け入れない。
        Err(error) if error.code == BrowserRefusalCode::BrowserBindingStale => {
            raw_loopback_listeners_for_process_tree(root_pid).await
        }
        Err(error) => Err(error),
    }
}

// 【補足】Driver 自身が起動した隔離ブラウザー用の探索。core が DevToolsActivePort ファイルから
// 読んだ期待 URL（expected_ws_url）のポートだけを対象に、/json/version の応答 URL が完全一致し、
// 再確認でも同じ所有者であるものを返す。
async fn spawned_browser_endpoints_once(
    root_pid: u32,
    expected_ws_url: &str,
) -> Result<Vec<(u16, String, u32)>, BrowserRefusal> {
    let Some(expected_port) = literal_loopback_websocket_port(expected_ws_url) else {
        return Err(refusal(
            BrowserRefusalCode::BrowserEndpointOwnerMismatch,
            "the driver-spawned browser endpoint is not loopback-only",
        ));
    };
    let mut endpoints = Vec::new();
    for (port, listener_pid) in loopback_listeners_for_spawned_tree(root_pid)
        .await?
        .into_iter()
        .filter(|(port, _listener_pid)| *port == expected_port)
    {
        if browser_websocket_url(port).await.as_deref() != Some(expected_ws_url) {
            continue;
        }
        let reproved = loopback_listeners_for_spawned_tree(root_pid).await?;
        if reproved.contains(&(port, listener_pid)) {
            endpoints.push((port, expected_ws_url.to_owned(), listener_pid));
        }
    }
    Ok(endpoints)
}

async fn spawned_browser_endpoints_for_pid(
    root_pid: u32,
    expected_ws_url: &str,
) -> Result<Vec<(u16, String, u32)>, BrowserRefusal> {
    retry_empty_endpoint_discovery(
        ENDPOINT_DISCOVERY_ATTEMPTS,
        ENDPOINT_DISCOVERY_RETRY_DELAY,
        || spawned_browser_endpoints_once(root_pid, expected_ws_url),
    )
    .await
}

fn owned_endpoint_from_listener(
    root_pid: i64,
    port: u16,
    ws_url: String,
    listener_pid: u32,
    context: &str,
) -> OwnedEndpoint {
    OwnedEndpoint {
        ws_url,
        http_port: Some(port),
        ownership: EndpointOwnershipProof {
            method: EndpointOwnershipMethod::ListeningSocketPid,
            // The discovery route proved listener_pid under its documented
            // ownership scope. Core authorizes and fingerprints root_pid;
            // retain the exact socket owner separately for audit evidence and
            // the narrow Windows launcher-handoff promotion path.
            // 検出処理は、文書で定めた範囲内で listener_pid が所有することを確認済み。コアは root_pid を
            // 認可して識別情報を記録する。監査証跡と、Windows のランチャーからの引き継ぎ時に
            // 限って正式な対象として扱う処理のために、ソケットを実際に所有するプロセスも別に保持する。
            owner_pid: root_pid,
            listener_pid: Some(i64::from(listener_pid)),
            detail: Some(format!(
                "{context}; exact loopback listener pid {listener_pid}"
            )),
        },
    }
}

// 【補足】探索結果が 0 件なら None、1 件なら OwnedEndpoint（所有証拠付き）、
// 複数なら候補一覧を detail に付けて BrowserBindingAmbiguous で拒否する（どれに繋ぐか推測しない）。
fn select_unique_owned_endpoint(
    root_pid: i64,
    discovered: Vec<(u16, String, u32)>,
    context: &str,
) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
    match discovered.as_slice() {
        [] => Ok(None),
        [(port, ws_url, listener_pid)] => Ok(Some(owned_endpoint_from_listener(
            root_pid,
            *port,
            ws_url.clone(),
            *listener_pid,
            context,
        ))),
        _ => Err(refusal(
            BrowserRefusalCode::BrowserBindingAmbiguous,
            "multiple browser-level DevTools endpoints satisfy the approved ownership scope",
        )
        .with_detail(serde_json::json!({
            "candidates": discovered
                .iter()
                .map(|(port, _ws_url, listener_pid)| serde_json::json!({
                    "port": port,
                    "listener_pid": listener_pid,
                }))
                .collect::<Vec<_>>(),
        }))),
    }
}

async fn loopback_port_is_owned_with_retry(
    pid: u32,
    expected_port: u16,
) -> Result<bool, BrowserRefusal> {
    retry_port_ownership(
        ENDPOINT_DISCOVERY_ATTEMPTS,
        ENDPOINT_DISCOVERY_RETRY_DELAY,
        expected_port,
        || loopback_ports_for_exact_pid(pid),
    )
    .await
}

// 【補足】期待ポートが所有ポート一覧に現れるまで最大 attempts 回確認する。
// retry_empty_endpoint_discovery と違い、「別のポートだけがある」場合も再試行し、最後まで見つからなければ false。
async fn retry_port_ownership<F, Fut>(
    attempts: usize,
    delay: Duration,
    expected_port: u16,
    mut probe: F,
) -> Result<bool, BrowserRefusal>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<Vec<u16>, BrowserRefusal>>,
{
    let attempts = attempts.max(1);
    for attempt in 0..attempts {
        if probe().await?.contains(&expected_port) {
            return Ok(true);
        }
        if attempt + 1 < attempts {
            tokio::time::sleep(delay).await;
        }
    }
    Ok(false)
}

// 【補足】#[async_trait] は、トレイトに async fn を書けるようにするマクロ（内部で Future を Box 化する）。
#[async_trait]
impl BrowserPlatform for WindowsBrowserPlatform {
    // 【補足】CDP 経由のブラウザー操作（クリック・入力など）を、画面上のエージェントカーソルで可視化する。
    // 手順: セッション終了済みなら何もしない → 表示可否を更新 → CDP 座標に DPI 倍率を掛けて物理座標へ
    // → オーバーレイをウィンドウの上に固定 → カーソルをアニメーション移動 → クリック系なら波紋表示。
    async fn visualize_browser_action(&self, action: BrowserVisualAction) {
        if action.session.is_empty()
            || action.cdp_target_id.is_empty()
            || cua_driver_core::session::is_session_ended(&action.session)
        {
            return;
        }

        let visibility_updates = self.browser_cursors.lock().unwrap().update(
            &action.session,
            action.window_id,
            &action.cdp_target_id,
            action.tab_is_active,
        );
        let cursor_enabled = self
            .cursor_registry
            .get_or_create(&action.session)
            .config
            .enabled;
        for (key, visible) in visibility_updates {
            let enabled = if key == action.session {
                visible && cursor_enabled
            } else {
                visible
                    && self
                        .cursor_registry
                        .get(&key)
                        .is_some_and(|state| state.config.enabled)
            };
            crate::overlay::send_command(key, cursor_overlay::OverlayCommand::SetEnabled(enabled));
        }
        if !action.tab_is_active || !cursor_enabled {
            return;
        }
        let (Some(screen_x), Some(screen_y)) = (action.screen_x, action.screen_y) else {
            return;
        };
        if !screen_x.is_finite() || !screen_y.is_finite() {
            return;
        }
        let Some((overlay_window, scale)) = overlay_window_and_scale(action.window_id) else {
            return;
        };
        let screen_x = screen_x * scale;
        let screen_y = screen_y * scale;

        crate::overlay::send_command(
            action.session.clone(),
            cursor_overlay::OverlayCommand::PinAbove(overlay_window),
        );
        crate::overlay::animate_cursor_to(action.session.clone(), screen_x, screen_y).await;
        self.cursor_registry
            .update_position(&action.session, screen_x, screen_y);

        if matches!(
            action.kind,
            BrowserVisualActionKind::Click
                | BrowserVisualActionKind::Type
                | BrowserVisualActionKind::RightClick
                | BrowserVisualActionKind::DoubleClick
                | BrowserVisualActionKind::Drag
        ) {
            crate::overlay::send_command(
                action.session,
                cursor_overlay::OverlayCommand::ClickPulse {
                    x: screen_x,
                    y: screen_y,
                },
            );
        }
    }

    // 【補足】プロセス名からブラウザーの種類（エンジン・製品）を判定する。CDP 対応は Chromium 系のみ。
    // pid は core 側で i64 だが Windows の PID は u32 なので、範囲外なら拒否する（以降のメソッドも同様）。
    async fn classify_browser(&self, pid: i64) -> Result<BrowserClassification, BrowserRefusal> {
        let pid_u32 = u32::try_from(pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("pid {pid} is outside the Windows process-id range"),
            )
        })?;
        let name = tokio::task::spawn_blocking(move || {
            crate::win32::list_processes()
                .into_iter()
                .find(|process| process.pid == pid_u32)
                .map(|process| process.name)
        })
        .await
        .ok()
        .flatten()
        .ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserBindingStale,
                format!("browser process {pid} is no longer available"),
            )
        })?;
        let chromium = is_chromium(&name);
        let gecko = is_firefox(&name);
        let product_kind = browser_product(&name);
        Ok(BrowserClassification {
            is_browser: chromium || gecko,
            engine: if chromium {
                BrowserEngineFamily::Chromium
            } else if gecko {
                BrowserEngineFamily::Gecko
            } else {
                BrowserEngineFamily::Unknown
            },
            product_kind,
            product: Some(name),
            channel: None,
            supports_cdp: chromium,
        })
    }

    // 【補足】指定ウィンドウが本当にその PID の所有かを確認し、タイトルと CDP 比較用の矩形を返す。
    async fn native_window(
        &self,
        pid: i64,
        window_id: u64,
    ) -> Result<NativeWindowInfo, BrowserRefusal> {
        let pid_u32 = u32::try_from(pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("pid {pid} is outside the Windows process-id range"),
            )
        })?;
        let window = tokio::task::spawn_blocking(move || {
            crate::win32::find_window_by_pid_and_handle(pid_u32, window_id)
        })
        .await
        .ok()
        .flatten()
        .ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserBindingStale,
                format!("Windows window {window_id} is not owned by pid {pid}"),
            )
        })?;
        // CDP Browser.getWindowBounds reports Chromium's outer Win32 rect,
        // including the invisible resize border. General window enumeration
        // intentionally uses DWM's visible frame instead, so obtain the
        // correlation geometry directly from GetWindowRect here.
        // CDP の Browser.getWindowBounds が返すのは、見えないサイズ変更用の境界を
        // 含む Chromium の Win32 外接矩形。一般のウィンドウ列挙では意図的に DWM の
        // 可視フレームを使うため、ここでは照合用の位置と寸法を GetWindowRect から直接取得する。
        let bounds = cdp_comparable_window_bounds(window_id)?;
        Ok(NativeWindowInfo {
            pid,
            window_id,
            title: window.title,
            bounds,
            geometry_exact: true,
            ownership: NativeOwnershipProof {
                method: NativeOwnershipMethod::WindowServerOwner,
                owner_pid: pid,
                detail: Some("GetWindowThreadProcessId".to_owned()),
            },
        })
    }

    // 【補足】その PID のトップレベルウィンドウが指定の 1 枚だけかを返す（ウィンドウ特定が曖昧でないかの確認）。
    async fn is_only_exact_native_window(
        &self,
        pid: i64,
        window_id: u64,
    ) -> Result<Option<bool>, BrowserRefusal> {
        let pid_u32 = u32::try_from(pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("pid {pid} is outside the Windows process-id range"),
            )
        })?;
        let windows = tokio::task::spawn_blocking(move || {
            crate::win32::list_windows_via_win32(Some(pid_u32))
                .into_iter()
                .map(|window| window.hwnd)
                .collect::<Vec<_>>()
        })
        .await
        .map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not enumerate Windows browser windows: {error}"),
            )
        })?;
        Ok(Some(windows.len() == 1 && windows[0] == window_id))
    }

    // 【補足】以下 discover_* は用途別のエンドポイント探索:
    // - discover_owned_endpoint: 既存ブラウザー（埋め込み WebView2 も可）
    // - discover_spawned_endpoint: Driver が起動した隔離ブラウザー（期待 URL と一致必須）
    // - discover_existing_profile_endpoint: 利用者の既存プロファイル（PID 自身の所有のみ）
    async fn discover_owned_endpoint(
        &self,
        pid: i64,
    ) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
        let pid_u32 = u32::try_from(pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("pid {pid} is outside the Windows process-id range"),
            )
        })?;
        select_unique_owned_endpoint(
            pid,
            browser_endpoints_for_pid(pid_u32).await?,
            "listener owned by the exact approved browser pid or its classified embedded webview tree",
        )
    }

    async fn discover_spawned_endpoint(
        &self,
        pid: i64,
        expected_ws_url: &str,
    ) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
        let pid_u32 = u32::try_from(pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("pid {pid} is outside the Windows process-id range"),
            )
        })?;
        select_unique_owned_endpoint(
            pid,
            spawned_browser_endpoints_for_pid(pid_u32, expected_ws_url).await?,
            "exact private-profile endpoint owned by the driver-spawned browser tree",
        )
    }

    async fn discover_existing_profile_endpoint(
        &self,
        pid: i64,
    ) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
        let pid_u32 = u32::try_from(pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("pid {pid} is outside the Windows process-id range"),
            )
        })?;
        select_unique_owned_endpoint(
            pid,
            exact_browser_endpoints_for_pid(pid_u32).await?,
            "Windows exact browser-pid listener plus /json/version",
        )
    }

    async fn reprove_existing_profile_endpoint(
        &self,
        pid: i64,
        expected_ws_url: &str,
    ) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
        let pid_u32 = u32::try_from(pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("pid {pid} is outside the Windows process-id range"),
            )
        })?;
        let Some(port) = literal_loopback_websocket_port(expected_ws_url) else {
            return Err(refusal(
                BrowserRefusalCode::BrowserEndpointOwnerMismatch,
                "the approved existing-profile endpoint is not loopback-only",
            ));
        };
        // Setup may approve the exact PID-owned port before Chromium publishes
        // its final browser WebSocket id. Reprove that stable port ownership
        // here; the connection layer still uses the approved WebSocket path.
        // セットアップでは、Chromium がブラウザーの最終的な WebSocket ID を公開する前に、
        // その PID が所有するポートを承認できる。ここで同じプロセスが引き続きポートを
        // 所有することを再確認する。接続層は承認済みの WebSocket パスをそのまま使う。
        if !loopback_port_is_owned_with_retry(pid_u32, port).await? {
            return Ok(None);
        }
        Ok(Some(OwnedEndpoint {
            ws_url: expected_ws_url.to_owned(),
            http_port: Some(port),
            ownership: EndpointOwnershipProof {
                method: EndpointOwnershipMethod::ListeningSocketPid,
                owner_pid: pid,
                listener_pid: None,
                detail: Some("Windows exact browser-pid owner of approved endpoint".to_owned()),
            },
        }))
    }

    // 【補足】既存プロファイルでリモートデバッグを有効化し、新しく開いた DevTools エンドポイントを特定する。
    // 手順:
    // 1. 有効化前に PID が開いているポート一覧（listeners_before）を記録
    // 2. browser_setup_ui::enable() で設定ページのチェックボックスを ON（別スレッドで実行）
    // 3. 最大 6 秒、PID のポートを調べる:
    //    a. /json/version に応答するポートがあればそれを候補にする
    //    b. 応答が無い場合、有効化前に無かった新ポートがちょうど 1 つなら、それを仮の URL で候補にする
    //       （Chromium が最終的な WebSocket ID を公開する前でも承認できるように）
    //    c. 候補が 1 つなら成功、複数なら曖昧として拒否、0 なら待つ
    // 4. 失敗時は handle.abort() でチェックを戻す。成功時は retain_pending() で後始末用に保持し、
    //    接続確認後に commit_existing_profile_setup / abort_existing_profile_setup が呼ばれる。
    async fn setup_existing_profile_endpoint(
        &self,
        request: ExistingProfileSetupRequest,
    ) -> Result<ExistingProfileSetupOutcome, BrowserRefusal> {
        let descriptor = existing_profile_setup_descriptor(request.browser).ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!(
                    "approved existing-profile setup is not implemented for {:?}",
                    request.browser
                ),
            )
        })?;
        let pid_u32 = u32::try_from(request.pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "the approved browser pid is outside the Windows process-id range",
            )
        })?;
        let hwnd = request.window_id;
        // The subtraction baseline must remain a conservative superset: a
        // transient identity-reproof failure must not make an old exact-pid
        // listener appear newly created after the approved setup action.
        // 差分を取る基準には、候補を取りこぼさない広めの集合を保つ。識別情報の
        // 再確認が一時的に失敗しても、以前から同じ PID にあったリスナーを、
        // 承認済みのセットアップ操作で新設されたものと判定してはいけない。
        let listeners_before = unfiltered_loopback_ports_for_exact_pid(pid_u32).await?;
        let handle =
            tokio::task::spawn_blocking(move || crate::browser_setup_ui::enable(hwnd, descriptor))
                .await
                .map_err(|error| {
                    refusal(
                        BrowserRefusalCode::BrowserRouteUnavailable,
                        format!(
                            "could not inspect {}'s remote-debugging setup UI: {error}",
                            descriptor.product_name
                        ),
                    )
                })??;
        let opened_setup_page = handle.opened_setup_page;
        let enabled_remote_debugging = handle.enabled_remote_debugging;
        let focused_setup_address_field = handle.focused_setup_address_field;
        let foregrounded_window = handle.foregrounded_window;
        let injected_global_input = handle.injected_global_input;

        let deadline = std::time::Instant::now() + Duration::from_secs(6);
        let endpoint_result = loop {
            let ports = match loopback_ports_for_exact_pid(pid_u32).await {
                Ok(ports) => ports,
                Err(error) => break Err(error),
            };
            let mut endpoints = Vec::new();
            for port in &ports {
                if let Some(ws_url) = browser_websocket_url(*port).await {
                    endpoints.push((
                        *port,
                        ws_url,
                        "Windows exact browser-pid owner plus /json/version",
                    ));
                }
            }
            if endpoints.is_empty() {
                let correlated = ports
                    .iter()
                    .copied()
                    .filter(|port| !listeners_before.contains(port))
                    .collect::<Vec<_>>();
                if let [port] = correlated.as_slice() {
                    endpoints.push((
                        *port,
                        format!("ws://127.0.0.1:{port}/devtools/browser"), // 【補足】仮の URL
                        "new exact browser-pid listener correlated with approved setup",
                    ));
                } else if correlated.len() > 1 {
                    break Err(refusal(
                        BrowserRefusalCode::BrowserBindingAmbiguous,
                        format!(
                            "{} exposed multiple newly correlated exact-pid listeners",
                            descriptor.product_name
                        ),
                    ));
                }
            }
            match endpoints.as_slice() {
                [(port, ws_url, detail)] => {
                    break Ok(OwnedEndpoint {
                        ws_url: ws_url.clone(),
                        http_port: Some(*port),
                        ownership: EndpointOwnershipProof {
                            method: EndpointOwnershipMethod::ListeningSocketPid,
                            owner_pid: request.pid,
                            listener_pid: None,
                            detail: Some((*detail).to_owned()),
                        },
                    })
                }
                [] if std::time::Instant::now() < deadline => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                [] => {
                    break Err(refusal(
                        BrowserRefusalCode::BrowserRequiresSetup,
                        format!(
                            "{} did not expose a uniquely exact-pid-owned loopback endpoint after the exact setup action",
                            descriptor.product_name
                        ),
                    ))
                }
                _ => {
                    break Err(refusal(
                        BrowserRefusalCode::BrowserBindingAmbiguous,
                        format!(
                            "{} exposed multiple exact-pid-owned endpoint candidates after the exact setup action",
                            descriptor.product_name
                        ),
                    ))
                }
            }
        };
        let endpoint = match endpoint_result {
            Ok(endpoint) => endpoint,
            Err(error) => {
                let error = tokio::task::spawn_blocking(move || handle.abort(error))
                    .await
                    .map_err(|join_error| {
                        refusal(
                            BrowserRefusalCode::BrowserRouteUnavailable,
                            format!("could not roll back browser setup: {join_error}"),
                        )
                    })?;
                return Err(error);
            }
        };
        crate::browser_setup_ui::retain_pending(hwnd, handle)?;

        Ok(ExistingProfileSetupOutcome {
            opened_setup_page,
            closed_setup_page: false,
            enabled_remote_debugging,
            used_bounded_pixel_fallback: false,
            focused_setup_address_field,
            foregrounded_window,
            injected_global_input,
            endpoint: Some(endpoint),
        })
    }

    async fn commit_existing_profile_setup(
        &self,
        request: ExistingProfileSetupRequest,
    ) -> Result<bool, BrowserRefusal> {
        tokio::task::spawn_blocking(move || {
            crate::browser_setup_ui::commit_pending(request.window_id)
        })
        .await
        .map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not commit exact browser setup cleanup: {error}"),
            )
        })?
    }

    async fn abort_existing_profile_setup(
        &self,
        request: ExistingProfileSetupRequest,
        error: BrowserRefusal,
    ) -> BrowserRefusal {
        tokio::task::spawn_blocking(move || {
            crate::browser_setup_ui::abort_pending(request.window_id, error)
        })
        .await
        .unwrap_or_else(|join_error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not roll back exact browser setup: {join_error}"),
            )
        })
    }

    async fn handle_existing_profile_consent(
        &self,
        request: BrowserConsentRequest,
    ) -> Result<BrowserConsentOutcome, BrowserRefusal> {
        crate::browser_consent_ui::handle(request).await
    }

    // 【補足】PID・開始時刻・実行ファイルパスの「指紋」を返す。core はこれを保存し、
    // 後で同じプロセスのままか（PID が再利用されていないか）を照合する。
    async fn process_fingerprint(&self, pid: i64) -> Result<ProcessFingerprint, BrowserRefusal> {
        let pid_u32 = u32::try_from(pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("pid {pid} is outside the Windows process-id range"),
            )
        })?;
        let (start_time, executable) =
            tokio::task::spawn_blocking(move || process_identity(pid_u32))
                .await
                .map_err(|error| {
                    refusal(
                        BrowserRefusalCode::BrowserRouteUnavailable,
                        format!("process fingerprint task failed: {error}"),
                    )
                })??;
        Ok(ProcessFingerprint {
            pid,
            start_time: Some(start_time),
            executable,
        })
    }

    // 【補足】Windows では「既に所有エンドポイントがある」場合のみ成功し、自力でのセットアップは行わない
    // （隔離プロファイルのセットアップは core 側が担当する）。
    async fn prepare_endpoint(
        &self,
        request: PrepareRequest,
    ) -> Result<PrepareOutcome, BrowserRefusal> {
        if let Some(endpoint) = self.discover_owned_endpoint(request.pid).await? {
            return Ok(PrepareOutcome {
                action: PrepareAction::AlreadyPrepared,
                prepared_pid: Some(endpoint.ownership.owner_pid),
                endpoint: Some(endpoint),
                message: "An owned loopback DevTools endpoint is already available.".to_owned(),
                side_effects: Default::default(),
                attachment: None,
            });
        }
        Err(refusal(
            BrowserRefusalCode::BrowserRequiresSetup,
            "No owned endpoint is available. Acting setup is handled by shared core only for a verified driver-owned isolated profile.",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    // 【補足】同じウィンドウ（101）で 2 セッションがそれぞれ別タブを操作する場面を再現。
    // 背面タブ操作では自分だけ非表示、前面タブ操作では操作したセッションだけ表示になることを検証する。
    #[test]
    fn browser_cursor_tracker_shows_only_the_active_tabs_session_per_window() {
        let mut tracker = BrowserCursorTracker::default();
        assert_eq!(
            tracker.update("tab-a", 101, "target-a", false),
            vec![("tab-a".to_owned(), false)]
        );
        assert_eq!(
            tracker.update("tab-b", 101, "target-b", false),
            vec![("tab-b".to_owned(), false)]
        );

        let mut updates = tracker.update("tab-a", 101, "target-a", true);
        updates.sort();
        assert_eq!(
            updates,
            vec![("tab-a".to_owned(), true), ("tab-b".to_owned(), false)]
        );

        let mut updates = tracker.update("tab-b", 101, "target-b", true);
        updates.sort();
        assert_eq!(
            updates,
            vec![("tab-a".to_owned(), false), ("tab-b".to_owned(), true)]
        );
    }

    // 【補足】0.0.0.0（全インターフェース）で待ち受けるポートや、対象外 PID（7）のポートは除外され、
    // ループバック（127.0.0.1 / [::1]）かつ対象 PID のものだけが残ることを検証。
    #[test]
    fn netstat_parser_requires_loopback_listening_and_browser_process_tree() {
        let input = "\
  TCP    127.0.0.1:9222       0.0.0.0:0       LISTENING       42\n\
  TCP    0.0.0.0:9333         0.0.0.0:0       LISTENING       43\n\
  TCP    [::1]:9444           [::]:0          LISTENING       43\n\
  TCP    127.0.0.1:9555       0.0.0.0:0       LISTENING       7\n";
        assert_eq!(
            parse_netstat_loopback_ports(input, &[42, 43]),
            vec![9222, 9444]
        );
    }

    // 【補足】無関係なプロセス（PID 99）のループバックポートは候補に入らないことを検証。
    #[test]
    fn netstat_parser_rejects_unrelated_process_trees() {
        let input = "\
  TCP    127.0.0.1:9222       0.0.0.0:0       LISTENING       42\n\
  TCP    127.0.0.1:9555       0.0.0.0:0       LISTENING       99\n";
        assert_eq!(parse_netstat_loopback_ports(input, &[42, 43]), vec![9222]);
    }

    // 【補足】ポートだけでなく、実際に待ち受けている PID（43）も結果に保持されることを検証（監査証跡用）。
    #[test]
    fn netstat_parser_preserves_the_exact_listener_owner() {
        let input = "\
  TCP    127.0.0.1:9222       0.0.0.0:0       LISTENING       43\n\
  TCP    127.0.0.1:9555       0.0.0.0:0       LISTENING       99\n";
        assert_eq!(
            parse_netstat_loopback_listeners(input, &[42, 43]),
            vec![(9222, 43)]
        );
    }

    // 【補足】子プロセス（43）がポートを持つ場合でも、owner_pid は承認されたルート（42）になり、
    // 実際の所有者は listener_pid と detail に別途残ることを検証。
    #[test]
    fn process_tree_endpoint_uses_the_authorized_root_and_retains_listener_evidence() {
        let endpoint = owned_endpoint_from_listener(
            42,
            9222,
            "ws://127.0.0.1:9222/devtools/browser/id".to_owned(), // 【補足】テスト用 URL
            43,
            "verified process tree",
        );

        assert_eq!(endpoint.ownership.owner_pid, 42);
        assert_eq!(endpoint.ownership.listener_pid, Some(43));
        assert_eq!(endpoint.http_port, Some(9222));
        assert!(endpoint
            .ownership
            .detail
            .as_deref()
            .is_some_and(|detail| detail.contains("exact loopback listener pid 43")));
    }

    // 【補足】候補 0 件 → None（エラーではない）、1 件 → 採用、2 件 → 曖昧として拒否し、
    // detail に両候補のポートと PID が入ることを検証。
    #[test]
    fn owned_endpoint_selection_requires_exactly_one_lifetime_matched_listener() {
        assert!(
            select_unique_owned_endpoint(42, Vec::new(), "verified process tree")
                .expect("empty discovery is not an error")
                .is_none()
        );

        let selected = select_unique_owned_endpoint(
            42,
            vec![(
                9222,
                "ws://127.0.0.1:9222/devtools/browser/edge".to_owned(), // 【補足】ただ一つの候補
                43,
            )],
            "verified process tree",
        )
        .expect("one lifetime-matched listener")
        .expect("selected endpoint");
        assert_eq!(selected.http_port, Some(9222));
        assert_eq!(selected.ownership.listener_pid, Some(43));

        let ambiguous = select_unique_owned_endpoint(
            42,
            vec![
                (
                    9222,
                    "ws://127.0.0.1:9222/devtools/browser/a".to_owned(), // 【補足】1 つ目の候補
                    43,
                ),
                (
                    9333,
                    "ws://127.0.0.1:9333/devtools/browser/b".to_owned(), // 【補足】2 つ目の候補
                    44,
                ),
            ],
            "verified process tree",
        )
        .expect_err("multiple lifetime-matched listeners must be refused");
        assert_eq!(ambiguous.code, BrowserRefusalCode::BrowserBindingAmbiguous);
        let candidates = ambiguous
            .detail
            .as_ref()
            .and_then(|detail| detail.get("candidates"))
            .and_then(serde_json::Value::as_array)
            .expect("candidate detail");
        assert_eq!(candidates.len(), 2);
        assert_eq!(candidates[0]["port"], 9222);
        assert_eq!(candidates[0]["listener_pid"], 43);
        assert_eq!(candidates[1]["port"], 9333);
        assert_eq!(candidates[1]["listener_pid"], 44);
    }

    // 【補足】トークン一致の判定で、"Operator"（opera を含む）や "Knowledge"（edge を含む）を誤判定しないことを検証。
    #[test]
    fn classifier_covers_embedded_and_standalone_chromium() {
        assert!(is_chromium("CuaTestHarness.Electron.exe"));
        assert!(is_chromium("msedge.exe"));
        assert!(!is_chromium("firefox.exe"));
        assert!(!is_chromium("Operator.exe"));
        assert!(!is_chromium("Knowledge.exe"));
    }

    // 【補足】Tauri/WPF 等のネイティブ埋め込みホストだけが子孫（WebView2）の DevTools を使え、
    // Chrome や Electron 自身は使えないこと、msedgewebview2.exe が WebView2 ランタイムと判定されることを検証。
    #[test]
    fn only_native_embedded_hosts_may_use_descendant_owned_devtools() {
        assert!(allows_embedded_descendant_endpoint(
            r"D:\fixtures\CuaTestHarness.Tauri.exe"
        ));
        assert!(allows_embedded_descendant_endpoint(
            r"D:\fixtures\CuaTestHarness.WebView.exe"
        ));
        assert!(!allows_embedded_descendant_endpoint(
            r"C:\Program Files\Google\Chrome\Application\chrome.exe"
        ));
        assert!(!allows_embedded_descendant_endpoint(
            r"D:\fixtures\CuaTestHarness.Electron.exe"
        ));
        assert!(is_embedded_webview_runtime(
            r"C:\Program Files (x86)\Microsoft\EdgeWebView\Application\msedgewebview2.exe"
        ));
        assert!(!is_embedded_webview_runtime(
            r"D:\fixtures\CuaTestHarness.Electron.exe"
        ));
    }

    // 【補足】ルートと同時刻以降に起動したプロセスのみ子孫と認め、ルートより前のものは拒否することを検証。
    #[test]
    fn endpoint_listener_cannot_predate_the_authorized_browser_root() {
        assert!(listener_process_belongs_to_root_lifetime(100, 100));
        assert!(listener_process_belongs_to_root_lifetime(100, 101));
        assert!(!listener_process_belongs_to_root_lifetime(100, 99));
    }

    // 【補足】PID 43 が再利用された状況で、古いプロセス 44（親として 43 を記録）が子孫に紛れ込まないことを検証。
    // ルートとの比較だけでは 44（200 > 100）は通ってしまうため、親子の辺ごとの検証が必要。
    #[test]
    fn lifetime_scoped_tree_validates_every_parent_child_edge() {
        let processes = vec![
            crate::win32::ProcessInfo {
                pid: 42,
                parent_pid: 1,
                name: "msedge.exe".to_owned(),
            },
            crate::win32::ProcessInfo {
                pid: 43,
                parent_pid: 42,
                name: "msedge.exe".to_owned(),
            },
            crate::win32::ProcessInfo {
                pid: 44,
                parent_pid: 43,
                name: "CuaTestHarness.Electron.exe".to_owned(),
            },
            crate::win32::ProcessInfo {
                pid: 45,
                parent_pid: 42,
                name: "msedge.exe".to_owned(),
            },
        ];
        let starts = HashMap::from([
            (42, 100),
            // This pid was reused by a real child of the new browser root.
            // この PID は、新しいブラウザーのルートプロセスの実際の子が再利用した。
            (43, 300),
            // This unrelated process names pid 43 as its parent but predates
            // that incarnation, so validating only against root 42 is unsafe.
            // この無関係のプロセスは親を PID 43 と記録しているが、現在その PID を
            // 使うプロセスより先に存在した。ルートの 42 との関係だけを確認するのは不十分。
            (44, 200),
            (45, 400),
        ]);

        let tree = lifetime_scoped_descendants_from_processes(42, &processes, |pid| {
            starts.get(&pid).copied()
        })
        .expect("live root");
        assert_eq!(tree.pids, vec![42, 43, 45]);
        assert!(!tree.pids.contains(&44));
    }

    // 【補足】開始時刻が取れない PID 43 は除外され、その子 44 も辿られない（安全側に倒す）ことを検証。
    #[test]
    fn lifetime_scoped_tree_drops_unidentifiable_processes_and_their_children() {
        let processes = vec![
            crate::win32::ProcessInfo {
                pid: 42,
                parent_pid: 1,
                name: "chrome.exe".to_owned(),
            },
            crate::win32::ProcessInfo {
                pid: 43,
                parent_pid: 42,
                name: "chrome.exe".to_owned(),
            },
            crate::win32::ProcessInfo {
                pid: 44,
                parent_pid: 43,
                name: "chrome.exe".to_owned(),
            },
        ];
        let starts = HashMap::from([(42, 100), (44, 300)]);

        let tree = lifetime_scoped_descendants_from_processes(42, &processes, |pid| {
            starts.get(&pid).copied()
        })
        .expect("live root");
        assert_eq!(tree.pids, vec![42]);
    }

    // 【補足】netstat 取得後の再確認で、開始時刻が変わった PID（再利用）と消えた PID のリスナーが除外されることを検証。
    #[test]
    fn listener_identity_reproof_drops_recycled_and_vanished_pids() {
        let observed = vec![(9222, 42), (9333, 43), (9444, 44)];
        let expected = HashMap::from([(42, 100), (43, 200), (44, 300)]);
        let current = HashMap::from([
            (42, 100),
            // pid 43 was recycled between the socket snapshot and reproof.
            // ソケットを記録してから所有者を再確認するまでに、PID 43 は再利用された。
            (43, 201),
            // pid 44 vanished and is intentionally absent.
            // PID 44 はすでに消滅したため、意図的に含めていない。
        ]);

        assert_eq!(
            retain_identity_matched_listeners(observed, &expected, |pid| {
                current.get(&pid).copied()
            }),
            vec![(9222, 42)]
        );
    }

    // 【補足】"FirefoxHelper" や "waterfox" のような部分一致は Firefox と判定しないことを検証。
    #[test]
    fn firefox_classifier_uses_product_tokens() {
        assert!(is_firefox("firefox.exe"));
        assert!(is_firefox("Mozilla Firefox.exe"));
        assert!(!is_firefox("FirefoxHelper.exe"));
        assert!(!is_firefox("waterfox.exe"));
    }

    // 【補足】/json/version が返す URL の検証。localhost / [::1] は 127.0.0.1 に正規化され、
    // 別ポート・wss・偽ホスト（127.0.0.1.evil.test）・ユーザー情報付き URL は拒否されることを検証。
    #[test]
    fn discovered_websocket_url_is_canonical_and_keeps_the_attested_port() {
        assert_eq!(
            canonical_discovered_websocket_url("ws://localhost:9222/devtools/browser/id", 9222), // 【補足】localhost の場合
            Some("ws://127.0.0.1:9222/devtools/browser/id".to_owned()) // 【補足】127.0.0.1 に正規化される
        );
        assert_eq!(
            canonical_discovered_websocket_url("ws://[::1]:9222/devtools/browser/id", 9222), // 【補足】IPv6 ループバックの場合
            Some("ws://127.0.0.1:9222/devtools/browser/id".to_owned()) // 【補足】127.0.0.1 に正規化される
        );
        assert_eq!(
            canonical_discovered_websocket_url(
                "ws://127.0.0.1:9333/devtools/browser/foreign", // 【補足】問い合わせと別のポート
                9222
            ),
            None
        );
        assert_eq!(
            canonical_discovered_websocket_url("wss://127.0.0.1:9222/devtools/browser/id", 9222), // 【補足】wss は対象外
            None
        );
        assert_eq!(
            canonical_discovered_websocket_url(
                "ws://127.0.0.1.evil.test:9222/devtools/browser/id", // 【補足】ループバックに見せかけた外部ホスト
                9222
            ),
            None
        );
        assert_eq!(
            canonical_discovered_websocket_url(
                "ws://user@127.0.0.1:9222/devtools/browser/id", // 【補足】ユーザー情報付きは拒否
                9222
            ),
            None
        );
    }

    // 【補足】承認済み URL の再確認では、リテラル IP のみ許可し localhost やパスの無い URL を拒否することを検証。
    #[test]
    fn endpoint_reproof_requires_a_literal_loopback_url() {
        assert_eq!(
            literal_loopback_websocket_port("ws://127.0.0.1:9222/devtools/browser/id"), // 【補足】IPv4 リテラルは許可
            Some(9222)
        );
        assert_eq!(
            literal_loopback_websocket_port("ws://[::1]:9222/devtools/browser/id"), // 【補足】IPv6 リテラルは許可
            Some(9222)
        );
        assert_eq!(
            literal_loopback_websocket_port("ws://localhost:9222/devtools/browser/id"), // 【補足】ホスト名は拒否
            None
        );
        assert_eq!(literal_loopback_websocket_port("ws://127.0.0.1:9222"), None);
    }

    // 【補足】最初の 2 回は空、3 回目で結果が出るプローブを渡し、3 回で止まって結果を返すことを検証。
    // AtomicUsize は非同期クロージャ内からも安全に増やせる呼び出し回数カウンター。
    #[tokio::test]
    async fn endpoint_discovery_retries_only_empty_socket_snapshots() {
        let calls = Arc::new(AtomicUsize::new(0));
        let probe_calls = Arc::clone(&calls);
        let endpoints = retry_empty_endpoint_discovery(4, Duration::ZERO, move || {
            let call = probe_calls.fetch_add(1, Ordering::SeqCst);
            async move {
                if call < 2 {
                    Ok(Vec::new())
                } else {
                    Ok(vec![(
                        9222,
                        "ws://127.0.0.1:9222/devtools/browser/proven".to_owned(), // 【補足】3 回目に見つかる URL
                        43,
                    )])
                }
            }
        })
        .await
        .expect("retry transient empty socket snapshots");

        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert_eq!(
            endpoints,
            vec![(
                9222,
                "ws://127.0.0.1:9222/devtools/browser/proven".to_owned(), // 【補足】3 回目に見つかる URL
                43,
            )]
        );
    }

    // 【補足】一時的にポート一覧が空でも、再試行で期待ポートが見つかれば true になることを検証。
    #[tokio::test]
    async fn endpoint_ownership_retries_transient_socket_snapshots() {
        let calls = Arc::new(AtomicUsize::new(0));
        let probe_calls = Arc::clone(&calls);
        let owned = retry_port_ownership(4, Duration::ZERO, 9222, move || {
            let call = probe_calls.fetch_add(1, Ordering::SeqCst);
            async move {
                if call < 2 {
                    Ok(Vec::new())
                } else {
                    Ok(vec![9222])
                }
            }
        })
        .await
        .expect("retry transient socket snapshots");

        assert!(owned);
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    // 【補足】別ポートしか無ければ全回数を試して false、エラーなら 1 回目で即座にエラーを返すことを検証。
    #[tokio::test]
    async fn endpoint_ownership_exhausts_wrong_ports_and_fails_fast_on_errors() {
        let wrong_calls = Arc::new(AtomicUsize::new(0));
        let probe_calls = Arc::clone(&wrong_calls);
        let owned = retry_port_ownership(3, Duration::ZERO, 9222, move || {
            probe_calls.fetch_add(1, Ordering::SeqCst);
            async { Ok(vec![9333]) }
        })
        .await
        .expect("wrong ports are a clean ownership miss");
        assert!(!owned);
        assert_eq!(wrong_calls.load(Ordering::SeqCst), 3);

        let error_calls = Arc::new(AtomicUsize::new(0));
        let probe_calls = Arc::clone(&error_calls);
        let result = retry_port_ownership(3, Duration::ZERO, 9222, move || {
            probe_calls.fetch_add(1, Ordering::SeqCst);
            async {
                Err(refusal(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    "socket inventory failed",
                ))
            }
        })
        .await;
        assert!(result.is_err());
        assert_eq!(error_calls.load(Ordering::SeqCst), 1);
    }
}
