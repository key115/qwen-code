package com.qwen.mobileshell

import android.annotation.SuppressLint
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.webkit.WebViewClient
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
import java.util.Collections
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

// 【補足】このファイルの役割: 「接続（Connect）」時のブラウザープロファイル初期化を、本物の MainActivity の接続処理で検証するテスト。
// 接続プロファイルごとの WebView プロファイル（名前は "qwen-<browserId>"）は、未初期化（browserInitialized == false）なら
// ページを読み込む「前に」閲覧データ（localStorage / Cookie / IndexedDB / Cache Storage）を消去してから使う決まりになっている。
// 同じ名前のプロファイルに以前のデータ（古い接続や削除済み接続の残骸）が残っていても、新しい接続に漏れないようにするため。
// 127.0.0.1 の空きポートで動く LocalFixture をデーモン役にし、最初の HTTP リクエストに古い Cookie が付いていないかまで確認する。
/** Exercises the real Connect path without an external daemon or erasing app data.
 * 外部デーモンを使わず、アプリのデータも消去せずに、実際の Connect 操作を検証する。
 */
@RunWith(AndroidJUnit4::class)
class ProfileInitializationDeviceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext

    // 【補足】手順: 1) 未初期化プロファイルの WebView プロファイルへ事前に古いデータ（STALE）を書き込む（seedStorage）。
    // 2) 一覧から Connect → 読み込まれたページの初期状態（guardInitial）に古い localStorage・Cookie・IndexedDB・キャッシュが無く、
    //    サーバーが受けた最初の文書リクエストにも Cookie が無いこと、保管庫で browserInitialized が true になったこと、
    //    WebView が正しいプロファイル名を使っていることを確認する。
    // 3) 新しいデータ（FRESH）を書いて一覧に戻り、再接続すると、今度は消去されずに FRESH が残っていること（初期化は 1 回だけ）。
    @Test fun staleUninitializedProfileClearsBeforeLoadThenReconnectPreserves() {
        val supported = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)
        if (InstrumentationRegistry.getArguments().getString("requireProfileIsolation") == "true") {
            assertTrue("This acceptance lane requires completed profile clearing", supported)
        }
        assumeTrue(supported)
        LocalFixture().use { fixture ->
            withSyntheticProfile(fixture.origin) { profile ->
                seedStorage(profile)
                ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                    lateinit var activity: MainActivity
                    scenario.onActivity { activity = it }
                    clickConnect(activity, profile)
                    val view = awaitLoadedView(activity)
                    val initial = JSONObject(evaluate(view, "window.guardInitial"))
                    assertTrue(initial.isNull("workspace"))
                    assertEquals("", initial.getString("cookie"))
                    assertFalse(initial.getJSONArray("databases").toString().contains("guard-stale-db"))
                    assertFalse(initial.getJSONArray("caches").toString().contains("guard-stale-cache"))
                    assertEquals("The first HTTP request must not carry the stale cookie", "", fixture.documentCookies.first())
                    assertTrue(AndroidProfileStore(context).vault.load().profiles.single { it.id == profile.id }.browserInitialized)
                    instrumentation.runOnMainSync {
                        assertEquals(profile.browserName, WebViewCompat.getProfile(view).name)
                    }

                    evaluate(view, "localStorage.setItem('guardWorkspace','FRESH');document.cookie='guardIdentity=FRESH; path=/'")
                    clickButton(activity, activity.getString(R.string.connection_controls, profile.name))
                    clickConnect(activity, profile)
                    val reopened = JSONObject(evaluate(awaitLoadedView(activity), "window.guardInitial"))
                    assertEquals("FRESH", reopened.getString("workspace"))
                    assertEquals("guardIdentity=FRESH", reopened.getString("cookie"))
                    assertNull("The embedded fixture failed", fixture.failure.get())
                }
            }
        }
    }

    // 【補足】MULTI_PROFILE は使えるが DELETE_BROWSING_DATA が使えない古い WebView プロバイダーの端末専用のテスト（他の端末ではスキップ）。
    // 消去できないなら安全に初期化できないので、名前付きプロファイルも WebView も作らず「WebView を更新して」というメッセージを表示し、
    // browserInitialized も立てず、デーモンへは 1 度も接続しないこと（fail closed）を確認する。
    @Test fun oldProviderFailsClosedBeforeCreatingNamedProfileOrWebView() {
        assumeTrue(WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) &&
            !WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA))
        LocalFixture().use { fixture ->
            withSyntheticProfile(fixture.origin) { profile ->
                instrumentation.runOnMainSync {
                    assertFalse(ProfileStore.getInstance().allProfileNames.contains(profile.browserName))
                }
                ActivityScenario.launch(MainActivity::class.java).use { scenario ->
                    lateinit var activity: MainActivity
                    scenario.onActivity { activity = it }
                    clickConnect(activity, profile)
                    await("The provider update message was not shown") {
                        var shown = false
                        instrumentation.runOnMainSync {
                            shown = allViews(activity.window.decorView).filterIsInstance<TextView>()
                                .any { it.text.toString() == activity.getString(R.string.provider_update) }
                        }
                        shown
                    }
                    instrumentation.runOnMainSync {
                        assertTrue(allViews(activity.window.decorView).filterIsInstance<WebView>().isEmpty())
                        assertFalse(ProfileStore.getInstance().allProfileNames.contains(profile.browserName))
                    }
                    assertFalse(AndroidProfileStore(context).vault.load().profiles.single { it.id == profile.id }.browserInitialized)
                    assertEquals("Unsupported providers must not contact the daemon", 0, fixture.requests.get())
                }
            }
        }
    }

    // 【補足】ランダム名・トークン無しの合成プロファイルを本物の保管庫に追加して body を実行し、
    // 終了後は（成否にかかわらず）WebView プロファイルの閲覧データ削除と保管庫からの削除を行う。
    private fun withSyntheticProfile(origin: String, body: (ConnectionProfile) -> Unit) {
        val store = AndroidProfileStore(context)
        val profile = ConnectionProfile.create("Initialization test ${UUID.randomUUID()}", origin, null)
        try {
            store.vault.upsert(store.vault.load(), profile)
            body(profile)
        } finally {
            try {
                if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
                    val cleared = CountDownLatch(1)
                    instrumentation.runOnMainSync {
                        val browser = ProfileStore.getInstance().getProfile(profile.browserName)
                        if (browser == null) cleared.countDown()
                        else WebStorageCompat.deleteBrowsingData(browser.webStorage) { cleared.countDown() }
                    }
                    assertTrue("Synthetic browser cleanup did not finish", cleared.await(15, TimeUnit.SECONDS))
                }
            } finally {
                val latest = store.vault.load()
                latest.profiles.find { it.id == profile.id }?.let { store.vault.remove(latest, it) }
            }
        }
    }

    // 【補足】接続前に、同じ WebView プロファイル名・同じオリジンで一時的な WebView を作り、古いデータ（STALE）を書き込む。
    // IndexedDB と Cache Storage は非同期 API なので、async 関数で書き込み、完了（seedReady）か失敗（seedError）をポーリングで待つ。
    // @SuppressLint は「JavaScript を有効にしている」という Lint 警告をテストなので抑止するためのもの。
    @SuppressLint("SetJavaScriptEnabled")
    private fun seedStorage(profile: ConnectionProfile) {
        lateinit var view: WebView
        val loaded = CountDownLatch(1)
        instrumentation.runOnMainSync {
            view = WebView(context).apply {
                WebViewCompat.setProfile(this, profile.browserName)
                settings.javaScriptEnabled = true
                settings.domStorageEnabled = true
                webViewClient = object : WebViewClient() {
                    override fun onPageFinished(view: WebView, url: String) { loaded.countDown() }
                }
                loadDataWithBaseURL(profile.origin, "<html><body>Storage seed</body></html>", "text/html", "UTF-8", null)
            }
        }
        try {
            assertTrue("Seed page did not load", loaded.await(15, TimeUnit.SECONDS))
            evaluate(view, """
                window.seedReady=false;window.seedError=null;
                (async()=>{try{
                  localStorage.setItem('guardWorkspace','STALE');document.cookie='guardIdentity=STALE; path=/';
                  await new Promise((resolve,reject)=>{
                    const request=indexedDB.open('guard-stale-db',1);
                    request.onupgradeneeded=()=>request.result.createObjectStore('items');
                    request.onerror=()=>reject(request.error);
                    request.onsuccess=()=>{
                      const db=request.result;const tx=db.transaction('items','readwrite');
                      tx.objectStore('items').put('stale','value');
                      tx.oncomplete=()=>{db.close();resolve()};tx.onerror=()=>reject(tx.error);
                    };
                  });
                  const cache=await caches.open('guard-stale-cache');
                  await cache.put('/guard-stale-resource',new Response('stale'));
                  window.seedReady=true;
                }catch(error){window.seedError=String(error)}})()
            """.trimIndent())
            await("Synthetic storage seed did not finish") {
                evaluate(view, "window.seedReady===true||typeof window.seedError==='string'") == "true"
            }
            assertEquals("null", evaluate(view, "window.seedError"))
            assertEquals("\"STALE\"", evaluate(view, "localStorage.getItem('guardWorkspace')"))
            assertEquals("\"guardIdentity=STALE\"", evaluate(view, "document.cookie"))
        } finally { instrumentation.runOnMainSync { view.destroy() } }
    }

    // 【補足】一覧で profile.name の TextView を探し、その後ろにある最初の「Connect」ボタンをクリックする。
    private fun clickConnect(activity: MainActivity, profile: ConnectionProfile) {
        instrumentation.runOnMainSync {
            val views = allViews(activity.window.decorView)
            val title = views.indexOfFirst { it is TextView && it.text.toString() == profile.name }
            assertTrue("Synthetic profile is missing from the native list", title >= 0)
            assertTrue(views.drop(title + 1).filterIsInstance<Button>()
                .first { it.text.toString().equals(activity.getString(R.string.connect), true) }.performClick())
        }
    }

    private fun clickButton(activity: MainActivity, label: String) {
        instrumentation.runOnMainSync {
            assertTrue(allViews(activity.window.decorView).filterIsInstance<Button>()
                .first { it.text.toString().equals(label, true) }.performClick())
        }
    }

    // 【補足】WebView がちょうど 1 つ作られ、フィクスチャページの初期状態の収集（guardReady）が完了するまで待つ。
    private fun awaitLoadedView(activity: MainActivity): WebView {
        var view: WebView? = null
        await("Connect did not create a WebView") {
            instrumentation.runOnMainSync {
                view = allViews(activity.window.decorView).filterIsInstance<WebView>().singleOrNull()
            }
            view != null
        }
        await("The embedded fixture did not load") {
            evaluate(view!!, "window.guardReady===true||typeof window.guardError==='string'") == "true"
        }
        assertEquals("null", evaluate(view!!, "window.guardError"))
        return view!!
    }

    private fun allViews(view: View): List<View> = listOf(view) + if (view is ViewGroup) {
        (0 until view.childCount).flatMap { allViews(view.getChildAt(it)) }
    } else emptyList()

    // 【補足】predicate が true になるまで 50ms 間隔で最大 15 秒待つ。
    private fun await(message: String, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 15_000
        while (!predicate()) {
            assertTrue(message, SystemClock.uptimeMillis() < deadline)
            SystemClock.sleep(50)
        }
    }

    private fun evaluate(view: WebView, script: String): String {
        val done = CountDownLatch(1)
        var result = ""
        instrumentation.runOnMainSync { view.evaluateJavascript(script) { result = it; done.countDown() } }
        assertTrue("JavaScript evaluation did not finish", done.await(10, TimeUnit.SECONDS))
        return result
    }

    // 【補足】デーモン役の最小 HTTP サーバー。受けたリクエスト数（requests）と、ルート文書 "/" へのリクエストに付いていた
    // Cookie ヘッダー（documentCookies）を記録し、"/" には PAGE を、それ以外（favicon 等）には空の本文を返す。
    // PAGE は読み込み直後に localStorage・Cookie・IndexedDB の DB 名・Cache Storage のキャッシュ名を window.guardInitial に集める。
    // Cache-Control: no-store でブラウザーのキャッシュを使わせず、毎回サーバーに問い合わせさせる。
    private class LocalFixture : Closeable {
        private val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val origin = "http://127.0.0.1:${server.localPort}/" // 【補足】合成プロファイルの接続先オリジン
        val requests = AtomicInteger()
        val documentCookies: MutableList<String> = Collections.synchronizedList(mutableListOf())
        val failure = AtomicReference<Throwable?>()
        @Volatile private var activeSocket: Socket? = null
        private val worker = Thread({
            try {
                while (!server.isClosed) {
                    server.accept().use { socket ->
                        activeSocket = socket
                        socket.soTimeout = 3_000
                        val input = socket.getInputStream().bufferedReader(Charsets.US_ASCII)
                        val request = input.readLine() ?: return@use
                        requests.incrementAndGet()
                        var cookie = ""
                        while (true) {
                            val header = input.readLine() ?: break
                            if (header.isEmpty()) break
                            if (header.startsWith("Cookie:", true)) cookie = header.substringAfter(':').trim()
                        }
                        val document = request.substringAfter(' ').substringBefore(' ') == "/"
                        if (document) documentCookies.add(cookie)
                        val body = if (document) PAGE.toByteArray(Charsets.UTF_8) else byteArrayOf()
                        val headers = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n" +
                            "Content-Length: ${body.size}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
                        socket.getOutputStream().apply {
                            write(headers.toByteArray(Charsets.US_ASCII))
                            write(body)
                            flush()
                        }
                    }
                    activeSocket = null
                }
            } catch (error: Exception) {
                if (!server.isClosed) failure.set(error)
            }
        }, "profile-initialization-fixture").apply { isDaemon = true; start() }

        override fun close() {
            server.close()
            activeSocket?.close()
            worker.join(5_000)
        }

        companion object {
            private val PAGE = """
                <!doctype html><meta charset="utf-8"><script>
                window.guardReady=false;window.guardError=null;
                window.guardInitial={workspace:localStorage.getItem('guardWorkspace'),cookie:document.cookie};
                (async()=>{try{
                  window.guardInitial.databases=(await indexedDB.databases()).map(db=>db.name);
                  window.guardInitial.caches=await caches.keys();
                  window.guardReady=true;
                }catch(error){window.guardError=String(error)}})();
                </script><body>Profile initialization fixture</body>
            """.trimIndent()
        }
    }
}
