package com.qwen.mobileshell

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.util.UUID

// 【補足】このファイルの役割: 接続プロファイル一覧の保存・読み込み・更新を担う「保管庫（vault）」。
// - 保存先（VaultStorage）・暗号（VaultCipher）・旧形式データ（LegacyProfiles）をインターフェースで受け取り、
//   Android 依存を AndroidProfileStore.kt に分離している（JVM 単体テスト app/src/test から差し替え可能にするため）。
// - MainActivity.kt が load() / upsert() / remove() / setBrowserInitialized() / save() を呼ぶ。
// - 平文のバイト列は使い終わったら fill(0) で消去し、メモリ上に認証情報が残る時間を短くする。

// 【補足】保管データ全体。profiles: 接続プロファイル一覧。retiredBrowsers: 削除待ちの WebView ブラウザープロファイル名
// （プロファイル削除や browserId 変更で不要になったもの。MainActivity.retireBrowserProfiles() が実際に削除する）。
internal data class ProfileState(
    val profiles: List<ConnectionProfile> = emptyList(),
    val retiredBrowsers: Set<String> = emptySet(),
)

// 【補足】暗号化済みバイト列の読み書き。read() は未保存なら null。
internal interface VaultStorage {
    fun read(): ByteArray?
    fun write(bytes: ByteArray)
}

internal interface VaultCipher {
    fun encrypt(bytes: ByteArray): ByteArray
    fun decrypt(bytes: ByteArray): ByteArray
}

// 【補足】旧形式（平文 SharedPreferences）の URL とトークン。新形式への移行後に clear() で削除する。
internal interface LegacyProfiles {
    fun read(): Pair<String?, String?>
    fun clear()
}

internal class ProfileVault(
    private val storage: VaultStorage,
    private val cipher: VaultCipher,
    private val legacy: LegacyProfiles,
) {
    // 【補足】読み込み手順:
    // 1. 暗号化データがあれば復号・デコードし、残っている旧データを削除して返す。
    // 2. 無ければ旧データを探し、あれば "Development" という名前のプロファイルに変換して暗号化保存してから旧データを削除する
    //    （保存が成功するまで旧データを消さないので、移行失敗時もデータが失われない）。
    // 3. どちらも無ければ空の状態を返す。
    fun load(): ProfileState {
        val saved = storage.read()
        if (saved != null) {
            val state = decode(cipher.decrypt(saved))
            legacy.clear()
            return state
        }
        val (origin, token) = legacy.read()
        if (origin == null && token == null) return ProfileState()
        val profile = ConnectionProfile.create("Development", origin.orEmpty(), token)
        val state = ProfileState(listOf(profile))
        save(state)
        legacy.clear()
        return state
    }

    // 【補足】保存手順: 件数上限を確認 → エンコード → 暗号化 → いったん復号して元と一致するか検証 → 書き込み。
    // 2 * 1024 * 1024 - 29 は、暗号化のオーバーヘッド 29 バイト（ProfileCipher.kt 参照）を加えても
    // AndroidProfileStore の読み込み上限 2 MiB に収まるようにするための上限。
    fun save(state: ProfileState) {
        require(state.profiles.size <= 64 && state.retiredBrowsers.size <= 4096) { "Restart the app to clean up retired connection data." }
        val plain = encode(state)
        try {
            if (plain.size > 2 * 1024 * 1024 - 29) throw IOException("Saved connection data is too large.")
            val encrypted = cipher.encrypt(plain)
            val verified = cipher.decrypt(encrypted)
            try {
                check(plain.contentEquals(verified)) { "Credential storage verification failed." }
            } finally {
                verified.fill(0)
            }
            storage.write(encrypted)
        } finally {
            plain.fill(0)
        }
    }

    // 【補足】プロファイルを追加または更新（upsert = update + insert）する。browserId が変わった場合は
    // 古いブラウザープロファイル名を retiredBrowsers に入れて後で削除させる。
    fun upsert(state: ProfileState, profile: ConnectionProfile): ProfileState {
        val previous = state.profiles.find { it.id == profile.id }
        require(previous != null || state.profiles.size < 64) { "At most 64 profiles are supported." }
        val retired = if (previous != null && previous.browserId != profile.browserId) {
            state.retiredBrowsers + previous.browserName
        } else state.retiredBrowsers
        val next = ProfileState(
            if (previous == null) state.profiles + profile else state.profiles.map { if (it.id == profile.id) profile else it },
            retired,
        )
        save(next)
        return next
    }

    // 【補足】プロファイルを削除し、そのブラウザープロファイル名も削除待ちにする。
    fun remove(state: ProfileState, profile: ConnectionProfile): ProfileState {
        val next = ProfileState(state.profiles.filterNot { it.id == profile.id }, state.retiredBrowsers + profile.browserName)
        save(next)
        return next
    }

    // 【補足】ブラウザープロファイル初期化済みフラグを更新する。非同期の初期化中にプロファイルが
    // 編集・削除されていた場合（id か browserId が一致しない）は例外にする。
    fun setBrowserInitialized(state: ProfileState, profile: ConnectionProfile, initialized: Boolean): ProfileState {
        val current = state.profiles.find { it.id == profile.id && it.browserId == profile.browserId }
            ?: throw IOException("The connection changed during browser initialization.")
        if (current.browserInitialized == initialized) return state
        return upsert(state, current.copy(browserInitialized = initialized))
    }

    companion object {
        // 【補足】形式識別用のマジックナンバー（ASCII で "QWP2" / "QWP3"）。LEGACY_MAGIC は browserInitialized フィールドが
        // 無い旧形式で、読み込みは可能（その場合 initialized=false 扱い）。書き込みは常に新形式 MAGIC。
        private const val LEGACY_MAGIC = 0x51575032
        private const val MAGIC = 0x51575033

        // 【補足】DataOutputStream による独自バイナリ形式:
        // MAGIC, プロファイル数, 各プロファイル(id, name, origin, token(空文字=なし), browserId, initialized),
        // 削除待ち数, 各削除待ち名。
        internal fun encode(state: ProfileState): ByteArray = ByteArrayOutputStream().use { bytes ->
            DataOutputStream(bytes).use { output ->
                output.writeInt(MAGIC)
                output.writeInt(state.profiles.size)
                for (profile in state.profiles) {
                    output.writeUTF(profile.id)
                    output.writeUTF(profile.name)
                    output.writeUTF(profile.origin)
                    output.writeUTF(profile.token.orEmpty())
                    output.writeUTF(profile.browserId)
                    output.writeBoolean(profile.browserInitialized)
                }
                output.writeInt(state.retiredBrowsers.size)
                state.retiredBrowsers.forEach(output::writeUTF)
            }
            bytes.toByteArray()
        }

        // 【補足】encode の逆変換。改ざん・破損を検出するため、すべての値を厳格に検証する
        // （UUID の正規形、件数上限、ConnectionProfile.create による再検証、ID の重複、末尾の余分なバイト等）。
        // どの検証に失敗しても IOException にまとめ、MainActivity では保存領域エラー画面（Retry/Reset）になる。
        internal fun decode(bytes: ByteArray): ProfileState = try {
            DataInputStream(ByteArrayInputStream(bytes)).use { input ->
                val format = input.readInt().also { require(it == MAGIC || it == LEGACY_MAGIC) }
                val count = input.readInt().also { require(it in 0..64) }
                val profiles = List(count) {
                    val id = input.readUTF().also { require(UUID.fromString(it).toString() == it) }
                    val name = input.readUTF()
                    val origin = input.readUTF()
                    val token = input.readUTF().ifEmpty { null }
                    val browserId = input.readUTF().also { require(UUID.fromString(it).toString() == it) }
                    val initialized = format == MAGIC && input.readUnsignedByte().also { require(it in 0..1) } == 1
                    val validated = ConnectionProfile.create(name, origin, token)
                    require(validated.name == name && validated.origin == origin)
                    ConnectionProfile(id, name, origin, token, browserId, initialized)
                }
                require(profiles.map { it.id }.toSet().size == profiles.size)
                require(profiles.map { it.browserId }.toSet().size == profiles.size)
                val retiredCount = input.readInt().also { require(it in 0..4096) }
                val retired = List(retiredCount) {
                    input.readUTF().also { name ->
                        require(name.startsWith("qwen-") && UUID.fromString(name.removePrefix("qwen-")).toString() == name.removePrefix("qwen-"))
                    }
                }.toSet()
                require(profiles.none { it.browserName in retired })
                require(input.read() == -1)
                ProfileState(profiles, retired)
            }
        } catch (error: Exception) {
            throw IOException("Saved connection data is invalid.", error)
        } finally {
            bytes.fill(0)
        }
    }
}
