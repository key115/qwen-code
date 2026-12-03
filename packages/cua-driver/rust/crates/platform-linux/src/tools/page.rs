//! Linux implementation of the cross-platform `PageBackend` trait.
//!
//! Read paths use AT-SPI via the existing `walk_tree` infrastructure
//! (`crate::atspi`). `execute_javascript` calls the shared
//! `cua_driver_core::cdp` helper — Chromium/Electron must be launched with
//! `--remote-debugging-port=N` for that to succeed.
//!
//! 共通の `PageBackend` トレイトの Linux 実装。
//!
//! 読み取り系の処理は既存の `walk_tree` 基盤（`crate::atspi`）を通じて AT-SPI を使う。
//! `execute_javascript` は共通の `cua_driver_core::cdp` ヘルパーを呼ぶ。これを成功させるには、
//! Chromium/Electron を `--remote-debugging-port=N` 付きで起動しておく必要がある。

use async_trait::async_trait;
use cua_driver_core::page::PageBackend;

// 【補足】このファイルの役割: ブラウザ/Electron 画面の「ページ内容」を扱うツール
// （get_text、query_dom、execute_javascript）の Linux 版バックエンド。
// - 生成元: platform-linux/src/tools/impl_.rs が `super::page::LinuxPageBackend::new()` で作り、
//   ページ系ツールに渡す。
// - AT-SPI は Linux のアクセシビリティ API で、画面上の UI 要素をツリーとして取得できる。
//   DOM そのものではないため、取れるのは「ロール（link、push button など）と名前・値」程度。
// - DOM を直接扱いたい場合は CDP（Chrome DevTools Protocol）経由で JavaScript を実行する。
// - `#[async_trait]` は、Rust のトレイト（Java のインターフェースに相当）に async メソッドを
//   書けるようにするマクロ。

// 【補足】フィールドを持たない空の構造体。状態は持たず、メソッドの入れ物としてだけ使う。
pub struct LinuxPageBackend;

impl LinuxPageBackend {
    pub fn new() -> Self {
        Self
    }
}

impl Default for LinuxPageBackend {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl PageBackend for LinuxPageBackend {
    // 【補足】ウィンドウ内の可読テキストを返す。AT-SPI のツリー走査（walk_tree）は同期処理で
    // 時間がかかるため、`spawn_blocking` で専用スレッドに逃がし、tokio の非同期ワーカーを
    // 塞がないようにしている。`.await?` の `?` はエラーなら即 return する演算子。
    async fn get_text(&self, pid: i32, window_id: u64) -> anyhow::Result<String> {
        let pid_u = pid as u32;
        let xid = window_id;
        let result = tokio::task::spawn_blocking(move || crate::atspi::walk_tree(pid_u, xid, None))
            .await
            .map_err(|e| anyhow::anyhow!("AT-SPI walk task failed: {e}"))?;
        Ok(extract_text_from_markdown(&result.tree_markdown))
    }

    // 【補足】CSS セレクターに一致する要素を「- [番号] ロール "名前" = "値"」形式の行で返す。
    // 本物の DOM 検索ではなく、セレクターのタグ名を AT-SPI ロールに変換して絞り込む近似実装。
    // 例: `button` → ロール "push button" のノードだけを列挙する。
    // `[data-*]` のような属性セレクターや未対応タグはエラーにして、誤った結果を返さない。
    async fn query_dom(
        &self,
        pid: i32,
        window_id: u64,
        css_selector: &str,
        _attributes: &[String],
    ) -> anyhow::Result<String> {
        let pid_u = pid as u32;
        let xid = window_id;
        let selector = css_selector.to_owned();
        let result = tokio::task::spawn_blocking(move || crate::atspi::walk_tree(pid_u, xid, None))
            .await
            .map_err(|e| anyhow::anyhow!("AT-SPI walk task failed: {e}"))?;

        if selector.contains("[data-") {
            anyhow::bail!(
                "`[data-*]` selectors are not reachable via AT-SPI on Linux. \
                 Use `execute_javascript` for full DOM access (requires the browser \
                 launched with `--remote-debugging-port`)."
            );
        }

        let role = role_for_selector(&selector);
        let selector_is_wildcard = {
            let s = selector.trim();
            s.is_empty() || s == "*"
        };
        // `role_for_selector` collapses both "wildcard / match-all" AND
        // "unrecognised" into `None`. The first should keep every node; the
        // second should fail loudly so an agent doesn't get a misleading
        // dump of every element on the page when its `.foo` / `#bar` query
        // wasn't actually understood.
        // `role_for_selector` はワイルドカードによる全件一致と、解釈できないセレクターの両方で `None` を
        // 返す。前者では全ノードを残し、後者では明示的にエラーを返す。`.foo` や `#bar` を
        // 解釈できなかったのに、ページの全要素が検索結果としてエージェントに渡るのを防ぐ。
        if role.is_none() && !selector_is_wildcard {
            anyhow::bail!(
                "Selector '{selector}' is not supported by Linux AT-SPI role mapping. \
                 Use a simple tag selector (a, button, input, textarea, h1-h6, img, li, \
                 p, select, *), or `execute_javascript` for full DOM access (requires the \
                 browser launched with `--remote-debugging-port`)."
            );
        }
        let lines: Vec<String> = result
            .nodes
            .iter()
            .filter(|n| match role.as_deref() {
                Some(r) => n.role.eq_ignore_ascii_case(r),
                None => true, // safe now — only reached when selector is wildcard
                              // ここに到達するのはワイルドカードの場合だけなので、安全に全件を残せる。
            })
            .map(|n| {
                let name = n.name.as_deref().unwrap_or("");
                let value = n.value.as_deref().unwrap_or("");
                let index = n
                    .element_index
                    .map(|i| format!("[{i}] "))
                    .unwrap_or_default();
                if value.is_empty() {
                    format!("- {index}{} \"{}\"", n.role, name)
                } else {
                    format!("- {index}{} \"{}\" = \"{}\"", n.role, name, value)
                }
            })
            .collect();

        if lines.is_empty() {
            Ok("No elements found.".to_owned())
        } else {
            Ok(lines.join("\n"))
        }
    }

    // 【補足】環境変数 CUA_DRIVER_CDP_PORT で指定された CDP ポートに接続し、JavaScript を評価する。
    // ポートが未設定・数値でなければ、使い方を説明するエラーを返す。
    // `evaluate(..., true)` の第 3 引数は Promise の完了を待つかどうか（await_promise）。
    async fn execute_javascript(
        &self,
        _pid: i32,
        _window_id: u64,
        javascript: &str,
    ) -> anyhow::Result<String> {
        let port: u16 = match std::env::var("CUA_DRIVER_CDP_PORT")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
        {
            Some(p) => p,
            None => anyhow::bail!(
                "Chromium's `execute_javascript` on Linux requires the browser launched \
                 with `--remote-debugging-port=N`. Relaunch the browser with the flag and \
                 export CUA_DRIVER_CDP_PORT=N before starting cua-driver, or use \
                 `get_text` / `query_dom` for read-only access."
            ),
        };
        let result = cua_driver_core::cdp::evaluate(port, javascript, true).await?;
        Ok(format!("cdp.runtime.evaluate.user_gesture: {result}"))
    }

    // 【補足】CDP ポートや対象タブ（URL の部分一致）を明示して JavaScript を実行する版。
    // どちらも指定がなければ通常の execute_javascript と同じ。ポートは引数 → 環境変数の順で決める
    // （`or_else` はフォールバック、`ok_or_else` は Option を Result に変換してエラーにする）。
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
        let port = cdp_port
            .or_else(|| {
                std::env::var("CUA_DRIVER_CDP_PORT")
                    .ok()
                    .and_then(|value| value.parse::<u16>().ok())
            })
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "targeted execute_javascript on Linux requires cdp_port or CUA_DRIVER_CDP_PORT"
                )
            })?;
        let result =
            cua_driver_core::cdp::evaluate_targeted(port, javascript, true, target_url_contains)
                .await?;
        Ok(format!("cdp.runtime.evaluate.user_gesture: {result}"))
    }
}

/// Map common CSS selectors to AT-SPI role names. Returns `None` for `*` or
/// unrecognised selectors (caller treats `None` as "no role filter").
///
/// よく使われる CSS セレクターを AT-SPI のロール名に対応付ける。`*` または解釈できない
/// セレクターなら `None` を返す。呼び出し元は `None` をロールによる絞り込みなしとして扱う。
fn role_for_selector(sel: &str) -> Option<String> {
    let s = sel.trim();
    // Trim trailing [attr=...] or .class / #id qualifiers — we filter on
    // role only here (the macOS backend has richer JS-side filtering).
    // この処理が絞り込むのはロールだけなので、末尾の [attr=...]、.class、#id の
    // 修飾部分を取り除く。macOS バックエンドは JavaScript 側でより細かく絞り込める。
    let tag_end = s
        .find(|c: char| c == '[' || c == '.' || c == '#')
        .unwrap_or(s.len());
    let tag = &s[..tag_end];
    let role = match tag.to_ascii_lowercase().as_str() {
        "a" => "link",
        "button" => "push button",
        "input" | "textarea" => "entry",
        "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => "heading",
        "img" => "image",
        "li" => "list item",
        "p" => "paragraph",
        "select" => "combo box",
        "" | "*" => return None,
        _ => return None,
    };
    Some(role.to_owned())
}

/// Strip Markdown tree formatting and concatenate the human-readable text.
///
/// ツリー表示用の Markdown 書式を取り除き、読めるテキストをつなぎ合わせる。
fn extract_text_from_markdown(md: &str) -> String {
    md.lines()
        .map(|l| {
            // Strip leading indent + bullet markers `-` / `[N]` so the result
            // reads like flowing text.
            // 通常の文章として読めるよう、先頭の字下げと `-`、`[N]` の箇条書き記号を取り除く。
            let trimmed = l.trim_start();
            let trimmed = trimmed.trim_start_matches('-').trim_start();
            // Drop the `[N] ` element-index prefix.
            // 要素のインデックスを示す先頭の `[N] ` を除く。
            if let Some(rest) = trimmed.strip_prefix('[') {
                if let Some(end) = rest.find(']') {
                    return rest[end + 1..].trim_start().to_owned();
                }
            }
            trimmed.to_owned()
        })
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}
