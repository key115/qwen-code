package com.qwen.mobileshell

import android.security.NetworkSecurityPolicy
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.net.URI
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

// 【補足】このファイルの役割: アプリのネットワークセキュリティ設定（main/res/xml/network_security_config.xml）が
// 意図どおりかを端末上で確認するテスト。平文 HTTP（cleartext）はループバック（localhost / 127.0.0.1 / ::1）だけ許可し、
// それ以外のホストは拒否されていることを、OS の NetworkSecurityPolicy に問い合わせて検証する。
// 開発時に端末内（またはポートフォワード先）のデーモンへ http で接続できること、かつ設定ミスで LAN や
// インターネット上のホストへの平文通信が許されていないことの両方を守るためのテスト。
@RunWith(AndroidJUnit4::class)
class NetworkSecurityDeviceTest {
    private val policy = NetworkSecurityPolicy.getInstance()

    // 【補足】URL から取り出した IPv6 ループバックのホスト表記（java.net.URI では "[::1]" と角括弧付きになる）でも平文が許可されること。
    @Test fun ipv6LoopbackUrlAllowsCleartext() {
        val host = URI("http://[::1]:4170/").host // 【補足】URL 経由で得たホスト名を使う
        assertTrue("IPv6 loopback URL host must allow cleartext: $host", policy.isCleartextTrafficPermitted(host))
    }

    // 【補足】従来から許可していたループバックのホスト名でも引き続き平文が許可されること（回帰防止）。
    @Test fun existingLoopbackHostsStillAllowCleartext() {
        for (host in listOf("localhost", "127.0.0.1", "::1")) {
            assertTrue("Loopback must allow cleartext: $host", policy.isCleartextTrafficPermitted(host))
        }
    }

    // 【補足】一般ドメイン、プライベート IP、localhost に似たサブドメイン/サフィックス、別の IPv6 アドレス、
    // IPv4 射影 IPv6 の 127.0.0.1 などはすべて平文が拒否されること（許可リストの抜け道が無いことの確認）。
    @Test fun otherHostsStillRejectCleartext() {
        for (host in listOf(
            "example.com", "192.168.1.2", "10.0.0.2", "sub.localhost", "localhost.example.com",
            "::2", "[::2]", "[2001:db8::1]", "[::ffff:127.0.0.1]",
        )) {
            assertFalse("Non-allowlisted host must reject cleartext: $host", policy.isCleartextTrafficPermitted(host))
        }
    }
}
