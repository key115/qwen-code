// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Canonical, platform-neutral contract declarations for cua-driver clients.
//!
//! This crate deliberately contains no transport or platform implementation.
//! The native driver remains the only execution engine; this package owns the
//! typed inputs/results and versioned declarations used by the live runtime
//! and to generate experimental client SDKs.
//!
//! cua-driver クライアント向けの、プラットフォームに依存しない正規の契約定義。
//!
//! このクレートは、実行時と実験的なクライアント SDK の生成に
//! 共通する、型付きの入力・結果およびバージョン付きの定義を
//! 管理する。処理を実行するのはネイティブドライバーだけであり、
//! このクレートには通信方式やプラットフォーム固有の実装を含めない。

// 【補足】このファイルの役割: cua-driver-contract クレートのルート（Java でいうパッケージの入口 + 公開 API の集約）。
// cua-driver は「AI エージェントがデスクトップ（アプリのウィンドウ、マウス、キーボード）を操作するための
// ネイティブドライバー」で、MCP（Model Context Protocol）サーバーとしてツールを公開する。
// このクレートはその「ツールの契約（名前・説明・入力/出力の JSON Schema・対応 OS・機能トークン）」だけを持つ。
// - manifest(): 全ツール契約を集めたマニフェストを作る。bin/cua-contract-gen.rs が contract/manifest.json に書き出し、
//   そこから TypeScript/Python 等のクライアント SDK が生成される。
// - tool_capabilities / tool_success_output_schema / validate_success_output 等: 実行時に
//   crates/cua-driver-core/src/tool.rs（tools/list の応答作成、ツール結果の検証）から呼ばれる。
// - 各ツールの入力型は inputs.rs、出力型は outputs.rs、ツール一覧の定義は session.rs / desktop.rs /
//   cursor_tools.rs / verification.rs にある。
// Rust の `//!` はモジュール（ファイル）自体へのドキュメント、`///` は直後の項目へのドキュメント（Javadoc 相当）。
use schemars::{generate::SchemaSettings, transform::RecursiveTransform, Schema};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

// 【補足】`pub mod` は外部クレートからも見えるモジュール、`mod` はこのクレート内部専用のモジュール
// （Java の public / package-private に近い）。内部モジュールの型は下の `pub use` で必要なものだけ再公開している。
pub mod compatibility;
pub mod computer_use;
pub mod cursor;
mod cursor_tools;
mod desktop;
mod inputs;
mod outputs;
mod session;
mod verification;

// 【補足】schemars（Rust 型から JSON Schema を自動生成するライブラリ）の共通設定。
// - draft2020_12: JSON Schema 2020-12 方言で出力する
// - meta_schema = None: 出力に "$schema" キーを付けない（MCP の inputSchema にそのまま埋め込むため【推測】）
// - inline_subschemas = true: "$ref"/"$defs" による参照を使わず、入れ子の型をその場に展開する。
//   compatibility.rs の簡易スキーマ比較や LLM が読みやすいスキーマにするために重要。
// - drop_schemars_numeric_format: 下の関数で数値の format を取り除く変換を全階層に適用する。
pub(crate) fn schema_settings() -> SchemaSettings {
    SchemaSettings::draft2020_12()
        .with(|settings| {
            settings.meta_schema = None;
            settings.inline_subschemas = true;
        })
        .with_transform(RecursiveTransform(drop_schemars_numeric_format))
}

// 【補足】schemars は u32/u64/f64 に "format": "uint32" / "uint64" / "double" を付けるが、
// これらは JSON Schema 標準の format ではなく、クライアントや MCP ホストによっては未知の format として
// 扱われうるため削除する。"date-time" のような標準 format や、"format" という名前のプロパティは残る
// （下のテスト input_and_output_schemas_drop_only_schemars_numeric_formats で検証）。
fn drop_schemars_numeric_format(schema: &mut Schema) {
    if matches!(
        schema.get("format").and_then(Value::as_str),
        Some("uint32" | "uint64" | "double")
    ) {
        schema.remove("format");
    }
}

// 【補足】`pub use` は再エクスポート。利用側は `cua_driver_contract::ClickInput` のように
// 内部モジュール名を意識せずに型を参照できる（Java では同等の機能はなく、ファサードクラスに近い）。
pub use cursor::{
    classify_cursor_semantics, CursorAction, CursorDelivery, CursorPlayback, CursorReducedMotion,
    CursorSemantics, CursorTarget, CursorThemeSelection,
};
pub use inputs::{
    action_target_schema, normalize_input_schema, ActionTarget, CaptureScope, ClickButton,
    ClickInput, ClipboardReadInput, ClipboardWriteInput, DeliveryMode, DesktopScope,
    DoubleClickInput, DragInput, EndSessionInput, EscalateSessionInput, EscalationReason,
    GetAgentCursorStateInput, GetCursorPositionInput, GetDesktopStateInput, GetScreenSizeInput,
    GetSessionInput, GetSessionStateInput, GetWindowStateInput, HotkeyInput, InvokeMenuInput,
    LaunchAppInput, ListAppsInput, ListSessionsInput, ListWindowsInput, MoveCursorInput,
    ObservationRevisionInput, PasteFormat, PasteInput, PerformSecondaryActionInput, PressKeyInput,
    RightClickInput, ScrollBy, ScrollDirection, ScrollInput, SelectTextInput,
    SetAgentCursorEnabledInput, SetAgentCursorMotionInput, SetAgentCursorThemeInput, SetValueInput,
    SetWindowFrameInput, StartSessionInput, TextSelection, ToolInput, TypeTextInput,
    WindowClickInput, WindowDragInput, WindowHotkeyInput, WindowPressKeyInput, WindowScrollInput,
    WindowTypeTextInput, MULTI_CALL_SESSION_DESCRIPTION,
};
pub use outputs::{
    advertised_output_schema, refusal_envelope_schema, ActionDelivery, ActionDeliveryMode,
    ActionEffect, ActionEscalation, ActionEscalationReason, ActionEscalationTarget, ActionEvidence,
    ActionEvidenceKind, ActionResult, ActionResultValidationError, ActionRoute,
    ClipboardReadOutput, ClipboardWriteOutput, CursorMotionOutput, CursorPointOutput,
    CursorPositionOutput, CursorThemeOutput, CursorVisualOutput, DesktopStateOutput,
    EffectiveScope, EndSessionOutput, GetAgentCursorStateOutput, ListSessionsOutput,
    ObservationRevisionOutput, ScreenSizeOutput, SessionClientKindOutput, SessionLifecycleState,
    SessionOutput, SessionStateOutput, SessionTransportOutput, SetAgentCursorEnabledOutput,
    SetAgentCursorMotionOutput, SetAgentCursorThemeOutput, StartSessionOutput, ToolOutput,
    WindowStateOutput,
};
pub use verification::{
    BoundsExpectation, ElementPredicate, ElementSelector, PredicateOutcome, StatePredicate,
    UnknownReason, VerificationStatus, VerifyStateInput, VerifyStateOutput, WindowPredicate,
    VERIFY_STATE_DEFAULT_TIMEOUT_MS,
};

/// Shape version for the MCP `tools/list` result emitted by cua-driver.
///
/// cua-driver が返す MCP の `tools/list` 結果のデータ形式のバージョン。
pub const TOOLS_LIST_SCHEMA_VERSION: &str = "1";

/// Version of the additive capability-token vocabulary.
///
/// 既存の値を維持しながら拡張する機能トークンの語彙のバージョン。
pub const CAPABILITY_VERSION: &str = "1";

/// Shape version for the checked-in generated client contract.
///
/// リポジトリに収録した生成済みクライアント契約のデータ形式のバージョン。
pub const CONTRACT_VERSION: &str = "0.7.0";

/// MCP protocol version used by current cua-driver clients.
///
/// 現行の cua-driver クライアントが使用する MCP プロトコルのバージョン。
pub const MCP_PROTOCOL_VERSION: &str = "2025-06-18";

/// Tools whose successful result is the shared closed [`ActionResult`].
///
/// Keep this vocabulary in the contract crate so MCP schema advertising,
/// runtime validation, SDK normalization, and the execution seam cannot drift.
///
/// 成功時の結果として、共通の閉じた型 [`ActionResult`] を返すツール。
///
/// この語彙を契約クレートで一元管理し、MCP が公開するスキーマ、実行時の
/// 検証、SDK の正規化、実行処理への受け渡しで定義の食い違いを防ぐ。
pub const ACTION_RESULT_TOOLS: &[&str] = &[
    "click",
    "double_click",
    "right_click",
    "scroll",
    "drag",
    "mouse_drag",
    "parallel_mouse_drag",
    "move_cursor",
    "mouse_button_down",
    "mouse_button_up",
    "type_text",
    "type_text_chars",
    "press_key",
    "hotkey",
    "set_value",
    "paste",
    "select_text",
    "perform_secondary_action",
    "set_window_frame",
    "invoke_menu",
    "browser_click",
    "browser_pointer",
    "browser_type",
];

// 【補足】ツール名が ACTION_RESULT_TOOLS に含まれるか。crates/cua-driver-core/src/action_record.rs などから
// 「このツールの成功結果は ActionResult 形式で検証・正規化すべきか」を判断するのに使われる。
pub fn is_action_result_tool(name: &str) -> bool {
    ACTION_RESULT_TOOLS.contains(&name)
}

// 【補足】Platform: ツールが対応する OS。serde の rename_all="snake_case" により JSON では
// "macos" / "windows" / "linux" になる。uniffi::Enum は UniFFI で他言語バインディングに公開するための派生。
// derive(PartialOrd, Ord) は BTreeSet 等で並べるため（Java の Comparable 実装を自動生成するイメージ）。
#[derive(
    Debug,
    Clone,
    Copy,
    Serialize,
    Deserialize,
    schemars::JsonSchema,
    PartialEq,
    Eq,
    PartialOrd,
    Ord,
    uniffi::Enum,
)]
#[serde(rename_all = "snake_case")]
pub enum Platform {
    Macos,
    Windows,
    Linux,
}

// 【補足】UniFFI のスキャフォールディング（FFI 用の補助コード）をこのクレートに生成するマクロ。
// uniffi::Enum 等を使う場合、クレートに 1 回だけ書く必要がある。
uniffi::setup_scaffolding!("cua_driver_contract");

/// Whether a client contract is also the canonical live MCP schema, or a
/// deliberately narrower cross-platform subset accepted by every backend.
///
/// クライアント契約自体が稼働中の MCP の正規スキーマなのか、
/// 全バックエンドが受け付ける範囲に絞った共通の部分集合なのかを表す。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SchemaMode {
    // 【補足】CanonicalRuntime: ここの input_schema が実行時の MCP スキーマそのもの。
    // PortableSubset: 実行時スキーマより狭い共通部分集合。compatibility.rs の schema_subset_violations で
    // 「実行時スキーマに包含されること」が crates/cua-driver/tests/schema_consistency_test.rs で検証される。
    CanonicalRuntime,
    PortableSubset,
}

// 【補足】MCP のツール注釈（tool annotations）に対応するヒント。
// read_only: 状態を変えない / destructive: 破壊的変更をしうる / idempotent: 同じ呼び出しを繰り返しても結果が同じ /
// open_world: 外部の開かれた世界（Web 等）とやり取りする。MCP クライアントが確認ダイアログの要否などに使う。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ToolAnnotations {
    pub read_only: bool,
    pub destructive: bool,
    pub idempotent: bool,
    pub open_world: bool,
}

// 【補足】出力検証関数の型。Rust の `fn(...)` は関数ポインター型（クロージャのキャプチャ不可）。
// Java の Function<Value, Result> の静的メソッド参照に近い。既定値は「何でも OK」を返す関数。
pub type OutputValidator = fn(Value) -> Result<(), String>;

fn default_output_validator() -> OutputValidator {
    |_| Ok(())
}

// 【補足】ジェネリック関数: JSON 値を出力型 T にデシリアライズ（型が合わなければエラー）し、
// さらに T::validate() で型だけでは表せない業務的な制約（値の範囲や組み合わせ）を検査する。
// `validate_typed_output::<O>` のように型を指定した関数ポインターとして ToolContract.output_validator に格納される。
pub(crate) fn validate_typed_output<T: ToolOutput>(value: Value) -> Result<(), String> {
    let output = serde_json::from_value::<T>(value).map_err(|error| error.to_string())?;
    output.validate()
}

// 【補足】ToolContract: 1 つの MCP ツールの契約（マニフェストの 1 要素）。
// name/description は MCP の tools/list にそのまま出る。capabilities は "agent_cursor.set_enabled" のような
// 機能トークンで、クライアントが機能の有無を判定するのに使う。aliases は旧名などの別名（空なら JSON に出さない）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolContract {
    pub name: String,
    pub description: String,
    pub platforms: Vec<Platform>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
    pub capabilities: Vec<String>,
    pub annotations: ToolAnnotations,
    pub schema_mode: SchemaMode,
    /// Best-effort agent-cursor cue. The live classifier may refine target
    /// and delivery from resolved invocation arguments.
    ///
    /// エージェントカーソルの視覚的な合図。表示はベストエフォートで、実行時の
    /// 分類処理は解決済みの呼び出し引数から対象と表示方法をより細かく決められる。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor_semantics: Option<CursorSemantics>,
    pub input_schema: Value,
    /// Schema for successful `structuredContent`. The live MCP surface
    /// advertises this as `outputSchema`.
    ///
    /// 成功時の `structuredContent` のスキーマ。
    /// 稼働中の MCP では `outputSchema` として公開する。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub success_output_schema: Option<Value>,
    /// Runtime-only validator bound to the same Rust output type that produced
    /// `success_output_schema`; omitted from the generated manifest.
    ///
    /// `success_output_schema` を生成した Rust の出力型と同じ型を
    /// 使う実行時専用の検証処理。生成するマニフェストには含めない。
    #[serde(skip, default = "default_output_validator")]
    pub(crate) output_validator: OutputValidator,
}

// 【補足】ContractManifest: contract/manifest.json の最上位構造。SDK 生成器はこれを読む。
// transport は "mcp_stdio"（MCP を標準入出力で話す）固定。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContractManifest {
    pub generated_notice: String,
    pub experimental: bool,
    pub contract_version: String,
    pub tools_list_schema_version: String,
    pub capability_version: String,
    pub mcp_protocol_version: String,
    pub transport: String,
    pub tools: Vec<ToolContract>,
}

// 【補足】全ツール契約を集めてマニフェストを作る。セッション系・デスクトップ系・カーソル系・検証系の
// 各モジュールの contracts() を連結し、名前順にソートする（生成ファイルの差分を安定させるため）。
// 呼び出し元: bin/cua-contract-gen.rs（JSON 生成）、tool_index()（実行時インデックス）、cua-driver-sdk のテスト等。
pub fn manifest() -> ContractManifest {
    let mut tools = session::contracts();
    tools.extend(desktop::contracts());
    tools.extend(cursor_tools::contracts());
    tools.extend(verification::contracts());
    tools.sort_by(|left, right| left.name.cmp(&right.name));
    ContractManifest {
        generated_notice: "Generated by cua-contract-gen; do not edit by hand.".into(),
        experimental: true,
        contract_version: CONTRACT_VERSION.into(),
        tools_list_schema_version: TOOLS_LIST_SCHEMA_VERSION.into(),
        capability_version: CAPABILITY_VERSION.into(),
        mcp_protocol_version: MCP_PROTOCOL_VERSION.into(),
        transport: "mcp_stdio".into(),
        tools,
    }
}

// 【補足】名前でツール契約を 1 件探す。毎回 manifest() を作り直すので重い。実行時の頻繁な参照は下の tool_index() を使う。
pub fn tool_contract(name: &str) -> Option<ToolContract> {
    manifest().tools.into_iter().find(|tool| tool.name == name)
}

// 【補足】実行時に頻繁に参照する情報だけを取り出したインデックスの 1 エントリ。
#[derive(Debug)]
struct ToolIndexEntry {
    capabilities: Vec<String>,
    input_fields: BTreeSet<String>,
    output_validator: OutputValidator,
}

// 【補足】ツール名 → ToolIndexEntry の索引を、最初の呼び出し時に 1 回だけ作ってキャッシュする。
// OnceLock はスレッドセーフな遅延初期化（Java の「初期化オンデマンド・ホルダー」イディオムに相当）。
// input_fields には input_schema の "properties" のキー（入力として受け付けるフィールド名）を集める。
// これにより tools/list のたびにスキーマを再生成するコストを避けている。
fn tool_index() -> &'static BTreeMap<String, ToolIndexEntry> {
    static INDEX: OnceLock<BTreeMap<String, ToolIndexEntry>> = OnceLock::new();
    INDEX.get_or_init(|| {
        manifest()
            .tools
            .into_iter()
            .map(|tool| {
                let input_fields = tool
                    .input_schema
                    .get("properties")
                    .and_then(Value::as_object)
                    .into_iter()
                    .flatten()
                    .map(|(name, _)| name.clone())
                    .collect();
                (
                    tool.name,
                    ToolIndexEntry {
                        capabilities: tool.capabilities,
                        input_fields,
                        output_validator: tool.output_validator,
                    },
                )
            })
            .collect()
    })
}

/// Return capability tokens for one published tool without rebuilding schemas
/// on every live `tools/list` entry.
///
/// 公開ツール 1 件の機能トークンを返す。実行時の `tools/list` の
/// 各項目でスキーマを組み立て直す必要はない。
// 【補足】呼び出し元: crates/cua-driver-core/src/tool.rs（tools/list の各ツールに capabilities を付与する処理）。
pub fn tool_capabilities(name: &str) -> Option<Vec<String>> {
    tool_index()
        .get(name)
        .map(|entry| entry.capabilities.clone())
}

/// Names owned by a published portable input projection.
///
/// 公開された移植可能な入力定義が扱う名前。
// 【補足】呼び出し元: crates/cua-driver-core/src/tool_args.rs。入力引数のうち契約が定義するフィールドを
// 判別するのに使う【推測】。&'static を返せるのは tool_index() がプロセス終了まで生きる静的データだから。
pub fn tool_input_fields(name: &str) -> Option<&'static BTreeSet<String>> {
    tool_index().get(name).map(|entry| &entry.input_fields)
}

/// Return the successful `structuredContent` schema advertised by the live
/// MCP tool. Runtime-only tools can define a narrow shared schema here without
/// committing every generated SDK to their broader platform-specific shape.
///
/// 稼働中の MCP ツールが公開する成功時の `structuredContent` のスキーマを
/// 返す。実行時専用のツールは、各プラットフォーム固有の広範な形式を
/// 生成 SDK 全体の契約に含めず、ここで共通の範囲に絞ったスキーマを定義できる。
// 【補足】list_windows だけはマニフェスト（SDK 契約）に含めず、実行時専用の緩いスキーマを desktop.rs から返す
// （プラットフォーム固有の追加フィールドを許すため）。呼び出し元: crates/cua-driver-core/src/tool.rs の outputSchema 公開処理。
pub fn tool_success_output_schema(name: &str) -> Option<Value> {
    if name == "list_windows" {
        return Some(desktop::list_windows_success_output_schema());
    }
    tool_contract(name).and_then(|contract| contract.success_output_schema)
}

/// Validate a successful structured payload against the Rust output type that
/// also generates its SDK schema. Returns `Ok(false)` for non-SDK tools.
///
/// 成功時の構造化ペイロードを、SDK のスキーマを生成するのと
/// 同じ Rust 出力型で検証する。SDK 対象外のツールには `Ok(false)` を返す。
// 【補足】ツール成功時の structuredContent を検証する。判定の順序:
//   1. ACTION_RESULT_TOOLS に含まれる操作系ツール → 共通の ActionResult 型で厳密に検証
//   2. list_windows → desktop.rs の実行時専用検証
//   3. マニフェストに載っているツール → そのツールの output_validator で検証
//   4. それ以外（SDK 対象外） → 検証せず Ok(false)
// 呼び出し元: crates/cua-driver-core/src/tool.rs（ツール実行結果を MCP クライアントへ返す前の検証）。
// これがないと、実装の不具合で契約と違う形の結果が SDK 利用者に届いてしまう。
pub fn validate_success_output(name: &str, value: Value) -> Result<bool, String> {
    if is_action_result_tool(name) {
        validate_typed_output::<ActionResult>(value)?;
        return Ok(true);
    }
    if name == "list_windows" {
        desktop::validate_list_windows_output(value)?;
        return Ok(true);
    }
    if let Some(entry) = tool_index().get(name) {
        (entry.output_validator)(value)?;
        Ok(true)
    } else {
        Ok(false)
    }
}

// 【補足】テスト: 契約クレートの公開 API が「実行時のワイヤー形式（JSON の実際の形）」と一致することを検証する。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】省略可能なフィールドが None のとき JSON に出力されない（skip_serializing_if）こと、
    // また値を入れた場合に実行時と同じキー名・入れ子構造になることを確認する。
    #[test]
    fn get_window_state_input_serializes_to_the_live_wire_shape() {
        let minimal = serde_json::to_value(GetWindowStateInput {
            pid: 42,
            window_id: 7,
            session: None,
            query: None,
            include_screenshot: None,
            screenshot_out_file: None,
            max_elements: None,
            max_depth: None,
            app_context: None,
            observation_revision: None,
        })
        .unwrap();
        assert_eq!(minimal, serde_json::json!({ "pid": 42, "window_id": 7 }));

        let revision = serde_json::to_value(GetWindowStateInput {
            pid: 42,
            window_id: 7,
            session: Some("s1".into()),
            query: None,
            include_screenshot: Some(false),
            screenshot_out_file: None,
            max_elements: None,
            max_depth: None,
            app_context: None,
            observation_revision: Some(ObservationRevisionInput {
                version: 1,
                serializer_version: "accessibility-render-v1".into(),
                projection_version: "full-tree-v1".into(),
                base_revision_id: Some("r_1".into()),
                force_full: None,
            }),
        })
        .unwrap();
        assert_eq!(
            revision,
            serde_json::json!({
                "pid": 42,
                "window_id": 7,
                "session": "s1",
                "include_screenshot": false,
                "observation_revision": {
                    "version": 1,
                    "serializer_version": "accessibility-render-v1",
                    "projection_version": "full-tree-v1",
                    "base_revision_id": "r_1"
                }
            })
        );
    }

    // 【補足】テスト用の架空の型。json_schema() を手書きして、schemars が付ける数値 format
    // （uint32/uint64/double）と、残すべき format（date-time、"format" という名前のプロパティ、
    // const/default/examples の中の値）を混在させたスキーマを作る。
    #[derive(Serialize, Deserialize)]
    struct NumericFormatFixture;

    impl schemars::JsonSchema for NumericFormatFixture {
        fn schema_name() -> std::borrow::Cow<'static, str> {
            "NumericFormatFixture".into()
        }

        fn json_schema(_: &mut schemars::SchemaGenerator) -> Schema {
            schemars::json_schema!({
                "type": "object",
                "properties": {
                    "count": {"type": "integer", "format": "uint32"},
                    "frame": {"type": "integer", "format": "uint64"},
                    "ratio": {"type": "number", "format": "double"},
                    "created_at": {"type": "string", "format": "date-time"},
                    "format": {"type": "string"},
                    "annotation": {
                        "const": {"format": "uint32"},
                        "default": {"format": "uint64"},
                        "examples": [{"format": "double"}]
                    }
                },
                "required": ["format"]
            })
        }
    }

    impl ToolInput for NumericFormatFixture {
        const TOOL_NAME: &'static str = "numeric_format_fixture";
    }

    impl ToolOutput for NumericFormatFixture {}

    // 【補足】入力スキーマ・出力スキーマの両方で、数値 format だけが削除され、
    // それ以外（標準 format や注釈キーワード内の値）は残ることを検証する。
    #[test]
    fn input_and_output_schemas_drop_only_schemars_numeric_formats() {
        let schemas = [
            <NumericFormatFixture as ToolInput>::input_schema(),
            <NumericFormatFixture as ToolOutput>::output_schema(),
        ];

        for schema in schemas {
            for property in ["count", "frame", "ratio"] {
                assert!(schema["properties"][property].get("format").is_none());
            }
            assert_eq!(schema["properties"]["created_at"]["format"], "date-time");
            assert_eq!(
                schema["properties"]["format"],
                serde_json::json!({"type": "string"})
            );
            assert_eq!(schema["required"], serde_json::json!(["format"]));
            assert_eq!(
                schema["properties"]["annotation"]["const"],
                serde_json::json!({"format": "uint32"})
            );
            assert_eq!(
                schema["properties"]["annotation"]["default"],
                serde_json::json!({"format": "uint64"})
            );
            assert_eq!(
                schema["properties"]["annotation"]["examples"],
                serde_json::json!([{"format": "double"}])
            );
        }
    }

    // 【補足】マニフェストのツールが名前順に並び、契約バージョンと experimental フラグが期待どおりであること。
    // バージョンを上げ忘れた／ソートを壊した場合にここで気付ける。
    #[test]
    fn manifest_is_sorted_and_versioned() {
        let manifest = manifest();
        let names: Vec<_> = manifest
            .tools
            .iter()
            .map(|tool| tool.name.as_str())
            .collect();
        let mut sorted = names.clone();
        sorted.sort_unstable();
        assert_eq!(names, sorted);
        assert_eq!(manifest.contract_version, "0.7.0");
        assert!(manifest.experimental);
    }

    // 【補足】ACTION_RESULT_TOOLS の全ツールが、新しい ActionResult 形式（effect/route）を受け付け、
    // 旧形式（path/verified）を拒否することを検証する。旧形式の結果が紛れ込むのを防ぐ。
    #[test]
    fn every_action_result_tool_uses_the_closed_runtime_validator() {
        let valid = serde_json::json!({
            "effect": "unverifiable",
            "route": "synthetic_events"
        });
        let legacy = serde_json::json!({
            "path": "ax",
            "verified": true
        });

        for name in ACTION_RESULT_TOOLS {
            assert_eq!(
                validate_success_output(name, valid.clone()),
                Ok(true),
                "{name} must accept the shared ActionResult"
            );
            assert!(
                validate_success_output(name, legacy.clone()).is_err(),
                "{name} must reject a legacy action payload"
            );
        }
    }

    // 【補足】verify_state（画面状態の検証ツール）が読み取り専用・非破壊の PortableSubset 契約で、
    // 必須入力と入れ子の expect スキーマが正しく生成されていることを確認する。
    #[test]
    fn verify_state_is_a_portable_read_only_contract() {
        let contract = tool_contract("verify_state").expect("verify_state contract");
        assert_eq!(contract.schema_mode, SchemaMode::PortableSubset);
        assert!(contract.annotations.read_only);
        assert!(!contract.annotations.destructive);
        assert!(contract
            .capabilities
            .iter()
            .any(|capability| capability == "state.verify"));
        assert_eq!(
            contract.input_schema["required"],
            serde_json::json!(["pid", "window_id", "expect"])
        );
        assert_eq!(
            contract.input_schema["properties"]["expect"]["items"]["properties"]["element"]
                ["properties"]["exists"]["type"],
            serde_json::json!("boolean")
        );
    }

    // 【補足】複数回の呼び出しにまたがる操作系ツールの session 引数の説明文が、共通定数
    // MULTI_CALL_SESSION_DESCRIPTION と一致することを検証する（空白の違いは正規化して比較）。
    // verify_state は共通文の後に「キャプチャ方式や認可は選ばない」旨の追記があることも確認する。
    #[test]
    fn portable_action_sessions_explain_named_multi_call_runs() {
        for name in [
            "click",
            "clipboard_read",
            "clipboard_write",
            "drag",
            "get_cursor_position",
            "get_desktop_state",
            "get_screen_size",
            "hotkey",
            "invoke_menu",
            "move_cursor",
            "press_key",
            "scroll",
            "set_window_frame",
            "type_text",
        ] {
            let contract = tool_contract(name).expect("portable action contract");
            let description = contract.input_schema["properties"]["session"]["description"]
                .as_str()
                .expect("portable session description")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            assert_eq!(description, MULTI_CALL_SESSION_DESCRIPTION, "{name}");
        }

        let verify = tool_contract("verify_state").expect("verify_state contract");
        let description = verify.input_schema["properties"]["session"]["description"]
            .as_str()
            .expect("verify_state session description")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        assert!(description.starts_with(MULTI_CALL_SESSION_DESCRIPTION));
        assert!(description.contains("never selects capture modality or authorization"));
    }

    // 【補足】すべての契約に対応 OS が 1 つ以上あり、成功時の出力スキーマが定義されていること。
    #[test]
    fn every_contract_has_success_schema_and_platforms() {
        for tool in manifest().tools {
            assert!(!tool.platforms.is_empty(), "{} has no platform", tool.name);
            assert!(
                tool.success_output_schema.is_some(),
                "{} has no success output schema",
                tool.name
            );
        }
    }

    // 【補足】デスクトップ系ツールは実行時スキーマより狭い PortableSubset として明示されていること。
    #[test]
    fn desktop_contracts_are_explicit_portable_subsets() {
        for name in [
            "click",
            "drag",
            "get_cursor_position",
            "get_desktop_state",
            "get_screen_size",
            "hotkey",
            "invoke_menu",
            "move_cursor",
            "press_key",
            "scroll",
            "set_window_frame",
            "type_text",
        ] {
            assert_eq!(
                tool_contract(name).expect("desktop contract").schema_mode,
                SchemaMode::PortableSubset,
                "{name}"
            );
        }
    }

    // 【補足】paste / select_text は macOS 専用の正規（CanonicalRuntime）契約で、pid/window_id が 1 以上、
    // delivery_mode を持たないこと、既定値（format=text、selection=text）と未知の値の拒否を検証する。
    #[test]
    fn text_operations_are_exact_mac_only_actions() {
        for name in ["paste", "select_text"] {
            let contract = tool_contract(name).unwrap();
            assert_eq!(contract.platforms, vec![Platform::Macos]);
            assert_eq!(contract.schema_mode, SchemaMode::CanonicalRuntime);
            assert!(!contract.annotations.read_only);
            assert!(is_action_result_tool(name));
            assert_eq!(contract.input_schema["properties"]["pid"]["minimum"], 1);
            assert_eq!(
                contract.input_schema["properties"]["window_id"]["minimum"],
                1
            );
            assert!(contract.input_schema["properties"]
                .get("delivery_mode")
                .is_none());
        }
        let paste: PasteInput =
            serde_json::from_value(serde_json::json!({"pid":1,"window_id":2,"text":"hello"}))
                .unwrap();
        assert_eq!(paste.format, PasteFormat::Text);
        assert_eq!(paste.app_context, None);
        let select: SelectTextInput = serde_json::from_value(
            serde_json::json!({"pid":1,"window_id":2,"element_token":"token","text":"hello"}),
        )
        .unwrap();
        assert_eq!(select.selection, TextSelection::Text);
        assert!(serde_json::from_value::<PasteInput>(
            serde_json::json!({"pid":1,"window_id":2,"text":"hello","format":"rtf"})
        )
        .is_err());
        assert!(serde_json::from_value::<SelectTextInput>(serde_json::json!({"pid":1,"window_id":2,"element_token":"token","text":"hello","selection":"all"})).is_err());
    }

    // 【補足】set_window_frame の必須項目と、pid/window_id/幅/高さが正の値に制限されていること、
    // カーソル演出の分類が App であることを検証する。
    #[test]
    fn set_window_frame_is_exact_targeted_and_positive_sized() {
        let contract = tool_contract("set_window_frame").expect("set_window_frame contract");
        assert_eq!(
            contract.input_schema["required"],
            serde_json::json!(["pid", "window_id", "x", "y", "width", "height"])
        );
        assert_eq!(
            contract.input_schema["properties"]["pid"]["minimum"],
            serde_json::json!(1)
        );
        assert_eq!(
            contract.input_schema["properties"]["window_id"]["minimum"],
            serde_json::json!(1)
        );
        assert_eq!(
            contract.input_schema["properties"]["width"]["minimum"],
            serde_json::json!(1)
        );
        assert_eq!(
            contract.input_schema["properties"]["height"]["minimum"],
            serde_json::json!(1)
        );
        assert_eq!(
            contract.cursor_semantics.expect("cursor semantics").action,
            CursorAction::App
        );
    }

    // 【補足】invoke_menu（メニュー項目の実行）のパスが 1〜16 要素の空でない文字列配列であること、
    // 機能トークンが期待どおりであることを検証する。
    #[test]
    fn invoke_menu_requires_an_exact_nonempty_bounded_path() {
        let contract = tool_contract("invoke_menu").expect("invoke_menu contract");
        assert_eq!(
            contract.input_schema["required"],
            serde_json::json!(["pid", "window_id", "path"])
        );
        let path = &contract.input_schema["properties"]["path"];
        assert_eq!(path["minItems"], serde_json::json!(1));
        assert_eq!(path["maxItems"], serde_json::json!(16));
        assert_eq!(path["items"]["minLength"], serde_json::json!(1));
        assert_eq!(
            contract.cursor_semantics.expect("cursor semantics").action,
            CursorAction::App
        );
        assert_eq!(
            contract.capabilities,
            vec!["menu.path.invoke", "accessibility.menu.native"]
        );
    }

    // 【補足】list_windows はマニフェストには無いが実行時スキーマはあり、z_index が整数または null で
    // 「大きいほど手前」という説明を持つこと、プラットフォーム固有の追加フィールドを許すことを検証する。
    #[test]
    fn list_windows_defines_nullable_higher_is_frontmost_z_index() {
        assert!(tool_contract("list_windows").is_none());
        let schema = tool_success_output_schema("list_windows").expect("runtime schema");
        let z_index = &schema["properties"]["windows"]["items"]["properties"]["z_index"];
        assert_eq!(z_index["type"], serde_json::json!(["integer", "null"]));
        let description = z_index["description"].as_str().expect("description");
        assert!(description.contains("Higher values are closer to the front"));
        assert!(description.contains("must not infer an order"));

        assert_eq!(
            validate_success_output(
                "list_windows",
                serde_json::json!({
                    "windows": [
                        {"z_index": 4, "platform_field": true},
                        {"z_index": null}
                    ],
                    "current_space_id": null
                }),
            ),
            Ok(true)
        );
        assert!(validate_success_output(
            "list_windows",
            serde_json::json!({"windows": [{"z_index": "unknown"}]}),
        )
        .is_err());
    }

    // 【補足】デスクトップ操作系ツールの成功スキーマが、追加プロパティを許さない共通 ActionResult と同一であること。
    #[test]
    fn desktop_action_contracts_share_the_strict_action_result() {
        let expected = ActionResult::output_schema();
        for name in [
            "click",
            "drag",
            "hotkey",
            "move_cursor",
            "press_key",
            "scroll",
            "type_text",
        ] {
            let contract = tool_contract(name).expect("desktop action contract");
            assert_eq!(
                contract.success_output_schema,
                Some(expected.clone()),
                "{name}"
            );
            assert_eq!(
                contract.success_output_schema.as_ref().expect("schema")["additionalProperties"],
                false,
                "{name}"
            );
        }
    }

    // 【補足】start_session の成功スキーマで、型付きフィールドがすべて required になっていること
    // （省略可能に見えてしまうと SDK 生成時に Optional 型になり使い勝手が変わるため）。
    #[test]
    fn session_success_schemas_require_every_typed_field() {
        let start = tool_contract("start_session").expect("start_session contract");
        let success_schema = start.success_output_schema.expect("success schema");
        let required = success_schema["required"]
            .as_array()
            .expect("required array")
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>();
        assert_eq!(
            required,
            [
                "session",
                "capture_scope",
                "effective_scope",
                "desktop_unlocked",
                "escalation_reason",
                "escalation_detail",
                "active",
                "revived",
            ]
        );
    }

    // 【補足】型付き出力は未知の追加フィールド（例: backend）を許容しつつ、共通フィールドの型違い
    // （width が文字列など）や矛盾（end_session なのに active=true）は拒否することを検証する。
    #[test]
    fn typed_success_outputs_accept_extensions_and_reject_wrong_common_fields() {
        assert_eq!(
            validate_success_output(
                "get_screen_size",
                serde_json::json!({
                    "width": 1512,
                    "height": 982,
                    "scale_factor": 2,
                    "backend": "core_graphics"
                }),
            ),
            Ok(true)
        );
        assert!(validate_success_output(
            "get_screen_size",
            serde_json::json!({
                "width": "1512",
                "height": 982,
                "scale_factor": 2
            }),
        )
        .is_err());
        assert!(validate_success_output(
            "end_session",
            serde_json::json!({"session": "run", "active": true}),
        )
        .is_err());
    }

    // 【補足】公開されている全ツールに実際の型付き検証関数が設定されていること
    // （既定の「何でも OK」検証のままだと配列 [] も通ってしまうので、それを検出する）。
    #[test]
    fn every_published_tool_has_a_live_typed_output_validator() {
        for contract in manifest().tools {
            let invalid = serde_json::json!([]);
            assert!(
                validate_success_output(&contract.name, invalid).is_err(),
                "{} has no typed output validator",
                contract.name
            );
        }
    }
}
