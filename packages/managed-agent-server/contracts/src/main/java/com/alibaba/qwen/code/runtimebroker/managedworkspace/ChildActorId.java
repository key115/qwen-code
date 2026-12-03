package com.alibaba.qwen.code.runtimebroker.managedworkspace;

import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.apache.commons.codec.digest.DigestUtils;

// 【補足】このファイルの役割: 子 Session（親 Session から派生して動くサブエージェント用の Session）を
// 「誰が操作したか（actor）」として記録するための合成 ID を作るユーティリティ。
// actor ID は DB の VARCHAR(36) 列に保存されるため（WorkspaceValues.requireActor 参照）、
// 親 Session ID をそのまま使うと長さ制限を超え得る。そこで SHA-256 ハッシュの先頭 32 桁に
// "c:" を付けた 34 文字の固定長 ID に変換する。

/** Synthetic child-Session actor kept inside the 36-character actor budget. （36 文字の actor 長制限に収まるよう合成した、子 Session 用の actor ID。） */
public final class ChildActorId {
    private ChildActorId() {
    }

    // 【補足】手順:
    // 1. 親 Session ID を ManagedSchemaKeys.identity() でバイト列（UTF-8 化＋検証）に変換する。
    // 2. SHA-256 の 16 進表現（64 桁）の先頭 32 桁を取り、"c:"（child の意）を前置する。
    // 同じ親 Session からは常に同じ ID になる（決定的）ため、再起動後も同じ子 actor として扱える。
    public static String of(String parentSessionId) {
        if (parentSessionId == null || parentSessionId.isEmpty()) {
            throw new IllegalArgumentException("parentSessionId is required");
        }
        byte[] parent = ManagedSchemaKeys.identity(parentSessionId);
        return "c:" + DigestUtils.sha256Hex(parent).substring(0, 32);
    }
}
