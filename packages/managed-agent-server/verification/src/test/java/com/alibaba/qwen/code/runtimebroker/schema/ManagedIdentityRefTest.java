package com.alibaba.qwen.code.runtimebroker.schema;

import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: ManagedIdentityRef（contracts モジュール）の単体テスト。
// ManagedIdentityRef は「テナント ID・Session ID などの複数要素」を 1 つの可逆な ASCII キーに符号化するクラスで、
// ManagedIdentityRefs の xxxRef() 経由で DB の一意キー等に使われる。
// キーが衝突したり、同じ値に複数の表現があったりすると別リソースの取り違えにつながるため、
// ここでは (1) 往復変換の正しさ、(2) 要素境界と null/空文字の区別、(3) バイト上限の厳密さ、
// (4) 不正な Unicode・非正規形の拒否、を検証する。
// JUnit 5（Jupiter）の @Test メソッドを JUnit が 1 つずつ実行する。モックは使っていない。
class ManagedIdentityRefTest {
    // 【補足】null・空文字・日本語/中国語や区切り文字 '|' '%' を含む値を encode → decode して元に戻ることを確認する。
    // 期待値 "v1|4|8:tenant-1|-|0:|9:" は「形式 v1・要素数 4・8 バイトの tenant-1・null は '-'・空文字は 0:」を意味する。
    // "中文 |%" は UTF-8 で 9 バイトになり、全バイトが %XX にエスケープされる（'|' が値に生で現れないことの確認）。
    // 最後に「ちょうど結果の長さ」を上限にしても同じ結果になる（上限ぴったりは許容）ことも見ている。
    @Test
    void roundTripsAReadableTupleWithNullEmptyAndEscapedComponents() {
        byte[] encoded = ManagedIdentityRef.encode(
                256, "tenant-1", null, "", "中文 |%");
        String text = new String(encoded, StandardCharsets.US_ASCII);
        assertTrue(text.startsWith("v1|4|8:tenant-1|-|0:|9:"));
        assertTrue(text.contains("%E4%B8%AD%E6%96%87%20%7C%25"));
        assertEquals(Arrays.asList("tenant-1", null, "", "中文 |%"),
                ManagedIdentityRef.decode(encoded));
        assertArrayEquals(encoded, ManagedIdentityRef.encode(
                encoded.length, "tenant-1", null, "", "中文 |%"));
    }

    // 【補足】要素の区切り方が違えば必ず別のキーになること（衝突しないこと）を確認する。
    // 単純に文字列連結すると ("ab","c") と ("a","bc") が同じ "abc" になってしまうが、長さ接頭辞があるので区別できる。
    // また値に '|' を含む "ab|c"（1 要素）と ("ab","c")（2 要素）、null と ""、さらに値 "-" と null 表記 "-" も区別できること。
    // `(String) null` のキャストは、可変長引数に「配列 null」ではなく「要素 1 つの null」を渡すため。
    @Test
    void preservesTupleBoundariesAndNullVersusEmpty() {
        assertFalse(Arrays.equals(
                ManagedIdentityRef.encode(128, "ab", "c"),
                ManagedIdentityRef.encode(128, "a", "bc")));
        assertFalse(Arrays.equals(
                ManagedIdentityRef.encode(128, "ab|c"),
                ManagedIdentityRef.encode(128, "ab", "c")));
        assertFalse(Arrays.equals(
                ManagedIdentityRef.encode(128, (String) null),
                ManagedIdentityRef.encode(128, "")));
        assertEquals(List.of("-"), ManagedIdentityRef.decode(
                ManagedIdentityRef.encode(128, "-")));
    }

    // 【補足】バイト上限（byte budget）が「符号化後の正確なバイト数」で判定されることを確認する。
    // 上限ちょうどは成功、1 バイト足りなければ例外。上限 0・要素なし・配列 null も引数エラーになる。
    // 黙って切り詰めると別 ID と衝突し得るため、超過時は fail-closed（例外）であるべき、という仕様の確認。
    @Test
    void enforcesTheExactEncodedByteBudget() {
        byte[] encoded = ManagedIdentityRef.encode(128, "租户");
        assertArrayEquals(encoded,
                ManagedIdentityRef.encode(encoded.length, "租户"));
        assertThrows(IllegalArgumentException.class,
                () -> ManagedIdentityRef.encode(encoded.length - 1, "租户"));
        assertThrows(IllegalArgumentException.class,
                () -> ManagedIdentityRef.encode(0, "tenant"));
        assertThrows(IllegalArgumentException.class,
                () -> ManagedIdentityRef.encode(128));
        assertThrows(IllegalArgumentException.class,
                () -> ManagedIdentityRef.encode(128, (String[]) null));
    }

    // 【補足】文字列中の U+D800 は対になる下位サロゲートがない不正な UTF-16。Java の通常の getBytes() は
    // これを '?' に置換してしまうため、別の文字列と同じキーになる危険がある。置換せず例外にすることを確認する。
    @Test
    void rejectsMalformedUnicodeInsteadOfReplacingIt() {
        assertThrows(IllegalArgumentException.class,
                () -> ManagedIdentityRef.encode(128, "a\ud800b"));
    }

    // 【補足】decode() が不正・非正規形の入力をすべて拒否することを確認する。各ケースの意味:
    // "v2..."=未知のバージョン、"v1|0|"=要素数 0、"2:a"=宣言長と実長の不一致、"%e4"=小文字 16 進（非正規）、
    // 末尾 '|'=要素数不一致、"01"=先頭ゼロ付きの数値、"%4G"=不正な 16 進、"中"=非 ASCII の生文字、
    // "%C3"=途中で切れた UTF-8、"+"=本来 %2B とすべき文字の生表記、"%61"=本来そのまま書くべき 'a' のエスケープ（非正規）、
    // "a%20"=宣言長 1 と実バイト長 2 の不一致、
    // "%C"=途中で切れたエスケープ、"999999999999"=int を超える要素数。
    // 1 つの値に表現が 1 つしかない（正規形）ことを保証しないと、DB の一意性制約をすり抜けて重複が生まれる。
    // assertThrows の第 3 引数 invalid は、失敗時にどのケースで落ちたかを表示するためのメッセージ。
    @Test
    void rejectsMalformedAndNonCanonicalReferences() {
        assertThrows(IllegalArgumentException.class,
                () -> ManagedIdentityRef.decode(null));
        for (String invalid : List.of(
                "v2|1|1:a", "v1|0|", "v1|1|2:a", "v1|1|1:%e4",
                "v1|1|1:a|", "v1|01|1:a", "v1|1|01:a", "v1|1|1:%4G",
                "v1|1|1:中", "v1|1|1:%C3", "v1|1|1:+",
                "v1|1|1:a%20", "v1|1|1:%61", "v1|1|1:%C",
                "v1|999999999999|1:a")) {
            assertThrows(IllegalArgumentException.class,
                    () -> ManagedIdentityRef.decode(
                            invalid.getBytes(StandardCharsets.UTF_8)), invalid);
        }
    }
}
