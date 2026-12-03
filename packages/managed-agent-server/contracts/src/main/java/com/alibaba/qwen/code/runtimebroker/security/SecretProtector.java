package com.alibaba.qwen.code.runtimebroker.security;

/** Protects Runtime credentials before they enter durable storage. （Runtime の認証情報を永続ストレージに入れる前に保護（暗号化）する。） */
// 【補足】このファイルの役割: 秘密情報の暗号化・復号を抽象化したインターフェース（実装は別モジュールが提供）。
// context は用途を表す文字列で、暗号化時の関連データ（AAD）のように使い、別用途の暗号文を
// 取り違えて復号できないようにする想定【推測】。protect と unprotect には同じ context を渡す必要がある。
public interface SecretProtector {
    public ProtectedSecret protect(String context, byte[] plaintext);

    public byte[] unprotect(String context, ProtectedSecret protectedSecret);
}
