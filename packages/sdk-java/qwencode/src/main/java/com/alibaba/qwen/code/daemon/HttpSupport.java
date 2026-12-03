package com.alibaba.qwen.code.daemon;

import java.io.ByteArrayOutputStream;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Flow;

// 【補足】このファイルの役割:
// Qwen Code デーモン（HTTP サーバー）と通信する Java SDK の各クライアントが共有する、
// HTTP レスポンス本文の「サイズ上限付き読み取り」と「UTF-8 デコード」のユーティリティ。
// - 主な利用側: DaemonClient.sendEncoded()、ManagedExtensionsClient、HostedHarnessClient。
// - java.net.http.HttpClient（Java 11 標準）の BodyHandler / BodySubscriber の仕組みに乗せて、
//   本文を受信しながら上限を超えた時点で受信を打ち切る。巨大・悪意あるレスポンスで
//   メモリを使い果たさないための防御。
// - 成功（2xx）とエラー（それ以外）で扱いを変える: 成功時は厳格（上限超過・不正 UTF-8 は例外）、
//   エラー時は診断用メッセージとして寛容（切り詰めて "... (truncated)" を付け、不正バイトは置換）。
// パッケージプライベート（final class・public なし）なので SDK 利用者からは見えない内部部品。
final class HttpSupport {
    // 【補足】エラー応答本文の上限（64 KiB）。エラーメッセージ表示用なのでこれで十分という判断。
    static final int MAXIMUM_ERROR_BYTES = 64 * 1024;
    // 【補足】成功応答（JSON）本文の既定上限（1 MiB）。bodyHandler(int) で最大 8 MiB まで変更できる。
    static final int MAXIMUM_JSON_BYTES = 1024 * 1024;

    private HttpSupport() {
    }

    static HttpResponse.BodyHandler<Body> bodyHandler() {
        return bodyHandler(MAXIMUM_JSON_BYTES);
    }

    // 【補足】HttpClient.send(request, handler) に渡す BodyHandler を作る。
    // BodyHandler はレスポンスヘッダー受信後に呼ばれ、ステータスコードを見て「どの上限で本文を読むか」を決める。
    // 上限は 1 バイト〜8 MiB に制限し、範囲外は呼び出し側のバグとして IllegalArgumentException にする。
    static HttpResponse.BodyHandler<Body> bodyHandler(int maximumJsonBytes) {
        if (maximumJsonBytes < 1 || maximumJsonBytes > 8 * 1024 * 1024) {
            throw new IllegalArgumentException("Invalid JSON response limit");
        }
        return responseInfo -> {
            boolean success = responseInfo.statusCode() >= 200
                    && responseInfo.statusCode() < 300;
            return new BoundedBodySubscriber(
                    success ? maximumJsonBytes : MAXIMUM_ERROR_BYTES);
        };
    }

    // 【補足】受信済みレスポンスを検証し、ステータスコードと文字列本文の組（Response）に変換する。
    // operation は "GET /capabilities" のような操作名で、例外メッセージに含めて原因を追いやすくする。
    // 処理手順:
    // 1. Content-Encoding が identity 以外（gzip 等）なら、本文を解釈できないので
    //    成功時は DaemonProtocolException、エラー時は診断文字列を本文として返す。
    // 2. 上限超過（overflow）の場合、成功時は不完全な JSON を使えないので例外、
    //    エラー時は末尾に "... (truncated)" を付けて続行する。
    // 3. 成功時は厳格な UTF-8 デコード、エラー時は寛容なデコードで文字列化する。
    // 【注意: 実装との差異】上限超過の例外メッセージは常に MAXIMUM_JSON_BYTES（1 MiB）を表示するが、
    // bodyHandler(int) で別の上限（例: 8 MiB）を指定した場合も同じ文言になる。
    static Response consume(HttpResponse<Body> response, String operation) {
        boolean success = response.statusCode() >= 200
                && response.statusCode() < 300;
        List<String> contentEncodings = response.headers()
                .allValues("Content-Encoding");
        if (contentEncodings.size() > 1
                || (contentEncodings.size() == 1
                        && !"identity".equalsIgnoreCase(
                                contentEncodings.get(0).trim()))) {
            String diagnostic = operation
                    + " response used unsupported Content-Encoding: "
                    + String.join(", ", contentEncodings);
            if (!success) {
                return new Response(response.statusCode(),
                        "Response body unavailable: " + diagnostic);
            }
            throw new DaemonProtocolException(
                    diagnostic);
        }
        Body body = response.body();
        byte[] bytes = body.getBytes();
        if (body.isOverflow()) {
            if (success) {
                throw new DaemonProtocolException("JSON response exceeds "
                        + MAXIMUM_JSON_BYTES + " bytes");
            }
            bytes = appendTruncationSuffix(bytes);
        }
        return new Response(response.statusCode(),
                success ? decode(bytes, operation + " response")
                        : decodeError(bytes));
    }

    // 【補足】InputStream で受け取ったエラー応答本文を、最大 64 KiB まで読んで文字列にする。
    // 上限 + 1 バイトだけ読むことで「ちょうど上限」と「超過」を区別し、超過時は切り詰め表示にする。
    // 利用例: HostedHarnessClient（パッケージアーカイブのダウンロード失敗時）。
    static String readError(java.io.InputStream input,
            String operation) {
        try {
            byte[] bytes = input.readNBytes(MAXIMUM_ERROR_BYTES + 1);
            if (bytes.length > MAXIMUM_ERROR_BYTES) {
                byte[] prefix = new byte[MAXIMUM_ERROR_BYTES];
                System.arraycopy(bytes, 0, prefix, 0, prefix.length);
                bytes = appendTruncationSuffix(prefix);
            }
            return decodeError(bytes);
        } catch (java.io.IOException e) {
            throw new DaemonTransportException(operation
                    + " response body could not be read", e);
        }
    }

    // 【補足】先頭部分 + "... (truncated)" の合計が MAXIMUM_ERROR_BYTES 以内になるように切り詰める。
    // エラー本文専用（成功本文で超過した場合は例外にするので、ここは通らない）。
    private static byte[] appendTruncationSuffix(byte[] bytes) {
        byte[] suffix = "... (truncated)".getBytes(StandardCharsets.UTF_8);
        int prefixLength = Math.max(0, MAXIMUM_ERROR_BYTES - suffix.length);
        prefixLength = Math.min(prefixLength, bytes.length);
        byte[] result = new byte[prefixLength + suffix.length];
        System.arraycopy(bytes, 0, result, 0, prefixLength);
        System.arraycopy(suffix, 0, result, prefixLength, suffix.length);
        return result;
    }

    // 【補足】成功応答用の厳格な UTF-8 デコード。new String(bytes, UTF_8) と違い、
    // 不正なバイト列を置換文字（U+FFFD）で黙って埋めず、REPORT 設定で例外にする。
    // 壊れた JSON を誤って解釈しないため。
    private static String decode(byte[] bytes, String context) {
        try {
            return StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT)
                    .decode(ByteBuffer.wrap(bytes)).toString();
        } catch (CharacterCodingException e) {
            throw new DaemonProtocolException(context + " contains invalid UTF-8", e);
        }
    }

    // 【補足】エラー応答用の寛容なデコード。不正バイトは置換文字になるが、診断表示が目的なので許容する。
    // 切り詰めで UTF-8 の多バイト文字の途中で切れた場合も、ここなら例外にならない。
    private static String decodeError(byte[] bytes) {
        return new String(bytes, StandardCharsets.UTF_8);
    }

    // 【補足】受信した本文バイト列と、上限を超えて途中で打ち切ったかどうか（overflow）の組。
    static final class Body {
        private final byte[] bytes;
        private final boolean overflow;

        Body(byte[] bytes, boolean overflow) {
            this.bytes = bytes;
            this.overflow = overflow;
        }

        byte[] getBytes() {
            return bytes;
        }

        boolean isOverflow() {
            return overflow;
        }
    }

    // 【補足】上限付きで本文を貯める BodySubscriber。
    // HttpClient は Reactive Streams（java.util.concurrent.Flow）形式で本文を ByteBuffer の塊として流してくる。
    // onSubscribe → onNext（複数回）→ onComplete / onError の順に呼ばれ、結果は getBody() の
    // CompletableFuture で受け渡される。上限を超えたら subscription.cancel() で受信を止め、
    // その時点までの内容を overflow=true として完了させる。
    private static final class BoundedBodySubscriber
            implements HttpResponse.BodySubscriber<Body> {
        private final int limit;
        private final ByteArrayOutputStream output = new ByteArrayOutputStream();
        private final CompletableFuture<Body> body = new CompletableFuture<>();
        private Flow.Subscription subscription;

        BoundedBodySubscriber(int limit) {
            this.limit = limit;
        }

        @Override
        public CompletionStage<Body> getBody() {
            return body;
        }

        @Override
        public void onSubscribe(Flow.Subscription newSubscription) {
            // 【補足】Flow の規約上、二重購読は拒否（cancel）する。
            // request(Long.MAX_VALUE) は「流量制御なしで全部送ってよい」という意味（上限は onNext 側で管理）。
            if (subscription != null) {
                newSubscription.cancel();
                return;
            }
            subscription = newSubscription;
            newSubscription.request(Long.MAX_VALUE);
        }

        @Override
        public void onNext(List<ByteBuffer> buffers) {
            // 【補足】既に overflow で完了済みなら、cancel 後に届いた残りのデータは捨てる。
            if (body.isDone()) {
                return;
            }
            for (ByteBuffer buffer : buffers) {
                // 【補足】残り容量を超える塊が来たら、入る分だけコピーして打ち切る。
                int remainingCapacity = limit - output.size();
                if (buffer.remaining() > remainingCapacity) {
                    copy(buffer, remainingCapacity);
                    subscription.cancel();
                    body.complete(new Body(output.toByteArray(), true));
                    return;
                }
                copy(buffer, buffer.remaining());
            }
        }

        @Override
        public void onError(Throwable throwable) {
            body.completeExceptionally(throwable);
        }

        @Override
        public void onComplete() {
            body.complete(new Body(output.toByteArray(), false));
        }

        private void copy(ByteBuffer buffer, int count) {
            if (count <= 0) {
                return;
            }
            byte[] bytes = new byte[count];
            buffer.get(bytes);
            output.write(bytes, 0, bytes.length);
        }
    }

    // 【補足】ステータスコードとデコード済み本文の組。DaemonClient などがこれを見て
    // 成功なら JSON を解析し、失敗なら DaemonHttpException 等に変換する。
    static final class Response {
        private final int statusCode;
        private final String body;

        Response(int statusCode, String body) {
            this.statusCode = statusCode;
            this.body = body;
        }

        int getStatusCode() {
            return statusCode;
        }

        String getBody() {
            return body;
        }

        boolean isSuccess() {
            return statusCode >= 200 && statusCode < 300;
        }
    }
}
