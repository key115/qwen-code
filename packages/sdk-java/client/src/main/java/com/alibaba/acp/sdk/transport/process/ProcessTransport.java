package com.alibaba.acp.sdk.transport.process;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.lang.ProcessBuilder.Redirect;
import java.util.Optional;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;
import java.util.function.Function;

import org.apache.commons.lang3.Validate;
import org.apache.commons.lang3.exception.ContextedRuntimeException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import com.alibaba.acp.sdk.transport.Transport;
import com.alibaba.acp.sdk.utils.MyConcurrentUtils;
import com.alibaba.acp.sdk.utils.Timeout;

// 【補足】このファイルの役割: qwen CLI などの ACP エージェントを子プロセスとして起動し、
// 標準入出力（stdin/stdout）で JSON-RPC メッセージを 1 行ずつやり取りする通信層（Transport 実装）。
// AcpClient.java が生成し、session/Session.java がこの Transport を通じて prompt 送信や通知の受信を行う。
// タイムアウトは 2 種類: turnTimeout（1 ターン全体、既定 30 分）と messageTimeout（1 メッセージ処理、既定 180 秒）。
/**
 * Implementation of the Transport interface that communicates with the ACP agent via a process.
 * This class manages a subprocess that communicates with an ACP-compatible agent,
 * handling message exchange, process lifecycle, and error handling.
 *
 *
 * 日本語
 * サブプロセスを介して ACP エージェントと通信する Transport の実装。
 * ACP 対応エージェントのサブプロセスを管理し、メッセージの送受信、プロセスの起動と終了、エラーの処理を担う。
 * @author SkyFire
 * @version 0.0.1
 */
public class ProcessTransport implements Transport {
    private static final Logger log = LoggerFactory.getLogger(ProcessTransport.class);

    private final String cwd;
    private final String[] commandArgs;

    protected Timeout turnTimeout;
    protected Timeout messageTimeout;

    protected volatile Process process;
    protected BufferedWriter processInput;
    protected BufferedReader processOutput;
    protected BufferedReader processError;
    protected Future<Void> processErrorFuture;
    protected final Consumer<String> errorHandler;

    // 【補足】標準出力を読み取り中かどうかのフラグ。複数スレッドから参照されるため AtomicBoolean を使う。
    // process も volatile にして、別スレッドからの isAvailable() 呼び出しで最新値が見えるようにしている。
    private final AtomicBoolean reading = new AtomicBoolean(false);

    /**
     * Constructs a new ProcessTransport with the specified options.
     *
     *
     * 日本語
     * 指定のオプションで ProcessTransport を作成する。
     * @param transportOptions The transport options to configure the process transport
     *
     * プロセスとの通信に使う設定
     */
    public ProcessTransport(ProcessTransportOptions transportOptions) {
        Validate.notNull(transportOptions, "transportOptions can not be null");

        Validate.notEmpty(transportOptions.getCommandArgs(), "commandArgs of transportOptions can't be empty");
        this.commandArgs = transportOptions.getCommandArgs();

        // 【補足】未指定のオプションには既定値を入れる（Optional.ofNullable(x).orElse(既定値) は x ?? 既定値 と同じ意味）。
        // errorHandler の既定は、標準エラーの各行を error ログに出すだけ。
        this.cwd = Optional.ofNullable(transportOptions.getCwd()).orElse("./");
        this.turnTimeout = Optional.ofNullable(transportOptions.getTurnTimeout()).orElse(Timeout.TIMEOUT_30_MINUTES);
        this.messageTimeout = Optional.ofNullable(transportOptions.getMessageTimeout()).orElse(Timeout.TIMEOUT_180_SECONDS);
        this.errorHandler = Optional.ofNullable(transportOptions.getErrorHandler()).orElse((line) -> log.error("process error: {}", line));
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * （Transport インターフェースの説明を継承）
     * 現在、プロセスの標準出力から応答を読み取り中かどうかを返す。
     */
    @Override
    public boolean isReading() {
        return reading.get();
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * （Transport インターフェースの説明を継承）
     * エージェントのプロセスを起動する。
     * 【補足】手順:
     * 1. 既に起動済み（process != null）なら何もしない（二重起動防止）
     * 2. commandArgs（例: qwen --acp）を cwd で起動。標準入力・標準出力・標準エラーをすべてパイプにする
     * 3. 標準入力 = メッセージ送信用、標準出力 = メッセージ受信用（1 行 1 JSON）、標準エラー = ログ用
     * 4. 標準エラーは startErrorReading() で別スレッドから読み続ける
     *    （読まずに放置するとパイプのバッファが埋まり、子プロセスが書き込みで停止してしまうため）
     */
    @Override
    public void start() throws IOException {
        if (process != null) {
            return;
        }
        ProcessBuilder processBuilder = new ProcessBuilder(commandArgs)
                .redirectOutput(Redirect.PIPE)
                .redirectInput(Redirect.PIPE)
                .redirectError(Redirect.PIPE)
                .redirectErrorStream(false)
                .directory(new File(cwd));

        process = processBuilder.start();
        processInput = new BufferedWriter(new OutputStreamWriter(process.getOutputStream()));
        processOutput = new BufferedReader(new InputStreamReader(process.getInputStream()));
        processError = new BufferedReader(new InputStreamReader(process.getErrorStream()));
        startErrorReading();
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * （Transport インターフェースの説明を継承）
     * プロセスのストリームを閉じ、プロセスを終了させる（destroy は通常 SIGTERM 相当）。
     */
    @Override
    public void close() throws IOException {
        if (process != null) {
            process.getErrorStream().close();
            process.getOutputStream().close();
            process.getInputStream().close();
            process.destroy();
        }
        if (processInput != null) {
            processInput.close();
        }
        if (processOutput != null) {
            processOutput.close();
        }
        if (processError != null) {
            processError.close();
        }
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * （Transport インターフェースの説明を継承）
     * プロセスが起動済みで、まだ生きているかを返す。
     */
    @Override
    public boolean isAvailable() {
        return process != null && process.isAlive();
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * （Transport インターフェースの説明を継承）
     * メッセージを 1 行送り、応答を 1 行だけ待って返す（待ち時間の上限は turnTimeout）。
     * 【補足】initialize や session/new のように「1 リクエストに 1 応答」のやり取りで使う。
     */
    @Override
    public String inputWaitForOneLine(String message) throws IOException, ExecutionException, InterruptedException, TimeoutException {
        return inputWaitForOneLine(message, turnTimeout);
    }

    private String inputWaitForOneLine(String message, Timeout timeOut)
            throws IOException, TimeoutException, InterruptedException, ExecutionException {
        inputNoWaitResponse(message);
        try {
            reading.set(true);
            String line = MyConcurrentUtils.runAndWait(() -> {
                try {
                    return processOutput.readLine();
                } catch (IOException e) {
                    throw new ContextedRuntimeException("read line error", e)
                            .addContextValue("message", message);
                }
            }, timeOut);
            log.trace("inputWaitForOneLine result: {}", line);
            return line;
        } finally {
            reading.set(false);
        }
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * （Transport インターフェースの説明を継承）
     * メッセージを送り、出力を 1 行ずつ callBackFunction に渡す。callBackFunction が true を返すか、
     * 出力が終わる（EOF）まで読み続ける。
     * 【補足】session/prompt のように、最終応答までに session/update 通知や権限確認リクエストなどが
     * 何行も届くやり取りで使う。
     */
    @Override
    public void inputWaitForMultiLine(String message, Function<String, Boolean> callBackFunction) throws IOException {
        inputWaitForMultiLine(message, callBackFunction, turnTimeout);
    }

    private void inputWaitForMultiLine(String message, Function<String, Boolean> callBackFunction, Timeout timeOut) throws IOException {
        log.trace("input message for multiLine: {}", message);
        inputNoWaitResponse(message);
        MyConcurrentUtils.runAndWait(() -> iterateOutput(callBackFunction), timeOut);
    }

    /**
     * {@inheritDoc}
     *
     * 日本語
     * （Transport インターフェースの説明を継承）
     * メッセージを 1 行送るだけで、応答は待たない。
     * 【補足】改行区切りの JSON（1 行 1 メッセージ）で書き込み、flush で即座にプロセスへ届ける。
     * 通知（session/cancel）や、エージェントからのリクエストへの応答送信に使う。
     */
    @Override
    public void inputNoWaitResponse(String message) throws IOException {
        log.trace("input message to process: {}", message);
        processInput.write(message);
        processInput.newLine();
        processInput.flush();
    }

    // 【補足】標準エラーをバックグラウンドで 1 行ずつ読み、errorHandler に渡し続ける。
    // EOF（readLine() が null）でプロセス終了とみなしてループを抜ける。
    // errorHandler が重い処理で止まっても読み取りが詰まらないよう、1 行の処理には messageTimeout をかけている。
    private void startErrorReading() {
        processErrorFuture = MyConcurrentUtils.asyncRun(() -> {
            try {
                for (; ; ) {
                    final String line = processError.readLine();
                    if (line == null) {
                        break;
                    }
                    if (errorHandler != null) {
                        try {
                            MyConcurrentUtils.runAndWait(() -> errorHandler.accept(line), messageTimeout);
                        } catch (Exception e) {
                            log.warn("error handler error", e);
                        }
                    }
                }
            } catch (IOException e) {
                log.warn("Failed read error {}, caused by {}", e.getMessage(), e.getCause(), e);
            }
        }, (e, t) -> log.warn("read error {}", t.getMessage(), t));
    }

    // 【補足】標準出力を 1 行ずつ読み、callBackFunction が true を返したら終了する。
    // 外側（inputWaitForMultiLine）で turnTimeout、内側（ここ）で messageTimeout の制限がかかるため、
    // 実質的には短い方（既定では messageTimeout）で待ちが打ち切られる点に注意。
    // 【補足】Runnable 版の MyConcurrentUtils.runAndWait はタイムアウトしても例外を投げず warn ログを出して戻る。
    // また CompletableFuture.cancel(true) は実行中スレッドを割り込まないため、読み取りスレッド自体は残り得る。
    private void iterateOutput(Function<String, Boolean> callBackFunction) {
        try {
            reading.set(true);
            MyConcurrentUtils.runAndWait(() -> {
                try {
                    for (; ; ) {
                        String line = processOutput.readLine();
                        if (line == null) {
                            break;
                        }
                        log.trace("read a message from process {}", line);
                        if (callBackFunction.apply(line)) {
                            break;
                        }
                    }
                } catch (IOException e) {
                    throw new RuntimeException("read process output error", e);
                }
            }, messageTimeout);
        } finally {
            reading.set(false);
        }
    }
}
