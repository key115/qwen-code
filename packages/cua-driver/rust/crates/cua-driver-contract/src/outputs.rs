// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

// 【補足】このファイルの役割: 各 MCP ツールが成功時に返す structuredContent（構造化結果）の型を定義する。
// inputs.rs と対になるファイルで、1 つの型から次の 2 つを得る:
//   1. 出力 JSON Schema（ToolOutput::output_schema()）: マニフェストの success_output_schema と、
//      MCP の tools/list で公開する outputSchema（advertised_output_schema() で拒否応答も許す形に包む）
//   2. 実行時検証（lib.rs の validate_typed_output → ToolOutput::validate()）: ドライバーが返す結果が契約どおりかを確認
// 特に ActionResult は、クリック・入力など操作系ツール共通の「操作結果」の型で、
// 「効果を確認できたか（effect）」「どの経路で送ったか（route）」をエージェントに伝える中心的なデータ。
// 主な利用箇所: crates/cua-driver-core/src/tool.rs（outputSchema の公開と結果検証）、action_record.rs。
use crate::{schema_settings, CaptureScope, EscalationReason, Platform};
use schemars::JsonSchema;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

// 【補足】ToolOutput: 「ツールの成功結果の型」を表すトレイト。
// - validate(): 型だけでは表せない制約の検査。既定は常に OK で、必要な型だけ上書きする（Java の default メソッドに相当）。
// - output_schema(): 既定では additionalProperties: true（未知の追加フィールドを許す = 拡張に寛容）。
//   ActionResult だけは false（閉じたスキーマ）に上書きしている。
/// Transport-free structured result used by both the live runtime and SDK generation.
///
/// 実行中のランタイムと SDK の生成処理が共用する、通信方式に依存しない構造化結果。
pub trait ToolOutput: Serialize + DeserializeOwned + JsonSchema {
    fn validate(&self) -> Result<(), String> {
        Ok(())
    }

    fn output_schema() -> Value {
        output_schema_with_additional_properties::<Self>(true)
    }
}

// 【補足】拒否（refusal）応答のスキーマ。anyOf の 3 つのうち少なくとも 1 つ、つまり refusal / status / code の
// いずれかのキーを持つ任意のオブジェクトを許す。
/// Schema for the refusal payload a tool emits alongside `isError: true`.
///
/// Refusals answer with a diagnostic shape rather than the success shape, and
/// two are in service: `{"status":"refused","refusal":{code,message,detail}}`
/// on the element-token and daemon paths, and `{"code":…,"effect":"refused",…}`
/// on the window-target paths. Both carry tool-specific diagnostic keys, so the
/// envelope stays open — the marker keys are what make it recognisably a
/// refusal rather than a malformed success.
///
/// `isError: true` とともにツールが返す拒否ペイロードのスキーマ。
///
/// 拒否時は成功時とは異なる診断用の形式を使う。要素トークンとデーモンの
/// 経路は `{"status":"refused","refusal":{code,message,detail}}`、
/// ウィンドウを対象とする経路は `{"code":…,"effect":"refused",…}` を
/// 返す。どちらにもツール固有の診断キーがあるため、
/// エンベロープでは追加のキーを許す。所定の
/// マーカーキーによって、拒否と不正な成功応答を区別できる。
pub fn refusal_envelope_schema() -> Value {
    serde_json::json!({
        "type": "object",
        "additionalProperties": true,
        "anyOf": [
            {"required": ["refusal"]},
            {"required": ["status"]},
            {"required": ["code"]},
        ],
    })
}

// 【補足】結果として公開されるスキーマは {"type":"object","anyOf":[成功スキーマ, 拒否エンベロープ]} になる。
// 呼び出し元: crates/cua-driver-core/src/tool.rs（tools/list でツールの outputSchema を作る処理）。
/// Wrap a success schema into the shape advertised as the MCP `outputSchema`.
///
/// MCP requires every `structuredContent` a tool emits to validate against its
/// advertised `outputSchema` — including payloads that accompany
/// `isError: true`. Advertising the success shape alone made strict clients
/// reject refusals outright, replacing the actionable message the driver had
/// already placed in `content` ("element_token is stale; call get_window_state
/// again to refresh") with an opaque schema-validation error. Agents then had
/// no signal to re-snapshot and fell back to blind pixel clicking.
///
/// The success variant is kept exactly as generated — still closed, so success
/// payloads stay strictly checked — and the refusal envelope joins it as a
/// sibling variant.
///
/// 成功時のスキーマを、MCP が `outputSchema` として公開する形式に包む。
///
/// MCP では `isError: true` を伴うペイロードも含め、ツールが返すすべての
/// `structuredContent` が公開済みの `outputSchema` に適合する必要がある。
/// 成功時の形式だけを公開していたときは、厳密なクライアントが拒否応答まで
/// スキーマ違反として退けた。ドライバーが `content` に用意した具体的な案内
/// （"element_token is stale; call get_window_state again to refresh"）が
/// 汎用の検証エラーに置き換わり、エージェントは再取得すべきことに
/// 気付けず、画面上の座標を手掛かりなくクリックしていた。
///
/// 成功時の形式は生成されたとおりの閉じたスキーマを
/// 維持し、ペイロードを厳密に検証する。拒否の
/// エンベロープはこれと並ぶ別の選択肢に加える。
pub fn advertised_output_schema(success: Value) -> Value {
    serde_json::json!({ "type": "object", "anyOf": [success, refusal_envelope_schema()] })
}

// 【補足】型 T から出力スキーマを生成する共通処理:
//   1. lib.rs の schema_settings()（参照を展開、数値 format を削除）で JSON Schema を生成
//   2. strip_schema_titles() で title / description を再帰的に削除（SDK 生成物を簡潔に保つため【推測】）
//   3. 最上位の additionalProperties を引数の値で設定し、properties が無ければ空オブジェクトを補う
fn output_schema_with_additional_properties<T: JsonSchema>(additional_properties: bool) -> Value {
    let mut schema = serde_json::to_value(
        schema_settings()
            .into_generator()
            .into_root_schema_for::<T>(),
    )
    .expect("JSON Schema serializes");
    strip_schema_titles(&mut schema);
    if let Some(object) = schema.as_object_mut() {
        object.insert(
            "additionalProperties".into(),
            Value::Bool(additional_properties),
        );
        object
            .entry("properties")
            .or_insert_with(|| Value::Object(Map::new()));
    }
    schema
}

// 【補足】JSON の全階層から "title" と "description" キーを取り除く再帰関数。
// 【注意】スキーマのキーワードかどうかを区別せず消すため、もし "title" や "description" という名前の
// 出力プロパティを持つ型があると、properties からそのプロパティ定義ごと消えてしまう（現状の型には無い）。
fn strip_schema_titles(value: &mut Value) {
    match value {
        Value::Object(object) => {
            object.remove("title");
            object.remove("description");
            for child in object.values_mut() {
                strip_schema_titles(child);
            }
        }
        Value::Array(values) => values.iter_mut().for_each(strip_schema_titles),
        _ => {}
    }
}

// 【補足】EffectiveScope: セッションで実際に有効になっている操作範囲（ウィンドウ単位 / デスクトップ全体）。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum EffectiveScope {
    Window,
    Desktop,
}

impl EffectiveScope {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Window => "window",
            Self::Desktop => "desktop",
        }
    }
}

// 【補足】SessionStateOutput: セッションの状態。escalation_reason / escalation_detail は
// #[schemars(required)] + null 許容スキーマ — つまり「キーは必ずあるが値は null でもよい」ことを表す
// （Option<T> の既定の生成では「キー自体を省略可能」になってしまうため明示している）。
/// Successful structured result shared by session state and escalation tools.
// （訳）セッション状態取得ツールとエスカレーションツールが共用する、成功時の構造化結果。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
pub struct SessionStateOutput {
    pub session: String,
    pub capture_scope: CaptureScope,
    pub effective_scope: EffectiveScope,
    pub desktop_unlocked: bool,
    #[schemars(required, schema_with = "nullable_escalation_reason_schema")]
    pub escalation_reason: Option<EscalationReason>,
    #[schemars(required, schema_with = "nullable_string_schema")]
    pub escalation_detail: Option<String>,
}

impl ToolOutput for SessionStateOutput {}

// 【補足】SessionLifecycleState（稼働中 / 終了処理中）、SessionClientKindOutput（どの種類のクライアントか:
// CLI・直接・MCP・Python SDK・TypeScript SDK）、SessionTransportOutput（接続方式: CLI・デーモン・MCP stdio・MCP HTTP）。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum SessionLifecycleState {
    Active,
    Ending,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum SessionClientKindOutput {
    Cli,
    Direct,
    Mcp,
    PythonSdk,
    TypescriptSdk,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum SessionTransportOutput {
    Cli,
    Daemon,
    McpStdio,
    McpHttp,
}

// 【補足】SessionOutput: セッション 1 件の要約（list_sessions / get_session 用）。
// 画面の内容などの機微な情報は含めず、カーソル表示・録画中か・無操作秒数・失効までの秒数などだけを返す。
/// Content-free lifecycle state safe for an ordinary agent transport.
// （訳）通常のエージェント用トランスポートに返しても安全な、内容を含まないライフサイクル状態。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
pub struct SessionOutput {
    /// Sanitized public label, or null for an unnamed implicit session.
    // （訳）無害化した公開ラベル。名前のない暗黙セッションでは null。
    #[schemars(required, schema_with = "nullable_string_schema")]
    pub session: Option<String>,
    pub implicit: bool,
    pub state: SessionLifecycleState,
    pub client_kind: SessionClientKindOutput,
    pub transport: SessionTransportOutput,
    pub cursor_visible: bool,
    pub recording_active: bool,
    pub idle_seconds: u64,
    pub expires_in_seconds: u64,
}

impl ToolOutput for SessionOutput {}

// 【補足】ListSessionsOutput: セッション一覧とページング用の次カーソル（最後のページなら null）。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
pub struct ListSessionsOutput {
    pub sessions: Vec<SessionOutput>,
    #[schemars(required, schema_with = "nullable_string_schema")]
    pub next_cursor: Option<String>,
}

impl ToolOutput for ListSessionsOutput {}

// 【補足】StartSessionOutput: #[serde(flatten)] により SessionStateOutput のフィールドを入れ子にせず同じ階層に展開し、
// active（稼働中か）と revived（既存セッションを復帰させたか）を加える（lib.rs のテストで required 一覧を検証）。
/// Successful structured result returned by `start_session`.
// （訳）`start_session` が返す成功時の構造化結果。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
pub struct StartSessionOutput {
    #[serde(flatten)]
    pub state: SessionStateOutput,
    pub active: bool,
    pub revived: bool,
}

impl ToolOutput for StartSessionOutput {}

// 【補足】EndSessionOutput: active はスキーマ上 const false（inactive_schema）で、validate() でも true を拒否する。
// 「終了したのにまだ稼働中」という矛盾した結果を検出するため。
/// Successful structured result returned by `end_session`.
// （訳）`end_session` が返す成功時の構造化結果。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
pub struct EndSessionOutput {
    pub session: String,
    #[schemars(schema_with = "inactive_schema")]
    pub active: bool,
}

impl ToolOutput for EndSessionOutput {
    fn validate(&self) -> Result<(), String> {
        if self.active {
            Err("active must be false".into())
        } else {
            Ok(())
        }
    }
}

// 【補足】ここから下はエージェントカーソル系ツール（cursor_tools.rs）の出力型。
// CursorMotionOutput: 動きの物理パラメーター（入力の SetAgentCursorMotionInput と同じ項目で、こちらは全項目が確定値）。
// CursorThemeOutput: 適用中のテーマ（fallback はテーマが使えず代替した場合の情報。無ければ null）。
// CursorVisualOutput: 現在の演出状態（要求された動作と実際に再生中の動作、フレーム番号、割り込まれた回数など）。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
pub struct CursorMotionOutput {
    pub start_handle: f64,
    pub end_handle: f64,
    pub arc_size: f64,
    pub arc_flow: f64,
    pub spring: f64,
    pub glide_duration_ms: f64,
    pub dwell_after_click_ms: f64,
    pub idle_hide_ms: f64,
    pub turn_radius: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
pub struct CursorThemeOutput {
    pub id: String,
    pub version: String,
    pub profile: String,
    pub reduced_motion: crate::CursorReducedMotion,
    #[schemars(required, schema_with = "nullable_string_schema")]
    pub fallback: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
pub struct CursorVisualOutput {
    pub requested_action: crate::CursorAction,
    pub resolved_action: crate::CursorAction,
    pub modifiers: Vec<String>,
    pub phase: String,
    pub frame: u64,
    pub preempted_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
pub struct CursorPointOutput {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
pub struct SetAgentCursorEnabledOutput {
    pub session: String,
    pub enabled: bool,
}

impl ToolOutput for SetAgentCursorEnabledOutput {}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
pub struct SetAgentCursorMotionOutput {
    pub session: String,
    pub motion: CursorMotionOutput,
}

impl ToolOutput for SetAgentCursorMotionOutput {}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
pub struct SetAgentCursorThemeOutput {
    pub session: String,
    pub theme: CursorThemeOutput,
}

impl ToolOutput for SetAgentCursorThemeOutput {}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
pub struct GetAgentCursorStateOutput {
    pub session: String,
    pub enabled: bool,
    #[schemars(required)]
    pub position: Option<CursorPointOutput>,
    pub theme: CursorThemeOutput,
    pub visual_state: CursorVisualOutput,
    pub motion: CursorMotionOutput,
}

impl ToolOutput for GetAgentCursorStateOutput {}

// 【補足】end_session の active 用スキーマ: 値は false 固定。
fn inactive_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    schemars::json_schema!({ "const": false })
}

// 【補足】DesktopStateOutput: get_desktop_state の結果（スクリーンショットの寸法・画面寸法・拡大率・MIME 型など）。
// #[serde(flatten)] pub extensions: BTreeMap<..> は「定義外のキーをすべてここに集める」ための受け皿で、
// プラットフォーム固有の追加フィールドを失わずに受け付けられる（Jackson の @JsonAnySetter に近い）。
// validate() では MIME 型が image/png であることを確認する。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq)]
pub struct DesktopStateOutput {
    #[schemars(schema_with = "platform_schema")]
    pub platform: Platform,
    pub display: String,
    #[schemars(schema_with = "integer_schema")]
    pub screenshot_width: u64,
    #[schemars(schema_with = "integer_schema")]
    pub screenshot_height: u64,
    #[schemars(schema_with = "integer_schema")]
    pub screen_width: u64,
    #[schemars(schema_with = "integer_schema")]
    pub screen_height: u64,
    #[schemars(schema_with = "number_schema")]
    pub scale_factor: f64,
    #[schemars(schema_with = "png_mime_schema")]
    pub screenshot_mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub screenshot_file_path: Option<String>,
    #[serde(flatten)]
    pub extensions: BTreeMap<String, Value>,
}

impl ToolOutput for DesktopStateOutput {
    fn validate(&self) -> Result<(), String> {
        if self.screenshot_mime_type == "image/png" {
            Ok(())
        } else {
            Err("screenshot_mime_type must be image/png".into())
        }
    }
}

fn png_mime_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    schemars::json_schema!({ "const": "image/png" })
}

// 【補足】ObservationRevisionOutput: 差分観測プロトコル（inputs.rs の ObservationRevisionInput）の応答側。
// mode は full（全体）/ diff（差分）/ no_change（変化なし）。lineage_id は一連のリビジョンの系列 ID、
// revision_id は今回のリビジョン ID で、次回の base_revision_id として使う。
/// Versioned `accessibility.observation_revision.v1` envelope attached to a
/// `get_window_state` success when the caller opted in. Platform runtimes add
/// diagnostic fields beyond this committed core; they flow into `extensions`.
// （訳）呼び出し側がオプトインしたときに `get_window_state` の成功結果に付く、バージョン付きの
// `accessibility.observation_revision.v1` エンベロープ。プラットフォームの実行時はこの確定済みの中核部分以外にも
// 診断用フィールドを追加し、それらは `extensions` に入る。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq)]
pub struct ObservationRevisionOutput {
    #[schemars(schema_with = "observation_revision_capability_schema")]
    pub capability: String,
    #[schemars(schema_with = "integer_schema")]
    pub version: u64,
    #[schemars(schema_with = "string_schema_required")]
    pub serializer_version: String,
    #[schemars(schema_with = "string_schema_required")]
    pub projection_version: String,
    #[schemars(schema_with = "observation_revision_mode_schema")]
    pub mode: String,
    #[schemars(schema_with = "string_schema_required")]
    pub lineage_id: String,
    #[schemars(schema_with = "string_schema_required")]
    pub revision_id: String,
    /// Base the driver actually diffed against. Absent on full responses
    /// without a usable base.
    // （訳）ドライバーが実際に差分の基準にしたリビジョン。使える基準が無い全体応答では存在しない。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub base_revision_id: Option<String>,
    /// Whether emitted element tokens are stable revision tokens that survive
    /// compatible diffs. False means the response is a non-retained full.
    // （訳）出力した要素トークンが、互換性のある差分をまたいで有効なまま残る安定したリビジョントークンかどうか。
    // false は、その応答が保持されない（基準として使えない）全体応答であることを意味する。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stable_element_ids: Option<bool>,
    /// Closed reason naming why a full resynchronization was required.
    // （訳）全体の再同期が必要になった理由（決められた値のいずれか）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub resync_reason: Option<String>,
    #[serde(flatten)]
    pub extensions: BTreeMap<String, Value>,
}

// 【補足】確定済みの中核部分の検証。capability 名とバージョン 1、各バージョン文字列・ID が空でないこと、
// mode が 3 値のいずれかであること、そして diff / no_change の場合は基準（base_revision_id）が必須であること
// （基準が分からない差分は適用しようがないため）。
impl ObservationRevisionOutput {
    fn validate(&self) -> Result<(), String> {
        if self.capability != "accessibility.observation_revision.v1" {
            return Err(
                "observation_revision.capability must be accessibility.observation_revision.v1"
                    .into(),
            );
        }
        if self.version != 1 {
            return Err("observation_revision.version must be 1".into());
        }
        if self.serializer_version.is_empty() || self.projection_version.is_empty() {
            return Err(
                "observation_revision serializer_version and projection_version must be non-empty"
                    .into(),
            );
        }
        if !matches!(self.mode.as_str(), "full" | "diff" | "no_change") {
            return Err("observation_revision.mode must be full, diff, or no_change".into());
        }
        if self.lineage_id.is_empty() || self.revision_id.is_empty() {
            return Err("observation_revision lineage_id and revision_id must be non-empty".into());
        }
        if matches!(self.mode.as_str(), "diff" | "no_change") && self.base_revision_id.is_none() {
            return Err(
                "observation_revision diff/no_change responses must name their base_revision_id"
                    .into(),
            );
        }
        Ok(())
    }
}

// 【補足】ObservationRevisionOutput の各フィールド用の部品スキーマ（capability 名の固定値、mode の列挙、空でない文字列）。
fn observation_revision_capability_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    schemars::json_schema!({ "const": "accessibility.observation_revision.v1" })
}

fn observation_revision_mode_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    schemars::json_schema!({ "type": "string", "enum": ["full", "diff", "no_change"] })
}

fn string_schema_required(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    schemars::json_schema!({ "type": "string", "minLength": 1 })
}

// 【補足】WindowStateOutput: get_window_state の結果。observation_revision だけを型付きで検証し、
// それ以外（AX ツリーの Markdown、要素一覧、スクリーンショット等）は extensions に入れて素通しする。
/// Portable projection of a `get_window_state` success. The snapshot payload
/// (markdown rendering, structured elements, screenshot fields) remains
/// platform-owned and still converging, so only the versioned observation
/// revision envelope is committed here; everything else flows through
/// `extensions` unvalidated.
// （訳）`get_window_state` の成功結果の共通部分（ポータブルな射影）。スナップショット本体（Markdown 表示、
// 構造化要素、スクリーンショット関連フィールド）はプラットフォームが管理し、まだ統一途中なので、ここで確定するのは
// バージョン付きの観測リビジョンのエンベロープだけである。それ以外は検証されずに `extensions` に流れる。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq)]
pub struct WindowStateOutput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observation_revision: Option<ObservationRevisionOutput>,
    #[serde(flatten)]
    pub extensions: BTreeMap<String, Value>,
}

impl ToolOutput for WindowStateOutput {
    fn validate(&self) -> Result<(), String> {
        match &self.observation_revision {
            Some(revision) => revision.validate(),
            None => Ok(()),
        }
    }
}

// 【補足】ScreenSizeOutput: 画面の幅・高さ・拡大率（Retina などの HiDPI では 2 など）。
// CursorPositionOutput: OS カーソルの位置。観測できないプラットフォームでは x/y が無く available=false になりうる【推測】。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq)]
pub struct ScreenSizeOutput {
    #[schemars(schema_with = "number_schema")]
    pub width: f64,
    #[schemars(schema_with = "number_schema")]
    pub height: f64,
    #[schemars(schema_with = "number_schema")]
    pub scale_factor: f64,
    #[serde(flatten)]
    pub extensions: BTreeMap<String, Value>,
}

impl ToolOutput for ScreenSizeOutput {}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq)]
pub struct CursorPositionOutput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "number_schema")]
    pub x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "number_schema")]
    pub y: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "boolean_schema")]
    pub available: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub source: Option<String>,
    #[serde(flatten)]
    pub extensions: BTreeMap<String, Value>,
}

impl ToolOutput for CursorPositionOutput {}

// 【補足】ClipboardReadOutput: クリップボードの読み取り結果。text はテキストを要求しなかった場合などは null。
// validate() は「対応している」こと、そして privacy_sensitive / content_redacted_from_telemetry が必ず true
// （内容は機微であり、テレメトリから除外済み）であることを強制する。プライバシー保護の表明を落とした結果を通さないため。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
pub struct ClipboardReadOutput {
    pub supported: bool,
    pub types: Vec<String>,
    #[schemars(required, schema_with = "nullable_string_schema")]
    pub text: Option<String>,
    pub privacy_sensitive: bool,
    pub content_redacted_from_telemetry: bool,
}

impl ToolOutput for ClipboardReadOutput {
    fn validate(&self) -> Result<(), String> {
        if !self.supported {
            return Err("successful clipboard reads must be supported".into());
        }
        if !self.privacy_sensitive || !self.content_redacted_from_telemetry {
            return Err("clipboard privacy metadata must remain enabled".into());
        }
        Ok(())
    }
}

// 【補足】ClipboardWriteOutput: 書き込んだ形式（text / image / file_url）と、書き込み後に利用可能な形式の一覧。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
pub struct ClipboardWriteOutput {
    pub supported: bool,
    pub written_type: String,
    pub types: Vec<String>,
    pub privacy_sensitive: bool,
    pub content_redacted_from_telemetry: bool,
}

impl ToolOutput for ClipboardWriteOutput {
    fn validate(&self) -> Result<(), String> {
        if !self.supported {
            return Err("successful clipboard writes must be supported".into());
        }
        if !matches!(self.written_type.as_str(), "text" | "image" | "file_url") {
            return Err("written_type must be text, image, or file_url".into());
        }
        if !self.privacy_sensitive || !self.content_redacted_from_telemetry {
            return Err("clipboard privacy metadata must remain enabled".into());
        }
        Ok(())
    }
}

// 【補足】ここから操作系ツール共通の結果 ActionResult を構成する型。
// ActionEffect（操作の効果をどこまで確認できたか）:
//   Confirmed = 証拠（evidence）付きで効果を確認できた / Partial = 一部だけ送れた（delivered_count 必須）/
//   Unverifiable = 送ったが効果は確認できない / SuspectedNoop = 何も起きなかった疑い / Refused = 実行を拒否した
// エージェント（LLM）はこの値を見て「次の観測で確認すべきか」「別の方法に切り替えるべきか」を判断する。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum ActionEffect {
    Confirmed,
    Partial,
    Unverifiable,
    SuspectedNoop,
    Refused,
}

// 【補足】ActionRoute: 実際に使った送信経路。アクセシビリティ API、合成イベント、グローバル入力、
// システム API、DOM（ブラウザ）、信頼された入力（trusted input）。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum ActionRoute {
    Accessibility,
    SyntheticEvents,
    GlobalInput,
    SystemApi,
    Dom,
    TrustedInput,
}

// 【補足】ActionDeliveryMode / ActionDelivery: どの届け方で送ったか（背景／前面／該当なし／不明）と、送れた件数。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum ActionDeliveryMode {
    Background,
    Foreground,
    NotApplicable,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct ActionDelivery {
    pub mode: ActionDeliveryMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered_count: Option<u32>,
}

// 【補足】ActionEvidenceKind / ActionEvidence: 効果を確認した証拠の種類（値の読み戻し / ウィンドウの変化）。
// 証拠の詳細（読み戻した値など）は機微になりうるので、種類だけを返し追加フィールドは拒否する（deny_unknown_fields）。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum ActionEvidenceKind {
    ValueReadback,
    WindowChange,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct ActionEvidence {
    pub kind: ActionEvidenceKind,
}

// 【補足】ActionEscalationTarget / ActionEscalationReason / ActionEscalation: 次にどの手段へ切り替えるべきかの提案。
// 例: target=foreground, reason=delivery_failed → 「背景での送信に失敗したので前面操作に切り替えよ」。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum ActionEscalationTarget {
    Pixel,
    Foreground,
    Page,
    Session,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum ActionEscalationReason {
    RouteUnavailable,
    DeliveryFailed,
    EffectUnconfirmed,
    SuspectedNoop,
    PermissionRequired,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct ActionEscalation {
    pub target: ActionEscalationTarget,
    pub reason: ActionEscalationReason,
}

// 【補足】ActionResult: 操作系ツール（lib.rs の ACTION_RESULT_TOOLS）の成功結果。effect と route は必須、
// それ以外は省略可能。deny_unknown_fields + 閉じたスキーマにより、旧形式（path / verified 等）や余計なキーは拒否される。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct ActionResult {
    pub effect: ActionEffect,
    pub route: ActionRoute,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<ActionDelivery>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Vec<ActionEvidence>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escalation: Option<ActionEscalation>,
}

// 【補足】ActionResult の不変条件（invariant）違反の種類。Display 実装でメッセージ文字列に変換し、
// std::error::Error を実装することで Rust の標準的なエラー型として扱えるようにしている（Java の Exception 派生に近い）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActionResultValidationError {
    ConfirmedRequiresEvidence,
    PartialRequiresDeliveredCount,
    RefusedCannotHaveDelivery,
    RefusedCannotHaveEvidence,
}

impl std::fmt::Display for ActionResultValidationError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::ConfirmedRequiresEvidence => "confirmed effect requires evidence",
            Self::PartialRequiresDeliveredCount => "partial effect requires delivered_count",
            Self::RefusedCannotHaveDelivery => "refused effect cannot include delivery",
            Self::RefusedCannotHaveEvidence => "refused effect cannot include evidence",
        })
    }
}

impl std::error::Error for ActionResultValidationError {}

// 【補足】型だけでは表せない組み合わせの制約を検査する。match の `if` はパターンガード（条件付きの分岐）:
//   - Confirmed なのに証拠が無い／空 → エラー
//   - Partial なのに delivered_count が無い → エラー
//   - Refused なのに delivery や evidence がある（拒否したのに送った・確認した）→ エラー
//   - それ以外 → OK
// is_none_or は「None、または中身が条件を満たす」なら true を返す Option のメソッド。
impl ActionResult {
    pub fn validate_invariants(&self) -> Result<(), ActionResultValidationError> {
        match self.effect {
            ActionEffect::Confirmed
                if self
                    .evidence
                    .as_ref()
                    .is_none_or(|evidence| evidence.is_empty()) =>
            {
                Err(ActionResultValidationError::ConfirmedRequiresEvidence)
            }
            ActionEffect::Partial
                if self
                    .delivery
                    .as_ref()
                    .and_then(|delivery| delivery.delivered_count)
                    .is_none() =>
            {
                Err(ActionResultValidationError::PartialRequiresDeliveredCount)
            }
            ActionEffect::Refused if self.delivery.is_some() => {
                Err(ActionResultValidationError::RefusedCannotHaveDelivery)
            }
            ActionEffect::Refused if self.evidence.is_some() => {
                Err(ActionResultValidationError::RefusedCannotHaveEvidence)
            }
            _ => Ok(()),
        }
    }
}

// 【補足】ActionResult は ToolOutput の既定実装を上書きし、validate で不変条件を検査し、
// 出力スキーマを additionalProperties: false（閉じたスキーマ）にする。
impl ToolOutput for ActionResult {
    fn validate(&self) -> Result<(), String> {
        self.validate_invariants()
            .map_err(|error| error.to_string())
    }

    fn output_schema() -> Value {
        output_schema_with_additional_properties::<Self>(false)
    }
}

// 【補足】ここから下は出力型のフィールド用の部品スキーマ（schema_with から参照）。
// nullable_* は {"anyOf":[型, null]} で「null も許す」ことを表す。
fn string_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    schemars::json_schema!({ "type": "string" })
}

fn boolean_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    schemars::json_schema!({ "type": "boolean" })
}

fn number_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    schemars::json_schema!({ "type": "number" })
}

fn integer_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    schemars::json_schema!({ "type": "integer" })
}

fn platform_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    schemars::json_schema!({
        "type": "string",
        "enum": ["macos", "linux", "windows"]
    })
}

fn nullable_string_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    schemars::json_schema!({ "anyOf": [{ "type": "string" }, { "type": "null" }] })
}

fn nullable_escalation_reason_schema(_: &mut schemars::SchemaGenerator) -> schemars::Schema {
    schemars::json_schema!({
        "anyOf": [
            {
                "type": "string",
                "enum": [
                    "ax_tree_pixel_mismatch",
                    "background_delivery_failed",
                    "foreground_ineffective",
                    "no_window_target",
                    "other"
                ]
            },
            { "type": "null" }
        ]
    })
}

// 【補足】テスト: ActionResult のスキーマの形と、シリアライズ／デシリアライズ、不変条件の検査を検証する。
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // 【補足】テスト用ヘルパー: Option のフィールドは {"anyOf":[object, null]} になることがあるので、
    // properties を持つ側（object の分岐）を取り出す。
    fn object_variant(schema: &Value) -> &Value {
        if schema.get("properties").is_some() {
            return schema;
        }
        schema["anyOf"]
            .as_array()
            .expect("nullable anyOf")
            .iter()
            .find(|variant| variant.get("properties").is_some())
            .expect("object variant")
    }

    // 【補足】テスト用の正常な ActionResult（Confirmed + 証拠あり）を作るヘルパー。
    fn confirmed_result() -> ActionResult {
        ActionResult {
            effect: ActionEffect::Confirmed,
            route: ActionRoute::Accessibility,
            delivery: Some(ActionDelivery {
                mode: ActionDeliveryMode::Background,
                delivered_count: None,
            }),
            evidence: Some(vec![ActionEvidence {
                kind: ActionEvidenceKind::ValueReadback,
            }]),
            escalation: None,
        }
    }

    // 【補足】ActionResult のスキーマが閉じていること（追加プロパティ不可）、必須項目、プロパティ一覧、
    // 各列挙値、入れ子の delivery / evidence / escalation も閉じたスキーマであることを検証する。
    #[test]
    fn action_result_schema_is_exact_and_closed() {
        let schema = ActionResult::output_schema();
        assert_eq!(schema["additionalProperties"], false);
        assert_eq!(schema["required"], json!(["effect", "route"]));

        let properties = schema["properties"].as_object().expect("properties");
        assert_eq!(
            properties.keys().map(String::as_str).collect::<Vec<_>>(),
            ["delivery", "effect", "escalation", "evidence", "route"]
        );
        assert_eq!(
            properties["effect"]["enum"],
            json!([
                "confirmed",
                "partial",
                "unverifiable",
                "suspected_noop",
                "refused"
            ])
        );
        assert_eq!(
            properties["route"]["enum"],
            json!([
                "accessibility",
                "synthetic_events",
                "global_input",
                "system_api",
                "dom",
                "trusted_input"
            ])
        );

        let delivery = object_variant(&properties["delivery"]);
        assert_eq!(delivery["additionalProperties"], false);
        assert_eq!(delivery["required"], json!(["mode"]));
        assert_eq!(
            delivery["properties"]["mode"]["enum"],
            json!(["background", "foreground", "not_applicable", "unknown"])
        );

        let evidence_schema = &properties["evidence"];
        let evidence_array = if evidence_schema.get("items").is_some() {
            evidence_schema
        } else {
            evidence_schema["anyOf"]
                .as_array()
                .expect("nullable anyOf")
                .iter()
                .find(|variant| variant.get("items").is_some())
                .expect("array variant")
        };
        let evidence = &evidence_array["items"];
        assert_eq!(evidence["additionalProperties"], false);
        assert_eq!(evidence["required"], json!(["kind"]));
        assert_eq!(
            evidence["properties"]["kind"]["enum"],
            json!(["value_readback", "window_change"])
        );

        let escalation = object_variant(&properties["escalation"]);
        assert_eq!(escalation["additionalProperties"], false);
        assert_eq!(escalation["required"], json!(["target", "reason"]));
        assert_eq!(
            escalation["properties"]["target"]["enum"],
            json!(["pixel", "foreground", "page", "session"])
        );
        assert_eq!(
            escalation["properties"]["reason"]["enum"],
            json!([
                "route_unavailable",
                "delivery_failed",
                "effect_unconfirmed",
                "suspected_noop",
                "permission_required"
            ])
        );
    }

    // 【補足】シリアライズ結果が期待どおりの JSON で往復（round trip）できること。
    // さらに旧形式や要求側のフィールド（scope, path, verified, extensions など）、入れ子への余計なキーを
    // 追加した JSON はすべて拒否されることを確認する（旧形式の結果が紛れ込むのを防ぐ）。
    #[test]
    fn action_result_round_trips_without_legacy_or_request_fields() {
        let result = confirmed_result();
        let value = serde_json::to_value(&result).expect("serialize");
        assert_eq!(
            value,
            json!({
                "effect": "confirmed",
                "route": "accessibility",
                "delivery": {"mode": "background"},
                "evidence": [{"kind": "value_readback"}]
            })
        );
        assert_eq!(
            serde_json::from_value::<ActionResult>(value).expect("deserialize"),
            result
        );

        for legacy in [
            ("scope", json!("desktop")),
            ("target", json!("button")),
            ("x", json!(10)),
            ("y", json!(20)),
            ("path", json!("cgevent")),
            ("transport", json!("windows_send_input")),
            ("verified", json!(true)),
            ("extensions", json!({})),
        ] {
            let mut value = serde_json::to_value(&result).expect("serialize");
            value
                .as_object_mut()
                .expect("object")
                .insert(legacy.0.into(), legacy.1);
            assert!(
                serde_json::from_value::<ActionResult>(value).is_err(),
                "accepted legacy field {}",
                legacy.0
            );
        }

        let mut delivery_extension = serde_json::to_value(&result).expect("serialize");
        delivery_extension["delivery"]["requested"] = json!("background");
        assert!(serde_json::from_value::<ActionResult>(delivery_extension).is_err());

        let mut evidence_extension = serde_json::to_value(&result).expect("serialize");
        evidence_extension["evidence"][0]["detail"] = json!("private readback");
        assert!(serde_json::from_value::<ActionResult>(evidence_extension).is_err());

        let escalation_extension = json!({
            "effect": "unverifiable",
            "route": "synthetic_events",
            "escalation": {
                "target": "foreground",
                "reason": "delivery_failed",
                "requires": ["window_id"]
            }
        });
        assert!(serde_json::from_value::<ActionResult>(escalation_extension).is_err());
    }

    // 【補足】validate_invariants の各ルール（Confirmed には証拠が必要、Partial には件数が必要、
    // Refused には delivery / evidence があってはならない）を 1 つずつ満たしたり破ったりして確認する。
    #[test]
    fn action_result_enforces_effect_invariants() {
        let mut result = confirmed_result();
        result.evidence = None;
        assert_eq!(
            result.validate_invariants(),
            Err(ActionResultValidationError::ConfirmedRequiresEvidence)
        );
        assert_eq!(
            ToolOutput::validate(&result),
            Err("confirmed effect requires evidence".into())
        );

        result.effect = ActionEffect::Partial;
        result.delivery = Some(ActionDelivery {
            mode: ActionDeliveryMode::Foreground,
            delivered_count: None,
        });
        assert_eq!(
            result.validate_invariants(),
            Err(ActionResultValidationError::PartialRequiresDeliveredCount)
        );
        result.delivery.as_mut().expect("delivery").delivered_count = Some(1);
        assert_eq!(result.validate_invariants(), Ok(()));

        result.effect = ActionEffect::Refused;
        assert_eq!(
            result.validate_invariants(),
            Err(ActionResultValidationError::RefusedCannotHaveDelivery)
        );
        result.delivery = None;
        result.evidence = Some(vec![ActionEvidence {
            kind: ActionEvidenceKind::WindowChange,
        }]);
        assert_eq!(
            result.validate_invariants(),
            Err(ActionResultValidationError::RefusedCannotHaveEvidence)
        );
        result.evidence = None;
        assert_eq!(result.validate_invariants(), Ok(()));
    }
}
