package com.alibaba.acp.sdk.session.event.consumer;

/**
 * Agent Event Consumer Container
 *
 * This class serves as a container for various event consumers that handle different types of events
 * received from the AI agent during a session, such as content updates, file operations, terminal commands, etc.
 *
 *
 * 日本語
 * エージェントのイベントハンドラーをまとめるクラス。
 *
 * セッション中に AI エージェントから届くコンテンツの更新、ファイル操作、端末コマンドなどのイベントを、種類ごとのハンドラーで受け取る。
 * @author SkyFire
 * @version 0.0.1
 */
public class AgentEventConsumer {
    private ContentEventConsumer contentEventConsumer;
    private FileEventConsumer fileEventConsumer;
    private TerminalEventConsumer terminalEventConsumer;
    private PermissionEventConsumer permissionEventConsumer;
    private PromptEndEventConsumer promptEndEventConsumer;

    /**
     * Gets the content event consumer
     *
     *
     * 日本語
     * コンテンツ関連のイベントを処理するハンドラーを取得する。
     * @return ContentEventConsumer instance for handling content-related events
     *
     * コンテンツのイベントを処理する ContentEventConsumer
     */
    public ContentEventConsumer getContentEventConsumer() {
        return contentEventConsumer;
    }

    /**
     * Sets the content event consumer
     *
     *
     * 日本語
     * コンテンツ関連のイベントを処理するハンドラーを設定する。
     * @param contentEventConsumer ContentEventConsumer instance for handling content-related events
     *
     * コンテンツのイベントを処理する ContentEventConsumer
     * @return Current instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public AgentEventConsumer setContentEventConsumer(ContentEventConsumer contentEventConsumer) {
        this.contentEventConsumer = contentEventConsumer;
        return this;
    }

    /**
     * Gets the file event consumer
     *
     *
     * 日本語
     * ファイル関連のイベントを処理するハンドラーを取得する。
     * @return FileEventConsumer instance for handling file-related events
     *
     * ファイルのイベントを処理する FileEventConsumer
     */
    public FileEventConsumer getFileEventConsumer() {
        return fileEventConsumer;
    }

    /**
     * Sets the file event consumer
     *
     *
     * 日本語
     * ファイル関連のイベントを処理するハンドラーを設定する。
     * @param fileEventConsumer FileEventConsumer instance for handling file-related events
     *
     * ファイルのイベントを処理する FileEventConsumer
     * @return Current instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public AgentEventConsumer setFileEventConsumer(FileEventConsumer fileEventConsumer) {
        this.fileEventConsumer = fileEventConsumer;
        return this;
    }

    /**
     * Gets the terminal event consumer
     *
     *
     * 日本語
     * 端末関連のイベントを処理するハンドラーを取得する。
     * @return TerminalEventConsumer instance for handling terminal-related events
     *
     * 端末のイベントを処理する TerminalEventConsumer
     */
    public TerminalEventConsumer getTerminalEventConsumer() {
        return terminalEventConsumer;
    }

    /**
     * Sets the terminal event consumer
     *
     *
     * 日本語
     * 端末関連のイベントを処理するハンドラーを設定する。
     * @param terminalEventConsumer TerminalEventConsumer instance for handling terminal-related events
     *
     * 端末のイベントを処理する TerminalEventConsumer
     * @return Current instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public AgentEventConsumer setTerminalEventConsumer(TerminalEventConsumer terminalEventConsumer) {
        this.terminalEventConsumer = terminalEventConsumer;
        return this;
    }

    /**
     * Gets the permission event consumer
     *
     *
     * 日本語
     * 権限関連のイベントを処理するハンドラーを取得する。
     * @return PermissionEventConsumer instance for handling permission-related events
     *
     * 権限のイベントを処理する PermissionEventConsumer
     */
    public PermissionEventConsumer getPermissionEventConsumer() {
        return permissionEventConsumer;
    }

    /**
     * Sets the permission event consumer
     *
     *
     * 日本語
     * 権限関連のイベントを処理するハンドラーを設定する。
     * @param permissionEventConsumer PermissionEventConsumer instance for handling permission-related events
     *
     * 権限のイベントを処理する PermissionEventConsumer
     * @return Current instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public AgentEventConsumer setPermissionEventConsumer(PermissionEventConsumer permissionEventConsumer) {
        this.permissionEventConsumer = permissionEventConsumer;
        return this;
    }

    /**
     * Gets the prompt end event consumer
     *
     *
     * 日本語
     * プロンプト完了イベントを処理するハンドラーを取得する。
     * @return PromptEndEventConsumer instance for handling prompt completion events
     *
     * プロンプト完了のイベントを処理する PromptEndEventConsumer
     */
    public PromptEndEventConsumer getPromptEndEventConsumer() {
        return promptEndEventConsumer;
    }

    /**
     * Sets the prompt end event consumer
     *
     *
     * 日本語
     * プロンプト完了イベントを処理するハンドラーを設定する。
     * @param promptEndEventConsumer PromptEndEventConsumer instance for handling prompt completion events
     *
     * プロンプト完了のイベントを処理する PromptEndEventConsumer
     * @return Current instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public AgentEventConsumer setPromptEndEventConsumer(PromptEndEventConsumer promptEndEventConsumer) {
        this.promptEndEventConsumer = promptEndEventConsumer;
        return this;
    }
}
