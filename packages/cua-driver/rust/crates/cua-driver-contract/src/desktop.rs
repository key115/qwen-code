// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Cross-platform desktop-loop contracts.
//!
//! These schemas intentionally expose only the intersection accepted by the
//! macOS, Linux, and Windows backends. They generate safe client methods but
//! do not replace the richer platform-owned runtime schemas.
//!
//! 各プラットフォームで共通に使うデスクトップ操作ループの契約。
//!
//! このスキーマが公開するのは、macOS・Linux・Windows のすべてのバックエンドが
//! 受け付ける範囲だけである。ここから安全なクライアントメソッドを生成する。
//! 各プラットフォームが実行時に提供する、より広いスキーマは引き続き個別に管理する。

// 【補足】このファイルの役割: デスクトップ操作系 MCP ツール（画面取得、ウィンドウ状態、クリック、ドラッグ、
// スクロール、文字入力、キー操作、クリップボードなど 19 個）の契約を定義する。
// - contracts(): lib.rs の manifest() から呼ばれ、マニフェストに追加される。
// - 各ツールは下の contract::<入力型, 出力型>() ヘルパーで作り、原則 PortableSubset（3 OS 共通の狭いスキーマ）。
//   clipboard_read/clipboard_write/paste/select_text だけは CanonicalRuntime（実行時スキーマそのもの）に上書きしている。
// - list_windows はマニフェストに載せず、実行時専用のスキーマと検証関数だけをここで提供する（lib.rs から利用）。
// - 説明文（英語の文字列）は MCP の tools/list で LLM に見せる文面なので変更してはいけない。
use crate::{
    ActionResult, ClickInput, ClipboardReadInput, ClipboardReadOutput, ClipboardWriteInput,
    ClipboardWriteOutput, CursorAction, CursorPositionOutput, CursorSemantics, DesktopStateOutput,
    DragInput, GetCursorPositionInput, GetDesktopStateInput, GetScreenSizeInput,
    GetWindowStateInput, HotkeyInput, InvokeMenuInput, MoveCursorInput, PasteInput,
    PerformSecondaryActionInput, Platform, PressKeyInput, SchemaMode, ScreenSizeOutput,
    ScrollInput, SelectTextInput, SetValueInput, SetWindowFrameInput, ToolAnnotations,
    ToolContract, ToolInput, ToolOutput, TypeTextInput, WindowStateOutput,
};

const ALL_PLATFORMS: [Platform; 3] = [Platform::Macos, Platform::Windows, Platform::Linux];

pub fn contracts() -> Vec<ToolContract> {
    vec![
        get_desktop_state(),
        get_window_state(),
        get_screen_size(),
        get_cursor_position(),
        move_cursor(),
        set_window_frame(),
        invoke_menu(),
        click(),
        drag(),
        scroll(),
        set_value(),
        paste(),
        select_text(),
        perform_secondary_action(),
        clipboard_read(),
        clipboard_write(),
        type_text(),
        press_key(),
        hotkey(),
    ]
}

// 【補足】list_windows の z_index の説明文（LLM・クライアント向け）。訳: 「値が大きいほど手前にある。
// null は重なり順を観測できないことを意味し、呼び出し側は配列の並び順から順序を推測したり null を 0 とみなしたりしてはならない」。
const Z_INDEX_DESCRIPTION: &str = "Higher values are closer to the front. Null means the provider cannot observe stacking order; callers must not infer an order from array position or treat null as zero.";

// Keep this schema deliberately narrow: platform window records have additive
// fields and are still converging, while z_index has one portable meaning that
// consumers need in order to sort safely. This runtime schema intentionally
// stays outside the typed SDK manifest until that broader shape converges.
// このスキーマは対象を絞っている。各プラットフォームのウィンドウ情報は
// フィールドが追加され、共通化の途中だが、利用側が安全に並べ替えるの
// に必要な z_index の意味は共通である。全体の形式がそろうまで、
// この実行時スキーマは型付き SDK のマニフェストには含めない。
pub(crate) fn list_windows_success_output_schema() -> serde_json::Value {
    serde_json::json!({
            "type": "object",
            "properties": {
                "windows": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "z_index": {
                                "type": ["integer", "null"],
                                "description": Z_INDEX_DESCRIPTION
                            }
                        },
                        "required": ["z_index"],
                        "additionalProperties": true
                    }
                }
            },
            "required": ["windows"],
            "additionalProperties": true
    })
}

// 【補足】list_windows の成功結果を検証する（lib.rs の validate_success_output から呼ばれる）。
// windows が配列であり、各要素に z_index があって整数か null であることだけを確認し、他のフィールドは自由に許す。
// `?` で Err を即座に返し、format! の {index} はエラー位置（何番目のウィンドウか）を示す。
pub(crate) fn validate_list_windows_output(value: serde_json::Value) -> Result<(), String> {
    let windows = value
        .get("windows")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "windows must be an array".to_owned())?;
    for (index, window) in windows.iter().enumerate() {
        let z_index = window
            .get("z_index")
            .ok_or_else(|| format!("windows[{index}].z_index is required"))?;
        if !(z_index.is_null() || z_index.is_u64() || z_index.is_i64()) {
            return Err(format!(
                "windows[{index}].z_index must be an integer or null"
            ));
        }
    }
    Ok(())
}

// 【補足】クリップボードの読み取り。内容（平文テキスト）はプライバシー上機微なので、テレメトリに残さないと説明している。
// 同じ読み取りでも内容が変わりうるので idempotent: false。
fn clipboard_read() -> ToolContract {
    let mut contract = contract::<ClipboardReadInput, ClipboardReadOutput>(
        "clipboard_read",
        "List available system clipboard types and optionally return privacy-sensitive plain text. Clipboard content is never retained in telemetry.",
        &["clipboard.read", "clipboard.types"],
        ToolAnnotations {
            read_only: true,
            destructive: false,
            idempotent: false,
            open_world: false,
        },
        CursorAction::Observe,
    );
    contract.schema_mode = SchemaMode::CanonicalRuntime;
    contract
}

// 【補足】クリップボードへの書き込み（テキスト／画像ファイル／ファイル URL のいずれか 1 つ）。
// 既存のクリップボード内容を置き換えるので destructive: true。
fn clipboard_write() -> ToolContract {
    let mut contract = contract::<ClipboardWriteInput, ClipboardWriteOutput>(
        "clipboard_write",
        "Replace the system clipboard with exactly one value: plain text, an image from an absolute local path, or a file URL from an absolute local path. Returns the available types for read-back before paste.",
        &["clipboard.write", "clipboard.write.text", "clipboard.write.image", "clipboard.write.file_url", "clipboard.types"],
        ToolAnnotations {
            read_only: false,
            destructive: true,
            idempotent: true,
            open_world: false,
        },
        CursorAction::Text,
    );
    contract.schema_mode = SchemaMode::CanonicalRuntime;
    contract
}

// 【補足】ToolContract を組み立てる共通ヘルパー（cursor_tools.rs の同名関数とほぼ同じだが、
// こちらは注釈とカーソル演出の種別を呼び出し側が指定でき、schema_mode は PortableSubset が既定）。
// assert_eq! で入力型のツール名と name の一致を確認し、取り違えを防ぐ。
fn contract<I: ToolInput, O: ToolOutput>(
    name: &str,
    description: &str,
    capabilities: &[&str],
    annotations: ToolAnnotations,
    cursor_action: CursorAction,
) -> ToolContract {
    assert_eq!(name, I::TOOL_NAME, "typed input is bound to the wrong tool");
    ToolContract {
        name: name.into(),
        description: description.into(),
        platforms: ALL_PLATFORMS.to_vec(),
        aliases: Vec::new(),
        capabilities: capabilities.iter().map(|value| (*value).into()).collect(),
        annotations,
        schema_mode: SchemaMode::PortableSubset,
        cursor_semantics: Some(CursorSemantics::new(cursor_action)),
        input_schema: I::input_schema(),
        success_output_schema: Some(O::output_schema()),
        output_validator: crate::validate_typed_output::<O>,
    }
}

// 【補足】ここから下は各ツールの契約。引数は「ツール名」「説明（LLM 向けの英語文）」「機能トークン」
// 「MCP 注釈（read_only/destructive/idempotent/open_world）」「カーソル演出の種別」。
// 例: get_desktop_state はメイン画面全体をネイティブ解像度でキャプチャする読み取り専用ツール。
// 観測のたびに結果が変わるため idempotent は false。
fn get_desktop_state() -> ToolContract {
    contract::<GetDesktopStateInput, DesktopStateOutput>(
        "get_desktop_state",
        "Capture the complete primary display at native resolution for a desktop-scope GUI loop.",
        &["screen.capture", "screen.dimensions"],
        ToolAnnotations {
            read_only: true,
            destructive: false,
            idempotent: false,
            open_world: false,
        },
        CursorAction::Observe,
    )
}

// The window snapshot payload stays platform-owned (markdown + structured
// elements shapes are still converging), so this contract commits only the
// portable input projection and the versioned observation-revision envelope;
// the remaining output fields stay additive extensions — the same stance
// `list_windows` takes above.
// ウィンドウのスナップショットのペイロードはプラットフォームが
// 管理する。Markdown 表示と構造化要素の形式はまだ統一されていない。
// 上の `list_windows` と同じく、共通入力とバージョン付きの
// 観測リビジョンのエンベロープだけを契約に含め、
// 残りの出力フィールドは追加可能な拡張として扱う。
fn get_window_state() -> ToolContract {
    contract::<GetWindowStateInput, WindowStateOutput>(
        "get_window_state",
        "Walk one exact window's accessibility tree and return the actionable element snapshot, optionally as a versioned observation revision (`accessibility.observation_revision.v1`) diffed against a caller-supplied base.",
        &[
            "accessibility.window_state",
            "accessibility.tree",
            "accessibility.tree.structured",
            "accessibility.tree.bounded",
            "accessibility.element_tokens",
            "accessibility.observation_revision.v1",
            "screen.capture",
            "screen.capture.window",
        ],
        ToolAnnotations {
            read_only: true,
            destructive: false,
            idempotent: false,
            open_world: false,
        },
        CursorAction::Observe,
    )
}

fn get_screen_size() -> ToolContract {
    contract::<GetScreenSizeInput, ScreenSizeOutput>(
        "get_screen_size",
        "Return the primary display dimensions and scale factor in the platform's desktop coordinate space.",
        &["screen.dimensions"],
        ToolAnnotations {
            read_only: true,
            destructive: false,
            idempotent: true,
            open_world: false,
        },
        CursorAction::Observe,
    )
}

fn get_cursor_position() -> ToolContract {
    contract::<GetCursorPositionInput, CursorPositionOutput>(
        "get_cursor_position",
        "Return the OS cursor position when the platform can observe it.",
        &["screen.cursor.position"],
        ToolAnnotations {
            read_only: true,
            destructive: false,
            idempotent: true,
            open_world: false,
        },
        CursorAction::Observe,
    )
}

fn move_cursor() -> ToolContract {
    // 【補足】ここから下の操作系ツールの成功結果はすべて共通の ActionResult 型（outputs.rs）。
    // lib.rs の ACTION_RESULT_TOOLS と対応している。
    contract::<MoveCursorInput, ActionResult>(
        "move_cursor",
        "Move the real OS pointer in get_desktop_state coordinates.",
        &["agent_cursor.move", "input.pointer.move"],
        ToolAnnotations {
            read_only: false,
            destructive: false,
            idempotent: true,
            open_world: false,
        },
        CursorAction::Navigate,
    )
}

fn set_window_frame() -> ToolContract {
    contract::<SetWindowFrameInput, ActionResult>(
        "set_window_frame",
        "Set one exact top-level window's frame in the desktop-coordinate space reported by list_windows and verify the resulting geometry through an independent readback.",
        &["window.frame.set"],
        ToolAnnotations {
            read_only: false,
            destructive: false,
            idempotent: true,
            open_world: false,
        },
        CursorAction::App,
    )
}

// 【補足】メニューのパス（例: ["File", "Save As…"]）を 1 階層ずつ実際の UI と照合して最後の項目を実行する。
// 見つからない・曖昧・無効などの場合は安全側に失敗し、画面座標によるクリックへ代替しない（fail closed）。
fn invoke_menu() -> ToolContract {
    contract::<InvokeMenuInput, ActionResult>(
        "invoke_menu",
        "Resolve an exact application-menu path one live native level at a time and invoke its final item through accessibility APIs. Missing, ambiguous, disabled, or structurally mismatched segments fail closed; this tool never falls back to pixels.",
        &["menu.path.invoke", "accessibility.menu.native"],
        ToolAnnotations {
            read_only: false,
            destructive: true,
            idempotent: false,
            open_world: true,
        },
        CursorAction::App,
    )
}

fn click() -> ToolContract {
    contract::<ClickInput, ActionResult>(
        "click",
        "Click an absolute point in get_desktop_state coordinates without targeting a window.",
        &[
            "input.pointer.click",
            "input.pointer.click.left",
            "accessibility.element_tokens",
        ],
        ToolAnnotations {
            read_only: false,
            destructive: true,
            idempotent: false,
            open_world: true,
        },
        CursorAction::Click,
    )
}

fn drag() -> ToolContract {
    contract::<DragInput, ActionResult>(
        "drag",
        "Drag between two absolute points in get_desktop_state coordinates.",
        &["input.pointer.drag"],
        ToolAnnotations {
            read_only: false,
            destructive: true,
            idempotent: false,
            open_world: true,
        },
        CursorAction::Drag,
    )
}

fn scroll() -> ToolContract {
    contract::<ScrollInput, ActionResult>(
        "scroll",
        "Scroll at an absolute point in get_desktop_state coordinates.",
        &["input.pointer.scroll", "accessibility.element_tokens"],
        ToolAnnotations {
            read_only: false,
            destructive: false,
            idempotent: false,
            open_world: true,
        },
        CursorAction::Scroll,
    )
}

fn set_value() -> ToolContract {
    contract::<SetValueInput, ActionResult>(
        "set_value",
        "Set the value of the exact current accessibility element named by an opaque element token.",
        &["accessibility.value.set", "accessibility.element_tokens"],
        ToolAnnotations {
            read_only: false,
            destructive: true,
            idempotent: true,
            open_world: true,
        },
        CursorAction::Text,
    )
}

// 【補足】paste と select_text は macOS 専用。共通ヘルパーで作った後に platforms と schema_mode を上書きしている。
fn paste() -> ToolContract {
    let mut tool = contract::<PasteInput, ActionResult>(
        "paste",
        "Paste plain text, Markdown, or HTML into the exact app window, then restore the previous clipboard if no external change replaced it. macOS only.",
        &["input.keyboard.paste", "clipboard.read", "clipboard.write"],
        ToolAnnotations { read_only: false, destructive: true, idempotent: false, open_world: true },
        CursorAction::Text,
    );
    tool.platforms = vec![Platform::Macos];
    tool.schema_mode = SchemaMode::CanonicalRuntime;
    tool
}

fn select_text() -> ToolContract {
    let mut tool = contract::<SelectTextInput, ActionResult>(
        "select_text",
        "Select one unique text match in the exact accessibility element, optionally constrained by adjacent prefix/suffix, or place its caret before/after the match. macOS only.",
        &["accessibility.text.select", "accessibility.element_tokens"],
        ToolAnnotations { read_only: false, destructive: true, idempotent: true, open_world: true },
        CursorAction::Text,
    );
    tool.platforms = vec![Platform::Macos];
    tool.schema_mode = SchemaMode::CanonicalRuntime;
    tool
}

fn perform_secondary_action() -> ToolContract {
    contract::<PerformSecondaryActionInput, ActionResult>(
        "perform_secondary_action",
        "Perform one explicitly named action advertised by the exact current accessibility element. Missing, ambiguous, disabled, or stale actions fail closed without a pixel fallback.",
        &[
            "accessibility.action.secondary",
            "accessibility.element_tokens",
        ],
        ToolAnnotations {
            read_only: false,
            destructive: true,
            idempotent: false,
            open_world: true,
        },
        CursorAction::App,
    )
}

fn type_text() -> ToolContract {
    contract::<TypeTextInput, ActionResult>(
        "type_text",
        "Type text into the current foreground desktop application.",
        &[
            "input.keyboard.type",
            "input.keyboard.type.terminal_safe",
            "accessibility.element_tokens",
        ],
        ToolAnnotations {
            read_only: false,
            destructive: true,
            idempotent: false,
            open_world: true,
        },
        CursorAction::Text,
    )
}

fn press_key() -> ToolContract {
    contract::<PressKeyInput, ActionResult>(
        "press_key",
        "Press one key, with optional modifiers, in the foreground desktop application.",
        &["input.keyboard.press", "accessibility.element_tokens"],
        ToolAnnotations {
            read_only: false,
            destructive: true,
            idempotent: false,
            open_world: true,
        },
        CursorAction::Key,
    )
}

fn hotkey() -> ToolContract {
    contract::<HotkeyInput, ActionResult>(
        "hotkey",
        "Press a key chord in the foreground desktop application.",
        &["input.keyboard.hotkey", "accessibility.element_tokens"],
        ToolAnnotations {
            read_only: false,
            destructive: true,
            idempotent: false,
            open_world: true,
        },
        CursorAction::Key,
    )
}
