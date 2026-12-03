use super::bindings::*;
// 【補足】このファイルの役割: AX 要素からテキストを「書式付き」で読み取り、Markdown 風の文字列に変換する。
// - read_rich_text(): AXTextArea の属性付き文字列（太字・斜体・下線・取り消し線・上付き/下付き・リンク）を
//   Markdown に変換する。ax/tree.rs のツリー走査と tools/select_text.rs から呼ばれる
// - associated_title(): ラベル要素（AXTitleUIElement）からタイトルを読む（ax/tree.rs）
// - element_url() / markdown_link(): リンクの URL 取得と Markdown リンク生成（tree.rs, projection.rs, set_value.rs）
// 重要なのは RichText::source_offsets で、Markdown 上の位置から元テキスト上の位置（UTF-16 単位）へ
// 対応付けられる。select_text が Markdown で指定された範囲を、実際の AXSelectedTextRange に
// 変換するのに使う。macOS の文字列位置は UTF-16 単位なので、Rust の UTF-8 文字列とは別に数える必要がある。
use core_foundation::{
    attributed_string::{
        CFAttributedStringGetAttributes, CFAttributedStringGetLength, CFAttributedStringGetString,
        CFAttributedStringGetTypeID, CFAttributedStringRef,
    },
    base::{CFGetTypeID, CFRange, CFType, CFTypeRef, TCFType},
    boolean::{CFBoolean, CFBooleanGetTypeID},
    dictionary::{CFDictionaryGetTypeID, CFDictionaryGetValue, CFDictionaryRef},
    number::{kCFNumberDoubleType, CFNumberGetTypeID, CFNumberGetValue},
    string::{CFString, CFStringRef},
    url::{CFURLGetString, CFURLGetTypeID},
};

// 【補足】パラメータ付き属性（範囲を渡して属性付き文字列を得る等）の読み取り関数と、
// 属性付き文字列に含まれる書式キー（フォント、下線、リンクなど）の定数を FFI で宣言する。
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXUIElementCopyParameterizedAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        parameter: CFTypeRef,
        value: *mut CFTypeRef,
    ) -> AXError;
    static kAXFontTextAttribute: CFStringRef;
    static kAXFontNameKey: CFStringRef;
    static kAXFontSizeKey: CFStringRef;
    static kAXUnderlineTextAttribute: CFStringRef;
    static kAXStrikethroughTextAttribute: CFStringRef;
    static kAXSuperscriptTextAttribute: CFStringRef;
    static kAXLinkTextAttribute: CFStringRef;
}

// 【補足】フォント名から実際のフォントを作り、太字・斜体などの特性（symbolic traits）を調べるための CoreText 関数。
#[link(name = "CoreText", kind = "framework")]
extern "C" {
    fn CTFontCreateWithName(name: CFStringRef, size: f64, matrix: CFTypeRef) -> CFTypeRef;
    fn CTFontGetSymbolicTraits(font: CFTypeRef) -> u32;
}

// 【補足】以下の小さなヘルパーは CF の値を型を確認しながら Rust の値に変換する。
// CF の値は「何でも入る」CFTypeRef（Java の Object に近い）なので、型 ID を比べてから変換する。
unsafe fn copy_attribute(element: AXUIElementRef, name: &str) -> Option<CFType> {
    let name = CFString::new(name);
    let mut value = std::ptr::null();
    let status = AXUIElementCopyAttributeValue(element, name.as_concrete_TypeRef(), &mut value);
    let value = (!value.is_null()).then(|| CFType::wrap_under_create_rule(value));
    (status == kAXErrorSuccess).then_some(value).flatten()
}

unsafe fn string(value: CFTypeRef) -> Option<String> {
    if value.is_null() || CFGetTypeID(value) != CFString::type_id() {
        return None;
    }
    Some(CFString::wrap_under_get_rule(value.cast()).to_string())
}

// 【補足】CFNumber だけでなく CFBoolean も 0.0 / 1.0 として受け付ける（アプリによって下線等の値の型が違うため）。
unsafe fn number(value: CFTypeRef) -> Option<f64> {
    if value.is_null() {
        return None;
    }
    if CFGetTypeID(value) == CFBooleanGetTypeID() {
        return Some(f64::from(bool::from(CFBoolean::wrap_under_get_rule(
            value.cast(),
        ))));
    }
    let mut result = 0.0;
    (CFGetTypeID(value) == CFNumberGetTypeID()
        && CFNumberGetValue(
            value.cast(),
            kCFNumberDoubleType,
            (&mut result as *mut f64).cast(),
        ))
    .then_some(result)
}

unsafe fn attribute(attributes: CFDictionaryRef, key: CFStringRef) -> CFTypeRef {
    CFDictionaryGetValue(attributes, key.cast())
}

// 【補足】入力欄などに付いたラベル要素（AXTitleUIElement）を読み、その要素の識別情報とタイトル文字列を返す。
// タイトルは AXTitle を優先し、空なら AXValue を使う。`complete` は読み取りが途中で失敗していないかを
// 呼び出し側に伝えるフラグで、`&=` で 1 つでも不完全なら false になる。
pub(super) unsafe fn associated_title(
    element: AXUIElementRef,
    complete: &mut bool,
) -> Option<(super::tree::AXIdentity, Option<String>)> {
    let label = copy_element_attr_with_status(element, "AXTitleUIElement");
    *complete &= label.complete;
    let label = CFType::wrap_under_create_rule(label.value?.cast());
    let element = label.as_CFTypeRef() as AXUIElementRef;
    let title = copy_string_attr_with_status(element, "AXTitle");
    *complete &= title.complete;
    let title = title.value.filter(|value| !value.is_empty()).or_else(|| {
        let value = copy_string_attr_with_status(element, "AXValue");
        *complete &= value.complete;
        value.value.filter(|value| !value.is_empty())
    });
    Some((super::tree::AXIdentity::retained(element), title))
}

pub(crate) unsafe fn element_url(element: AXUIElementRef) -> Option<String> {
    let value = copy_attribute(element, "AXURL")?;
    url(value.as_CFTypeRef())
}

// 【補足】URL 値は CFURL の場合と単なる文字列の場合があるので、両方を文字列に変換する。
unsafe fn url(value: CFTypeRef) -> Option<String> {
    if value.is_null() {
        None
    } else if CFGetTypeID(value) == CFURLGetTypeID() {
        string(CFURLGetString(value.cast()).cast())
    } else {
        string(value)
    }
}

// 【補足】Markdown で特別な意味を持つ文字の前に `\` を付けて、ただの文字として表示させる。
fn escape_markdown(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for character in text.chars() {
        if matches!(character, '\\' | '*' | '_' | '[' | ']' | '<' | '>') {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    escaped
}

// 【補足】リンク先 URL は `<...>` で囲んで出力するので、それを壊す文字（`<` `>` `\` 改行）を % エンコードする。
fn markdown_destination(url: &str) -> String {
    url.replace('\\', "%5C")
        .replace('<', "%3C")
        .replace('>', "%3E")
        .replace('\n', "%0A")
        .replace('\r', "%0D")
}

pub(super) fn markdown_link(text: &str, url: &str) -> String {
    format!(
        "[{}](<{}>)",
        escape_markdown(text),
        markdown_destination(url)
    )
}

// 【補足】書式付きテキストの読み取り結果。
// - text: 元のプレーンテキスト
// - markdown: 書式を Markdown 記法にしたテキスト
// - source_offsets: markdown の UTF-16 位置 i → text の UTF-16 位置 への対応表（長さは markdown の長さ + 1）
#[derive(Debug, Clone)]
pub struct RichText {
    pub text: String,
    pub markdown: String,
    pub source_offsets: Vec<usize>,
}

// 【補足】変換中のテキストと位置対応表を一緒に持つ作業用の型。offsets[i] は、出力テキストの
// UTF-16 位置 i が元テキストのどの位置に当たるかを表す。追加した記号（`*` や `<u>` など）の位置は、
// 隣接する元テキストの位置に対応付ける。
#[derive(Default)]
struct MappedText {
    text: String,
    offsets: Vec<usize>,
}

impl MappedText {
    // 【補足】プレーンテキストから MappedText を作る。escape が真なら Markdown の特殊文字をエスケープし、
    // 追加した `\` は直後の文字と同じ元位置に対応付ける。絵文字など UTF-16 で 2 単位になる文字は
    // len_utf16() の数だけ位置を進める。
    fn plain(text: &str, escape: bool) -> Self {
        let mut value = Self {
            text: String::new(),
            offsets: vec![0],
        };
        let mut offset = 0;
        for character in text.chars() {
            if escape && matches!(character, '\\' | '*' | '_' | '[' | ']' | '<' | '>') {
                value.text.push('\\');
                value.offsets.push(offset);
            }
            value.text.push(character);
            for _ in 0..character.len_utf16() {
                offset += 1;
                value.offsets.push(offset);
            }
        }
        value
    }

    // 【補足】前後に記号（例: `**` と `**`）を付ける。prefix の位置は元テキストの先頭（0）、
    // suffix の位置は末尾に対応付ける。
    fn wrap(self, prefix: &str, suffix: &str) -> Self {
        let length = *self.offsets.last().unwrap_or(&0);
        let mut offsets = vec![0; prefix.encode_utf16().count()];
        offsets.extend(self.offsets);
        offsets.extend(std::iter::repeat_n(length, suffix.encode_utf16().count()));
        Self {
            text: format!("{prefix}{}{suffix}", self.text),
            offsets,
        }
    }

    // 【補足】別の MappedText を後ろに連結する。other の位置は自分の末尾位置（base）だけずらして足す。
    // other.offsets の先頭（0）は自分の末尾と同じ位置なので skip(1) で重複を避ける。
    fn append(&mut self, other: Self) {
        let base = *self.offsets.last().unwrap_or(&0);
        if self.offsets.is_empty() {
            self.offsets.push(0);
        }
        self.text.push_str(&other.text);
        self.offsets.extend(
            other
                .offsets
                .into_iter()
                .skip(1)
                .map(|offset| base + offset),
        );
    }
}

// 【補足】1 区間（run）の書式。traits はフォント特性のビット（1 = 斜体、2 = 太字）、
// script は 1 = 上付き、-1 = 下付き、0 = 通常。PartialEq を導出して、同じ書式の隣接区間をまとめるのに使う。
#[derive(Default, PartialEq, Eq)]
struct TextStyle {
    traits: u32,
    underline: bool,
    strikethrough: bool,
    script: i8,
    link: Option<String>,
}

impl TextStyle {
    // 【補足】1 区間のテキストを書式付き Markdown にする。行ごとに処理し、行頭・行末の空白は記号の外に出す
    // （`** text**` のように空白が記号の内側に入ると Markdown として解釈されないため）。
    // 内側から 斜体 → 太字 → 取り消し線 → 下線 → 上付き/下付き → リンク の順に包む。
    fn render_mapped(&self, text: &str) -> MappedText {
        let mut rendered = MappedText::default();
        for line in text.split_inclusive('\n') {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                rendered.append(MappedText::plain(line, false));
                continue;
            }
            let start = line.len() - line.trim_start().len();
            let end = start + trimmed.len();
            let mut content = MappedText::plain(trimmed, true);
            if self.traits & 1 != 0 {
                content = content.wrap("*", "*");
            }
            if self.traits & 2 != 0 {
                content = content.wrap("**", "**");
            }
            if self.strikethrough {
                content = content.wrap("~~", "~~");
            }
            if self.underline {
                content = content.wrap("<u>", "</u>");
            }
            if self.script > 0 {
                content = content.wrap("<sup>", "</sup>");
            } else if self.script < 0 {
                content = content.wrap("<sub>", "</sub>");
            }
            if let Some(target) = &self.link {
                content = content.wrap("[", &format!("](<{}>)", markdown_destination(target)));
            }
            rendered.append(MappedText::plain(&line[..start], false));
            rendered.append(content);
            rendered.append(MappedText::plain(&line[end..], false));
        }
        rendered
    }
}

// 【補足】属性辞書（CFDictionary）から TextStyle を作る。フォントは名前とサイズから実フォントを作って
// 太字/斜体のビットだけ取り出す（& 3）。リンクは AX 要素の場合と URL 値の場合の両方に対応する。
unsafe fn text_style(attributes: CFDictionaryRef) -> TextStyle {
    let mut style = TextStyle::default();
    let font = attribute(attributes, kAXFontTextAttribute);
    if !font.is_null() && CFGetTypeID(font) == CFDictionaryGetTypeID() {
        let name = attribute(font.cast(), kAXFontNameKey);
        if string(name).is_some() {
            let size = number(attribute(font.cast(), kAXFontSizeKey))
                .filter(|size| size.is_finite() && *size > 0.0)
                .unwrap_or(12.0);
            let font = CTFontCreateWithName(name.cast(), size, std::ptr::null());
            if !font.is_null() {
                let font = CFType::wrap_under_create_rule(font);
                style.traits = CTFontGetSymbolicTraits(font.as_CFTypeRef()) & 3;
            }
        }
    }
    style.strikethrough =
        number(attribute(attributes, kAXStrikethroughTextAttribute)).is_some_and(|v| v != 0.0);
    style.underline =
        number(attribute(attributes, kAXUnderlineTextAttribute)).is_some_and(|v| v != 0.0);
    style.script = number(attribute(attributes, kAXSuperscriptTextAttribute))
        .map(|value| {
            if value > 0.0 {
                1
            } else if value < 0.0 {
                -1
            } else {
                0
            }
        })
        .unwrap_or_default();
    let link = attribute(attributes, kAXLinkTextAttribute);
    style.link = if !link.is_null() && CFGetTypeID(link) == AXUIElementGetTypeID() {
        element_url(link as AXUIElementRef)
    } else {
        url(link)
    };
    style
}

// 【補足】属性付き文字列（CFAttributedString）全体を RichText に変換する。手順:
// 1. 文字列を UTF-16 に変換し、長さが CF 側の長さと一致することを確認する
// 2. 先頭から順に「同じ属性が続く範囲（run）」を取得し、TextStyle に変換する。
//    書式が同じ隣接 run は連結する（言語属性など無関係な境界で記号が分断されないように）
// 3. どこにも書式がなければエスケープもしないプレーンテキストを、書式があれば run ごとに Markdown を生成する
// 範囲が不正（サロゲートペアの途中で区切られる等）な場合は None を返し、呼び出し側は通常の値表示に戻る。
unsafe fn render_attributed(value: CFTypeRef) -> Option<RichText> {
    if value.is_null() || CFGetTypeID(value) != CFAttributedStringGetTypeID() {
        return None;
    }
    let attributed = value as CFAttributedStringRef;
    let text = string(CFAttributedStringGetString(attributed).cast())?;
    let utf16 = text.encode_utf16().collect::<Vec<_>>();
    let length = CFAttributedStringGetLength(attributed);
    if length < 0 || length as usize != utf16.len() {
        return None;
    }
    let mut runs: Vec<(TextStyle, String)> = Vec::new();
    let mut index = 0;
    while index < length {
        let mut range = CFRange {
            location: 0,
            length: 0,
        };
        let attributes = CFAttributedStringGetAttributes(attributed, index, &mut range);
        let end = range.location.checked_add(range.length)?;
        if attributes.is_null() || range.location > index || end <= index || end > length {
            return None;
        }
        let run = String::from_utf16(&utf16[index as usize..end as usize]).ok()?;
        let style = text_style(attributes);
        if let Some(previous) = runs.last_mut().filter(|previous| previous.0 == style) {
            previous.1.push_str(&run);
        } else {
            runs.push((style, run));
        }
        index = end;
    }
    let styled = runs.iter().any(|(style, _)| *style != TextStyle::default());
    let mapped = if styled {
        let mut mapped = MappedText::default();
        for (style, run) in runs {
            mapped.append(style.render_mapped(&run));
        }
        mapped
    } else {
        MappedText::plain(&text, false)
    };
    Some(RichText {
        markdown: mapped.text,
        text,
        source_offsets: mapped.offsets,
    })
}

// 【補足】パラメータ付き属性を読み、結果を RichText に変換する。
unsafe fn parameterized(
    element: AXUIElementRef,
    name: &str,
    parameter: CFTypeRef,
) -> Option<RichText> {
    let name = CFString::new(name);
    let mut value = std::ptr::null();
    let status = AXUIElementCopyParameterizedAttributeValue(
        element,
        name.as_concrete_TypeRef(),
        parameter,
        &mut value,
    );
    let value = (!value.is_null()).then(|| CFType::wrap_under_create_rule(value));
    if status != kAXErrorSuccess {
        return None;
    }
    render_attributed(value?.as_CFTypeRef())
}

// 【補足】書式付きテキストを読む入口。現在は AXTextArea だけが対象で、ソースコード表示用の
// テキストエリアは除外する（コードを Markdown として装飾すると誤解を招くため【推測】）。
// 全文の範囲（0〜UTF-16 長）を AXValue で包んで AXAttributedStringForRange を読み、
// 得たテキストが AXValue と一致するときだけ採用する（途中で値が変わった場合の不整合を避ける）。
pub(crate) unsafe fn read_rich_text(
    element: AXUIElementRef,
    role: &str,
    value: Option<&str>,
) -> Option<RichText> {
    match role {
        "AXTextArea" => {
            if copy_string_attr(element, "AXTextualContext").as_deref()
                == Some("AXTextualContextSourceCode")
            {
                return None;
            }
            let text = value?;
            let range = CFRange {
                location: 0,
                length: text.encode_utf16().count().try_into().ok()?,
            };
            if range.length == 0 {
                return None;
            }
            let parameter = AXValueCreate(kAXValueCFRangeType, (&range as *const CFRange).cast());
            if parameter.is_null() {
                return None;
            }
            let parameter = CFType::wrap_under_create_rule(parameter.cast());
            let rich = parameterized(
                element,
                "AXAttributedStringForRange",
                parameter.as_CFTypeRef(),
            )?;
            (rich.text == text).then_some(rich)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core_foundation::{
        attributed_string::{CFAttributedStringSetAttribute, CFMutableAttributedString},
        boolean::CFBoolean,
        dictionary::CFDictionary,
        number::CFNumber,
    };

    // 【補足】書式記号やエスケープを付けた後も、source_offsets で絵文字・漢字・英字の位置が元テキストへ正しく
    // 戻せること、対応表の長さと末尾値、単調増加であることを確認する（select_text の範囲変換の前提）。
    #[test]
    fn formatting_maps_visible_utf16_boundaries_to_source() {
        let style = TextStyle {
            traits: 3,
            underline: true,
            link: Some("https://example.com".into()),
            ..Default::default()
        };
        let mapped = style.render_mapped(" A🙂_[中]\nnext ");
        assert_eq!(mapped.offsets.len(), mapped.text.encode_utf16().count() + 1);
        for target in ["A", "🙂", "中", "next"] {
            let start = mapped.text.find(target).unwrap();
            let start = mapped.text[..start].encode_utf16().count();
            let end = start + target.encode_utf16().count();
            let utf16: Vec<_> = " A🙂_[中]\nnext ".encode_utf16().collect();
            assert_eq!(
                String::from_utf16(&utf16[mapped.offsets[start]..mapped.offsets[end]]).unwrap(),
                target
            );
        }
        assert_eq!(
            *mapped.offsets.last().unwrap(),
            " A🙂_[中]\nnext ".encode_utf16().count()
        );
        assert!(mapped.offsets.windows(2).all(|pair| pair[0] <= pair[1]));
    }

    // 【補足】実際の CFAttributedString で、絵文字に下線、漢字に取り消し線を付けたとき、
    // それぞれが独立した記号で囲まれ、Unicode が壊れないことを確認する。
    #[test]
    fn real_attributed_string_runs_preserve_unicode_and_independent_styles() {
        let mut value = CFMutableAttributedString::new();
        value.replace_str(
            &CFString::new("A🙂 中文 end\n"),
            CFRange {
                location: 0,
                length: 0,
            },
        );
        unsafe {
            core_foundation::attributed_string::CFAttributedStringSetAttribute(
                value.as_concrete_TypeRef(),
                CFRange {
                    location: 1,
                    length: 2,
                },
                kAXUnderlineTextAttribute,
                CFNumber::from(1).as_CFTypeRef(),
            );
            core_foundation::attributed_string::CFAttributedStringSetAttribute(
                value.as_concrete_TypeRef(),
                CFRange {
                    location: 4,
                    length: 2,
                },
                kAXStrikethroughTextAttribute,
                CFBoolean::true_value().as_CFTypeRef(),
            );
            let rendered = render_attributed(value.as_CFTypeRef()).unwrap();
            assert_eq!(rendered.text, "A🙂 中文 end\n");
            assert_eq!(rendered.markdown, "A<u>🙂</u> ~~中文~~ end\n");
        }
    }

    // 【補足】書式が一切ない場合は Markdown エスケープを加えず、元テキストそのままになることを確認する。
    #[test]
    fn unstyled_attributed_text_does_not_add_markdown_escapes() {
        let value = core_foundation::attributed_string::CFAttributedString::new(&CFString::new(
            "  x_[y]*\n",
        ));
        let rendered = unsafe { render_attributed(value.as_CFTypeRef()) }.unwrap();
        assert_eq!(rendered.text, rendered.markdown);
        assert_eq!(rendered.text, "  x_[y]*\n");
    }

    // 【補足】リンクのラベルは Markdown エスケープ、リンク先は `<>` 内を壊す文字を % エンコードすることを確認する。
    #[test]
    fn links_escape_labels_and_destination_boundaries() {
        assert_eq!(
            markdown_link("[open]*", "https://example.test/a)b>\n"),
            "[\\[open\\]\\*](<https://example.test/a)b%3E%0A>)"
        );
    }

    // 【補足】太字斜体フォントとリンクが全体に付き、一部にだけ無関係な言語属性（AXLanguage）が付いても、
    // 区間が分断されず 1 つの `[***...***](<url>)` になり、行頭の空白は記号の外に出ることを確認する。
    #[test]
    fn real_font_link_runs_keep_combined_styles_and_ignore_irrelevant_boundaries() {
        let mut value = CFMutableAttributedString::new();
        value.replace_str(
            &CFString::new("  Hello 中文\n"),
            CFRange {
                location: 0,
                length: 0,
            },
        );
        unsafe {
            let font = CFDictionary::from_CFType_pairs(&[
                (
                    CFString::wrap_under_get_rule(kAXFontNameKey).as_CFType(),
                    CFString::new("Helvetica-BoldOblique").as_CFType(),
                ),
                (
                    CFString::wrap_under_get_rule(kAXFontSizeKey).as_CFType(),
                    CFNumber::from(12).as_CFType(),
                ),
            ]);
            let full = CFRange {
                location: 0,
                length: 11,
            };
            CFAttributedStringSetAttribute(
                value.as_concrete_TypeRef(),
                full,
                kAXFontTextAttribute,
                font.as_CFTypeRef(),
            );
            CFAttributedStringSetAttribute(
                value.as_concrete_TypeRef(),
                full,
                kAXLinkTextAttribute,
                CFString::new("https://example.test/").as_CFTypeRef(),
            );
            CFAttributedStringSetAttribute(
                value.as_concrete_TypeRef(),
                CFRange {
                    location: 2,
                    length: 3,
                },
                CFString::new("AXLanguage").as_concrete_TypeRef(),
                CFString::new("en").as_CFTypeRef(),
            );
            let rendered = render_attributed(value.as_CFTypeRef()).unwrap();
            assert_eq!(rendered.text, "  Hello 中文\n");
            assert_eq!(
                rendered.markdown,
                "  [***Hello 中文***](<https://example.test/>)\n"
            );
        }
    }

    // 【補足】上付き・下付きが <sup> / <sub> として区別されることを確認する（H2O と x² の意味が変わらないように）。
    #[test]
    fn real_superscript_and_subscript_preserve_distinct_formula_meaning() {
        let mut value = CFMutableAttributedString::new();
        value.replace_str(
            &CFString::new("H2O x2"),
            CFRange {
                location: 0,
                length: 0,
            },
        );
        unsafe {
            for (location, script) in [(1, -1), (5, 1)] {
                CFAttributedStringSetAttribute(
                    value.as_concrete_TypeRef(),
                    CFRange {
                        location,
                        length: 1,
                    },
                    kAXSuperscriptTextAttribute,
                    CFNumber::from(script).as_CFTypeRef(),
                );
            }
            let rendered = render_attributed(value.as_CFTypeRef()).unwrap();
            assert_eq!(rendered.markdown, "H<sub>2</sub>O x<sup>2</sup>");
        }
    }

    // 【補足】絵文字（UTF-16 で 2 単位）の途中で属性範囲が区切られた場合、テキストを壊さず None で
    // フォールバックすることを確認する。
    #[test]
    fn invalid_unicode_attribute_boundary_falls_back_instead_of_changing_text() {
        let mut value = CFMutableAttributedString::new();
        value.replace_str(
            &CFString::new("🙂"),
            CFRange {
                location: 0,
                length: 0,
            },
        );
        unsafe {
            CFAttributedStringSetAttribute(
                value.as_concrete_TypeRef(),
                CFRange {
                    location: 0,
                    length: 1,
                },
                kAXUnderlineTextAttribute,
                CFNumber::from(1).as_CFTypeRef(),
            );
            assert!(render_attributed(value.as_CFTypeRef()).is_none());
        }
    }
}
