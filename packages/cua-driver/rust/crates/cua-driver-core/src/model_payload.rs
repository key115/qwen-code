//! Reversible filtering for text crossing the model-facing MCP boundary.
//!
//! モデル向けの MCP 境界を通るテキストに対する可逆フィルター。

// 【補足】このファイルの役割: MCP でモデル（LLM）とやり取りするテキストから特定の語を
// 可逆なトークンに置き換え、モデルから返ってきた引数では元に戻すフィルター。
// 【推測】一部の API 経路が特定の製品名・社名を含むリクエストを拒否するため、それを避ける目的
// （packages/mobile-mcp/src/payload-filter.ts にも同じ目的の TypeScript 実装がある）。
// - 有効化: 環境変数 MCP_MODEL_PAYLOAD_FILTER がちょうど "1" のときだけ。
// - 呼び出し元: crates/cua-driver-core/src/protocol.rs
//   - ツール結果やエラー文を返すとき → encode_value / encode_text（符号化）
//   - tools/call のツール名・引数を受け取ったとき → decode_text / decode_value（復号）
// - 例: "Open Qwen" → "Open __cuaf_5177656E__"（"Qwen" の UTF-8 バイトを 16 進で表したもの）。

use std::borrow::Cow;
use std::ffi::OsStr;

use serde_json::{Map, Value};

// 【補足】符号化トークンの形式は `__cuaf_<16進数>__`。
const TOKEN_PREFIX: &str = "__cuaf_";
const TOKEN_SUFFIX: &str = "__";

const FILTER_ENV: &str = "MCP_MODEL_PAYLOAD_FILTER";

// 【補足】フィルターを使うかどうか。protocol.rs が応答・要求のたびに呼ぶ。
// `pub(crate)` は「同じクレート内からだけ見える」可視性（Java のパッケージプライベートに近い）。
pub(crate) fn is_enabled() -> bool {
    is_enabled_value(std::env::var_os(FILTER_ENV).as_deref())
}

fn is_enabled_value(value: Option<&OsStr>) -> bool {
    value == Some(OsStr::new("1"))
}

// 【補足】フィルター対象の語（英字は大文字小文字を区別しない）。
const ASCII_TERMS: &[&str] = &[
    "qwen",
    "dashscope",
    "alibaba",
    "aliyun",
    "aliyuncs",
    "alicloud",
    "tongyi",
    "qianwen",
    "bailian",
    "modelscope",
    "damo",
    "lingma",
    "wanx",
    "alipay",
    "antfin",
    "yuque",
    "dingtalk",
    "taobao",
    "tmall",
    "qoder",
    "maxcompute",
];

const CHINESE_TERMS: &[&str] = &[
    "通义",
    "千问",
    "阿里",
    "百炼",
    "魔搭",
    "达摩",
    "灵码",
    "万相",
    "支付宝",
    "蚂蚁",
    "语雀",
    "钉钉",
    "淘宝",
    "天猫",
];

// 【補足】区切り文字（なし / "-" / "_" / " "）を挟んだ表記ゆれも検出するための語の組。
// 例: ("dash", "scope") は "dashscope"、"Dash-Scope"、"dash_scope"、"Dash Scope" に一致する。
const SEPARATOR_PATTERNS: &[(&str, &str)] = &[
    ("q", "wen"),
    ("dash", "scope"),
    ("ali", "baba"),
    ("ali", "yun"),
    ("ali", "cloud"),
    ("tong", "yi"),
    ("qian", "wen"),
    ("ant", "group"),
];

/// Encode filtered substrings without hiding the surrounding text. The token
/// contains only a reserved prefix plus hexadecimal UTF-8 bytes, so it can be
/// returned as a later tool argument and decoded without process-local state.
///
/// 周囲のテキストを隠さず、フィルター対象の部分文字列を符号化する。トークンに
/// は予約済みの接頭辞と UTF-8 バイトの 16 進表記だけを含める。このため後続の
/// ツール引数として送り返した際に、プロセス内の状態に依存せず復号できる。
pub(crate) fn encode_text(input: &str) -> Cow<'_, str> {
    // 【補足】先頭から 1 文字ずつ走査し、対象語に一致した箇所だけトークンに置き換える。
    // - 入力にもともと `__cuaf_` という文字列が含まれていたら、それ自体も符号化する。
    //   こうしないと、復号時に本物のトークンと区別できなくなるため（エスケープ処理）。
    // - `Cow`（Clone on Write）は「借用したまま」か「新しく作った String」かを表す型。
    //   置換が一度も起きなければ元の文字列を借用して返し、無駄なコピーを避ける。
    //   output が None のままなら未置換、最初に一致した時点で String を作る。
    let mut output: Option<String> = None;
    let mut offset = 0;

    while offset < input.len() {
        let tail = &input[offset..];
        let matched_len = if tail.starts_with(TOKEN_PREFIX) {
            Some(TOKEN_PREFIX.len())
        } else {
            filtered_match_len(tail)
        };

        if let Some(len) = matched_len {
            let out = output.get_or_insert_with(|| {
                let mut out = String::with_capacity(input.len() + 16);
                out.push_str(&input[..offset]);
                out
            });
            push_token(out, &input.as_bytes()[offset..offset + len]);
            offset += len;
            continue;
        }

        let ch = tail.chars().next().expect("non-empty tail");
        if let Some(out) = output.as_mut() {
            out.push(ch);
        }
        offset += ch.len_utf8();
    }

    match output {
        Some(output) => Cow::Owned(output),
        None => Cow::Borrowed(input),
    }
}

/// Decode aliases previously produced by [`encode_text`]. Malformed tokens
/// remain literal text. Decoding is deliberately one pass: an escaped literal
/// token prefix must be restored as data, not interpreted a second time.
///
/// [`encode_text`] が生成した別名を復号する。不正な形式のトークンは
/// テキストのまま残す。意図的に一度だけ復号し、文字列としてエスケープされた
/// トークンの接頭辞はデータとして復元する。復元した内容は再解釈しない。
pub(crate) fn decode_text(input: &str) -> Cow<'_, str> {
    // 【補足】`__cuaf_` を探し、続く `__` までの 16 進部分を UTF-8 として復号できれば元の文字列に戻す。
    // 復号できない（奇数桁・16 進以外・不正な UTF-8）場合はそのまま残し、次の位置から探索を続ける。
    // 復号した文字列は出力に書くだけで再走査しないので、二重に解釈されることはない。
    let mut output: Option<String> = None;
    let mut copied_through = 0;
    let mut search_from = 0;

    while let Some(relative_start) = input[search_from..].find(TOKEN_PREFIX) {
        let start = search_from + relative_start;
        let hex_start = start + TOKEN_PREFIX.len();
        let Some(relative_end) = input[hex_start..].find(TOKEN_SUFFIX) else {
            break;
        };
        let hex_end = hex_start + relative_end;
        let token_end = hex_end + TOKEN_SUFFIX.len();

        let Some(decoded) = decode_hex(&input[hex_start..hex_end]) else {
            search_from = hex_start;
            continue;
        };

        let out = output.get_or_insert_with(|| String::with_capacity(input.len()));
        out.push_str(&input[copied_through..start]);
        out.push_str(&decoded);
        copied_through = token_end;
        search_from = token_end;
    }

    match output {
        Some(mut output) => {
            output.push_str(&input[copied_through..]);
            Cow::Owned(output)
        }
        None => Cow::Borrowed(input),
    }
}

/// Encode every textual key and value in an MCP result. Base64 media data is
/// opaque and must stay byte-for-byte identical.
///
/// MCP の結果にあるテキストのキーと値をすべて符号化する。Base64 の
/// メディアデータは意味を解釈せず、すべてのバイトを元のまま保持する。
pub(crate) fn encode_value(value: &mut Value) {
    transform_value(value, Direction::Encode).expect("encoding is infallible");
}

/// Decode aliases in a tool name/argument value before schema validation and
/// dispatch. A hostile payload can manufacture aliases that collapse two keys;
/// reject that input instead of silently discarding one value.
///
/// ツール名や引数値に含まれる別名を、スキーマ検証とディスパッチの
/// 前に復号する。細工された入力で二つのキーが同じ値に戻る場合
/// は、値の一つを黙って失わないよう、その入力を拒否する。
pub(crate) fn decode_value(value: &mut Value) -> Result<(), String> {
    transform_value(value, Direction::Decode)
}

// 【補足】transform_value の処理方向（符号化／復号）。
#[derive(Clone, Copy)]
enum Direction {
    Encode,
    Decode,
}

// 【補足】JSON を再帰的にたどり、文字列値とオブジェクトのキーをすべて変換する。
// - type が "image" / "audio" のオブジェクトの "data"（Base64 のバイナリ）は変換しない。
//   変換すると画像・音声データが壊れるため。
// - キーを変換した結果、別のキーと重複したら（細工された入力）エラーにする。
// - `std::mem::take` は中身を取り出して空の値と入れ替える関数。所有権を移してから作り直すために使う。
fn transform_value(value: &mut Value, direction: Direction) -> Result<(), String> {
    match value {
        Value::String(text) => {
            let transformed = match direction {
                Direction::Encode => encode_text(text),
                Direction::Decode => decode_text(text),
            };
            if let Cow::Owned(transformed) = transformed {
                *text = transformed;
            }
        }
        Value::Array(items) => {
            for item in items {
                transform_value(item, direction)?;
            }
        }
        Value::Object(object) => {
            let opaque_data = matches!(
                object.get("type").and_then(Value::as_str),
                Some("image" | "audio")
            );
            let original = std::mem::take(object);
            let mut transformed = Map::with_capacity(original.len());

            for (key, mut child) in original {
                let transformed_key = match direction {
                    Direction::Encode => encode_text(&key).into_owned(),
                    Direction::Decode => decode_text(&key).into_owned(),
                };
                if !(opaque_data && key == "data") {
                    transform_value(&mut child, direction)?;
                }
                if transformed.insert(transformed_key, child).is_some() {
                    return Err("decoded payload contains duplicate object keys".to_owned());
                }
            }
            *object = transformed;
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
    Ok(())
}

// 【補足】tail の先頭が対象語に一致すれば、その長さ（バイト数）を返す。複数一致するときは最長のものを採用する。
// `tail.get(..n)` は範囲外や文字境界の途中なら None を返すので、マルチバイト文字でも panic しない。
fn filtered_match_len(tail: &str) -> Option<usize> {
    let mut longest = None;

    for term in ASCII_TERMS.iter().chain(CHINESE_TERMS) {
        if tail
            .get(..term.len())
            .is_some_and(|candidate| candidate.eq_ignore_ascii_case(term))
        {
            longest = Some(longest.map_or(term.len(), |len: usize| len.max(term.len())));
        }
    }

    for (first, second) in SEPARATOR_PATTERNS {
        let Some(first_candidate) = tail.get(..first.len()) else {
            continue;
        };
        if !first_candidate.eq_ignore_ascii_case(first) {
            continue;
        }

        let mut second_start = first.len();
        if matches!(
            tail.as_bytes().get(second_start).copied(),
            Some(b'-' | b'_' | b' ')
        ) {
            second_start += 1;
        }
        let second_end = second_start + second.len();
        if tail
            .get(second_start..second_end)
            .is_some_and(|candidate| candidate.eq_ignore_ascii_case(second))
        {
            longest = Some(longest.map_or(second_end, |len: usize| len.max(second_end)));
        }
    }

    longest
}

// 【補足】バイト列を大文字の 16 進文字列にしてトークンとして出力に追加する。
fn push_token(output: &mut String, bytes: &[u8]) {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";

    output.push_str(TOKEN_PREFIX);
    for byte in bytes {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output.push_str(TOKEN_SUFFIX);
}

// 【補足】16 進文字列をバイト列に戻し、UTF-8 として正しければ String を返す。不正なら None。
fn decode_hex(hex: &str) -> Option<String> {
    if hex.is_empty() || hex.len() % 2 != 0 {
        return None;
    }

    let mut bytes = Vec::with_capacity(hex.len() / 2);
    for pair in hex.as_bytes().chunks_exact(2) {
        let high = hex_nibble(pair[0])?;
        let low = hex_nibble(pair[1])?;
        bytes.push((high << 4) | low);
    }
    String::from_utf8(bytes).ok()
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

// 【補足】ユニットテスト。符号化 → 復号で元に戻ること（往復, round trip）と、
// 符号化後に対象語が残らないことを中心に検証する。
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // 【補足】符号化で変化し、復号で元に戻り、符号化結果に対象語が残っていないことをまとめて確認するヘルパー。
    fn assert_round_trip(input: &str) {
        let encoded = encode_text(input);
        assert_ne!(encoded, input, "expected a filtered match in {input:?}");
        assert_eq!(decode_text(&encoded), input);
        assert!(
            !contains_filtered_term(&encoded),
            "encoded text still contains a filtered term: {encoded}"
        );
    }

    fn contains_filtered_term(text: &str) -> bool {
        let mut offset = 0;
        while offset < text.len() {
            let tail = &text[offset..];
            if filtered_match_len(tail).is_some() {
                return true;
            }
            offset += tail.chars().next().expect("non-empty tail").len_utf8();
        }
        false
    }

    // 【補足】"1" 以外（"true" や " 1" など）では有効にならないことを確認する（誤って有効化されないように）。
    #[test]
    fn filter_opt_in_requires_exact_one() {
        assert!(!is_enabled_value(None));
        for value in ["", "0", "01", "true", "TRUE", "yes", " 1"] {
            assert!(!is_enabled_value(Some(OsStr::new(value))));
        }
        assert!(is_enabled_value(Some(OsStr::new("1"))));
    }

    // 【補足】すべての対象語が、大文字でも正しく往復変換できることを確認する。
    #[test]
    fn filters_every_canonical_term_case_insensitively() {
        for term in ASCII_TERMS {
            assert_round_trip(term);
            assert_round_trip(&term.to_ascii_uppercase());
        }
        for term in CHINESE_TERMS {
            assert_round_trip(term);
        }
    }

    // 【補足】区切り文字の各パターンと、大文字小文字が混在した表記も検出できることを確認する。
    #[test]
    fn filters_supported_separator_variants() {
        for (first, second) in SEPARATOR_PATTERNS {
            for separator in ["", "-", "_", " "] {
                assert_round_trip(&format!("{first}{separator}{second}"));
            }
        }
        assert_round_trip("DaSh_ScOpE");
        assert_round_trip("QIAN-WEN");
        assert_round_trip("Ant Group");
    }

    // 【補足】対象語の前後のテキストはそのまま残り、1 文中の複数の一致がすべて変換されることを確認する。
    #[test]
    fn preserves_surrounding_text_and_multiple_matches() {
        let input = "Open Q-Wen in 阿里 Cloud, then inspect Dash_Scope.";
        let encoded = encode_text(input);
        assert!(encoded.starts_with("Open "));
        assert!(encoded.contains(" in "));
        assert!(encoded.ends_with('.'));
        assert_eq!(decode_text(&encoded), input);
        assert!(!contains_filtered_term(&encoded));
    }

    // 【補足】入力にもともとトークン風の文字列が含まれていても、符号化と復号で元通りになることを確認する。
    #[test]
    fn escapes_a_literal_token_prefix() {
        let input = "literal __cuaf_5177656E__ text";
        let encoded = encode_text(input);
        assert_ne!(encoded, input);
        assert_eq!(decode_text(&encoded), input);
    }

    // 【補足】形式が不正なトークン（空・奇数桁・16 進以外・不正な UTF-8）は復号せずそのまま残すことを確認する。
    #[test]
    fn leaves_invalid_tokens_literal() {
        for input in ["__cuaf___", "__cuaf_0__", "__cuaf_ZZ__", "__cuaf_FF__"] {
            assert_eq!(decode_text(input), input);
        }
    }

    // 【補足】ネストしたキーと値は変換されるが、image / audio の data は 1 バイトも変わらないことを確認する。
    #[test]
    fn recursively_transforms_keys_and_values_but_not_media_data() {
        let mut value = json!({
            "QwenKey": {
                "path": "/Applications/Alibaba Cloud/Qwen.app",
                "nested": ["通义", { "Dash Scope": "百炼" }]
            },
            "content": [
                {
                    "type": "image",
                    "data": "Qwen-DashScope-Alibaba",
                    "annotations": { "label": "Ali Cloud" }
                },
                {
                    "type": "audio",
                    "data": "Qwen-DashScope-Alibaba"
                }
            ]
        });
        let original = value.clone();

        encode_value(&mut value);

        assert!(value.get("QwenKey").is_none());
        assert_eq!(value["content"][0]["data"], original["content"][0]["data"]);
        assert_eq!(value["content"][1]["data"], original["content"][1]["data"]);
        assert_ne!(
            value["content"][0]["annotations"]["label"],
            original["content"][0]["annotations"]["label"]
        );

        decode_value(&mut value).expect("decode");
        assert_eq!(value, original);
    }

    // 【補足】符号化済みキーと生のキーが同じ値に復号される入力は、片方を黙って捨てずにエラーにすることを確認する。
    #[test]
    fn decoding_rejects_object_key_collisions() {
        let encoded_key = encode_text("Qwen").into_owned();
        let mut value = json!({ "Qwen": 1 });
        value.as_object_mut().unwrap().insert(encoded_key, json!(2));

        assert!(decode_value(&mut value).is_err());
    }

    // 【補足】ウィンドウ一覧やプロセス一覧に現れるドライバー自身の実行ファイル名からも対象語が消えることを確認する。
    #[test]
    fn filters_driver_identity_from_observed_windows_apps_and_tree_shapes() {
        let mut value = json!({
            "content": [{
                "type": "text",
                "text": "[{\"app_name\":\"qwen-cua-driver.exe\"}]"
            }],
            "structuredContent": {
                "windows": [{ "app_name": "qwen-cua-driver.exe" }],
                "apps": [{ "name": "qwen-cua-driver.exe" }],
                "processes": [{ "name": "qwen-cua-driver.exe", "pid": 7756 }]
            }
        });
        let original = value.clone();

        encode_value(&mut value);

        let wire = serde_json::to_string(&value).expect("serialize filtered payload");
        assert!(!wire.to_ascii_lowercase().contains("qwen"));
        decode_value(&mut value).expect("decode");
        assert_eq!(value, original);
    }

    // 【補足】対象語を含まないテキストは Cow::Borrowed のまま（コピーなし）で返ることを確認する。
    #[test]
    fn safe_text_is_borrowed_and_unchanged() {
        let input = "ordinary cua-driver payload";
        assert!(matches!(encode_text(input), Cow::Borrowed(_)));
        assert!(matches!(decode_text(input), Cow::Borrowed(_)));
    }
}
