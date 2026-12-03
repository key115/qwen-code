// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

// 【補足】このファイルの役割: cua-driver のツール契約（contract）と、実際に動くツール登録（ToolRegistry）が
// 一致しているかを確認する Rust の結合テスト（`cargo test` で実行。tests/ 配下は 1 ファイル 1 テストバイナリになる）。
// 契約は cua_driver_contract クレートの manifest() が返す、生成済みの「正」となるツール定義（名前・説明・
// 入力 JSON スキーマ・アノテーション・必要な権限 capability）。MCP の tools/list で AI エージェントに見える定義が
// 契約からずれると、TypeScript/Python SDK やドキュメントとの食い違いが起きるため、ここで検出する。
use cua_driver_contract::{manifest, SchemaMode, CAPABILITY_VERSION, TOOLS_LIST_SCHEMA_VERSION};
use cua_driver_core::tool::{default_capabilities_for, ToolRegistry};

// 【補足】セッション系ツール（capability が "session." で始まり、スキーマが実行時の正規定義＝CanonicalRuntime のもの）
// について、ライブの tools_list() の各エントリが契約と完全一致することを確認する。比較項目:
//   - description / inputSchema
//   - MCP のツールアノテーション（readOnlyHint: 読み取り専用か、destructiveHint: 破壊的か、
//     idempotentHint: 冪等か、openWorldHint: 外部世界に作用するか）。クライアントの承認 UI などで使われる
//   - capabilities（既定の権限トークン）
// またレスポンス全体の schema_version / capability_version が定数と一致することも確認する。
#[test]
fn canonical_session_contract_matches_live_registry() {
    let mut registry = ToolRegistry::new();
    registry.register_session_tools();
    let live = registry.tools_list();

    assert_eq!(live["schema_version"], TOOLS_LIST_SCHEMA_VERSION);
    assert_eq!(live["capability_version"], CAPABILITY_VERSION);

    for contract in manifest()
        .tools
        .into_iter()
        .filter(|contract| contract.schema_mode == SchemaMode::CanonicalRuntime)
        .filter(|contract| {
            contract
                .capabilities
                .iter()
                .any(|capability| capability.starts_with("session."))
        })
    {
        let entry = live["tools"]
            .as_array()
            .expect("live tools array")
            .iter()
            .find(|entry| entry["name"] == contract.name)
            .unwrap_or_else(|| panic!("{} missing from live registry", contract.name));
        assert_eq!(entry["description"], contract.description, "description");
        assert_eq!(entry["inputSchema"], contract.input_schema, "inputSchema");
        assert_eq!(
            entry["annotations"]["readOnlyHint"], contract.annotations.read_only,
            "readOnlyHint"
        );
        assert_eq!(
            entry["annotations"]["destructiveHint"], contract.annotations.destructive,
            "destructiveHint"
        );
        assert_eq!(
            entry["annotations"]["idempotentHint"], contract.annotations.idempotent,
            "idempotentHint"
        );
        assert_eq!(
            entry["annotations"]["openWorldHint"], contract.annotations.open_world,
            "openWorldHint"
        );
        assert_eq!(
            default_capabilities_for(&contract.name),
            contract.capabilities,
            "capabilities"
        );
        assert_eq!(
            entry["capabilities"],
            serde_json::json!(contract.capabilities)
        );
    }
}

// 【補足】全ツールについて、既定の capability が契約と一致すること、および
// 入力スキーマに delivery_mode プロパティがあることと capability "input.delivery_mode" を持つことが
// 必ず対応していることを確認する（片方だけ追加される不整合を防ぐ）。
// delivery_mode は入力イベントの送り方（例: 背景のウィンドウへ直接送るか、グローバル入力か）の指定【推測】。
#[test]
fn every_generated_contract_uses_live_capability_tokens() {
    for contract in manifest().tools {
        assert_eq!(
            default_capabilities_for(&contract.name),
            contract.capabilities,
            "{} capabilities",
            contract.name
        );
        assert_eq!(
            contract
                .input_schema
                .pointer("/properties/delivery_mode")
                .is_some(),
            contract
                .capabilities
                .iter()
                .any(|capability| capability == "input.delivery_mode"),
            "{} typed contract delivery_mode schema/capability mismatch",
            contract.name
        );
    }
}
