package com.qwen.mobileshell

import java.io.IOException
import javax.crypto.spec.SecretKeySpec
import org.junit.AssumptionViolatedException
import org.junit.Assert.*
import org.junit.Test

// 【補足】このファイルの役割: EmptyProfileFixture（端末テスト用の保管庫フィクスチャ）自体の安全性テスト。
// 端末の実ファイルではなく、メモリ上の Storage と固定鍵の ProfileCipher で ProfileVault を組み立てて検証する。
// 主眼は「既存データがあるとき・読めないときは一切書き込まず・一切戻さずにスキップする」ことと、
// 「書き込んだ場合はテスト後に元のバイト列へ正確に戻す」こと。スキップは AssumptionViolatedException で表れる。
class EmptyProfileFixtureTest {
    // 【補足】メモリ上の偽ストレージ。書き込み回数（writes）を数え、failWrite で書き込み失敗を再現できる。
    // clone() で配列をコピーし、外部からの変更が内部状態に影響しないようにしている。
    private class Storage : VaultStorage {
        var bytes: ByteArray? = null
        var writes = 0
        var failWrite = false
        override fun read() = bytes?.clone()
        override fun write(bytes: ByteArray) {
            writes++
            if (failWrite) throw IOException("Synthetic write failure")
            this.bytes = bytes.clone()
        }
    }

    private val storage = Storage()
    // 【補足】鍵はテスト用の固定値（全バイト 42 の AES-256 鍵）。旧形式データは「無し」を返すスタブ。
    // `object : LegacyProfiles { ... }` は Kotlin のオブジェクト式で、Java の匿名クラスに相当する。
    private val vault = ProfileVault(storage,
        ProfileCipher { SecretKeySpec(ByteArray(32) { 42 }, "AES") },
        object : LegacyProfiles {
            override fun read(): Pair<String?, String?> = null to null
            override fun clear() {}
        })
    private val fixture = EmptyProfileFixture()
    private val profile = ConnectionProfile.create("Synthetic", "https://synthetic.example", "synthetic-token") // 【補足】仕込み用の合成プロファイル
    private var restores = 0
    // 【補足】restores は restore コールバックが実際に呼ばれた回数（書き戻しが起きたか）を数える。
    // storage::read は関数参照（Java のメソッド参照 storage::read と同じ）。

    private fun seed(hasLegacy: Boolean = false) = fixture.seed(vault, listOf(profile), hasLegacy, storage::read)
    private fun restore() = fixture.restore {
        restores++
        storage.bytes = it?.clone()
    }

    // 【補足】既にプロファイルがある保管庫ではスキップし、書き込みも書き戻しもしないこと。
    @Test fun populatedVaultIsSkippedWithoutAnyWriteOrCleanup() {
        vault.save(ProfileState(listOf(profile)))
        val saved = storage.read()
        storage.writes = 0
        try {
            assertThrows(AssumptionViolatedException::class.java) { seed() }
        } finally { restore() }
        assertArrayEquals(saved, storage.bytes)
        assertEquals(0, storage.writes)
        assertEquals(0, restores)
    }

    // 【補足】プロファイルは無くても、削除待ちのブラウザーデータ（retiredBrowsers）が残っていればスキップすること。
    @Test fun retiredBrowserDataIsSkippedWithoutAnyWriteOrCleanup() {
        vault.save(ProfileState(retiredBrowsers = setOf(profile.browserName)))
        val saved = storage.read()
        storage.writes = 0
        try {
            assertThrows(AssumptionViolatedException::class.java) { seed() }
        } finally { restore() }
        assertArrayEquals(saved, storage.bytes)
        assertEquals(0, storage.writes)
        assertEquals(0, restores)
    }

    // 【補足】復号できない壊れたバイト列の保管庫ではスキップし、そのバイト列を変更しないこと。
    @Test fun unreadableVaultIsSkippedAndItsBytesArePreserved() {
        storage.bytes = byteArrayOf(1, 2, 3)
        try {
            assertThrows(AssumptionViolatedException::class.java) { seed() }
        } finally { restore() }
        assertArrayEquals(byteArrayOf(1, 2, 3), storage.bytes)
        assertEquals(0, storage.writes)
        assertEquals(0, restores)
    }

    // 【補足】暗号鍵が取得できない（Keystore から消えた等）場合はスキップし、暗号文を保持すること。
    @Test fun missingKeyIsSkippedAndCiphertextIsPreserved() {
        vault.save(ProfileState())
        val saved = storage.read()
        storage.writes = 0
        val unavailableKey = ProfileVault(storage, ProfileCipher { throw IOException("Synthetic missing key") },
            object : LegacyProfiles {
                override fun read(): Pair<String?, String?> = null to null
                override fun clear() {}
            })
        try {
            assertThrows(AssumptionViolatedException::class.java) {
                fixture.seed(unavailableKey, listOf(profile), false, storage::read)
            }
        } finally { restore() }
        assertArrayEquals(saved, storage.bytes)
        assertEquals(0, storage.writes)
        assertEquals(0, restores)
    }

    // 【補足】旧形式データがある場合は、保管庫の読み取り・旧データの移行/削除・鍵の利用のいずれよりも前にスキップすること。
    // 各スタブが呼ばれたら AssertionError を投げるようにして「触っていない」ことを保証している。
    @Test fun legacyCredentialsAreSkippedBeforeAnyReadMigrationOrWrite() {
        val legacy = object : LegacyProfiles {
            override fun read(): Pair<String?, String?> = throw AssertionError("Legacy data must not be read or migrated")
            override fun clear() { throw AssertionError("Legacy data must not be removed") }
        }
        val legacyVault = ProfileVault(storage,
            ProfileCipher { throw AssertionError("Keystore must not be used") }, legacy)
        try {
            assertThrows(AssumptionViolatedException::class.java) {
                fixture.seed(legacyVault, listOf(profile), true) { throw AssertionError("Vault must not be read") }
            }
        } finally { restore() }
        assertNull(storage.bytes)
        assertEquals(0, storage.writes)
        assertEquals(0, restores)
    }

    // 【補足】生ファイルの読み取り自体が IOException になる場合もスキップし、書き戻しを行わないこと。
    @Test fun unreadableFileIsSkippedWithoutCleanup() {
        try {
            assertThrows(AssumptionViolatedException::class.java) {
                fixture.seed(vault, listOf(profile), false) { throw IOException("Synthetic read failure") }
            }
        } finally { restore() }
        assertEquals(0, storage.writes)
        assertEquals(0, restores)
    }

    // 【補足】空の保管庫には仕込みが成功し、テスト中に中身が壊されても restore でバイト単位で元に戻ること。
    // さらに 2 回目の restore() では書き戻しが起きない（冪等）こと。
    @Test fun existingEmptyVaultIsRestoredByteForByteAfterCorruption() {
        vault.save(ProfileState())
        val saved = storage.read()
        try {
            seed()
            assertEquals(listOf(profile), vault.load().profiles)
            storage.bytes = byteArrayOf(1, 2, 3)
        } finally { restore() }
        assertArrayEquals(saved, storage.bytes)
        assertEquals(ProfileState(), vault.load())
        assertEquals(1, restores)
        restore()
        assertEquals(1, restores)
    }

    // 【補足】最初に保管庫ファイルが無かった場合は、後片付けで「無い」状態（null）に戻ること。
    @Test fun initiallyAbsentVaultIsRemovedAfterSyntheticTest() {
        try {
            seed()
            assertEquals(listOf(profile), vault.load().profiles)
            storage.bytes = byteArrayOf(1, 2, 3)
        } finally { restore() }
        assertNull(storage.bytes)
        assertEquals(1, restores)
    }

    // 【補足】仕込みの書き込みが失敗しても needsRestore は既に立っているため、元の空の保管庫に書き戻されること。
    @Test fun failedSeedStillRestoresTheOriginalEmptyVault() {
        vault.save(ProfileState())
        val saved = storage.read()
        storage.failWrite = true
        try {
            assertThrows(IOException::class.java) { seed() }
        } finally { restore() }
        assertArrayEquals(saved, storage.bytes)
        assertEquals(1, restores)
    }

    // 【補足】seed を呼ぶ前に restore しても何もしないこと（@Before が途中で失敗したときの @After を想定）。
    @Test fun cleanupBeforeSetupDoesNothing() {
        storage.bytes = byteArrayOf(1, 2, 3)
        restore()
        assertArrayEquals(byteArrayOf(1, 2, 3), storage.bytes)
        assertEquals(0, restores)
    }
}
