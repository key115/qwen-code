// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

// 【補足】このファイルの役割: セッション（session）系 MCP ツール 6 種
// （start_session / escalate_session / get_session / list_sessions /
// get_session_state / end_session）の「契約（ToolContract）」を定義する。
// 契約とはツール名・説明文・対応 OS・能力（capability）ラベル・注釈（annotations）・
// 入出力 JSON Schema をまとめたもので、Java でいえばインターフェース定義＋仕様書に近い。
// lib.rs の manifest() が contracts() を呼び、desktop / cursor_tools / verification の
// 契約と合わせてツール一覧（マニフェスト）を作る。説明文（description）は LLM エージェントが
// ツールを選ぶときに読む文言なので、テストで重要なフレーズが含まれることを固定している。

use crate::{
    CursorAction, CursorSemantics, EndSessionInput, EndSessionOutput, EscalateSessionInput,
    GetSessionInput, GetSessionStateInput, ListSessionsInput, ListSessionsOutput, Platform,
    SchemaMode, SessionOutput, SessionStateOutput, StartSessionInput, StartSessionOutput,
    ToolAnnotations, ToolContract, ToolInput, ToolOutput,
};

// 【補足】セッション系ツールは OS に依存しないので、全プラットフォーム共通で公開する。
const ALL_PLATFORMS: [Platform; 3] = [Platform::Macos, Platform::Windows, Platform::Linux];

// 【補足】このファイルが定義する全セッションツールの契約を返す。
// lib.rs の manifest() から呼ばれ、最終的に名前順ソートされてツール一覧に載る。
pub fn contracts() -> Vec<ToolContract> {
    vec![start(), escalate(), get(), list(), get_state(), end()]
}

// 【補足】契約を組み立てる共通ヘルパー。型パラメータ I（入力型）と O（出力型）は
// Java のジェネリクスに相当し、トレイト境界 `I: ToolInput` は「I は ToolInput を実装する型」
// という制約（Java の `<I extends ToolInput>` に近い）。入力型から入力スキーマ、出力型から
// 成功時出力スキーマと出力検証関数（validate_typed_output::<O>）を自動導出する。
// 1. assert_eq! で「name と入力型に紐づくツール名（I::TOOL_NAME）」が一致するか確認する。
//    型の取り違え（別ツールの入力型を渡す）を起動時に panic で検出するためのガード。
// 2. スキーマモードは CanonicalRuntime、カーソル動作は System（ユーザー操作ではなく
//    システム操作扱い）に固定する。
fn contract<I: ToolInput, O: ToolOutput>(
    name: &str,
    description: &str,
    capabilities: &[&str],
    annotations: ToolAnnotations,
) -> ToolContract {
    assert_eq!(name, I::TOOL_NAME, "typed input is bound to the wrong tool");
    ToolContract {
        name: name.into(),
        description: description.into(),
        platforms: ALL_PLATFORMS.to_vec(),
        aliases: Vec::new(),
        capabilities: capabilities.iter().map(|value| (*value).into()).collect(),
        annotations,
        schema_mode: SchemaMode::CanonicalRuntime,
        cursor_semantics: Some(CursorSemantics::new(CursorAction::System)),
        input_schema: I::input_schema(),
        success_output_schema: Some(O::output_schema()),
        output_validator: crate::validate_typed_output::<O>,
    }
}

// 【補足】start_session: セッションを作成または既存のものを返す（冪等 idempotent）。
// 通常のアクションでも名前付きセッションが自動生成されるため、このツールは任意。
// 主な用途は「開始前にカーソルテーマを設定する」「終了済みの公開名を復活させる」こと。
fn start() -> ToolContract {
    contract::<StartSessionInput, StartSessionOutput>(
        "start_session",
        "Optionally create or return a lifecycle session before acting. For multi-call work, prefer a short public `session` label and repeat it on every call that accepts it; an omitted value uses the authenticated transport lease's implicit session instead. This tool is optional because an ordinary action can create or reuse a named run directly. Use it to set the initial cursor theme before acting or to revive a public name after it has ended; ordinary actions never revive ended names. `capture_scope` is deprecated compatibility input; new callers select window or desktop modality per action. Idempotent.",
        &["session.lifecycle.start", "session.capture_scope"],
        ToolAnnotations {
            read_only: false,
            destructive: false,
            idempotent: true,
            open_world: false,
        },
    )
}

// 【補足】escalate_session: 旧来の capture_scope（キャプチャ範囲）方式向けの互換ツール（非推奨）。
// 新しい呼び出し側はアクションごとに window / desktop を指定する（action_target.rs 参照）。
// 状態を変えるが同じ呼び出しを繰り返すと結果が変わりうるため idempotent: false。
fn escalate() -> ToolContract {
    contract::<EscalateSessionInput, SessionStateOutput>(
        "escalate_session",
        "Deprecated compatibility tool for legacy capture-scope sessions. New callers select window or desktop modality on each action. No deescalate_session tool exists.",
        &["session.capture_scope.escalate"],
        ToolAnnotations {
            read_only: false,
            destructive: false,
            idempotent: false,
            open_world: false,
        },
    )
}

// 【補足】get_session_state: 旧セッションのキャプチャポリシーを読む互換エイリアス（非推奨）。
fn get_state() -> ToolContract {
    contract::<GetSessionStateInput, SessionStateOutput>(
        "get_session_state",
        "Deprecated compatibility alias that reads a live legacy session's capture policy. Use get_session for lifecycle state.",
        &["session.capture_scope.read"],
        ToolAnnotations {
            read_only: true,
            destructive: false,
            idempotent: true,
            open_world: false,
        },
    )
}

// 【補足】get_session: 1 セッションのライフサイクル・カーソル・録画・アイドル状態を読む。
// 「content-free」は画面内容などの中身を含まず状態情報だけ返すという意味。
fn get() -> ToolContract {
    contract::<GetSessionInput, SessionOutput>(
        "get_session",
        "Read content-free lifecycle, cursor, recording, and idle status for one session visible to this authenticated transport. Omit `session` to inspect its implicit session.",
        &["session.lifecycle.read"],
        ToolAnnotations {
            read_only: true,
            destructive: false,
            idempotent: true,
            open_world: false,
        },
    )
}

// 【補足】list_sessions: 認証済みトランスポートのリース（lease、接続単位の所有権）に
// 紐づくセッションだけを列挙する。他の呼び出し元のセッションは見えない（情報漏えい防止）。
fn list() -> ToolContract {
    contract::<ListSessionsInput, ListSessionsOutput>(
        "list_sessions",
        "List content-free lifecycle summaries attached to this authenticated transport lease. It does not enumerate other callers' sessions.",
        &["session.lifecycle.list"],
        ToolAnnotations {
            read_only: true,
            destructive: false,
            idempotent: true,
            open_world: false,
        },
    )
}

// 【補足】end_session: セッションを終了し、カーソル・録画・設定などの後始末フックを
// ちょうど 1 回だけ実行する。終了は取り消せないので destructive: true、
// 二重に呼んでも安全なので idempotent: true。
fn end() -> ToolContract {
    contract::<EndSessionInput, EndSessionOutput>(
        "end_session",
        "End one visible lifecycle session and run its cursor, recording, configuration, and other cleanup hooks exactly once. Omit `session` to end the authenticated transport's implicit session. Idempotent.",
        &["session.lifecycle.end"],
        ToolAnnotations {
            read_only: false,
            destructive: true,
            idempotent: true,
            open_world: false,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】start_session の説明文に、LLM へ伝えたい運用ルール（短い公開ラベルを
    // 毎回付ける／省略時は暗黙セッション／終了済み名の復活は start_session だけ）が
    // 含まれていることを検証する。説明文の改稿で重要な指示が消える退行を防ぐ。
    #[test]
    fn start_description_explains_direct_naming_and_explicit_revival() {
        let description = start().description;
        assert!(description.contains("prefer a short public `session` label"));
        assert!(description.contains("repeat it on every call that accepts it"));
        assert!(description.contains("omitted value uses the authenticated transport"));
        assert!(description.contains("revive a public name after it has ended"));
        assert!(description.contains("ordinary actions never revive ended names"));
    }
}
