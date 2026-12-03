package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Admission;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Query;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Result;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Store;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryRepository;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AuthorizeLifecycleRequest;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaRows;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptNamespace;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaContract.ReceiptScope;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.util.List;
import java.util.Map;
import java.util.UUID;

// 【補足】このファイルの役割: 個人メモリ（Personal memory: エージェントがユーザーごとに覚えておく情報）の
// 永続化を担う MemoryRepository の JDBC 実装。扱うテーブル:
//   - ma_memory_store: ユーザー（tenant + actor）ごとのメモリストア（1 人 1 つ）
//   - ma_memory_entry: ストアに属するメモリ項目の ID 台帳（本文は外部プロバイダー側、例: Mem0MemoryProvider）
//   - ma_request_receipt: 操作の受領記録（冪等性 = 同じリクエストの再送で二重実行しないための記録）
// 主な利用元: ManagedMemoryController（ストア作成・一覧）、ManagedMemoryService / ManagedMemorySessionController
// （Session 中のメモリツール呼び出し: admit → プロバイダー実行 → complete）、AgentSessionAdmissions（bind）。
// 【補足】メモリ本文は外部サービスにあるため、このクラスは「誰のどのストアか」「その ID は本当にこのストアの
// ものか」を DB で保証し、他人のメモリを読み書きさせない役割を持つ。
@Repository
public class ManagedMemoryStore implements MemoryRepository {
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final Clock clock;
    private final ManagedAgentSettings settings;
    private final JdbcManagedSessionStore sessions;
    private final TransactionTemplate transaction;

    public ManagedMemoryStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc,
            @Qualifier("managedAgentObjectMapper") ObjectMapper json,
            @Qualifier("managedAgentClock") Clock clock, ManagedAgentSettings settings,
            JdbcManagedSessionStore sessions,
            @Qualifier("managedAgentTransactionManager") PlatformTransactionManager manager) {
        this.jdbc = jdbc;
        this.json = json;
        this.clock = clock;
        this.settings = settings;
        this.sessions = sessions;
        this.transaction = new TransactionTemplate(manager);
        this.transaction.setTimeout(10);
    }

    @Override
    public void requireEnabled() {
        if (!settings.isMemoryEnabled() || !settings.getSessionStore().isEnabled()) {
            throw new ManagedAgentException(503, "memory_disabled", "Personal memory is disabled.");
        }
    }

    @Override
    public List<Store> list(String tenant, String actor) {
        String owner = owner(tenant, actor);
        requireEnabled();
        return jdbc.query("SELECT memory_store_id,gmt_create FROM ma_memory_store"
                        + " WHERE tenant_id=? AND owner_actor_key=?",
                (row, index) -> new Store(ManagedSchemaRows.identity(row, "memory_store_id"), row.getLong("gmt_create")),
                tenant, owner);
    }

    // 【補足】ストアを作成する（既にあれば既存を返す冪等な操作）。同時に 2 リクエストが来て INSERT が
    // 一意制約違反（DuplicateKeyException）になった場合は、相手が作ったストアを読み直して返す。
    // namespace は外部メモリプロバイダー上の名前空間で、乱数 UUID から作る（【推測】ストア間で衝突・推測されないため）。
    @Override
    public Store create(String tenant, String actor) {
        var existing = list(tenant, actor);
        if (!existing.isEmpty()) {
            return existing.getFirst();
        }
        Store result = new Store("memstore_" + UUID.randomUUID(), clock.millis());
        try {
            transaction.executeWithoutResult(status -> jdbc.update("INSERT INTO ma_memory_store"
                            + " (tenant_id,memory_store_id,owner_actor_key,namespace,gmt_create) VALUES (?,?,?,?,?)",
                    tenant, result.id(), owner(tenant, actor), "managed_" + UUID.randomUUID(), result.createdAt()));
            return result;
        } catch (DuplicateKeyException duplicate) {
            var recorded = list(tenant, actor);
            if (recorded.size() == 1) {
                return recorded.getFirst();
            }
            throw new ManagedAgentException(409, "memory_conflict", "MemoryStore creation conflicted.");
        }
    }

    // 【補足】Session 作成時（AgentSessionAdmissions）に、指定されたメモリストアを Session へ結び付ける。
    // - 同じトランザクション内で Session 行の作成と一緒に確定させるため、トランザクション外の呼び出しは拒否。
    // - ストアが呼び出し者本人のものでなければ 404（存在を隠す）。
    // - 結び付けた Session は owner_only = 1（本人専用）になり、個人メモリが他人に共有されないようにする。
    // - 既に別ストアが結び付いていれば 409（後から変更不可）。
    public static void bind(JdbcTemplate jdbc, String tenant, String actor, String session, String store) {
        if (store == null) {
            return;
        }
        if (!TransactionSynchronizationManager.isActualTransactionActive()) {
            throw new IllegalStateException("Memory binding requires the Session creation transaction.");
        }
        // The client names the Store; the VARCHAR(64) column admits only a
        // bounded, well-formed identity without trailing spaces, never a
        // PAD SPACE fold of a stored id.
        // Store の名前はクライアントが指定する。VARCHAR(64) 列には長さが範囲内で形式が正しく、末尾に空白
        // がない識別子だけを受け付ける。PAD SPACE 照合順序で保存済み ID と等しく扱われる別表記は認め
        // ない。
        try {
            BrokerValues.requireShortId(store, "memoryStoreId");
        } catch (IllegalArgumentException invalid) {
            throw unavailable();
        }
        if (jdbc.queryForObject("SELECT COUNT(*) FROM ma_memory_store"
                + " WHERE tenant_id=? AND memory_store_id=? AND owner_actor_key=?",
                Integer.class, tenant, store, owner(tenant, actor)) != 1) {
            throw unavailable();
        }
        if (jdbc.update("UPDATE ma_session SET memory_store_id=?,owner_only=1 WHERE tenant_id=? AND session_id=?"
                + " AND memory_store_id IS NULL AND COALESCE(owner_actor_key,creator_actor_key)=?",
                store, tenant, session, owner(tenant, actor)) != 1) {
            throw new ManagedAgentException(409, "memory_binding_conflict", "The Session memory binding is immutable.");
        }
    }

    // 【補足】Session 中のメモリ操作（recall / remember / get / forget / binding）を受け付ける前段処理。
    // 外部プロバイダーを呼ぶ前に、1 トランザクション（10 秒タイムアウト）で次を行う:
    //   1. ライタートークンで Session への書き込み権限を確認（authorizeOrdinary）
    //   2. Session に結び付いたストアと namespace を取得（本人専用 Session のみ）
    //   3. operation = binding なら、結び付きの有無だけ返して終了
    //   4. 冪等キー（入力 ID + 呼び出し ID）で受領記録を探し、あれば前回結果を再生（引数が違えば 409）
    //   5. 入力 ID が受理済みのユーザー入力か確認し、get/forget では対象 ID がこのストアのものか確認
    //   6. DISPATCHED 状態の受領記録を作る。拒否が確定していれば即座に結果を保存して返す
    // 戻り値 Admission の result が null なら「プロバイダーを実際に呼び、complete() で結果を確定せよ」の意味。
    @Override
    public Admission admit(String tenant, String session, String writerToken, Query request) {
        request.validate();
        return transaction.execute(status -> {
            sessions.authorizeOrdinary(tenant, session, writerToken, new AuthorizeLifecycleRequest(
                    request.workspaceId(), request.writerId(), request.writerGeneration(), null));
            var bindings = jdbc.query("SELECT m.memory_store_id,m.namespace FROM ma_session s JOIN ma_memory_store m"
                            + " ON m.tenant_id=s.tenant_id AND m.memory_store_id=s.memory_store_id"
                            + " AND m.owner_actor_key=COALESCE(s.owner_actor_key,s.creator_actor_key)"
                            + " WHERE s.tenant_id=? AND s.session_id=? AND s.owner_only=1",
                    (row, index) -> Map.entry(ManagedSchemaRows.identity(row, "memory_store_id"), row.getString("namespace")), tenant, session);
            if (bindings.isEmpty() && jdbc.queryForObject("SELECT COUNT(*) FROM ma_session"
                    + " WHERE tenant_id=? AND session_id=? AND memory_store_id IS NOT NULL", Integer.class, tenant, session) != 0) {
                throw unavailable();
            }
            if ("binding".equals(request.operation())) {
                String bound = bindings.isEmpty() || !settings.isMemoryEnabled() ? null : bindings.getFirst().getKey();
                return new Admission(tenant, session, bound, null, null, null, request, Result.binding(bound));
            }
            requireEnabled();
            if (bindings.size() != 1) {
                throw unavailable();
            }
            String store = bindings.getFirst().getKey();
            String namespace = bindings.getFirst().getValue();
            String key = ManagedSchemaKeys.key("recall".equals(request.operation()) ? "recall" : "tool",
                    request.inputId(), request.callId());
            String digest = ManagedSchemaKeys.key(store, request.operation(), request.inputId(), request.callId(),
                    value(request.query()), value(request.content()), value(request.memoryId()), value(request.expectedContent()));
            var prior = ManagedReceipts.find(jdbc, ReceiptNamespace.MEMORY, tenant, ReceiptScope.SESSION, session, key, true);
            if (prior != null) {
                if (!digest.equals(prior.requestDigest())) {
                    throw new ManagedAgentException(409, "idempotency_conflict", "Memory operation arguments changed.");
                }
                // 【補足】受領記録はあるが結果が無い = 前回はプロバイダー呼び出し中に中断した。書き込み系は
                // 実際に反映されたか分からないので "unknown"、読み取り系は "unavailable" として返す（再実行しない）。
                Result replay = prior.resultJson() == null ? Result.status(write(request) ? "unknown" : "unavailable")
                        : decode(prior.resultJson());
                return new Admission(tenant, session, store, namespace, key, digest, request, replay);
            }
            requireInput(tenant, session, request.inputId());
            Result refused = ("get".equals(request.operation()) || "forget".equals(request.operation()))
                    && !ownsEntry(tenant, store, request.memoryId())
                    ? Result.status("forget".equals(request.operation()) ? "not_deleted" : "unavailable") : null;
            ManagedReceipts.insert(jdbc, ReceiptNamespace.MEMORY, tenant, ReceiptScope.SESSION, session, key, digest,
                    request.operation(), null, session, null, "DISPATCHED", null, null, clock.millis());
            Admission admitted = new Admission(tenant, session, store, namespace, key, digest, request, null);
            if (refused != null) {
                save(admitted, refused);
                return new Admission(tenant, session, store, namespace, key, digest, request, refused);
            }
            return admitted;
        });
    }

    // 【補足】プロバイダー実行後の結果を確定し、受領記録に保存する。
    // - stored（remember 成功）: 返ってきた memoryId を ma_memory_entry に登録し、このストアの所有として台帳化。
    // - deleted（forget 成功）: 台帳の項目を論理削除（is_deleted = 1）。
    // - items（recall/get の結果一覧）: 台帳にある自ストアの項目だけに絞り込む（他人の項目の混入を防ぐ）。
    // 既に結果が保存済み（並行・再送）なら、新しい結果ではなく保存済みの結果を返す。
    @Override
    public Result complete(Admission admitted, Result result) {
        return transaction.execute(status -> {
            var receipt = ManagedReceipts.find(jdbc, ReceiptNamespace.MEMORY, admitted.tenantId(), ReceiptScope.SESSION,
                    admitted.sessionId(), admitted.key(), true);
            if (receipt == null || !receipt.requestDigest().equals(admitted.digest())) {
                throw new IllegalStateException("Memory receipt disappeared or changed.");
            }
            if (receipt.resultJson() != null) {
                return decode(receipt.resultJson());
            }
            Result saved = result;
            if ("stored".equals(result.status())) {
                if (!MemoryModels.identifier(result.memoryId())) {
                    saved = Result.status("unknown");
                } else {
                    jdbc.update("INSERT INTO ma_memory_entry (tenant_id,memory_store_id,memory_id,gmt_create,gmt_modified)"
                                    + " VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE memory_id=memory_id",
                            admitted.tenantId(), admitted.storeId(), result.memoryId(), clock.millis(), clock.millis());
                    if (!ownsEntry(admitted.tenantId(), admitted.storeId(), result.memoryId())) {
                        saved = Result.status("unknown");
                    }
                }
            } else if ("deleted".equals(result.status())) {
                jdbc.update("UPDATE ma_memory_entry SET is_deleted=1,gmt_modified=? WHERE"
                                + " tenant_id=? AND memory_store_id=? AND memory_id=?",
                        clock.millis(), admitted.tenantId(), admitted.storeId(), admitted.query().memoryId());
            } else if (result.items() != null) {
                saved = Result.items(result.items().stream()
                        .filter(item -> ownsEntry(admitted.tenantId(), admitted.storeId(), item.memoryId())).toList());
            }
            save(admitted, saved);
            return saved;
        });
    }

    // 【補足】メモリ操作の起点となった入力が、この Session で受理済みであることを確認する。
    // 入力 ID が "umsg_<id>:<revision>" 形式ならユーザーメッセージ（claimed/consumed 状態）、
    // それ以外はターン（ma_turn の prompt_id）として照合する。エージェントが勝手な入力 ID で
    // メモリ操作を発生させることを防ぐ。
    private void requireInput(String tenant, String session, String input) {
        int separator = input.lastIndexOf(':');
        Integer count;
        if (input.startsWith("umsg_") && separator > 0) {
            long revision;
            try {
                revision = Long.parseLong(input.substring(separator + 1));
            }
            catch (NumberFormatException invalid) {
                throw MemoryModels.invalid();
            }
            count = jdbc.queryForObject("SELECT COUNT(*) FROM ma_user_message WHERE tenant_id=? AND session_id=?"
                            + " AND message_id=? AND revision=? AND state IN ('claimed','consumed')",
                    Integer.class, tenant, session, input.substring(0, separator), revision);
        } else {
            count = jdbc.queryForObject("SELECT COUNT(*) FROM ma_turn WHERE tenant_id=? AND session_id=? AND prompt_id=?",
                    Integer.class, tenant, session, input);
        }
        if (count == null || count != 1) {
            throw new ManagedAgentException(409, "memory_input_unavailable", "Memory requires an accepted user input.");
        }
    }

    private boolean ownsEntry(String tenant, String store, String id) {
        return id != null && jdbc.queryForObject("SELECT COUNT(*) FROM ma_memory_entry WHERE"
                        + " tenant_id=? AND memory_store_id=? AND memory_id=? AND is_deleted=0",
                Integer.class, tenant, store, id) == 1;
    }

    // 【補足】受領記録を COMPLETED にして結果 JSON を保存する。result_json IS NULL 条件により最初の 1 回だけ書ける。
    private void save(Admission admitted, Result result) {
        try {
            jdbc.update("UPDATE ma_request_receipt SET state='COMPLETED',result_json=?,gmt_modified=? WHERE receipt_key=?"
                            + " AND request_digest=? AND result_json IS NULL", json.writeValueAsString(result), clock.millis(),
                    ManagedSchemaKeys.receiptKey(ReceiptNamespace.MEMORY, admitted.tenantId(), ReceiptScope.SESSION,
                            admitted.sessionId(), admitted.key()), admitted.digest());
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Cannot persist memory result.", error);
        }
    }

    private Result decode(String value) {
        try {
            return json.readValue(value, Result.class);
        }
        catch (JsonProcessingException error) {
            throw new IllegalStateException("Invalid stored memory result.", error);
        }
    }

    private static boolean write(Query query) { return "remember".equals(query.operation()) || "forget".equals(query.operation()); }
    private static String value(String value) { return value == null ? "" : value; }
    // 【補足】認証済みアクター ID を検証し、所有者キーとして返す（空・512 文字超なら 401）。
    private static String owner(String tenant, String actor) {
        if (!MemoryModels.text(actor, 512)) {
            throw new ManagedAgentException(401, "actor_required", "A trusted actor is required.");
        }
        // The raw actor column keeps the registry's tenant/actor validation.
        // 生のアクター列にも、レジストリで定めたテナントとアクターの検証を適用する。
        ManagedWorkspaceRegistry.actorKey(tenant, actor);
        return actor;
    }
    private static ManagedAgentException unavailable() {
        return new ManagedAgentException(404, "memory_store_not_found", "MemoryStore was not found.");
    }
}
