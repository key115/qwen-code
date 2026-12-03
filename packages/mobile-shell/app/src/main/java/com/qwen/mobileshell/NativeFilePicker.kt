package com.qwen.mobileshell

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ProviderInfo
import android.net.Uri
import android.os.Process
import android.webkit.MimeTypeMap
import android.webkit.ValueCallback
import android.webkit.WebChromeClient.FileChooserParams
import android.widget.Toast
import java.util.Locale

// 【補足】このファイルの役割: WebView 内の <input type="file"> の要求（WebChromeClient.onShowFileChooser）を
// Android のシステムのファイル選択画面（ACTION_OPEN_DOCUMENT）につなぎ、結果を検証して WebView に返す。
// MainActivity.kt が生成し、launch には ActivityResult API のランチャーを渡す。
// 同時に 1 件だけ処理し、awaitingResult は Activity 再生成をまたいで onSaveInstanceState で保持される。
internal class NativeFilePicker(
    private val context: Context,
    private val launch: (Intent) -> Unit,
) {
    var awaitingResult = false
        private set
    private var pending: Request? = null

    // 【補足】処理中の要求。isCurrent は「要求元の WebView/ページがまだ有効か」を判定する関数で、
    // ページ遷移後に古い要求の結果を新しいページへ渡さないために使う。
    private class Request(
        val multiple: Boolean,
        val isCurrent: () -> Boolean,
        val callback: ValueCallback<Array<Uri>>,
    )

    fun restoreAwaitingResult(value: Boolean) { awaitingResult = value }

    // 【補足】ファイル選択を開始する。処理中・無効なページ・未対応モード（保存モード等）の場合は即座に null を返して終了。
    // 戻り値 true は「この要求を処理した（callback を必ず呼ぶ）」ことを WebView に伝える。
    fun open(params: FileChooserParams, isCurrent: () -> Boolean, callback: ValueCallback<Array<Uri>>): Boolean {
        if (awaitingResult || !isCurrent() || params.mode !in listOf(FileChooserParams.MODE_OPEN, FileChooserParams.MODE_OPEN_MULTIPLE)) {
            callback.onReceiveValue(null)
            return true
        }
        // 【補足】ACTION_OPEN_DOCUMENT の Intent を組み立てる。MIME タイプが 1 種類ならそれを type に、
        // 複数なら type を "*/*" にして EXTRA_MIME_TYPES で候補を渡す（Android の決まった指定方法）。
        // 起動に失敗（選択アプリがない／権限エラー）したら launchFailed で callback に null を返し、トーストを出す。
        val multiple = params.mode == FileChooserParams.MODE_OPEN_MULTIPLE
        val types = mimeTypes(params.acceptTypes.orEmpty())
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = if (types.size == 1) types.single() else "*/*"
            if (types.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        pending = Request(multiple, isCurrent, callback)
        awaitingResult = true
        try {
            launch(intent)
        } catch (_: ActivityNotFoundException) {
            launchFailed()
        } catch (_: SecurityException) {
            launchFailed()
        }
        return true
    }

    private fun launchFailed() {
        awaitingResult = false
        cancel()
        Toast.makeText(context, R.string.file_picker_unavailable, Toast.LENGTH_LONG).show()
    }

    fun cancel() {
        val request = pending
        pending = null
        // The OS result still belongs to this request, even after its callback is cancelled.
        // コールバックを取り消した後も、OS から返る結果は元のリクエストに属する。
        request?.callback?.onReceiveValue(null)
    }

    // 【補足】システムのファイル選択画面からの結果（MainActivity の filePickerLauncher から呼ばれる）。
    fun result(code: Int, data: Intent?) {
        val request = pending
        pending = null
        awaitingResult = false
        if (request == null) return
        val uris = if (code == Activity.RESULT_OK && request.isCurrent()) {
            try { validateResult(data, request.multiple) } catch (_: RuntimeException) { null }
        } else null
        request.callback.onReceiveValue(uris)
    }

    // 【補足】返ってきた URI を厳しく検証する。読み取り権限フラグが付いている、件数が 100 件以内、
    // content:// スキームで実在するプロバイダーのもの、自アプリ自身のプロバイダーではない（自アプリの内部ファイルを
    // ページに渡させないため）、実際に読み取り権限が付与されている、をすべて満たす場合だけ返す。
    private fun validateResult(data: Intent?, multiple: Boolean): Array<Uri>? {
        if (data == null || data.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION == 0) return null
        val clip = data.clipData
        if (clip != null && clip.itemCount > 100) return null
        val uris = buildList {
            data.data?.let(::add)
            if (clip != null) for (index in 0 until clip.itemCount) {
                add(clip.getItemAt(index).uri ?: return null)
            }
        }.distinct()
        if (uris.isEmpty() || uris.size > 100 || (!multiple && uris.size != 1)) return null
        val providers = mutableMapOf<String, ProviderInfo>()
        for (uri in uris) {
            if (uri.scheme != "content" || uri.authority.isNullOrBlank()) return null
            val provider = providers.getOrPut(uri.authority!!) {
                context.packageManager.resolveContentProvider(uri.authority!!, 0) ?: return null
            }
            if (provider.applicationInfo.uid == context.applicationInfo.uid) return null
            if (context.checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED) return null
        }
        return uris.toTypedArray()
    }

    companion object {
        // 【補足】accept 属性（例: "image/png,.pdf"）を MIME タイプのリストに変換する。拡張子は MimeTypeMap で変換し、
        // 変換できない・形式が不正なものが 1 つでもあれば制限なし（"*/*"）にする。
        internal fun mimeTypes(accept: Array<out String>): List<String> {
            val hints = accept.flatMap { it.split(',') }.map { it.trim().lowercase(Locale.ROOT) }.filter { it.isNotEmpty() }
            if (hints.isEmpty()) return listOf("*/*") // accept 指定なし → 全種類のファイルを許可
            val result = hints.map { hint ->
                val type = if (hint.startsWith('.')) MimeTypeMap.getSingleton().getMimeTypeFromExtension(hint.substringAfterLast('.')) else hint
                if (type == null || type == "*/*" || !type.matches(Regex("[a-z0-9!#\u0024&^_.+-]+/([a-z0-9!#\u0024&^_.+-]+|\\*)"))) return listOf("*/*")
                type
            }
            return result.distinct()
        }
    }
}
