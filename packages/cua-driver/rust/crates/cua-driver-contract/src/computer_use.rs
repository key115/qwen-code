use serde::Serialize;
use serde_json::{json, Map, Value};

// 【補足】このファイルの役割: 「Computer Use」向けのアプリ単位の操作ツール群（get_state, click, type_text など
// 19 個）の定義。lib.rs のマニフェスト（pid/window_id を直接指定する低レベル契約）とは別系統で、
// LLM が「アプリ名 + 観測結果の短い要素 ID（または画面座標）」で操作できる簡易インターフェースを提供する。
// - tools(): ツール一覧（名前・TS 側メソッド名・説明・読み取り専用か・入力 JSON Schema）を返す。
//   crates/cua-driver-core/src/tool.rs がこれを MCP ツールとして登録し、crates/cua-driver-core/src/computer_use.rs が実行する。
// - manifest(): bin/cua-contract-gen.rs が typescript/computer-use/interface.json に書き出し、TypeScript クライアントが使う。
// - is_app_call(): ある呼び出しがこのアプリ単位の系統に属するかを判定する（tool.rs のディスパッチで使用）。

// 【補足】ツール 1 件の定義。name は MCP 上のツール名（snake_case）、method は TypeScript 側のメソッド名（camelCase）。
// &'static str は「プログラム全体の期間有効な文字列リテラルへの参照」（Java の String 定数に近い）。
#[derive(Clone, Debug, Serialize)]
pub struct ComputerUseTool {
    pub name: &'static str,
    pub method: &'static str,
    pub description: &'static str,
    pub read_only: bool,
    pub input_schema: Value,
}

// 【補足】ツール 1 件分の入力スキーマを組み立てるヘルパー。手順:
//   1. 全ツール共通のプロパティ app（操作対象アプリの指定）と session（セッション名）を用意する
//      （get_state はアプリ一覧を返すツールなので app を外す）
//   2. ツール固有の parameters を追加する
//   3. デスクトップ全体を対象にできるツール（スクリーンショットや入力系）には scope: "desktop" を追加し、
//      app と scope のどちらか一方を指定する形にする（key_down/key_up は app を受け付けずデスクトップ専用）
//   4. デスクトップ対応ツールでは required から app を除き（scope で代替できるため）、
//      additionalProperties: false（未知のキーを拒否）付きの object スキーマにまとめる
fn tool(
    name: &'static str,
    method: &'static str,
    description: &'static str,
    read_only: bool,
    parameters: Value,
    required: &[&str],
) -> ComputerUseTool {
    let mut properties = Map::from_iter([
        (
            "app".into(),
            json!({"type":"string","minLength":1,"description":"Exact application name, identifier or absolute path from get_state/get_app."}),
        ),
        (
            "session".into(),
            json!({"type":"string","description":crate::MULTI_CALL_SESSION_DESCRIPTION}),
        ),
    ]);
    if name == "get_state" {
        properties.remove("app");
    }
    properties.extend(parameters.as_object().expect("object schema").clone());
    let desktop = matches!(
        name,
        "get_screenshot"
            | "click"
            | "double_click"
            | "right_click"
            | "scroll"
            | "drag"
            | "type_text"
            | "press_key"
            | "hotkey"
            | "key_down"
            | "key_up"
    );
    if desktop {
        properties.insert("scope".into(), json!({"type":"string","enum":["desktop"],"description":"Explicit foreground desktop input. Coordinates use the latest primary-display screenshot pixels. Omit app."}));
        if matches!(name, "key_down" | "key_up") {
            properties.remove("app");
        } else {
            properties.get_mut("app").unwrap()["description"] = json!(
                "Exact application name, identifier or absolute path. Supply exactly one of app or scope:desktop."
            );
        }
    }
    let schema = json!({
        "type":"object", "properties":properties,
        "required":required.iter().filter(|field| !desktop || **field != "app").collect::<Vec<_>>(), "additionalProperties":false,
    });
    ComputerUseTool {
        name,
        method,
        description,
        read_only,
        input_schema: schema,
    }
}

// 【補足】Computer Use ツールの一覧を作る。共通部品のスキーマを先に組み立てて使い回す:
// - observation: 観測系ツール（AX ツリー = アクセシビリティ情報のテキスト化）の取得量の上限など。
//   force_full は「前回との差分ではなく全体を返す」指定。get_app（初回観測）では意味がないので除いた版も作る。
// - point: 操作位置の指定。element（観測結果の短い要素 ID）か、スクリーンショット上の座標 x/y のどちらか。
// - click / scroll: point に修飾キー・ボタン・回数、またはスクロール方向・量を加えたもの。
// json! マクロは JSON リテラルをその場で serde_json::Value として組み立てる。
pub fn tools() -> Vec<ComputerUseTool> {
    let observation = json!({
        "force_full":{"type":"boolean","default":false},
        "max_text_chars":{"type":"integer","minimum":512,"maximum":1000000,"default":12000},
        "max_elements":{"type":"integer","minimum":1},
        "max_depth":{"type":"integer","minimum":1},
    });
    let mut initial_observation = observation.clone();
    initial_observation
        .as_object_mut()
        .unwrap()
        .remove("force_full");
    let point = json!({
        "element":{"type":"integer","minimum":0,"description":"Short ID from the latest observation of this app window."},
        "x":{"type":"number","description":"Window screenshot pixel x. Requires a current screenshot."},
        "y":{"type":"number","description":"Window screenshot pixel y. Requires a current screenshot."},
    });
    let mut click = point.clone();
    click["key"] = json!({"type":"array","items":{"type":"string"},"description":"Modifier keys held during the click, such as [\"shift\"] or [\"ctrl\",\"shift\"]."});
    click["button"] = json!({"type":"string","enum":["left","middle","right"],"default":"left"});
    click["count"] = json!({"type":"integer","minimum":1,"maximum":3,"default":1});
    let mut scroll = point;
    scroll["direction"] = json!({"type":"string","enum":["up","down","left","right"]});
    scroll["amount"] = json!({"type":"integer","minimum":1,"maximum":50,"default":3});
    let text = json!({"text":{"type":"string"}});
    // 【補足】各ツールの説明文（英語）は LLM がツールの使い分けを判断する材料になるため、
    // 「操作後に結果を観測してから再試行せよ」「set_value は値全体の置換」などの運用ルールまで書かれている。
    vec![
        tool("get_state", "getState", "List applications and their windows. Use an exact app selector for subsequent calls.", true, json!({}), &[]),
        tool("get_app", "getApp", "Resolve an application and return its full AX state without an image. A stopped, uniquely identified application may be opened for observation; actions never relaunch it.", false, initial_observation, &["app"]),
        tool("get_ax_state", "getAXState", "Observe AX text without capturing pixels. Uses a diff after the first observation; force_full requests a complete view. Short IDs belong to this app window's current observation.", true, observation.clone(), &["app"]),
        tool("get_screenshot", "getScreenshot", "Observe the current application window screenshot without an AX walk. Coordinates in actions use this image's pixels.", true, json!({}), &["app"]),
        tool("get_ax_state_and_screenshot", "getAXStateAndScreenshot", "Observe AX text and the current window image together. Uses an AX diff unless force_full is set.", true, observation, &["app"]),
        tool("click", "click", "Click a current short element ID or screenshot point. Optional key holds modifiers during the click. Observe the result before retrying an unconfirmed action.", false, click, &["app"]),
        tool("double_click", "doubleClick", "Double-click a current short element ID or screenshot point, then observe the result.", false, json!({"element":{"type":"integer","minimum":0},"x":{"type":"number"},"y":{"type":"number"}}), &["app"]),
        tool("right_click", "rightClick", "Right-click a current short element ID or screenshot point, then observe the result.", false, json!({"element":{"type":"integer","minimum":0},"x":{"type":"number"},"y":{"type":"number"}}), &["app"]),
        tool("scroll", "scroll", "Scroll at a current element or screenshot point. Observe the result before sending another scroll.", false, scroll, &["app","direction"]),
        tool("drag", "drag", "Drag between current window screenshot points. Unsupported background gestures refuse before sending input; use semantic value operations when available.", false, json!({"from_x":{"type":"number"},"from_y":{"type":"number"},"to_x":{"type":"number"},"to_y":{"type":"number"}}), &["app","from_x","from_y","to_x","to_y"]),
        tool("type_text", "typeText", "Insert text at the current text caret. This does not replace the whole field; use set_value for replacement.", false, text.clone(), &["app","text"]),
        tool("set_value", "setValue", "Replace the entire value of the current short element ID and read back the result. Refuses a non-settable element or a write that was not applied.", false, json!({"element":{"type":"integer","minimum":0},"value":{"type":"string"}}), &["app","element","value"]),
        tool("press_key", "pressKey", "Press a key in the selected app. Optional modifiers form a chord. Observe before retrying an unconfirmed dispatch.", false, json!({"key":{"type":"string"},"modifiers":{"type":"array","items":{"type":"string"}}}), &["app","key"]),
        tool("hotkey", "hotkey", "Press a modifier/key chord in the selected app.", false, json!({"keys":{"type":"array","minItems":1,"items":{"type":"string"}}}), &["app","keys"]),
        tool("key_down", "desktop.keyDown", "Hold a desktop key for this session. Release with key_up in finally. Session end releases owned keys. While keys are held, use key_down/key_up for chords and desktop pointer actions without explicit modifiers.", false, json!({"key":{"type":"string","minLength":1}}), &["scope","key"]),
        tool("key_up", "desktop.keyUp", "Release a desktop key held by this session. Another session cannot release it.", false, json!({"key":{"type":"string","minLength":1}}), &["scope","key"]),
        tool("paste", "paste", "Paste text at the caret using a temporary clipboard value, then restore the previous clipboard even if the operation fails.", false, text, &["app","text"]),
        tool("select_text", "selectText", "Select one unambiguous text match inside a current short element ID. Does not change the field value.", false, json!({"element":{"type":"integer","minimum":0},"text":{"type":"string"}}), &["app","element","text"]),
        tool("perform_secondary_action", "performSecondaryAction", "Perform an explicitly named secondary accessibility action on a current short element ID.", false, json!({"element":{"type":"integer","minimum":0},"action":{"type":"string"}}), &["app","element","action"]),
    ]
}

// 【補足】interface.json の最上位構造（version と tools 配列）。
pub fn manifest() -> Value {
    json!({"version":1,"tools":tools()})
}

/// Versioned dispatch acknowledgement for the app surface; no effect is claimed.
///
/// アプリ操作のディスパッチを受け付けたことを示す、バージョン付きの応答。操作の効果は表明しない。
///
/// 【補足】ネイティブ側がアプリ操作を「送信した」ことだけを示す応答（computer_use は形式バージョンで常に 1、sent は true）。
/// 実際に画面が変わったかは保証しないため、呼び出し側（LLM）は操作後に観測し直して結果を確かめる必要がある。
/// deny_unknown_fields により、想定外のキーが混じった応答は不正として扱われる。
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppActionOutput {
    pub computer_use: u8,
    pub sent: bool,
}
impl AppActionOutput {
    // 【補足】形式バージョンが 1 でない、または sent が false の応答は不正な受け付け応答としてエラーにする。
    pub fn validate(&self) -> Result<(), String> {
        if self.computer_use != 1 || !self.sent {
            return Err("invalid Computer Use dispatch acknowledgement".into());
        }
        Ok(())
    }
}

// 【補足】名前と引数から「アプリ単位の Computer Use 系統の呼び出し」かを判定する。
// - 観測系 5 ツール（get_state など）は名前だけで該当とみなす
// - それ以外は、引数に app があるか scope == "desktop" であり、かつ名前が tools() のどれかに一致する場合に該当
// click など同じ名前のツールが低レベル契約（pid/window_id 指定）にも存在するため、引数の形で振り分けている。
// 呼び出し元: crates/cua-driver-core/src/tool.rs のツール呼び出し処理。
pub fn is_app_call(name: &str, args: &Value) -> bool {
    matches!(
        name,
        "get_state" | "get_app" | "get_ax_state" | "get_screenshot" | "get_ax_state_and_screenshot"
    ) || (args.get("app").is_some() || args["scope"] == "desktop")
        && tools().iter().any(|tool| tool.name == name)
}
