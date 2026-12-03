package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import org.junit.jupiter.api.Test;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.boot.env.YamlPropertySourceLoader;
import org.springframework.core.env.StandardEnvironment;
import org.springframework.core.io.ByteArrayResource;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

// The rotation runbook instructs operators to write previous-credential-keys
// entries in Spring's bracket form. An existing key ID containing '/', ':'
// or a space is silently normalised by the relaxed binder when written as a
// plain (or merely quoted) map key — legacy/v1 binds as legacyv1 — and the
// ring then matches no persisted row. This pins the documented bracket
// shape from the YAML loader through property binding to the protector.
// 鍵ローテーションの手順書では、previous-credential-keys の項目に Spring の角括弧形式を使う。
// 既存のキー ID にスラッシュ、コロン、空白がある場合、通常のマップキーにすると引用符で囲んでも、
// 緩いバインダーが黙って正規化する。例えば legacy/v1 が legacyv1 となり、キーリングが保存済みのどの
// 行にも一致しなくなる。YAML の読み込みからプロパティのバインド、保護処理まで、手順書の角括弧形式を
// 検証する。
//
// 【補足】このファイルの役割: 資格情報の暗号化鍵ローテーション設定
// （qwen.managed-agent.runtime-broker.previous-credential-keys: 旧鍵 ID → Base64 の鍵）が、
// 鍵 ID に記号を含んでいても正確にバインドされることを確認するテスト。
// - Spring Boot の「緩いバインディング（relaxed binding）」は、マップのキーから英数字と '-'・'.' 以外を
//   取り除くため、'[legacy/v1]' のように角括弧で囲まないと ID が変わってしまう。
// - ID が変わると、旧鍵で暗号化して DB に保存した資格情報を復号できなくなる（ローテーション事故）。
// - 検証の流れ: YAML 文字列 → YamlPropertySourceLoader → Binder で ManagedAgentProperties にバインド →
//   AesGcmSecretProtector（AES-GCM による暗号化・復号）で実際に旧鍵の暗号文を復号できるか確認。
class RuntimeBrokerBracketKeyBindingTest {
    @Test
    void bindsBracketWrappedPreviousKeysByTheirExactId() throws Exception {
        String yaml = """
                qwen:
                  managed-agent:
                    runtime-broker:
                      previous-credential-keys:
                        '[legacy/v1]': AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=
                        '[legacy:v1]': AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=
                        '[legacy v1]': AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=
                """;
        // 【補足】テキストブロック（"""..."""、Java 15 以降）で書いた YAML を、本番と同じ Spring の
        // YAML ローダーで読み込み、環境（Environment）の先頭に追加する。3 つの鍵 ID はそれぞれ
        // '/'・':'・空白を含む（どれも緩いバインディングで消される文字）。
        var source = new YamlPropertySourceLoader()
                .load("test", new ByteArrayResource(
                        yaml.getBytes(StandardCharsets.UTF_8)))
                .get(0);
        StandardEnvironment environment = new StandardEnvironment();
        environment.getPropertySources().addFirst(source);

        ManagedAgentProperties properties = Binder.get(environment)
                .bind("qwen.managed-agent", ManagedAgentProperties.class)
                .orElseThrow(() -> new IllegalStateException(
                        "qwen.managed-agent properties not bound"));

        var previousKeys = properties.getRuntimeBroker()
                .getPreviousCredentialKeys();
        assertEquals(3, previousKeys.size());
        assertTrue(previousKeys.containsKey("legacy/v1"));
        assertTrue(previousKeys.containsKey("legacy:v1"));
        assertTrue(previousKeys.containsKey("legacy v1"));

        // A ring bound this way reads rows written under the original ID
        // and keeps writing under the active one.
        // この形式でバインドしたキーリングは元の ID で書かれた行を読み取れ、新規の書き込みには引き続き
        // 現在の有効な ID を使う。
        // 【補足】現行鍵 "reference-v2"（バイト値 1 で埋めた 32 バイト鍵）と、上でバインドした旧鍵群で
        // 保護器を作る。旧鍵 "legacy/v1"（バイト値 2 = YAML の AgICAg... と同じ鍵）で暗号化した
        // データを復号でき、新しく暗号化するときは現行鍵 ID が付くことを確認する。
        AesGcmSecretProtector protector = AesGcmSecretProtector.fromBase64(
                "reference-v2",
                "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=",
                previousKeys);
        byte[] plaintext = "pre-rotation-credentials"
                .getBytes(StandardCharsets.UTF_8);
        var writtenBeforeRotation = new AesGcmSecretProtector("legacy/v1",
                key(2)).protect("binding-1", plaintext);

        assertArrayEquals(plaintext,
                protector.unprotect("binding-1", writtenBeforeRotation));
        assertEquals("reference-v2",
                protector.protect("binding-2", plaintext).getKeyId());
    }

    // 【補足】全バイトが value の 32 バイト（AES-256 用）テスト鍵を作る。
    private static byte[] key(int value) {
        byte[] key = new byte[32];
        Arrays.fill(key, (byte) value);
        return key;
    }
}
