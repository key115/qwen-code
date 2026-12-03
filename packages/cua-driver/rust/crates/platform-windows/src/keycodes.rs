// 【補足】このファイルの役割: キー名（"a"、"Z"、"7" など）を Windows の仮想キーコード
// （Virtual-Key code、VK_*）へ変換する小さな純粋関数を提供する。
// 主な呼び出し元は input/keyboard.rs の key_name_to_vk()。Win32 API に依存しないため、
// lib.rs では `#[cfg(any(target_os = "windows", test))]` として、Windows 以外の開発機でも
// 単体テストだけは実行できるようにしている。

/// Return the Windows virtual-key code for an ASCII letter or digit.
///
/// Windows defines these codes as the corresponding uppercase ASCII value,
/// independent of the active keyboard layout.
///
/// ASCII の英字または数字に対応する Windows の仮想キーコードを返す。
///
/// Windows は使用中のキーボード配列に依存せず、対応する
/// 大文字の ASCII コードを仮想キーコードとして定義している。
///
/// 【補足】`key` がちょうど 1 バイトの ASCII 英数字のときだけ Some を返し、それ以外
/// （空文字、記号、"return" のような名前付きキー、"é" のような複数バイト文字）は None を返す。
/// None の場合、呼び出し側は名前付きキーの表や VkKeyScanW による解決にフォールバックする。
/// 小文字は大文字のコードに変換する（VK_A は 0x41 = 'A' で、Shift の有無は別途扱うため）。
/// `let [byte] = ... else` は Rust のスライスパターンで「要素数がちょうど 1 のときだけ束縛」
/// という意味（Java なら `if (bytes.length != 1) return null;` に相当）。
pub(crate) fn ascii_alphanumeric_virtual_key_code(key: &str) -> Option<u16> {
    let [byte] = key.as_bytes() else {
        return None;
    };
    match byte {
        b'a'..=b'z' => Some((byte - b'a' + b'A') as u16),
        b'A'..=b'Z' | b'0'..=b'9' => Some(*byte as u16),
        _ => None,
    }
}

// 【補足】単体テスト。Win32 API を呼ばないので Windows 以外の CI でも実行される。
// 英字（大小文字とも同じコードになること）、数字、対象外の入力（None になること）の 3 系統を検証する。
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_ascii_letters_to_uppercase_virtual_key_codes() {
        for letter in b'a'..=b'z' {
            let lowercase = char::from(letter).to_string();
            let uppercase = char::from(letter.to_ascii_uppercase()).to_string();
            let expected = (letter - b'a' + b'A') as u16;

            assert_eq!(
                ascii_alphanumeric_virtual_key_code(&lowercase),
                Some(expected)
            );
            assert_eq!(
                ascii_alphanumeric_virtual_key_code(&uppercase),
                Some(expected)
            );
        }
    }

    #[test]
    fn maps_ascii_digits_to_matching_virtual_key_codes() {
        for digit in b'0'..=b'9' {
            let key = char::from(digit).to_string();
            assert_eq!(
                ascii_alphanumeric_virtual_key_code(&key),
                Some(digit as u16)
            );
        }
    }

    // 【補足】空文字・空白・記号・複数文字のキー名・非 ASCII 文字が None になることを確認する。
    // ここで誤って Some を返すと、"return" などが名前付きキーの表に届かず誤ったキーが送られてしまう。
    #[test]
    fn ignores_non_alphanumeric_or_multi_character_names() {
        for key in ["", " ", "/", "return", "é"] {
            assert_eq!(ascii_alphanumeric_virtual_key_code(key), None);
        }
    }
}
