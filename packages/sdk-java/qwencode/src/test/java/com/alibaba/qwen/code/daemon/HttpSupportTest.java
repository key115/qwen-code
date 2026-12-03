package com.alibaba.qwen.code.daemon;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

// 【補足】このファイルの役割: SDK の HTTP 共通処理 HttpSupport のテスト。
// readError() はエラーレスポンス本文を（上限バイト数まで）文字列として読むヘルパー。
// ストリームを close するのは呼び出し元（HttpURLConnection を管理する側）の責任であり、
// readError() が勝手に close しないこと（＝所有権を侵さないこと）を検証する。
// close() 呼び出し回数を数えるため ByteArrayInputStream を匿名サブクラスで上書きしている。
class HttpSupportTest {
    @Test
    void errorReaderLeavesStreamClosureToItsOwner() {
        AtomicInteger closes = new AtomicInteger();
        ByteArrayInputStream input = new ByteArrayInputStream(
                "error".getBytes(StandardCharsets.UTF_8)) {
            @Override
            public void close() {
                closes.incrementAndGet();
            }
        };

        assertEquals("error", HttpSupport.readError(input, "test"));
        assertEquals(0, closes.get());
    }
}
