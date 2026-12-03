package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import org.junit.jupiter.api.Test;

import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: ChildActorId.of()（子 Session を操作者 actor として記録するための合成 ID 生成）の単体テスト。
// ChildActorId は persistence の ChildSessionAdmissions や control-plane の ChildLifecycleAdmissions から呼ばれ、
// 親 Session ID の SHA-256 の先頭 32 桁に "c:" を付けた 34 文字の ID を返す（actor 列の上限 36 文字に収めるため）。
class ChildActorIdTest {
    // 【補足】長さが 34 文字で "c:" から始まること、同じ親からは常に同じ ID（決定的）、
    // 別の親からは別の ID になることを確認する。決定的でないと再起動後に同じ子を別人として扱ってしまう。
    @Test
    void staysInsideTheActorBudgetAndIsDeterministic() {
        String parent = UUID.randomUUID().toString();
        String actor = ChildActorId.of(parent);
        assertEquals(34, actor.length());
        assertTrue(actor.startsWith("c:"));
        assertEquals(actor, ChildActorId.of(parent));
        assertNotEquals(actor, ChildActorId.of(UUID.randomUUID().toString()));
    }

    // 【補足】親 ID が null・空文字・不正な UTF-16（対になっていないサロゲート \ud800）の場合は IllegalArgumentException。
    // 不正な文字列をハッシュ化すると UTF-8 変換で別の文字に置き換わり、異なる親が同じ ID になり得るため拒否する。
    @Test
    void rejectsMissingOrMalformedParentIdentity() {
        assertThrows(IllegalArgumentException.class, () -> ChildActorId.of(null));
        assertThrows(IllegalArgumentException.class, () -> ChildActorId.of(""));
        assertThrows(IllegalArgumentException.class, () -> ChildActorId.of("a\ud800b"));
    }
}
