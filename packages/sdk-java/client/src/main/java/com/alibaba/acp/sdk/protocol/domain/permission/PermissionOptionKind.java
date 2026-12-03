package com.alibaba.acp.sdk.protocol.domain.permission;

import com.alibaba.fastjson2.annotation.JSONField;

// 【補足】このファイルの役割: 権限確認（session/request_permission）でユーザーに提示する選択肢の種類。
// @JSONField(name = ...) は JSON 上の文字列値（"allow_once" など）と enum 定数の対応付け。
// label は説明文（コード上の値で、ここでは各定数の上に日本語訳を書く）。
// "always" 系はエージェント側がその選択を記憶し、次回から同種の操作で確認を省略する想定。
public enum PermissionOptionKind {
    // ALLOW_ONCE: 今回の操作だけ許可する。
    @JSONField(name = "allow_once", label = "Allow this operation only this time.")
    ALLOW_ONCE,

    // ALLOW_ALWAYS: この操作を許可し、選択を記憶する。
    @JSONField(name = "allow_always", label = "Allow this operation and remember the choice.")
    ALLOW_ALWAYS,

    // REJECT_ONCE: 今回の操作だけ拒否する。
    @JSONField(name = "reject_once", label = "Reject this operation only this time.")
    REJECT_ONCE,

    // REJECT_ALWAYS: この操作を拒否し、選択を記憶する。
    @JSONField(name = "reject_always", label = "Reject this operation and remember the choice.")
    REJECT_ALWAYS;
}
