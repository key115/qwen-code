package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.persistence.IsolatedManagedSchemaMySqlTestDatabase;
import org.junit.jupiter.api.Test;

// 【補足】このファイルの役割: RuntimeExternalWorkspaceDrainTest に定義された検証ロジック
// （static な verify* メソッド）を、実 MySQL 上で走らせる統合テスト（IT）。
// 各テストは専用 DB を作成し、try-with-resources で終了時に必ず DROP する。
// H2 版と MySQL 版で同じシナリオを流すことで、DB 方言やロック挙動の違いによる不具合を検出する。
class RuntimeExternalWorkspaceDrainMySqlIT {
    // 【補足】セッションのドレイン（drain: 作業領域を空けるための退避処理）が、別 Broker が占有（claim）を
    // 解放した後に元の処理を再開できることを確認する。
    @Test
    void sessionDrainResumesOriginalAfterTheOtherBrokerReleasesItsClaim() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            RuntimeExternalWorkspaceDrainTest.verifySessionDrainResumesOriginal(database.source());
        }
    }

    // 【補足】ストレージの退役（retirement）処理で実体検証（attestation）が失敗しても、
    // 別のワーカーに乗り換えず同じ共有ワーカーで再試行し、最終的に元の処理を再開できることを確認する。
    @Test
    void storageRetirementRetriesTheSameSharedWorkerAfterFailedAttestation() throws Exception {
        try (var database = new IsolatedManagedSchemaMySqlTestDatabase()) {
            RuntimeExternalWorkspaceDrainTest.verifyStorageRetirementResumesOriginal(database.source());
        }
    }
}
