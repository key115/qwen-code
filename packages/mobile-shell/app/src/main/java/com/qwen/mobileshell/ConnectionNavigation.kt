package com.qwen.mobileshell

import java.net.URI

// 【補足】このファイルの役割: WebView 内で開いていた画面（セッション ID・ワークスペース ID・context）を
// 最小限の情報だけで保存・復元する。Activity 再生成やレンダラー停止後の復旧（ConnectionRecovery.kt）に使われ、
// MainActivity.kt の doUpdateVisitedHistory() / onSaveInstanceState() で capture() され、
// openConnection() で url() から読み込み先 URL を再構築する。

/** Deliberately narrower than an arbitrary WebView URL or saved browsing history. */
// 復元できる項目を絞り、任意の WebView URL や閲覧履歴全体は保存しない。
internal data class ConnectionNavigation(
    val session: String? = null,
    val workspace: String? = null,
    val context: String? = null,
) {
    // 【補足】オリジン（末尾 "/" 付き）に "session/<id>" と "?workspace=..&context=.." を付けて URL を組み立てる。
    fun url(origin: String): String {
        val path = session?.let { "session/$it" }.orEmpty()
        val query = listOfNotNull(workspace?.let { "workspace=$it" }, context?.let { "context=$it" }).joinToString("&")
        return origin + path + if (query.isEmpty()) "" else "?$query"
    }

    companion object {
        // 【補足】ID に使える文字を英数字・_・- の 1〜128 文字に限定し、パス/クエリへの注入を防ぐ。
        private val identifier = Regex("[A-Za-z0-9_-]{1,128}")

        // 【補足】各フィールドを検証して生成する。context は "standalone" / "live" のみ許可。不正なら null。
        fun fromFields(session: String?, workspace: String?, context: String?): ConnectionNavigation? {
            if (session != null && !identifier.matches(session)) return null
            if (workspace != null && !identifier.matches(workspace)) return null
            if (context != null && context !in listOf("standalone", "live")) return null
            return ConnectionNavigation(session, workspace, context)
        }

        // 【補足】現在の URL から復元情報を取り出す。想定外の形（別オリジン、未知のパス・クエリ、重複キー、
        // 長すぎる URL）は安全側に倒してルート（空の ConnectionNavigation）を返す。
        fun capture(origin: String, url: String?): ConnectionNavigation {
            val root = ConnectionNavigation()
            if (url == null || url.length > 8192 || !OriginPolicy.isSameOrigin(origin, url)) return root
            val uri = URI(url) // isSameOrigin has already checked URI syntax and user information. （URI 構文とユーザー情報の有無は isSameOrigin で確認済み）
            val path = uri.rawPath.orEmpty()
            val session = when {
                path.isEmpty() || path == "/" -> null
                path.startsWith("/session/") -> path.removePrefix("/session/")
                else -> return root
            }
            val query = mutableMapOf<String, String>()
            if (uri.rawQuery != null) {
                for (part in uri.rawQuery.split('&')) {
                    val pair = part.split('=', limit = 2)
                    if (pair.size != 2 || pair[0] !in listOf("workspace", "context") || query.containsKey(pair[0])) return root
                    query[pair[0]] = pair[1]
                }
            }
            return fromFields(session, query["workspace"], query["context"]) ?: root
        }
    }
}
