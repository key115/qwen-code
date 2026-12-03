//! macOS implementation of the cross-platform `PageBackend` trait.
//!
//! Routes by `bundle_id` / Electron-detection / WKWebView-detection to:
//!   - **Apple Events** (Chromium-family + Safari) — zero-config, uses
//!     `osascript do JavaScript`.
//!   - **CDP** (Electron) — port discovered from the running process.
//!   - **AX-tree fallback** (WKWebView / Tauri) — read-only, no JS.
//!
//! The MCP tool definition (name, schema, action dispatch) lives in
//! `cua_driver_core::page` — this file only implements the backend.
//!
//! 共通の `PageBackend` トレイトの macOS 実装。
//!
//! `bundle_id` と Electron・WKWebView の検出結果に応じて次の経路に振り分ける。
//! - **Apple Events**（Chromium 系と Safari）。
//! 設定なしで `osascript do JavaScript` を使う。
//! - **CDP**（Electron）。実行中のプロセスからポートを見つける。
//! - **AX ツリーによる代替**（WKWebView と Tauri）。
//! 読み取り専用で、JavaScript は実行しない。
//!
//! MCP ツールの定義（名前、スキーマ、アクションの振り分け）は
//! `cua_driver_core::page` にある。このファイルはバックエンドを実装する。

// 【補足】このファイルの役割（読み方のガイド）:
// MCP の `page` ツール（Web ページの本文取得・DOM 検索・JavaScript 実行・要素クリック・文字入力）の
// macOS 側バックエンド。ツール定義と引数解釈は cua_driver_core::page 側で行い、そこから
// PageBackend トレイト（Java のインターフェースに相当）経由でこの MacOsPageBackend のメソッドが呼ばれる。
// 登録は tools/mod.rs で行われる。経路選択の基本方針:
//   1. Safari / Chromium 系ブラウザ（BrowserJs::supports が true）→ Apple Events（osascript）で JS 実行
//   2. Electron アプリ → CDP（Chrome DevTools Protocol）で JS 実行
//   3. WKWebView / Tauri アプリ → JS は使えないので AX ツリーを読み取るだけ
// JS 実行に失敗した場合も、読み取り系（get_text / query_dom）は AX ツリーにフォールバックする。
use async_trait::async_trait;
use cua_driver_core::page::{ClickElementResult, PageBackend};
use std::sync::Arc;

use super::ToolState;
use crate::browser::{is_wk_web_view_app, AXPageReader, BrowserJs, CdpClient, ElectronJs};

pub struct MacOsPageBackend {
    pub state: Arc<ToolState>,
}

impl MacOsPageBackend {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }

    /// Resolve `bundle_id` for `pid` via the running-apps list.
    ///
    /// 実行中のアプリ一覧を使い、`pid` に対応する `bundle_id` を調べる。
    async fn bundle_id_for(pid: i32) -> String {
        tokio::task::spawn_blocking(move || {
            crate::apps::list_running_apps()
                .into_iter()
                .find(|a| a.pid == pid)
                .and_then(|a| a.bundle_id)
                .unwrap_or_default()
        })
        .await
        .unwrap_or_default()
    }
}

// 【補足】#[async_trait] はトレイトに async fn を書けるようにするマクロ（戻り値を Box<dyn Future> に変換する）。
#[async_trait]
impl PageBackend for MacOsPageBackend {
    // 【補足】ページ本文のテキストを返す。Apple Events 非対応かつ WKWebView 系アプリなら最初から AX ツリー経由、
    // それ以外は document.body.innerText を JS で取得し、失敗時のみ AX ツリーに切り替える。
    async fn get_text(&self, pid: i32, window_id: u64) -> anyhow::Result<String> {
        let bundle_id = Self::bundle_id_for(pid).await;

        let use_ax_fallback = !BrowserJs::supports(&bundle_id)
            && tokio::task::spawn_blocking(move || is_wk_web_view_app(pid))
                .await
                .unwrap_or(false);

        if use_ax_fallback {
            return ax_text_fallback(pid, window_id).await;
        }

        // Try JS path first; on error, fall back to AX walk.
        // 先に JavaScript を試し、エラーが出たら AX ツリーをたどる。
        match execute_js("document.body.innerText", &bundle_id, pid, window_id).await {
            Ok(result) => Ok(result),
            Err(_) => ax_text_fallback(pid, window_id).await,
        }
    }

    // 【補足】CSS セレクターで要素を検索し、指定属性（未指定なら tagName, href, id など既定セット）を JSON で返す。
    // AX フォールバック時は AX 要素の一覧を Markdown 風の箇条書き（format_ax_elements）で返すため、出力形式が異なる点に注意。
    async fn query_dom(
        &self,
        pid: i32,
        window_id: u64,
        css_selector: &str,
        attributes: &[String],
    ) -> anyhow::Result<String> {
        let bundle_id = Self::bundle_id_for(pid).await;

        let use_ax_fallback = !BrowserJs::supports(&bundle_id)
            && tokio::task::spawn_blocking(move || is_wk_web_view_app(pid))
                .await
                .unwrap_or(false);

        if use_ax_fallback {
            let results = ax_query_fallback(pid, window_id, css_selector).await?;
            return Ok(format_ax_elements(&results));
        }

        let js = build_query_selector_js(css_selector, attributes);
        match execute_js(&js, &bundle_id, pid, window_id).await {
            Ok(result) => Ok(result),
            Err(_) => {
                let results = ax_query_fallback(pid, window_id, css_selector).await?;
                Ok(format_ax_elements(&results))
            }
        }
    }

    async fn execute_javascript(
        &self,
        pid: i32,
        window_id: u64,
        javascript: &str,
    ) -> anyhow::Result<String> {
        let bundle_id = Self::bundle_id_for(pid).await;
        execute_js(javascript, &bundle_id, pid, window_id).await
    }

    // 【補足】CDP ポートや対象タブ URL の部分一致が指定された場合だけ、CDP セッション（state.cdp_sessions）で
    // 特定のターゲット（タブ・iframe 等）に対して JS を評価する。どちらも無ければ通常の execute_javascript と同じ。
    async fn execute_javascript_targeted(
        &self,
        pid: i32,
        window_id: u64,
        javascript: &str,
        cdp_port: Option<u16>,
        target_url_contains: Option<&str>,
    ) -> anyhow::Result<String> {
        if cdp_port.is_none() && target_url_contains.is_none() {
            return self.execute_javascript(pid, window_id, javascript).await;
        }
        let port = resolve_cdp_port(pid, cdp_port, "execute_javascript").await?;
        self.state
            .cdp_sessions
            .evaluate(javascript, port, target_url_contains)
            .await
    }

    // 【補足】CSS セレクターで指定した要素を JS でクリックする。処理の流れ:
    //   1. probe_js で要素の中心座標（ビューポート座標 vx, vy）とウィンドウの画面上の原点（sx, sy）、
    //      devicePixelRatio（dpr）を取得する。sx/sy は「ウィンドウ枠やツールバーの分を差し引いた」概算値
    //   2. 画面座標 = 原点 + ビューポート座標 × dpr を計算する
    //   3. エージェントカーソル（オーバーレイ）をその位置へアニメーション移動し、クリックの波紋（ClickPulse）を表示
    //      （人間に「どこを押したか」を見せるための演出で、実際のクリックはマウスイベントではない）
    //   4. click_js で el.click() を実行する（要素を改めて検索するのは、手順 1 以降に DOM が変わり得るため）
    async fn click_element(
        &self,
        pid: i32,
        window_id: u64,
        selector: &str,
    ) -> anyhow::Result<ClickElementResult> {
        let selector_js = json_string(selector);
        let probe_js = format!(
            r#"(function() {{
  var selector = {selector_js};
  var el = document.querySelector(selector);
  if (!el) throw new Error("element_not_found:" + selector);
  var r = el.getBoundingClientRect();
  return JSON.stringify({{
    vx: r.left + r.width / 2,
    vy: r.top + r.height / 2,
    sx: window.screenX + (window.outerWidth - window.innerWidth) / 2,
    sy: window.screenY + (window.outerHeight - window.innerHeight),
    dpr: window.devicePixelRatio || 1
  }});
}})();"#
        );
        let probe_raw = self.execute_javascript(pid, window_id, &probe_js).await?;
        let parsed = parse_click_probe(&probe_raw)?;

        let vx = required_finite(&parsed, "vx", &probe_raw)?;
        let vy = required_finite(&parsed, "vy", &probe_raw)?;
        let sx = required_finite(&parsed, "sx", &probe_raw)?;
        let sy = required_finite(&parsed, "sy", &probe_raw)?;
        let dpr = parsed
            .get("dpr")
            .and_then(serde_json::Value::as_f64)
            .filter(|value| value.is_finite() && *value > 0.0)
            .unwrap_or(1.0);

        let screen_x = sx + vx * dpr;
        let screen_y = sy + vy * dpr;
        let cursor_key = "default".to_owned();
        crate::cursor::overlay::send_command(
            cursor_key.clone(),
            cursor_overlay::OverlayCommand::PinAbove(window_id),
        );
        crate::cursor::overlay::animate_cursor_to(cursor_key.clone(), screen_x, screen_y).await;
        self.state
            .cursor_registry
            .update_position(&cursor_key, screen_x, screen_y);
        crate::cursor::overlay::send_command(
            cursor_key,
            cursor_overlay::OverlayCommand::ClickPulse {
                x: screen_x,
                y: screen_y,
            },
        );

        let click_js = format!(
            r#"(function() {{
  var selector = {selector_js};
  var el = document.querySelector(selector);
  if (!el) throw new Error("element_not_found_on_click:" + selector);
  el.click();
  return "clicked:" + selector;
}})();"#
        );
        let _ = self.execute_javascript(pid, window_id, &click_js).await?;

        Ok(ClickElementResult {
            screen_x,
            screen_y,
            viewport_x: vx,
            viewport_y: vy,
            message: format!(
                "Clicked {selector} at screen ({screen_x:.0},{screen_y:.0}) on pid {pid}."
            ),
        })
    }

    async fn enable_javascript_apple_events(&self, bundle_id: &str) -> anyhow::Result<String> {
        BrowserJs::enable_javascript_apple_events(bundle_id).await?;
        Ok("JavaScript from Apple Events has been enabled. The browser is restarting.".to_owned())
    }

    // 【補足】CDP の Input.insertText で文字列を一括挿入する（IME 確定入力に近い。キーイベントは発生しない）。
    async fn insert_text(
        &self,
        pid: i32,
        _window_id: u64,
        text: &str,
        cdp_port: Option<u16>,
        target_url_contains: Option<&str>,
    ) -> anyhow::Result<String> {
        let port = resolve_cdp_port(pid, cdp_port, "insert_text").await?;
        self.state
            .cdp_sessions
            .insert_text(text, port, target_url_contains)
            .await?;
        Ok(format!(
            "Inserted {} character(s) via CDP Input.insertText.",
            text.chars().count()
        ))
    }

    // 【補足】CDP でキー押下イベントを 1 文字ずつ送る。keydown 等を監視するページでは insert_text ではなくこちらが必要。
    async fn type_keystrokes(
        &self,
        pid: i32,
        _window_id: u64,
        text: &str,
        cdp_port: Option<u16>,
        target_url_contains: Option<&str>,
    ) -> anyhow::Result<String> {
        let port = resolve_cdp_port(pid, cdp_port, "type_keystrokes").await?;
        self.state
            .cdp_sessions
            .dispatch_keystrokes(text, port, target_url_contains)
            .await?;
        Ok(format!(
            "Typed {} character(s) via CDP keystroke events.",
            text.chars().count()
        ))
    }
}

/// Shared CDP-port lookup + actionable error for the `insert_text` /
/// `type_keystrokes` actions. An explicit `cdp_port` skips auto-discovery
/// entirely — needed when the port only answers the browser-level
/// `devtools/browser` endpoint (see `CdpSession`), which auto-discovery
/// can't confirm on its own.
///
/// `insert_text` / `type_keystrokes` アクションで共通に使う、CDP ポートの検索と
/// 対処法つきのエラー生成。`cdp_port` が明示されていれば自動検出を完全に省略する。
/// ブラウザ全体用の `devtools/browser` エンドポイントにしか応答しないポート
/// （`CdpSession` を参照）は自動検出だけでは確認できないため、明示指定が必要になる。
///
/// 【補足】エラー文が長いのは、AI エージェント（LLM）がそれを読んで自力で回復できるようにするため。
/// Chrome は既定プロファイルではリモートデバッグポートを開かないので、別プロファイルで再起動する手順を示している。
async fn resolve_cdp_port(pid: i32, cdp_port: Option<u16>, action: &str) -> anyhow::Result<u16> {
    if let Some(port) = cdp_port {
        return Ok(port);
    }
    CdpClient::find_port_for_pid(pid).await.ok_or_else(|| {
        anyhow::anyhow!(
            "No Chrome DevTools Protocol port found for pid {pid}. {action} needs \
             the browser to have been launched with a CDP port on a NON-default profile — \
             Chrome refuses to open --remote-debugging-port on its default data directory \
             (even if you pass --user-data-dir explicitly pointing at that same default \
             path). Relaunch via launch_app with cdp_debugging_port AND \
             additional_arguments: [\"--user-data-dir=<some other path>\"], e.g. a \
             dedicated automation profile — this will not have the user's existing \
             logins/session. Alternatively, if you already enabled Chrome's own \
             remote-debugging toggle for this profile (chrome://inspect/#remote-debugging), \
             pass that port explicitly via cdp_port — auto-discovery can't confirm it."
        )
    })
}

/// Route JavaScript execution to the appropriate backend.
///
/// JavaScript の実行を適切なバックエンドに渡す。
// 【補足】判定順: Apple Events 対応ブラウザ → Electron → WKWebView（JS 不可としてエラー）→ 未対応。
// is_electron / is_wk_web_view_app はプロセスの中身を調べるブロッキング処理なので spawn_blocking で実行する。
async fn execute_js(js: &str, bundle_id: &str, pid: i32, window_id: u64) -> anyhow::Result<String> {
    if BrowserJs::supports(bundle_id) {
        let window_id = u32::try_from(window_id)
            .map_err(|_| anyhow::anyhow!("macOS window_id {window_id} is out of u32 range"))?;
        return BrowserJs::execute(js, bundle_id, window_id).await;
    }
    let is_electron = tokio::task::spawn_blocking(move || ElectronJs::is_electron(pid)).await?;
    if is_electron {
        return ElectronJs::execute(js, pid).await;
    }
    let is_wk = tokio::task::spawn_blocking(move || is_wk_web_view_app(pid)).await?;
    if is_wk {
        anyhow::bail!(
            "execute_javascript is not available for WKWebView/Tauri apps. \
             Use get_text or query_dom instead."
        );
    }
    anyhow::bail!("Unsupported browser: bundle_id={bundle_id}");
}

/// Extract page text via the AX tree.
///
/// AX ツリーからページのテキストを抽出する。
async fn ax_text_fallback(pid: i32, window_id: u64) -> anyhow::Result<String> {
    let window_id = u32::try_from(window_id)
        .map_err(|_| anyhow::anyhow!("macOS window_id {window_id} is out of u32 range"))?;
    let result =
        tokio::task::spawn_blocking(move || crate::ax::tree::walk_tree(pid, Some(window_id), None))
            .await
            .map_err(|e| anyhow::anyhow!("AX walk task failed: {e}"))?;
    Ok(AXPageReader::extract_text(&result.tree_markdown))
}

/// Query AX tree by CSS selector.
///
/// CSS セレクターで AX ツリーを検索する。
async fn ax_query_fallback(
    pid: i32,
    window_id: u64,
    selector: &str,
) -> anyhow::Result<Vec<crate::browser::ax_page_reader::AXElement>> {
    let window_id = u32::try_from(window_id)
        .map_err(|_| anyhow::anyhow!("macOS window_id {window_id} is out of u32 range"))?;
    let sel = selector.to_owned();
    let result =
        tokio::task::spawn_blocking(move || crate::ax::tree::walk_tree(pid, Some(window_id), None))
            .await
            .map_err(|e| anyhow::anyhow!("AX walk task failed: {e}"))?;
    Ok(AXPageReader::query(&sel, &result.tree_markdown))
}

// 【補足】AX 要素を「- [index] ロール "タイトル" = "値" (説明)」形式の 1 行ずつに整形する。空の項目は省略する。
fn format_ax_elements(elements: &[crate::browser::ax_page_reader::AXElement]) -> String {
    if elements.is_empty() {
        return "No elements found.".to_owned();
    }
    let mut lines = Vec::new();
    for el in elements {
        let index_str = el.index.map(|i| format!("[{i}] ")).unwrap_or_default();
        let title = if !el.title.is_empty() {
            format!(" \"{}\"", el.title)
        } else {
            String::new()
        };
        let value = if !el.value.is_empty() {
            format!(" = \"{}\"", el.value)
        } else {
            String::new()
        };
        let desc = if !el.description.is_empty() {
            format!(" ({})", el.description)
        } else {
            String::new()
        };
        lines.push(format!("- {index_str}{}{title}{value}{desc}", el.role));
    }
    lines.join("\n")
}

/// Build a querySelectorAll JS snippet.
///
/// querySelectorAll を使う JavaScript の断片を組み立てる。
fn build_query_selector_js(selector: &str, attributes: &[String]) -> String {
    let escaped_sel = json_string(selector);
    let attrs_js = if attributes.is_empty() {
        "['tagName','textContent','href','id','class','type','value','placeholder','name']"
            .to_owned()
    } else {
        let parts: Vec<String> = attributes.iter().map(|a| json_string(a)).collect();
        format!("[{}]", parts.join(","))
    };
    format!(
        r#"(function(){{
  var sel = {escaped_sel};
  var attrs = {attrs_js};
  var els = Array.from(document.querySelectorAll(sel));
  return JSON.stringify(els.map(function(el){{
    var obj = {{}};
    attrs.forEach(function(a){{ obj[a] = el[a] !== undefined ? el[a] : el.getAttribute(a); }});
    obj.textContent = (el.textContent||'').trim().substring(0,200);
    return obj;
  }}));
}})();"#
    )
}

// 【補足】Rust の文字列を JS の文字列リテラル（"..."）として安全に埋め込めるようにエスケープする。
// セレクター文字列に " や改行が含まれていても生成した JS が壊れない（JS インジェクションも防ぐ）ために必要。
fn json_string(value: &str) -> String {
    let escaped = value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
        .replace('\t', "\\t");
    format!("\"{escaped}\"")
}

// 【補足】probe_js の戻り値を JSON として解析する。経路によっては JSON.stringify の結果が
// 「JSON 文字列をさらに文字列として包んだもの」（二重エンコード）で返るため、文字列ならもう一度解析する。
fn parse_click_probe(raw: &str) -> anyhow::Result<serde_json::Value> {
    let first = serde_json::from_str::<serde_json::Value>(raw.trim()).map_err(|error| {
        anyhow::anyhow!("click_element: could not parse coord JSON from probe {raw:?}: {error}")
    })?;
    match first {
        serde_json::Value::String(inner) => serde_json::from_str(&inner).map_err(|error| {
            anyhow::anyhow!(
                "click_element: could not parse inner coord JSON from probe {raw:?}: {error}"
            )
        }),
        other => Ok(other),
    }
}

// 【補足】JSON から必須の数値フィールドを取り出す。欠落・非数値・NaN/Infinity なら原文つきのエラーにする。
fn required_finite(value: &serde_json::Value, key: &str, raw: &str) -> anyhow::Result<f64> {
    value
        .get(key)
        .and_then(serde_json::Value::as_f64)
        .filter(|number| number.is_finite())
        .ok_or_else(|| {
            anyhow::anyhow!(
                "click_element: probe JSON missing/invalid required field '{key}' (raw: {raw:?})"
            )
        })
}
