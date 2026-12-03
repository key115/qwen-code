package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.catalog.AgentDefinitionExtensions;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.PublishToolResultRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;

import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

// 【補足】このファイルの役割: Session リソース（ma_resource 行のバイト列）の書き込み処理をまとめたクラス。
// JdbcManagedSessionStore が生成し、次の経路を委譲する:
//   - publishAgentInstructions / publishAgentSkills / publishInheritedExtensionResource:
//     エージェント定義（指示文・スキル・親から継承する拡張設定）を Session 開始時に公開する。
//   - publishToolResult: ツール実行結果を、ジャーナルのコミットより先にリソースとして公開する。
//   - commitResources: JournalCommit.commit() の中で、トランザクションに添付されたリソースを保存し、
//     ジャーナルリビジョンからの参照（ma_resource_ref, owner_kind = 'JOURNAL'）を登録する。
// 【補足】共通方針: resourceId は「内容が同じなら同じ ID」として再利用できる（冪等）。既存行があれば
// kind・スキーマ版・長さ・ダイジェストが一致するかを検証し、違えば 409 managed_session_resource_conflict。
final class JournalResourceWrites {
    private final JournalFencing fencing;
    private final JournalStoreRows storeRows;
    private final JdbcTemplate jdbc;
    private final ManagedAgentSettings settings;

    JournalResourceWrites(JournalFencing fencing,
            JournalStoreRows storeRows,
            JdbcTemplate jdbc,
            ManagedAgentSettings settings) {
        this.fencing = fencing;
        this.storeRows = storeRows;
        this.jdbc = jdbc;
        this.settings = settings;
    }

    // 【補足】大きなリソースを外部オブジェクトストレージ（OSS）に置く経路が設定で有効かどうか。
    private boolean ossEnabled() {
        var resources = settings == null ? null : settings.getSessionResources();
        return resources != null && resources.isEnabled();
    }

    ToolResultResourceRef publishAgentInstructions(String tenantId,
            String workspaceId, String sessionId, String instructions) {
        JournalStoreRows.validateScope(tenantId, workspaceId, sessionId);
        byte[] bytes = instructions.getBytes(StandardCharsets.UTF_8);
        if (bytes.length > ManagedSessionStoreModels.MAX_AGENT_INSTRUCTIONS_BYTES) {
            throw JournalStoreRows.payloadTooLarge("Agent instructions exceed 64 KiB.");
        }
        return publishAgentResource(tenantId, workspaceId, sessionId,
                "managed-agent-instructions", "agent-instructions-", bytes);
    }

    ToolResultResourceRef publishAgentSkills(String tenantId,
            String workspaceId, String sessionId, List<Map<String, Object>> skills) {
        JournalStoreRows.validateScope(tenantId, workspaceId, sessionId);
        return publishAgentResource(tenantId, workspaceId, sessionId,
                "managed-agent-skills", "agent-skills-", AgentDefinitionExtensions.skillsBytes(skills));
    }

    ToolResultResourceRef publishInheritedExtensionResource(String tenantId, String workspaceId, String sessionId, StoredResource source) {
        JournalStoreRows.validateScope(tenantId, workspaceId, sessionId);
        if (ManagedNativeJournalSnapshots.isSnapshotId(source.resourceId())) {
            throw JournalStoreRows.invalid("Native snapshot resources require fenced snapshot publication.");
        }
        if (!ManagedSessionStoreModels.INHERITED_EXTENSION_KINDS.contains(source.kind())
                || source.schemaVersion() != 1 || source.byteLength() > ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES
                || source.bytes().length != source.byteLength() || !JournalStoreRows.sha256(source.bytes()).equals(source.digest())) {
            throw JournalStoreRows.invalid("Invalid inherited extension resource");
        }
        return publishAgentResource(tenantId, workspaceId, sessionId, source.kind(), source.bytes(), source.resourceId());
    }

    // 【補足】resourceId を「接頭辞 + 内容の SHA-256」で作る版。同じ内容なら同じ ID になる（内容アドレス方式）。
    ToolResultResourceRef publishAgentResource(String tenantId,
            String workspaceId, String sessionId, String kind, String prefix, byte[] bytes) {
        return publishAgentResource(tenantId, workspaceId, sessionId, kind, bytes, prefix + JournalStoreRows.sha256(bytes));
    }

    ToolResultResourceRef publishAgentResource(String tenantId, String workspaceId, String sessionId,
            String kind, byte[] bytes, String resourceId) {
        // 【補足】未登録なら DB 内（MYSQL_INLINE）に PUBLISHED 状態で INSERT し、登録済みなら内容一致を検証するだけ。
        // ライター認可は行わない（Session 作成側の信頼された経路から呼ばれる前提）【推測】。
        String digest = JournalStoreRows.sha256(bytes);
        Timestamp now = storeRows.databaseNow();
        JournalStoreRows.ResourceRow existing = storeRows.findResource(tenantId, sessionId, resourceId);
        if (existing == null) {
            jdbc.update(
                    "INSERT INTO ma_resource (tenant_id,"
                        + " workspace_id, session_id, resource_id, kind, schema_version,"
                        + " byte_length, sha256, storage_kind, inline_bytes, publish_command_id,"
                        + " state, gmt_create, last_verified_at) VALUES (?, ?, ?, ?,"
                        + " ?, 1, ?, ?, 'MYSQL_INLINE', ?, ?, 'PUBLISHED', ?, ?)",
                    tenantId,
                    workspaceId,
                    sessionId,
                    resourceId,
                    kind,
                    bytes.length,
                    digest,
                    bytes,
                    resourceId,
                    now.getTime(),
                    now.getTime());
        } else {
            JournalStoreRows.requireResourceScope(existing, tenantId, workspaceId, sessionId, resourceId);
            storeRows.verifyStoredResource(existing);
            if (!kind.equals(existing.kind())
                    || existing.schemaVersion() != 1
                    || existing.byteLength() != bytes.length
                    || !digest.equals(existing.digest())) {
                throw JournalStoreRows.conflict("managed_session_resource_conflict",
                        "Agent configuration resource does not match.");
            }
        }
        return new ToolResultResourceRef(resourceId, kind, 1, bytes.length, digest);
    }

    ToolResultResourceRef publishToolResult(String tenantId, String sessionId,
            String writerToken, PublishToolResultRequest request,
            RuntimeLifecycleAuthority authority) {
        // 【補足】ツール結果の公開。手順:
        //   1. 入力検証: ID 形式、ツール結果の種類ごとのサイズ上限（Base64 文字列長でも事前に弾く）、
        //      デコード後の長さと SHA-256 の一致。
        //   2. コミットと同じ順序でロック・フェンシング: Session ルート → 配置 → ストレージ → ヘッド → ライター。
        //   3. 既存行があれば内容一致を検証。無ければ INSERT し、同時 INSERT の衝突（DuplicateKeyException）は
        //      勝者の行を読み直して同じ検証にかける。
        // 戻り値の参照（resourceId/kind/版/長さ/ダイジェスト）を、ランタイムは後続のジャーナルコミットで使う。
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId,
                writerToken);
        fencing.checkLifecycleWriter(tenantId, sessionId, authority);
        JournalStoreRows.validateStableId(request.writerId(), "writerId", 128);
        JournalStoreRows.validateCounter(request.writerGeneration(), "writerGeneration", 1);
        JournalStoreRows.validateStableId(request.resourceId(), "resourceId", 256);
        if (ManagedNativeJournalSnapshots.isSnapshotId(request.resourceId())) {
            throw JournalStoreRows.invalid("Native snapshot resources require fenced snapshot publication.");
        }
        JournalStoreRows.validateDigest(request.digest(), "resource digest", false);
        int limit = JournalStoreRows.toolResultLimit(request.kind());
        if (limit == 0 || request.schemaVersion() != 1 || request.byteLength() < 1) {
            throw JournalStoreRows.invalid("Tool result resource kind, version or length is invalid.");
        }
        if (request.byteLength() > limit || request.bytesBase64() != null
                && request.bytesBase64().length() > 4 * ((limit + 2) / 3)) {
            throw JournalStoreRows.payloadTooLarge("Tool result resource exceeds its byte limit.");
        }
        byte[] bytes = JournalStoreRows.decodeBase64(request.bytesBase64(), limit, "resource bytesBase64");
        if (bytes.length != request.byteLength() || !JournalStoreRows.sha256(bytes).equals(request.digest())) {
            throw JournalStoreRows.invalid("Tool result bytes do not match their length or digest.");
        }
        // Ordinary inline publication queues on its Session, like commit;
        // lifecycle authority retains its tenant guards.
        // 通常のインライン公開はコミットと同じく、自身の Session で順番を待つ。ライフサイクル権限での
        // 処理はテナントのガードを引き続き取得する。
        fencing.lockSessionFirst(tenantId, sessionId);
        fencing.requirePlacement(tenantId, request.workspaceId(), sessionId, writerToken, request.writerId(), false);
        if (authority == null) {
            fencing.requireSessionStorageOpenForRead(tenantId, request.workspaceId(), sessionId);
        } else {
            fencing.requireSessionStorageOpen(tenantId, request.workspaceId(), sessionId);
        }
        JournalStoreRows.HeadRow head = fencing.requireHeadAfterRootLock(tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, request.workspaceId(), sessionId);
        // Unlike the other writer paths, a v2 claim fences this lane even
        // for the claiming lifecycle authority: tool results are never
        // published against a Session claimed under lifecycle protocol v2.
        // 他の書き込み経路と異なり、v2 による取得は、そのライフサイクル権限自身に対してもこの経路を
        // 閉じる。ライフサイクルプロトコル v2 で取得した Session にはツール結果を公開しない。
        fencing.requireNoLifecycleClaim(tenantId, sessionId);
        Timestamp now = storeRows.databaseNow();
        fencing.requireWriter(head, request.writerId(), request.writerGeneration(), writerToken, now, true);
        // 【補足】まずロックなしで存在確認し、存在する場合だけロック付きで読み直す（commitResources と同じ
        // ギャップロック回避の手法。下の commitResources 内の英語コメント参照）。
        JournalStoreRows.ResourceRow existing = storeRows.findResource(tenantId, sessionId, request.resourceId(), false);
        if (existing != null) {
            existing = storeRows.findResource(tenantId, sessionId, request.resourceId());
        }
        if (existing == null) {
            try {
                jdbc.update(
                        "INSERT INTO ma_resource (tenant_id,"
                            + " workspace_id, session_id, resource_id, kind, schema_version,"
                            + " byte_length, sha256, storage_kind, inline_bytes, publish_command_id,"
                            + " state, gmt_create, last_verified_at) VALUES (?, ?, ?, ?, ?, ?, ?,"
                            + " ?, 'MYSQL_INLINE', ?, ?, 'PUBLISHED', ?, ?)",
                        tenantId,
                        request.workspaceId(),
                        sessionId,
                        request.resourceId(),
                        request.kind(),
                        request.schemaVersion(),
                        request.byteLength(),
                        request.digest(),
                        bytes,
                        request.resourceId(),
                        now.getTime(),
                        now.getTime());
            } catch (DuplicateKeyException race) {
                existing = storeRows.findResource(tenantId, sessionId, request.resourceId());
                if (existing == null) {
                    throw JournalStoreRows.conflict("managed_session_resource_conflict",
                            "A resourceId was reused with different content metadata.");
                }
            }
        }
        if (existing != null) {
            JournalStoreRows.requireResourceScope(existing, tenantId, request.workspaceId(), sessionId, request.resourceId());
            storeRows.verifyStoredResource(existing);
            if (!request.kind().equals(existing.kind()) || request.schemaVersion() != existing.schemaVersion()
                    || request.byteLength() != existing.byteLength() || !request.digest().equals(existing.digest())) {
                throw JournalStoreRows.conflict(
                        "managed_session_resource_conflict",
                        "A resourceId was reused with different content metadata.");
            }
        }
        return new ToolResultResourceRef(request.resourceId(), request.kind(), request.schemaVersion(),
                request.byteLength(), request.digest());
    }

    void commitResources(String tenantId,
            String sessionId, CommitTransactionRequest request,
            long revision, Timestamp now,
            List<ValidatedResource> resources) {
        // 【補足】コミットに添付された各リソースについて:
        //   1. 同一トランザクション内の resourceId 重複を拒否する。
        //   2. 既存行を探す（ギャップロック回避のため、まずロックなしで確認）。
        //   3. 無ければ、本体バイト列がある場合は INSERT（状態 REFERENCED）、無い場合は外部参照の欠落として拒否。
        //   4. 既存（または競合の勝者）行のスコープ・保存内容・メタデータ一致を検証する。
        //   5. ma_resource_ref に「このジャーナルリビジョンがこのリソースを参照する」行を追加する。
        //      この参照行があるリソースは、保持期間処理（ガベージコレクション）で消されない【推測】。
        String ownerRef = ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES, tenantId, sessionId);
        Set<String> resourceIds = new HashSet<>();
        for (ValidatedResource input : resources) {
            CommitResource resource = input.resource();
            if (!resourceIds.add(resource.resourceId())) {
                throw JournalStoreRows.invalid("resources contains a duplicate resourceId.");
            }
            // Commits of different Sessions run concurrently, and a locking
            // read of a missing key would gap-lock the shared unique index so
            // that two Sessions inserting into one gap deadlock. Probe first;
            // lock only a row that exists (a record lock), and let the unique
            // key decide a racing insert.
            // 異なる Session のコミットは並行する。存在しないキーをロック読み取りすると、共有の一意
            // インデックスにギャップロックがかかり、同じギャップへ挿入する二つの Session がデッドロック
            // する。まず存在を確認し、既存行だけにレコードロックを取る。挿入が競合した場合は一意キーの制約
            // で決着させる。
            JournalStoreRows.ResourceRow existing = storeRows.findResource(tenantId, sessionId,
                    resource.resourceId(), false);
            if (existing != null || input.bytes() == null) {
                // A miss without bytes fails below and inserts nothing.
                // 該当行がなく本体のバイト列もなければ、後続処理で失敗し、何も挿入しない。
                existing = storeRows.findResource(tenantId, sessionId, resource.resourceId());
            }
            if (existing == null) {
                if (input.bytes() == null) {
                    // An over-cap body can only land through the OSS allocation path;
                    // with that path disabled a missing external reference fails closed
                    // with 501 rather than the generic missing-resource 409. A captured
                    // publication resource already exists above and never reaches here.
                    // サイズ上限を超える本体を保存できるのは OSS の割り当て経路だけである。
                    // その経路が無効で外部参照が見つからない場合、一般のリソース不在を示す 409 ではなく 501
                    // で拒否する。キャプチャーで公開したリソースはすでに上で見つかるため、ここには到達しない。
                    if (resource.byteLength()
                            > ManagedSessionStoreModels.inlineResourceBytes(resource.kind())
                            && !ossEnabled()) {
                        throw new ManagedAgentException(
                                501, ManagedSessionStoreModels.ERROR_OSS_DISABLED,
                                "Resources larger than the inline limit require the disabled"
                                        + " OSS storage path.");
                    }
                    throw JournalStoreRows.conflict(
                            ManagedSessionStoreModels.ERROR_RESOURCE_MISSING,
                            "A referenced Managed Session resource is"
                                    + " missing.");
                }
                existing = insertResource(tenantId, sessionId, request, now, input);
            }
            if (existing != null) {
                JournalStoreRows.requireResourceScope(existing, tenantId,
                        request.workspaceId(), sessionId,
                        resource.resourceId());
                storeRows.verifyStoredResource(existing);
                if (!resource.kind().equals(existing.kind())
                        || resource.schemaVersion()
                                != existing.schemaVersion()
                        || resource.byteLength() != existing.byteLength()
                        || !resource.digest().equals(existing.digest())) {
                    throw JournalStoreRows.conflict("managed_session_resource_conflict",
                            "A resourceId was reused with different"
                                    + " content metadata.");
                }
            }
            jdbc.update(
                    "INSERT INTO ma_resource_ref (owner_kind, owner_ref,"
                        + " owner_revision, tenant_id, workspace_id, session_id,"
                        + " journal_revision, resource_id, gmt_create) VALUES ('JOURNAL', ?, ?,"
                        + " ?, ?, ?, ?, ?, ?)",
                    ManagedSchemaKeys.identity(ownerRef),
                    revision,
                    tenantId,
                    request.workspaceId(),
                    sessionId,
                    revision,
                    resource.resourceId(),
                    now.getTime());
        }
    }

    // Inserts a new resource and answers null, or, when another writer
    // committed the same key first, the winner's row under a lock for the
    // caller to verify like any existing resource.
    // 新規リソースを挿入した場合は null を返す。別の書き込み側が同じキーを先にコミットしていれば、
    // その行をロックした状態で返し、呼び出し元が既存リソースと同じ手順で検証できるようにする。
    private JournalStoreRows.ResourceRow insertResource(String tenantId,
            String sessionId, CommitTransactionRequest request, Timestamp now,
            ValidatedResource input) {
        CommitResource resource = input.resource();
        try {
            jdbc.update("INSERT INTO ma_resource"
                            + " (tenant_id,"
                            + " workspace_id, session_id, resource_id,"
                            + " kind, schema_version, byte_length, sha256,"
                            + " storage_kind, inline_bytes,"
                            + " publish_command_id, state, gmt_create,"
                            + " last_verified_at) VALUES (?, ?, ?, ?,"
                            + " ?, ?, ?, ?, 'MYSQL_INLINE', ?, ?,"
                            + " 'REFERENCED', ?, ?)",
                    tenantId, request.workspaceId(), sessionId,
                    resource.resourceId(), resource.kind(),
                    resource.schemaVersion(), resource.byteLength(),
                    resource.digest(), input.bytes(), request.commandId(),
                    now.getTime(), now.getTime());
        } catch (DuplicateKeyException race) {
            JournalStoreRows.ResourceRow winner = storeRows.findResource(tenantId, sessionId, resource.resourceId());
            if (winner == null) {
                throw JournalStoreRows.conflict("managed_session_resource_conflict",
                        "A resourceId was reused with different content metadata.");
            }
            return winner;
        }
        return null;
    }

    // 【補足】JournalCommit.validateCommit() で検証済みのリソース宣言と、デコード済み本体（外部参照なら null）。
    record ValidatedResource(CommitResource resource, byte[] bytes) {
    }
}
