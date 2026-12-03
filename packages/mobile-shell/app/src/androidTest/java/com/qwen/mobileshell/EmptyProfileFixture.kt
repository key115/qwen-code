package com.qwen.mobileshell

import org.junit.Assume.assumeNoException
import org.junit.Assume.assumeTrue

// 【補足】このファイルの役割: 端末上のテストで「接続プロファイル保管庫（ProfileVault）」に合成プロファイルを仕込み、
// テスト後に元のバイト列へ戻すためのテスト用フィクスチャ。開発者の実機で動かしても本物の接続設定を壊さないことが最優先で、
// 少しでも既存データを上書きする恐れがあれば assumeTrue / assumeNoException でテストを「スキップ」させる
// （JUnit の Assume は失敗ではなくスキップ扱いになる）。
// 使用箇所: ProfileAccessibilityDeviceTest.kt の @Before / @After。挙動の単体検証は EmptyProfileFixtureTest.kt。
internal class EmptyProfileFixture {
    private var originalBytes: ByteArray? = null
    private var needsRestore = false
    // 【補足】originalBytes は仕込み前の保管庫ファイルの生バイト（ファイルが無ければ null）。
    // needsRestore は「実際に書き換えたので後で戻す必要がある」印で、スキップ時は false のまま。

    // 【補足】保管庫に profiles を書き込む。手順:
    //   1. 旧形式（SharedPreferences）のデータがあればスキップ（読み込み時の自動移行で消されるのを防ぐ）。
    //   2. 生バイトの読み取りと vault.load()（復号）を試み、失敗（鍵が無い・壊れている等）ならスキップ。
    //   3. 既存のプロファイルや退役ブラウザーデータが 1 件でもあればスキップ。
    //   4. 元のバイトを退避し、needsRestore を立ててから保存する（保存が失敗しても restore で戻せるよう、順序が重要）。
    // readBytes は暗号化前の生ファイルを読む関数で、呼び出し側が実ファイル読み取りを渡す。
    fun seed(
        vault: ProfileVault,
        profiles: List<ConnectionProfile>,
        hasLegacyData: Boolean,
        readBytes: () -> ByteArray?,
    ) {
        assumeTrue("Refusing to overwrite legacy connection data", !hasLegacyData)
        val bytes: ByteArray?
        val state: ProfileState
        try {
            bytes = readBytes()
            state = vault.load()
        } catch (error: Exception) {
            assumeNoException("Refusing to overwrite an unreadable connection vault", error)
            return
        }
        assumeTrue("Refusing to overwrite saved connections or retired browser data",
            state.profiles.isEmpty() && state.retiredBrowsers.isEmpty())
        originalBytes = bytes
        needsRestore = true
        vault.save(ProfileState(profiles))
    }

    // 【補足】seed で書き換えた場合だけ、退避したバイト（null なら「ファイル無し」に戻す）を restoreBytes で書き戻す。
    // 2 回呼んでも 1 回しか戻さない（冪等）。
    fun restore(restoreBytes: (ByteArray?) -> Unit) {
        if (!needsRestore) return
        restoreBytes(originalBytes)
        needsRestore = false
    }
}
