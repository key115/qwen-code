package com.qwen.mobileshell

import android.os.Build
import android.os.Bundle
import android.os.Parcel
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.Button
import android.widget.TextView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.ProfileStore
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.Closeable
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

// 【補足】このファイルの役割: MainActivity の「接続の自動復旧（connection recovery）」を実機/エミュレーターで検証する
// インストルメンテーションテスト（androidTest。JVM 上ではなく端末上で動く）。
// 画面回転やプロセス再生成で Activity が作り直されたとき、MainActivity.onSaveInstanceState() が Bundle の
// "connection-recovery" に ConnectionRecovery（ConnectionRecovery.kt）を保存し、onCreate() で復元する。
// 検証の柱:
//   - 保存される Bundle に認証トークンが含まれないこと（Parcel にシリアライズしたバイト列を検索）。
//   - 復元時は保管庫（ProfileVault）を読み直してトークンを再取得し、新しい WebView を作ること。
//   - マイク許可中・トークン変更・プロファイル削除・オリジン変更・「接続一覧に戻る」操作では復元しないこと。
//   - 同一オリジンの別プロファイル同士でストレージ（localStorage）が分離されたままであること。
//   - レンダラープロセスが落ちた後は、再生成後も Retry ボタン経由でしか再接続しないこと。
// テスト用に 127.0.0.1 の空きポートで最小限の HTTP サーバー（Fixture）を立て、それを接続先デーモンに見立てる。
// MULTI_PROFILE / DELETE_BROWSING_DATA 非対応の WebView では assumeTrue でスキップする
// （インストルメンテーション引数 requireProfileIsolation=true なら失敗扱いにする）。
@RunWith(AndroidJUnit4::class)
class ConnectionRecoveryDeviceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val store get() = AndroidProfileStore(instrumentation.targetContext)
    private val route = "/session/recovery-session?workspace=recovery-workspace&context=live"
    // 【補足】store は `get()` 付きのプロパティなので、参照するたびに新しい AndroidProfileStore を生成する
    // （キャッシュを介さず毎回ディスク上の保管庫を読み直すため【推測】）。
    // route は復旧対象となる Web Shell 内の画面位置（セッション/ワークスペース/コンテキスト）の例。

    // 【補足】正常系: 再生成後に「新しい」WebView で同じ route・同じトークン・同じブラウザープロファイルに復帰し、
    // かつ保存 Bundle のキーが想定の 6 個だけで、シリアライズ後のバイト列（UTF-16LE / UTF-8 の両方で検索）にトークンが無いことを確認する。
    // Fixture のページは URL フラグメント（#token=...）からトークンを読み window.recoveryToken に置くので、
    // それが一致すれば復元時に保管庫からトークンを取り直して URL に付けたことが分かる。
    @Test fun recreationRestoresFreshAuthenticatedViewWithoutSavingCredentials() = withFixture { fixture, profile ->
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            var activity = activity(scenario)
            val original = connect(activity, profile)
            navigate(original)
            val saved = Bundle()
            instrumentation.runOnMainSync { instrumentation.callActivityOnSaveInstanceState(activity, saved) }
            val snapshot = saved.getBundle("connection-recovery")!!
            assertEquals(setOf("profile", "browser", "session", "workspace", "context", "retry"), snapshot.keySet())
            val parcel = Parcel.obtain()
            try {
                parcel.writeBundle(saved)
                val bytes = parcel.marshall()
                assertFalse(String(bytes, Charsets.UTF_16LE).contains(profile.token!!))
                assertFalse(String(bytes, Charsets.UTF_8).contains(profile.token))
            } finally { parcel.recycle() }
            scenario.recreate()
            activity = activity(scenario)
            val restored = awaitView(activity)
            assertNotSame(original, restored)
            assertRoute(restored)
            assertEquals("\"${profile.token}\"", evaluate(restored, "window.recoveryToken"))
            instrumentation.runOnMainSync { assertEquals(profile.browserName, WebViewCompat.getProfile(restored).name) }
            assertNull(fixture.failure.get())
        }
    }

    // 【補足】マイク許可済みの接続は復旧情報を保存せず、再生成後は接続一覧画面に戻ることを確認する。
    // private フィールド microphoneAuthorized をリフレクション（Java の Field.setAccessible と同じ）で true にして、
    // 実際のマイク許可ダイアログを経ずにその状態を作っている。
    @Test fun microphoneAuthorizedConnectionIsNotSavedOrAutomaticallyRestored() = withFixture { _, profile ->
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            val activity = activity(scenario)
            navigate(connect(activity, profile))
            val saved = Bundle()
            instrumentation.runOnMainSync {
                MainActivity::class.java.getDeclaredField("microphoneAuthorized").apply {
                    isAccessible = true
                    setBoolean(activity, true)
                }
                instrumentation.callActivityOnSaveInstanceState(activity, saved)
            }
            assertFalse("Microphone-authorized connections must not be saved for automatic recovery", saved.containsKey("connection-recovery"))
            scenario.recreate()
            assertConnections(activity(scenario))
        }
    }

    // 【補足】名前の変更だけなら browserId が変わらないので復元される。トークンを変更すると
    // ConnectionProfile.create() が新しい browserId を発行するため、古い復旧情報（旧 browserId）では復元されないことを確認する。
    @Test fun renameRestoresButCredentialRotationDoesNot() = withFixture { _, profile ->
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            navigate(connect(activity(scenario), profile))
            val renamed = ConnectionProfile.create("Renamed recovery profile", profile.origin, profile.token, store.vault.load().profiles.first { it.id == profile.id })
            store.vault.upsert(store.vault.load(), renamed)
            scenario.recreate()
            assertRoute(awaitView(activity(scenario)))
            val rotated = ConnectionProfile.create(renamed.name, renamed.origin, "synthetic-rotated", renamed)
            store.vault.upsert(store.vault.load(), rotated)
            scenario.recreate()
            assertConnections(activity(scenario))
        }
    }

    // 【補足】接続中のプロファイルを削除した後の再生成では、存在しないプロファイルに復帰しないことを確認する。
    @Test fun deletionCannotRestoreOldGeneration() = withFixture { _, profile ->
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            navigate(connect(activity(scenario), profile))
            store.vault.remove(store.vault.load(), profile)
            scenario.recreate()
            assertConnections(activity(scenario))
        }
    }

    // 【補足】オリジン（接続先アドレス）を変えると browserId も変わるため、旧世代の復旧情報では復元しないことを確認する。
    @Test fun originChangesCannotRestoreOldGeneration() = withFixture { _, profile ->
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            navigate(connect(activity(scenario), profile))
            val moved = ConnectionProfile.create(profile.name, "https://unreachable.invalid/", profile.token, profile) // 【補足】同じ id のままオリジンだけ別アドレスに変更
            store.vault.upsert(store.vault.load(), moved)
            scenario.recreate()
            assertConnections(activity(scenario))
        }
    }

    // 【補足】同じオリジンを指す 2 つのプロファイルが、それぞれ独立した WebView プロファイル（localStorage）を持ち、
    // 再生成後も 2 つ目のプロファイルの状態（SECOND / synthetic-second）で復元され、1 つ目に戻すと FIRST が残っていることを確認する。
    // R.string.connection_controls のボタンは接続画面から一覧に戻る操作。
    @Test fun sameOriginProfilesKeepTheirOwnStorageAfterRecreation() = withFixture { _, first ->
        val second = ConnectionProfile.create("Second recovery ${UUID.randomUUID()}", first.origin, "synthetic-second")
        store.vault.upsert(store.vault.load(), second)
        try {
            ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                var activity = activity(scenario)
                val firstView = connect(activity, first)
                evaluate(firstView, "localStorage.setItem('recoveryIdentity','FIRST')")
                click(activity, activity.getString(R.string.connection_controls, first.name))
                val secondView = connect(activity, second)
                assertEquals("null", evaluate(secondView, "localStorage.getItem('recoveryIdentity')"))
                evaluate(secondView, "localStorage.setItem('recoveryIdentity','SECOND')")
                navigate(secondView)
                scenario.recreate()
                activity = activity(scenario)
                val restored = awaitView(activity)
                assertRoute(restored)
                assertEquals("\"SECOND\"", evaluate(restored, "localStorage.getItem('recoveryIdentity')"))
                assertEquals("\"synthetic-second\"", evaluate(restored, "window.recoveryToken"))
                click(activity, activity.getString(R.string.connection_controls, second.name))
                assertEquals("\"FIRST\"", evaluate(connect(activity, first), "localStorage.getItem('recoveryIdentity')"))
            }
        } finally { cleanProfile(second) }
    }

    // 【補足】WebView のレンダラープロセスを強制終了（API 29 以上で使える terminate()）すると Retry ボタンが出る。
    // その状態で再生成しても自動接続せず Retry が表示されたまま（retryRequired フラグが保存される）で、
    // Retry を押すと新しい WebView で元の route に復帰することを確認する。
    @Test fun terminatedRendererRequiresRetryEvenAfterRecreation() = withFixture { _, profile ->
        assumeTrue(Build.VERSION.SDK_INT >= 29)
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            var activity = activity(scenario)
            val original = connect(activity, profile)
            navigate(original)
            instrumentation.waitForIdleSync()
            instrumentation.runOnMainSync {
                assertTrue("The renderer must actually terminate", original.webViewRenderProcess!!.terminate())
            }
            await("Renderer failure did not offer Retry") { hasButton(activity, activity.getString(R.string.retry)) }
            scenario.recreate()
            activity = activity(scenario)
            assertTrue(hasButton(activity, activity.getString(R.string.retry)))
            assertNoView(activity)
            click(activity, activity.getString(R.string.retry))
            val restored = awaitView(activity)
            assertNotSame(original, restored)
            assertRoute(restored)
            assertEquals("\"${profile.token}\"", evaluate(restored, "window.recoveryToken"))
        }
    }

    // 【補足】利用者が自分で接続一覧に戻った場合は、その後の再生成で前の接続に勝手に戻らないことを確認する。
    @Test fun choosingConnectionsClearsRecovery() = withFixture { _, profile ->
        ActivityScenario.launch(MainActivity::class.java).use { scenario ->
            val activity = activity(scenario)
            navigate(connect(activity, profile))
            click(activity, activity.getString(R.string.connection_controls, profile.name))
            scenario.recreate()
            assertConnections(activity(scenario))
        }
    }

    // 【補足】ConnectionRecovery.fromBundle() の入力検証（端末不要の純粋なロジックテスト）。
    // UUID でない ID、'#' や '&' を含むセッション/ワークスペース（URL への注入）、未知の context は null（復元しない）になる。
    @Test fun malformedSavedIdentityOrRouteIsRejected() {
        val profile = ConnectionProfile.create("Synthetic", "https://daemon.example/", "never-save-this-token") // 【補足】保管庫には登録しない合成データ
        val snapshot = ConnectionRecovery(profile.id, profile.browserId, ConnectionNavigation("s", "w", "live"))
        assertEquals(snapshot, ConnectionRecovery.fromBundle(snapshot.toBundle()))
        assertNull(ConnectionRecovery.fromBundle(snapshot.toBundle().apply { putString("profile", "malformed") }))
        assertNull(ConnectionRecovery.fromBundle(snapshot.toBundle().apply { putString("browser", "malformed") }))
        assertNull(ConnectionRecovery.fromBundle(snapshot.toBundle().apply { putString("session", "s#token=secret") }))
        assertNull(ConnectionRecovery.fromBundle(snapshot.toBundle().apply { putString("workspace", "w&daemon=evil") }))
        assertNull(ConnectionRecovery.fromBundle(snapshot.toBundle().apply { putString("context", "unknown") }))
    }

    // 【補足】テスト用サーバー自体のテスト。Chromium の「事前接続（preconnect）」のように何も送らない接続が先に来ても、
    // タイムアウト後に次の接続へ正しく応答できる（サーバーが詰まらない）ことを確認する。
    @Test fun fixtureSurvivesAnIdleBrowserPreconnect() {
        Fixture().use { fixture ->
            val address = InetAddress.getByName("127.0.0.1")
            val port = java.net.URI(fixture.origin).port
            Socket(address, port).use {
                Socket(address, port).use { request ->
                    request.soTimeout = 10_000
                    request.getOutputStream().write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".toByteArray())
                    assertTrue(request.getInputStream().bufferedReader().readText().contains("window.recoveryReady=true"))
                }
            }
            assertNull(fixture.failure.get())
        }
    }

    // 【補足】各テストの共通前処理/後処理。プロファイル分離機能の対応確認 → Fixture サーバー起動 →
    // ランダム名・ランダムトークンのプロファイルを保管庫に登録 → body 実行 → サーバー側エラーが無いことを確認 →
    // 最後に必ず（finally）プロファイルとブラウザーデータを削除する。
    private fun withFixture(body: (Fixture, ConnectionProfile) -> Unit) {
        val supported = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) && WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)
        if (InstrumentationRegistry.getArguments().getString("requireProfileIsolation") == "true") assertTrue(supported)
        assumeTrue(supported)
        Fixture().use { fixture ->
            val profile = ConnectionProfile.create("Recovery ${UUID.randomUUID()}", fixture.origin, "synthetic-recovery-${UUID.randomUUID()}")
            store.vault.upsert(store.vault.load(), profile)
            try {
                body(fixture, profile)
                assertNull("Loopback fixture failed", fixture.failure.get())
            } finally { cleanProfile(profile) }
        }
    }

    // 【補足】WebView プロファイルの閲覧データ削除（非同期、完了コールバックを CountDownLatch で待つ）と、
    // 保管庫からのプロファイル削除を行う。WebView API はメインスレッドで呼ぶ必要があるため runOnMainSync を使う。
    private fun cleanProfile(profile: ConnectionProfile) {
        try {
            val cleared = CountDownLatch(1)
            instrumentation.runOnMainSync {
                val browser = ProfileStore.getInstance().getProfile(profile.browserName)
                if (browser == null) cleared.countDown()
                else WebStorageCompat.deleteBrowsingData(browser.webStorage) { cleared.countDown() }
            }
            assertTrue(cleared.await(15, TimeUnit.SECONDS))
        } finally {
            val state = store.vault.load()
            state.profiles.find { it.id == profile.id }?.let { store.vault.remove(state, it) }
        }
    }

    // 【補足】ActivityScenario から現在の Activity インスタンスを取り出す。recreate() 後は別インスタンスになるため毎回取り直す。
    // lateinit は「後で必ず代入する」非 null 変数の宣言。
    private fun activity(scenario: ActivityScenario<MainActivity>): MainActivity {
        lateinit var result: MainActivity
        scenario.onActivity { result = it }
        return result
    }

    // 【補足】一覧画面で profile.name の TextView を探し、その後ろにある最初の「Connect」ボタンを押して、WebView の読み込み完了を待つ。
    private fun connect(activity: MainActivity, profile: ConnectionProfile): WebView {
        instrumentation.runOnMainSync {
            val all = views(activity.window.decorView)
            val title = all.indexOfFirst { it is TextView && it.text.toString() == profile.name }
            assertTrue("Synthetic profile not found", title >= 0)
            assertTrue(all.drop(title + 1).filterIsInstance<Button>().first { it.text.toString().equals(activity.getString(R.string.connect), true) }.performClick())
        }
        return awaitView(activity)
    }

    // 【補足】history.replaceState で、ページを再読み込みせずに URL のパスとクエリだけを route に書き換える。
    private fun navigate(view: WebView) {
        evaluate(view, "history.replaceState({},'', '$route')")
        assertRoute(view)
    }

    private fun assertRoute(view: WebView) { assertEquals("\"$route\"", evaluate(view, "location.pathname+location.search")) }

    // 【補足】画面上に WebView がちょうど 1 つ現れ、Fixture のページが読み込み完了（window.recoveryReady）するまで待つ。
    private fun awaitView(activity: MainActivity): WebView {
        var view: WebView? = null
        await("Connection did not create a WebView") {
            instrumentation.runOnMainSync { view = views(activity.window.decorView).filterIsInstance<WebView>().singleOrNull() }
            view != null
        }
        await("Loopback fixture did not load") { evaluate(view!!, "window.recoveryReady===true") == "true" }
        return view!!
    }

    // 【補足】WebView が無く「プロファイル追加」ボタンがある＝接続一覧画面にいる、ことの確認。
    private fun assertConnections(activity: MainActivity) {
        assertNoView(activity)
        assertTrue(hasButton(activity, activity.getString(R.string.add_profile)))
    }

    private fun assertNoView(activity: MainActivity) {
        instrumentation.runOnMainSync { assertTrue(views(activity.window.decorView).filterIsInstance<WebView>().isEmpty()) }
    }

    private fun hasButton(activity: MainActivity, label: String): Boolean {
        var found = false
        instrumentation.runOnMainSync { found = views(activity.window.decorView).filterIsInstance<Button>().any { it.text.toString().equals(label, true) } }
        return found
    }

    private fun click(activity: MainActivity, label: String) {
        instrumentation.runOnMainSync { assertTrue(views(activity.window.decorView).filterIsInstance<Button>().first { it.text.toString().equals(label, true) }.performClick()) }
    }

    // 【補足】ビュー階層を再帰的にたどり、全 View を平坦なリストにする（Espresso を使わず直接 View を探すための補助）。
    private fun views(view: View): List<View> = listOf(view) + if (view is ViewGroup) (0 until view.childCount).flatMap { views(view.getChildAt(it)) } else emptyList()

    // 【補足】predicate が true になるまで 50ms 間隔で最大 20 秒ポーリングし、超えたら message でテスト失敗にする。
    private fun await(message: String, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 20_000
        while (!predicate()) {
            assertTrue(message, SystemClock.uptimeMillis() < deadline)
            SystemClock.sleep(50)
        }
    }

    // 【補足】WebView で JavaScript を実行し、結果を JSON 文字列として返す（文字列なら "\"...\"" のように引用符付き、null は "null"）。
    // evaluateJavascript は非同期コールバックなので CountDownLatch で最大 10 秒待つ。
    private fun evaluate(view: WebView, script: String): String {
        val done = CountDownLatch(1)
        var value = ""
        instrumentation.runOnMainSync { view.evaluateJavascript(script) { value = it; done.countDown() } }
        assertTrue(done.await(10, TimeUnit.SECONDS))
        return value
    }

    // 【補足】接続先デーモン役の最小 HTTP サーバー。127.0.0.1 の空きポート（ServerSocket(0)）で待ち受け、
    // デーモンスレッドで 1 接続ずつ処理する。リクエスト行とヘッダーを読み捨て、どのパスにも同じ HTML を返す。
    // HTML 内のスクリプトは、URL フラグメントのトークンを window.recoveryToken に退避してからフラグメントを消し、
    // 読み込み完了の印として window.recoveryReady=true を立てる。
    // サーバースレッドで起きた想定外の例外は failure に記録し、テスト側で assertNull して検出する。
    private class Fixture : Closeable {
        private val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val origin = "http://127.0.0.1:${server.localPort}/" // 【補足】プロファイルの接続先として登録するオリジン
        val failure = AtomicReference<Throwable?>()
        @Volatile private var activeSocket: Socket? = null
        private val worker = Thread({
            try {
                while (!server.isClosed) {
                    server.accept().use { socket ->
                        activeSocket = socket
                        socket.soTimeout = 3000
                        try {
                            val reader = socket.getInputStream().bufferedReader()
                            if (reader.readLine() == null) return@use
                            while (!reader.readLine().isNullOrEmpty()) { }
                            val body = """<!doctype html><body>Recovery fixture<script>
                                window.recoveryToken=new URLSearchParams(location.hash.slice(1)).get('token');
                                history.replaceState({},'',location.pathname+location.search);
                                window.recoveryReady=true;
                                </script></body>""".toByteArray()
                            socket.getOutputStream().apply {
                                write("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n".toByteArray())
                                write(body)
                                flush()
                            }
                        } catch (_: java.net.SocketTimeoutException) {
                            // Chromium may preconnect without sending an HTTP request.
                            // Chromium は HTTP 要求を送る前に接続だけを確立することがある。
                        } catch (_: java.net.SocketException) {
                            // Activity/renderer teardown may cancel a connection mid-response.
                            // Activity やレンダラーの終了処理によって、応答の途中で接続が切れる場合が
                            // ある。
                        }
                    }
                    activeSocket = null
                }
            } catch (error: Exception) { if (!server.isClosed) failure.set(error) }
        }, "connection-recovery-fixture").apply { isDaemon = true; start() }

        // 【補足】サーバーソケットと処理中のソケットを閉じ、ワーカースレッドの終了を最大 4 秒待つ。
        override fun close() {
            server.close()
            activeSocket?.close()
            worker.join(4000)
        }
    }
}
