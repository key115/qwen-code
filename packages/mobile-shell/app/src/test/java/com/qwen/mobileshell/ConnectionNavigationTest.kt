package com.qwen.mobileshell

import org.junit.Assert.*
import org.junit.Test

// 【補足】このファイルの役割: ConnectionNavigation（src/main/.../ConnectionNavigation.kt）の単体テスト（JUnit 4）。
// WebView で開いていた画面を復元するために保存する情報を、セッション ID・ワークスペース ID・context の
// 3 項目だけに絞り、それ以外（トークンやフラグメント、別オリジン、不正な ID）は保存も復元もしないことを確認する。
// 保存内容に秘密情報や攻撃者が仕込んだ URL が混ざると、アプリ再起動時にそのまま開いてしまう危険があるため。
class ConnectionNavigationTest {
    private val origin = "https://daemon.example/" // 【補足】保存済みの接続先オリジン（正規化済みで末尾 "/" 付き）

    // 【補足】正常系: session パスと workspace / context クエリだけが取り出され、フラグメント（#token=secret）は捨てられる。
    // toString() に秘密が出ない（ログ出力時の漏えい防止）ことと、session なしのルート URL も復元できることも確認。
    @Test fun retainsOnlySupportedNavigation() {
        val route = ConnectionNavigation.capture(origin, "${origin}session/session-123?workspace=work_1&context=live#token=secret")
        assertEquals("session-123", route.session)
        assertEquals("work_1", route.workspace)
        assertEquals("live", route.context)
        assertEquals("${origin}session/session-123?workspace=work_1&context=live", route.url(origin))
        assertFalse(route.toString().contains("secret"))
        assertEquals("${origin}?workspace=work_1", ConnectionNavigation.capture(origin, "${origin}?workspace=work_1").url(origin))
    }

    // 【補足】信頼できない/未対応の URL はすべて「ルート（空の ConnectionNavigation）」に倒れることを確認する。
    // パスの細工（空・多段・..・%2F や %61 などのエンコード）、未対応のパス（settings）、未知のクエリキー、
    // 重複キー、未許可の context 値、空値、エンコードで & を紛れ込ませる値、末尾の &、129 文字の長すぎる ID が対象。
    // assertEquals の第 1 引数（url）は失敗時に表示するメッセージ。
    @Test fun untrustedOrUnsupportedNavigationFallsBackToRoot() {
        for (url in listOf(
            "https://other.example/session/s", "https://daemon.example.evil/session/s", // 別オリジン / ホスト名の前方一致を狙った偽装
            "https://user@daemon.example/session/s", "http://daemon.example/session/s", // ユーザー情報付き / スキーム違い（http）
            "https://daemon.example:444/session/s", "file:///session/s", "not a URI", // ポート違い / file スキーム / URI として不正
            "${origin}session/", "${origin}session/a/b", "${origin}session/..",
            "${origin}session/a%2Fb", "${origin}session/%61", "${origin}settings",
            "${origin}session/a?token=secret", "${origin}session/a?daemon=https://other.example/", // 未知のクエリキー（token や接続先の差し替え）
            "${origin}session/a?workspace=one&workspace=two", "${origin}session/a?context=admin",
            "${origin}session/a?workspace=", "${origin}session/a?workspace=a%26token%3Ds",
            "${origin}session/a?workspace=a&", "${origin}session/${"a".repeat(129)}",
        )) assertEquals(url, ConnectionNavigation(), ConnectionNavigation.capture(origin, url))
    }

    // 【補足】ホストの大文字や既定ポート :443 の明示があっても同一オリジンとして扱い、フラグメントは捨てて
    // 正規化された URL を再構築することを確認。URL が null のときはルートになる。
    @Test fun defaultPortAndFragmentsNeverChangeStoredOriginOrCredentials() {
        val route = ConnectionNavigation.capture(origin, "https://DAEMON.example:443/session/s#token=secret&daemon=evil") // 大文字ホスト + 既定ポート明示 + 悪意あるフラグメント
        assertEquals("${origin}session/s", route.url(origin))
        assertEquals(ConnectionNavigation(), ConnectionNavigation.capture(origin, null))
    }

    // 【補足】保存済みのフィールド（SharedPreferences 等から読み戻した値）から復元する fromFields も、
    // 同じ検証（ID の文字種と長さ・空文字・context の許可値）を通すことを確認する。改ざんされた保存値への備え。
    @Test fun savedFieldsAreValidatedBeforeReconstruction() {
        assertNull(ConnectionNavigation.fromFields("a/b", null, null))
        assertNull(ConnectionNavigation.fromFields("s", "", null))
        assertNull(ConnectionNavigation.fromFields("s", "w", "arbitrary"))
        assertNull(ConnectionNavigation.fromFields("s", "a".repeat(129), "live"))
        assertEquals(ConnectionNavigation("s", "w", "standalone"), ConnectionNavigation.fromFields("s", "w", "standalone"))
    }
}
