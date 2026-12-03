package com.qwen.mobileshell

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

// 【補足】このファイルの役割: Android 端末上で接続プロファイル（デーモンの URL とトークン）を
// 暗号化して永続化する「保管先の実体」を組み立てる。
// - ProfileVault.kt の VaultStorage / VaultCipher / LegacyProfiles インターフェースに、Android 固有の実装
//   （AtomicFile、Android Keystore の AES-256-GCM 鍵、旧 SharedPreferences）を差し込む。
// - MainActivity.kt の loadProfiles() / showStorageError() から生成され、vault 経由で読み書きされる。
// - 保存先は noBackupFilesDir（端末バックアップ・機種変更転送の対象外）なので、トークンが外部へ持ち出されにくい。
// Java との違い: Kotlin の `object : Interface { ... }` は Java の匿名クラスに相当する。

// 【補足】prefix はファイル名・鍵エイリアスに付ける接頭辞。androidTest の ProfileDeviceTest.kt が本番データと
// 衝突しないよう別名で使う。
internal class AndroidProfileStore(private val context: Context, prefix: String = "") {
    private val file = AtomicFile(File(context.noBackupFilesDir, "${prefix}connection-profiles.v1"))
    private val legacyName = "${prefix}qwen_profiles"
    private val keyAlias = "$prefix$KEY_ALIAS"
    // 【補足】Android Keystore はハードウェア支援の鍵保管庫。鍵の生バイトはアプリから取り出せない。
    private val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    // 【補足】ProfileCipher に「鍵を取得する関数」を渡す。create=true（暗号化時）なら鍵が無ければ新規生成し、
    // create=false（復号時）で鍵が無ければ例外にする。鍵が消えた状態で新しい鍵を作ってしまうと、
    // 既存データを復号できないまま上書きされるため、復号時は生成しない。
    private val cipher = ProfileCipher { create ->
        (keys.getKey(keyAlias, null) as? SecretKey) ?: if (create) {
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
                init(KeyGenParameterSpec.Builder(keyAlias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build())
            }.generateKey()
        } else throw IOException("The saved connection key is unavailable.")
    }

    // 【補足】ProfileVault に 3 つの依存（ファイル保存・暗号・旧形式データ）を注入して組み立てる。
    val vault = ProfileVault(object : VaultStorage {
        // 【補足】読み込み: 2 MiB を超えるファイルは異常として拒否する。ファイルが無ければ null（未保存）を返すが、
        // 本体ファイルが存在するのに開けない場合は「データ無し」と誤認しないよう例外にする。
        override fun read(): ByteArray? = try {
            file.openRead().use { input ->
                if (input.channel.size() > 2 * 1024 * 1024) throw IOException("Saved connection data is too large.")
                input.readBytes()
            }
        } catch (_: FileNotFoundException) {
            if (file.baseFile.exists()) throw IOException("Cannot read saved connection data.")
            null
        }

        // 【補足】書き込み: AtomicFile は一時ファイルに書いてから置き換えるため、途中で落ちても壊れた半端な
        // ファイルが残らない。fd.sync() でディスクへ確実に書き出し、最後に読み戻して内容一致を確認する。
        override fun write(bytes: ByteArray) {
            val output = file.startWrite()
            try {
                output.write(bytes)
                output.fd.sync()
            } catch (error: Exception) {
                file.failWrite(output)
                throw error
            }
            file.finishWrite(output)
            if (!file.readFully().contentEquals(bytes)) throw IOException("Connection data was not saved.")
        }
    }, cipher, object : LegacyProfiles {
        // 【補足】旧バージョンが平文の SharedPreferences（qwen_profiles.xml）に保存していた URL とトークンを読む。
        // ProfileVault.load() が新形式へ移行した後に clear() で削除する。
        override fun read(): Pair<String?, String?> {
            val preferences = context.getSharedPreferences(legacyName, Context.MODE_PRIVATE)
            return preferences.getString("daemon_url", null) to preferences.getString("daemon_token", null)
        }

        override fun clear() {
            if (!context.deleteSharedPreferences(legacyName)) {
                throw IOException("Cannot remove the development credential. Retry before connecting.")
            }
        }
    })

    // 【補足】保存データの完全リセット（MainActivity の「リセット」ボタンから呼ばれる）。
    // 旧 SharedPreferences → 暗号化ファイル → Keystore の鍵の順に削除し、どれかが消せなければ例外にする。
    fun reset() {
        if (!context.deleteSharedPreferences(legacyName)) throw IOException("Cannot reset connection data.")
        file.delete()
        if (file.baseFile.exists()) throw IOException("Cannot reset connection data.")
        keys.deleteEntry(keyAlias)
    }

    companion object {
        internal const val KEY_ALIAS = "qwen.connection-profiles.v1"
    }
}
