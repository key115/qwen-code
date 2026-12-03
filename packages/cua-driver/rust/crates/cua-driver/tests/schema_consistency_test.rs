//! Cross-platform tool-contract consistency gate.
//!
//! Spawns the active backend, asks it for `tools/list`, and runs every tool's
//! `inputSchema` through [`cua_driver_core::tool_schema::shared_schema_violations`].
//! It also verifies that every registered tool has a reviewed risk class.
//! Because this test compiles+runs against whichever platform crate is active,
//! the SAME file guards macOS, Linux, and Windows in their respective CI lanes:
//! the moment one platform's hand-written schema drifts from the shared canon
//! (a stale `capture_mode` enum, a `session` param with the wrong shape, a
//! `required` set that diverges), or registers an unclassified tool, this fails.
//!
//! This is the codified form of the manual macOS↔Windows diff that surfaced the
//! drift in the first place. It is NOT `#[ignore]`d — `tools/list` needs no GUI,
//! permissions, or display, so it runs in normal CI.
//!
//! 各 OS のツールが共通の取り決めを守っているか確認するテスト。
//!
//! 有効なバックエンドを起動して `tools/list` を要求し、各ツールの `inputSchema` を
//! [`cua_driver_core::tool_schema::shared_schema_violations`] に渡す。
//! 登録済みの全ツールにレビュー済みのリスク分類があることも確認する。CI で
//! 有効なプラットフォームのクレートに対してコンパイル・実行するため、同じテストが macOS、
//! Linux、Windows をそれぞれ検証する。OS ごとに手書きしたスキーマが共通定義から
//! ずれたり（古い `capture_mode` 列挙値、形の異なる `session` パラメーター、
//! 一致しない `required` の集合など）、未分類のツールが登録されたりすれば失敗する。
//!
//! 最初に差異が見つかった macOS と Windows の手作業による比較を、
//! 自動化したもの。`#[ignore]` の対象にはしない。`tools/list` は GUI も
//! 権限もディスプレイも必要とせず、通常の CI で実行できる。

// 【補足】このファイルの役割: 「契約（contract）」と実装のずれを CI で検出するゲートテスト。
// - 契約の定義元は crates/cua-driver-contract（manifest() が全ツールの名前・入力スキーマ・注釈・capability を返す）。
// - 実装側は、実際に起動したドライバーが `tools/list` で返すツール一覧（＝ MCP クライアントや LLM が見る定義）。
// - LLM はこのスキーマを見てツール呼び出しの引数を組み立てるため、OS ごとにスキーマがずれると
//   「macOS では通る引数が Windows では拒否される」といった不具合になる。それを事前に防ぐのが目的。
// - 違反は Vec<String> に溜めて最後にまとめて assert する（1 件目で止めず、全違反を一度に報告するため）。

use cua_driver_contract::{
    compatibility::schema_subset_violations, is_action_result_tool, manifest, ActionResult,
    Platform, SchemaMode, ToolOutput,
};
use cua_driver_core::tool::advertised_capabilities_for;
use cua_driver_core::tool_schema::shared_schema_violations;
use cua_driver_testkit::RawDriver;
use serde_json::{json, Value};

#[test]
fn registered_tool_contracts_match_on_active_backend() {
    // 【補足】登録済みの全ツールについて、次の規則を検査する:
    //   1. risk.class（危険度の分類）が存在し、unclassified ではない（権限判定に使われるため必須）
    //   2. inputSchema が共通規約（shared_schema_violations）に違反していない
    //   3. outputSchema があるなら、そのルートは type=object
    //   4. スキーマが delivery_mode 引数を受け付けることと、capability "input.delivery_mode" を
    //      公開していることが一致している（片方だけだとクライアントが誤解する）
    //   5. ActionResult を返す操作系ツールの outputSchema が、共有定義と完全一致している
    let Some(mut driver) = RawDriver::spawn() else {
        // Binary not built — testkit already printed a skip note.
        // バイナリがビルドされていない。テストキットがすでにスキップの案内を表示した。
        return;
    };

    // Drive the handshake ourselves (RawDriver does not auto-initialize).
    // RawDriver は自動で初期化しないので、ここでハンドシェイクを行う。
    driver.send(&json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "schema-gate", "version": "1" }
        }
    }));
    let _ = driver.recv();

    driver.send(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }));
    let resp = driver.recv();

    let tools = resp["result"]["tools"]
        .as_array()
        .expect("tools/list must return result.tools");
    assert!(!tools.is_empty(), "tools/list returned no tools");

    let mut violations: Vec<String> = Vec::new();
    for tool in tools {
        let name = tool["name"].as_str().unwrap_or("<unnamed>");
        match tool.pointer("/risk/class").and_then(|value| value.as_str()) {
            Some("unclassified") => {
                violations.push(format!("{name}: risk class is unclassified"));
            }
            Some(_) => {}
            None => violations.push(format!("{name}: risk class is missing")),
        }

        // MCP standard key is `inputSchema`; accept the snake_case fallback too.
        // MCP の標準のキーは `inputSchema`。互換性のためにスネークケース形式も受け付ける。
        let schema = tool
            .get("inputSchema")
            .or_else(|| tool.get("input_schema"))
            .cloned()
            .unwrap_or_else(|| json!({}));
        violations.extend(shared_schema_violations(name, &schema));

        if let Some(output_schema) = tool.get("outputSchema") {
            if output_schema.get("type") != Some(&json!("object")) {
                violations.push(format!("{name}: outputSchema root must have type=object"));
            }
        }

        let schema_accepts_delivery_mode = schema
            .pointer("/properties/delivery_mode")
            .is_some_and(Value::is_object);
        let advertises_delivery_mode =
            tool["capabilities"].as_array().is_some_and(|capabilities| {
                capabilities
                    .iter()
                    .any(|capability| capability == "input.delivery_mode")
            });
        if schema_accepts_delivery_mode != advertises_delivery_mode {
            violations.push(format!(
                "{name}: delivery_mode schema={schema_accepts_delivery_mode} but \
                 input.delivery_mode capability={advertises_delivery_mode}"
            ));
        }

        if is_action_result_tool(name) {
            // The live surface advertises the success shape beside the refusal
            // envelope, because MCP holds every `structuredContent` — refusals
            // included — to the advertised schema. The success variant must
            // still be the shared ActionResult schema, byte for byte.
            // 実際のツールは、拒否時の形式とともに成功時の形式も公開する。MCP が拒否を
            // 含むすべての `structuredContent` に公開スキーマへの適合を求めるため。成功時の
            // 形式は、共有の ActionResult スキーマとバイト単位で一致しなければならない。
            let expected =
                cua_driver_contract::advertised_output_schema(ActionResult::output_schema());
            let actual = tool.get("outputSchema");
            if actual != Some(&expected) {
                violations.push(format!(
                    "{name}: live outputSchema does not equal the advertised ActionResult schema \
                     (success variant + refusal envelope); actual={} expected={expected}",
                    actual.unwrap_or(&Value::Null)
                ));
            }
        }
    }

    assert!(
        violations.is_empty(),
        "tool-contract drift on this backend ({} violation(s)):\n  {}",
        violations.len(),
        violations.join("\n  ")
    );
}

#[test]
fn portable_desktop_contracts_are_accepted_by_active_backend() {
    // 【補足】SDK 向けの「移植可能（PortableSubset）」な契約が、実行中 OS の実装で受け付けられるかを検査する。
    // PortableSubset の入力スキーマは各 OS 実装の共通部分集合なので、
    // 「契約で有効な入力は、実装スキーマでも必ず有効」（schema_subset_violations が空）であればよい。
    // あわせて MCP のツール注釈（readOnlyHint など）と capability 一覧が契約どおりかも比べる。
    // `cfg!(target_os = ...)` で実行中の OS を判定し、その OS を対象に含む契約だけを検査する。
    let Some(mut driver) = RawDriver::spawn() else {
        // Binary not built — testkit already printed a skip note.
        // バイナリがビルドされていない。テストキットがすでにスキップの案内を表示した。
        return;
    };

    driver.send(&json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "portable-contract-gate", "version": "1" }
        }
    }));
    let _ = driver.recv();

    driver.send(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }));
    let response = driver.recv();
    let live_tools = response["result"]["tools"]
        .as_array()
        .expect("tools/list must return result.tools");

    let active_platform = if cfg!(target_os = "macos") {
        Platform::Macos
    } else if cfg!(target_os = "windows") {
        Platform::Windows
    } else if cfg!(target_os = "linux") {
        Platform::Linux
    } else {
        panic!("portable contract parity is unsupported on this target")
    };

    let mut violations = Vec::new();
    for contract in manifest()
        .tools
        .into_iter()
        .filter(|contract| contract.schema_mode == SchemaMode::PortableSubset)
        .filter(|contract| contract.platforms.contains(&active_platform))
    {
        let Some(live) = live_tools
            .iter()
            .find(|entry| entry["name"].as_str() == Some(&contract.name))
        else {
            violations.push(format!("{}: missing from live registry", contract.name));
            continue;
        };

        let live_schema = live
            .get("inputSchema")
            .or_else(|| live.get("input_schema"))
            .unwrap_or(&Value::Null);
        violations.extend(
            schema_subset_violations(&contract.input_schema, live_schema)
                .into_iter()
                .map(|violation| format!("{}: {violation}", contract.name)),
        );

        let annotations = &live["annotations"];
        for (name, actual, expected) in [
            (
                "readOnlyHint",
                annotations["readOnlyHint"].as_bool(),
                contract.annotations.read_only,
            ),
            (
                "destructiveHint",
                annotations["destructiveHint"].as_bool(),
                contract.annotations.destructive,
            ),
            (
                "idempotentHint",
                annotations["idempotentHint"].as_bool(),
                contract.annotations.idempotent,
            ),
            (
                "openWorldHint",
                annotations["openWorldHint"].as_bool(),
                contract.annotations.open_world,
            ),
        ] {
            if actual != Some(expected) {
                violations.push(format!(
                    "{}: annotation {name} is {actual:?}, expected {expected}",
                    contract.name
                ));
            }
        }

        let expected_capabilities = advertised_capabilities_for(&contract.name, live_schema);
        if live["capabilities"] != json!(expected_capabilities) {
            violations.push(format!(
                "{}: live capabilities {} differ from schema-aware capabilities {}",
                contract.name,
                live["capabilities"],
                json!(expected_capabilities)
            ));
        }
    }

    assert!(
        violations.is_empty(),
        "portable SDK contracts are not accepted by the active backend ({} violation(s)):\n  {}",
        violations.len(),
        violations.join("\n  ")
    );
}

#[test]
fn canonical_cursor_contracts_match_active_backend() {
    // 【補足】エージェントカーソル系（capability が "agent_cursor." で始まる）ツールのうち、
    // CanonicalRuntime（契約のスキーマが実行時スキーマそのもの）とされたものは、
    // description・inputSchema・capabilities・注釈が実装と完全一致しなければならない。
    // こちらは部分集合ではなく等価性を求めるため、違反を溜めずに最初の不一致で assert_eq! が失敗する。
    let Some(mut driver) = RawDriver::spawn() else {
        return;
    };

    driver.send(&json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "cursor-contract-gate", "version": "1" }
        }
    }));
    let _ = driver.recv();
    driver.send(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }));
    let response = driver.recv();
    let live_tools = response["result"]["tools"]
        .as_array()
        .expect("tools/list must return result.tools");

    for contract in manifest().tools.into_iter().filter(|contract| {
        contract.schema_mode == SchemaMode::CanonicalRuntime
            && contract
                .capabilities
                .iter()
                .any(|capability| capability.starts_with("agent_cursor."))
    }) {
        let live = live_tools
            .iter()
            .find(|entry| entry["name"].as_str() == Some(&contract.name))
            .unwrap_or_else(|| panic!("{} missing from live registry", contract.name));
        assert_eq!(
            live["description"], contract.description,
            "{} description",
            contract.name
        );
        assert_eq!(
            live["inputSchema"], contract.input_schema,
            "{} input schema",
            contract.name
        );
        assert_eq!(
            live["capabilities"],
            json!(contract.capabilities),
            "{} capabilities",
            contract.name
        );
        assert_eq!(
            live["annotations"]["readOnlyHint"], contract.annotations.read_only,
            "{} readOnlyHint",
            contract.name
        );
        assert_eq!(
            live["annotations"]["idempotentHint"], contract.annotations.idempotent,
            "{} idempotentHint",
            contract.name
        );
    }
}

#[test]
fn health_report_is_callable_through_authorized_mcp_surface() {
    // 【補足】診断用ツール health_report が、既定の権限設定（環境変数で unrestricted にしていない）でも
    // 拒否されずに呼べること、そして応答の schema_version が "1" のまま保たれていることを確認する。
    // schema_version を変えると、この出力を解析する外部ツールが壊れるため固定値で検査している。
    let Some(mut driver) = RawDriver::spawn() else {
        // Binary not built — testkit already printed a skip note.
        // バイナリがビルドされていない。テストキットがすでにスキップの案内を表示した。
        return;
    };

    driver.send(&json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "health-report-risk-gate", "version": "1" }
        }
    }));
    let _ = driver.recv();

    driver.send(&json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": { "name": "health_report", "arguments": {} }
    }));
    let resp = driver.recv();
    let result = &resp["result"];

    assert_ne!(
        result["isError"].as_bool(),
        Some(true),
        "health_report must remain callable under the standard risk gate: {resp:?}"
    );
    assert_eq!(
        result["structuredContent"]["schema_version"], "1",
        "health_report must preserve its stable schema_version=1 contract: {resp:?}"
    );
}
