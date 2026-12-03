package com.qwen.mobileshell

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.os.Process
import android.webkit.ValueCallback
import android.webkit.WebChromeClient.FileChooserParams
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.After
import org.junit.Test
import org.junit.runner.RunWith

// 【補足】このファイルの役割: NativeFilePicker（WebView の <input type="file"> を Android のファイル選択画面につなぐクラス、
// main/.../NativeFilePicker.kt）を端末上で検証するインストルメンテーションテスト。
// 実際のファイル選択 UI は操作せず、picker.open() → picker.result(RESULT_OK, 合成 Intent) と直接呼び出して、
// 「どんな結果ならページへ URI を渡し、どんな結果なら null（キャンセル扱い）にするか」を確かめる。
// 安全側に倒す（fail closed）ことが主眼: 読み取り権限が無い・file:// や https:// の URI・自アプリのプロバイダー・
// 101 件以上・ページ遷移後の古い結果などはすべて拒否する。
// 実在する別アプリの文書を模すため、テスト APK 側の別プロセス・別 UID で動く FilePickerFixtureProvider（同ディレクトリの .java）
// を使い、その provider に "grant"/"reset" を call() して本体アプリへの URI 読み取り権限を付与/剥奪する。
@RunWith(AndroidJUnit4::class)
class FilePickerDeviceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private var fixtureUsed = false

    // 【補足】フィクスチャを使ったテストの後に、付与した URI 権限と一時ファイルを取り消す（テスト間の干渉防止）。
    @After fun revokeFixtureGrants() {
        if (fixtureUsed) context.contentResolver.call(FilePickerFixtureProvider.BASE_URI, "reset", null, null)
    }

    // 【補足】フィクスチャ文書の URI を用意する。初回はまず reset して前回の権限を消し、granted なら読み取り権限を付与する。
    // さらに「provider が本体アプリと別 UID であること」「権限の付与状態が期待どおりであること」を前提として確認する
    // （前提が崩れているとテストの意味がなくなるため）。
    private fun document(index: Int = 0, granted: Boolean = true, base: Uri = FilePickerFixtureProvider.BASE_URI): Uri {
        if (!fixtureUsed) context.contentResolver.call(FilePickerFixtureProvider.BASE_URI, "reset", null, null)
        fixtureUsed = true
        val uri = FilePickerFixtureProvider.uri(base, index)
        if (granted) context.contentResolver.call(base, "grant", index.toString(), Bundle().apply { putString("authority", base.authority) })
        val provider = requireNotNull(context.packageManager.resolveContentProvider(uri.authority!!, 0))
        assertNotEquals("Fixture must be owned by a different UID", context.applicationInfo.uid, provider.applicationInfo.uid)
        assertEquals("Fixture URI grant", if (granted) PackageManager.PERMISSION_GRANTED else PackageManager.PERMISSION_DENIED,
            context.checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION))
        return uri
    }

    // 【補足】複数選択の結果を模した Intent を作る。複数 URI は ClipData に入れ、読み取り権限フラグを付ける。
    private fun selection(uris: List<Uri>) = Intent().apply {
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        clipData = ClipData.newRawUri("synthetic files", uris.first()).also { clip ->
            uris.drop(1).forEach { clip.addItem(ClipData.Item(it)) }
        }
    }

    // 【補足】新しいピッカーで要求を開始し、result を返したときにコールバックへ渡された値（URI 配列、拒否なら null）を返す。
    // コールバックがちょうど 1 回呼ばれ、処理中スロット（awaitingResult）が解放されることも毎回確認する。
    private fun delivered(result: Intent, multiple: Boolean = true, pickerContext: Context = context): Array<Uri>? {
        val calls = mutableListOf<Array<Uri>?>()
        val picker = NativeFilePicker(pickerContext) { }
        picker.open(Params(if (multiple) FileChooserParams.MODE_OPEN_MULTIPLE else FileChooserParams.MODE_OPEN), { true }) { calls.add(it) }
        picker.result(Activity.RESULT_OK, result)
        assertEquals("Result must complete the callback once", 1, calls.size)
        assertFalse("Result must release the picker slot", picker.awaitingResult)
        return calls.single()
    }

    // 【補足】WebView が渡す FileChooserParams のテスト用実装。選択モード（単一/複数/保存）と accept の MIME タイプだけを指定できる。
    private class Params(private val selectionMode: Int = MODE_OPEN, private val types: Array<String> = emptyArray()) : FileChooserParams() {
        override fun getMode() = selectionMode
        override fun getAcceptTypes() = types
        override fun isCaptureEnabled() = false
        override fun getTitle(): CharSequence? = null
        override fun getFilenameHint(): String? = null
        override fun createIntent() = Intent()
    }

    // 【補足】Context をラップして、PackageManager の取得回数（＝プロバイダー解決回数）と URI 権限チェック回数を数える。
    // 「同じ authority のプロバイダーは 1 回の選択で 1 回だけ解決し、権限は URI ごとに必ず確認する」ことの検証に使う。
    private class CountingContext(base: Context) : ContextWrapper(base) {
        var providerManagerReads = 0
        var permissionChecks = 0

        // The picker obtains PackageManager only when resolving a provider.
        // ピッカーが PackageManager を取得するのは、プロバイダーを解決するときだけである。
        override fun getPackageManager(): PackageManager {
            providerManagerReads++
            return super.getPackageManager()
        }

        override fun checkUriPermission(uri: Uri, pid: Int, uid: Int, flags: Int): Int {
            permissionChecks++
            return super.checkUriPermission(uri, pid, uid, flags)
        }
    }

    // 【補足】起動する Intent が ACTION_OPEN_DOCUMENT + CATEGORY_OPENABLE で、複数の MIME ヒントは type="*/*" と
    // EXTRA_MIME_TYPES に入り、複数選択可、フラグは読み取り権限のみ（書き込み権限は要求しない）であること。
    @Test fun intentUsesReadOnlyDocumentsAndPreservesMultipleMimeHints() {
        var launched: Intent? = null
        val picker = NativeFilePicker(context) { launched = it }
        assertTrue(picker.open(Params(FileChooserParams.MODE_OPEN_MULTIPLE, arrayOf("text/plain", "application/zip")), { true }) { fail("Premature callback") })
        val intent = launched!!
        assertEquals(Intent.ACTION_OPEN_DOCUMENT, intent.action)
        assertTrue(intent.hasCategory(Intent.CATEGORY_OPENABLE))
        assertEquals("*/*", intent.type)
        assertArrayEquals(arrayOf("text/plain", "application/zip"), intent.getStringArrayExtra(Intent.EXTRA_MIME_TYPES))
        assertTrue(intent.getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, false))
        assertEquals(Intent.FLAG_GRANT_READ_URI_PERMISSION, intent.flags)
    }

    // 【補足】accept 属性の正規化: 空なら "*/*"、大文字は小文字化、拡張子 .zip と MIME の重複は 1 つにまとめる、
    // 未知の拡張子や改行を含む不正値があれば制限なし（"*/*"）にする。
    @Test fun mimeHintsKeepGenericFilesAndNormalizeArchives() {
        assertEquals(listOf("*/*"), NativeFilePicker.mimeTypes(emptyArray())) // 【補足】accept 指定なし → 制限なし
        assertEquals(listOf("image/*"), NativeFilePicker.mimeTypes(arrayOf("IMAGE/*")))
        assertEquals(listOf("application/zip"), NativeFilePicker.mimeTypes(arrayOf(".zip, application/zip")))
        assertEquals(listOf("*/*"), NativeFilePicker.mimeTypes(arrayOf(".unknown-qwen-extension")))
        assertEquals(listOf("*/*"), NativeFilePicker.mimeTypes(arrayOf("text/plain\ninvalid")))
    }

    // 【補足】MIME ヒントが 1 つだけならそれを Intent の type にし、EXTRA_MIME_TYPES は付けず、単一選択モードになること。
    @Test fun singleMimeHintBecomesTheIntentType() {
        var launched: Intent? = null
        NativeFilePicker(context) { launched = it }.open(Params(types = arrayOf("IMAGE/*")), { true }) { }
        assertEquals("image/*", launched!!.type)
        assertFalse(launched!!.hasExtra(Intent.EXTRA_MIME_TYPES))
        assertFalse(launched!!.getBooleanExtra(Intent.EXTRA_ALLOW_MULTIPLE, true))
    }

    // 【補足】権限付きの 1 文書は URI がそのまま渡され、実際に中身（合成テキスト）を読めること。
    @Test fun singleGrantedDocumentDeliversReadableSyntheticBytes() {
        val uri = document()
        val actual = delivered(Intent().setData(uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), multiple = false)
        assertArrayEquals(arrayOf(uri), actual)
        val bytes = context.contentResolver.openInputStream(actual!!.single())!!.use { it.readBytes() }
        assertArrayEquals(FilePickerFixtureProvider.contents(0), bytes)
    }

    // 【補足】複数文書は選択順を保ち、重複（data と ClipData の両方にある URI など）は 1 つにまとめられること。
    @Test fun multipleGrantedDocumentsPreserveOrderAndRemoveDuplicates() {
        val uris = (0..2).map { document(it) }
        val actual = delivered(selection(uris + uris.first()).setData(uris.first()))
        assertArrayEquals(uris.toTypedArray(), actual)
        actual!!.forEachIndexed { index, uri ->
            val bytes = context.contentResolver.openInputStream(uri)!!.use { it.readBytes() }
            assertArrayEquals(FilePickerFixtureProvider.contents(index), bytes)
        }
    }

    // 【補足】単一選択モードなのに複数の URI が返ってきたら、たとえ個々は正当でも全体を拒否すること。
    @Test fun singleModeRejectsSeveralOtherwiseValidDocuments() {
        assertNull(delivered(selection(listOf(document(0), document(1))), multiple = false))
    }

    // 【補足】Intent の読み取り権限フラグと、実際の URI 権限付与の両方が必要であること
    // （1 つ目: フラグ無し、2 つ目: フラグはあるが実際の付与が無い → いずれも null）。
    @Test fun readGrantFlagAndActualGrantAreBothRequired() {
        assertNull(delivered(Intent().setData(document(0))))
        assertNull(delivered(selection(listOf(document(1, granted = false)))))
    }

    // 【補足】プロバイダーの所有者 UID がピッカー側（＝アプリ自身）と同じなら、権限があっても拒否すること
    // （自アプリの内部ファイルをページへ渡させないための防御）。ownerContext は ApplicationInfo を差し替えて
    // 「プロバイダー所有アプリ自身」になりすました Context。対照実験として通常の Context では受理されることも確認する。
    @Test fun providerOwnedByPickerContextIsRejectedDespiteReadGrant() {
        val uri = document()
        val provider = requireNotNull(context.packageManager.resolveContentProvider(uri.authority!!, 0))
        val ownerInfo = context.packageManager.getApplicationInfo(provider.packageName, 0)
        // Instrumentation's synthetic ApplicationInfo can have UID 0 on older Android.
        // 古い Android では、インストゥルメンテーションが生成した ApplicationInfo の UID が 0
        // になることがある。
        val ownerContext = object : ContextWrapper(context) {
            override fun getApplicationInfo() = ownerInfo
        }
        assertEquals("Picker context must belong to the provider UID", provider.applicationInfo.uid, ownerContext.applicationInfo.uid)
        assertArrayEquals("Control: a different-UID context accepts the granted URI", arrayOf(uri), delivered(selection(listOf(uri))))
        assertNull(delivered(selection(listOf(uri)), pickerContext = ownerContext))
    }

    // 【補足】正当な URI と file:// URI が混在したら、1 つでも危険なものがあるので全体を拒否すること。
    @Test fun mixedSelectionRejectsAllFilesWhenOneIsUnsafe() {
        assertNull(delivered(selection(listOf(document(), Uri.parse("file:///synthetic-never-read.txt"))))) // 【補足】2 件目が file:// URI
    }

    // 【補足】件数上限の境界値テスト: 100 件は受理、101 件は拒否。ClipData 100 件 + data に別の 1 件、という合計 101 件も拒否。
    @Test fun oneHundredDocumentsAreAcceptedAndOneHundredOneAreRejected() {
        val uris = (0..100).map { document(it) }
        assertArrayEquals(uris.take(100).toTypedArray(), delivered(selection(uris.take(100))))
        assertNull(delivered(selection(uris)))
        assertNull(delivered(selection(uris.take(100)).setData(uris.last())))
    }

    // 【補足】性能と安全性の両立: 同一プロバイダーの 100 件では、プロバイダー解決は選択 1 回につき 1 回だけ（キャッシュ）、
    // 権限チェックは 100 件すべてに行うこと。キャッシュが選択をまたいで残らないことも 2 回繰り返して確認する。
    @Test fun sameProviderIsResolvedOncePerSelectionAndEveryGrantIsChecked() {
        val uris = (0 until 100).map { document(it) }
        val countingContext = CountingContext(context)
        val picker = NativeFilePicker(countingContext) { }
        repeat(2) { index ->
            var calls = 0
            picker.open(Params(FileChooserParams.MODE_OPEN_MULTIPLE), { true }) {
                assertArrayEquals(uris.toTypedArray(), it)
                calls++
            }
            picker.result(Activity.RESULT_OK, selection(uris))
            assertEquals(1, calls)
            assertEquals(index + 1, countingContext.providerManagerReads)
            assertEquals((index + 1) * uris.size, countingContext.permissionChecks)
        }
    }

    // 【補足】プロバイダー解決をキャッシュしても、権限の無い 2 件目の文書を素通りさせないこと（権限チェックは 2 回行われる）。
    @Test fun cachedProviderDoesNotAllowAnotherDocumentWithoutItsOwnGrant() {
        val uris = listOf(document(0), document(1, granted = false))
        val countingContext = CountingContext(context)
        assertNull(delivered(selection(uris), pickerContext = countingContext))
        assertEquals(1, countingContext.providerManagerReads)
        assertEquals(2, countingContext.permissionChecks)
    }

    // 【補足】1 回の選択に別の authority（システム設定のプロバイダー）が混ざれば、それは別途解決され（計 2 回）、権限が無いので拒否されること。
    @Test fun secondAuthorityInOneSelectionIsResolvedSeparately() {
        val uris = listOf(document(), android.provider.Settings.System.CONTENT_URI)
        val countingContext = CountingContext(context)
        assertNull(delivered(selection(uris), pickerContext = countingContext))
        assertEquals(2, countingContext.providerManagerReads)
    }

    // 【補足】2 つの authority にまたがる権限付き文書 4 件が、順序を保って受理され、プロバイダー解決は authority ごとに 1 回（計 2 回）、
    // 権限チェックは 4 件すべてに行われ、各文書の中身も正しく読めること。
    @Test fun multipleGrantedAuthoritiesPreserveOrderAndResolveEachProviderOnce() {
        val uris = listOf(
            document(0), document(0, base = FilePickerFixtureProvider.SECOND_BASE_URI),
            document(1), document(1, base = FilePickerFixtureProvider.SECOND_BASE_URI),
        )
        val countingContext = CountingContext(context)
        val actual = delivered(selection(uris), pickerContext = countingContext)
        assertArrayEquals(uris.toTypedArray(), actual)
        assertEquals(2, countingContext.providerManagerReads)
        assertEquals(uris.size, countingContext.permissionChecks)
        actual!!.forEach { uri ->
            val bytes = context.contentResolver.openInputStream(uri)!!.use { it.readBytes() }
            assertArrayEquals(FilePickerFixtureProvider.contents(uri.lastPathSegment!!.toInt()), bytes)
        }
    }

    // 【補足】同じ番号（index 0）の文書でも authority が違えば別物として扱い、それぞれに権限付与が必要であること。
    @Test fun mixedAuthoritiesStillRequireSeparateGrantsForTheSameDocumentIndex() {
        val uris = listOf(document(0), document(0, granted = false, base = FilePickerFixtureProvider.SECOND_BASE_URI))
        val countingContext = CountingContext(context)
        assertNull(delivered(selection(uris), pickerContext = countingContext))
        assertEquals(2, countingContext.providerManagerReads)
        assertEquals(2, countingContext.permissionChecks)
    }

    // 【補足】保存モード（MODE_SAVE）や、すでに無効になったページからの要求は、選択画面を起動せず即座に null で完了すること。
    @Test fun unsupportedModeAndStaleDocumentCancelWithoutLaunching() {
        val calls = mutableListOf<Array<Uri>?>()
        val picker = NativeFilePicker(context) { fail("Must not launch") }
        picker.open(Params(FileChooserParams.MODE_SAVE), { true }, ValueCallback { calls.add(it) })
        picker.open(Params(), { false }, ValueCallback { calls.add(it) })
        assertEquals(2, calls.size)
        assertTrue(calls.all { it == null })
        assertFalse(picker.awaitingResult)
    }

    // 【補足】cancel() してもコールバック A は null で完了するが、OS の選択画面はまだ結果を返していないので処理中スロットは保持される。
    // その間の新しい要求 B は起動せず null で完了し、遅れて届いた結果は破棄される。その後ようやく新しい要求を起動できること。
    @Test fun cancellationKeepsOldPickerSlotUntilItsLateResultArrives() {
        val callsA = mutableListOf<Array<Uri>?>()
        val callsB = mutableListOf<Array<Uri>?>()
        var launches = 0
        val picker = NativeFilePicker(context) { launches++ }
        picker.open(Params(), { true }, ValueCallback { callsA.add(it) })
        picker.cancel()
        picker.cancel()
        assertTrue(picker.awaitingResult)
        picker.open(Params(), { true }, ValueCallback { callsB.add(it) })
        assertEquals(1, launches)
        picker.result(Activity.RESULT_OK, Intent().setData(Uri.parse("file:///private/never-send"))) // 【補足】遅れて届いた古い要求の結果（破棄される）
        assertEquals(1, callsA.size)
        assertNull(callsA.single())
        assertEquals(1, callsB.size)
        assertNull(callsB.single())
        assertFalse(picker.awaitingResult)
        picker.open(Params(), { true }) { }
        assertEquals(2, launches)
    }

    // 【補足】Activity 再生成で「処理中」状態だけ復元された場合（コールバックは失われている）、新しい要求は起動せずキャンセルし、
    // 持ち主のいない結果が届いてスロットが解放された後に初めて新しい要求を起動できること。
    @Test fun recreationDropsOrphanResultBeforeAllowingANewRequest() {
        var launches = 0
        var cancellations = 0
        val picker = NativeFilePicker(context) { launches++ }
        picker.restoreAwaitingResult(true)
        picker.open(Params(), { true }) { assertNull(it); cancellations++ }
        assertEquals(0, launches)
        assertEquals(1, cancellations)
        picker.result(Activity.RESULT_OK, Intent().setData(Uri.parse("content://orphan/document"))) // 【補足】持ち主のいない結果（破棄されスロット解放）
        picker.open(Params(), { true }) { }
        assertEquals(1, launches)
    }

    // 【補足】キャンセル結果の後に重複した結果や cancel() が来ても、コールバックは 1 回しか呼ばれないこと。
    @Test fun cancelledAndRepeatedResultsCompleteCallbackOnlyOnce() {
        var calls = 0
        val picker = NativeFilePicker(context) { }
        picker.open(Params(), { true }) { assertNull(it); calls++ }
        picker.result(Activity.RESULT_CANCELED, null)
        picker.result(Activity.RESULT_OK, Intent())
        picker.cancel()
        assertEquals(1, calls)
        assertFalse(picker.awaitingResult)
    }

    // 【補足】危険・読めない結果はすべて null にする（fail closed）: 自アプリ内部ファイルの file:// URI、https:// URI、
    // authority の無い content URI、存在しないプロバイダー、権限の無いシステムプロバイダー、URI ではないテキストの ClipData。
    @Test fun unsafeAndUnreadableResultsFailClosed() {
        val results = listOf(
            Intent().setData(Uri.parse("file:///data/data/com.qwen.mobileshell/no_backup/connection-profiles.v1")), // 【補足】自アプリの保管庫ファイルを指す file:// URI
            Intent().setData(Uri.parse("https://example.com/private")), // 【補足】content:// 以外のスキーム
            Intent().setData(Uri.parse("content:///missing-authority")), // 【補足】authority が空
            Intent().setData(Uri.parse("content://missing-qwen-provider/document")), // 【補足】存在しないプロバイダー
            Intent().setData(android.provider.Settings.System.CONTENT_URI), // 【補足】読み取り権限の無い実在プロバイダー
            Intent().apply { clipData = ClipData.newPlainText("not a file", "secret") }, // 【補足】URI ではなくテキストの ClipData
        )
        val picker = NativeFilePicker(context) { }
        var calls = 0
        for (result in results) {
            picker.open(Params(), { true }) { assertNull(it); calls++ }
            picker.result(Activity.RESULT_OK, result.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
            assertFalse(picker.awaitingResult)
        }
        assertEquals(results.size, calls)
    }

    // 【補足】選択中にページが別の文書へ遷移した（isCurrent が false になった）ら、正当な結果でも破棄すること。
    // 対照として、同じ結果が現在のページなら受理されることを先に確認している。
    @Test fun changedDocumentDiscardsAnOtherwiseValidGrantedResult() {
        val uri = document()
        val result = selection(listOf(uri))
        assertArrayEquals("Control: this URI must be accepted for a current document", arrayOf(uri), delivered(result))
        var current = true
        var calls = 0
        val picker = NativeFilePicker(context) { }
        picker.open(Params(), { current }) { assertNull(it); calls++ }
        current = false
        picker.result(Activity.RESULT_OK, result)
        assertEquals(1, calls)
        assertFalse(picker.awaitingResult)
    }

    // 【補足】端末にファイル選択アプリが無く起動が ActivityNotFoundException になる場合、null で完了しスロットを解放すること。
    @Test fun missingPickerCancelsAndReleasesSlot() {
        var calls = 0
        instrumentation.runOnMainSync {
            val unavailable = NativeFilePicker(context) { throw ActivityNotFoundException() }
            unavailable.open(Params(), { true }) { assertNull(it); calls++ }
            assertFalse(unavailable.awaitingResult)
        }
        assertEquals(1, calls)
    }
}
