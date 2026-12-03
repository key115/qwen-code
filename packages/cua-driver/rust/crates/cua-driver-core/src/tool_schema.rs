//! Shared tool-parameter schema fragments + a cross-platform consistency gate.
//!
//! Every platform crate hand-writes its tool `input_schema` as an inline
//! `json!` block. Before this module those blocks drifted: the same logical
//! param (`session`, `delivery_mode`, `modifier`, …) was defined slightly
//! differently per platform, and `additionalProperties:false` turned that drift
//! into hard client breakage (a client that sends `session` to a Windows tool
//! that never declared it gets *rejected*, not ignored).
//!
//! Two halves:
//!  1. **Fragments** — canonical `serde_json::Value` builders for each shared
//!     param. Platforms compose their schemas from these instead of re-typing.
//!  2. **The gate** — [`shared_schema_violations`] compares a tool's declared
//!     params against the canon (structurally, ignoring prose) plus a per-tool
//!     required-set spec. Each platform calls it from a test against its own
//!     registry, so CI fails the moment a platform drifts.
//!
//! Descriptions are generally not compared because prose can legitimately vary
//! per tool (a `delivery_mode` blurb mentioning "PIXEL click" vs "AX insert").
//! The `session` guidance is the exception: action tools must tell callers that
//! public labels are preferred for multi-call work and must be repeated on each
//! call. Lifecycle-management tools keep their resource-specific wording.
//!
//! 共通のツール引数のスキーマ断片と、プラットフォーム間の整合性検査。
//!
//! 各プラットフォームのクレートはツールの `input_schema` を
//! インラインの `json!` ブロックで手書きする。以前は同じ意味の
//! 引数（`session`、`delivery_mode`、`modifier` など）の
//! 定義が少しずつ食い違い、`additionalProperties:false` のため
//! クライアントが実際に動かなくなった。たとえば `session` を宣言し
//! ていない Windows ツールにその引数を送ると、無視されず**拒否**される。
//!
//! 構成は次の2つ。
//!  1. **スキーマ断片**。各共通パラメーターに対して標準の `serde_json::Value` を
//! 組み立てる。各プラットフォームは定義を書き直す代わりにこれらを組み合わせて使う。
//!  2. **整合性検査**。[`shared_schema_violations`] は、ツールが宣言する
//! パラメーターを標準の構造（説明文は比較しない）およびツールごとの
//! 必須項目と照合する。各プラットフォームが自身のレジストリを対象に
//! この検査をテストで呼ぶため、食い違いが生じた時点で CI が失敗する。
//!
//! ツールによって適切な文言が異なるので、通常は説明文を比較しない。
//! たとえば `delivery_mode` の説明には「PIXEL click」と「AX insert」があり得る。
//! 例外は `session` の説明で、操作ツールでは複数の呼び出しにまたがる作業に
//! は公開ラベルを推奨し、毎回同じラベルを指定する必要があることを伝える。
//! ライフサイクル管理ツールでは対象リソース固有の文言を維持する。

// 【補足】このファイルの役割: CUA（Computer Use Agent）ドライバーが MCP 経由で公開する
// 各ツール（click / scroll / get_window_state など）の引数スキーマ（JSON Schema）のうち、
// 全 OS 共通で使う部品を一元管理する。
// - 利用側: crates/platform-macos/src/tools/*.rs などが
//   `cua_driver_core::tool_schema::session_schema()` のように呼んでスキーマを組み立てる。
// - 検査側: crates/cua-driver/tests/schema_consistency_test.rs が全ツールに対して
//   shared_schema_violations() を呼び、OS 間でスキーマの形がずれていないかを CI で検出する。
// このスキーマは LLM がツールを呼ぶときの「引数の仕様書」になるため、OS ごとに形が違うと
// 同じエージェントが Windows では失敗する、といった事故につながる。

use serde_json::{json, Value};

// ── Fragments ────────────────────────────────────────────────────────────────
// ── スキーマ断片 ────────────────────────────────────────────────────────────────

/// `session` is an optional public lifecycle label. Uniform across every tool.
///
/// `session` は省略可能な公開のライフサイクルラベル。すべてのツールで共通。
pub fn session_schema() -> Value {
    json!({
        "type": "string",
        "description": cua_driver_contract::MULTI_CALL_SESSION_DESCRIPTION
    })
}

/// Canonical lifecycle guidance plus a tool-specific ownership or precedence note.
///
/// ライフサイクルの標準的な説明に、ツール固有の所有権または優先順位の補足を加える。
pub fn session_schema_with(note: &str) -> Value {
    let mut schema = session_schema();
    schema["description"] = Value::String(format!(
        "{} {note}",
        cua_driver_contract::MULTI_CALL_SESSION_DESCRIPTION
    ));
    schema
}

/// `delivery_mode` — the best-effort-background ladder rung. The prose varies by
/// tool (the surface it injects through differs), so callers may pass their own
/// `description`; the shape is fixed here.
///
/// `delivery_mode` は、可能な範囲でバックグラウンド操作を行うための
/// 段階を表す。使う入力経路によって説明文は異なるので、呼び出し元が
/// 独自の `description` を渡せる。スキーマの形はここで固定する。
pub fn delivery_mode_schema_with(description: &str) -> Value {
    json!({ "type": "string", "enum": ["background", "foreground"], "description": description })
}

/// `delivery_mode` with the generic, tool-agnostic blurb.
///
/// `delivery_mode` に、特定のツールに依存しない汎用の説明文を付ける。
pub fn delivery_mode_schema() -> Value {
    delivery_mode_schema_with(
        "Best-effort-background ladder rung (default \"background\"). \
         \"background\": inject without fronting or raising the target — no focus \
         steal. \"foreground\": briefly front the target, act, then restore the \
         prior frontmost — the explicit last resort when a background attempt \
         didn't land. Re-call with \"foreground\" only for the action that needs it.",
    )
}

/// `modifier` — held modifier keys for a pointer action.
///
/// `modifier` はポインター操作中に押し続ける修飾キー。
pub fn modifier_schema() -> Value {
    json!({
        "type": "array",
        "items": { "type": "string" },
        "description": "Modifier keys held during the action: cmd, shift, option/alt, ctrl."
    })
}

/// `button` — which mouse button.
///
/// `button` は操作するマウスボタン。
pub fn button_schema() -> Value {
    json!({
        "type": "string",
        "enum": ["left", "right", "middle"],
        "description": "Mouse button. Default \"left\"."
    })
}

/// `scope` — window-local vs desktop-absolute coordinate frame for windowless
/// pointer actions.
///
/// `scope` はウィンドウを指定しないポインター操作の
/// 座標系（ウィンドウ相対またはデスクトップ絶対座標）。
pub fn scope_schema() -> Value {
    json!({
        "type": "string",
        "enum": ["window", "desktop"],
        "description": "Coordinate frame (default \"window\"). Pass \"desktop\" \
            with x,y and NO pid/window_id for a windowless screen-absolute action \
            (coordinates read from get_desktop_state). Per-call; not a setting."
    })
}

/// `element_index` — the integer handle from the last get_window_state.
///
/// `element_index` は直近の get_window_state が返した整数ハンドル。
pub fn element_index_schema() -> Value {
    json!({
        "type": "integer",
        "description": "Element index from get_window_state. Cua Driver 0.17 \
            requires the matching `snapshot_id` alongside it. Prefer \
            `element_token`, which carries both values."
    })
}

/// `snapshot_id` — the snapshot handle paired with a numeric element index.
///
/// `snapshot_id` は数値の要素添字と組み合わせるスナップショットのハンドル。
pub fn snapshot_id_schema() -> Value {
    json!({
        "type": "string",
        "pattern": "^s[0-9a-f]{8}$",
        "description": "Snapshot handle from get_window_state. Required when \
            targeting by element_index; stale snapshots fail closed."
    })
}

/// `element_token` — the opaque, validity-checked handle from get_window_state.
///
/// `element_token` は get_window_state が返す、有効性の検査を伴う不透明なハンドル。
pub fn element_token_schema() -> Value {
    json!({
        "type": "string",
        "description": "Opaque per-snapshot element handle from \
            `structuredContent.elements[].element_token`. If element_index, \
            snapshot_id, or window_id are also supplied they must agree. Returns \
            an explicit stale error once a newer snapshot supersedes it."
    })
}

// ── The gate ─────────────────────────────────────────────────────────────────
// ── 整合性のチェック（ゲート） ─────────────────────────────────────────────────────────────────

/// The canonical *shape* of each shared param (description stripped). `None` for
/// any param name that is not part of the shared, cross-platform contract —
/// genuinely platform-specific params (`bundle_id`, `aumid`, …) are simply not
/// listed and the gate ignores them.
///
/// 各共通パラメーターから説明文を除いた標準の**構造**。
/// プラットフォーム共通の取り決めにない名前には `None` を
/// 返す。`bundle_id`、`aumid` など実際に特定の
/// プラットフォームだけが使う引数は登録せず、検査でも無視する。
fn shared_param_canonical(name: &str) -> Option<Value> {
    let v = match name {
        "session" => session_schema(),
        "delivery_mode" => delivery_mode_schema(),
        "modifier" => modifier_schema(),
        "button" => button_schema(),
        "scope" => scope_schema(),
        "element_index" => element_index_schema(),
        "element_token" => element_token_schema(),
        "snapshot_id" => snapshot_id_schema(),
        "capture_mode" => crate::capture_mode::capture_mode_schema(),
        _ => return None,
    };
    Some(structural(&v))
}

/// The canonical `required` array for tools whose required-set drifted across
/// platforms. `None` = not pinned (the gate ignores that tool's required list).
/// Conditionally-required params (e.g. `pid`, required at runtime unless
/// `scope:"desktop"`) are intentionally NOT in `required` — the schema can't
/// express the condition, so it's validated in code with a clear error.
///
/// プラットフォームごとに必須項目が食い違っていたツールの
/// 標準 `required` 配列。`None` なら固定せず、そのツールの必須項目は
/// 検査しない。`scope:"desktop"` の場合を除いて実行時に必須に
/// なる `pid` などの条件付き引数は、意図的に `required` に載せない。
/// 条件をスキーマで表現できないためコード側で検査し、明確なエラーを返す。
fn required_canonical(tool: &str) -> Option<&'static [&'static str]> {
    Some(match tool {
        // `pid` is conditionally required (validated in code: needed unless a
        // windowless desktop-scope call), so it is intentionally NOT pinned here.
        // `pid` はウィンドウなしでデスクトップを対象にする場合以外に
        // 限って必須となる。コードで検査するため、ここでは必須項目に固定しない。
        "click" => &[],
        "scroll" => &["direction"],
        "zoom" => &["window_id", "x1", "y1", "x2", "y2"],
        // double_click / right_click are already consistent across platforms —
        // not pinned, so we don't force a behavior change on them.
        // double_click と right_click はすでに全プラットフォームで整合し
        // ており、動作変更を強いることがないよう必須項目を固定しない。
        _ => return None,
    })
}

/// Reduce a param schema to the parts that govern client compatibility —
/// `type`, `enum`, and (recursively) `items` — dropping `description` and any
/// other prose so per-tool wording differences don't trip the gate.
///
/// クライアントの互換性を左右する `type`、`enum`、および再帰的に
/// 処理する `items` だけをスキーマに残す。`description` などの
/// 説明文を除き、ツールごとの表現の違いで検査に失敗しないようにする。
fn structural(schema: &Value) -> Value {
    let mut out = serde_json::Map::new();
    if let Some(t) = schema.get("type") {
        out.insert("type".into(), t.clone());
    }
    if let Some(e) = schema.get("enum") {
        out.insert("enum".into(), e.clone());
    }
    if let Some(items) = schema.get("items") {
        out.insert("items".into(), structural(items));
    }
    Value::Object(out)
}

// 【補足】`session` 引数の説明文検査を免除するツールの一覧。セッション自体を開始・終了・
// 参照するツールやエージェントカーソル設定ツールは「どのセッションを操作するか」を説明する
// 独自の文言が必要なので、操作ツール向けの定型ガイダンスを強制しない。
// `matches!` は「値がパターンのどれかに一致するか」を bool で返す Rust のマクロ。
fn session_guidance_is_exempt(tool_name: &str) -> bool {
    matches!(
        tool_name,
        "start_session"
            | "end_session"
            | "get_session"
            | "get_session_state"
            | "list_sessions"
            | "escalate_session"
            | "set_agent_cursor_enabled"
            | "set_agent_cursor_motion"
            | "set_agent_cursor_theme"
            | "get_agent_cursor_state"
    )
}

// 【補足】`session` の説明文に「短い公開ラベルを使い、毎回同じラベルを渡す」旨の
// 必須フレーズが含まれるかを判定する。説明文は Rust の文字列リテラルで `\` 改行を
// 使うと空白が入り混じるため、split_whitespace で空白を 1 つに正規化してから検索する。
// これが欠けると LLM がセッションラベルを毎回付けず、操作が別セッション扱いになる恐れがある。
fn session_description_has_multi_call_guidance(schema: &Value) -> bool {
    schema
        .get("description")
        .and_then(Value::as_str)
        .map(|description| description.split_whitespace().collect::<Vec<_>>().join(" "))
        .is_some_and(|description| {
            description.contains("prefer a short public session label")
                && description.contains("repeat it on every call that accepts it")
        })
}

/// Check one tool's `input_schema` against the shared canon. Returns a list of
/// human-readable violation strings (empty == consistent). Each platform calls
/// this for every tool in its registry from a test.
///
/// 1つのツールの `input_schema` を共通仕様と照合し、人が
/// 読める違反内容の一覧を返す（空なら整合）。各プラットフォームが
/// テストで自身のレジストリ内の全ツールについて呼び出す。
pub fn shared_schema_violations(tool_name: &str, input_schema: &Value) -> Vec<String> {
    let mut violations = Vec::new();

    // 1. Every declared param that IS a shared param must match the canon shape.
    // 1. ツールが宣言したパラメーターのうち、共通のものはすべて標準の構造に一致しなければならない。
    if let Some(props) = input_schema.get("properties").and_then(|p| p.as_object()) {
        for (pname, pschema) in props {
            if let Some(canon) = shared_param_canonical(pname) {
                let got = structural(pschema);
                if got != canon {
                    violations.push(format!(
                        "{tool_name}.{pname}: shape {got} diverges from shared canon {canon}"
                    ));
                }
            }
            if pname == "session"
                && !session_guidance_is_exempt(tool_name)
                && !session_description_has_multi_call_guidance(pschema)
            {
                violations.push(format!(
                    "{tool_name}.session: description must prefer a short public session label \
                     for multi-call work and tell callers to repeat it on every accepting call"
                ));
            }
        }
    }

    // 2. Pinned tools must declare exactly the canonical required-set.
    // 2. 必須項目を固定したツールでは、その宣言が標準の集合と完全に一致しなければならない。
    if let Some(want) = required_canonical(tool_name) {
        let got: Vec<String> = input_schema
            .get("required")
            .and_then(|r| r.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default();
        let mut got_sorted = got.clone();
        got_sorted.sort();
        let mut want_sorted: Vec<String> = want.iter().map(|s| (*s).to_owned()).collect();
        want_sorted.sort();
        if got_sorted != want_sorted {
            violations.push(format!(
                "{tool_name}.required: {got_sorted:?} diverges from canon {want_sorted:?}"
            ));
        }
    }

    violations
}

// 【補足】以下は単体テスト。`#[cfg(test)]` はテストビルド時だけコンパイルされるモジュールで、
// Java の src/test に相当する。検査（ゲート）自体が正しく違反を検出／見逃さないことを確かめる。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】structural() が説明文を落とし type/enum だけを残すこと。説明文の違いで誤検出しないための前提。
    #[test]
    fn structural_strips_description_keeps_type_and_enum() {
        let with_prose = json!({ "type": "string", "enum": ["a", "b"], "description": "x" });
        let s = structural(&with_prose);
        assert_eq!(s, json!({ "type": "string", "enum": ["a", "b"] }));
    }

    // 【補足】標準の session スキーマ自体が必須ガイダンス文言を含んでいること（自己整合性の確認）。
    #[test]
    fn session_description_prefers_named_multi_call_runs() {
        let schema = session_schema();
        let description = schema["description"]
            .as_str()
            .expect("session schema should carry agent guidance");
        assert!(description.contains("prefer a short public session label"));
        assert!(description.contains("repeat it on every call that accepts it"));
        assert!(description.contains("implicit lifecycle session"));
    }

    // 【補足】操作ツール（clipboard_write）でガイダンスのない session 説明は違反として 1 件検出されること。
    #[test]
    fn action_session_description_without_repeat_guidance_is_flagged() {
        let tool = json!({
            "type": "object",
            "properties": {
                "session": { "type": "string", "description": "Optional session id." }
            }
        });
        let violations = shared_schema_violations("clipboard_write", &tool);
        assert_eq!(violations.len(), 1);
        assert!(violations[0].contains("repeat it on every accepting call"));
    }

    // 【補足】免除リストにある end_session は独自の説明文でも違反にならないこと。
    #[test]
    fn lifecycle_session_tools_keep_resource_specific_descriptions() {
        let tool = json!({
            "type": "object",
            "properties": {
                "session": { "type": "string", "description": "Public label to end." }
            }
        });
        assert!(shared_schema_violations("end_session", &tool).is_empty());
    }

    #[test]
    fn matching_param_with_different_prose_passes() {
        // Same shape, different description → no violation.
        // 構造が同じで説明文だけが違う場合は違反にならない。
        let tool = json!({
            "type": "object",
            "properties": {
                "delivery_mode": delivery_mode_schema_with("a totally different blurb")
            }
        });
        assert!(shared_schema_violations("click", &tool).is_empty());
    }

    #[test]
    fn wrong_enum_is_flagged() {
        // The exact capture_mode regression we just fixed: a stale 3-mode enum.
        // 直前に修正した capture_mode の回帰を再現する、古い3モードの列挙型。
        let tool = json!({
            "type": "object",
            "properties": {
                "capture_mode": { "type": "string", "enum": ["som", "vision", "ax"] }
            }
        });
        let v = shared_schema_violations("get_window_state", &tool);
        assert_eq!(v.len(), 1, "stale capture_mode enum must be flagged: {v:?}");
    }

    // 【補足】共通パラメーターでない OS 固有の引数（bundle_id）は検査対象外であること。
    #[test]
    fn non_shared_param_is_ignored() {
        let tool = json!({ "type": "object", "properties": { "bundle_id": { "type": "string" } } });
        assert!(shared_schema_violations("launch_app", &tool).is_empty());
    }

    #[test]
    fn required_set_drift_is_flagged() {
        // click pinned to [] — a stray required `pid` must trip the gate.
        // click の必須項目は [] に固定しているため、`pid` を誤って必須にすれば検査に失敗する必要がある。
        let tool = json!({ "type": "object", "required": ["pid"], "properties": {} });
        let v = shared_schema_violations("click", &tool);
        assert!(v.iter().any(|s| s.contains("required")), "got {v:?}");
    }

    // 【補足】click の required が標準どおり空配列なら違反なし（正常系）。
    #[test]
    fn canonical_click_required_passes() {
        let tool = json!({ "type": "object", "required": [], "properties": {} });
        assert!(shared_schema_violations("click", &tool).is_empty());
    }
}
