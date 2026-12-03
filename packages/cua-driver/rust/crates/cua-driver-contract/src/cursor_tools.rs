// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

// 【補足】このファイルの役割: エージェントカーソル（AI が操作中であることを画面上に示す仮想カーソル）を
// 設定・参照する 4 つの MCP ツールの契約を定義する。
// - set_agent_cursor_enabled / set_agent_cursor_motion / set_agent_cursor_theme / get_agent_cursor_state
// - lib.rs の manifest() から cursor_tools::contracts() として呼ばれ、マニフェストに追加される。
// - 入力・出力の型は inputs.rs / outputs.rs で定義され、ここではそれらをツール名・説明・機能トークンと結び付ける。
use crate::{
    GetAgentCursorStateInput, GetAgentCursorStateOutput, Platform, SchemaMode,
    SetAgentCursorEnabledInput, SetAgentCursorEnabledOutput, SetAgentCursorMotionInput,
    SetAgentCursorMotionOutput, SetAgentCursorThemeInput, SetAgentCursorThemeOutput,
    ToolAnnotations, ToolContract, ToolInput, ToolOutput,
};

// 【補足】カーソル系ツールはどの OS でも同じ契約で提供されるので、3 OS すべてを対応プラットフォームにする。
const ALL_PLATFORMS: [Platform; 3] = [Platform::Macos, Platform::Windows, Platform::Linux];

// 【補足】4 ツールの契約一覧。引数は順に「ツール名」「説明（MCP の tools/list に出る英語文）」
// 「機能トークン」「読み取り専用か」。get_agent_cursor_state だけが読み取り専用（true）。
pub fn contracts() -> Vec<ToolContract> {
    vec![
        contract::<SetAgentCursorEnabledInput, SetAgentCursorEnabledOutput>(
            "set_agent_cursor_enabled",
            "Show or hide the agent cursor owned by a session.",
            &["agent_cursor.set_enabled"],
            false,
        ),
        contract::<SetAgentCursorMotionInput, SetAgentCursorMotionOutput>(
            "set_agent_cursor_motion",
            "Configure only movement physics and visibility timing for a session cursor.",
            &["agent_cursor.set_motion"],
            false,
        ),
        contract::<SetAgentCursorThemeInput, SetAgentCursorThemeOutput>(
            "set_agent_cursor_theme",
            "Select an already-installed cursor theme for a session.",
            &["agent_cursor.set_theme"],
            false,
        ),
        contract::<GetAgentCursorStateInput, GetAgentCursorStateOutput>(
            "get_agent_cursor_state",
            "Return the session cursor's theme, semantic playback, position, visibility, and motion.",
            &["agent_cursor.state"],
            true,
        ),
    ]
}

// 【補足】ToolContract を組み立てる共通ヘルパー。ジェネリクス `<I: ToolInput, O: ToolOutput>` で
// 入力型と出力型を受け取り、型から JSON Schema と出力検証関数を生成する（Java の Class<T> を渡す代わりに型引数で渡すイメージ）。
// - assert_eq!: 入力型が宣言するツール名（I::TOOL_NAME）と name が一致しない場合は panic。
//   型とツール名の取り違えをテスト時・生成時に即座に検出するため。
// - annotations: どのツールも破壊的でなく、冪等（同じ設定を繰り返しても結果は同じ）で、外部世界にはアクセスしない。
// - schema_mode は CanonicalRuntime（この入力スキーマが実行時スキーマそのもの）。
// - cursor_semantics: None（カーソル設定ツール自体はカーソル演出の対象にしない）。
fn contract<I: ToolInput, O: ToolOutput>(
    name: &str,
    description: &str,
    capabilities: &[&str],
    read_only: bool,
) -> ToolContract {
    assert_eq!(name, I::TOOL_NAME, "typed input is bound to the wrong tool");
    ToolContract {
        name: name.into(),
        description: description.into(),
        platforms: ALL_PLATFORMS.to_vec(),
        aliases: Vec::new(),
        capabilities: capabilities.iter().map(|value| (*value).into()).collect(),
        annotations: ToolAnnotations {
            read_only,
            destructive: false,
            idempotent: true,
            open_world: false,
        },
        schema_mode: SchemaMode::CanonicalRuntime,
        cursor_semantics: None,
        input_schema: I::input_schema(),
        success_output_schema: Some(O::output_schema()),
        output_validator: crate::validate_typed_output::<O>,
    }
}
