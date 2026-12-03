package com.qwen.mobileshell

import java.net.URI
import java.net.URISyntaxException
import java.util.Locale

// 【補足】このファイルの役割: URL/オリジンの検証ロジックを集約したユーティリティ（Kotlin の object はシングルトン）。
// 接続先の入力検証（ConnectionProfile.create）、WebView 内の遷移制限・ダイアログ/権限要求の発信元確認
// （MainActivity.kt、NativeMicrophonePermission.kt）、URL 復元（ConnectionNavigation.capture）から使われる。
// android.net.Uri ではなく java.net.URI を使うのは、古い Android の Uri が IPv6 ホストを誤って解析するため
// （NativeMicrophonePermission.kt の既存コメント参照）。
internal object OriginPolicy {
    // 【補足】http/https で、ホストがあり、ユーザー情報（user:pass@）を含まず、ポートが有効範囲の URI だけを返す。
    private fun parseHttp(value: String): URI? = try {
        URI(value).takeIf {
            (it.scheme.equals("https", true) || it.scheme.equals("http", true)) &&
                !it.host.isNullOrBlank() && it.rawUserInfo == null &&
                (it.port == -1 || it.port in 1..65535)
        }
    } catch (_: URISyntaxException) {
        null
    }

    // 【補足】パス・クエリ・フラグメントを持たない「ルート」URL（末尾の / は可）かどうか。
    fun isDaemonRoot(value: String): Boolean = parseHttp(value)?.let {
        (it.rawPath.isNullOrEmpty() || it.rawPath == "/") &&
            it.rawQuery == null && it.rawFragment == null
    } ?: false

    // 【補足】ルート URL を正規化する。スキームとホストを小文字化し、既定ポート（https:443 / http:80）は省略し、
    // 末尾を "/" に揃える。例: "HTTPS://Example.com:443" → "https://example.com/"。不正なら null。
    fun canonicalRoot(value: String): String? {
        if (!isDaemonRoot(value)) return null
        val uri = parseHttp(value) ?: return null
        val scheme = uri.scheme.lowercase(Locale.ROOT)
        val port = if ((scheme == "https" && uri.port == 443) || (scheme == "http" && uri.port == 80)) -1 else uri.port
        return URI(scheme, null, uri.host.lowercase(Locale.ROOT), port, "/", null, null).toASCIIString()
    }

    // 【補足】スキーム・ホスト・ポート（省略時は既定ポートで補完）が一致すれば同一オリジンとみなす。
    fun isSameOrigin(origin: String, target: String): Boolean {
        val left = parseHttp(origin) ?: return false
        val right = parseHttp(target) ?: return false
        fun port(uri: URI) = if (uri.port != -1) uri.port else if (uri.scheme.equals("https", true)) 443 else 80
        return left.scheme.equals(right.scheme, true) && left.host.equals(right.host, true) && port(left) == port(right)
    }

    // 【補足】外部アプリ（ブラウザー・メーラー）に渡してよいリンクか。http(s) と mailto だけを許可する。
    fun isExternalLink(value: String): Boolean = parseHttp(value) != null || try {
        URI(value).scheme.equals("mailto", true)
    } catch (_: URISyntaxException) {
        false
    }
}
