package com.qwen.mobileshell

import javax.crypto.KeyGenerator
import org.junit.Assert.*
import org.junit.Test

// 【補足】このファイルの役割: ProfileCipher（src/main/.../ProfileCipher.kt、接続プロファイル＝資格情報を暗号化する部品）の単体テスト。
// 本番では Android Keystore の鍵を使うが、テストでは JCE の KeyGenerator で生成した AES-256 鍵を
// ラムダ（ProfileCipher { key }）で渡して、Android 実機なしで暗号処理だけを検証する。
class ProfileCipherTest {
    private val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    private val cipher = ProfileCipher { key }

    // 【補足】同じ平文を 2 回暗号化しても毎回異なる暗号文になる（ノンス＝nonce/IV を毎回新しく生成している）こと、
    // どちらも元の平文に復号できることを確認。ノンスの使い回しは AES-GCM の安全性を壊すため重要。
    @Test fun encryptsRoundTripWithFreshNonce() {
        val plain = "synthetic credential".toByteArray()
        val first = cipher.encrypt(plain)
        val second = cipher.encrypt(plain)
        assertFalse(first.contentEquals(second))
        assertArrayEquals(plain, cipher.decrypt(first))
        assertArrayEquals(plain, cipher.decrypt(second))
    }

    // 【補足】暗号文の形式は [バージョン 1 バイト] + [IV 12 バイト] + [暗号文 + 認証タグ 16 バイト]（ProfileCipher.kt 参照）。
    // index 0=バージョン、1 と 12=IV の先頭と末尾、13=暗号文本体、lastIndex=認証タグをそれぞれ 1 ビット反転させると
    // 復号が例外になる（改ざん検知）こと、IV 途中で切れた短すぎるデータも拒否されることを確認する。
    @Test fun rejectsTamperedNonceCiphertextTagAndVersion() {
        val valid = cipher.encrypt("synthetic".toByteArray())
        for (index in listOf(0, 1, 12, 13, valid.lastIndex)) {
            val changed = valid.clone()
            changed[index] = (changed[index].toInt() xor 1).toByte()
            assertThrows(Exception::class.java) { cipher.decrypt(changed) }
        }
        assertThrows(Exception::class.java) { cipher.decrypt(valid.copyOf(12)) }
    }

    // 【補足】別の鍵では復号できない（GCM の認証タグ検証で例外になる）ことを確認。
    @Test fun rejectsAnotherKey() {
        val other = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        assertThrows(Exception::class.java) { ProfileCipher { other }.decrypt(cipher.encrypt(byteArrayOf(1))) }
    }
}
