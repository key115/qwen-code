package com.alibaba.qwen.code.daemon;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;

// 【補足】このファイルの役割:
// Qwen Code デーモンが返す Server-Sent Events（SSE、text/event-stream）を 1 フレーム（1 イベント）ずつ
// 読み取るパーサー。SSE はテキスト行ベースの一方向ストリーミング形式で、例えば次のように届く:
//   id: 42
//   event: message
//   data: {"type":"..."}
//   （空行 = 1 イベントの終わり）
// - 主な利用側: DaemonSessionClient（プロンプト実行中のイベント購読）、HarnessEventStream。
//   呼び出し側は next() を繰り返し呼び、id の連番チェックや DaemonEvent への変換を行う。
// - 汎用の SSE 仕様より厳しく検証する（id は正の整数のみ、event 名は空不可、不正 UTF-8 は例外、
//   1 フレームのサイズ上限あり）。デーモンとのプロトコル違反を早期に検出するため。
final class SseReader {
    private final BufferedInputStream input;
    // 【補足】1 フレーム（空行までの全行の合計バイト数）の上限。巨大なイベントでメモリを使い果たさないための防御。
    private final int maximumFrameBytes;
    // 【補足】サーバーが "retry:" で指定した再接続待ち時間（ミリ秒）。未指定なら null。
    private Long retryMillis;
    // 【補足】ストリーム先頭行かどうか。先頭の BOM（U+FEFF）を 1 回だけ取り除くために使う。
    private boolean firstLine = true;

    // 【補足】activity は「1 バイト以上受信するたびに」呼ばれるコールバック。
    // 呼び出し側はこれで最終受信時刻を更新し、一定時間データが来なければ接続を切る
    // アイドル監視（idle watchdog）に使っている（DaemonSessionClient.scheduleIdleWatchdog 等）。
    SseReader(InputStream input, int maximumFrameBytes, Runnable activity) {
        this.input = new BufferedInputStream(new ActivityInputStream(input, activity));
        this.maximumFrameBytes = maximumFrameBytes;
    }

    // 【補足】次のイベントを 1 つ読み取って返す。ストリームが終わったら null を返す。
    // 処理手順:
    // 1. 1 行読み、フレームの累計バイト数が上限を超えたら DaemonProtocolException。
    // 2. 空行ならイベントの区切り。data が 1 行もなければ（コメントや id だけのブロック）
    //    状態をリセットして次へ進み、data があれば Frame を返す。
    // 3. ':' で始まる行はコメント（keep-alive 用のハートビートなど）として無視する。
    // 4. "field: value" を分解し（':' の直後の空白 1 つは除去）、data / event / id / retry を処理する。
    //    data が複数行ある場合は改行で連結する。未知のフィールドは仕様どおり無視する。
    Frame next() throws IOException {
        ByteArrayOutputStream data = new ByteArrayOutputStream();
        String event = null;
        Long id = null;
        boolean hasData = false;
        int frameBytes = 0;
        while (true) {
            Line line = readLine();
            if (line == null) {
                return null;
            }
            frameBytes += line.wireBytes;
            if (frameBytes > maximumFrameBytes) {
                throw new DaemonProtocolException("SSE frame exceeds "
                        + maximumFrameBytes + " bytes");
            }
            String decoded = decode(line.bytes);
            if (firstLine) {
                firstLine = false;
                if (decoded.startsWith("\uFEFF")) {
                    decoded = decoded.substring(1);
                }
            }
            if (decoded.isEmpty()) {
                if (!hasData) {
                    event = null;
                    id = null;
                    frameBytes = 0;
                    continue;
                }
                // 【補足】SSE 仕様では data 末尾の改行 1 つを取り除く。この実装は data 行の「間」にだけ
                // 改行を入れているので、通常は末尾に改行は残らず、最後の data 行が空だった場合にだけ効く。
                // 【推測】そのため「最後の行が空の data」のときは、仕様（末尾に改行が 1 つ残る）と結果がわずかに異なる。
                String payload = decode(data.toByteArray());
                if (payload.endsWith("\n")) {
                    payload = payload.substring(0, payload.length() - 1);
                }
                return new Frame(event, id, payload);
            }
            if (decoded.charAt(0) == ':') {
                continue;
            }
            int colon = decoded.indexOf(':');
            String field = colon < 0 ? decoded : decoded.substring(0, colon);
            String value = colon < 0 ? "" : decoded.substring(colon + 1);
            if (value.startsWith(" ")) {
                value = value.substring(1);
            }
            switch (field) {
                case "data":
                    if (hasData) {
                        data.write('\n');
                    }
                    data.write(value.getBytes(StandardCharsets.UTF_8));
                    hasData = true;
                    break;
                case "event":
                    if (value.isEmpty()) {
                        throw new DaemonProtocolException("SSE event name must not be empty");
                    }
                    event = value;
                    break;
                case "id":
                    id = parseId(value);
                    break;
                case "retry":
                    Long parsedRetry = parseRetry(value);
                    if (parsedRetry != null) {
                        retryMillis = parsedRetry;
                    }
                    break;
                default:
                    break;
            }
        }
    }

    // 【補足】読み取りのたびに activity を呼ぶだけの InputStream ラッパー（デコレーターパターン）。
    // BufferedInputStream の内側に置くので、実際に下位ストリームからデータを取得したタイミングで呼ばれる。
    private static final class ActivityInputStream extends FilterInputStream {
        private final Runnable activity;

        ActivityInputStream(InputStream input, Runnable activity) {
            super(input);
            this.activity = activity;
        }

        @Override
        public int read() throws IOException {
            int result = super.read();
            if (result >= 0) {
                activity.run();
            }
            return result;
        }

        @Override
        public int read(byte[] bytes, int offset, int length) throws IOException {
            int result = super.read(bytes, offset, length);
            if (result > 0) {
                activity.run();
            }
            return result;
        }
    }

    // 【補足】1 行をバイト列として読む。SSE 仕様どおり CRLF / LF / CR 単独のいずれも行末として扱う。
    // CR の後は 1 バイト先読み（mark/reset）し、LF なら CRLF として消費、そうでなければ読み戻す。
    // 戻り値の wireBytes は改行文字を含む実際の受信バイト数で、フレームサイズ上限の計算に使う。
    // EOF なら null（途中まで読んだ行は捨てられる）。
    private Line readLine() throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        while (true) {
            int next = input.read();
            if (next < 0) {
                return null;
            }
            if (next == '\r') {
                input.mark(1);
                int following = input.read();
                if (following >= 0 && following != '\n') {
                    input.reset();
                }
                return new Line(line.toByteArray(), line.size()
                        + (following == '\n' ? 2 : 1));
            }
            if (next == '\n') {
                return new Line(line.toByteArray(), line.size() + 1);
            }
            line.write(next);
            if (line.size() > maximumFrameBytes) {
                throw new DaemonProtocolException("SSE line exceeds "
                        + maximumFrameBytes + " bytes");
            }
        }
    }

    private static final class Line {
        private final byte[] bytes;
        private final int wireBytes;

        Line(byte[] bytes, int wireBytes) {
            this.bytes = bytes;
            this.wireBytes = wireBytes;
        }
    }

    // 【補足】厳格な UTF-8 デコード。不正なバイト列は置換せずプロトコル違反として例外にする。
    private static String decode(byte[] bytes) {
        try {
            return StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(bytes)).toString();
        } catch (CharacterCodingException e) {
            throw new DaemonProtocolException("SSE contains invalid UTF-8", e);
        }
    }

    // 【補足】汎用 SSE では id は任意の文字列だが、デーモンは 1 から始まる連番を使う。
    // 呼び出し側（DaemonSessionClient）は id の飛び（gap）や重複を検出して再接続・再送に使うため、
    // ここで正の整数であることを保証する。
    private static Long parseId(String value) {
        if (value.isEmpty() || !isAsciiDigits(value)) {
            throw new DaemonProtocolException("SSE id must be a positive integer");
        }
        try {
            long id = Long.parseLong(value);
            if (id <= 0) {
                throw new DaemonProtocolException("SSE id must be positive");
            }
            return id;
        } catch (NumberFormatException e) {
            throw new DaemonProtocolException("SSE id is outside the long range", e);
        }
    }

    Long getRetryMillis() {
        return retryMillis;
    }

    // 【補足】空の retry は無視（null）、数字以外はプロトコル違反として例外にする。
    private static Long parseRetry(String value) {
        if (value.isEmpty()) {
            return null;
        }
        if (!isAsciiDigits(value)) {
            throw new DaemonProtocolException("SSE retry must be a non-negative integer");
        }
        try {
            return Long.parseLong(value);
        } catch (NumberFormatException e) {
            throw new DaemonProtocolException("SSE retry is outside the long range", e);
        }
    }

    private static boolean isAsciiDigits(String value) {
        return value.chars().allMatch(character ->
                character >= '0' && character <= '9');
    }

    // 【補足】1 イベント分の結果。event（イベント名、省略時 null）、id（連番、省略時 null）、data（本文）を持つ。
    // DaemonSessionClient.parseEvent() でこれを DaemonEvent に変換する。
    static final class Frame {
        private final String event;
        private final Long id;
        private final String data;

        Frame(String event, Long id, String data) {
            this.event = event;
            this.id = id;
            this.data = data;
        }

        String getEvent() {
            return event;
        }

        Long getId() {
            return id;
        }

        String getData() {
            return data;
        }
    }
}
