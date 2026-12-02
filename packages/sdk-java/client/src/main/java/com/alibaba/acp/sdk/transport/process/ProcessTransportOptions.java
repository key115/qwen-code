package com.alibaba.acp.sdk.transport.process;

import java.util.function.Consumer;

import com.alibaba.acp.sdk.utils.Timeout;

/**
 * Options for configuring ProcessTransport
 *
 * This class provides configuration options for ProcessTransport, including working directory,
 * command arguments, error handling, and timeouts for different operations.
 *
 *
 * 日本語
 * ProcessTransport の設定。
 *
 * 作業ディレクトリ、コマンド引数、エラー処理、各操作のタイムアウトを指定できる。
 * @author SkyFire
 * @version 0.0.1
 */
public class ProcessTransportOptions {
    private String cwd;
    private String[] commandArgs;
    private Consumer<String> errorHandler;
    private Timeout turnTimeout;
    private Timeout messageTimeout;

    /**
     * Gets the current working directory for the process
     *
     *
     * 日本語
     * プロセスの作業ディレクトリを取得する。
     * @return The current working directory
     *
     * 現在の作業ディレクトリ
     */
    public String getCwd() {
        return cwd;
    }

    /**
     * Sets the current working directory for the process
     *
     *
     * 日本語
     * プロセスの作業ディレクトリを設定する。
     * @param cwd The current working directory
     *
     * 現在の作業ディレクトリ
     * @return Current instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public ProcessTransportOptions setCwd(String cwd) {
        this.cwd = cwd;
        return this;
    }

    /**
     * Gets the command arguments for the process
     *
     *
     * 日本語
     * プロセスに渡すコマンド引数を取得する。
     * @return Array of command arguments
     *
     * コマンド引数の配列
     */
    public String[] getCommandArgs() {
        return commandArgs;
    }

    /**
     * Sets the command arguments for the process
     *
     *
     * 日本語
     * プロセスに渡すコマンド引数を設定する。
     * @param commandArgs Array of command arguments
     *
     * コマンド引数の配列
     * @return Current instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public ProcessTransportOptions setCommandArgs(String[] commandArgs) {
        this.commandArgs = commandArgs;
        return this;
    }

    /**
     * Gets the error handler for processing error messages
     *
     *
     * 日本語
     * エラーメッセージを処理するハンドラーを取得する。
     * @return Consumer for handling error messages
     *
     * エラーメッセージを受け取るハンドラー
     */
    public Consumer<String> getErrorHandler() {
        return errorHandler;
    }

    /**
     * Sets the error handler for processing error messages
     *
     *
     * 日本語
     * エラーメッセージを処理するハンドラーを設定する。
     * @param errorHandler Consumer for handling error messages
     *
     * エラーメッセージを受け取るハンドラー
     * @return Current instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public ProcessTransportOptions setErrorHandler(Consumer<String> errorHandler) {
        this.errorHandler = errorHandler;
        return this;
    }

    /**
     * Gets the timeout for a turn (conversation round)
     *
     *
     * 日本語
     * 1 ターンのタイムアウトを取得する。
     * @return Timeout for a turn
     *
     * 1 ターンのタイムアウト
     */
    public Timeout getTurnTimeout() {
        return turnTimeout;
    }

    /**
     * Sets the timeout for a turn (conversation round)
     *
     *
     * 日本語
     * 1 ターンのタイムアウトを設定する。
     * @param turnTimeout Timeout for a turn
     *
     * 1 ターンのタイムアウト
     * @return Current instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public ProcessTransportOptions setTurnTimeout(Timeout turnTimeout) {
        this.turnTimeout = turnTimeout;
        return this;
    }

    /**
     * Gets the timeout for individual messages
     *
     *
     * 日本語
     * メッセージごとのタイムアウトを取得する。
     * @return Timeout for individual messages
     *
     * メッセージごとのタイムアウト
     */
    public Timeout getMessageTimeout() {
        return messageTimeout;
    }

    /**
     * Sets the timeout for individual messages
     *
     *
     * 日本語
     * メッセージごとのタイムアウトを設定する。
     * @param messageTimeout Timeout for individual messages
     *
     * メッセージごとのタイムアウト
     * @return Current instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public ProcessTransportOptions setMessageTimeout(Timeout messageTimeout) {
        this.messageTimeout = messageTimeout;
        return this;
    }
}
