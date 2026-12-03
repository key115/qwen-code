package com.alibaba.acp.sdk.protocol.domain.permission;

import com.alibaba.fastjson2.annotation.JSONField;

// 【補足】このファイルの役割: 権限確認の結果の種類（RequestPermissionResponse の outcome で使う）。
// SELECTED なら選んだ選択肢（PermissionOptionKind に対応する optionId）が併せて返る。
// CANCELLED はプロンプト自体が取り消された（例: session/cancel 後）ことを表す。
public enum PermissionOutcomeKind {
    // SELECTED: ユーザーが選択肢のいずれかを選んだ。
    @JSONField(name = "selected", label = "The user selected an option.")
    SELECTED,
    // CANCELLED: ユーザーが確認プロンプトを取り消した。
    @JSONField(name = "cancelled", label = "The user cancelled the prompt.")
    CANCELLED
}
