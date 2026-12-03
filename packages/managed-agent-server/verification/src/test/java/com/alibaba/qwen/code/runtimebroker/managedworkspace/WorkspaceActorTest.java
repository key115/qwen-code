package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import org.junit.jupiter.api.Test;

import static com.alibaba.qwen.code.runtimebroker.managedworkspace.TestWorkspaces.copy;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: WorkspaceActor（認証済みの操作者を表す値オブジェクト: テナント ID ＋ actor ID）の単体テスト。
// 値の検証（長さ・使用可能な文字・末尾空白）と、equals/hashCode が全フィールドを大文字小文字まで区別して比較することを確認する。
// actor ID は DB の VARCHAR(36) 列に保存されるため、DB に入らない値はここで先に拒否する。
class WorkspaceActorTest {
    // 【補足】ゲッターが渡した値をそのまま返すこと、equals/hashCode の振る舞いを確認する。
    // copy() で別インスタンスの文字列を作り、== ではなく equals で比較していることも確かめる。
    // テナント違い・actor 違い・大文字小文字違いは別人、末尾空白付きの actor は拒否される。
    @Test
    void keepsTheAuthenticatedIdentity() {
        WorkspaceActor actor = new WorkspaceActor("tenant-a", "alice@example.com");

        assertEquals("tenant-a", actor.getTenantId());
        assertEquals("alice@example.com", actor.getActorId());
        assertEquals(new WorkspaceActor("tenant-a", "alice@example.com"), actor);
        assertEquals(new WorkspaceActor(copy("tenant-a"),
                copy("alice@example.com")), actor);
        assertEquals(new WorkspaceActor("tenant-a", "alice@example.com")
                .hashCode(), actor.hashCode());
        assertNotEquals(new WorkspaceActor("tenant-b", "alice@example.com"),
                actor);
        assertNotEquals(new WorkspaceActor("tenant-a", "bob@example.com"),
                actor);
        assertNotEquals(new WorkspaceActor("TENANT-A", "alice@example.com"),
                actor);
        assertNotEquals(new WorkspaceActor("tenant-a", "Alice@example.com"),
                actor);
        assertThrows(IllegalArgumentException.class,
                () -> new WorkspaceActor("tenant-a", "alice@example.com "));
        assertFalse(actor.equals(null));
        assertFalse(actor.equals("tenant-a"));
    }

    @Test
    void acceptsAnActorIdOfUpTo36Utf16Units() {
        // BMP (CJK) characters are one code point and one UTF-16 unit, so
        // 36 of them exercise the budget on both MySQL and H2.
        // 基本多言語面の CJK 文字は各 1 コードポイント、UTF-16 の 1 コード単位なので、36 文字で MySQL
        // と H2 の両方の長さ上限を検証できる。
        String han = "漢";
        assertEquals(36, new WorkspaceActor("tenant-a", han.repeat(36))
                .getActorId().length());
        assertThrows(IllegalArgumentException.class,
                () -> new WorkspaceActor("tenant-a", han.repeat(37)));
        // Supplementary-plane characters cost two UTF-16 units each, so
        // the VARCHAR(36) cap bites at 18 of them, not 36.
        // 補助面の文字は一つにつき UTF-16 の 2 コード単位を使うため、VARCHAR(36) では 36 文字ではなく
        // 18 文字で上限に達する。
        String clef = "\uD834\uDD1E";
        assertEquals(36, new WorkspaceActor("tenant-a", clef.repeat(18))
                .getActorId().length());
        assertThrows(IllegalArgumentException.class,
                () -> new WorkspaceActor("tenant-a", clef.repeat(19)));
        // Interior spaces count and are kept; trailing spaces are refused
        // so a PAD SPACE collation cannot fold two actors together.
        // 途中の空白は数えて保持する。末尾空白は拒否し、PAD SPACE の照合順序で二つのアクターが同じものに
        // まとめられないようにする。
        assertEquals("a b", new WorkspaceActor("tenant-a", "a b").getActorId());
        assertThrows(IllegalArgumentException.class,
                () -> new WorkspaceActor("tenant-a", " "));
        assertThrows(IllegalArgumentException.class,
                () -> new WorkspaceActor("tenant-a", "x".repeat(35) + " "));
        assertThrows(IllegalArgumentException.class,
                () -> new WorkspaceActor("tenant-a", "x".repeat(36) + " "));
    }

    // 【補足】テナント ID が null・空・"/" や空白を含む・37 文字以上の場合に拒否することを確認する。
    @Test
    void rejectsAnInvalidTenant() {
        for (String tenantId : new String[] {null, "", "tenant/a", "tenant a",
                "t".repeat(37)}) {
            assertThrows(IllegalArgumentException.class,
                    () -> new WorkspaceActor(tenantId, "alice"),
                    String.valueOf(tenantId));
        }
    }

    // 【補足】actor ID が null・空・改行や C1 制御文字（\u009b）を含む・不正なサロゲートを含む場合に拒否することを確認する。
    // 制御文字はログ偽装の原因になり、不正なサロゲートは UTF-8 で正しく保存できないため。
    @Test
    void rejectsAnInvalidActorId() {
        for (String actorId : new String[] {null, "", "alice\n", "alice\u009b",
                "alice\ud800"}) {
            assertThrows(IllegalArgumentException.class,
                    () -> new WorkspaceActor("tenant-a", actorId),
                    String.valueOf(actorId));
        }
    }
}
