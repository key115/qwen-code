package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryEvidence;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolHoldRow;
import com.alibaba.qwen.code.runtimebroker.schema.ManagedSchemaKeys;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Proxy;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.EnumSet;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;
import java.util.stream.IntStream;

import static org.junit.jupiter.api.Assertions.*;

// 【補足】このファイルの役割: JdbcToolExecutionRepository（ツール実行台帳 ma_tool_execution の JDBC 実装）の
// 「バインディング単位の棚卸し（inventory）」機能を検証する。
// ランタイムのバインディング（Broker とワーカーの結び付き）が失われたり再起動したりしたとき、Broker は
// findByBinding(bindingId, generation, cursor, limit) でそのバインディングに属するツール実行をページ単位で列挙し、
// 実行中のものを放棄（ABANDONED）にする・結果を回収するなどの後始末を行う。
// また findHoldRowsByHarnessSession() は、再起動時にドレイン（待ち合わせ）すべき保持行だけを軽量に列挙する。
// 確認している主な点:
// - 別インスタンスの Repository（＝別プロセス相当）から全状態の行を安定した順序で漏れなく列挙できる
// - 識別子はバイト単位で厳密に比較され、大文字小文字・末尾空白の別名を受け付けない
// - 壊れたデータは黙って読み飛ばさず例外にする
// テストは H2（MySQL 互換モード）に正本スキーマを作って実行する。
class BindingExecutionInventoryTest {
    // 【補足】テスト共通のバインディング ID・世代と、結果確定時刻として使う固定の時刻。
    private static final String BINDING = "binding";
    private static final long GENERATION = 2;
    private static final Instant COMPLETION = Instant.parse("2026-10-02T00:00:00Z");

    // 【補足】書き込み用と読み取り用に別々の Repository インスタンスを作り（キャッシュ等に頼らず DB から読めることの確認）、
    // verifyInventory() で全状態・ページングを、verifyBounds() で引数の範囲チェックを検証する。
    // 放棄処理には JdbcToolExecutionRepository.abandonByBinding() をトランザクション内で呼ぶ関数を渡す。
    @Test
    void independentJdbcInstancesInventoryEveryStateWithStablePaging() {
        DataSource source = dataSource();
        var writer = new JdbcToolExecutionRepository(source);
        var reader = new JdbcToolExecutionRepository(source);
        verifyInventory(writer, reader, binding ->
                JdbcRepositorySupport.transaction(source, connection -> {
                    JdbcToolExecutionRepository.abandonByBinding(connection, binding);
                    return null;
                }));
        verifyBounds(reader);
    }

    // 【補足】バインディング ID "BINDING" で登録した行は、"binding" では見つからず（大文字小文字を区別）、
    // 末尾空白付きの "BINDING " は不正な識別子として拒否され、完全一致の "BINDING" でのみ取得できることを確認する。
    // MySQL の既定照合順序（大文字小文字を無視し末尾空白を詰める）に頼ると、別バインディングの行を誤って処理してしまう。
    @Test
    void binaryBindingIdentityRejectsCaseAndTrailingSpaceAliases() throws Exception {
        DataSource source = dataSource();
        var writer = new JdbcToolExecutionRepository(source);
        writer.findOrCreate(prepared("foreign-case", "BINDING", GENERATION, "session"));
        var reader = new JdbcToolExecutionRepository(source);
        assertTrue(reader.findByBinding(BINDING, GENERATION, null, 100).isEmpty());
        assertThrows(IllegalArgumentException.class,
                () -> reader.findByBinding("BINDING ", GENERATION, null, 100));
        assertEquals(1, reader.findByBinding("BINDING", GENERATION, null, 100).size());
    }

    @Test
    void binaryHarnessIdentityRejectsCaseAliasesInTheHoldInventory() {
        // #13986 review: a Harness id that differs only in case is a
        // different owner; the canonical schema's binary identity is
        // byte-exact, so the alias must not reach the restart inventory.
        // #13986 レビュー。大文字・小文字だけが異なる Harness ID も別の所有者である。正本のスキーマでは
        // バイナリ識別情報がバイト単位で一致する必要があり、大文字・小文字だけが異なる ID を再起動時の
        // 一覧に含めてはならない。
        // 【補足】"Harness-Case" と "harness-case" の 2 つの保持行を作り、"harness-case" で検索したとき完全一致の行だけが返ることを確認する。
        DataSource source = dataSource();
        var harnessWriter = new JdbcToolExecutionRepository(source);
        harnessWriter.findOrCreate(holdRow("hold-foreign", "Harness-Case"));
        harnessWriter.findOrCreate(holdRow("hold-exact", "harness-case"));
        var harnessReader = new JdbcToolExecutionRepository(source);
        assertEquals(List.of("hold-exact"),
                harnessReader.findHoldRowsByHarnessSession("harness-case", null, 100)
                        .stream().map(ToolHoldRow::executionCallId).toList());
    }

    @Test
    void holdInventoryScansWithoutDecodingNonHoldPayloads() throws Exception {
        // #13986 review R1-7: the restart drain inventory reads two fields
        // off the hold rows. A plain row whose stored result payload cannot
        // be decoded makes the full ledger mapper throw, so the read can
        // only succeed if non-hold history is never materialized.
        // #13986 レビュー R1-7。再起動時のドレイン対象一覧が保持行から読むのは 2 項目だけである。
        // 結果ペイロードをデコードできない通常行を完全な台帳マッパーに渡すと例外になるため、この照会が
        // 成功するのは、保持行以外の履歴を丸ごと復元していない場合だけである。
        // 【補足】「保持行（hold row）」は dispatchMode が background_v3_process のバックグラウンド実行の行（holdRow() 参照）。
        // 同じ Harness Session に通常行 "plain" も作り、その result_json を壊れた JSON に書き換えてから検索する。
        // 保持行だけを軽量に読んでいれば成功し、通常行も完全にデコードしようとすると例外で失敗する。
        DataSource source = dataSource();
        var writer = new JdbcToolExecutionRepository(source);
        writer.findOrCreate(holdRow("hold-exact", "harness-case"));
        writer.findOrCreate(ToolExecutionRecord.prepared("plain", "plain-key",
                "binding", 1, "harness-case", "runtime-plain", "turn", "plain",
                "digest", Map.of("sessionId", "runtime-plain", "promptId",
                        "turn", "callId", "plain", "argsDigest", "digest")));
        try (var connection = source.getConnection();
                var statement = connection.prepareStatement(
                        "UPDATE ma_tool_execution SET result_json = ? "
                                + "WHERE execution_call_id = ?")) {
            statement.setString(1, "{corrupt");
            statement.setString(2, "plain");
            assertEquals(1, statement.executeUpdate());
        }
        var harnessReader = new JdbcToolExecutionRepository(source);
        assertEquals(List.of("hold-exact"),
                harnessReader.findHoldRowsByHarnessSession("harness-case", null, 100)
                        .stream().map(ToolHoldRow::executionCallId).toList());
    }

    // 【補足】findByBinding() は（保持行の軽量検索と違い）各行を完全にデコードし、壊れた結果を拒否することを確認する。
    // キャンセル要求で確定（SETTLED）させた行の result_json を、必須項目が足りない {"executionStatus":"success"} に書き換えると、
    // 棚卸しは空の結果や部分的な結果を返さず IllegalArgumentException になる（壊れた状態のまま後始末を進めないため）。
    @Test
    void jdbcFullyDecodesTerminalRecordsAndRejectsCorruptResults() throws Exception {
        DataSource source = dataSource();
        var writer = new JdbcToolExecutionRepository(source);
        ToolExecutionRecord record = writer.findOrCreate(prepared("settled", BINDING, GENERATION, "session"));
        writer.requestCancel(record.getExecutionCallId(), record.getVersion());
        try (var connection = source.getConnection(); var statement = connection.createStatement()) {
            assertEquals(1, statement.executeUpdate("UPDATE ma_tool_execution "
                    + "SET result_json = '{\"executionStatus\":\"success\"}'"));
        }
        var reader = new JdbcToolExecutionRepository(source);
        assertThrows(IllegalArgumentException.class,
                () -> reader.findByBinding(BINDING, GENERATION, null, 100));
    }

    // 【補足】"bind?ng" で登録した行に対し、不正なサロゲートを含む "bind\ud800ng" で検索すると拒否されることを確認する。
    // 不正なサロゲートを UTF-8 に変換すると "?" に置き換わり、別の ID と同じバイト列になってしまうため（下のテストも参照）。
    @Test
    void jdbcRejectsCorruptExecutionHashesBeforeReturningInventory() throws Exception {
        DataSource source = dataSource();
        new JdbcToolExecutionRepository(source).findOrCreate(prepared("record", "bind?ng", GENERATION, "session"));
        var reader = new JdbcToolExecutionRepository(source);
        // A lookup identity that cannot be encoded as raw UTF-8 is refused
        // at the identity boundary; the stored inventory stays readable.
        // 生の UTF-8 としてエンコードできない検索用識別情報は、識別情報の受け渡し時点で拒否する。
        // 保存済みの一覧は引き続き読み取れる。
        assertThrows(IllegalArgumentException.class,
                () -> reader.findByBinding("bind\ud800ng", GENERATION, null, 100));
        assertEquals(List.of("record"),
                executionIds(reader.findByBinding("bind?ng", GENERATION, null, 100)));
    }

    // 【補足】JdbcRepositorySupport.valueKey()（値のハッシュキー）では "?" と "\ud800" が同じキーになることを前提として示し、
    // そのような別名になる実行 ID での findOrCreate() を拒否して、既存の "?" の行を上書き・混同しないことを確認する。
    @Test
    void jdbcRejectsExecutionIdsThatAliasWhenEncodedForTheHash() {
        DataSource source = dataSource();
        var repository = new JdbcToolExecutionRepository(source);
        repository.findOrCreate(prepared("?", BINDING, GENERATION, "session"));
        assertEquals(JdbcRepositorySupport.valueKey("?"), JdbcRepositorySupport.valueKey("\ud800"));
        // Raw identities are exact UTF-8: the form that aliased under the
        // hash is refused at the identity boundary, and the ledger keeps
        // exactly the original row.
        // 生の識別情報は UTF-8 の完全一致を要求する。ハッシュでは同じキーになっていた表現を識別情報の
        // 受け渡し時点で拒否し、台帳には元の行だけを残す。
        assertThrows(IllegalArgumentException.class,
                () -> repository.findOrCreate(prepared("\ud800", BINDING, GENERATION, "session")));
        assertEquals(List.of("?"), executionIds(repository.findByBinding(BINDING, GENERATION, null, 100)));
    }

    // 【補足】ToolExecutionRepository インターフェースの default 実装の findByBinding() は、
    // 空リストではなく UnsupportedOperationException を投げることを確認する。
    // 棚卸し未対応の独自実装が「該当なし」と答えると、実行中のツールを見落として後始末が完了したと誤判定するため。
    // Proxy で「すべての呼び出しを default メソッドに委譲するだけ」の実装を作って検証している。
    @Test
    void customRepositoryDefaultRejectsInventoryInsteadOfReportingEmpty() {
        ToolExecutionRepository custom = (ToolExecutionRepository) Proxy.newProxyInstance(
                ToolExecutionRepository.class.getClassLoader(), new Class<?>[] {ToolExecutionRepository.class},
                (proxy, method, arguments) -> {
                    assertTrue(method.isDefault());
                    return InvocationHandler.invokeDefault(proxy, method, arguments);
                });
        assertThrows(UnsupportedOperationException.class,
                () -> custom.findByBinding(BINDING, GENERATION, null, 100));
    }

    // 【補足】棚卸しの中核となる検証手順:
    // 1. 実行 ID を 105 個作り、DB と同じ順序（UTF-8 バイト列の符号なし比較）に並べる
    // 2. 先頭の 1 件を作成後、バインディング喪失として abandon を実行 → その行は ABANDONED になり、
    //    稼働中の行は無し（hasActiveByBinding が false）、バインディング側は「書き込み停止の物理的証拠なし」のまま
    // 3. 残り 104 件を作成し、index 1～5 を様々な状態に進める（1: 結果確定、2: 結果不明、3: キャンセル要求、4: 実行中、5: 配送確保のみ）
    // 4. 別バインディング・前後の世代の行も作り、混入しないことの確認に使う
    // 5. 1 ページ目（100 件）が ID 順の先頭 100 件で、全状態（EnumSet.allOf）を含み、単独取得の結果と一致し、変更不可リストであること
    // 6. カーソル位置（99 番目）以降の行をすべて SETTLED に変えても、2 ページ目で残り 5 件を取りこぼさないこと
    //    （状態ではなく ID 順でページングしているため、処理中に状態が変わっても安定する）
    // 7. 最後のカーソル以降は空、世代やバインディングが違えばそれぞれの行だけ、存在しないカーソル値でも ID 順で続きから返る
    private static void verifyInventory(ToolExecutionRepository writer,
            ToolExecutionRepository reader, Consumer<RuntimeBindingRecord> abandon) {
        List<String> ids = IntStream.range(0, 105).mapToObj(index -> "execution-" + index)
                .sorted(Comparator.comparing(ManagedSchemaKeys::identity, Arrays::compareUnsigned)).toList();
        writer.findOrCreate(prepared(ids.getFirst(), BINDING, GENERATION, "session-0"));
        RuntimeBindingRecord lost = lostBinding();
        abandon.accept(lost);
        assertFalse(lost.hasStoppedWriters(), "abandonment has no physical stop proof");
        assertFalse(reader.hasActiveByBinding(BINDING, GENERATION));
        assertEquals(ToolExecutionRecord.State.ABANDONED,
                reader.findByBinding(BINDING, GENERATION, null, 1).getFirst().getState());
        for (int index = 1; index < ids.size(); index++) {
            ToolExecutionRecord record = writer.findOrCreate(
                    prepared(ids.get(index), BINDING, GENERATION, "session-" + index));
            if (index <= 5) {
                record = writer.claimDispatch(record.getExecutionCallId(), "dispatcher", Duration.ofHours(1));
                if (index < 5) {
                    record = writer.compareAndSet(record,
                            record.withState(ToolExecutionRecord.State.EXECUTING, false),
                            record.getDispatchOwner(), record.getDispatchGeneration());
                }
                if (index == 1) {
                    writer.compareAndSet(record, record.withResult(
                            Map.of("executionStatus", "success", "output", List.of("original result")),
                            7, COMPLETION), record.getDispatchOwner(), record.getDispatchGeneration());
                } else if (index == 2) {
                    writer.compareAndSet(record, record.withUnknown(),
                            record.getDispatchOwner(), record.getDispatchGeneration());
                } else if (index == 3) {
                    writer.requestCancel(record.getExecutionCallId(), record.getVersion());
                }
            }
        }
        writer.findOrCreate(prepared("foreign-binding", "other-binding", GENERATION, "session-1"));
        writer.findOrCreate(prepared("older-generation", BINDING, GENERATION - 1, "session-1"));
        writer.findOrCreate(prepared("newer-generation", BINDING, GENERATION + 1, "session-1"));
        List<ToolExecutionRecord> first = reader.findByBinding(BINDING, GENERATION, null, 100);
        assertEquals(ids.subList(0, 100), executionIds(first));
        assertEquals(EnumSet.allOf(ToolExecutionRecord.State.class),
                EnumSet.copyOf(first.stream().map(ToolExecutionRecord::getState).toList()));
        for (ToolExecutionRecord record : first) {
            assertRecordEquals(writer.findByExecutionCallId(record.getExecutionCallId()), record);
        }
        assertThrows(UnsupportedOperationException.class, () -> first.removeFirst());

        for (String id : ids.subList(99, ids.size())) {
            ToolExecutionRecord before = writer.findByExecutionCallId(id);
            assertEquals(ToolExecutionRecord.State.PREPARED, before.getState());
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    writer.requestCancel(id, before.getVersion()).getState());
        }
        List<ToolExecutionRecord> second = reader.findByBinding(BINDING, GENERATION, ids.get(99), 100);
        assertEquals(ids.subList(100, ids.size()), executionIds(second),
                "settling the cursor and remaining rows must not skip them");
        assertTrue(second.stream().allMatch(ToolExecutionRecord::isSettled));
        List<String> visited = new ArrayList<>(executionIds(first));
        visited.addAll(executionIds(second));
        assertEquals(ids, visited);
        assertTrue(reader.findByBinding(BINDING, GENERATION, ids.getLast(), 100).isEmpty());
        assertEquals(List.of("older-generation"),
                executionIds(reader.findByBinding(BINDING, GENERATION - 1, null, 100)));
        assertEquals(List.of("newer-generation"),
                executionIds(reader.findByBinding(BINDING, GENERATION + 1, null, 100)));
        assertEquals(List.of("foreign-binding"),
                executionIds(reader.findByBinding("other-binding", GENERATION, null, 100)));
        assertTrue(reader.findByBinding("absent", GENERATION, null, 100).isEmpty());
        assertEquals(ids.stream().filter(id -> Arrays.compareUnsigned(
                        ManagedSchemaKeys.identity(id),
                        ManagedSchemaKeys.identity("missing-cursor")) > 0).limit(100).toList(),
                executionIds(reader.findByBinding(BINDING, GENERATION, "missing-cursor", 100)));
    }

    // 【補足】findByBinding() の引数の範囲チェック: バインディング ID（null・空・NUL・513 文字以上）、
    // 世代（0 以下）、件数上限（1～100 の範囲外）、カーソル（空・NUL・長すぎ・不正サロゲート）はすべて IllegalArgumentException。
    private static void verifyBounds(ToolExecutionRepository repository) {
        for (String bindingId : Arrays.asList(null, "", "\0", "x".repeat(513))) {
            assertThrows(IllegalArgumentException.class,
                    () -> repository.findByBinding(bindingId, GENERATION, null, 100));
        }
        for (long generation : new long[] {0, -1, Long.MIN_VALUE}) {
            assertThrows(IllegalArgumentException.class,
                    () -> repository.findByBinding(BINDING, generation, null, 100));
        }
        for (int limit : new int[] {-1, 0, 101, Integer.MAX_VALUE}) {
            assertThrows(IllegalArgumentException.class,
                    () -> repository.findByBinding(BINDING, GENERATION, null, limit));
        }
        for (String cursor : List.of("", "\0", "x".repeat(513), "\ud800", "\udc00")) {
            assertThrows(IllegalArgumentException.class,
                    () -> repository.findByBinding(BINDING, GENERATION, cursor, 100));
        }
    }

    // 【補足】ToolExecutionRecord は equals をオーバーライドしていない（参照比較になる）ため、識別情報・配送情報・状態・結果・版数などを項目ごとに比較する。
    private static void assertRecordEquals(ToolExecutionRecord expected, ToolExecutionRecord actual) {
        assertTrue(expected.sameIdentity(actual));
        assertTrue(expected.sameDispatch(actual));
        assertEquals(expected.getState(), actual.getState());
        assertEquals(expected.getExecutionStatus(), actual.getExecutionStatus());
        assertEquals(expected.getResult(), actual.getResult());
        assertEquals(expected.getLastSequence(), actual.getLastSequence());
        assertEquals(expected.isCancelRequested(), actual.isCancelRequested());
        assertEquals(expected.getVersion(), actual.getVersion());
        assertEquals(expected.getSettledAt(), actual.getSettledAt());
        assertEquals(expected.getAbandonedAt(), actual.getAbandonedAt());
        assertEquals(expected.getLossEvidenceId(), actual.getLossEvidenceId());
    }

    private static List<String> executionIds(List<ToolExecutionRecord> records) {
        return records.stream().map(ToolExecutionRecord::getExecutionCallId).toList();
    }

    // 【補足】PREPARED（準備済み・未配送）状態のツール実行記録を作る。最後の Map は実行要求の内容（セッション・プロンプト・呼び出し ID 等）。
    private static ToolExecutionRecord prepared(String id, String bindingId, long generation, String sessionId) {
        return ToolExecutionRecord.prepared(id, id + "-key", bindingId, generation,
                sessionId + "-harness", sessionId, "turn", id, "digest",
                Map.of("sessionId", sessionId, "promptId", "turn", "callId", id,
                        "argsDigest", "digest", "runtimeProtocol", 3));
    }

    // 【補足】保持行（バックグラウンド実行 dispatchMode=background_v3_process）の記録を作る。Harness Session ID で検索される。
    private static ToolExecutionRecord holdRow(String id, String harnessSessionId) {
        return ToolExecutionRecord.prepared(id, id + "-key", "binding", 1,
                harnessSessionId, "runtime-" + id, "turn", id, "digest",
                Map.of("dispatchMode", "background_v3_process", "sessionId",
                        "runtime-" + id, "promptId", "turn", "callId", id,
                        "argsDigest", "digest"));
    }

    // 【補足】「ジャーナル喪失（JOURNAL_LOST）」の復旧証拠を付けた PROVISIONING 状態のバインディング記録を作る。
    // ワーカーとの対応が失われ、配下のツール実行を放棄すべき状況を表す。
    private static RuntimeBindingRecord lostBinding() {
        RuntimeScope scope = new RuntimeScope("tenant", "workspace", "generation",
                "/workspace", "capability", "workspace");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope, null, "test");
        RuntimeProvisionSeed seed = RuntimeProvisionSeed.create(BINDING, GENERATION);
        RuntimeResourceHandle handle = new RuntimeResourceHandle("test", 1, Map.of("resource", "original"));
        RuntimeBindingRecord binding = new RuntimeBindingRecord(BINDING, request, seed, GENERATION,
                RuntimeBindingRecord.State.PROVISIONING, null, handle, 0, false,
                null, null, 0, 0, null, null, COMPLETION);
        return binding.withRecoveryEvidence(new RuntimeRecoveryEvidence("loss", RuntimeRecoveryEvidence.Fact.JOURNAL_LOST,
                "test", COMPLETION, "original-domain", seed.getProvisionRequestId(), seed.getProvisionalRuntimeId(),
                seed.getGatewayIncarnation(), seed.getLeaseId(), seed.getEpoch(), handle), null, COMPLETION);
    }

    // 【補足】テストごとに独立した H2 インメモリ DB を作り、正本スキーマで初期化して返す。
    private static DataSource dataSource() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:binding-inventory-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(source);
        return source;
    }
}
