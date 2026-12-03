package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore.TaskRow;
import com.alibaba.qwen.code.runtimebroker.ManagedCheckpointHistory;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.autoconfigure.web.servlet.MockMvcPrint;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

// 【補足】このファイルの役割: 内部 API「Managed Session Store」（/internal/managed-session-store/v1/...）の
// 結合テスト。このストアは、TypeScript 側のエージェント実行環境（Hosted Harness）がセッションの
// ジャーナル（会話・イベント履歴を追記していくログ）とリソース（チェックポイント、ツール結果、
// 分割メッセージ等のバイナリ）を Java の制御プレーンへ永続化するための HTTP 窓口で、実装は
// persistence モジュールの JdbcManagedSessionStore。
// 主要な概念:
//   - writer（書き込み者）: 1 セッションに同時に書けるのは 1 つの writer だけ。writers:acquire でリース
//     （期限付きの占有権）と世代番号（writerGeneration）を得て、以後の要求は writer トークンヘッダーで本人確認する。
//     新しい世代の writer が現れると古い writer の書き込みは拒否される（フェンシング、fencing）。
//   - transaction（ジャーナルトランザクション）: transactions:commit で journalRevision を 1 ずつ進める追記単位。
//     expectedJournalRevision による楽観的排他と、transactionId / commandId による冪等な再送（replayed）を持つ。
//   - restore: 再起動時に最新の状態（リビジョン・チェックポイント・回復状態）を読み戻す API。
//   - バイト予算: 1 リソース・1 トランザクション・1 ページあたりのサイズ上限（ManagedSessionStoreModels の定数）。
// DB は H2（MySQL 互換モード）で、HTTP 呼び出しは MockMvc で模擬する。
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:managed-session-store;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.session-store.enabled=true"
})
// No print-on-failure: the byte-budget commits carry ~1.3 MB bodies, and
// one such line in the Actions log stalled the runner's log pipeline long
// enough to time out every Maven step that ran this class.
// 失敗時に本文を出力しない。バイト予算のコミットには約 1.3 MB の本文があり、かつて Actions
// のログにその 1 行を出しただけでランナーのログ処理が滞り、このクラスを実行した Maven の各ステップが
// タイムアウトした。
@AutoConfigureMockMvc(print = MockMvcPrint.NONE)
class ManagedSessionStoreIntegrationTest {
    // 【補足】テスト共通の識別子。TOKEN_A / TOKEN_B は 2 つの writer（書き込み者）を区別するトークン（32 文字）で、
    // BASE は固定セッション SESSION 用の API パス。多くのテストは衝突を避けるため UUID 付きの別セッションを使う。
    private static final String TENANT = "tenant-store";
    private static final String WORKSPACE = "workspace-store";
    private static final String SESSION = "session-store";
    private static final String WRITER_A = "writer-a";
    private static final String WRITER_B = "writer-b";
    private static final String TOKEN_A =
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    private static final String TOKEN_B =
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    private static final String BASE =
            "/internal/managed-session-store/v1/sessions/" + SESSION;

    @Autowired
    private MockMvc mvc;

    @Autowired
    private ObjectMapper objectMapper;

    @Autowired
    private @Qualifier("managedJdbcTemplate") JdbcTemplate jdbc;

    @Autowired
    private JdbcManagedExtensionRecordStore records;

    @Autowired
    private JdbcManagedSessionStore sessionStore;

    // 【補足】ネイティブジャーナルスナップショット（ある時点までのコミット済みジャーナルをまとめた写し。
    // 復元時に全履歴を再生せずに済ませるためのもの）の公開・読み取り・ページングを検証する:
    //   1. 公開前の restore にはスナップショットがなく、公開後は includeNativeSnapshot=true のときだけ含まれる。
    //   2. スナップショット本体とページは現在の writer トークンでのみ読め、トークンなしは 400、別 writer は 409。
    //   3. 参照先のマニフェスト（ma_resource_ref の行）を消すと、通常の restore は影響を受けないが、
    //      スナップショットを要求した restore は不整合として 409 になる（壊れた写しを返さない）。
    @Test
    void nativeJournalSnapshotRoutesPublishReadAndPageWithinWriterScope() throws Exception {
        String session = "native-snapshot-" + UUID.randomUUID();
        String base = historySession(session);
        mvc.perform(get(base + "/restore").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A).param("workspaceId", WORKSPACE))
                .andExpect(status().isOk()).andExpect(jsonPath("$.journalRevision").value(1))
                .andExpect(jsonPath("$.head").doesNotExist()).andExpect(jsonPath("$.nativeSnapshot").doesNotExist());
        ObjectNode request = objectMapper.createObjectNode().put("workspaceId", WORKSPACE)
                .put("writerId", WRITER_A).put("writerGeneration", 1).put("snapshotId", "native-one")
                .put("expectedJournalRevision", 1).put("expectedCommittedSequence", 0);
        MvcResult published = mvc.perform(post(base + "/journal-snapshots:publish").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(request.toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.snapshot.payloadFormat").value("committed-prefix-v1"))
                .andExpect(jsonPath("$.snapshot.coveredJournalRevision").value(1)).andReturn();
        mvc.perform(get(base + "/restore").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A).param("workspaceId", WORKSPACE)
                .param("includeNativeSnapshot", "true"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.journalRevision").value(1))
                .andExpect(jsonPath("$.nativeSnapshot.snapshot.snapshotId").value("native-one"))
                .andExpect(jsonPath("$.nativeSnapshot.snapshot.coveredJournalRevision").value(1));
        mvc.perform(get(base + "/journal-snapshots/native-one").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A).param("workspaceId", WORKSPACE))
                .andExpect(status().isOk()).andExpect(jsonPath("$.snapshot.snapshotId").value("native-one"));
        mvc.perform(get(base + "/journal-snapshots/native-one/pages").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A).param("workspaceId", WORKSPACE))
                .andExpect(status().isOk()).andExpect(jsonPath("$.pages.length()").value(1))
                .andExpect(jsonPath("$.nextRevision").value(1)).andExpect(jsonPath("$.hasMore").value(false));
        mvc.perform(get(base + "/journal-snapshots/native-one").header(TenantContextFilter.HEADER, TENANT)
                .param("workspaceId", WORKSPACE)).andExpect(status().isBadRequest());
        mvc.perform(get(base + "/journal-snapshots/native-one").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_B).param("workspaceId", WORKSPACE))
                .andExpect(status().isConflict());
        String manifestId = objectMapper.readTree(published.getResponse().getContentAsByteArray())
                .path("manifest").path("resourceId").asText();
        jdbc.update("DELETE FROM ma_resource_ref WHERE owner_kind = 'NATIVE_SNAPSHOT' AND resource_id = ?", manifestId);
        mvc.perform(get(base + "/restore").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A).param("workspaceId", WORKSPACE))
                .andExpect(status().isOk()).andExpect(jsonPath("$.nativeSnapshot").doesNotExist());
        mvc.perform(get(base + "/restore").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A).param("workspaceId", WORKSPACE)
                .param("includeNativeSnapshot", "true"))
                .andExpect(status().isConflict());
        assertThat(sessionStore.restore(TENANT, WORKSPACE, session, TOKEN_A).compactedThroughRevision()).isZero();
    }

    // 【補足】読み取り専用の問い合わせ API（直近のトランザクション一覧 transactions:recent と、
    // 操作名＋commandId での検索 transactions:lookup）を検証する。キャッシュ禁止（no-store）で返すこと、
    // 存在しないリビジョンの指定は 400、別 writer のトークンでは 4xx になることを確認する。
    // テスト名の通り、これらの読み取りで新しい writer を開いて（＝既存 writer を追い出して）はならない。
    @Test
    void recentAndCommandQueryRoutesReadWithoutOpeningAnotherWriter() throws Exception {
        String session = "recent-query-" + UUID.randomUUID();
        String base = historySession(session);
        mvc.perform(get(base + "/transactions:recent").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .param("workspaceId", WORKSPACE).param("limit", "1"))
                .andExpect(status().isOk()).andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
                .andExpect(jsonPath("$.transactions.length()").value(1))
                .andExpect(jsonPath("$.transactions[0].commandId").value("command-genesis"))
                .andExpect(jsonPath("$.throughRevision").value(1)).andExpect(jsonPath("$.hasMore").value(false));
        mvc.perform(get(base + "/transactions:lookup").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .param("workspaceId", WORKSPACE).param("operation", "session.create").param("commandId", "command-genesis"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.transaction.journalRevision").value(1));
        mvc.perform(get(base + "/transactions:recent").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .param("workspaceId", WORKSPACE).param("throughRevision", "2"))
                .andExpect(status().isBadRequest());
        mvc.perform(get(base + "/transactions:lookup").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_B)
                .param("workspaceId", WORKSPACE).param("operation", "session.create").param("commandId", "command-genesis"))
                .andExpect(status().is4xxClientError());
    }

    // 【補足】チェックポイント履歴（ツール実行結果ページ等を参照するチェックポイントの連鎖）のコミットを検証する。
    // 1 回目のコミットでページリソースを保存し、2 回目は bytesBase64 を省いた参照だけで同じページを再利用できること、
    // その際に依存リソース（resource-context）を再登録（再集計、recensus）せず、参照行だけが増えることを確認する。
    @Test
    void checkpointHistoryReusesCommittedDependenciesWithoutRecensus() throws Exception {
        String session = "checkpoint-history-" + UUID.randomUUID();
        String base = historySession(session);
        ObjectNode outcome = historyResource("resource-context", "managed-tool-outcome", objectMapper.createObjectNode());
        ObjectNode page = historyPage(session, outcome);
        ObjectNode pageResource = historyResource("page-one", ManagedCheckpointHistory.KIND, page);
        ObjectNode root = historyRoot(pageResource, page);
        ObjectNode request = historyCommit(session, root, pageResource, 1);
        mvc.perform(post(base + "/transactions:commit").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(request.toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.journalRevision").value(2));

        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE session_id = ? AND resource_id = ?",
                Integer.class, session, "resource-context")).isEqualTo(1);
        assertThat(sessionStore.readResource(TENANT, WORKSPACE, session, "page-one", TOKEN_A).bytes())
                .isEqualTo(page.toString().getBytes(StandardCharsets.UTF_8));

        ((ObjectNode) root.path("identity")).put("checkpointId", "checkpoint-next");
        ObjectNode reused = pageResource.deepCopy();
        reused.remove("bytesBase64");
        ObjectNode next = historyCommit(session, root, reused, 2);
        mvc.perform(post(base + "/transactions:commit").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(next.toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.journalRevision").value(3));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE session_id = ? AND resource_id = ?",
                Integer.class, session, "resource-context")).isEqualTo(1);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource_ref WHERE session_id = ? AND resource_id = ?",
                Integer.class, session, "page-one")).isEqualTo(2);
    }

    // 【補足】チェックポイント履歴の依存関係が不正な 5 パターンをそれぞれ 400 で拒否し、ジャーナルリビジョンが 1 のまま、
    // 新しいリソースも一切保存されない（＝全か無か、atomic）ことを検証する:
    //   - uncommitted: 依存リソースの参照行が存在しない
    //   - future-owner: 依存リソースが未来のリビジョンに属している
    //   - foreign: ページが別セッションのものを指している
    //   - digest: 参照のダイジェスト（SHA-256）が一致しない
    //   - coverage: ページの toolCount と実際の項目数が合わない
    @Test
    void checkpointHistoryRefusesUncommittedForeignAndCorruptDependenciesAtomically() throws Exception {
        for (String fault : List.of("uncommitted", "future-owner", "foreign", "digest", "coverage")) {
            String session = "checkpoint-history-" + UUID.randomUUID();
            String base = historySession(session);
            ObjectNode outcome = historyResource("resource-context", "managed-tool-outcome", objectMapper.createObjectNode());
            ObjectNode page = historyPage(session, outcome);
            if ("uncommitted".equals(fault)) {
                jdbc.update("DELETE FROM ma_resource_ref WHERE session_id = ?", session);
            } else if ("future-owner".equals(fault)) {
                jdbc.update("UPDATE ma_resource_ref SET owner_revision = 99, journal_revision = 99 WHERE session_id = ?", session);
            } else if ("foreign".equals(fault)) {
                ((ObjectNode) page.path("sessionKey")).put("sessionId", "another-session");
            } else if ("digest".equals(fault)) {
                ((ObjectNode) page.path("items").get(0).path("outcomeRef")).put("digest", "0".repeat(64));
            } else {
                page.put("toolCount", 2);
            }
            ObjectNode pageResource = historyResource("page-one", ManagedCheckpointHistory.KIND, page);
            ObjectNode request = historyCommit(session, historyRoot(pageResource, page), pageResource, 1);
            mvc.perform(post(base + "/transactions:commit").header(TenantContextFilter.HEADER, TENANT)
                    .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                    .contentType(MediaType.APPLICATION_JSON).content(request.toString()))
                    .andExpect(status().isBadRequest());
            assertThat(jdbc.queryForObject("SELECT journal_revision FROM ma_session_head WHERE session_id = ?",
                    Long.class, session)).as(fault).isEqualTo(1);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE session_id = ? AND resource_id <> ?",
                    Integer.class, session, "resource-context")).as(fault).isZero();
        }
    }

    // 【補足】以下 history* はチェックポイント履歴テスト用のヘルパー。historySession は writer A を取得し、
    // 初期トランザクション（genesis、リビジョン 1）をコミットして、そのセッションの API ベースパスを返す。
    private String historySession(String session) throws Exception {
        String base = "/internal/managed-session-store/v1/sessions/" + session;
        mvc.perform(post(base + "/writers:acquire").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(writerRequest(WRITER_A).toString()))
                .andExpect(status().isOk());
        ObjectNode genesis = genesisRequest("{\"subtype\":\"session_execution_engine\"}\n"
                + "{\"subtype\":\"managed_session_header_v1\"}\n", "{}".getBytes(StandardCharsets.UTF_8));
        ((ObjectNode) genesis.path("resources").get(0)).put("kind", "managed-tool-outcome");
        mvc.perform(post(base + "/transactions:commit").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(genesis.toString())).andExpect(status().isOk());
        return base;
    }

    // 【補足】ツール結果（outcome）1 件を参照する履歴ページの JSON を組み立てる。参照には本文（bytesBase64）を含めない。
    private ObjectNode historyPage(String session, ObjectNode outcome) {
        ObjectNode page = objectMapper.createObjectNode().put("storageProfile", ManagedCheckpointHistory.KIND + "/1")
                .put("turnId", "turn-history").put("promptId", "prompt-history").put("toolCount", 1).put("bindingCount", 0);
        page.putObject("sessionKey").put("tenantId", TENANT).put("workspaceId", WORKSPACE).put("sessionId", session);
        page.putNull("previous");
        ObjectNode item = page.putArray("items").addObject().put("state", "settled").put("consumed", true);
        ObjectNode ref = outcome.deepCopy();
        ref.remove("bytesBase64");
        item.set("outcomeRef", ref);
        page.putArray("bindings");
        return page;
    }

    // 【補足】チェックポイントのルート JSON（識別情報と、履歴ページへの参照）を組み立てる。
    private ObjectNode historyRoot(ObjectNode pageResource, ObjectNode page) {
        ObjectNode root = objectMapper.createObjectNode().put("storageProfile", ManagedCheckpointHistory.PROFILE);
        root.putObject("identity").put("checkpointId", "checkpoint-first")
                .put("turnId", "turn-history").put("promptId", "prompt-history")
                .set("sessionKey", page.path("sessionKey").deepCopy());
        root.putObject("tools").putArray("items");
        root.putNull("runtime");
        ObjectNode ref = pageResource.deepCopy();
        ref.remove("bytesBase64");
        root.putObject("history").put("toolCount", page.path("toolCount").longValue()).put("bindingCount", 0).set("ref", ref);
        return root;
    }

    // 【補足】JSON 本文から、長さ・SHA-256・Base64 本文付きのリソース記述を作る。
    private ObjectNode historyResource(String id, String kind, JsonNode body) {
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        return objectMapper.createObjectNode().put("resourceId", id).put("kind", kind).put("schemaVersion", 1)
                .put("byteLength", bytes.length).put("digest", sha256(bytes))
                .put("bytesBase64", Base64.getEncoder().encodeToString(bytes));
    }

    // 【補足】ターンイベント 1 件とチェックポイント（ページ＋ルート）を含むコミット要求を作る。previous は直前の
    // ジャーナルリビジョンで、2 回目以降は previousCommitDigest で前のコミットとの連鎖を示す。
    private ObjectNode historyCommit(String session, ObjectNode root, ObjectNode pageResource, long previous) {
        String records = TurnEventLines.turnBytes(TENANT, WORKSPACE, session)
                .replace("\"sequence\":1", "\"sequence\":" + previous);
        ObjectNode request = transactionRequest(records, WRITER_A, 1)
                .put("expectedJournalRevision", previous).put("expectedCommittedSequence", previous - 1)
                .put("firstSequence", previous).put("lastSequence", previous)
                .put("commandId", "history-command-" + previous).put("transactionId", "history-tx-" + previous)
                .put("commitDigest", (previous == 1 ? "c" : "d").repeat(64))
                .put("latestCheckpointResourceId", "root-" + previous);
        if (previous > 1) {
            request.put("previousCommitDigest", "c".repeat(64));
        }
        request.putArray("resources").add(pageResource).add(historyResource("root-" + previous, "managed-checkpoint", root));
        return request;
    }

    // 【補足】リソース種別ごとのサイズ上限を検証する。managed-checkpoint はイベント上限（MAX_EVENT_BYTES）まで
    // インラインで保存できるが、同じサイズの managed-context や上限 +1 バイトのチェックポイントは、
    // 外部オブジェクトストレージ（OSS）が必要になるため、OSS 無効の環境では 501 managed_session_oss_disabled になる。
    @Test
    void checkpointResourcesUseTheReaderBudgetWhileOrdinaryResourcesStaySmall() throws Exception {
        for (String kind : List.of("managed-checkpoint", "managed-context", "oversized-checkpoint")) {
            String session = "checkpoint-budget-" + UUID.randomUUID();
            String base = "/internal/managed-session-store/v1/sessions/" + session;
            mvc.perform(post(base + "/writers:acquire")
                    .header(TenantContextFilter.HEADER, TENANT)
                    .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                    .contentType(MediaType.APPLICATION_JSON)
                    .content(writerRequest(WRITER_A).toString())).andExpect(status().isOk());
            int length = ManagedSessionStoreModels.MAX_EVENT_BYTES
                    + ("oversized-checkpoint".equals(kind) ? 1 : 0);
            byte[] bytes = new byte[length];
            Arrays.fill(bytes, (byte) 'x');
            String records = "{\"subtype\":\"session_execution_engine\"}\n"
                    + "{\"subtype\":\"managed_session_header_v1\"}\n";
            ObjectNode request = genesisRequest(records, bytes);
            ((ObjectNode) request.withArray("resources").get(0)).put("kind",
                    "managed-context".equals(kind) ? kind : "managed-checkpoint");
            var result = mvc.perform(post(base + "/transactions:commit")
                    .header(TenantContextFilter.HEADER, TENANT)
                    .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                    .contentType(MediaType.APPLICATION_JSON).content(request.toString()));
            if ("managed-checkpoint".equals(kind)) {
                result.andExpect(status().isOk());
                assertThat(sessionStore.readResource(TENANT, WORKSPACE, session,
                        "resource-context", TOKEN_A).bytes()).isEqualTo(bytes);
            } else {
                result.andExpect(status().isNotImplemented())
                        .andExpect(jsonPath("$.error.code").value("managed_session_oss_disabled"));
            }
        }
    }

    // 【補足】クライアント（TypeScript 側）が作るリソース台帳（census）を Java 側が受理するかを、言語をまたいで検証する:
    //   1. 指示文（instructions）・スキル（skills）の公開有無 4 パターンでセッションを用意し、公開済みリソースを JSON に書き出す。
    //   2. テストリソースの hosted-definition-census.mjs を実際の Node.js で実行し、コミット要求（create / later）を生成させる。
    //      （@TempDir は JUnit が用意する一時ディレクトリ。node のパスは node.executable プロパティで変更可。）
    //   3. 生成された要求を commit-v2 へ送り、すべて 200 になることを確認する。
    // TS 側と Java 側で台帳の計算がずれると、ここで失敗する。
    @Test
    void acceptsClientBuiltCensusAfterTheDefinitionIsCommitted(@TempDir Path directory) throws Exception {
        ArrayNode fixtures = objectMapper.createArrayNode();
        for (String mode : List.of("none", "instructions", "skills", "both")) {
            String session = "definition-census-" + UUID.randomUUID();
            String base = "/internal/managed-session-store/v1/sessions/" + session;
            mvc.perform(post(base + "/writers:acquire").header(TenantContextFilter.HEADER, TENANT)
                    .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                    .contentType(MediaType.APPLICATION_JSON).content(writerRequest(WRITER_A).toString()))
                    .andExpect(status().isOk());
            ObjectNode fixture = fixtures.addObject();
            fixture.putObject("sessionKey").put("tenantId", TENANT).put("workspaceId", WORKSPACE).put("sessionId", session);
            ObjectNode nested = fixture.putObject("nested");
            ArrayNode published = fixture.putArray("published");
            List<ManagedSessionStoreModels.ToolResultResourceRef> pins = new ArrayList<>();
            if (mode.equals("instructions") || mode.equals("both")) {
                var ref = sessionStore.publishAgentInstructions(TENANT, WORKSPACE, session, "Pinned instructions.");
                nested.set("instructionsRef", objectMapper.valueToTree(ref));
                pins.add(ref);
            }
            if (mode.equals("skills") || mode.equals("both")) {
                var ref = sessionStore.publishAgentSkills(TENANT, WORKSPACE, session,
                        List.of(Map.of("name", "review", "description", "Review", "body", "Read the diff.")));
                nested.set("skillsRef", objectMapper.valueToTree(ref));
                pins.add(ref);
            }
            for (var ref : pins) {
                var resource = sessionStore.readResource(TENANT, WORKSPACE, session, ref.resourceId(), TOKEN_A);
                published.addObject().put("resourceId", ref.resourceId())
                        .put("bytesBase64", Base64.getEncoder().encodeToString(resource.bytes()));
            }
        }
        Path input = directory.resolve("input.json");
        Path output = directory.resolve("output.json");
        Path script = directory.resolve("census.mjs");
        Path log = directory.resolve("node.log");
        objectMapper.writeValue(input.toFile(), fixtures);
        try (var stream = getClass().getResourceAsStream("/hosted-definition-census.mjs")) {
            assertThat(stream).isNotNull();
            Files.copy(stream, script);
        }
        Process process = new ProcessBuilder(System.getProperty("node.executable", "node"),
                script.toString(), input.toString(), output.toString()).directory(VerificationFixtures.repositoryRoot().toRealPath().toFile())
                .redirectErrorStream(true).redirectOutput(log.toFile()).start();
        try {
            assertThat(process.waitFor(30, TimeUnit.SECONDS)).as("client census generator finishes").isTrue();
            assertThat(process.exitValue()).as(Files.readString(log)).isZero();
        } finally {
            if (process.isAlive()) {
                process.destroyForcibly().waitFor(10, TimeUnit.SECONDS);
            }
        }
        for (JsonNode fixture : objectMapper.readTree(output.toFile())) {
            String base = "/internal/managed-session-store/v1/sessions/" + fixture.path("sessionKey").path("sessionId").asText();
            for (String stage : List.of("create", "later")) {
                ObjectNode commit = ((ObjectNode) fixture.required(stage)).deepCopy()
                        .put("workspaceId", WORKSPACE).put("writerId", WRITER_A).put("writerGeneration", 1)
                        .put("expectedJournalRevision", stage.equals("create") ? 0 : 1).put("expectedCommittedSequence", 0);
                MvcResult result = mvc.perform(post(base + "/transactions:commit-v2").header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                        .contentType(MediaType.APPLICATION_JSON).content(commit.toString())).andReturn();
                assertThat(result.getResponse().getStatus()).as(result.getResponse().getContentAsString()).isEqualTo(200);
            }
        }
    }

    // 【補足】エージェントのスキル定義をセッション単位の不変（immutable）リソースとして公開することを検証する:
    //   - 同じ内容の再公開は同じ参照を返す（冪等）。読み出した内容・ダイジェスト・長さが一致する。
    //   - 別ワークスペースからは読めない（セッション単位のスコープ）。
    //   - DB 上の本文を改ざんすると読み取り時に managed_session_resource_corrupt で検出され、再公開も拒否される。
    @Test
    void publishesStaticSkillsAsImmutableSessionScopedResources() throws Exception {
        String session = "agent-skills-" + UUID.randomUUID();
        sessionStore.acquireWriter(TENANT, session, TOKEN_A,
                new ManagedSessionStoreModels.AcquireWriterRequest(WORKSPACE, WRITER_A, 60000L));
        List<Map<String, Object>> skills = List.of(Map.of("name", "review", "description", "Review changes",
                "body", "Read the diff.\n", "base_directory", ".qwen/skills/review"));
        var published = sessionStore.publishAgentSkills(TENANT, WORKSPACE, session, skills);
        var replayed = sessionStore.publishAgentSkills(TENANT, WORKSPACE, session, skills);
        assertThat(replayed).isEqualTo(published);
        assertThat(published.kind()).isEqualTo("managed-agent-skills");
        var resource = sessionStore.readResource(TENANT, WORKSPACE, session, published.resourceId(), TOKEN_A);
        assertThat(objectMapper.readTree(resource.bytes())).isEqualTo(objectMapper.valueToTree(skills));
        assertThat(resource.digest()).isEqualTo(published.digest());
        assertThat(resource.byteLength()).isEqualTo(published.byteLength());
        org.assertj.core.api.Assertions.assertThatThrownBy(() -> sessionStore.readResource(TENANT,
                "other-workspace", session, published.resourceId(), TOKEN_A)).isInstanceOf(RuntimeException.class);
        jdbc.update("UPDATE ma_resource SET inline_bytes = ? WHERE tenant_id = ? AND session_id = ? AND resource_id = ?",
                "[]".getBytes(StandardCharsets.UTF_8), TENANT, session, published.resourceId());
        org.assertj.core.api.Assertions.assertThatThrownBy(() -> sessionStore.readResource(TENANT,
                WORKSPACE, session, published.resourceId(), TOKEN_A)).isInstanceOfSatisfying(com.alibaba.qwen.code.managedagent.exception.ManagedAgentException.class,
                        error -> assertThat(error.getCode()).isEqualTo("managed_session_resource_corrupt"));
        org.assertj.core.api.Assertions.assertThatThrownBy(() -> sessionStore.publishAgentSkills(TENANT,
                WORKSPACE, session, skills)).isInstanceOf(RuntimeException.class);
    }

    // 【補足】活動診断（activity diagnostics）と無関係な種別のリソース（hosted-turn-cleanup）をコミットしても、
    // セッションヘッドの has_activity_diagnostics フラグが立たず、再送は replayed、restore でも false のままであることを検証する。
    // （このフラグが誤って立つと、診断データがないのに診断を読もうとして余計な処理や誤表示が起きる）
    @Test
    void nonActivityCommitReplaysAndRestoresWithoutTheDiagnosticsFlag() throws Exception {
        String session = "g3-reader-" + UUID.randomUUID();
        String base = "/internal/managed-session-store/v1/sessions/" + session;
        var writer = writerRequest(WRITER_A);
        mvc.perform(post(base + "/writers:acquire").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(writer.toString())).andExpect(status().isOk());
        ObjectNode body = objectMapper.createObjectNode().put("v", 1).put("promptId", "original-prompt")
                .put("runtimeSessionId", "original-prompt").put("bindingId", "original-binding")
                .put("generation", "1").put("workspaceGeneration", "1").put("fileHistoryTurnId", "original-prompt");
        body.putObject("sessionKey").put("tenantId", TENANT).put("workspaceId", WORKSPACE).put("sessionId", session);
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        ObjectNode commit = genesisRequest("{\"subtype\":\"session_execution_engine\"}\n{\"subtype\":\"managed_session_header_v1\"}\n", bytes);
        ((ObjectNode) commit.withArray("resources").get(0)).put("kind", "hosted-turn-cleanup");
        assertThat(jdbc.queryForObject("SELECT has_activity_diagnostics FROM ma_session_head WHERE session_id = ?", Boolean.class, session)).isFalse();
        mvc.perform(post(base + "/transactions:commit").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(commit.toString())).andExpect(status().isOk());
        assertThat(jdbc.queryForObject("SELECT has_activity_diagnostics FROM ma_session_head WHERE session_id = ?", Boolean.class, session)).isFalse();
        mvc.perform(post(base + "/transactions:commit").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(commit.toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.replayed").value(true));
        mvc.perform(get(base + "/restore").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .param("workspaceId", WORKSPACE)).andExpect(status().isOk()).andExpect(jsonPath("$.activityDiagnostics").value(false));
    }

    // 【補足】ワークスペースのストレージ移行中を示すフェンス（storage fence）が立っている間の writers:acquire は、
    // SSE（text/event-stream）を要求されても JSON の 409 workspace_unavailable（retryable=false、明確な衝突）を返し、
    // セッションヘッドの writer 情報を一切変えないことを検証する。フェンス解除後は再び取得できる。
    @Test
    void reportsAMigrationFenceAsADefiniteConflictWithoutChangingTheWriter() throws Exception {
        String session = "migration-" + UUID.randomUUID();
        String storage = "storage-" + UUID.randomUUID();
        String base = "/internal/managed-session-store/v1/sessions/" + session;
        jdbc.update("INSERT INTO ma_session (tenant_id, session_id, agent_id, status,"
                + " gmt_create, gmt_modified, workspace_storage_id, workspace_id, workspace_generation, cwd_relative,"
                + " context_config_ref, context_revision, workspace_config_ref, workspace_policy_ref)"
                + " VALUES (?, ?, 'qwen-code', 'ACTIVE', 1, 1, ?, 'workspace', 1, '.', ?, 1, ?, ?)",
                TENANT, session, storage, WorkspaceExecutionProfile.CONTEXT_CONFIG_REF,
                WorkspaceExecutionProfile.CONFIG_REF,
                WorkspaceExecutionProfile.POLICY_REF);
        mvc.perform(post(base + "/writers:acquire").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(writerRequest(WRITER_A).toString()))
                .andExpect(status().isOk());
        var original = jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head WHERE session_id = ?", session);
        new JdbcRuntimeBindingRepository(jdbc.getDataSource(), new AesGcmSecretProtector("test", new byte[32]))
                .requestStorageFence(TENANT, storage, UUID.randomUUID().toString());
        mvc.perform(post(base + "/writers:acquire").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .header(HttpHeaders.ACCEPT, MediaType.TEXT_EVENT_STREAM_VALUE)
                .contentType(MediaType.APPLICATION_JSON).content(writerRequest(WRITER_A).toString()))
                .andExpect(status().isConflict())
                .andExpect(content().contentTypeCompatibleWith(MediaType.APPLICATION_JSON))
                .andExpect(jsonPath("$.error.code").value("workspace_unavailable"))
                .andExpect(jsonPath("$.error.retryable").value(false));
        assertThat(jdbc.queryForMap("SELECT " + ManagedSchemaProjection.SESSION_HEAD.columns() + " FROM ma_session_head WHERE session_id = ?", session))
                .isEqualTo(original);
        jdbc.update("UPDATE ma_storage SET fence_operation_id = NULL WHERE tenant_id = ? AND storage_id = ?", TENANT, storage);
        mvc.perform(post(base + "/writers:acquire").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(writerRequest(WRITER_A).toString()))
                .andExpect(status().isOk());
    }

    // 【補足】TypeScript 側（正本、authority）が実際に送ったトランザクション列をフィクスチャから再生し、
    // Java 側がすべて 200 で受理すること、および拡張レコード（タスク）の投影（projection）列が
    // ジャーナル上のタスクノードと過不足なく一致することを検証する言語間契約テスト。
    @Test
    void acceptsTheStageHTransactionsTheAuthorityWrote() throws Exception {
        // The requests the TypeScript authority sent through its HTTP store,
        // pinned by http-managed-session-store.test.ts.
        // TypeScript の正本が HTTP ストアに送信した要求。http-managed-session-store.test.ts で内容を固定
        // している。
        JsonNode written = ManagedExtensionProjectionContractTest.contract(
                "managed-extension-journal-v1.fixtures.json");
        assertThat(written.required("contractVersion").intValue())
                .isEqualTo(1);
        JsonNode key = written.required("sessionKey");
        String tenant = key.required("tenantId").textValue();
        String session = key.required("sessionId").textValue();
        String base = "/internal/managed-session-store/v1/sessions/"
                + session;
        String token = "c".repeat(32);
        List<JsonNode> requests = new ArrayList<>();
        requests.add(objectMapper.createObjectNode()
                .put("workspaceId", key.required("workspaceId").textValue())
                .put("writerId", written.required("writerId").textValue())
                .put("leaseMillis", 60_000));
        written.required("commits").forEach(requests::add);
        for (int index = 0; index < requests.size(); index++) {
            MvcResult result = mvc.perform(post(base + (index == 0
                            ? "/writers:acquire" : "/transactions:commit"))
                            .header(TenantContextFilter.HEADER, tenant)
                            .header(ManagedSessionStoreModels
                                    .WRITER_TOKEN_HEADER, token)
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(requests.get(index).toString()))
                    .andReturn();
            assertThat(result.getResponse().getStatus())
                    .as(result.getResponse().getContentAsString())
                    .isEqualTo(200);
        }
        JsonNode tasks = written.required("tasks");
        assertThat(tasks).isNotEmpty();
        List<String> taskFields = new ArrayList<>(
                ManagedExtensionProjectionContractTest.PROJECTION_FIELDS);
        // The journal task node carries the projection plus the identity
        // fields read here, and exactly those, so a new projected column
        // cannot reach this contract without the replay comparing it.
        // ジャーナルのタスクノードに含むのは、投影と、ここで読む識別フィールドに限る。投影に列が追加され
        // たら、再生時にその列を比較しなければこの契約を通過できない。
        taskFields.addAll(List.of("kind", "sessionId", "taskId"));
        taskFields.sort(null);
        for (JsonNode task : tasks) {
            TaskRow row = records.findTask(tenant, session,
                    task.required("taskId").textValue()).orElseThrow();
            assertThat(row.kind()).isEqualTo(task.required("kind")
                    .textValue());
            List<String> names = new ArrayList<>();
            task.fieldNames().forEachRemaining(names::add);
            names.sort(null);
            assertThat(names).isEqualTo(taskFields);
            ObjectNode projectionOnly = ((ObjectNode) task).deepCopy()
                    .retain(ManagedExtensionProjectionContractTest
                            .PROJECTION_FIELDS);
            assertThat(row.projection()).isEqualTo(
                    ManagedExtensionProjectionContractTest.view(
                            projectionOnly));
        }
        assertThat(records.listTasks(tenant, session, null, null, 100)
                .tasks()).hasSize(tasks.size());
    }

    // 【補足】テナントヘッダーがない要求は 400 invalid_tenant、writer トークンヘッダーがない要求は 400 invalid_request で
    // 拒否されることを検証する（認証・認可の入口チェック）。
    @Test
    void requiresTrustedTenantAndWriterToken() throws Exception {
        mvc.perform(post(BASE + "/writers:acquire")
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_A)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(writerRequest(WRITER_A).toString()))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_tenant"));

        mvc.perform(post(BASE + "/writers:acquire")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(writerRequest(WRITER_A).toString()))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));
    }

    // 【補足】ツール結果（1 MiB のバイナリ）は、ジャーナルのコミット前でも tool-results:publish で先に永続化できることを検証する:
    //   1. 同じ内容の公開は 2 回とも成功し（冪等）、ジャーナルリビジョンは 0 のまま、リソースは 1 件だけ。
    //   2. 同じ ID で中身を変えると 409 resource_conflict、ページ種別の上限超過は 413、ダイジェスト不一致は 400。
    //   3. リースが切れた writer や、新しい writer B に追い出された writer A の公開は 409（フェンシング）。
    //   4. 既に保存済みのリソースは新しい writer B からも読める（コミット前に保存したので失われない）。
    @Test
    void toolResultsAreDurableBeforeJournalCommitAndRemainWriterFenced() throws Exception {
        String session = "output-" + UUID.randomUUID();
        String base = "/internal/managed-session-store/v1/sessions/" + session;
        mvc.perform(post(base + "/writers:acquire").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(writerRequest(WRITER_A).toString()))
                .andExpect(status().isOk());
        byte[] bytes = new byte[1024 * 1024];
        Arrays.fill(bytes, (byte) 0xff);
        ObjectNode body = objectMapper.createObjectNode().put("workspaceId", WORKSPACE).put("writerId", WRITER_A)
                .put("writerGeneration", 1).put("resourceId", "captured-segment")
                .put("kind", "managed-tool-result-content").put("schemaVersion", 1)
                .put("byteLength", bytes.length).put("digest", sha256(bytes))
                .put("bytesBase64", Base64.getEncoder().encodeToString(bytes));
        for (int attempt = 0; attempt < 2; attempt++) {
            mvc.perform(post(base + "/tool-results:publish").header(TenantContextFilter.HEADER, TENANT)
                    .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                    .contentType(MediaType.APPLICATION_JSON).content(body.toString()))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.resourceId").value("captured-segment"))
                    .andExpect(jsonPath("$.byteLength").value(bytes.length))
                    .andExpect(jsonPath("$.digest").value(sha256(bytes))).andExpect(jsonPath("$.bytesBase64").doesNotExist());
        }
        assertThat(jdbc.queryForObject("SELECT journal_revision FROM ma_session_head WHERE session_id = ?",
                Long.class, session)).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE session_id = ?",
                Long.class, session)).isEqualTo(1);
        mvc.perform(get(base + "/resources/captured-segment").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A).param("workspaceId", WORKSPACE))
                .andExpect(status().isOk()).andExpect(content().bytes(bytes));
        ObjectNode changed = body.deepCopy().put("bytesBase64", Base64.getEncoder().encodeToString(new byte[bytes.length]))
                .put("digest", sha256(new byte[bytes.length]));
        mvc.perform(post(base + "/tool-results:publish").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(changed.toString()))
                .andExpect(status().isConflict()).andExpect(jsonPath("$.error.code").value("managed_session_resource_conflict"));
        mvc.perform(post(base + "/tool-results:publish").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(body.deepCopy().put("kind", "managed-tool-result-page").toString()))
                .andExpect(status().isPayloadTooLarge());
        mvc.perform(post(base + "/tool-results:publish").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(body.deepCopy().put("digest", "0".repeat(64)).toString()))
                .andExpect(status().isBadRequest());
        jdbc.update("UPDATE ma_session_head SET writer_lease_until = 946684800000 WHERE session_id = ?", session);
        mvc.perform(post(base + "/tool-results:publish").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(body.toString())).andExpect(status().isConflict());
        mvc.perform(post(base + "/writers:acquire").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_B)
                .contentType(MediaType.APPLICATION_JSON).content(writerRequest(WRITER_B).toString())).andExpect(status().isOk());
        mvc.perform(post(base + "/tool-results:publish").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(body.toString())).andExpect(status().isConflict());
        mvc.perform(get(base + "/resources/captured-segment").header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_B).param("workspaceId", WORKSPACE))
                .andExpect(status().isOk()).andExpect(content().bytes(bytes));
    }

    // 【補足】大きなメッセージを 60 KiB ずつのパート（managed-message-part）とマニフェスト（managed-message-chunks）に
    // 分割してコミットする場合を検証する:
    //   1. 本文を含まないパート（missing-part）が混ざると 409 で、リソースは 1 件も保存されない（全か無か）。
    //      本文は多バイト文字（中国語・絵文字）にして、UTF-8 のバイト境界でパートが切れても問題ないことも確かめている。
    //   2. 正しい要求は成功し、再送は replayed=true。
    //   3. インライン合計がちょうど上限（MAX_INLINE_TRANSACTION_BYTES = 40 MiB）なら受理（同じ commandId なので再生扱い）、
    //      1 バイトでも超えると 413 で、保存済みリソースの数は変わらない。
    @Test
    void commitsChunkedMessagesAtomicallyAndKeepsTheAggregateBudget() throws Exception {
        String session = SESSION + "-chunked";
        String base = "/internal/managed-session-store/v1/sessions/" + session;
        mvc.perform(post(base + "/writers:acquire")
                .header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON)
                .content(writerRequest(WRITER_A).toString())).andExpect(status().isOk());
        ObjectNode request = genesisRequest("{\"subtype\":\"session_execution_engine\"}\n"
                + "{\"subtype\":\"managed_session_header_v1\"}\n", new byte[0]);
        ArrayNode resources = request.withArray("resources");
        ObjectNode manifest = objectMapper.createObjectNode();
        ArrayNode parts = manifest.putArray("parts");
        byte[] body = ("{\"text\":\"" + "长😀".repeat(32_000) + "\"}").getBytes(StandardCharsets.UTF_8);
        for (int offset = 0; offset < body.length; offset += 60 * 1024) {
            byte[] bytes = Arrays.copyOfRange(body, offset, Math.min(body.length, offset + 60 * 1024));
            ObjectNode part = resources.addObject().put("resourceId", "part-" + offset)
                    .put("kind", "managed-message-part").put("schemaVersion", 1)
                    .put("byteLength", bytes.length).put("digest", sha256(bytes))
                    .put("bytesBase64", Base64.getEncoder().encodeToString(bytes));
            ObjectNode ref = part.deepCopy();
            ref.remove("bytesBase64");
            parts.add(ref);
        }
        byte[] manifestBytes = objectMapper.writeValueAsBytes(manifest);
        resources.addObject().put("resourceId", "message-manifest")
                .put("kind", "managed-message-chunks").put("schemaVersion", 1)
                .put("byteLength", manifestBytes.length).put("digest", sha256(manifestBytes))
                .put("bytesBase64", Base64.getEncoder().encodeToString(manifestBytes));
        int resourceCount = resources.size();
        resources.addObject().put("resourceId", "missing-part")
                .put("kind", "managed-message-part").put("schemaVersion", 1)
                .put("byteLength", 1).put("digest", sha256(new byte[1]));
        mvc.perform(post(base + "/transactions:commit")
                .header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(request.toString()))
                .andExpect(status().isConflict());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE session_id=?",
                Integer.class, session)).isZero();
        resources.remove(resourceCount);
        for (int attempt = 0; attempt < 2; attempt++) {
            mvc.perform(post(base + "/transactions:commit")
                    .header(TenantContextFilter.HEADER, TENANT)
                    .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                    .contentType(MediaType.APPLICATION_JSON).content(request.toString()))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.journalRevision").value(1))
                    .andExpect(jsonPath("$.replayed").value(attempt == 1));
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE session_id=?",
                Integer.class, session)).isEqualTo(resourceCount);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE session_id=? AND resource_id='resource-context'",
                Integer.class, session)).isEqualTo(1);
        ObjectNode oversized = request.deepCopy();
        ArrayNode oversizedResources = oversized.withArray("resources");
        int inlineBytes = 0;
        for (JsonNode resource : oversizedResources) {
            inlineBytes += resource.get("byteLength").asInt();
        }
        for (int index = 0; inlineBytes < ManagedSessionStoreModels.MAX_INLINE_TRANSACTION_BYTES; index++) {
            byte[] bytes = new byte[Math.min(ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES,
                    ManagedSessionStoreModels.MAX_INLINE_TRANSACTION_BYTES - inlineBytes)];
            oversizedResources.addObject().put("resourceId", "budget-part-" + index)
                    .put("kind", "managed-message-part").put("schemaVersion", 1)
                    .put("byteLength", bytes.length).put("digest", sha256(bytes))
                    .put("bytesBase64", Base64.getEncoder().encodeToString(bytes));
            inlineBytes += bytes.length;
        }
        assertThat(inlineBytes).isEqualTo(40 * 1024 * 1024);
        mvc.perform(post(base + "/transactions:commit")
                .header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(oversized.toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$.replayed").value(true));
        byte[] excess = new byte[1];
        oversizedResources.addObject().put("resourceId", "budget-overflow")
                .put("kind", "managed-message-part").put("schemaVersion", 1)
                .put("byteLength", excess.length).put("digest", sha256(excess))
                .put("bytesBase64", Base64.getEncoder().encodeToString(excess));
        mvc.perform(post(base + "/transactions:commit")
                .header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, TOKEN_A)
                .contentType(MediaType.APPLICATION_JSON).content(oversized.toString()))
                .andExpect(status().isPayloadTooLarge());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM ma_resource WHERE session_id=?",
                Integer.class, session)).isEqualTo(resourceCount);
    }

    // 【補足】writer のフェンシングとトランザクションの冪等再送を一連の流れで検証する長いシナリオ:
    //   1. writer A が世代 1 を取得。A が有効な間、B の restore / acquire は 409 writer_conflict。
    //   2. genesis コミットと、その完全一致の再送（replayed=true、同じ transactionId）。
    //      transactionId や内容が違う再送は 409 idempotency_conflict。
    //   3. 一覧取得・範囲外リビジョン指定（400）・リソース読み出し（ダイジェストヘッダー付き）。
    //   4. A がリース延長（renew）→ 封印（seal、書き込み終了宣言。再送も冪等）→ B が世代 2 を取得し、A は締め出される。
    //   5. 世代 1 のままのコミットは 409、B（世代 2）のコミットは成功してリビジョン 2 になる。ページングも確認。
    //   6. 締め出された A でも、既にコミット済みの genesis の再送は replayed として成功する（クライアントの再試行のため）。
    //   7. インライン上限を超えるリソースは OSS 無効のため 501。
    //   8. recovery:block（回復不能状態の記録）は現在の writer だけが行え、同じ内容の再送は replayed、
    //      異なる内容は 409 recovery_conflict。
    //   9. DB 上の回復状態や過去のジャーナル行を壊すと、500 head_corrupt / journal_corrupt として検出される。
    @Test
    void fencesWritersAndReplaysExactTransactions() throws Exception {
        JsonNode grantA = json(postWithToken("/writers:acquire", TOKEN_A,
                writerRequest(WRITER_A)).getResponse()
                .getContentAsString());
        assertThat(grantA.get("writerGeneration").asLong()).isEqualTo(1);
        assertThat(grantA.get("journalRevision").asLong()).isZero();

        mvc.perform(get(BASE + "/restore")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_B)
                        .param("workspaceId", WORKSPACE))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("managed_session_writer_conflict"));

        mvc.perform(post(BASE + "/writers:acquire")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_B)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(writerRequest(WRITER_B).toString()))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("managed_session_writer_conflict"));

        byte[] resourceBytes = new byte[
                ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES];
        Arrays.fill(resourceBytes, (byte) 'x');
        String genesisBytes = "{\"subtype\":\"session_execution_engine\"}\n"
                + "{\"subtype\":\"managed_session_header_v1\"}\n";
        ObjectNode genesis = genesisRequest(genesisBytes, resourceBytes);
        MvcResult committed = postWithToken("/transactions:commit", TOKEN_A,
                genesis);
        JsonNode firstReceipt = json(
                committed.getResponse().getContentAsString());
        assertThat(firstReceipt.get("journalRevision").asLong()).isEqualTo(1);
        assertThat(firstReceipt.get("replayed").asBoolean()).isFalse();

        MvcResult replayed = postWithToken("/transactions:commit", TOKEN_A,
                genesis);
        JsonNode replayReceipt = json(
                replayed.getResponse().getContentAsString());
        assertThat(replayReceipt.get("journalRevision").asLong()).isEqualTo(1);
        assertThat(replayReceipt.get("transactionId").asText())
                .isEqualTo(firstReceipt.get("transactionId").asText());
        assertThat(replayReceipt.get("replayed").asBoolean()).isTrue();

        ObjectNode conflictingTransaction = genesis.deepCopy();
        conflictingTransaction.put("transactionId", "other-transaction");
        mvc.perform(post(BASE + "/transactions:commit")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_A)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(conflictingTransaction.toString()))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("managed_session_idempotency_conflict"));

        ObjectNode conflictingGenesis = genesis.deepCopy();
        String changedBytes = genesisBytes.replace("header_v1", "changed_v1");
        conflictingGenesis.put("recordBytesBase64", base64(changedBytes));
        conflictingGenesis.put("recordDigest", sha256(changedBytes));
        conflictingGenesis.put("contentDigest", sha256("changed"));
        mvc.perform(post(BASE + "/transactions:commit")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_A)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(conflictingGenesis.toString()))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("managed_session_idempotency_conflict"));

        mvc.perform(get(BASE + "/transactions")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_A)
                        .param("workspaceId", WORKSPACE))
                .andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.CACHE_CONTROL,
                        "no-store"))
                .andExpect(jsonPath("$.transactions.length()").value(1))
                .andExpect(jsonPath("$.transactions[0].recordBytesBase64")
                        .value(base64(genesisBytes)))
                .andExpect(jsonPath("$.nextRevision").value(1));

        mvc.perform(get(BASE + "/transactions")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_A)
                        .param("workspaceId", WORKSPACE)
                        .param("afterRevision", "9007199254740991"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code")
                        .value("invalid_managed_session_store_request"));

        mvc.perform(get(BASE + "/resources/resource-context")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_A)
                        .param("workspaceId", WORKSPACE))
                .andExpect(status().isOk())
                .andExpect(header().string("X-Qwen-Resource-Digest",
                        sha256(resourceBytes)))
                .andExpect(content().bytes(resourceBytes));

        ObjectNode renew = objectMapper.createObjectNode()
                .put("workspaceId", WORKSPACE)
                .put("writerId", WRITER_A)
                .put("writerGeneration", 1)
                .put("leaseMillis", 60_000);
        JsonNode renewed = json(postWithToken("/writers:renew", TOKEN_A,
                renew).getResponse().getContentAsString());
        assertThat(renewed.get("writerGeneration").asLong()).isEqualTo(1);

        ObjectNode seal = objectMapper.createObjectNode()
                .put("workspaceId", WORKSPACE)
                .put("writerId", WRITER_A)
                .put("writerGeneration", 1);
        postWithToken("/writers:seal", TOKEN_A, seal);
        JsonNode sealReplay = json(postWithToken("/writers:seal", TOKEN_A,
                seal).getResponse().getContentAsString());
        assertThat(sealReplay.get("replayed").asBoolean()).isTrue();
        JsonNode grantB = json(postWithToken("/writers:acquire", TOKEN_B,
                writerRequest(WRITER_B)).getResponse()
                .getContentAsString());
        assertThat(grantB.get("writerGeneration").asLong()).isEqualTo(2);
        mvc.perform(get(BASE + "/restore")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_A)
                        .param("workspaceId", WORKSPACE))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("managed_session_writer_conflict"));

        // The event and its bytes live in TurnEventLines, which the reader
        // replay replays too, so this happy path stays authority-valid.
        // イベント本体とそのバイト列は TurnEventLines にあり、読み取り側の再生テストも同じものを再生する
        // ため、この正常系は正本側の規則でも有効なままになる。
        String turnBytes = TurnEventLines.turnBytes(TENANT, WORKSPACE,
                SESSION);
        ObjectNode turn = transactionRequest(turnBytes, WRITER_A, 1);
        byte[] checkpointBytes = "checkpoint-state"
                .getBytes(StandardCharsets.UTF_8);
        turn.put("latestCheckpointResourceId", "resource-checkpoint");
        turn.putArray("resources").addObject()
                .put("resourceId", "resource-checkpoint")
                .put("kind", "managed-checkpoint")
                .put("schemaVersion", 1)
                .put("byteLength", checkpointBytes.length)
                .put("digest", sha256(checkpointBytes))
                .put("bytesBase64", Base64.getEncoder()
                        .encodeToString(checkpointBytes));
        mvc.perform(post(BASE + "/transactions:commit")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_A)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(turn.toString()))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("managed_session_writer_conflict"));

        turn.put("writerId", WRITER_B).put("writerGeneration", 2);
        JsonNode secondReceipt = json(postWithToken(
                "/transactions:commit", TOKEN_B, turn)
                .getResponse().getContentAsString());
        assertThat(secondReceipt.get("journalRevision").asLong())
                .isEqualTo(2);
        assertThat(secondReceipt.get("committedSequence").asLong())
                .isEqualTo(1);

        mvc.perform(get(BASE + "/transactions")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_B)
                        .param("workspaceId", WORKSPACE)
                        .param("limit", "1"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.transactions.length()")
                        .value(1))
                .andExpect(jsonPath("$.nextRevision").value(1))
                .andExpect(jsonPath("$.hasMore").value(true));
        mvc.perform(get(BASE + "/transactions")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_B)
                        .param("workspaceId", WORKSPACE)
                        .param("afterRevision", "1")
                        .param("limit", "1"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.transactions[0]"
                        + ".latestCheckpointResourceId")
                        .value("resource-checkpoint"))
                .andExpect(jsonPath("$.nextRevision").value(2))
                .andExpect(jsonPath("$.hasMore").value(false));

        JsonNode fencedReplay = json(postWithToken(
                "/transactions:commit", TOKEN_A, genesis)
                .getResponse().getContentAsString());
        assertThat(fencedReplay.get("replayed").asBoolean()).isTrue();
        mvc.perform(post(BASE + "/transactions:commit")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_A)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(turn.toString()))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("managed_session_idempotency_conflict"));

        mvc.perform(get(BASE + "/restore")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_B)
                        .param("workspaceId", WORKSPACE))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.journalRevision").value(2))
                .andExpect(jsonPath("$.committedSequence").value(1))
                .andExpect(jsonPath("$.lastCommitDigest")
                        .value("c".repeat(64)))
                .andExpect(jsonPath("$.latestCheckpointResourceId")
                        .value("resource-checkpoint"))
                .andExpect(jsonPath("$.recoveryStatus").value("READY"));

        mvc.perform(get(BASE + "/restore")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_B)
                        .param("workspaceId", "other-workspace"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code")
                        .value("managed_session_not_found"));

        // Its own bytes hold the event at sequence 2, so only the oversized
        // resource can refuse this commit.
        // このリソースのバイト列はシーケンス 2 のイベントを含むため、このコミットを拒否する理由はサイズ
        // 超過のリソースだけである。
        String oversizedBytes = turnBytes.replace("\"sequence\":1,",
                "\"sequence\":2,").replace("turn-1:accepted",
                        "turn-2:accepted");
        ObjectNode oversized = transactionRequest(oversizedBytes, WRITER_B, 2)
                .put("transactionId", "transaction-oversized")
                .put("commandId", "command-oversized")
                .put("expectedJournalRevision", 2)
                .put("expectedCommittedSequence", 1)
                .put("firstSequence", 2)
                .put("lastSequence", 2)
                .put("previousCommitDigest", "c".repeat(64));
        oversized.withArray("resources").addObject()
                .put("resourceId", "resource-oversized")
                .put("kind", "managed-context")
                .put("schemaVersion", 1)
                .put("byteLength",
                        ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES + 1)
                .put("digest", "d".repeat(64));
        mvc.perform(post(BASE + "/transactions:commit")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_B)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(oversized.toString()))
                .andExpect(status().isNotImplemented())
                .andExpect(jsonPath("$.error.code")
                        .value("managed_session_oss_disabled"));

        ObjectNode recoveryBlock = objectMapper.createObjectNode()
                .put("workspaceId", WORKSPACE)
                .put("writerId", WRITER_B)
                .put("writerGeneration", 2)
                .put("recoveryStatus", "BLOCKED_EXECUTION")
                .put("recoveryDetailCode",
                        "runtime_execution_outcome_unknown");
        mvc.perform(post(BASE + "/recovery:block")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_A)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(recoveryBlock.toString()))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("managed_session_writer_conflict"));
        postWithToken("/recovery:block", TOKEN_B, recoveryBlock)
                .getResponse();
        mvc.perform(post(BASE + "/recovery:block")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_B)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(recoveryBlock.toString()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.recoveryStatus")
                        .value("BLOCKED_EXECUTION"))
                .andExpect(jsonPath("$.recoveryDetailCode")
                        .value("runtime_execution_outcome_unknown"))
                .andExpect(jsonPath("$.replayed").value(true));
        ObjectNode conflictingBlock = recoveryBlock.deepCopy()
                .put("recoveryStatus", "BLOCKED_WORKSPACE")
                .put("recoveryDetailCode", "workspace_snapshot_missing");
        mvc.perform(post(BASE + "/recovery:block")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_B)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(conflictingBlock.toString()))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.error.code")
                        .value("managed_session_recovery_conflict"));
        mvc.perform(get(BASE + "/restore")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_B)
                        .param("workspaceId", WORKSPACE))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.recoveryStatus")
                        .value("BLOCKED_EXECUTION"))
                .andExpect(jsonPath("$.recoveryDetailCode")
                        .value("runtime_execution_outcome_unknown"));
        jdbc.update("UPDATE ma_session_head SET"
                        + " recovery_status = 'READY',"
                        + " recovery_detail_code = NULL WHERE tenant_id = ?"
                        + " AND session_id = ?",
                TENANT, SESSION);

        jdbc.update("UPDATE ma_session_head"
                        + " SET recovery_status = 'UNKNOWN'"
                        + " WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        mvc.perform(get(BASE + "/restore")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_B)
                        .param("workspaceId", WORKSPACE))
                .andExpect(status().isInternalServerError())
                .andExpect(jsonPath("$.error.code")
                        .value("managed_session_head_corrupt"));
        jdbc.update("UPDATE ma_session_head"
                        + " SET recovery_status = 'READY'"
                        + " WHERE tenant_id = ? AND session_id = ?",
                TENANT, SESSION);
        jdbc.update("DELETE FROM ma_session_journal_tx"
                        + " WHERE tenant_id = ? AND session_id = ?"
                        + " AND journal_revision = 1",
                TENANT, SESSION);
        mvc.perform(get(BASE + "/transactions")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_B)
                        .param("workspaceId", WORKSPACE))
                .andExpect(status().isInternalServerError())
                .andExpect(jsonPath("$.error.code")
                        .value("managed_session_journal_corrupt"));
    }

    // 【補足】回復詳細コード（recoveryDetailCode）の長さ検証を、DB 列幅（VARCHAR(128)）の境界値 129 / 128 で確認する。
    @Test
    void rejectsAnOverlongRecoveryDetailCodeBeforeTheColumnDoes()
            throws Exception {
        String session = "recovery-width-" + UUID.randomUUID();
        String base = "/internal/managed-session-store/v1/sessions/"
                + session;
        mvc.perform(post(base + "/writers:acquire")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_A)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(writerRequest(WRITER_A).toString()))
                .andExpect(status().isOk());

        ObjectNode overlong = objectMapper.createObjectNode()
                .put("workspaceId", WORKSPACE)
                .put("writerId", WRITER_A)
                .put("writerGeneration", 1)
                .put("recoveryStatus", "BLOCKED_EXECUTION")
                .put("recoveryDetailCode", "x".repeat(129));
        // A code wider than the VARCHAR(128) column once fell through
        // validation and the strict-mode truncation surfaced 500 with the
        // one-way recovery block never recorded.
        //
        // 日本語
        // かつては VARCHAR(128) 列より長いコードが入力検証をすり抜け、DB の strict モードでの切り詰めエラーが
        // 500 として表面化し、一方向（一度記録したら戻せない）の回復ブロックが記録されないままになっていた。
        // 【補足】そのため列幅を超える値は DB に届く前に 400 invalid_request で弾くことを確認している。
        mvc.perform(post(base + "/recovery:block")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_A)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(overlong.toString()))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.error.code").value("invalid_request"));

        // A code that fits the column still records the block.
        // 列に収まるコードであれば、引き続きブロック状態を記録できる。
        ObjectNode fits = overlong.deepCopy()
                .put("recoveryDetailCode", "x".repeat(128));
        mvc.perform(post(base + "/recovery:block")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                TOKEN_A)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(fits.toString()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.recoveryStatus")
                        .value("BLOCKED_EXECUTION"))
                .andExpect(jsonPath("$.recoveryDetailCode")
                        .value("x".repeat(128)));
        // The receipt echoes the request; the durable row must carry the
        // full 128 characters, not a truncation of them.
        // 受領記録には要求の値がそのまま返る。永続化した行にも 128 文字すべてを保持し、途中で切り捨てて
        // はならない。
        assertThat(jdbc.queryForObject(
                "SELECT recovery_detail_code FROM"
                        + " ma_session_head WHERE"
                        + " tenant_id = ? AND session_id = ?",
                String.class, TENANT, session))
                .isEqualTo("x".repeat(128));
    }

    // 【補足】トランザクション一覧（restore 時のページ読み出し）が、件数上限（limit=10）より先に
    // バイト上限（MAX_TRANSACTION_BYTES、約 8 MiB）でページを区切ることを検証する。
    // 手順: genesis + 約 1 MB のトランザクション 11 件をコミット → 1 ページ目は 9 件で hasMore=true →
    // afterRevision=9 からの 2 ページ目で残り 3 件を取得する。
    @Test
    void holdsRestorePagesInsideThePerPageByteBudget() throws Exception {
        String session = "budget-" + UUID.randomUUID();
        String base = "/internal/managed-session-store/v1/sessions/"
                + session;
        String token = "d".repeat(32);
        mvc.perform(post(base + "/writers:acquire")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                token)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(writerRequest(WRITER_A).toString()))
                .andExpect(status().isOk());

        // One tiny genesis plus eleven dense transactions of ~1 MB each:
        // the budget must cut the page before bytes show past 8 MiB,
        // whatever the count limit allows. The commit gate holds every line
        // in the event range to the authority's event envelope, and the
        // reader caps a delta's text at 4096 bytes, so the density comes
        // from the event count (210 deltas, under MAX_TRANSACTION_EVENTS),
        // not from one padded line.
        // 小さい初期トランザクション 1 件と各約 1 MB の密なトランザクション 11 件を使う。
        // 件数上限に余裕があっても、8 MiB を超えるバイトが見える前に予算でページを区切る必要がある。
        // コミットのガードはイベント範囲の各行に正本のイベントエンベロープを要求し、読み取り側は各差分の
        // テキストを 4096 バイトまでに制限する。1 行を水増しする代わりに、MAX_TRANSACTION_EVENTS
        // を下回る 210 件の差分で密度を確保する。
        int deltas = 210;
        List<Integer> sizes = new ArrayList<>();
        java.util.function.BiConsumer<String, Integer> commit =
                (padChar, revision) -> {
                    try {
                        String records;
                        ObjectNode request;
                        if (revision == 1) {
                            // Genesis stays canonical: exactly two small
                            // records (session.create requires recordCount 2).
                            // 初期トランザクションは正規の形式どおり小さなレコード 2 件にする。session.create
                            // では recordCount が 2 である必要がある。
                            records =
                                    "{\"subtype\":\"session_execution_engine\"}\n"
                                            + "{\"subtype\":\"managed_session_header_v1\"}\n";
                            request = genesisRequest(records, new byte[1024]);
                        } else {
                            long first = (revision - 2L) * deltas + 1;
                            records = TurnEventLines.deltaBytes(TENANT,
                                    WORKSPACE, session, first, deltas,
                                    padChar.repeat(TurnEventLines
                                            .MAX_DELTA_TEXT_BYTES));
                            request = transactionRequest(records, WRITER_A, 1)
                                    .put("expectedJournalRevision",
                                            revision - 1)
                                    .put("expectedCommittedSequence",
                                            first - 1)
                                    .put("firstSequence", first)
                                    .put("lastSequence", first + deltas - 1)
                                    .put("eventCount", deltas)
                                    .put("recordCount", deltas + 1)
                                    .put("transactionId",
                                            "transaction-blob-" + revision)
                                    .put("commandId",
                                            "command-blob-" + revision);
                            if (revision >= 3) {
                                request.put("previousCommitDigest",
                                        "c".repeat(64));
                            }
                        }
                        sizes.add(records.getBytes(StandardCharsets.UTF_8)
                                .length);
                        var result = mvc.perform(post(base + "/transactions:commit")
                                        .header(TenantContextFilter.HEADER,
                                                TENANT)
                                        .header(ManagedSessionStoreModels
                                                        .WRITER_TOKEN_HEADER,
                                                token)
                                        .contentType(MediaType.APPLICATION_JSON)
                                        .content(request.toString()))
                                .andReturn();
                        if (result.getResponse().getStatus() != 200) {
                            String body = result.getResponse()
                                    .getContentAsString();
                            throw new IllegalStateException(
                                    "commit at revision " + revision + " -> "
                                            + result.getResponse().getStatus()
                                            + " " + body.substring(0,
                                                    Math.min(240,
                                                            body.length())));
                        }
                    } catch (IllegalStateException error) {
                        throw error;
                    } catch (Exception error) {
                        throw new IllegalStateException(
                                "commit at revision " + revision, error);
                    }
                };
        // The genesis is tiny; eleven dense transactions carry the
        // cumulative bytes past 8 MiB.
        // 初期トランザクションは小さいが、密なトランザクション 11 件で合計が 8 MiB を超える。
        for (int revision = 1; revision <= 12; revision++) {
            commit.accept(String.valueOf((char) ('a' + revision - 1)), revision);
        }
        // The split below holds only while revisions 1..9 fit the budget
        // and a tenth does not.
        // 以下の分割が成立するのは、リビジョン 1～9 が予算内に収まり、10 件目が収まらない場合だけで
        // ある。
        long firstPage = sizes.subList(0, 9).stream()
                .mapToLong(Integer::longValue).sum();
        assertThat(firstPage).isLessThanOrEqualTo(
                ManagedSessionStoreModels.MAX_TRANSACTION_BYTES);
        assertThat(firstPage + sizes.get(9)).isGreaterThan(
                ManagedSessionStoreModels.MAX_TRANSACTION_BYTES);

        // The byte budget cuts the page even under a generous count limit;
        // the follow-up page reaches the remaining rows.
        // 件数上限に余裕があっても、バイト予算に達した時点でページを区切る。残る行は次のページで取得
        // する。
        mvc.perform(get(base + "/transactions")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                token)
                        .param("workspaceId", WORKSPACE)
                        .param("limit", "10"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.transactions.length()").value(9))
                .andExpect(jsonPath("$.transactions[0].journalRevision")
                        .value(1))
                .andExpect(jsonPath("$.transactions[8].journalRevision")
                        .value(9))
                .andExpect(jsonPath("$.hasMore").value(true));
        mvc.perform(get(base + "/transactions")
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                token)
                        .param("workspaceId", WORKSPACE)
                        .param("afterRevision", "9")
                        .param("limit", "10"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.transactions.length()").value(3))
                .andExpect(jsonPath("$.transactions[0].journalRevision")
                        .value(10))
                .andExpect(jsonPath("$.transactions[2].journalRevision")
                        .value(12))
                .andExpect(jsonPath("$.hasMore").value(false));
    }

    // 【補足】以下は要求 JSON を作るヘルパー。writerRequest は writers:acquire 用（リース 60 秒）。
    private ObjectNode writerRequest(String writerId) {
        return objectMapper.createObjectNode()
                .put("workspaceId", WORKSPACE)
                .put("writerId", writerId)
                .put("leaseMillis", 60_000);
    }

    // 【補足】セッション作成（session.create）の初期トランザクション（リビジョン 0 → 1）を作る。レコード 2 件と
    // コンテキストリソース（resource-context）1 件を含む。各ダイジェストはテスト内で SHA-256 を計算して付ける。
    private ObjectNode genesisRequest(String records, byte[] resourceBytes) {
        ObjectNode request = objectMapper.createObjectNode()
                .put("workspaceId", WORKSPACE)
                .put("writerId", WRITER_A)
                .put("writerGeneration", 1)
                .put("expectedJournalRevision", 0)
                .put("expectedCommittedSequence", 0)
                .put("transactionId", "transaction-genesis")
                .put("operation", "session.create")
                .put("commandId", "command-genesis")
                .put("contentDigest", sha256(records))
                .put("firstSequence", 0)
                .put("lastSequence", 0)
                .put("eventCount", 0)
                .put("activationEpoch", 0)
                .put("recordCount", 2)
                .put("recordBytesBase64", base64(records))
                .put("recordDigest", sha256(records));
        ArrayNode resources = request.putArray("resources");
        resources.addObject()
                .put("resourceId", "resource-context")
                .put("kind", "managed-context")
                .put("schemaVersion", 1)
                .put("byteLength", resourceBytes.length)
                .put("digest", sha256(resourceBytes))
                .put("bytesBase64", Base64.getEncoder()
                        .encodeToString(resourceBytes));
        return request;
    }

    // 【補足】ターン送信（turn.submit）のトランザクション（既定でリビジョン 1 → 2、シーケンス 1）を作る。
    // 各テストは put で必要なフィールドを上書きして使う。
    private ObjectNode transactionRequest(String records, String writerId,
            long generation) {
        return objectMapper.createObjectNode()
                .put("workspaceId", WORKSPACE)
                .put("writerId", writerId)
                .put("writerGeneration", generation)
                .put("expectedJournalRevision", 1)
                .put("expectedCommittedSequence", 0)
                .put("transactionId", "transaction-turn")
                .put("operation", "turn.submit")
                .put("commandId", "command-turn")
                .put("contentDigest", sha256("turn-content"))
                .put("firstSequence", 1)
                .put("lastSequence", 1)
                .put("eventCount", 1)
                .put("eventsDigest", "e".repeat(64))
                .put("commitDigest", "c".repeat(64))
                .put("activationEpoch", 0)
                .put("recordCount", 2)
                .put("recordBytesBase64", base64(records))
                .put("recordDigest", sha256(records));
    }

    // 【補足】固定セッション（BASE）に指定トークンで POST し、200 であることを確認して結果を返す。
    private MvcResult postWithToken(String path, String token,
            JsonNode body) throws Exception {
        return mvc.perform(post(BASE + path)
                        .header(TenantContextFilter.HEADER, TENANT)
                        .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                                token)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body.toString()))
                .andExpect(status().isOk()).andReturn();
    }

    private JsonNode json(String value) throws Exception {
        return objectMapper.readTree(value);
    }

    // 【補足】UTF-8 バイト列の Base64 / SHA-256（16 進小文字）を求める小さなヘルパー。
    private static String base64(String value) {
        return Base64.getEncoder().encodeToString(
                value.getBytes(StandardCharsets.UTF_8));
    }

    private static String sha256(String value) {
        return sha256(value.getBytes(StandardCharsets.UTF_8));
    }

    private static String sha256(byte[] value) {
        try {
            return HexFormat.of().formatHex(
                    MessageDigest.getInstance("SHA-256").digest(value));
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }
}
