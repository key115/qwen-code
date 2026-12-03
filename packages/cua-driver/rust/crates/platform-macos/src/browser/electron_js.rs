//! ElectronJS: detect Electron apps and evaluate JS via CDP inspector.
//!
//! ElectronJS は Electron アプリを検出し、
//! CDP インスペクターを通じて JavaScript を評価する。

use std::collections::HashSet;
use std::time::Duration;

use super::cdp_client::{listening_ports, CdpClient};

// 【補足】このファイルの役割: Electron アプリ（Slack、VS Code など Chromium を内蔵したデスクトップアプリ）の
// 判定と、その中のページで JavaScript を実行する経路。
// - 主な呼び出し元: src/tools/page.rs（is_electron() で判定 → execute()）。
//   src/tools/hotkey.rs・type_text.rs・scroll.rs も入力経路の切り替え判定に is_electron() を使う。
// - JS 実行は CDP（cdp_client.rs の CdpClient）を使う。デバッグポートが開いていなければ、
//   Node.js/Electron がシグナル SIGUSR1 を受けると V8 インスペクターを開く仕様を利用してポートを開かせる。

// 【補足】状態を持たないユニット構造体（Java の static ユーティリティクラスに相当）。
pub struct ElectronJs;

impl ElectronJs {
    /// Returns true if the process at `pid` is an Electron app.
    ///
    /// `pid` のプロセスが Electron アプリであれば真を返す。
    ///
    /// 【補足】判定は 2 段階: 1) 起動中アプリ名から /Applications などの `<名前>.app` を探し、
    /// 中に `Contents/Frameworks/Electron Framework.framework` があれば Electron。
    /// 2) 見つからなければ `ps` で実行ファイルのパスを得て、`Contents/MacOS/<実行ファイル>` から
    /// 2 階層上がった `Contents/` 直下の Frameworks を確認する。ファイルシステムを見る同期処理なので、
    /// page.rs では spawn_blocking 内で呼ばれている。
    pub fn is_electron(pid: i32) -> bool {
        // Look up the bundle path from list_running_apps.
        // list_running_apps からバンドルのパスを調べる。
        let apps = crate::apps::list_running_apps();
        let app = apps.iter().find(|a| a.pid == pid);

        if let Some(app) = app {
            // Try to infer bundle path from app name.
            // アプリ名からバンドルのパスを推定してみる。
            let bundle_path = find_bundle_path_for_app(&app.name);
            if let Some(bp) = bundle_path {
                let electron_fw = format!("{bp}/Contents/Frameworks/Electron Framework.framework");
                if std::path::Path::new(&electron_fw).exists() {
                    return true;
                }
            }
        }

        // Fallback: check executable via lsof or ps.
        // Check if the executable itself links Electron.
        // それでも分からなければ、lsof または ps で実行ファイルを調べ、
        // そのファイル自体が Electron にリンクしているか確認する。
        // 【注意: 実装との差異】実際に使うのは ps（get_exe_path）だけで lsof は使わない。また
        // 実行ファイルのリンク先は調べず、バンドル内に Electron Framework があるかで判定している。
        if let Ok(exe) = get_exe_path(pid) {
            // Check parent dir for Electron Framework.
            // 親ディレクトリに Electron Framework があるか確認する。
            let exe_path = std::path::Path::new(&exe);
            if let Some(parent) = exe_path.parent() {
                // e.g. /Applications/Slack.app/Contents/MacOS/Slack → look for Frameworks sibling
                // たとえば Slack のアプリバンドル内では、実行ファイルを
                // 含む MacOS ディレクトリと同じ階層の Frameworks を探す。
                if let Some(macos_dir) = parent.parent() {
                    let electron_fw = macos_dir.join("Frameworks/Electron Framework.framework");
                    if electron_fw.exists() {
                        return true;
                    }
                }
            }
        }

        false
    }

    /// Evaluate JavaScript in the Electron app at `pid` via CDP.
    ///
    /// CDP を使い、`pid` の Electron アプリで JavaScript を評価する。
    ///
    /// 【補足】手順:
    /// 1. そのプロセスが既に待ち受けているポートに CDP があれば、そこで評価する。
    /// 2. なければ現在のポート一覧を控え、SIGUSR1 を送ってインスペクターを開かせる。
    /// 3. 200ms 間隔で最大 10 回（約 2 秒）、新しく増えた CDP ポートを探す。
    /// 4. 見つかればそこで評価、見つからなければ「--inspect などで起動して」と案内するエラーを返す。
    /// 【注意】SIGUSR1 はアプリの起動状態を変える（インスペクターが開いたままになる）操作。
    pub async fn execute(javascript: &str, pid: i32) -> anyhow::Result<String> {
        // Only inspect listeners owned by the requested process. Probing common
        // CDP ports globally can execute JavaScript in an unrelated browser.
        // 指定したプロセスが所有するリスナーだけを調べる。よく使われる CDP ポートを
        // システム全体で探すと、無関係なブラウザーで JavaScript を実行してしまうおそれがある。
        let existing_ports = listening_ports(pid).await;
        for &port in &existing_ports {
            if CdpClient::is_available(port).await {
                return CdpClient::evaluate(javascript, port).await;
            }
        }

        // Snapshot current ports, then send SIGUSR1 to open the inspector.
        // 現在のポートを記録してから、インスペクターを開かせるために SIGUSR1 を送る。
        let before_ports: HashSet<u16> = existing_ports.iter().cloned().collect();

        // 【補足】libc の kill(2) は C 関数呼び出しなので unsafe ブロックが必要。戻り値（失敗）は無視し、
        // 後続のポーリングで結果を判断する。
        unsafe {
            libc::kill(pid, libc::SIGUSR1);
        }

        // Poll for a new process-owned port.
        // このプロセスが新たに開いたポートが現れるまでポーリングする。
        let mut new_port: Option<u16> = None;
        for _ in 0..10 {
            tokio::time::sleep(Duration::from_millis(200)).await;
            let current = listening_ports(pid).await;
            for &p in &current {
                if !before_ports.contains(&p) && CdpClient::is_available(p).await {
                    new_port = Some(p);
                    break;
                }
            }
            if new_port.is_some() {
                break;
            }
        }

        let port = new_port.ok_or_else(|| {
            anyhow::anyhow!(
                "Could not find Electron inspector port for pid {pid}. \
                             Try launching with --inspect or --remote-debugging-port."
            )
        })?;

        CdpClient::evaluate(javascript, port).await
    }
}

/// Get the executable path of a process using `ps`.
///
/// `ps` でプロセスの実行ファイルのパスを取得する。
// 【補足】`-o comm=` は見出しなしでコマンド名を出す指定。macOS の ps では実行ファイルのフルパスが返る。
fn get_exe_path(pid: i32) -> anyhow::Result<String> {
    let out = std::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .output()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if s.is_empty() {
        anyhow::bail!("No exe for pid {pid}");
    }
    Ok(s)
}

/// Find the .app bundle path for an app by name (searches common locations).
///
/// 名前でアプリの .app バンドルのパスを探す。一般的な場所を検索する。
// 【補足】/Applications、/Applications/Utilities、/System/Applications、~/Applications の順に
// `<name>.app` が存在するかを見る。アプリ名と .app 名が異なる場合は見つからない（その場合は ps 経由の判定に任せる）。
fn find_bundle_path_for_app(name: &str) -> Option<String> {
    let dirs = [
        "/Applications",
        "/Applications/Utilities",
        "/System/Applications",
    ];
    let home = std::env::var("HOME").unwrap_or_default();
    let user_apps = format!("{home}/Applications");

    let mut all_dirs: Vec<&str> = dirs.to_vec();
    let user_str: &str = &user_apps;
    all_dirs.push(user_str);

    for dir in all_dirs {
        let candidate = format!("{dir}/{name}.app");
        if std::path::Path::new(&candidate).exists() {
            return Some(candidate);
        }
    }
    None
}
