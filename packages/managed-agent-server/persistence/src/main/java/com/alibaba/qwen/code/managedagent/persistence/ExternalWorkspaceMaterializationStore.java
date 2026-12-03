package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

// 【補足】このファイルの役割: 登録済みの外部ストレージ（または一時ディレクトリ）を、テナント内の「ワークスペース」
// （ma_workspace 行と所有者の ma_workspace_access 行）として実体化（materialize）する永続化処理。
// - 呼び出し元: ExternalWorkspaceRegistrationService.ensureRegistered()/ensureEphemeralRegistered()、
//   server モジュールの ExternalStorageRegistrationController。
// - 冪等キー（idempotencyKey）ごとに受領記録（ma_request_receipt）を残し、同じキーの再実行には前回の結果をそのまま返す。
// - 既に他の所有者・ワークスペース・実行バインディングがそのストレージを使っていれば 409（conflict）で拒否する。
@Component
public final class ExternalWorkspaceMaterializationStore {
    private static final ReceiptNamespace NAMESPACE = ReceiptNamespace.EXTERNAL_WORKSPACE;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final ObjectMapper json = new ObjectMapper();

    public ExternalWorkspaceMaterializationStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        // 【補足】トランザクションのタイムアウトを 10 秒にし、ロック待ちで長時間ぶら下がらないようにする。
        this.transaction.setTimeout(10);
    }

    // 【補足】実体化の結果。JSON 化して受領記録に保存され、同じ冪等キーでの再実行時にはこれが復元されて返る。
    public record Receipt(String materializationId, String workspaceId, String storageId,
            long workspaceGeneration, String displayName, String ownerActorId, String state, long materializedAt) {
    }

    // 【補足】処理手順:
    // 1) 入力（テナント ID、エイリアス ID、表示名、所有者、冪等キー）の形式を検証。不正なら 400。
    // 2) 新しいトランザクションで実行することを確認し、テナント単位のドメインロックを取る（同時実行の直列化）。
    // 3) 同じ冪等キーの受領記録があれば、要求内容のダイジェストが一致する場合のみ前回の結果を返す（不一致は 409）。
    // 4) ma_storage の登録行を FOR UPDATE で読み、厳格にデコードする。
    // 5) 物理 ID・リビジョン・マウント状態（UNVERIFIED かつ誰にも保持されていない）を照合し、さらに既存の
    //    ワークスペースや実行バインディングが無いことを確認する。どれか 1 つでも崩れていれば 409。
    // 6) ma_workspace（ACTIVE, ROOT）と所有者権限（OWNER）を挿入し、受領記録に結果 JSON を保存して返す。
    public Receipt materialize(String tenant, String registeredAliasId, String displayName,
            String ownerActorId, String idempotencyKey) {
        try {
            if (tenant == null || !tenant.matches("[A-Za-z0-9._:-]{1,128}")
                    || registeredAliasId == null || !registeredAliasId.matches("[A-Za-z0-9._-]{1,128}")
                    || displayName == null || displayName.isBlank() || displayName.length() > 128
                    || displayName.codePoints().anyMatch(Character::isISOControl)
                    || ownerActorId == null || ownerActorId.isBlank()
                    || idempotencyKey == null || !idempotencyKey.matches("[A-Za-z0-9._:-]{1,128}")) {
                throw new IllegalArgumentException();
            }
            // The grantee is the operator's actor, not an authenticated
            // request actor; it passes the same identity admission.
            // 権限を受けるのは運用者の操作主体で、認証済みの要求元の主体ではない。同じ識別情報の受け入れ
            // 検査に通す。
            ManagedWorkspaceRegistry.actorKey(tenant, ownerActorId);
        } catch (IllegalArgumentException error) {
            throw new RuntimeBrokerException(400, "invalid_external_workspace_materialization",
                    "Invalid external Workspace materialization.", false);
        }
        // 【補足】ここから下は DB 操作。transaction.execute(...) のラムダ全体が 1 トランザクションになり、
        // 例外が出れば全てロールバックされる。
        WorkspaceStorageKindGuard.requireFreshTransaction();
        String digest = ManagedSchemaKeys.key(registeredAliasId, displayName, ownerActorId);
        return transaction.execute(status -> {
            WorkspaceStorageKindGuard.lockDomain(jdbc, tenant, 10);
            var prior = ManagedReceipts.find(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT,
                    tenant, idempotencyKey, true);
            if (prior != null) {
                if (!digest.equals(prior.requestDigest())) {
                    throw conflict("idempotency_conflict");
                }
                return decode(prior.resultJson(), Receipt.class);
            }
            var registrations = jdbc.queryForList("SELECT registration_json FROM ma_storage"
                    + " WHERE tenant_id = ? AND storage_id = ?"
                    + " AND storage_kind IN ('EXTERNAL', 'EPHEMERAL')"
                    + " AND registration_state = 'REGISTERED' FOR UPDATE",
                    String.class, tenant, registeredAliasId);
            if (registrations.size() != 1) {
                throw conflict("external_workspace_conflict");
            }
            // The shared strict decoder is the one every other reader of this
            // column uses; a lenient scalar coercion here would commit an
            // ACTIVE Workspace that every later consumer permanently refuses.
            // この列の他の読取処理と同じ厳格なデコーダーを使う。ここでスカラー値を寛容に型変換すると、
            // 以降のすべての利用側が恒久的に拒否する ACTIVE の Workspace をコミットしてしまう。
            final ExternalStorageRegistry.RegisteredExternalStorage registration;
            try {
                registration = ExternalStorageRegistry
                        .decodeRegistration(registrations.getFirst());
            } catch (RuntimeException unreadable) {
                throw conflict("external_workspace_conflict");
            }
            String physical = registration.ownerKey();
            long revision = registration.registrationRevision();
            if (registration.ephemeral() && !tenant.equals(registration.ephemeralTenantId())
                    || !registeredAliasId.equals(registration.tenantWorkspaceId())
                    || jdbc.queryForObject("SELECT COUNT(*) FROM ma_storage"
                            + " WHERE tenant_id = ? AND storage_id = ? AND physical_id = ?"
                            + " AND registration_revision = ? AND storage_kind = ?",
                            Long.class, tenant, registeredAliasId,
                            ManagedSchemaKeys.identity(physical), revision,
                            registration.storageKind()) != 1
                    || jdbc.queryForList("SELECT physical_id FROM ma_storage_owner WHERE physical_id = ?"
                            + " AND tenant_id = ? AND storage_id = ? AND storage_kind = ?"
                            + " AND mount_revision = ? AND mount_root = ? AND mount_state = 'UNVERIFIED'"
                            + " AND holder_id IS NULL AND binding_id IS NULL AND runtime_generation IS NULL"
                            + " AND runtime_session_id IS NULL AND maintenance_id IS NULL AND maintenance_generation IS NULL FOR UPDATE",
                            String.class, ManagedSchemaKeys.identity(physical), tenant,
                            registeredAliasId, registration.storageKind(), revision,
                            registration.mountRoot()).size() != 1
                    || !jdbc.queryForList("SELECT workspace_id FROM ma_workspace WHERE tenant_id = ?"
                            + " AND (workspace_id = ? OR storage_id = ?)", tenant,
                            registeredAliasId, registeredAliasId).isEmpty()
                    || !jdbc.queryForList("SELECT binding_id FROM ma_runtime_binding"
                            + " WHERE (tenant_id = ? AND storage_id = ?)"
                            + " OR (tenant_id = ? AND (workspace_id = ? OR storage_id = ?))",
                            tenant, registeredAliasId, tenant,
                            registeredAliasId, registeredAliasId).isEmpty()) {
                throw conflict("external_workspace_conflict");
            }
            long now = jdbc.queryForObject("SELECT " + ManagedSchemaTime.SQL_NOW, Long.class);
            String receiptKey = ManagedSchemaKeys.receiptKey(NAMESPACE, tenant, ReceiptScope.TENANT, tenant, idempotencyKey);
            Receipt receipt = new Receipt(receiptKey, registeredAliasId, registeredAliasId, 1,
                    displayName, ownerActorId, "ACTIVE", now);
            jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id,"
                    + " display_name, config_ref, policy_ref, state, workspace_kind, is_default, gmt_create, gmt_modified)"
                    + " VALUES (?, ?, 1, ?, ?, ?, ?, 'ACTIVE', 'ROOT', FALSE, ?, ?)", tenant,
                    registeredAliasId, registeredAliasId, displayName, WorkspaceExecutionProfile.CONFIG_REF,
                    WorkspaceExecutionProfile.POLICY_REF, now, now);
            jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                    + " VALUES (?, ?, ?, 'OWNER')", tenant, registeredAliasId, ownerActorId);
            ManagedReceipts.insert(jdbc, NAMESPACE, tenant, ReceiptScope.TENANT, tenant, idempotencyKey,
                    digest, "MATERIALIZE_EXTERNAL_WORKSPACE", null, null, null, "COMPLETED", null, null, now);
            jdbc.update("UPDATE ma_request_receipt SET result_json = ? WHERE receipt_key = ?", encode(receipt), receiptKey);
            return receipt;
        });
    }

    // 【補足】Receipt を JSON 文字列にする。失敗はサーバー側の異常なので「利用不可」の例外にする。
    private String encode(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw WorkspaceExecutionStore
                    .unavailable();
        }
    }

    // 【補足】保存済み JSON を読み戻す。読めない受領記録は整合性の崩れとして 409 にする。
    private <T> T decode(String value, Class<T> type) {
        try {
            return json.readValue(value, type);
        } catch (JsonProcessingException | IllegalArgumentException error) {
            throw conflict("external_workspace_conflict");
        }
    }

    private static RuntimeBrokerException conflict(String code) {
        return new RuntimeBrokerException(409, code, "External Workspace materialization conflicts with existing ownership.", false);
    }
}
