package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import org.junit.jupiter.api.Test;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.function.Consumer;

import static com.alibaba.qwen.code.runtimebroker.managedworkspace.TestWorkspaces.copy;
import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: ContextBinding（Session が確定した Workspace コンテキストを表す値オブジェクト）の単体テスト。
// ContextBinding は 7 つのフィールド（テナント・Workspace・世代・ストレージ・相対ディレクトリ・設定参照・版数）から
// "sha256:<16進>" 形式のダイジェストを計算する。TypeScript 側の実装とバイト単位で一致させる必要があるため、
// エンコード形式（ドメインタグ＋各フィールドを「4 バイト長＋UTF-8」で並べる）を細かく固定している。
// テスト末尾の Values は、既定値（ルートのフィクスチャ）を持ち、1 フィールドだけ変えて build() するためのビルダー。
class ContextBindingTest {
    // 【補足】既定値から計算したダイジェストが、固定値（TypeScript 実装と共有するフィクスチャの値）と一致することを確認する。
    // ここが変わる＝エンコード形式が変わった、ということなので両言語の互換性が壊れていないかを検査できる。
    @Test
    void derivesThePinnedDigestOfTheRootFixture() {
        ContextBinding binding = new Values().build();

        assertEquals("sha256:53806bd3c066c6594c331e02a3a88df2ff50f334a793fa5"
                + "79837fb99a5b3d1dd", binding.getContextDigest());
    }

    // 【補足】encode() のバイト列を ByteBuffer で先頭から読み、「4 バイトの長さ（ビッグエンディアン int）＋その長さの UTF-8 バイト」
    // が、ドメインタグ→テナント→Workspace→世代→ストレージ→相対ディレクトリ→設定参照→版数 の順に並び、余りが無いことを確認する。
    // 相対ディレクトリに中国語（"项目"）を使い、文字数ではなく UTF-8 のバイト数で長さを書いていることも確かめる。
    @Test
    void encodesLengthPrefixedUtf8ItemsInFieldOrder() {
        Values values = new Values();
        values.cwdRelative = "项目";
        ByteBuffer encoded = ByteBuffer.wrap(values.build().encode());

        List<String> items = List.of(ContextBinding.DOMAIN_TAG, "tenant-a",
                "ws_project_a", "7", "storage://pvc/project-a", "项目", // 【補足】数値の世代 7 も 10 進文字列 "7" として入る
                "config:bundle-3@r12", "1");
        for (String item : items) {
            byte[] expected = item.getBytes(StandardCharsets.UTF_8);
            byte[] actual = new byte[encoded.getInt()];
            encoded.get(actual);
            assertArrayEquals(expected, actual, item);
        }
        assertEquals(0, encoded.remaining());
    }

    // 【補足】64 ビット整数（Long.MAX_VALUE や 2^53+1）を 10 進文字列で書き込むことを確認する。
    // JavaScript の Number は 2^53 を超えると精度が落ちるため、数値のバイナリではなく文字列にして TypeScript 側と一致させる。
    @Test
    void writesSixtyFourBitIntegersAsDecimalText() {
        Values values = new Values();
        values.generation = Long.MAX_VALUE;
        values.revision = 9_007_199_254_740_993L;
        String encoded = new String(values.build().encode(),
                StandardCharsets.UTF_8);

        assertTrue(encoded.contains("9223372036854775807"));
        assertTrue(encoded.contains("9007199254740993"));
    }

    // 【補足】7 フィールドのどれか 1 つを変えるだけでダイジェストが変わることを確認する。
    // 既定値と 7 通りの変更で、異なるダイジェストが 8 個得られれば、どのフィールドもダイジェストに反映されている。
    // Consumer<Values> は「Values を受け取って書き換える関数」で、ラムダ式で各変更を表している。
    @Test
    void changesTheDigestWhenAnyFieldChanges() {
        List<Consumer<Values>> changes = List.of(
                values -> values.tenantId = "tenant-b",
                values -> values.workspaceId = "ws_project_b",
                values -> values.generation = 8,
                values -> values.storageId = "storage://pvc/project-b", // 【補足】ストレージ ID の変更
                values -> values.cwdRelative = "services",
                values -> values.configRef = "config:bundle-4",
                values -> values.revision = 2);
        Set<String> digests = new HashSet<>();
        digests.add(new Values().build().getContextDigest());
        for (Consumer<Values> change : changes) {
            Values values = new Values();
            change.accept(values);
            digests.add(values.build().getContextDigest());
        }
        assertEquals(changes.size() + 1, digests.size());
    }

    // 【補足】("ab","c") と ("a","bc") のように、単純に連結すると同じ "abc" になる組でもダイジェストが異なることを確認する。
    // 各フィールドに長さを前置しているので、境界の位置が違えば別のバイト列になる。
    @Test
    void separatesFieldsSoConcatenationCannotCollide() {
        Values first = new Values();
        first.tenantId = "ab";
        first.workspaceId = "c";
        Values second = new Values();
        second.tenantId = "a";
        second.workspaceId = "bc";

        assertNotEquals(first.build().getContextDigest(),
                second.build().getContextDigest());
    }

    // 【補足】相対ディレクトリは正規化済みの形だけを受け付けることを確認する。
    // "./" 始まり・末尾 "/"・"//"・".." による上位への脱出・絶対パス・改行・空文字・null はすべて拒否。
    // 同じ場所を複数の表記で表せるとダイジェストが変わってしまい、".." は Workspace 外への脱出につながるため。
    @Test
    void acceptsOnlyANormalizedDirectory() {
        for (String cwd : new String[] {"./services", "services/", "a//b",
                "../x", "/abs", "services\n", "", null}) {
            Values values = new Values();
            values.cwdRelative = cwd;
            assertThrows(IllegalArgumentException.class, values::build,
                    String.valueOf(cwd));
        }
    }

    // 【補足】ディレクトリ以外のフィールドの検証を確認する: テナントに "/"、空の Workspace ID、0 以下の世代・版数、
    // 空白入りのストレージ ID、非 ASCII（é）や 513 文字以上の設定参照はすべて IllegalArgumentException。
    @Test
    void validatesEveryOtherField() {
        assertInvalid(values -> values.tenantId = "tenant/a");
        assertInvalid(values -> values.workspaceId = "");
        assertInvalid(values -> values.generation = 0);
        assertInvalid(values -> values.generation = -1);
        assertInvalid(values -> values.generation = Long.MIN_VALUE);
        assertInvalid(values -> values.storageId = "storage a");
        assertInvalid(values -> values.configRef = "config:é");
        assertInvalid(values -> values.configRef = "c".repeat(513));
        assertInvalid(values -> values.revision = 0);
        assertInvalid(values -> values.revision = -1);
        assertInvalid(values -> values.revision = Long.MIN_VALUE);
    }

    // 【補足】equals/hashCode の検証。同じ値なら等しく hashCode も一致し、どのフィールドが違っても（大文字小文字の違いだけでも）等しくない。
    // copy() で別インスタンスの文字列にしても等しいこと（== ではなく equals で比較していること）、
    // null や別の型（ダイジェスト文字列）とは等しくならないことも確認する。
    @Test
    void comparesByEveryField() {
        assertEquals(new Values().build(), new Values().build());
        assertEquals(new Values().build().hashCode(),
                new Values().build().hashCode());
        List<Consumer<Values>> changes = List.of(
                values -> values.tenantId = "tenant-b",
                values -> values.workspaceId = "ws_project_b",
                values -> values.generation = 8,
                values -> values.storageId = "storage://pvc/project-b", // 【補足】ストレージ ID の変更
                values -> values.cwdRelative = "services",
                values -> values.configRef = "config:bundle-4",
                values -> values.revision = 2,
                values -> values.tenantId = "TENANT-A",
                values -> values.workspaceId = "WS_project_a",
                values -> values.storageId = "storage://PVC/project-a", // 【補足】大文字小文字だけの違いも別物
                values -> values.configRef = "CONFIG:bundle-3@r12");
        for (Consumer<Values> change : changes) {
            Values changed = new Values();
            change.accept(changed);
            assertNotEquals(new Values().build(), changed.build());
        }
        Values lower = new Values();
        lower.cwdRelative = "services";
        Values upper = new Values();
        upper.cwdRelative = "Services";
        assertNotEquals(lower.build(), upper.build());
        Values copied = new Values();
        copied.tenantId = copy(copied.tenantId);
        copied.workspaceId = copy(copied.workspaceId);
        copied.storageId = copy(copied.storageId);
        copied.cwdRelative = copy(copied.cwdRelative);
        copied.configRef = copy(copied.configRef);
        assertEquals(new Values().build(), copied.build());
        ContextBinding binding = new Values().build();
        assertFalse(binding.equals(null));
        assertFalse(binding.equals(binding.getContextDigest()));
    }

    // 【補足】既定値に change を適用して build() し、IllegalArgumentException になることを確かめる補助メソッド。
    private static void assertInvalid(Consumer<Values> change) {
        Values values = new Values();
        change.accept(values);
        assertThrows(IllegalArgumentException.class, values::build);
    }

    // 【補足】ContextBinding を作るためのテスト用ビルダー。各フィールドの既定値は固定ダイジェストのフィクスチャと同じ値。
    private static final class Values {
        private String tenantId = "tenant-a";
        private String workspaceId = "ws_project_a";
        private long generation = 7;
        private String storageId = "storage://pvc/project-a"; // 【補足】ストレージの識別子（URI 形式）
        private String cwdRelative = ".";
        private String configRef = "config:bundle-3@r12";
        private long revision = 1;

        ContextBinding build() {
            return new ContextBinding(tenantId, workspaceId, generation,
                    storageId, cwdRelative, configRef, revision);
        }
    }
}
