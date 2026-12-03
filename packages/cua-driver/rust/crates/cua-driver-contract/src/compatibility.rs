// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Mechanical compatibility checks between portable SDK schemas and live tools.
//!
//! This module intentionally implements only the JSON Schema dialect used by
//! the current portable desktop contracts. It proves implication in one
//! direction: every value accepted by the portable schema is also accepted by
//! the live schema. Encountering an unknown validation keyword is an error, not
//! an invitation to silently claim parity.
//!
//! 移植可能な SDK スキーマと稼働中のツールの互換性を機械的に検査する。
//!
//! このモジュールが実装するのは、現行の共通デスクトップ契約で
//! 使う JSON Schema の方言だけである。共通スキーマが
//! 受け付ける値はすべて実行時スキーマも受け付ける、
//! という一方向の包含関係を検証する。未知の検証キーワードに
//! 出会った場合は互換とみなさず、エラーにする。

use std::collections::BTreeSet;

use serde_json::Value;

// 【補足】このファイルの役割: 「共通契約（portable）の入力スキーマ ⊆ 実行時（live）の入力スキーマ」を検査する。
// 呼び出し元: crates/cua-driver/tests/schema_consistency_test.rs。PortableSubset 契約（lib.rs の SchemaMode）について、
// SDK 利用者が共通スキーマどおりに送った引数が、実際のドライバーで必ず受け付けられることを CI で保証する。
// 例: portable が x を「1 以上の integer」、live が「0 以上の number」なら、portable で許す値はすべて live でも有効 → OK。
//     逆に portable の enum に live に無い値があれば、SDK 利用者が送った値が実行時に拒否されうる → 違反。
//
// 【補足】SUPPORTED_KEYWORDS: この検査器が意味を理解して比較できる検証キーワード。これ以外の検証キーワード
// （pattern や anyOf など）が出てきたら、安全側に倒して「未対応」として違反扱いにする。
const SUPPORTED_KEYWORDS: &[&str] = &[
    "type",
    "const",
    "enum",
    "minimum",
    "maximum",
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "items",
    "required",
    "properties",
    "additionalProperties",
];

// 【補足】ANNOTATION_KEYWORDS: 値の受理範囲に影響しない注釈キーワード（説明・既定値・タイトル・例）。比較対象外として無視する。
const ANNOTATION_KEYWORDS: &[&str] = &["description", "default", "title", "examples"];

/// Return every reason `portable` is not a subset of `live`.
///
/// An empty result proves that any input accepted by `portable` is accepted by
/// `live` for the supported dialect. This is not a general JSON Schema
/// implication engine.
///
/// `portable` が `live` の部分集合にならない理由をすべて返す。
///
/// 結果が空なら、対応する方言の範囲で `portable` が
/// 受け付けるすべての入力を `live` も受け付けると証明できたことを
/// 示す。任意の JSON Schema の包含関係を判定するものではない。
pub fn schema_subset_violations(portable: &Value, live: &Value) -> Vec<String> {
    let mut violations = Vec::new();
    compare_schema("$", portable, live, &mut violations);
    violations
}

// 【補足】スキーマ 1 階層分を比較し、違反を violations に追記する再帰関数。path は "$.properties.x" のような
// JSON 上の位置で、違反メッセージに含めてどこが問題かを示す。比較の順序:
//   1. 完全一致なら即 OK
//   2. 両方が JSON オブジェクトであること、未対応キーワードが無いことを確認
//   3. type / const・enum / 数値と長さと要素数の上下限 を比較
//   4. items（配列要素のスキーマ）を再帰的に比較
//   5. properties / required / additionalProperties（オブジェクトの形）を比較
// `let Some(x) = ... else { ...; return; };` は Rust の let-else 構文で、パターンに一致しなければ else 節で抜ける
// （Java の「null なら早期 return」に相当）。
fn compare_schema(path: &str, portable: &Value, live: &Value, violations: &mut Vec<String>) {
    // Exact schema equality is itself a proof of subset compatibility, even
    // when the shared schema contains a construct (for example a generated
    // tagged-union `anyOf`) that this intentionally small implication engine
    // does not otherwise interpret.
    // 両方のスキーマが完全一致すれば、それだけで
    // 包含関係を証明できる。生成されたタグ付きユニオン
    // の `anyOf` など、この小規模な検証処理が単体では
    // 解釈しない構造を両方が含む場合も同様である。
    if portable == live {
        return;
    }

    let Some(portable_object) = portable.as_object() else {
        violations.push(format!("{path}: portable schema must be an object"));
        return;
    };
    let Some(live_object) = live.as_object() else {
        violations.push(format!("{path}: live schema must be an object"));
        return;
    };

    check_keywords(path, "portable", portable_object.keys(), violations);
    check_keywords(path, "live", live_object.keys(), violations);

    compare_type(path, portable, live, violations);
    compare_allowed_values(path, portable, live, violations);
    compare_lower_bound(path, "minimum", portable, live, violations);
    compare_upper_bound(path, "maximum", portable, live, violations);
    compare_lower_bound(path, "minLength", portable, live, violations);
    compare_upper_bound(path, "maxLength", portable, live, violations);
    compare_lower_bound(path, "minItems", portable, live, violations);
    compare_upper_bound(path, "maxItems", portable, live, violations);

    if let Some(live_items) = live.get("items") {
        match portable.get("items") {
            Some(portable_items) => compare_schema(
                &format!("{path}.items"),
                portable_items,
                live_items,
                violations,
            ),
            None => violations.push(format!(
                "{path}: live constrains array items but portable does not"
            )),
        }
    }

    compare_object(path, portable, live, violations);
}

// 【補足】スキーマの全キーが「対応する検証キーワード」か「注釈キーワード」のどちらかであることを確認する。
// side は "portable" / "live" のどちら側かをメッセージに含めるための文字列。
fn check_keywords<'a>(
    path: &str,
    side: &str,
    keys: impl Iterator<Item = &'a String>,
    violations: &mut Vec<String>,
) {
    for key in keys {
        if !SUPPORTED_KEYWORDS.contains(&key.as_str())
            && !ANNOTATION_KEYWORDS.contains(&key.as_str())
        {
            violations.push(format!("{path}: unsupported {side} schema keyword `{key}`"));
        }
    }
}

// 【補足】type の比較。live 側に type 制約が無ければ何でも通るので OK。
// portable 側に type が無い場合は、const/enum で許す値がすべて live の type を満たすかを個別に確認する
// （どちらも無ければ portable の方が広いので違反）。
// integer は number の部分集合なので、portable=integer / live=number は互換とみなす。
fn compare_type(path: &str, portable: &Value, live: &Value, violations: &mut Vec<String>) {
    let Some(live_type) = live.get("type").and_then(Value::as_str) else {
        return;
    };
    let Some(portable_type) = portable.get("type").and_then(Value::as_str) else {
        if let Some(values) = allowed_values(portable) {
            for value in values {
                if !value_matches_type(value, live_type) {
                    violations.push(format!(
                        "{path}: portable value {value} does not satisfy live type `{live_type}`"
                    ));
                }
            }
        } else {
            violations.push(format!(
                "{path}: live requires type `{live_type}` but portable has no type constraint"
            ));
        }
        return;
    };

    let compatible =
        portable_type == live_type || (portable_type == "integer" && live_type == "number");
    if !compatible {
        violations.push(format!(
            "{path}: portable type `{portable_type}` is not a subset of live type `{live_type}`"
        ));
    }
}

// 【補足】JSON の値が JSON Schema の type 名に合致するか。integer は i64 か u64 として表せる数値（小数でない）。
fn value_matches_type(value: &Value, expected: &str) -> bool {
    match expected {
        "null" => value.is_null(),
        "boolean" => value.is_boolean(),
        "object" => value.is_object(),
        "array" => value.is_array(),
        "number" => value.is_number(),
        "integer" => value.as_i64().is_some() || value.as_u64().is_some(),
        "string" => value.is_string(),
        _ => false,
    }
}

// 【補足】const があれば [その値]、enum があればその配列を「許可値の一覧」として返す。どちらも無ければ None（制限なし）。
fn allowed_values(schema: &Value) -> Option<Vec<&Value>> {
    if let Some(value) = schema.get("const") {
        return Some(vec![value]);
    }
    schema
        .get("enum")
        .and_then(Value::as_array)
        .map(|values| values.iter().collect())
}

// 【補足】許可値の比較。live が値を限定しているのに portable が限定していなければ違反。
// 両方限定している場合は、portable の各値が live の許可値に含まれる必要がある。
fn compare_allowed_values(
    path: &str,
    portable: &Value,
    live: &Value,
    violations: &mut Vec<String>,
) {
    let Some(live_values) = allowed_values(live) else {
        return;
    };
    let Some(portable_values) = allowed_values(portable) else {
        violations.push(format!(
            "{path}: live restricts allowed values but portable does not"
        ));
        return;
    };
    for value in portable_values {
        if !live_values.contains(&value) {
            violations.push(format!(
                "{path}: portable value {value} is not accepted by the live schema"
            ));
        }
    }
}

// 【補足】数値系キーワードを取り出す小さなヘルパー（読みやすさのための別名）。
fn numeric_keyword<'a>(schema: &'a Value, keyword: &str) -> Option<&'a Value> {
    schema.get(keyword)
}

fn number(value: &Value) -> Option<f64> {
    value.as_f64()
}

// 【補足】下限（minimum / minLength / minItems）の比較。portable の下限が live より小さい
// （= portable の方が広い）と違反。live に下限がなければ制約なしなので OK。live にあって portable に無い場合も違反。
fn compare_lower_bound(
    path: &str,
    keyword: &str,
    portable: &Value,
    live: &Value,
    violations: &mut Vec<String>,
) {
    let Some(live_value) = numeric_keyword(live, keyword) else {
        return;
    };
    let Some(live_number) = number(live_value) else {
        violations.push(format!("{path}.{keyword}: live bound must be numeric"));
        return;
    };
    let Some(portable_value) = numeric_keyword(portable, keyword) else {
        violations.push(format!(
            "{path}: live defines {keyword}={live_value} but portable does not"
        ));
        return;
    };
    let Some(portable_number) = number(portable_value) else {
        violations.push(format!("{path}.{keyword}: portable bound must be numeric"));
        return;
    };
    if portable_number < live_number {
        violations.push(format!(
            "{path}: portable {keyword}={portable_value} is broader than live {keyword}={live_value}"
        ));
    }
}

// 【補足】上限（maximum / maxLength / maxItems）の比較。portable の上限が live より大きいと違反。考え方は下限と対称。
fn compare_upper_bound(
    path: &str,
    keyword: &str,
    portable: &Value,
    live: &Value,
    violations: &mut Vec<String>,
) {
    let Some(live_value) = numeric_keyword(live, keyword) else {
        return;
    };
    let Some(live_number) = number(live_value) else {
        violations.push(format!("{path}.{keyword}: live bound must be numeric"));
        return;
    };
    let Some(portable_value) = numeric_keyword(portable, keyword) else {
        violations.push(format!(
            "{path}: live defines {keyword}={live_value} but portable does not"
        ));
        return;
    };
    let Some(portable_number) = number(portable_value) else {
        violations.push(format!("{path}.{keyword}: portable bound must be numeric"));
        return;
    };
    if portable_number > live_number {
        violations.push(format!(
            "{path}: portable {keyword}={portable_value} is broader than live {keyword}={live_value}"
        ));
    }
}

// 【補足】"required" のような文字列配列キーワードを集合（BTreeSet）にして返す。存在しなければ空集合。
fn string_set(schema: &Value, keyword: &str) -> BTreeSet<String> {
    schema
        .get(keyword)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

// 【補足】オブジェクト型の比較:
//   1. portable の各プロパティが live にも存在し、プロパティ単位のスキーマが包含関係にあること（再帰）
//   2. live が必須（required）とするキーは portable でも必須であること
//      （portable で省略可能なのに live で必須だと、SDK 利用者が省略した呼び出しが拒否される）
//   3. additionalProperties: 省略時は true（追加キー許可）とみなし、portable が許可・live が拒否なら違反
fn compare_object(path: &str, portable: &Value, live: &Value, violations: &mut Vec<String>) {
    let portable_properties = portable.get("properties").and_then(Value::as_object);
    let live_properties = live.get("properties").and_then(Value::as_object);

    if let Some(portable_properties) = portable_properties {
        let Some(live_properties) = live_properties else {
            violations.push(format!(
                "{path}: portable declares properties but live schema does not"
            ));
            return;
        };
        for (name, portable_property) in portable_properties {
            let property_path = format!("{path}.properties.{name}");
            let Some(live_property) = live_properties.get(name) else {
                violations.push(format!("{property_path}: missing from live schema"));
                continue;
            };
            compare_schema(&property_path, portable_property, live_property, violations);
        }
    }

    let portable_required = string_set(portable, "required");
    let live_required = string_set(live, "required");
    for required in live_required.difference(&portable_required) {
        violations.push(format!(
            "{path}: live requires `{required}` but portable clients may omit it"
        ));
    }

    let portable_additional = portable
        .get("additionalProperties")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let live_additional = live
        .get("additionalProperties")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if portable_additional && !live_additional {
        violations.push(format!(
            "{path}: portable permits additional properties but live rejects them"
        ));
    }
}

// 【補足】テスト: 包含関係の判定が期待どおりに OK / 違反を返すかを、小さなスキーマ例で検証する。
#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    // 【補足】portable が live より狭い（integer かつ下限 1、scope は const、required が多い）なら違反なしになること。
    // live にだけある pid プロパティは portable で使わないので問題にならない。
    #[test]
    fn narrower_portable_object_is_accepted() {
        let portable = json!({
            "type": "object",
            "required": ["x", "scope"],
            "properties": {
                "x": { "type": "integer", "minimum": 1 },
                "scope": { "const": "desktop" }
            },
            "additionalProperties": false
        });
        let live = json!({
            "type": "object",
            "required": ["x"],
            "properties": {
                "x": { "type": "number", "minimum": 0 },
                "scope": { "type": "string", "enum": ["window", "desktop"] },
                "pid": { "type": "integer" }
            },
            "additionalProperties": false
        });
        assert!(schema_subset_violations(&portable, &live).is_empty());
    }

    // 【補足】portable のプロパティ x が live に無い、かつ live が必須にする pid を portable が要求しない → 両方とも違反として報告されること。
    #[test]
    fn missing_property_and_live_requirement_fail() {
        let portable = json!({
            "type": "object",
            "properties": { "x": { "type": "number" } },
            "additionalProperties": false
        });
        let live = json!({
            "type": "object",
            "required": ["pid"],
            "properties": { "pid": { "type": "integer" } },
            "additionalProperties": false
        });
        let violations = schema_subset_violations(&portable, &live);
        assert!(violations
            .iter()
            .any(|value| value.contains("properties.x")));
        assert!(violations
            .iter()
            .any(|value| value.contains("requires `pid`")));
    }

    // 【補足】portable の enum に live に無い値 2 がある、下限が live より緩い → それぞれ違反になること。
    #[test]
    fn broader_enum_and_bounds_fail() {
        let portable = json!({ "type": "integer", "enum": [1, 2], "minimum": 0 });
        let live = json!({ "type": "integer", "enum": [1], "minimum": 1 });
        let violations = schema_subset_violations(&portable, &live);
        assert!(violations
            .iter()
            .any(|value| value.contains("portable value 2")));
        assert!(violations.iter().any(|value| value.contains("minimum")));
    }

    // 【補足】未対応の検証キーワード（pattern）は「安全側に失敗（fail closed）」し、違反がちょうど 1 件報告されること。
    #[test]
    fn unknown_validation_keyword_fails_closed() {
        let portable = json!({ "type": "string", "pattern": "^[a-z]+$" });
        let live = json!({ "type": "string" });
        let violations = schema_subset_violations(&portable, &live);
        assert_eq!(violations.len(), 1);
        assert!(violations[0].contains("unsupported portable schema keyword `pattern`"));
    }

    // 【補足】未対応の構造（anyOf）でも両スキーマが完全一致なら包含関係は自明なので違反なしになること。
    #[test]
    fn identical_unknown_schema_is_a_proven_subset() {
        let schema = json!({
            "anyOf": [
                { "type": "string" },
                { "type": "null" }
            ]
        });
        assert!(schema_subset_violations(&schema, &schema).is_empty());
    }

    // 【補足】portable が追加プロパティを許す（省略 = true）のに live が拒否する場合は違反になること。
    #[test]
    fn additional_property_domain_must_be_accepted_live() {
        let portable = json!({ "type": "object" });
        let live = json!({ "type": "object", "additionalProperties": false });
        let violations = schema_subset_violations(&portable, &live);
        assert!(violations
            .iter()
            .any(|value| value.contains("portable permits additional properties")));
    }
}
