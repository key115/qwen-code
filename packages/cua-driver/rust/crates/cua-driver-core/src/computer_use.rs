use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use serde_json::{json, Value};

use crate::protocol::{Content, ToolResult};
use crate::tool::{DispatchSessionIdentity, Tool, ToolDef, ToolRegistry};

// 【補足】このファイルの役割:
// 「Computer Use」形式の高水準 API（アプリ名で操作対象を指定し、get_app で取得した短い要素 ID で
// クリック等を行う）を、ドライバー既存の低水準ネイティブツール（list_apps, list_windows,
// get_window_state, click など、pid / window_id / element_token を直接指定するもの）へ変換する層。
// 呼び出し元: crates/cua-driver-core/src/tool.rs の ToolRegistry。enable_computer_use() で
// ComputerUseRuntime を作り、ツール呼び出しが「アプリ向け呼び出し」と判定されると
// ComputerUseRuntime::invoke() に回す。
// 主な処理の流れ（アプリ指定の場合、invoke_inner()）:
// 1. 引数をツール仕様（JSON Schema）で検証する（validate）。
// 2. list_apps でアプリ一覧を取り、"app" 指定に一致するアプリを 1 つに絞る（resolve_app）。
// 3. セッション×アプリごとの状態（AppState）を取り出し、対象ウィンドウを選ぶ。
// 4. 観測系（get_app / get_ax_state / get_screenshot 等）なら get_window_state を呼び、
//    ネイティブ要素番号を短い連番 ID に振り直して表示し、ID → element_token の対応を保存する。
// 5. 操作系（click 等）なら、ID から token を引いてネイティブツールを呼ぶ（act）。
// scope:"desktop" の場合は desktop() で画面全体のスクリーンショット座標を実座標へ変換して操作する。
// エラーはすべて computer_use_error 形式（code / reason / sent）で返す。sent は
// 「OS へ入力を送ってしまったか」を表し、エージェントが再試行してよいかの判断材料になる。

// 【補足】モデル（LLM）へ渡す画像 1 枚の上限サイズ（4MB）。これを超える PNG は JPEG に再圧縮する。
const MAX_MODEL_IMAGE_BYTES: usize = 4 * 1024 * 1024;

// 【補足】Computer Use 用ツールのうち、そのプラットフォームにネイティブ実装が無いものを
// ツール一覧に載せるための「プレースホルダー」。tool.rs の enable_computer_use() で登録される。
// 実際のアプリ向け呼び出しは ComputerUseRuntime が処理するので、この invoke() に直接
// 到達した場合は unsupported_on_platform を返す。`struct Entry(ToolDef)` はフィールド 1 つの
// タプル構造体で、`self.0` で中身にアクセスする。
pub(crate) struct Entry(ToolDef);

impl Entry {
    pub(crate) fn new(spec: cua_driver_contract::computer_use::ComputerUseTool) -> Self {
        Self(ToolDef {
            name: spec.name.into(),
            description: spec.description.into(),
            input_schema: spec.input_schema,
            read_only: spec.read_only,
            destructive: false,
            idempotent: spec.read_only,
            open_world: !spec.read_only,
        })
    }
}

#[async_trait::async_trait]
impl Tool for Entry {
    fn def(&self) -> &ToolDef {
        &self.0
    }
    async fn invoke(&self, _args: Value) -> ToolResult {
        error(
            "unsupported_on_platform",
            "This app operation has no native implementation on this platform.",
            false,
        )
    }
}

// 【補足】Computer Use の状態を保持するランタイム。
// - apps: (セッション識別, アプリ識別子) → AppState。別セッション（トランスポート）同士で
//   要素 ID が混ざらないようにセッション単位で分ける。
// - desktops: セッション → 最後に取得したデスクトップのスクリーンショットの寸法（DesktopFrame）。
// 外側の std::sync::Mutex は HashMap の出し入れだけに使い、各エントリは tokio::sync::Mutex
// （await を挟んで保持できる非同期ロック）で包む。同じアプリへの操作が並行しても順番に処理される。
#[derive(Default)]
pub(crate) struct ComputerUseRuntime {
    apps: Mutex<HashMap<(DispatchSessionIdentity, String), Arc<tokio::sync::Mutex<AppState>>>>,
    desktops:
        Mutex<HashMap<DispatchSessionIdentity, Arc<tokio::sync::Mutex<Option<DesktopFrame>>>>>,
}

// 【補足】デスクトップのスクリーンショットの寸法情報。
// - image: スクリーンショット画像のピクセル幅・高さ（例: Retina なら 2000x1000）。
// - screen: OS の画面座標系の幅・高さ（例: 1000x500 ポイント）。
// - scale: 表示倍率（例: 2.0）。
// エージェントは画像上の座標で指示するので、map() で画面座標に換算する。
#[derive(Clone, Copy)]
struct DesktopFrame {
    image: [f64; 2],
    screen: [f64; 2],
    scale: f64,
}

impl DesktopFrame {
    fn from_capture(value: &Value) -> Option<Self> {
        let frame = Self {
            image: [
                value["screenshot_width"].as_f64()?,
                value["screenshot_height"].as_f64()?,
            ],
            screen: [
                value["screen_width"].as_f64()?,
                value["screen_height"].as_f64()?,
            ],
            scale: value["scale_factor"].as_f64().unwrap_or(1.0),
        };
        let valid = frame
            .image
            .iter()
            .chain(frame.screen.iter())
            .chain([&frame.scale])
            .all(|n| n.is_finite() && *n > 0.0);
        valid.then_some(frame)
    }
    // 【補足】input 内の x/y（キー名は引数で指定。drag なら from_x/from_y 等）を、画像座標から
    // 画面座標へ書き換える。例: image 幅 2000・screen 幅 1000 なら x=1500 → 750。
    // 画像の範囲外（負数や幅以上）の座標は invalid_arguments で拒否する。
    fn map(&self, input: &mut Value, x: &str, y: &str) -> Result<(), ToolResult> {
        for (axis, key) in [x, y].into_iter().enumerate() {
            let value = input[key]
                .as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0 && *n < self.image[axis])
                .ok_or_else(|| {
                    error(
                        "invalid_arguments",
                        format!("{key} must be inside the current desktop screenshot."),
                        false,
                    )
                })?;
            input[key] = json!(value * self.screen[axis] / self.image[axis]);
        }
        Ok(())
    }
}

// 【補足】セッション×アプリごとの観測状態。
// - window: 現在の対象ウィンドウ (pid, window_id)。変わったら invalidate() で状態を捨てる。
// - revision / lineage: 前回のアクセシビリティ観測のリビジョン ID と系統 ID。差分取得に使う。
// - ids: ネイティブ要素番号 → エージェントに見せる短い連番 ID。
// - next_id: 次に払い出す ID。
// - tokens: 連番 ID → element_token（ネイティブ側で要素を特定するトークン）。
// - screenshot: 現在のウィンドウのスクリーンショットを観測済みか（座標指定操作の前提条件）。
// - last_action: 最後に操作した時刻。直後の観測で画面が落ち着くのを待つために使う。
#[derive(Default)]
struct AppState {
    window: Option<(u64, u64)>,
    revision: Option<String>,
    lineage: Option<String>,
    ids: HashMap<u64, u64>,
    next_id: u64,
    tokens: HashMap<u64, String>,
    screenshot: bool,
    last_action: Option<std::time::Instant>,
}

pub(crate) fn error(code: &str, reason: impl Into<String>, sent: bool) -> ToolResult {
    ToolResult::computer_use_error(code, reason, sent)
}

fn text(result: &ToolResult) -> String {
    result
        .content
        .iter()
        .filter_map(|part| match part {
            Content::Text { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

// 【補足】ネイティブツールの結果をチェックし、エラーなら Computer Use 形式のエラーに変換する。
// 1. エラーでなければ Ok でそのまま返す。
// 2. エラーコードを structured_content の code / refusal.code から取り、無ければメッセージ中の
//    "コード:" 文字列から推定し、それも無ければ operation_failed とする。
// 3. 要素トークンの失効系コードはまとめて element_stale に置き換える（再観測を促す）。
// 4. sent（入力を送ったか）は、明示値があればそれを使い、無ければ「変更系の操作で、かつ送信前に
//    拒否されたエラーではない」場合に true とみなす（不確実なときは送ったと仮定する安全側の判断）。
fn checked(result: ToolResult, mutating: bool) -> Result<ToolResult, ToolResult> {
    if result.is_error != Some(true) {
        return Ok(result);
    }
    let structured = result.structured_content.as_ref();
    let message = text(&result);
    let code = structured
        .and_then(|value| value.get("code").or_else(|| value.pointer("/refusal/code")))
        .and_then(Value::as_str)
        .or_else(|| {
            [
                "no_focused_text_input",
                "not_settable",
                "write_not_applied",
                "user_input_detected",
                "foreground_unavailable",
                "target_occluded",
                "text_delivery_stalled",
            ]
            .into_iter()
            .find(|code| message.contains(&format!("{code}:")))
        })
        .unwrap_or("operation_failed");
    let stale = matches!(
        code,
        "stale_element_token"
            | "invalid_element_token"
            | "generation_mismatch"
            | "snapshot_id_required"
    );
    let pre_dispatch = stale
        || structured.is_some_and(|value| value["effect"] == "refused")
        || matches!(
            code,
            "no_focused_text_input" | "not_settable" | "foreground_unavailable" | "target_occluded"
        );
    let sent = structured
        .and_then(|value| value.get("sent"))
        .and_then(Value::as_bool)
        .unwrap_or(mutating && !pre_dispatch);
    Err(error(
        if stale { "element_stale" } else { code },
        message,
        sent,
    ))
}

// 【補足】解決済みの pid / window_id を引数に加えた上でポリシー（crate::policy）による
// ツール呼び出しの許可判定を行う。アプリ名指定のままでは対象プロセスが分からないため、
// 解決後の具体的な対象でポリシーを評価する。
fn authorize_app(
    name: &str,
    args: &Value,
    pid: Option<u64>,
    window: Option<u64>,
) -> Result<(), ToolResult> {
    let mut resolved = args.clone();
    if let Some(pid) = pid {
        resolved["pid"] = json!(pid);
    }
    if let Some(window) = window {
        resolved["window_id"] = json!(window);
    }
    crate::policy::authorize_tool_call(name, &resolved)
        .map_err(|reason| error("permission_denied", reason.to_string(), false))
}

// 【補足】ネイティブ呼び出しの前に、契約（cua_driver_contract）のツール仕様で引数を検証する。
// 主なチェック:
// - get_state 以外は「app 指定」か「scope:desktop」のどちらか一方だけ（key_down/key_up は desktop 必須）。
// - desktop では element 指定は不可（座標のみ）。
// - required フィールドの存在、未知フィールドの拒否、型・最小/最大値・enum・最小長/最小要素数。
// - element と x/y の同時指定は不可。
// ここで弾けばネイティブ側へ何も送らない（sent=false）ので、エージェントは安全に修正・再試行できる。
fn validate(name: &str, args: &Value) -> Result<(), ToolResult> {
    let spec = cua_driver_contract::computer_use::tools()
        .into_iter()
        .find(|tool| tool.name == name)
        .ok_or_else(|| error("unsupported_on_platform", "Unknown app operation.", false))?;
    let Some(input) = args.as_object() else {
        return Err(error(
            "invalid_arguments",
            "Arguments must be an object.",
            false,
        ));
    };
    let properties = spec.input_schema["properties"].as_object().unwrap();
    let desktop = input.get("scope").is_some_and(|scope| scope == "desktop");
    if name != "get_state"
        && (desktop == input.contains_key("app")
            || matches!(name, "key_down" | "key_up") && !desktop)
    {
        return Err(error(
            "invalid_arguments",
            "Select exactly one app or scope:desktop. key_down/key_up require desktop scope.",
            false,
        ));
    }
    if desktop && input.contains_key("element") {
        return Err(error(
            "invalid_arguments",
            "Desktop input requires screenshot coordinates, not an app element ID.",
            false,
        ));
    }
    for field in spec.input_schema["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if !input.contains_key(field) {
            return Err(error(
                "invalid_arguments",
                format!("{field} is required."),
                false,
            ));
        }
    }
    for (field, value) in input {
        let schema = properties.get(field).ok_or_else(|| {
            error(
                "invalid_arguments",
                format!("Unknown app option {field}."),
                false,
            )
        })?;
        let typed = match schema["type"].as_str() {
            Some("string") => value.is_string(),
            Some("integer") => value.is_i64() || value.is_u64(),
            Some("number") => value.is_number(),
            Some("boolean") => value.is_boolean(),
            Some("array") => {
                // The JS click API also accepts one modifier as a string.
                // JS のクリック API では、単一の修飾キーを文字列でも指定できる。
                name == "click" && field == "key" && value.is_string()
                    || value
                        .as_array()
                        .is_some_and(|values| values.iter().all(Value::is_string))
            }
            _ => {
                value.is_string()
                    || value
                        .as_array()
                        .is_some_and(|values| values.iter().all(Value::is_string))
            }
        };
        // 【補足】`is_none_or(f)` は「None なら true、Some なら f の結果」。数値でない値や
        // スキーマに制約が無い場合はチェックを素通りさせる書き方。
        let range = value.as_f64().is_none_or(|number| {
            schema["minimum"]
                .as_f64()
                .is_none_or(|minimum| number >= minimum)
                && schema["maximum"]
                    .as_f64()
                    .is_none_or(|maximum| number <= maximum)
        });
        let enumeration = schema["enum"]
            .as_array()
            .is_none_or(|choices| choices.contains(value));
        let length = value.as_str().is_none_or(|text| {
            schema["minLength"]
                .as_u64()
                .is_none_or(|min| text.chars().count() >= min as usize)
        }) && value.as_array().is_none_or(|values| {
            schema["minItems"]
                .as_u64()
                .is_none_or(|min| values.len() >= min as usize)
        });
        if !typed || !range || !enumeration || !length {
            return Err(error(
                "invalid_arguments",
                format!("Invalid value for {field}."),
                false,
            ));
        }
    }
    if input.contains_key("element") && (input.contains_key("x") || input.contains_key("y")) {
        return Err(error(
            "invalid_arguments",
            "Use an element ID or coordinates, not both.",
            false,
        ));
    }
    Ok(())
}

// 【補足】絶対パスを比較用に正規化する。絶対パスでなければ None（アプリ名などとして扱う）。
// Windows パス（"C:..." や "\\server..."）は区切りを "/" にし、大文字小文字を区別しないので小文字化する。
// "." は除去、".." は一つ上へ戻る。例: "C:\\Apps\\..\\Editor.exe" → "c:/editor.exe"。
fn normalized_path(value: &str) -> Option<String> {
    let windows = value.as_bytes().get(1) == Some(&b':') || value.starts_with("\\\\");
    if !value.starts_with('/') && !windows {
        return None;
    }
    let value = if windows {
        value.replace('\\', "/").to_lowercase()
    } else {
        value.to_owned()
    };
    let mut components = Vec::new();
    for component in value.split('/') {
        match component {
            "." => {}
            ".." if components.last().is_some_and(|last| *last != "") => {
                components.pop();
            }
            ".." => {}
            _ => components.push(component),
        }
    }
    Some(components.join("/").trim_end_matches('/').to_owned())
}

// 【補足】アプリの識別子（エージェントへ見せる "id" で、AppState のキーにも使う）を決める。
// 優先順: 引数付き起動コマンド（opaque_launch）ならその文字列そのまま → 正規化した起動パス →
// bundle_id → アプリ名。
fn identity(app: &Value) -> String {
    let launch = app["launch_path"].as_str().unwrap_or_default();
    let bundle = app["bundle_id"].as_str().unwrap_or_default();
    if opaque_launch(app) {
        return launch.to_owned();
    }
    normalized_path(launch)
        .or_else(|| (!bundle.is_empty()).then(|| bundle.to_owned()))
        .unwrap_or_else(|| app["name"].as_str().unwrap_or_default().to_owned())
}

// 【補足】Windows で launch_path が「実行ファイルパス + 引数」（例: "C:\\Editor.exe --Profile ABC"）の
// ような、パスとして正規化してはいけない文字列かどうかを判定する。bundle_id が Windows の
// 絶対パスで、launch_path がそれと異なる場合に true。
fn opaque_launch(app: &Value) -> bool {
    let launch = app["launch_path"].as_str().unwrap_or_default();
    let bundle = app["bundle_id"].as_str().unwrap_or_default();
    !bundle.starts_with('/')
        && normalized_path(bundle).is_some()
        && !launch.is_empty()
        && launch != bundle
}

// 【補足】エージェントの "app" 指定（selector）に一致するアプリを一覧から 1 つ選ぶ。
// - identity と完全一致すれば一致。
// - selector が絶対パスなら、launch_path / bundle_id を正規化して比較する。
// - それ以外は name / bundle_id と大文字小文字を無視して比較する。
// 0 件なら app_not_found、2 件以上なら app_ambiguous（誤ったアプリを操作しないよう曖昧さを許さない）。
fn resolve_app(apps: &Value, selector: &str) -> Result<Value, ToolResult> {
    if selector.trim().is_empty() {
        return Err(error(
            "app_not_found",
            "An exact application selector is required.",
            false,
        ));
    }
    let path = normalized_path(selector);
    let needle = selector.trim().to_lowercase();
    let matches = apps
        .as_array()
        .into_iter()
        .flatten()
        .filter(|app| {
            identity(app) == selector
                || if let Some(path) = &path {
                    ["launch_path", "bundle_id"]
                        .iter()
                        .filter(|key| **key != "launch_path" || !opaque_launch(app))
                        .any(|key| {
                            app[*key].as_str().and_then(normalized_path).as_ref() == Some(path)
                        })
                } else {
                    ["name", "bundle_id"].iter().any(|key| {
                        app[*key]
                            .as_str()
                            .is_some_and(|value| value.to_lowercase() == needle)
                    })
                }
        })
        .collect::<Vec<_>>();
    match matches.as_slice() {
        [] => Err(error(
            "app_not_found",
            format!("No application matches {selector:?}."),
            false,
        )),
        [app] => Ok((*app).clone()),
        _ => Err(error(
            "app_ambiguous",
            "Use a unique application identifier or absolute path.",
            false,
        )),
    }
}

impl AppState {
    // 【補足】ウィンドウ一覧から is_app_target=true のものがちょうど 1 つある場合だけ選ぶ。
    // `let [window] = slice else {..}` はスライスパターンで「要素数がちょうど 1」を判定している。
    // 対象ウィンドウが前回と変わったら invalidate() し、古い要素 ID が別ウィンドウで使われるのを防ぐ。
    fn select_window(&mut self, pid: u64, windows: &Value) -> Result<Value, ToolResult> {
        let selected = windows
            .as_array()
            .into_iter()
            .flatten()
            .filter(|window| window["is_app_target"] == true)
            .collect::<Vec<_>>();
        let [window] = selected.as_slice() else {
            self.invalidate();
            return Err(error(
                "window_not_found",
                "The app has no unambiguous selected window.",
                false,
            ));
        };
        let Some(window_id) = window["window_id"].as_u64() else {
            return Err(error(
                "window_not_found",
                "The selected window has no native identity.",
                false,
            ));
        };
        let key = (window["pid"].as_u64().unwrap_or(pid), window_id);
        if self.window != Some(key) {
            self.invalidate();
            self.window = Some(key);
        }
        Ok((*window).clone())
    }

    fn invalidate(&mut self) {
        self.window = None;
        self.revision = None;
        self.lineage = None;
        self.ids.clear();
        self.tokens.clear();
        self.screenshot = false;
    }

    // 【補足】ネイティブ要素番号に対応する連番 ID を返す（未登録なら新たに払い出す）。
    // 同じ系統（lineage）の観測が続く間は同じ要素に同じ ID が割り当てられる。
    fn id(&mut self, native: u64) -> u64 {
        *self.ids.entry(native).or_insert_with(|| {
            self.next_id += 1;
            self.next_id
        })
    }

    // 【補足】ネイティブの Markdown ツリーの各行の "[ネイティブ番号]" を "[連番 ID]" に書き換える。
    // 例: "[100] button Save" → "[1] button Save"。行頭が空白または差分記号（+ - ~）の後に "[" が
    // 来る行だけを対象にする。合計文字数が budget（max_text_chars）− 100 を超えそうになったら
    // 打ち切り、続きを得る方法（force_full と大きな max_text_chars）を案内する 1 行を付ける。
    fn render(&mut self, raw: &str, budget: usize) -> String {
        let mut lines = Vec::new();
        let mut chars = 0;
        for line in raw.lines() {
            let start = line.find('[').filter(|start| {
                line[..*start]
                    .chars()
                    .all(|c| c.is_whitespace() || matches!(c, '+' | '-' | '~'))
            });
            let rendered = if let Some(start) = start {
                let end = line[start..].find(']').map(|end| end + start);
                if let Some((end, native)) =
                    end.and_then(|end| line[start + 1..end].parse::<u64>().ok().map(|id| (end, id)))
                {
                    format!(
                        "{}[{}]{}",
                        &line[..start],
                        self.id(native),
                        &line[end + 1..]
                    )
                } else {
                    line.to_owned()
                }
            } else {
                line.to_owned()
            };
            if chars + rendered.chars().count() + 1 > budget.saturating_sub(100) {
                lines.push(
                    "Text truncated. Request force_full:true with a larger max_text_chars.".into(),
                );
                break;
            }
            chars += rendered.chars().count() + 1;
            lines.push(rendered);
        }
        lines.join("\n")
    }
}

impl ComputerUseRuntime {
    // 【補足】セッション終了時に、そのセッションのアプリ状態・デスクトップ状態を捨てる。
    // tool.rs の enable_computer_use() で登録されたセッション終了フックから呼ばれる。
    pub(crate) fn clear_session(&self, session: &str) {
        self.apps
            .lock()
            .unwrap()
            .retain(|(owner, _), _| owner.session_id != session);
        self.desktops.lock().unwrap().retain(|owner, _| {
            owner.session_id != session && owner.transport_session_id != session
        });
    }

    // 【補足】tool.rs の ToolRegistry から呼ばれる入口。内部では「エラーも ToolResult」として
    // Result<ToolResult, ToolResult> で扱い（`?` で早期 return するため）、最後に Ok/Err の
    // どちらでも中身の ToolResult を返す。
    pub(crate) async fn invoke(
        &self,
        registry: &ToolRegistry,
        name: &str,
        args: Value,
    ) -> ToolResult {
        match self.invoke_inner(registry, name, args).await {
            Ok(result) | Err(result) => result,
        }
    }

    async fn invoke_inner(
        &self,
        registry: &ToolRegistry,
        name: &str,
        args: Value,
    ) -> Result<ToolResult, ToolResult> {
        validate(name, &args)?;
        if args["scope"] == "desktop" {
            return self.desktop(registry, name, args).await;
        }
        if name == "get_state" {
            authorize_app(name, &args, None, None)?;
        }
        // 【補足】call はネイティブツールを呼ぶ補助クロージャ。呼び出し元の session 引数を引き継ぐ。
        // Box::pin は再帰的な async 呼び出し（ネイティブツールもレジストリ経由）で future の型サイズが
        // 決まらない問題を避けるため。
        let session = args.get("session").cloned();
        let call = |name: &'static str, mut input: Value| {
            if let Some(session) = &session {
                input["session"] = session.clone();
            }
            Box::pin(registry.invoke_computer_use_native(name, input))
        };
        let apps = checked(call("list_apps", json!({})).await, false)?;
        let apps = apps
            .structured_content
            .as_ref()
            .and_then(|value| value.get("apps"))
            .ok_or_else(|| {
                error(
                    "app_not_found",
                    "The driver returned no application inventory.",
                    false,
                )
            })?;
        // 【補足】get_state: 特定アプリではなく、アプリ一覧とウィンドウ一覧の概要だけを返す。
        if name == "get_state" {
            let inventory = checked(call("list_windows", json!({})).await, false)?;
            let windows = inventory.structured_content.as_ref()
                .and_then(|value| value["windows"].as_array()).into_iter().flatten()
                .map(|window| {
                    let app = apps.as_array().into_iter().flatten()
                        .find(|app| app["pid"] == window["pid"]);
                    json!({"app":app.map(identity),"title":window["title"],"minimized":window["minimized"]})
                }).collect::<Vec<_>>();
            let apps = apps
                .as_array()
                .into_iter()
                .flatten()
                .map(|app| {
                    json!({
                        "id":identity(app),"displayName":app["name"],"isRunning":app["running"],
                    })
                })
                .collect::<Vec<_>>();
            let inventory = json!({"apps":apps,"windows":windows});
            return Ok(
                ToolResult::text(serde_json::to_string_pretty(&inventory).unwrap())
                    .with_structured(inventory),
            );
        }
        let selector = args
            .get("app")
            .and_then(Value::as_str)
            .ok_or_else(|| error("app_not_found", "Provide an application selector.", false))?;
        let observing = matches!(
            name,
            "get_app" | "get_ax_state" | "get_screenshot" | "get_ax_state_and_screenshot"
        );
        let mut app = resolve_app(apps, selector)?;
        let owner = crate::tool::current_dispatch_session_identity().ok_or_else(|| {
            error(
                "session_unavailable",
                "A bound driver session is required.",
                false,
            )
        })?;
        // 【補足】(セッション, アプリ識別子) の状態を取り出す（無ければ既定値で作る）。外側の
        // std Mutex はこの文の中だけで解放され、以降は各アプリ専用の非同期ロックを保持して処理する。
        let state = self
            .apps
            .lock()
            .unwrap()
            .entry((owner, identity(&app)))
            .or_default()
            .clone();
        let mut state = state.lock().await;
        // 【補足】アプリが起動していない場合: 操作系は app_not_running で拒否（勝手に起動しない）。
        // get_app だけはアプリを起動し、起動後の一覧からもう一度アプリを解決する。
        // Windows は起動にアプリ名と起動パスの両方を渡す。
        if app["running"] == false || app["pid"].as_u64().unwrap_or(0) == 0 {
            state.invalidate();
            if name != "get_app" {
                return Err(error(
                    "app_not_running",
                    "Actions do not relaunch a stopped app.",
                    false,
                ));
            }
            authorize_app(name, &args, None, None)?;
            let launch = app["launch_path"]
                .as_str()
                .or_else(|| app["bundle_id"].as_str())
                .or_else(|| app["name"].as_str())
                .unwrap_or(selector);
            let mut input = json!({"name":launch});
            if cfg!(target_os = "windows") {
                input = json!({"name":app["name"], "launch_path":launch});
            }
            checked(call("launch_app", input).await, true)?;
            let apps = checked(call("list_apps", json!({"running_only":true})).await, false)?;
            app = resolve_app(
                &apps
                    .structured_content
                    .as_ref()
                    .map(|value| value["apps"].clone())
                    .unwrap_or(Value::Null),
                selector,
            )?;
        }
        let pid = app["pid"]
            .as_u64()
            .filter(|pid| *pid > 0)
            .ok_or_else(|| error("app_not_running", "The app has no running process.", false))?;
        // 【補足】アクセシビリティ観測では、アプリの UI ツリーが準備できるまで待つ期限
        // （AX_READINESS_BUDGET）を 1 つだけ決め、ウィンドウ選択とツリー取得の両方で共有する
        // （それぞれが別々に待って合計時間が伸びるのを防ぐ）。操作系とスクリーンショットだけの場合は待たない。
        let readiness_deadline = (observing && name != "get_screenshot")
            .then(|| std::time::Instant::now() + crate::tool::AX_READINESS_BUDGET);
        let call = |name: &'static str, mut input: Value| {
            if let Some(session) = &session {
                input["session"] = session.clone();
            }
            Box::pin(registry.invoke_computer_use_native_with_readiness(
                name,
                input,
                readiness_deadline,
            ))
        };
        let mut windows = checked(
            call("list_windows", json!({"pid":pid,"app_context":true})).await,
            false,
        )?;
        // 【補足】直前に操作していた場合、観測の前に画面が落ち着くのを待つ。
        // 操作から最大 400ms の間、50ms ごとにウィンドウ一覧を取り直し、2 回連続で変化なし
        // かつ操作から 300ms 以上経過したら打ち切る。クリック直後の中途半端な状態を観測しないため。
        if observing {
            if let Some(action) = state.last_action.take() {
                let deadline = action + std::time::Duration::from_millis(400);
                let mut quiet = 0;
                while std::time::Instant::now() < deadline {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    let next = checked(
                        call("list_windows", json!({"pid":pid,"app_context":true})).await,
                        false,
                    )?;
                    if next.structured_content == windows.structured_content {
                        quiet += 1;
                    } else {
                        quiet = 0;
                    }
                    windows = next;
                    if quiet >= 2 && action.elapsed() >= std::time::Duration::from_millis(300) {
                        break;
                    }
                }
            }
        }
        let window = state.select_window(
            pid,
            &windows
                .structured_content
                .as_ref()
                .map(|value| value["windows"].clone())
                .unwrap_or(Value::Null),
        )?;
        let (pid, window_id) = state.window.expect("selected window");
        authorize_app(name, &args, Some(pid), Some(window_id))?;
        // 【補足】観測系の処理:
        // 1. max_text_chars（既定 12000、512〜1000000）を確認する。
        // 2. get_window_state の引数を組み立てる。アクセシビリティを含む場合は observation_revision で
        //    前回のリビジョンを渡し、差分取得を要求する（get_app、force_full 指定、初回は全量）。
        // 3. 結果の lineage が変わったら ID 対応を捨て、element_token の対応表を作り直す。
        // 4. スクリーンショットの有無を記録する（座標指定操作の前提）。
        // 5. ツリーを連番 ID に書き換えて本文を作り、取得不完全・別スペース（off-space）の注意書きを先頭に付ける。
        // 6. 生の elements 一覧は返さず、本文・メタデータ・画像だけを返す。
        if observing {
            let budget = args
                .get("max_text_chars")
                .and_then(Value::as_u64)
                .unwrap_or(12000);
            if !(512..=1000000).contains(&budget) {
                return Err(error(
                    "invalid_arguments",
                    "max_text_chars must be between 512 and 1000000.",
                    false,
                ));
            }
            let screenshot_only = name == "get_screenshot";
            let mut input = json!({"pid":pid,"window_id":window_id,"app_context":true,
                "include_screenshot":name == "get_screenshot" || name == "get_ax_state_and_screenshot",
                "include_accessibility":!screenshot_only});
            if !screenshot_only {
                input["observation_revision"] = json!({"version":1,
                    "serializer_version":crate::observation_revision::ACCESSIBILITY_SERIALIZER_VERSION,
                    "projection_version":crate::observation_revision::APP_ACCESSIBILITY_PROJECTION_VERSION,
                    "force_full":name == "get_app" || args["force_full"] == true || state.revision.is_none()});
                if let Some(base) = &state.revision {
                    input["observation_revision"]["base_revision_id"] = json!(base);
                }
                for field in ["max_elements", "max_depth"] {
                    if let Some(value) = args.get(field) {
                        input[field] = value.clone();
                    }
                }
            }
            let observed = checked(call("get_window_state", input).await, false)?;
            let structured = observed
                .structured_content
                .as_ref()
                .cloned()
                .unwrap_or_default();
            if !screenshot_only {
                let lineage = structured["observation_revision"]["lineage_id"]
                    .as_str()
                    .map(str::to_owned);
                if state.lineage != lineage || lineage.is_none() {
                    state.ids.clear();
                }
                state.lineage = lineage;
                state.tokens.clear();
                for element in structured["elements"].as_array().into_iter().flatten() {
                    if let Some((native, token)) = element["element_id"]
                        .as_u64()
                        .or_else(|| element["element_index"].as_u64())
                        .zip(element["element_token"].as_str())
                    {
                        let id = state.id(native);
                        state.tokens.insert(id, token.to_owned());
                    }
                }
                state.revision = structured["observation_revision"]["revision_id"]
                    .as_str()
                    .map(str::to_owned);
            }
            state.screenshot = observed
                .content
                .iter()
                .any(|part| matches!(part, Content::Image { .. }))
                && structured["screenshot_frame_valid"] != false;
            if (screenshot_only || name == "get_ax_state_and_screenshot") && !state.screenshot {
                return Err(error(
                    "screenshot_unavailable",
                    "The driver could not establish a current image frame.",
                    false,
                ));
            }
            let mode = structured["observation_revision"]["mode"]
                .as_str()
                .unwrap_or("full");
            let mut body = if screenshot_only {
                "Window screenshot.".to_owned()
            } else {
                state.render(
                    structured["tree_markdown"]
                        .as_str()
                        .unwrap_or(&text(&observed)),
                    budget as usize,
                )
            };
            if !screenshot_only && structured["capture_complete"] == false {
                body = format!("Accessibility capture is incomplete; only current captured IDs are actionable. Use a screenshot or a larger capture budget if needed.\n{body}");
            }
            if let Some(note) = structured["off_space_staleness"].as_str() {
                body = format!("{note}\n{body}");
            }
            let title = window["title"].as_str().unwrap_or_default();
            let mut metadata =
                json!({"app":identity(&app),"name":app["name"],"window":title,"mode":mode});
            for field in ["on_current_space", "off_space_staleness"] {
                if let Some(value) = structured.get(field) {
                    metadata[field] = value.clone();
                }
            }
            let mut result = ToolResult::text(format!(
                "{} — {title} ({mode})\n{body}",
                app["name"].as_str().unwrap_or(selector)
            ))
            .with_structured(metadata);
            result.content.extend(
                observed
                    .content
                    .into_iter()
                    .filter(|part| matches!(part, Content::Image { .. })),
            );
            return Ok(result);
        }
        // 【補足】操作系（要素 ID 指定）: 現在の観測で払い出した ID から element_token を引く。
        // 見つからない（古い ID・別ウィンドウ・別セッション）なら、何も送らず element_stale を返す。
        if let Some(element) = args.get("element") {
            let token = element
                .as_u64()
                .and_then(|id| state.tokens.get(&id))
                .ok_or_else(|| {
                    error(
                        "element_stale",
                        "The ID is not actionable in this window's current observation.",
                        false,
                    )
                })?;
            let mut input = args.clone();
            input["element_token"] = json!(token);
            state.last_action = Some(std::time::Instant::now());
            return self.act(registry, name, input, pid, window_id).await;
        }
        // 【補足】座標指定の操作は、このウィンドウのスクリーンショットを観測済みであることが前提。
        // 要素も座標も無いクリック系操作は対象不明として拒否する。
        if name == "drag" || args.get("x").is_some() || args.get("y").is_some() {
            if !state.screenshot {
                return Err(error(
                    "screenshot_required",
                    "Observe a screenshot of this window before using coordinates.",
                    false,
                ));
            }
            if name != "drag" && (args["x"].as_f64().is_none() || args["y"].as_f64().is_none()) {
                return Err(error(
                    "invalid_arguments",
                    "Provide both x and y screenshot coordinates.",
                    false,
                ));
            }
        } else if matches!(
            name,
            "click"
                | "double_click"
                | "right_click"
                | "set_value"
                | "select_text"
                | "perform_secondary_action"
        ) {
            return Err(error(
                "element_stale",
                "Provide a current element ID or screenshot point.",
                false,
            ));
        }
        state.last_action = Some(std::time::Instant::now());
        self.act(registry, name, args, pid, window_id).await
    }

    // 【補足】解決済みの pid / window_id を付けてネイティブ操作ツールを呼ぶ。
    // 1. 高水準 API 専用の app / element 引数を取り除き、pid / window_id を設定する。
    // 2. ネイティブツールが対応していれば app_context=true、delivery_mode="background"
    //    （ユーザーの前面アプリを奪わずに入力する方式）を指定する。
    // 3. click の key（修飾キー）はネイティブの modifier（配列）に変換する。
    // 4. Windows/Linux でバックグラウンド入力が使えず、かつ未送信（sent=false）で拒否された場合だけ、
    //    foreground（前面化して入力）で 1 回だけ再試行する。未送信なので二重入力にはならない。
    async fn act(
        &self,
        registry: &ToolRegistry,
        name: &str,
        mut input: Value,
        pid: u64,
        window_id: u64,
    ) -> Result<ToolResult, ToolResult> {
        input.as_object_mut().expect("object input").remove("app");
        input.as_object_mut().unwrap().remove("element");
        input["pid"] = json!(pid);
        input["window_id"] = json!(window_id);
        if let Some(native) = registry.get_def(name) {
            for (key, value) in [
                ("app_context", json!(true)),
                ("delivery_mode", json!("background")),
            ] {
                if native.input_schema["properties"].get(key).is_some() {
                    input[key] = value;
                }
            }
        }
        if name == "click" {
            if let Some(key) = input.as_object_mut().unwrap().remove("key") {
                input["modifier"] = if key.is_string() { json!([key]) } else { key };
            }
        }
        let mut result = Box::pin(registry.invoke_computer_use_native(name, input.clone())).await;
        let refusal = result.structured_content.as_ref();
        if cfg!(any(target_os = "windows", target_os = "linux"))
            && result.is_error == Some(true)
            && refusal.is_some_and(|value| {
                value["code"] == "background_unavailable" && value["sent"] == false
            })
        {
            input["delivery_mode"] = json!("foreground");
            result = Box::pin(registry.invoke_computer_use_native(name, input)).await;
        }
        Self::acknowledge(result)
    }

    // 【補足】操作結果をエージェント向けの簡潔な応答にする。効果が確認できた（Confirmed）なら本文は空、
    // そうでなければ「送ったが未確認。再試行前に状態を確認せよ」と返す（二重操作の防止）。
    fn acknowledge(result: ToolResult) -> Result<ToolResult, ToolResult> {
        let result = checked(result, true)?;
        let confirmed = result
            .action_record
            .as_ref()
            .is_some_and(|record| record.effect == crate::action_record::ActionEffect::Confirmed);
        let mut output = ToolResult::text(if confirmed {
            ""
        } else {
            "Sent but not confirmed. Observe the target state before retrying."
        })
        .with_structured(json!({"computer_use":1,"sent":true}));
        output.action_record = result.action_record;
        Ok(output)
    }

    // 【補足】scope:"desktop"（画面全体）向けの処理。
    // - get_screenshot: get_desktop_state で画面を撮り、大きすぎる PNG は JPEG に変換して 4MB 以内に収める。
    //   画像の寸法を DesktopFrame としてセッションごとに保存する。
    // - click 等の座標操作: 保存済みフレームが必須。現在の画面サイズ・倍率がフレームと異なれば
    //   （ディスプレイ構成が変わった）フレームを捨てて再撮影を求める。一致すれば画像座標を画面座標へ変換する。
    // - double_click / right_click はネイティブの click に count=2 / button="right" を付けて代用する。
    async fn desktop(
        &self,
        registry: &ToolRegistry,
        name: &str,
        mut input: Value,
    ) -> Result<ToolResult, ToolResult> {
        authorize_app(name, &input, None, None)?;
        let owner = crate::tool::current_dispatch_session_identity().ok_or_else(|| {
            error(
                "session_unavailable",
                "A bound driver session is required.",
                false,
            )
        })?;
        let state = self
            .desktops
            .lock()
            .unwrap()
            .entry(owner)
            .or_default()
            .clone();
        let mut frame = state.lock().await;
        let session = input.get("session").cloned();
        let session_args = || {
            session
                .as_ref()
                .map_or_else(|| json!({}), |id| json!({"session":id}))
        };
        if name == "get_screenshot" {
            *frame = None;
            let mut result = checked(
                Box::pin(registry.invoke_computer_use_native("get_desktop_state", session_args()))
                    .await,
                false,
            )?;
            // Keep native pixel coordinates while fitting the Node REPL image budget.
            // ピクセル座標をネイティブのまま保ちつつ、Node REPL が扱える画像の容量に収める。
            for part in &mut result.content {
                if let Content::Image {
                    data, mime_type, ..
                } = part
                {
                    // 【補足】Base64 は 3 バイトを 4 文字で表すので、文字列長が上限の 4/3 倍未満なら
                    // デコードせずに上限以下と判断できる（無駄なデコードを避ける事前チェック）。
                    if mime_type == "image/png"
                        && data.len() >= MAX_MODEL_IMAGE_BYTES.div_ceil(3) * 4
                    {
                        let png = BASE64
                            .decode(data.as_bytes())
                            .map_err(|e| error("screenshot_unavailable", e.to_string(), false))?;
                        if png.len() <= MAX_MODEL_IMAGE_BYTES {
                            continue;
                        }
                        let jpeg = crate::image_utils::png_bytes_to_jpeg(&png, 80)
                            .map_err(|e| error("screenshot_unavailable", e.to_string(), false))?;
                        if jpeg.len() > MAX_MODEL_IMAGE_BYTES {
                            return Err(error(
                                "screenshot_unavailable",
                                "Desktop image exceeds the model image budget.",
                                false,
                            ));
                        }
                        *data = BASE64.encode(jpeg);
                        *mime_type = "image/jpeg".into();
                        if let Some(metadata) = &mut result.structured_content {
                            metadata["screenshot_mime_type"] = json!("image/jpeg");
                        }
                    }
                }
            }
            let captured = result
                .structured_content
                .as_ref()
                .and_then(DesktopFrame::from_capture)
                .filter(|_| {
                    result
                        .content
                        .iter()
                        .any(|part| matches!(part, Content::Image { .. }))
                })
                .ok_or_else(|| {
                    error(
                        "screenshot_unavailable",
                        "The driver returned no valid desktop image geometry.",
                        false,
                    )
                })?;
            *frame = Some(captured);
            return Ok(result);
        }
        if matches!(
            name,
            "click" | "double_click" | "right_click" | "scroll" | "drag"
        ) {
            let captured = frame.ok_or_else(|| {
                error(
                    "screenshot_required",
                    "Observe cua.desktop.getScreenshot() before using desktop coordinates.",
                    false,
                )
            })?;
            let geometry = checked(
                Box::pin(registry.invoke_computer_use_native("get_screen_size", session_args()))
                    .await,
                false,
            )?;
            let geometry = geometry.structured_content.unwrap_or_default();
            if geometry["width"].as_f64() != Some(captured.screen[0])
                || geometry["height"].as_f64() != Some(captured.screen[1])
                || geometry["scale_factor"].as_f64().unwrap_or(1.0) != captured.scale
            {
                *frame = None;
                return Err(error(
                    "screenshot_required",
                    "Display geometry changed. Observe a fresh desktop screenshot.",
                    false,
                ));
            }
            if name == "drag" {
                captured.map(&mut input, "from_x", "from_y")?;
                captured.map(&mut input, "to_x", "to_y")?;
            } else {
                captured.map(&mut input, "x", "y")?;
            }
        }
        if name == "click" {
            if let Some(key) = input.as_object_mut().unwrap().remove("key") {
                input["modifier"] = if key.is_string() { json!([key]) } else { key };
            }
        }
        let native = match name {
            "double_click" => {
                input["count"] = json!(2);
                "click"
            }
            "right_click" => {
                input["button"] = json!("right");
                "click"
            }
            _ => name,
        };
        Self::acknowledge(Box::pin(registry.invoke_computer_use_native(native, input)).await)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::authorization::PermissionMode;
    use crate::session_authorization::{SessionAuthorizationRegistry, SessionModeCeiling};
    use crate::tool::TrustedInvocationEvidence;
    use std::time::Duration;

    // 【補足】テストの全体像: 偽のネイティブツール（Native / Fixture）をレジストリに登録し、
    // 高水準 API の呼び出しがどのネイティブツールにどんな引数で変換されるか、どの場合に
    // ネイティブを呼ぶ前に拒否されるかを検証する。

    // 【補足】app と desktop の排他、key（修飾キー）が文字列でも配列でも受け付けられ、数値配列は拒否、
    // key_down は desktop 必須、といった引数検証を確認する。
    #[test]
    fn flat_schema_keeps_target_and_modifier_validation() {
        for args in [json!({}), json!({"app":"Fixture","scope":"desktop"})] {
            let refusal = validate("click", &args).unwrap_err();
            assert_eq!(refusal.structured_content.unwrap()["sent"], false);
        }
        for key in [json!("shift"), json!(["ctrl", "shift"])] {
            assert!(validate("click", &json!({"app":"Fixture","element":1,"key":key})).is_ok());
        }
        assert!(validate("click", &json!({"app":"Fixture","element":1,"key":[7]})).is_err());
        assert!(validate("key_down", &json!({"app":"Fixture","key":"shift"})).is_err());
        assert!(validate("key_down", &json!({"scope":"desktop","key":"shift"})).is_ok());
    }

    // 【補足】送信前拒否に分類されるコード（not_settable）でも、ネイティブが明示的に sent=true を
    // 返していればそれを優先することを確認する。
    #[test]
    fn explicit_dispatch_state_survives_error_classification() {
        let result = ToolResult::computer_use_error(
            "not_settable",
            "native write failed after dispatch",
            true,
        );
        let checked = checked(result, true).unwrap_err();
        assert_eq!(checked.structured_content.unwrap()["sent"], true);
    }

    // 【補足】effect=refused のエラーでは sent が明示されていればその値、無ければ false になること、
    // コードが保持されることを確認する。
    #[test]
    fn refused_keyboard_recovery_preserves_dispatch_evidence() {
        for explicit_sent in [None, Some(false), Some(true)] {
            let mut structured = json!({
                "code": "same_pid_keyboard_ambiguity",
                "effect": "refused",
            });
            if let Some(sent) = explicit_sent {
                structured["sent"] = json!(sent);
            }
            let result = checked(
                ToolResult::error("Sibling window keyboard target is ambiguous.")
                    .with_structured(structured),
                true,
            )
            .unwrap_err();
            let public = result.structured_content.unwrap();
            assert_eq!(public["code"], "same_pid_keyboard_ambiguity");
            assert_eq!(public["sent"], explicit_sent.unwrap_or(false));
        }
    }

    // 【補足】Fixture は偽ネイティブツール群の共有状態: 返すウィンドウ ID、画面幅、off-space フラグ、
    // 呼ばれたツールと引数の記録（calls）、各呼び出し時の準備待ち期限（readiness）、デスクトップ画像。
    // Native は ToolDef ごとに Fixture を参照し、ツール名に応じて固定の応答を返す偽ツール。
    #[derive(Default)]
    struct Fixture {
        window: Mutex<u64>,
        screen_width: Mutex<u64>,
        off_space: Mutex<bool>,
        calls: Mutex<Vec<(String, Value)>>,
        readiness: Mutex<Vec<(String, Option<std::time::Instant>)>>,
        desktop_image: Mutex<Option<String>>,
    }
    struct Native {
        def: ToolDef,
        fixture: Arc<Fixture>,
    }
    #[async_trait::async_trait]
    impl Tool for Native {
        fn def(&self) -> &ToolDef {
            &self.def
        }
        async fn invoke(&self, args: Value) -> ToolResult {
            self.fixture.readiness.lock().unwrap().push((
                self.def.name.clone(),
                crate::tool::current_ax_readiness_deadline(),
            ));
            self.fixture
                .calls
                .lock()
                .unwrap()
                .push((self.def.name.clone(), args.clone()));
            let window = *self.fixture.window.lock().unwrap();
            match self.def.name.as_str() {
                "get_desktop_state" => {
                    let mut result = ToolResult::text("desktop").with_structured(json!({"platform":"macos","display":"primary","screenshot_mime_type":"image/png","screenshot_width":2000,"screenshot_height":1000,"screen_width":1000,"screen_height":500,"scale_factor":2.0}));
                    result.content.push(Content::image_png(self.fixture.desktop_image.lock().unwrap().clone().unwrap_or_else(|| "AQ==".into()))); result
                },
                "get_screen_size" => ToolResult::text("geometry").with_structured(json!({"width":*self.fixture.screen_width.lock().unwrap(),"height":500,"scale_factor":2.0})),
                "list_apps" => ToolResult::text("").with_structured(json!({"apps":[{
                    "name":"Fixture", "bundle_id":"org.qwen.fixture", "launch_path":"/Applications/Fixture.app", "pid":42,"running":true,
                }]})),
                "list_windows" => ToolResult::text("").with_structured(json!({"windows":[{
                    "pid":42,"window_id":window,"title":"Fixture window","is_app_target":true,"z_index":1,
                }]})),
                "get_window_state" => {
                    let mut metadata = json!({
                        "tree_markdown":"[100] button Save", "elements":[{"element_id":100,"element_token":"native-token"}],
                    });
                    if *self.fixture.off_space.lock().unwrap() {
                        metadata["on_current_space"] = json!(false);
                        metadata["off_space_staleness"] = json!("This read may show an older state.");
                    }
                    let mut result = ToolResult::text("").with_structured(metadata);
                    if args["include_screenshot"] == true {
                        result.content.push(Content::image_png("AQ==".into()));
                    }
                    result
                },
                _ => ToolResult::text("dispatched"),
            }
        }
    }
    // 【補足】偽ツールを登録し Computer Use を有効化したレジストリと、Standard モードの認可コンテキストを作る。
    // call() はトランスポートセッション ID を指定してツールを呼ぶ（セッション分離のテストに使う）。
    fn setup() -> (
        ToolRegistry,
        Arc<Fixture>,
        Arc<crate::session_authorization::EffectiveAuthorizationContext>,
    ) {
        let fixture = Arc::new(Fixture {
            window: Mutex::new(7),
            screen_width: Mutex::new(1000),
            ..Default::default()
        });
        let mut registry = ToolRegistry::new();
        for name in [
            "list_apps",
            "list_windows",
            "get_window_state",
            "get_desktop_state",
            "get_screen_size",
            "click",
            "type_text",
        ] {
            registry.register(Box::new(Native {
                def: ToolDef { name:name.into(), description:"fixture".into(),
                    input_schema:json!({"type":"object","properties":{"pid":{"type":"integer"},"window_id":{"type":"integer"},"delivery_mode":{"type":"string"},"app_context":{"type":"boolean"}}}),
                    read_only:name.starts_with("list_") || name == "get_window_state", destructive:false,idempotent:false,open_world:false,
                }, fixture:fixture.clone(),
            }));
        }
        registry.enable_computer_use();
        let ceiling = SessionModeCeiling::for_trusted_sessions(
            [PermissionMode::Standard],
            false,
            Duration::from_secs(60),
            Duration::from_secs(30),
        )
        .unwrap();
        let context = SessionAuthorizationRegistry::with_ceiling(ceiling)
            .compatibility_context(PermissionMode::Standard, None)
            .unwrap();
        (registry, fixture, context)
    }
    async fn call(
        registry: &ToolRegistry,
        context: Arc<crate::session_authorization::EffectiveAuthorizationContext>,
        name: &str,
        args: Value,
        transport: &str,
    ) -> ToolResult {
        let evidence = TrustedInvocationEvidence::extract_from_adapter_args(
            &mut json!({"_transport_session_id":transport}),
        );
        registry
            .invoke_with_context_and_evidence(name, args, context, evidence)
            .await
    }
    // 【補足】4MB を超える（乱数で圧縮しにくくした）PNG が JPEG に変換されて上限内に収まり、画像の
    // 寸法は変わらず、その画像座標 (1500,600) が画面座標 (750,300) に換算されることを確認する。
    #[tokio::test]
    async fn large_desktop_image_fits_model_budget_without_changing_coordinates() {
        let (registry, fixture, context) = setup();
        let mut seed = 1u32;
        let rgba: Vec<u8> = (0..2000 * 1000)
            .flat_map(|_| {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                let [r, g, b, _] = seed.to_le_bytes();
                [r, g, b, 255]
            })
            .collect();
        let png = crate::image_utils::encode_rgba_to_png(&rgba, 2000, 1000).unwrap();
        assert!(png.len() > 4 * 1024 * 1024);
        *fixture.desktop_image.lock().unwrap() = Some(BASE64.encode(png));
        let result = call(
            &registry,
            context.clone(),
            "get_screenshot",
            json!({"scope":"desktop"}),
            "large-image",
        )
        .await;
        assert_ne!(result.is_error, Some(true), "{}", text(&result));
        let Content::Image {
            data, mime_type, ..
        } = result
            .content
            .iter()
            .find(|part| matches!(part, Content::Image { .. }))
            .unwrap()
        else {
            unreachable!()
        };
        assert_eq!(mime_type, "image/jpeg");
        let jpeg = BASE64.decode(data).unwrap();
        assert!(jpeg.len() < 4 * 1024 * 1024);
        let decoded = image::load_from_memory(&jpeg).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (2000, 1000));
        let result = call(
            &registry,
            context,
            "click",
            json!({"scope":"desktop","x":1500,"y":600}),
            "large-image",
        )
        .await;
        assert_ne!(result.is_error, Some(true), "{}", text(&result));
        let calls = fixture.calls.lock().unwrap();
        let (_, click) = calls.iter().find(|(name, _)| name == "click").unwrap();
        assert_eq!(
            (click["x"].as_f64(), click["y"].as_f64()),
            (Some(750.0), Some(300.0))
        );
    }
    // 【補足】get_app ではウィンドウ選択とツリー取得が同じ準備待ち期限を共有し、list_apps は待たないこと、
    // click と get_screenshot では待ち期限が設定されないことを確認する。
    #[tokio::test]
    async fn ax_observation_shares_one_readiness_deadline_but_input_and_screenshot_do_not_wait() {
        let (registry, fixture, context) = setup();
        let result = call(
            &registry,
            context.clone(),
            "get_app",
            json!({"app":"Fixture"}),
            "readiness",
        )
        .await;
        assert_ne!(result.is_error, Some(true), "{}", text(&result));
        let reads = fixture.readiness.lock().unwrap().clone();
        let selection = reads
            .iter()
            .find(|(name, _)| name == "list_windows")
            .unwrap()
            .1;
        let walk = reads
            .iter()
            .find(|(name, _)| name == "get_window_state")
            .unwrap()
            .1;
        assert!(selection.is_some());
        assert_eq!(selection, walk);
        assert!(reads
            .iter()
            .filter(|(name, _)| name == "list_apps")
            .all(|(_, deadline)| deadline.is_none()));
        for (name, args) in [
            ("click", json!({"app":"Fixture","element":1})),
            ("get_screenshot", json!({"app":"Fixture"})),
        ] {
            fixture.readiness.lock().unwrap().clear();
            let result = call(&registry, context.clone(), name, args, "readiness").await;
            assert_ne!(result.is_error, Some(true), "{}", text(&result));
            assert!(fixture
                .readiness
                .lock()
                .unwrap()
                .iter()
                .all(|(_, deadline)| deadline.is_none()));
        }
        assert!(crate::tool::current_ax_readiness_deadline().is_none());
    }
    // 【補足】デスクトップ操作の検証: 撮影前のクリックは拒否、撮影後は座標換算と修飾キー変換が行われる、
    // 画像範囲外の座標は拒否、別セッション（desktop-b）は撮影済みとみなされない、画面幅が変わったら
    // 再撮影を要求、さらにアプリ用のツール（list_apps 等）は一切呼ばれないこと。
    #[tokio::test]
    async fn desktop_maps_the_observed_frame_once_and_invalidates_changed_geometry() {
        let (mut registry, fixture, context) = setup();
        registry.set_coordinate_space_normalized(true);
        let result = call(
            &registry,
            context.clone(),
            "click",
            json!({"scope":"desktop","x":1500,"y":600}),
            "desktop-a",
        )
        .await;
        assert_eq!(
            result.structured_content.unwrap()["code"],
            "screenshot_required"
        );
        let result = call(
            &registry,
            context.clone(),
            "get_screenshot",
            json!({"scope":"desktop"}),
            "desktop-a",
        )
        .await;
        assert_ne!(result.is_error, Some(true), "{}", text(&result));
        let result = call(
            &registry,
            context.clone(),
            "click",
            json!({"scope":"desktop","x":1500,"y":600,"key":"shift"}),
            "desktop-a",
        )
        .await;
        assert_ne!(result.is_error, Some(true), "{}", text(&result));
        let action = fixture
            .calls
            .lock()
            .unwrap()
            .iter()
            .find(|(name, _)| name == "click")
            .unwrap()
            .1
            .clone();
        assert_eq!(action["x"], 750.0);
        assert_eq!(action["y"], 300.0);
        assert_eq!(action["modifier"], json!(["shift"]));
        assert!(action.get("pid").is_none());
        let result = call(
            &registry,
            context.clone(),
            "click",
            json!({"scope":"desktop","x":2000,"y":0}),
            "desktop-a",
        )
        .await;
        assert_eq!(
            result.structured_content.unwrap()["code"],
            "invalid_arguments"
        );
        let result = call(
            &registry,
            context.clone(),
            "click",
            json!({"scope":"desktop","x":100,"y":100}),
            "desktop-b",
        )
        .await;
        assert_eq!(
            result.structured_content.unwrap()["code"],
            "screenshot_required"
        );
        *fixture.screen_width.lock().unwrap() = 800;
        let result = call(
            &registry,
            context,
            "click",
            json!({"scope":"desktop","x":100,"y":100}),
            "desktop-a",
        )
        .await;
        assert_eq!(
            result.structured_content.unwrap()["code"],
            "screenshot_required"
        );
        let calls = fixture.calls.lock().unwrap();
        assert_eq!(
            calls
                .iter()
                .filter(|(name, _)| name == "get_desktop_state")
                .count(),
            1
        );
        assert_eq!(calls.iter().filter(|(name, _)| name == "click").count(), 1);
        assert!(!calls
            .iter()
            .any(|(name, _)| matches!(name.as_str(), "list_apps" | "get_window_state")));
    }

    // 【補足】get_app でネイティブ番号 100 が ID 1 として表示され、生の elements は返さないこと。
    // ウィンドウが 7→8 に変わると古い ID 1 は element_stale（未送信）で拒否され click は呼ばれない。
    // 再観測後は新しい ID でクリックでき、ネイティブには window_id=8 と element_token が渡ることを確認する。
    #[tokio::test]
    async fn app_calls_resolve_in_the_driver_and_refuse_stale_ids_before_dispatch() {
        let (registry, fixture, context) = setup();
        let result = call(
            &registry,
            context.clone(),
            "get_app",
            json!({"app":"Fixture"}),
            "a",
        )
        .await;
        assert_ne!(result.is_error, Some(true), "{}", text(&result));
        assert!(text(&result).contains("[1] button Save"));
        assert!(result.structured_content.unwrap().get("elements").is_none());
        let observed = fixture.calls.lock().unwrap().clone();
        assert_eq!(
            observed
                .iter()
                .filter(|(name, _)| name == "get_window_state")
                .count(),
            1
        );
        assert_eq!(observed.last().unwrap().1["include_screenshot"], false);
        assert_eq!(observed.last().unwrap().1["include_accessibility"], true);
        *fixture.window.lock().unwrap() = 8;
        let result = call(
            &registry,
            context.clone(),
            "click",
            json!({"app":"Fixture","element":1}),
            "a",
        )
        .await;
        assert_eq!(
            result.structured_content.as_ref().unwrap()["code"],
            "element_stale"
        );
        assert_eq!(result.structured_content.unwrap()["sent"], false);
        assert!(!fixture
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|(name, _)| name == "click"));
        call(
            &registry,
            context.clone(),
            "get_ax_state",
            json!({"app":"Fixture"}),
            "a",
        )
        .await;
        let result = call(
            &registry,
            context,
            "click",
            json!({"app":"Fixture","element":2}),
            "a",
        )
        .await;
        assert_ne!(result.is_error, Some(true), "{}", text(&result));
        let calls = fixture.calls.lock().unwrap();
        let action = &calls.iter().find(|(name, _)| name == "click").unwrap().1;
        assert_eq!(action["window_id"], 8);
        assert_eq!(action["element_token"], "native-token");
        assert!(action.get("element").is_none());
    }

    // 【補足】ウィンドウが別の仮想デスクトップ（Space）にあり古い状態の可能性がある場合、
    // すべての観測ツールで注意書きが本文とメタデータに残ることを確認する。
    #[tokio::test]
    async fn app_observation_preserves_off_space_warning_on_all_observation_routes() {
        let (registry, fixture, context) = setup();
        *fixture.off_space.lock().unwrap() = true;
        for name in [
            "get_app",
            "get_ax_state",
            "get_screenshot",
            "get_ax_state_and_screenshot",
        ] {
            let result = call(
                &registry,
                context.clone(),
                name,
                json!({"app":"Fixture"}),
                "off-space",
            )
            .await;
            assert_ne!(result.is_error, Some(true), "{name}: {}", text(&result));
            assert!(
                text(&result).contains("This read may show an older state."),
                "{name}"
            );
            let metadata = result.structured_content.unwrap();
            assert_eq!(metadata["on_current_space"], false);
            assert_eq!(
                metadata["off_space_staleness"],
                "This read may show an older state."
            );
        }
    }
    // 【補足】セッション a で観測した ID はセッション b では使えないこと、スキーマに無い引数
    // （delivery_mode）はネイティブ呼び出し前に拒否されることを確認する。
    #[tokio::test]
    async fn app_state_is_transport_isolated_and_options_are_checked_before_native_calls() {
        let (registry, fixture, context) = setup();
        call(
            &registry,
            context.clone(),
            "get_app",
            json!({"app":"Fixture"}),
            "a",
        )
        .await;
        let result = call(
            &registry,
            context.clone(),
            "click",
            json!({"app":"Fixture","element":1}),
            "b",
        )
        .await;
        assert_eq!(result.structured_content.unwrap()["code"], "element_stale");
        let before = fixture.calls.lock().unwrap().len();
        let result = call(
            &registry,
            context,
            "click",
            json!({"app":"Fixture","element":1,"delivery_mode":"foreground"}),
            "a",
        )
        .await;
        assert_eq!(
            result.structured_content.unwrap()["code"],
            "invalid_arguments"
        );
        assert_eq!(fixture.calls.lock().unwrap().len(), before);
    }
    // 【補足】Windows の引数付き起動コマンドは識別子としてそのまま保持され、同名アプリ 2 つは
    // 名前指定だと曖昧として拒否、パス指定（大文字小文字無視）なら一意に解決できることを確認する。
    #[test]
    fn app_identity_preserves_opaque_windows_launch_arguments_and_rejects_ambiguity() {
        let apps = json!([
            {"name":"Editor","bundle_id":"C:\\Editor.exe","launch_path":"C:\\Editor.exe --Profile ABC"},
            {"name":"Editor","bundle_id":"C:\\Other.exe","launch_path":"C:\\Other.exe"},
        ]);
        assert_eq!(identity(&apps[0]), "C:\\Editor.exe --Profile ABC");
        assert!(resolve_app(&apps, "Editor").is_err());
        assert_eq!(
            resolve_app(&apps, "c:\\EDITOR.exe").unwrap()["bundle_id"],
            "C:\\Editor.exe"
        );
    }
}
