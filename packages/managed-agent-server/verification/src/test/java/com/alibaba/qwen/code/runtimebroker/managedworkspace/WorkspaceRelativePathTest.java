package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: WorkspaceRelativePath.normalize()（Workspace 内の相対ディレクトリ cwd の正規化と検証）の単体テスト。
// クライアントが指定した作業ディレクトリを、Workspace の外に出られない安全な正規形（例: "services/api"、ルートは "."）に変換する。
// 不正な入力は WorkspaceException（コード "invalid_cwd"、HTTP 400）になる。
// 正規化はあくまで「字句上」の処理で、実際のファイルシステムは参照しない。
class WorkspaceRelativePathTest {
    // 【補足】"./" や "//"、末尾の "/" を取り除き、同じ場所を表す表記を 1 つにまとめることを確認する。
    @Test
    void normalizesSeparatorsAndDotSegments() {
        assertEquals(".", WorkspaceRelativePath.normalize("."));
        assertEquals(".", WorkspaceRelativePath.normalize(".//./"));
        assertEquals("services/api",
                WorkspaceRelativePath.normalize("./services//./api/"));
    }

    // 【補足】空白・大文字小文字・Unicode の結合文字は変更しないこと、
    // URL エンコードされた "%2e%2e" や "..a"・"..." は ".."（親ディレクトリ）ではないので通常の名前として扱うことを確認する。
    @Test
    void keepsSpacesCaseAndUnicodeUnchanged() {
        assertEquals(" a /B ", WorkspaceRelativePath.normalize(" a /B "));
        assertEquals("cafe\u0301",
                WorkspaceRelativePath.normalize("cafe\u0301"));
        assertEquals("%2e%2e/..a/...",
                WorkspaceRelativePath.normalize("%2e%2e/..a/..."));
    }

    // 【補足】拒否すべき入力をまとめて確認する: 空、絶対パス（"/a"）、Windows のドライブ指定（"C:x" 等、途中の "./" の後も含む）、
    // バックスラッシュ、".." を含むパス、NUL・改行・DEL・C1 制御文字、不正なサロゲート、1025 文字以上。
    // さらにエラーメッセージに入力値そのものを含めない（ログやレスポンスへの不正文字の混入・反射を防ぐ）ことも確認する。
    @Test
    void rejectsEveryLexicalViolationWithoutEchoingTheInput() {
        List<String> invalid = List.of("", "/a", "C:x", "z:", "./C:x",
                ".//c:/x", "./Z:", "a\\b", "..", "../a", "a/../b", "a/..",
                "a\u0000b", "a\nb", "a\u007fb", "a\u009bb", "a\ud800",
                "\udc00a", "a".repeat(1025));
        for (String value : invalid) {
            WorkspaceException error = assertThrows(WorkspaceException.class,
                    () -> WorkspaceRelativePath.normalize(value), value);
            assertEquals("invalid_cwd", error.getCode(), value);
            assertEquals(400, error.getStatusCode(), value);
            if (!value.isEmpty()) {
                assertFalse(error.getMessage().contains(value), value);
            }
        }
    }

    // 【補足】コロンを含んでいても、先頭セグメントの「1 文字＋コロン」（ドライブ指定）でなければ許可することを確認する。
    @Test
    void allowsAColonThatIsNotADrivePrefix() {
        assertEquals("ab:c", WorkspaceRelativePath.normalize("ab:c"));
        assertEquals("a/C:x", WorkspaceRelativePath.normalize("./a/C:x"));
    }

    // 【補足】長さ上限 1024 は UTF-16 の単位ではなくコードポイント数で数えることを確認する（補助面の文字 1024 個は OK、1025 個は NG）。
    @Test
    void countsLengthInCodePoints() {
        String clef = "\uD834\uDD1E";
        assertEquals(clef.repeat(1024),
                WorkspaceRelativePath.normalize(clef.repeat(1024)));
        assertThrows(WorkspaceException.class,
                () -> WorkspaceRelativePath.normalize(clef.repeat(1025)));
    }

    // 【補足】長さの検査は正規化の「前」に行うことを確認する。"./" を 513 回（1026 文字）並べると正規化後は "." だが、
    // 入力が長すぎる時点で拒否する（巨大な入力の処理コストを避けるため）。
    @Test
    void appliesTheLengthLimitBeforeNormalizing() {
        assertThrows(WorkspaceException.class,
                () -> WorkspaceRelativePath.normalize("./".repeat(513)));
    }

    // 【補足】null はクライアントの入力ミスではなく呼び出し側のバグなので、400 の WorkspaceException ではなく IllegalArgumentException にする。
    @Test
    void treatsNullAsAProgrammingError() {
        assertThrows(IllegalArgumentException.class,
                () -> WorkspaceRelativePath.normalize(null));
    }
}
