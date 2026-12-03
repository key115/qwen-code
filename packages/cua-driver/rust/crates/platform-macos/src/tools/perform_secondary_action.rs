use std::sync::Arc;

use async_trait::async_trait;
use cua_driver_core::{
    action_record::{
        ActionEffect, ActionEvidence, ActionExecutionRecord, ActionTransport, ActualDelivery,
        EvidenceKind, RequestedDelivery,
    },
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::{json, Value};

use crate::ax::bindings::{copy_action_names, kAXErrorSuccess, perform_action, AXUIElementRef};

use super::ToolState;

// 【補足】このファイルの役割: MCP ツール `perform_secondary_action` の macOS 実装。
// アクセシビリティ（AX: Accessibility API）ツリー上の要素に対して、その要素が「対応している」と
// 自己申告（advertise）している AX アクション（AXShowMenu, AXRaise, AXConfirm など）を名前指定で実行する。
// 通常のクリック（AXPress）以外の「副次的な操作」を行うためのツール。
// - 登録元: tools/mod.rs のツール一覧（PerformSecondaryActionTool::new）。
// - 要素の特定: element_token（get_window_state 等で得たトークン）→ BoundElementCache で AXUIElement を取得。
// - 安全方針: 要求されたアクションが申告されていなければ失敗させ（fail closed）、
//   AXPress やピクセル座標クリックへ勝手にフォールバックしない。誤操作を防ぐため。

// 【補足】ツール本体。共有状態 ToolState は現状使わないため `_state`（先頭 _ は未使用警告の抑止）として保持だけする。
pub struct PerformSecondaryActionTool {
    _state: Arc<ToolState>,
}

impl PerformSecondaryActionTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { _state: state }
    }
}

// 【補足】ツール定義（名前・説明・入力 JSON Schema・性質フラグ）。OnceLock で初回アクセス時に一度だけ生成し、
// 以後は同じ参照を返す（Java の遅延初期化シングルトンに相当）。
// destructive=true / idempotent=false: アプリの状態を変え得るため、MCP クライアントに「副作用あり」と伝える。
static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "perform_secondary_action".into(),
        description: "Perform an advertised AX action using its raw name or the alias shown in the accessibility tree. Unavailable actions fail closed and never fall back to AXPress or pixels.".into(),
        input_schema: json!({
            "type": "object",
            "required": ["pid", "element_token", "action"],
            "properties": {
                "pid": { "type": "integer", "minimum": 1 },
                "window_id": { "type": "integer", "minimum": 1 },
                "element_token": cua_driver_core::tool_schema::element_token_schema(),
                "action": { "type": "string", "minLength": 1 }
            },
            "additionalProperties": false
        }),
        read_only: false,
        destructive: true,
        idempotent: false,
        open_world: true,
    })
}

// 【補足】要素が申告しているアクション名一覧 `actions` から、利用者の指定 `requested` に一致するものを 1 つだけ選ぶ。
// 一致とみなす表記:
//   1. 生の名前そのもの（例: "AXShowMenu"）
//   2. 先頭の "AX" を除いた別名（alias。例: "ShowMenu"。アクセシビリティツリー表示で使われる形）
//   3. 別名を小文字化したもの（例: "showmenu", "cancel"。大文字だけの "CANCEL" は不一致）
//   4. 特例として "show_menu" → "AXShowMenu"
// 戻り値: 一致が 1 件なら Ok(生の名前)。空文字なら Err("empty")、0 件なら Err("missing")、
// 2 件以上なら Err("ambiguous")（どれを実行すべきか決められないため実行しない）。
fn resolve_advertised_action(actions: &[String], requested: &str) -> Result<String, &'static str> {
    if requested.is_empty() {
        return Err("empty");
    }
    let mut matches = actions.iter().filter(|action| {
        let alias = action.strip_prefix("AX").unwrap_or(action);
        action.as_str() == requested
            || alias == requested
            || alias.to_ascii_lowercase() == requested
            || (action.as_str() == "AXShowMenu" && requested == "show_menu")
    });
    let Some(action) = matches.next() else {
        return Err("missing");
    };
    if matches.next().is_some() {
        return Err("ambiguous");
    }
    Ok(action.clone())
}

// 【補足】実行結果の記録（ActionExecutionRecord）を作る。AX アクションは「成功」を返しても画面上で
// 本当に効果があったかまでは確認できないため effect は Unverifiable（検証不能）とし、
// 経路は MacosAxAction、配送はバックグラウンド（ウィンドウを前面に出さない）として記録する。
// 証拠（evidence）は「ネイティブ API が成功を返した」ことのみ。
fn action_record(action: &str) -> ActionExecutionRecord {
    ActionExecutionRecord::builder(
        ActionEffect::Unverifiable,
        ActionTransport::MacosAxAction,
        RequestedDelivery::Background,
    )
    .actual_delivery(ActualDelivery::Background)
    .evidence(ActionEvidence {
        kind: EvidenceKind::NativeApiResult,
        detail: format!("AX reported success for the exact advertised action {action}"),
    })
    .build()
    .expect("secondary AX action record is valid")
}

#[async_trait]
impl Tool for PerformSecondaryActionTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    // 【補足】ツール呼び出しの本体。処理の流れ:
    //   1. 引数 pid / action（空文字は不可）/ window_id / element_token を取り出す
    //   2. element_token を解決し、対象ウィンドウ ID と要素インデックスを得る（トークンが無効ならエラー）
    //   3. キャッシュから AXUIElement を取得（スナップショットが古くなっていれば stale_element_token エラー）
    //   4. gate_background_window_action（tools/mod.rs）でバックグラウンド操作の可否を判定し、許可リース（lease）を得る
    //   5. spawn_blocking で AX API（同期・ブロッキング呼び出し）を別スレッドで実行:
    //      申告アクション一覧を取得 → resolve_advertised_action で照合 → perform_action で実行
    //   6. 成功なら実行記録付きのテキスト結果、不一致なら申告アクション一覧を含むエラーを返す
    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        let pid = match args.require_i32("pid") {
            Ok(pid) => pid,
            Err(error) => return error,
        };
        let requested = match args.require_str("action") {
            Ok(action) if !action.is_empty() => action,
            Ok(_) => return ToolResult::error("action must not be empty"),
            Err(error) => return error,
        };
        let window_id = args.opt_u64("window_id").map(|value| value as u32);
        let token = args.opt_str("element_token");
        let resolved = match cua_driver_core::element_token::resolve_element_args(
            pid,
            None,
            token.as_deref(),
            None,
            window_id,
            "perform_secondary_action",
        ) {
            Ok(resolved) => resolved,
            Err(error) => return error,
        };
        let element_cache = crate::ax::cache::BoundElementCache::from_resolved(&resolved);
        let cua_driver_core::element_token::ResolvedElement::Element {
            window_id: Some(window_id),
            element_index,
            ..
        } = resolved
        else {
            return ToolResult::error("perform_secondary_action requires a current element_token")
                .with_structured(json!({ "code": "invalid_element_target" }));
        };
        let element = match element_cache.get_element_retained(pid, window_id, element_index) {
            Some(element) => element,
            None => {
                return ToolResult::error(
                    "element_token no longer resolves in the current AX snapshot",
                )
                .with_structured(json!({ "code": "stale_element_token" }))
            }
        };
        let element_ptr = element.as_ptr();
        // 【補足】`_lease` はこの関数の終わりまで保持される RAII ガード（Java の try-with-resources に近い）。
        // ドロップされるまでバックグラウンド操作の許可が有効。拒否されたらその理由をそのまま返す。
        let _lease = match super::gate_background_window_action(
            pid,
            window_id,
            Some(element_ptr),
            cua_driver_core::background_input::BackgroundAction::AxSemantic,
        )
        .await
        {
            Ok(lease) => lease,
            Err(refusal) => return refusal,
        };
        let requested_for_dispatch = requested.clone();
        // 【補足】AX API はブロッキングな C API のため、tokio の非同期ワーカーを塞がないよう専用スレッドで実行する。
        // unsafe は生ポインタ（AXUIElementRef）を FFI に渡すため。`?` で照合失敗時は (理由, 申告一覧) を Err で返す。
        // 結果の型は Result<Result<アクション名, (理由, 一覧)>, JoinError> の二重構造で、下の match で分岐する。
        let result = tokio::task::spawn_blocking(move || unsafe {
            let actions = copy_action_names(element_ptr as AXUIElementRef);
            let action = resolve_advertised_action(&actions, &requested_for_dispatch)
                .map_err(|reason| (reason, actions))?;
            let status = perform_action(element_ptr as AXUIElementRef, &action);
            (status == kAXErrorSuccess)
                .then_some(action)
                .ok_or(("native_failure", Vec::new()))
        })
        .await;
        match result {
            Ok(Ok(action)) => ToolResult::text(format!("Performed AX action {action}."))
                .with_structured(json!({
                    "effect": "unverifiable",
                    "route": "accessibility"
                }))
                .with_action_record(action_record(&action)),
            Ok(Err((reason, actions))) => ToolResult::error(format!(
                "secondary action '{requested}' was not performed ({reason}); advertised actions: {}",
                actions.join(", ")
            ))
            .with_structured(json!({ "code": "secondary_action_unavailable" })),
            Err(error) => ToolResult::error(format!("secondary action task failed: {error}")),
        }
    }
}

#[cfg(test)]
mod tests {
    // 【補足】テスト: resolve_advertised_action の照合規則と、実行記録が公開可能な形式になることを検証する。
    // 実機の AX API は使わず、申告アクション一覧を文字列ベクタで与えて純粋関数としてテストしている。
    use super::*;

    // 【補足】ツリー表示の別名（raise, showmenu, show_menu, confirm）と生の名前の両方で解決できること、
    // 申告されていない "press" は missing、"AXRaise" と "raise" のように同じ別名に 2 件当たると ambiguous になることを確認。
    #[test]
    fn tree_aliases_resolve_only_to_unambiguous_advertised_actions() {
        let actions = vec!["AXRaise".into(), "AXShowMenu".into(), "AXConfirm".into()];
        for (alias, raw) in [
            ("raise", "AXRaise"),
            ("showmenu", "AXShowMenu"),
            ("show_menu", "AXShowMenu"),
            ("confirm", "AXConfirm"),
        ] {
            assert_eq!(resolve_advertised_action(&actions, alias), Ok(raw.into()));
            assert_eq!(resolve_advertised_action(&actions, raw), Ok(raw.into()));
        }
        assert_eq!(resolve_advertised_action(&actions, "press"), Err("missing"));
        assert_eq!(
            resolve_advertised_action(&["AXRaise".into(), "raise".into()], "raise"),
            Err("ambiguous")
        );
    }

    // 【補足】ツリーに表示される大文字小文字を保った別名（"Cancel", "ShowMenu"）と全小文字は受け付けるが、
    // 全大文字 "CANCEL" は受け付けない（曖昧な大文字小文字無視の照合はしない）ことを確認。
    #[test]
    fn actions_accept_the_case_preserved_alias_displayed_by_the_tree() {
        let actions = vec!["AXCancel".into(), "AXShowMenu".into()];
        assert_eq!(
            resolve_advertised_action(&actions, "Cancel"),
            Ok("AXCancel".into())
        );
        assert_eq!(
            resolve_advertised_action(&actions, "ShowMenu"),
            Ok("AXShowMenu".into())
        );
        assert_eq!(
            resolve_advertised_action(&actions, "cancel"),
            Ok("AXCancel".into())
        );
        assert_eq!(
            resolve_advertised_action(&actions, "CANCEL"),
            Err("missing")
        );
        assert_eq!(
            resolve_advertised_action(&["AXCancel".into(), "Cancel".into()], "Cancel"),
            Err("ambiguous")
        );
    }

    // 【補足】照合は厳密で、申告されていない "Raise" や表記揺れ "SHOW_MENU" を AXPress 等に代替しないこと（fail closed）を確認。
    #[test]
    fn action_matching_is_exact_without_fallback() {
        let actions = vec!["AXPress".to_owned(), "AXShowMenu".to_owned()];
        assert_eq!(
            resolve_advertised_action(&actions, "AXShowMenu"),
            Ok("AXShowMenu".into())
        );
        assert_eq!(
            resolve_advertised_action(&actions, "SHOW_MENU"),
            Err("missing")
        );
        assert_eq!(resolve_advertised_action(&actions, "Raise"), Err("missing"));
    }

    // 【補足】成功時の実行記録が公開用結果（public_result）に変換でき、effect=検証不能、
    // route=アクセシビリティ、配送モード=バックグラウンドとして外部に報告されることを確認。
    #[test]
    fn successful_secondary_action_has_a_publishable_execution_record() {
        let public = action_record("AXShowMenu").public_result().unwrap();
        assert_eq!(
            public.effect,
            cua_driver_contract::ActionEffect::Unverifiable
        );
        assert_eq!(
            public.route,
            cua_driver_contract::ActionRoute::Accessibility
        );
        assert_eq!(
            public.delivery.unwrap().mode,
            cua_driver_contract::ActionDeliveryMode::Background
        );
    }
}
