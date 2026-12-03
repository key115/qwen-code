//! WKWebView detection: checks whether a process embeds WebKit.
//!
//! WKWebView の検出。プロセスに WebKit が組み込まれているかを確認する。

// 【補足】このファイルの役割:
// - 対象アプリが「WKWebView（macOS 標準の WebKit 埋め込みビュー）を使うアプリ」か判定する。
//   代表例は Tauri 製アプリ。Safari/Chrome のような AppleScript で JS を実行できるブラウザや、
//   Electron（Chromium 内蔵、CDP でデバッグ接続可能）とは扱いを分ける必要がある。
// - 呼び出し元: crates/platform-macos/src/tools/page.rs の get_text() / query_dom() /
//   execute_js()。WKWebView アプリには外部から JS を注入する手段がないため、
//   真なら AX（アクセシビリティ API）ツリーを辿るフォールバックに切り替え、
//   execute_javascript はエラーにする。
// - ファイル存在確認や外部コマンド（ps, otool）を同期実行するブロッキング処理なので、
//   呼び出し側は tokio::task::spawn_blocking で別スレッドに逃がしている。

/// Returns true if the process at `pid` is a WKWebView-based app (but not Electron).
///
/// `pid` のプロセスが Electron ではなく WKWebView に基づくアプリなら真を返す。
///
/// 【補足】判定の順序:
/// 1. 実行中アプリ一覧から pid に対応するアプリ名を取り、`.app` バンドルの場所を探す。
/// 2. バンドル内に Electron Framework があれば Electron なので偽（Electron は別経路で扱う）。
/// 3. パスに "tauri" を含む、またはバンドル内に WebKit.framework があれば真。
/// 4. バンドルが見つからない・決め手がない場合は、実行ファイルを `otool -L`
///    （リンクしている動的ライブラリ一覧を表示する macOS のコマンド）で調べる。
///
/// 判定は経験則（ヒューリスティック）であり、誤判定の可能性はある。
pub fn is_wk_web_view_app(pid: i32) -> bool {
    let apps = crate::apps::list_running_apps();
    let app = apps.iter().find(|a| a.pid == pid);

    let bundle_path: Option<String> = app.and_then(|a| find_bundle_path_for_app_name(&a.name));

    if let Some(ref bp) = bundle_path {
        // If it has Electron Framework it's Electron, not WKWebView.
        // Electron Framework があれば、そのアプリは WKWebView ではなく Electron を使っている。
        let electron_fw = format!("{bp}/Contents/Frameworks/Electron Framework.framework");
        if std::path::Path::new(&electron_fw).exists() {
            return false;
        }

        // Check for Tauri in bundle path (lowercased).
        // バンドルのパスを小文字にして Tauri が含まれるか調べる。
        if bp.to_lowercase().contains("tauri") {
            return true;
        }

        // Check for WebKit.framework in bundle.
        // バンドルに WebKit.framework が含まれるかを確認する。
        let webkit_fw = format!("{bp}/Contents/Frameworks/WebKit.framework");
        if std::path::Path::new(&webkit_fw).exists() {
            return true;
        }
    }

    // Fallback: check otool -L on the executable for WebKit linkage.
    // それでも判定できなければ、実行ファイルに対する
    // otool -L の出力から WebKit へのリンクを確認する。
    if let Ok(exe) = get_exe_path(pid) {
        if let Ok(out) = std::process::Command::new("otool")
            .args(["-L", &exe])
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            if text.contains("WebKit.framework") || text.contains("libwebkit") {
                return true;
            }
        }
    }

    false
}

// 【補足】`ps -p <pid> -o comm=` で pid の実行ファイルパスを得る（`comm=` は見出し行なしで
// コマンド名のみを出力する指定）。出力が空ならプロセスが存在しないとみなしエラーにする。
// anyhow::Result は「任意のエラー型を包める Result」で、Java の throws Exception に近い使い方。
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

// 【補足】アプリ名から `<dir>/<name>.app` の存在を、標準的なアプリ配置ディレクトリと
// ユーザーの ~/Applications の順に調べ、最初に見つかったパスを返す。
// それ以外の場所（外部ディスク等）にあるアプリは見つからず None になり、
// 呼び出し側は otool によるフォールバック判定に進む。
fn find_bundle_path_for_app_name(name: &str) -> Option<String> {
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
