//! Linux identity and endpoint evidence for the first-class browser tools.
//!
//! ブラウザー専用ツールが Linux 上でプロセスの同一性と
//! エンドポイントとの対応を確認するための情報。

// 【補足】このファイルの役割:
// cua-driver-core/src/browser/platform.rs の BrowserPlatform トレイト（OS ごとのブラウザ操作の窓口）を
// Linux 向けに実装する LinuxBrowserPlatform を定義する。主な責務は次のとおり。
// - プロセスがブラウザか（Chromium 系 / Firefox）を判定する（classify_browser）
// - ブラウザの DevTools（CDP: Chrome DevTools Protocol）の WebSocket エンドポイントを探し、
//   それが「利用者が承認したブラウザプロセス自身のもの」だと /proc を使って証明する
//   （別プロセスが立てた偽エンドポイントに接続し、なりすまされるのを防ぐため）
// - 既存プロファイルでリモートデバッグを有効化する設定画面の操作（browser_setup_ui.rs へ委譲）と、
//   同意ダイアログの処理（browser_consent_ui.rs へ委譲）
// - ブラウザ操作時のエージェントカーソル（画面上の仮想カーソル）表示
// 生成箇所: platform-linux/src/tools/impl_.rs（LinuxBrowserPlatform::new / default）。
// 【補足】Linux の /proc はカーネルがプロセス情報をファイルとして公開する仮想ファイルシステム。
// /proc/<pid>/cmdline（起動引数）、/proc/<pid>/fd（開いているファイル/ソケット）、
// /proc/net/tcp（TCP ソケット一覧）などを読んで所有関係を確認している。

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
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

// Adapted from trycua/cua #3778 (MIT); only the existing native browser tools use this.
// trycua/cua の #3778（MIT ライセンス）を元に改変したもの。既存のネイティブブラウザツールだけが使う。
// 【補足】cursor_registry はセッションごとのエージェントカーソル設定（有効/無効・位置）を保持する共有レジストリ。
// browser_cursors は「どのセッションがどのウィンドウ・どのタブ（CDP ターゲット）を操作中か」の追跡表。
pub struct LinuxBrowserPlatform {
    cursor_registry: Arc<cursor_overlay::CursorRegistry>,
    browser_cursors: Mutex<BrowserCursorTracker>,
}
// 【補足】1 つのセッションが最後に操作したブラウザウィンドウ（X11 window ID）とタブ（CDP target ID）の組。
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
    // 【補足】session の操作先を記録し、「どのセッションのカーソルを表示すべきか」を (セッション名, 表示可否) の
    // 一覧で返す。同じウィンドウを複数セッションが共有する場合、今まさに操作したセッションの、
    // 操作中タブのカーソルだけを表示し、他のセッションのカーソルは隠す（重なって紛らわしくならないように）。
    // 操作したタブが非アクティブ（裏のタブ）なら、そのセッションのカーソルだけを非表示にする。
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

impl LinuxBrowserPlatform {
    pub fn new(cursor_registry: Arc<cursor_overlay::CursorRegistry>) -> Self {
        Self {
            cursor_registry,
            browser_cursors: Mutex::new(BrowserCursorTracker::default()),
        }
    }
}
impl Default for LinuxBrowserPlatform {
    fn default() -> Self {
        Self::new(Arc::new(cursor_overlay::CursorRegistry::new()))
    }
}

fn refusal(code: BrowserRefusalCode, message: impl Into<String>) -> BrowserRefusal {
    BrowserRefusal::new(code, message)
}

// 【補足】実行ファイルパスやプロセス名から Chromium 系ブラウザ（Electron アプリ含む）かを判定する。
// 英数字以外で区切ったトークン単位で完全一致させるので、"ledger-service" のような
// 「edge」を部分文字列に含むだけの名前は誤判定しない（テスト classifier_covers_... 参照）。
fn is_chromium(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    let products = [
        "chrome", "chromium", "electron", "brave", "edge", "msedge", "vivaldi", "opera", "arc",
        "thorium", "iridium", "yandex",
    ];
    name.split(|ch: char| !ch.is_ascii_alphanumeric())
        .any(|token| products.contains(&token))
}

// 【補足】空白区切りの各単語について、パスの最後の要素（ファイル名）が "firefox" かを判定する。
// "firefox-helper" や "waterfox" は別物として扱う。
fn is_firefox(name: &str) -> bool {
    name.to_ascii_lowercase().split_whitespace().any(|word| {
        word.rsplit(['/', '\\'])
            .next()
            .unwrap_or(word)
            .trim_end_matches(".exe")
            == "firefox"
    })
}

// 【補足】実行ファイルパスのトークンから具体的なブラウザ製品を特定する。
// 例: "/opt/google/chrome/chrome" は google と chrome を含むので GoogleChrome。
// 判定順に意味があり（Chrome を Chromium より先に判定する等）、より具体的な製品を優先している。
// 結果は default_user_data_dir() でのプロファイル位置の推定などに使われる。
fn browser_product(identity: &str) -> BrowserProduct {
    let tokens = identity
        .to_ascii_lowercase()
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|token| !token.is_empty())
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let has = |values: &[&str]| tokens.iter().any(|token| values.contains(&token.as_str()));
    if has(&["google"]) && has(&["chrome"]) {
        BrowserProduct::GoogleChrome
    } else if has(&["msedge"]) || (has(&["microsoft"]) && has(&["edge"])) {
        BrowserProduct::MicrosoftEdge
    } else if has(&["chromium"]) {
        BrowserProduct::Chromium
    } else if has(&["brave"]) {
        BrowserProduct::Brave
    } else if has(&["vivaldi"]) {
        BrowserProduct::Vivaldi
    } else if has(&["opera"]) {
        BrowserProduct::Opera
    } else if has(&["electron"]) {
        BrowserProduct::Electron
    } else if has(&["firefox"]) {
        BrowserProduct::Firefox
    } else {
        BrowserProduct::Other
    }
}

// 【補足】WebSocket URL がループバック（自機: 127.0.0.1 / localhost / [::1]）宛てならそのポート番号を返す。
// 外部ホストや 0.0.0.0 宛ての URL は None（信頼しない）。外部へ CDP 接続してしまう事故を防ぐ。
fn loopback_websocket_port(url: &str) -> Option<u16> {
    ["ws://127.0.0.1:", "ws://localhost:", "ws://[::1]:"]
        .iter()
        .find_map(|prefix| {
            url.strip_prefix(prefix)?
                .split('/')
                .next()?
                .parse::<u16>()
                .ok()
        })
}

// 【補足】/proc/net/tcp（または tcp6）の内容を解析し、ループバックで LISTEN 中のソケットの
// (ポート番号, ソケット inode 番号) を返す。
// - 1 行目はヘッダーなので skip(1)
// - fields[3] の "0A" は TCP 状態 LISTEN を表す 16 進コード
// - fields[1] は "16 進 IP:16 進ポート"。0100007F は 127.0.0.1 をリトルエンディアンで表したもの、
//   長い方は IPv6 の ::1
// - fields[9] がソケットの inode 番号。これを /proc/<pid>/fd のリンク先と照合して所有プロセスを特定する
fn parse_proc_net_loopback_listeners(text: &str) -> Vec<(u16, u64)> {
    text.lines()
        .skip(1)
        .filter_map(|line| {
            let fields = line.split_whitespace().collect::<Vec<_>>();
            if fields.len() < 10 || fields[3] != "0A" {
                return None;
            }
            let (address, port) = fields[1].split_once(':')?;
            let loopback = address == "0100007F" || address == "00000000000000000000000001000000";
            if !loopback {
                return None;
            }
            Some((
                u16::from_str_radix(port, 16).ok()?,
                fields[9].parse::<u64>().ok()?,
            ))
        })
        .collect()
}

// 【補足】(子 pid, 親 pid) の組の一覧から、root とその子孫すべての pid 集合を幅優先探索（BFS）で求める。
// family.insert() が false（既に訪問済み）なら再度キューに入れないので、循環があっても止まる。
fn descendant_pids(root: i64, relationships: impl IntoIterator<Item = (i64, i64)>) -> HashSet<i64> {
    let mut children = HashMap::<i64, Vec<i64>>::new();
    for (pid, parent) in relationships {
        children.entry(parent).or_default().push(pid);
    }
    let mut family = HashSet::from([root]);
    let mut pending = VecDeque::from([root]);
    while let Some(parent) = pending.pop_front() {
        for child in children.get(&parent).into_iter().flatten() {
            if family.insert(*child) {
                pending.push_back(*child);
            }
        }
    }
    family
}

// 【補足】/proc 配下の全プロセスの status ファイルから PPid（親 pid）を読み取り、root のプロセスツリーを求める。
// root が既に終了していれば BrowserBindingStale（承認したブラウザがもう居ない）を返す。
fn process_family_pids(root: i64) -> Result<HashSet<i64>, BrowserRefusal> {
    if !std::path::Path::new(&format!("/proc/{root}")).exists() {
        return Err(refusal(
            BrowserRefusalCode::BrowserBindingStale,
            format!("browser process {root} is no longer available"),
        ));
    }
    let relationships = std::fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let pid = entry.file_name().to_string_lossy().parse::<i64>().ok()?;
            let status = std::fs::read_to_string(entry.path().join("status")).ok()?;
            let parent = status
                .lines()
                .find_map(|line| line.strip_prefix("PPid:"))?
                .trim()
                .parse::<i64>()
                .ok()?;
            Some((pid, parent))
        });
    Ok(descendant_pids(root, relationships))
}

// 【補足】プロセスツリー内の各プロセスが開いているソケットの inode 番号を集める。
// /proc/<pid>/fd/* はシンボリックリンクで、ソケットなら "socket:[12345]" という形のリンク先になる。
// 権限不足などで読めないプロセスは黙ってスキップする。
fn socket_inodes_for_process_tree(pid: i64) -> Result<HashSet<u64>, BrowserRefusal> {
    let process_family = process_family_pids(pid)?;
    let mut inodes = HashSet::new();
    for owner_pid in process_family {
        let Ok(directory) = std::fs::read_dir(format!("/proc/{owner_pid}/fd")) else {
            continue;
        };
        inodes.extend(
            directory
                .flatten()
                .filter_map(|entry| std::fs::read_link(entry.path()).ok())
                .filter_map(|target| {
                    let target = target.to_string_lossy();
                    target
                        .strip_prefix("socket:[")
                        .and_then(|value| value.strip_suffix(']'))
                        .and_then(|value| value.parse::<u64>().ok())
                }),
        );
    }
    Ok(inodes)
}

// 【補足】指定ブラウザ（とその子孫）が所有する、ループバックで LISTEN 中のポート一覧を返す。
// 手順: 1. 所有ソケットの inode 集合を得る 2. /proc/net/tcp と tcp6 の LISTEN ソケットを列挙
// 3. inode が所有集合に含まれるものだけ残す 4. ソート・重複除去。
// 「このポートは本当にこのブラウザが開いたものか」を証明する中心的な処理。
fn loopback_ports_for_pid(pid: i64) -> Result<Vec<u16>, BrowserRefusal> {
    // Chromium may delegate its DevTools listener to a utility child. Core's
    // ownership contract explicitly accepts the approved browser PID or one
    // of its children, so inspect the bounded descendant tree as well as the
    // root process while still attributing the result to the approved root.
    // Chromium は DevTools のリスナーをユーティリティー子プロセスに任せることが
    // ある。コアの所有権に関する取り決めは、承認されたブラウザー PID 自身と
    // その子を明示的に認めているため、ルートプロセスに加えて範囲を限定した
    // 子孫ツリーも調べる。結果の帰属先は承認済みのルートのままとする。
    let owned = socket_inodes_for_process_tree(pid)?;
    let mut listeners = Vec::new();
    for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
        if let Ok(text) = std::fs::read_to_string(path) {
            listeners.extend(
                parse_proc_net_loopback_listeners(&text)
                    .into_iter()
                    .filter(|(_, inode)| owned.contains(inode))
                    .map(|(port, _)| port),
            );
        }
    }
    listeners.sort_unstable();
    listeners.dedup();
    Ok(listeners)
}

// 【補足】Chromium がプロファイルディレクトリに書き出す DevToolsActivePort ファイルを解析する。
// 形式は「1 行目: ポート番号、2 行目: /devtools/browser/<ID>」の 2 行ちょうど。
// 行数が違う、パスが /devtools/browser/ で始まらない、ID に英数字・-・_ 以外（`..` など）を含む
// 場合は None とし、改ざん・想定外のファイルを信用しない。
fn parse_devtools_active_port(text: &str) -> Option<(u16, &str)> {
    let mut lines = text.lines().map(str::trim).filter(|line| !line.is_empty());
    let port = lines.next()?.parse::<u16>().ok()?;
    let path = lines.next()?;
    if lines.next().is_some() {
        return None;
    }
    let instance = path.strip_prefix("/devtools/browser/")?;
    (!instance.is_empty()
        && instance
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'))
    .then_some((port, path))
}

// 【補足】--user-data-dir 指定が無いときに使われる、製品ごとの既定プロファイルディレクトリ（~/.config/...）。
// 既定パスが分かっている Chrome / Edge / Chromium 以外は None。
fn default_user_data_dir(product: BrowserProduct) -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    let relative = match product {
        BrowserProduct::GoogleChrome => ".config/google-chrome",
        BrowserProduct::MicrosoftEdge => ".config/microsoft-edge",
        BrowserProduct::Chromium => ".config/chromium",
        _ => return None,
    };
    Some(home.join(relative))
}

// 【補足】ブラウザプロセスが使っているプロファイルディレクトリ（user data dir）を特定する。
// /proc/<pid>/cmdline は起動引数を NUL（\0）区切りで並べたもの。
// - `--user-data-dir=PATH` と `--user-data-dir PATH` の両形式を拾う
// - 指定なし → 実行ファイルから製品を判定し既定ディレクトリを使う
// - 相対パス 1 つ → プロセスのカレントディレクトリ（/proc/<pid>/cwd）基準で絶対化
// - 異なる指定が複数 → どれが本物か決められないので BrowserBindingAmbiguous
fn user_data_dir_for_pid(pid: i64) -> Result<Option<PathBuf>, BrowserRefusal> {
    let bytes = std::fs::read(format!("/proc/{pid}/cmdline")).map_err(|_| {
        refusal(
            BrowserRefusalCode::BrowserBindingStale,
            format!("browser process {pid} is no longer available"),
        )
    })?;
    let args = bytes
        .split(|byte| *byte == 0)
        .filter(|arg| !arg.is_empty())
        .map(|arg| String::from_utf8_lossy(arg).into_owned())
        .collect::<Vec<_>>();
    let mut directories = Vec::new();
    for (index, arg) in args.iter().enumerate() {
        if let Some(path) = arg.strip_prefix("--user-data-dir=") {
            if !path.is_empty() {
                directories.push(PathBuf::from(path));
            }
        } else if arg == "--user-data-dir" {
            if let Some(path) = args.get(index + 1).filter(|path| !path.is_empty()) {
                directories.push(PathBuf::from(path));
            }
        }
    }
    directories.sort();
    directories.dedup();
    match directories.as_slice() {
        [] => {
            let Some(executable) = std::fs::read_link(format!("/proc/{pid}/exe"))
                .ok()
                .map(|path| path.to_string_lossy().into_owned())
            else {
                return Ok(None);
            };
            Ok(default_user_data_dir(browser_product(&executable)))
        }
        [path] if path.is_absolute() => Ok(Some(path.clone())),
        [path] => {
            let cwd = std::fs::read_link(format!("/proc/{pid}/cwd")).map_err(|_| {
                refusal(
                    BrowserRefusalCode::BrowserBindingStale,
                    format!("browser process {pid} working directory is unavailable"),
                )
            })?;
            Ok(Some(cwd.join(path)))
        }
        _ => Err(refusal(
            BrowserRefusalCode::BrowserBindingAmbiguous,
            "browser process has multiple distinct --user-data-dir arguments",
        )),
    }
}

// 【補足】DevToolsActivePort ファイル経由でエンドポイントを見つける、最も確実な方法。
// 1. プロファイルディレクトリを特定し DevToolsActivePort を読む（無ければ None）
// 2. 内容を厳密に解析（不正なら BrowserEndpointOwnerMismatch）
// 3. 書かれたポートが、本当にこのプロセスツリーの LISTEN ソケットかを /proc で確認
//    （古いファイルが残っているだけ等で一致しなければ None）
// ファイルとソケット所有者の 2 つの証拠がそろったときだけ OwnedEndpoint を返す。
fn active_port_endpoint(pid: i64) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
    let Some(user_data_dir) = user_data_dir_for_pid(pid)? else {
        return Ok(None);
    };
    let text = match std::fs::read_to_string(user_data_dir.join("DevToolsActivePort")) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not read the browser's DevToolsActivePort file: {error}"),
            ))
        }
    };
    let Some((port, path)) = parse_devtools_active_port(&text) else {
        return Err(refusal(
            BrowserRefusalCode::BrowserEndpointOwnerMismatch,
            "the browser's DevToolsActivePort file did not contain one exact browser endpoint",
        ));
    };
    if !loopback_ports_for_pid(pid)?.contains(&port) {
        return Ok(None);
    }
    Ok(Some(OwnedEndpoint {
        ws_url: format!("ws://127.0.0.1:{port}{path}"),
        http_port: Some(port),
        ownership: EndpointOwnershipProof {
            method: EndpointOwnershipMethod::DevtoolsActivePortsFile,
            owner_pid: pid,
            listener_pid: None,
            detail: Some(
                "exact /proc argv profile port file plus loopback socket inode owner".to_owned(),
            ),
        },
    }))
}

// 【補足】プロセスの「指紋」として (起動時刻, 実行ファイルパス) を返す。
// pid は終了後に別プロセスへ再利用されうるため、pid だけでなく起動時刻も比べて同一プロセスか判定する。
// /proc/<pid>/stat はプロセス名が括弧内に入り、名前に空白や ')' を含みうるので、最後の ')' より後ろを
// 空白分割する。その 20 番目（nth(19)）が starttime（起動時刻、ブートからのクロックティック数）。
fn process_identity(pid: i64) -> Result<(u64, Option<String>), BrowserRefusal> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).map_err(|_| {
        refusal(
            BrowserRefusalCode::BrowserBindingStale,
            format!("browser process {pid} is no longer available"),
        )
    })?;
    let tail = stat
        .rsplit_once(')')
        .map(|(_, tail)| tail.trim())
        .ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not parse process identity for pid {pid}"),
            )
        })?;
    let started = tail
        .split_whitespace()
        .nth(19)
        .and_then(|value| value.parse::<u64>().ok())
        .ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not parse process start time for pid {pid}"),
            )
        })?;
    let executable = std::fs::read_link(format!("/proc/{pid}/exe"))
        .ok()
        .map(|path| path.to_string_lossy().into_owned());
    Ok((started, executable))
}

// 【補足】ポートに素の HTTP リクエスト `GET /json/version` を送り、Chromium が返す JSON から
// ブラウザ全体用の webSocketDebuggerUrl を取り出す。HTTP クライアントライブラリを使わず TCP で直接話している。
// - 全体を 2 秒でタイムアウト、応答は 256KiB を超えたら打ち切り（悪意ある/壊れたサーバー対策）
// - Content-Length 分の本文がそろったら読み込みを終える
// - 返ってきた URL のポートが問い合わせたポートと一致する場合だけ採用（別ポートへ誘導されるのを防ぐ）
// 失敗はすべて None（このポートは DevTools ではなかった扱い）。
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
        let url = value.get("webSocketDebuggerUrl")?.as_str()?.to_owned();
        (loopback_websocket_port(&url) == Some(port)).then_some(url)
    })
    .await
    .ok()
    .flatten()
}

// 【補足】BrowserPlatform トレイトの Linux 実装。#[async_trait] はトレイト内で async fn を使うためのマクロ。
// 各メソッドは cua-driver-core のブラウザツール（browser_prepare など）から呼ばれる。
// /proc や X11 へのアクセスはブロッキング I/O なので、多くを tokio::task::spawn_blocking で別スレッドに逃がす。
#[async_trait]
impl BrowserPlatform for LinuxBrowserPlatform {
    // 【補足】CDP 経由のブラウザ操作（クリック・入力など）を、画面上のエージェントカーソルで可視化する。
    // 1. セッションが無効/終了済みなら何もしない
    // 2. BrowserCursorTracker で各セッションのカーソル表示可否を更新し、オーバーレイに SetEnabled を送る
    // 3. 操作対象のタブがアクティブでカーソル有効、かつ画面座標が有限値なら、
    //    カーソルをブラウザウィンドウの上に固定（PinAbove）してアニメーション移動し、位置を記録
    // 4. クリック系・入力・ドラッグ操作ならクリックの波紋（ClickPulse）を表示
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
            crate::overlay::send_command_for(
                key,
                cursor_overlay::OverlayCommand::SetEnabled(enabled),
            );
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

        crate::overlay::send_command_for(
            action.session.clone(),
            cursor_overlay::OverlayCommand::PinAbove(action.window_id),
        );
        crate::overlay::animate_cursor_to_for(action.session.clone(), screen_x, screen_y).await;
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
            crate::overlay::send_command_for(
                action.session,
                cursor_overlay::OverlayCommand::ClickPulse {
                    x: screen_x,
                    y: screen_y,
                },
            );
        }
    }

    // 【補足】Linux での制約を呼び出し側に伝える: CDP の信頼入力（Input ドメイン）を使うと、
    // 単独ブラウザウィンドウが前面化されてしまい、バックグラウンドのまま操作できない。
    fn standalone_trusted_input_background_limitation(&self) -> Option<&'static str> {
        Some("Chromium's trusted CDP Input route activates its standalone browser window on Linux")
    }

    // 【補足】pid のプロセスがブラウザかどうか・エンジン（Chromium/Gecko）・製品名を判定する。
    // 判定には実行ファイルパス（/proc/<pid>/exe）を優先し、取れなければプロセス名を使う。
    // CDP に対応する（supports_cdp）のは Chromium 系のみ。
    async fn classify_browser(&self, pid: i64) -> Result<BrowserClassification, BrowserRefusal> {
        let pid_u32 = u32::try_from(pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("pid {pid} is outside the Linux process-id range"),
            )
        })?;
        let (process, executable) = tokio::task::spawn_blocking(move || {
            let process = crate::proc_fs::list_processes()
                .into_iter()
                .find(|process| process.pid == pid_u32);
            let executable = std::fs::read_link(format!("/proc/{pid}/exe"))
                .ok()
                .map(|path| path.to_string_lossy().into_owned());
            (process, executable)
        })
        .await
        .ok()
        .and_then(|(process, executable)| process.map(|process| (process, executable)))
        .ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserBindingStale,
                format!("browser process {pid} is no longer available"),
            )
        })?;
        let identity = executable
            .filter(|path| !path.is_empty())
            .unwrap_or_else(|| process.name.clone());
        let chromium = is_chromium(&identity);
        let gecko = is_firefox(&identity);
        let product_kind = browser_product(&identity);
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
            product: Some(process.name),
            channel: None,
            supports_cdp: chromium,
        })
    }

    // 【補足】X11 のウィンドウ一覧から、pid が所有する window_id のウィンドウ情報（タイトル・位置・サイズ）を返す。
    // 所有の証拠は X11 の _NET_WM_PID プロパティ（ウィンドウを作ったプロセスの pid）。
    // 見つからなければ、ウィンドウが閉じた等として BrowserBindingStale。
    async fn native_window(
        &self,
        pid: i64,
        window_id: u64,
    ) -> Result<NativeWindowInfo, BrowserRefusal> {
        let pid_u32 = u32::try_from(pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("pid {pid} is outside the Linux process-id range"),
            )
        })?;

        let window = tokio::task::spawn_blocking(move || {
            crate::x11::list_windows(Some(pid_u32))
                .into_iter()
                .find(|window| window.xid == window_id)
        })
        .await
        .ok()
        .flatten()
        .ok_or_else(|| {
            refusal(
                BrowserRefusalCode::BrowserBindingStale,
                format!("X11 window {window_id} is not owned by pid {pid}"),
            )
        })?;
        Ok(NativeWindowInfo {
            pid,
            window_id,
            title: window.title,
            bounds: Rect::new(
                f64::from(window.x),
                f64::from(window.y),
                f64::from(window.width),
                f64::from(window.height),
            ),
            geometry_exact: true,
            ownership: NativeOwnershipProof {
                method: NativeOwnershipMethod::PlatformAttested,
                owner_pid: pid,
                detail: Some(
                    "X11 _NET_WM_PID corroborated independently by the owned endpoint pid"
                        .to_owned(),
                ),
            },
        })
    }

    // 【補足】pid が所有するウィンドウが window_id のただ 1 つだけかを返す。
    // 複数ウィンドウがあると、CDP 側のタブとネイティブウィンドウの対応が曖昧になるため、呼び出し側の判断材料にする。
    async fn is_only_exact_native_window(
        &self,
        pid: i64,
        window_id: u64,
    ) -> Result<Option<bool>, BrowserRefusal> {
        let pid_u32 = u32::try_from(pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                format!("pid {pid} is outside the Linux process-id range"),
            )
        })?;

        let owned = tokio::task::spawn_blocking(move || {
            crate::x11::list_windows(Some(pid_u32))
                .into_iter()
                .map(|window| u64::from(window.xid))
                .collect::<Vec<_>>()
        })
        .await
        .map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not enumerate X11 browser windows: {error}"),
            )
        })?;
        Ok(Some(owned.len() == 1 && owned[0] == window_id))
    }

    // 【補足】承認済みブラウザが所有する DevTools エンドポイントを探す。
    // まず DevToolsActivePort ファイルを試し、無ければ所有 LISTEN ポートに /json/version を順に問い合わせ、
    // 最初に応答したものを返す（複数あっても最初の 1 つ）。
    async fn discover_owned_endpoint(
        &self,
        pid: i64,
    ) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
        if let Some(endpoint) = active_port_endpoint(pid)? {
            return Ok(Some(endpoint));
        }
        let ports = tokio::task::spawn_blocking(move || loopback_ports_for_pid(pid))
            .await
            .map_err(|error| {
                refusal(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    format!("listener inspection task failed: {error}"),
                )
            })??;
        for port in ports {
            if let Some(ws_url) = browser_websocket_url(port).await {
                return Ok(Some(OwnedEndpoint {
                    ws_url,
                    http_port: Some(port),
                    ownership: EndpointOwnershipProof {
                        method: EndpointOwnershipMethod::ListeningSocketPid,
                        owner_pid: pid,
                        listener_pid: None,
                        detail: Some("/proc socket inode owner".to_owned()),
                    },
                }));
            }
        }
        Ok(None)
    }

    // 【補足】利用者の既存プロファイル（普段使いのブラウザ）向けのエンドポイント探索。
    // discover_owned_endpoint と違い、/json/version に応答するポートが複数あれば
    // どれを使うべきか決められないため BrowserBindingAmbiguous で拒否する（より厳格）。
    async fn discover_existing_profile_endpoint(
        &self,
        pid: i64,
    ) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
        if let Some(endpoint) = active_port_endpoint(pid)? {
            return Ok(Some(endpoint));
        }
        let ports = tokio::task::spawn_blocking(move || loopback_ports_for_pid(pid))
            .await
            .map_err(|error| {
                refusal(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    format!("listener inspection task failed: {error}"),
                )
            })??;
        let mut discovered = Vec::new();
        for port in ports {
            if let Some(ws_url) = browser_websocket_url(port).await {
                discovered.push((port, ws_url));
            }
        }
        match discovered.as_slice() {
            [] => Ok(None),
            [(port, ws_url)] => Ok(Some(OwnedEndpoint {
                ws_url: ws_url.clone(),
                http_port: Some(*port),
                ownership: EndpointOwnershipProof {
                    method: EndpointOwnershipMethod::ListeningSocketPid,
                    owner_pid: pid,
                    listener_pid: None,
                    detail: Some("/proc owner plus /json/version".to_owned()),
                },
            })),
            _ => Err(refusal(
                BrowserRefusalCode::BrowserBindingAmbiguous,
                "multiple browser-level DevTools endpoints are owned by the approved process",
            )),
        }
    }

    // 【補足】以前承認したエンドポイント URL が、今も同じプロセスの所有ポートかを再証明する（再接続時など）。
    // URL がループバックでなければ拒否、ポートがもう所有されていなければ None。
    async fn reprove_existing_profile_endpoint(
        &self,
        pid: i64,
        expected_ws_url: &str,
    ) -> Result<Option<OwnedEndpoint>, BrowserRefusal> {
        let Some(port) = loopback_websocket_port(expected_ws_url) else {
            return Err(refusal(
                BrowserRefusalCode::BrowserEndpointOwnerMismatch,
                "the approved existing-profile endpoint is not loopback-only",
            ));
        };
        let ports = tokio::task::spawn_blocking(move || loopback_ports_for_pid(pid))
            .await
            .map_err(|error| {
                refusal(
                    BrowserRefusalCode::BrowserRouteUnavailable,
                    format!("listener inspection task failed: {error}"),
                )
            })??;
        if !ports.contains(&port) {
            return Ok(None);
        }
        Ok(Some(OwnedEndpoint {
            ws_url: expected_ws_url.to_owned(),
            http_port: Some(port),
            ownership: EndpointOwnershipProof {
                method: EndpointOwnershipMethod::ListeningSocketPid,
                owner_pid: pid,
                listener_pid: None,
                detail: Some("/proc owner of exact approved endpoint".to_owned()),
            },
        }))
    }

    // 【補足】既存プロファイルのブラウザで、設定画面（Chrome なら chrome://inspect/#remote-debugging）を UI 操作してリモートデバッグを有効化し、
    // 新しく現れたエンドポイントを特定する。全体の流れ:
    // 1. 製品ごとの設定手順（descriptor）を取得。未対応製品なら拒否
    // 2. 操作前の LISTEN ポート一覧（listeners_before）を記録しておく
    // 3. browser_setup_ui::enable() で設定画面を開きトグルを有効化（handle に後始末用の情報が入る）
    // 4. 最大 6 秒、100ms 間隔でエンドポイントの出現を待つ（下の loop）
    // 5. 成功なら handle を retain_pending() で保留し、後の commit/abort に備える
    // 6. 失敗時は handle.abort() で設定を元に戻す。ただし「有効化は成功したが再起動待ち」は例外（後述）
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
                "the approved browser pid is outside the Linux process-id range",
            )
        })?;
        // Window cardinality is deliberately NOT a precondition here. Setup acts
        // inside one named window, and `browser_setup_ui` proves that window's
        // identity directly by resolving the native window to exactly one
        // accessibility top-level before it matches or actuates any control. A
        // process owning several windows is the ordinary case for a browser and
        // says nothing about whether the driver can act precisely; refusing on
        // it made the whole existing-profile route unreachable for most real
        // sessions. Where identity genuinely cannot be established — a generic
        // Wayland session with no compositor window list — that same proof fails
        // and setup refuses with a reason that names the cause.
        // ここではウィンドウ数を前提条件にしない。セットアップは指定された一つのウィンドウの中で行い、
        // `browser_setup_ui` はコントロールを照合したり操作したりする前に、ネイティブウィンドウが
        // アクセシビリティー上のただ一つのトップレベルに対応することを直接確認する。ブラウザーの
        // プロセスが複数ウィンドウを所有するのは普通で、個々を正確に操作できるかとは関係がない。
        // 複数だからと拒否していたときは、実際のセッションの大半で既存プロファイルの経路が
        // 使えなかった。コンポジターがウィンドウ一覧を提供しない一般的な Wayland セッションなど、
        // 本当に識別できない場合はこの確認が失敗し、セットアップは理由を添えて拒否される。
        let window_id = request.window_id;
        let listeners_before =
            tokio::task::spawn_blocking(move || loopback_ports_for_pid(request.pid))
                .await
                .map_err(|error| {
                    refusal(
                        BrowserRefusalCode::BrowserRouteUnavailable,
                        format!("listener inspection task failed: {error}"),
                    )
                })??;
        let handle = tokio::task::spawn_blocking(move || {
            crate::browser_setup_ui::enable(pid_u32, window_id, descriptor)
        })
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

        // 【補足】エンドポイント出現待ちのループ。`break 値` でループ自体が値を返す（Rust の loop は式）。
        // 各周回で: (a) DevToolsActivePort を確認 → (b) 所有ポートに /json/version を問い合わせ →
        // (c) どれも応答しないなら「設定操作の前には無かった新しい所有ポート」がちょうど 1 つあるかを見る。
        // 候補が 1 つなら成功、0 なら期限まで待機、複数なら曖昧として拒否。
        let deadline = std::time::Instant::now() + Duration::from_secs(6);
        let endpoint_result = loop {
            match active_port_endpoint(request.pid) {
                Ok(Some(endpoint)) => break Ok(endpoint),
                Ok(None) => {}
                Err(error) => break Err(error),
            }
            let ports = match tokio::task::spawn_blocking(move || {
                loopback_ports_for_pid(request.pid)
            })
            .await
            {
                Ok(Ok(ports)) => ports,
                Ok(Err(error)) => break Err(error),
                Err(error) => {
                    break Err(refusal(
                        BrowserRefusalCode::BrowserRouteUnavailable,
                        format!("listener inspection task failed: {error}"),
                    ))
                }
            };
            let mut endpoints = Vec::new();
            for port in &ports {
                if let Some(ws_url) = browser_websocket_url(*port).await {
                    endpoints.push((*port, ws_url, "/proc owner plus /json/version"));
                }
            }
            if endpoints.is_empty() {
                let correlated = ports
                    .iter()
                    .copied()
                    .filter(|port| !listeners_before.contains(port))
                    .collect::<Vec<_>>();
                if let [port] = correlated.as_slice() {
                    // Chromium's consent-gated server intentionally disables
                    // `/json/*` discovery and accepts the stable browser route
                    // without a UUID. The exact setup action plus the newly
                    // PID-owned listener proves which approval server this is.
                    //
                    // 日本語
                    // Chromium の「同意が必要な」デバッグサーバーは、意図的に `/json/*` による探索を無効にしており、
                    // UUID なしの固定ブラウザ経路（/devtools/browser）で接続を受け付ける。
                    // 正確な設定操作を行ったことと、その直後にこの PID が所有する新しいリスナーが現れたことの
                    // 2 点をもって、これがどの承認サーバーかを証明する。
                    endpoints.push((
                        *port,
                        format!("ws://127.0.0.1:{port}/devtools/browser"),
                        "new PID-owned approval listener correlated with exact setup",
                    ));
                } else if correlated.len() > 1 {
                    break Err(refusal(
                        BrowserRefusalCode::BrowserBindingAmbiguous,
                        format!(
                            "{} exposed multiple newly correlated PID-owned listeners",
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
                            "{} did not expose a uniquely PID-owned loopback endpoint after the exact setup action",
                            descriptor.product_name
                        ),
                    ))
                }
                _ => {
                    break Err(refusal(
                        BrowserRefusalCode::BrowserBindingAmbiguous,
                        format!(
                            "{} exposed multiple PID-owned endpoint candidates after the exact setup action",
                            descriptor.product_name
                        ),
                    ))
                }
            }
        };
        let endpoint = match endpoint_result {
            Ok(endpoint) => endpoint,
            // The toggle took, but no endpoint appeared. That is Chromium's
            // documented-by-behaviour semantics rather than a failure: "Allow
            // remote debugging for this browser instance" persists a preference
            // that the browser acts on at its NEXT launch — verified on Chrome
            // 151 by enabling it and observing no listener for 25s, then a
            // listener on 127.0.0.1 plus a DevToolsActivePort file immediately
            // after a restart with no --remote-debugging-port flag.
            //
            // Rolling back here erased the setting moments before the restart
            // that would activate it, so this path could never succeed. Keep the
            // preference, close the temporary tab, and tell the caller the one
            // thing it needs to do. The profile is armed, not broken.
            //
            // 日本語
            // トグルは有効になったが、エンドポイントが現れなかった場合。これは失敗ではなく Chromium の
            // （挙動として確認された）仕様である。「このブラウザインスタンスでリモートデバッグを許可」は
            // 設定を保存するだけで、ブラウザが実際に反映するのは「次回起動時」。Chrome 151 で、有効化後
            // 25 秒間リスナーが現れず、--remote-debugging-port フラグなしで再起動した直後に
            // 127.0.0.1 のリスナーと DevToolsActivePort ファイルが現れることを確認済み。
            //
            // 以前はここでロールバックしていたため、設定を有効にする再起動の直前に設定を消してしまい、
            // この経路は決して成功しなかった。設定は残し、一時的に開いたタブだけ閉じ、呼び出し側には
            // 必要な唯一の対応（再起動）を伝える。プロファイルは壊れたのではなく「準備完了」状態である。
            // 【補足】Rust の match ガード（`if 条件`）付きの分岐。エラーが BrowserRequiresSetup で、
            // かつトグル有効化に成功していた場合だけこの分岐に入る。
            Err(error)
                if enabled_remote_debugging
                    && error.code == BrowserRefusalCode::BrowserRequiresSetup =>
            {
                let closed = tokio::task::spawn_blocking(move || handle.close_for_success())
                    .await
                    .map_err(|join_error| {
                        refusal(
                            BrowserRefusalCode::BrowserRouteUnavailable,
                            format!("could not finish browser setup cleanup: {join_error}"),
                        )
                    })??;
                return Err(refusal(
                    BrowserRefusalCode::BrowserRequiresSetup,
                    format!(
                        "remote debugging is now enabled for this {} profile, but {} only opens \
                         its debugging endpoint at startup. Restart the browser, then call \
                         browser_prepare again — the setting persists and does not need to be \
                         applied twice.",
                        descriptor.product_name, descriptor.product_name
                    ),
                )
                .with_detail(serde_json::json!({
                    "restart_required": true,
                    "remote_debugging_enabled": true,
                    "setup_side_effects": {
                        "opened_setup_page": opened_setup_page,
                        "closed_setup_page": closed.unwrap_or(false),
                        "enabled_remote_debugging": true,
                        "restored_remote_debugging": false,
                        "focused_setup_address_field": focused_setup_address_field,
                        "foregrounded_window": foregrounded_window,
                        "injected_global_input": injected_global_input,
                    },
                })));
            }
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
        // 【補足】成功時は設定画面のタブなどの後始末をまだ行わず保留しておく。
        // 呼び出し側（core）が接続を確かめた後に commit_existing_profile_setup（後始末して確定）か
        // abort_existing_profile_setup（設定を巻き戻す）を呼ぶ、2 段階コミット的な設計。
        crate::browser_setup_ui::retain_pending(pid_u32, window_id, handle)?;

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

    // 【補足】保留中のセットアップを確定し、一時的に開いた設定タブを閉じる。戻り値は設定タブを閉じたかどうか
    // （そもそもタブを開いていなければ false）。
    async fn commit_existing_profile_setup(
        &self,
        request: ExistingProfileSetupRequest,
    ) -> Result<bool, BrowserRefusal> {
        let pid = u32::try_from(request.pid).map_err(|_| {
            refusal(
                BrowserRefusalCode::BrowserWrongTargetRefused,
                "the approved browser pid is outside the Linux process-id range",
            )
        })?;
        tokio::task::spawn_blocking(move || {
            crate::browser_setup_ui::commit_pending(pid, request.window_id)
        })
        .await
        .map_err(|error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not commit exact browser setup cleanup: {error}"),
            )
        })?
    }

    // 【補足】保留中のセットアップを巻き戻し（リモートデバッグ設定を元に戻す）、元のエラーを返す。
    // pid が範囲外なら巻き戻し対象が無いので、元のエラーをそのまま返す。
    async fn abort_existing_profile_setup(
        &self,
        request: ExistingProfileSetupRequest,
        error: BrowserRefusal,
    ) -> BrowserRefusal {
        let Ok(pid) = u32::try_from(request.pid) else {
            return error;
        };
        tokio::task::spawn_blocking(move || {
            crate::browser_setup_ui::abort_pending(pid, request.window_id, error)
        })
        .await
        .unwrap_or_else(|join_error| {
            refusal(
                BrowserRefusalCode::BrowserRouteUnavailable,
                format!("could not roll back exact browser setup: {join_error}"),
            )
        })
    }

    // 【補足】接続時に出る「Allow remote debugging?」同意ダイアログの処理を browser_consent_ui.rs に委譲する。
    async fn handle_existing_profile_consent(
        &self,
        request: BrowserConsentRequest,
    ) -> Result<BrowserConsentOutcome, BrowserRefusal> {
        crate::browser_consent_ui::handle(request).await
    }

    // 【補足】pid 再利用を検出するためのプロセス指紋（起動時刻・実行ファイル）を返す。
    async fn process_fingerprint(&self, pid: i64) -> Result<ProcessFingerprint, BrowserRefusal> {
        let (start_time, executable) = tokio::task::spawn_blocking(move || process_identity(pid))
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

    // 【補足】browser_prepare の Linux 側処理。既に所有エンドポイントがあればそれを返すだけで、
    // 無い場合に自前でブラウザを再起動するなどのセットアップは行わず BrowserRequiresSetup を返す
    // （隔離プロファイルの起動などは共通の core 側が担当する）。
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

    // 【補足】/proc/net/tcp の解析で、127.0.0.1（0100007F）の LISTEN ソケットだけが返り、
    // 全アドレス待ち受け（00000000）は除外されることを検証する。0x2406 = 9222。
    #[test]
    fn proc_net_parser_returns_only_loopback_listeners() {
        let input = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n\
   0: 0100007F:2406 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 12345\n\
   1: 00000000:2475 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 0 67890\n";
        assert_eq!(
            parse_proc_net_loopback_listeners(input),
            vec![(9222, 12345)]
        );
    }

    // 【補足】10 → 11 → 12 の孫まで含み、無関係な系統（1 → 20 → 21）は含まないことを検証する。
    #[test]
    fn process_family_contains_only_transitive_descendants() {
        assert_eq!(
            descendant_pids(10, [(11, 10), (12, 11), (20, 1), (21, 20)]),
            HashSet::from([10, 11, 12])
        );
    }

    // 【補足】Electron 埋め込みや Edge も Chromium と判定し、"search-worker"（arc を含まない）や
    // "ledger-service"（edge を部分的に含む）を誤判定しないことを検証する。
    #[test]
    fn classifier_covers_embedded_and_standalone_chromium() {
        assert!(is_chromium("CuaTestHarness.Electron"));
        assert!(is_chromium("chromium-browser"));
        assert!(is_chromium("msedge --remote-debugging-port=9222"));
        assert!(is_chromium("/opt/microsoft/msedge/msedge"));
        assert!(!is_chromium("firefox"));
        assert!(!is_chromium("search-worker"));
        assert!(!is_chromium("ledger-service"));
    }

    // 【補足】実行ファイルパスから正しい製品を判定できることを検証する（snap 版 Chromium の
    // 実行ファイル名が "chrome" でも、パスの "chromium" から Chromium と判定される）。
    #[test]
    fn product_classification_uses_executable_identity_not_page_arguments() {
        assert_eq!(
            browser_product("/usr/lib/firefox/firefox"),
            BrowserProduct::Firefox
        );
        assert_eq!(
            browser_product("/snap/chromium/current/usr/lib/chromium-browser/chrome"),
            BrowserProduct::Chromium
        );
        assert_eq!(
            browser_product("/opt/google/chrome/chrome"),
            BrowserProduct::GoogleChrome
        );
    }

    // 【補足】Firefox 判定が単語単位で行われ、類似名（firefox-helper, waterfox）を除外することを検証する。
    #[test]
    fn firefox_classifier_uses_product_tokens() {
        assert!(is_firefox("firefox --new-instance"));
        assert!(is_firefox("Mozilla Firefox"));
        assert!(!is_firefox("firefox-helper"));
        assert!(!is_firefox("waterfox"));
    }

    // 【補足】WebSocket URL のポート抽出を検証する。別ポートの URL は所有確認済みポートと一致せず、
    // 0.0.0.0 のような非ループバック URL は None になる（外部公開エンドポイントを信用しない）。
    #[test]
    fn websocket_url_must_keep_the_attested_listener_port() {
        assert_eq!(
            loopback_websocket_port("ws://localhost:9222/devtools/browser/id"),
            Some(9222)
        );
        assert_ne!(
            loopback_websocket_port("ws://[::1]:9333/devtools/browser/foreign"),
            Some(9222)
        );
        assert_eq!(loopback_websocket_port("ws://0.0.0.0:9222/devtools"), None);
    }

    // 【補足】DevToolsActivePort の解析が、ブラウザ用パス + 安全な ID の組だけを受け付け、
    // ID なし・ページ用パス・`..` を含むパスを拒否することを検証する。
    #[test]
    fn active_port_parser_requires_one_exact_browser_path() {
        assert_eq!(
            parse_devtools_active_port("9222\n/devtools/browser/abc-123\n"),
            Some((9222, "/devtools/browser/abc-123"))
        );
        assert_eq!(
            parse_devtools_active_port("9222\n/devtools/browser\n"),
            None
        );
        assert_eq!(
            parse_devtools_active_port("9222\n/devtools/page/abc\n"),
            None
        );
        assert_eq!(
            parse_devtools_active_port("9222\n/devtools/browser/../page\n"),
            None
        );
    }
}
