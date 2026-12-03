//! Cross-platform `page` tool: browser JS execution, text extraction, and DOM querying.
//!
//! The tool itself (name, schema, action dispatch) lives here so every platform
//! gets the same MCP surface. Each platform crate supplies a `PageBackend` impl
//! that routes the read/write primitives to platform-native code:
//!
//! - **macOS** uses Apple Events for Chromium/Safari, CDP for Electron, and
//!   the AX tree as a WKWebView fallback. See
//!   `platform-macos/src/tools/page.rs`.
//! - **Windows** uses UIA TextPattern + FindAll for `get_text` / `query_dom`,
//!   and the shared CDP client (`crate::cdp`) for `execute_javascript`.
//! - **Linux** uses AT-SPI for read paths, CDP for JS exec.
//!
//! `enable_javascript_apple_events` is intentionally macOS-only; the default
//! trait impl returns "not supported on this platform" so non-macOS callers
//! get a clear error instead of a panic.
//!
//! プラットフォーム共通の `page` ツール。ブラウザーで
//! の JavaScript の実行、テキストの抽出、DOM の検索を扱う。
//!
//! どの OS でも同じ MCP インターフェースを使えるよう、ツールの名前、スキーマ、
//! アクションの振り分けをここにまとめる。読み書きを各 OS のネイティブコードに
//! 渡す `PageBackend` の実装は、各プラットフォームのクレートが提供する。
//!
//! - **macOS** は Chromium と Safari に Apple Events、Electron に CDP を使う。
//! WKWebView の代替手段には AX ツリーを使う。`platform-macos/src/tools/page.rs` を参照。
//! - **Windows** は `get_text` と `query_dom` に UIA の TextPattern と FindAll を
//! 使い、`execute_javascript` には共通の CDP クライアント（`crate::cdp`）を使う。
//! - **Linux** は読み取りに AT-SPI、JavaScript の実行に CDP を使う。
//!
//! `enable_javascript_apple_events` は意図的に macOS 専用としている。
//! ほかの OS でも理由が分かるよう、トレイトの既定実装はパニックを
//! 起こさず「このプラットフォームは未対応」というエラーを返す。

// 【補足】このファイルの役割:
// - 旧来（legacy）のブラウザー操作ツール `page` の、OS 共通部分（ツール定義・引数検証・振り分け）。
// - 実処理は PageBackend トレイト（Java の interface 相当）の実装に委譲する。実装は
//   platform-macos/src/tools/page.rs、platform-windows/src/tools/page.rs、
//   platform-linux/src/tools/page.rs にあり、各 OS のツール登録処理
//   （platform-*/src/tools/mod.rs や impl_.rs）で `PageTool::new(Arc::new(...))` として登録される。
// - 新しい型付きツール（get_browser_state / browser_*）が推奨で、こちらは互換用。
//   ページを書き換える操作（JS 実行・クリック・入力など）は既定で無効で、環境変数
//   CUA_DRIVER_ENABLE_LEGACY_PAGE_MUTATIONS を有効にしたときだけ使える。
// - `#[async_trait]` は「トレイトに async fn を書けるようにするマクロ」。

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;

use crate::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};

// 【補足】ページを書き換える旧来操作を許可するための環境変数名。デーモン起動時に読まれる。
const LEGACY_PAGE_MUTATIONS_ENV: &str = "CUA_DRIVER_ENABLE_LEGACY_PAGE_MUTATIONS";

// 【補足】環境変数が "1" / "true" / "yes" / "on"（大文字小文字・前後空白は無視）なら true。
fn env_flag_enabled(name: &str) -> bool {
    std::env::var(name).is_ok_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}

// 【補足】ページやブラウザー設定を変更しうる（＝既定で禁止する）アクションか。
// get_text / query_dom は読み取り専用なので含まれない。
fn is_mutating_action(action: &str) -> bool {
    matches!(
        action,
        "execute_javascript"
            | "click_element"
            | "insert_text"
            | "type_keystrokes"
            | "enable_javascript_apple_events"
    )
}

/// Result of a `click_element` call. The backend is responsible for driving
/// the cursor overlay before returning; `screen_x` / `screen_y` are reported
/// back to the caller for diagnostics + downstream chaining.
///
/// `click_element` の呼び出し結果。バックエンドはカーソルのオーバーレイを動かしてから処理を
/// 返す。呼び出し元は返された `screen_x` と `screen_y` を診断や後続の処理に利用できる。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClickElementResult {
    /// Screen-space x of the element center, after cursor animation landed.
    ///
    /// カーソルのアニメーションが終わった時点の、要素の中心の画面上の x 座標。
    pub screen_x: f64,
    /// Screen-space y of the element center.
    ///
    /// 要素の中心の画面上の y 座標。
    pub screen_y: f64,
    /// Viewport-space x (page-relative, before scroll offset compensation).
    ///
    /// ビューポート内の x 座標（ページを基準とし、スクロール量を補正する前の値）。
    pub viewport_x: f64,
    /// Viewport-space y.
    ///
    /// ビューポート内の y 座標。
    pub viewport_y: f64,
    /// Free-form message for the agent (e.g. "Clicked button.submit").
    ///
    /// エージェント向けの自由形式のメッセージ（例「Clicked button.submit」）。
    pub message: String,
}

/// Platform-specific backend for the `page` tool.
///
/// All methods take `(pid, window_id)` for consistency across actions.
/// `bundle_id` is resolved by the backend if needed (macOS uses it for
/// AppleScript routing; Windows/Linux ignore it).
///
/// `page` ツールのプラットフォーム固有バックエンド。
///
/// アクション間で統一するため、すべてのメソッドが `(pid, window_id)` を
/// 受け取る。必要な場合はバックエンドが `bundle_id` を解決する。
/// macOS は AppleScript の宛先の判定に使い、Windows と Linux は無視する。
#[async_trait]
pub trait PageBackend: Send + Sync {
    /// Returns the visible text of the page (rough analog of
    /// `document.body.innerText`).
    ///
    /// ページに表示されているテキストを返す。おおむね `document.body.innerText` に相当する。
    async fn get_text(&self, pid: i32, window_id: u64) -> anyhow::Result<String>;

    /// Find elements matching `css_selector` and return a formatted-text
    /// response (same human-readable shape macOS already emits).
    ///
    /// `css_selector` に一致する要素を探し、macOS がすでに返し
    /// ているものと同じ、人が読める形式に整えてテキストで返す。
    async fn query_dom(
        &self,
        pid: i32,
        window_id: u64,
        css_selector: &str,
        attributes: &[String],
    ) -> anyhow::Result<String>;

    /// Evaluate `javascript` against the page and return the stringified
    /// result. Backends without a JS path should return an actionable error.
    ///
    /// ページ上で `javascript` を評価し、結果を文字列にして返す。JavaScript の
    /// 実行手段を持たないバックエンドは、呼び出し元が対処できるエラーを返す。
    async fn execute_javascript(
        &self,
        pid: i32,
        window_id: u64,
        javascript: &str,
    ) -> anyhow::Result<String>;

    /// Evaluate `javascript` against an explicitly selected CDP page.
    ///
    /// Backends that do not expose per-page CDP routing keep their legacy
    /// behavior only when no explicit target was requested. A supplied port
    /// or URL hint must never be silently ignored.
    ///
    /// 明示的に選択された CDP のページ上で `javascript` を評価する。
    ///
    /// ページ別に CDP の宛先を選べないバックエンドで従来の動作を使えるのは、対象の
    /// 明示指定がない場合に限る。指定されたポートや URL のヒントを黙って無視してはならない。
    async fn execute_javascript_targeted(
        &self,
        pid: i32,
        window_id: u64,
        javascript: &str,
        cdp_port: Option<u16>,
        target_url_contains: Option<&str>,
    ) -> anyhow::Result<String> {
        if cdp_port.is_some() || target_url_contains.is_some() {
            anyhow::bail!(
                "targeted execute_javascript is not implemented on this platform's page backend"
            );
        }
        self.execute_javascript(pid, window_id, javascript).await
    }

    /// Whether this backend can execute JS at all.  False → the tool short-
    /// circuits with a "not supported here" error; true → the backend may
    /// still return an error at call time (e.g. CDP port not reachable).
    ///
    /// このバックエンドに JavaScript の実行手段があるかどうか。偽なら、
    /// ツールはこの環境では未対応というエラーを直ちに返す。真でも、CDP ポートに
    /// 到達できない場合などは、呼び出し時にバックエンドがエラーを返すことがある。
    fn supports_javascript(&self) -> bool {
        true
    }

    /// macOS-only: enable "Allow JavaScript from Apple Events" on the named
    /// browser bundle. Default impl returns an unsupported-platform error.
    ///
    /// macOS 専用。指定したバンドル ID のブラウザーで「Apple Events からの JavaScript を
    /// 許可」を有効にする。既定実装は「このプラットフォームは未対応」のエラーを返す。
    async fn enable_javascript_apple_events(&self, _bundle_id: &str) -> anyhow::Result<String> {
        anyhow::bail!(
            "enable_javascript_apple_events is only supported on macOS \
             (Chrome/Brave/Edge use Apple Events as the JS backend there)."
        )
    }

    /// Click an element identified by a CSS selector, animating the agent
    /// cursor to the element's on-screen center before firing the click.
    ///
    /// The backend is responsible for: (1) running JS to derive the
    /// element's screen coordinates; (2) driving the cursor overlay
    /// (`pin_above` + `animate_cursor_to` + `ClickPulse`); (3) firing
    /// `element.click()` via JS; (4) returning the coords for diagnostics.
    ///
    /// Default impl returns an actionable "not implemented" error so
    /// non-Windows backends keep compiling until they're wired up.
    ///
    /// CSS セレクターで特定した要素をクリックする。クリックする前に、画面上の
    /// 要素の中心までエージェントのカーソルをアニメーションで移動する。
    ///
    /// バックエンドは次の順で処理する。まず JavaScript で要素の画面座標を求め、
    /// カーソルのオーバーレイを `pin_above`、`animate_cursor_to`、`ClickPulse` で
    /// 動かす。次に JavaScript で `element.click()` を実行し、診断用に座標を返す。
    ///
    /// Windows 以外のバックエンドも接続処理ができるまでコンパイルできるよう、
    /// 既定実装は未実装であることと対処方法が分かるエラーを返す。
    async fn click_element(
        &self,
        _pid: i32,
        _window_id: u64,
        _selector: &str,
    ) -> anyhow::Result<ClickElementResult> {
        anyhow::bail!(
            "click_element is not yet implemented on this platform's page \
             backend. Use execute_javascript with `el.click()` directly \
             (no visible cursor animation)."
        )
    }

    /// Type `text` into whatever currently holds DOM focus, as a stream of
    /// real per-character keystroke events rather than a one-shot DOM write.
    ///
    /// This is the durable rung for rich-text contenteditable editors
    /// (Draft.js/Lexical/Slate-style composers) whose own state
    /// reconciliation can silently discard a synthetic `execCommand` or
    /// `innerText =` write on the next render — a keystroke stream is what
    /// those editors' own input pipeline actually observes. Plain
    /// `<input>`/`<textarea>` fields don't need this; `execute_javascript`
    /// with `el.value = ...` + a dispatched `input` event is cheaper there.
    ///
    /// Caller is responsible for focusing the target element first (e.g. a
    /// prior `click_element` or `execute_javascript` with `el.click()`).
    ///
    /// Default impl returns an actionable "not implemented" error so
    /// backends without a keystroke-capable path keep compiling.
    /// `cdp_port`, when given, is used directly instead of auto-discovering
    /// a port from `pid` — needed when auto-discovery can't confirm the
    /// port itself (e.g. a CDP endpoint opened via the browser's own
    /// "allow remote debugging" toggle on an already-running profile,
    /// rather than a launch-time flag; that endpoint may not answer the
    /// classic `/json` probe auto-discovery relies on).
    ///
    /// `target_url_contains`, when given, picks the browser tab whose URL
    /// contains this substring instead of whichever tab the backend finds
    /// first — needed on a multi-tab browser, since there's no built-in
    /// relationship between `window_id` and which tab a CDP call reaches.
    ///
    /// DOM で現在フォーカスを持つ対象に、`text` を一文字ずつ実際の
    /// キー入力イベントとして送る。DOM に一度で書き込む処理とは異なる。
    ///
    /// Draft.js、Lexical、Slate 系の contenteditable なリッチテキストエディターでは、
    /// 次の描画時に自身の状態と照合し、`execCommand` や `innerText =` による書き込みを
    /// 黙って破棄することがある。一文字ずつのキー入力ならエディター自身の入力処理が
    /// 受け取るため、書き込みが保持される。通常の `<input>` や `<textarea>` では不要で、
    /// `execute_javascript` で `el.value = ...` を設定し、`input` イベントを送る方が軽い。
    ///
    /// あらかじめ対象の要素にフォーカスを移すのは呼び出し元の責任。例えば、
    /// 先に `click_element` を呼ぶか、`execute_javascript` で `el.click()` を実行する。
    ///
    /// `target_url_contains` が指定された場合、その部分文字列を URL に
    /// 含むブラウザータブを選ぶ。複数タブがあるときに必要となる。バックエンドが最初に
    /// 見つけたタブと `window_id` には、CDP 呼び出し先を決める直接の対応関係がない。
    ///
    /// 【補足】上の英語のうち、既定実装と `cdp_port` の段落の訳:
    /// 既定実装は、キー入力の手段を持たないバックエンドもコンパイルできるよう、
    /// 対処方法の分かる「未実装」エラーを返す。`cdp_port` を指定すると、`pid` から
    /// ポートを自動検出せずにそのポートを直接使う。起動時のフラグではなく、ブラウザー自身の
    /// 「リモートデバッグを許可」設定で開いた CDP エンドポイントは、自動検出が頼る
    /// 従来の `/json` 問い合わせに応答しないことがあるため、この指定が必要になる。
    async fn type_keystrokes(
        &self,
        _pid: i32,
        _window_id: u64,
        _text: &str,
        _cdp_port: Option<u16>,
        _target_url_contains: Option<&str>,
    ) -> anyhow::Result<String> {
        anyhow::bail!(
            "type_keystrokes is not implemented on this platform's page \
             backend. Fall back to execute_javascript with \
             document.execCommand('insertText', ...) for plain inputs."
        )
    }

    /// Insert `text` at whatever currently holds DOM focus in a single
    /// operation — no synthesized key events, but (unlike a JS-level
    /// `execCommand`/`innerText =` write) it's a native input-pipeline
    /// operation the browser treats similarly to an IME composition commit,
    /// which rich-text editors already have to handle correctly. Cheaper
    /// than `type_keystrokes` and often durable enough on its own; escalate
    /// to `type_keystrokes` only if this rung's write still gets discarded
    /// or the editor needs to observe real keydown/keyup events.
    ///
    /// Caller is responsible for focusing the target element first.
    /// `cdp_port` — see `type_keystrokes`.
    ///
    /// Default impl returns an actionable "not implemented" error so
    /// backends without this path keep compiling.
    ///
    /// DOM でフォーカスを持つ対象に `text` を一度で挿入する。キーイベントの合成は
    /// 行わない。JavaScript の `execCommand` や `innerText =` による書き込みと
    /// 異なり、ブラウザーが IME の変換確定に近い入力として扱うネイティブ処理なので、
    /// リッチテキストエディターでも処理できる。`type_keystrokes` より軽く、これだけ
    /// で書き込みが保持されることも多い。それでも破棄される場合や、本物の keydown・
    /// keyup イベントをエディターが必要とする場合に限り、`type_keystrokes` に進む。
    ///
    /// 呼び出し元が先に対象の要素へフォーカスを移す。
    /// `cdp_port` については `type_keystrokes` を参照。
    ///
    /// この入力手段のないバックエンドもコンパイルできるよう、
    /// 既定実装は未実装であることと対処方法が分かるエラーを返す。
    async fn insert_text(
        &self,
        _pid: i32,
        _window_id: u64,
        _text: &str,
        _cdp_port: Option<u16>,
        _target_url_contains: Option<&str>,
    ) -> anyhow::Result<String> {
        anyhow::bail!(
            "insert_text is not implemented on this platform's page backend. \
             Fall back to execute_javascript with \
             document.execCommand('insertText', ...), or type_keystrokes."
        )
    }
}

/// The cross-platform `page` MCP tool.  Holds a backend trait object the
/// host platform constructs and passes in at registration time.
///
/// プラットフォーム共通の `page` MCP ツール。ホストのプラットフォームが
/// 生成し、ツールの登録時に渡すバックエンドのトレイトオブジェクトを保持する。
pub struct PageTool {
    backend: Arc<dyn PageBackend>,
    legacy_mutations_enabled: bool,
}

// 【補足】legacy_mutations_enabled は生成時に環境変数から 1 度だけ読む。
// そのため設定を変えたらデーモンの再起動が必要（ツール説明文にもその旨がある）。
// with_legacy_mutations はテスト専用（`#[cfg(test)]`）で、環境変数に依存せず切り替えるためのもの。
impl PageTool {
    pub fn new(backend: Arc<dyn PageBackend>) -> Self {
        Self {
            backend,
            legacy_mutations_enabled: env_flag_enabled(LEGACY_PAGE_MUTATIONS_ENV),
        }
    }

    #[cfg(test)]
    fn with_legacy_mutations(backend: Arc<dyn PageBackend>, enabled: bool) -> Self {
        Self {
            backend,
            legacy_mutations_enabled: enabled,
        }
    }
}

// 【補足】`page` ツールの定義（名前・説明文・入力 JSON Schema・性質フラグ）。
// OnceLock で初回呼び出し時に 1 度だけ作り、以降は同じ参照を返す。
// description はモデル（LLM）がツールの使い分けを判断する材料になるプロンプトの一部で、
// 「型付き browser_* ツールを優先」「書き換え操作は運用者の明示的な有効化が必要」
// 「insert_text → type_keystrokes の順に強い手段へ進む」などを伝えている。
// open_world: true は「外部の世界（ブラウザー上のページ）に作用しうる」ことを示す MCP のヒント。
fn def() -> &'static ToolDef {
    static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();
    DEF.get_or_init(|| ToolDef {
        name: "page".into(),
        description: "Legacy browser compatibility tool. Prefer get_browser_state and the \
            typed browser_* tools for exact targeting, endpoint ownership, and consent. \
            Read-only get_text and query_dom remain available by default. Mutating actions \
            require the daemon operator to set CUA_DRIVER_ENABLE_LEGACY_PAGE_MUTATIONS=1 before \
            daemon startup (restart the daemon after changing it); this escape hatch does not \
            provide the typed browser surface's exact binding or \
            existing-profile grant guarantees. Supports \
            Chrome, Brave, Edge, Safari (via AppleScript on macOS), Electron apps (via CDP), \
            Chromium/Firefox on Windows (via UIA for read; CDP for execute_javascript when \
            --remote-debugging-port is set), and WKWebView/Tauri/AT-SPI fallbacks.\n\n\
            Actions:\n\
            - execute_javascript: Run JS and return the result.\n\
            - get_text: Extract visible text from the page.\n\
            - query_dom: Find elements matching a CSS selector.\n\
            - click_element: Click a CSS-selected element AND animate the agent cursor \
              to its on-screen center first (so the user sees what the agent is doing). \
              Prefer over `execute_javascript('el.click()')` whenever you want visible \
              cursor feedback.\n\
            - insert_text: Insert `text` at whatever currently holds DOM focus in one \
              native operation (CDP Input.insertText) — no synthesized key events, but \
              more durable than a one-shot execute_javascript write since rich-text \
              editors already have to treat it like an IME commit. Try this before \
              type_keystrokes on a contenteditable that discarded an execute_javascript \
              write. Click/focus the target field first.\n\
            - type_keystrokes: Type `text` via real per-character keystroke events into \
              whatever currently holds DOM focus. Slower than insert_text but the most \
              durable rung — use it when insert_text also gets discarded, or the editor's \
              own keydown/keyup handlers need to see real keys. Click/focus the target \
              field first.\n\
            - enable_javascript_apple_events: macOS-only — patch the browser's \
              Preferences to allow JS from Apple Events (Chrome/Brave/Edge, requires user \
              confirmation and a browser restart).".into(),
        input_schema: serde_json::json!({
            "type": "object",
            // `pid` and `window_id` are required for every action except
            // `enable_javascript_apple_events` (which targets a browser by
            // bundle id, not a running process). Enforced per-action in
            // `invoke` rather than via the schema so the JSON-Schema-only
            // path still validates the common case.
            // `pid` と `window_id` は `enable_javascript_apple_events` 以外の全アクションに
            // 必要。例外となるアクションは、実行中のプロセスではなくバンドル ID で
            // ブラウザーを指定する。JSON Schema のみの経路でも通常のケースを検証できるよう、
            // 必須条件はスキーマではなく `invoke` 側でアクションごとに確認する。
            "required": ["action"],
            "properties": {
                "pid": { "type": "integer", "description": "Target process ID." },
                "window_id": { "type": "integer", "description": "Target window ID from list_windows." },
                "action": {
                    "type": "string",
                    "enum": ["execute_javascript", "get_text", "query_dom", "click_element", "insert_text", "type_keystrokes", "enable_javascript_apple_events"],
                    "description": "Action to perform."
                },
                "selector": {
                    "type": "string",
                    "description": "CSS selector for click_element (e.g. 'button.submit', '#login a')."
                },
                "text": {
                    "type": "string",
                    "description": "Text to insert or type. Required for insert_text and type_keystrokes. The target field must already have DOM focus (click/focus it first)."
                },
                "cdp_port": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 65535,
                    "description": "Optional, for execute_javascript/insert_text/type_keystrokes: use this exact CDP port instead of auto-discovering one from pid. Needed when the port was opened via the browser's own remote-debugging toggle rather than a launch-time flag, since that path may not answer the auto-discovery probe."
                },
                "target_url_contains": {
                    "type": "string",
                    "description": "Optional, for execute_javascript/insert_text/type_keystrokes: require exactly one browser tab whose URL contains this substring. Use this on a multi-tab browser — there's no built-in link between window_id and which tab a CDP call reaches."
                },
                "javascript": {
                    "type": "string",
                    "description": "JavaScript to execute. Required for execute_javascript."
                },
                "css_selector": {
                    "type": "string",
                    "description": "CSS selector for query_dom (e.g. 'a', 'button', 'input', 'h1'-'h6', 'p', 'img', 'select', '*')."
                },
                "attributes": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Element attributes to include in query_dom results."
                },
                "bundle_id": {
                    "type": "string",
                    "description": "Bundle ID of the browser. Required for enable_javascript_apple_events (macOS only)."
                },
                "user_has_confirmed_enabling": {
                    "type": "boolean",
                    "description": "Must be true to proceed with enable_javascript_apple_events. \
                        This will quit and relaunch the browser."
                }
            },
            "additionalProperties": false
        }),
        read_only: false,
        destructive: false,
        idempotent: false,
        open_world: true,
    })
}

#[async_trait]
impl Tool for PageTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    // 【補足】ツール実行の入口。処理の流れ:
    // 1. action を取り出す（無ければエラー）。
    // 2. 書き換え系アクションで、運用者が有効化していなければ即エラー（バックエンドは呼ばない）。
    // 3. enable_javascript_apple_events 以外は pid / window_id を検証して取り出す。
    // 4. action ごとに必要な引数を検証し、PageBackend の対応メソッドへ委譲する。
    // 5. 結果を ToolResult（成功テキスト / エラー）に変換して返す。
    // エラーは Rust の Result で上位へ投げず、ToolResult::error として MCP クライアントへ返す。
    async fn invoke(&self, args: Value) -> ToolResult {
        let action = match args.get("action").and_then(|v| v.as_str()) {
            Some(v) => v.to_owned(),
            None => return ToolResult::error("Missing required parameter: action"),
        };

        if is_mutating_action(&action) && !self.legacy_mutations_enabled {
            return ToolResult::error(format!(
                "legacy page mutation {action:?} is disabled by default because it does not use \
                 the typed browser surface's exact endpoint and consent checks; use \
                 get_browser_state plus browser_* tools, or have the daemon operator explicitly \
                 set {LEGACY_PAGE_MUTATIONS_ENV}=1 for temporary compatibility"
            ));
        }

        // `pid` / `window_id` are resolved per-action: every action except
        // `enable_javascript_apple_events` needs both. We resolve once here
        // so each arm can `?` on the Result and we get matching error text.
        // PID narrowing uses `TryFrom` so out-of-range JSON numbers fail
        // instead of silently truncating. Window IDs remain u64 because
        // native Wayland accessibility providers can legitimately exceed u32.
        // `pid` と `window_id` をアクションごとに解決する。`enable_javascript_apple_events` を
        // 除いて両方とも必要。ここで一度だけ解決しておけば、各分岐は Result に `?` を使え、
        // エラー文も揃う。PID の変換には `TryFrom` を使い、範囲外の JSON 数値を黙って切り捨てずに
        // エラーとする。Wayland のネイティブなアクセシビリティープロバイダーは u32 を
        // 超える ID も正規に使えるため、ウィンドウ ID は u64 のままとする。
        let resolve_pid = |args: &Value| -> Result<i32, String> {
            let raw = args
                .get("pid")
                .and_then(|v| v.as_i64())
                .ok_or_else(|| "Missing required parameter: pid".to_owned())?;
            i32::try_from(raw).map_err(|_| format!("Invalid parameter: pid {raw} out of i32 range"))
        };
        let resolve_window_id = |args: &Value| -> Result<u64, String> {
            args.get("window_id")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing required parameter: window_id".to_owned())
        };

        let (pid, window_id) = if action == "enable_javascript_apple_events" {
            (0i32, 0u64) // unused （使わない値）
                         // 未使用。
        } else {
            let pid = match resolve_pid(&args) {
                Ok(v) => v,
                Err(e) => return ToolResult::error(e),
            };
            let window_id = match resolve_window_id(&args) {
                Ok(v) => v,
                Err(e) => return ToolResult::error(e),
            };
            (pid, window_id)
        };

        match action.as_str() {
            // 【補足】ブラウザーを終了・再起動させる操作なので、ユーザーの確認済みフラグ
            // （user_has_confirmed_enabling=true）が無ければ実行しない。
            "enable_javascript_apple_events" => {
                let confirmed = args
                    .get("user_has_confirmed_enabling")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if !confirmed {
                    return ToolResult::error(
                        "Set user_has_confirmed_enabling=true to proceed. \
                         This will quit and relaunch the browser.",
                    );
                }
                let bid = match args.get("bundle_id").and_then(|v| v.as_str()) {
                    Some(s) if !s.is_empty() => s.to_owned(),
                    _ => {
                        return ToolResult::error(
                            "bundle_id is required for enable_javascript_apple_events",
                        )
                    }
                };
                match self.backend.enable_javascript_apple_events(&bid).await {
                    Ok(msg) => ToolResult::text(msg),
                    Err(e) => ToolResult::error(format!("{e}")),
                }
            }

            // 【補足】cdp_port / target_url_contains が指定されたら、そのページを狙って実行する。
            // 対応しないバックエンドは既定実装で明示的なエラーになる（指定を黙って無視しない）。
            "execute_javascript" => {
                if !self.backend.supports_javascript() {
                    return ToolResult::error(
                        "execute_javascript is not supported by this platform's page backend. \
                         Use get_text or query_dom for read-only access.",
                    );
                }
                let js = match args.get("javascript").and_then(|v| v.as_str()) {
                    Some(v) => v.to_owned(),
                    None => return ToolResult::error("Missing required parameter: javascript"),
                };
                let cdp_port = match optional_cdp_port(&args) {
                    Ok(value) => value,
                    Err(error) => return ToolResult::error(error),
                };
                let target_url_contains = args.get("target_url_contains").and_then(|v| v.as_str());
                match self
                    .backend
                    .execute_javascript_targeted(pid, window_id, &js, cdp_port, target_url_contains)
                    .await
                {
                    Ok(result) => ToolResult::text(result),
                    Err(e) => ToolResult::error(format!("{e}")),
                }
            }

            "get_text" => match self.backend.get_text(pid, window_id).await {
                Ok(text) => ToolResult::text(text),
                Err(e) => ToolResult::error(format!("Page text extraction failed: {e}")),
            },

            "click_element" => {
                // Trim before emptiness check so whitespace-only selectors
                // fail fast at the input boundary rather than blowing up
                // inside the backend's JS payload (`querySelector("   ")`
                // returns null and the error there is much less specific).
                // 空かどうかの判定前に前後の空白を取り除き、空白だけのセレクターは
                // 入力時点で拒否する。バックエンドの JavaScript まで渡すと
                // `querySelector("   ")` が null を返し、エラーの原因が分かりにくくなる。
                let selector =
                    match args.get("selector").and_then(|v| v.as_str()).map(str::trim) {
                        Some(s) if !s.is_empty() => s.to_owned(),
                        _ => return ToolResult::error(
                            "Missing required parameter: selector (CSS selector for click_element)",
                        ),
                    };
                match self.backend.click_element(pid, window_id, &selector).await {
                    Ok(res) => {
                        let structured = serde_json::json!({
                            "screen_x":   res.screen_x,
                            "screen_y":   res.screen_y,
                            "viewport_x": res.viewport_x,
                            "viewport_y": res.viewport_y,
                            "selector":   selector,
                        });
                        ToolResult::text(res.message).with_structured(structured)
                    }
                    Err(e) => ToolResult::error(format!("click_element failed: {e}")),
                }
            }

            "insert_text" => {
                let text = match args.get("text").and_then(|v| v.as_str()) {
                    Some(v) => v.to_owned(),
                    None => return ToolResult::error("Missing required parameter: text"),
                };
                let cdp_port = match optional_cdp_port(&args) {
                    Ok(value) => value,
                    Err(error) => return ToolResult::error(error),
                };
                let target_url_contains = args.get("target_url_contains").and_then(|v| v.as_str());
                match self
                    .backend
                    .insert_text(pid, window_id, &text, cdp_port, target_url_contains)
                    .await
                {
                    Ok(msg) => ToolResult::text(msg),
                    Err(e) => ToolResult::error(format!("insert_text failed: {e}")),
                }
            }

            "type_keystrokes" => {
                let text = match args.get("text").and_then(|v| v.as_str()) {
                    Some(v) => v.to_owned(),
                    None => return ToolResult::error("Missing required parameter: text"),
                };
                let cdp_port = match optional_cdp_port(&args) {
                    Ok(value) => value,
                    Err(error) => return ToolResult::error(error),
                };
                let target_url_contains = args.get("target_url_contains").and_then(|v| v.as_str());
                match self
                    .backend
                    .type_keystrokes(pid, window_id, &text, cdp_port, target_url_contains)
                    .await
                {
                    Ok(msg) => ToolResult::text(msg),
                    Err(e) => ToolResult::error(format!("type_keystrokes failed: {e}")),
                }
            }

            // 【補足】css_selector 省略時は "*"（全要素）、attributes 省略時は空リスト。
            // 配列中の文字列以外の要素は黙って捨てる（filter_map）。
            "query_dom" => {
                let selector = args
                    .get("css_selector")
                    .and_then(|v| v.as_str())
                    .unwrap_or("*")
                    .to_owned();
                let attributes: Vec<String> = args
                    .get("attributes")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(str::to_owned))
                            .collect()
                    })
                    .unwrap_or_default();
                match self
                    .backend
                    .query_dom(pid, window_id, &selector, &attributes)
                    .await
                {
                    Ok(text) => ToolResult::text(text),
                    Err(e) => ToolResult::error(format!("DOM query failed: {e}")),
                }
            }

            other => ToolResult::error(format!("Unknown action: {other}")),
        }
    }
}

// 【補足】任意引数 cdp_port の検証。未指定なら Ok(None)。整数でない、0、65535 超
// （u16 に収まらない）はエラーにして、バックエンドへ不正なポートを渡さない。
fn optional_cdp_port(args: &Value) -> Result<Option<u16>, String> {
    let Some(value) = args.get("cdp_port") else {
        return Ok(None);
    };
    let raw = value.as_u64().ok_or_else(|| {
        "Invalid parameter: cdp_port must be an integer from 1 to 65535".to_owned()
    })?;
    let port = u16::try_from(raw)
        .ok()
        .filter(|port| *port > 0)
        .ok_or_else(|| format!("Invalid parameter: cdp_port {raw} outside 1..=65535"))?;
    Ok(Some(port))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    // 【補足】モックのバックエンド。execute_javascript_targeted に渡された引数を記録するだけで、
    // 実際のブラウザーには触れない。対象指定なしの execute_javascript が呼ばれたら
    // エラーにして、「対象指定付きの経路が使われていること」を検出できるようにしている。
    type TargetedCall = (i32, u64, String, Option<u16>, Option<String>);

    #[derive(Default)]
    struct RecordingBackend {
        targeted: Mutex<Option<TargetedCall>>,
    }

    #[async_trait]
    impl PageBackend for RecordingBackend {
        async fn get_text(&self, _pid: i32, _window_id: u64) -> anyhow::Result<String> {
            Ok(String::new())
        }

        async fn query_dom(
            &self,
            _pid: i32,
            _window_id: u64,
            _css_selector: &str,
            _attributes: &[String],
        ) -> anyhow::Result<String> {
            Ok(String::new())
        }

        async fn execute_javascript(
            &self,
            _pid: i32,
            _window_id: u64,
            _javascript: &str,
        ) -> anyhow::Result<String> {
            anyhow::bail!("untargeted execute must not be used")
        }

        async fn execute_javascript_targeted(
            &self,
            pid: i32,
            window_id: u64,
            javascript: &str,
            cdp_port: Option<u16>,
            target_url_contains: Option<&str>,
        ) -> anyhow::Result<String> {
            *self.targeted.lock().unwrap() = Some((
                pid,
                window_id,
                javascript.to_owned(),
                cdp_port,
                target_url_contains.map(str::to_owned),
            ));
            Ok("targeted".to_owned())
        }
    }

    // 【補足】cdp_port と target_url_contains がそのままバックエンドに渡ること、および
    // u32 の範囲を超えるウィンドウ ID（Wayland で起こりうる）も切り捨てられずに渡ることを確認。
    #[tokio::test]
    async fn execute_javascript_forwards_explicit_page_target() {
        let backend = Arc::new(RecordingBackend::default());
        let tool = PageTool::with_legacy_mutations(backend.clone(), true);
        let synthetic_wayland_window_id = u64::from(u32::MAX) + 0x1234;

        let result = tool
            .invoke(serde_json::json!({
                "pid": 42,
                "window_id": synthetic_wayland_window_id,
                "action": "execute_javascript",
                "javascript": "document.title",
                "cdp_port": 9333,
                "target_url_contains": "#window-b"
            }))
            .await;

        assert!(result.is_error.is_none());
        assert_eq!(
            *backend.targeted.lock().unwrap(),
            Some((
                42,
                synthetic_wayland_window_id,
                "document.title".to_owned(),
                Some(9333),
                Some("#window-b".to_owned()),
            ))
        );
    }

    // 【補足】入力スキーマが cdp_port の範囲（1〜65535）と、target_url_contains の
    // 「一致するタブがちょうど 1 つ」という条件をモデルに伝えていることを確認。
    #[test]
    fn schema_advertises_targeted_execute_javascript() {
        let schema = &def().input_schema["properties"];
        assert_eq!(schema["cdp_port"]["minimum"], 1);
        assert_eq!(schema["cdp_port"]["maximum"], 65535);
        assert!(schema["cdp_port"]["description"]
            .as_str()
            .unwrap()
            .contains("execute_javascript"));
        assert!(schema["target_url_contains"]["description"]
            .as_str()
            .unwrap()
            .contains("exactly one"));
    }

    // 【補足】運用者が有効化していない場合、書き換え系 5 アクションすべてがエラーになり、
    // エラー文に有効化用の環境変数名が含まれ、バックエンドが一切呼ばれないことを確認。
    #[tokio::test]
    async fn every_legacy_mutation_refuses_without_operator_opt_in() {
        let backend = Arc::new(RecordingBackend::default());
        let tool = PageTool::with_legacy_mutations(backend.clone(), false);

        for action in [
            "execute_javascript",
            "click_element",
            "insert_text",
            "type_keystrokes",
            "enable_javascript_apple_events",
        ] {
            let result = tool.invoke(serde_json::json!({ "action": action })).await;
            assert_eq!(result.is_error, Some(true), "{action}");
            assert!(
                serde_json::to_string(&result)
                    .unwrap()
                    .contains(LEGACY_PAGE_MUTATIONS_ENV),
                "{action}"
            );
        }
        assert!(backend.targeted.lock().unwrap().is_none());
        assert!(def().open_world);
    }

    // 【補足】範囲外の cdp_port（65536）はバックエンドへ渡す前に拒否されることを確認。
    #[tokio::test]
    async fn rejects_out_of_range_cdp_port_before_dispatch() {
        let backend = Arc::new(RecordingBackend::default());
        let tool = PageTool::with_legacy_mutations(backend.clone(), true);

        let result = tool
            .invoke(serde_json::json!({
                "pid": 42,
                "window_id": 7,
                "action": "execute_javascript",
                "javascript": "document.title",
                "cdp_port": 65536
            }))
            .await;

        assert_eq!(result.is_error, Some(true));
        assert!(backend.targeted.lock().unwrap().is_none());
    }
}
