package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.*;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.*;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedSideQueries;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedIdentityRefs;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;

// 【補足】このファイルの役割: 「サイドクエリ（side query）」の永続化と状態管理を担う ManagedSideQueries の JDBC 実装。
// サイドクエリ = メイン会話を進めずに、Session の内容についてモデルへ別途問い合わせる機能
// （kind = "btw": 横からの質問、kind = "recap": 会話の要約）。詳細は contracts の ManagedSideQueryModels 参照。
// 2 種類の呼び出し元がある:
//   - 利用者側（control-plane の ManagedSideQueryService）: context / admit / get / list / cancel
//   - 実行側（Harness ランタイム。server の ManagedSideQueryStoreController 経由）: claim → frozen / transactions /
//     resource / modelConfig で入力を読み → stage / publishInput で入力を確定 → start → snapshot で結果を書き戻す
// 状態遷移: preparing（入力準備中）→ running（モデル実行中）→ completed / failed / cancelled / interrupted
// 【補足】クラス全体に @Transactional が付いているので、public メソッドはそれぞれ 1 トランザクションで実行される。
// 多くのメソッドは最初に Session 行を FOR UPDATE でロック（lockRoot / authorize）し、同じ Session への操作を直列化する。
@Repository
@Transactional(transactionManager = "managedAgentTransactionManager")
public class ManagedSideQueryStore implements ManagedSideQueries {
    private static final Set<String> INPUT_KINDS = Set.of("managed-side-query-input", "managed-side-query-chunk");
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final AgentStoreRows sessions;
    private final AgentSessionQueries sessionQueries;
    private final JournalStoreRows journal;
    private final ManagedWorkspaceRegistry workspaces;
    private final ManagedSessionModelConfigs models;
    private final ToolPublicationRetentionStore retention;

    public ManagedSideQueryStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json, HarnessRules rules,
            ManagedWorkspaceRegistry workspaces, ManagedSessionModelConfigs models,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.json = json;
        this.sessions = new AgentStoreRows(rules, jdbc, json);
        this.sessionQueries = new AgentSessionQueries(sessions, null, jdbc, List.of());
        this.journal = new JournalStoreRows(jdbc, null);
        this.workspaces = workspaces;
        this.models = models;
        this.retention = new ToolPublicationRetentionStore(jdbc, manager);
    }

    // 【補足】UI が「サイドクエリを出せるか・自動 recap の時期か」を判断するための現在状況を返す。
    // - 会話履歴を取得できなければ（side_query_history_unavailable）利用不可の Context を返す。
    // - automaticEligible: 完了済みユーザーターン数が、前回 recap 時点 + 2 以上（初回は 3 以上）なら自動 recap の対象。
    // - available: Session が ACTIVE、モデル設定が保存済み、かつ呼び出し者が実行権限を持つ場合に true。
    @Override
    public Context context(String tenant, String actor, String session) {
        SessionRecord visible = authorize(tenant, actor, session, false);
        Prefix prefix;
        try {
            prefix = prefix(tenant, session);
        } catch (ManagedAgentException unavailable) {
            if (!"side_query_history_unavailable".equals(unavailable.getCode())) {
                throw unavailable;
            }
            return new Context(ManagedSchemaKeys.key("side-query-actor", tenant, actor), null, -1,
                    SideQueryConversation.state(jdbc, tenant, session).path("mainInputBoundary").asLong(-1),
                    false, false, unavailable.getCode(), null, null);
        }
        Query recap = latestRecap(tenant, actor, session);
        boolean available = "ACTIVE".equals(visible.status()) && models.digest(tenant, session) != null
                && canExecute(visible, actor);
        return new Context(ManagedSchemaKeys.key("side-query-actor", tenant, actor), prefix.contentVersion(),
                prefix.completedUserTurnCount(), prefix.mainInputBoundary(),
                prefix.completedUserTurnCount() >= (recap == null ? 3 : recap.source().completedUserTurnCount() + 2),
                available, available ? null : "side_query_unavailable", recap == null ? null : recap.source().contentVersion(),
                recap == null ? null : recap.source().completedUserTurnCount());
    }

    // 【補足】サイドクエリ作成の受け付け。手順:
    //   1. リクエスト検証と閲覧権限確認。冪等キーの受領記録があれば、同一内容なら前回のクエリを返す（違えば 409）。
    //   2. 実行権限・モデル設定の有無を確認し、現在の会話範囲（Prefix = ジャーナル上の位置と内容版）を確定する。
    //   3. 自動 recap の場合: 呼び出し側が見ていた内容版・入力境界が変わっていないか、メイン会話が実行中でないかを確認。
    //      同じ内容版で既に自動実行していれば、そのクエリを返す（"automatic:<内容版>" キーで重複防止）。
    //   4. recap は同じ内容版・同じモデル設定の既存結果（実行中を含む）があれば再利用する。
    //   5. 新規作成: 同種の実行中クエリがあれば 409。読み取りリース（会話データが回収されないための保護）を取り、
    //      btw なら過去の質問履歴も添えて ma_side_query に preparing で INSERT し、受領記録を残す。
    // 戻り値 Admission の第 3 引数 true は「新規作成したので実行を開始せよ」の意味。
    @Override
    public Admission admit(String tenant, String actor, String session, Create request, boolean generationAvailable) {
        validate(request);
        authorize(tenant, actor, session, false);
        String scope = actorScope(tenant, actor, session);
        String digest = ManagedSchemaKeys.key(encode(request));
        var previous = ManagedReceipts.find(jdbc, ReceiptNamespace.SIDE_QUERY, tenant,
                ReceiptScope.ACTOR, scope, request.idempotencyKey(), false);
        if (previous != null) {
            if (!digest.equals(previous.requestDigest())) {
                throw error(409, "idempotency_conflict");
            }
            Row replay = read(tenant, session, previous.resultJson(), false);
            requireActor(replay, actor);
            return new Admission(replay.query(), true, false);
        }
        authorize(tenant, actor, session, true);
        String modelDigest = models.digest(tenant, session);
        if (modelDigest == null) {
            throw error(409, "explicit_model_config_required");
        }
        Prefix source = prefix(tenant, session);
        String automaticKey = "automatic:" + source.contentVersion();
        boolean automatic = "automatic".equals(request.trigger());
        if (automatic) {
            Context context = context(tenant, actor, session);
            if (!Objects.equals(source.contentVersion(), request.expectedContentVersion())
                    || !Objects.equals(source.mainInputBoundary(), request.expectedMainInputBoundary())
                    || !context.automaticEligible() || mainBusy(tenant, session)) {
                throw error(409, "side_query_context_changed");
            }
            var attempt = ManagedReceipts.find(jdbc, ReceiptNamespace.SIDE_QUERY, tenant,
                    ReceiptScope.ACTOR, scope, automaticKey, false);
            if (attempt != null) {
                Query query = read(tenant, session, attempt.resultJson(), false).query();
                receipt(tenant, actor, session, scope, request.idempotencyKey(), digest, query.queryId());
                return new Admission(query, true, false);
            }
        }
        Query reuse = "recap".equals(request.kind()) ? reusableRecap(tenant, actor, session, source, modelDigest) : null;
        if (reuse != null) {
            receipt(tenant, actor, session, scope, request.idempotencyKey(), digest, reuse.queryId());
            if (automatic) {
                receipt(tenant, actor, session, scope, automaticKey, source.contentVersion(), reuse.queryId());
            }
            return new Admission(reuse, false, false);
        }
        if (!generationAvailable) {
            throw error(503, "side_query_unavailable");
        }
        if (!jdbc.queryForList("SELECT query_id FROM ma_side_query WHERE actor_scope_ref=? AND kind=?"
                        + " AND state IN ('preparing','running')", ManagedSchemaKeys.identity(scope), request.kind()).isEmpty()) {
            throw error(409, "side_query_active");
        }
        long now = now();
        String id = UUID.randomUUID().toString();
        String lease = retention.read(tenant, session).id;
        List<Pair> pairs = "btw".equals(request.kind()) ? privateHistory(tenant, actor, session) : List.of();
        jdbc.update("INSERT INTO ma_side_query (query_id,tenant_id,session_id,actor_id,"
                        + "actor_scope_ref,kind,trigger_kind,question,state,source_json,private_history_json,model_config_digest,"
                        + "processing_version,read_lease_id,read_deadline_at,deadline_at,gmt_create,gmt_modified)"
                        + " VALUES (?,?,?,?,?,?,?,?,'preparing',?,?,?,?,?,?,?,?,?)",
                id, tenant, session, actor,
                ManagedSchemaKeys.identity(scope), request.kind(), request.trigger() == null ? "manual" : request.trigger(), request.question(),
                encode(source), encode(pairs), modelDigest, ManagedSideQueryModels.PROCESSING_VERSION, lease,
                now + ToolPublicationRetentionStore.READ_BUDGET_MILLIS, now + ManagedSideQueryModels.DEADLINE_MILLIS, now, now);
        receipt(tenant, actor, session, scope, request.idempotencyKey(), digest, id);
        if (automatic) {
            receipt(tenant, actor, session, scope, automaticKey, source.contentVersion(), id);
        }
        return new Admission(read(tenant, session, id, false).query(), false, true);
    }

    @Override
    public Query get(String tenant, String actor, String session, String id) {
        authorize(tenant, actor, session, false);
        Row row = read(tenant, session, id, false);
        requireActor(row, actor);
        return row.query();
    }

    // 【補足】自分のサイドクエリ一覧を新しい順にカーソル方式で返す。cursor はクエリ ID で、そのクエリの
    // (作成時刻, ID) より古いものを limit 件読む。"~" は ASCII で大きい文字なので、カーソル無しのときの
    // 「全 ID より大きい」初期値として使っている。limit + 1 件読んで次ページの有無を判定する。
    @Override
    public Page list(String tenant, String actor, String session, String cursor, int limit) {
        authorize(tenant, actor, session, false);
        if (limit < 1 || limit > 100) {
            throw error(400, "invalid_side_query_request");
        }
        long before = Long.MAX_VALUE;
        String beforeId = "~";
        if (cursor != null) {
            Query boundary = get(tenant, actor, session, cursor);
            before = boundary.createdAt();
            beforeId = boundary.queryId();
        }
        var ids = jdbc.queryForList("SELECT query_id FROM ma_side_query WHERE actor_scope_ref=?"
                        + " AND (gmt_create<? OR (gmt_create=? AND query_id<?)) ORDER BY gmt_create DESC,query_id DESC LIMIT ?",
                String.class, ManagedSchemaKeys.identity(actorScope(tenant, actor, session)), before, before, beforeId, limit + 1);
        boolean more = ids.size() > limit;
        if (more) {
            ids = ids.subList(0, limit);
        }
        List<Query> items = ids.stream().map(id -> {
            Row row = read(tenant, session, id, false);
            requireActor(row, actor);
            return row.query();
        }).toList();
        return new Page(items, more ? items.getLast().queryId() : null);
    }

    @Override
    public Query cancel(String tenant, String actor, String session, String id) {
        authorize(tenant, actor, session, false);
        Row row = read(tenant, session, id, true);
        requireActor(row, actor);
        return terminal(row, "cancelled", "cancelled", row.query().text(), null, null);
    }

    // 【補足】実行側（ランタイムのインスタンス + 起動 ID）がサイドクエリの処理権を取得する。
    // preparing 状態・未取得・読み取り期限内のときだけ成功し、ランダムなトークンを発行する。
    // DB にはトークンのハッシュだけを保存し、以降の実行側 API はこの Claim（インスタンス・起動 ID・世代・トークン）を
    // 毎回提示して requireClaim() で照合される。世代を進めるので古い取得者の操作は無効になる。
    @Override
    public Claim claim(String tenant, String session, String id, String instance, String boot) {
        BrokerValues.requireInstanceId(instance, "claimInstanceId");
        BrokerValues.requireShortId(boot, "claimBootId");
        lockRoot(tenant, session);
        Row row = read(tenant, session, id, true);
        authorize(tenant, row.actor(), session, true);
        if (!"preparing".equals(row.query().status()) || row.claimHash() != null
                || row.readDeadline() <= now()) {
            throw error(409, "side_query_claim_conflict");
        }
        String token = UUID.randomUUID() + ":" + UUID.randomUUID();
        long generation = row.generation() + 1;
        jdbc.update("UPDATE ma_side_query SET claim_instance_id=?,claim_boot_id=?,claim_generation=?,claim_token_hash=?"
                + " WHERE tenant_id=? AND query_id=?", instance, boot, generation, ManagedSchemaKeys.key(token), tenant, id);
        return new Claim(instance, boot, generation, token);
    }

    // 【補足】ジャーナルパック（古いトランザクションの本文を外部ストレージにまとめて退避したもの）の読み出し器。
    // 設定がある場合だけ setter 注入（@Autowired(required = false)）で用意され、無ければ null のまま。
    private JdbcJournalPacks packs;

    @Autowired(required = false)
    void setSessionResources(
            ManagedAgentSettings settings,
            ObjectProvider<
                    ToolPublicationObjectStore> objects) {
        if (settings != null) {
            this.packs = new JdbcJournalPacks(jdbc, objects.getIfAvailable(), settings);
        }
    }

    // 【補足】実行側に渡す「凍結された入力」（受け付け時点の質問・会話範囲・非公開履歴・モデル設定ダイジェスト）。
    // 受け付け後に会話が進んでも、サイドクエリは受け付け時点の内容に対して答える。
    @Override
    public FrozenInput frozen(String tenant, String session, String id, Claim claim) {
        Row row = checked(tenant, session, id, claim, true);
        String workspace = jdbc.queryForObject("SELECT workspace_id FROM ma_session_head WHERE tenant_id=? AND session_id=?"
                + " AND head_kind='MANAGED_SESSION'", String.class, tenant, session);
        return new FrozenInput(id, tenant, session, workspace,
                row.query().kind(), row.query().question(), row.query().source(), decode(row.history(), new TypeReference<List<Pair>>() {}),
                ManagedSideQueryModels.PROCESSING_VERSION, row.modelDigest(), row.query().deadlineAt(), row.inputId(), row.inputDigest());
    }

    // 【補足】会話範囲内のジャーナルトランザクションを after の次から順にページで返す（実行側が会話履歴を再構築する用）。
    // - リビジョンが連番で途切れていれば履歴欠落として 409。
    // - 1 ページの合計バイト数がトランザクション上限を超えそうなら、そこで打ち切る（最低 1 件は返す）。
    // - 本文が DB に無い（パックへ退避済み）トランザクションは packs から復元する。
    // 戻り値には次の開始位置と「まだ続きがあるか」を含める。
    @Override
    public TransactionPage transactions(String tenant, String session, String id, Claim claim, long after, int limit) {
        Row row = checked(tenant, session, id, claim, true);
        if (after < 0 || after > row.query().source().journalRevision() || limit < 1 || limit > 100) {
            throw error(400, "invalid_side_query_request");
        }
        var candidates = jdbc.query("SELECT " + ManagedSchemaProjection.SESSION_JOURNAL_TX.columns()
                        + " FROM ma_session_journal_tx WHERE tenant_id=? AND session_id=? AND journal_revision>?"
                        + " AND journal_revision<=? ORDER BY journal_revision LIMIT ?", journal.transactionMapper,
                tenant, session, after, row.query().source().journalRevision(), limit);
        var transactions = new ArrayList<StoredTransaction>();
        long bytes = 0;
        long next = after;
        for (var transaction : candidates) {
            if (transaction.journalRevision() != next + 1) {
                throw error(409, "side_query_history_unavailable");
            }
            if (bytes + transaction.byteLength() > ManagedSessionStoreModels.MAX_TRANSACTION_BYTES && !transactions.isEmpty()) {
                break;
            }
            if (transaction.recordBytes() == null) {
                byte[] resolved = packs == null ? null : packs.resolveBytes(tenant, session,
                        transaction.journalRevision(), transaction.recordDigest(),
                        transaction.byteLength());
                if (resolved == null) {
                    throw error(409, "side_query_history_unavailable");
                }
                transaction = journal.withRecordBytes(transaction, resolved);
            }
            transactions.add(journal.storedTransaction(transaction));
            bytes += transaction.byteLength();
            next++;
        }
        if (next < row.query().source().journalRevision() && transactions.isEmpty()) {
            throw error(409, "side_query_history_unavailable");
        }
        return new TransactionPage(transactions, next, next < row.query().source().journalRevision());
    }

    // 【補足】実行側が読めるリソースは 2 種類だけ: (a) このサイドクエリ自身が stage したもの、
    // (b) 会話範囲内（受け付け時点のリビジョン以下）のジャーナルが参照するもの。それ以外は 404。
    @Override
    public StoredResource resource(String tenant, String session, String id, Claim claim, String resourceId) {
        Row row = checked(tenant, session, id, claim, true);
        boolean own = !jdbc.queryForList("SELECT resource_id FROM ma_resource_ref WHERE tenant_id=? AND session_id=?"
                + " AND resource_id=? AND owner_kind='SIDE_QUERY' AND owner_ref=? AND owner_revision=?", tenant, session,
                resourceId, ManagedSchemaKeys.identity(queryKey(tenant, id)), claim.generation()).isEmpty();
        boolean source = !jdbc.queryForList("SELECT resource_id FROM ma_resource_ref WHERE tenant_id=? AND session_id=?"
                + " AND resource_id=? AND owner_kind='JOURNAL' AND owner_revision<=?", tenant, session, resourceId,
                row.query().source().journalRevision()).isEmpty();
        if (!own && !source) {
            throw error(404, "side_query_resource_not_found");
        }
        return loadResource(tenant, session, resourceId);
    }

    @Override
    public SessionModelConfig modelConfig(String tenant, String session, String id, Claim claim) {
        Row row = checked(tenant, session, id, claim, true);
        return models.read(tenant, session, row.modelDigest());
    }

    // 【補足】実行側が組み立てたモデル入力（マニフェスト managed-side-query-input、またはその分割片 chunk）を
    // リソースとして一時保存する。手順:
    //   1. 種類・サイズ・Base64 デコード後の長さと SHA-256 を検証する。
    //   2. 未登録なら、このサイドクエリの保存済み件数（1024 件未満）と合計サイズ上限を確認して INSERT する。
    //      登録済みなら、このサイドクエリが所有するもので、内容が同一であることを確認する（再送への冪等対応）。
    //   3. ma_resource_ref に「SIDE_QUERY がこのリソースを所有」する参照行を（無ければ）追加する。
    @Override
    public void stage(String tenant, String session, String id, Claim claim, CommitResource resource) {
        checked(tenant, session, id, claim, true);
        if (resource == null || !INPUT_KINDS.contains(resource.kind()) || resource.schemaVersion() != 1
                || resource.resourceId() == null || resource.resourceId().isBlank() || resource.resourceId().length() > 512
                || resource.byteLength() < 0 || resource.byteLength() > ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES) {
            throw error(400, "invalid_side_query_resource");
        }
        byte[] bytes;
        try {
            bytes = Base64.getDecoder().decode(resource.bytesBase64());
        } catch (RuntimeException invalid) {
            throw error(400, "invalid_side_query_resource");
        }
        if (bytes.length != resource.byteLength() || !JournalStoreRows.sha256(bytes).equals(resource.digest())) {
            throw error(400, "invalid_side_query_resource");
        }
        var existing = jdbc.queryForList("SELECT resource_id FROM ma_resource WHERE tenant_id=? AND session_id=?"
                + " AND resource_id=? FOR UPDATE", tenant, session, resource.resourceId());
        if (existing.isEmpty()) {
            var totals = jdbc.queryForMap("SELECT COUNT(*) AS resource_count,COALESCE(SUM(r.byte_length),0) AS total_bytes"
                            + " FROM ma_resource_ref f JOIN ma_resource r ON r.resource_id=f.resource_id"
                            + " AND r.tenant_id=f.tenant_id AND r.session_id=f.session_id"
                            + " WHERE f.tenant_id=? AND f.session_id=? AND f.owner_kind='SIDE_QUERY' AND f.owner_ref=?"
                            + " AND f.owner_revision=?",
                    tenant, session, ManagedSchemaKeys.identity(queryKey(tenant, id)), claim.generation());
            if (((Number) totals.get("resource_count")).longValue() >= 1024
                    || ((Number) totals.get("total_bytes")).longValue() + bytes.length
                        > ManagedSessionStoreModels.MAX_MODEL_REQUEST_BYTES + ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES) {
                throw error(413, "side_query_input_too_large");
            }
            jdbc.update("INSERT INTO ma_resource (tenant_id,session_id,resource_id,kind,"
                            + "schema_version,byte_length,sha256,storage_kind,inline_bytes,state,gmt_create)"
                            + " VALUES (?,?,?,?,?,?,?,'MYSQL_INLINE',?,'REFERENCED',?)", tenant,
                    session, resource.resourceId(), resource.kind(), resource.schemaVersion(), resource.byteLength(), resource.digest(), bytes, now());
        } else {
            if (jdbc.queryForList("SELECT resource_id FROM ma_resource_ref WHERE tenant_id=? AND session_id=?"
                            + " AND owner_kind='SIDE_QUERY' AND owner_ref=? AND owner_revision=? AND resource_id=?",
                    tenant, session, ManagedSchemaKeys.identity(queryKey(tenant, id)), claim.generation(), resource.resourceId()).isEmpty()) {
                throw error(409, "side_query_resource_conflict");
            }
            StoredResource stored = loadResource(tenant, session, resource.resourceId());
            if (!stored.digest().equals(resource.digest()) || !stored.kind().equals(resource.kind())) {
                throw error(409, "side_query_resource_conflict");
            }
        }
        if (jdbc.queryForList("SELECT resource_id FROM ma_resource_ref WHERE tenant_id=? AND session_id=? AND owner_kind='SIDE_QUERY'"
                        + " AND owner_ref=? AND owner_revision=? AND resource_id=?", tenant, session,
                ManagedSchemaKeys.identity(queryKey(tenant, id)), claim.generation(), resource.resourceId()).isEmpty()) {
            jdbc.update("INSERT INTO ma_resource_ref (owner_kind,owner_ref,owner_revision,"
                            + "tenant_id,session_id,resource_id,gmt_create) VALUES ('SIDE_QUERY',?,?,?,?,?,?)",
                    ManagedSchemaKeys.identity(queryKey(tenant, id)), claim.generation(), tenant, session, resource.resourceId(), now());
        }
    }

    // 【補足】stage 済みリソース群を「このサイドクエリの確定入力」として公開する。
    // 全リソースが自分の所有であること、マニフェストのダイジェスト一致、マニフェストが参照する分割片の集合と
    // 申告された resourceIds が過不足なく一致すること（verifyInputClosure）、会話範囲がまだ有効であること（verifyPrefix）
    // を確認してから is_input_ready = 1 にし、もう会話データを読む必要がないので読み取りリースを解放する。
    @Override
    public Query publishInput(String tenant, String session, String id, Claim claim, InputPublication input) {
        Row row = checked(tenant, session, id, claim, true);
        if (row.ready() || input == null || input.resourceIds() == null || input.resourceIds().size() > 1024
                || !input.resourceIds().contains(input.resourceId())) {
            throw error(409, "side_query_input_conflict");
        }
        for (String resourceId : input.resourceIds()) {
            var owned = jdbc.queryForList("SELECT resource_id FROM ma_resource_ref WHERE tenant_id=? AND session_id=?"
                            + " AND owner_kind='SIDE_QUERY' AND owner_ref=? AND owner_revision=? AND resource_id=?",
                    tenant, session, ManagedSchemaKeys.identity(queryKey(tenant, id)), claim.generation(), resourceId);
            if (owned.size() != 1) {
                throw error(409, "side_query_input_conflict");
            }
        }
        StoredResource manifest = loadResource(tenant, session, input.resourceId());
        if (!"managed-side-query-input".equals(manifest.kind()) || !manifest.digest().equals(input.digest())) {
            throw error(409, "side_query_input_conflict");
        }
        verifyInputClosure(tenant, session, input, manifest);
        verifyPrefix(tenant, session, row.query().source());
        jdbc.update("UPDATE ma_side_query SET input_resource_id=?,input_digest=?,is_input_ready=1,"
                        + "result_revision=result_revision+1,gmt_modified=? WHERE tenant_id=? AND query_id=?", input.resourceId(),
                input.digest(), now(), tenant, id);
        releaseLease(row);
        return read(tenant, session, id, false).query();
    }

    // 【補足】start: 入力確定済みの preparing を running に進める（条件付き UPDATE で二重開始を防ぐ）。
    // active: 実行側が「まだ続けてよいか」を確認する。終端状態なら false、期限切れ等なら例外。
    @Override
    public boolean start(String tenant, String session, String id, Claim claim) {
        Row row = checked(tenant, session, id, claim, false);
        if (!row.ready() || !"preparing".equals(row.query().status())) {
            return false;
        }
        return jdbc.update("UPDATE ma_side_query SET state='running',result_revision=result_revision+1,gmt_modified=?"
                + " WHERE tenant_id=? AND query_id=? AND state='preparing' AND is_input_ready=1", now(), tenant, id) == 1;
    }

    @Override
    public boolean active(String tenant, String session, String id, Claim claim) {
        lockRoot(tenant, session);
        Row row = read(tenant, session, id, true);
        requireClaim(row, claim);
        if (row.query().terminal()) {
            return false;
        }
        checked(tenant, session, id, claim, false);
        return true;
    }

    // 【補足】実行側からの結果書き戻し（ストリーミング途中経過と最終結果の両方）。
    // - 入力検証: 状態値・本文 1 MiB 以下・outcome / errorCode の長さ。
    // - completed は「success かつ本文あり」か「insufficient_context（会話が短すぎて要約できない等）」のみ有効。
    //   running を経ずに completed にできるのは recap の insufficient_context だけ。
    // - running 以外の状態 → terminal() で終端状態にして入力リソースを解放する。
    // - running（途中経過）→ 前回更新から 1 秒以上経っていれば本文を上書きする（DB 書き込み頻度の間引き）。
    @Override
    public Query snapshot(String tenant, String session, String id, Claim claim, ResultUpdate result) {
        Row row = checked(tenant, session, id, claim, false);
        if (row.query().terminal()) {
            return row.query();
        }
        if (result == null || result.status() == null || !Set.of("running", "completed", "failed", "cancelled", "interrupted").contains(result.status())
                || result.text() != null && result.text().getBytes(StandardCharsets.UTF_8).length > 1024 * 1024
                || result.outcome() != null && result.outcome().length() > 64
                || result.errorCode() != null && result.errorCode().length() > 128) {
            throw error(400, "invalid_side_query_result");
        }
        if ("completed".equals(result.status()) && !("success".equals(result.outcome()) && result.text() != null && !result.text().isBlank())
                && !"insufficient_context".equals(result.outcome())) {
            throw error(400, "invalid_side_query_result");
        }
        if ("completed".equals(result.status()) && !"running".equals(row.query().status())
                && !("recap".equals(row.query().kind()) && "insufficient_context".equals(result.outcome()))) {
            throw error(409, "side_query_state_conflict");
        }
        if (!"running".equals(result.status())) {
            return terminal(row, result.status(), result.outcome(), result.text(), result.usage(), result.errorCode());
        }
        if (!"running".equals(row.query().status())) {
            throw error(409, "side_query_state_conflict");
        }
        long now = now();
        if (now - row.query().updatedAt() >= 1000) {
            jdbc.update("UPDATE ma_side_query SET answer_text=?,usage_json=?,result_revision=result_revision+1,gmt_modified=?"
                    + " WHERE tenant_id=? AND query_id=?", result.text(), result.usage() == null ? null : encode(result.usage()), now,
                    row.tenant(), row.query().queryId());
        }
        return read(tenant, session, id, false).query();
    }

    @Override
    public Query interrupt(String tenant, String session, String id, String reason) {
        lockRoot(tenant, session);
        Row row = read(tenant, session, id, true);
        return terminal(row, "interrupted", "interrupted", row.query().text(), null, reason);
    }

    // 【補足】定期実行される後始末: 締め切り超過、入力準備の読み取り期限切れ、Session が ACTIVE でなくなった
    // サイドクエリを最大 32 件ずつ interrupted（side_query_expired）にする。戻り値は処理件数。
    @Override
    public int reconcileExpired() {
        var expired = jdbc.query("SELECT tenant_id,session_id,query_id FROM ma_side_query WHERE state IN ('preparing','running')"
                        + " AND (deadline_at<=? OR (state='preparing' AND is_input_ready=0 AND read_deadline_at<=?)"
                        + " OR NOT EXISTS (SELECT 1 FROM ma_session s WHERE s.tenant_id=ma_side_query.tenant_id"
                        + " AND s.session_id=ma_side_query.session_id AND s.status='ACTIVE' AND s.retired_at IS NULL)) LIMIT 32",
                (row, index) -> List.of(row.getString(1), row.getString(2), row.getString(3)), now(), now());
        int changed = 0;
        for (var identity : expired) {
            interrupt(identity.get(0), identity.get(1), identity.get(2), "side_query_expired");
            changed++;
        }
        return changed;
    }

    // 【補足】実行側 API の共通前処理。Session とクエリ行をロックし、Claim の照合・終端でないこと・実行権限・
    // 締め切り内であることを確認する。preparationRead = true（入力準備中の読み取り）なら、さらに preparing 状態であり、
    // 入力未確定なら読み取りリースがまだ有効（Session 退役の世代が変わっていない・期限内）であることも確認する。
    private Row checked(String tenant, String session, String id, Claim claim, boolean preparationRead) {
        lockRoot(tenant, session);
        Row row = read(tenant, session, id, true);
        requireClaim(row, claim);
        if (row.query().terminal()) {
            throw error(409, "side_query_terminal");
        }
        authorize(tenant, row.actor(), session, true);
        if (row.query().deadlineAt() <= now()) {
            throw error(409, "side_query_expired");
        }
        if (preparationRead) {
            if (!"preparing".equals(row.query().status())) {
                throw error(409, "side_query_state_conflict");
            }
            if (!row.ready()) {
                var leases = jdbc.queryForList("SELECT l.lease_id FROM ma_read_lease l JOIN ma_session s"
                                + " ON s.tenant_id=l.tenant_id AND s.session_id=l.session_id"
                                + " AND s.is_publication_retention_registered=1 WHERE l.lease_id=?"
                                + " AND s.tenant_id=? AND s.session_id=? AND s.retired_at IS NULL"
                                + " AND s.retirement_generation=l.retirement_generation AND l.expires_at>?",
                        row.lease(), tenant, session, now());
                if (row.readDeadline() <= now() || leases.size() != 1) {
                    throw error(409, "side_query_read_expired");
                }
            }
        }
        return row;
    }

    // 【補足】終端状態への遷移（既に終端なら何もしない冪等処理）。結果を保存し、入力リソース・読み取りリースを解放する。
    private Query terminal(Row row, String state, String outcome, String text, Map<String, Object> usage, String errorCode) {
        if (row.query().terminal()) {
            return row.query();
        }
        jdbc.update("UPDATE ma_side_query SET state=?,outcome=?,answer_text=?,usage_json=?,error_code=?,"
                        + "result_revision=result_revision+1,gmt_modified=? WHERE tenant_id=? AND query_id=?", state, outcome, text,
                usage == null ? null : encode(usage), errorCode, now(), row.tenant(), row.query().queryId());
        releaseInput(jdbc, row.tenant(), row.query().sessionId(), row.query().queryId(), row.lease());
        return read(row.tenant(), row.query().sessionId(), row.query().queryId(), false).query();
    }

    // 【補足】Session が閉じられる・退役するときに、実行中のサイドクエリをまとめて cancelled（session_closed）にする。
    // 呼び出し元: AgentLifecycleOperations と ToolPublicationRetentionStore（同じトランザクション内で呼ぶため static）。
    static void cancelSession(JdbcTemplate jdbc, String tenant, String session) {
        var active = jdbc.query("SELECT query_id,read_lease_id FROM ma_side_query WHERE tenant_id=? AND session_id=?"
                        + " AND state IN ('preparing','running') FOR UPDATE",
                (row, index) -> new String[] {row.getString(1), row.getString(2)}, tenant, session);
        for (String[] row : active) {
            jdbc.update("UPDATE ma_side_query SET state='cancelled',outcome='session_closed',result_revision=result_revision+1,"
                    + "gmt_modified=? WHERE tenant_id=? AND query_id=?", ToolPublicationRetentionStore.now(jdbc), tenant, row[0]);
            releaseInput(jdbc, tenant, session, row[0], row[1]);
        }
    }

    // 【補足】サイドクエリが所有するリソース参照を削除し（実体の回収は ManagedProjectionResourceCollector に任せる）、
    // 読み取りリースを消し、入力関連の列と非公開履歴を空に戻す。終端後に不要データを残さないための片付け。
    private static void releaseInput(JdbcTemplate jdbc, String tenant, String session, String id, String lease) {
        String key = queryKey(tenant, id);
        ManagedProjectionResourceCollector.release(jdbc, tenant, session, "SIDE_QUERY", key);
        jdbc.update("DELETE FROM ma_resource_ref WHERE tenant_id=? AND session_id=? AND owner_kind='SIDE_QUERY' AND owner_ref=?",
                tenant, session, ManagedSchemaKeys.identity(key));
        if (lease != null) {
            jdbc.update("DELETE FROM ma_read_lease WHERE lease_id=?", lease);
        }
        jdbc.update("UPDATE ma_side_query SET read_lease_id=NULL,input_resource_id=NULL,input_digest=NULL,is_input_ready=0,"
                + "private_history_json='[]' WHERE tenant_id=? AND query_id=?", tenant, id);
    }

    private void releaseLease(Row row) {
        if (row.lease() != null) {
            jdbc.update("DELETE FROM ma_read_lease WHERE lease_id=?", row.lease());
            jdbc.update("UPDATE ma_side_query SET read_lease_id=NULL WHERE tenant_id=? AND query_id=?", row.tenant(),
                    row.query().queryId());
        }
    }

    // 【補足】Session 行をロックしたうえで閲覧権限を確認する（削除済み・見えない Session は存在を隠して 404）。
    // execute = true なら、さらに ACTIVE であること・実行権限（canExecute）・Close/Archive/Delete の
    // 受け付けが保留中でないことを要求し、満たさなければ 403。
    private SessionRecord authorize(String tenant, String actor, String session, boolean execute) {
        SessionRecord visible = sessions.requireSessionForUpdate(tenant, session);
        if ("DELETED".equals(visible.status()) || visible.deletedAt() != null) {
            throw error(404, "session_not_found");
        }
        ManagedWorkspaceRegistry.requireSessionVisibility(visible, actor, workspaces);
        if (visible.workspace() != null ? !workspaces.canRead(tenant, actor, visible.workspace().getWorkspaceId())
                : !workspaces.isSessionOwner(tenant, actor, session)) {
            throw error(404, "session_not_found");
        }
        if (execute && (!"ACTIVE".equals(visible.status()) || !canExecute(visible, actor) || lifecyclePending(tenant, session))) {
            throw error(403, "side_query_execution_forbidden");
        }
        return visible;
    }

    // 【補足】実行権限: ワークスペースの無い Session なら所有者本人のみ。ワークスペース付きなら、作成権限があり、
    // 実行レジストリの情報が揃い、標準エージェント（qwen-code）か定義ダイジェスト付きのエージェントで、
    // 標準のコンテキスト設定を使っている Session に限る。
    private boolean canExecute(SessionRecord session, String actor) {
        return session.workspace() == null ? workspaces.isSessionOwner(session.tenantId(), actor, session.sessionId())
                : workspaces.accessOf(session.tenantId(), actor, session.workspace().getWorkspaceId()).canCreate()
                    && sessionQueries.hasExecutionRegistryFacts(session.tenantId(), session.sessionId())
                    && ("qwen-code".equals(session.agentId()) || session.agentDefinitionDigest() != null)
                    && WorkspaceExecutionProfile.CONTEXT_CONFIG_REF
                            .equals(session.workspace().getContextConfigRef());
    }

    private boolean lifecyclePending(String tenant, String session) {
        return !jdbc.queryForList("SELECT receipt_key FROM ma_request_receipt WHERE tenant_id=? AND session_id=?"
                        + " AND namespace='SESSION_COMMAND' AND state='PENDING'"
                        + " AND operation IN ('CLOSE_SESSION','ARCHIVE_SESSION','DELETE_SESSION') LIMIT 1", tenant, session).isEmpty();
    }

    private void lockRoot(String tenant, String session) {
        sessions.requireSessionForUpdate(tenant, session);
    }

    // 【補足】prefix: Session ヘッドをロックして、現時点の会話範囲（リビジョン・シーケンス・ダイジェスト・内容版）を作る。
    // verifyPrefix: 受け付け時の会話範囲が今もジャーナル上に同じ形で存在するか（書き換わっていないか）を確認する。
    private Prefix prefix(String tenant, String session) {
        var heads = jdbc.queryForList("SELECT journal_revision,committed_sequence,last_commit_digest FROM ma_session_head"
                + " WHERE tenant_id=? AND session_id=? AND head_kind='MANAGED_SESSION' FOR UPDATE", tenant, session);
        if (heads.size() != 1) {
            throw error(409, "side_query_history_unavailable");
        }
        var head = heads.getFirst();
        return SideQueryConversation.capture(jdbc, tenant, session, ((Number) head.get("journal_revision")).longValue(),
                ((Number) head.get("committed_sequence")).longValue(), (String) head.get("last_commit_digest"), packs);
    }

    private void verifyPrefix(String tenant, String session, Prefix prefix) {
        if (prefix.journalRevision() == 0) {
            return;
        }
        var committed = jdbc.queryForList("SELECT last_sequence,commit_digest FROM ma_session_journal_tx"
                + " WHERE tenant_id=? AND session_id=? AND journal_revision=?", tenant, session, prefix.journalRevision());
        if (committed.size() != 1 || ((Number) committed.getFirst().get("last_sequence")).longValue() != prefix.committedSequence()
                || !Objects.equals(committed.getFirst().get("commit_digest"), prefix.lastCommitDigest())) {
            throw error(409, "side_query_history_unavailable");
        }
    }

    // 【補足】メイン会話が処理中（実行中のターンや未処理のユーザーメッセージがある）か。自動 recap はこの間は出さない。
    private boolean mainBusy(String tenant, String session) {
        return !jdbc.queryForList("SELECT turn_id FROM ma_turn WHERE tenant_id=? AND session_id=?"
                        + " AND status IN ('ACCEPTED','RUNNING','CANCELLING','RECOVERY_BLOCKED') LIMIT 1", tenant, session).isEmpty()
                || !jdbc.queryForList("SELECT message_id FROM ma_user_message WHERE tenant_id=? AND session_id=?"
                        + " AND state IN ('queued','claimed','recovery_blocked') LIMIT 1", tenant, session).isEmpty();
    }

    private Query latestRecap(String tenant, String actor, String session) {
        var ids = jdbc.queryForList("SELECT query_id FROM ma_side_query WHERE actor_scope_ref=? AND kind='recap'"
                        + " AND state='completed' AND outcome='success' ORDER BY gmt_create DESC,query_id DESC LIMIT 1",
                String.class, ManagedSchemaKeys.identity(actorScope(tenant, actor, session)));
        return ids.isEmpty() ? null : read(tenant, session, ids.getFirst(), false).query();
    }

    private Query reusableRecap(String tenant, String actor, String session, Prefix prefix, String digest) {
        var ids = jdbc.queryForList("SELECT query_id FROM ma_side_query WHERE actor_scope_ref=? AND kind='recap'"
                        + " AND model_config_digest=? AND processing_version=? AND (state IN ('preparing','running')"
                        + " OR (state='completed' AND outcome='success')) ORDER BY gmt_create DESC,query_id DESC LIMIT 32",
                String.class, ManagedSchemaKeys.identity(actorScope(tenant, actor, session)), digest, ManagedSideQueryModels.PROCESSING_VERSION);
        for (String id : ids) {
            Query query = read(tenant, session, id, false).query();
            if (query.source().contentVersion().equals(prefix.contentVersion())) {
                return query;
            }
        }
        return null;
    }

    // 【補足】btw 用の非公開履歴: 本人がこの Session で過去に成功した質問と回答を最大 20 件、古い順に並べて返す
    // （SQL は新しい順に取るので Collections.reverse で反転）。モデルに前回までのやり取りを文脈として渡す。
    private List<Pair> privateHistory(String tenant, String actor, String session) {
        var pairs = jdbc.query("SELECT question,answer_text FROM ma_side_query WHERE actor_scope_ref=?"
                        + " AND tenant_id=? AND session_id=? AND actor_id=? AND kind='btw'"
                        + " AND state='completed' AND outcome='success' ORDER BY gmt_create DESC,query_id DESC LIMIT 20",
                (row, index) -> new Pair(row.getString(1), row.getString(2)),
                ManagedSchemaKeys.identity(actorScope(tenant, actor, session)), tenant, session, actor);
        Collections.reverse(pairs);
        return pairs;
    }

    // 【補足】冪等キー → クエリ ID の受領記録を COMPLETED で残す（result_json にクエリ ID を入れる）。
    private void receipt(String tenant, String actor, String session, String scope, String key, String digest, String query) {
        ManagedReceipts.insert(jdbc, ReceiptNamespace.SIDE_QUERY, tenant, ReceiptScope.ACTOR, scope, key,
                digest, "SIDE_QUERY", ManagedSchemaKeys.identity(actor), session, null, "COMPLETED", null, null, now());
        jdbc.update("UPDATE ma_request_receipt SET result_json=? WHERE receipt_key=?", query,
                ManagedSchemaKeys.receiptKey(ReceiptNamespace.SIDE_QUERY, tenant, ReceiptScope.ACTOR, scope, key));
    }

    // 【補足】DB 内保存（MYSQL_INLINE）かつ REFERENCED 状態のリソースだけを読み、長さとダイジェストを検証して返す。
    private StoredResource loadResource(String tenant, String session, String id) {
        var rows = jdbc.query("SELECT kind,schema_version,byte_length,sha256,inline_bytes,storage_kind,state"
                        + " FROM ma_resource WHERE tenant_id=? AND session_id=? AND resource_id=?",
                (row, index) -> {
                    byte[] bytes = row.getBytes(5);
                    if (!"MYSQL_INLINE".equals(row.getString(6)) || !"REFERENCED".equals(row.getString(7))
                            || bytes == null || bytes.length != row.getLong(3) || !JournalStoreRows.sha256(bytes).equals(row.getString(4))) {
                        throw error(409, "side_query_resource_unavailable");
                    }
                    return new StoredResource(id, row.getString(1), row.getInt(2), row.getLong(3), row.getString(4), bytes);
                }, tenant, session, id);
        if (rows.size() != 1) {
            throw error(404, "side_query_resource_not_found");
        }
        return rows.getFirst();
    }

    // 【補足】入力マニフェストの「閉包（closure）」検証。マニフェストが分割形式（qwen-side-query-input/1）なら、
    // parts の各分割片を順に読み、メタデータ一致を確認しながら連結し、連結結果の長さ・SHA-256 がマニフェストの
    // 宣言と一致することを確認する。最後に「マニフェスト + 参照された分割片」の集合が申告 resourceIds と完全一致すること。
    // 余分なリソースを紛れ込ませたり、分割片を差し替えたりできないようにするための検査。
    private void verifyInputClosure(String tenant, String session, InputPublication input, StoredResource manifest) {
        try {
            var root = json.readTree(manifest.bytes());
            if (root == null || !root.isObject()) {
                throw error(409, "side_query_input_conflict");
            }
            var required = new HashSet<String>();
            required.add(manifest.resourceId());
            if ("qwen-side-query-input/1".equals(root.path("format").asText())) {
                var parts = root.path("parts");
                if (!parts.isArray() || parts.isEmpty() || parts.size() > 1023
                        || root.path("byteLength").asLong() > ManagedSessionStoreModels.MAX_MODEL_REQUEST_BYTES) {
                    throw error(409, "side_query_input_conflict");
                }
                var bytes = new ByteArrayOutputStream();
                for (var ref : parts) {
                    String id = ref.path("resourceId").asText();
                    if (!input.resourceIds().contains(id)) {
                        throw error(409, "side_query_input_conflict");
                    }
                    StoredResource part = loadResource(tenant, session, id);
                    if (!"managed-side-query-chunk".equals(part.kind()) || ref.path("schemaVersion").asInt() != part.schemaVersion()
                            || ref.path("byteLength").asLong() != part.byteLength() || !ref.path("digest").asText().equals(part.digest())
                            || !ref.path("kind").asText().equals(part.kind())
                            || bytes.size() + part.bytes().length > ManagedSessionStoreModels.MAX_MODEL_REQUEST_BYTES) {
                        throw error(409, "side_query_input_conflict");
                    }
                    required.add(id);
                    bytes.writeBytes(part.bytes());
                }
                if (root.path("byteLength").asLong() != bytes.size()
                        || !root.path("digest").asText().equals(JournalStoreRows.sha256(bytes.toByteArray()))) {
                    throw error(409, "side_query_input_conflict");
                }
            }
            if (!required.equals(new HashSet<>(input.resourceIds()))) {
                throw error(409, "side_query_input_conflict");
            }
        } catch (IOException invalid) {
            throw error(409, "side_query_input_conflict");
        }
    }

    private Row read(String tenant, String session, String id, boolean lock) {
        var rows = jdbc.query("SELECT " + ManagedSchemaProjection.SIDE_QUERY.columns()
                        + " FROM ma_side_query WHERE tenant_id=? AND session_id=? AND query_id=?"
                        + (lock ? " FOR UPDATE" : ""), (row, index) -> {
                    Query query = new Query(id, session, row.getString("kind"), row.getString("trigger_kind"), row.getString("question"),
                            row.getString("state"), row.getString("outcome"), decode(row.getString("source_json"), Prefix.class),
                            row.getLong("result_revision"), row.getString("answer_text"), row.getString("usage_json") == null ? null
                            : decode(row.getString("usage_json"), new TypeReference<Map<String, Object>>() {}), row.getString("error_code"),
                            row.getLong("gmt_create"), row.getLong("gmt_modified"), row.getLong("deadline_at"));
                    return new Row(tenant, row.getString("actor_id"), query,
                            row.getString("claim_instance_id"), row.getString("claim_boot_id"), row.getLong("claim_generation"),
                            row.getString("claim_token_hash"), row.getString("read_lease_id"), row.getLong("read_deadline_at"),
                            row.getString("model_config_digest"), row.getString("private_history_json"), row.getBoolean("is_input_ready"),
                            row.getString("input_resource_id"), row.getString("input_digest"));
                }, tenant, session, id);
        if (rows.size() != 1) {
            throw error(404, "side_query_not_found");
        }
        return rows.getFirst();
    }

    // 【補足】サイドクエリは作成者本人にしか見せない。他人のものは存在を隠して 404。
    private static void requireActor(Row row, String actor) {
        if (!actor.equals(row.actor())) {
            throw error(404, "side_query_not_found");
        }
    }

    private static void requireClaim(Row row, Claim claim) {
        if (claim == null || !Objects.equals(row.instance(), claim.instanceId()) || !Objects.equals(row.boot(), claim.bootId())
                || row.generation() != claim.generation() || claim.token() == null
                || !Objects.equals(row.claimHash(), ManagedSchemaKeys.key(claim.token()))) {
            throw error(409, "side_query_claim_conflict");
        }
    }

    // 【補足】作成要求の入力検証。kind は btw / recap、冪等キーは 1〜512 文字で "automatic:" 始まりは禁止
    // （自動 recap 用の内部キーと衝突させないため）。btw は質問必須（4096 文字以内）で自動実行不可、recap は質問を持たない。
    private static void validate(Create request) {
        if (request == null || request.kind() == null || !Set.of("btw", "recap").contains(request.kind())
                || request.idempotencyKey() == null || request.idempotencyKey().isBlank() || request.idempotencyKey().length() > 512
                || request.idempotencyKey().startsWith("automatic:")
                || request.trigger() != null && !Set.of("manual", "automatic").contains(request.trigger())
                || "btw".equals(request.kind()) && (request.question() == null || request.question().isBlank() || request.question().length() > 4096
                        || "automatic".equals(request.trigger()))
                || "recap".equals(request.kind()) && request.question() != null) {
            throw error(400, "invalid_side_query_request");
        }
    }

    private String encode(Object value) {
        try {
            return json.writeValueAsString(value);
        } catch (IOException invalid) {
            throw new IllegalStateException(invalid);
        }
    }

    private <T> T decode(String value, Class<T> type) {
        try {
            return json.readValue(value, type);
        } catch (IOException invalid) {
            throw new IllegalStateException(invalid);
        }
    }

    private <T> T decode(String value, TypeReference<T> type) {
        try {
            return json.readValue(value, type);
        } catch (IOException invalid) {
            throw new IllegalStateException(invalid);
        }
    }

    // 【補足】時刻はアプリサーバーの時計ではなく DB の現在時刻を使う（複数サーバー間で期限判定をずらさないため）。
    private long now() {
        return ToolPublicationRetentionStore.now(jdbc);
    }

    private static String queryKey(String tenant, String query) {
        return ManagedIdentityRefs.ref(ManagedIdentityRefs.OWNER_REF_BYTES, tenant, query);
    }

    private static String actorScope(String tenant, String actor, String session) {
        return ManagedIdentityRefs.actorScopeRef(tenant, session, actor);
    }

    // 【補足】エラーは HTTP ステータスとコードだけで区別し、メッセージは共通文言にして内部情報を漏らさない。
    private static ManagedAgentException error(int status, String code) {
        return new ManagedAgentException(status, code, "The side query request could not be completed.");
    }

    // 【補足】ma_side_query 1 行分の内部表現。公開用の Query に加え、処理権（instance/boot/generation/claimHash）、
    // 読み取りリース、モデル設定ダイジェスト、非公開履歴 JSON、入力確定フラグなど外部に出さない列を持つ。
    private record Row(String tenant, String actor, Query query, String instance, String boot,
            long generation, String claimHash, String lease, long readDeadline, String modelDigest,
            String history, boolean ready, String inputId, String inputDigest) {}
}
