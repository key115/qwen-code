package com.alibaba.qwen.code.cli.transport.process;

import com.alibaba.qwen.code.cli.transport.Transport;
import com.alibaba.qwen.code.cli.transport.TransportOptions;
import com.alibaba.qwen.code.cli.utils.MyConcurrentUtils;
import com.alibaba.qwen.code.cli.utils.Timeout;

import org.apache.commons.lang3.exception.ContextedRuntimeException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.lang.ProcessBuilder.Redirect;
import java.util.Map;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;
import java.util.function.Function;

// 【補足】このファイルの役割:
// Java SDK が Qwen Code CLI（Node.js 製の qwen コマンド）を子プロセスとして起動し、
// 標準入力（stdin）に JSON を 1 行ずつ書き込み、標準出力（stdout）から JSON 行を読み取って通信する Transport 実装。
// - 起動コマンドの組み立ては TransportOptionsAdapter.buildCommandArgs() が担当する
//   （例: qwen --input-format stream-json --output-format stream-json --channel=SDK --model xxx ...）。
// - 既定のタイムアウトは turnTimeout=30 分、messageTimeout=3 分（TransportOptionsAdapter で補完）。
// - stderr は別スレッドで読み続け、errorHandler（既定はエラーログ出力）に渡す。
// - 主な利用側: session/Session.java（プロンプト送信・メッセージ受信ループ）。
// Java の ProcessBuilder をそのまま使っているので、パイプのバッファが詰まらないよう
// stdout/stderr を常に読み続けることが重要（読まないと子プロセスが書き込みでブロックする）。

/**
 * Implementation of the Transport interface that communicates with the Qwen CLI via a process.
 *
 *
 * 日本語
 * サブプロセスを介して Qwen CLI と通信する Transport インターフェースの実装。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class ProcessTransport implements Transport {
    private static final Logger log = LoggerFactory.getLogger(ProcessTransport.class);
    private final TransportOptions transportOptions;
    protected Timeout turnTimeout;
    protected Timeout messageTimeout;

    protected Process process;
    protected BufferedWriter processInput;
    protected BufferedReader processOutput;
    protected BufferedReader processError;
    protected final Consumer<String> errorHandler;

    // 【補足】stdout を読み取り中かどうか。Session.processControlRequest() が isReading() を見て、
    // 読み取り中（ターン実行中）なら応答を待たずに送るだけにし、そうでなければ 1 行の応答を待つ。
    // 同じ stdout を 2 か所で同時に readLine() しないための判定で、複数スレッドから参照されるので AtomicBoolean を使う。
    private final AtomicBoolean reading = new AtomicBoolean(false);

    /**
     * Constructs a new ProcessTransport with default options.
     *
     *
     * 日本語
     * 既定のオプションで ProcessTransport を作成する。
     * @throws java.io.IOException if starting the process fails
     *
     * プロセスを起動できない場合
     */
    public ProcessTransport() throws IOException {
        this(new TransportOptions());
    }

    /**
     * Constructs a new ProcessTransport with the specified options.
     *
     *
     * 日本語
     * 指定のオプションで ProcessTransport を作成する。
     * @param transportOptions The transport options to use
     *
     * 使用するトランスポートのオプション
     * @throws java.io.IOException if starting the process fails
     *
     * プロセスを起動できない場合
     */
    public ProcessTransport(TransportOptions transportOptions) throws IOException {
        this(transportOptions, (line) -> log.error("process error: {}", line));
    }

    /**
     * Constructs a new ProcessTransport with the specified options and error handler.
     *
     *
     * 日本語
     * 通信オプションとエラーハンドラーを指定して ProcessTransport を作成する。
     * @param transportOptions The transport options to use
     *
     * 使用するトランスポートのオプション
     * @param errorHandler The error handler to use
     *
     * 使用するエラーハンドラー
     * @throws java.io.IOException if starting the process fails
     *
     * プロセスを起動できない場合
     */
    // 【補足】コンストラクター内で start() を呼ぶため、new した時点で CLI プロセスが起動する。
    public ProcessTransport(TransportOptions transportOptions, Consumer<String> errorHandler) throws IOException {
        this.transportOptions = transportOptions;
        this.errorHandler = errorHandler;
        start();
    }

    /** {@inheritDoc} （生成時に渡された通信オプションを返す） */
    @Override
    public TransportOptions getTransportOptions() {
        return transportOptions;
    }

    /** {@inheritDoc} （現在 stdout を読み取り中なら true を返す） */
    @Override
    public boolean isReading() {
        return reading.get();
    }

    /** {@inheritDoc} （CLI プロセスを起動し、stdin/stdout/stderr のストリームを準備する） */
    @Override
    public void start() throws IOException {
        TransportOptionsAdapter transportOptionsAdapter = new TransportOptionsAdapter(transportOptions);
        this.turnTimeout = transportOptionsAdapter.getHandledTransportOptions().getTurnTimeout();
        this.messageTimeout = transportOptionsAdapter.getHandledTransportOptions().getMessageTimeout();

        String[] commandArgs = transportOptionsAdapter.buildCommandArgs();
        log.debug("trans to command args: {}", transportOptionsAdapter);

        ProcessBuilder processBuilder = new ProcessBuilder(commandArgs)
                .redirectOutput(Redirect.PIPE)
                .redirectInput(Redirect.PIPE)
                .redirectError(Redirect.PIPE)
                .redirectErrorStream(false)
                .directory(new File(transportOptionsAdapter.getCwd()));

        // 【補足】ProcessBuilder の環境変数をいったん全消去してから env を丸ごと設定する。
        // env は TransportOptionsAdapter が「親 JVM の System.getenv() + 利用者指定の env（上書き）」に
        // 統合済みなので、PATH 等は引き継がれる。消去してから入れ直すのは、統合結果を唯一の正とするため。
        Map<String, String> env = transportOptionsAdapter.getHandledTransportOptions().getEnv();
        if (env != null) {
            Map<String, String> processEnv = processBuilder.environment();
            processEnv.clear();
            processEnv.putAll(env);
        }

        process = processBuilder.start();
        processInput = new BufferedWriter(new OutputStreamWriter(process.getOutputStream()));
        processOutput = new BufferedReader(new InputStreamReader(process.getInputStream()));
        processError = new BufferedReader(new InputStreamReader(process.getErrorStream()));
        startErrorReading();
    }

    /** {@inheritDoc} （ストリームを閉じ、CLI プロセスを終了させる） */
    @Override
    public void close() throws IOException {
        if (processInput != null) {
            processInput.close();
        }
        if (processOutput != null) {
            processOutput.close();
        }
        if (processError != null) {
            processError.close();
        }
        // 【補足】destroy() は終了要求（通常は SIGTERM）を送るだけで、終了を待たない。
        if (process != null) {
            process.destroy();
        }
    }

    /** {@inheritDoc} （プロセスが起動済みで、まだ生きていれば true を返す） */
    @Override
    public boolean isAvailable() {
        return process != null && process.isAlive();
    }

    /** {@inheritDoc} （メッセージを送り、応答を 1 行だけ turnTimeout まで待って返す） */
    @Override
    public String inputWaitForOneLine(String message) throws IOException, ExecutionException, InterruptedException, TimeoutException {
        return inputWaitForOneLine(message, turnTimeout);
    }

    // 【補足】readLine() はブロッキング呼び出しなので、runAndWait で別スレッドに逃がしてタイムアウトを掛ける。
    // タイムアウト時は TimeoutException が呼び出し側へ伝わる（Supplier 版 runAndWait は例外を再送出する）。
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
            log.info("inputWaitForOneLine result: {}", line);
            return line;
        } finally {
            reading.set(false);
        }
    }

    /** {@inheritDoc} （メッセージを送り、コールバックが true を返すまで出力行を読み続ける） */
    @Override
    public void inputWaitForMultiLine(String message, Function<String, Boolean> callBackFunction) throws IOException {
        inputWaitForMultiLine(message, callBackFunction, turnTimeout);
    }

    // 【補足】1 ターン全体（複数行の応答）を turnTimeout で包む。中の iterateOutput は messageTimeout で
    // もう一段包まれているため、実際には短い方のタイムアウトで打ち切られる点に注意。
    // Runnable 版 runAndWait はタイムアウトをログに出すだけで例外を投げないため、呼び出し側は打ち切りに気付きにくい。
    private void inputWaitForMultiLine(String message, Function<String, Boolean> callBackFunction, Timeout timeOut) throws IOException {
        log.debug("input message for multiLine: {}", message);
        inputNoWaitResponse(message);
        MyConcurrentUtils.runAndWait(() -> iterateOutput(callBackFunction), timeOut);
    }

    /** {@inheritDoc} （メッセージを 1 行として stdin に書き込み、応答は待たない） */
    @Override
    public void inputNoWaitResponse(String message) throws IOException {
        log.debug("input message to process: {}", message);
        processInput.write(message);
        processInput.newLine();
        processInput.flush();
    }

    // 【補足】stderr を別スレッドで EOF（プロセス終了）まで読み続け、各行を errorHandler に渡す。
    // errorHandler の実行は messageTimeout で打ち切られ、例外が出ても読み取りループは継続する。
    private void startErrorReading() {
        MyConcurrentUtils.asyncRun(() -> {
            try {
                for (;;) {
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

    // 【補足】stdout を 1 行ずつ読み、callBackFunction に渡す。コールバックが true を返したら
    // （例: Session が result メッセージを受け取ってターン終了と判断したら）読み取りを止める。
    // null（EOF = プロセス終了）でもループを抜ける。
    private void iterateOutput(Function<String, Boolean> callBackFunction) {
        try {
            reading.set(true);
            MyConcurrentUtils.runAndWait(() -> {
                try {
                    for (String line = processOutput.readLine(); line != null; line = processOutput.readLine()) {
                        log.debug("read a message from process {}", line);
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
