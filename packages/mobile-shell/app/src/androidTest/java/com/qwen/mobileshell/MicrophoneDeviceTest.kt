package com.qwen.mobileshell

import android.net.Uri
import android.webkit.PermissionRequest
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

// 【補足】このファイルの役割: NativeMicrophonePermission（main/.../NativeMicrophonePermission.kt）の状態遷移を検証するテスト。
// ページからのマイク要求は begin()（検証して保留）→ decide()（アプリ内の同意ダイアログの結果）→ 必要なら OS の権限要求 →
// result()（OS の結果）と進み、最後に PermissionRequest.grant() か deny() のどちらかを「ちょうど 1 回」呼ぶ。
// 実 WebView や実際の権限ダイアログは使わず、偽の PermissionRequest（WebRequest）と 3 つのラムダ
// （OS 権限の有無 osPermission、OS 権限要求の起動回数 launches、許可時コールバック回数 grants）で観測する。
// 主な検証観点: OS 権限が既にあってもアプリ内の明示的同意が必要、同意しなければ OS に要求しない、
// オリジン・リソース種別の厳格な検査、古い（遷移済みの）ページへの許可禁止、二重応答の防止、Activity 再生成時の扱い。
@RunWith(AndroidJUnit4::class)
class MicrophoneDeviceTest {
    // 【補足】WebView の PermissionRequest の偽物。要求元 URL と要求リソースを指定でき、grant/deny の呼び出しを記録する。
    private class WebRequest(
        private val url: String = "https://daemon.example/", // 【補足】既定の要求元（接続先と同一オリジン）
        private val types: Array<String> = arrayOf(RESOURCE_AUDIO_CAPTURE),
    ) : PermissionRequest() {
        var denied = 0
        var grants = mutableListOf<List<String>>()
        override fun getOrigin(): Uri = Uri.parse(url)
        override fun getResources(): Array<String> = types
        override fun grant(resources: Array<String>) { grants.add(resources.toList()) }
        override fun deny() { denied++ }
    }

    private var osPermission = false
    private var launches = 0
    private var grants = 0
    private var current = true
    private val controller = NativeMicrophonePermission({ osPermission }, { launches++ }, { grants++ })
    private fun begin(request: WebRequest, origin: String = "https://daemon.example/") = controller.begin(request, origin) { current } // 【補足】origin は接続中プロファイルのオリジン
    // 【補足】current を false にすると「要求元のページはもう有効でない（遷移済み）」状態を再現できる。

    // 【補足】OS のマイク権限が既にあっても、begin() や result() だけでは許可されず、
    // アプリ内で decide(true) したときに初めて音声キャプチャだけが許可されること（OS 権限要求は起動しない）。
    @Test fun existingOsPermissionStillRequiresExplicitConsent() {
        osPermission = true
        val request = WebRequest()
        assertTrue(begin(request))
        assertEquals(0, grants)
        controller.result(true)
        assertEquals(0, grants)
        controller.decide(request, true)
        assertEquals(listOf(listOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)), request.grants)
        assertEquals(1, grants)
        assertEquals(0, launches)
    }

    // 【補足】アプリ内ダイアログで拒否したら deny() が 1 回だけ呼ばれ、OS の権限要求は起動しないこと（後の cancel() で二重に deny しない）。
    @Test fun nativeDenialNeverRequestsAndroidPermission() {
        val request = WebRequest()
        assertTrue(begin(request))
        controller.decide(request, false)
        controller.cancel()
        assertEquals(1, request.denied)
        assertEquals(0, launches)
    }

    // 【補足】OS の結果が「許可」と報告されても、実際の権限（hasPermission）を再確認し、無ければ拒否すること。
    // また 2 回目の result() では二重に応答しないこと（後半は実際に権限がある場合に grant が 1 回だけであることを確認）。
    @Test fun osResultRechecksActualPermissionAndCompletesOnce() {
        val request = WebRequest()
        assertTrue(begin(request))
        controller.decide(request, true)
        assertTrue(controller.awaitingResult)
        assertEquals(1, launches)
        assertEquals(0, grants)
        controller.result(true)
        assertEquals(1, request.denied)
        controller.result(true)
        assertEquals(1, request.denied)

        val allowed = WebRequest()
        assertTrue(begin(allowed))
        controller.decide(allowed, true)
        osPermission = true
        controller.result(true)
        controller.result(true)
        assertEquals(1, allowed.grants.size)
    }

    // 【補足】OS の権限要求で拒否されたら deny し、処理中状態も解除されること。
    @Test fun osDenialDoesNotGrant() {
        val request = WebRequest()
        assertTrue(begin(request))
        controller.decide(request, true)
        controller.result(false)
        assertEquals(1, request.denied)
        assertEquals(0, grants)
        assertFalse(controller.awaitingResult)
    }

    // 【補足】同意ダイアログの結果が重複して届いても、OS の権限要求は 1 回しか起動しないこと。
    @Test fun repeatedConsentDoesNotLaunchAnotherSystemRequest() {
        val request = WebRequest()
        assertTrue(begin(request))
        controller.decide(request, true)
        controller.decide(request, true)
        assertTrue(controller.awaitingResult)
        assertEquals(1, launches)
        assertEquals(0, grants)
        osPermission = true
        controller.result(true)
        assertEquals(1, request.grants.size)
        assertFalse(controller.awaitingResult)
    }

    // 【補足】begin() の入力検査: 別オリジン・別ポート・http・サフィックス偽装ドメイン・空/未知/映像/音声+映像のリソースはすべて拒否。
    // 接続先自体が http（非ローカル）の場合や、オリジン文字列が解析不能な場合も拒否。
    // 一方、ループバック（127.0.0.1 / localhost / [::1]）の http は安全なオリジンとして同意ダイアログまで進めること。
    @Test fun wrongOriginsInsecureOriginsAndResourcesAreDenied() {
        for (request in listOf(
            WebRequest("https://other.example/"), WebRequest("https://daemon.example:444/"), // 【補足】別ホスト / 別ポート
            WebRequest("http://daemon.example/"), WebRequest("https://daemon.example.evil/"), // 【補足】別スキーム / 偽装ドメイン
            WebRequest(types = emptyArray()), WebRequest(types = arrayOf("future.resource")),
            WebRequest(types = arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE)),
            WebRequest(types = arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE, PermissionRequest.RESOURCE_VIDEO_CAPTURE)),
        )) {
            assertFalse(begin(request))
            assertEquals(1, request.denied)
        }
        assertFalse(begin(WebRequest("http://daemon.example/"), "http://daemon.example/")) // 【補足】同一オリジンでも非ローカルの http は不可
        assertFalse(begin(WebRequest(), "http://[broken/")) // 【補足】解析できないオリジン
        assertEquals(0, launches)
        for (origin in listOf("http://127.0.0.1:49441/", "http://localhost:49441/", "http://[::1]:49441/")) { // 【補足】ループバックは http でも可
            assertTrue("Loopback origin should reach consent: $origin", begin(WebRequest(origin), origin))
            controller.cancel()
        }
    }

    // 【補足】ページの有効性（isCurrent）を 3 か所で確認すること: begin() 時、同意時（無効なら OS 要求を起動しない）、
    // OS の結果受信時（無効なら権限があっても拒否）。
    @Test fun staleDocumentIsCheckedAtEntryConsentAndOsResult() {
        current = false
        assertFalse(begin(WebRequest()))
        current = true
        val beforeConsent = WebRequest()
        assertTrue(begin(beforeConsent))
        current = false
        controller.decide(beforeConsent, true)
        assertEquals(1, beforeConsent.denied)
        assertEquals(0, launches)
        current = true
        val beforeResult = WebRequest()
        assertTrue(begin(beforeResult))
        controller.decide(beforeResult, true)
        current = false
        osPermission = true
        controller.result(true)
        assertEquals(1, beforeResult.denied)
        assertEquals(0, grants)
    }

    // 【補足】OS の権限要求中に cancel() しても、OS の結果はまだ旧要求のもの（処理中状態は保持）。その間の新しい要求は拒否され、
    // 遅れて届いた結果で許可されることもない。結果到着後は新しい要求を受け付けられること。
    @Test fun cancellationRetainsOldSystemResultOwnership() {
        val old = WebRequest()
        assertTrue(begin(old))
        controller.decide(old, true)
        controller.cancel()
        assertTrue(controller.awaitingResult)
        val replacement = WebRequest()
        assertFalse(begin(replacement))
        osPermission = true
        controller.result(true)
        assertEquals(1, old.denied)
        assertEquals(1, replacement.denied)
        assertEquals(0, grants)
        assertTrue(begin(WebRequest()))
    }

    // 【補足】WebView 側が要求を取り消した（onPermissionRequestCanceled）場合、無関係な要求なら false、該当要求なら true を返し、
    // その要求には以後 grant も deny も呼ばない（取り消し済みの要求に応答しない）こと。
    @Test fun webViewCancellationDoesNotRespondAgain() {
        val request = WebRequest()
        assertTrue(begin(request))
        assertFalse(controller.cancelledByWebView(WebRequest()))
        controller.decide(request, true)
        assertTrue(controller.cancelledByWebView(request))
        controller.cancel()
        osPermission = true
        controller.result(true)
        assertEquals(0, request.denied)
        assertEquals(0, grants)
    }

    // 【補足】Activity 再生成で「OS 要求中」状態だけが復元された場合、持ち主のいない結果は許可に使われず、
    // その後の新しい要求は通常どおり同意を経て許可されること（このとき OS 権限は既にあるので即許可）。
    @Test fun recreatedActivityDropsOrphanResultBeforeNewConsent() {
        controller.restoreAwaitingResult(true)
        assertFalse(begin(WebRequest()))
        osPermission = true
        controller.result(true)
        assertEquals(0, grants)
        val request = WebRequest()
        assertTrue(begin(request))
        assertEquals(0, grants)
        controller.decide(request, true)
        assertEquals(1, grants)
    }

    // 【補足】保留中に来た 2 つ目の要求は拒否され、その要求への同意（decide）は無視されること。
    // 1 つ目の同意だけが OS 要求を起動し、cancel() で 1 つ目が拒否されること。
    @Test fun concurrentRequestAndStaleDecisionCannotReplaceConsent() {
        val first = WebRequest()
        val second = WebRequest()
        assertTrue(begin(first))
        assertFalse(begin(second))
        controller.decide(second, true)
        assertEquals(0, launches)
        controller.decide(first, true)
        assertEquals(1, launches)
        controller.cancel()
        assertEquals(1, first.denied)
        assertEquals(1, second.denied)
    }

    // 【補足】OS の権限要求の起動が SecurityException で失敗したら拒否し、処理中状態を解除して再試行できること。
    @Test fun launchFailureDeniesAndAllowsRetry() {
        val failing = NativeMicrophonePermission({ false }, { throw SecurityException() }, { fail("Unexpected grant") })
        val request = WebRequest()
        assertTrue(failing.begin(request, "https://daemon.example/") { true }) // 【補足】常に有効なページとして開始
        failing.decide(request, true)
        assertEquals(1, request.denied)
        assertFalse(failing.awaitingResult)
        assertTrue(failing.begin(WebRequest(), "https://daemon.example/") { true }) // 【補足】失敗後に再び受け付けられる
    }
}
