package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.event.JournalEventTransport;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedActivityDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedHostedRecoveryRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedModelDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitReceipt;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.CommitTransactionRequest;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.runtimebroker.ManagedCheckpointHistory;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.function.Function;

// 【補足】このファイルの役割: Managed Session の「ジャーナル（Session の全イベントを追記していく正本ログ）」に
// 1 トランザクション分のイベント群をコミットする中核処理。JdbcManagedSessionStore.commit() から委譲される
// （HTTP 入口は server の ManagedSessionStoreController。呼び出し元はランタイム側のライター）。
// 1 回のコミットで行うこと:
//   - リクエストの静的検証（validateCommit）と、ライター（書き込み主体）・配置・ヘッド状態の検証（フェンシング）
//   - 同じコマンドの再送なら前回結果を返す（冪等な再生 replay）
//   - 添付リソースの保存（JournalResourceWrites）と内容検証（チェックポイント・ホスト復旧記録・診断情報）
//   - 拡張レコード・アクションへの反映、ma_session_journal_tx への記録、ma_session_head（Session の先頭状態）の前進
//   - コミット確定後のイベント転送（publishJournalAfterCommit）
// 【補足】ヘッドの journal_revision / committed_sequence / last_commit_digest を「期待値つき」で検査することで、
// 複数ライターの競合や取りこぼしを楽観的排他（optimistic concurrency）で検出する。
final class JournalCommit {
    private final JournalFencing fencing;
    private final JournalLifecycleAuthorization lifecycleAuthorization;
    private final JournalResourceWrites resourceWrites;
    private final JournalStoreRows storeRows;
    private final JdbcTemplate jdbc;
    private final JdbcManagedToolResultStore toolResults;
    private final JournalEventTransport journalEventTransport;
    private final JdbcManagedExtensionRecordStore extensionRecords;
    private final JdbcManagedActionStore actions;
    private final JournalCheckpointValidation checkpoints;

    JournalCommit(JournalFencing fencing,
            JournalLifecycleAuthorization lifecycleAuthorization,
            JournalResourceWrites resourceWrites,
            JournalStoreRows storeRows,
            JdbcTemplate jdbc,
            JdbcManagedToolResultStore toolResults,
            JournalEventTransport journalEventTransport,
            JdbcManagedExtensionRecordStore extensionRecords,
            JdbcManagedActionStore actions) {
        this.fencing = fencing;
        this.lifecycleAuthorization = lifecycleAuthorization;
        this.resourceWrites = resourceWrites;
        this.storeRows = storeRows;
        this.jdbc = jdbc;
        this.toolResults = toolResults;
        this.journalEventTransport = journalEventTransport;
        this.extensionRecords = extensionRecords;
        this.actions = actions;
        this.checkpoints = new JournalCheckpointValidation(jdbc);
    }

    CommitReceipt commit(String tenantId, String sessionId, String writerToken,
            CommitTransactionRequest request, RuntimeLifecycleAuthority authority) {
        // 【補足】処理の大まかな流れ:
        //   1. スコープ・資格情報・ライフサイクル権限を検証し、リクエスト本体を静的に検証する。
        //   2. ホスト型クリーンアップを含むなら配置ロックを取り、Session ルートをロックして配置を確認する。
        //   3. 同じ (operation, commandId) のコミットが既にあれば replay() で前回のレシートを返す。
        //   4. ストレージ状態・ヘッド・ライターを検証し、新しいリビジョン番号を決める。
        //   5. リソースを書き込み、各リソースとイベントの内容を検証・反映する。
        //   6. ジャーナル Tx 行を INSERT し、ヘッド行を UPDATE して、コミット後に転送を予約する。
        // authority（ライフサイクル操作の権限）が null なら通常コミット。
        JournalStoreRows.validateScope(tenantId, request.workspaceId(), sessionId);
        fencing.requireCredential(tenantId, request.workspaceId(), sessionId,
                writerToken);
        fencing.checkLifecycleWriter(tenantId, sessionId, authority);
        JournalStoreRows.validateStableId(request.writerId(), "writerId", 128);
        ValidatedCommit validated = validateCommit(request);
        if (HostedCleanupReferences.containsCleanup(validated.recordBytes())) {
            fencing.lockPlacementBounded(tenantId);
        }
        // Other ordinary commits queue on their Session before any consistent
        // read, so lifecycle and placement cannot change it mid-commit. Cleanup
        // commits already hold placement; lifecycle authority holds both guards
        // (design 2026-11-03-managed-journal-commit-tenant-guard).
        // 通常の他のコミットは一貫性読み取りの前に自身の Session で順番を待つため、コミットの途中で
        // ライフサイクルや配置は変化しない。後処理コミットは配置を保持済みで、ライフサイクルの権限では
        // 両方のガードを保持する（設計 2026-11-03-managed-journal-commit-tenant-guard）。
        fencing.lockSessionFirst(tenantId, sessionId);
        JdbcHarnessPlacementStore.Placement placement = fencing.requirePlacement(tenantId, request.workspaceId(),
                sessionId, writerToken, request.writerId(), false);
        boolean activityDiagnostics = ManagedModelDiagnosticProjection.hasActivityDiagnostics(validated.recordBytes(), validated.resources());
        JournalStoreRows.TransactionRow existing = storeRows.findTransactionByCommand(tenantId,
                sessionId, JournalStoreRows.commandKeyHash(request.operation(),
                        request.commandId()));
        if (existing != null) {
            JournalStoreRows.requireTransactionWorkspace(existing, request.workspaceId());
            // A duplicate is fenced like a first attempt: before #13800 the
            // v2 claim check ran ahead of this lookup.
            // 重複も初回の試行と同じフェンスで検査する。#13800 より前は v2 の処理権検査がこの照会より先に
            // 行われていた。
            if (authority == null) {
                fencing.requireNoLifecycleClaim(tenantId, sessionId);
            }
            return replay(existing, request, validated.recordDigest(),
                    writerToken);
        }
        // Physical fencing and migration require stopped writers. Ordinary
        // commits only read storage state and need not block member updates.
        // 実体へのフェンス設定と移行には、書き込み主体の停止が必要である。通常のコミットはストレージ状態
        // を読むだけなのでメンバーの更新を妨げる必要はない。
        if (authority == null) {
            fencing.requireSessionStorageOpenForRead(tenantId, request.workspaceId(), sessionId);
        } else {
            fencing.requireSessionStorageOpen(tenantId, request.workspaceId(), sessionId);
        }
        JournalStoreRows.HeadRow head = fencing.requireHeadAfterRootLock(tenantId, sessionId);
        storeRows.requireHeadScope(head, tenantId, request.workspaceId(), sessionId);
        if (head.activityDiagnostics()) {
            JsonNode activity = extensionRecords.findActivityStatistics(tenantId, sessionId);
            if (activity == null || !"ready".equals(activity.path("readiness").asText())) {
                throw JournalStoreRows.conflict("managed_activity_rebuilding", "Session diagnostics are being restored before writer admission.");
            }
        }
        if (authority == null) {
            fencing.requireNoLifecycleClaim(tenantId, sessionId);
        }
        Timestamp now = storeRows.databaseNow();
        fencing.requireWriter(head, request.writerId(), request.writerGeneration(),
                writerToken, now, true);
        validateHead(head, request);
        long revision = JournalStoreRows.increment(head.journalRevision(),
                "journal revision");
        resourceWrites.commitResources(tenantId, sessionId, request, revision,
                now, validated.resources());
        // 【補足】このトランザクションで宣言されたリソース ID の一覧（census = 台帳）。ホスト復旧記録などが
        // 入れ子で参照するリソースは、この台帳に載っているものに限る（closureReader で強制）。
        // reader はリソース読み出しを HashMap でキャッシュし、同じリソースを何度も DB から読まないようにする。
        Set<String> declaredResources = new HashSet<>();
        for (var resource : request.resources() == null ? List.<CommitResource>of() : request.resources()) {
            declaredResources.add(resource.resourceId());
        }
        var resourceCache = new HashMap<String, StoredResource>();
        var hostedReferences = new HashMap<String, JsonNode>();
        Function<String, StoredResource> reader = resourceId -> resourceCache.computeIfAbsent(resourceId,
                id -> storeRows.storedResource(tenantId, request.workspaceId(), sessionId, id));
        ManagedHostedRecoveryRecords.HistoricalResources closureReader = new ManagedHostedRecoveryRecords.HistoricalResources() {
            @Override
            public StoredResource apply(String resourceId) {
                if (!declaredResources.contains(resourceId)) {
                    throw JournalStoreRows.invalid("Hosted nested reference is absent from the transaction census.");
                }
                return reader.apply(resourceId);
            }

            @Override
            public void checkpointHistory(JsonNode ref) {
                checkpoints.validateCheckpointHistory(ref, tenantId, request.workspaceId(), sessionId,
                        head.journalRevision(), declaredResources, reader);
            }
        };
        // 【補足】リソースの種類（kind）ごとに中身を検証する: チェックポイント履歴・ページ付きチェックポイント・
        // ホスト復旧記録／アクションオプション・モデル診断・実行診断（64 KiB 以下）。
        for (var resource : request.resources() == null ? List.<CommitResource>of() : request.resources()) {
            if (ManagedCheckpointHistory.KIND.equals(resource.kind())) {
                ObjectNode ref = JournalStoreRows.JSON.valueToTree(resource);
                ref.remove("bytesBase64");
                closureReader.checkpointHistory(ref);
            } else if ("managed-checkpoint".equals(resource.kind())) {
                checkpoints.validatePagedCheckpoint(closureReader.apply(resource.resourceId()), tenantId, request.workspaceId(), sessionId, closureReader);
            }
            if (ManagedHostedRecoveryRecords.KINDS.contains(resource.kind()) || "managed-action-options".equals(resource.kind())) {
                ManagedHostedRecoveryRecords.validateResource(closureReader.apply(resource.resourceId()), tenantId,
                        request.workspaceId(), sessionId, closureReader, hostedReferences);
            }
            if (ManagedModelDiagnostics.KINDS.contains(resource.kind())) {
                ManagedModelDiagnosticProjection.validateResource(closureReader.apply(resource.resourceId()));
            }
            if (ManagedActivityDiagnostics.KIND.equals(resource.kind())) {
                StoredResource evidence = closureReader.apply(resource.resourceId());
                JdbcManagedExtensionRecordStore.require(evidence.schemaVersion() == 1 && evidence.byteLength() <= 65_536,
                        "Invalid execution diagnostic resource.");
                ManagedActivityDiagnostics.requireEvidence(
                        JdbcManagedExtensionRecordStore.readBody(evidence));
            }
        }
        // 【補足】レコード本体は JSON Lines（1 行 1 JSON）。managedSession フィールドを持つ行が Managed 固有イベントで、
        // ここで (a) 診断イベントの収集、(b) Session を起こすべき入力（wake input）の検出、
        // (c) ホスト復旧イベントの検証、(d) hosted.cleanup イベントのクリーンアップ参照への反映を行う。
        List<JsonNode> diagnosticEvents = new ArrayList<>();
        boolean wakeInput = false;
        for (String line :
                new String(validated.recordBytes(), StandardCharsets.UTF_8).split("\n")) {
            JsonNode record = ManagedExtensionRecordStore.parse(line);
            if (record != null && record.has("managedSession")) {
                JsonNode event = record.get("managedSession");
                if (event.isObject() && event.has("kind")) {
                    diagnosticEvents.add(event);
                }
                wakeInput |= JdbcWakeRecoveryStore.isWakeInput(event);
                ManagedHostedRecoveryRecords.validateEvent(
                        event.path("kind").asText(),
                        event.path("payload"),
                        tenantId,
                        request.workspaceId(),
                        sessionId,
                        closureReader,
                        hostedReferences);
                if ("hosted.cleanup".equals(event.path("kind").asText())) {
                    HostedCleanupReferences.apply(jdbc, tenantId, request.workspaceId(), sessionId,
                            event.path("payload"), reader, revision, now.getTime());
                }
            }
        }
        lifecycleAuthorization.authorizeNewLifecycleDispatch(tenantId, sessionId, authority,
                validated.recordBytes(), reader);
        JdbcManagedExtensionRecordStore.require(ManagedActivityDiagnostics.matchesCommit(diagnosticEvents,
                request.operation(), request.commandId(), request.contentDigest()), "Execution diagnostic commit digest conflicts.");
        // 【補足】ライフサイクル操作が進行中（プロトコルでフェンス済み）の Session への通常コミットは、
        // その操作の決着に必要なレコードしか書けないよう制限する。
        if (authority == null && fencing.lifecycleProtocolFenced(tenantId, sessionId)) {
            extensionRecords.requireLifecycleSettlement(tenantId, sessionId, validated.recordBytes(),
                    reader);
        }
        var applied = extensionRecords.apply(tenantId, request.workspaceId(), sessionId,
                request.firstSequence(), request.eventCount(),
                validated.recordBytes(), reader, now.getTime());
        var receiptEvents = applied.receipts();
        if (actions != null) {
            actions.apply(
                    tenantId,
                    request.workspaceId(),
                    sessionId, request.firstSequence(), request.eventCount(),
                    validated.recordBytes(),
                    reader, hostedReferences);
        }
        jdbc.update("INSERT INTO ma_session_journal_tx"
                        + " (tenant_id, workspace_id, session_id,"
                        + " journal_revision, command_ref,"
                        + " transaction_id, operation, command_id,"
                        + " content_digest, first_sequence, last_sequence,"
                        + " event_count, events_digest,"
                        + " previous_commit_digest, commit_digest,"
                        + " writer_generation, writer_id,"
                        + " writer_token_hash, activation_epoch,"
                        + " latest_checkpoint_resource_id,"
                        + " record_encoding, record_bytes, byte_length,"
                        + " record_digest, gmt_create) VALUES (?, ?, ?, ?,"
                        + " ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,"
                        + " ?,"
                        + " 'identity', ?, ?, ?, ?)",
                tenantId, request.workspaceId(), sessionId, revision,
                ManagedSchemaKeys.identity(JournalStoreRows.commandKeyHash(request.operation(), request.commandId())),
                request.transactionId(), request.operation(),
                request.commandId(), request.contentDigest(),
                request.firstSequence(), request.lastSequence(),
                request.eventCount(), request.eventsDigest(),
                request.previousCommitDigest(), request.commitDigest(),
                request.writerGeneration(), request.writerId(),
                JournalFencing.tokenHash(writerToken), request.activationEpoch(),
                request.latestCheckpointResourceId(),
                validated.recordBytes(), validated.recordBytes().length,
                validated.recordDigest(), now.getTime());
        // 【補足】activation = このコミットで Session の起動（activation）状態が変わったか。配置が QUIESCING
        // （停止準備中）のときに、新しい起動を active にしようとするコミットは拒否する。
        var activation = JournalStoreRows.activationChange(
                applied.lastActivation());
        if (placement != null && "QUIESCING".equals(placement.state()) && activation != null
                && "active".equals(activation.phase())
                && (!"active".equals(head.activationPhase()) || !Objects.equals(activation.id(), head.activationId())
                        || !Objects.equals(activation.epoch(), head.activationEventEpoch()))) {
            throw JdbcHarnessPlacementStore.blocked("harness_placement_quiescing");
        }
        // Never certify a skewed activation projection as current.
        // 不整合な起動投影を最新として認定しない。
        Long activationHeadRevision = head.activationHeadRevision();
        if (activation != null || (activationHeadRevision != null
                && activationHeadRevision == head.journalRevision())) {
            activationHeadRevision = revision;
        }
        // 【補足】ヘッド行を新リビジョンへ前進させる。wake_head_revision / cleanup_head_revision は
        // 「直前のリビジョンまで処理済み」だった場合だけ新リビジョンへ進める（CASE WHEN 旧値 = 現リビジョン）。
        // 起床処理やクリーンアップ処理が追いついていない場合は値を据え置き、後で処理されるようにする。
        jdbc.update("UPDATE ma_session_head SET"
                        + " journal_revision = ?, committed_sequence = ?,"
                        + " is_wake_pending = is_wake_pending OR ?,"
                        + " wake_head_revision = CASE WHEN wake_head_revision = ? THEN ? ELSE wake_head_revision END,"
                        + " cleanup_head_revision = CASE WHEN cleanup_head_revision = ? THEN ? ELSE cleanup_head_revision END,"
                        + " last_commit_digest = ?, activation_epoch = ?,"
                        + " latest_checkpoint_resource_id = COALESCE(?,"
                        + " latest_checkpoint_resource_id),"
                        + " activation_id = ?, activation_phase = ?,"
                        + " activation_event_epoch = ?,"
                        + " activation_expires_at = ?,"
                        + " activation_head_revision = ?, has_activity_diagnostics = has_activity_diagnostics OR ?, gmt_modified = ?"
                        + " WHERE tenant_id = ? AND"
                        + " harness_session_id = ?",
                revision, request.lastSequence(),
                wakeInput,
                head.journalRevision(), revision, head.journalRevision(), revision, request.commitDigest(),
                request.activationEpoch(),
                request.latestCheckpointResourceId(),
                activation == null ? head.activationId()
                        : activation.id(),
                activation == null ? head.activationPhase()
                        : activation.phase(),
                activation == null ? head.activationEventEpoch()
                        : Long.valueOf(activation.epoch()),
                activation == null ? head.activationExpiresAt()
                        : activation.expiresAt(),
                activationHeadRevision, activityDiagnostics, now.getTime(), tenantId, sessionId);
        if (toolResults != null) {
            toolResults.captureEvents(tenantId, request.workspaceId(), sessionId, revision, receiptEvents);
        }
        JdbcManagedUserMessageStore.capture(jdbc, tenantId, sessionId, applied.records());
        publishJournalAfterCommit(validated.recordBytes());
        return new CommitReceipt(revision, request.transactionId(),
                request.commandId(), request.operation(),
                request.firstSequence(), request.lastSequence(),
                request.lastSequence(), request.commitDigest(), false);
    }

    // The authoritative-journal wire (design 2026-10-04-managed-agent-event-transport,
    // MQ2b): hands the committed journal record to the transport only after the
    // transaction is durable, and never from a replayed commit (those return
    // before this point). A no-op when no transport is enabled.
    // 正となるジャーナルから転送する経路（設計 2026-10-04-managed-agent-event-transport、MQ2b）。
    // トランザクションの永続化後にのみコミット済み記録を転送へ渡す。再生済みコミットはここより前で戻る
    // ため渡さない。転送が有効でなければ何もしない。
    void publishJournalAfterCommit(byte[] recordBytes) {
        JournalEventTransport transport = journalEventTransport;
        // 【補足】Spring のトランザクション同期が有効なら afterCommit コールバックに登録し、DB コミット成功後に
        // 転送する（ロールバックされた記録を外部に流さないため）。同期が無い（トランザクション外）なら即時転送。
        if (transport == null) {
            return;
        }
        if (!TransactionSynchronizationManager.isSynchronizationActive()) {
            transport.publishCommitted(recordBytes);
            return;
        }
        TransactionSynchronizationManager.registerSynchronization(
                new TransactionSynchronization() {
                    @Override
                    public void afterCommit() {
                        transport.publishCommitted(recordBytes);
                    }
                });
    }

    // 【補足】DB を見ずにできるリクエスト検証（ID・ダイジェスト・カウンタ・サイズ上限・Base64 デコード）をまとめて行う。
    // - recordBytes（JSON Lines）の SHA-256 が recordDigest と一致し、行数が recordCount と一致すること。
    // - session.create（Session 生成の最初のコミット）は、シーケンス 0・イベント 0 件・ダイジェスト連鎖なし・2 レコード。
    // - それ以外は firstSequence..lastSequence の件数 = eventCount、レコード数 = eventCount + 1（先頭はトランザクション見出し【推測】）。
    // - 各リソースはインライン（bytesBase64 あり）なら長さとダイジェストが一致し、合計がトランザクション上限以下であること。
    static ValidatedCommit validateCommit(
            CommitTransactionRequest request) {
        JournalStoreRows.validateStableId(request.transactionId(), "transactionId", 128);
        JournalStoreRows.validateText(request.operation(), "operation", JournalStoreRows.MAX_TEXT_BYTES);
        JournalStoreRows.validateStableId(request.commandId(), "commandId", 128);
        // Encode the command reference at admission, before any lock or INSERT,
        // so an over-budget operation/commandId is a named 400 here rather than
        // a raw overflow on the commit or replay path.
        // ロックや INSERT の前に受け入れ時点でコマンド参照を符号化する。上限を超える operation／
        // commandId はコミット・再生時の生のオーバーフローにせず、ここで名前付きの 400 として返す。
        JournalStoreRows.commandKeyHash(request.operation(), request.commandId());
        JournalStoreRows.validateDigest(request.contentDigest(), "contentDigest", false);
        JournalStoreRows.validateDigest(request.eventsDigest(), "eventsDigest", true);
        JournalStoreRows.validateDigest(request.previousCommitDigest(),
                "previousCommitDigest", true);
        JournalStoreRows.validateDigest(request.commitDigest(), "commitDigest", true);
        JournalStoreRows.validateDigest(request.recordDigest(), "recordDigest", false);
        JournalStoreRows.validateCounter(request.writerGeneration(), "writerGeneration", 1);
        JournalStoreRows.validateCounter(request.expectedJournalRevision(),
                "expectedJournalRevision", 0);
        JournalStoreRows.validateCounter(request.expectedCommittedSequence(),
                "expectedCommittedSequence", 0);
        JournalStoreRows.validateCounter(request.firstSequence(), "firstSequence", 0);
        JournalStoreRows.validateCounter(request.lastSequence(), "lastSequence", 0);
        JournalStoreRows.validateCounter(request.activationEpoch(), "activationEpoch", 0);
        if (request.latestCheckpointResourceId() != null) {
            JournalStoreRows.validateStableId(request.latestCheckpointResourceId(),
                    "latestCheckpointResourceId");
        }
        if (request.eventCount() < 0
                || request.eventCount()
                        > ManagedSessionStoreModels.MAX_TRANSACTION_EVENTS
                || request.recordCount() < 1
                || request.recordCount()
                        > ManagedSessionStoreModels.MAX_TRANSACTION_EVENTS
                                + 1) {
            throw JournalStoreRows.invalid("eventCount or recordCount is outside its bound.");
        }
        byte[] recordBytes = JournalStoreRows.decodeBase64(request.recordBytesBase64(),
                ManagedSessionStoreModels.MAX_TRANSACTION_BYTES,
                "recordBytesBase64");
        if (!JournalStoreRows.sha256(recordBytes).equals(request.recordDigest())) {
            throw JournalStoreRows.invalid("recordDigest does not match recordBytesBase64.");
        }
        JournalStoreRows.validateUtf8JsonLines(recordBytes, request.recordCount());
        if ("session.create".equals(request.operation())) {
            if (request.eventCount() != 0 || request.firstSequence() != 0
                    || request.lastSequence() != 0
                    || request.recordCount() != 2
                    || request.eventsDigest() != null
                    || request.previousCommitDigest() != null
                    || request.commitDigest() != null
                    || request.latestCheckpointResourceId() != null) {
                throw JournalStoreRows.invalid("The session.create transaction must use"
                        + " sequence zero and no commit digest chain.");
            }
        } else {
            if (request.eventCount() < 1
                    || request.firstSequence() < 1
                    || request.lastSequence() < request.firstSequence()
                    || request.lastSequence() - request.firstSequence() + 1
                            != request.eventCount()
                    || request.eventsDigest() == null
                    || request.commitDigest() == null
                    || request.recordCount() != request.eventCount() + 1) {
                throw JournalStoreRows.invalid("The transaction event range or record count"
                        + " is invalid.");
            }
        }
        List<JournalResourceWrites.ValidatedResource> resources = new ArrayList<>();
        long inlineBytes = 0;
        List<CommitResource> requestedResources = request.resources() == null
                ? List.of() : request.resources();
        if (requestedResources.size()
                > ManagedSessionStoreModels.MAX_RESOURCES_PER_TRANSACTION) {
            throw JournalStoreRows.invalid("resources exceeds its item limit.");
        }
        for (CommitResource resource : requestedResources) {
            if (resource == null) {
                throw JournalStoreRows.invalid("resources must not contain null entries.");
            }
            JournalStoreRows.validateStableId(resource.resourceId(), "resourceId", 256);
            JournalStoreRows.validateStableId(resource.kind(), "resource kind");
            if (ManagedNativeJournalSnapshots.isSnapshotKind(resource.kind())
                    || ManagedNativeJournalSnapshots.isSnapshotId(resource.resourceId())) {
                throw JournalStoreRows.invalid("Native snapshot resources require fenced snapshot publication.");
            }
            JournalStoreRows.validateDigest(resource.digest(), "resource digest", false);
            if (resource.schemaVersion() < 1 || resource.byteLength() < 0) {
                throw JournalStoreRows.invalid("Resource version or length is invalid.");
            }
            int maxResourceBytes = ManagedSessionStoreModels.inlineResourceBytes(resource.kind());
            // Over-cap bodies must arrive as external references (bytesBase64 null);
            // admission of the referenced allocation happens in commitResources against
            // the finalized ma_resource row, never from this static validation.
            // 上限を超える本文は外部参照（bytesBase64 が null）として受け取る必要がある。
            // 参照先の割り当ての受け入れはこの静的検証ではなく、commitResources で確定済み ma_resource
            // 行と照合して行う。
            if (resource.byteLength() > maxResourceBytes && resource.bytesBase64() != null) {
                throw new ManagedAgentException(501,
                        ManagedSessionStoreModels.ERROR_OSS_DISABLED,
                        "Resources larger than " + (maxResourceBytes / 1024) + " KiB require the disabled"
                                + " OSS storage path.");
            }
            byte[] bytes = resource.bytesBase64() == null ? null
                    : JournalStoreRows.decodeBase64(resource.bytesBase64(),
                            maxResourceBytes,
                            "resource bytesBase64");
            if (bytes != null && (bytes.length != resource.byteLength()
                    || !JournalStoreRows.sha256(bytes).equals(resource.digest()))) {
                throw JournalStoreRows.invalid("Resource bytes do not match their length or"
                        + " digest.");
            }
            if (bytes != null) {
                inlineBytes += bytes.length;
                if (inlineBytes
                        > ManagedSessionStoreModels.MAX_INLINE_TRANSACTION_BYTES) {
                    throw JournalStoreRows.payloadTooLarge("Inline resources exceed their"
                            + " transaction byte limit.");
                }
            }
            resources.add(new JournalResourceWrites.ValidatedResource(resource, bytes));
        }
        if (request.latestCheckpointResourceId() != null
                && resources.stream().map(JournalResourceWrites.ValidatedResource::resource)
                        .noneMatch(resource -> request
                                .latestCheckpointResourceId()
                                .equals(resource.resourceId())
                                && "managed-checkpoint"
                                        .equals(resource.kind()))) {
            throw JournalStoreRows.invalid("latestCheckpointResourceId must identify a"
                    + " managed-checkpoint resource in this transaction.");
        }
        return new ValidatedCommit(recordBytes, request.recordDigest(),
                resources);
    }

    // 【補足】ライターが前提としたヘッド状態（期待リビジョン・期待シーケンス・直前コミットのダイジェスト）が
    // 現在の DB と一致するかを確認する（楽観的排他）。ずれていれば 409 で「再読み込みしてやり直せ」と返す。
    // さらに起動エポックが古くないこと、復旧状態が READY であること、シーケンスが途切れず続いていることを確認する。
    void validateHead(JournalStoreRows.HeadRow head,
            CommitTransactionRequest request) {
        if (request.expectedJournalRevision() != head.journalRevision()
                || request.expectedCommittedSequence()
                        != head.committedSequence()
                || !Objects.equals(request.previousCommitDigest(),
                        head.lastCommitDigest())) {
            throw JournalStoreRows.conflict("managed_session_head_conflict",
                    "The Managed Session head changed; reload before"
                            + " retrying.");
        }
        if (request.activationEpoch() < head.activationEpoch()) {
            throw JournalStoreRows.conflict("managed_session_activation_conflict",
                    "The activation epoch is stale.");
        }
        if (!"READY".equals(head.recoveryStatus())) {
            throw JournalStoreRows.conflict("managed_session_recovery_blocked",
                    "The Managed Session is blocked from new commits.");
        }
        if ("session.create".equals(request.operation())) {
            if (head.journalRevision() != 0
                    || head.committedSequence() != 0) {
                throw JournalStoreRows.conflict("managed_session_head_conflict",
                        "The Managed Session genesis is already committed.");
            }
        } else if (head.journalRevision() == 0
                || request.firstSequence()
                        != JournalStoreRows.increment(head.committedSequence(),
                                "committed sequence")) {
            throw JournalStoreRows.conflict("managed_session_head_conflict",
                    "The transaction does not extend the committed"
                            + " sequence.");
        }
    }

    // 【補足】同じコマンドキーの再送（ネットワーク再試行など）への応答。保存済みトランザクションと全項目
    // （ライタートークンのハッシュまで）が一致すれば、前回と同じレシートを replayed = true で返す。
    // 1 つでも違えば「同じキーで別内容」として冪等性衝突（409）にする。
    CommitReceipt replay(JournalStoreRows.TransactionRow existing,
            CommitTransactionRequest request, String recordDigest,
            String writerToken) {
        if (!existing.operation().equals(request.operation())
                || !existing.commandId().equals(request.commandId())
                || !existing.transactionId()
                        .equals(request.transactionId())
                || !existing.contentDigest().equals(request.contentDigest())
                || !existing.recordDigest().equals(recordDigest)
                || existing.firstSequence() != request.firstSequence()
                || existing.lastSequence() != request.lastSequence()
                || existing.eventCount() != request.eventCount()
                || !Objects.equals(existing.eventsDigest(),
                        request.eventsDigest())
                || !Objects.equals(existing.previousCommitDigest(),
                        request.previousCommitDigest())
                || existing.writerGeneration()
                        != request.writerGeneration()
                || !existing.writerId().equals(request.writerId())
                || !JournalFencing.secureEquals(existing.writerTokenHash(),
                        JournalFencing.tokenHash(writerToken))
                || existing.activationEpoch() != request.activationEpoch()
                || !Objects.equals(existing.latestCheckpointResourceId(),
                        request.latestCheckpointResourceId())
                || !Objects.equals(existing.commitDigest(),
                        request.commitDigest())) {
            throw JournalStoreRows.conflict(
                    ManagedSessionStoreModels.ERROR_IDEMPOTENCY_CONFLICT,
                    "The command key was reused with different content.");
        }
        return new CommitReceipt(existing.journalRevision(),
                existing.transactionId(), existing.commandId(),
                existing.operation(), existing.firstSequence(),
                existing.lastSequence(), existing.lastSequence(),
                existing.commitDigest(), true);
    }

    // 【補足】validateCommit() の結果（デコード済みレコード、ダイジェスト、検証済みリソース一覧）。
    record ValidatedCommit(byte[] recordBytes, String recordDigest,
            List<JournalResourceWrites.ValidatedResource> resources) {
    }
}
