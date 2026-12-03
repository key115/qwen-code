package com.qwen.mobileshell

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Rect
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.text.method.PasswordTransformationMethod
import android.view.View
import android.view.ViewGroup
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.webkit.ProfileStore
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

// 【補足】このファイルの役割: Android 版モバイルシェルの唯一の画面（Activity）。
// デーモンが配信する Web Shell（packages/web-shell）を WebView で表示する「薄い殻」で、次を担う。
// - 接続プロファイル一覧・編集画面（showProfiles / editProfile）。保存は AndroidProfileStore.kt / ProfileVault.kt。
// - 接続ごとに分離した WebView ブラウザープロファイル（MULTI_PROFILE）の初期化・削除（connect / retireBrowserProfiles）。
// - WebView のセキュリティ制御: 同一オリジン以外への遷移は外部アプリへ、JS の confirm やファイル選択・マイク権限は
//   発信元を検証（OriginPolicy.kt、NativeFilePicker.kt、NativeMicrophonePermission.kt）。
// - 画面回転やプロセス再生成・レンダラー停止からの復旧（ConnectionRecovery.kt、ConnectionNavigation.kt）。
// UI は XML レイアウトを使わず、コードで LinearLayout 等を組み立てている。
// 設計資料: docs/design/mobile-connection-profiles.md。
class MainActivity : AppCompatActivity() {
    private var store: AndroidProfileStore? = null
    private var state = ProfileState()
    private var webView: WebView? = null
    private var activeProfile: ConnectionProfile? = null
    private var activeDialog: AlertDialog? = null
    private var activeJsResult: JsResult? = null
    // 【補足】接続のたびに増える世代番号。非同期コールバック（ブラウザーデータ消去完了など）が古い接続のものかを判定する。
    private var connectionAttempt = 0
    private var recovery: ConnectionRecovery? = null
    // 【補足】by lazy は初回アクセス時に初期化する遅延プロパティ。registerForActivityResult は Activity の
    // 生成時（STARTED 前）に登録する必要があるため、ランチャーはフィールド初期化子で登録している。
    private val filePicker: NativeFilePicker by lazy { NativeFilePicker(this) { filePickerLauncher.launch(it) } }
    private val filePickerLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        filePicker.result(it.resultCode, it.data)
    }
    private var microphoneDialog: AlertDialog? = null
    // 【補足】現在の接続でマイク使用を一度でも許可したか。true の間はファイル選択やバックグラウンド移行時に
    // 接続を閉じる（録音中のページを保ったまま他画面へ移らせない）ための判定に使う。
    private var microphoneAuthorized = false
    private val microphone: NativeMicrophonePermission by lazy {
        NativeMicrophonePermission(
            { ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED },
            { microphoneLauncher.launch(Manifest.permission.RECORD_AUDIO) },
            { microphoneAuthorized = true },
        )
    }
    private val microphoneLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        microphone.result(it)
    }

    // 【補足】起動時: 保存済み状態（Activity 再生成時）から処理中フラグを復元し、戻るボタンの動作を登録し、
    // プロファイルを読み込む。connection-recovery があれば前回の接続先へ復帰する。
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        filePicker.restoreAwaitingResult(savedInstanceState?.getBoolean("file-picker-in-flight") ?: false)
        microphone.restoreAwaitingResult(savedInstanceState?.getBoolean("microphone-in-flight") ?: false)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            // 【補足】戻るボタン: WebView の履歴を戻る → 接続中ならプロファイル一覧へ → それ以外は既定動作（アプリ終了）。
            override fun handleOnBackPressed() {
                val view = webView
                if (view != null && view.parent != null && view.canGoBack()) view.goBack()
                else if (activeProfile != null) showProfiles()
                else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })
        loadProfiles(ConnectionRecovery.fromBundle(savedInstanceState?.getBundle("connection-recovery")))
    }

    // 【補足】保管庫を読み込む。復号失敗・鍵消失などはすべて保存領域エラー画面（Retry/Reset）にする。
    private fun loadProfiles(snapshot: ConnectionRecovery? = null) {
        try {
            val storage = store ?: AndroidProfileStore(this).also { store = it }
            state = storage.vault.load()
            retireBrowserProfiles()
            if (snapshot == null) showProfiles() else restoreConnection(snapshot)
        } catch (_: Exception) { showStorageError() }
    }

    private fun restoreConnection(snapshot: ConnectionRecovery) {
        val profile = snapshot.findProfile(state) ?: return showProfiles()
        if (snapshot.retryRequired) showRecovery(snapshot)
        else connect(profile, snapshot.navigation)
    }

    private fun showRecovery(snapshot: ConnectionRecovery) {
        recovery = snapshot.copy(retryRequired = true)
        showMessage(getString(R.string.connection_interrupted), getString(R.string.connection_resume_hint)) {
            restoreConnection(snapshot.copy(retryRequired = false))
        }
    }

    // 【補足】不要になった WebView ブラウザープロファイル（Cookie・ストレージを含む）を削除する。
    // "qwen-" で始まり現存プロファイルに対応しないもの、および retiredBrowsers に記録された削除待ちが対象。
    // 使用中で削除できなかったもの（IllegalStateException）は削除待ちとして保存し、次回起動時に再試行する。
    private fun retireBrowserProfiles() {
        if (WebViewCompat.getCurrentWebViewPackage(this) == null) return
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return
        val profiles = ProfileStore.getInstance()
        val live = state.profiles.map { it.browserName }.toSet()
        val retired = profiles.allProfileNames.filter { it.startsWith("qwen-") && it !in live }
        val pending = state.retiredBrowsers.toMutableSet()
        for (name in retired + pending.toList()) {
            try {
                profiles.deleteProfile(name)
                pending.remove(name)
            } catch (_: IllegalStateException) { pending.add(name) }
        }
        if (pending != state.retiredBrowsers) {
            val next = state.copy(retiredBrowsers = pending)
            store!!.vault.save(next)
            state = next
        }
    }

    private fun column(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        val padding = (20 * resources.displayMetrics.density).toInt()
        setPadding(padding, padding, padding, padding)
    }

    private fun LinearLayout.label(value: String, heading: Boolean = false): TextView =
        TextView(context).apply { text = value; textSize = if (heading) 22f else 16f }
            .also { addView(it) }

    private fun LinearLayout.button(value: String, action: () -> Unit): Button =
        Button(context).apply { text = value; setOnClickListener { action() } }
            .also { addView(it) }

    private fun showProfiles() {
        destroyConnection()
        val content = column().apply {
            label(getString(R.string.connections), true)
            label(getString(R.string.development_notice))
            if (state.profiles.isEmpty()) label(getString(R.string.no_profiles))
            for (profile in state.profiles) {
                label(profile.name, true)
                label(profile.origin)
                button(getString(R.string.connect)) { connect(profile) }
                    .contentDescription = getString(R.string.connect_profile, profile.name)
                button(getString(R.string.edit)) { editProfile(profile) }
                    .contentDescription = getString(R.string.edit_named_profile, profile.name)
                button(getString(R.string.delete)) {
                    activeDialog = AlertDialog.Builder(this@MainActivity)
                        .setTitle(R.string.delete_profile)
                        .setMessage(getString(R.string.delete_profile_message, profile.name))
                        .setNegativeButton(android.R.string.cancel, null)
                        .setPositiveButton(R.string.delete) { _, _ ->
                            try {
                                state = store!!.vault.remove(state, profile)
                                showProfiles()
                            } catch (_: Exception) { showStorageError() }
                        }.show()
                }.contentDescription = getString(R.string.delete_named_profile, profile.name)
            }
            button(getString(R.string.add_profile)) { editProfile(null) }
        }
        setContentView(ScrollView(this).apply { addView(content) })
    }

    // 【補足】プロファイルの追加・編集ダイアログ。保存済みトークンは表示せず、空欄＋「保存済みの認証情報を保持」
    // チェックで引き継ぐ。オリジンを変えた場合は、別のサーバーへ古いトークンを送らないよう再入力を求める。
    // 自動入力（autofill）と状態保存（isSaveEnabled=false）を無効にし、トークンが他所に残らないようにする。
    private fun editProfile(previous: ConnectionProfile?) {
        val form = column().apply { importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS }
        fun field(label: Int, value: String, type: Int): EditText {
            val caption = form.label(getString(label))
            return EditText(this).apply {
                id = View.generateViewId()
                caption.labelFor = id
                hint = getString(label)
                setText(value)
                isSingleLine = true
                inputType = type
                if (label == R.string.daemon_token) transformationMethod = PasswordTransformationMethod.getInstance()
                isSaveEnabled = false
                form.addView(this)
            }
        }
        val name = field(R.string.profile_name, previous?.name.orEmpty(), InputType.TYPE_CLASS_TEXT)
        val address = field(R.string.daemon_address, previous?.origin.orEmpty(), InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        val token = field(R.string.daemon_token, "", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        val keep = CheckBox(this).apply {
            text = getString(R.string.keep_credential)
            isChecked = previous?.token != null
            visibility = if (previous?.token != null) View.VISIBLE else View.GONE
            form.addView(this)
        }
        form.label(getString(R.string.credential_hint))
        val error = TextView(this).apply { accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE }
            .also { form.addView(it) }
        fun showError(message: CharSequence?) {
            error.text = message
            error.post { error.requestRectangleOnScreen(Rect(0, 0, error.width, error.height), false) }
        }
        val dialog = AlertDialog.Builder(this)
            .setTitle(if (previous == null) R.string.add_profile else R.string.edit_profile)
            .setView(ScrollView(this).apply { addView(form) })
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.save, null)
            .create()
        activeDialog = dialog
        dialog.setOnDismissListener { token.text.clear() }
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                try {
                    val typed = token.text.toString()
                    val sameOrigin = OriginPolicy.canonicalRoot(address.text.toString().trim()) == previous?.origin
                    require(!(typed.isEmpty() && keep.isChecked && !sameOrigin)) { getString(R.string.changed_origin_credential) }
                    val credential = if (typed.isNotEmpty()) typed else if (keep.isChecked && sameOrigin) previous?.token else null
                    val profile = ConnectionProfile.create(name.text.toString(), address.text.toString(), credential, previous)
                    state = store!!.vault.upsert(state, profile)
                    dialog.dismiss()
                    showProfiles()
                } catch (invalid: IllegalArgumentException) { showError(invalid.message) }
                catch (_: Exception) { showError(getString(R.string.save_failed)) }
            }
        }
        dialog.show()
    }

    // 【補足】接続処理の手順:
    // 1. 既存の接続を破棄し、保管庫を読み直して最新のプロファイルを取得（編集・削除されていれば一覧へ戻る）。
    // 2. WebView のバージョン 111 以上と MULTI_PROFILE 機能を要求する（無ければ更新を促すメッセージ）。
    // 3. ブラウザープロファイルが未初期化なら、DELETE_BROWSING_DATA で既存データを完全消去してから初期化済みにする
    //    （同じ名前に古いストレージが残っていると、別の認証情報のデータを再利用してしまうため）。
    //    消去は非同期なので、完了コールバックでは connectionAttempt と保管庫の内容を再確認する。
    // 4. 準備ができたら openConnection() で WebView を開く。
    // 共有プロファイルへのフォールバックは意図的に用意していない（README.md の Runtime Requirements 参照）。
    private fun connect(profile: ConnectionProfile, navigation: ConnectionNavigation = ConnectionNavigation()) {
        destroyConnection()
        try { state = store!!.vault.load() }
        catch (_: Exception) { showStorageError(); return }
        val current = state.profiles.find { it.id == profile.id && it.browserId == profile.browserId }
            ?: return showProfiles()
        recovery = ConnectionRecovery(current.id, current.browserId, navigation)
        val major = WebViewCompat.getCurrentWebViewPackage(this)?.versionName?.substringBefore('.')?.toIntOrNull()
        if (major == null || major < 111) {
            showMessage(getString(R.string.provider_update), getString(R.string.provider_requirement))
            return
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            try {
                val profiles = ProfileStore.getInstance()
                if (BrowserProfilePreparation.isPending(current.browserName)) {
                    activeProfile = current
                    showMessage(getString(R.string.preparing_browser), getString(R.string.preparing_browser_hint)) { connect(current, navigation) }
                    return
                }
                if (!current.needsBrowserInitialization(profiles.allProfileNames)) {
                    openConnection(current)
                    return
                }
                state = store!!.vault.setBrowserInitialized(state, current, false)
                if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
                    activeProfile = current
                    if (!BrowserProfilePreparation.reserve(current.browserName)) {
                        showMessage(getString(R.string.preparing_browser), getString(R.string.preparing_browser_hint)) { connect(current, navigation) }
                        return
                    }
                    val attempt = connectionAttempt
                    showMessage(getString(R.string.preparing_browser), getString(R.string.preparing_browser_hint))
                    try {
                        WebStorageCompat.deleteBrowsingData(profiles.getOrCreateProfile(current.browserName).webStorage) {
                            BrowserProfilePreparation.release(current.browserName)
                            if (attempt != connectionAttempt || isDestroyed || isFinishing) return@deleteBrowsingData
                            try {
                                state = store!!.vault.load()
                                if (state.profiles.none { it.id == current.id && it.browserId == current.browserId }) {
                                    showProfiles()
                                    return@deleteBrowsingData
                                }
                                state = store!!.vault.setBrowserInitialized(state, current, true)
                                openConnection(state.profiles.first { it.id == current.id && it.browserId == current.browserId })
                            } catch (_: Exception) { showStorageError() }
                        }
                    } catch (_: Exception) {
                        BrowserProfilePreparation.release(current.browserName)
                        showMessage(getString(R.string.browser_preparation_failed), getString(R.string.preparing_browser_hint)) { connect(current, navigation) }
                    }
                } else showMessage(getString(R.string.provider_update), getString(R.string.provider_requirement))
            } catch (_: Exception) { showStorageError() }
        } else showMessage(getString(R.string.provider_update), getString(R.string.provider_requirement))
    }

    // 【補足】WebView を生成して接続先を読み込む。トークンは URL のフラグメント（#token=...）で渡す。
    // フラグメントは HTTP リクエストに含まれないため、サーバーやプロキシのアクセスログに残らない
    // （Web Shell 側の JavaScript がフラグメントから読み取って API 呼び出しに使う）。
    // WebView 設定では混在コンテンツ・content:// / file:// へのアクセスを禁止している。
    @SuppressLint("SetJavaScriptEnabled")
    private fun openConnection(profile: ConnectionProfile) {
        val view = WebView(this)
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
            WebViewCompat.setProfile(view, profile.browserName)
        } else {
            view.destroy()
            showMessage(getString(R.string.provider_update), getString(R.string.provider_requirement))
            return
        }
        val loadUrl = Uri.parse(recovery?.navigation?.url(profile.origin) ?: profile.origin).buildUpon()
            .encodedFragment(profile.token?.let { "token=${Uri.encode(it)}" }).build().toString()
        webView = view
        activeProfile = profile
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            allowContentAccess = false
            allowFileAccess = false
            setSupportZoom(true)
            builtInZoomControls = true
            displayZoomControls = false
        }
        // 【補足】WebChromeClient: ファイル選択・権限要求・JS ダイアログなど「ブラウザー UI」的なイベントの処理。
        // 各処理は「view === webView（現在の WebView か）」と同一オリジンを確認し、古い WebView や
        // 別オリジンのページからの要求を拒否する。
        view.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean =
                filePicker.open(params, {
                    view === webView && view.parent != null && OriginPolicy.isSameOrigin(profile.origin, view.url.orEmpty())
                }, callback)
            override fun onPermissionRequest(request: PermissionRequest) {
                if (!microphone.begin(request, profile.origin) {
                    !isFinishing && !isDestroyed && lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) &&
                        view === webView && view.parent != null && OriginPolicy.isSameOrigin(profile.origin, view.url.orEmpty())
                }) return
                cancelDialog()
                microphoneDialog = AlertDialog.Builder(this@MainActivity)
                    .setTitle(R.string.microphone_title)
                    .setMessage(getString(R.string.microphone_consent, profile.origin))
                    .setPositiveButton(R.string.microphone_allow) { _, _ ->
                        microphoneDialog = null
                        microphone.decide(request, true)
                    }
                    .setNegativeButton(android.R.string.cancel) { _, _ -> cancelMicrophone() }
                    .setOnCancelListener { cancelMicrophone() }.show()
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                if (microphone.cancelledByWebView(request)) dismissMicrophoneDialog()
            }

            override fun onJsConfirm(view: WebView, url: String, message: String, result: JsResult): Boolean {
                if (view !== webView || !OriginPolicy.isSameOrigin(profile.origin, url)) {
                    result.cancel()
                    return true
                }
                cancelDialog()
                activeJsResult = result
                activeDialog = AlertDialog.Builder(this@MainActivity)
                    .setMessage(message)
                    .setPositiveButton(android.R.string.ok) { _, _ ->
                        if (view === webView) activeJsResult?.confirm() else activeJsResult?.cancel()
                        activeJsResult = null
                        activeDialog = null
                    }
                    .setNegativeButton(android.R.string.cancel) { _, _ -> cancelDialog() }
                    .setOnCancelListener { cancelDialog() }.show()
                return true
            }
        }
        // 【補足】WebViewClient: ページ遷移・読み込みエラー・レンダラー停止の処理。
        // - doUpdateVisitedHistory: 現在の画面を復旧用に記録。
        // - onPageStarted: ページ遷移時は保留中のファイル選択・マイク要求を取り消す。
        // - shouldOverrideUrlLoading: 同一オリジンは WebView 内で表示し、それ以外は外部アプリで開く（WebView 内では開かない）。
        // - onReceivedError / onReceivedHttpError / onRenderProcessGone: メインフレームの失敗時は接続を破棄し復旧画面へ。
        view.webViewClient = object : WebViewClient() {
            override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
                if (view === webView && OriginPolicy.isSameOrigin(profile.origin, url)) {
                    recovery = recovery?.copy(navigation = ConnectionNavigation.capture(profile.origin, url))
                }
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                if (view === webView) {
                    filePicker.cancel()
                    cancelMicrophone()
                }
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (view !== webView) return true
                if (OriginPolicy.isSameOrigin(profile.origin, request.url.toString())) return false
                if (request.isForMainFrame && OriginPolicy.isExternalLink(request.url.toString())) {
                    try { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
                    catch (_: ActivityNotFoundException) { }
                    catch (_: SecurityException) { }
                }
                return true
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (view === webView && request.isForMainFrame) showConnectionError(view, profile)
            }

            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
                if (view === webView && request.isForMainFrame) showConnectionError(view, profile)
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (view === webView) {
                    val snapshot = recovery ?: ConnectionRecovery(profile.id, profile.browserId)
                    destroyConnection()
                    showRecovery(snapshot)
                }
                return true
            }
        }
        showWebView(view, profile)
        view.loadUrl(loadUrl)
    }

    private fun showWebView(view: WebView, profile: ConnectionProfile) {
        (view.parent as? ViewGroup)?.removeView(view)
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            button(getString(R.string.connection_controls, profile.name)) { showProfiles() }
            addView(view, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        })
    }

    private fun showConnectionError(view: WebView, profile: ConnectionProfile) {
        if (view !== webView) return
        val snapshot = recovery ?: ConnectionRecovery(profile.id, profile.browserId)
        destroyConnection()
        showRecovery(snapshot)
    }

    private fun showMessage(title: String, message: String, retry: (() -> Unit)? = null) {
        setContentView(ScrollView(this).apply {
            addView(column().apply {
                label(title, true)
                label(message)
                if (retry != null) button(getString(R.string.retry), retry)
                button(getString(R.string.connections)) { showProfiles() }
            })
        })
    }

    private fun showStorageError() {
        destroyConnection()
        val content = column().apply {
            label(getString(R.string.storage_unavailable), true)
            label(getString(R.string.storage_unavailable_hint))
                .accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
            button(getString(R.string.retry)) { loadProfiles() }
            button(getString(R.string.reset_profiles)) {
                activeDialog = AlertDialog.Builder(this@MainActivity)
                    .setTitle(R.string.reset_profiles)
                    .setMessage(R.string.reset_profiles_warning)
                    .setNegativeButton(android.R.string.cancel, null)
                    .setPositiveButton(R.string.reset_profiles) { _, _ ->
                        try {
                            val storage = store ?: AndroidProfileStore(this@MainActivity).also { store = it }
                            storage.reset()
                            loadProfiles()
                        } catch (_: Exception) { showStorageError() }
                    }.show()
            }
        }
        setContentView(ScrollView(this).apply { addView(content) })
    }

    private fun cancelDialog() {
        activeJsResult?.cancel()
        activeJsResult = null
        val dialog = activeDialog
        activeDialog = null
        dialog?.setOnCancelListener(null)
        dialog?.dismiss()
    }

    // 【補足】現在の接続を完全に破棄する。世代番号を進め、保留中の要求・ダイアログを取り消し、WebView を破棄する。
    // 画面遷移（一覧表示・エラー表示・再接続）の前に必ず呼ばれる。
    private fun destroyConnection() {
        connectionAttempt++
        filePicker.cancel()
        cancelMicrophone()
        microphoneAuthorized = false
        cancelDialog()
        val previous = webView
        webView = null
        activeProfile = null
        recovery = null
        (previous?.parent as? ViewGroup)?.removeView(previous)
        previous?.stopLoading()
        previous?.destroy()
    }

    override fun onDestroy() {
        destroyConnection()
        super.onDestroy()
    }

    private fun dismissMicrophoneDialog() {
        val dialog = microphoneDialog
        microphoneDialog = null
        dialog?.setOnCancelListener(null)
        dialog?.dismiss()
    }

    private fun cancelMicrophone() {
        microphone.cancel()
        dismissMicrophoneDialog()
    }

    // 【補足】マイクを許可した接続中に、WebView がファイル選択などの外部 Activity を起動しようとした場合は横取りする。
    // 起動するとこの Activity が停止し onStop() で接続が閉じられるため、起動せずにキャンセル結果を返し、
    // 再接続するか確認するダイアログを表示する。
    @Suppress("DEPRECATION")
    override fun startActivityForResult(intent: Intent, requestCode: Int, options: Bundle?) {
        val view = webView
        val profile = activeProfile
        if (microphoneAuthorized && view != null && profile != null &&
            intent.action in listOf(Intent.ACTION_OPEN_DOCUMENT, Intent.ACTION_CREATE_DOCUMENT)) {
            // Finish the launcher's request after it has returned, without opening a doomed picker.
            // 起動元から制御が戻ってからリクエストを完了する。使えないファイル選択画面は開かない。
            window.decorView.post {
                onActivityResult(requestCode, Activity.RESULT_CANCELED, null)
                if (view !== webView || profile !== activeProfile || isFinishing || isDestroyed) return@post
                cancelMicrophone()
                cancelDialog()
                activeDialog = AlertDialog.Builder(this)
                    .setTitle(R.string.microphone_files_title)
                    .setMessage(R.string.microphone_files_reconnect)
                    .setNegativeButton(R.string.keep_editing, null)
                    .setPositiveButton(R.string.reconnect) { _, _ ->
                        if (view === webView && profile === activeProfile) connect(profile)
                    }.show()
            }
            return
        }
        super.startActivityForResult(intent, requestCode, options)
    }

    // 【補足】画面が見えなくなったらマイク要求を取り消し、マイク許可済みの接続は閉じる
    // （バックグラウンドで録音が続かないようにするため）。
    override fun onStop() {
        cancelMicrophone()
        val profile = activeProfile
        if (microphoneAuthorized && profile != null) {
            destroyConnection()
            showMessage(getString(R.string.microphone_closed), getString(R.string.microphone_reconnect)) { connect(profile) }
        }
        super.onStop()
    }

    // 【補足】Activity 再生成に備えて復旧情報を Bundle に保存する。保存するのは ID と画面位置だけで、
    // 認証情報やオリジンは含めない（ConnectionRecovery.kt 参照）。マイク許可済みの接続は復元しない。
    override fun onSaveInstanceState(outState: Bundle) {
        val profile = activeProfile
        val view = webView
        if (microphoneAuthorized) {
            recovery = null
        } else if (profile != null && view != null && OriginPolicy.isSameOrigin(profile.origin, view.url.orEmpty())) {
            recovery = recovery?.copy(navigation = ConnectionNavigation.capture(profile.origin, view.url))
        }
        recovery?.let { outState.putBundle("connection-recovery", it.toBundle()) }
        outState.putBoolean("microphone-in-flight", microphone.awaitingResult)
        outState.putBoolean("file-picker-in-flight", filePicker.awaitingResult)
        super.onSaveInstanceState(outState)
    }
}
