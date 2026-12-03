// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Typed inputs for the published Cua Driver SDK surface.
//!
//! These types are transport-free. The contract generator derives JSON Schema
//! from them, and live Rust handlers deserialize the same types before acting.
//!
//! 公開 Cua Driver SDK が受け付ける型付きの入力。
//!
//! これらの型は通信方式に依存しない。契約ジェネレーターはこの型から JSON Schema を
//! 生成し、実行時の Rust ハンドラーも操作前に同じ型へデシリアライズする。

// 【補足】このファイルの役割: 各 MCP ツールの「入力引数」を Rust の構造体・列挙型として定義する。
// 1 つの型が 3 つの役割を兼ねる（Java なら DTO + Bean Validation + JSON Schema 生成を 1 クラスで行うイメージ）:
//   1. serde の Deserialize: MCP で届いた JSON 引数を型に変換する（crates/cua-driver-core のツール実装が使用）
//   2. schemars の JsonSchema: 型から入力 JSON Schema を生成し、マニフェスト（contract/manifest.json）や
//      MCP の tools/list に載せる（desktop.rs / session.rs / cursor_tools.rs の contract::<I, O>() 経由）
//   3. uniffi::Record / uniffi::Enum: Python/TypeScript 等の SDK に同じ型を公開する
// 【重要】JsonSchema を derive した型・フィールドに付いた `///` ドキュメントコメントは、生成スキーマの
// "description"（LLM が読むツール引数の説明）になる。そのため本ファイルの日本語訳は `//` の通常コメントで書き、
// 生成物（manifest.json）が変わらないようにしている。
// よく出る属性の意味:
//   - #[serde(default, skip_serializing_if = "Option::is_none")]: JSON で省略可能、None なら出力しない
//   - #[serde(deny_unknown_fields)]: 未知のキーがあればデシリアライズ失敗（スキーマでは additionalProperties: false）
//   - #[schemars(schema_with = "xxx_schema")]: 自動生成ではなく下で定義した関数 xxx_schema のスキーマを使う
//   - #[uniffi(default = None)]: SDK 側の引数既定値
use crate::{schema_settings, CursorThemeSelection};
use schemars::{json_schema, JsonSchema, Schema, SchemaGenerator};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;

// 【補足】ToolInput: 「ある MCP ツールの入力型である」ことを表すトレイト（Java のインターフェースに相当）。
// - TOOL_NAME: 対応するツール名（関連定数。実装ごとに "click" などを指定）
// - input_schema(): 既定実装。lib.rs の schema_settings() で型から JSON Schema を生成し、
//   normalize_input_schema() でドライバーの実行時スキーマと同じ書き方（方言）に整える。
// `Serialize + DeserializeOwned + JsonSchema` はトレイト境界で、実装する型はこれらも満たす必要がある。
pub trait ToolInput: Serialize + DeserializeOwned + JsonSchema {
    const TOOL_NAME: &'static str;

    fn input_schema() -> Value {
        let schema = schema_settings()
            .into_generator()
            .into_root_schema_for::<Self>();
        let mut value = serde_json::to_value(schema).expect("tool input schema serializes");
        normalize_input_schema(&mut value);
        value
    }
}

// 【補足】schemars が出力したスキーマを、ドライバー本体が手書きしている実行時スキーマと同じ方言に正規化する
// （そうしないと compatibility.rs の包含チェックや SDK 生成で無用な差分が出る）。再帰的に以下を行う:
//   1. "title" を削除し、"default": null も削除する
//   2. Option<T> から生成された "type": ["string", "null"] を "type": "string" にする（null を許す表現を外す）
//   3. anyOf が [T, null] の形なら T をその場に展開する
//   4. 文字列の const は enum: [値]、数値の const は minimum = maximum = 値 に書き換える
//      （compatibility.rs が扱う最小限のキーワードに寄せるため）
//   5. "type": "object" には properties / required / additionalProperties を必ず明示する
//   6. properties・$defs・items・additionalProperties・anyOf/oneOf/allOf の子スキーマにも同じ処理を適用する
// 注意: "properties" の中の値（プロパティ名 → スキーマ）は子スキーマとして処理するので、"title" という名前の
// プロパティそのものは消えない（テスト input_schema_normalization_keeps_property_names_and_literal_values で確認）。
// 呼び出し元: 下の input_schema()、action_target_schema()、crates/cua-driver-core/src/tool.rs。
pub fn normalize_input_schema(value: &mut Value) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    object.remove("title");
    if object.get("default").is_some_and(Value::is_null) {
        object.remove("default");
    }
    if let Some(types) = object.get("type").and_then(Value::as_array) {
        let kept: Vec<_> = types
            .iter()
            .filter(|kind| kind.as_str() != Some("null"))
            .cloned()
            .collect();
        if let [kind] = kept.as_slice() {
            object.insert("type".into(), kind.clone());
        }
    }
    if let Some(variants) = object.get("anyOf").and_then(Value::as_array) {
        let kept: Vec<_> = variants
            .iter()
            .filter(|schema| schema["type"] != "null")
            .cloned()
            .collect();
        if let [Value::Object(schema)] = kept.as_slice() {
            let schema = schema.clone();
            object.remove("anyOf");
            object.extend(schema);
        }
    }
    if let Some(constant) = object.remove("const") {
        match constant {
            Value::String(text) => {
                object.insert("type".into(), serde_json::json!("string"));
                object.insert("enum".into(), serde_json::json!([text]));
            }
            Value::Number(number) => {
                object.insert("minimum".into(), serde_json::json!(number));
                object.insert("maximum".into(), serde_json::json!(number));
            }
            other => {
                object.insert("const".into(), other);
            }
        }
    }
    if object.get("type").and_then(Value::as_str) == Some("object") {
        object
            .entry("properties")
            .or_insert_with(|| serde_json::json!({}));
        object
            .entry("required")
            .or_insert_with(|| serde_json::json!([]));
        object
            .entry("additionalProperties")
            .or_insert(Value::Bool(true));
    }
    for key in ["properties", "$defs"] {
        if let Some(children) = object.get_mut(key).and_then(Value::as_object_mut) {
            for child in children.values_mut() {
                normalize_input_schema(child);
            }
        }
    }
    for key in ["items", "additionalProperties"] {
        if let Some(child) = object.get_mut(key).filter(|child| child.is_object()) {
            normalize_input_schema(child);
        }
    }
    for key in ["anyOf", "oneOf", "allOf"] {
        if let Some(children) = object.get_mut(key).and_then(Value::as_array_mut) {
            for child in children {
                normalize_input_schema(child);
            }
        }
    }
}

// 【補足】ここから下の xxx_schema 関数は、フィールドの #[schemars(schema_with = "...")] から呼ばれる
// 「部品スキーマ」。Option<T> のままだと null を許すスキーマになるため明示的に型だけを返すもの、
// 数値の範囲（minimum/maximum）や文字列長の制限を付けるものがある。
// 引数の SchemaGenerator は schemars の決まった関数シグネチャのためのもので、使わないものは `_` にしている。
fn string_schema(generator: &mut SchemaGenerator) -> Schema {
    String::json_schema(generator)
}

fn boolean_schema(generator: &mut SchemaGenerator) -> Schema {
    bool::json_schema(generator)
}

// 【補足】複数回の呼び出しにまたがる操作で使う session 引数の共通説明文（LLM 向け）。訳:
// 「複数回の呼び出しにまたがる作業では、短い公開セッションラベルを使い、それを受け付けるすべての呼び出しで
// 繰り返し指定するのが望ましい。省略すると、認証済みトランスポート（接続）に暗黙的に紐づくセッションを使う」。
// 各入力型の session フィールドの `///` にも同じ文があり、lib.rs のテストで一致を検証している。
// 行末の `\` は Rust の文字列リテラル内で改行と次行の先頭空白を取り除く継続記号。
pub const MULTI_CALL_SESSION_DESCRIPTION: &str =
    "For multi-call work, prefer a short public session label and repeat it on every call that \
     accepts it. Omit it to use the authenticated transport's implicit lifecycle session.";

fn string_list_schema(generator: &mut SchemaGenerator) -> Schema {
    Vec::<String>::json_schema(generator)
}

// 【補足】invoke_menu のメニューパス: 1〜16 階層、各ラベルは 1〜200 文字の空でない文字列。
fn menu_path_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({
        "type": "array",
        "minItems": 1,
        "maxItems": 16,
        "items": { "type": "string", "minLength": 1, "maxLength": 200 }
    })
}

fn number_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "number" })
}

fn positive_number_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "number", "minimum": 1 })
}

fn positive_integer_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "integer", "minimum": 1 })
}

fn observation_revision_schema(_: &mut SchemaGenerator) -> Schema {
    // Mirrors the live platform subschema so the portable projection stays a
    // provable subset of every runtime `get_window_state` schema.
    // 各プラットフォームが実行時に使うサブスキーマに合わせ、共通入力が
    // すべての `get_window_state` スキーマの部分集合であることを検証できるようにする。
    json_schema!({
        "type": "object",
        "required": ["version", "serializer_version", "projection_version"],
        "properties": {
            "version": { "type": "integer", "const": 1 },
            "serializer_version": { "type": "string", "minLength": 1, "maxLength": 128 },
            "projection_version": { "type": "string", "minLength": 1, "maxLength": 128 },
            "base_revision_id": { "type": "string", "minLength": 1, "maxLength": 256 },
            "force_full": { "type": "boolean", "default": false }
        },
        "additionalProperties": false
    })
}

fn click_button_schema(generator: &mut SchemaGenerator) -> Schema {
    ClickButton::json_schema(generator)
}

fn scroll_by_schema(generator: &mut SchemaGenerator) -> Schema {
    ScrollBy::json_schema(generator)
}

// 【補足】クリック回数 1〜3（シングル／ダブル／トリプル）、ドラッグ時間 0〜10000 ms、ドラッグの分割ステップ 1〜200、
// 届け方は background / foreground、スクロール量 1〜50、カーソルテーマ ID 1〜200 文字、
// 要素トークン（観測結果で得た AX 要素の不透明な ID）1〜512 文字、エスカレーション詳細 最大 200 文字。
fn click_count_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "integer", "minimum": 1, "maximum": 3 })
}

fn drag_duration_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "integer", "minimum": 0, "maximum": 10000 })
}

fn drag_steps_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "integer", "minimum": 1, "maximum": 200 })
}

fn delivery_mode_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "string", "enum": ["background", "foreground"] })
}

fn scroll_amount_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "integer", "minimum": 1, "maximum": 50 })
}

fn cursor_theme_id_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "string", "minLength": 1, "maxLength": 200 })
}

fn element_token_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "string", "minLength": 1, "maxLength": 512 })
}

fn escalation_detail_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "string", "maxLength": 200 })
}

fn capture_scope_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({
        "type": "string",
        "enum": ["auto", "window", "desktop"]
    })
}

// 【補足】CaptureScope: セッションのキャプチャ範囲（旧仕様の互換用）。auto / window（ウィンドウ単位）/ desktop（画面全体）。
// parse() は文字列から変換（未知なら None）、as_str() はその逆。Display 実装で `format!("{}", scope)` でも文字列化できる
// （Java の toString() オーバーライドに相当）。
#[derive(
    Debug, Clone, Copy, Default, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum,
)]
#[serde(rename_all = "snake_case")]
pub enum CaptureScope {
    #[default]
    Auto,
    Window,
    Desktop,
}

impl CaptureScope {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "auto" => Some(Self::Auto),
            "window" => Some(Self::Window),
            "desktop" => Some(Self::Desktop),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Window => "window",
            Self::Desktop => "desktop",
        }
    }
}

impl std::fmt::Display for CaptureScope {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

// 【補足】EscalationReason: escalate_session でセッションの権限・範囲を広げる（例: バックグラウンド操作から
// 前面操作へ）理由。AX ツリーと画面の不一致、バックグラウンド送信失敗、前面操作でも効果なし、対象ウィンドウなし、その他。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum EscalationReason {
    AxTreePixelMismatch,
    BackgroundDeliveryFailed,
    ForegroundIneffective,
    NoWindowTarget,
    Other,
}

impl EscalationReason {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "ax_tree_pixel_mismatch" => Some(Self::AxTreePixelMismatch),
            "background_delivery_failed" => Some(Self::BackgroundDeliveryFailed),
            "foreground_ineffective" => Some(Self::ForegroundIneffective),
            "no_window_target" => Some(Self::NoWindowTarget),
            "other" => Some(Self::Other),
            _ => None,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AxTreePixelMismatch => "ax_tree_pixel_mismatch",
            Self::BackgroundDeliveryFailed => "background_delivery_failed",
            Self::ForegroundIneffective => "foreground_ineffective",
            Self::NoWindowTarget => "no_window_target",
            Self::Other => "other",
        }
    }
}

// 【補足】DesktopScope: 値が "desktop" だけの列挙型。旧形式の `scope: "desktop"` 引数を表す。
// JsonSchema は下で手書き実装し、{"const": "desktop"}（→ 正規化で enum: ["desktop"]）を出す。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, uniffi::Enum)]
pub enum DesktopScope {
    #[serde(rename = "desktop")]
    Desktop,
}

// 【補足】DeliveryMode: 入力の届け方。background = ウィンドウを前面に出さずに送る、foreground = 前面に出して送る。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryMode {
    Background,
    Foreground,
}

fn desktop_scope_schema(generator: &mut SchemaGenerator) -> Schema {
    DesktopScope::json_schema(generator)
}

// 【補足】ActionTarget: 操作対象を「ウィンドウ（pid + window_id）」か「デスクトップ（display_id）」で指定する。
// #[serde(tag = "kind")] は内部タグ方式で、JSON は {"kind":"window","pid":1,"window_id":2} のようになる
// （Java の Jackson の @JsonTypeInfo(property="kind") に相当）。
// JsonSchema は下で手書きしている。自動生成だと anyOf（バリアントごとの分岐）になり、ドライバーの方言や
// compatibility.rs の比較器が扱えないため、kind・pid・window_id・display_id を並べた 1 つの object にしている。
// その分スキーマ上は「window なら pid・window_id が必須」「desktop なら display_id が必須」を表せないが、serde のデシリアライズで不足は拒否される（テストで確認）。
/// Exact capture/input target selected independently for each action.
///
/// `display_id="primary"` is the portable desktop target in this release.
/// Platforms that cannot address another display reject it explicitly rather
/// than silently changing coordinate spaces.
// （訳）アクションごとに個別に選ぶ、キャプチャ・入力の正確な対象。
// `display_id="primary"` がこのリリースでの共通（ポータブル）なデスクトップ対象である。
// 別のディスプレイを扱えないプラットフォームは、座標空間を黙って切り替えるのではなく、明示的に拒否する。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, uniffi::Enum)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ActionTarget {
    Window { pid: u32, window_id: u64 },
    Desktop { display_id: String },
}

impl JsonSchema for ActionTarget {
    fn schema_name() -> std::borrow::Cow<'static, str> {
        "ActionTarget".into()
    }
    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({
            "type": "object",
            "description": "Exact window or desktop target. Window requires pid and window_id; desktop requires display_id.",
            "required": ["kind"],
            "properties": {
                "kind": {"type":"string","enum":["window","desktop"]},
                "pid": {"type":"integer","minimum":0},
                "window_id": {"type":"integer","minimum":0},
                "display_id": {"type":"string","description":"Use primary for the primary display."}
            }
        })
    }
}

// 【補足】ActionTarget 単体の正規化済みスキーマを返す。crates/cua-driver-core 側で実行時スキーマを組み立てる際に使う【推測】。
pub fn action_target_schema() -> Value {
    let schema = schema_settings()
        .into_generator()
        .into_root_schema_for::<ActionTarget>();
    let mut value = serde_json::to_value(schema).expect("action target schema serializes");
    normalize_input_schema(&mut value);
    value
}

impl JsonSchema for DesktopScope {
    fn schema_name() -> std::borrow::Cow<'static, str> {
        "DesktopScope".into()
    }

    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({ "const": "desktop" })
    }
}

// 【補足】ClickButton / ScrollDirection / ScrollBy: マウスボタン、スクロール方向、スクロール単位（行／ページ）。
// as_str() はワイヤー形式と同じ snake_case 文字列を返す。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum ClickButton {
    Left,
    Right,
    Middle,
}

impl ClickButton {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Right => "right",
            Self::Middle => "middle",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum ScrollDirection {
    Up,
    Down,
    Left,
    Right,
}

impl ScrollDirection {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Up => "up",
            Self::Down => "down",
            Self::Left => "left",
            Self::Right => "right",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum ScrollBy {
    Line,
    Page,
}

impl ScrollBy {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Line => "line",
            Self::Page => "page",
        }
    }
}

// 【補足】ここから各ツールの入力型。パターンは共通で「構造体の定義 + impl ToolInput（TOOL_NAME の指定）」。
// StartSessionInput: start_session の入力。セッションはエージェントの一連の操作（カーソル表示や録画、
// 権限の範囲など）を束ねる単位。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
pub struct StartSessionInput {
    /// Optional stable public label for this run (e.g. "research-run-1").
    /// When omitted, the authenticated transport lease's implicit session is
    /// created or returned.
    // （訳）この実行に付ける、省略可能で安定した公開ラベル（例: "research-run-1"）。
    // 省略すると、認証済みトランスポートのリース（接続単位の権利）に紐づく暗黙のセッションを作成するか、既存のものを返す。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
    /// Deprecated compatibility policy. New callers select window or desktop
    /// modality on each action instead of storing it on the session.
    // （訳）互換性のためだけに残している非推奨のポリシー。新しい呼び出し側はセッションに保存せず、
    // アクションごとにウィンドウかデスクトップかを選ぶ。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "capture_scope_schema")]
    pub capture_scope: Option<CaptureScope>,
    /// Optional initial cursor theme. The host applies it before the cursor is
    /// first made visible, avoiding a flash of the default theme.
    // （訳）省略可能な初期カーソルテーマ。ホストはカーソルを最初に表示する前に適用するので、
    // 既定テーマが一瞬表示されてしまう（ちらつく）ことを防げる。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor_theme: Option<CursorThemeSelection>,
}

impl ToolInput for StartSessionInput {
    const TOOL_NAME: &'static str = "start_session";
}

// 【補足】EscalateSessionInput: セッションの権限・範囲を広げる要求。detail は診断用の短い文で、秘密情報や画面内容を入れてはならない。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
pub struct EscalateSessionInput {
    pub session: String,
    pub reason: EscalationReason,
    /// Optional bounded diagnostic detail. Never use secrets or page content.
    // （訳）省略可能な、長さ制限付きの診断用の詳細。秘密情報や画面（ページ）の内容は絶対に入れないこと。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "escalation_detail_schema")]
    pub detail: Option<String>,
}

impl ToolInput for EscalateSessionInput {
    const TOOL_NAME: &'static str = "escalate_session";
}

// 【補足】GetSessionStateInput / GetSessionInput / ListSessionsInput / EndSessionInput: セッションの参照・一覧・終了。
// 一覧は「内容を含まない要約」のみを返し、通常のエージェント接続では自分のリース（接続単位の権利）の範囲に限定される。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
pub struct GetSessionStateInput {
    /// Optional public label. When omitted, inspect the caller's attached
    /// implicit session.
    // （訳）省略可能な公開ラベル。省略すると、呼び出し元に紐づいた暗黙のセッションを調べる。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
}

impl ToolInput for GetSessionStateInput {
    const TOOL_NAME: &'static str = "get_session_state";
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
pub struct GetSessionInput {
    /// Optional public label. When omitted, inspect the caller's attached
    /// implicit session.
    // （訳）省略可能な公開ラベル。省略すると、呼び出し元に紐づいた暗黙のセッションを調べる。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
}

impl ToolInput for GetSessionInput {
    const TOOL_NAME: &'static str = "get_session";
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
pub struct ListSessionsInput {
    /// Maximum number of content-free summaries to return (default 50, max
    /// 100). Ordinary agent transports are scoped to their own lease.
    // （訳）返す要約（内容を含まない）の最大件数（既定 50、最大 100）。
    // 通常のエージェント用トランスポートでは、自分自身のリースの範囲に限定される。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    /// Opaque continuation cursor returned by a previous call.
    // （訳）前回の呼び出しが返した、続きを取得するための不透明なカーソル（ページング用）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub cursor: Option<String>,
}

impl ToolInput for ListSessionsInput {
    const TOOL_NAME: &'static str = "list_sessions";
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
pub struct EndSessionInput {
    /// Optional public label to end. When omitted, end the caller's attached
    /// implicit session.
    // （訳）終了するセッションの公開ラベル（省略可能）。省略すると呼び出し元に紐づいた暗黙のセッションを終了する。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
}

// 【補足】SetAgentCursorEnabledInput / SetAgentCursorMotionInput / SetAgentCursorThemeInput / GetAgentCursorStateInput:
// cursor_tools.rs で契約化されるエージェントカーソル設定ツールの入力。いずれも session は必須。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct SetAgentCursorEnabledInput {
    pub session: String,
    pub enabled: bool,
}

impl ToolInput for SetAgentCursorEnabledInput {
    const TOOL_NAME: &'static str = "set_agent_cursor_enabled";
}

// 【補足】カーソルの動きの物理パラメーター（すべて省略可能。指定したものだけ変更）:
// ベジェ曲線のハンドル（start/end_handle）、弧の大きさと流れ（arc_size/arc_flow）、ばね定数（spring）、
// 移動時間・クリック後の滞留時間・無操作で隠れるまでの時間（ミリ秒）、旋回半径（turn_radius）など【推測】。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct SetAgentCursorMotionInput {
    pub session: String,
    pub start_handle: Option<f64>,
    pub end_handle: Option<f64>,
    pub arc_size: Option<f64>,
    pub arc_flow: Option<f64>,
    pub spring: Option<f64>,
    pub glide_duration_ms: Option<f64>,
    pub dwell_after_click_ms: Option<f64>,
    pub idle_hide_ms: Option<f64>,
    pub turn_radius: Option<f64>,
}

impl ToolInput for SetAgentCursorMotionInput {
    const TOOL_NAME: &'static str = "set_agent_cursor_motion";
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct SetAgentCursorThemeInput {
    pub session: String,
    #[schemars(schema_with = "cursor_theme_id_schema")]
    pub theme_id: String,
    #[serde(default)]
    pub reduced_motion: crate::CursorReducedMotion,
}

impl ToolInput for SetAgentCursorThemeInput {
    const TOOL_NAME: &'static str = "set_agent_cursor_theme";
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct GetAgentCursorStateInput {
    pub session: String,
}

impl ToolInput for GetAgentCursorStateInput {
    const TOOL_NAME: &'static str = "get_agent_cursor_state";
}

// 【補足】EndSessionInput の ToolInput 実装（構造体の定義は上にある。Rust では impl を定義と離れた場所に書ける）。
impl ToolInput for EndSessionInput {
    const TOOL_NAME: &'static str = "end_session";
}

// 【補足】GetDesktopStateInput: get_desktop_state（メイン画面全体のスクリーンショット）の入力。
// screenshot_out_file を指定すると PNG を base64 で返す代わりにそのパスへ書き出す（応答サイズの削減）。
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct GetDesktopStateInput {
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
    /// Write the PNG here instead of returning base64.
    // （訳）PNG を base64 で返す代わりに、ここで指定したパスに書き出す。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub screenshot_out_file: Option<String>,
}

impl ToolInput for GetDesktopStateInput {
    const TOOL_NAME: &'static str = "get_desktop_state";
}

// 【補足】ListAppsInput / LaunchAppInput / ListWindowsInput: アプリ一覧・起動・ウィンドウ一覧。
// これらはマニフェストに載らない実行時専用ツールだが、型付きで引数を解釈するために ToolInput を実装している【推測】。
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct ListAppsInput {
    #[uniffi(default = None)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub running_only: Option<bool>,
}

impl ToolInput for ListAppsInput {
    const TOOL_NAME: &'static str = "list_apps";
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct LaunchAppInput {
    /// Application name or absolute installation path discovered by list_apps.
    // （訳）list_apps で見つけたアプリ名、またはインストール先の絶対パス。
    pub name: String,
    /// Windows launcher command returned by list_apps, including shortcut arguments.
    // （訳）list_apps が返した Windows のランチャーコマンド（ショートカットの引数を含む）。
    #[uniffi(default = None)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_path: Option<String>,
}

impl ToolInput for LaunchAppInput {
    const TOOL_NAME: &'static str = "launch_app";
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct ListWindowsInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_screen_only: Option<bool>,
    /// Resolve the macOS application's current AX window and attached sheet.
    // （訳）macOS アプリの現在の AX ウィンドウと、そこに付属するシート（ダイアログ）を解決する。
    #[uniffi(default = None)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_context: Option<bool>,
}

impl ToolInput for ListWindowsInput {
    const TOOL_NAME: &'static str = "list_windows";
}

// 【補足】ObservationRevisionInput: get_window_state の「差分観測プロトコル」へのオプトイン指定。
// 毎回ウィンドウ全体の AX ツリーを返すと LLM のコンテキストを大量に消費するため、呼び出し側が
// 「前回受け取ったリビジョン（base_revision_id）」を伝えると、ドライバーはそこからの差分だけを返せる。
// - バージョンや serializer/projection の想定が食い違う、基準リビジョンが期限切れ等の場合は全体（full）を返す
// - どのリビジョンが実際に下流（LLM）へ渡ったかは呼び出し側が決める（ドライバーは推測しない）
// このフィールドを丸ごと省略すると、従来の全体スナップショットの動作と完全に同じになる。
/// Opt in to the versioned `accessibility.observation_revision.v1` protocol on
/// `get_window_state`. Omitting the whole record preserves the legacy
/// full-snapshot contract byte for byte.
// （訳）`get_window_state` で、バージョン付きの `accessibility.observation_revision.v1` プロトコルを有効にする。
// このレコードを丸ごと省略すると、従来の全体スナップショットの契約をバイト単位で同じに保つ。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct ObservationRevisionInput {
    /// Protocol version. Only `1` is defined; any other value is rejected
    /// with a closed `invalid_observation_revision` error.
    // （訳）プロトコルのバージョン。定義されているのは `1` だけで、それ以外は閉じたエラー
    // `invalid_observation_revision` で拒否される。
    pub version: u32,
    /// Canonical accessibility serializer expected by the caller. A mismatch
    /// returns a full response with `serializer_changed`.
    // （訳）呼び出し側が想定するアクセシビリティ情報のシリアライザーの正規名。食い違うと
    // `serializer_changed` 付きの全体応答を返す。
    pub serializer_version: String,
    /// Canonical tree projection expected by the caller. A mismatch returns a
    /// full response with `projection_changed`.
    // （訳）呼び出し側が想定するツリーの射影（どの情報をどう切り出すか）の正規名。食い違うと
    // `projection_changed` 付きの全体応答を返す。
    pub projection_version: String,
    /// Revision the caller wants to diff against. The caller — never the
    /// driver — decides which revision was actually delivered downstream.
    /// Missing, expired, foreign, or incompatible bases yield a full response.
    // （訳）差分の基準にしたいリビジョン。実際にどのリビジョンが下流へ渡ったかを決めるのは呼び出し側であり、
    // ドライバーではない。基準が無い・期限切れ・他者のもの・互換性がない場合は全体応答になる。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_revision_id: Option<String>,
    /// Force a full resynchronization even when a compatible base exists.
    // （訳）互換性のある基準があっても、強制的に全体を再同期する。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub force_full: Option<bool>,
}

// 【補足】GetWindowStateInput: get_window_state（1 つのウィンドウの AX ツリー + スクリーンショット）の入力。
// pid と window_id は 1 以上必須。query・max_elements・max_depth で取得量を絞れる。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct GetWindowStateInput {
    /// Target process ID.
    // （訳）対象のプロセス ID。
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    /// Exact window to observe.
    // （訳）観測する正確なウィンドウ。
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: u64,
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
    /// Case-insensitive projection filter. Incompatible with `observation_revision`.
    // （訳）大文字小文字を区別しない射影フィルター（絞り込み）。`observation_revision` とは併用できない。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub query: Option<String>,
    /// Default true. Set false to skip the screenshot and return the tree only.
    // （訳）既定は true。false にするとスクリーンショットを省き、ツリーだけを返す。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "boolean_schema")]
    pub include_screenshot: Option<bool>,
    /// Write the PNG here instead of returning base64.
    // （訳）PNG を base64 で返す代わりに、ここで指定したパスに書き出す。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub screenshot_out_file: Option<String>,
    /// Cap on the total number of accessibility nodes walked.
    // （訳）走査するアクセシビリティノードの総数の上限。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "positive_integer_schema")]
    pub max_elements: Option<u32>,
    /// Cap on the accessibility-tree walk depth.
    // （訳）アクセシビリティツリーを走査する深さの上限。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "positive_integer_schema")]
    pub max_depth: Option<u32>,
    /// Use the compact macOS application observation with contextual menus.
    // （訳）コンテキストメニューを含む、macOS アプリ向けのコンパクトな観測形式を使う。
    #[uniffi(default = None)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_context: Option<bool>,
    /// Opt in to `accessibility.observation_revision.v1`. Requires a bound
    /// driver session. Omit to preserve the legacy full-snapshot contract.
    // （訳）`accessibility.observation_revision.v1` を有効にする。ドライバーのセッションに紐づいている必要がある。
    // 省略すると従来の全体スナップショットの契約を保つ。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "observation_revision_schema")]
    pub observation_revision: Option<ObservationRevisionInput>,
}

impl ToolInput for GetWindowStateInput {
    const TOOL_NAME: &'static str = "get_window_state";
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct GetScreenSizeInput {
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
}

impl ToolInput for GetScreenSizeInput {
    const TOOL_NAME: &'static str = "get_screen_size";
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct GetCursorPositionInput {
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
}

impl ToolInput for GetCursorPositionInput {
    const TOOL_NAME: &'static str = "get_cursor_position";
}

// 【補足】MoveCursorInput: OS の実際のマウスポインターを get_desktop_state の座標系で移動する。
// 対象指定は新形式の target（ActionTarget）が推奨で、scope: "desktop" は旧形式との互換のために残している。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct MoveCursorInput {
    #[schemars(schema_with = "number_schema")]
    pub x: f64,
    #[schemars(schema_with = "number_schema")]
    pub y: f64,
    /// Preferred per-call target. New callers should set this field.
    // （訳）推奨される、呼び出しごとの対象指定。新しい呼び出し側はこのフィールドを設定すること。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ActionTarget>,
    /// Deprecated flat desktop target retained for wire compatibility.
    // （訳）ワイヤー形式の互換性のために残している、非推奨のフラットなデスクトップ対象指定。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "desktop_scope_schema")]
    pub scope: Option<DesktopScope>,
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
}

// 【補足】SetWindowFrameInput: ウィンドウの位置（x, y）と大きさ（width, height。1 以上）を設定する。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct SetWindowFrameInput {
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: u64,
    #[schemars(schema_with = "number_schema")]
    pub x: f64,
    #[schemars(schema_with = "number_schema")]
    pub y: f64,
    #[schemars(schema_with = "positive_number_schema")]
    pub width: f64,
    #[schemars(schema_with = "positive_number_schema")]
    pub height: f64,
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
}

impl ToolInput for SetWindowFrameInput {
    const TOOL_NAME: &'static str = "set_window_frame";
}

// 【補足】InvokeMenuInput: アプリのメニューを「パス」で指定して実行する入力。
// 各階層のラベルは前後の空白を除いて大文字小文字を区別して照合される。
/// Exact, immediate-child application menu path to resolve and invoke through
/// the operating system's accessibility API. Path labels are matched after
/// trimming surrounding whitespace and otherwise remain case-sensitive.
// （訳）OS のアクセシビリティ API で解決・実行する、直下の子をたどる正確なアプリメニューのパス。
// パスのラベルは前後の空白を除いてから照合し、それ以外は大文字小文字を区別する。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct InvokeMenuInput {
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: u64,
    #[schemars(schema_with = "menu_path_schema")]
    pub path: Vec<String>,
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
}

impl ToolInput for InvokeMenuInput {
    const TOOL_NAME: &'static str = "invoke_menu";
}

impl ToolInput for MoveCursorInput {
    const TOOL_NAME: &'static str = "move_cursor";
}

// 【補足】ClickInput: デスクトップ座標でのクリック（PortableSubset 契約用）。button と count（1〜3）は省略可能。
// deny_unknown_fields のため pid などの実行時専用フィールドを渡すとエラーになる（テスト serde_and_schema_reject_unknown_fields）。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct ClickInput {
    #[schemars(schema_with = "number_schema")]
    pub x: f64,
    #[schemars(schema_with = "number_schema")]
    pub y: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ActionTarget>,
    /// Deprecated flat desktop target retained for wire compatibility.
    // （訳）ワイヤー形式の互換性のために残している、非推奨のフラットなデスクトップ対象指定。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "desktop_scope_schema")]
    pub scope: Option<DesktopScope>,
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "click_button_schema")]
    pub button: Option<ClickButton>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "click_count_schema")]
    pub count: Option<u32>,
}

impl ToolInput for ClickInput {
    const TOOL_NAME: &'static str = "click";
}

// 【補足】Window〜Input 系（WindowClickInput, WindowDragInput, WindowScrollInput, WindowTypeTextInput,
// WindowPressKeyInput, WindowHotkeyInput）は、同じツール名（TOOL_NAME が "click" 等で共通）の
// 「ウィンドウ指定版」の入力。pid + window_id / element_token（AX 要素）/ delivery_mode を指定でき、
// 生成 SDK でウィンドウを狙った操作に使う。デスクトップ座標版（ClickInput 等）は UniFFI のレコード配置を
// 変えないためにそのまま残している。
/// Exact-window click input for the generated SDK. The existing [`ClickInput`]
/// remains the portable desktop-coordinate form.
// （訳）生成 SDK 向けの、ウィンドウを正確に指定するクリック入力。既存の [`ClickInput`] は
// 引き続き、共通のデスクトップ座標形式として使う。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct WindowClickInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_context: Option<bool>,
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "element_token_schema")]
    pub element_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "delivery_mode_schema")]
    pub delivery_mode: Option<DeliveryMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "number_schema")]
    pub x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "number_schema")]
    pub y: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "click_button_schema")]
    pub button: Option<ClickButton>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "click_count_schema")]
    pub count: Option<u32>,
}

impl ToolInput for WindowClickInput {
    const TOOL_NAME: &'static str = "click";
}

// 【補足】DoubleClickInput / RightClickInput: ウィンドウ指定版のダブルクリック・右クリック。
// 要素トークンか座標 x/y のどちらかで位置を指定する。右クリックは修飾キー（modifier）も指定できる。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct DoubleClickInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_context: Option<bool>,
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "element_token_schema")]
    pub element_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "delivery_mode_schema")]
    pub delivery_mode: Option<DeliveryMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "number_schema")]
    pub x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "number_schema")]
    pub y: Option<f64>,
}

impl ToolInput for DoubleClickInput {
    const TOOL_NAME: &'static str = "double_click";
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct RightClickInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_context: Option<bool>,
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "element_token_schema")]
    pub element_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "delivery_mode_schema")]
    pub delivery_mode: Option<DeliveryMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "number_schema")]
    pub x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "number_schema")]
    pub y: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_list_schema")]
    pub modifier: Option<Vec<String>>,
}

impl ToolInput for RightClickInput {
    const TOOL_NAME: &'static str = "right_click";
}

// 【補足】DragInput: デスクトップ座標の 2 点間ドラッグ。所要時間・分割ステップ数・ボタン・修飾キーを指定可能。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct DragInput {
    #[schemars(schema_with = "number_schema")]
    pub from_x: f64,
    #[schemars(schema_with = "number_schema")]
    pub from_y: f64,
    #[schemars(schema_with = "number_schema")]
    pub to_x: f64,
    #[schemars(schema_with = "number_schema")]
    pub to_y: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ActionTarget>,
    /// Deprecated flat desktop target retained for wire compatibility.
    // （訳）ワイヤー形式の互換性のために残している、非推奨のフラットなデスクトップ対象指定。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "desktop_scope_schema")]
    pub scope: Option<DesktopScope>,
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "drag_duration_schema")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "drag_steps_schema")]
    pub steps: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "click_button_schema")]
    pub button: Option<ClickButton>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_list_schema")]
    pub modifier: Option<Vec<String>>,
}

impl ToolInput for DragInput {
    const TOOL_NAME: &'static str = "drag";
}

/// Exact-window drag input for the generated SDK. The existing [`DragInput`]
/// keeps its established UniFFI record layout.
// （訳）生成 SDK 向けの、ウィンドウを正確に指定するドラッグ入力。既存の [`DragInput`] は
// 確立済みの UniFFI レコードの配置を保つ。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct WindowDragInput {
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: u64,
    /// Let the macOS app workflow select the supported native drag route.
    // （訳）macOS のアプリ操作ワークフローに、対応しているネイティブのドラッグ経路を選ばせる。
    #[uniffi(default = None)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_context: Option<bool>,
    #[schemars(schema_with = "number_schema")]
    pub from_x: f64,
    #[schemars(schema_with = "number_schema")]
    pub from_y: f64,
    #[schemars(schema_with = "number_schema")]
    pub to_x: f64,
    #[schemars(schema_with = "number_schema")]
    pub to_y: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "drag_duration_schema")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "drag_steps_schema")]
    pub steps: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "delivery_mode_schema")]
    pub delivery_mode: Option<DeliveryMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "click_button_schema")]
    pub button: Option<ClickButton>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_list_schema")]
    pub modifier: Option<Vec<String>>,
}

impl ToolInput for WindowDragInput {
    const TOOL_NAME: &'static str = "drag";
}

// 【補足】ScrollInput / WindowScrollInput: 指定位置でのスクロール。direction は必須、by（行/ページ）と amount（1〜50）は省略可能。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct ScrollInput {
    #[schemars(schema_with = "number_schema")]
    pub x: f64,
    #[schemars(schema_with = "number_schema")]
    pub y: f64,
    pub direction: ScrollDirection,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ActionTarget>,
    /// Deprecated flat desktop target retained for wire compatibility.
    // （訳）ワイヤー形式の互換性のために残している、非推奨のフラットなデスクトップ対象指定。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "desktop_scope_schema")]
    pub scope: Option<DesktopScope>,
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "scroll_by_schema")]
    pub by: Option<ScrollBy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "scroll_amount_schema")]
    pub amount: Option<u64>,
}

impl ToolInput for ScrollInput {
    const TOOL_NAME: &'static str = "scroll";
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct WindowScrollInput {
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    /// Use the app-bound target and focus policy independently of input delivery mode.
    // （訳）入力の届け方（delivery mode）とは独立に、アプリに紐づいた対象とフォーカスの方針を使う。
    #[uniffi(default = None)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_context: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "element_token_schema")]
    pub element_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "delivery_mode_schema")]
    pub delivery_mode: Option<DeliveryMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "number_schema")]
    pub x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "number_schema")]
    pub y: Option<f64>,
    pub direction: ScrollDirection,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "scroll_by_schema")]
    pub by: Option<ScrollBy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "scroll_amount_schema")]
    pub amount: Option<u64>,
}

impl ToolInput for WindowScrollInput {
    const TOOL_NAME: &'static str = "scroll";
}

// 【補足】TypeTextInput / WindowTypeTextInput: 文字列の入力（キャレット位置に挿入）。
// ウィンドウ版は 1 文字ごとの待ち時間 delay_ms を指定できる。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct TypeTextInput {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ActionTarget>,
    /// Deprecated flat desktop target retained for wire compatibility.
    // （訳）ワイヤー形式の互換性のために残している、非推奨のフラットなデスクトップ対象指定。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "desktop_scope_schema")]
    pub scope: Option<DesktopScope>,
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
}

impl ToolInput for TypeTextInput {
    const TOOL_NAME: &'static str = "type_text";
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct WindowTypeTextInput {
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "element_token_schema")]
    pub element_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "delivery_mode_schema")]
    pub delivery_mode: Option<DeliveryMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_context: Option<bool>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delay_ms: Option<u64>,
}

impl ToolInput for WindowTypeTextInput {
    const TOOL_NAME: &'static str = "type_text";
}

// 【補足】SetValueInput: AX 要素（element_token）の値を丸ごと置き換える（テキスト欄など）。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct SetValueInput {
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: Option<u64>,
    #[schemars(schema_with = "element_token_schema")]
    pub element_token: String,
    pub value: String,
}

impl ToolInput for SetValueInput {
    const TOOL_NAME: &'static str = "set_value";
}

// 【補足】PasteFormat / PasteInput: クリップボード経由の貼り付け（macOS 専用）。形式はテキスト（既定）・Markdown・HTML。
// #[serde(default)] なので format を省略すると Text になる（lib.rs のテストで確認）。
#[derive(
    Debug, Clone, Copy, Default, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum,
)]
#[serde(rename_all = "snake_case")]
pub enum PasteFormat {
    #[default]
    Text,
    Md,
    Html,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct PasteInput {
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: u64,
    pub text: String,
    #[serde(default)]
    pub format: PasteFormat,
    #[serde(default)]
    #[uniffi(default = None)]
    pub app_context: Option<bool>,
}

impl ToolInput for PasteInput {
    const TOOL_NAME: &'static str = "paste";
}

// 【補足】TextSelection / SelectTextInput: AX 要素内のテキスト一致を選択する（macOS 専用）。
// prefix/suffix で一致箇所を絞り込み、selection で「一致部分を選択」「その前にキャレット」「その後にキャレット」を選ぶ。
#[derive(
    Debug, Clone, Copy, Default, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum,
)]
#[serde(rename_all = "snake_case")]
pub enum TextSelection {
    #[default]
    Text,
    CursorBefore,
    CursorAfter,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct SelectTextInput {
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: u64,
    #[schemars(schema_with = "element_token_schema")]
    pub element_token: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suffix: Option<String>,
    #[serde(default)]
    pub selection: TextSelection,
}

impl ToolInput for SelectTextInput {
    const TOOL_NAME: &'static str = "select_text";
}

// 【補足】ClipboardReadInput / ClipboardWriteInput: クリップボードの読み書き。書き込みは text / image_path / file_path の
// いずれか 1 つを指定する（「ちょうど 1 つ」の制約はスキーマでは表さず実行時に検証される【推測】）。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct ClipboardReadInput {
    /// Return plain-text clipboard content in addition to the available types.
    /// Clipboard content is privacy-sensitive and is never retained in telemetry.
    // （訳）利用可能な形式の一覧に加えて、クリップボードの平文テキストも返す。
    // クリップボードの内容はプライバシー上機微であり、テレメトリには決して保持しない。
    #[serde(default)]
    pub include_text: bool,
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
}

impl ToolInput for ClipboardReadInput {
    const TOOL_NAME: &'static str = "clipboard_read";
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct ClipboardWriteInput {
    /// Plain text to place on the clipboard.
    // （訳）クリップボードに置く平文テキスト。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub text: Option<String>,
    /// Absolute path to a local image to place on the clipboard.
    // （訳）クリップボードに置くローカル画像の絶対パス。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub image_path: Option<String>,
    /// Absolute path to a local file to place on the clipboard as a file URL.
    // （訳）ファイル URL としてクリップボードに置くローカルファイルの絶対パス。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub file_path: Option<String>,
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
}

impl ToolInput for ClipboardWriteInput {
    const TOOL_NAME: &'static str = "clipboard_write";
}

// 【補足】PressKeyInput / WindowPressKeyInput: キーを 1 回押す（修飾キーと組み合わせ可能）。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct PressKeyInput {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ActionTarget>,
    /// Deprecated flat desktop target retained for wire compatibility.
    // （訳）ワイヤー形式の互換性のために残している、非推奨のフラットなデスクトップ対象指定。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "desktop_scope_schema")]
    pub scope: Option<DesktopScope>,
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_list_schema")]
    pub modifiers: Option<Vec<String>>,
}

impl ToolInput for PressKeyInput {
    const TOOL_NAME: &'static str = "press_key";
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct WindowPressKeyInput {
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "element_token_schema")]
    pub element_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "delivery_mode_schema")]
    pub delivery_mode: Option<DeliveryMode>,
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_list_schema")]
    pub modifiers: Option<Vec<String>>,
}

impl ToolInput for WindowPressKeyInput {
    const TOOL_NAME: &'static str = "press_key";
}

// 【補足】HotkeyInput / WindowHotkeyInput: キーの組み合わせ（例: ["cmd", "c"]）。
// #[schemars(length(min = 2))] によりスキーマ上 2 要素以上（minItems: 2）が必要。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct HotkeyInput {
    #[schemars(length(min = 2))]
    pub keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ActionTarget>,
    /// Deprecated flat desktop target retained for wire compatibility.
    // （訳）ワイヤー形式の互換性のために残している、非推奨のフラットなデスクトップ対象指定。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "desktop_scope_schema")]
    pub scope: Option<DesktopScope>,
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session.
    // （訳）複数回の呼び出しにまたがる作業では短い公開セッションラベルを使い、受け付けるすべての呼び出しで
    // 繰り返し指定するのが望ましい。省略すると認証済みトランスポートの暗黙のライフサイクルセッションを使う。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
}

impl ToolInput for HotkeyInput {
    const TOOL_NAME: &'static str = "hotkey";
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct WindowHotkeyInput {
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "element_token_schema")]
    pub element_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "delivery_mode_schema")]
    pub delivery_mode: Option<DeliveryMode>,
    #[schemars(length(min = 2))]
    pub keys: Vec<String>,
}

impl ToolInput for WindowHotkeyInput {
    const TOOL_NAME: &'static str = "hotkey";
}

// 【補足】PerformSecondaryActionInput: AX 要素が公開している名前付きアクション（例: "AXShowMenu"）を実行する。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct PerformSecondaryActionInput {
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "positive_integer_schema")]
    pub window_id: Option<u64>,
    #[schemars(schema_with = "element_token_schema")]
    pub element_token: String,
    pub action: String,
}

impl ToolInput for PerformSecondaryActionInput {
    const TOOL_NAME: &'static str = "perform_secondary_action";
}

// 【補足】テスト: 入力スキーマの正規化と、生成スキーマがドライバーの方言に合っていることを検証する。
#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    // 【補足】normalize_input_schema が注釈の title や null の default を落とす一方で、"title"/"const" という
    // 名前のプロパティや default 内のリテラル値は壊さないこと、数値 const が minimum/maximum に変換されること。
    // あわせて ActionTarget が kind に応じた必須フィールド（window なら window_id、desktop なら display_id）を要求することも確認する。
    #[test]
    fn input_schema_normalization_keeps_property_names_and_literal_values() {
        let mut schema = json!({
            "type":"object", "title":"Drop annotation", "properties": {
                "title": {"type":["string","null"], "default":null},
                "const": {"type":"object", "default":{"title":"literal","const":1}},
                "version": {"type":"integer","const":1}
            }
        });
        normalize_input_schema(&mut schema);
        assert_eq!(schema["properties"]["title"], json!({"type":"string"}));
        assert_eq!(
            schema["properties"]["const"]["default"],
            json!({"title":"literal","const":1})
        );
        assert_eq!(
            schema["properties"]["version"],
            json!({"type":"integer","minimum":1,"maximum":1})
        );
        assert!(schema.get("title").is_none());
        assert!(serde_json::from_value::<ActionTarget>(json!({"kind":"window","pid":1})).is_err());
        assert!(serde_json::from_value::<ActionTarget>(json!({"kind":"desktop"})).is_err());
    }

    // 【補足】ClickInput の生成スキーマが、追加プロパティ不可・x/y 必須・scope は enum ["desktop"]・
    // target は anyOf ではなく単一 object・button/count が期待どおりの制約になっていること。
    #[test]
    fn generated_click_schema_matches_driver_dialect() {
        let schema = ClickInput::input_schema();
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["additionalProperties"], false);
        assert_eq!(schema["required"], json!(["x", "y"]));
        assert_eq!(schema["properties"]["scope"]["enum"], json!(["desktop"]));
        assert_eq!(schema["properties"]["target"]["type"], "object");
        assert!(schema["properties"]["target"].get("anyOf").is_none());
        assert_eq!(
            schema["properties"]["button"],
            json!({ "type": "string", "enum": ["left", "right", "middle"] })
        );
        assert_eq!(
            schema["properties"]["count"],
            json!({ "type": "integer", "minimum": 1, "maximum": 3 })
        );
    }

    // 【補足】ウィンドウ指定版の全入力型が、実行時と同じ delivery_mode（background/foreground）スキーマを公開していること。
    #[test]
    fn exact_window_action_schemas_expose_the_runtime_delivery_ladder() {
        for schema in [
            WindowClickInput::input_schema(),
            DoubleClickInput::input_schema(),
            RightClickInput::input_schema(),
            WindowDragInput::input_schema(),
            WindowScrollInput::input_schema(),
            WindowTypeTextInput::input_schema(),
            WindowPressKeyInput::input_schema(),
            WindowHotkeyInput::input_schema(),
        ] {
            assert_eq!(
                schema["properties"]["delivery_mode"],
                json!({ "type": "string", "enum": ["background", "foreground"] })
            );
        }
    }

    // 【補足】start_session の入力はすべて省略可能（required が空）で、追加プロパティを許し、
    // 旧仕様の capture_scope に既定値が付いていないこと（既定値があると SDK が勝手に送ってしまうため【推測】）。
    #[test]
    fn generated_session_schema_makes_name_and_legacy_capture_optional() {
        let schema = StartSessionInput::input_schema();
        assert_eq!(schema["additionalProperties"], true);
        assert_eq!(schema["required"], json!([]));
        assert!(schema["properties"]["capture_scope"]
            .get("default")
            .is_none());
        assert_eq!(
            schema["properties"]["capture_scope"]["enum"],
            json!(["auto", "window", "desktop"])
        );
    }

    // 【補足】ポータブル入力（ClickInput）が実行時専用フィールド pid を「未知のフィールド」として拒否すること。
    #[test]
    fn serde_and_schema_reject_unknown_fields() {
        let error = serde_json::from_value::<ClickInput>(json!({
            "x": 1,
            "y": 2,
            "pid": 3
        }))
        .expect_err("portable input must reject runtime-only fields");
        assert!(error.to_string().contains("unknown field `pid`"));
    }
}
