package com.alibaba.qwen.code.cli.transport.process;

import com.alibaba.qwen.code.cli.transport.TransportOptions;
import com.alibaba.qwen.code.cli.utils.Timeout;

import org.apache.commons.lang3.StringUtils;

import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.TimeUnit;

/**
 * Adapter that converts TransportOptions to command-line arguments for the CLI process.
 *
 * 日本語
 * TransportOptions を CLI プロセスのコマンドライン引数に変換するアダプター。
 */
class TransportOptionsAdapter {
    /**
     * The adapted transport options.
     *
     * 日本語
     * CLI に渡せる形式にした通信オプション。
     */
    TransportOptions transportOptions;
    /**
     * Default timeout for turns.
     *
     * 日本語
     * ターンの既定のタイムアウト。
     */
    private static final Timeout DEFAULT_TURN_TIMEOUT = new Timeout(1000 * 60 * 30L, TimeUnit.MILLISECONDS);
    /**
     * Default timeout for messages.
     *
     * 日本語
     * メッセージの既定のタイムアウト。
     */
    private static final Timeout DEFAULT_MESSAGE_TIMEOUT = new Timeout(1000 * 60 * 3L, TimeUnit.MILLISECONDS);

    /**
     * Constructs a new adapter with the specified options.
     *
     *
     * 日本語
     * 指定のオプションでアダプターを作成する。
     * @param userTransportOptions The user's transport options
     *
     * 利用者が指定した通信オプション
     */
    TransportOptionsAdapter(TransportOptions userTransportOptions) {
        transportOptions = addDefaultTransportOptions(userTransportOptions);
    }

    /**
     * Gets the processed transport options.
     *
     *
     * 日本語
     * 処理済みの通信オプションを取得する。
     * @return The processed transport options
     *
     * 処理済みの通信オプション
     */
    TransportOptions getHandledTransportOptions() {
        return transportOptions;
    }

    /**
     * Gets the current working directory.
     *
     *
     * 日本語
     * 現在の作業ディレクトリを取得する。
     * @return The current working directory
     *
     * 現在の作業ディレクトリ
     */
    String getCwd() {
        return transportOptions.getCwd();
    }

    /**
     * Builds command-line arguments from the transport options.
     *
     *
     * 日本語
     * 通信オプションからコマンドライン引数を組み立てる。
     * @return An array of command-line arguments
     *
     * コマンドライン引数の配列
     */
    String[] buildCommandArgs() {
        List<String> args = new ArrayList<>(
                Arrays.asList(transportOptions.getPathToQwenExecutable(), "--input-format", "stream-json", "--output-format",
                        "stream-json", "--channel=SDK"));

        if (StringUtils.isNotBlank(transportOptions.getModel())) {
            args.add("--model");
            args.add(transportOptions.getModel());
        }

        if (transportOptions.getPermissionMode() != null) {
            args.add("--approval-mode");
            args.add(transportOptions.getPermissionMode().getValue());
        }

        if (transportOptions.getMaxSessionTurns() != null) {
            args.add("--max-session-turns");
            args.add(transportOptions.getMaxSessionTurns().toString());
        }

        if (transportOptions.getCoreTools() != null && !transportOptions.getCoreTools().isEmpty()) {
            args.add("--core-tools");
            args.add(String.join(",", transportOptions.getCoreTools()));
        }

        if (transportOptions.getExcludeTools() != null && !transportOptions.getExcludeTools().isEmpty()) {
            args.add("--exclude-tools");
            args.add(String.join(",", transportOptions.getExcludeTools()));
        }

        if (transportOptions.getAllowedTools() != null && !transportOptions.getAllowedTools().isEmpty()) {
            args.add("--allowed-tools");
            args.add(String.join(",", transportOptions.getAllowedTools()));
        }

        if (StringUtils.isNotBlank(transportOptions.getAuthType())) {
            args.add("--auth-type");
            args.add(transportOptions.getAuthType());
        }

        if (transportOptions.getIncludePartialMessages() != null && transportOptions.getIncludePartialMessages()) {
            args.add("--include-partial-messages");
        }

        if (StringUtils.isNotBlank(transportOptions.getResumeSessionId())) {
            args.add("--resume");
            args.add(transportOptions.getResumeSessionId());
        }

        if (transportOptions.getOtherOptions() != null) {
            args.addAll(transportOptions.getOtherOptions());
        }
        return args.toArray(new String[] {});
    }

    /**
     * Adds default values to the user's transport options.
     *
     *
     * 日本語
     * 利用者が指定した通信オプションに既定値を補う。
     * @param userTransportOptions The user's transport options
     *
     * 利用者が指定した通信オプション
     * @return The options with defaults added
     *
     * 既定値を補ったオプション
     */
    private TransportOptions addDefaultTransportOptions(TransportOptions userTransportOptions) {
        TransportOptions transportOptions = Optional.ofNullable(userTransportOptions)
                .map(TransportOptions::clone)
                .orElse(new TransportOptions());

        if (StringUtils.isBlank(transportOptions.getPathToQwenExecutable())) {
            transportOptions.setPathToQwenExecutable("qwen");
        }

        if (StringUtils.isBlank(transportOptions.getCwd())) {
            transportOptions.setCwd(new File("").getAbsolutePath());
        }

        Map<String, String> env = new HashMap<>(System.getenv());
        Optional.ofNullable(transportOptions.getEnv()).ifPresent(env::putAll);
        transportOptions.setEnv(env);

        if (transportOptions.getTurnTimeout() == null) {
            transportOptions.setTurnTimeout(DEFAULT_TURN_TIMEOUT);
        }

        if (transportOptions.getMessageTimeout() == null) {
            transportOptions.setMessageTimeout(DEFAULT_MESSAGE_TIMEOUT);
        }
        return transportOptions;
    }
}
