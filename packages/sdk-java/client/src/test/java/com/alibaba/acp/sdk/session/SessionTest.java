package com.alibaba.acp.sdk.session;

import java.io.IOException;
import java.util.Collections;
import java.util.Optional;

import com.alibaba.acp.sdk.AcpClient;
import com.alibaba.acp.sdk.protocol.domain.client.ClientCapabilities;
import com.alibaba.acp.sdk.protocol.domain.client.ClientCapabilities.FileSystemCapability;
import com.alibaba.acp.sdk.protocol.domain.content.block.TextContent;
import com.alibaba.acp.sdk.protocol.domain.permission.PermissionOption;
import com.alibaba.acp.sdk.protocol.domain.permission.RequestPermissionOutcome;
import com.alibaba.acp.sdk.protocol.domain.session.update.AgentMessageChunkSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.AvailableCommandsUpdateSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.CurrentModeUpdateSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.PlanSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.ToolCallSessionUpdate;
import com.alibaba.acp.sdk.protocol.domain.session.update.ToolCallUpdateSessionUpdate;
import com.alibaba.acp.sdk.session.event.consumer.ContentEventSimpleConsumer;
import com.alibaba.acp.sdk.session.event.consumer.FileEventSimpleConsumer;
import com.alibaba.acp.sdk.utils.AgentInitializeException;
import com.alibaba.acp.sdk.protocol.agent.request.RequestPermissionRequest;
import com.alibaba.acp.sdk.protocol.agent.request.RequestPermissionRequest.RequestPermissionRequestParams;
import com.alibaba.acp.sdk.protocol.client.request.InitializeRequest.InitializeRequestParams;
import com.alibaba.acp.sdk.protocol.client.request.NewSessionRequest.NewSessionRequestParams;
import com.alibaba.acp.sdk.protocol.client.response.RequestPermissionResponse.RequestPermissionResponseResult;
import com.alibaba.acp.sdk.protocol.domain.permission.PermissionOutcomeKind;
import com.alibaba.acp.sdk.protocol.jsonrpc.MethodMessage;
import com.alibaba.acp.sdk.session.event.consumer.AgentEventConsumer;
import com.alibaba.acp.sdk.session.event.consumer.PermissionEventConsumer;
import com.alibaba.acp.sdk.session.event.consumer.exception.EventConsumeException;
import com.alibaba.acp.sdk.session.exception.SessionNewException;
import com.alibaba.acp.sdk.transport.Transport;
import com.alibaba.acp.sdk.transport.process.ProcessTransport;
import com.alibaba.acp.sdk.transport.process.ProcessTransportOptions;
import com.alibaba.acp.sdk.utils.Timeout;

import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import static com.alibaba.acp.sdk.protocol.domain.permission.PermissionOptionKind.ALLOW_ALWAYS;

// 【補足】このファイルの役割: Java 版 ACP（Agent Client Protocol）SDK の AcpClient / Session を、
// 実際の `qwen --acp` 子プロセスに接続して動かす結合テスト（手動確認用のサンプルに近い）。
// ProcessTransport が qwen を子プロセスとして起動し、標準入出力上の JSON-RPC で通信する。
// @Tag("integration") が付いているので、通常のユニットテスト実行からは除外される想定
// （PATH 上に qwen コマンドと有効な認証設定が必要なため）。アサーションは無く、ログで挙動を確認する。
@Tag("integration")
class SessionTest {
    private static final Logger logger = LoggerFactory.getLogger(SessionTest.class);
    // 【補足】AcpClient.sendPrompt() の最小例。プロンプト「你是谁」（あなたは誰？）を送り、エージェントから届く
    // セッション更新（応答テキストの断片、利用可能コマンド、モード変更、計画、ツール呼び出しとその更新）を
    // ContentEventSimpleConsumer の各コールバックで受け取ってログに出す。-y は全ツール自動承認。
    // finally で close() し、子プロセスを確実に終了させる。
    @Test
    public void testSession() throws AgentInitializeException, SessionNewException, IOException {
        AcpClient acpClient = new AcpClient(new ProcessTransport(new ProcessTransportOptions().setCommandArgs(new String[] {"qwen", "--acp", "-y"})));
        try {
            acpClient.sendPrompt(Collections.singletonList(new TextContent("你是谁")), new AgentEventConsumer().setContentEventConsumer(new ContentEventSimpleConsumer(){
                @Override
                public void onAgentMessageChunkSessionUpdate(AgentMessageChunkSessionUpdate sessionUpdate) {
                    logger.info(sessionUpdate.toString());
                }

                @Override
                public void onAvailableCommandsUpdateSessionUpdate(AvailableCommandsUpdateSessionUpdate sessionUpdate) {
                    logger.info(sessionUpdate.toString());
                }

                @Override
                public void onCurrentModeUpdateSessionUpdate(CurrentModeUpdateSessionUpdate sessionUpdate) {
                    logger.info(sessionUpdate.toString());
                }

                @Override
                public void onPlanSessionUpdate(PlanSessionUpdate sessionUpdate) {
                    logger.info(sessionUpdate.toString());
                }

                @Override
                public void onToolCallUpdateSessionUpdate(ToolCallUpdateSessionUpdate sessionUpdate) {
                    logger.info(sessionUpdate.toString());
                }

                @Override
                public void onToolCallSessionUpdate(ToolCallSessionUpdate sessionUpdate) {
                    logger.info(sessionUpdate.toString());
                }
            }));
        } finally {
            acpClient.close();
        }
    }

    // 【補足】initialize 時にクライアントの能力（ClientCapabilities: 端末利用可、ファイルの読み書き可）を宣言し、
    // newSession() で明示的にセッションを作ってからプロンプトを送る例。イベント処理は既定の AgentEventConsumer に任せる。
    @Test
    void test() throws SessionNewException, AgentInitializeException, IOException {
        Transport transport = new ProcessTransport(
                new ProcessTransportOptions().setCommandArgs(new String[] {"qwen", "--acp", "-y"}));
        AcpClient acpClient = new AcpClient(transport, new InitializeRequestParams().setClientCapabilities(
                new ClientCapabilities()
                        .setTerminal(true)
                        .setFs(new FileSystemCapability().setReadTextFile(true).setWriteTextFile(true))));
        Session session = acpClient.newSession(new NewSessionRequestParams());
        session.sendPrompt(Collections.singletonList(new TextContent("你是谁")), new AgentEventConsumer());
    }

    // 【補足】権限確認の例。-y を付けないので、ファイル作成（「创建一个test.touch文件」= test.touch ファイルを作って）の際に
    // エージェントから権限要求（session/request_permission）が届く。PermissionEventConsumer で
    // 提示された選択肢の中から ALLOW_ALWAYS（常に許可）を探して選び、無ければ optionId は null になる。
    // 応答のタイムアウトは 60 秒。ファイル読み書き要求は FileEventSimpleConsumer がローカルで処理する。
    @Test
    void testPermission() throws AgentInitializeException, SessionNewException, IOException {
        Transport transport = new ProcessTransport(
                new ProcessTransportOptions().setCommandArgs(new String[] {"qwen", "--acp"}));
        AcpClient acpClient = new AcpClient(transport, new InitializeRequestParams().setClientCapabilities(
                new ClientCapabilities()
                        .setTerminal(false)
                        .setFs(new FileSystemCapability(true, true))));
        Session session = acpClient.newSession(new NewSessionRequestParams());
        session.sendPrompt(Collections.singletonList(new TextContent("创建一个test.touch文件"))
                , new AgentEventConsumer().setFileEventConsumer(new FileEventSimpleConsumer()).setPermissionEventConsumer(new PermissionEventConsumer() {
                    @Override
                    public RequestPermissionResponseResult onRequestPermissionRequest(RequestPermissionRequest request) throws EventConsumeException {
                        return new RequestPermissionResponseResult(new RequestPermissionOutcome().
                                setOptionId(Optional.of(request)
                                        .map(MethodMessage::getParams)
                                        .map(RequestPermissionRequestParams::getOptions)
                                        .flatMap(options -> options.stream()
                                                .filter(option -> ALLOW_ALWAYS.equals(option.getKind()))
                                                .findFirst())
                                        .map(PermissionOption::getOptionId).orElse(null))
                                .setOutcome(PermissionOutcomeKind.SELECTED));
                    }

                    @Override
                    public Timeout onRequestPermissionRequestTimeout(RequestPermissionRequest request) {
                        return Timeout.TIMEOUT_60_SECONDS;
                    }
                }));
    }
}
