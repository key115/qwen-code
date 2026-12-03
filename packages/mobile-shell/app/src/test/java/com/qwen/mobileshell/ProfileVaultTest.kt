package com.qwen.mobileshell

import java.io.IOException
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import javax.crypto.KeyGenerator
import org.junit.Assert.*
import org.junit.Test

// 【補足】このファイルの役割: ProfileVault（src/main/.../ProfileVault.kt、接続プロファイル一覧を暗号化して保存する保管庫）の
// JVM 単体テスト。Android の保存領域や Keystore の代わりに、メモリ上の Storage / Legacy の偽実装と
// JCE で生成した AES 鍵を注入し、次の性質を検証する:
// - 旧形式（平文）からの移行は「暗号化保存が成功してから旧データを消す」順序で、失敗しても失われず、再実行しても重複しない
// - 暗号データが壊れていたら旧データに戻らず失敗する（ダウングレード攻撃・取り違えの防止）
// - 鍵が無いとき読み込みで勝手に新しい鍵を作らない
// - オリジンやトークンが変わったらブラウザープロファイル（browserId、Cookie 等の保存領域）を作り直す
// - 書き込みに失敗したら保存済みデータも戻り値も前の状態のまま
class ProfileVaultTest {
    // 【補足】保存先の偽実装。fail = true にすると write() が IOException を投げ、ディスク書き込み失敗を再現できる。
    private class Storage : VaultStorage {
        var saved: ByteArray? = null
        var fail = false
        override fun read() = saved?.clone()
        override fun write(bytes: ByteArray) {
            if (fail) throw IOException("Injected disk failure")
            saved = bytes.clone()
        }
    }

    // 【補足】旧形式データ（平文の URL とトークンのペア）の偽実装。reads は read() の呼び出し回数で、
    // 「壊れた暗号データのときに旧データを読みに行かない」ことの確認に使う。fail で clear() の失敗を再現する。
    private class Legacy : LegacyProfiles {
        var data: Pair<String?, String?> = null to null
        var fail = false
        var reads = 0
        override fun read(): Pair<String?, String?> { reads++; return data }
        override fun clear() {
            if (fail) throw IOException("Injected cleanup failure")
            data = null to null
        }
    }

    private val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    private val storage = Storage()
    private val legacy = Legacy()
    private val cipher = ProfileCipher { key }
    private val vault = ProfileVault(storage, cipher, legacy)

    // 【補足】何も保存されていない新規インストールでは、load() で空の保管庫ファイルを作らないこと。
    @Test fun emptyInstallDoesNotCreateAVault() {
        assertTrue(vault.load().profiles.isEmpty())
        assertNull(storage.saved)
    }

    // 【補足】旧データの移行: URL を正規化してプロファイル化し、暗号化保存（保存バイト列にトークンが平文で現れない）
    // してから旧データを消すこと。2 回目の load() でも同じ結果になる（冪等＝idempotent）ことを確認。
    @Test fun migrationEncryptsBeforeRemovingPlaintextAndIsIdempotent() {
        legacy.data = "https://EXAMPLE.COM:443" to "synthetic-token" // 旧形式: 大文字・既定ポート付きの URL と平文トークン
        val first = vault.load()
        assertEquals("https://example.com/", first.profiles.single().origin) // 移行時に URL が正規化される
        assertEquals("synthetic-token", first.profiles.single().token)
        assertEquals(null to null, legacy.data)
        assertFalse(String(storage.saved!!).contains("synthetic-token"))
        assertEquals(first, vault.load())
    }

    // 【補足】移行中の書き込みが失敗したら旧データは消さずに残し、後で書き込みが直れば移行できること。
    @Test fun failedMigrationWritePreservesLegacyData() {
        legacy.data = "https://example.com" to "test-token" // 移行対象の旧データ
        storage.fail = true
        assertThrows(IOException::class.java) { vault.load() }
        assertEquals("test-token", legacy.data.second)
        assertNull(storage.saved)
        storage.fail = false
        assertEquals("test-token", vault.load().profiles.single().token)
    }

    // 【補足】暗号化保存は成功したが旧データの削除（clear）が失敗した場合: 次回の load() で
    // 保存済みデータをそのまま使い（再保存しない＝バイト列が変わらない）、旧データの削除だけ再試行すること。
    @Test fun interruptedCleanupRetriesWithoutDuplicatingProfiles() {
        legacy.data = "https://example.com" to "test-token" // 移行対象の旧データ
        legacy.fail = true
        assertThrows(IOException::class.java) { vault.load() }
        val committed = storage.saved!!.clone()
        assertEquals("test-token", legacy.data.second)
        legacy.fail = false
        assertEquals(1, vault.load().profiles.size)
        assertArrayEquals(committed, storage.saved)
        assertEquals(null to null, legacy.data)
    }

    // 【補足】旧データの URL が不正なら例外にするが、旧データ自体は捨てずに残す（ユーザーのデータを勝手に消さない）。
    @Test fun malformedLegacyAddressIsNotDiscarded() {
        legacy.data = "https://example.com/private" to "test-token" // パス付きの URL は接続先として不正
        assertThrows(IllegalArgumentException::class.java) { vault.load() }
        assertEquals("test-token", legacy.data.second)
        assertNull(storage.saved)
    }

    // 【補足】保存済み暗号データの 20 バイト目を 1 ビット改ざんすると復号/検証で失敗し、
    // そのとき旧データへフォールバックしない（legacy.reads == 0、旧データも残る）ことを確認。
    @Test fun corruptVaultNeverFallsBackToLegacy() {
        val state = ProfileState(listOf(ConnectionProfile.create("A", "https://example.com", "a"))) // 正常な暗号化データを先に保存
        vault.save(state)
        legacy.data = "https://legacy.example" to "legacy" // 読まれてはいけない旧データ
        storage.saved!![20] = (storage.saved!![20].toInt() xor 1).toByte()
        assertThrows(Exception::class.java) { vault.load() }
        assertEquals(0, legacy.reads)
        assertEquals("legacy", legacy.data.second)
    }

    // 【補足】鍵の取得関数（ProfileCipher のラムダ）が create フラグ付きで呼ばれる。読み込み時は create=false であり、
    // 鍵が無いからといって新しい鍵を生成しない（生成すると既存データが永久に読めなくなる）ことを確認。
    @Test fun missingKeyDoesNotGenerateAReplacementDuringRead() {
        vault.save(ProfileState())
        var createRequested = false
        val missing = ProfileVault(storage, ProfileCipher { create ->
            createRequested = create
            throw IOException("Missing key")
        }, legacy)
        assertThrows(IOException::class.java) { missing.load() }
        assertFalse(createRequested)
    }

    // 【補足】名前だけの変更は id・browserId・初期化済みフラグを引き継ぐ。
    // オリジン・トークンの変更（トークン削除含む）では id は同じだが browserId が新しくなり、初期化済みも false に戻る。
    // upsert 後は古いブラウザープロファイル名が retiredBrowsers（削除待ち）に入り、保存内容と一致することも確認。
    @Test fun renamePreservesIdentityButOriginAndCredentialChangesRotateBrowserState() {
        val original = ConnectionProfile.create("A", "https://example.com", "a").copy(browserInitialized = true) // 初期化済みの元プロファイル
        val rename = ConnectionProfile.create("Renamed", original.origin, "a", original)
        assertEquals(original.id, rename.id)
        assertEquals(original.browserId, rename.browserId)
        assertTrue(rename.browserInitialized)
        for (changed in listOf(
            ConnectionProfile.create("B", "https://other.example", "a", original), // オリジン変更
            ConnectionProfile.create("B", original.origin, "b", original),
            ConnectionProfile.create("B", original.origin, null, original),
        )) {
            assertEquals(original.id, changed.id)
            assertNotEquals(original.browserId, changed.browserId)
            assertFalse(changed.browserInitialized)
            val next = vault.upsert(ProfileState(listOf(original)), changed)
            assertTrue(original.browserName in next.retiredBrowsers)
            assertEquals(next, vault.load())
        }
    }

    // 【補足】旧バイナリ形式（マジックナンバー 0x51575032 = "QWP2"、browserInitialized フィールドなし）を手で組み立てて保存し、
    // 読み込めること・資格情報は保たれること・ただしブラウザー初期化は必要（未初期化扱い）であることを確認する。
    // その後 setBrowserInitialized で初期化済みにでき、保存（新形式）されることも確認。
    @Test fun previousVaultFormatKeepsCredentialsButRequiresBrowserInitialization() {
        val profile = ConnectionProfile.create("A", "https://example.com", "synthetic-token") // 旧形式（QWP2）で書き出すプロファイル
        val old = ByteArrayOutputStream().use { bytes ->
            DataOutputStream(bytes).use {
                it.writeInt(0x51575032)
                it.writeInt(1)
                it.writeUTF(profile.id)
                it.writeUTF(profile.name)
                it.writeUTF(profile.origin)
                it.writeUTF(profile.token!!)
                it.writeUTF(profile.browserId)
                it.writeInt(0)
            }
            bytes.toByteArray()
        }
        storage.saved = cipher.encrypt(old)
        val migrated = vault.load()
        assertEquals(profile, migrated.profiles.single())
        assertTrue(profile.needsBrowserInitialization(setOf(profile.browserName)))
        val ready = vault.setBrowserInitialized(migrated, profile, true)
        assertTrue(vault.load().profiles.single().browserInitialized)
        assertEquals(ready, vault.load())
    }

    // 【補足】初期化済みフラグの更新が書き込みに失敗したら、保存内容は進まない（前の値のまま）ことを true/false 両方向で確認。
    // needsBrowserInitialization は、フラグが立っていても WebView 側にそのプロファイル名が存在しなければ（空集合）再初期化が必要と判定する。
    @Test fun missingProviderNameRequiresDurableReinitializationAndFailedWritesCannotAdvance() {
        val profile = ConnectionProfile.create("A", "https://example.com", "synthetic-token") // 初期化フラグの更新対象
        var state = vault.upsert(ProfileState(), profile)
        storage.fail = true
        assertThrows(IOException::class.java) { vault.setBrowserInitialized(state, profile, true) }
        assertFalse(vault.load().profiles.single().browserInitialized)
        storage.fail = false
        state = vault.setBrowserInitialized(state, profile, true)
        val ready = state.profiles.single()
        assertFalse(ready.needsBrowserInitialization(setOf(ready.browserName)))
        assertTrue(ready.needsBrowserInitialization(emptySet()))
        storage.fail = true
        assertThrows(IOException::class.java) { vault.setBrowserInitialized(state, ready, false) }
        assertTrue(vault.load().profiles.single().browserInitialized)
        storage.fail = false
        state = vault.setBrowserInitialized(state, ready, false)
        assertFalse(vault.load().profiles.single().browserInitialized)
        assertEquals(state, vault.load())
    }

    // 【補足】ブラウザー初期化は非同期で行われるため、完了時点で古いプロファイル情報を使って setBrowserInitialized が呼ばれうる。
    // - 名前変更だけなら成功し、新しい名前を上書きしない
    // - トークン変更で browserId が変わった後や、削除された後に呼ばれたら IOException で拒否し、保存内容は変わらない
    // ことを確認する（削除したプロファイルの復活や、別資格情報への誤った初期化済みフラグを防ぐ）。
    @Test fun staleInitializationCannotRestoreDeletedOrRotatedProfilesOrOverwriteRename() {
        val original = ConnectionProfile.create("A", "https://example.com", "a") // 名前変更・トークン変更・削除の起点
        val initial = vault.upsert(ProfileState(), original)
        val renamed = vault.upsert(initial, ConnectionProfile.create("Renamed", original.origin, "a", original))
        assertEquals("Renamed", vault.setBrowserInitialized(renamed, original, true).profiles.single().name)
        val rotated = vault.upsert(renamed, ConnectionProfile.create("B", original.origin, "b", original))
        assertThrows(IOException::class.java) { vault.setBrowserInitialized(rotated, original, true) }
        assertEquals(rotated, vault.load())
        val removed = vault.remove(rotated, rotated.profiles.single())
        assertThrows(IOException::class.java) { vault.setBrowserInitialized(removed, original, true) }
        assertEquals(removed, vault.load())
    }

    // 【補足】削除したプロファイルのブラウザー名は削除待ちに入り、他のプロファイルは変わらないこと。
    @Test fun deletePersistsRetiredBrowserAndDoesNotChangeOtherProfile() {
        val a = ConnectionProfile.create("A", "https://example.com", "a") // 削除するプロファイル
        val b = ConnectionProfile.create("B", "https://example.com", "b") // 同じオリジンの別プロファイル（影響を受けないこと）
        val next = vault.remove(ProfileState(listOf(a, b)), a)
        assertEquals(listOf(b), next.profiles)
        assertTrue(a.browserName in next.retiredBrowsers)
        assertEquals(next, vault.load())
    }

    // 【補足】upsert の書き込みが失敗しても、ストレージ上の既存データは 1 バイトも変わらないこと。
    @Test fun writeFailureDoesNotChangeExistingVault() {
        vault.save(ProfileState())
        val saved = storage.saved!!.clone()
        storage.fail = true
        assertThrows(IOException::class.java) {
            vault.upsert(ProfileState(), ConnectionProfile.create("A", "https://example.com", "a")) // この書き込みは失敗させる
        }
        assertArrayEquals(saved, storage.saved)
    }

    // 【補足】decode の厳格な検証: 同一プロファイルの重複、別 id でも browserId が重複、使用中のブラウザー名が削除待ちにも入っている、
    // 末尾に余分なバイトがある、のいずれも IOException になることを確認（破損・改ざんデータを受け入れない）。
    @Test fun rejectsDuplicateProfileAndBrowserIdentitiesAndTrailingData() {
        val a = ConnectionProfile.create("A", "https://example.com", "a") // 重複させるプロファイル
        for (bad in listOf(
            ProfileState(listOf(a, a)),
            ProfileState(listOf(a, a.copy(id = java.util.UUID.randomUUID().toString()))),
            ProfileState(listOf(a), setOf(a.browserName)),
        )) assertThrows(IOException::class.java) { ProfileVault.decode(ProfileVault.encode(bad)) }
        assertThrows(IOException::class.java) { ProfileVault.decode(ProfileVault.encode(ProfileState()) + byteArrayOf(0)) }
    }

    // 【補足】OriginPolicy.canonicalRoot と ConnectionProfile.create の入力検証を確認する。
    @Test fun normalizesDefaultPortsAndIpv6WithoutAcceptingUserinfoOrPaths() {
        assertEquals("https://example.com/", OriginPolicy.canonicalRoot("HTTPS://EXAMPLE.COM:443/")) // 大文字・既定ポート :443 は正規化して省略
        assertEquals("http://[::1]:4170/", OriginPolicy.canonicalRoot("http://[::1]:4170")) // IPv6 ホストはブラケット付きで保持
        for (bad in listOf("https://user@example.com", "https://example.com/path", "https://example.com/?token=x", "file:///tmp")) { // ユーザー情報・パス・クエリ・file スキームは拒否
            assertNull(OriginPolicy.canonicalRoot(bad))
        }
        assertThrows(IllegalArgumentException::class.java) { ConnectionProfile.create(" ", "https://example.com", null) } // 空白だけの名前は不可
        assertThrows(IllegalArgumentException::class.java) { ConnectionProfile.create("A", "https://example.com", "token\n") } // 改行を含むトークンは不可（HTTP ヘッダー注入対策）
        assertFalse(ConnectionProfile.create("A", "https://example.com", "secret").toString().contains("secret")) // toString() にトークンを出さない
    }
}
