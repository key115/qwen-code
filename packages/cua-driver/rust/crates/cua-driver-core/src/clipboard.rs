//! Cross-platform clipboard tools and platform backend seam.
//!
//! プラットフォーム共通のクリップボードツールと、OS 固有のバックエンドとの接続点。

// 【補足】このファイルの役割:
// AI エージェントが呼べる MCP ツール `clipboard_read` / `clipboard_write` を実装する。
// 実際の OS クリップボード操作は ClipboardBackend トレイト（Java のインターフェースに相当）
// に切り出し、OS ごとの実装（platform-macos/src/tools/clipboard.rs の MacosClipboard、
// platform-linux/src/clipboard.rs の LinuxClipboard、platform-windows/src/clipboard.rs の
// WindowsClipboard）を差し込む。各プラットフォームの tools 登録処理（tools/mod.rs や
// tools/impl_.rs）が register_clipboard_tools() を呼んでツールレジストリに登録する。
// クリップボードの中身は個人情報を含みうるため、結果に privacy_sensitive /
// content_redacted_from_telemetry を必ず付け、テレメトリーに内容を残さないことを示す。

use std::sync::Arc;

use async_trait::async_trait;
use cua_driver_contract::{
    ClipboardReadInput, ClipboardReadOutput, ClipboardWriteInput, ClipboardWriteOutput,
};
use serde_json::Value;

use crate::{
    protocol::ToolResult,
    tool::{Tool, ToolDef, ToolRegistry},
    tool_args::parse_typed_input,
};

// 【補足】OS 固有のクリップボード実装が満たすべきインターフェース。
// `Send + Sync` はスレッド間で受け渡し・共有してよいことを表す制約で、
// spawn_blocking の別スレッドから呼ぶために必要。エラーは String で返す。
// - available_formats: 現在クリップボードにあるデータ形式の一覧（例: "text/plain"）。
// - read_text: テキストを読む。テキストがなければ Ok(None)。
// - write_text / write_image / write_file_url: テキスト、画像ファイル、ファイル参照（URL）を書き込む。
//   画像とファイルは絶対パスで受け取る。
pub trait ClipboardBackend: Send + Sync {
    fn available_formats(&self) -> Result<Vec<String>, String>;
    fn read_text(&self) -> Result<Option<String>, String>;
    fn write_text(&self, text: String) -> Result<(), String>;
    fn write_image(&self, absolute_path: &str) -> Result<(), String>;
    fn write_file_url(&self, absolute_path: &str) -> Result<(), String>;
}

// 【補足】読み取り・書き込みの 2 ツールを登録する。Arc は参照カウント付きの共有ポインタで、
// 同じバックエンドを 2 つのツールで共有するために clone()（参照を増やすだけ）している。
pub fn register_clipboard_tools(registry: &mut ToolRegistry, backend: Arc<dyn ClipboardBackend>) {
    registry.register(Box::new(ClipboardReadTool {
        backend: backend.clone(),
    }));
    registry.register(Box::new(ClipboardWriteTool { backend }));
}

// 【補足】ツール名・説明・入出力スキーマは cua_driver_contract クレートで一元管理しており、
// そこから ToolDef を作る。契約が見つからないのはビルド構成の誤りなので panic で止める。
fn contract_def(name: &str) -> ToolDef {
    let contract = cua_driver_contract::tool_contract(name)
        .unwrap_or_else(|| panic!("missing {name} clipboard contract"));
    ToolDef::from_contract(&contract)
}

// 【補足】OS から得た形式一覧を並べ替えて重複を除く。OS によって順序や重複が
// 異なっても同じ結果になるようにするため。
fn normalize_types(mut types: Vec<String>) -> Vec<String> {
    types.sort();
    types.dedup();
    types
}

// 【補足】バックエンドが失敗したときのエラー結果を作る。人が読むメッセージには原因を含めるが、
// 構造化データ（structured content）には原因文字列を入れず、固定のコードと状態だけを返す
// （テストの unavailable_backend_returns_an_explicit_content_free_status で検証）。
fn unavailable(operation: &str, error: impl Into<String>) -> ToolResult {
    let message = error.into();
    ToolResult::error(format!("Clipboard {operation} is unavailable: {message}")).with_structured(
        serde_json::json!({
            "supported": false,
            "capability": format!("clipboard.{operation}"),
            "status": "unavailable",
            "error_code": "clipboard_unavailable",
            "privacy_sensitive": true,
            "content_redacted_from_telemetry": true,
        }),
    )
}

pub struct ClipboardReadTool {
    backend: Arc<dyn ClipboardBackend>,
}

// 【補足】ツール定義は初回の def() 呼び出し時に一度だけ作り、以後使い回す（遅延初期化）。
static READ_DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

#[async_trait]
impl Tool for ClipboardReadTool {
    fn def(&self) -> &ToolDef {
        READ_DEF.get_or_init(|| contract_def("clipboard_read"))
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        let input = match parse_typed_input::<ClipboardReadInput>("clipboard_read", args) {
            Ok(input) => input,
            Err(result) => return result,
        };
        // 【補足】OS のクリップボード API は同期（ブロッキング）呼び出しなので、
        // 非同期ランタイム tokio のワーカースレッドを止めないよう spawn_blocking で
        // 専用スレッドに逃がす。`?` はエラーなら即座にそのエラーを返す演算子。
        // 結果は二重の Result になる: 外側はスレッド自体の失敗（panic など）、内側はバックエンドの失敗。
        // include_text が false なら形式一覧だけを返し、中身は読まない。
        let backend = self.backend.clone();
        let result = tokio::task::spawn_blocking(move || {
            let types = normalize_types(backend.available_formats()?);
            let text = if input.include_text {
                backend.read_text()?
            } else {
                None
            };
            Ok::<_, String>((types, text))
        })
        .await;

        let (types, text) = match result {
            Ok(Ok(value)) => value,
            Ok(Err(error)) => return unavailable("read", error),
            Err(error) => return unavailable("read", format!("worker failed: {error}")),
        };
        let output = ClipboardReadOutput {
            supported: true,
            types,
            text,
            privacy_sensitive: true,
            content_redacted_from_telemetry: true,
        };
        ToolResult::text(format!(
            "Clipboard read succeeded ({} available type(s); text {}).",
            output.types.len(),
            if input.include_text {
                "requested"
            } else {
                "omitted"
            }
        ))
        .with_structured(serde_json::to_value(output).expect("clipboard output serializes"))
    }
}

pub struct ClipboardWriteTool {
    backend: Arc<dyn ClipboardBackend>,
}

static WRITE_DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

#[async_trait]
impl Tool for ClipboardWriteTool {
    fn def(&self) -> &ToolDef {
        WRITE_DEF.get_or_init(|| contract_def("clipboard_write"))
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        let input = match parse_typed_input::<ClipboardWriteInput>("clipboard_write", args) {
            Ok(input) => input,
            Err(result) => return result,
        };
        // 【補足】text / image_path / file_path のうち、ちょうど 1 つだけ指定されているかを数える
        // （bool を 0/1 に変換して合計）。0 個や 2 個以上は曖昧なのでエラーにする。
        let supplied = usize::from(input.text.is_some())
            + usize::from(input.image_path.is_some())
            + usize::from(input.file_path.is_some());
        if supplied != 1 {
            return ToolResult::error(
                "clipboard_write requires exactly one of text, image_path, or file_path",
            );
        }

        // 【補足】読み取りと同様に別スレッドで書き込み、書き込み後の形式一覧も取得して返す。
        // 【推測】応答文で「貼り付け前に types を確認せよ」と促すのは、OS によっては書き込んだ形式が
        // 期待どおりに載らないことがあり、エージェントが貼り付け前に確認できるようにするため。
        let backend = self.backend.clone();
        let result = tokio::task::spawn_blocking(move || {
            let written_type = if let Some(text) = input.text {
                backend.write_text(text)?;
                "text"
            } else if let Some(path) = input.image_path {
                backend.write_image(&path)?;
                "image"
            } else if let Some(path) = input.file_path {
                backend.write_file_url(&path)?;
                "file_url"
            } else {
                unreachable!("exactly one clipboard value was checked above")
            };
            let types = normalize_types(backend.available_formats()?);
            Ok::<_, String>((written_type, types))
        })
        .await;

        let (written_type, types) = match result {
            Ok(Ok(value)) => value,
            Ok(Err(error)) => return unavailable("write", error),
            Err(error) => return unavailable("write", format!("worker failed: {error}")),
        };
        let output = ClipboardWriteOutput {
            supported: true,
            written_type: written_type.into(),
            types,
            privacy_sensitive: true,
            content_redacted_from_telemetry: true,
        };
        ToolResult::text(format!(
            "Clipboard write succeeded as {written_type}; inspect structuredContent.types before paste."
        ))
        .with_structured(serde_json::to_value(output).expect("clipboard output serializes"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    // 【補足】テスト用の偽クリップボード。(形式, 値) を 1 組だけ保持するメモリ上の実装で、
    // 実 OS に触れずにツールの入出力を検証するために使う。available_formats は
    // わざと同じ形式を 2 回返し、normalize_types の重複除去を確認できるようにしている。
    #[derive(Default)]
    struct FakeClipboard {
        value: Mutex<Option<(String, String)>>,
    }

    // 【補足】常に失敗するバックエンド。ディスプレイがない環境などを模擬する。
    struct UnavailableClipboard;

    impl ClipboardBackend for UnavailableClipboard {
        fn available_formats(&self) -> Result<Vec<String>, String> {
            Err("no display clipboard provider".into())
        }

        fn read_text(&self) -> Result<Option<String>, String> {
            Err("no display clipboard provider".into())
        }

        fn write_text(&self, _text: String) -> Result<(), String> {
            Err("no display clipboard provider".into())
        }

        fn write_image(&self, _absolute_path: &str) -> Result<(), String> {
            Err("no display clipboard provider".into())
        }

        fn write_file_url(&self, _absolute_path: &str) -> Result<(), String> {
            Err("no display clipboard provider".into())
        }
    }

    impl ClipboardBackend for FakeClipboard {
        fn available_formats(&self) -> Result<Vec<String>, String> {
            Ok(self
                .value
                .lock()
                .unwrap()
                .as_ref()
                .map(|(kind, _)| vec![kind.clone(), kind.clone()])
                .unwrap_or_default())
        }

        fn read_text(&self) -> Result<Option<String>, String> {
            Ok(self
                .value
                .lock()
                .unwrap()
                .as_ref()
                .filter(|(kind, _)| kind == "text/plain")
                .map(|(_, value)| value.clone()))
        }

        fn write_text(&self, text: String) -> Result<(), String> {
            *self.value.lock().unwrap() = Some(("text/plain".into(), text));
            Ok(())
        }

        fn write_image(&self, absolute_path: &str) -> Result<(), String> {
            *self.value.lock().unwrap() = Some(("image/png".into(), absolute_path.into()));
            Ok(())
        }

        fn write_file_url(&self, absolute_path: &str) -> Result<(), String> {
            *self.value.lock().unwrap() = Some(("text/uri-list".into(), absolute_path.into()));
            Ok(())
        }
    }

    // 【補足】テキストを書いて読み戻すと同じ値が得られ、形式一覧が重複除去され、
    // プライバシー関連のフラグが付くことを検証する。
    #[tokio::test]
    async fn text_round_trip_returns_types_and_privacy_metadata() {
        let backend: Arc<dyn ClipboardBackend> = Arc::new(FakeClipboard::default());
        let write = ClipboardWriteTool {
            backend: backend.clone(),
        }
        .invoke(serde_json::json!({"text": "private value"}))
        .await;
        assert_ne!(write.is_error, Some(true));
        assert_eq!(
            write.structured_content.as_ref().unwrap()["types"],
            serde_json::json!(["text/plain"])
        );

        let read = ClipboardReadTool { backend }
            .invoke(serde_json::json!({"include_text": true}))
            .await;
        let output = read.structured_content.unwrap();
        assert_eq!(output["text"], "private value");
        assert_eq!(output["privacy_sensitive"], true);
        assert_eq!(output["content_redacted_from_telemetry"], true);
    }

    // 【補足】値の指定が 0 個・2 個のときにエラーになることを検証する。
    #[tokio::test]
    async fn write_requires_exactly_one_value() {
        for args in [
            serde_json::json!({}),
            serde_json::json!({"text": "x", "file_path": "/tmp/x"}),
        ] {
            let result = ClipboardWriteTool {
                backend: Arc::new(FakeClipboard::default()),
            }
            .invoke(args)
            .await;
            assert_eq!(result.is_error, Some(true));
        }
    }

    // 【補足】バックエンドが使えないとき、明示的な unavailable 状態を返し、
    // 構造化データにバックエンドのエラー文字列が漏れないことを検証する。
    #[tokio::test]
    async fn unavailable_backend_returns_an_explicit_content_free_status() {
        let result = ClipboardReadTool {
            backend: Arc::new(UnavailableClipboard),
        }
        .invoke(serde_json::json!({}))
        .await;
        assert_eq!(result.is_error, Some(true));
        let output = result.structured_content.unwrap();
        assert_eq!(output["supported"], false);
        assert_eq!(output["status"], "unavailable");
        assert_eq!(output["error_code"], "clipboard_unavailable");
        assert_eq!(output["content_redacted_from_telemetry"], true);
        assert!(output
            .to_string()
            .find("no display clipboard provider")
            .is_none());
    }
}
