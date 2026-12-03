//! Windows implementation of the cross-platform `PageBackend` trait.
//!
//! - `get_text` — find the Document UIA element under the active tab's web-
//!   content pane and read `TextPattern.DocumentRange.GetText(-1)`.  Falls
//!   back to the window-wide tree text if no Document control is present
//!   (e.g. Firefox in some configurations exposes the content under a
//!   different control type).
//! - `query_dom` — `FindAll(TreeScope_Subtree, condition)` rooted at the web
//!   Document.  Common CSS selectors map to UIA `ControlType` conditions
//!   (`a[href]` → `Hyperlink`, `button` → `Button`, `input[type=*]` →
//!   `Edit`, `h1`-`h6` → `Heading`, `li` → `ListItem`, etc.). `#id` /
//!   `.class` / `[role=*]` filter the matches after the fact by reading the
//!   element's `AutomationId` / IA2 attributes.  `[data-*]` is not
//!   reachable via UIA/IA2 — that path errors with a pointer at
//!   `execute_javascript`.
//! - `execute_javascript` — two-tier:
//!     1. **Bookmark-URL bypass** ([`super::page_bookmark::try_bookmark_exec`])
//!        — uses UIA `ValuePattern::SetValue` on the Edit-favorite dialog's
//!        URL field to install a `javascript:` bookmark, then UIA
//!        `InvokePattern::Invoke` on the favorites-bar item to run it.
//!        Result is read back from `document.title`.  Requires the
//!        favorites bar to be visible (sent Ctrl+Shift+B if not) and a
//!        pre-existing `cua-driver-eval` bookmark (creation flow is
//!        described in the docs; not yet automated end-to-end).  Zero
//!        config, no launch flag.
//!     2. **CDP fallback** — uses the shared `cua_driver_core::cdp` helper.
//!        Requires `--remote-debugging-port=N` and `CUA_DRIVER_CDP_PORT=N`.
//!        Returns an actionable error if neither path works.
//!
//! 共通の `PageBackend` トレイトの Windows 実装。
//!
//! - `get_text` は、アクティブなタブの Web コンテンツ領域の下で UIA の
//! Document 要素を見つけ、`TextPattern.DocumentRange.GetText(-1)` を読み取る。
//! Document コントロールがない場合は、ウィンドウ全体のツリーからテキストを得る。
//! 例えば Firefox の構成によっては、別の種類のコントロールの下にコンテンツがある。
//! - `query_dom` は Web ドキュメントを起点に `FindAll(TreeScope_Subtree, condition)` を
//! 実行する。一般的な CSS セレクターを UIA の `ControlType` の条件に対応付ける
//! （`a[href]` → `Hyperlink`、`button` → `Button`、`input[type=*]` → `Edit`、
//! `h1` ～ `h6` → `Heading`、`li` → `ListItem` など）。`#id`、`.class`、`[role=*]` は、
//! 要素の `AutomationId` や IA2 属性を読んで結果を後から絞り込む。UIA や IA2 から `[data-*]` は
//! 取得できないので、その場合は `execute_javascript` を案内してエラーを返す。
//! - `execute_javascript` は 2 段構え:
//!     1. **ブックマーク URL による迂回**（[`super::page_bookmark::try_bookmark_exec`]）。
//!        お気に入り編集ダイアログの URL 欄に UIA の `ValuePattern::SetValue` で `javascript:` の
//!        ブックマークを書き込み、お気に入りバーの項目を UIA の `InvokePattern::Invoke` で実行する。
//!        結果は `document.title` から読み戻す。お気に入りバーが表示されていること（非表示なら
//!        Ctrl+Shift+B を送る）と、既存の `cua-driver-eval` ブックマークが必要（作成手順はドキュメントに
//!        記載。端から端までの自動化はまだ）。設定不要で、起動フラグも要らない。
//!     2. **CDP によるフォールバック**。共通の `cua_driver_core::cdp` ヘルパーを使う。
//!        `--remote-debugging-port=N` と `CUA_DRIVER_CDP_PORT=N` が必要。
//!        どちらの経路も使えない場合は、対処方法を示すエラーを返す。

// 【補足】このファイルの役割: ブラウザーのページ（Web コンテンツ）を読む・操作する `page` ツールの
// Windows 用バックエンド。ツール定義そのものは cua_driver_core::page::PageTool（全 OS 共通）にあり、
// tools/impl_.rs のレジストリ構築処理で `PageTool::new(Arc::new(WindowsPageBackend::new()))` として組み込まれる。
// 方針: DOM へ直接アクセスする手段が無いため、
//   - 読み取り（get_text / query_dom）は Windows のアクセシビリティ API（UI Automation, UIA）で
//     ブラウザーが公開するアクセシビリティツリーを読む（ブラウザーの設定変更なしで動く）。
//   - JavaScript 実行は page_bookmark.rs のブックマーク方式 → だめなら CDP（Chrome DevTools Protocol）。
// UIA は COM（Windows のコンポーネント技術）の API で同期・ブロッキングなので、async 関数からは
// tokio::task::spawn_blocking で専用スレッドに逃がして呼ぶ（非同期ランタイムのスレッドを塞がないため）。
// 【注意: 実装との差異】上のモジュールドキュメントは「`.class` で後から絞り込む」「h1-h6 → Heading」と書くが、
// 実装の parse_selector() は `.class` をエラーにし、h1-h6 は UIA_HeaderControlTypeId（Header）に対応付けている。
// また `[role=*]` はタグが無いときに ControlType へ変換するだけで、IA2 属性による後絞り込みはしていない。

use async_trait::async_trait;
use cua_driver_core::page::{ClickElementResult, PageBackend};

use windows::core::Interface;
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationTextPattern,
    TreeScope_Subtree, UIA_ButtonControlTypeId, UIA_ComboBoxControlTypeId,
    UIA_ControlTypePropertyId, UIA_DocumentControlTypeId, UIA_EditControlTypeId,
    UIA_HeaderControlTypeId, UIA_HyperlinkControlTypeId, UIA_ImageControlTypeId,
    UIA_ListItemControlTypeId, UIA_NamePropertyId, UIA_PaneControlTypeId, UIA_TextControlTypeId,
    UIA_TextPatternId, UIA_ValueValuePropertyId, UIA_CONTROLTYPE_ID,
};

// 【補足】状態を持たないユニット構造体（フィールド無し）。PageBackend トレイト（Java のインターフェースに相当）を
// 実装するためだけの入れ物。
pub struct WindowsPageBackend;

impl WindowsPageBackend {
    pub fn new() -> Self {
        Self
    }
}

impl Default for WindowsPageBackend {
    fn default() -> Self {
        Self::new()
    }
}

// 【補足】#[async_trait] は、トレイトに async fn を書けるようにするマクロ（トレイトオブジェクト
// `dyn PageBackend` として使うため）。各メソッドの `_pid` のように先頭 `_` の引数は「未使用」を表す慣習。
#[async_trait]
impl PageBackend for WindowsPageBackend {
    // 【補足】ページ全文テキストの取得。window_id は HWND（ウィンドウハンドル）の数値。
    // spawn_blocking の戻り値は JoinHandle で、await すると Result<Result<String>> になるため、
    // 外側（スレッドの join 失敗）を map_err で変換し、`?` で内側の Result をそのまま返している。
    async fn get_text(&self, _pid: i32, window_id: u64) -> anyhow::Result<String> {
        let hwnd = window_id;
        tokio::task::spawn_blocking(move || unsafe { get_text_blocking(hwnd) })
            .await
            .map_err(|e| anyhow::anyhow!("join error: {e}"))?
    }

    // 【補足】CSS セレクター風の指定で要素一覧を返す（実体は UIA の FindAll）。
    // spawn_blocking のクロージャは 'static（借用を持ち込めない）なので、&str / &[String] を
    // to_owned() / to_vec() で所有権付きの値にコピーしてから move している。
    async fn query_dom(
        &self,
        _pid: i32,
        window_id: u64,
        css_selector: &str,
        attributes: &[String],
    ) -> anyhow::Result<String> {
        let hwnd = window_id;
        let selector = css_selector.to_owned();
        let attrs: Vec<String> = attributes.to_vec();
        tokio::task::spawn_blocking(move || unsafe { query_dom_blocking(hwnd, &selector, &attrs) })
            .await
            .map_err(|e| anyhow::anyhow!("join error: {e}"))?
    }

    async fn execute_javascript(
        &self,
        pid: i32,
        window_id: u64,
        javascript: &str,
    ) -> anyhow::Result<String> {
        // 1) Bookmark-based UIA exec — zero config, no launch flag needed.
        //    Requires that a `cua-driver-eval` bookmark exists in the
        //    Favorites bar (or that we can summon the bar and one already
        //    sits there).  Any failure (favorites bar hidden + Ctrl+Shift+B
        //    fails to summon, dialog drift, title-poll timeout) is logged
        //    and falls through to the CDP path.
        //
        // 日本語
        // 1) ブックマーク方式の UIA 実行。設定不要で、起動フラグも要らない。
        //    お気に入りバーに `cua-driver-eval` ブックマークが存在すること（またはバーを呼び出せて、
        //    そこにすでにあること）が必要。失敗した場合（お気に入りバーが非表示で Ctrl+Shift+B でも
        //    出せない、ダイアログの構造が想定と違う、タイトルのポーリングがタイムアウトする等）は
        //    ログに記録し、CDP の経路へ進む。
        // 【補足】page_bookmark 側は window_id を u32 で扱う旧仕様のため、u32 に収まらない値は
        // ブックマーク方式を試さずエラー扱いにして CDP へ回す。
        let bookmark_result = match u32::try_from(window_id) {
            Ok(window_id) => {
                super::page_bookmark::try_bookmark_exec(pid, window_id, javascript).await
            }
            Err(_) => Err(anyhow::anyhow!(
                "window_id {window_id} is outside the legacy bookmark transport's u32 range"
            )),
        };
        match bookmark_result {
            Ok(v) => {
                return Ok(format!("uia.bookmark_exec: {v}"));
            }
            Err(e) => tracing::debug!(
                target: "page.execute_javascript",
                "bookmark exec path failed: {e:?}; falling back to CDP"
            ),
        }

        // 2) CDP fallback.  Discover CDP port from env.  Extracting
        //    `--remote-debugging-port` from the process's command line is
        //    PEB-reading territory; the conventional env var is good
        //    enough for now and fails with an actionable message if
        //    neither path applies.
        //
        // 日本語
        // 2) CDP によるフォールバック。CDP のポート番号は環境変数から取得する。プロセスの
        //    コマンドラインから `--remote-debugging-port` を抜き出すには PEB（プロセス環境ブロック）を
        //    読む必要があり手間が大きいので、当面は慣例の環境変数で十分とし、どちらの経路も
        //    使えない場合は対処方法を示すメッセージで失敗させる。
        // 【補足】成功時の戻り値には "uia.bookmark_exec: " / "cdp.runtime.evaluate.user_gesture: " という
        // 経路を示す接頭辞が付く（click_element では strip_dispatch_prefix() で取り除く）。
        // evaluate の第 3 引数 true はユーザー操作扱い（user gesture）で実行する指定【推測】。
        let port: u16 = match std::env::var("CUA_DRIVER_CDP_PORT")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
        {
            Some(p) => p,
            None => anyhow::bail!(
                "Chromium's `execute_javascript` on Windows tried the bookmark-URL UIA \
                 bypass and the CDP fallback. The bookmark path failed (see debug logs); \
                 for the CDP path, relaunch the browser with `--remote-debugging-port=N` \
                 and export CUA_DRIVER_CDP_PORT=N before starting cua-driver. \
                 Alternatively, create a bookmark named `cua-driver-eval` (any URL — the \
                 driver overwrites it on first use) in the Favorites bar to enable the \
                 bookmark-URL bypass.  Or use `get_text` / `query_dom` for read-only access."
            ),
        };
        let result = cua_driver_core::cdp::evaluate(port, javascript, true).await?;
        Ok(format!("cdp.runtime.evaluate.user_gesture: {result}"))
    }

    // 【補足】CDP ポートや対象タブ（URL の部分一致）を明示した JavaScript 実行。どちらも未指定なら
    // 通常の execute_javascript（ブックマーク → CDP）に委ねる。指定がある場合は特定タブを狙う必要があるため
    // CDP 経路のみを使う（ブックマーク方式はアクティブなタブでしか実行できないため【推測】）。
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
            "targeted execute_javascript on Windows requires cdp_port or CUA_DRIVER_CDP_PORT"
        )
            })?;
        let result =
            cua_driver_core::cdp::evaluate_targeted(port, javascript, true, target_url_contains)
                .await?;
        Ok(format!("cdp.runtime.evaluate.user_gesture: {result}"))
    }

    async fn click_element(
        &self,
        pid: i32,
        window_id: u64,
        selector: &str,
    ) -> anyhow::Result<ClickElementResult> {
        // Two-step:
        //   (1) JS to derive element center + viewport screen position.
        //   (2) Animate cursor overlay to those screen coords + ClickPulse.
        //   (3) JS to fire element.click().
        //
        // Steps 1 and 3 reuse self.execute_javascript so they take the same
        // bookmark / CDP routing the agent already knows. Step 2 uses the
        // existing overlay primitives (pin + animate_cursor_to + ClickPulse).
        //
        // 日本語
        // 2 段階（実際は以下の 3 手順）:
        //   (1) JavaScript で要素の中心座標と、ビューポートの画面上の位置を求める。
        //   (2) カーソルのオーバーレイをその画面座標までアニメーションさせ、ClickPulse を表示する。
        //   (3) JavaScript で element.click() を発火する。
        //
        // 手順 1 と 3 は self.execute_javascript を再利用するので、エージェントが既に知っている
        // ブックマーク / CDP の経路をそのまま通る。手順 2 は既存のオーバーレイ用部品
        // （pin + animate_cursor_to + ClickPulse）を使う。
        // 【補足】実際のクリックは DOM の click() で行い、OS のマウス入力は使わない。オーバーレイの
        // カーソル移動は「エージェントがどこをクリックしたか」をユーザーに見せるための演出。
        // セレクターは JavaScript の文字列リテラルに埋め込むので、escape_js_string_literal() で
        // エスケープしてスクリプト注入（`'` で文字列を抜け出すこと）を防いでいる。

        let selector_js = escape_js_string_literal(selector);

        // Step 1 — query coords.
        // 手順1。座標を取得する。
        let probe_js = format!(
            "(function(){{\
                var el = document.querySelector('{selector_js}');\
                if (!el) throw new Error('element_not_found:{selector_js}');\
                var r = el.getBoundingClientRect();\
                return JSON.stringify({{\
                    vx: r.left + r.width/2,\
                    vy: r.top  + r.height/2,\
                    sx: window.screenX + (window.outerWidth - window.innerWidth)/2,\
                    sy: window.screenY + (window.outerHeight - window.innerHeight),\
                    dpr: window.devicePixelRatio || 1\
                }});\
            }})()"
        );
        let probe_raw = self.execute_javascript(pid, window_id, &probe_js).await?;
        let probe_json = strip_dispatch_prefix(&probe_raw);

        // The wrapper paths return the result JSON-stringified. The bookmark
        // wrapper wraps the user expression's return in JSON.stringify(),
        // and CDP's runtime.evaluate also serialises the JS return as a
        // JSON-string when it's not a primitive — either way the inner
        // string itself is JSON-encoded. We need to parse twice to get
        // the actual coord object.
        //
        // Crucially, the first parse can SUCCEED as a Value::String (when
        // the outer is a quoted JSON-string), so we can't rely on
        // `.or_else(|_| ...)` to trigger the second decode — that branch
        // only fires on a hard parse error. Inspect the parsed value and
        // re-decode when it's a String.
        // ラッパーは結果を JSON 文字列で返す。ブックマークのラッパーは式の戻り値を
        // JSON.stringify() に渡し、CDP の runtime.evaluate もプリミティブ以外の JavaScript の
        // 戻り値を JSON 文字列にする。どちらの経路でも内部文字列自体が JSON として
        // エンコードされるので、実際の座標オブジェクトを取り出すには2回解析する。
        //
        // 外側が引用符付きの JSON 文字列なら最初の解析は Value::String として成功する。
        // `.or_else(|_| ...)` の分岐に入るのは解析そのものが失敗した場合だけなので、
        // 2回目のデコードには使えない。解析後の値を調べ、String なら改めてデコードする。
        let parsed: serde_json::Value = {
            let first = serde_json::from_str::<serde_json::Value>(&probe_json).map_err(|e| {
                anyhow::anyhow!(
                    "click_element: could not parse coord JSON from probe (raw: {probe_raw:?}): {e}"
                )
            })?;
            match first {
                serde_json::Value::String(inner) => serde_json::from_str(&inner).map_err(|e| {
                    anyhow::anyhow!(
                        "click_element: inner JSON parse failed for double-encoded probe \
                         response (raw: {probe_raw:?}): {e}"
                    )
                })?,
                other => other,
            }
        };

        // Required-field validation. The previous version defaulted any
        // missing field to 0.0, which silently animated the visible cursor
        // to (0,0) AND still fired element.click() — the click would still
        // hit the DOM element correctly but the visual cursor would lie.
        // For a fast-fail loud-error contract, require all four screen-
        // coord inputs from the JS probe and reject anything missing/NaN.
        // `dpr` retains its 1.0 default because devicePixelRatio is
        // genuinely optional on the JS side (older webviews / unusual
        // contexts may not expose it).
        // 必須フィールドを検証する。以前は欠けたフィールドを 0.0 として扱ったため、表示上のカーソルを
        // 黙って (0,0) に移動した後で element.click() を実行していた。DOM 上では正しい要素を
        // クリックしていても、カーソルの位置が食い違う。エラーをその場で明示するため、JavaScript が
        // 取得する画面座標用の4つの値を必須とし、欠損や NaN を拒否する。古い WebView などに
        // は devicePixelRatio が存在しない場合もあるため、`dpr` の既定値は 1.0 のままとする。
        let require = |key: &str| -> Result<f64, anyhow::Error> {
            parsed
                .get(key)
                .and_then(|v| v.as_f64())
                .filter(|f| f.is_finite())
                .ok_or_else(|| {
                    anyhow::anyhow!(
                        "click_element: probe JSON missing/invalid required field '{key}' \
                     (raw: {probe_raw:?}). All four of vx/vy/sx/sy must be finite numbers."
                    )
                })
        };
        let vx = require("vx")?;
        let vy = require("vy")?;
        let sx = require("sx")?;
        let sy = require("sy")?;
        let dpr = parsed
            .get("dpr")
            .and_then(|v| v.as_f64())
            .filter(|f| f.is_finite() && *f > 0.0)
            .unwrap_or(1.0);

        // 【補足】画面座標 = ウィンドウ内側の左上（sx, sy）+ ビューポート内の CSS 座標 × デバイスピクセル比。
        // sx/sy は probe_js で「外枠と内側の幅の差の半分」「高さの差（ツールバー分）」を足して近似している。
        let screen_x = sx + vx * dpr;
        let screen_y = sy + vy * dpr;

        // Step 2 — drive the cursor overlay. Pin above the browser's root
        // HWND so the overlay sits at z+1 of the page, glide, click-pulse.
        // Inlined GA_ROOT lookup mirrors the helper in tools/impl_.rs but
        // keeps page.rs from depending on a private symbol there.
        // 手順2。カーソルのオーバーレイを動かす。ブラウザーのルート HWND の
        // すぐ上（ページの z+1）に固定し、カーソルを移動してクリックの波紋を
        // 表示する。GA_ROOT の取得は tools/impl_.rs 内のヘルパーと同じ処理を
        // ここで行い、page.rs から非公開のシンボルに依存せずに済むようにする。
        let hwnd = window_id as u64;
        {
            use windows::Win32::Foundation::HWND;
            use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GA_ROOT};
            let root = unsafe { GetAncestor(HWND(hwnd as *mut _), GA_ROOT) };
            let pin_wid = if !root.0.is_null() {
                root.0 as u64
            } else {
                hwnd
            };
            crate::overlay::send_command_default(cursor_overlay::OverlayCommand::PinAbove(pin_wid));
        }
        // The cross-platform `PageBackend::click_element` trait carries no
        // caller `session`, so this drives the seeded `"default"` cursor rather
        // than a per-session one. Threading session through the trait is a
        // separate cross-platform change (tracked as a follow-up).
        // 共通トレイトの `PageBackend::click_element` は呼び出し元の `session` を受け取らないため、
        // セッション別のカーソルではなく、事前に用意された `"default"` のカーソルを動かす。
        // トレイトにセッションを渡す変更は、各 OS に関係する別の作業として追跡している。
        crate::overlay::animate_cursor_to("default".to_owned(), screen_x, screen_y).await;
        crate::overlay::send_command_default(cursor_overlay::OverlayCommand::ClickPulse {
            x: screen_x,
            y: screen_y,
        });

        // Step 3 — fire the real click.
        // 手順3。実際にクリックする。
        let click_js = format!(
            "(function(){{\
                var el = document.querySelector('{selector_js}');\
                if (!el) throw new Error('element_not_found_on_click:{selector_js}');\
                el.click();\
                return 'clicked:{selector_js}';\
            }})()"
        );
        let _ = self.execute_javascript(pid, window_id, &click_js).await?;

        Ok(ClickElementResult {
            screen_x,
            screen_y,
            viewport_x: vx,
            viewport_y: vy,
            message: format!(
                "✅ click_element('{selector}') at screen ({screen_x:.0},{screen_y:.0}) on pid {pid}."
            ),
        })
    }
}

/// Escape `s` for safe interpolation inside a single-quoted JS string
/// literal. Backslash and apostrophe are the only characters that can
/// break out of `'...'` after the opening quote; newlines also confuse
/// the bookmark wrapper which strips them, so we replace with space.
///
/// 日本語
/// `s` を単一引用符で囲む JavaScript 文字列リテラル内へ安全に埋め込めるようにエスケープする。
/// 開き引用符の後で `'...'` から抜け出せるのはバックスラッシュとアポストロフィだけ。改行も
/// ブックマーク用ラッパーが取り除いてしまい混乱の元になるため、空白に置き換える。
fn escape_js_string_literal(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('\'', "\\'")
        .replace('\r', " ")
        .replace('\n', " ")
}

/// `execute_javascript` returns the raw JS result prefixed with the
/// dispatch route (e.g. `"uia.bookmark_exec: ..."`, `"cdp.runtime.evaluate.user_gesture: ..."`).
/// Strip that prefix so coord parsing sees the bare value.
///
/// 日本語
/// `execute_javascript` は、JavaScript の生の結果の前に配送経路を示す接頭辞
/// （例: `"uia.bookmark_exec: ..."`、`"cdp.runtime.evaluate.user_gesture: ..."`）を付けて返す。
/// 座標の解析が素の値だけを見るよう、その接頭辞を取り除く。
fn strip_dispatch_prefix(s: &str) -> String {
    for prefix in &["uia.bookmark_exec: ", "cdp.runtime.evaluate.user_gesture: "] {
        if let Some(rest) = s.strip_prefix(prefix) {
            return rest.to_owned();
        }
    }
    s.to_owned()
}

// ── implementation ────────────────────────────────────────────────────────
// ── 実装 ──
// （ここから下は、上のトレイト実装から呼ばれるブロッキング処理の本体）

// 【補足】get_text の本体（ブロッキング処理、spawn_blocking 内で実行）。取得の優先順位:
//   1. ウィンドウ配下の Document 要素の TextPattern（最も正確なページ本文）
//   2. Document が無ければルート要素の TextPattern
//   3. それも無ければ、全子孫の Name を連結（walk_text_blocking）
// `unsafe fn` は COM 呼び出しなど Rust のコンパイラが安全性を保証できない処理を含むことを示す。
unsafe fn get_text_blocking(hwnd: u64) -> anyhow::Result<String> {
    let (automation, root) = uia_root_for(hwnd)?;
    let document = find_document_descendant(&automation, &root)?;
    if let Some(doc) = document {
        text_pattern_dump(&doc)
    } else {
        // No Document control — try TextPattern on the root.
        // Document コントロールがなければルートの TextPattern を試す。
        match text_pattern_dump(&root) {
            Ok(s) => Ok(s),
            Err(_) => Ok(walk_text_blocking(&root)),
        }
    }
}

// 【補足】query_dom の本体。手順:
//   1. Document 要素（無ければウィンドウのルート）を検索の起点にする。
//   2. parse_selector() でセレクターを UIA の ControlType と ID フィルターに変換する。
//   3. FindAll(TreeScope_Subtree) で子孫を一括取得し、ID で後から絞り込む。
//   4. 各要素を `- ControlType "名前" [attr="値" ...]` 形式の 1 行にしてまとめて返す（LLM が読みやすいテキスト）。
unsafe fn query_dom_blocking(
    hwnd: u64,
    selector: &str,
    attributes: &[String],
) -> anyhow::Result<String> {
    let (automation, root) = uia_root_for(hwnd)?;
    let root_for_search = find_document_descendant(&automation, &root)?.unwrap_or(root);

    let parsed = parse_selector(selector)?;

    if parsed.is_data_attr {
        anyhow::bail!(
            "`[data-*]` selectors are not reachable via UIA/IA2 on Windows. \
             Use `execute_javascript` for full DOM access (requires the browser launched \
             with `--remote-debugging-port`)."
        );
    }

    // Build a UIA condition for the ControlType (if any) and FindAll.
    // ControlType があれば対応する UIA の条件を組み立て、FindAll を呼ぶ。
    let condition = match parsed.control_type {
        Some(ct) => automation.CreatePropertyCondition(UIA_ControlTypePropertyId, &ct.0.into())?,
        None => automation.CreateTrueCondition()?,
    };

    let matches = root_for_search.FindAll(TreeScope_Subtree, &condition)?;
    let count = matches.Length().unwrap_or(0);

    let mut formatted: Vec<String> = Vec::new();
    for i in 0..count {
        let elem = match matches.GetElement(i) {
            Ok(e) => e,
            Err(_) => continue,
        };

        // Post-filter by id/class. Skip elements that don't satisfy.
        // 後から ID またはクラスで絞り込み、条件に合わない要素を飛ばす。
        if !parsed.id_filter.is_empty() {
            let aid = read_string(&elem, |e| {
                e.CurrentAutomationId()
                    .map(|b| b.to_string())
                    .map_err(|e| e.into())
            });
            if aid.as_deref().unwrap_or_default() != parsed.id_filter {
                continue;
            }
        }

        let name = read_string(&elem, |e| {
            e.CurrentName().map(|b| b.to_string()).map_err(|e| e.into())
        })
        .unwrap_or_default();

        // attributes the caller asked for. We map a small set of well-known
        // CSS attribute names onto UIA properties.
        // 呼び出し元が求めた属性。よく使われる一部の CSS 属性名を UIA のプロパティに対応付ける。
        let mut attr_parts: Vec<String> = Vec::new();
        for a in attributes {
            let v = match a.as_str() {
                "name" => Some(name.clone()),
                "id" => read_string(&elem, |e| {
                    e.CurrentAutomationId()
                        .map(|b| b.to_string())
                        .map_err(|e| e.into())
                }),
                "value" => read_value_value(&elem),
                "href" => {
                    // No native UIA "href" — closest is the AccessibleValue
                    // for hyperlinks (Chromium populates this with the URL).
                    // UIA に「href」に直接対応するプロパティはない。ハイパーリンクの
                    // AccessibleValue が最も近く、Chromium はこの値に URL を設定する。
                    read_value_value(&elem)
                }
                "textContent" | "text" => Some(name.clone()),
                _ => None,
            };
            if let Some(v) = v {
                attr_parts.push(format!("{a}=\"{}\"", escape_attr(&v)));
            }
        }

        let ct = read_control_type(&elem).unwrap_or_else(|| "Unknown".to_owned());
        let line = if attr_parts.is_empty() {
            format!("- {ct} \"{}\"", escape_attr(&name))
        } else {
            format!(
                "- {ct} \"{}\" [{}]",
                escape_attr(&name),
                attr_parts.join(" ")
            )
        };
        formatted.push(line);
    }

    if formatted.is_empty() {
        Ok("No elements found.".to_owned())
    } else {
        Ok(formatted.join("\n"))
    }
}

// ── UIA helpers ───────────────────────────────────────────────────────────
// ── UIA のヘルパー ──

/// Initialise COM (best-effort) and resolve the UIA root element for `hwnd`.
///
/// 可能な範囲で COM を初期化し、`hwnd` の UIA ルート要素を取得する。
unsafe fn uia_root_for(hwnd: u64) -> anyhow::Result<(IUIAutomation, IUIAutomationElement)> {
    let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    let automation: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
        .map_err(|e| anyhow::anyhow!("UIA init failed: {e}"))?;
    let hwnd_win = HWND(hwnd as *mut _);
    let root = automation
        .ElementFromHandle(hwnd_win)
        .map_err(|e| anyhow::anyhow!("ElementFromHandle failed: {e}"))?;
    Ok((automation, root))
}

/// Find the first descendant Document control under `root`. The web view's
/// `Document` is the root of the rendered DOM in both Chromium and Firefox.
///
/// `root` 配下で最初の Document コントロールを探す。Chromium でも Firefox でも、
/// Web ビューの `Document` が描画された DOM のルートに当たる。
unsafe fn find_document_descendant(
    automation: &IUIAutomation,
    root: &IUIAutomationElement,
) -> anyhow::Result<Option<IUIAutomationElement>> {
    let doc_id: i32 = UIA_DocumentControlTypeId.0;
    let cond = automation.CreatePropertyCondition(UIA_ControlTypePropertyId, &doc_id.into())?;
    match root.FindFirst(TreeScope_Subtree, &cond) {
        Ok(elem) => Ok(Some(elem)),
        Err(_) => Ok(None),
    }
}

/// Try `TextPattern.DocumentRange.GetText(-1)` on `elem`. Returns an error if
/// the element does not support TextPattern.
///
/// `elem` に対して `TextPattern.DocumentRange.GetText(-1)` を
/// 試す。要素が TextPattern をサポートしない場合はエラーを返す。
unsafe fn text_pattern_dump(elem: &IUIAutomationElement) -> anyhow::Result<String> {
    let pattern_raw = elem
        .GetCurrentPattern(UIA_TextPatternId)
        .map_err(|e| anyhow::anyhow!("element does not support TextPattern: {e}"))?;
    let text_pattern: IUIAutomationTextPattern = pattern_raw
        .cast()
        .map_err(|e| anyhow::anyhow!("cast to IUIAutomationTextPattern failed: {e}"))?;
    let range = text_pattern
        .DocumentRange()
        .map_err(|e| anyhow::anyhow!("DocumentRange failed: {e}"))?;
    let bstr = range
        .GetText(-1)
        .map_err(|e| anyhow::anyhow!("GetText(-1) failed: {e}"))?;
    Ok(bstr.to_string())
}

/// Last-resort: concatenate Name properties of every descendant. Used when
/// no Document control is present and the root has no TextPattern (very
/// rare for Chromium/Firefox).
///
/// 最後の手段として、すべての子孫の Name プロパティを連結する。Document コントロールが
/// なく、ルートにも TextPattern がない場合に使う。Chromium と Firefox では極めてまれ。
unsafe fn walk_text_blocking(root: &IUIAutomationElement) -> String {
    let mut acc = String::new();
    if let Ok(name) = root.CurrentName() {
        let s = name.to_string();
        if !s.trim().is_empty() {
            acc.push_str(&s);
            acc.push('\n');
        }
    }
    if let Ok(children) = root.FindAll(
        TreeScope_Subtree,
        // Match every element with a non-empty name.
        // 名前が空でないすべての要素に一致させる。
        &match create_true_condition_or_fallback() {
            Some(c) => c,
            None => return acc,
        },
    ) {
        let count = children.Length().unwrap_or(0);
        for i in 0..count {
            if let Ok(c) = children.GetElement(i) {
                if let Ok(name) = c.CurrentName() {
                    let s = name.to_string();
                    if !s.trim().is_empty() {
                        acc.push_str(&s);
                        acc.push('\n');
                    }
                }
            }
        }
    }
    acc
}

// 【補足】「すべての要素に一致する」条件（TrueCondition）を作る。walk_text_blocking は automation を
// 引数で受け取らないため、ここで IUIAutomation を作り直している。失敗時は None。
// 【注意: 実装との差異】呼び出し側コメントは「名前が空でない要素に一致」とあるが、条件自体は全要素に一致し、
// 名前が空かどうかはループ内で判定している。
unsafe fn create_true_condition_or_fallback(
) -> Option<windows::Win32::UI::Accessibility::IUIAutomationCondition> {
    let automation: IUIAutomation =
        CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
    automation.CreateTrueCondition().ok()
}

// 【補足】文字列を読む小さなヘルパー。読み取り失敗と空文字列をどちらも None にまとめる。
unsafe fn read_string<F>(elem: &IUIAutomationElement, f: F) -> Option<String>
where
    F: FnOnce(&IUIAutomationElement) -> anyhow::Result<String>,
{
    let s = f(elem).ok()?;
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

unsafe fn read_control_type(elem: &IUIAutomationElement) -> Option<String> {
    // Match against the raw i32 value — using the `UIA_*ControlTypeId`
    // constants directly in a match arm triggers `non_upper_case_globals`.
    // i32 の生の値で照合する。match の分岐に `UIA_*ControlTypeId` 定数を
    // 直接使うと `non_upper_case_globals` の警告が出る。
    let ct = elem.CurrentControlType().ok()?;
    let name = if ct.0 == UIA_ButtonControlTypeId.0 {
        "Button"
    } else if ct.0 == UIA_HyperlinkControlTypeId.0 {
        "Hyperlink"
    } else if ct.0 == UIA_EditControlTypeId.0 {
        "Edit"
    } else if ct.0 == UIA_ListItemControlTypeId.0 {
        "ListItem"
    } else if ct.0 == UIA_ImageControlTypeId.0 {
        "Image"
    } else if ct.0 == UIA_TextControlTypeId.0 {
        "Text"
    } else if ct.0 == UIA_DocumentControlTypeId.0 {
        "Document"
    } else if ct.0 == UIA_PaneControlTypeId.0 {
        "Pane"
    } else if ct.0 == UIA_HeaderControlTypeId.0 {
        "Header"
    } else {
        return Some(format!("ControlType({})", ct.0));
    };
    Some(name.to_owned())
}

// 【補足】UIA の ValuePattern.Value プロパティ（入力欄の値、リンクの URL など）を読む。
// 戻り値は VARIANT（COM の「型タグ付きの値」。Java の Object に型情報を付けたようなもの）なので、
// 型タグ vt が BSTR（COM の文字列）のときだけ取り出す。
unsafe fn read_value_value(elem: &IUIAutomationElement) -> Option<String> {
    let v = elem
        .GetCurrentPropertyValue(UIA_ValueValuePropertyId)
        .ok()?;
    let raw = v.as_raw();
    if raw.Anonymous.Anonymous.vt != 8 {
        // VT_BSTR = 8 — anything else (empty, VT_EMPTY=0) means no value.
        // VT_BSTR は 8。空の値や VT_EMPTY=0 など、それ以外は値なしとして扱う。
        return None;
    }
    // Read the BSTR pointer; we don't free it (windows-rs handles VARIANT
    // lifetime on drop of `v`).
    // BSTR ポインターを読む。`v` の破棄時に windows-rs が
    // VARIANT の寿命を管理するので、ここでは解放しない。
    let bstr_ptr = raw.Anonymous.Anonymous.Anonymous.bstrVal;
    if bstr_ptr.is_null() {
        return None;
    }
    let bstr = windows::core::BSTR::from_raw(bstr_ptr);
    let s = bstr.to_string();
    // Don't double-free: hand the BSTR back to the VARIANT by leaking ours.
    // 二重解放を避けるため、こちらの BSTR を明示的に解放せず、所有権を VARIANT に戻す。
    std::mem::forget(bstr);
    Some(s)
}

// Avoid an unused-import warning when none of the secondary properties are
// actually read above.
// 上で補助プロパティを一つも読まなかった場合も、
// 未使用のインポート警告が出ないようにする。
#[allow(dead_code)]
const _UNUSED_NAME_PROP: UIA_PROPERTY_ID_T = UIA_NamePropertyId_VAL;

#[allow(non_camel_case_types)]
type UIA_PROPERTY_ID_T = windows::Win32::UI::Accessibility::UIA_PROPERTY_ID;
#[allow(non_upper_case_globals)]
const UIA_NamePropertyId_VAL: UIA_PROPERTY_ID_T = UIA_NamePropertyId;

// ── selector parsing ──────────────────────────────────────────────────────
// ── セレクターの解析 ──

// 【補足】parse_selector() の結果。
//   control_type: UIA の FindAll に使う要素種別（None なら全種別）
//   id_filter: `tag#id` の id 部分（AutomationId と照合する。空なら絞り込まない）
//   is_data_attr: `[data-*]` を含む（UIA では扱えないので query_dom_blocking がエラーにする）
struct ParsedSelector {
    control_type: Option<UIA_CONTROLTYPE_ID>,
    id_filter: String,
    is_data_attr: bool,
}

// 【補足】CSS セレクターのごく一部だけを解釈する簡易パーサー（子孫結合子や複数セレクターは非対応）。
// 例: "button" → Button、"input#q" → Edit かつ AutomationId == "q"、"[role=link]" → Hyperlink。
// 解釈できない指定は「全要素に一致」と誤解しないようエラーにする。
fn parse_selector(sel: &str) -> anyhow::Result<ParsedSelector> {
    let s = sel.trim();

    // Wildcard / empty → match-all, no post-filter.
    // ワイルドカードまたは空なら、後から絞り込まず全件に一致させる。
    if s.is_empty() || s == "*" {
        return Ok(ParsedSelector {
            control_type: None,
            id_filter: String::new(),
            is_data_attr: false,
        });
    }

    // Reject `[data-*]` immediately — not reachable via UIA.
    // `[data-*]` は UIA で取得できないため直ちに拒否する。
    if s.contains("[data-") {
        return Ok(ParsedSelector {
            control_type: None,
            id_filter: String::new(),
            is_data_attr: true,
        });
    }

    // Strip [attribute=value] suffix once we've consumed the tag.
    // タグを読み取ったら、後ろの [attribute=value] を取り除く。
    let (tag, rest) = match s.find('[') {
        Some(i) => (&s[..i], &s[i..]),
        None => (s, ""),
    };

    // ID suffix on tag (e.g. `div#foo`). `.class` is NOT supported — UIA's
    // `AutomationId` maps to HTML `id`, not to the class list. Supporting
    // class selectors would need an IA2 `attributes`-string parse (tracked
    // as a follow-up in the PR description).
    // タグ末尾の ID（例 `div#foo`）を扱う。`.class` には対応しない。UIA の `AutomationId` が
    // 対応するのは HTML の `id` で、クラス一覧ではない。クラスセレクターに対応するに
    // は IA2 の `attributes` 文字列を解析する必要があり、PR の説明で後続作業として追跡している。
    if tag.contains('.') {
        anyhow::bail!(
            "`.class` selectors are not supported by the Windows UIA backend. \
             Use a simple tag (a, button, input, textarea, h1-h6, img, li, p, \
             span, select), a `tag#id` selector, an `[attr=value]` selector \
             including `[role=…]`, or `execute_javascript` for full DOM access \
             (requires the browser launched with `--remote-debugging-port`)."
        );
    }
    let (tag_clean, id_filter) = match tag.find('#') {
        Some(i) => (&tag[..i], tag[i + 1..].to_owned()),
        None => (tag, String::new()),
    };

    let ct = control_type_for_tag(tag_clean);

    // For `[role=X]` selectors with no tag, try to map role → ControlType.
    // タグのない `[role=X]` セレクターでは、ロールに対応する ControlType を探す。
    let ct = if ct.is_none() && rest.starts_with("[role=") {
        let role = rest
            .trim_start_matches("[role=")
            .trim_end_matches(']')
            .trim_matches(|c: char| c == '"' || c == '\'');
        control_type_for_role(role)
    } else {
        ct
    };

    // After mapping, if we have neither a control_type nor an id_filter, the
    // selector wasn't understood — refuse so we don't dump the entire subtree
    // as a false-positive match.
    // 対応付けた後に control_type と id_filter が両方ともない場合は、セレクターを
    // 解釈できていない。サブツリー全体を一致したと誤って返すのを避けるため拒否する。
    if ct.is_none() && id_filter.is_empty() && tag_clean != "*" && !tag_clean.is_empty() {
        anyhow::bail!(
            "Selector '{sel}' is not supported by the Windows UIA backend. \
             Use a simple tag (a, button, input, textarea, h1-h6, img, li, p, \
             span, select), a `tag#id` selector, `[role=…]`, or \
             `execute_javascript` for full DOM access (requires the browser \
             launched with `--remote-debugging-port`)."
        );
    }

    Ok(ParsedSelector {
        control_type: ct,
        id_filter,
        is_data_attr: false,
    })
}

// 【補足】HTML タグ名 → UIA の ControlType。match の各分岐が値を返し、全体を Some(...) で包む。
// `return None` の分岐だけは Some に包まれず関数から直接抜ける（Rust の match は式として値を返せる）。
fn control_type_for_tag(tag: &str) -> Option<UIA_CONTROLTYPE_ID> {
    Some(match tag.to_ascii_lowercase().as_str() {
        "a" => UIA_HyperlinkControlTypeId,
        "button" => UIA_ButtonControlTypeId,
        "input" | "textarea" => UIA_EditControlTypeId,
        "select" => UIA_ComboBoxControlTypeId,
        "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => UIA_HeaderControlTypeId,
        "img" => UIA_ImageControlTypeId,
        "li" => UIA_ListItemControlTypeId,
        "p" | "span" => UIA_TextControlTypeId,
        "" | "*" => return None,
        _ => return None,
    })
}

// 【補足】ARIA の role 属性値 → UIA の ControlType。
fn control_type_for_role(role: &str) -> Option<UIA_CONTROLTYPE_ID> {
    Some(match role.to_ascii_lowercase().as_str() {
        "button" => UIA_ButtonControlTypeId,
        "link" => UIA_HyperlinkControlTypeId,
        "textbox" | "searchbox" => UIA_EditControlTypeId,
        "heading" => UIA_HeaderControlTypeId,
        "img" | "image" => UIA_ImageControlTypeId,
        "listitem" => UIA_ListItemControlTypeId,
        _ => return None,
    })
}

// 【補足】出力行の `"..."` 内に入れる値の二重引用符をエスケープする（行の形式が崩れないように）。
fn escape_attr(s: &str) -> String {
    s.replace('"', "\\\"")
}
