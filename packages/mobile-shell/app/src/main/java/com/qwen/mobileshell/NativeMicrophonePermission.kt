package com.qwen.mobileshell

import android.webkit.PermissionRequest
import java.net.URI
import java.net.URISyntaxException

// 【補足】このファイルの役割: WebView のページからのマイク使用要求（WebChromeClient.onPermissionRequest）を、
// アプリ内の同意ダイアログと Android の実行時権限（RECORD_AUDIO）につなぐ。
// MainActivity.kt が生成し、hasPermission / launchPermission / onGranted の 3 つの関数を注入する。
// 流れ: begin()（要求を検証して保留）→ ダイアログで decide() → 必要なら OS の権限要求 → result() → finish() で grant/deny。
// 同時に保留できる要求は 1 件だけ。
internal class NativeMicrophonePermission(
    private val hasPermission: () -> Boolean,
    private val launchPermission: () -> Unit,
    private val onGranted: () -> Unit,
) {
    var awaitingResult = false
        private set
    private var pending: Request? = null

    private class Request(val web: PermissionRequest, val isCurrent: () -> Boolean)

    fun restoreAwaitingResult(value: Boolean) { awaitingResult = value }

    // 【補足】要求を受け付けてよいか判定する。安全なオリジン（https、または localhost の http）、
    // 接続中のオリジンと同一、要求リソースが音声キャプチャのみ、他の要求が保留中でない、の全条件を満たす場合だけ true。
    // false の場合は既に deny() 済み。
    fun begin(web: PermissionRequest, origin: String, isCurrent: () -> Boolean): Boolean {
        // Use the same strict parser as OriginPolicy; legacy Android Uri misparses IPv6 hosts.
        // 古い Android の Uri は IPv6 ホストを誤って解析するため、OriginPolicy と同じ厳密なパーサーを使う。
        val uri = try { URI(origin) } catch (_: URISyntaxException) {
            web.deny()
            return false
        }
        val secure = uri.scheme == "https" || (uri.scheme == "http" && uri.host in listOf("localhost", "127.0.0.1", "[::1]", "::1"))
        if (pending != null || awaitingResult || !secure || !isCurrent() ||
            !OriginPolicy.isSameOrigin(origin, web.origin.toString()) ||
            !web.resources.contentEquals(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))) {
            web.deny()
            return false
        }
        pending = Request(web, isCurrent)
        return true
    }

    // 【補足】ユーザーの同意ダイアログの結果。許可かつ OS 権限が既にあれば即許可、無ければ OS の権限要求を起動する。
    fun decide(web: PermissionRequest, allowed: Boolean) {
        val request = pending?.takeIf { it.web === web } ?: return
        if (!allowed || !request.isCurrent()) { finish(false); return }
        if (hasPermission()) { finish(true); return }
        if (awaitingResult) return
        awaitingResult = true
        try { launchPermission() }
        catch (_: SecurityException) {
            awaitingResult = false
            finish(false)
        }
    }

    // 【補足】OS の権限要求の結果（MainActivity の microphoneLauncher から呼ばれる）。
    fun result(granted: Boolean) {
        if (!awaitingResult) return
        awaitingResult = false
        finish(granted)
    }

    fun cancel() { finish(false) }

    // 【補足】WebView 側が要求を取り消した場合。保留を破棄するだけで grant/deny は呼ばない。
    fun cancelledByWebView(web: PermissionRequest): Boolean {
        if (pending?.web !== web) return false
        pending = null
        return true
    }

    private fun finish(allowed: Boolean) {
        val request = pending ?: return
        pending = null
        // A late Android result retains its slot after cancellation; it cannot grant a new page.
        // 取り消した後に届いた Android の結果も元の要求に対応づけ、新しいページに許可が移らないようにする。
        if (allowed && request.isCurrent() && hasPermission()) {
            // 【補足】onGranted は MainActivity の microphoneAuthorized を true にする。以降、ファイル選択や
            // バックグラウンド移行時に接続を作り直す制御（startActivityForResult / onStop）が有効になる。
            onGranted()
            request.web.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
        } else request.web.deny()
    }
}
