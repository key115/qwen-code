package com.alibaba.qwen.code.daemon;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

// 【補足】このファイルの役割: デーモンからの SSE（Server-Sent Events）ストリームを 1 フレームずつ読む
// SseReader のテスト。改行コードの違い（CRLF / LF / CR 単独）、コメント行、複数行 data、BOM、
// 不正 UTF-8、サイズ上限、retry 指示など、実際のネットワーク越しに起こりうる入力を網羅する。
// SseReader の第 3 引数は「何か受信したら呼ばれるコールバック」で、無通信タイムアウト判定に使われる。
class SseReaderTest {

    // 【補足】": heartbeat" はコメント行（SSE では ":" 始まり）で読み飛ばされ、イベントにはならない。
    // 複数の data: 行は "\n" で連結されて 1 つの data になる。activity コールバックはフレーム 1 件で 1 回呼ばれる。
    @Test
    void parsesCrLfCommentsAndMultiLineData() throws Exception {
        String input = ": heartbeat\r\n\r\nid: 7\r\nevent: update\r\n"
                + "data: {\"first\":\r\ndata: true}\r\n\r\n";
        AtomicInteger activity = new AtomicInteger();
        SseReader reader = new SseReader(new ByteArrayInputStream(
                input.getBytes(StandardCharsets.UTF_8)), 1024,
                activity::incrementAndGet);

        SseReader.Frame frame = reader.next();
        assertEquals(7L, frame.getId());
        assertEquals("update", frame.getEvent());
        assertEquals("{\"first\":\ntrue}", frame.getData());
        assertNull(reader.next());
        assertEquals(1, activity.get());
    }

    // 【補足】SSE 仕様では CR（\r）単独も改行として扱うため、それでも正しく解析できることを確認する。
    @Test
    void parsesBareCarriageReturnLineEndings() throws Exception {
        String input = "id: 7\revent: update\rdata: {}\r\r";
        SseReader reader = new SseReader(new ByteArrayInputStream(
                input.getBytes(StandardCharsets.UTF_8)), 1024, () -> {
                });

        SseReader.Frame frame = reader.next();
        assertEquals(7L, frame.getId());
        assertEquals("update", frame.getEvent());
        assertEquals("{}", frame.getData());
    }

    // 【補足】ストリーム先頭の UTF-8 BOM（U+FEFF）を無視し、最初のフィールド名 "id" を正しく認識することを確認する。
    @Test
    void ignoresLeadingUtf8Bom() throws Exception {
        String input = "\uFEFFid: 7\ndata: {}\n\n";
        SseReader reader = new SseReader(new ByteArrayInputStream(
                input.getBytes(StandardCharsets.UTF_8)), 1024, () -> {
                });

        assertEquals(7L, reader.next().getId());
    }

    // 【補足】0xC3 0x28 は不正な UTF-8 バイト列。文字化け（置換文字）で黙って通さず DaemonProtocolException にする。
    @Test
    void rejectsMalformedUtf8() {
        byte[] invalid = new byte[] {'d', 'a', 't', 'a', ':', ' ', (byte) 0xC3,
                (byte) 0x28, '\n', '\n'};
        SseReader reader = new SseReader(new ByteArrayInputStream(invalid),
                1024, () -> { });
        assertThrows(DaemonProtocolException.class, reader::next);
    }

    // 【補足】U+0661 はアラビア数字の「1」。Java の Character.isDigit() は true を返してしまうが、
    // id / retry には ASCII 数字だけを許可し、それ以外はプロトコル違反として拒否することを確認する。
    @Test
    void rejectsUnicodeDigitsInIdAndRetry() {
        for (String input : new String[] {
                "id: \u0661\ndata: {}\n\n",
                "retry: \u0661\n\nid: 1\ndata: {}\n\n"
        }) {
            SseReader reader = new SseReader(new ByteArrayInputStream(
                    input.getBytes(StandardCharsets.UTF_8)), 1024, () -> {
                    });
            assertThrows(DaemonProtocolException.class, reader::next);
        }
    }

    // 【補足】フレームサイズ上限（ここでは 128 バイト）を超えたら例外にする。悪意ある・壊れたサーバーが
    // 巨大なデータを送ってきてもメモリを食い尽くさないための防御。
    @Test
    void rejectsOversizedFrame() {
        String input = "data: " + "x".repeat(1024) + "\n\n";
        SseReader reader = new SseReader(new ByteArrayInputStream(
                input.getBytes(StandardCharsets.UTF_8)), 128, () -> { });
        assertThrows(DaemonProtocolException.class, reader::next);
    }

    // 【補足】"data: x\r\n\r\n" は 11 バイト。CRLF を 1 文字ではなく 2 バイトとして数え、上限 10 を超えると判定することを確認する。
    @Test
    void countsBothBytesOfCrLfTowardFrameLimit() {
        SseReader reader = new SseReader(new ByteArrayInputStream(
                "data: x\r\n\r\n".getBytes(StandardCharsets.UTF_8)),
                10, () -> {
                });
        assertThrows(DaemonProtocolException.class, reader::next);
    }

    // 【補足】"retry: 3000" だけのフレーム（再接続待ち時間の指示、data 無し）はイベントとして返さず読み飛ばすが、
    // その値（3000ms）は保持し、後で getRetryMillis() から再接続間隔として参照できることを確認する。
    @Test
    void retainsRetryDirectiveAcrossRetryOnlyFrame() throws Exception {
        SseReader reader = new SseReader(new ByteArrayInputStream(
                "retry: 3000\n\nid: 1\ndata: {}\n\n"
                        .getBytes(StandardCharsets.UTF_8)), 1024, () -> {
                        });

        assertEquals(1L, reader.next().getId());
        assertEquals(3000L, reader.getRetryMillis());
    }
}
