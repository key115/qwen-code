package com.alibaba.qwen.code.cli.transport;

import java.util.List;
import java.util.Map;

import com.alibaba.qwen.code.cli.protocol.data.PermissionMode;
import com.alibaba.qwen.code.cli.utils.Timeout;

/**
 * Configuration options for the transport layer.
 *
 *
 * 日本語
 * トランスポートの設定。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class TransportOptions implements Cloneable {
    /**
     * Path to the Qwen executable.
     *
     * 日本語
     * Qwen 実行ファイルのパス。
     */
    private String pathToQwenExecutable;
    /**
     * Current working directory for the CLI process.
     *
     * 日本語
     * CLI プロセスの作業ディレクトリ。
     */
    private String cwd;
    /**
     * Model to use for the session.
     *
     * 日本語
     * セッションで使用するモデル。
     */
    private String model;
    /**
     * Permission mode for the session.
     *
     * 日本語
     * セッションの権限モード。
     */
    private PermissionMode permissionMode;
    /**
     * Environment variables to pass to the CLI process.
     *
     * 日本語
     * CLI プロセスに渡す環境変数。
     */
    private Map<String, String> env;
    /**
     * Maximum number of turns in a session.
     *
     * 日本語
     * セッションの最大ターン数。
     */
    private Integer maxSessionTurns;
    /**
     * List of core tools to enable.
     *
     * 日本語
     * 有効にするコアツールの一覧。
     */
    private List<String> coreTools;
    /**
     * List of tools to exclude.
     *
     * 日本語
     * 除外するツールの一覧。
     */
    private List<String> excludeTools;
    /**
     * List of tools that are allowed.
     *
     * 日本語
     * 使用を許可するツールの一覧。
     */
    private List<String> allowedTools;
    /**
     * Authentication type to use.
     *
     * 日本語
     * 使用する認証方式。
     */
    private String authType;
    /**
     * Whether to include partial messages in responses.
     *
     * 日本語
     * 応答に部分メッセージを含めるかどうか。
     */
    private Boolean includePartialMessages;
    /**
     * Timeout for individual turns.
     *
     * 日本語
     * 各ターンのタイムアウト。
     */
    private Timeout turnTimeout;
    /**
     * Timeout for messages.
     *
     * 日本語
     * メッセージのタイムアウト。
     */
    private Timeout messageTimeout;
    /**
     * Session ID to resume.
     *
     * 日本語
     * 再開するセッションの ID。
     */
    private String resumeSessionId;
    /**
     * Additional options to pass to the CLI.
     *
     * 日本語
     * CLI に渡す追加オプション。
     */
    private List<String> otherOptions;

    /**
     * Gets the path to the Qwen executable.
     *
     *
     * 日本語
     * Qwen 実行ファイルのパスを取得する。
     * @return The path to the Qwen executable
     *
     * Qwen 実行ファイルのパス
     */
    public String getPathToQwenExecutable() {
        return pathToQwenExecutable;
    }

    /**
     * Sets the path to the Qwen executable.
     *
     *
     * 日本語
     * Qwen 実行ファイルのパスを設定する。
     * @param pathToQwenExecutable The path to the Qwen executable
     *
     * Qwen 実行ファイルのパス
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setPathToQwenExecutable(String pathToQwenExecutable) {
        this.pathToQwenExecutable = pathToQwenExecutable;
        return this;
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
    public String getCwd() {
        return cwd;
    }

    /**
     * Sets the current working directory.
     *
     *
     * 日本語
     * 現在の作業ディレクトリを設定する。
     * @param cwd The current working directory
     *
     * 現在の作業ディレクトリ
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setCwd(String cwd) {
        this.cwd = cwd;
        return this;
    }

    /**
     * Gets the model to use.
     *
     *
     * 日本語
     * 使用するモデルを取得する。
     * @return The model name
     *
     * モデル名
     */
    public String getModel() {
        return model;
    }

    /**
     * Sets the model to use.
     *
     *
     * 日本語
     * 使用するモデルを設定する。
     * @param model The model name
     *
     * モデル名
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setModel(String model) {
        this.model = model;
        return this;
    }

    /**
     * Gets the permission mode.
     *
     *
     * 日本語
     * 権限モードを取得する。
     * @return The permission mode
     *
     * 権限モード
     */
    public PermissionMode getPermissionMode() {
        return permissionMode;
    }

    /**
     * Sets the permission mode.
     *
     *
     * 日本語
     * 権限モードを設定する。
     * @param permissionMode The permission mode
     *
     * 権限モード
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setPermissionMode(PermissionMode permissionMode) {
        this.permissionMode = permissionMode;
        return this;
    }

    /**
     * Gets the environment variables.
     *
     *
     * 日本語
     * 環境変数を取得する。
     * @return A map of environment variables
     *
     * 環境変数のマップ
     */
    public Map<String, String> getEnv() {
        return env;
    }

    /**
     * Sets the environment variables.
     *
     *
     * 日本語
     * 環境変数を設定する。
     * @param env A map of environment variables
     *
     * 環境変数のマップ
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setEnv(Map<String, String> env) {
        this.env = env;
        return this;
    }

    /**
     * Gets the maximum number of session turns.
     *
     *
     * 日本語
     * セッションの最大ターン数を取得する。
     * @return The maximum number of session turns
     *
     * セッションの最大ターン数
     */
    public Integer getMaxSessionTurns() {
        return maxSessionTurns;
    }

    /**
     * Sets the maximum number of session turns.
     *
     *
     * 日本語
     * セッションの最大ターン数を設定する。
     * @param maxSessionTurns The maximum number of session turns
     *
     * セッションの最大ターン数
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setMaxSessionTurns(Integer maxSessionTurns) {
        this.maxSessionTurns = maxSessionTurns;
        return this;
    }

    /**
     * Gets the list of core tools.
     *
     *
     * 日本語
     * コアツールの一覧を取得する。
     * @return The list of core tools
     *
     * コアツールの一覧
     */
    public List<String> getCoreTools() {
        return coreTools;
    }

    /**
     * Sets the list of core tools.
     *
     *
     * 日本語
     * コアツールの一覧を設定する。
     * @param coreTools The list of core tools
     *
     * コアツールの一覧
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setCoreTools(List<String> coreTools) {
        this.coreTools = coreTools;
        return this;
    }

    /**
     * Gets the list of excluded tools.
     *
     *
     * 日本語
     * 除外するツールの一覧を取得する。
     * @return The list of excluded tools
     *
     * 除外するツールの一覧
     */
    public List<String> getExcludeTools() {
        return excludeTools;
    }

    /**
     * Sets the list of excluded tools.
     *
     *
     * 日本語
     * 除外するツールの一覧を設定する。
     * @param excludeTools The list of excluded tools
     *
     * 除外するツールの一覧
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setExcludeTools(List<String> excludeTools) {
        this.excludeTools = excludeTools;
        return this;
    }

    /**
     * Gets the list of allowed tools.
     *
     *
     * 日本語
     * 使用を許可するツールの一覧を取得する。
     * @return The list of allowed tools
     *
     * 使用を許可するツールの一覧
     */
    public List<String> getAllowedTools() {
        return allowedTools;
    }

    /**
     * Sets the list of allowed tools.
     *
     *
     * 日本語
     * 使用を許可するツールの一覧を設定する。
     * @param allowedTools The list of allowed tools
     *
     * 使用を許可するツールの一覧
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setAllowedTools(List<String> allowedTools) {
        this.allowedTools = allowedTools;
        return this;
    }

    /**
     * Gets the authentication type.
     *
     *
     * 日本語
     * 認証方式を取得する。
     * @return The authentication type
     *
     * 認証方式
     */
    public String getAuthType() {
        return authType;
    }

    /**
     * Sets the authentication type.
     *
     *
     * 日本語
     * 認証方式を設定する。
     * @param authType The authentication type
     *
     * 認証方式
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setAuthType(String authType) {
        this.authType = authType;
        return this;
    }

    /**
     * Gets whether to include partial messages.
     *
     *
     * 日本語
     * 部分メッセージを含めるかどうかを取得する。
     * @return Whether to include partial messages
     *
     * 部分メッセージを含めるかどうか
     */
    public Boolean getIncludePartialMessages() {
        return includePartialMessages;
    }

    /**
     * Sets whether to include partial messages.
     *
     *
     * 日本語
     * 部分メッセージを含めるかどうかを設定する。
     * @param includePartialMessages Whether to include partial messages
     *
     * 部分メッセージを含めるかどうか
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setIncludePartialMessages(Boolean includePartialMessages) {
        this.includePartialMessages = includePartialMessages;
        return this;
    }

    /**
     * Gets the turn timeout.
     *
     *
     * 日本語
     * ターンのタイムアウトを取得する。
     * @return The turn timeout
     *
     * ターンのタイムアウト
     */
    public Timeout getTurnTimeout() {
        return turnTimeout;
    }

    /**
     * Sets the turn timeout.
     *
     *
     * 日本語
     * ターンのタイムアウトを設定する。
     * @param turnTimeout The turn timeout
     *
     * ターンのタイムアウト
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setTurnTimeout(Timeout turnTimeout) {
        this.turnTimeout = turnTimeout;
        return this;
    }

    /**
     * Gets the message timeout.
     *
     *
     * 日本語
     * メッセージのタイムアウトを取得する。
     * @return The message timeout
     *
     * メッセージのタイムアウト
     */
    public Timeout getMessageTimeout() {
        return messageTimeout;
    }

    /**
     * Sets the message timeout.
     *
     *
     * 日本語
     * メッセージのタイムアウトを設定する。
     * @param messageTimeout The message timeout
     *
     * メッセージのタイムアウト
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setMessageTimeout(Timeout messageTimeout) {
        this.messageTimeout = messageTimeout;
        return this;
    }

    /**
     * Gets the session ID to resume.
     *
     *
     * 日本語
     * 再開するセッションの IDを取得する。
     * @return The session ID to resume
     *
     * 再開するセッションの ID
     */
    public String getResumeSessionId() {
        return resumeSessionId;
    }

    /**
     * Sets the session ID to resume.
     *
     *
     * 日本語
     * 再開するセッションの IDを設定する。
     * @param resumeSessionId The session ID to resume
     *
     * 再開するセッションの ID
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setResumeSessionId(String resumeSessionId) {
        this.resumeSessionId = resumeSessionId;
        return this;
    }

    /**
     * Gets additional options.
     *
     *
     * 日本語
     * 追加オプションを取得する。
     * @return Additional options
     *
     * 追加オプション
     */
    public List<String> getOtherOptions() {
        return otherOptions;
    }

    /**
     * Sets additional options.
     *
     *
     * 日本語
     * 追加オプションを設定する。
     * @param otherOptions Additional options
     *
     * 追加オプション
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public TransportOptions setOtherOptions(List<String> otherOptions) {
        this.otherOptions = otherOptions;
        return this;
    }

    /** {@inheritDoc} */
    @Override
    public TransportOptions clone() {
        try {
            return (TransportOptions) super.clone();
        } catch (CloneNotSupportedException e) {
            throw new AssertionError();
        }
    }
}
