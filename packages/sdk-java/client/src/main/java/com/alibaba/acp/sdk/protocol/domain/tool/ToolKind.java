package com.alibaba.acp.sdk.protocol.domain.tool;

import com.alibaba.fastjson2.annotation.JSONField;

// 【補足】このファイルの役割: ツール呼び出しの種類。UI でアイコンを変えたり、権限確認の扱いを分けたりするのに使う。
public enum ToolKind {
    // READ: ファイルやデータを読む。
    @JSONField(name = "read", label = "Reading files or data.")
    READ,

    // EDIT: ファイルや内容を変更する。
    @JSONField(name = "edit", label = "Modifying files or content.")
    EDIT,

    // DELETE: ファイルやデータを削除する。
    @JSONField(name = "delete", label = "Removing files or data.")
    DELETE,

    // MOVE: ファイルを移動・名前変更する。
    @JSONField(name = "move", label = "Moving or renaming files.")
    MOVE,

    // SEARCH: 情報を検索する。
    @JSONField(name = "search", label = "Searching for information.")
    SEARCH,

    // EXECUTE: コマンドやコードを実行する。
    @JSONField(name = "execute", label = "Running commands or code.")
    EXECUTE,

    // THINK: 内部での推論・計画。
    @JSONField(name = "think", label = "Internal reasoning or planning.")
    THINK,

    // FETCH: 外部データを取得する。
    @JSONField(name = "fetch", label = "Retrieving external data.")
    FETCH,

    // SWITCH_MODE: セッションの現在モードを切り替える。
    @JSONField(name = "switch_mode", label = "Switching the current session mode.")
    SWITCH_MODE,

    // OTHER: その他のツール（既定値）。
    @JSONField(name = "other", label = "Other tool types (default).")
    OTHER;
}
