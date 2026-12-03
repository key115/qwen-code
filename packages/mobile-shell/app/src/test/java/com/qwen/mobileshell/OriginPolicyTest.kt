package com.qwen.mobileshell

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// 【補足】このファイルの役割: OriginPolicy（src/main/.../OriginPolicy.kt、URL/オリジン検証ユーティリティ）の単体テスト。
// WebView アプリは接続先デーモン以外のページに権限（マイク等）や遷移を許すと危険なので、
// 同一オリジン判定・保存する接続先 URL の形式チェック・外部アプリで開いてよいリンクの判定を網羅的に確認する。
class OriginPolicyTest {
    // 【補足】同一オリジン判定: スキーム・ホスト・ポートで比較し、URL 文字列の前方一致などで騙されないこと。
    @Test fun comparesParsedOrigins() {
        val origin = "https://daemon.example" // 基準となるデーモンのオリジン
        assertTrue(OriginPolicy.isSameOrigin(origin, "https://DAEMON.example:443/session/1")) // 大文字ホスト・既定ポート明示でも同一
        assertTrue(OriginPolicy.isSameOrigin("http://[::1]:8080", "http://[::1]:8080/?x=1")) // IPv6 ホストも正しく比較できる
        for (url in listOf("https://daemon.example.evil/", "https://daemon.example@evil/", "https://user@daemon.example/", "https://daemon.example:444/", "http://daemon.example/", "javascript:alert(1)", "https://daemon.example\\@evil/")) { // 偽装ホスト・ユーザー情報・ポート/スキーム違い・javascript:・バックスラッシュ細工
            assertFalse(url, OriginPolicy.isSameOrigin(origin, url))
        }
    }

    // 【補足】保存できる接続先（デーモンのルート URL）の判定。トークンを含みうる部分（ユーザー情報・クエリ・フラグメント）は拒否する。
    @Test fun validatesSavedDaemonRoots() {
        for (url in listOf("https://daemon.example", "http://localhost:3000/", "http://[::1]:8080/")) assertTrue(url, OriginPolicy.isDaemonRoot(url)) // http(s) のルート URL（localhost・IPv6 含む）は有効
        for (url in listOf("", "relative", "file:///tmp/a", "https://user:token@daemon.example", "https://daemon.example/path", "https://daemon.example?token=secret", "https://daemon.example#token=secret", "https://daemon.example:65536")) assertFalse(url, OriginPolicy.isDaemonRoot(url)) // 空・相対・file・資格情報・パス/クエリ/フラグメント付き・不正ポートは無効
    }

    // 【補足】外部アプリへ渡してよいリンクは http(s) と mailto だけ。intent: 等は他アプリの起動や任意コード実行に悪用されうる。
    @Test fun onlyOpensKnownExternalSchemes() {
        assertTrue(OriginPolicy.isExternalLink("https://example.com/docs")) // https リンクは外部ブラウザーで開ける
        assertTrue(OriginPolicy.isExternalLink("mailto:help@example.com"))
        for (url in listOf("intent://example/", "javascript:alert(1)", "file:///etc/passwd", "content://provider/1", "data:text/html,hello")) assertFalse(url, OriginPolicy.isExternalLink(url)) // intent・javascript・file・content・data スキームは開かない
    }
}
