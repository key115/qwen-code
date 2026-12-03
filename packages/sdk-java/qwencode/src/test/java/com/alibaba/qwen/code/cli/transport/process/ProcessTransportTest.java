package com.alibaba.qwen.code.cli.transport.process;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.TypeReference;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlInitializeRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlInitializeResponse;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlResponse;
import com.alibaba.qwen.code.cli.protocol.message.SDKUserMessage;
import com.alibaba.qwen.code.cli.protocol.message.SDKResultMessage;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlResponsePayload;
import com.alibaba.qwen.code.cli.session.Session;
import com.alibaba.qwen.code.cli.session.event.consumers.SessionEventSimpleConsumers;
import com.alibaba.qwen.code.cli.transport.Transport;
import com.alibaba.qwen.code.cli.transport.TransportOptions;
import com.alibaba.qwen.code.cli.utils.Timeout;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.condition.DisabledOnOs;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: Java SDK が qwen CLI を子プロセスとして起動し、標準入出力で
// 1 行 1 JSON（stream-json 形式）のメッセージをやり取りする ProcessTransport のテスト。
// - @Tag("integration") のテストは実際に qwen コマンドが PATH 上にあり、モデルへ接続できる環境が前提
//   （通常の単体テスト実行では除外される想定）。
// - それ以外は、CLI の代わりに一時ディレクトリへ書き出した小さなシェルスクリプトを起動して、
//   環境変数の受け渡しや制御メッセージ処理を CLI 無しで検証する。
class ProcessTransportTest {

    private static final Logger logger = LoggerFactory.getLogger(ProcessTransportTest.class);
    // 【補足】子プロセスへ環境変数が渡るかを確認するための変数名と値。
    private static final String CUSTOM_ENV_NAME = "QWEN_SDK_TEST_ENV";
    private static final String CUSTOM_ENV_VALUE = "from-set-env";

    @TempDir
    Path tempDir;

    // 【補足】既定設定（PATH 上の qwen）でプロセスを起動し、close() で正常終了できることだけを確認する統合テスト。
    @Test
    @Tag("integration")
    void shouldStartAndCloseSuccessfully() throws IOException {
        TransportOptions transportOptions = new TransportOptions();
        Transport transport = new ProcessTransport(transportOptions);
        transport.close();
    }

    // 【補足】TransportOptions.setEnv() で指定した環境変数が子プロセスに渡ることを検証する。
    // 起動するのは環境変数を 1 行出力するだけのスクリプト（createEnvPrinter()）で、その出力を
    // processOutput（子プロセスの標準出力）から読んで比較する。
    @Test
    @DisabledOnOs(OS.WINDOWS)
    void shouldPassCustomEnvToProcess() throws IOException {
        Path executable = createEnvPrinter();
        Map<String, String> environment = new HashMap<>(System.getenv());
        environment.put(CUSTOM_ENV_NAME, CUSTOM_ENV_VALUE);
        TransportOptions transportOptions = new TransportOptions()
                .setPathToQwenExecutable(executable.toString())
                .setEnv(environment);

        ProcessTransport transport = new ProcessTransport(transportOptions);
        try {
            assertEquals(CUSTOM_ENV_VALUE, transport.processOutput.readLine());
        } finally {
            transport.close();
        }
    }

    // 【補足】現状の挙動を記録する「特性テスト（characterization test）」。偽 CLI スクリプトは次の順で動く:
    //   1. SDK からの initialize 要求を 1 行読み、成功応答を返す
    //   2. プロンプトを 1 行読み、ツール実行許可を求める control_request（can_use_tool）を送る
    //   3. 続けて result メッセージを送る
    // SDK 側の onControlRequest で子プロセスの標準入力を閉じてしまうと、許可応答の書き込みに失敗する。
    // 現状はその失敗を例外にせず握りつぶし（sendPrompt は例外を投げない）、読み取りループも止まるため、
    // 後続の result は消費されない（resultConsumed=false、isReading()=false）。
    // メソッド名の "currently" は「望ましい仕様ではなく、今の制限を固定している」ことを表す。
    @Test
    @DisabledOnOs(OS.WINDOWS)
    @org.junit.jupiter.api.Timeout(value = 10, unit = TimeUnit.SECONDS)
    void currentlySwallowsControlResponseWriteFailureWithoutConsumingResult() throws Exception {
        Path executable = tempDir.resolve("control-request.sh");
        String script = "#!/bin/sh\n"
                + "IFS= read -r initialize\n"
                + "printf '%s\\n' '{\"type\":\"control_response\",\"response\":{\"request_id\":\"init\","
                + "\"subtype\":\"success\",\"response\":{\"subtype\":\"initialize\",\"capabilities\":{}}}}'\n"
                + "IFS= read -r prompt\n"
                + "printf '%s\\n' '{\"type\":\"control_request\",\"request_id\":\"permission-request-1\","
                + "\"request\":{\"subtype\":\"can_use_tool\",\"tool_name\":\"run_shell_command\",\"input\":{}}}'\n"
                + "printf '%s\\n' '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}'\n"
                + "IFS= read -r response || :\n";
        Files.write(executable, script.getBytes(StandardCharsets.UTF_8));
        assertTrue(executable.toFile().setExecutable(true));
        ProcessTransport transport = new ProcessTransport(new TransportOptions()
                .setPathToQwenExecutable(executable.toString())
                .setTurnTimeout(new Timeout(5L, TimeUnit.SECONDS))
                .setMessageTimeout(new Timeout(3L, TimeUnit.SECONDS)));
        AtomicBoolean inputClosed = new AtomicBoolean();
        AtomicBoolean resultConsumed = new AtomicBoolean();
        try {
            Session session = new Session(transport);
            // Characterize the existing Runnable-wait limitation using the real process read loop.
            // 実際のプロセス読み取りループで、Runnable の完了待ちに関する既存の制限を確かめる。
            assertDoesNotThrow(() -> session.sendPrompt("test", new SessionEventSimpleConsumers() {
                @Override
                public CLIControlResponse<? extends ControlResponsePayload> onControlRequest(
                        Session currentSession, CLIControlRequest<?> request) {
                    try {
                        transport.processInput.close();
                        inputClosed.set(true);
                    } catch (IOException e) {
                        throw new UncheckedIOException(e);
                    }
                    return null;
                }

                @Override
                public void onResultMessage(Session currentSession, SDKResultMessage resultMessage) {
                    resultConsumed.set(true);
                }
            }));
            assertTrue(inputClosed.get());
            assertFalse(resultConsumed.get());
            assertFalse(transport.isReading());
        } finally {
            transport.close();
        }
    }

    // 【補足】Windows 専用。.cmd ラッパーではないネイティブ実行ファイル（where.exe）を起動・終了できることを確認する。
    @Test
    @EnabledOnOs(OS.WINDOWS)
    void shouldStartAndCloseNativeWindowsProcess() throws IOException {
        TransportOptions transportOptions = new TransportOptions()
                .setPathToQwenExecutable("where.exe");
        Transport transport = new ProcessTransport(transportOptions);
        transport.close();
    }

    // 【補足】以下 3 つは実 CLI を使う統合テスト（アサーションは少なく、主に手動確認用のログ出力）。
    // inputWaitForOneLine: 1 行送って応答 1 行を待つ。initialize 制御要求の往復に使う。
    @Test
    @Tag("integration")
    void shouldInputWaitForOneLineSuccessfully() throws IOException, ExecutionException, InterruptedException, TimeoutException {
        TransportOptions transportOptions = new TransportOptions();
        Transport transport = new ProcessTransport(transportOptions);

        String message = "{\"type\": \"control_request\", \"request_id\": \"1\", \"request\": {\"subtype\": \"initialize\"} }";
        System.out.println(transport.inputWaitForOneLine(message));
    }

    // 【補足】initialize 要求を送り、応答 JSON を CLIControlResponse<CLIControlInitializeResponse> に
    // デシリアライズできることを確認する。TypeReference はジェネリクスの型情報を実行時に渡すための fastjson2 の仕組み。
    @Test
    @Tag("integration")
    void shouldInitializeSuccessfully() throws IOException, ExecutionException, InterruptedException, TimeoutException {
        Transport transport = new ProcessTransport();

        String message = CLIControlRequest.create(new CLIControlInitializeRequest()).toString();
        String responseMsg = transport.inputWaitForOneLine(message);
        logger.info("responseMsg: {}", responseMsg);
        CLIControlResponse<CLIControlInitializeResponse> response = JSON.parseObject(responseMsg,
                new TypeReference<CLIControlResponse<CLIControlInitializeResponse>>() {});
        logger.info("response: {}", response);
    }

    // 【補足】同じセッション ID で複数ターンの会話を送り、それぞれ type="result" の行（1 ターン終了の合図）が
    // 来るまで出力を読み続ける（inputWaitForMultiLine）。途中で別セッション ID や再 initialize も試し、
    // 1 つのプロセスで会話を続けられることを確認する。
    @Test
    @Tag("integration")
    void shouldSdkMessageSuccessfully() throws IOException, ExecutionException, InterruptedException, TimeoutException {
        Transport transport = new ProcessTransport();
        String message = CLIControlRequest.create(new CLIControlInitializeRequest()).toString();
        transport.inputWaitForOneLine(message);

        String sessionId = "session-" + UUID.randomUUID().toString();
        String userMessage = new SDKUserMessage().setSessionId(sessionId).setContent("hello world").toString();
        transport.inputWaitForMultiLine(userMessage, line -> {
            return "result".equals(JSON.parseObject(line).getString("type"));
        });

        String userMessage2 = new SDKUserMessage().setSessionId(sessionId).setContent("Please respond in Chinese").toString();
        transport.inputWaitForMultiLine(userMessage2, line -> {
            return "result".equals(JSON.parseObject(line).getString("type"));
        });


        String userMessage3 = new SDKUserMessage().setSessionId(sessionId).setContent("How many files are there in the current workspace").toString();
        transport.inputWaitForMultiLine(userMessage3, line -> {
            return "result".equals(JSON.parseObject(line).getString("type"));
        });

        String userMessage4 = new SDKUserMessage().setSessionId("session-sec" + UUID.randomUUID()).setContent("How many XML files are there").toString();
        transport.inputWaitForMultiLine(userMessage4, line -> {
            return "result".equals(JSON.parseObject(line).getString("type"));
        });

        transport.inputWaitForOneLine(CLIControlRequest.create(new CLIControlInitializeRequest()).toString());
        transport.inputWaitForMultiLine(new SDKUserMessage().setContent("您好").toString(),
                line -> "result".equals(JSON.parseObject(line).getString("type")));
    }

    // 【補足】CUSTOM_ENV_NAME の値を 1 行出力するだけの偽 CLI スクリプトを一時ディレクトリに作り、実行権限を付けて返す。
    private Path createEnvPrinter() throws IOException {
        boolean isWindows = System.getProperty("os.name").toLowerCase().contains("win");
        Path executable = tempDir.resolve(isWindows ? "print-env.cmd" : "print-env.sh");
        String script = isWindows
                ? "@echo off\r\necho %" + CUSTOM_ENV_NAME + "%\r\n"
                : "#!/bin/sh\nprintf '%s\\n' \"$" + CUSTOM_ENV_NAME + "\"\n";
        Files.write(executable, script.getBytes(StandardCharsets.UTF_8));
        executable.toFile().setExecutable(true);
        return executable;
    }

}
