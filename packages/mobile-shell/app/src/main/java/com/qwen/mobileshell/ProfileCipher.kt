package com.qwen.mobileshell

import java.security.GeneralSecurityException
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// 【補足】このファイルの役割: 接続プロファイル保管データ（ProfileVault）を AES-GCM で暗号化・復号する。
// 鍵は AndroidProfileStore.kt から関数として渡される（create=true なら必要に応じて生成）。
// 暗号文の形式: [バージョン 1 バイト(=1)] + [IV 12 バイト] + [暗号文 + 認証タグ 16 バイト]。
// そのため最小長は 1 + 12 + 16 = 29 バイト（decrypt の bytes.size < 29 チェック）。
// AAD（追加認証データ）に固定文字列 CONTEXT を使い、他用途の暗号文を流用されても復号に失敗するようにする。
internal class ProfileCipher(private val key: (create: Boolean) -> SecretKey) : VaultCipher {
    override fun encrypt(bytes: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        // 【補足】IV は Cipher が毎回ランダムに生成する（GCM では同じ鍵で IV を再利用してはならない）。
        cipher.init(Cipher.ENCRYPT_MODE, key(true))
        cipher.updateAAD(CONTEXT)
        check(cipher.iv.size == 12)
        return byteArrayOf(1) + cipher.iv + cipher.doFinal(bytes)
    }

    override fun decrypt(bytes: ByteArray): ByteArray {
        if (bytes.size < 29 || bytes[0] != 1.toByte()) throw GeneralSecurityException("Invalid vault format.")
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(false), GCMParameterSpec(128, bytes.copyOfRange(1, 13)))
        cipher.updateAAD(CONTEXT)
        return cipher.doFinal(bytes, 13, bytes.size - 13)
    }

    companion object {
        private val CONTEXT = "com.qwen.mobileshell/profiles/v1".toByteArray(Charsets.UTF_8)
    }
}
