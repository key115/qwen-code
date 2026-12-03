package com.alibaba.qwen.code.runtimebroker.schema;

import org.apache.commons.codec.digest.DigestUtils;

import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Objects;

/** SHA-256 index keys over unambiguous tuples; callers also compare raw identities. （曖昧さのないタプルに対する SHA-256 のインデックスキー。呼び出し側は生の識別子も比較する。） */
// 【補足】このファイルの役割: 複数の ID をまとめた固定長（64 桁 16 進）の DB インデックスキーを作る。
// ハッシュは衝突の可能性がゼロではないので、キーで行を引いた後に生の ID 同士も比較する前提になっている。
// identity() は文字列を厳密な UTF-8 バイト列に変換する共通関数で、ChildActorId や ManagedIdentityRef からも使われる。
public final class ManagedSchemaKeys {
    private ManagedSchemaKeys() {}

    // 【補足】各要素を「4 バイト長＋UTF-8 バイト列」として順に SHA-256 へ投入する（長さ前置で区切りの曖昧さをなくす。
    // ContextBinding.encode() と同じ考え方）。

    public static String key(String... components) {
        Objects.requireNonNull(components, "components");
        if (components.length == 0) {
            throw new IllegalArgumentException("A key requires an identity tuple");
        }
        MessageDigest digest = DigestUtils.getSha256Digest();
        for (String component : components) {
            byte[] bytes = identity(component);
            digest.update(ByteBuffer.allocate(Integer.BYTES).putInt(bytes.length).array());
            digest.update(bytes);
        }
        return HexFormat.of().formatHex(digest.digest());
    }

    // 【補足】String.getBytes(UTF_8) は不正なサロゲートを '?' に置き換えて黙って成功してしまう。
    // CharsetEncoder を REPORT 設定で使うことで、不正な文字列を例外として検出し、異なる ID が同じバイト列になるのを防ぐ。
    public static byte[] identity(String value) {
        Objects.requireNonNull(value, "identity");
        try {
            ByteBuffer buffer =
                    StandardCharsets.UTF_8
                            .newEncoder()
                            .onMalformedInput(CodingErrorAction.REPORT)
                            .onUnmappableCharacter(CodingErrorAction.REPORT)
                            .encode(CharBuffer.wrap(value));
            byte[] bytes = new byte[buffer.remaining()];
            buffer.get(bytes);
            return bytes;
        } catch (CharacterCodingException exception) {
            throw new IllegalArgumentException("Identity is not valid Unicode", exception);
        }
    }

    public static String operationKey(
            ManagedSchemaContract.OperationKind kind,
            String scopeKey,
            String targetKey,
            String operationId) {
        return key("operation", kind.name(), scopeKey, targetKey, operationId);
    }

    public static String receiptKey(
            ManagedSchemaContract.ReceiptNamespace namespace,
            String tenantId,
            ManagedSchemaContract.ReceiptScope scope,
            String scopeId,
            String idempotencyKey) {
        return key("receipt", namespace.name(), tenantId, scope.name(), scopeId, idempotencyKey);
    }
}
