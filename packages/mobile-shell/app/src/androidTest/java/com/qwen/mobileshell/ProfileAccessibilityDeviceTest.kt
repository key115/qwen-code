package com.qwen.mobileshell

import android.content.Context
import android.os.Bundle
import android.os.SystemClock
import android.util.AtomicFile
import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

// 【補足】このファイルの役割: 接続プロファイル一覧・編集画面・保管庫エラー画面のアクセシビリティ（TalkBack などの支援技術向け情報）を
// 端末上で検証するテスト。UiAutomation でアクティブウィンドウのアクセシビリティノード木（AccessibilityNodeInfo）を取得し、
// 画面読み上げで見える情報（text / contentDescription / hintText / labeledBy / liveRegion / isPassword）を確認する。
// 主な観点: 各ボタンがどのプロファイルに対する操作かを説明していること、入力欄が見えているラベルと結び付いていること、
// トークンがどのノードにも露出しないこと、検証エラーや保管庫エラーが polite なライブリージョンとして読み上げられること。
// 本物の MainActivity は既定の保管庫を使うため、EmptyProfileFixture で「空の保管庫」の場合だけ合成プロファイルを仕込み、
// 後で元に戻す（下の KDoc のとおり、既存データを置き換える恐れがあればスキップ）。
/**
 * MainActivity uses the default vault. Run only on an empty test installation;
 * existing, unreadable, legacy or interrupted connection data is never replaced.
 * A production storage seam for prefixed activity fixtures is deferred.
 *
 * MainActivity は既定の保管領域を使うので、データのないテスト用インストールでのみ実行する。
 * 既存の接続データは、読み取り不能、旧形式、書き込み中断のいずれの場合も置き換えない。
 * 接頭辞で区別した Activity 用フィクスチャを扱えるように本番のストレージを差し替える対応は見
 * 送っている。
 */
@RunWith(AndroidJUnit4::class)
class ProfileAccessibilityDeviceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private lateinit var store: AndroidProfileStore
    private val fixture = EmptyProfileFixture()
    private val alpha = ConnectionProfile.create("Accessibility Alpha", "https://alpha.example", "synthetic-token") // 【補足】トークンあり（露出しないことを検査）
    private val beta = ConnectionProfile.create("Accessibility Beta", "https://beta.example", null) // 【補足】トークン無し

    // 【補足】各テスト前の準備: 保管庫の書き込みが中断された痕跡（AtomicFile の .bak / .new）があればスキップし、
    // 旧形式データの有無を EmptyProfileFixture に伝えて、空の保管庫にだけ alpha / beta を仕込む。
    @Before fun seedProfiles() {
        assumeTrue("Refusing to overwrite an interrupted connection-vault write",
            !File(vaultFile().path + ".bak").exists() && !File(vaultFile().path + ".new").exists())
        val legacy = context.getSharedPreferences("qwen_profiles", Context.MODE_PRIVATE)
        store = AndroidProfileStore(context)
        fixture.seed(store.vault, listOf(alpha, beta), legacy.all.isNotEmpty()) {
            vaultFile().takeIf { it.exists() }?.readBytes()
        }
    }

    // 【補足】各テスト後の後片付け: 元々ファイルが無ければ削除し、あれば元の暗号文を AtomicFile で書き戻して一致を確認する。
    @After fun restoreProfiles() {
        fixture.restore { bytes ->
            val file = AtomicFile(vaultFile())
            if (bytes == null) {
                file.delete()
                assertFalse("The synthetic connection vault must be removed", file.baseFile.exists())
            } else {
                val output = file.startWrite()
                try {
                    output.write(bytes)
                    file.finishWrite(output)
                } catch (error: Exception) {
                    file.failWrite(output)
                    throw error
                }
                assertArrayEquals("The original empty vault ciphertext must be preserved", bytes, file.readFully())
            }
        }
    }

    // 【補足】一覧の「接続」「編集」「削除」ボタンが、見た目のラベルを保ったまま contentDescription で
    // 「どのプロファイルに対する操作か」（例: "Connect to Accessibility Alpha"）を説明し、クリック可能であること。
    // あわせて、一覧画面のどのノードにも保存済みトークンが現れないことを確認する。
    @Test fun profileActionsIdentifyTheirOwnConnection() {
        ActivityScenario.launch(MainActivity::class.java).use {
            for (profile in listOf(alpha, beta)) {
                for ((action, descriptionResource) in listOf(
                    R.string.connect to R.string.connect_profile,
                    R.string.edit to R.string.edit_named_profile,
                    R.string.delete to R.string.delete_named_profile,
                )) {
                    val description = context.getString(descriptionResource, profile.name)
                    val node = findWithScroll(description) { it.contentDescription?.toString() == description }
                    assertTrue("$description must be clickable", node.isClickable)
                    assertTrue("$description must keep its visible action label", node.text.toString().equals(context.getString(action), ignoreCase = true))
                    assertFalse("The profile list must not expose the saved token in any accessibility node", walk(instrumentation.uiAutomation.rootInActiveWindow).any { item ->
                        listOf(item.text, item.contentDescription, item.hintText).any { it?.toString()?.contains("synthetic-token") == true }
                    })
                }
            }
        }
    }

    // 【補足】編集画面の 3 つの入力欄（名前・アドレス・トークン）が labeledBy で見えているラベルと結び付いていること。
    // トークン欄はパスワード欄で、ヒントを表示し、保存済みトークンを中身として持たない（再入力方式）こと。
    @Test fun editorFieldsExposeTheirVisibleLabelsAndKeepTheTokenMasked() {
        ActivityScenario.launch(MainActivity::class.java).use {
            openFirstEditor()
            for (label in listOf(R.string.profile_name, R.string.daemon_address, R.string.daemon_token)) {
                val field = find("Editable field: ${context.getString(label)}") { it.isEditable && it.hintText?.toString() == context.getString(label) }
                val related = field.labeledBy
                assertNotNull("Input must identify its visible label", related)
                assertEquals("The field must identify ${context.getString(label)}", context.getString(label), related!!.text.toString())
            }
            val secret = find("Masked token field") { it.isEditable && it.hintText?.toString() == context.getString(R.string.daemon_token) }
            assertTrue("Saved token input must be a password field", secret.isPassword)
            assertTrue("Saved token input must show its hint", secret.isShowingHintText)
            assertFalse("Saved token input must not expose its token", secret.text?.toString().orEmpty().contains("synthetic-token"))
            assertFalse("The saved token must not reach any accessibility node", walk(instrumentation.uiAutomation.rootInActiveWindow).any { node ->
                listOf(node.text, node.contentDescription, node.hintText).any { it?.toString()?.contains("synthetic-token") == true }
            })
        }
    }

    // 【補足】横画面で、名前を変更しつつ不正なアドレスを保存 → 検証エラーが polite ライブリージョンで表示される →
    // アドレスを元に直して保存すると、変更した名前で保存され、オリジン・トークン・browserId・初期化状態は維持されること。
    // ACTION_SET_TEXT で入力欄の文字列を直接置き換えている（キーボード入力の代わり）。
    @Test fun validationIsPoliteAndTheUserCanCorrectTheAddress() {
        ActivityScenario.launch(MainActivity::class.java).use {
            it.onActivity { activity -> activity.requestedOrientation = android.content.pm.ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE }
            openFirstEditor()
            val renamed = "Accessibility Alpha corrected"
            setText(find("Profile name field") { it.isEditable && it.hintText?.toString() == context.getString(R.string.profile_name) }, renamed)
            val address = find("Daemon address field") { it.isEditable && it.hintText?.toString() == context.getString(R.string.daemon_address) }
            setText(address, "invalid-origin")
            clickText(R.string.save)
            val error = find("Visible changed-origin validation message") { it.isVisibleToUser && it.text?.toString() == context.getString(R.string.changed_origin_credential) }
            assertEquals("Validation must be a polite live region", View.ACCESSIBILITY_LIVE_REGION_POLITE, error.liveRegion)
            setText(find("Daemon address field after validation") { it.isEditable && it.hintText?.toString() == context.getString(R.string.daemon_address) }, alpha.origin)
            clickText(R.string.save)
            find("Renamed profile in the noneditable connection list") { !it.isEditable && it.text?.toString() == renamed }
            val saved = store.vault.load().profiles.first { it.id == alpha.id }
            assertEquals("Correcting the address must commit the edited name", renamed, saved.name)
            assertEquals("The origin must be preserved", alpha.origin, saved.origin)
            assertTrue("The saved credential must be preserved", alpha.token == saved.token)
            assertEquals("The browser identity must be preserved", alpha.browserId, saved.browserId)
            assertEquals("Browser initialization must be preserved", alpha.browserInitialized, saved.browserInitialized)
        }
    }

    // 【補足】保管庫が壊れている（復号不能）場合のエラー説明が polite ライブリージョンであること。
    @Test fun storageFailureHasPoliteDescription() {
        corruptVault()
        ActivityScenario.launch(MainActivity::class.java).use {
            val description = find("Storage recovery description") { it.text?.toString() == context.getString(R.string.storage_unavailable_hint) }
            assertEquals("Storage failure must be a polite live region", View.ACCESSIBILITY_LIVE_REGION_POLITE, description.liveRegion)
        }
    }

    // 【補足】保管庫エラー画面がスクロール可能で、「リセット」の確認ダイアログでキャンセルすると画面が維持され、
    // 壊れた保管庫のバイト列（1,2,3）が消されずに残ること（利用者の同意なくデータを消さない）。
    @Test fun storageRecoveryIsScrollableAndResetCancellationPreservesData() {
        corruptVault()
        ActivityScenario.launch(MainActivity::class.java).use {
            find("Scrollable storage recovery page") { it.className?.toString() == "android.widget.ScrollView" }
            clickText(R.string.reset_profiles)
            find("Reset confirmation warning") { it.text?.toString() == context.getString(R.string.reset_profiles_warning) }
            clickText(android.R.string.cancel)
            instrumentation.waitForIdleSync()
            find("Recovery page still shown after cancelling Reset") {
                it.text?.toString() == context.getString(R.string.storage_unavailable_hint)
            }
            assertArrayEquals("Cancelling Reset must preserve the synthetic corrupt vault", byteArrayOf(1, 2, 3), vaultFile().readBytes())
        }
    }

    private fun openFirstEditor() {
        clickText(R.string.edit)
    }

    // 【補足】ラベル文字列が一致するクリック可能なノードを（必要ならスクロールして）探し、アクセシビリティ操作でクリックする。
    private fun clickText(resource: Int) {
        val label = context.getString(resource)
        assertTrue("Click must be accepted: $label", findWithScroll("Clickable button: $label") { it.isClickable && it.text?.toString()?.equals(label, true) == true }
            .performAction(AccessibilityNodeInfo.ACTION_CLICK))
    }

    private fun setText(node: AccessibilityNodeInfo, text: String) {
        assertTrue("Text update must be accepted: ${node.hintText}", node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }))
    }

    // 【補足】MainActivity が使う既定の保管庫ファイル。corruptVault() は復号できない 3 バイトで上書きして保管庫エラーを再現する。
    private fun vaultFile() = File(context.noBackupFilesDir, "connection-profiles.v1")
    private fun corruptVault() { vaultFile().writeBytes(byteArrayOf(1, 2, 3)) }

    // 【補足】最大 5 秒、50ms 間隔でアクセシビリティ木を探索し、自アプリのウィンドウで predicate に合うノードを返す。見つからなければ失敗。
    private fun find(what: String, predicate: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo {
        val deadline = SystemClock.uptimeMillis() + 5_000
        do {
            instrumentation.waitForIdleSync()
            val root = instrumentation.uiAutomation.rootInActiveWindow
            if (root?.packageName == context.packageName) walk(root).firstOrNull(predicate)?.let { return it }
            SystemClock.sleep(50)
        } while (SystemClock.uptimeMillis() < deadline)
        throw AssertionError("Expected native accessibility node not found: $what")
    }

    // 【補足】画面に見えているノードを探し、無ければスクロール可能なノードを前方へスクロールして最大 5 回再試行する。
    // それでも無ければ find() で待つ。一覧が画面に収まらない端末（小画面・横画面）でも動くようにするため。
    private fun findWithScroll(what: String, predicate: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo {
        repeat(5) {
            instrumentation.waitForIdleSync()
            val root = instrumentation.uiAutomation.rootInActiveWindow
            if (root?.packageName == context.packageName) {
                walk(root).firstOrNull { it.isVisibleToUser && predicate(it) }?.let { return it }
                walk(root).firstOrNull { it.isScrollable }?.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
            }
            SystemClock.sleep(150)
        }
        return find(what) { it.isVisibleToUser && predicate(it) }
    }

    // 【補足】アクセシビリティノード木を深さ優先でたどる遅延シーケンス。
    private fun walk(node: AccessibilityNodeInfo): Sequence<AccessibilityNodeInfo> = sequence {
        yield(node)
        for (index in 0 until node.childCount) node.getChild(index)?.let { yieldAll(walk(it)) }
    }
}
