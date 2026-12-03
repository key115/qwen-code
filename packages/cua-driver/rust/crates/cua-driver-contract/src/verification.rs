// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Cross-platform deterministic state-verification contract.
//!
//! The caller owns the task-level meaning of success. The driver only checks
//! bounded predicates against one explicitly authorized window.
//!
//! プラットフォームに依存せず、同じ入力から同じ判定を得られる状態検証の契約。
//!
//! タスク全体で何を成功とするかは呼び出し元が決める。ドライバーは明示的に
//! 許可された一つのウィンドウで、範囲を限定した条件だけを検査する。
//!
//! 【補足】このファイルの役割: `verify_state` ツールの入出力型と契約（ToolContract）を定義する。
//! エージェントがクリック等の操作後に「期待した状態になったか」を、スクリーンショットの
//! 目視ではなく構造化データ（ウィンドウ位置・アクセシビリティ要素）で確認するためのツール。
//! 判定は satisfied / unsatisfied / unknown の 3 値で、unknown は決して成功扱いにしない。
//! 型には serde（JSON 変換）・schemars（JSON Schema 生成）・uniffi（他言語バインディング生成）
//! の derive が付いており、この定義 1 か所から JSON Schema と各言語 SDK の型が生成される。
//! lib.rs の manifest() が contracts() を呼んでツール一覧に載せ、実際の判定処理は
//! cua-driver-core/src/expectation.rs などが担う【推測】。

use crate::{Platform, SchemaMode, ToolAnnotations, ToolContract, ToolInput, ToolOutput};
use schemars::{json_schema, JsonSchema, Schema, SchemaGenerator};
use serde::{Deserialize, Serialize};

const ALL_PLATFORMS: [Platform; 3] = [Platform::Macos, Platform::Windows, Platform::Linux];

// 【補足】timeout_ms 省略時の待ち時間上限（5 秒）。条件が満たされるまでポーリングする。
pub const VERIFY_STATE_DEFAULT_TIMEOUT_MS: u64 = 5_000;

// 【補足】以下の *_schema 関数は、各フィールドの JSON Schema を手書きで上書きするための関数。
// `#[schemars(schema_with = "...")]` 属性から呼ばれ、型から自動生成されるスキーマより
// 厳密な範囲（minimum/maximum/default 等）をエージェントに公開する。
// timeout_ms は 0〜10000 ミリ秒、既定値 5000。
fn timeout_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({
        "type": "integer",
        "minimum": 0,
        "maximum": 10000,
        "default": VERIFY_STATE_DEFAULT_TIMEOUT_MS
    })
}

// 【補足】stable_samples: 成功と見なすのに必要な「連続して条件を満たしたサンプル数」（1〜5、既定 2）。
// 画面が一瞬だけ条件を満たす状態（アニメーション途中など）を成功と誤判定しないため。
fn stable_samples_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "integer", "minimum": 1, "maximum": 5, "default": 2 })
}

fn tolerance_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "number", "minimum": 0, "maximum": 100 })
}

fn number_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "number" })
}

fn integer_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "integer" })
}

fn positive_integer_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "integer", "minimum": 1 })
}

fn string_schema(generator: &mut SchemaGenerator) -> Schema {
    String::json_schema(generator)
}

fn nonempty_string_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "string", "minLength": 1 })
}

// 【補足】true だけを受け付ける真偽値スキーマ。「要素が存在しないこと」は証明できないため
// false を禁止する（ElementPredicate::exists のコメント参照）。
fn true_only_boolean_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "type": "boolean", "description": "Must be true. Absence cannot be proven; false is rejected." })
}

fn nullable_string_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({ "anyOf": [{ "type": "string" }, { "type": "null" }] })
}

// 【補足】unknown_reason 用スキーマ: UnknownReason の列挙値（snake_case）か null。
// 出力側では「キーは必須だが値は null 可」にして、言語バインディングで扱いやすくしている。
fn nullable_unknown_reason_schema(_: &mut SchemaGenerator) -> Schema {
    json_schema!({
        "anyOf": [
            {
                "type": "string",
                "enum": [
                    "invalid_predicate",
                    "unsupported_predicate",
                    "untrusted_source",
                    "multi_match",
                    "target_missing",
                    "observation_unavailable",
                    "stability_unproven"
                ]
            },
            { "type": "null" }
        ]
    })
}

// 【補足】ウィンドウの期待位置・サイズ（x, y, width, height）。tolerance_px は許容誤差（0〜100px）。
// `#[serde(deny_unknown_fields)]` は未知のキーを含む JSON をエラーにする指定（タイプミス検出）。
// `Option<T>` は Java の Optional / null 許容に相当し、`skip_serializing_if` で None 時はキーを出力しない。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct BoundsExpectation {
    #[schemars(schema_with = "number_schema")]
    pub x: f64,
    #[schemars(schema_with = "number_schema")]
    pub y: f64,
    #[schemars(schema_with = "number_schema")]
    pub width: f64,
    #[schemars(schema_with = "number_schema")]
    pub height: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "tolerance_schema")]
    pub tolerance_px: Option<f64>,
}

// 【補足】アクセシビリティ要素を選ぶ条件。role（ボタン等の役割）と label_contains（ラベルの部分一致）。
// 指定する場合は空文字不可（minLength 1）。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct ElementSelector {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "nonempty_string_schema")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "nonempty_string_schema")]
    pub label_contains: Option<String>,
}

// 【補足】ウィンドウに関する条件: 存在するか（exists）と位置・サイズ（bounds）。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct WindowPredicate {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exists: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<BoundsExpectation>,
}

// 【補足】要素に関する条件: selector で選んだ要素について、存在・値の一致・有効/無効・選択状態を検査する。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct ElementPredicate {
    pub selector: ElementSelector,
    /// Assert that at least one trusted element matches the selector.
    ///
    /// Element walks are not yet exhaustive on every platform, so absence
    /// cannot be proven. `false` is rejected instead of returning an
    /// indefinitely-unknown predicate.
    ///
    /// 日本語
    /// 信頼できる要素のうち、少なくとも 1 つがセレクターに一致することを表明する。
    ///
    /// 要素の走査（element walk）はまだ全プラットフォームで網羅的ではないため、
    /// 「存在しないこと」は証明できない。いつまでも unknown になる条件を返す代わりに、
    /// `false` は入力時点で拒否する。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "true_only_boolean_schema")]
    pub exists: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value_equals: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected: Option<bool>,
}

// 【補足】1 つの条件（predicate）。window と element を別フィールドで持つフラットな形にしている
// （oneOf のような共用体にしないのは言語バインディング生成を簡単にするため。テスト参照）。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct StatePredicate {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<WindowPredicate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub element: Option<ElementPredicate>,
}

// 【補足】verify_state ツールの入力。対象は pid と window_id で厳密に 1 ウィンドウに限定する
// （認可チェックもこの対象に対して行われる）。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, uniffi::Record)]
#[serde(deny_unknown_fields)]
pub struct VerifyStateInput {
    /// Exact process whose window may be observed. （観察してよいウィンドウを持つプロセスの正確な PID）
    #[schemars(schema_with = "positive_integer_schema")]
    pub pid: i64,
    /// Exact native window identifier. （OS ネイティブのウィンドウ ID。完全一致で指定）
    #[schemars(schema_with = "integer_schema")]
    pub window_id: u64,
    /// One to eight predicates, combined with logical AND. （1〜8 個の条件。すべて満たす＝AND で結合）
    #[schemars(length(min = 1, max = 8))]
    pub expect: Vec<StatePredicate>,
    /// For multi-call work, prefer a short public session label and repeat it on every call that
    /// accepts it. Omit it to use the authenticated transport's implicit lifecycle session. This
    /// field never selects capture modality or authorization.
    ///
    /// 日本語
    /// 複数回の呼び出しにまたがる作業では、短い公開セッションラベルを付け、それを受け付ける
    /// すべての呼び出しで同じ値を繰り返すことを推奨する。省略すると、認証済みトランスポートの
    /// 暗黙のライフサイクルセッションが使われる。このフィールドがキャプチャ方式や認可を
    /// 決めることはない。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "string_schema")]
    pub session: Option<String>,
    /// Bounded wait. Zero performs one sample. （上限付きの待ち時間。0 なら 1 回だけ観測する）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "timeout_schema")]
    pub timeout_ms: Option<u64>,
    /// Consecutive satisfied samples required before returning success. （成功を返すまでに必要な、条件を連続で満たしたサンプル数）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(schema_with = "stable_samples_schema")]
    pub stable_samples: Option<u64>,
    /// Return the final window screenshot as image content for a multimodal
    /// caller. The driver does not interpret that image.
    ///
    /// 日本語
    /// 最終的なウィンドウのスクリーンショットを、マルチモーダル（画像も読める）な呼び出し側向けに
    /// 画像コンテンツとして返す。ドライバー自身はその画像を解釈しない（判定には使わない）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_screenshot: Option<bool>,
}

// 【補足】入力型とツール名 "verify_state" を結び付ける。TOOL_NAME はトレイトの関連定数
// （Java のインターフェース定数に近いが、実装型ごとに値を持てる）。
impl ToolInput for VerifyStateInput {
    const TOOL_NAME: &'static str = "verify_state";
}

// 【補足】検証結果の 3 値。Satisfied=満たした、Unsatisfied=満たさないと確認できた、
// Unknown=判定できない（観測不能・信頼できない情報源など）。Unknown を成功扱いしないのが設計の要。
// `rename_all = "snake_case"` で JSON 上は "satisfied" のような小文字表記になる。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum VerificationStatus {
    Satisfied,
    Unsatisfied,
    Unknown,
}

// 【補足】Unknown になった理由。InvalidPredicate=条件が不正、UnsupportedPredicate=未対応の条件、
// UntrustedSource=信頼できない情報源（例: Web コンテンツ由来の要素【推測】）、MultiMatch=複数要素が一致して
// 特定できない、TargetMissing=対象ウィンドウが無い、ObservationUnavailable=観測できない、
// StabilityUnproven=時間内に安定（連続一致）を確認できなかった。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum UnknownReason {
    InvalidPredicate,
    UnsupportedPredicate,
    UntrustedSource,
    MultiMatch,
    TargetMissing,
    ObservationUnavailable,
    StabilityUnproven,
}

// 【補足】条件 1 つ分の判定結果。index は入力 expect 配列の何番目か。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
pub struct PredicateOutcome {
    pub index: u64,
    pub status: VerificationStatus,
    #[schemars(required, schema_with = "nullable_unknown_reason_schema")]
    pub unknown_reason: Option<UnknownReason>,
    /// Normalized, bounded JSON projection of the matched state. （一致した状態を正規化し、サイズを制限した JSON 表現）
    #[schemars(required, schema_with = "nullable_string_schema")]
    pub observed_json: Option<String>,
}

// 【補足】verify_state の出力。status は全条件を総合した結果、stable は連続一致を確認できたか、
// elapsed_ms と samples は待った時間と観測回数、predicates は条件ごとの内訳。
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema, PartialEq, Eq, uniffi::Record)]
pub struct VerifyStateOutput {
    pub status: VerificationStatus,
    pub stable: bool,
    pub elapsed_ms: u64,
    pub samples: u64,
    pub predicates: Vec<PredicateOutcome>,
}

impl ToolOutput for VerifyStateOutput {}

// 【補足】verify_state の契約を返す（lib.rs の manifest() から呼ばれる）。
// 読み取り専用（read_only）だが、画面状態は時間で変わるため idempotent: false。
// schema_mode は PortableSubset（全言語バインディングで表現できるスキーマの範囲に限定）。
pub fn contracts() -> Vec<ToolContract> {
    vec![ToolContract {
        name: VerifyStateInput::TOOL_NAME.into(),
        description: "Deterministically verify bounded predicates against one exact window. \
            The driver evaluates structured window/accessibility state and may return the final \
            screenshot as uninterpreted visual evidence for a multimodal caller. Predicate \
            results are satisfied, unsatisfied, or unknown; unknown never implies success. \
            Accessibility projections are conservative: absence remains unknown unless the \
            observed search domain is proven exhaustive."
            .into(),
        platforms: ALL_PLATFORMS.to_vec(),
        aliases: Vec::new(),
        capabilities: vec![
            "state.verify".into(),
            "state.verify.window".into(),
            "state.verify.element".into(),
            "state.observe.visual_evidence".into(),
        ],
        annotations: ToolAnnotations {
            read_only: true,
            destructive: false,
            idempotent: false,
            open_world: false,
        },
        schema_mode: SchemaMode::PortableSubset,
        cursor_semantics: None,
        input_schema: VerifyStateInput::input_schema(),
        success_output_schema: Some(VerifyStateOutput::output_schema()),
        output_validator: crate::validate_typed_output::<VerifyStateOutput>,
    }]
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // 【補足】ポーリング関連の上限（条件 1〜8 個、timeout 既定値と最大 10 秒、stable_samples 最大 5、
    // セレクター文字列の最小長、未知フィールド禁止）がスキーマに反映されていることを検証する。
    // 無制限な待機や巨大入力でドライバーが詰まるのを防ぐ契約なので固定しておく。
    #[test]
    fn schema_bounds_the_polling_contract() {
        let schema = VerifyStateInput::input_schema();
        assert_eq!(schema["properties"]["expect"]["minItems"], 1);
        assert_eq!(schema["properties"]["expect"]["maxItems"], 8);
        assert_eq!(
            schema["properties"]["timeout_ms"]["default"],
            VERIFY_STATE_DEFAULT_TIMEOUT_MS
        );
        assert_eq!(schema["properties"]["timeout_ms"]["maximum"], 10_000);
        assert_eq!(schema["properties"]["stable_samples"]["maximum"], 5);
        let selector = &schema["properties"]["expect"]["items"]["properties"]["element"]
            ["properties"]["selector"];
        assert_eq!(selector["properties"]["role"]["minLength"], 1);
        assert_eq!(selector["properties"]["label_contains"]["minLength"], 1);
        assert_eq!(schema["additionalProperties"], false);
    }

    // 【補足】条件の形が oneOf を使わないフラットな構造であることを検証する。
    // uniffi などの言語バインディング生成で扱いやすくするための制約。
    #[test]
    fn predicate_shape_is_flat_and_language_binding_friendly() {
        let schema = VerifyStateInput::input_schema();
        let item = &schema["properties"]["expect"]["items"];
        assert!(item["properties"]["window"].is_object());
        assert!(item["properties"]["element"].is_object());
        assert!(item.get("oneOf").is_none());
    }

    // 【補足】出力について次を検証する:
    // 1. Unknown を含む出力が検証を通り、JSON では "unknown" と小文字で出ること。
    // 2. unknown_reason / observed_json が「必須かつ null 可」のスキーマになっていること。
    // 3. Satisfied で各オプションが None（null）の出力も公開スキーマで受理されること
    //    （実行時に null を返すとスキーマ違反になる不整合を防ぐ）。
    #[test]
    fn output_requires_tri_state_and_bounded_evidence_projection() {
        let output = VerifyStateOutput {
            status: VerificationStatus::Unknown,
            stable: false,
            elapsed_ms: 10,
            samples: 1,
            predicates: vec![PredicateOutcome {
                index: 0,
                status: VerificationStatus::Unknown,
                unknown_reason: Some(UnknownReason::UntrustedSource),
                observed_json: Some(json!({"role":"web_area"}).to_string()),
            }],
        };
        assert!(output.validate().is_ok());
        assert_eq!(
            serde_json::to_value(output).unwrap()["status"],
            json!("unknown")
        );
        let schema = VerifyStateOutput::output_schema();
        let predicate = &schema["properties"]["predicates"]["items"];
        for field in ["unknown_reason", "observed_json"] {
            assert!(
                predicate["properties"][field]["anyOf"]
                    .as_array()
                    .is_some_and(|variants| variants
                        .iter()
                        .any(|variant| variant["type"] == "null")),
                "{field} must be required and nullable"
            );
        }
        let satisfied = VerifyStateOutput {
            status: VerificationStatus::Satisfied,
            stable: true,
            elapsed_ms: 1,
            samples: 2,
            predicates: vec![PredicateOutcome {
                index: 0,
                status: VerificationStatus::Satisfied,
                unknown_reason: None,
                observed_json: None,
            }],
        };
        assert!(
            satisfied.validate().is_ok(),
            "published output schema must accept runtime null optionals"
        );
    }
}
