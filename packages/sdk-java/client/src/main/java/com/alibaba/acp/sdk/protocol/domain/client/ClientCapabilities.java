package com.alibaba.acp.sdk.protocol.domain.client;

import com.alibaba.acp.sdk.protocol.jsonrpc.Meta;

/**
 * Client Capabilities Class
 *
 * Describes functional capabilities supported by the client, such as file system operations and terminal functionality.
 *
 * 日本語
 * クライアントの対応機能。
 *
 * ファイルシステム操作や端末など、クライアント側が提供する機能を示す。
 */
public class ClientCapabilities extends Meta {
    private FileSystemCapability fs = new FileSystemCapability();
    private boolean terminal;

    /**
     * Gets the file system capability
     *
     *
     * 日本語
     * 対応するファイルシステム機能を取得する。
     * @return File system capability object
     *
     * 対応するファイルシステム機能
     */
    public FileSystemCapability getFs() {
        return fs;
    }

    /**
     * Sets the file system capability
     *
     *
     * 日本語
     * 対応するファイルシステム機能を設定する。
     * @param fs File system capability object
     *
     * 対応するファイルシステム機能
     * @return Current object instance, facilitating method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public ClientCapabilities setFs(FileSystemCapability fs) {
        this.fs = fs;
        return this;
    }

    /**
     * Checks if terminal functionality is supported
     *
     *
     * 日本語
     * 端末機能に対応しているかを調べる。
     * @return True if terminal functionality is supported, false otherwise
     *
     * 端末機能に対応していれば true、それ以外は false
     */
    public boolean getTerminal() {
        return terminal;
    }

    /**
     * Sets terminal functionality support
     *
     *
     * 日本語
     * 端末機能に対応するかどうかを設定する。
     * @param terminal Whether terminal functionality is supported
     *
     * 端末機能に対応するかどうか
     * @return Current object instance, facilitating method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public ClientCapabilities setTerminal(Boolean terminal) {
        this.terminal = terminal;
        return this;
    }

    /**
     * File System Capability Class
     *
     * Describes the client's support capabilities for file system operations, such as reading and writing text files.
     *
     * 日本語
     * ファイルシステムの対応機能。
     *
     * テキストファイルの読み書きなど、クライアントが対応する操作を示す。
     */
    public static class FileSystemCapability extends Meta {
        private boolean readTextFile;
        private boolean writeTextFile;

        /**
         * Default constructor
         *
         * 日本語
         * 既定のコンストラクター。
         */
        public FileSystemCapability() {
        }

        /**
         * Constructs a file system capability object with specified parameters
         *
         *
         * 日本語
         * 指定のパラメーターでファイルシステムの対応機能を表すオブジェクトを作成する。
         * @param readTextFile Whether reading text files is supported
         *
         * テキストファイルの読み取りに対応するかどうか
         * @param writeTextFile Whether writing text files is supported
         *
         * テキストファイルの書き込みに対応するかどうか
         */
        public FileSystemCapability(boolean readTextFile, boolean writeTextFile) {
            this.readTextFile = readTextFile;
            this.writeTextFile = writeTextFile;
        }

        /**
         * Checks if reading text files is supported
         *
         *
         * 日本語
         * テキストファイルの読み取りに対応しているかを調べる。
         * @return True if reading text files is supported, false otherwise
         *
         * テキストファイルの読み取りに対応していれば true、それ以外は false
         */
        public boolean getReadTextFile() {
            return readTextFile;
        }

        /**
         * Sets reading text files support
         *
         *
         * 日本語
         * テキストファイルの読み取りに対応するかどうかを設定する。
         * @param readTextFile Whether reading text files is supported
         *
         * テキストファイルの読み取りに対応するかどうか
         * @return Current object instance, facilitating method chaining
         *
         * 続けてメソッドを呼び出せるよう、このインスタンスを返す
         */
        public FileSystemCapability setReadTextFile(boolean readTextFile) {
            this.readTextFile = readTextFile;
            return this;
        }

        /**
         * Checks if writing text files is supported
         *
         *
         * 日本語
         * テキストファイルの書き込みに対応しているかを調べる。
         * @return True if writing text files is supported, false otherwise
         *
         * テキストファイルの書き込みに対応していれば true、それ以外は false
         */
        public boolean getWriteTextFile() {
            return writeTextFile;
        }

        /**
         * Sets writing text files support
         *
         *
         * 日本語
         * テキストファイルの書き込みに対応するかどうかを設定する。
         * @param writeTextFile Whether writing text files is supported
         *
         * テキストファイルの書き込みに対応するかどうか
         * @return Current object instance, facilitating method chaining
         *
         * 続けてメソッドを呼び出せるよう、このインスタンスを返す
         */
        public FileSystemCapability setWriteTextFile(boolean writeTextFile) {
            this.writeTextFile = writeTextFile;
            return this;
        }
    }
}
