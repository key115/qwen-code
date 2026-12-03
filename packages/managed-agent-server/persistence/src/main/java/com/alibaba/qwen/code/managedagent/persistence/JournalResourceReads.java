package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.io.IOException;
import java.io.InputStream;

// 【補足】このファイルの役割: Session ジャーナルに紐づく「リソース」（ツール入力・ツール出力・スナップショット
// 等のバイト列）を、権限確認と整合性検証をしたうえで読み出す処理をまとめたクラス。
// JdbcManagedSessionStore が生成して保持し、readResource / readSnapshotResource / readOwnerResource を委譲する。
// リソースの実体の置き場所（ma_resource.storage_kind）は 3 種類:
//   - インライン（DB の行にバイト列を直接保存）
//   - OSS_OBJECT（オブジェクトストレージ上の Session 専用オブジェクト）
//   - TOOL_PUBLICATION（ツール公開物として保持期間管理されるオブジェクト。読み取りリースで保護）
// どの経路でも「バイト長と SHA-256 ダイジェストが DB の記録と一致するか」を検証し、壊れていれば返さない。
final class JournalResourceReads {
    private final JournalFencing fencing;
    private final JournalStoreRows storeRows;
    private final JdbcTemplate jdbc;
    private final ToolPublicationObjectStore publicationObjects;
    private final ToolPublicationRetentionStore outputRetention;

    JournalResourceReads(JournalFencing fencing,
            JournalStoreRows storeRows,
            JdbcTemplate jdbc,
            ToolPublicationObjectStore publicationObjects,
            ToolPublicationRetentionStore outputRetention) {
        this.fencing = fencing;
        this.storeRows = storeRows;
        this.jdbc = jdbc;
        this.publicationObjects = publicationObjects;
        this.outputRetention = outputRetention;
    }

    // 【補足】通常のリソース読み取り。検証日時（last_verified_at）を更新し、スナップショット ID は拒否する。
    StoredResource readResource(String tenantId, String workspaceId,
            String sessionId, String resourceId, String writerToken) {
        return readResource(tenantId, workspaceId, sessionId, resourceId, writerToken, true);
    }

    // 【補足】ネイティブジャーナルスナップショット専用の読み取り（ManagedNativeJournalSnapshots から呼ばれる）。
    // updateVerification = false なので DB 更新をせず、破損時の隔離（quarantine）も行わない読み取り専用経路。
    StoredResource readSnapshotResource(String tenantId, String workspaceId, String sessionId,
            String resourceId, String writerToken) {
        return readResource(tenantId, workspaceId, sessionId, resourceId, writerToken, false);
    }

    StoredResource readResource(String tenantId, String workspaceId,
            String sessionId, String resourceId, String writerToken, boolean updateVerification) {
        // 【補足】処理の流れ:
        //   1. ID 形式とライタートークン（writerToken = Session への書き込み資格）を検証する（fencing）。
        //   2. Session のヘッド行を取り、スコープ一致と読み取り権限（read grant）を確認する。
        //   3. 保持期間ストアから読み取りリース（lease）を取り、読んでいる最中に Session が退役・回収されないようにする。
        //   4. ma_resource 行を探し、保存内容を検証（必要なら last_verified_at を更新）する。
        //   5. storage_kind に応じて実体を読み、最後に lease.check() でリースがまだ有効かを確かめてから返す。
        // try-with-resources（try (var lease = ...)）は Java の AutoCloseable と同じで、抜けるときにリースを閉じる。
        JournalStoreRows.validateScope(tenantId, workspaceId, sessionId);
        fencing.requireCredential(tenantId, workspaceId, sessionId, writerToken);
        if (updateVerification && ManagedNativeJournalSnapshots.isSnapshotId(resourceId)) {
            throw JournalStoreRows.invalid("Native snapshot resources require the journal-snapshots read API.");
        }
        JournalStoreRows.validateStableId(resourceId, "resourceId");
        JournalStoreRows.HeadRow head = storeRows.requireHead(tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, workspaceId, sessionId);
        fencing.requireReadGrant(head, writerToken);
        try (var lease = outputRetention.read(tenantId, sessionId)) {
            JournalStoreRows.ResourceRow resource = storeRows.findResource(tenantId, sessionId, resourceId, updateVerification);
            if (resource == null) {
                throw new ManagedAgentException(404,
                        ManagedSessionStoreModels.ERROR_RESOURCE_NOT_FOUND,
                        "The Managed Session resource does not exist.");
            }
            JournalStoreRows.requireResourceScope(resource, tenantId, workspaceId, sessionId,
                    resourceId);
            storeRows.verifyStoredResource(resource);
            if (updateVerification) {
                jdbc.update("UPDATE ma_resource SET"
                            + " last_verified_at = ? WHERE tenant_id = ? AND session_id = ?"
                            + " AND resource_id = ?",
                        storeRows.databaseNow(), tenantId, sessionId, resourceId);
            }
            byte[] bytes = "TOOL_PUBLICATION".equals(resource.storageKind())
                    ? readPublicationObject(resource, lease, updateVerification)
                    : "OSS_OBJECT".equals(resource.storageKind())
                            ? readSessionObject(resource) : resource.bytes();
            var result = new StoredResource(resource.resourceId(), resource.kind(),
                    resource.schemaVersion(), resource.byteLength(),
                    resource.digest(), bytes);
            lease.check();
            return result;
        }
    }

    // 【補足】OSS_OBJECT 型の実体をオブジェクトストレージから全量読み込み、長さとダイジェストを検証する。
    // 不一致なら 409 resource_missing（外部オブジェクトが欠落・破損）にする。
    private byte[] readSessionObject(JournalStoreRows.ResourceRow resource) {
        byte[] bytes;
        try (InputStream stream = publicationObjects.open(resource.objectKey(), () -> {})) {
            bytes = stream.readAllBytes();
        } catch (IOException error) {
            throw new IllegalStateException("Session resource read failed", error);
        }
        if (bytes.length != resource.byteLength()
                || !JournalStoreRows.sha256(bytes).equals(resource.digest())) {
            throw JournalStoreRows.conflict(ManagedSessionStoreModels.ERROR_RESOURCE_MISSING,
                    "The external resource object is missing or corrupt.");
        }
        return bytes;
    }

    StoredResource readOwnerResource(
            String tenantId,
            String workspaceId,
            String sessionId,
            String resourceId,
            String writerToken) {
        // 【補足】Session 所有者（API 利用者）からの読み取り経路（JdbcManagedSessionStore.readOwnerResource）。
        // 呼び出し時点でトランザクションが既に始まっていると例外にする。外側のトランザクションに混ざると
        // 読み取りリースや検証更新のロック範囲・可視性が変わるため、新しいトランザクション境界から呼ぶ前提を強制する。
        if (ManagedNativeJournalSnapshots.isSnapshotId(resourceId)) {
            fencing.requireCredential(tenantId, workspaceId, sessionId, writerToken);
            throw JournalStoreRows.invalid("Native snapshot resources require the journal-snapshots read API.");
        }
        if (TransactionSynchronizationManager
                        .isActualTransactionActive()
                || TransactionSynchronizationManager
                        .hasResource(jdbc.getDataSource())) {
            throw new IllegalStateException(
                    "Owner resource reads require a fresh transaction boundary");
        }
        JournalStoreRows.validateScope(tenantId, workspaceId, sessionId);
        fencing.requireCredential(tenantId, workspaceId, sessionId, writerToken);
        JournalStoreRows.validateStableId(resourceId, "resourceId");
        return readResource(tenantId, workspaceId, sessionId, resourceId, writerToken);
    }

    // 【補足】TOOL_PUBLICATION 型の実体を開く前に、リースのスコープ一致と、公開スコープ（scope_ref）上で
    // resource_id と object_key の組がちょうど 1 行登録されていることを確認する。別 Session の
    // オブジェクトキーを指す行で他人の公開物を読む、といった取り違えを防ぐ。
    InputStream guardedPublicationResource(JournalStoreRows.ResourceRow resource, ToolPublicationRetentionStore.ReadLease lease) {
        lease.requireScope(resource.tenantId(), resource.sessionId());
        var rows = jdbc.queryForList("SELECT scope_ref, publication_id FROM ma_resource"
                + " WHERE scope_ref = ? AND resource_id = ? AND object_key = ?",
                ManagedSchemaKeys.identity(ManagedIdentityRefs.publicationScopeRef(
                        resource.tenantId(), resource.workspaceId(), resource.sessionId())),
                resource.resourceId(), resource.objectKey());
        if (rows.size() != 1) {
            throw JournalStoreRows.resourceCorrupt();
        }
        return outputRetention.open(resource.objectKey(), publicationObjects, lease, () -> {});
    }

    // 【補足】公開オブジェクトを読む。想定長 + 1 バイトまで読むことで「記録より長い」破損も検出できる。
    // 長さ・ダイジェストが不一致なら、quarantine = true のときはそのリソースを隔離してから破損エラーを投げる。
    // 隔離自体が失敗しても元の破損エラーを優先し、隔離の例外は addSuppressed で添付するだけにする。
    byte[] readPublicationObject(JournalStoreRows.ResourceRow resource, ToolPublicationRetentionStore.ReadLease lease, boolean quarantine) {
        if (publicationObjects == null) {
            throw JournalStoreRows.resourceCorrupt();
        }
        try (InputStream stream = guardedPublicationResource(resource, lease)) {
            byte[] bytes = stream.readNBytes(Math.toIntExact(resource.byteLength()) + 1);
            if (bytes.length != resource.byteLength()
                    || !JournalStoreRows.sha256(bytes).equals(resource.digest())) {
                var error = JournalStoreRows.resourceCorrupt();
                try {
                    if (quarantine) {
                        outputRetention.quarantineResource(
                                ManagedIdentityRefs.publicationScopeRef(
                                        resource.tenantId(), resource.workspaceId(), resource.sessionId()),
                                resource.resourceId(), resource.objectKey());
                    }
                } catch (RuntimeException cleanup) {
                    error.addSuppressed(cleanup);
                }
                throw error;
            }
            return bytes;
        } catch (IOException error) {
            throw new IllegalStateException("Tool publication object read failed", error);
        }
    }
}
