//! Per-call target normalization for lifecycle-independent capture modality.
//!
//! キャプチャ方式をライフサイクルに依存せず選べるよう、呼び出しごとに対象を正規化する。
//!
//! 【補足】このファイルの役割: マウス・キーボード系ツールの引数に含まれる新形式の
//! `target`（`{"kind":"window","pid":..,"window_id":..}` または
//! `{"kind":"desktop","display_id":"primary"}`）を検証し、プラットフォーム実装が
//! 理解する旧形式のフラットなフィールド（`scope` / `pid` / `window_id`）へ書き換える。
//! 呼び出し元: tool.rs のツール実行（認可の直前）で normalize_action_target()、
//! tool.rs のスキーマ生成で supports_typed_target()。曖昧・不正な指定はすべて
//! エラーにする（fail closed: 迷ったら実行しない）。

use crate::protocol::ToolResult;
use serde_json::{json, Value};

// 【補足】per-call target（呼び出しごとの対象指定）を受け付けるツールの一覧。
// ここに無いツールに target を渡すとエラーになる。
const TARGETED_TOOLS: &[&str] = &[
    "move_cursor",
    "click",
    "drag",
    "scroll",
    "type_text",
    "press_key",
    "hotkey",
];

pub fn supports_typed_target(tool_name: &str) -> bool {
    TARGETED_TOOLS.contains(&tool_name)
}

// 【補足】target 不正時のエラー結果を作る。構造化データに固定コード
// "invalid_action_target" を付け、呼び出し側（エージェント）が機械的に判別できるようにする。
// `impl Into<String>` は「String に変換できる任意の型」を受け取る書き方（&str も String も渡せる）。
fn invalid_target(message: impl Into<String>) -> ToolResult {
    ToolResult::error(message.into()).with_structured(json!({
        "code": "invalid_action_target",
    }))
}

/// Normalize the generated tagged union into the legacy flat fields consumed
/// by the current thin platform adapters. This runs once at the canonical
/// dispatch boundary before authorization, so policy/resource checks and the
/// platform worker see the same exact target.
///
/// 生成されたタグ付き共用体を、現在の薄いプラットフォームアダプターが
/// 受け取る従来のフラットなフィールドに変換する。共通の
/// ディスパッチ境界で認可前に一度だけ実行するため、ポリシー・リソースの
/// 検査とプラットフォームワーカーが同一の対象を見る。
///
/// 【補足】処理の流れ:
/// 1. args が JSON オブジェクトでなければ何もしない（別の層で検証される）。
/// 2. `target` が無い場合（旧形式）: `scope:"desktop"` と pid/window_id の同時指定だけを
///    矛盾としてエラーにし、それ以外はそのまま通す。
/// 3. `target` がある場合: 対象外ツール、旧フィールドとの併用、オブジェクト以外はエラー。
/// 4. kind ごとに検証して旧形式へ展開する。
///    - window: pid は 1〜u32::MAX、window_id は正数、余分なキー禁止（len()==3）。
///    - desktop: display_id は現状 "primary" のみ対応、余分なキー禁止（len()==2）。
/// 戻り値の `Result<(), ToolResult>` は成功時は値なし、失敗時はそのまま返せるエラー結果
/// （Java の例外の代わりに戻り値でエラーを表す Rust の流儀）。`args` は `&mut` なので
/// 呼び出し元の引数がその場で書き換わる。`let Some(x) = .. else { return ..; }` は
/// 「取り出せなければ早期 return」する let-else 構文。
pub fn normalize_action_target(tool_name: &str, args: &mut Value) -> Result<(), ToolResult> {
    let Some(object) = args.as_object_mut() else {
        return Ok(());
    };
    let Some(target) = object.remove("target") else {
        if object.get("scope").and_then(Value::as_str) == Some("desktop")
            && (object.contains_key("pid") || object.contains_key("window_id"))
        {
            return Err(invalid_target(
                "desktop scope cannot be combined with pid or window_id",
            ));
        }
        return Ok(());
    };
    if !supports_typed_target(tool_name) {
        return Err(invalid_target(format!(
            "{tool_name} does not accept a per-call target"
        )));
    }
    if object.contains_key("scope")
        || object.contains_key("pid")
        || object.contains_key("window_id")
    {
        return Err(invalid_target(
            "target cannot be combined with legacy scope, pid, or window_id fields",
        ));
    }
    let Some(target) = target.as_object() else {
        return Err(invalid_target("target must be an object"));
    };
    match target.get("kind").and_then(Value::as_str) {
        Some("window") => {
            let pid = target
                .get("pid")
                .and_then(Value::as_u64)
                .filter(|pid| *pid > 0 && *pid <= u32::MAX as u64)
                .ok_or_else(|| invalid_target("window target requires a positive 32-bit pid"))?;
            let window_id = target
                .get("window_id")
                .and_then(Value::as_u64)
                .filter(|window_id| *window_id > 0)
                .ok_or_else(|| invalid_target("window target requires a positive window_id"))?;
            if target.len() != 3 {
                return Err(invalid_target(
                    "window target accepts only kind, pid, and window_id",
                ));
            }
            object.insert("scope".into(), Value::String("window".into()));
            object.insert("pid".into(), Value::Number(pid.into()));
            object.insert("window_id".into(), Value::Number(window_id.into()));
        }
        Some("desktop") => {
            let display_id = target
                .get("display_id")
                .and_then(Value::as_str)
                .filter(|display_id| !display_id.is_empty())
                .ok_or_else(|| invalid_target("desktop target requires display_id"))?;
            if target.len() != 2 {
                return Err(invalid_target(
                    "desktop target accepts only kind and display_id",
                ));
            }
            if display_id != "primary" {
                return Err(invalid_target(
                    "this release supports only display_id='primary'",
                ));
            }
            object.insert("scope".into(), Value::String("desktop".into()));
        }
        Some(_) => return Err(invalid_target("target.kind must be window or desktop")),
        None => return Err(invalid_target("target.kind is required")),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】正しい window / desktop の target が、旧形式の一意な形
    // （scope + pid + window_id、または scope=desktop のみ）に変換され、target キーが
    // 取り除かれることを検証する。
    #[test]
    fn exact_targets_normalize_to_one_unambiguous_legacy_shape() {
        let mut window = json!({
            "x": 1,
            "y": 2,
            "target": {"kind": "window", "pid": 7, "window_id": 9}
        });
        normalize_action_target("click", &mut window).unwrap();
        assert_eq!(window["scope"], "window");
        assert_eq!(window["pid"], 7);
        assert_eq!(window["window_id"], 9);
        assert!(window.get("target").is_none());

        let mut desktop = json!({
            "x": 1,
            "y": 2,
            "target": {"kind": "desktop", "display_id": "primary"}
        });
        normalize_action_target("click", &mut desktop).unwrap();
        assert_eq!(desktop["scope"], "desktop");
        assert!(desktop.get("pid").is_none());
    }

    // 【補足】曖昧・未対応の指定（target と旧 scope の併用、desktop と pid の併用、
    // primary 以外のディスプレイ、window_id=0）がすべてエラーになる（fail closed）ことを検証する。
    // 誤った対象への入力送信を防ぐための安全性テスト。
    #[test]
    fn ambiguous_or_unsupported_targets_fail_closed() {
        for mut args in [
            json!({
                "scope": "desktop",
                "target": {"kind": "desktop", "display_id": "primary"}
            }),
            json!({"scope": "desktop", "pid": 7}),
            json!({"target": {"kind": "desktop", "display_id": "secondary"}}),
            json!({"target": {"kind": "window", "pid": 7, "window_id": 0}}),
        ] {
            assert!(normalize_action_target("click", &mut args).is_err());
        }
    }
}
