package com.alibaba.qwen.code.runtimebroker.security;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;

/** Encrypted secret material and the key reference required to open it. （暗号化済みの秘密情報と、それを復号するのに必要な鍵の参照。） */
// 【補足】このファイルの役割: SecretProtector.protect() の戻り値。DB に保存されるのはこの暗号文と keyId だけで、
// 平文は保存されない。keyId があることで、鍵をローテーション（入れ替え）しても古い暗号文をどの鍵で開くか分かる。
// 暗号文の長さは 16 KiB まで、NUL 文字禁止（DB 列や文字列処理で途中切れが起きないように）。
public final class ProtectedSecret {
    private static final int MAXIMUM_CIPHERTEXT_LENGTH = 16 * 1024;
    private final String keyId;
    private final String ciphertext;

    public ProtectedSecret(String keyId, String ciphertext) {
        this.keyId = BrokerValues.requireId(keyId, "keyId");
        if (ciphertext == null || ciphertext.isEmpty()
                || ciphertext.length() > MAXIMUM_CIPHERTEXT_LENGTH
                || ciphertext.indexOf('\0') >= 0) {
            throw new IllegalArgumentException(
                    "ciphertext must be a bounded non-empty string");
        }
        this.ciphertext = ciphertext;
    }

    public String getKeyId() {
        return keyId;
    }

    public String getCiphertext() {
        return ciphertext;
    }
}
