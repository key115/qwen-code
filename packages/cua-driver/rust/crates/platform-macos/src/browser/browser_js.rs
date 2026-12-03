//! BrowserJS: run JavaScript in Chrome/Brave/Edge/Safari via AppleScript/osascript.
//!
//! BrowserJS は Chrome、Brave、Edge、Safari で AppleScript
//! と osascript を通じて JavaScript を実行する。

use anyhow::Context;
use std::time::Duration;

use crate::windows::WindowBounds;

// 【補足】このファイルの役割: 普通に起動している（デバッグポートなしの）Chrome/Brave/Edge/Safari の
// 指定ウィンドウで JavaScript を実行する経路。CDP（Chrome DevTools Protocol）が使えない場合の手段。
// - 主な呼び出し元: src/tools/page.rs（page ツールの JS 実行で BrowserJs::supports() → execute()、
//   action=enable_javascript_apple_events で enable_javascript_apple_events()）。
//   src/tools/hotkey.rs も対応ブラウザー判定に supports() を使う。
// - 仕組み: AppleScript を一時ファイルに書いて osascript で実行し、ブラウザーの
//   `execute javascript`（Chromium 系）/ `do JavaScript`（Safari）コマンドで JS を流し込む。
// - 前提: ブラウザー側で「Apple Events からの JavaScript を許可」が有効であること。
//   無効だとエラーになり、enable_javascript_apple_events() で設定を書き換えて再起動する案内を返す。

// 【補足】状態を持たないユニット構造体（フィールドなし）。Java の static メソッドだけのユーティリティクラスに相当。
pub struct BrowserJs;

// 【補足】Chrome の PWA（「アプリとしてインストール」したサイト）はバンドル ID が
// "com.google.Chrome.app.<ID>" になるが、AppleScript の操作先は本体の "Google Chrome" である。
const CHROME_APP_BUNDLE_PREFIX: &str = "com.google.Chrome.app.";

// 【補足】macOS のウィンドウ ID（CGWindowID）を AppleScript 側のウィンドウと突き合わせるための手がかり。
// AppleScript はウィンドウ ID を知らないため、タイトル・位置/大きさ（bounds）と、
// 「同じ bounds のウィンドウのうち前面から何番目か」（same_bounds_ordinal）で特定する。
#[derive(Clone, Debug)]
struct NativeWindowTarget {
    title: String,
    bounds: WindowBounds,
    same_bounds_ordinal: usize,
}

// 【補足】バンドル ID → AppleScript で `tell application "..."` に使うアプリ名。None は非対応ブラウザー。
fn app_name_for_bundle(bundle_id: &str) -> Option<&'static str> {
    match bundle_id {
        "com.google.Chrome" => Some("Google Chrome"),
        "com.brave.Browser" => Some("Brave Browser"),
        "com.microsoft.edgemac" => Some("Microsoft Edge"),
        "com.apple.Safari" => Some("Safari"),
        _ if bundle_id.starts_with(CHROME_APP_BUNDLE_PREFIX) => Some("Google Chrome"),
        _ => None,
    }
}

impl BrowserJs {
    /// Returns true if this bundle ID is a supported browser.
    ///
    /// このバンドル ID が対応ブラウザーのものであれば真を返す。
    pub fn supports(bundle_id: &str) -> bool {
        app_name_for_bundle(bundle_id).is_some()
    }

    /// Execute JavaScript in the browser window identified by window_id.
    ///
    /// window_id で指定したブラウザーウィンドウで JavaScript を実行する。
    ///
    /// 【補足】手順: 1) バンドル ID からアプリ名を決める → 2) ウィンドウ一覧（同期 API なので
    /// spawn_blocking で別スレッド実行）から対象のタイトルと bounds を得る → 3) JS を AppleScript 文字列に
    /// エスケープ → 4) Safari は文書名にタイトルを含むものを探し（見つからなければ先頭の文書）、
    /// Chromium 系は chromium_window_script() で bounds 一致のウィンドウを探す → 5) osascript で実行し、
    /// JS の戻り値をテキストで返す。
    pub async fn execute(
        javascript: &str,
        bundle_id: &str,
        window_id: u32,
    ) -> anyhow::Result<String> {
        let app_name = app_name_for_bundle(bundle_id)
            .ok_or_else(|| anyhow::anyhow!("Unsupported browser bundle: {bundle_id}"))?;

        // Resolve the WindowServer CGWindowID to stable properties that can be
        // matched against the browser's AppleScript window model.
        // WindowServer の CGWindowID から、ブラウザーの AppleScript
        // ウィンドウモデルと照合できる安定した属性を求める。
        let target = {
            let wid = window_id;
            tokio::task::spawn_blocking(move || native_window_target(wid)).await?
        }?;

        let escaped_js = escape_js_for_applescript(javascript);

        let script = if bundle_id == "com.apple.Safari" {
            let escaped_title = escape_for_applescript_string(&target.title);
            format!(
                r#"tell application "Safari"
  set matchedDoc to missing value
  repeat with d in documents
    if name of d contains "{escaped_title}" then
      set matchedDoc to d
      exit repeat
    end if
  end repeat
  if matchedDoc is missing value then
    set matchedDoc to document 1
  end if
  do JavaScript {escaped_js} in matchedDoc
end tell"#
            )
        } else {
            chromium_window_script(app_name, &target, &escaped_js, window_id)
        };

        run_osascript(&script).await
    }

    /// Patch the browser Preferences JSON to enable Allow JavaScript from Apple Events,
    /// then relaunch the browser.
    ///
    /// ブラウザーの Preferences（設定 JSON）を書き換えて「Apple Events からの JavaScript を許可」を有効にし、
    /// ブラウザーを再起動する。
    ///
    /// 【補足】手順: 1) AppleScript でブラウザーを終了（起動中だと終了時に設定が上書きされるため）→
    /// 2) 1 秒待つ → 3) プロファイルディレクトリ配下の全プロファイルの Preferences を探す →
    /// 4) 各ファイルに allow_javascript_apple_events=true を書き込む（失敗は警告ログのみで続行）→
    /// 5) `open -a` で再起動する。Safari は対象外（プロファイルディレクトリがないため bail! でエラー）。
    /// ユーザーのブラウザー設定と起動状態を変える操作なので、明示的な action 指定でのみ呼ばれる。
    pub async fn enable_javascript_apple_events(bundle_id: &str) -> anyhow::Result<()> {
        let app_name = app_name_for_bundle(bundle_id)
            .ok_or_else(|| anyhow::anyhow!("Unsupported browser bundle: {bundle_id}"))?;

        // Quit the browser.
        // ブラウザーを終了する（失敗しても無視して続行する）。
        let quit_script = format!("tell application \"{app_name}\" to quit");
        let _ = tokio::process::Command::new("/usr/bin/osascript")
            .arg("-e")
            .arg(&quit_script)
            .output()
            .await;

        tokio::time::sleep(Duration::from_secs(1)).await;

        // Find profile directory.
        // プロファイルディレクトリを特定する。
        let home = std::env::var("HOME").unwrap_or_default();
        let profiles_dir = match bundle_id {
            "com.google.Chrome" => format!("{home}/Library/Application Support/Google/Chrome"),
            _ if bundle_id.starts_with(CHROME_APP_BUNDLE_PREFIX) => {
                format!("{home}/Library/Application Support/Google/Chrome")
            }
            "com.brave.Browser" => {
                format!("{home}/Library/Application Support/BraveSoftware/Brave-Browser")
            }
            "com.microsoft.edgemac" => format!("{home}/Library/Application Support/Microsoft Edge"),
            _ => anyhow::bail!("No profiles directory for {bundle_id}"),
        };

        // Find all Preferences files.
        // すべての Preferences ファイルを探す（Default、Profile 1 など各プロファイルに 1 つずつある）。
        let prefs_files = find_preferences_files(&profiles_dir);

        for path in prefs_files {
            if let Err(e) = patch_preferences_file(&path) {
                tracing::warn!("Failed to patch {path}: {e}");
            }
        }

        // Relaunch.
        // 再起動する（spawn なので起動完了は待たない）。
        tokio::process::Command::new("open")
            .arg("-a")
            .arg(app_name)
            .spawn()?;

        Ok(())
    }
}

// 【補足】CGWindowID から NativeWindowTarget を作る。同じアプリ（PID）で bounds が同じウィンドウを
// z_index の大きい順（前面から）に並べ、その中での位置を same_bounds_ordinal とする。
// AppleScript の `windows` も前面から順に並ぶため、同じ順番で数えれば同じウィンドウに当たる、という前提。
fn native_window_target(window_id: u32) -> anyhow::Result<NativeWindowTarget> {
    let windows = crate::windows::all_windows();
    let target = windows
        .iter()
        .find(|w| w.window_id == window_id)
        .ok_or_else(|| anyhow::anyhow!("No macOS window found for window_id {window_id}"))?;
    let mut same_bounds = windows
        .iter()
        .filter(|window| window.pid == target.pid && same_bounds(&window.bounds, &target.bounds))
        .collect::<Vec<_>>();
    same_bounds.sort_by_key(|window| std::cmp::Reverse(window.z_index));
    let same_bounds_ordinal = same_bounds
        .iter()
        .position(|window| window.window_id == target.window_id)
        .unwrap_or(0);

    Ok(NativeWindowTarget {
        title: target.title.clone(),
        bounds: target.bounds.clone(),
        same_bounds_ordinal,
    })
}

// 【補足】Chromium 系ブラウザー用の AppleScript を組み立てる。生成されるスクリプトの動き:
// 1. 全ウィンドウを前面から走査し、bounds（左, 上, 右, 下）が一致するものを数える。
// 2. 一致数が same_bounds_ordinal 番目に達したウィンドウを対象にする。
// 3. 見つからず、タイトルが空でなければ、名前にタイトルを含むウィンドウを次善策として使う。
// 4. それでも見つからなければエラー（誤ったウィンドウ＝別タブで JS を実行しないよう、
//    「最前面のウィンドウ」には決してフォールバックしない）。
// 5. 対象ウィンドウのアクティブタブで JS を実行する。
fn chromium_window_script(
    app_name: &str,
    target: &NativeWindowTarget,
    escaped_js: &str,
    window_id: u32,
) -> String {
    let left = rounded_i64(target.bounds.x);
    let top = rounded_i64(target.bounds.y);
    let right = rounded_i64(target.bounds.x + target.bounds.width);
    let bottom = rounded_i64(target.bounds.y + target.bounds.height);
    let ordinal = target.same_bounds_ordinal;
    let title_fallback = if target.title.trim().is_empty() {
        String::new()
    } else {
        let escaped_title = escape_for_applescript_string(&target.title);
        format!(
            r#"  if matchedWindow is missing value then
    repeat with w in windows
      if name of w contains "{escaped_title}" then
        set matchedWindow to w
        exit repeat
      end if
    end repeat
  end if
"#
        )
    };

    format!(
        r#"tell application "{app_name}"
  set matchedWindow to missing value
  set matchingBoundsSeen to 0
  repeat with w in windows
    set candidateBounds to bounds of w
    if (item 1 of candidateBounds is {left}) and (item 2 of candidateBounds is {top}) and (item 3 of candidateBounds is {right}) and (item 4 of candidateBounds is {bottom}) then
      if matchingBoundsSeen is {ordinal} then
        set matchedWindow to w
        exit repeat
      end if
      set matchingBoundsSeen to matchingBoundsSeen + 1
    end if
  end repeat
{title_fallback}  if matchedWindow is missing value then
    error "No {app_name} AppleScript window matched native window_id {window_id}"
  end if
  tell active tab of matchedWindow
    execute javascript {escaped_js}
  end tell
end tell"#
    )
}

// 【補足】AppleScript の bounds は整数なので、比較は四捨五入した整数同士で行う。
fn same_bounds(left: &WindowBounds, right: &WindowBounds) -> bool {
    rounded_i64(left.x) == rounded_i64(right.x)
        && rounded_i64(left.y) == rounded_i64(right.y)
        && rounded_i64(left.width) == rounded_i64(right.width)
        && rounded_i64(left.height) == rounded_i64(right.height)
}

fn rounded_i64(value: f64) -> i64 {
    value.round() as i64
}

// 【補足】プロファイルディレクトリ直下の各サブディレクトリに Preferences があればパスを集める。
// ディレクトリが読めなければ空を返す（`let ... else` は失敗時に早期 return する Rust の構文）。
fn find_preferences_files(profiles_dir: &str) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(profiles_dir) else {
        return vec![];
    };
    let mut result = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let prefs = path.join("Preferences");
        if prefs.exists() {
            if let Some(s) = prefs.to_str() {
                result.push(s.to_owned());
            }
        }
    }
    result
}

// 【補足】Preferences JSON を読み込み、2 か所に allow_javascript_apple_events=true を書いて保存する。
// `entry(...).or_insert_with(...)` は「キーがなければ空オブジェクトを作って挿入し、その参照を得る」
// （Java の Map.computeIfAbsent に相当）。
fn patch_preferences_file(path: &str) -> anyhow::Result<()> {
    let content = std::fs::read_to_string(path).with_context(|| format!("Reading {path}"))?;
    let mut json: serde_json::Value =
        serde_json::from_str(&content).with_context(|| format!("Parsing {path}"))?;

    // Set browser.allow_javascript_apple_events = true.
    // browser.allow_javascript_apple_events を true にする。
    if let Some(obj) = json.as_object_mut() {
        let browser = obj
            .entry("browser")
            .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
        if let Some(b) = browser.as_object_mut() {
            b.insert(
                "allow_javascript_apple_events".to_owned(),
                serde_json::Value::Bool(true),
            );
        }
        // Also set account_values.browser.allow_javascript_apple_events.
        // account_values.browser.allow_javascript_apple_events にも設定する。
        // 【推測】アカウント同期された設定側にも書かないと、ブラウザーが同期値で上書きするため。
        let account_values = obj
            .entry("account_values")
            .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
        if let Some(av) = account_values.as_object_mut() {
            let av_browser = av
                .entry("browser")
                .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
            if let Some(avb) = av_browser.as_object_mut() {
                avb.insert(
                    "allow_javascript_apple_events".to_owned(),
                    serde_json::Value::Bool(true),
                );
            }
        }
    }

    let new_content = serde_json::to_string(&json)?;
    std::fs::write(path, new_content).with_context(|| format!("Writing {path}"))?;
    Ok(())
}

/// Escape a plain string value for embedding inside an AppleScript double-quoted string.
///
/// AppleScript の二重引用符付き文字列に埋め込めるよう、通常の文字列値をエスケープする。
fn escape_for_applescript_string(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

/// Escape JS for embedding in an AppleScript string literal.
/// Multi-line JS is split by newline and concatenated with `& (ASCII character 10) &`.
///
/// AppleScript の文字列リテラルに埋め込む JS をエスケープする。
/// 複数行の JS は改行で分割し、`& (ASCII character 10) &` で連結する。
fn escape_js_for_applescript(js: &str) -> String {
    let lines: Vec<String> = js
        .lines()
        .map(|l| {
            let escaped = l.replace('\\', "\\\\").replace('"', "\\\"");
            format!("\"{escaped}\"")
        })
        .collect();
    if lines.is_empty() {
        return "\"\"".to_owned();
    }
    if lines.len() == 1 {
        return lines[0].clone();
    }
    lines.join(" & (ASCII character 10) & ")
}

/// Write script to a temp file and run osascript with a 15s timeout.
///
/// スクリプトを一時ファイルに書き、15秒のタイムアウトを設定して osascript で実行する。
///
/// 【補足】`-e` ではなく一時ファイル経由にしているのは、長く複数行のスクリプトを確実に渡すため。
/// ブラウザーが「Apple Events からの JavaScript」を無効にしているとエラー文に "turned off" が含まれるので、
/// LLM が次に取るべき action（enable_javascript_apple_events）を示すメッセージに変換する。
/// 失敗しても stdout があれば成功扱いにし、末尾の改行を除いた stdout を返す。
pub async fn run_osascript(script: &str) -> anyhow::Result<String> {
    let uuid = format!("{:x}", rand_u64());
    let path = format!("/tmp/{uuid}.applescript");

    tokio::fs::write(&path, script)
        .await
        .with_context(|| format!("Writing temp applescript to {path}"))?;

    let out = tokio::time::timeout(
        Duration::from_secs(15),
        tokio::process::Command::new("/usr/bin/osascript")
            .arg(&path)
            .output(),
    )
    .await
    .context("osascript timed out after 15s")?
    .context("osascript failed to spawn")?;

    // Clean up.
    // 後片付け。
    let _ = tokio::fs::remove_file(&path).await;

    let stderr = String::from_utf8_lossy(&out.stderr);
    if stderr.contains("turned off") || stderr.contains("AppleScript is turned off") {
        anyhow::bail!(
            "JavaScript from Apple Events is disabled. Use action=enable_javascript_apple_events \
             to enable it (requires browser restart)."
        );
    }

    if !out.status.success() && out.stdout.is_empty() {
        let msg = stderr.trim().to_owned();
        anyhow::bail!("osascript error: {msg}");
    }

    Ok(String::from_utf8_lossy(&out.stdout)
        .trim_end_matches('\n')
        .to_owned())
}

// 【補足】一時ファイル名用の簡易な乱数もどき（暗号用ではない）。現在時刻のナノ秒と秒を混ぜている。
fn rand_u64() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    let t = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    // Mix in thread id for uniqueness.
    // 一意になるよう、スレッド ID も値に組み合わせる。
    let tid = std::thread::current().id();
    t.subsec_nanos() as u64
        ^ t.as_secs().wrapping_mul(6364136223846793005)
        ^ format!("{tid:?}").len() as u64
}

// 【補足】単体テスト。osascript は実行せず、生成される AppleScript 文字列と bounds 比較だけを検証する。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】テスト用の NativeWindowTarget を作るヘルパー。bounds は (22,55) 起点の 1200x829。
    fn target(title: &str, same_bounds_ordinal: usize) -> NativeWindowTarget {
        NativeWindowTarget {
            title: title.to_owned(),
            bounds: WindowBounds {
                x: 22.0,
                y: 55.0,
                width: 1200.0,
                height: 829.0,
            },
            same_bounds_ordinal,
        }
    }

    // 【補足】bounds が (左, 上, 右=x+幅, 下=y+高さ) に変換され、順番（ordinal）と window_id 付きの
    // エラーメッセージがスクリプトに入ることを確認する。
    #[test]
    fn chromium_script_matches_window_bounds_and_same_bounds_ordinal() {
        let script = chromium_window_script(
            "Google Chrome",
            &target("", 2),
            "\"window.location.href\"",
            27655,
        );

        assert!(script.contains("item 1 of candidateBounds is 22"));
        assert!(script.contains("item 2 of candidateBounds is 55"));
        assert!(script.contains("item 3 of candidateBounds is 1222"));
        assert!(script.contains("item 4 of candidateBounds is 884"));
        assert!(script.contains("if matchingBoundsSeen is 2"));
        assert!(
            script.contains("No Google Chrome AppleScript window matched native window_id 27655")
        );
    }

    // 【補足】安全性の回帰テスト: 一致しなくても「最前面ウィンドウ」に逃げず、空タイトルで
    // `contains ""`（何にでも一致する）検索もしないこと。誤ったタブで JS が走るのを防ぐ。
    #[test]
    fn chromium_script_does_not_fall_back_to_front_window_or_empty_title_match() {
        let script =
            chromium_window_script("Google Chrome", &target("", 0), "\"document.title\"", 27655);

        assert!(!script.contains("front window"));
        assert!(!script.contains("contains \"\""));
        assert!(script.contains(
            "error \"No Google Chrome AppleScript window matched native window_id 27655\""
        ));
    }

    // 【補足】タイトルが空でなければ次善策としてタイトル検索が入り、二重引用符がエスケープされること。
    #[test]
    fn chromium_script_uses_non_empty_title_as_secondary_fallback() {
        let script = chromium_window_script(
            "Google Chrome",
            &target("Example \"quoted\" Domain", 0),
            "\"document.title\"",
            27655,
        );

        assert!(script.contains("if name of w contains \"Example \\\"quoted\\\" Domain\""));
    }

    // 【補足】小数点以下の誤差は四捨五入で吸収され、同じ bounds とみなされること。
    #[test]
    fn same_bounds_compares_rounded_window_geometry() {
        assert!(same_bounds(
            &WindowBounds {
                x: 22.2,
                y: 55.4,
                width: 1199.8,
                height: 829.1,
            },
            &WindowBounds {
                x: 22.0,
                y: 55.0,
                width: 1200.0,
                height: 829.0,
            }
        ));
    }
}
