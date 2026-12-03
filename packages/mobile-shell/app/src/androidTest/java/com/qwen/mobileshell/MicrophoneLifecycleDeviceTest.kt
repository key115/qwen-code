package com.qwen.mobileshell

import android.Manifest
import android.content.pm.PackageManager
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.webkit.PermissionRequest
import android.webkit.WebView
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.TextView
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

// 【補足】このファイルの役割: マイク許可とライフサイクルの関係を検証する端末テスト。
// MainActivity.onStop() は、マイクを許可した接続（microphoneAuthorized == true）だけを閉じ、
// 「マイク接続を閉じた理由」と「再接続（Retry）」ボタンを表示する（バックグラウンドで録音が続かないようにするため）。
// テキストのみの接続はバックグラウンドに回っても維持される。
// scenario.moveToState(Lifecycle.State.CREATED) で Activity を停止状態（onStop 済み）に遷移させて確認する。
// OS の RECORD_AUDIO 権限は adb の `pm grant` 相当のシェルコマンドで事前に付与する。
@RunWith(AndroidJUnit4::class)
class MicrophoneLifecycleDeviceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()

    // 【補足】音声キャプチャだけを要求する偽の PermissionRequest。grant された内容を記録する。
    private class AudioRequest : PermissionRequest() {
        val grants = mutableListOf<List<String>>()
        override fun getOrigin(): Uri = Uri.parse("https://example.test/") // 【補足】attach() で設定するプロファイルと同一オリジン
        override fun getResources(): Array<String> = arrayOf(RESOURCE_AUDIO_CAPTURE)
        override fun grant(resources: Array<String>) { grants.add(resources.toList()) }
        override fun deny() {}
    }

    // 【補足】Activity 自身のマイク制御（NativeMicrophonePermission）で実際に許可まで進め、onGranted 経由で
    // microphoneAuthorized が立つ配線も含めて確認する。停止後は WebView が破棄され、説明文と有効な Retry ボタンが表示されること。
    // "microphone$delegate" は `by lazy` で宣言したプロパティの裏にある Lazy オブジェクトのフィールド名（Kotlin コンパイラーの命名規則）。
    @Test fun grantedConnectionClosesWhenActivityStops() {
        grantMicrophonePermission()
        val scenario = ActivityScenario.launch(MainActivity::class.java)
        lateinit var view: WebView
        val request = AudioRequest()
        scenario.onActivity { activity ->
            view = attach(activity)
            // Drive the Activity's own controller so the grant callback wiring is exercised.
            // 権限付与のコールバックが正しく接続されていることを検証するため、Activity
            // 自身のコントローラーを使う。
            val microphone = (field(activity, "microphone\$delegate") as Lazy<*>).value as NativeMicrophonePermission
            assertTrue(microphone.begin(request, "https://example.test/") { true }) // 【補足】ページは常に有効とみなす
            microphone.decide(request, true)
            assertEquals(1, request.grants.size)
        }
        scenario.moveToState(Lifecycle.State.CREATED)
        scenario.onActivity { activity ->
            assertNull(field(activity, "webView"))
            assertNull(view.parent)
            val nodes = descendants(activity.window.decorView).toList()
            assertTrue("Stopped audio connection explains why reconnect is required", nodes.any {
                it is TextView && it.text.toString() == activity.getString(R.string.microphone_closed)
            })
            assertTrue("Stopped audio connection offers an explicit reconnect button", nodes.any {
                it is Button && it.isEnabled && it.text.toString() == activity.getString(R.string.retry)
            })
            assertTrue("Reconnect explanation is shown", nodes.any {
                it is TextView && it.text.toString() == activity.getString(R.string.microphone_reconnect)
            })
        }
        scenario.close()
    }

    // 【補足】マイクを許可していない接続は、停止しても同じ WebView が画面に残ること。
    @Test fun textOnlyConnectionSurvivesActivityStop() {
        val scenario = ActivityScenario.launch(MainActivity::class.java)
        lateinit var view: WebView
        scenario.onActivity { activity -> view = attach(activity) }
        scenario.moveToState(Lifecycle.State.CREATED)
        scenario.onActivity { activity ->
            assertSame(view, field(activity, "webView"))
            assertNotNull(view.parent)
        }
        scenario.close()
    }

    // 【補足】マイク許可後に再接続（destroyConnection() をリフレクションで呼んでから新しい WebView を付け直す）すると、
    // microphoneAuthorized がリセットされ、新しい接続は停止しても閉じられないこと。
    @Test fun reconnectAfterMicrophoneGrantStartsTextOnly() {
        grantMicrophonePermission()
        val scenario = ActivityScenario.launch(MainActivity::class.java)
        lateinit var second: WebView
        scenario.onActivity { activity ->
            attach(activity)
            val request = AudioRequest()
            val microphone = (field(activity, "microphone\$delegate") as Lazy<*>).value as NativeMicrophonePermission
            assertTrue(microphone.begin(request, "https://example.test/") { true }) // 【補足】最初の接続でマイクを許可
            microphone.decide(request, true)
            // Reconnect tears the authorized view down; the replacement has not asked for audio.
            // 再接続すると音声の利用が許可されたビューは破棄される。代わりに生成したビューはまだ
            // 音声の利用を要求していない。
            MainActivity::class.java.getDeclaredMethod("destroyConnection").apply { isAccessible = true }.invoke(activity)
            second = attach(activity)
        }
        scenario.moveToState(Lifecycle.State.CREATED)
        scenario.onActivity { activity -> assertSame(second, field(activity, "webView")) }
        scenario.close()
    }

    // 【補足】UiAutomation でシェルコマンド `pm grant <パッケージ名> android.permission.RECORD_AUDIO` を実行し、
    // OS の権限ダイアログを出さずにマイク権限を付与する。付与できたかを checkSelfPermission で確認する。
    private fun grantMicrophonePermission() {
        val command = "pm grant ${instrumentation.targetContext.packageName} ${Manifest.permission.RECORD_AUDIO}"
        val output = ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(command)).use {
            it.bufferedReader().readText()
        }
        instrumentation.waitForIdleSync()
        assertEquals("Microphone grant failed: $output", PackageManager.PERMISSION_GRANTED,
            instrumentation.targetContext.checkSelfPermission(Manifest.permission.RECORD_AUDIO))
    }

    // 【補足】ビュー階層をたどる遅延シーケンス（sequence { yield(...) } は Kotlin のジェネレーター。Java の Iterator を手書きするのに近い）。
    private fun descendants(view: View): Sequence<View> = sequence {
        yield(view)
        if (view is ViewGroup) for (index in 0 until view.childCount) yieldAll(descendants(view.getChildAt(index)))
    }

    // 【補足】空の WebView を画面に置き、MainActivity の webView / activeProfile を直接設定して「接続中」状態を作る。
    private fun attach(activity: MainActivity): WebView {
        val view = WebView(activity)
        activity.setContentView(view)
        setField(activity, "webView", view)
        setField(activity, "activeProfile", ConnectionProfile.create("Lifecycle test", "https://example.test", null)) // 【補足】トークン無しの合成プロファイル
        return view
    }

    // 【補足】MainActivity の private フィールドをリフレクションで読み書きするヘルパー。
    companion object {
        private fun field(activity: MainActivity, name: String): Any? =
            MainActivity::class.java.getDeclaredField(name).apply { isAccessible = true }.get(activity)

        private fun setField(activity: MainActivity, name: String, value: Any?) {
            MainActivity::class.java.getDeclaredField(name).apply { isAccessible = true }.set(activity, value)
        }
    }
}
