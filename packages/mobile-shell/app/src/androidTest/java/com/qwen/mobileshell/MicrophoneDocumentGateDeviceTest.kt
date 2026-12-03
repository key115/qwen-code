package com.qwen.mobileshell

import android.app.Activity
import android.content.Intent
import android.webkit.WebView
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

// 【補足】このファイルの役割: MainActivity.startActivityForResult() の「マイク許可中の文書ゲート」を検証する端末テスト。
// マイクを許可した接続中に WebView がファイル選択（ACTION_OPEN_DOCUMENT）や保存（ACTION_CREATE_DOCUMENT）の
// 外部 Activity を起動すると、MainActivity が停止して onStop() で接続が閉じられてしまう。そのため MainActivity は
// 起動を横取りし、RESULT_CANCELED（データ無し）を 1 回だけ返したうえで「再接続するか編集を続けるか」のダイアログを出す。
// ここでは ActivityResult API のランチャーを直接登録して起動し、結果の受け渡しとダイアログの挙動だけを確認する
// （private フィールドはリフレクションで読み書きする）。
@RunWith(AndroidJUnit4::class)
class MicrophoneDocumentGateDeviceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()

    // 【補足】ファイル選択の起動はキャンセル結果（ペイロード無し）で 1 回だけ完了し、ダイアログが表示されること。
    // 「編集を続ける」（否定ボタン）を押しても WebView は同じまま画面に残り、2 回目の要求も同様に処理されること。
    @Test fun cancelledOpenCompletesOnceAndKeepEditingAllowsAnotherRequest() {
        Fixture().use { fixture ->
            repeat(2) { attempt ->
                fixture.launch(Intent.ACTION_OPEN_DOCUMENT)
                instrumentation.waitForIdleSync()
                fixture.scenario.onActivity { activity ->
                    assertEquals(List(attempt + 1) { Activity.RESULT_CANCELED }, fixture.results)
                    assertTrue("Cancelled results must have no payload", fixture.payloads.all { it == null })
                    val dialog = field(activity, "activeDialog") as AlertDialog
                    assertTrue(dialog.isShowing)
                    dialog.getButton(AlertDialog.BUTTON_NEGATIVE).performClick()
                    assertSame(fixture.view, field(activity, "webView"))
                    assertNotNull(fixture.view.parent)
                }
            }
        }
    }

    // 【補足】保存（ACTION_CREATE_DOCUMENT）も同様に横取りされ、ダイアログを戻る操作（cancel）で閉じても現在のページが維持されること。
    @Test fun cancelledSaveAndDialogBackKeepTheCurrentPage() {
        Fixture().use { fixture ->
            fixture.launch(Intent.ACTION_CREATE_DOCUMENT)
            instrumentation.waitForIdleSync()
            fixture.scenario.onActivity { activity ->
                assertEquals(listOf(Activity.RESULT_CANCELED), fixture.results)
                assertEquals(listOf<Intent?>(null), fixture.payloads)
                val dialog = field(activity, "activeDialog") as AlertDialog
                assertTrue(dialog.isShowing)
                dialog.cancel()
                assertFalse(dialog.isShowing)
                assertSame(fixture.view, field(activity, "webView"))
                assertNotNull(fixture.view.parent)
            }
        }
    }

    // 【補足】起動直後（post された処理が走る前）に接続中プロファイルが変わった場合でも、ランチャーにはキャンセル結果を返して完了させるが、
    // 新しい（別の）ページに対して再接続ダイアログは出さないこと。
    @Test fun staleLaunchStillCompletesButCannotPromptForANewerPage() {
        Fixture().use { fixture ->
            fixture.scenario.onActivity { activity ->
                fixture.launcher.launch(Intent(Intent.ACTION_OPEN_DOCUMENT).setType("text/plain"))
                setField(activity, "activeProfile", null)
            }
            instrumentation.waitForIdleSync()
            fixture.scenario.onActivity { activity ->
                assertEquals(listOf(Activity.RESULT_CANCELED), fixture.results)
                assertEquals(listOf<Intent?>(null), fixture.payloads)
                assertNull(field(activity, "activeDialog"))
            }
        }
    }

    // 【補足】MainActivity を起動し、接続済み・マイク許可済みの状態を人工的に作るフィクスチャ。
    // 空の WebView を画面に置いて webView / activeProfile / microphoneAuthorized フィールドに直接設定し、
    // テスト用キーで ActivityResult ランチャーを登録して、届いた resultCode と data を記録する。close() で登録解除と Activity 終了を行う。
    private class Fixture : AutoCloseable {
        val scenario = ActivityScenario.launch(MainActivity::class.java)
        val results = mutableListOf<Int>()
        val payloads = mutableListOf<Intent?>()
        lateinit var launcher: ActivityResultLauncher<Intent>
        lateinit var view: WebView

        init {
            scenario.onActivity { activity ->
                view = WebView(activity)
                activity.setContentView(view)
                setField(activity, "webView", view)
                setField(activity, "activeProfile", ConnectionProfile.create("Document gate test", "https://example.test", null)) // 【補足】トークン無しの合成プロファイル
                // This suite verifies ActivityResult routing; real capture is covered by the HTML acceptance harness.
                // このテストでは ActivityResult の受け渡しを確認する。実際の録音は HTML の受け入れ
                // テストで検証する。
                setField(activity, "microphoneAuthorized", true)
                launcher = activity.activityResultRegistry.register("microphone-document-test", ActivityResultContracts.StartActivityForResult()) {
                    results.add(it.resultCode)
                    payloads.add(it.data)
                }
            }
        }

        fun launch(action: String) {
            scenario.onActivity { launcher.launch(Intent(action).setType("text/plain")) }
        }

        override fun close() {
            scenario.onActivity { launcher.unregister() }
            scenario.close()
        }
    }

    // 【補足】MainActivity の private フィールドをリフレクションで読み書きするヘルパー（Java の Field.setAccessible(true) と同じ）。
    // companion object は Java の static メンバーに相当し、Fixture（ネストクラス）からも呼べる。
    companion object {
        private fun field(activity: MainActivity, name: String): Any? =
            MainActivity::class.java.getDeclaredField(name).apply { isAccessible = true }.get(activity)

        private fun setField(activity: MainActivity, name: String, value: Any?) {
            MainActivity::class.java.getDeclaredField(name).apply { isAccessible = true }.set(activity, value)
        }
    }
}
