package com.alibaba.qwen.code.cli;

import java.util.ArrayList;
import java.util.List;

import com.alibaba.fastjson2.JSON;
import com.alibaba.qwen.code.cli.protocol.data.AssistantUsage;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.TextAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ThinkingAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ToolResultAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ToolUseAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.behavior.Behavior.Operation;
import com.alibaba.qwen.code.cli.session.Session;
import com.alibaba.qwen.code.cli.session.event.consumers.AssistantContentConsumers;
import com.alibaba.qwen.code.cli.session.event.consumers.AssistantContentSimpleConsumers;
import com.alibaba.qwen.code.cli.session.event.consumers.SessionEventSimpleConsumers;
import com.alibaba.qwen.code.cli.transport.Transport;
import com.alibaba.qwen.code.cli.transport.TransportOptions;
import com.alibaba.qwen.code.cli.transport.process.ProcessTransport;
import com.alibaba.qwen.code.cli.utils.MyConcurrentUtils;
import com.alibaba.qwen.code.cli.utils.Timeout;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Main entry point for interacting with the Qwen Code CLI. Provides static methods for simple queries and session management.
 *
 *
 * 日本語
 * Qwen Code CLI を Java から利用するための窓口。単発の問い合わせやセッション管理用の静的メソッドを提供する。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class QwenCodeCli {
    private static final Logger log = LoggerFactory.getLogger(QwenCodeCli.class);

    /**
     * Sends a simple query to the Qwen Code CLI and returns a list of responses.
     *
     *
     * 日本語
     * Qwen Code CLI に問い合わせを送り、応答の一覧を返す。
     * @param prompt The input prompt to send to the CLI
     *
     * CLI に送るプロンプト
     * @return A list of strings representing the CLI's responses
     *
     * CLI の応答を表す文字列の一覧
     */
    public static List<String> simpleQuery(String prompt) {
        return simpleQuery(prompt, new TransportOptions());
    }

    /**
     * Sends a simple query with custom transport options.
     *
     *
     * 日本語
     * 指定の通信オプションで問い合わせを送る。
     * @param prompt The input prompt to send to the CLI
     *
     * CLI に送るプロンプト
     * @param transportOptions Configuration options for the transport layer
     *
     * トランスポートの設定
     * @return A list of strings representing the CLI's responses
     *
     * CLI の応答を表す文字列の一覧
     */
    public static List<String> simpleQuery(String prompt, TransportOptions transportOptions) {
        final List<String> response = new ArrayList<>();
        MyConcurrentUtils.runAndWait(() -> simpleQuery(prompt, transportOptions, new AssistantContentSimpleConsumers() {
            @Override
            public void onText(Session session, TextAssistantContent textAssistantContent) {
                response.add(textAssistantContent.getText());
            }

            @Override
            public void onThinking(Session session, ThinkingAssistantContent thinkingAssistantContent) {
                response.add(thinkingAssistantContent.getThinking());
            }

            @Override
            public void onToolUse(Session session, ToolUseAssistantContent toolUseAssistantContent) {
                response.add(JSON.toJSONString(toolUseAssistantContent.getContentOfAssistant()));
            }

            @Override
            public void onToolResult(Session session, ToolResultAssistantContent toolResultAssistantContent) {
                response.add(JSON.toJSONString(toolResultAssistantContent));
            }

            public void onOtherContent(Session session, AssistantContent<?> other) {
                response.add(JSON.toJSONString(other.getContentOfAssistant()));
            }

            @Override
            public void onUsage(Session session, AssistantUsage assistantUsage) {
                log.info("received usage {} of message {}", assistantUsage.getUsage(), assistantUsage.getMessageId());
            }
        }.setDefaultPermissionOperation(Operation.allow)), Timeout.TIMEOUT_30_MINUTES);
        return response;
    }

    /**
     * Sends a query with custom content consumers.
     *
     *
     * 日本語
     * コンテンツの受信処理を指定して問い合わせを送る。
     * @param prompt The input prompt to send to the CLI
     *
     * CLI に送るプロンプト
     * @param transportOptions Configuration options for the transport layer
     *
     * トランスポートの設定
     * @param assistantContentConsumers Consumers for handling different types of assistant content
     *
     * アシスタントの出力を種類ごとに処理するハンドラー
     */
    public static void simpleQuery(String prompt, TransportOptions transportOptions, AssistantContentConsumers assistantContentConsumers) {
        Session session = newSession(transportOptions);
        try {
            session.sendPrompt(prompt, new SessionEventSimpleConsumers()
                    .setAssistantContentConsumer(assistantContentConsumers));
        } catch (Exception e) {
            throw new RuntimeException("sendPrompt error!", e);
        } finally {
            try {
                session.close();
            } catch (Exception e) {
                log.error("close session error!", e);
            }
        }
    }

    /**
     * Creates a new session with default transport options.
     *
     *
     * 日本語
     * 既定の通信オプションでセッションを作成する。
     * @return A new Session instance
     *
     * 新しい Session インスタンス
     */
    public static Session newSession() {
        return newSession(new TransportOptions());
    }

    /**
     * Creates a new session with custom transport options.
     *
     *
     * 日本語
     * 指定の通信オプションでセッションを作成する。
     * @param transportOptions Configuration options for the transport layer
     *
     * トランスポートの設定
     * @return A new Session instance
     *
     * 新しい Session インスタンス
     */
    public static Session newSession(TransportOptions transportOptions) {
        Transport transport;
        try {
            transport = new ProcessTransport(transportOptions);
        } catch (Exception e) {
            throw new RuntimeException("initialized ProcessTransport error!", e);
        }

        Session session;
        try {
            session = new Session(transport);
        } catch (Exception e) {
            throw new RuntimeException("initialized Session error!", e);
        }
        return session;
    }
}
