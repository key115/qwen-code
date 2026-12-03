package com.alibaba.qwen.code.managedagent.repository;

import java.util.List;

// 【補足】このファイルの役割: 「Hosted 後処理の負債（cleanup debt）」＝ Harness が異常終了したために
// 解放確認が済んでいない Runtime リソースの一覧を読むストアの契約。
// 通常は Harness 自身が解放を再試行するが、Harness の世代が死ぬと誰も後処理をしなくなるため、
// control-plane の HostedCleanupRetryCoordinator が定期的に findOwed() で走査して後処理専用の読み込みを行う。
// 実装は persistence の JdbcHostedCleanupDebtStore（ma_resource_ref の HOSTED_CLEANUP 行が永続的な記録）。
// アクティブなターンがあるセッションは、そのターンが後処理を担当しているので対象外になる。
public interface HostedCleanupDebtStore {
    // 【補足】負債 1 件。ownerKey は記録行の所有者キー（カーソルにも使う）、promptId は解放確認が必要なターン（プロンプト）の ID。
    public record CleanupDebt(String tenantId, String workspaceId, String sessionId,
            String ownerKey, String promptId) {
    }

    /**
     * One advancing page. {@code nextCreate}/{@code nextOwnerKey} name the last
     * raw row read (valid or not) so the next call resumes after it;
     * {@code exhausted} is true when the query returned fewer rows than the
     * limit, meaning the cursor has reached the end and should wrap.
     *
     * 日本語
     * 前へ進むページ 1 つ分。{@code nextCreate}/{@code nextOwnerKey} は最後に読んだ生の行（有効かどうかを問わない）を
     * 指し、次の呼び出しはその続きから再開する。{@code exhausted} はクエリの返した行数が limit 未満だったときに true で、
     * カーソルが末尾に達したので先頭へ戻すべきことを意味する。
     * 【補足】読めない行もカーソルを進めるので、処理できない行が先頭に溜まっても後ろの負債の処理が止まらない。
     */
    public record ScanPage(List<CleanupDebt> debts, long nextCreate, String nextOwnerKey,
            boolean exhausted) {
    }

    // 【補足】(afterCreate, afterOwnerKey) より後の負債を、作成時刻・所有者キー順で最大 limit 行分読む（キーセット方式のページング）。
    ScanPage findOwed(int limit, long afterCreate, String afterOwnerKey);
}
