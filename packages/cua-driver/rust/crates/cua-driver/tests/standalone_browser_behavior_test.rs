//! Optional standalone Chrome/Edge browser-tool E2E coverage.
//!
//! These rows use real installed browsers with a fresh driver-owned profile.
//! They are intentionally outside canonical `all`: maintainers dispatch them
//! on interactive desktops where the requested browser is installed.
//!
//! 単体で起動する Chrome と Edge を使った、ブラウザーツールの任意の E2E テスト。
//!
//! このテストでは実際にインストールされているブラウザーと、ドライバーが
//! 管理する新規プロファイルを使う。標準の `all` には含めず、対象のブラウザーを
//! インストールした対話型デスクトップ上でメンテナーが指定して実行する。

// 【補足】このファイルの役割:
// 実機にインストールされた Chrome / Chromium / Edge を起動し、cua-driver のブラウザー系ツール
// （browser_prepare, get_browser_state, browser_click, browser_type, browser_navigate,
// browser_dialog, browser_set_input_files, browser_pointer, browser_download など）を
// MCP 経由で呼び出して、実際のブラウザー上で期待どおりに動く／正しく拒否されるかを確かめる E2E テスト。
// - テスト用 HTML は testkit の BrowserFixtureServer（cua-driver-testkit/src/browser_fixture.rs）が
//   127.0.0.1 で配信し、ページ側が自分の状態を POST で送り返す。cua-driver の応答とは別経路で
//   「本当にページが変化したか」を判定する独立した判定役（oracle）になる。
// - 各シナリオは execute_case（cua-driver-testkit/src/e2e.rs）で包まれ、宣言と結果が JSON 行で記録される。
// - 多くのシナリオは ForegroundSentinel（前面に置く監視用ウィンドウ）で対象ブラウザーを覆い、
//   「背面（background）のまま操作でき、フォーカスやカーソルを奪わない」ことも同時に検証する。
// - すべて #[ignore] 付きなので通常の cargo test では走らない。
//   例: cargo test -p cua-driver --test standalone_browser_behavior_test -- --ignored --nocapture
use std::collections::HashSet;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
#[cfg(target_os = "macos")]
use cua_driver_testkit::ax::element_index_containing;
use cua_driver_testkit::e2e::{
    append_json_line, execute_case, recording_evidence, write_environment_from_env, CaseSpec,
    Delivery, DriverRoute, EnvironmentRecord, Evidence, Observation, OracleKind, RefusalCode,
    Scope, Targeting,
};
use cua_driver_testkit::observer::TargetWindow;
use cua_driver_testkit::sentinel::ForegroundSentinel;
use cua_driver_testkit::{spawn_in_job, BrowserFixtureServer, Driver, McpDriver, ToolResponse};
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::Message;

// 【補足】FIXTURE_HTML はリポジトリ共通のテスト用ページ（tests/fixtures/shared/web/index.html）を
// コンパイル時に文字列として埋め込んだもの（include_str! は Java でいうリソース読み込みをビルド時に行うイメージ）。
// STANDALONE_BROWSER_TEST_LOCK は、cargo test がテストを並列実行してもブラウザーやデスクトップを
// 取り合わないよう、シナリオを 1 つずつ直列に実行するためのロック（run_browser_scenario で取得）。
const FIXTURE_HTML: &str = include_str!("../../../../tests/fixtures/shared/web/index.html");
static STANDALONE_BROWSER_TEST_LOCK: Mutex<()> = Mutex::new(());

// 【補足】共通テストページの </body> 直前に「新しいタブを開くリンク」と状態表示を差し込んだ版を作る。
// ?tab=second で開かれたページは自分を new_tab=open と表示するので、タブを開く操作の結果をページ側で確認できる。
// 多くのシナリオの基本ページとして launch_browser から使われる。
fn standalone_fixture_html() -> String {
    FIXTURE_HTML.replace(
        "</body>",
        r#"<a id="standalone-new-tab" data-cua-id="standalone-new-tab" href="/fixture?tab=second" target="_blank" onclick="document.getElementById('standalone-tab-state').textContent='new_tab=open'">Open standalone tab</a>
<span id="standalone-tab-state" data-cua-id="standalone-tab-state">new_tab=closed</span>
<script>
  if (new URLSearchParams(window.location.search).get('tab') === 'second') {
    document.getElementById('standalone-tab-state').textContent = 'new_tab=open';
  }
</script>
</body>"#,
    )
}

/// Synthetic control that records event delivery but deliberately rejects the
/// application action unless the browser marks the click as trusted.
///
/// イベントが届いたことを記録するテスト用コントロール。ブラウザーが
/// クリックを信頼済みと判定した場合に限り、アプリ側の操作を受け付ける。
fn standalone_trust_gated_click_html() -> String {
    standalone_fixture_html().replace(
        "</body>",
        r#"<fieldset>
  <legend>trust-gated click</legend>
  <button id="standalone-trust-gated" data-cua-id="standalone-trust-gated">
    Activate trust-gated control
  </button>
  <span id="standalone-trust-gated-state" data-cua-id="standalone-trust-gated-state">
    activation=idle
  </span>
</fieldset>
<script>
  document.getElementById('standalone-trust-gated').addEventListener('click', event => {
    document.getElementById('standalone-trust-gated-state').textContent = event.isTrusted
      ? 'activation=accepted-trusted'
      : 'activation=ignored-untrusted';
  });
</script>
</body>"#,
    )
}

// 【補足】macOS 限定。ブラウザー固有ツールではなく汎用の type_text（OS のキー入力）で長文を入力する
// 検証用に、contenteditable の編集領域を追加したページを作る。自動補正やスペルチェックは
// 入力内容を勝手に変えないよう無効にしている。
// （#[cfg(...)] は条件付きコンパイル。指定 OS 以外ではこの関数自体が存在しなくなる）
#[cfg(target_os = "macos")]
fn standalone_generic_type_text_html() -> String {
    standalone_fixture_html().replace(
        r#"<main class="harness-grid">"#,
        r#"<div id="generic-long-editor" data-cua-id="generic-long-editor"
     aria-label="generic-long-editor" contenteditable="true"
     autocapitalize="off" autocorrect="off" spellcheck="false"
     style="min-height:2em;border:1px solid #888;padding:4px"></div>
<main class="harness-grid">"#,
    )
}

// 【補足】ダイアログ（alert/confirm/prompt）、ファイルアップロード、ダウンロード、ホバー、
// ドラッグ＆ドロップの各機能を確かめるための要素を追加したページ。
// run_dialogs / run_upload / run_pointer_actions / run_download などで使う。
// ダイアログは setTimeout で次のイベントループに回して開く。click ハンドラーの中で直接開くと
// クリック操作自体がダイアログで止まってしまうため、と考えられる【推測】。
fn standalone_browser_completeness_html() -> String {
    standalone_fixture_html().replace(
        "</body>",
        r#"<fieldset>
  <legend>browser completeness</legend>
  <button id="standalone-alert" data-cua-id="standalone-alert">Open alert</button>
  <button id="standalone-confirm" data-cua-id="standalone-confirm">Open confirm</button>
  <button id="standalone-prompt" data-cua-id="standalone-prompt">Open prompt</button>
  <span id="standalone-dialog-state" data-cua-id="standalone-dialog-state">dialog=none</span>
  <input id="standalone-upload" data-cua-id="standalone-upload" aria-label="standalone-upload" type="file" multiple>
  <span id="standalone-upload-state" data-cua-id="standalone-upload-state">upload=0</span>
  <a id="standalone-download" data-cua-id="standalone-download" aria-label="standalone-download" href="/download" download>Download fixture</a>
  <span id="standalone-hover-state" data-cua-id="standalone-hover-state">hover=false</span>
</fieldset>
<script>
  const dialogState = document.getElementById('standalone-dialog-state');
  document.getElementById('standalone-alert').addEventListener('click', () => {
    setTimeout(() => { alert('fixture alert'); dialogState.textContent = 'dialog=alert:accepted'; }, 0);
  });
  document.getElementById('standalone-confirm').addEventListener('click', () => {
    setTimeout(() => { dialogState.textContent = `dialog=confirm:${confirm('fixture confirm')}`; }, 0);
  });
  document.getElementById('standalone-prompt').addEventListener('click', () => {
    setTimeout(() => { dialogState.textContent = `dialog=prompt:${prompt('fixture prompt', '')}`; }, 0);
  });
  document.getElementById('standalone-upload').addEventListener('change', event => {
    const names = Array.from(event.target.files).map(file => file.name).join(',');
    document.getElementById('standalone-upload-state').textContent = `upload=${event.target.files.length}:${names}`;
  });
  document.getElementById('drag-source').setAttribute('tabindex', '0');
  document.getElementById('drag-source').setAttribute('role', 'button');
  document.getElementById('drag-source').setAttribute('draggable', 'true');
  document.getElementById('drop-target').setAttribute('tabindex', '0');
  document.getElementById('drop-target').setAttribute('role', 'button');
  document.getElementById('click-target').addEventListener('pointerover', () => {
    document.getElementById('standalone-hover-state').textContent = 'hover=true';
  });
  document.getElementById('drop-target').addEventListener('dragover', event => event.preventDefault());
  document.getElementById('drop-target').addEventListener('drop', event => {
    event.preventDefault();
    document.getElementById('drag-status').textContent = 'drag_status=dropped';
  });
</script>
</body>"#,
    )
}

/// Sanitized fixture for browser-owned permission chrome. The page contains no
/// origin names, prompt copy, or user choices; it records only lifecycle state.
/// A fresh Chromium profile should keep the returned promise pending while its
/// browser-owned notification permission bubble is visible.
///
/// ブラウザー自身が表示する権限確認画面を検証するために、余計な情報を取り除いたテスト用ページ。
/// オリジン名、プロンプトの文言、利用者の選択内容を含まず、記録するのはライフサイクルの
/// 状態だけである。新しい Chromium プロファイルでは、ブラウザーの通知許可の
/// 吹き出しが表示されている間、返された Promise は保留状態を維持するはずである。
fn standalone_browser_permission_prompt_html() -> String {
    standalone_fixture_html().replace(
        "</body>",
        r#"<fieldset style="position:fixed;left:16px;top:120px;z-index:10000;background:white">
  <legend>browser-owned permission</legend>
  <button id="standalone-browser-permission" data-cua-id="standalone-browser-permission"
          aria-label="Request browser permission">Request browser permission</button>
  <span id="standalone-browser-permission-state"
        data-cua-id="standalone-browser-permission-state"
        style="display:none">permission=idle</span>
</fieldset>
<script>
  document.getElementById('standalone-browser-permission').addEventListener('click', () => {
    const state = document.getElementById('standalone-browser-permission-state');
    state.textContent = 'permission=requested';
    Notification.requestPermission().then(result => {
      state.textContent = `permission=resolved:${result}`;
    }, () => {
      state.textContent = 'permission=error';
    });
  });
</script>
</body>"#,
    )
}

// 【補足】semantic_v2 形式のスナップショット検証用ページ。
// - 非表示（hidden / aria-hidden）のボタンを 320 個先頭に置く → スナップショットに漏れず「省略数」として数えられるか。
// - 2000px 下に画面外のボタンを 305 個置く → 一度に返し切れない分が continuation（続き取得用トークン）になるか。
// run_semantic_state から使う。
fn standalone_semantic_fixture_html() -> String {
    let hidden = (0..320)
        .map(|index| {
            format!(
                r#"<button hidden aria-hidden="true" aria-label="Retained control {index}">hidden</button>"#
            )
        })
        .collect::<String>();
    let offscreen = (0..305)
        .map(|index| {
            format!(r#"<button aria-label="Archive item {index}">Archive item {index}</button>"#)
        })
        .collect::<String>();
    standalone_fixture_html()
        .replace("<body>", &format!("<body>{hidden}"))
        .replace(
            "</body>",
            &format!(
                r#"<section aria-label="Retained archive" style="margin-top:2000px">{offscreen}</section></body>"#
            ),
        )
}

// 【補足】フレーム経路の検証用ページ。以下の 3 種類の「通常の DOM から辿りにくい」要素を含む。
// 1. Shadow DOM（attachShadow で作るカプセル化された DOM）内のボタンと入力欄
// 2. 同一プロセスの iframe（srcdoc で中身を直接指定）
// 3. 別オリジン（localhost）を読み込む OOPIF（Out-Of-Process iframe: --site-per-process により別プロセスで描画される iframe）
// 各要素の操作結果は親ページの状態表示か、子サーバー側の状態で確認する。run_frame_roundtrip から使う。
fn standalone_frame_fixture_html(oopif_url: &str) -> String {
    let oopif_url = serde_json::to_string(oopif_url).expect("serialize OOPIF fixture URL");
    FIXTURE_HTML.replace(
        "</body>",
        &format!(
            r#"<fieldset>
  <legend>browser frame routes</legend>
  <div id="standalone-shadow-host"></div>
  <span id="standalone-shadow-state" data-cua-id="standalone-shadow-state">shadow=loading</span>
  <iframe id="standalone-same-frame" title="standalone same-process frame"></iframe>
  <span id="standalone-frame-state" data-cua-id="standalone-frame-state">iframe=loading</span>
  <iframe id="standalone-oopif" title="standalone out-of-process frame" src={oopif_url}></iframe>
</fieldset>
<script>
  const shadowState = document.getElementById('standalone-shadow-state');
  const shadow = document.getElementById('standalone-shadow-host').attachShadow({{ mode: 'open' }});
  shadow.innerHTML = `<button id="standalone-shadow-button" aria-label="standalone-shadow-button">Shadow button</button>
    <input id="standalone-shadow-input" aria-label="standalone-shadow-input">`;
  shadow.getElementById('standalone-shadow-button').addEventListener('click', () => {{
    shadowState.textContent = 'shadow=clicked';
  }});
  shadow.getElementById('standalone-shadow-input').addEventListener('input', event => {{
    shadowState.textContent = `shadow=typed:${{event.target.value}}`;
  }});

  const frameState = document.getElementById('standalone-frame-state');
  const sameFrame = document.getElementById('standalone-same-frame');
  sameFrame.addEventListener('load', () => {{ frameState.textContent = 'iframe=ready'; }});
  sameFrame.srcdoc = `<!doctype html><button id="standalone-frame-button" aria-label="standalone-frame-button">Frame button</button>
    <input id="standalone-frame-input" aria-label="standalone-frame-input">
    <script>
      document.getElementById('standalone-frame-button').addEventListener('click', () => {{
        parent.document.getElementById('standalone-frame-state').textContent = 'iframe=clicked';
      }});
      document.getElementById('standalone-frame-input').addEventListener('input', event => {{
        parent.document.getElementById('standalone-frame-state').textContent = 'iframe=typed:' + event.target.value;
      }});
    <\/script>`;
  shadowState.textContent = 'shadow=ready';
</script>
</body>"#
        ),
    )
}

// 【補足】テスト対象のブラウザー 1 種類分の情報。name は製品名（chrome / chromium / edge）、
// executable は実行ファイルのパス。
#[derive(Clone, Debug)]
struct BrowserSpec {
    name: String,
    executable: PathBuf,
}

// 【補足】環境変数 CUA_E2E_BROWSER_PRODUCTS（例: "edge,chrome"）を解析する。
// 未対応の製品名・重複・空指定はエラーにする（誤指定に気付かないまま一部の製品だけ検証される事故を防ぐ）。
const SUPPORTED_BROWSER_PRODUCTS: &[&str] = &["chrome", "chromium", "edge"];

fn parse_browser_products(raw: &str) -> Result<Vec<String>, String> {
    let mut products = Vec::new();
    for product in raw
        .split(',')
        .map(str::trim)
        .filter(|product| !product.is_empty())
    {
        let product = product.to_ascii_lowercase();
        if !SUPPORTED_BROWSER_PRODUCTS.contains(&product.as_str()) {
            return Err(format!(
                "unsupported browser product {product:?}; expected one of {}",
                SUPPORTED_BROWSER_PRODUCTS.join(", ")
            ));
        }
        if products.contains(&product) {
            return Err(format!("duplicate browser product {product:?}"));
        }
        products.push(product);
    }
    if products.is_empty() {
        return Err("at least one browser product is required".to_owned());
    }
    Ok(products)
}

// 【補足】CUA_E2E_BROWSER_PRODUCTS が未設定なら None（＝見つかったものを既定の規則で選ぶ）。
// 設定値が不正ならパニックしてテストを止める。
fn requested_browser_products() -> Option<Vec<String>> {
    let raw = std::env::var("CUA_E2E_BROWSER_PRODUCTS").ok()?;
    Some(
        parse_browser_products(&raw)
            .unwrap_or_else(|error| panic!("invalid CUA_E2E_BROWSER_PRODUCTS={raw:?}: {error}")),
    )
}

// 【補足】同じ製品名の BrowserSpec が複数あるとき、最初に見つかったものだけを残す（順序は保持）。
fn dedupe_browser_products(browsers: Vec<BrowserSpec>) -> Vec<BrowserSpec> {
    browsers.into_iter().fold(Vec::new(), |mut unique, spec| {
        if !unique
            .iter()
            .any(|existing: &BrowserSpec| existing.name == spec.name)
        {
            unique.push(spec);
        }
        unique
    })
}

// 【補足】このファイルで唯一、ブラウザーなしで常に実行される単体テスト。
// 製品名の解析が「指定順を保つ」「大文字小文字と空白を許容する」「空・重複・未対応を拒否する」こと、
// 重複排除で最初の実行ファイルが残ることを確認する。
#[test]
fn browser_product_selection_is_ordered_and_strict() {
    assert_eq!(
        parse_browser_products("Edge, chrome,chromium").unwrap(),
        ["edge", "chrome", "chromium"]
    );
    assert!(parse_browser_products("").is_err());
    assert!(parse_browser_products("chrome,chrome").is_err());
    assert!(parse_browser_products("firefox").is_err());

    let deduped = dedupe_browser_products(vec![
        BrowserSpec {
            name: "chromium".to_owned(),
            executable: PathBuf::from("/first/chromium"),
        },
        BrowserSpec {
            name: "edge".to_owned(),
            executable: PathBuf::from("/edge"),
        },
        BrowserSpec {
            name: "chromium".to_owned(),
            executable: PathBuf::from("/second/chromium"),
        },
    ]);
    assert_eq!(deduped.len(), 2);
    assert_eq!(deduped[0].executable, PathBuf::from("/first/chromium"));
}

// 【補足】見つかったブラウザー候補から、実際にテストする製品を選ぶ。
// - CUA_E2E_BROWSER_PRODUCTS 指定あり: 指定された製品がすべて見つからなければ失敗。指定順に並べ替える。
// - 指定なしで prefer_chrome_over_chromium（Linux のみ true）: Chrome があれば Chromium を除外する。
fn select_browser_products(
    mut browsers: Vec<BrowserSpec>,
    prefer_chrome_over_chromium: bool,
) -> Vec<BrowserSpec> {
    if let Some(requested) = requested_browser_products() {
        let missing = requested
            .iter()
            .filter(|product| !browsers.iter().any(|spec| &spec.name == *product))
            .cloned()
            .collect::<Vec<_>>();
        assert!(
            missing.is_empty(),
            "requested standalone browser products were not found: {}",
            missing.join(", ")
        );
        browsers.retain(|spec| requested.contains(&spec.name));
        browsers.sort_by_key(|spec| {
            requested
                .iter()
                .position(|product| product == &spec.name)
                .unwrap_or(usize::MAX)
        });
    } else if prefer_chrome_over_chromium && browsers.iter().any(|spec| spec.name == "chrome") {
        // Preserve the historical default lane: Chromium is the fallback when
        // Chrome is absent. Certification runs opt into each product.
        // 従来の既定のテスト構成を保ち、Chrome がなければ Chromium を
        // 使う。製品別の検証では、各製品を明示的に指定する。
        browsers.retain(|spec| spec.name != "chromium");
    }
    // A distro may expose one browser installation through several wrappers
    // (for example /usr/bin/chromium-browser and /snap/bin/chromium). The
    // certification matrix is product-scoped, so keep the first viable
    // executable for each requested product instead of reporting duplicates.
    // ディストリビューションによっては、一つのブラウザーを複数のラッパー経由で起動できる
    // （例は /usr/bin/chromium-browser と /snap/bin/chromium）。検証の組み合わせは製品単位なので、
    // 指定された製品ごとに利用可能な最初の実行ファイルだけを採用し、重複して報告しない。
    dedupe_browser_products(browsers)
}

// 【補足】起動済みのテスト用ブラウザー 1 つ分の状態をまとめた構造体。
// - driver: このテスト専用の cua-driver への MCP 接続（子プロセスの後始末も担う）
// - server: テスト用ページを配信するローカル HTTP サーバー
// - _profile: 使い捨てのブラウザープロファイル用一時ディレクトリ。先頭の _ は「直接は読まないが、
//   保持しておくことに意味がある」印で、構造体が破棄されると（Drop）ディレクトリも削除される
// - cdp_port: テストハーネス自身がブラウザーを直接操作するための CDP（Chrome DevTools Protocol）ポート
// - pid / window_id: 操作対象のブラウザープロセスとネイティブウィンドウの ID
struct BrowserFixture {
    driver: McpDriver,
    server: BrowserFixtureServer,
    _profile: tempfile::TempDir,
    cdp_port: u16,
    pid: u32,
    window_id: u64,
}

// 【補足】テスト対象のブラウザーを探す。
// 1. CUA_E2E_BROWSER_BIN が設定されていれば、その実行ファイルだけを使う（製品名は CUA_E2E_BROWSER_NAME、既定 chromium）。
// 2. それ以外は OS ごとの既定のインストール先（Linux は PATH も）を調べ、存在するものを候補にする。
//    Linux では canonicalize（シンボリックリンク解決）した実体パスが同じものを重複として除く。
// 3. 最後に select_browser_products で対象を絞り込む。
fn browser_specs() -> Vec<BrowserSpec> {
    if let Some(path) = std::env::var_os("CUA_E2E_BROWSER_BIN") {
        let executable = PathBuf::from(path);
        assert!(
            executable.is_file(),
            "CUA_E2E_BROWSER_BIN is not a file: {}",
            executable.display()
        );
        let name = std::env::var("CUA_E2E_BROWSER_NAME")
            .unwrap_or_else(|_| "chromium".to_owned())
            .to_ascii_lowercase();
        return select_browser_products(vec![BrowserSpec { name, executable }], false);
    }

    #[cfg(target_os = "macos")]
    {
        let home = PathBuf::from(std::env::var_os("HOME").expect("HOME"));
        select_browser_products(
            [
                (
                    "chrome",
                    PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
                ),
                (
                    "chrome",
                    home.join("Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
                ),
                (
                    "edge",
                    PathBuf::from("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
                ),
                (
                    "edge",
                    home.join("Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
                ),
            ]
            .into_iter()
            .filter(|(_, executable)| executable.is_file())
            .map(|(name, executable)| BrowserSpec {
                name: name.to_owned(),
                executable,
            })
            .collect(),
            false,
        )
    }
    #[cfg(target_os = "linux")]
    {
        let mut candidates = vec![
            ("chrome", PathBuf::from("/usr/bin/google-chrome")),
            ("chromium", PathBuf::from("/usr/bin/chromium")),
            ("chromium", PathBuf::from("/usr/bin/chromium-browser")),
            ("edge", PathBuf::from("/usr/bin/microsoft-edge")),
            ("edge", PathBuf::from("/usr/bin/microsoft-edge-stable")),
        ];
        if let Some(path) = std::env::var_os("PATH") {
            for (name, executable_name) in [
                ("chrome", "google-chrome"),
                ("chromium", "chromium"),
                ("chromium", "chromium-browser"),
                ("edge", "microsoft-edge"),
                ("edge", "microsoft-edge-stable"),
            ] {
                if let Some(executable) = std::env::split_paths(&path)
                    .map(|directory| directory.join(executable_name))
                    .find(|candidate| candidate.is_file())
                {
                    candidates.push((name, executable));
                }
            }
        }
        let browsers = candidates
            .into_iter()
            .filter(|(_, executable)| executable.is_file())
            .map(|(name, executable)| {
                let identity =
                    std::fs::canonicalize(&executable).unwrap_or_else(|_| executable.clone());
                (name, executable, identity)
            })
            .fold(Vec::new(), |mut entries, (name, executable, identity)| {
                if !entries
                    .iter()
                    .any(|(_, existing_identity): &(BrowserSpec, PathBuf)| {
                        *existing_identity == identity
                    })
                {
                    entries.push((
                        BrowserSpec {
                            name: name.to_owned(),
                            executable,
                        },
                        identity,
                    ));
                }
                entries
            })
            .into_iter()
            .map(|(spec, _)| spec)
            .collect::<Vec<_>>();
        return select_browser_products(browsers, true);
    }
    #[cfg(target_os = "windows")]
    let candidates = {
        let program_files = std::env::var_os("ProgramFiles")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));
        let program_files_x86 = std::env::var_os("ProgramFiles(x86)")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Program Files (x86)"));
        let local_app_data = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_default();
        return select_browser_products(
            [
                (
                    "chrome",
                    program_files.join(r"Google\Chrome\Application\chrome.exe"),
                ),
                (
                    "chrome",
                    program_files_x86.join(r"Google\Chrome\Application\chrome.exe"),
                ),
                (
                    "chrome",
                    local_app_data.join(r"Google\Chrome\Application\chrome.exe"),
                ),
                (
                    "edge",
                    program_files_x86.join(r"Microsoft\Edge\Application\msedge.exe"),
                ),
                (
                    "edge",
                    program_files.join(r"Microsoft\Edge\Application\msedge.exe"),
                ),
            ]
            .into_iter()
            .filter(|(_, executable)| executable.is_file())
            .map(|(name, executable)| BrowserSpec {
                name: name.to_owned(),
                executable,
            })
            .collect(),
            false,
        );
    };
}

// 【補足】ポート 0 で bind して OS に空きポートを割り当てさせ、その番号だけを返す
// （リスナーはすぐ閉じる）。ブラウザーの --remote-debugging-port に渡す番号を決めるのに使う。
fn allocate_loopback_port() -> u16 {
    std::net::TcpListener::bind(("127.0.0.1", 0))
        .and_then(|listener| listener.local_addr())
        .expect("allocate standalone browser CDP port")
        .port()
}

// 【補足】ブラウザーの CDP HTTP エンドポイント（/json/version や /json/list）に素の TCP で GET を送り、
// JSON 本文を返す小さな HTTP クライアント。外部の HTTP ライブラリを使わず、ヘッダーと本文の
// 区切り（空行 \r\n\r\n）を探して本文だけを取り出す。読み取りタイムアウトは致命的エラーとして扱わない。
fn browser_http_json(port: u16, path: &str) -> Result<serde_json::Value, String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .map_err(|error| format!("connect to harness CDP endpoint {port}: {error}"))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .map_err(|error| format!("set CDP HTTP read timeout: {error}"))?;
    write!(
        stream,
        "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    )
    .map_err(|error| format!("request harness CDP endpoint {path}: {error}"))?;
    let mut response = Vec::new();
    if let Err(error) = stream.read_to_end(&mut response) {
        if !matches!(
            error.kind(),
            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
        ) {
            return Err(format!("read harness CDP endpoint {path}: {error}"));
        }
    }
    let body_start = response
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|index| index + 4)
        .ok_or_else(|| format!("CDP endpoint {path} returned no HTTP headers"))?;
    serde_json::from_slice(&response[body_start..])
        .map_err(|error| format!("parse CDP endpoint {path}: {error}"))
}

// 【補足】/json/version からブラウザー全体用の WebSocket URL（webSocketDebuggerUrl）を取り出す。
// CDP のコマンドはこの WebSocket に送る。
fn browser_endpoint_url(port: u16) -> String {
    let body = browser_http_json(port, "/json/version")
        .unwrap_or_else(|error| panic!("read harness CDP version: {error}"));
    body["webSocketDebuggerUrl"]
        .as_str()
        .expect("browser websocket URL")
        .to_owned()
}

// 【補足】起動直後のブラウザーが CDP エンドポイントを公開するまで、最大 90 秒ポーリングで待つ。
fn wait_for_browser_endpoint(port: u16) {
    let deadline = Instant::now() + Duration::from_secs(90);
    loop {
        let error = match browser_http_json(port, "/json/version") {
            Ok(body) if body["webSocketDebuggerUrl"].is_string() => return,
            Ok(body) => format!("missing browser websocket URL: {body}"),
            Err(error) => error,
        };
        assert!(
            Instant::now() < deadline,
            "standalone browser never exposed its harness CDP endpoint: {error}"
        );
        thread::sleep(Duration::from_millis(100));
    }
}

// 【補足】CUA_E2E_BROWSER_PROVENANCE_FILE が設定されていれば、どの製品・バージョンのブラウザーで
// テストしたかを JSON 行で追記する（検証結果の出所を後から追跡できるようにするため）。
fn record_browser_provenance(spec: &BrowserSpec, port: u16) {
    let Some(path) = std::env::var_os("CUA_E2E_BROWSER_PROVENANCE_FILE") else {
        return;
    };
    let version = browser_http_json(port, "/json/version")
        .unwrap_or_else(|error| panic!("read browser provenance: {error}"));
    let record = serde_json::json!({
        "schema": "cua-driver-browser-provenance-v1",
        "source_sha": std::env::var("CUA_E2E_SOURCE_SHA").ok(),
        "product": spec.name,
        "browser": version.get("Browser"),
        "protocol_version": version.get("Protocol-Version"),
        "user_agent": version.get("User-Agent"),
    });
    append_json_line(Path::new(&path), &record)
        .unwrap_or_else(|error| panic!("write browser provenance: {error}"));
}

// 【補足】テストハーネス自身が CDP コマンドを 1 回送って結果を受け取る同期関数。
// cua-driver を経由せず、テストの準備（ページ移動、タブ作成など）や独立した確認に使う。
// 1. 呼び出しごとに tokio ランタイムを作り、block_on で非同期処理の完了を待つ（同期コードから async を呼ぶ定石）。
// 2. WebSocket で接続し、id=1 のコマンドを送る。
// 3. 受信したフレームのうち id=1 の応答だけを待ち（途中のイベント通知は読み飛ばす）、error が無ければ result を返す。
fn harness_cdp_call_at_url(
    ws_url: &str,
    method: &str,
    params: serde_json::Value,
) -> serde_json::Value {
    let ws_url = ws_url.to_owned();
    let method = method.to_owned();
    tokio::runtime::Runtime::new()
        .expect("create harness CDP runtime")
        .block_on(async move {
            let (mut socket, _) = tokio_tungstenite::connect_async(&ws_url)
                .await
                .expect("connect harness browser websocket");
            socket
                .send(Message::Text(
                    serde_json::json!({"id": 1, "method": method, "params": params}).to_string(),
                ))
                .await
                .expect("send harness CDP command");
            while let Some(frame) = socket.next().await {
                let frame = frame.expect("read harness CDP frame");
                let Message::Text(text) = frame else {
                    continue;
                };
                let value: serde_json::Value =
                    serde_json::from_str(&text).expect("parse harness CDP response");
                if value["id"] == 1 {
                    assert!(value.get("error").is_none(), "CDP {method}: {value}");
                    return value["result"].clone();
                }
            }
            panic!("browser websocket closed before CDP {method} replied")
        })
}

fn harness_cdp_call(port: u16, method: &str, params: serde_json::Value) -> serde_json::Value {
    harness_cdp_call_at_url(&browser_endpoint_url(port), method, params)
}

// 【補足】about:blank で起動したブラウザーを、CDP の Page.navigate でテスト用ページへ移動させる。
// - 新規プロファイルなのでページターゲットは 1 つのはず。複数あれば前提が崩れているので失敗にする。
// - URL が切り替わり、かつサーバーがページからのマーカー（WEB_HARNESS_MARKER_v1）を受け取ったら完了。
// - 移動命令は 2 秒以上空けて再送する（起動直後に命令が無視されることへの対策）。最大 30 秒。
fn navigate_initial_page(port: u16, server: &BrowserFixtureServer) {
    let url = server.page_url();
    wait_for_browser_endpoint(port);
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut last_error = None;
    let mut last_navigate = None;
    loop {
        let targets = browser_http_json(port, "/json/list")
            .unwrap_or_else(|error| panic!("read harness CDP targets: {error}"));
        let pages = targets
            .as_array()
            .into_iter()
            .flatten()
            .filter(|target| target["type"] == "page")
            .collect::<Vec<_>>();
        assert!(
            pages.len() <= 1,
            "fresh standalone browser exposed multiple page targets before fixture setup: {targets}"
        );
        if pages.first().is_some_and(|target| target["url"] == url)
            && server.contains("WEB_HARNESS_MARKER_v1")
        {
            return;
        }
        if let Some(ws_url) = pages
            .first()
            .and_then(|target| target["webSocketDebuggerUrl"].as_str())
            .filter(|_| {
                last_navigate
                    .is_none_or(|issued: Instant| issued.elapsed() >= Duration::from_secs(2))
            })
        {
            let navigated =
                harness_cdp_call_at_url(ws_url, "Page.navigate", serde_json::json!({"url": url}));
            last_navigate = Some(Instant::now());
            last_error = Some(if navigated.get("errorText").is_some() {
                navigated
            } else {
                serde_json::json!({"status": "acknowledged; waiting for target URL commit"})
            });
        }
        assert!(
            Instant::now() < deadline,
            "initial fixture navigation did not commit on the fresh page target: {}; targets={targets}",
            last_error
                .as_ref()
                .map_or_else(|| "no page target".to_owned(), serde_json::Value::to_string)
        );
        thread::sleep(Duration::from_millis(100));
    }
}

// 【補足】以下 4 つはテストハーネス用の CDP ヘルパー。
// - cdp_target_for_url: URL に一致するページの targetId を返す
// - cdp_page_websocket_for_url: そのページ専用の WebSocket URL を返す
// - bring_harness_page_to_front: Page.bringToFront でそのタブを選択状態にする
// - harness_page_visibility: ページ内で document.visibilityState（visible / hidden）を評価して返す
fn cdp_target_for_url(port: u16, url: &str) -> String {
    harness_cdp_call(port, "Target.getTargets", serde_json::json!({}))["targetInfos"]
        .as_array()
        .and_then(|targets| {
            targets
                .iter()
                .find(|target| target["type"] == "page" && target["url"] == url)
        })
        .and_then(|target| target["targetId"].as_str())
        .unwrap_or_else(|| panic!("no CDP page target for {url}"))
        .to_owned()
}

fn cdp_page_websocket_for_url(port: u16, url: &str) -> String {
    let targets = browser_http_json(port, "/json/list")
        .unwrap_or_else(|error| panic!("read harness CDP targets: {error}"));
    targets
        .as_array()
        .into_iter()
        .flatten()
        .find(|target| target["type"] == "page" && target["url"] == url)
        .and_then(|target| target["webSocketDebuggerUrl"].as_str())
        .unwrap_or_else(|| panic!("no harness page websocket for {url}"))
        .to_owned()
}

fn bring_harness_page_to_front(port: u16, url: &str) {
    let ws_url = cdp_page_websocket_for_url(port, url);
    harness_cdp_call_at_url(&ws_url, "Page.bringToFront", serde_json::json!({}));
}

fn harness_page_visibility(port: u16, url: &str) -> String {
    let ws_url = cdp_page_websocket_for_url(port, url);
    harness_cdp_call_at_url(
        &ws_url,
        "Runtime.evaluate",
        serde_json::json!({
            "expression": "document.visibilityState",
            "returnByValue": true,
        }),
    )["result"]["value"]
        .as_str()
        .unwrap_or_else(|| panic!("no document.visibilityState for {url}"))
        .to_owned()
}

// 【補足】cua-driver が「隔離された新規プロファイル（isolated_new）」を作る場所を OS ごとに返す。
// run_prepare_isolated_launch で、セッション終了後にこのディレクトリが元の状態に戻る
// （作ったプロファイルが消える）ことを確かめるために使う。
fn driver_profile_root() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        return PathBuf::from(std::env::var_os("LOCALAPPDATA").expect("LOCALAPPDATA"))
            .join("QwenCuaDriver")
            .join("BrowserProfiles");
    }
    #[cfg(target_os = "macos")]
    {
        PathBuf::from(std::env::var_os("HOME").expect("HOME"))
            .join("Library")
            .join("Application Support")
            .join("QwenCuaDriver")
            .join("BrowserProfiles")
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let state = std::env::var_os("XDG_STATE_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(std::env::var_os("HOME").expect("HOME"))
                    .join(".local")
                    .join("state")
            });
        state.join("qwen-cua-driver").join("browser-profiles")
    }
}

// 【補足】ディレクトリ直下のエントリ名の集合を返す。ディレクトリが無ければ空集合。
fn profile_entries(root: &Path) -> HashSet<std::ffi::OsString> {
    std::fs::read_dir(root)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.file_name())
        .collect()
}

// 【補足】このテスト専用の cua-driver を起動し、MCP で接続する。
// - macOS: インストール済みで TCC（macOS のプライバシー許可）を受けたデーモンへのプロキシ接続。
// - それ以外: 権限モードを unrestricted にし、承認確認を省略する環境変数を付けて起動する。
//   使い捨てのテスト環境なので、権限確認でテストが止まらないようにしている。
fn spawn_driver(label: &str) -> McpDriver {
    #[cfg(target_os = "macos")]
    let driver = McpDriver::spawn_macos_daemon_proxy_named(label);
    #[cfg(target_os = "linux")]
    let driver = McpDriver::spawn_named_with_env(
        label,
        &[
            ("CUA_DRIVER_PERMISSION_MODE", "unrestricted"),
            ("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "1"),
        ],
    );
    #[cfg(all(not(target_os = "macos"), not(target_os = "linux")))]
    let driver = McpDriver::spawn_named_with_env(
        label,
        &[
            ("CUA_DRIVER_PERMISSION_MODE", "unrestricted"),
            ("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "1"),
        ],
    );
    driver.expect("cua-driver binary/daemon is required for standalone browser E2E")
}

// 【補足】権限モード standard（通常の利用者と同じ制限付き設定）で起動する cua-driver。
// 既存プロファイルへの接続が「同意なしでは拒否される」ことを確かめる run_existing_profile_standard_refusal で使う。
#[cfg(not(target_os = "macos"))]
fn spawn_standard_driver(label: &str) -> McpDriver {
    McpDriver::spawn_named_with_env(
        label,
        &[
            ("CUA_DRIVER_PERMISSION_MODE", "standard"),
            ("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "0"),
        ],
    )
    .expect("cua-driver binary/daemon is required for standalone browser E2E")
}

// 【補足】Linux 用の追加起動オプション。キーリング（パスワード保存先）の問い合わせ画面を出さないよう
// basic を指定し、X11 で描画させる。
#[cfg(target_os = "linux")]
fn configure_linux_browser_command(command: &mut Command) {
    command.arg("--password-store=basic");
    command.arg("--ozone-platform=x11");
}

// 【補足】CUA_E2E_BROWSER_NO_SANDBOX=1 のときだけ --no-sandbox を付ける
// （コンテナー内など、Chromium のサンドボックスが使えない環境向け）。
fn configure_test_browser_sandbox(command: &mut Command) {
    if std::env::var("CUA_E2E_BROWSER_NO_SANDBOX").as_deref() == Ok("1") {
        command.arg("--no-sandbox");
    }
}

// 【補足】テスト用ブラウザーのウィンドウサイズと初期位置（OS 別）。
// HIGH_DPI 版は表示倍率 2 倍で起動するとき用で、倍率がかかっても画面内に収まるよう小さめにしている。
#[cfg(target_os = "windows")]
const TEST_BROWSER_WINDOW_SIZE: &str = "900,640";
#[cfg(target_os = "windows")]
const TEST_BROWSER_HIGH_DPI_WINDOW_SIZE: &str = "440,300";
#[cfg(target_os = "linux")]
const TEST_BROWSER_WINDOW_SIZE: &str = "980,760";
#[cfg(target_os = "linux")]
const TEST_BROWSER_HIGH_DPI_WINDOW_SIZE: &str = "420,280";
#[cfg(target_os = "macos")]
const TEST_BROWSER_WINDOW_SIZE: &str = "980,760";

#[cfg(target_os = "windows")]
const TEST_BROWSER_INITIAL_POSITION: (i32, i32) = (40, 40);
#[cfg(not(target_os = "windows"))]
const TEST_BROWSER_INITIAL_POSITION: (i32, i32) = (80, 80);

// 【補足】cua-driver が操作できる「準備済み」ブラウザーの起動コマンドを組み立てる。
// 主なオプション:
// - --remote-debugging-port: CDP を公開する（ハーネスとドライバーの双方がこれを使う）
// - --user-data-dir: 使い捨てのプロファイルを使い、利用者の本物のプロファイルに触れない
// - --no-first-run など: 初回起動画面や拡張機能、バックグラウンド通信を止めて結果を安定させる
// - --site-per-process: 別オリジンの iframe を必ず別プロセス（OOPIF）にする
// 引数名の _force_high_device_scale の先頭 _ は、macOS では使われないため未使用警告を抑える目的。
fn command_for_browser(
    spec: &BrowserSpec,
    profile: &Path,
    cdp_port: u16,
    url: &str,
    position: (i32, i32),
    _force_high_device_scale: bool,
) -> Command {
    let mut command = Command::new(&spec.executable);
    let output = browser_stderr();
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    let window_size = if _force_high_device_scale {
        // Chromium applies the forced scale to the native window as well as
        // the page and enforces a scaled minimum outer size. Keep the resulting
        // physical bounds inside the interactive runner so the full-desktop
        // sentinel can occlude every sampled point during the strict
        // background-action proof.
        // Chromium は指定された表示倍率をページとネイティブウィンドウの両方に適用し、
        // ウィンドウの外寸にも倍率に応じた下限を設ける。拡大後の物理的な表示範囲を
        // 対話型テスト環境の画面内に収めれば、バックグラウンド操作の厳密な検証中に、
        // 全画面の監視用ウィンドウですべての測定点を覆うことができる。
        TEST_BROWSER_HIGH_DPI_WINDOW_SIZE
    } else {
        TEST_BROWSER_WINDOW_SIZE
    };
    #[cfg(target_os = "windows")]
    let window_position = if _force_high_device_scale {
        // A scaled inset origin plus Chromium's minimum high-DPI outer width
        // can extend past a small runner even when --window-size is smaller.
        // Anchor this test-owned window at the display origin instead.
        // 原点を内側へずらす量にも表示倍率がかかり、Chromium の高 DPI 時の
        // 最小ウィンドウ幅が加わるため、--window-size を小さくしても狭いテスト画面から
        // はみ出すことがある。テスト用ウィンドウをディスプレイの原点に置く。
        (0, 0)
    } else {
        position
    };
    #[cfg(target_os = "linux")]
    // GNOME may horizontally maximize Chromium after applying server-side
    // frame extents. Anchor this disposable fixture at the display origin so
    // the full-screen sentinel covers the complete compositor-declared frame.
    // GNOME はサーバー側のウィンドウ枠の寸法を適用した後で、Chromium を水平方向に
    // 最大化することがある。一時的なテスト用ウィンドウを画面の原点に置き、
    // コンポジターが報告する枠全体を全画面の監視用ウィンドウで覆えるようにする。
    let window_position = {
        let _ = position;
        (0, 0)
    };
    #[cfg(target_os = "macos")]
    let window_position = position;
    #[cfg(target_os = "macos")]
    let window_size = TEST_BROWSER_WINDOW_SIZE;
    command
        .arg(format!("--remote-debugging-port={cdp_port}"))
        .arg(format!("--user-data-dir={}", profile.display()))
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--disable-background-networking")
        .arg("--disable-component-update")
        .arg("--disable-extensions")
        .arg("--disable-default-apps")
        .arg("--site-per-process")
        .arg("--new-window")
        .arg(format!(
            "--window-position={},{}",
            window_position.0, window_position.1
        ))
        .arg(format!("--window-size={window_size}"));
    configure_test_browser_sandbox(&mut command);
    #[cfg(target_os = "macos")]
    configure_macos_test_browser_command(&mut command);
    #[cfg(target_os = "linux")]
    configure_linux_browser_command(&mut command);
    command.arg(url).stdout(Stdio::null()).stderr(output);
    command
}

// 【補足】利用者が普段使う状態を模した「未準備」のブラウザーの起動コマンド。
// --remote-debugging-port を付けないので CDP は公開されない。cua-driver の browser_prepare が
// 既存プロファイルへの接続（existing_profile）や、別の隔離ブラウザーの起動を正しく行えるかを検証するために使う。
fn command_for_unprepared_browser(
    spec: &BrowserSpec,
    profile: &Path,
    url: &str,
    position: (i32, i32),
) -> Command {
    let mut command = Command::new(&spec.executable);
    command
        .arg(format!("--user-data-dir={}", profile.display()))
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--disable-background-networking")
        .arg("--disable-component-update")
        .arg("--disable-extensions")
        .arg("--disable-default-apps")
        .arg("--new-window")
        .arg(format!("--window-position={},{}", position.0, position.1))
        .arg(format!("--window-size={TEST_BROWSER_WINDOW_SIZE}"));
    configure_test_browser_sandbox(&mut command);
    #[cfg(target_os = "macos")]
    configure_macos_test_browser_command(&mut command);
    #[cfg(target_os = "linux")]
    {
        configure_linux_browser_command(&mut command);
        // Linux existing-profile setup is authorized through the exact
        // Chromium checkbox in AT-SPI. Chromium otherwise commonly exposes
        // only its top-level frame when no screen reader is active.
        // Linux で既存プロファイルの設定を許可するときは、AT-SPI（Linux のアクセシビリティ API）経由で
        // Chromium の特定のチェックボックスを操作する。スクリーンリーダーが動いていないと、Chromium は
        // 最上位のフレームしかアクセシビリティツリーに公開しないことが多いため、このオプションで強制的に公開させる。
        command.arg("--force-renderer-accessibility");
    }
    command
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(browser_stderr());
    command
}

#[cfg(target_os = "macos")]
fn configure_macos_test_browser_command(command: &mut Command) {
    // Chromium's own macOS build guidance disables MediaRouter for tests to
    // prevent its unrelated local-network system prompt from covering the
    // browser UI under test. Cua Driver must still fail closed around an
    // unexpected native prompt; this keeps the setup-success row focused on
    // the exact remote-debugging page instead of pre-answering OS consent.
    // Chromium 自身の macOS 向けビルド手順でも、テスト時は MediaRouter を無効にしている。
    // これにより、テスト対象と関係のないローカルネットワーク利用許可のシステムダイアログが、
    // テスト中のブラウザー UI を覆うのを防ぐ。Cua Driver は想定外のネイティブダイアログに対して
    // 引き続き安全側に失敗（fail closed）しなければならない。このオプションは OS の同意を事前に
    // 済ませるためのものではなく、設定成功を確かめるテストの対象をリモートデバッグ用の画面だけに絞るためのもの。
    command.arg("--disable-features=MediaRouter");
}

// 【補足】CUA_E2E_BROWSER_STDERR が設定されていればブラウザーの標準エラーをテストの出力に流す（調査用）。
// 通常は捨てて、テストログが大量のブラウザーログで埋まるのを防ぐ。
fn browser_stderr() -> Stdio {
    if std::env::var_os("CUA_E2E_BROWSER_STDERR").is_some() {
        Stdio::inherit()
    } else {
        Stdio::null()
    }
}

// 【補足】macOS では、準備済み・未準備のどちらの起動コマンドにも MediaRouter 無効化オプションが
// 含まれることを確認する単体テスト（ブラウザーは起動しない）。
#[cfg(target_os = "macos")]
#[test]
fn macos_browser_commands_disable_unrelated_media_router_prompt() {
    let spec = BrowserSpec {
        name: "chrome".to_owned(),
        executable: PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    };
    let profile = Path::new("/tmp/cua-browser-command-test");
    let prepared = command_for_browser(
        &spec,
        profile,
        9222,
        "about:blank",
        TEST_BROWSER_INITIAL_POSITION,
        false,
    );
    let unprepared = command_for_unprepared_browser(
        &spec,
        profile,
        "about:blank",
        TEST_BROWSER_INITIAL_POSITION,
    );
    for command in [&prepared, &unprepared] {
        let args = command
            .get_args()
            .map(|arg| arg.to_string_lossy())
            .collect::<Vec<_>>();
        assert!(
            args.iter()
                .any(|arg| arg == "--disable-features=MediaRouter"),
            "{args:?}"
        );
    }
}

// 【補足】ドライバーの list_windows で現在のウィンドウ ID の集合を取得する。
// ブラウザー起動の前後で比較して「新しく現れたウィンドウ」を特定するために使う。
fn window_ids(driver: &mut McpDriver) -> HashSet<u64> {
    driver
        .call("list_windows", serde_json::json!({}))
        .structured()["windows"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|window| window["window_id"].as_u64())
        .collect()
}

// 【補足】起動前に無かったウィンドウのうち、タイトルに "cua-driver Web Harness" を含むものが現れ、
// かつページからマーカーが届くまで最大 40 秒待つ。見つかれば (pid, window_id) を返し、
// タイムアウト時は診断情報を出して None を返す。
fn wait_for_fixture_window(
    driver: &mut McpDriver,
    before: &HashSet<u64>,
    server: &BrowserFixtureServer,
) -> Option<(u32, u64)> {
    // Fixture navigation is complete before this wait starts. Waiting is
    // topology-neutral; relaunching is not, since the first process may
    // eventually map and leave an extra CDP page.
    // この待機が始まる前に、テスト用ページへの移動は完了している。
    // 待つだけならページ構成は変わらない。再起動すると、最初の
    // プロセスが遅れて表示され、CDP のページが一つ余る可能性がある。
    let deadline = Instant::now() + Duration::from_secs(40);
    loop {
        let windows = driver.call("list_windows", serde_json::json!({}));
        if let Some(window) = windows.structured()["windows"]
            .as_array()
            .and_then(|windows| {
                windows.iter().find(|window| {
                    window["window_id"]
                        .as_u64()
                        .is_some_and(|id| !before.contains(&id))
                        && window["title"]
                            .as_str()
                            .is_some_and(|title| title.contains("cua-driver Web Harness"))
                })
            })
        {
            if server.contains("WEB_HARNESS_MARKER_v1") {
                return Some((
                    window["pid"].as_u64().expect("browser window pid") as u32,
                    window["window_id"].as_u64().expect("browser window id"),
                ));
            }
        }
        if Instant::now() >= deadline {
            eprintln!(
                "standalone browser fixture window timed out; before={before:?}; windows={}; journal={}",
                windows.raw,
                server.snapshot()
            );
            return None;
        }
        thread::sleep(Duration::from_millis(100));
    }
}

// 【補足】ウィンドウのアプリ名が、指定した製品のものかを大まかに判定する。
fn browser_app_name_matches(spec: &BrowserSpec, app_name: &str) -> bool {
    let app_name = app_name.to_ascii_lowercase();
    match spec.name.as_str() {
        "chrome" => app_name.contains("chrome"),
        "chromium" => app_name.contains("chromium"),
        "edge" => app_name.contains("edge"),
        _ => false,
    }
}

// 【補足】未準備ブラウザー用のウィンドウ待ち。ページのタイトルでは判定できない（about:blank）ため、
// 「新しく現れ」「画面上に表示され」「サイズが 0 でなく」「pid かアプリ名がブラウザーと一致する」ウィンドウを探す。
// 起動したプロセスとウィンドウを持つプロセスが別になる場合があるため、アプリ名でも照合する【推測】。
fn wait_for_new_browser_window(
    driver: &mut McpDriver,
    before: &HashSet<u64>,
    spec: &BrowserSpec,
    launched_pid: u32,
) -> Option<(u32, u64)> {
    let deadline = Instant::now() + Duration::from_secs(40);
    loop {
        let windows = driver.call("list_windows", serde_json::json!({}));
        if let Some(window) = windows.structured()["windows"]
            .as_array()
            .and_then(|windows| {
                windows.iter().find(|window| {
                    window["window_id"]
                        .as_u64()
                        .is_some_and(|id| !before.contains(&id))
                        && window["is_on_screen"] == true
                        && window["bounds"]["width"].as_f64().unwrap_or_default() > 0.0
                        && window["bounds"]["height"].as_f64().unwrap_or_default() > 0.0
                        && (window["pid"].as_u64() == Some(u64::from(launched_pid))
                            || window["app_name"]
                                .as_str()
                                .is_some_and(|app_name| browser_app_name_matches(spec, app_name)))
                })
            })
        {
            return Some((
                window["pid"].as_u64().expect("browser window pid") as u32,
                window["window_id"].as_u64().expect("browser window id"),
            ));
        }
        if Instant::now() >= deadline {
            eprintln!(
                "unprepared browser window timed out; product={}; launched_pid={launched_pid}; before={before:?}; windows={}",
                spec.name,
                windows.raw
            );
            return None;
        }
        thread::sleep(Duration::from_millis(100));
    }
}

// 【補足】指定 pid のウィンドウを順に get_browser_state で調べ、
// binding_quality が "exact"（ネイティブウィンドウと CDP のブラウザーウィンドウを確実に対応付けられた）で、
// かつアクティブなタブがちょうど 1 つのものが見つかるまで最大 20 秒待つ。
// 曖昧な対応付けのまま操作すると別のウィンドウを操作してしまう恐れがあるため、厳密な一致だけを受け入れる。
fn wait_for_exact_browser_binding(
    driver: &mut McpDriver,
    pid: u32,
    session: &str,
) -> Option<(u64, ToolResponse)> {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let windows = driver.call("list_windows", serde_json::json!({ "pid": pid }));
        for window_id in windows.structured()["windows"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|window| window["window_id"].as_u64())
        {
            let state = driver.call(
                "get_browser_state",
                serde_json::json!({
                    "pid": pid as i64,
                    "window_id": window_id,
                    "session": session,
                }),
            );
            let has_unique_active_tab = state.structured()["tabs"]
                .as_array()
                .is_some_and(|tabs| tabs.iter().filter(|tab| tab["active"] == true).count() == 1);
            if state.structured()["binding_quality"] == "exact" && has_unique_active_tab {
                return Some((window_id, state));
            }
        }
        if Instant::now() >= deadline {
            eprintln!(
                "no exact browser window binding with one active tab for prepared pid {pid}; last windows={}",
                windows.raw
            );
            return None;
        }
        thread::sleep(Duration::from_millis(100));
    }
}

// 【補足】end_session の後、ドライバーが起動したブラウザーのウィンドウがすべて閉じるまで最大 10 秒待つ。
fn wait_for_pid_windows_to_close(driver: &mut McpDriver, pid: u32) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let windows = driver.call("list_windows", serde_json::json!({ "pid": pid }));
        let is_empty = windows.structured()["windows"]
            .as_array()
            .is_none_or(Vec::is_empty);
        if is_empty {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "prepared browser windows remained after end_session: {}",
            windows.raw
        );
        thread::sleep(Duration::from_millis(100));
    }
}

// 【補足】準備済みブラウザーを起動し、driver の reaper（子プロセスの後始末役）に登録する。
// spawn_in_job は Windows のジョブオブジェクト等にプロセスを入れ、テスト終了時に子孫プロセスごと確実に終了させるため。
// force_high_device_scale は表示倍率 2 倍で起動する指定、disable_quiet_notification_prompts は
// Edge で通知許可の確認画面を省略表示させないための指定。
fn spawn_browser_command(
    driver: &mut McpDriver,
    spec: &BrowserSpec,
    profile: &Path,
    cdp_port: u16,
    url: &str,
    position: (i32, i32),
    force_high_device_scale: bool,
    disable_quiet_notification_prompts: bool,
) {
    let mut command = command_for_browser(
        spec,
        profile,
        cdp_port,
        url,
        position,
        force_high_device_scale,
    );
    if cfg!(target_os = "windows") && disable_quiet_notification_prompts {
        // Edge defaults to Chromium's quiet notification UI, which exposes
        // only an address-bar indicator and no permission surface to compare.
        // Keep this certification row on the full browser-owned prompt.
        // Edge では Chromium の控えめな通知 UI が既定であり、アドレスバーに
        // インジケーターが出るだけで比較用の権限確認画面が表示されない。
        // この検証には、ブラウザー自身が表示する完全なプロンプトを使う。
        command.arg("--disable-features=QuietNotificationPrompts");
    }
    if force_high_device_scale {
        command.arg("--force-device-scale-factor=2");
    }
    let child = spawn_in_job(&mut command).expect("launch standalone browser");
    eprintln!(
        "[standalone-browser] spawned {} pid={} profile={} cdp_port={cdp_port}",
        spec.name,
        child.id(),
        profile.display()
    );
    driver.reaper().push(child);
}

// 【補足】launch_browser → launch_browser_with_html → launch_browser_with_driver の順に既定値を補って呼ぶ。
// 多くのシナリオはここから始まる。
fn launch_browser(spec: &BrowserSpec, label: &str) -> BrowserFixture {
    launch_browser_with_html(spec, label, standalone_fixture_html())
}

fn launch_browser_with_html(spec: &BrowserSpec, label: &str, html: String) -> BrowserFixture {
    launch_browser_with_driver(spec, label, html, spawn_driver(label))
}

// 【補足】準備済みブラウザーを起動してテスト用ページを表示させるまでの共通手順。
// 1. テスト用 HTTP サーバーと使い捨てプロファイル、CDP 用ポートを用意する。
// 2. 起動前のウィンドウ一覧を控えてから about:blank でブラウザーを起動する。
//    label に "multi-tab" を含むなら表示倍率 2 倍、"browser-owned-permission" を含むなら Edge の簡易通知を無効化する。
// 3. CDP でテスト用ページへ移動させ、ブラウザーの出所情報を記録する。
// 4. 新しいテスト用ウィンドウが現れるのを待ち、その pid も後始末対象に登録する。
fn launch_browser_with_driver(
    spec: &BrowserSpec,
    label: &str,
    html: String,
    mut driver: McpDriver,
) -> BrowserFixture {
    let server = BrowserFixtureServer::start(&html);
    let profile = tempfile::Builder::new()
        .prefix("cua-e2e-browser-")
        .tempdir()
        .expect("create isolated browser profile");
    let cdp_port = allocate_loopback_port();
    let before = window_ids(&mut driver);
    spawn_browser_command(
        &mut driver,
        spec,
        profile.path(),
        cdp_port,
        "about:blank",
        TEST_BROWSER_INITIAL_POSITION,
        label.contains("multi-tab"),
        label.contains("browser-owned-permission"),
    );
    navigate_initial_page(cdp_port, &server);
    record_browser_provenance(spec, cdp_port);
    let window = wait_for_fixture_window(&mut driver, &before, &server);
    let (pid, window_id) = window.unwrap_or_else(|| {
        panic!(
            "standalone browser fixture did not become visible after bounded URL handoff; journal={}",
            server.snapshot()
        )
    });
    driver.reaper().track_pid(pid);
    BrowserFixture {
        driver,
        server,
        _profile: profile,
        cdp_port,
        pid,
        window_id,
    }
}

// 【補足】CDP を公開しない「未準備」ブラウザーを起動する。cdp_port は 0（ハーネスからは CDP で操作できない）。
// 既存プロファイルへの接続を初めて設定するシナリオ（run_existing_profile_setup）で使う。
fn launch_unprepared_browser(spec: &BrowserSpec, label: &str) -> BrowserFixture {
    let mut driver = spawn_driver(label);
    let server = BrowserFixtureServer::start(&standalone_fixture_html());
    let profile = tempfile::Builder::new()
        .prefix("cua-e2e-existing-browser-")
        .tempdir()
        .expect("create existing browser profile");
    let before = window_ids(&mut driver);
    let mut command = command_for_unprepared_browser(
        spec,
        profile.path(),
        "about:blank",
        TEST_BROWSER_INITIAL_POSITION,
    );
    let child = spawn_in_job(&mut command).expect("launch unprepared standalone browser");
    let launched_pid = child.id();
    eprintln!(
        "[standalone-browser] spawned unprepared {} pid={} profile={}",
        spec.name,
        child.id(),
        profile.path().display()
    );
    driver.reaper().push(child);
    let (pid, window_id) = wait_for_new_browser_window(&mut driver, &before, spec, launched_pid)
        .expect("unprepared browser native window");
    driver.reaper().track_pid(pid);
    BrowserFixture {
        driver,
        server,
        _profile: profile,
        cdp_port: 0,
        pid,
        window_id,
    }
}

// 【補足】同じブラウザープロセスに、最初のウィンドウとまったく同じ位置・サイズの 2 つ目のウィンドウを CDP で開く。
// 「位置とサイズからではどちらのウィンドウか区別できない」状況を作り、ドライバーが推測せずに
// browser_binding_ambiguous で拒否するかを run_two_window_collision で確かめる。
fn launch_additional_window(fixture: &mut BrowserFixture) -> (BrowserFixtureServer, u32, u64) {
    let html = standalone_fixture_html();
    let server = BrowserFixtureServer::start(&html);
    let before = window_ids(&mut fixture.driver);
    let first_target = cdp_target_for_url(fixture.cdp_port, fixture.server.page_url());
    let first_window = harness_cdp_call(
        fixture.cdp_port,
        "Browser.getWindowForTarget",
        serde_json::json!({"targetId": first_target}),
    );
    let bounds = &first_window["bounds"];
    let created = harness_cdp_call(
        fixture.cdp_port,
        "Target.createTarget",
        serde_json::json!({
            "url": server.page_url(),
            "newWindow": true,
            "left": bounds["left"],
            "top": bounds["top"],
            "width": bounds["width"],
            "height": bounds["height"],
        }),
    );
    assert!(created["targetId"].is_string(), "{created}");
    let window = wait_for_fixture_window(&mut fixture.driver, &before, &server);
    let (pid, window_id) = window.expect("additional standalone browser window did not appear");
    assert_eq!(pid, fixture.pid, "additional window must share browser pid");
    (server, pid, window_id)
}

// 【補足】以下 3 つは、テスト用ページが送ってきた状態を待つヘルパー（ページ側の反映は非同期なので待つ必要がある）。
// - wait_for_text: 要素のテキストが期待値になるまで最大 3 秒
// - wait_for_value: 入力欄の値が期待値になるまで最大 3 秒
// - wait_for_observed: 指定マーカーを一度でも受け取るまで最大 15 秒
fn wait_for_text(server: &BrowserFixtureServer, id: &str, expected: &str) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while server.text(id).as_deref() != Some(expected) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(server.text(id).as_deref(), Some(expected));
}

fn wait_for_value(server: &BrowserFixtureServer, id: &str, expected: &str) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while server.value(id).as_deref() != Some(expected) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(server.value(id).as_deref(), Some(expected));
}

fn wait_for_observed(server: &BrowserFixtureServer, marker: &str) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !server.has_observed(marker) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(50));
    }
    assert!(
        server.has_observed(marker),
        "fixture never observed {marker:?}: {}",
        server.snapshot()
    );
}

// 【補足】以下 3 つは get_browser_state の結果（refs: 操作可能な要素の一覧）から、要素の参照 ID（ref）を探す。
// ref は browser_click などに渡す要素の識別子で、スナップショットごとに発行される。
// - ref_by_label: ラベルに文字列を含む要素
// - ref_by_frame_label: さらに所属フレーム（main / iframe / oopif）も一致する要素
// - semantic_ref_by_name: semantic_v2 形式で、名前が一致し、指定した操作（click / type など）が可能な要素
fn ref_by_label(snapshot: &ToolResponse, fragment: &str) -> String {
    snapshot.structured()["refs"]
        .as_array()
        .and_then(|refs| {
            refs.iter().find(|entry| {
                entry["label"]
                    .as_str()
                    .is_some_and(|label| label.contains(fragment))
            })
        })
        .and_then(|entry| entry["ref"].as_str())
        .unwrap_or_else(|| panic!("missing browser ref {fragment:?}: {}", snapshot.raw))
        .to_owned()
}

fn ref_by_frame_label(snapshot: &ToolResponse, frame: &str, fragment: &str) -> String {
    snapshot.structured()["refs"]
        .as_array()
        .and_then(|refs| {
            refs.iter().find(|entry| {
                entry["frame"] == frame
                    && entry["label"]
                        .as_str()
                        .is_some_and(|label| label.contains(fragment))
            })
        })
        .and_then(|entry| entry["ref"].as_str())
        .unwrap_or_else(|| panic!("missing {frame} browser ref {fragment:?}: {}", snapshot.raw))
        .to_owned()
}

fn semantic_ref_by_name(snapshot: &ToolResponse, name: &str, action: &str) -> String {
    snapshot.structured()["refs"]
        .as_array()
        .and_then(|refs| {
            refs.iter().find(|entry| {
                entry["name"] == name
                    && entry["actions"]
                        .as_array()
                        .is_some_and(|actions| actions.iter().any(|value| value == action))
            })
        })
        .and_then(|entry| entry["ref"].as_str())
        .unwrap_or_else(|| panic!("missing semantic {action} ref {name:?}: {}", snapshot.raw))
        .to_owned()
}

// 【補足】ブラウザーをセッションに結び付け、操作できる状態にする共通手順。
// 1. start_session でセッションを開始する。
// 2. browser_prepare で、このブラウザー（pid）をドライバーの操作対象として準備させる。
// 3. 厳密に対応付けられたウィンドウとアクティブなタブが見つかるまで待つ。
// 4. そのタブのスナップショット（get_browser_state）を取得する。
// 戻り値は (target_id, tab_id, スナップショット) で、以降の browser_* ツール呼び出しに渡す。
fn bind(fixture: &mut BrowserFixture, session: &str) -> (String, String, ToolResponse) {
    let started = fixture
        .driver
        .call("start_session", serde_json::json!({ "session": session }));
    assert!(!started.is_error(), "start_session failed: {}", started.raw);
    let prepared = fixture.driver.call(
        "browser_prepare",
        serde_json::json!({ "pid": fixture.pid as i64, "session": session }),
    );
    assert_eq!(prepared.structured()["prepared"], true, "{}", prepared.raw);
    // A newly mapped Wayland toplevel can briefly appear with a protocol-local
    // id before the compositor publishes its stable pid/geometry identity.
    // Model the real client preamble: re-list windows and bind only the id the
    // driver can prove exactly. Refusals remain strict; fixture setup merely
    // waits for the launched browser to finish registering with the desktop.
    // Wayland で最上位ウィンドウが表示された直後は、コンポジターが pid と
    // 位置・寸法に基づく安定した識別情報を公開するまで、一時的にプロトコル内の ID が
    // 見えることがある。実際のクライアントの準備手順に合わせ、ウィンドウを再列挙し、
    // ドライバーが確実に特定できる ID だけに結び付ける。拒否条件は維持したまま、
    // テストの準備段階で起動したブラウザーのデスクトップへの登録完了を待つ。
    let (window_id, state) =
        wait_for_exact_browser_binding(&mut fixture.driver, fixture.pid, session)
            .expect("standalone browser did not expose an exactly bindable window");
    fixture.window_id = window_id;
    let target = state.structured()["target_id"]
        .as_str()
        .expect("target_id")
        .to_owned();
    let tab = state.structured()["tabs"]
        .as_array()
        .and_then(|tabs| tabs.iter().find(|tab| tab["active"] == true))
        .and_then(|tab| tab["tab_id"].as_str())
        .expect("active tab")
        .to_owned();
    let snapshot = fixture.driver.call(
        "get_browser_state",
        serde_json::json!({
            "target_id": target,
            "tab_id": tab,
            "session": session,
        }),
    );
    assert_eq!(snapshot.structured()["status"], "ok", "{}", snapshot.raw);
    (target, tab, snapshot)
}

// 【補足】このファイルの標準的なテストケース宣言（CaseSpec）を作る。
// 「ページを対象に、CDP 経由で、背面（Background）のまま、ウィンドウ単位で操作する」ケースで、
// ページの状態・フォーカス・Z 順序（ウィンドウの重なり順）・入力漏れ・カーソル位置を判定項目（oracle）にする。
// ケース ID は "<OS>-<ブラウザー>-standalone-<操作名>" の形式。
fn case(browser: &str, action: &str) -> CaseSpec {
    let mut oracles = vec![
        OracleKind::FixtureState,
        OracleKind::Focus,
        OracleKind::ZOrder,
        OracleKind::NoLeakedInput,
    ];
    oracles.push(OracleKind::Cursor);
    CaseSpec::delivered(
        format!("{}-{browser}-standalone-{action}", std::env::consts::OS),
        browser,
        "standalone-chromium",
        action,
        Targeting::Page,
        Delivery::Background,
        Scope::Window,
        DriverRoute::Cdp,
        oracles,
    )
}

// 【補足】refusal_case は「指定コードで拒否されることが期待結果」のケース。
// foreground_page_case は前面（Foreground）での操作を前提にし、ページ状態だけを判定するケース。
fn refusal_case(browser: &str, action: &str, code: RefusalCode) -> CaseSpec {
    case(browser, action).expecting_refusal(vec![code])
}

fn foreground_page_case(browser: &str, action: &str) -> CaseSpec {
    CaseSpec::delivered(
        format!("{}-{browser}-standalone-{action}", std::env::consts::OS),
        browser,
        "standalone-chromium",
        action,
        Targeting::Page,
        Delivery::Foreground,
        Scope::Window,
        DriverRoute::Cdp,
        vec![OracleKind::FixtureState],
    )
}

// 【補足】macOS 限定のケース宣言 2 つ。
// - generic_type_text_case: 座標指定（Px）で、pid 宛ての CGEvent を使い背面のまま入力するケース
// - web_type_text_verification_case: 前面で HID レベルの CGEvent（実キーボード相当）を使うケース
#[cfg(target_os = "macos")]
fn generic_type_text_case(browser: &str) -> CaseSpec {
    CaseSpec::delivered(
        format!(
            "{}-{browser}-standalone-generic-type-text-completion",
            std::env::consts::OS
        ),
        browser,
        "standalone-chromium",
        "generic_type_text_completion",
        Targeting::Px,
        Delivery::Background,
        Scope::Window,
        DriverRoute::MacosCgEventPid,
        vec![
            OracleKind::FixtureState,
            OracleKind::Focus,
            OracleKind::ZOrder,
            OracleKind::NoLeakedInput,
            OracleKind::Cursor,
        ],
    )
}

#[cfg(target_os = "macos")]
fn web_type_text_verification_case(browser: &str) -> CaseSpec {
    CaseSpec::delivered(
        format!(
            "{}-{browser}-standalone-web-type-text-verification",
            std::env::consts::OS
        ),
        browser,
        "standalone-chromium",
        "web_type_text_verification",
        Targeting::Px,
        Delivery::Foreground,
        Scope::Window,
        DriverRoute::MacosCgEventHid,
        vec![OracleKind::FixtureState, OracleKind::Protocol],
    )
}

// 【補足】操作を「背面のまま行われたか」を監視しながら実行する共通ラッパー。
// 1. 監視用の前面ウィンドウ（ForegroundSentinel）を起動する。
// 2. 対象ブラウザーを一度前面に出して最小化などの状態を解消してから、監視用ウィンドウで覆い直す。
// 3. 動画記録を開始し、記録開始で崩れた可能性のある前面状態をもう一度整える。
// 4. observe_background の中で action（実際のツール呼び出し）を実行し、フォーカス・Z 順序・カーソル・
//    入力漏れに変化が無いかを計測する。合格した判定項目を Observation に追加して返す。
// action は FnOnce（一度だけ呼べるクロージャー。Java のラムダに近い）で、Observation を返す。
fn run_with_background_oracles(
    fixture: &mut BrowserFixture,
    action: impl FnOnce(&mut BrowserFixture) -> Observation,
) -> Observation {
    let sentinel = ForegroundSentinel::launch(&mut fixture.driver);
    let target = TargetWindow {
        pid: fixture.pid,
        native_id: fixture.window_id,
    };

    // Chromium can occasionally map a fresh Windows profile as iconic even
    // when no minimized launch flag was requested. Normalize the test-owned
    // window before the recording boundary, then put the sentinel back in
    // front. Dispatch still requires the target to be visibly mapped and
    // fully occluded; this does not retry or weaken the action assertion.
    // Windows では、最小化して起動する指定がなくても、Chromium が新規プロファイルのウィンドウを
    // 最小化状態で表示することがある。記録を開始する前にテスト用ウィンドウを通常の状態に戻し、
    // 監視用ウィンドウを再び前面に置く。操作を送出する時点で、対象は表示状態で、かつ別の
    // ウィンドウで完全に覆われている必要がある。操作の再試行や判定条件の緩和は行わない。
    let raised = fixture.driver.call(
        "bring_to_front",
        serde_json::json!({
            "pid": target.pid,
            "window_id": target.native_id,
        }),
    );
    assert!(
        !raised.is_error(),
        "normalize standalone browser window posture: {}",
        raised.raw
    );
    sentinel
        .prepare_background_observation(&mut fixture.driver, target)
        .expect("establish standalone browser background posture");
    fixture.driver.start_behavior_recording();
    sentinel
        .prepare_background_observation(&mut fixture.driver, target)
        .expect("restore standalone browser background posture");
    let (mut observation, passed) = sentinel
        .observe_background(target, || action(fixture))
        .expect("observe standalone browser desktop effects");
    observation.passed_oracles.extend(passed);
    observation
}

// 【補足】最も基本的なシナリオ: 背面のブラウザーで、ボタンのクリック（カウンターが 1 になる）と
// 入力欄への文字入力が DOM イベント経由で届くことを確かめる。
// action_effect が "unverifiable" なのは、ドライバー自身は操作の効果を確認できないと正直に報告するため。
// 効果はテスト用ページの状態で独立に確認する。
fn run_roundtrip(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-roundtrip",
        std::env::consts::OS,
        spec.name
    );
    execute_case(case(&spec.name, "browser_tool_roundtrip"), |evidence| {
        let mut fixture = launch_browser(spec, &scenario);
        *evidence = recording_evidence(fixture.driver.recording_dir());
        run_with_background_oracles(&mut fixture, |fixture| {
            let session = format!("standalone-roundtrip-{}", fixture.pid);
            let (target, tab, snapshot) = bind(fixture, &session);
            let click_ref = ref_by_label(&snapshot, "id=btn-increment");
            let click = fixture.driver.call(
                "browser_click",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": click_ref,
                    "input_route": "dom_event",
                    "session": session,
                }),
            );
            assert_eq!(click.action_effect(), Some("unverifiable"), "{}", click.raw);
            wait_for_text(&fixture.server, "lbl-counter", "counter=1");

            let snapshot = fixture.driver.call(
                "get_browser_state",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "session": session,
                }),
            );
            let input_ref = ref_by_label(&snapshot, "id=txt-input");
            let typed = fixture.driver.call(
                "browser_type",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": input_ref,
                    "text": "standalone-browser",
                    "session": session,
                }),
            );
            assert_eq!(typed.action_effect(), Some("unverifiable"), "{}", typed.raw);
            wait_for_value(&fixture.server, "txt-input", "standalone-browser");

            Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
        })
    });
}

// 【補足】event.isTrusted（本物のユーザー操作かどうか）が true のときだけ反応するボタンに、
// DOM イベント経由（合成イベント＝isTrusted が false）でクリックするシナリオ。
// ドライバーがクリックを「成功」と偽らず、効果未確認（effect_unconfirmed）としてページへの
// エスカレーション情報や警告文を返すこと、ページ側では実際に無視されたことを確認する。
fn run_trust_gated_dom_click(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-trust-gated-dom-click",
        std::env::consts::OS,
        spec.name
    );
    execute_case(case(&spec.name, "trust_gated_dom_click"), |evidence| {
        let mut fixture =
            launch_browser_with_html(spec, &scenario, standalone_trust_gated_click_html());
        *evidence = recording_evidence(fixture.driver.recording_dir());
        run_with_background_oracles(&mut fixture, |fixture| {
            let session = format!("standalone-trust-gated-dom-click-{}", fixture.pid);
            let (target, tab, snapshot) = bind(fixture, &session);
            let click_ref = ref_by_label(&snapshot, "id=standalone-trust-gated");
            let click = fixture.driver.call(
                "browser_click",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": click_ref,
                    "input_route": "dom_event",
                    "session": session,
                }),
            );

            assert_eq!(click.action_effect(), Some("unverifiable"), "{}", click.raw);
            assert_eq!(click.action_route(), Some("dom"), "{}", click.raw);
            assert_eq!(
                click.action_delivery_mode(),
                Some("background"),
                "{}",
                click.raw
            );
            assert_eq!(
                click.structured()["escalation"]["target"],
                "page",
                "{}",
                click.raw
            );
            assert_eq!(
                click.structured()["escalation"]["reason"],
                "effect_unconfirmed",
                "{}",
                click.raw
            );
            assert!(
                click.text().contains("application effect not verified")
                    && click.text().contains("trust-gated controls"),
                "{}",
                click.raw
            );
            wait_for_text(
                &fixture.server,
                "standalone-trust-gated-state",
                "activation=ignored-untrusted",
            );

            Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
        })
    });
}

// 【補足】semantic_v2 形式のスナップショットの検証。
// - 見えているマーカーが outline（概要テキスト）に含まれる
// - 非表示の 320 個のボタンが省略数として数えられ、refs には漏れない
// - 画面外の要素があるので continuation が返る
// - semantic 形式の ref でクリックと入力ができ、query で絞り込んだ再取得も使える
fn run_semantic_state(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-semantic-state",
        std::env::consts::OS,
        spec.name
    );
    execute_case(case(&spec.name, "browser_semantic_state"), |evidence| {
        let mut fixture =
            launch_browser_with_html(spec, &scenario, standalone_semantic_fixture_html());
        *evidence = recording_evidence(fixture.driver.recording_dir());
        run_with_background_oracles(&mut fixture, |fixture| {
            let session = format!("standalone-semantic-state-{}", fixture.pid);
            let (target, tab, _) = bind(fixture, &session);
            let snapshot = fixture.driver.call(
                "get_browser_state",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "session": session,
                    "snapshot_format": "semantic_v2",
                }),
            );
            assert_eq!(snapshot.structured()["status"], "ok", "{}", snapshot.raw);
            assert_eq!(
                snapshot.structured()["snapshot"]["format"],
                "semantic_v2",
                "{}",
                snapshot.raw
            );
            assert!(
                snapshot.structured()["outline"]
                    .as_str()
                    .is_some_and(|outline| outline.contains("WEB_HARNESS_MARKER_v1")),
                "visible fixture marker missing from semantic outline: {}",
                snapshot.raw
            );
            assert!(
                snapshot.structured()["snapshot"]["omitted"]["css_hidden"]
                    .as_u64()
                    .is_some_and(|count| count >= 320),
                "hidden retained controls were not accounted for: {}",
                snapshot.raw
            );
            assert!(
                snapshot.structured()["snapshot"]["continuation"].is_string(),
                "offscreen fixture state did not produce continuation: {}",
                snapshot.raw
            );
            assert!(
                snapshot.structured()["refs"]
                    .as_array()
                    .is_some_and(|refs| refs.iter().all(|entry| {
                        !entry["name"]
                            .as_str()
                            .unwrap_or_default()
                            .starts_with("Retained control")
                    })),
                "hidden retained action leaked into semantic refs: {}",
                snapshot.raw
            );

            let increment_ref = semantic_ref_by_name(&snapshot, "Increment", "click");
            let clicked = fixture.driver.call(
                "browser_click",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": increment_ref,
                    "input_route": "dom_event",
                    "session": session,
                }),
            );
            assert_eq!(
                clicked.action_effect(),
                Some("unverifiable"),
                "{}",
                clicked.raw
            );
            wait_for_text(&fixture.server, "lbl-counter", "counter=1");

            let refreshed = fixture.driver.call(
                "get_browser_state",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "session": session,
                    "snapshot_format": "semantic_v2",
                    "query": "txt-input",
                }),
            );
            let input_ref = semantic_ref_by_name(&refreshed, "txt-input", "type");
            let typed = fixture.driver.call(
                "browser_type",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": input_ref,
                    "text": "semantic-browser",
                    "session": session,
                }),
            );
            assert_eq!(typed.action_effect(), Some("unverifiable"), "{}", typed.raw);
            wait_for_value(&fixture.server, "txt-input", "semantic-browser");

            Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
        })
    });
}

// 【補足】背面のブラウザーの入力欄に browser_type で文字を入力できることを確かめる最小のシナリオ。
fn run_background_type(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-background-type",
        std::env::consts::OS,
        spec.name
    );
    execute_case(case(&spec.name, "background_type"), |evidence| {
        let mut fixture = launch_browser(spec, &scenario);
        *evidence = recording_evidence(fixture.driver.recording_dir());
        run_with_background_oracles(&mut fixture, |fixture| {
            let session = format!("standalone-background-type-{}", fixture.pid);
            let (target, tab, snapshot) = bind(fixture, &session);
            let input_ref = ref_by_label(&snapshot, "id=txt-input");
            let typed = fixture.driver.call(
                "browser_type",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": input_ref,
                    "text": "standalone-browser",
                    "session": session,
                }),
            );
            assert_eq!(typed.action_effect(), Some("unverifiable"), "{}", typed.raw);
            wait_for_value(&fixture.server, "txt-input", "standalone-browser");
            Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
        })
    });
}

// 【補足】macOS 限定。ネイティブのアクセシビリティツリー（AX）から、ブラウザーのアドレスバー（omnibox）を探し、
// (要素番号, スクリーンショット座標系での中心 x, y, 現在の値) を返す。
// AX の座標は画面上の論理座標なので、ウィンドウ原点を引いてスクリーンショットの倍率を掛けて変換している。
#[cfg(target_os = "macos")]
fn native_omnibox(snapshot: &ToolResponse) -> (u64, f64, f64, String) {
    let index = element_index_containing(snapshot.tree_text(), "Address and search bar")
        .unwrap_or_else(|| panic!("native browser omnibox missing: {}", snapshot.tree_text()));
    let elements = snapshot.structured()["elements"]
        .as_array()
        .expect("native window snapshot elements");
    let element = elements
        .iter()
        .find(|element| element["element_index"].as_u64() == Some(index))
        .unwrap_or_else(|| panic!("omnibox element [{index}] missing: {}", snapshot.raw));
    let frame = element["frame"]
        .as_object()
        .unwrap_or_else(|| panic!("omnibox [{index}] has no frame: {}", snapshot.raw));
    let window = elements
        .iter()
        .find(|element| element["role"] == "AXWindow")
        .and_then(|element| element["frame"].as_object())
        .unwrap_or_else(|| panic!("native browser window frame missing: {}", snapshot.raw));
    let window_width = window["w"].as_f64().expect("browser window width");
    let scale = snapshot.structured()["screenshot_width"]
        .as_f64()
        .expect("browser screenshot width")
        / window_width;
    let x = (frame["x"].as_f64().expect("omnibox x") - window["x"].as_f64().expect("window x")
        + frame["w"].as_f64().expect("omnibox width") / 2.0)
        * scale;
    let y = (frame["y"].as_f64().expect("omnibox y") - window["y"].as_f64().expect("window y")
        + frame["h"].as_f64().expect("omnibox height") / 2.0)
        * scale;
    (
        index,
        x,
        y,
        element["value"].as_str().unwrap_or_default().to_owned(),
    )
}

// 【補足】macOS 限定。アドレスバーの値が期待値になるまで最大 3 秒ポーリングで待つ。
#[cfg(target_os = "macos")]
fn wait_for_native_omnibox_value(fixture: &mut BrowserFixture, expected: &str) {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let snapshot = fixture.driver.call(
            "get_window_state",
            serde_json::json!({
                "pid": fixture.pid as i64,
                "window_id": fixture.window_id,
                "capture_mode": "ax",
            }),
        );
        let (_, _, _, value) = native_omnibox(&snapshot);
        if value == expected {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "native omnibox value did not reach {expected:?}; actual={value:?}"
        );
        thread::sleep(Duration::from_millis(50));
    }
}

// 【補足】macOS 限定。ページではなくブラウザー自身の UI（アドレスバー）に対する汎用ツールの検証。
// set_value で初期値を入れ、アドレスバーをクリックして Cmd+A（全選択）を送り、type_text で入力すると、
// 初期値が置き換わる（追記にならない）ことを確認する。
#[cfg(target_os = "macos")]
fn run_native_omnibox_select_all(spec: &BrowserSpec) {
    let scenario = format!("macos-{}-native-omnibox-select-all", spec.name);
    let case = CaseSpec::delivered(
        scenario.clone(),
        spec.name.clone(),
        "standalone-chromium-native-chrome",
        "hotkey_cmd_a_replace",
        Targeting::Px,
        Delivery::Foreground,
        Scope::Window,
        DriverRoute::MacosCgEventHid,
        vec![OracleKind::FixtureState],
    );
    execute_case(case, |evidence| {
        let mut fixture = launch_browser(spec, &scenario);
        *evidence = recording_evidence(fixture.driver.recording_dir());
        let snapshot = fixture.driver.call(
            "get_window_state",
            serde_json::json!({
                "pid": fixture.pid as i64,
                "window_id": fixture.window_id,
                "capture_mode": "ax",
            }),
        );
        let (index, x, y, _) = native_omnibox(&snapshot);
        let initial = "cua-hotkey-initial";
        let replacement = "cua-hotkey-replacement";
        let seeded = fixture.driver.call(
            "set_value",
            serde_json::json!({
                "pid": fixture.pid as i64,
                "window_id": fixture.window_id,
                "element_index": index,
                "snapshot_id": snapshot.snapshot_id(),
                "value": initial,
            }),
        );
        assert!(!seeded.is_error(), "seed native omnibox: {}", seeded.raw);
        wait_for_native_omnibox_value(&mut fixture, initial);

        let selected = fixture.driver.call(
            "hotkey",
            serde_json::json!({
                "pid": fixture.pid as i64,
                "window_id": fixture.window_id,
                "x": x,
                "y": y,
                "keys": ["cmd", "a"],
                "delivery_mode": "foreground",
            }),
        );
        assert!(
            !selected.is_error(),
            "native omnibox Cmd+A: {}",
            selected.raw
        );
        assert_eq!(
            selected.action_effect(),
            Some("unverifiable"),
            "{}",
            selected.raw
        );
        assert_eq!(
            selected.action_route(),
            Some("global_input"),
            "{}",
            selected.raw
        );

        let replaced = fixture.driver.call(
            "type_text",
            serde_json::json!({
                "pid": fixture.pid as i64,
                "window_id": fixture.window_id,
                "x": x,
                "y": y,
                "text": replacement,
                "delivery_mode": "foreground",
            }),
        );
        assert!(
            !replaced.is_error(),
            "replace native omnibox: {}",
            replaced.raw
        );
        wait_for_native_omnibox_value(&mut fixture, replacement);
        Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
    });
}

// 【補足】macOS 限定。AX ツリーから contenteditable の編集領域を探し、
// スクリーンショット座標系での中心座標を返す。type_text の入力位置として使う。
#[cfg(target_os = "macos")]
fn generic_editor_coordinates(fixture: &mut BrowserFixture) -> (f64, f64) {
    let state = fixture.driver.call(
        "get_window_state",
        serde_json::json!({
            "pid": fixture.pid as i64,
            "window_id": fixture.window_id,
            "capture_mode": "vision",
        }),
    );
    assert!(!state.is_error(), "native browser snapshot: {}", state.raw);
    let index = element_index_containing(state.tree_text(), "generic-long-editor")
        .expect("generic long editor must be present in the native AX tree");
    let elements = state.structured()["elements"]
        .as_array()
        .expect("native snapshot elements");
    let editor_frame = elements
        .iter()
        .find(|element| element["element_index"].as_u64() == Some(index))
        .and_then(|element| element["frame"].as_object())
        .expect("generic long editor frame");
    let window_frame = elements
        .iter()
        .find(|element| element["role"].as_str() == Some("AXWindow"))
        .and_then(|element| element["frame"].as_object())
        .expect("browser AXWindow frame");
    let window_x = window_frame["x"].as_f64().expect("window x");
    let window_y = window_frame["y"].as_f64().expect("window y");
    let window_width = window_frame["w"].as_f64().expect("window width");
    let scale = state.structured()["screenshot_width"]
        .as_f64()
        .expect("screenshot width")
        / window_width;
    let x = (editor_frame["x"].as_f64().expect("editor x")
        + editor_frame["w"].as_f64().expect("editor width") / 2.0
        - window_x)
        * scale;
    let y = (editor_frame["y"].as_f64().expect("editor y")
        + editor_frame["h"].as_f64().expect("editor height") / 2.0
        - window_y)
        * scale;
    (x, y)
}

// 【補足】macOS 限定。汎用の type_text で長い文字列（BEGIN-...-END、800 文字超）を背面のまま入力し、
// ツールが戻った時点で全文字が DOM に反映済みであること（入力完了を待ってから戻ること）を確かめる。
#[cfg(target_os = "macos")]
fn run_generic_type_text_completion(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-generic-type-text-completion",
        std::env::consts::OS,
        spec.name
    );
    execute_case(generic_type_text_case(&spec.name), |evidence| {
        let mut fixture =
            launch_browser_with_html(spec, &scenario, standalone_generic_type_text_html());
        *evidence = recording_evidence(fixture.driver.recording_dir());
        run_with_background_oracles(&mut fixture, |fixture| {
            let (x, y) = generic_editor_coordinates(fixture);

            let payload = format!("BEGIN-{}-END", "0123456789abcdef".repeat(52));
            let requested_chars = payload.chars().count();
            let typed = fixture.driver.call(
                "type_text",
                serde_json::json!({
                    "pid": fixture.pid as i64,
                    "window_id": fixture.window_id,
                    "x": x,
                    "y": y,
                    "text": payload,
                    "delay_ms": 0,
                }),
            );
            assert!(
                !typed.is_error(),
                "generic long type_text failed: {}",
                typed.raw
            );
            assert_eq!(typed.action_effect(), Some("unverifiable"), "{}", typed.raw);
            assert!(
                typed.structured().get("requested_chars").is_none()
                    && typed.structured().get("delivered_chars").is_none(),
                "the narrow action result must not echo request accounting: {}",
                typed.raw
            );

            // Read the DOM synchronously after type_text returns. No fixture
            // polling is allowed here: the tool's completion is the behavior
            // under test, and the distinctive END sentinel proves the queued
            // renderer tail was consumed before it returned.
            // type_text が戻った直後に DOM を同期的に読み取る。ここで検証するのはツールの
            // 完了時点なので、テスト用ページをポーリングしない。固有の終了マーカー END によって、
            // 呼び出しから戻る前にレンダラーの待ち行列の末尾まで処理されたことを確かめる。
            let ws_url = cdp_page_websocket_for_url(fixture.cdp_port, fixture.server.page_url());
            let value = harness_cdp_call_at_url(
                &ws_url,
                "Runtime.evaluate",
                serde_json::json!({
                    "expression": "document.getElementById('generic-long-editor').innerText",
                    "returnByValue": true,
                }),
            )["result"]["value"]
                .as_str()
                .expect("generic long editor DOM value")
                .to_owned();
            assert_eq!(value.chars().count(), requested_chars);
            assert!(value.ends_with("-END"), "missing END sentinel: {value:?}");
            assert_eq!(value, payload);

            Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
        })
    });
}

// 【補足】macOS 限定。前面入力（global_input）で type_text を使ったとき、ドライバーが効果を
// "unverifiable" と正直に報告し、ページへのエスカレーション情報を返すことを確認する。
// 実際に入力されたかは CDP で DOM を直接読んで独立に判定する。
#[cfg(target_os = "macos")]
fn run_web_type_text_verification(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-web-type-text-verification",
        std::env::consts::OS,
        spec.name
    );
    execute_case(web_type_text_verification_case(&spec.name), |evidence| {
        let mut fixture =
            launch_browser_with_html(spec, &scenario, standalone_generic_type_text_html());
        *evidence = recording_evidence(fixture.driver.recording_dir());
        let (x, y) = generic_editor_coordinates(&mut fixture);
        let payload = "cua-web-verification-honesty";
        let typed = fixture.driver.call(
            "type_text",
            serde_json::json!({
                "pid": fixture.pid as i64,
                "window_id": fixture.window_id,
                "x": x,
                "y": y,
                "text": payload,
                "delivery_mode": "foreground",
            }),
        );
        assert!(!typed.is_error(), "web type_text failed: {}", typed.raw);
        assert_eq!(typed.action_route(), Some("global_input"), "{}", typed.raw);
        assert_eq!(
            typed.action_delivery_mode(),
            Some("foreground"),
            "{}",
            typed.raw
        );
        assert_eq!(typed.action_effect(), Some("unverifiable"), "{}", typed.raw);
        assert_eq!(
            typed.structured()["escalation"]["target"],
            "page",
            "{}",
            typed.raw
        );

        let ws_url = cdp_page_websocket_for_url(fixture.cdp_port, fixture.server.page_url());
        let value = harness_cdp_call_at_url(
            &ws_url,
            "Runtime.evaluate",
            serde_json::json!({
                "expression": "document.getElementById('generic-long-editor').innerText",
                "returnByValue": true,
            }),
        )["result"]["value"]
            .as_str()
            .expect("generic long editor DOM value")
            .to_owned();
        assert_eq!(
            value, payload,
            "fixture DOM is the independent delivery oracle"
        );

        Observation::delivered(
            vec![OracleKind::FixtureState, OracleKind::Protocol],
            Evidence::default(),
        )
    });
}

// 【補足】input_route "trusted"（OS レベルの本物のクリックで isTrusted=true にする経路）の検証。
// - Linux / macOS: 背面のまま信頼済みクリックを届ける手段が無いので、browser_input_trust_unavailable で
//   拒否され、カウンターが 0 のままであることが期待結果。
// - Windows: 届けられるので、カウンターが 1 になることが期待結果。
// cfg!(...) は実行時に評価できる真偽値のマクロで、#[cfg] と違いコード自体は全 OS でコンパイルされる。
fn run_trusted_click(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-trusted-click",
        std::env::consts::OS,
        spec.name
    );
    let case = if cfg!(any(target_os = "linux", target_os = "macos")) {
        refusal_case(
            &spec.name,
            "trusted_click",
            RefusalCode::BrowserInputTrustUnavailable,
        )
    } else {
        case(&spec.name, "trusted_click")
    };
    execute_case(case, |evidence| {
        let mut fixture = launch_browser(spec, &scenario);
        *evidence = recording_evidence(fixture.driver.recording_dir());
        run_with_background_oracles(&mut fixture, |fixture| {
            let session = format!("standalone-trusted-click-{}", fixture.pid);
            let (target, tab, snapshot) = bind(fixture, &session);
            let click_ref = ref_by_label(&snapshot, "id=btn-increment");
            let click = fixture.driver.call(
                "browser_click",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": click_ref,
                    "input_route": "trusted",
                    "session": session,
                }),
            );
            if cfg!(any(target_os = "linux", target_os = "macos")) {
                assert_eq!(click.action_effect(), Some("refused"), "{}", click.raw);
                assert!(
                    click.text().contains("browser_input_trust_unavailable"),
                    "refusal diagnostics must retain the precise code: {}",
                    click.raw
                );
                wait_for_text(&fixture.server, "lbl-counter", "counter=0");
                Observation::refused(
                    RefusalCode::BrowserInputTrustUnavailable,
                    vec![OracleKind::FixtureState],
                    click.text(),
                    Evidence::default(),
                )
            } else {
                assert_eq!(click.action_effect(), Some("unverifiable"), "{}", click.raw);
                wait_for_text(&fixture.server, "lbl-counter", "counter=1");
                Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
            }
        })
    });
}

// 【補足】利用者の普段のブラウザー（未準備）を起点に、browser_prepare に allow_launch と
// profile.mode = "isolated_new" を指定して、別の隔離ブラウザーを新規プロファイルで起動させるシナリオ。
// 確認すること:
// 1. 応答が launched_isolated_browser で、ブラウザー起動とプロファイル作成の副作用が報告される
// 2. 応答にドライバー内部のプロファイルパスが漏れていない
// 3. 隔離ブラウザーは元のブラウザーと別 pid で、ナビゲーションとクリックを背面のまま行える
// 4. 元のブラウザーのウィンドウは変更・終了されていない
// 5. end_session で隔離ブラウザーが閉じ、作られたプロファイルも削除される
fn run_prepare_isolated_launch(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-prepare-isolated",
        std::env::consts::OS,
        spec.name
    );
    execute_case(
        case(&spec.name, "browser_prepare_isolated_launch"),
        |evidence| {
            let target_server = BrowserFixtureServer::start(&standalone_fixture_html());
            let source_profile = tempfile::Builder::new()
                .prefix("cua-e2e-user-browser-")
                .tempdir()
                .expect("create ordinary browser profile");
            let driver_profiles = driver_profile_root();
            let profiles_before = profile_entries(&driver_profiles);
            let mut driver = spawn_driver(&scenario);
            *evidence = recording_evidence(driver.recording_dir());

            let before = window_ids(&mut driver);
            let mut source_command = command_for_unprepared_browser(
                spec,
                source_profile.path(),
                "about:blank",
                TEST_BROWSER_INITIAL_POSITION,
            );
            let source_child = spawn_in_job(&mut source_command).expect("launch ordinary browser");
            let launched_pid = source_child.id();
            eprintln!(
                "[standalone-browser] spawned ordinary {} pid={} profile={}",
                spec.name,
                source_child.id(),
                source_profile.path().display()
            );
            driver.reaper().push(source_child);
            let (source_pid, source_window_id) =
                wait_for_new_browser_window(&mut driver, &before, spec, launched_pid)
                    .expect("ordinary browser native window");
            driver.reaper().track_pid(source_pid);

            let session = format!("standalone-prepare-{source_pid}");
            let started = driver.call("start_session", serde_json::json!({ "session": session }));
            assert!(!started.is_error(), "start_session failed: {}", started.raw);
            driver.start_behavior_recording();
            let prepared = driver.call(
                "browser_prepare",
                serde_json::json!({
                    "pid": source_pid as i64,
                    "session": session,
                    "allow_launch": true,
                    "profile": {"mode": "isolated_new"},
                }),
            );
            assert_eq!(prepared.structured()["status"], "ok", "{}", prepared.raw);
            assert_eq!(
                prepared.structured()["action"],
                "launched_isolated_browser",
                "{}",
                prepared.raw
            );
            assert_eq!(
                prepared.structured()["side_effects"]["launched_browser"],
                true
            );
            assert_eq!(
                prepared.structured()["side_effects"]["created_profile"],
                true
            );
            let prepared_json = prepared.raw.to_string();
            assert!(
                !prepared_json.contains(&driver_profiles.display().to_string()),
                "browser_prepare disclosed its private profile path: {}",
                prepared.raw
            );

            let prepared_pid = prepared.structured()["prepared_pid"]
                .as_u64()
                .expect("prepared browser pid") as u32;
            assert_ne!(prepared_pid, source_pid);
            let (prepared_window_id, state) =
                wait_for_exact_browser_binding(&mut driver, prepared_pid, &session)
                    .expect("isolated browser did not expose an exactly bindable window");
            let target = state.structured()["target_id"]
                .as_str()
                .expect("prepared target id")
                .to_owned();
            let tab = state.structured()["tabs"]
                .as_array()
                .and_then(|tabs| tabs.iter().find(|tab| tab["active"] == true))
                .and_then(|tab| tab["tab_id"].as_str())
                .expect("prepared active tab")
                .to_owned();
            let navigated = driver.call(
                "browser_navigate",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "url": target_server.page_url(),
                    "session": session,
                }),
            );
            assert_eq!(navigated.structured()["status"], "ok", "{}", navigated.raw);
            wait_for_observed(&target_server, "WEB_HARNESS_MARKER_v1");

            let target_window = TargetWindow {
                pid: prepared_pid,
                native_id: prepared_window_id,
            };
            let sentinel = ForegroundSentinel::launch(&mut driver);
            sentinel
                .assert_background_posture(target_window)
                .expect("establish isolated browser background posture");
            sentinel
                .prepare_background_observation(&mut driver, target_window)
                .expect("restore isolated browser background posture");
            let (mut observation, passed) = sentinel
                .observe_background(target_window, || {
                    let snapshot = driver.call(
                        "get_browser_state",
                        serde_json::json!({
                            "target_id": target,
                            "tab_id": tab,
                            "session": session,
                        }),
                    );
                    let click_ref = ref_by_label(&snapshot, "id=btn-increment");
                    let clicked = driver.call(
                        "browser_click",
                        serde_json::json!({
                            "target_id": target,
                            "tab_id": tab,
                            "ref": click_ref,
                            "input_route": "dom_event",
                            "session": session,
                        }),
                    );
                    assert_eq!(
                        clicked.action_effect(),
                        Some("unverifiable"),
                        "{}",
                        clicked.raw
                    );
                    wait_for_text(&target_server, "lbl-counter", "counter=1");
                    let source_windows =
                        driver.call("list_windows", serde_json::json!({"pid": source_pid}));
                    assert!(
                        source_windows.structured()["windows"]
                            .as_array()
                            .is_some_and(|windows| windows.iter().any(|window| {
                                window["window_id"].as_u64() == Some(source_window_id)
                            })),
                        "ordinary browser was modified or terminated: {}",
                        source_windows.raw
                    );
                    Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
                })
                .expect("observe isolated browser desktop effects");
            observation.passed_oracles.extend(passed);

            let ended = driver.call("end_session", serde_json::json!({ "session": session }));
            assert!(!ended.is_error(), "end_session failed: {}", ended.raw);
            wait_for_pid_windows_to_close(&mut driver, prepared_pid);
            let profile_deadline = Instant::now() + Duration::from_secs(5);
            loop {
                if profile_entries(&driver_profiles) == profiles_before {
                    break;
                }
                assert!(
                    Instant::now() < profile_deadline,
                    "isolated_new profile remained after end_session"
                );
                thread::sleep(Duration::from_millis(100));
            }
            observation
        },
    );
}

// 【補足】macOS 以外。権限モード standard のドライバーから既存プロファイルへの接続を要求すると、
// 利用者の同意が無いため browser_consent_required で拒否されることを確かめる。
// ブラウザーの起動や監視は unrestricted のドライバーで行い、拒否を判定する相手だけを standard にしている。
#[cfg(not(target_os = "macos"))]
fn run_existing_profile_standard_refusal(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-existing-profile-standard-refusal",
        std::env::consts::OS,
        spec.name
    );
    execute_case(
        refusal_case(
            &spec.name,
            "browser_prepare_existing_profile_standard_refusal",
            RefusalCode::BrowserConsentRequired,
        ),
        |evidence| {
            // Fixture discovery, posture, and evidence capture are protected
            // desktop operations in their own right. Keep those on the
            // explicitly unrestricted disposable-test driver, then use a
            // separate standard daemon solely as the authorization subject.
            // テスト用ブラウザーの検出、ウィンドウの前面・背面状態の調整、証跡の取得は、
            // それ自体が保護されたデスクトップ操作である。そのため、これらは明示的に制限を外した使い捨ての
            // テスト用ドライバーで行い、別に起動した standard モードのデーモンは、権限判定の対象としてだけ使う。
            let mut fixture = launch_browser(spec, &scenario);
            let mut standard_driver =
                spawn_standard_driver(&format!("{scenario}-authorization-subject"));
            fixture.driver.start_behavior_recording();
            *evidence = recording_evidence(fixture.driver.recording_dir());
            run_with_background_oracles(&mut fixture, |fixture| {
                let session = format!("standalone-standard-refusal-{}", fixture.pid);
                let started = standard_driver
                    .call("start_session", serde_json::json!({ "session": session }));
                assert!(!started.is_error(), "start_session failed: {}", started.raw);

                let refused = standard_driver.call(
                    "browser_prepare",
                    serde_json::json!({
                        "pid": fixture.pid as i64,
                        "window_id": fixture.window_id,
                        "session": session,
                        "strategy": {"kind": "existing_profile"},
                    }),
                );
                assert_eq!(
                    refused.structured()["refusal"]["code"],
                    "browser_consent_required",
                    "{}",
                    refused.raw
                );
                assert_eq!(
                    refused.structured()["refusal"]["detail"]["permission_mode"],
                    "standard",
                    "{}",
                    refused.raw
                );
                wait_for_text(&fixture.server, "lbl-counter", "counter=0");
                let observation = Observation::refused(
                    RefusalCode::BrowserConsentRequired,
                    vec![OracleKind::FixtureState],
                    refused.text(),
                    Evidence::default(),
                );
                let ended =
                    standard_driver.call("end_session", serde_json::json!({ "session": session }));
                assert!(!ended.is_error(), "end_session failed: {}", ended.raw);
                observation
            })
        },
    );
}

// 【補足】すでに CDP を公開しているブラウザー（＝利用者の既存プロファイル相当）に、
// browser_prepare の strategy existing_profile で接続するシナリオ。
// 接続結果（attached_existing_profile）、新規起動やプロファイル複製をしていないこと、
// CDP の接続先 URL やプロファイルパスが応答に漏れないこと、クリックが届くこと、
// end_session で利用者のブラウザーが閉じられないことを確認する。
fn run_existing_profile_attach(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-existing-profile",
        std::env::consts::OS,
        spec.name
    );
    execute_case(
        case(&spec.name, "browser_prepare_existing_profile"),
        |evidence| {
            let mut fixture = launch_browser(spec, &scenario);
            *evidence = recording_evidence(fixture.driver.recording_dir());
            run_with_background_oracles(&mut fixture, |fixture| {
                let session = format!("standalone-existing-profile-{}", fixture.pid);
                let started = fixture
                    .driver
                    .call("start_session", serde_json::json!({ "session": session }));
                assert!(!started.is_error(), "start_session failed: {}", started.raw);

                fixture.driver.start_behavior_recording();
                let prepared = fixture.driver.call(
                    "browser_prepare",
                    serde_json::json!({
                        "pid": fixture.pid as i64,
                        "window_id": fixture.window_id,
                        "session": session,
                        "strategy": {"kind": "existing_profile"},
                    }),
                );
                assert_eq!(prepared.structured()["status"], "ok", "{}", prepared.raw);
                assert_eq!(
                    prepared.structured()["action"],
                    "attached_existing_profile",
                    "{}",
                    prepared.raw
                );
                assert_eq!(
                    prepared.structured()["attachment"]["kind"],
                    "existing_profile"
                );
                assert_eq!(
                    prepared.structured()["attachment"]["capabilities_invalidated"],
                    true
                );
                assert_eq!(
                    prepared.structured()["attachment"]["next_action"],
                    "get_browser_state"
                );
                assert_eq!(
                    prepared.structured()["side_effects"]["launched_browser"],
                    false
                );
                assert_eq!(
                    prepared.structured()["side_effects"]["created_profile"],
                    false
                );
                assert_eq!(
                    prepared.structured()["side_effects"]["copied_profile_data"],
                    false
                );

                let public_result = prepared.raw.to_string();
                // 【補足】応答（利用者やモデルに見える公開結果）に、CDP の WebSocket URL やプロファイルのパスといった
                // 内部情報が含まれていないことを確認する。これらが漏れると、ドライバーを経由せずに
                // ブラウザーを直接操作される恐れがあるため。
                assert!(!public_result.contains("ws://"), "{}", prepared.raw);
                assert!(
                    !public_result.contains("webSocketDebuggerUrl"),
                    "{}",
                    prepared.raw
                );
                assert!(
                    !public_result.contains(&fixture._profile.path().display().to_string()),
                    "{}",
                    prepared.raw
                );

                let state = fixture.driver.call(
                    "get_browser_state",
                    serde_json::json!({
                        "pid": fixture.pid as i64,
                        "window_id": fixture.window_id,
                        "session": session,
                    }),
                );
                assert_eq!(
                    state.structured()["binding_quality"],
                    "exact",
                    "{}",
                    state.raw
                );
                let target = state.structured()["target_id"]
                    .as_str()
                    .expect("existing-profile target")
                    .to_owned();
                let tab = state.structured()["tabs"]
                    .as_array()
                    .and_then(|tabs| tabs.iter().find(|tab| tab["active"] == true))
                    .and_then(|tab| tab["tab_id"].as_str())
                    .expect("existing-profile active tab")
                    .to_owned();
                let snapshot = fixture.driver.call(
                    "get_browser_state",
                    serde_json::json!({
                        "target_id": target,
                        "tab_id": tab,
                        "session": session,
                    }),
                );
                let click_ref = ref_by_label(&snapshot, "id=btn-increment");
                let clicked = fixture.driver.call(
                    "browser_click",
                    serde_json::json!({
                        "target_id": target,
                        "tab_id": tab,
                        "ref": click_ref,
                        "input_route": "dom_event",
                        "session": session,
                    }),
                );
                assert_eq!(
                    clicked.action_effect(),
                    Some("unverifiable"),
                    "{}",
                    clicked.raw
                );
                wait_for_text(&fixture.server, "lbl-counter", "counter=1");

                let ended = fixture
                    .driver
                    .call("end_session", serde_json::json!({ "session": session }));
                assert!(!ended.is_error(), "end_session failed: {}", ended.raw);
                let windows = fixture
                    .driver
                    .call("list_windows", serde_json::json!({"pid": fixture.pid}));
                assert!(
                    windows.structured()["windows"]
                        .as_array()
                        .is_some_and(|windows| windows.iter().any(|window| {
                            window["window_id"].as_u64() == Some(fixture.window_id)
                        })),
                    "ending an attachment grant must not close the user-owned browser: {}",
                    windows.raw
                );

                Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
            })
        },
    );
}

// 【補足】CDP を公開していない未準備ブラウザーに対し、existing_profile で接続するシナリオ。
// ドライバーがリモートデバッグ設定画面を開き、有効化して、設定画面を閉じる、という
// 副作用（opened_setup_page / enabled_remote_debugging / closed_setup_page）を報告することを確かめ、
// その後のナビゲーションとクリック、end_session 後もブラウザーが残ることを確認する。
fn run_existing_profile_setup(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-existing-profile-setup",
        std::env::consts::OS,
        spec.name
    );
    execute_case(
        case(&spec.name, "browser_prepare_existing_profile_setup"),
        |evidence| {
            let mut fixture = launch_unprepared_browser(spec, &scenario);
            *evidence = recording_evidence(fixture.driver.recording_dir());
            let session = format!("standalone-existing-profile-setup-{}", fixture.pid);
            let started = fixture
                .driver
                .call("start_session", serde_json::json!({ "session": session }));
            assert!(!started.is_error(), "start_session failed: {}", started.raw);

            fixture.driver.start_behavior_recording();
            let prepared = fixture.driver.call(
                "browser_prepare",
                serde_json::json!({
                    "pid": fixture.pid as i64,
                    "window_id": fixture.window_id,
                    "session": session,
                    "strategy": {"kind": "existing_profile"},
                }),
            );
            assert_eq!(prepared.structured()["status"], "ok", "{}", prepared.raw);
            assert_eq!(
                prepared.structured()["action"],
                "attached_existing_profile",
                "{}",
                prepared.raw
            );
            assert_eq!(
                prepared.structured()["side_effects"]["opened_setup_page"],
                true,
                "{}",
                prepared.raw
            );
            assert_eq!(
                prepared.structured()["side_effects"]["closed_setup_page"],
                true,
                "{}",
                prepared.raw
            );
            assert_eq!(
                prepared.structured()["side_effects"]["enabled_remote_debugging"],
                true,
                "{}",
                prepared.raw
            );
            assert!(
                prepared.structured()["side_effects"]["used_bounded_pixel_fallback"].is_boolean(),
                "{}",
                prepared.raw
            );
            assert_eq!(
                prepared.structured()["side_effects"]["launched_browser"],
                false
            );
            assert_eq!(
                prepared.structured()["side_effects"]["created_profile"],
                false
            );

            let public_result = prepared.raw.to_string();
            // 【補足】ここでも応答に CDP の接続先やプロファイルパスが漏れていないことを確認する。
            assert!(!public_result.contains("ws://"), "{}", prepared.raw);
            assert!(
                !public_result.contains(&fixture._profile.path().display().to_string()),
                "{}",
                prepared.raw
            );

            run_with_background_oracles(&mut fixture, |fixture| {
                let state = fixture.driver.call(
                    "get_browser_state",
                    serde_json::json!({
                        "pid": fixture.pid as i64,
                        "window_id": fixture.window_id,
                        "session": session,
                    }),
                );
                assert_eq!(
                    state.structured()["binding_quality"],
                    "exact",
                    "{}",
                    state.raw
                );
                let target = state.structured()["target_id"]
                    .as_str()
                    .expect("existing-profile setup target")
                    .to_owned();
                let tab = state.structured()["tabs"]
                    .as_array()
                    .and_then(|tabs| tabs.iter().find(|tab| tab["active"] == true))
                    .and_then(|tab| tab["tab_id"].as_str())
                    .expect("existing-profile setup active tab")
                    .to_owned();
                let navigated = fixture.driver.call(
                    "browser_navigate",
                    serde_json::json!({
                        "target_id": target,
                        "tab_id": tab,
                        "url": fixture.server.page_url(),
                        "session": session,
                    }),
                );
                assert_eq!(navigated.structured()["status"], "ok", "{}", navigated.raw);
                wait_for_observed(&fixture.server, "WEB_HARNESS_MARKER_v1");
                let snapshot = fixture.driver.call(
                    "get_browser_state",
                    serde_json::json!({
                        "target_id": target,
                        "tab_id": tab,
                        "session": session,
                    }),
                );
                let click_ref = ref_by_label(&snapshot, "id=btn-increment");
                let clicked = fixture.driver.call(
                    "browser_click",
                    serde_json::json!({
                        "target_id": target,
                        "tab_id": tab,
                        "ref": click_ref,
                        "input_route": "dom_event",
                        "session": session,
                    }),
                );
                assert_eq!(
                    clicked.action_effect(),
                    Some("unverifiable"),
                    "{}",
                    clicked.raw
                );
                wait_for_text(&fixture.server, "lbl-counter", "counter=1");

                let ended = fixture
                    .driver
                    .call("end_session", serde_json::json!({ "session": session }));
                assert!(!ended.is_error(), "end_session failed: {}", ended.raw);
                let windows = fixture
                    .driver
                    .call("list_windows", serde_json::json!({"pid": fixture.pid}));
                assert!(
                    windows.structured()["windows"]
                        .as_array()
                        .is_some_and(|windows| windows.iter().any(|window| {
                            window["window_id"].as_u64() == Some(fixture.window_id)
                        })),
                    "ending the setup grant must not close the user-owned browser: {}",
                    windows.raw
                );
                Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
            })
        },
    );
}

// 【補足】古いスナップショットの ref を使った操作が拒否されることの検証。
// 1 回目のスナップショットで ref を取り、2 回目を取得して ref を失効させてからクリックする。
// browser_ref_stale で拒否され、ページは変化しない（カウンター 0）ことを確認する。
// 古い ref で別の要素を誤操作する事故を防ぐための仕様。
fn run_stale_ref(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-stale-ref",
        std::env::consts::OS,
        spec.name
    );
    execute_case(case(&spec.name, "browser_ref_stale"), |evidence| {
        let mut fixture = launch_browser(spec, &scenario);
        *evidence = recording_evidence(fixture.driver.recording_dir());
        run_with_background_oracles(&mut fixture, |fixture| {
            let session = format!("standalone-stale-ref-{}", fixture.pid);
            let (target, tab, first) = bind(fixture, &session);
            let stale_ref = ref_by_label(&first, "id=btn-increment");
            let newer = fixture.driver.call(
                "get_browser_state",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "session": session,
                }),
            );
            assert_eq!(newer.structured()["status"], "ok", "{}", newer.raw);
            let refused = fixture.driver.call(
                "browser_click",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": stale_ref,
                    "input_route": "dom_event",
                    "session": session,
                }),
            );
            assert_eq!(refused.action_effect(), Some("refused"), "{}", refused.raw);
            assert!(
                refused.text().contains("browser_ref_stale"),
                "stale-ref refusal diagnostics must retain the precise code: {}",
                refused.raw
            );
            wait_for_text(&fixture.server, "lbl-counter", "counter=0");
            Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
        })
    });
}

// 【補足】Shadow DOM・同一プロセス iframe・OOPIF（別プロセス iframe）の各要素に対して、
// クリックと入力が正しく届くことを確かめる。OOPIF 側のページは別のサーバー（child_server）が配信し、
// host を localhost にして別オリジン扱いにすることで、必ず別プロセスになるようにしている。
fn run_frame_roundtrip(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-frame-roundtrip",
        std::env::consts::OS,
        spec.name
    );
    let child_server = BrowserFixtureServer::start(FIXTURE_HTML);
    let child_url = child_server.page_url_on_host("localhost");
    execute_case(case(&spec.name, "browser_frame_roundtrip"), |evidence| {
        let html = standalone_frame_fixture_html(&child_url);
        let mut fixture = launch_browser_with_html(spec, &scenario, html);
        *evidence = recording_evidence(fixture.driver.recording_dir());
        wait_for_text(&fixture.server, "standalone-shadow-state", "shadow=ready");
        wait_for_text(&fixture.server, "standalone-frame-state", "iframe=ready");
        wait_for_observed(&child_server, "WEB_HARNESS_MARKER_v1");

        run_with_background_oracles(&mut fixture, |fixture| {
            let session = format!("standalone-frame-roundtrip-{}", fixture.pid);
            let (target, tab, snapshot) = bind(fixture, &session);
            assert_eq!(
                snapshot.structured()["oopif"]["status"],
                "attached",
                "real Chromium did not expose a capability-tested OOPIF: {}",
                snapshot.raw
            );

            let shadow_button = ref_by_frame_label(&snapshot, "main", "standalone-shadow-button");
            let shadow_input = ref_by_frame_label(&snapshot, "main", "standalone-shadow-input");
            let frame_button = ref_by_frame_label(&snapshot, "iframe", "standalone-frame-button");
            let frame_input = ref_by_frame_label(&snapshot, "iframe", "standalone-frame-input");
            let oopif_button = ref_by_frame_label(&snapshot, "oopif", "id=btn-increment");
            let oopif_input = ref_by_frame_label(&snapshot, "oopif", "id=txt-input");

            for reference in [&shadow_button, &frame_button, &oopif_button] {
                let clicked = fixture.driver.call(
                    "browser_click",
                    serde_json::json!({
                        "target_id": target,
                        "tab_id": tab,
                        "ref": reference,
                        "input_route": "dom_event",
                        "session": session,
                    }),
                );
                assert_eq!(
                    clicked.action_effect(),
                    Some("unverifiable"),
                    "{}",
                    clicked.raw
                );
            }
            wait_for_text(&fixture.server, "standalone-shadow-state", "shadow=clicked");
            wait_for_text(&fixture.server, "standalone-frame-state", "iframe=clicked");
            wait_for_text(&child_server, "lbl-counter", "counter=1");

            for (reference, text) in [
                (&shadow_input, "shadow-route"),
                (&frame_input, "iframe-route"),
                (&oopif_input, "oopif-route"),
            ] {
                let typed = fixture.driver.call(
                    "browser_type",
                    serde_json::json!({
                        "target_id": target,
                        "tab_id": tab,
                        "ref": reference,
                        "text": text,
                        "session": session,
                    }),
                );
                assert_eq!(typed.action_effect(), Some("unverifiable"), "{}", typed.raw);
            }
            wait_for_text(
                &fixture.server,
                "standalone-shadow-state",
                "shadow=typed:shadow-route",
            );
            wait_for_text(
                &fixture.server,
                "standalone-frame-state",
                "iframe=typed:iframe-route",
            );
            wait_for_value(&child_server, "txt-input", "oopif-route");

            Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
        })
    });
}

// 【補足】複数タブの検証。2 つ目のタブを背面（非アクティブ）で開き、
// アクティブなタブを切り替えずに、非アクティブタブへのナビゲーション・スクリーンショット（CDP でタブ単位に取得）・
// クリック・入力ができることを確かめる。最初のタブの状態が変わらないことも確認する。
fn run_multi_tab(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-multi-tab",
        std::env::consts::OS,
        spec.name
    );
    execute_case(case(&spec.name, "multi_tab_exact_binding"), |evidence| {
        let mut fixture = launch_browser(spec, &scenario);
        *evidence = recording_evidence(fixture.driver.recording_dir());
        let session = format!("standalone-multi-tab-{}", fixture.pid);
        let _ = bind(&mut fixture, &session);
        let second_html = standalone_fixture_html()
            .replace(
                "<title>cua-driver Web Harness</title>",
                "<title>cua-driver Background Harness</title>",
            )
            .replace(
                "</style>",
                "body { background: rgb(18, 171, 52) !important; }</style>",
            );
        let second_server = BrowserFixtureServer::start(&second_html);
        let created = harness_cdp_call(
            fixture.cdp_port,
            "Target.createTarget",
            serde_json::json!({
                "url": second_server.page_url(),
                "newWindow": false,
                "background": true,
            }),
        );
        assert!(created["targetId"].is_string(), "{created}");
        wait_for_observed(&second_server, "WEB_HARNESS_MARKER_v1");

        // The multi-tab fixture launches Chromium with a non-1 device scale so
        // screenshot/coordinate parity is exercised consistently in headful
        // Chrome and Edge. Verify the launch flag reached this exact tab before
        // starting the background sentinel.
        // 複数タブのテストでは Chromium を 1 倍以外のデバイス倍率で起動し、
        // 画面を表示する Chrome と Edge でスクリーンショットと操作座標の対応を
        // 一貫して検証する。バックグラウンド動作を確認するための監視用ウィンドウを
        // 起動する前に、このタブにも起動時の指定が反映されたことを確認する。
        let background_ws = cdp_page_websocket_for_url(fixture.cdp_port, second_server.page_url());
        let device_scale = harness_cdp_call_at_url(
            &background_ws,
            "Runtime.evaluate",
            serde_json::json!({
                "expression": "window.devicePixelRatio",
                "returnByValue": true,
            }),
        )["result"]["value"]
            .as_f64()
            .expect("background tab device scale factor");
        assert!((device_scale - 2.0).abs() < f64::EPSILON, "{device_scale}");

        // Establish a deterministic selected-tab baseline before the
        // foreground sentinel starts. Chromium does not consistently honor
        // createTarget(background=true) on every host, but Page.bringToFront
        // reliably selects the fixture tab. No browser action below this
        // setup point may activate a target.
        // 前面の監視用ウィンドウを起動する前に、どのタブが選択されているかを確定させる。
        // Chromium はすべての環境で createTarget(background=true) を確実に守るわけではないが、
        // Page.bringToFront ならテスト用タブを確実に選択できる。この準備以降のブラウザー操作では、
        // どのタブもアクティブにしてはならない。
        bring_harness_page_to_front(fixture.cdp_port, fixture.server.page_url());

        // Begin the background proof only after Chromium has honored the
        // explicit selected-tab setup and the first fixture is observably
        // active.
        // Chromium が明示したタブの選択を反映し、最初のテスト用ページがアクティブに
        // なったことを観測してから、バックグラウンド動作の検証を始める。
        let setup_deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let foreground_visibility =
                harness_page_visibility(fixture.cdp_port, fixture.server.page_url());
            let background_visibility =
                harness_page_visibility(fixture.cdp_port, second_server.page_url());
            if foreground_visibility == "visible" && background_visibility == "hidden" {
                break;
            }
            assert!(
                Instant::now() < setup_deadline,
                "fixture setup did not select the first tab: foreground={foreground_visibility}, background={background_visibility}"
            );
            thread::sleep(Duration::from_millis(100));
        }

        run_with_background_oracles(&mut fixture, |fixture| {
            let deadline = Instant::now() + Duration::from_secs(5);
            let rebound = loop {
                let state = fixture.driver.call(
                    "get_browser_state",
                    serde_json::json!({
                        "pid": fixture.pid as i64,
                        "window_id": fixture.window_id,
                        "session": session,
                    }),
                );
                if state.structured()["status"] == "ok"
                    && state.structured()["tabs"]
                        .as_array()
                        .is_some_and(|tabs| tabs.len() >= 2)
                {
                    break state;
                }
                assert!(
                    Instant::now() < deadline,
                    "multi-tab bind did not enumerate both tabs: {}",
                    state.raw
                );
                thread::sleep(Duration::from_millis(100));
            };
            assert_eq!(rebound.structured()["binding_quality"], "exact");
            let target = rebound.structured()["target_id"]
                .as_str()
                .expect("multi-tab target")
                .to_owned();
            let tabs = rebound.structured()["tabs"]
                .as_array()
                .expect("multi-tab list");
            let background_tab = tabs
                .iter()
                .find(|tab| tab["url"] == second_server.page_url())
                .and_then(|tab| tab["tab_id"].as_str())
                .expect("inactive second tab")
                .to_owned();

            let navigated_url = format!("{}?background=navigated", second_server.page_url());
            let navigated = fixture.driver.call(
                "browser_navigate",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": background_tab,
                    "url": navigated_url,
                    "session": session,
                }),
            );
            assert_eq!(navigated.structured()["status"], "ok", "{}", navigated.raw);
            wait_for_observed(&second_server, "WEB_HARNESS_MARKER_v1");

            let snapshot = fixture.driver.call(
                "get_browser_state",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": background_tab,
                    "session": session,
                    "snapshot_format": "semantic_v2",
                    "query": "Increment txt-input",
                    "include_screenshot": true,
                }),
            );
            assert_eq!(snapshot.structured()["status"], "ok", "{}", snapshot.raw);
            assert_eq!(
                snapshot.structured()["screenshot"]["source"],
                "cdp_tab",
                "{}",
                snapshot.raw
            );
            assert!(
                snapshot.structured()["screenshot"]["width"]
                    .as_u64()
                    .is_some_and(|width| width > 0)
                    && snapshot.structured()["screenshot"]["height"]
                        .as_u64()
                        .is_some_and(|height| height > 0),
                "{}",
                snapshot.raw
            );
            assert_eq!(
                snapshot.structured()["screenshot_width"],
                snapshot.structured()["screenshot"]["width"]
            );
            assert_eq!(
                snapshot.structured()["screenshot_height"],
                snapshot.structured()["screenshot"]["height"]
            );
            assert_eq!(snapshot.structured()["screenshot_mime_type"], "image/png");
            assert_eq!(
                snapshot.structured()["screenshot"]["coordinate_space"],
                "viewport_css_px"
            );
            let png_width = snapshot.structured()["screenshot"]["width"]
                .as_f64()
                .expect("PNG width");
            let png_height = snapshot.structured()["screenshot"]["height"]
                .as_f64()
                .expect("PNG height");
            let viewport_width = snapshot.structured()["screenshot"]["viewport_css_width"]
                .as_f64()
                .expect("CSS viewport width");
            let viewport_height = snapshot.structured()["screenshot"]["viewport_css_height"]
                .as_f64()
                .expect("CSS viewport height");
            let pixel_to_css_x = snapshot.structured()["screenshot"]["pixel_to_css_scale_x"]
                .as_f64()
                .expect("screenshot x scale");
            let pixel_to_css_y = snapshot.structured()["screenshot"]["pixel_to_css_scale_y"]
                .as_f64()
                .expect("screenshot y scale");
            assert!(
                viewport_width > 0.0 && viewport_height > 0.0,
                "{}",
                snapshot.raw
            );
            assert!(
                (pixel_to_css_x - viewport_width / png_width).abs() < 1e-9,
                "{}",
                snapshot.raw
            );
            assert!(
                (pixel_to_css_y - viewport_height / png_height).abs() < 1e-9,
                "{}",
                snapshot.raw
            );
            assert!(
                (pixel_to_css_x - 1.0 / device_scale).abs() < 1e-9
                    && (pixel_to_css_y - 1.0 / device_scale).abs() < 1e-9,
                "{}",
                snapshot.raw
            );
            assert!(
                snapshot.raw["result"]["content"]
                    .as_array()
                    .is_some_and(|content| content.iter().any(|item| {
                        item["type"] == "image"
                            && item["mimeType"] == "image/png"
                            && item["data"]
                                .as_str()
                                .is_some_and(|data| data.starts_with("iVBOR"))
                    })),
                "{}",
                snapshot.raw
            );
            let screenshot_data = snapshot.raw["result"]["content"]
                .as_array()
                .and_then(|content| {
                    content
                        .iter()
                        .find(|item| item["type"] == "image")
                        .and_then(|item| item["data"].as_str())
                })
                .expect("inactive-tab PNG data");
            let screenshot_bytes = base64::engine::general_purpose::STANDARD
                .decode(screenshot_data)
                .expect("decode inactive-tab PNG");
            let screenshot = image::load_from_memory(&screenshot_bytes)
                .expect("decode inactive-tab image")
                .to_rgba8();
            let pixel = screenshot.get_pixel(2, 2).0;
            assert!(
                pixel[0].abs_diff(18) <= 2
                    && pixel[1].abs_diff(171) <= 2
                    && pixel[2].abs_diff(52) <= 2,
                "screenshot did not come from the green inactive tab: rgba={pixel:?}"
            );
            let click_ref = semantic_ref_by_name(&snapshot, "Increment", "click");
            let trusted = fixture.driver.call(
                "browser_click",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": background_tab,
                    "ref": click_ref,
                    "session": session,
                }),
            );
            let trusted_clicks = if cfg!(target_os = "windows") {
                assert_eq!(
                    trusted.action_effect(),
                    Some("unverifiable"),
                    "{}",
                    trusted.raw
                );
                1
            } else {
                assert_eq!(trusted.action_effect(), Some("refused"), "{}", trusted.raw);
                assert!(
                    trusted.text().contains("browser_input_trust_unavailable"),
                    "{}",
                    trusted.raw
                );
                0
            };
            wait_for_text(
                &second_server,
                "lbl-counter",
                &format!("counter={trusted_clicks}"),
            );

            let snapshot = fixture.driver.call(
                "get_browser_state",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": background_tab,
                    "session": session,
                    "snapshot_format": "semantic_v2",
                    "query": "Increment",
                }),
            );
            let click_ref = semantic_ref_by_name(&snapshot, "Increment", "click");
            let clicked = fixture.driver.call(
                "browser_click",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": background_tab,
                    "ref": click_ref,
                    "input_route": "dom_event",
                    "session": session,
                }),
            );
            assert_eq!(
                clicked.action_effect(),
                Some("unverifiable"),
                "{}",
                clicked.raw
            );

            let snapshot = fixture.driver.call(
                "get_browser_state",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": background_tab,
                    "session": session,
                    "snapshot_format": "semantic_v2",
                    "query": "txt-input",
                }),
            );
            let input_ref = semantic_ref_by_name(&snapshot, "txt-input", "type");
            let typed = fixture.driver.call(
                "browser_type",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": background_tab,
                    "ref": input_ref,
                    "text": "inactive-tab",
                    "session": session,
                }),
            );
            assert_eq!(typed.action_effect(), Some("unverifiable"), "{}", typed.raw);

            let snapshot = fixture.driver.call(
                "get_browser_state",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": background_tab,
                    "session": session,
                    "snapshot_format": "semantic_v2",
                    "query": "txt-input",
                }),
            );
            let input_ref = semantic_ref_by_name(&snapshot, "txt-input", "type");
            let keyed = fixture.driver.call(
                "browser_type",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": background_tab,
                    "ref": input_ref,
                    "text": "keys",
                    "mode": "keystrokes",
                    "session": session,
                }),
            );
            assert_eq!(keyed.action_effect(), Some("unverifiable"), "{}", keyed.raw);

            wait_for_text(
                &second_server,
                "lbl-counter",
                &format!("counter={}", trusted_clicks + 1),
            );
            wait_for_value(&second_server, "txt-input", "inactive-tabkeys");
            wait_for_text(&fixture.server, "lbl-counter", "counter=0");
            wait_for_value(&fixture.server, "txt-input", "");

            let verified = fixture.driver.call(
                "get_browser_state",
                serde_json::json!({
                    "pid": fixture.pid as i64,
                    "window_id": fixture.window_id,
                    "session": session,
                }),
            );
            let tabs = verified.structured()["tabs"]
                .as_array()
                .expect("verified multi-tab list");
            assert!(
                tabs.iter().any(|tab| {
                    tab["active"] == true && tab["url"] == fixture.server.page_url()
                }),
                "the first tab must remain selected: {}",
                verified.raw
            );
            assert!(
                tabs.iter()
                    .any(|tab| { tab["active"] == false && tab["url"] == navigated_url }),
                "the mutated second tab must remain unselected: {}",
                verified.raw
            );
            Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
        })
    });
}

// 【補足】タイトルが同じタブが 2 つあるとき、どちらが選択中かを外部から確定できないため、
// ドライバーが推測せず「不明」（すべてのタブの active が null）と報告することを確かめる。
fn run_same_title_tabs(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-same-title-tabs",
        std::env::consts::OS,
        spec.name
    );
    execute_case(
        case(&spec.name, "same_title_tab_selection_unknown"),
        |evidence| {
            let mut fixture = launch_browser(spec, &scenario);
            *evidence = recording_evidence(fixture.driver.recording_dir());
            let session = format!("standalone-same-title-{}", fixture.pid);
            let _ = bind(&mut fixture, &session);
            let second_server = BrowserFixtureServer::start(&standalone_fixture_html());
            let created = harness_cdp_call(
                fixture.cdp_port,
                "Target.createTarget",
                serde_json::json!({
                    "url": second_server.page_url(),
                    "newWindow": false,
                    "background": true,
                }),
            );
            assert!(created["targetId"].is_string(), "{created}");
            wait_for_observed(&second_server, "WEB_HARNESS_MARKER_v1");
            bring_harness_page_to_front(fixture.cdp_port, fixture.server.page_url());

            run_with_background_oracles(&mut fixture, |fixture| {
                let deadline = Instant::now() + Duration::from_secs(5);
                let rebound = loop {
                    let state = fixture.driver.call(
                        "get_browser_state",
                        serde_json::json!({
                            "pid": fixture.pid as i64,
                            "window_id": fixture.window_id,
                            "session": session,
                        }),
                    );
                    if state.structured()["tabs"]
                        .as_array()
                        .is_some_and(|tabs| tabs.len() >= 2)
                    {
                        break state;
                    }
                    assert!(
                        Instant::now() < deadline,
                        "same-title bind failed: {}",
                        state.raw
                    );
                    thread::sleep(Duration::from_millis(100));
                };
                assert_eq!(rebound.structured()["binding_quality"], "exact");
                let tabs = rebound.structured()["tabs"]
                    .as_array()
                    .expect("same-title tab list");
                assert!(tabs
                    .iter()
                    .any(|tab| tab["url"] == fixture.server.page_url()));
                assert!(tabs
                    .iter()
                    .any(|tab| tab["url"] == second_server.page_url()));
                assert!(
                    tabs.iter().all(|tab| tab["active"].is_null()),
                    "same-title selection must be unknown instead of guessed: {}",
                    rebound.raw
                );
                Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
            })
        },
    );
}

// 【補足】以下は run_browser_owned_permission_prompt 用のヘルパー群。
// - browser_owned_permission_evidence_dir: 画像などの証跡を保存するディレクトリ（絶対パス, 成果物内の相対パス）を作る
// - browser_window_bounds: list_windows からウィンドウの位置とサイズを取る
// - load_capture: PNG を RGBA 画像として読み込む
// - desktop_window_crop: デスクトップ全体の画像からウィンドウ部分を切り出し、比較用に同じサイズへ縮小・拡大する
// - changed_pixel_count: 2 枚の画像で、RGB のいずれかが 32 以上変化した画素数を数える
// - browser_chrome_changed_pixel_center: ウィンドウ上部（ブラウザー UI 部分）で変化した画素の重心を返す
fn browser_owned_permission_evidence_dir(spec: &BrowserSpec) -> (PathBuf, PathBuf) {
    let relative = PathBuf::from("capture-evidence").join(format!(
        "{}-{}-browser-owned-permission",
        std::env::consts::OS,
        spec.name
    ));
    let root = std::env::var_os("CUA_E2E_ARTIFACT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("cua-driver-browser-evidence"));
    let absolute = root.join(&relative);
    std::fs::create_dir_all(&absolute).expect("create browser-owned permission evidence directory");
    (absolute, relative)
}

fn browser_window_bounds(driver: &mut McpDriver, pid: u32, window_id: u64) -> (f64, f64, f64, f64) {
    let windows = driver.call("list_windows", serde_json::json!({"pid": pid as i64}));
    let bounds = windows.structured()["windows"]
        .as_array()
        .and_then(|windows| {
            windows
                .iter()
                .find(|window| window["window_id"].as_u64() == Some(window_id))
        })
        .map(|window| &window["bounds"])
        .unwrap_or_else(|| {
            panic!(
                "browser window {window_id} missing while collecting capture evidence: {}",
                windows.raw
            )
        });
    let value = |name: &str| {
        bounds[name]
            .as_f64()
            .unwrap_or_else(|| panic!("browser window bound {name:?} missing: {}", windows.raw))
    };
    (value("x"), value("y"), value("width"), value("height"))
}

fn load_capture(path: &Path) -> image::RgbaImage {
    image::open(path)
        .unwrap_or_else(|error| panic!("decode capture {}: {error}", path.display()))
        .to_rgba8()
}

fn desktop_window_crop(
    desktop_path: &Path,
    desktop: &ToolResponse,
    bounds: (f64, f64, f64, f64),
    output_size: (u32, u32),
) -> image::RgbaImage {
    let image = load_capture(desktop_path);
    let screen_width = desktop.structured()["screen_width"]
        .as_f64()
        .expect("desktop screen width");
    let screen_height = desktop.structured()["screen_height"]
        .as_f64()
        .expect("desktop screen height");
    let scale_x = f64::from(image.width()) / screen_width;
    let scale_y = f64::from(image.height()) / screen_height;
    let (x, y, width, height) = bounds;
    let left = (x * scale_x).round().max(0.0) as u32;
    let top = (y * scale_y).round().max(0.0) as u32;
    let width = (width * scale_x)
        .round()
        .max(1.0)
        .min(f64::from(image.width().saturating_sub(left))) as u32;
    let height = (height * scale_y)
        .round()
        .max(1.0)
        .min(f64::from(image.height().saturating_sub(top))) as u32;
    assert!(
        width > 0 && height > 0,
        "browser window bounds {bounds:?} are outside desktop capture {}x{}",
        image.width(),
        image.height()
    );
    let crop = image::imageops::crop_imm(&image, left, top, width, height).to_image();
    image::imageops::resize(
        &crop,
        output_size.0,
        output_size.1,
        image::imageops::FilterType::Triangle,
    )
}

fn changed_pixel_count(before: &image::RgbaImage, after: &image::RgbaImage) -> u64 {
    assert_eq!(before.dimensions(), after.dimensions());
    before
        .pixels()
        .zip(after.pixels())
        .filter(|(before, after)| {
            before
                .0
                .iter()
                .zip(after.0.iter())
                .take(3)
                .any(|(before, after)| before.abs_diff(*after) >= 32)
        })
        .count() as u64
}

fn browser_chrome_changed_pixel_center(
    before: &image::RgbaImage,
    after: &image::RgbaImage,
    desktop: &ToolResponse,
    bounds: (f64, f64, f64, f64),
) -> Option<(f64, f64)> {
    assert_eq!(before.dimensions(), after.dimensions());
    let screen_width = desktop.structured()["screen_width"].as_f64()?;
    let screen_height = desktop.structured()["screen_height"].as_f64()?;
    let scale_x = f64::from(before.width()) / screen_width;
    let scale_y = f64::from(before.height()) / screen_height;
    let left = (bounds.0 * scale_x).round().max(0.0) as u32;
    let top = (bounds.1 * scale_y).round().max(0.0) as u32;
    let right = ((bounds.0 + bounds.2) * scale_x)
        .round()
        .min(f64::from(before.width())) as u32;
    // Browser permission indicators live in the top chrome. Limiting the
    // search excludes any unrelated page repaint below the toolbar.
    // ブラウザーの権限インジケーターは上部のブラウザー UI にある。探索範囲を
    // そこに絞り、ツールバーの下で起きた無関係なページの再描画を除外する。
    let bottom = ((bounds.1 + bounds.3.min(120.0)) * scale_y)
        .round()
        .min(f64::from(before.height())) as u32;
    let mut changed = 0_u64;
    let mut x_sum = 0_u64;
    let mut y_sum = 0_u64;
    for y in top..bottom {
        for x in left..right {
            let before = before.get_pixel(x, y);
            let after = after.get_pixel(x, y);
            if before
                .0
                .iter()
                .zip(after.0.iter())
                .take(3)
                .any(|(before, after)| before.abs_diff(*after) >= 32)
            {
                changed += 1;
                x_sum += u64::from(x);
                y_sum += u64::from(y);
            }
        }
    }
    (changed > 0).then(|| {
        (
            (x_sum as f64 / changed as f64) / scale_x,
            (y_sum as f64 / changed as f64) / scale_y,
        )
    })
}

// 【補足】ブラウザー自身が描画する通知許可の確認画面（ページの外側）が、
// ウィンドウ単位のスクリーンショットに写るかどうかを OS ごとに検証し、ドライバーの申告と一致するかを確かめる。
// 手順:
// 1. 確認画面を出す前に、ウィンドウとデスクトップのスクリーンショットを撮る。
//    get_window_state の capture_coverage.browser_chrome が OS ごとの期待値
//    （Linux: 申告なし、macOS: 不完全な可能性あり、Windows: ウィンドウ単位では観測不可）であることを確認する。
// 2. ページのボタンをクリックし、Notification.requestPermission で確認画面を出す。
// 3. もう一度ウィンドウとデスクトップを撮り、変化した画素数を比較する。
// 4. Windows では「デスクトップの方が明らかに多く変化している」＝デスクトップ撮影への切り替えが妥当であることを確認する。
// 比較結果は capture-metrics.json として証跡に保存する。
fn run_browser_owned_permission_prompt(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-browser-owned-permission",
        std::env::consts::OS,
        spec.name
    );
    let mut spec_case = case(&spec.name, "browser_owned_permission");
    spec_case.oracles = vec![OracleKind::FixtureState, OracleKind::Pixels];
    execute_case(spec_case, |evidence| {
        let mut fixture =
            launch_browser_with_html(spec, &scenario, standalone_browser_permission_prompt_html());
        *evidence = recording_evidence(fixture.driver.recording_dir());
        let (evidence_dir, relative_evidence_dir) = browser_owned_permission_evidence_dir(spec);
        let window_before_path = evidence_dir.join("window-before.png");
        let desktop_before_path = evidence_dir.join("desktop-before.png");
        let window_after_path = evidence_dir.join("window-after.png");
        let desktop_after_path = evidence_dir.join("desktop-after.png");
        let desktop_crop_before_path = evidence_dir.join("desktop-window-crop-before.png");
        let desktop_crop_after_path = evidence_dir.join("desktop-window-crop-after.png");
        let metrics_path = evidence_dir.join("capture-metrics.json");
        let window_session = format!("standalone-browser-permission-window-{}", fixture.pid);
        let after_window_session =
            format!("standalone-browser-permission-window-after-{}", fixture.pid);
        let browser_session = format!("standalone-browser-permission-page-{}", fixture.pid);
        let bounds = browser_window_bounds(&mut fixture.driver, fixture.pid, fixture.window_id);
        let before = fixture.driver.call(
            "get_window_state",
            serde_json::json!({
                "pid": fixture.pid as i64,
                "window_id": fixture.window_id,
                "session": window_session,
                "screenshot_out_file": window_before_path,
            }),
        );
        if cfg!(target_os = "linux") {
            assert!(
                before.structured()["capture_coverage"]["browser_chrome"].is_null(),
                "Linux window capture already includes the browser-owned prompt surface: {}",
                before.raw
            );
        } else if cfg!(target_os = "macos") {
            assert_eq!(
                before.structured()["capture_coverage"]["browser_chrome"]["status"],
                "may_be_incomplete_in_window_scope",
                "{}",
                before.raw
            );
        } else {
            assert_eq!(
                before.structured()["capture_coverage"]["browser_chrome"]["status"],
                "not_observable_in_window_scope",
                "{}",
                before.raw
            );
        }
        if !cfg!(target_os = "linux") {
            assert_eq!(
                before.structured()["capture_coverage"]["recovery"]["when"],
                "verified_window_action_ineffective",
                "{}",
                before.raw
            );
            assert_eq!(
                before.structured()["capture_coverage"]["recovery"]["act_target"],
                serde_json::json!({
                    "kind": "desktop",
                    "display_id": "primary",
                }),
                "{}",
                before.raw
            );
            assert!(
                before.structured()["capture_coverage"]["recovery"]
                    .get("escalate")
                    .is_none(),
                "{}",
                before.raw
            );
        }
        let desktop_before = fixture.driver.call(
            "get_desktop_state",
            serde_json::json!({
                "session": window_session,
                "screenshot_out_file": desktop_before_path,
            }),
        );
        assert!(
            !desktop_before.is_error(),
            "desktop baseline capture failed: {}",
            desktop_before.raw
        );
        let (target_id, tab_id, snapshot) = bind(&mut fixture, &browser_session);
        fixture.driver.start_behavior_recording();
        // Windows can prove and deliver a native trusted pointer route for
        // both Chrome and Edge. Edge rejects a synthetic DOM click before it
        // opens browser chrome. Linux/macOS currently expose only dom_event
        // through browser_click; Linux Chrome accepts it for this API.
        // Windows では Chrome と Edge の両方で、OS レベルの信頼済みポインター操作を確認して届けられる。
        // Edge は、合成された DOM クリックではブラウザー UI（権限確認画面）を開かない。
        // Linux と macOS の browser_click は現在 dom_event しか提供しておらず、Linux の Chrome は
        // この API（通知許可の要求）では dom_event を受け付ける。
        let input_route = if cfg!(target_os = "windows") {
            "trusted"
        } else {
            "dom_event"
        };
        let clicked = fixture.driver.call(
            "browser_click",
            serde_json::json!({
                "target_id": target_id,
                "tab_id": tab_id,
                "ref": ref_by_label(&snapshot, "id=standalone-browser-permission"),
                "input_route": input_route,
                "session": browser_session,
            }),
        );
        assert!(
            !clicked.is_error(),
            "permission trigger failed: {}",
            clicked.raw
        );
        wait_for_text(
            &fixture.server,
            "standalone-browser-permission-state",
            "permission=requested",
        );
        thread::sleep(Duration::from_millis(250));

        let window = fixture.driver.call(
            "get_window_state",
            serde_json::json!({
                "pid": fixture.pid as i64,
                "window_id": fixture.window_id,
                "session": after_window_session,
                "screenshot_out_file": window_after_path,
            }),
        );
        if cfg!(target_os = "linux") {
            assert!(
                window.structured()["capture_coverage"]["browser_chrome"].is_null(),
                "Linux window capture already includes the browser-owned prompt surface: {}",
                window.raw
            );
        } else if cfg!(target_os = "macos") {
            assert_eq!(
                window.structured()["capture_coverage"]["browser_chrome"]["status"],
                "may_be_incomplete_in_window_scope",
                "{}",
                window.raw
            );
        } else {
            assert_eq!(
                window.structured()["capture_coverage"]["browser_chrome"]["status"],
                "not_observable_in_window_scope",
                "{}",
                window.raw
            );
        }
        assert!(
            !window
                .raw
                .to_string()
                .contains("Notification.requestPermission"),
            "window contract leaked fixture prompt internals: {}",
            window.raw
        );
        let mut desktop = fixture.driver.call(
            "get_desktop_state",
            serde_json::json!({
                "session": window_session,
                "screenshot_out_file": desktop_after_path,
            }),
        );
        assert!(
            !desktop.is_error(),
            "desktop fallback failed: {}",
            desktop.raw
        );

        let window_before = load_capture(&window_before_path);
        let mut window_after = load_capture(&window_after_path);
        assert_eq!(
            window_before.dimensions(),
            window_after.dimensions(),
            "browser window changed size while permission prompt was open"
        );
        let output_size = window_before.dimensions();
        let desktop_crop_before =
            desktop_window_crop(&desktop_before_path, &desktop_before, bounds, output_size);
        let mut desktop_crop_after =
            desktop_window_crop(&desktop_after_path, &desktop, bounds, output_size);
        let compared_pixels = u64::from(output_size.0) * u64::from(output_size.1);
        let minimum_prompt_pixels = (compared_pixels / 1_000).max(1_000);
        let initial_desktop_changed_pixels =
            changed_pixel_count(&desktop_crop_before, &desktop_crop_after);
        let mut quiet_prompt_expanded = false;
        let mut quiet_prompt_indicator = None;

        // Edge can collapse the notification request to a quiet indicator in
        // browser chrome. Expand the region that actually changed, then assess
        // the resulting browser-owned surface with the same pixel oracle.
        // Edge は通知の許可リクエストを折りたたみ、ブラウザー UI に
        // 控えめなインジケーターだけを表示することがある。実際に変化した
        // 領域を展開し、表示されたブラウザー側の画面を同じ画素比較で判定する。
        if cfg!(target_os = "windows")
            && spec.name == "edge"
            && initial_desktop_changed_pixels < minimum_prompt_pixels
        {
            let full_desktop_before = load_capture(&desktop_before_path);
            let full_desktop_after = load_capture(&desktop_after_path);
            let (x, y) = browser_chrome_changed_pixel_center(
                &full_desktop_before,
                &full_desktop_after,
                &desktop,
                bounds,
            )
            .expect("quiet permission indicator did not produce a changed browser chrome region");
            quiet_prompt_indicator = Some((x, y));
            let expanded = fixture.driver.call(
                "click",
                serde_json::json!({
                    "session": window_session,
                    "target": {"kind": "desktop", "display_id": "primary"},
                    "x": x,
                    "y": y,
                }),
            );
            assert!(
                !expanded.is_error(),
                "expand quiet permission indicator: {}",
                expanded.raw
            );
            thread::sleep(Duration::from_millis(250));
            let recaptured_window = fixture.driver.call(
                "get_window_state",
                serde_json::json!({
                    "pid": fixture.pid as i64,
                    "window_id": fixture.window_id,
                    "session": after_window_session,
                    "screenshot_out_file": window_after_path,
                }),
            );
            assert!(
                !recaptured_window.is_error(),
                "recapture expanded quiet permission window: {}",
                recaptured_window.raw
            );
            desktop = fixture.driver.call(
                "get_desktop_state",
                serde_json::json!({
                    "session": window_session,
                    "screenshot_out_file": desktop_after_path,
                }),
            );
            assert!(
                !desktop.is_error(),
                "recapture expanded quiet permission desktop: {}",
                desktop.raw
            );
            window_after = load_capture(&window_after_path);
            desktop_crop_after =
                desktop_window_crop(&desktop_after_path, &desktop, bounds, output_size);
            quiet_prompt_expanded = true;
        }

        desktop_crop_before
            .save(&desktop_crop_before_path)
            .expect("write normalized desktop baseline");
        desktop_crop_after
            .save(&desktop_crop_after_path)
            .expect("write normalized desktop permission capture");

        let desktop_changed_pixels = changed_pixel_count(&desktop_crop_before, &desktop_crop_after);
        let window_changed_pixels = changed_pixel_count(&window_before, &window_after);
        let minimum_desktop_to_window_ratio = 2_u64;
        let desktop_has_materially_more_prompt_pixels = window_changed_pixels
            .saturating_mul(minimum_desktop_to_window_ratio)
            < desktop_changed_pixels;
        let metrics = serde_json::json!({
            "platform": std::env::consts::OS,
            "browser": spec.name,
            "window_bounds": {
                "x": bounds.0,
                "y": bounds.1,
                "width": bounds.2,
                "height": bounds.3,
            },
            "compared_width": output_size.0,
            "compared_height": output_size.1,
            "compared_pixels": compared_pixels,
            "pixel_channel_threshold": 32,
            "minimum_prompt_pixels": minimum_prompt_pixels,
            "initial_desktop_changed_pixels": initial_desktop_changed_pixels,
            "desktop_changed_pixels": desktop_changed_pixels,
            "window_changed_pixels": window_changed_pixels,
            "minimum_desktop_to_window_ratio": minimum_desktop_to_window_ratio,
            "quiet_prompt_expanded": quiet_prompt_expanded,
            "quiet_prompt_indicator": quiet_prompt_indicator.map(|(x, y)| {
                serde_json::json!({"x": x, "y": y})
            }),
            "desktop_has_materially_more_prompt_pixels":
                desktop_has_materially_more_prompt_pixels,
        });
        std::fs::write(
            &metrics_path,
            serde_json::to_vec_pretty(&metrics).expect("serialize capture metrics"),
        )
        .expect("write capture metrics");

        evidence.screenshot = Some(
            relative_evidence_dir
                .join("desktop-after.png")
                .to_string_lossy()
                .replace('\\', "/"),
        );
        evidence.log = Some(
            relative_evidence_dir
                .join("capture-metrics.json")
                .to_string_lossy()
                .replace('\\', "/"),
        );
        assert!(
            desktop_changed_pixels >= minimum_prompt_pixels,
            "desktop capture did not show a material permission surface change: {metrics}"
        );
        if cfg!(target_os = "linux") {
            assert!(
                window_changed_pixels >= minimum_prompt_pixels,
                "Linux window capture omitted the material permission surface change: {metrics}"
            );
            assert!(
                !desktop_has_materially_more_prompt_pixels,
                "Linux desktop capture unexpectedly contained materially more permission UI than window capture: {metrics}"
            );
        } else if cfg!(target_os = "macos") {
            assert!(
                window_changed_pixels >= minimum_prompt_pixels,
                "macOS window capture omitted the tested notification permission surface: {metrics}"
            );
        } else {
            assert!(
                desktop_has_materially_more_prompt_pixels,
                "window capture omitted too little of the permission surface to justify desktop fallback: {metrics}"
            );
        }
        Observation::delivered(
            vec![OracleKind::FixtureState, OracleKind::Pixels],
            Evidence::default(),
        )
    });
}

// 【補足】alert / confirm / prompt の各ダイアログを browser_dialog で検出（inspect）し、
// 承認・却下・文字入力して応答できることを確かめる。
// Linux ではダイアログ処理を背面のまま行えないため、前面前提のケース（foreground_page_case）として扱い、
// 監視用ウィンドウも使わない。
fn run_dialogs(spec: &BrowserSpec) {
    let scenario = format!("{}-{}-standalone-dialogs", std::env::consts::OS, spec.name);
    let spec_case = if cfg!(target_os = "linux") {
        foreground_page_case(&spec.name, "browser_dialogs")
    } else {
        case(&spec.name, "browser_dialogs")
    };
    execute_case(spec_case, |evidence| {
        let mut fixture =
            launch_browser_with_html(spec, &scenario, standalone_browser_completeness_html());
        *evidence = recording_evidence(fixture.driver.recording_dir());
        let session = format!("standalone-dialogs-{}", fixture.pid);
        let (target_id, tab_id, snapshot) = bind(&mut fixture, &session);
        let primed = fixture.driver.call(
            "browser_dialog",
            serde_json::json!({
                "target_id": target_id,
                "tab_id": tab_id,
                "action": "inspect",
                "session": session,
            }),
        );
        assert_eq!(primed.structured()["present"], false, "{}", primed.raw);

        let sentinel = if cfg!(target_os = "linux") {
            None
        } else {
            Some(ForegroundSentinel::launch(&mut fixture.driver))
        };
        let target = TargetWindow {
            pid: fixture.pid,
            native_id: fixture.window_id,
        };
        fixture.driver.start_behavior_recording();
        let mut passed_oracles = vec![OracleKind::FixtureState];

        for (button, kind, action, prompt_text, expected) in [
            (
                "id=standalone-alert",
                "alert",
                "accept",
                None,
                "dialog=alert:accepted",
            ),
            (
                "id=standalone-confirm",
                "confirm",
                "dismiss",
                None,
                "dialog=confirm:false",
            ),
            (
                "id=standalone-prompt",
                "prompt",
                "accept",
                Some("fixture response"),
                "dialog=prompt:fixture response",
            ),
        ] {
            // Opening a native browser modal can activate Chromium. Treat that
            // as fixture setup, then prove the typed inspect/resolve operation
            // itself preserves a fully occluded background posture.
            // ブラウザーのネイティブモーダルを開くと、Chromium がアクティブになる場合がある。
            // ここまではテストの準備とし、型付きの照会・応答操作そのものは、対象がほかの
            // ウィンドウに完全に覆われたバックグラウンド状態を維持することを検証する。
            let clicked = fixture.driver.call(
                "browser_click",
                serde_json::json!({
                    "target_id": target_id,
                    "tab_id": tab_id,
                    "ref": ref_by_label(&snapshot, button),
                    "input_route": "dom_event",
                    "session": session,
                }),
            );
            assert_eq!(
                clicked.action_effect(),
                Some("unverifiable"),
                "{}",
                clicked.raw
            );
            thread::sleep(Duration::from_millis(100));

            if cfg!(target_os = "linux") {
                let deadline = Instant::now() + Duration::from_secs(5);
                let current = loop {
                    let current = fixture.driver.call(
                        "browser_dialog",
                        serde_json::json!({
                            "target_id": target_id,
                            "tab_id": tab_id,
                            "action": "inspect",
                            "session": session,
                        }),
                    );
                    if current.structured()["present"] == true {
                        break current;
                    }
                    assert!(
                        Instant::now() < deadline,
                        "{kind} dialog was not observed: {}",
                        current.raw
                    );
                    thread::sleep(Duration::from_millis(25));
                };
                assert_eq!(current.structured()["kind"], kind, "{}", current.raw);
                let dialog_id = current.structured()["dialog_id"]
                    .as_str()
                    .expect("opaque dialog id")
                    .to_owned();
                let mut args = serde_json::json!({
                    "target_id": target_id,
                    "tab_id": tab_id,
                    "action": action,
                    "dialog_id": dialog_id,
                    "delivery_mode": "foreground",
                    "session": session,
                });
                if let Some(prompt_text) = prompt_text {
                    args["prompt_text"] = serde_json::Value::String(prompt_text.to_owned());
                }
                let handled = fixture.driver.call("browser_dialog", args);
                assert_eq!(handled.structured()["status"], "ok", "{}", handled.raw);
                wait_for_text(&fixture.server, "standalone-dialog-state", expected);
                continue;
            }

            sentinel
                .as_ref()
                .expect("background dialog sentinel")
                .prepare_background_observation(&mut fixture.driver, target)
                .expect("occlude the open JavaScript dialog");

            let (_, passed) = sentinel
                .as_ref()
                .expect("background dialog sentinel")
                .observe_background(target, || {
                    let deadline = Instant::now() + Duration::from_secs(5);
                    let current = loop {
                        let current = fixture.driver.call(
                            "browser_dialog",
                            serde_json::json!({
                                "target_id": target_id,
                                "tab_id": tab_id,
                                "action": "inspect",
                                "session": session,
                            }),
                        );
                        if current.structured()["present"] == true {
                            break current;
                        }
                        assert!(
                            Instant::now() < deadline,
                            "{kind} dialog was not observed: {}",
                            current.raw
                        );
                        thread::sleep(Duration::from_millis(25));
                    };
                    assert_eq!(current.structured()["kind"], kind, "{}", current.raw);
                    let dialog_id = current.structured()["dialog_id"]
                        .as_str()
                        .expect("opaque dialog id")
                        .to_owned();
                    let mut args = serde_json::json!({
                        "target_id": target_id,
                        "tab_id": tab_id,
                        "action": action,
                        "dialog_id": dialog_id,
                        "session": session,
                    });
                    if let Some(prompt_text) = prompt_text {
                        args["prompt_text"] = serde_json::Value::String(prompt_text.to_owned());
                    }
                    let handled = fixture.driver.call("browser_dialog", args);
                    assert_eq!(handled.structured()["status"], "ok", "{}", handled.raw);
                    wait_for_text(&fixture.server, "standalone-dialog-state", expected);
                    Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
                })
                .expect("observe background JavaScript dialog resolution");
            passed_oracles.extend(passed);
        }

        Observation::delivered(passed_oracles, Evidence::default())
    });
}

// 【補足】Linux 限定。背面のまま browser_dialog で応答しようとすると、
// 信頼済み入力を届けられないため browser_input_trust_unavailable で拒否されることを確かめる。
#[cfg(target_os = "linux")]
fn run_dialog_background_refusal(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-dialog-background-refusal",
        std::env::consts::OS,
        spec.name
    );
    execute_case(
        refusal_case(
            &spec.name,
            "browser_dialogs_background",
            RefusalCode::BrowserInputTrustUnavailable,
        ),
        |evidence| {
            let mut fixture =
                launch_browser_with_html(spec, &scenario, standalone_browser_completeness_html());
            *evidence = recording_evidence(fixture.driver.recording_dir());
            run_with_background_oracles(&mut fixture, |fixture| {
                let session = format!("standalone-dialog-refusal-{}", fixture.pid);
                let (target_id, tab_id, _) = bind(fixture, &session);
                let refused = fixture.driver.call(
                    "browser_dialog",
                    serde_json::json!({
                        "target_id": target_id,
                        "tab_id": tab_id,
                        "action": "accept",
                        "dialog_id": "dialog-unavailable",
                        "session": session,
                    }),
                );
                assert_eq!(refused.structured()["status"], "refused", "{}", refused.raw);
                assert_eq!(
                    refused.structured()["refusal"]["code"],
                    "browser_input_trust_unavailable",
                    "{}",
                    refused.raw
                );
                wait_for_text(&fixture.server, "standalone-dialog-state", "dialog=none");
                Observation::refused(
                    RefusalCode::BrowserInputTrustUnavailable,
                    vec![OracleKind::FixtureState],
                    refused.text(),
                    Evidence::default(),
                )
            })
        },
    );
}

// 【補足】browser_set_input_files でファイル選択欄に一時ファイルを設定できることを確かめる。
// OS のファイル選択ダイアログを開かずに設定する。応答にファイル名やパスが漏れないことも確認する。
fn run_upload(spec: &BrowserSpec) {
    let scenario = format!("{}-{}-standalone-upload", std::env::consts::OS, spec.name);
    execute_case(case(&spec.name, "browser_file_upload"), |evidence| {
        let mut fixture =
            launch_browser_with_html(spec, &scenario, standalone_browser_completeness_html());
        *evidence = recording_evidence(fixture.driver.recording_dir());
        run_with_background_oracles(&mut fixture, |fixture| {
            let session = format!("standalone-upload-{}", fixture.pid);
            let (target, tab, _) = bind(fixture, &session);
            let snapshot = fixture.driver.call(
                "get_browser_state",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "session": session,
                    "snapshot_format": "semantic_v2",
                    "query": "standalone-upload",
                }),
            );
            let upload_ref = semantic_ref_by_name(&snapshot, "standalone-upload", "upload");
            let directory = tempfile::tempdir().expect("create upload fixture directory");
            let path = directory.path().join("fixture-upload.txt");
            std::fs::write(&path, b"fixture upload payload").expect("write upload fixture");
            let canonical = std::fs::canonicalize(&path).expect("canonical upload fixture");
            let uploaded = fixture.driver.call(
                "browser_set_input_files",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": upload_ref,
                    "files": [canonical],
                    "session": session,
                }),
            );
            assert_eq!(uploaded.structured()["status"], "ok", "{}", uploaded.raw);
            assert_eq!(uploaded.structured()["file_count"], 1, "{}", uploaded.raw);
            let public = uploaded.raw.to_string();
            assert!(
                !public.contains(&path.display().to_string()),
                "{}",
                uploaded.raw
            );
            assert!(!public.contains("fixture-upload.txt"), "{}", uploaded.raw);
            wait_for_text(
                &fixture.server,
                "standalone-upload-state",
                "upload=1:fixture-upload.txt",
            );
            Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
        })
    });
}

// 【補足】browser_pointer（hover / right_click / double_click / scroll / drag）の検証。
// 最初に、操作対象ではない本文要素（content_refs）へのホバーが browser_action_unavailable で
// 拒否されることを確かめてから、操作可能な要素への各ポインター操作がページに届くことを確認する。
fn run_pointer_actions(spec: &BrowserSpec) {
    let scenario = format!("{}-{}-standalone-pointer", std::env::consts::OS, spec.name);
    execute_case(case(&spec.name, "browser_pointer_actions"), |evidence| {
        let mut fixture =
            launch_browser_with_html(spec, &scenario, standalone_browser_completeness_html());
        *evidence = recording_evidence(fixture.driver.recording_dir());
        run_with_background_oracles(&mut fixture, |fixture| {
            let session = format!("standalone-pointer-{}", fixture.pid);
            let (target, tab, _) = bind(fixture, &session);
            let snapshot = fixture.driver.call(
                "get_browser_state",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "session": session,
                    "snapshot_format": "semantic_v2",
                }),
            );
            assert_eq!(snapshot.structured()["status"], "ok", "{}", snapshot.raw);

            let content_ref = snapshot.structured()["content_refs"]
                .as_array()
                .and_then(|refs| refs.first())
                .and_then(|entry| entry["ref"].as_str())
                .expect("semantic snapshot content ref");
            let refused = fixture.driver.call(
                "browser_pointer",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": content_ref,
                    "action": "hover",
                    "input_route": "dom_event",
                    "session": session,
                }),
            );
            assert_eq!(refused.action_effect(), Some("refused"), "{}", refused.raw);
            assert!(
                refused.text().contains("browser_action_unavailable"),
                "{}",
                refused.raw
            );

            let click_ref = semantic_ref_by_name(&snapshot, "border-click-target", "pointer");

            for action in ["hover", "right_click", "double_click"] {
                let response = fixture.driver.call(
                    "browser_pointer",
                    serde_json::json!({
                        "target_id": target,
                        "tab_id": tab,
                        "ref": click_ref,
                        "action": action,
                        "input_route": "dom_event",
                        "session": session,
                    }),
                );
                assert_eq!(
                    response.action_effect(),
                    Some("unverifiable"),
                    "{}",
                    response.raw
                );
            }
            wait_for_text(&fixture.server, "standalone-hover-state", "hover=true");
            wait_for_text(
                &fixture.server,
                "lbl-last-action",
                "last_action=double_click",
            );

            let scrolled = fixture.driver.call(
                "browser_pointer",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": semantic_ref_by_name(&snapshot, "scroll-tall", "scroll"),
                    "action": "scroll",
                    "input_route": "dom_event",
                    "delta_y": 240,
                    "session": session,
                }),
            );
            assert_eq!(
                scrolled.action_effect(),
                Some("unverifiable"),
                "{}",
                scrolled.raw
            );
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                if fixture
                    .server
                    .text("lbl-scroll-offset")
                    .is_some_and(|value| value != "scroll_offset=0")
                {
                    break;
                }
                assert!(Instant::now() < deadline, "scroll oracle did not change");
                thread::sleep(Duration::from_millis(25));
            }

            let dragged = fixture.driver.call(
                "browser_pointer",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": semantic_ref_by_name(&snapshot, "drag-source", "pointer"),
                    "destination_ref": semantic_ref_by_name(&snapshot, "drop-target", "pointer"),
                    "action": "drag",
                    "input_route": "dom_event",
                    "session": session,
                }),
            );
            assert_eq!(
                dragged.action_effect(),
                Some("unverifiable"),
                "{}",
                dragged.raw
            );
            wait_for_text(&fixture.server, "drag-status", "drag_status=dropped");
            Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
        })
    });
}

// 【補足】browser_download でリンク先のファイルを、承認済みの保存先ディレクトリにダウンロードできることを確かめる。
// 保存されたファイルが 1 つで内容が一致すること、応答に保存先パスやファイル名、URL が漏れないことを確認する。
fn run_download(spec: &BrowserSpec) {
    let scenario = format!("{}-{}-standalone-download", std::env::consts::OS, spec.name);
    execute_case(case(&spec.name, "browser_download"), |evidence| {
        let mut fixture =
            launch_browser_with_html(spec, &scenario, standalone_browser_completeness_html());
        *evidence = recording_evidence(fixture.driver.recording_dir());
        run_with_background_oracles(&mut fixture, |fixture| {
            let session = format!("standalone-download-{}", fixture.pid);
            let (target, tab, snapshot) = bind(fixture, &session);
            // Sandboxed browser packages such as Ubuntu's Chromium snap use a
            // private /tmp namespace. A temporary directory under HOME remains
            // visible to both the browser and the driver while still being
            // removed automatically when the fixture exits.
            // Ubuntu の Chromium snap など、サンドボックス化したブラウザーパッケージでは /tmp に
            // 独自の名前空間を使う。HOME 配下の一時ディレクトリなら、ブラウザーと
            // ドライバーの双方から参照でき、テスト用環境を終了したときに自動で削除される。
            let home = std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(PathBuf::from)
                .expect("browser E2E home directory");
            let destination = tempfile::Builder::new()
                // Snap grants ordinary home-directory access but intentionally
                // excludes arbitrary dotfiles and hidden directories.
                // Snap は通常のホームディレクトリへのアクセスを認めるが、任意の
                // ドットファイルや隠しディレクトリは意図的に対象外としている。
                .prefix("cua-e2e-download-")
                .tempdir_in(home)
                .expect("create approved download directory");
            let canonical =
                std::fs::canonicalize(destination.path()).expect("canonical download directory");
            let downloaded = fixture.driver.call(
                "browser_download",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": ref_by_label(&snapshot, "id=standalone-download"),
                    "destination_root": canonical,
                    "session": session,
                }),
            );
            assert_eq!(
                downloaded.structured()["status"],
                "completed",
                "{}",
                downloaded.raw
            );
            let entries = std::fs::read_dir(destination.path())
                .expect("read approved download directory")
                .collect::<Result<Vec<_>, _>>()
                .expect("enumerate approved download directory");
            assert_eq!(entries.len(), 1, "expected one completed download");
            let bytes = std::fs::read(entries[0].path()).expect("read completed download");
            assert_eq!(bytes, b"CUA_DRIVER_BROWSER_DOWNLOAD_FIXTURE_V1\n");
            assert_eq!(
                downloaded.structured()["bytes"],
                bytes.len() as u64,
                "{}",
                downloaded.raw
            );
            let public = downloaded.raw.to_string();
            assert!(!public.contains(&destination.path().display().to_string()));
            assert!(!public.contains("fixture.txt"));
            assert!(!public.contains(fixture.server.download_url()));
            Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
        })
    });
}

// 【補足】同じプロセスに位置とサイズがまったく同じウィンドウが 2 つあるとき、
// get_browser_state がどちらかを推測で選ばず browser_binding_ambiguous で拒否することを確かめる。
// どちらのページも変化しない（カウンター 0）ことも確認する。
fn run_two_window_collision(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-two-window",
        std::env::consts::OS,
        spec.name
    );
    execute_case(
        refusal_case(
            &spec.name,
            "same_bounds_binding_ambiguous",
            RefusalCode::BrowserBindingAmbiguous,
        ),
        |evidence| {
            let mut fixture = launch_browser(spec, &scenario);
            *evidence = recording_evidence(fixture.driver.recording_dir());
            let (second_server, second_pid, second_window_id) =
                launch_additional_window(&mut fixture);
            assert_eq!(second_pid, fixture.pid);
            assert_ne!(second_window_id, fixture.window_id);
            run_with_background_oracles(&mut fixture, |fixture| {
                let session = format!("standalone-two-window-{}", fixture.pid);
                let started = fixture
                    .driver
                    .call("start_session", serde_json::json!({ "session": session }));
                assert!(!started.is_error(), "start_session failed: {}", started.raw);
                let prepared = fixture.driver.call(
                    "browser_prepare",
                    serde_json::json!({
                        "pid": fixture.pid as i64,
                        "session": session,
                    }),
                );
                assert_eq!(prepared.structured()["prepared"], true, "{}", prepared.raw);
                let refused = fixture.driver.call(
                    "get_browser_state",
                    serde_json::json!({
                        "pid": fixture.pid as i64,
                        "window_id": fixture.window_id,
                        "session": session,
                    }),
                );
                assert_eq!(
                    refused.structured()["refusal"]["code"],
                    "browser_binding_ambiguous",
                    "{}",
                    refused.raw
                );
                wait_for_text(&fixture.server, "lbl-counter", "counter=0");
                wait_for_text(&second_server, "lbl-counter", "counter=0");
                Observation::refused(
                    RefusalCode::BrowserBindingAmbiguous,
                    vec![OracleKind::FixtureState],
                    refused.text(),
                    Evidence::default(),
                )
            })
        },
    );
}

// 【補足】ブラウザー製品を切り替える間に少し待つ（macOS のみ 2 秒）。
// 前のブラウザーの終了処理がデスクトップに残っている間に次を始めないため【推測】。
fn settle_between_browser_rows() {
    #[cfg(target_os = "macos")]
    thread::sleep(Duration::from_secs(2));
}

// 【補足】browser_type の replace オプションの検証。既定は追記、replace=true は置換、
// keystrokes モードでも置換、空文字 + replace=true で消去でき、選択範囲 API の無い number 型の入力欄では
// 誤った追記を避けるため拒否されることを確かめる。
fn run_type_replace(spec: &BrowserSpec) {
    let scenario = format!(
        "{}-{}-standalone-type-replace",
        std::env::consts::OS,
        spec.name
    );
    execute_case(case(&spec.name, "browser_type_replace"), |evidence| {
        let mut fixture = launch_browser(spec, &scenario);
        *evidence = recording_evidence(fixture.driver.recording_dir());
        run_with_background_oracles(&mut fixture, |fixture| {
            let session = format!("standalone-type-replace-{}", fixture.pid);
            let (target, tab, snapshot) = bind(fixture, &session);
            let input_ref = ref_by_label(&snapshot, "id=txt-input");
            let number_input_ref = ref_by_label(&snapshot, "id=number-input");

            let mut type_text = |text: &str, replace: Option<bool>, mode: Option<&str>| {
                let mut args = serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": input_ref,
                    "text": text,
                    "session": session,
                });
                if let Some(replace) = replace {
                    args["replace"] = serde_json::json!(replace);
                }
                if let Some(mode) = mode {
                    args["mode"] = serde_json::json!(mode);
                }
                let response = fixture.driver.call("browser_type", args);
                assert_eq!(
                    response.action_effect(),
                    Some("unverifiable"),
                    "{}",
                    response.raw
                );
                response
            };

            // The default must keep appending. This is the control: without it
            // a passing replace case could simply mean the tool always sets.
            // 既定の動作では入力を末尾に追加し続ける必要がある。これを対照条件として確認しなければ、
            // 置換のテストが通っても、ツールが常に値全体を書き換えているだけかもしれない。
            type_text("first", None, None);
            wait_for_value(&fixture.server, "txt-input", "first");
            type_text("second", None, None);
            wait_for_value(&fixture.server, "txt-input", "firstsecond");

            // replace=true sets the field instead of extending it. The narrow
            // action result does not duplicate page state; the fixture is the
            // independent postcondition oracle.
            // replace=true では、入力欄の内容を末尾に追加せず、指定した値に
            // 置き換える。操作結果が返す情報は限定的で、ページの状態を重ねて返すこと
            // はないため、操作後の状態をテスト用ページ側で独立に確認する。
            let replaced = type_text("third🙂", Some(true), None);
            wait_for_value(&fixture.server, "txt-input", "third🙂");
            assert_eq!(
                replaced.action_effect(),
                Some("unverifiable"),
                "{}",
                replaced.raw
            );
            assert!(replaced.structured().get("replaced_chars").is_none());

            // The trusted keystroke path replaces through the same selection.
            // 信頼済みのキー入力を使う経路でも、同じ選択範囲の内容を置き換える。
            let replaced_unicode = type_text("fourth", Some(true), Some("keystrokes"));
            wait_for_value(&fixture.server, "txt-input", "fourth");
            assert_eq!(
                replaced_unicode.action_effect(),
                Some("unverifiable"),
                "{}",
                replaced_unicode.raw
            );

            // Empty text with replace=true is the only way to clear a field.
            // 入力欄を消去するには、空文字列を replace=true で渡す必要がある。
            let cleared = type_text("", Some(true), None);
            wait_for_value(&fixture.server, "txt-input", "");
            assert_eq!(
                cleared.action_effect(),
                Some("unverifiable"),
                "{}",
                cleared.raw
            );

            // Input types without a real selection API must fail closed. If
            // this silently proceeded, Input.insertText would append and turn
            // 42 into 427 while reporting a successful replacement.
            // 選択範囲を操作する実際の API がない入力型では、処理を拒否する
            // 必要がある。そのまま続けると、Input.insertText は 42 の末尾に
            // 追記して 427 にしてしまうのに、置換に成功したと報告することになる。
            let unsupported = fixture.driver.call(
                "browser_type",
                serde_json::json!({
                    "target_id": target,
                    "tab_id": tab,
                    "ref": number_input_ref,
                    "text": "7",
                    "replace": true,
                    "session": session,
                }),
            );
            assert_eq!(
                unsupported.action_effect(),
                Some("refused"),
                "{}",
                unsupported.raw
            );
            assert!(
                unsupported.text().contains("browser_action_unavailable"),
                "{}",
                unsupported.raw
            );
            wait_for_value(&fixture.server, "number-input", "42");

            Observation::delivered(vec![OracleKind::FixtureState], Evidence::default())
        })
    });
}

// 【補足】各テスト関数の本体。シナリオ関数 run を、見つかったすべてのブラウザー製品で順に実行する。
// 1. 直列実行用のロックを取る。前のテストがパニックしてロックが「毒された（poisoned）」状態でも、
//    into_inner で中身を取り出して続行する。
// 2. 実行環境の情報を証跡として書き出す。
// 3. ブラウザーが見つからなければスキップ（CUA_TEST_REQUIRE_EXTERNAL_BROWSERS があれば失敗）。
// 4. 製品ごとに catch_unwind でパニックを捕まえ、1 製品の失敗で残りの製品の検証が止まらないようにする。
// 5. 最後に失敗した製品名をまとめて報告する。
// fn(&BrowserSpec) は関数ポインター型（Java のメソッド参照に近い）。
fn run_browser_scenario(run: fn(&BrowserSpec)) {
    let _guard = STANDALONE_BROWSER_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    write_environment_from_env(&EnvironmentRecord::ready(Duration::ZERO))
        .expect("write standalone-browser environment evidence");
    let specs = browser_specs();
    if specs.is_empty() {
        if std::env::var_os("CUA_TEST_REQUIRE_EXTERNAL_BROWSERS").is_some() {
            panic!("no standalone Chrome, Edge, or Chromium executable was found");
        }
        eprintln!("no standalone Chromium browser installed; optional suite skipped");
        return;
    }
    let mut failed_browsers = Vec::new();
    for spec in specs {
        eprintln!(
            "[standalone-browser] {} at {}",
            spec.name,
            spec.executable.display()
        );
        if catch_unwind(AssertUnwindSafe(|| run(&spec))).is_err() {
            failed_browsers.push(spec.name.clone());
        }
        settle_between_browser_rows();
    }
    assert!(
        failed_browsers.is_empty(),
        "standalone browser scenario failed for: {}",
        failed_browsers.join(", ")
    );
}

// 【補足】テスト関数を生成するマクロ。standalone_browser_test!(関数名, シナリオ) と書くと、
// #[test] と #[ignore] の付いた関数が作られ、中で run_browser_scenario(シナリオ) を呼ぶ。
// #[ignore] なので、実ブラウザーと対話型デスクトップがある環境で -- --ignored を付けたときだけ実行される。
macro_rules! standalone_browser_test {
    ($name:ident, $run:ident) => {
        #[test]
        #[ignore = "requires an installed standalone Chromium browser and an interactive desktop"]
        fn $name() {
            run_browser_scenario($run);
        }
    };
}

standalone_browser_test!(standalone_browser_roundtrip, run_roundtrip);
standalone_browser_test!(
    standalone_browser_trust_gated_dom_click,
    run_trust_gated_dom_click
);
standalone_browser_test!(standalone_browser_semantic_state, run_semantic_state);
standalone_browser_test!(standalone_browser_background_type, run_background_type);
standalone_browser_test!(standalone_browser_type_replace, run_type_replace);
#[cfg(target_os = "macos")]
standalone_browser_test!(
    standalone_browser_native_omnibox_select_all,
    run_native_omnibox_select_all
);
#[cfg(target_os = "macos")]
standalone_browser_test!(
    standalone_browser_generic_type_text_completion,
    run_generic_type_text_completion
);
#[cfg(target_os = "macos")]
standalone_browser_test!(
    standalone_browser_web_type_text_verification,
    run_web_type_text_verification
);
standalone_browser_test!(standalone_browser_trusted_click, run_trusted_click);
standalone_browser_test!(
    standalone_browser_prepare_isolated,
    run_prepare_isolated_launch
);
#[cfg(not(target_os = "macos"))]
standalone_browser_test!(
    standalone_browser_existing_profile_standard_refusal,
    run_existing_profile_standard_refusal
);
standalone_browser_test!(
    standalone_browser_existing_profile,
    run_existing_profile_attach
);
standalone_browser_test!(
    standalone_browser_existing_profile_setup,
    run_existing_profile_setup
);
standalone_browser_test!(standalone_browser_stale_ref, run_stale_ref);
standalone_browser_test!(standalone_browser_frames, run_frame_roundtrip);
standalone_browser_test!(standalone_browser_multi_tab, run_multi_tab);
standalone_browser_test!(standalone_browser_same_title_tabs, run_same_title_tabs);
standalone_browser_test!(standalone_browser_dialogs, run_dialogs);
standalone_browser_test!(
    standalone_browser_owned_permission_prompt,
    run_browser_owned_permission_prompt
);
#[cfg(target_os = "linux")]
standalone_browser_test!(
    standalone_browser_dialog_background_refusal,
    run_dialog_background_refusal
);
standalone_browser_test!(standalone_browser_upload, run_upload);
standalone_browser_test!(standalone_browser_pointer_actions, run_pointer_actions);
standalone_browser_test!(standalone_browser_download, run_download);
standalone_browser_test!(
    standalone_browser_window_collision,
    run_two_window_collision
);
