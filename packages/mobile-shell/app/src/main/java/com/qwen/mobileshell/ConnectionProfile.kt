package com.qwen.mobileshell

import java.util.UUID

// 【補足】このファイルの役割: 1 件の接続先（デーモン）設定を表す値オブジェクト。
// - id: プロファイル固有の UUID。name: 表示名。origin: 正規化済みのデーモンのオリジン（例: https://host/）。
// - token: デーモンの Bearer トークン（無ければ null）。browserId: WebView のブラウザープロファイル名に使う UUID。
// - browserInitialized: そのブラウザープロファイルの保存データを消去・初期化済みかどうか。
// ProfileVault.kt が保存・検証し、MainActivity.kt の editProfile() / connect() が利用する。
// Java との違い: data class は equals/hashCode/copy を自動生成する（Java の record に近い）。
internal data class ConnectionProfile(
    val id: String,
    val name: String,
    val origin: String,
    val token: String?,
    val browserId: String,
    val browserInitialized: Boolean = false,
) {
    companion object {
        // 【補足】入力値を検証してプロファイルを生成するファクトリ。不正な値は require により
        // IllegalArgumentException になり、そのメッセージが編集画面のエラー表示に使われる。
        // 編集時（previous あり）は id を引き継ぐ。オリジンとトークンが変わらなければ browserId も引き継ぎ、
        // 変わった場合は新しい browserId を発行して、別の認証情報で古い Cookie/ストレージを再利用しないようにする。
        fun create(name: String, origin: String, token: String?, previous: ConnectionProfile? = null): ConnectionProfile {
            val label = name.trim()
            require(label.isNotEmpty() && label.length <= 120) { "Enter a name of at most 120 characters." }
            val root = OriginPolicy.canonicalRoot(origin.trim())
                ?: throw IllegalArgumentException("Enter an HTTP(S) origin without a path, query or fragment.")
            require(root.length <= 2048) { "The daemon address is too long." }
            val credential = token?.takeIf { it.isNotEmpty() }
            require(credential == null || (credential.length <= 8192 && credential.none { it.isISOControl() })) {
                "The credential is invalid or too long."
            }
            val sameConnection = previous?.origin == root && previous.token == credential
            return ConnectionProfile(
                previous?.id ?: UUID.randomUUID().toString(), label, root, credential,
                if (sameConnection) previous!!.browserId else UUID.randomUUID().toString(),
                sameConnection && previous!!.browserInitialized,
            )
        }
    }

    // 【補足】WebView の MULTI_PROFILE 機能で使うプロファイル名。MainActivity.retireBrowserProfiles() は
    // "qwen-" 接頭辞で自アプリ管理のプロファイルを見分ける。
    val browserName: String get() = "qwen-$browserId"

    // 【補足】未初期化、または WebView 側にプロファイルが存在しない（消えた）場合は再初期化が必要。
    fun needsBrowserInitialization(knownNames: Collection<String>): Boolean =
        !browserInitialized || browserName !in knownNames

    // 【補足】ログ等にトークンやオリジンが出ないよう、toString() は id だけを出力する（data class の既定実装を上書き）。
    override fun toString(): String = "ConnectionProfile(id=$id)"
}
