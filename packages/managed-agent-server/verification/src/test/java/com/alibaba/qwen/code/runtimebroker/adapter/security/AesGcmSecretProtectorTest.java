package com.alibaba.qwen.code.runtimebroker.adapter.security;

import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Base64;
import java.util.Locale;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: AesGcmSecretProtector（adapters モジュールの
// adapter/security/AesGcmSecretProtector.java）の単体テスト。
// このクラスはランタイムの認証情報（ランタイムトークン等）を AES-GCM で暗号化して DB に保存するための
// SecretProtector 実装で、server の RuntimeBrokerConfiguration などから生成される。
// protect(context, plaintext) の context（ここでは "binding-1" のようなバインディング ID）は
// AAD（追加認証データ）として暗号文に結び付けられ、別の context では復号できない。
// テストでは次を確認する: 平文が暗号文に現れないこと、毎回新しい IV を使うこと、
// 誤った context・キー・改ざんを拒否すること、キーローテーション（旧キーでの復号）、
// ログやエラーメッセージに秘密情報や制御文字を出さないこと。
class AesGcmSecretProtectorTest {
    // 【補足】暗号化→復号の往復で元の平文に戻ること、かつ Base64 デコードした暗号文の中に
    // 平文のバイト列がそのまま含まれていない（＝実際に暗号化されている）ことを確認する。
    @Test
    void roundTripsWithoutEmbeddingThePlaintext() {
        AesGcmSecretProtector protector = new AesGcmSecretProtector("key-1",
                key(1));
        byte[] plaintext = "runtime-secret-value"
                .getBytes(StandardCharsets.UTF_8);

        ProtectedSecret protectedSecret = protector.protect("binding-1",
                plaintext);

        assertFalse(containsSubsequence(Base64.getDecoder().decode(
                protectedSecret.getCiphertext()), plaintext));
        assertArrayEquals(plaintext, protector.unprotect("binding-1",
                protectedSecret));
    }

    // 【補足】同じ平文を 2 回暗号化しても暗号文が異なる（＝毎回ランダムな IV を生成している）ことを確認する。
    // AES-GCM では同じキーで IV（nonce）を再利用すると機密性が崩れるため、ここは安全上の要件である。
    @Test
    void usesAFreshIvForEveryEncryption() {
        AesGcmSecretProtector protector = new AesGcmSecretProtector("key-1",
                key(1));
        byte[] plaintext = "runtime-secret-value"
                .getBytes(StandardCharsets.UTF_8);

        ProtectedSecret first = protector.protect("binding-1", plaintext);
        ProtectedSecret second = protector.protect("binding-1", plaintext);

        assertNotEquals(first.getCiphertext(), second.getCiphertext());
        assertArrayEquals(plaintext, protector.unprotect("binding-1",
                first));
        assertArrayEquals(plaintext, protector.unprotect("binding-1",
                second));
    }

    // 【補足】復号を拒否すべき 4 パターンを確認する:
    // 1. 別の context（binding-2）で復号しようとした（AAD 不一致）
    // 2. 別のキー ID（key-2）のプロテクターで復号しようとした
    // 3. キー ID は同じだがキーの中身が違う
    // 4. 暗号文の最終バイトを 1 ビット反転させた（改ざん）
    // いずれも IllegalStateException になることを期待する。
    @Test
    void rejectsWrongContextKeyAndTampering() {
        AesGcmSecretProtector protector = new AesGcmSecretProtector("key-1",
                key(1));
        ProtectedSecret protectedSecret = protector.protect("binding-1",
                "secret".getBytes(StandardCharsets.UTF_8));

        assertThrows(IllegalStateException.class,
                () -> protector.unprotect("binding-2", protectedSecret));
        assertThrows(IllegalStateException.class,
                () -> new AesGcmSecretProtector("key-2", key(2))
                        .unprotect("binding-1", protectedSecret));
        // Same key id, different key bytes: only the GCM tag can reject it.
        // キー ID は同じでキーバイトが異なる。この違いを検出して拒否できるのは GCM タグだけである。
        assertThrows(IllegalStateException.class,
                () -> new AesGcmSecretProtector("key-1", key(2))
                        .unprotect("binding-1", protectedSecret));

        byte[] ciphertext = Base64.getDecoder().decode(
                protectedSecret.getCiphertext());
        ciphertext[ciphertext.length - 1] ^= 1;
        ProtectedSecret tampered = new ProtectedSecret("key-1",
                Base64.getEncoder().encodeToString(ciphertext));
        assertThrows(IllegalStateException.class,
                () -> protector.unprotect("binding-1", tampered));
    }

    // 【補足】ランタイムトークンの最大長（512 バイト）を想定した平文でも往復できることを確認する。
    // 【推測】暗号文の長さ上限チェックや保存列の長さ制約に引っかからないことの回帰防止。
    @Test
    void acceptsCiphertextForTheMaximumRuntimeTokenLength() {
        AesGcmSecretProtector protector = new AesGcmSecretProtector("key-1",
                key(1));
        byte[] plaintext = "x".repeat(512)
                .getBytes(StandardCharsets.UTF_8);

        ProtectedSecret protectedSecret = protector.protect("binding-1",
                plaintext);

        assertArrayEquals(plaintext, protector.unprotect("binding-1",
                protectedSecret));
    }

    // 【補足】キーローテーションの確認。fromBase64(有効キーID, 有効キー, 旧キーのMap) で作った
    // rotated は、新規の暗号化には有効キー key-2 を使い、旧キー key-1 で暗号化済みの値も復号できる。
    // 逆に key-1 しか知らない previous では key-2 の暗号文を復号できず、
    // 「Runtime credential key is unavailable」というエラーになる。
    @Test
    void encryptsWithTheActiveKeyAndDecryptsPreviousKeys() {
        AesGcmSecretProtector previous = new AesGcmSecretProtector("key-1",
                key(1));
        ProtectedSecret existing = previous.protect("binding-1",
                "existing-secret".getBytes(StandardCharsets.UTF_8));
        AesGcmSecretProtector rotated = AesGcmSecretProtector.fromBase64(
                "key-2", encodedKey(2), Map.of("key-1", encodedKey(1)));

        ProtectedSecret current = rotated.protect("binding-2",
                "current-secret".getBytes(StandardCharsets.UTF_8));

        assertEquals("key-2", current.getKeyId());
        assertArrayEquals("existing-secret".getBytes(StandardCharsets.UTF_8),
                rotated.unprotect("binding-1", existing));
        assertArrayEquals("current-secret".getBytes(StandardCharsets.UTF_8),
                rotated.unprotect("binding-2", current));
        IllegalStateException unavailable = assertThrows(
                IllegalStateException.class,
                () -> previous.unprotect("binding-2", current));

        assertTrue(unavailable.getMessage()
                .contains("Runtime credential key is unavailable"));
    }

    // 【補足】有効キーと旧キーに同じキー ID があると、どちらのキーで復号すべきか曖昧になるため設定エラーとする。
    @Test
    void rejectsDuplicateActiveAndPreviousKeyIds() {
        assertThrows(IllegalArgumentException.class,
                () -> AesGcmSecretProtector.fromBase64("key-1",
                        encodedKey(1), Map.of("key-1", encodedKey(2))));
    }

    // 【補足】診断ログとエラーメッセージの安全性を確認する。
    // logback の ListAppender をロガーに一時的に付けて、出力されたログを捕捉する（finally で必ず外す）。
    // キー ID にわざと改行・Unicode の行/段落区切り（U+2028/U+2029）・ANSI エスケープ（\u001b）を混ぜ、
    // 1. キーリングの要約ログが 1 件だけ出る
    // 2. ログとエラーには有効/要求キー ID が含まれる（運用時の原因調査用）
    // 3. ただし制御文字は "\\n" や "\\u001b" のようにエスケープされ、生のまま出ない（ログ偽装の防止）
    // 4. キー本体や暗号文は一切出ない（秘密情報の漏えい防止）
    // ことを検証する。
    @Test
    void diagnosesResolvedIdsWithoutLoggingSecretsOrControlCharacters() {
        ch.qos.logback.classic.Logger logger =
                (ch.qos.logback.classic.Logger) org.slf4j.LoggerFactory
                        .getLogger(AesGcmSecretProtector.class);
        ch.qos.logback.core.read.ListAppender<ch.qos.logback.classic.spi.ILoggingEvent> appender =
                new ch.qos.logback.core.read.ListAppender<>();
        appender.start();
        logger.addAppender(appender);
        try {
            String previousId = "legacy/v1 \n\u2028\u001b[31m";
            String requestedId = "legacy/v1 \n\u2029\u001b[32m";
            AesGcmSecretProtector protector = AesGcmSecretProtector.fromBase64(
                    "key-2", encodedKey(2), Map.of(previousId, encodedKey(1)));
            IllegalStateException unavailable = assertThrows(IllegalStateException.class,
                    () -> protector.unprotect("binding-1",
                            new ProtectedSecret(requestedId, "ciphertext-must-not-be-logged")));

            assertEquals(1, appender.list.size());
            String summary = appender.list.getFirst().getFormattedMessage();
            String error = unavailable.getMessage();
            assertTrue(summary.startsWith("Runtime credential key ring: active=\"key-2\""));
            assertTrue(summary.contains("configured=[\"key-2\",\"legacy/v1 "));
            assertTrue(error.contains("requested=\"legacy/v1 "));
            assertTrue(error.contains("active=\"key-2\""));
            for (String diagnostic : new String[] {summary, error}) {
                assertFalse(diagnostic.contains("\n"));
                assertFalse(diagnostic.contains("\u2028"));
                assertFalse(diagnostic.contains("\u2029"));
                assertFalse(diagnostic.contains("\u001b"));
                assertTrue(diagnostic.contains("\\n"));
                assertTrue(diagnostic.toLowerCase(Locale.ROOT).contains("\\u001b"));
                assertFalse(diagnostic.contains(encodedKey(1)));
                assertFalse(diagnostic.contains(encodedKey(2)));
                assertFalse(diagnostic.contains("ciphertext-must-not-be-logged"));
            }
        } finally {
            logger.detachAppender(appender);
            appender.stop();
        }
    }

    // 【補足】旧キーの値が Base64 として不正な場合や、長さが 32 バイト（AES-256）に満たない場合に
    // 起動時の設定エラーとなり、メッセージにどのキー ID が問題かが含まれることを確認する。
    @Test
    void rejectsInvalidPreviousKeyMaterial() {
        IllegalArgumentException malformed = assertThrows(
                IllegalArgumentException.class,
                () -> AesGcmSecretProtector.fromBase64("key-2",
                        encodedKey(2), Map.of("key-1", "not-base64")));
        IllegalArgumentException shortKey = assertThrows(
                IllegalArgumentException.class,
                () -> AesGcmSecretProtector.fromBase64("key-2",
                        encodedKey(2), Map.of("key-1",
                                Base64.getEncoder().encodeToString(
                                        new byte[31]))));

        assertTrue(malformed.getMessage().contains("key-1"));
        assertTrue(shortKey.getMessage().contains("key-1"));
    }

    // 【補足】envelope（暗号文全体）のどこかに plaintext と同じバイト列が連続して現れるかを調べる補助関数。
    // Arrays.mismatch が負の値（-1）を返すのは、指定範囲が完全一致したとき。
    private static boolean containsSubsequence(byte[] envelope,
            byte[] plaintext) {
        for (int start = 0; start + plaintext.length <= envelope.length;
                start++) {
            if (Arrays.mismatch(envelope, start, start + plaintext.length,
                    plaintext, 0, plaintext.length) < 0) {
                return true;
            }
        }
        return false;
    }

    // 【補足】全バイトが value の 32 バイト（AES-256 用）テストキーを作る。値を変えれば別のキーになる。
    private static byte[] key(int value) {
        byte[] key = new byte[32];
        Arrays.fill(key, (byte) value);
        return key;
    }

    private static String encodedKey(int value) {
        return Base64.getEncoder().encodeToString(key(value));
    }
}
