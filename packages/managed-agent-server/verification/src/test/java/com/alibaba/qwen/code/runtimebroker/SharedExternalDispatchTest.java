package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRepositorySupport;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcToolExecutionRepository;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.time.Duration;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.Map;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;

// 【補足】このファイルの役割: 共有（isolation_class=workspace）の外部ワークスペース Runtime における、
// ツール dispatch の読み書き排他（いわゆる Readers-Writer ロック相当）を DB レベルで検証する。
// 同じワークスペースを複数 Session が共有するため、JdbcToolExecutionRepository.claimValidatedDispatch() は
// - 読み取り系ツール（read_file など）同士は同時に dispatch 権を取得できる（共存）
// - 書き込み系ツール（write_file など）は、他の実行が進行中なら取得できない（フェンス）
// - 結果が UNKNOWN（成否不明）の実行が残っていれば、読み取りも含めて新規取得できない
// というルールを SQL で実現している。claimValidatedDispatch は取得できなければ null を返す。
// RuntimeRecoveryContract.Fixture で READY なバインディングと Session を用意した後、
// UPDATE 文でバインディングを external-workspace / workspace 共有に書き換えてこの条件を作っている。
class SharedExternalDispatchTest {
    // 【補足】手順:
    // 1. 読み取り first / second は両方とも取得できる（読み取り同士は共存）
    // 2. 読み取り進行中に write は取得できない
    // 3. second のリースを期限切れ（dispatch_lease_until=1）にし、ペイロードなしの claimDispatch で引き継げる
    //    （引き継ぎは新規受け付けではないので、読み書き判定で拒否してはいけない）
    // 4. first を UNKNOWN にすると、読み取り third も取得できない（不明な副作用が残る間は全面停止）
    // 【補足】ツール名はペイロード JSON の SHA-256 ダイジェストとともに VerifiedDispatchPayload で渡され、
    // 検証済みのツール名で読み書きを判定する。
    @Test
    void sharedReadsCoexistButWritesAndUnknownRemainFenced() throws Exception {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:shared-dispatch-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions, executions, UUID.randomUUID().toString());
        String json = "{\"toolName\":\"read_file\",\"input\":{}}";
        String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(json.getBytes(StandardCharsets.UTF_8)));
        String writeJson = "{\"toolName\":\"write_file\",\"input\":{}}";
        String writeDigest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(writeJson.getBytes(StandardCharsets.UTF_8)));
        var read = VerifiedDispatchPayload.of(digest, "read_file");
        var writePayload = VerifiedDispatchPayload.of(writeDigest, "write_file");
        var first = prepare(fixture, "first", digest);
        var second = prepare(fixture, "second", digest);
        var write = prepare(fixture, "write", writeDigest);
        var third = prepare(fixture, "third", digest);
        try (var connection = source.getConnection();
                var statement = connection.prepareStatement("UPDATE ma_runtime_binding SET provisioner_kind = ?,"
                        + " isolation_class = ? WHERE binding_id = ?")) {
            statement.setString(1, "external-workspace");
            statement.setString(2, "workspace");
            JdbcRepositorySupport.setIdentity(statement, 3, fixture.binding.getBindingId());
            statement.executeUpdate();
        }
        var lease = Duration.ofMinutes(1);
        assertNotNull(executions.claimValidatedDispatch(first.getExecutionCallId(), "owner-a", lease, read));
        assertNotNull(executions.claimValidatedDispatch(second.getExecutionCallId(), "owner-b", lease, read));
        // A new write admission stays fenced while a read is in flight.
        // 読み取りが進行中の間、新しい書き込み要求の受付はフェンスされたままである。
        assertNull(executions.claimValidatedDispatch(write.getExecutionCallId(), "owner-w", lease, writePayload));
        // Taking over a lapsed claim is lifecycle maintenance, not a new
        // admission: the payload-less claim path must not be judged as a
        // writer and refused while a read runs on the same binding.
        // 失効した操作権の引き継ぎは、受付済み実行のライフサイクル保守である。ペイロードなしの操作権取得
        // を書き込み元とみなし、同じバインディングで読み取りが動いているという理由で拒否してはならない。
        try (var connection = source.getConnection();
                var statement = connection.prepareStatement("UPDATE ma_tool_execution SET dispatch_lease_until = 1"
                        + " WHERE execution_call_id = ?")) {
            JdbcRepositorySupport.setIdentity(statement, 1, second.getExecutionCallId());
            statement.executeUpdate();
        }
        assertNotNull(executions.claimDispatch(second.getExecutionCallId(), "owner-takeover", lease));
        try (var connection = source.getConnection();
                var statement = connection.prepareStatement("UPDATE ma_tool_execution SET execution_state = 'UNKNOWN'"
                        + " WHERE execution_call_id = ?")) {
            JdbcRepositorySupport.setIdentity(statement, 1, first.getExecutionCallId());
            statement.executeUpdate();
        }
        assertNull(executions.claimValidatedDispatch(third.getExecutionCallId(), "owner-c", lease, read));
    }

    // 【補足】逆方向: 書き込み writer が進行中の間は読み取り reader が取得できず、
    // writer が SETTLED（確定）になった後は late-reader が取得できることを確認する。
    @Test
    void sharedReadsStayFencedBehindAnInFlightSharedWrite() throws Exception {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:shared-dispatch-writer-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        var bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        var sessions = new JdbcRuntimeSessionRepository(source);
        var executions = new JdbcToolExecutionRepository(source);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions, executions, UUID.randomUUID().toString());
        String writeJson = "{\"toolName\":\"write_file\",\"input\":{}}";
        String writeDigest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(writeJson.getBytes(StandardCharsets.UTF_8)));
        String readJson = "{\"toolName\":\"read_file\",\"input\":{}}";
        String readDigest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(readJson.getBytes(StandardCharsets.UTF_8)));
        var writePayload = VerifiedDispatchPayload.of(writeDigest, "write_file");
        var read = VerifiedDispatchPayload.of(readDigest, "read_file");
        var writer = prepare(fixture, "writer", writeDigest);
        var reader = prepare(fixture, "reader", readDigest);
        var lateReader = prepare(fixture, "late-reader", readDigest);
        try (var connection = source.getConnection();
                var statement = connection.prepareStatement("UPDATE ma_runtime_binding SET provisioner_kind = ?,"
                        + " isolation_class = ? WHERE binding_id = ?")) {
            statement.setString(1, "external-workspace");
            statement.setString(2, "workspace");
            JdbcRepositorySupport.setIdentity(statement, 3, fixture.binding.getBindingId());
            statement.executeUpdate();
        }
        var lease = Duration.ofMinutes(1);
        // The writer holds the shared slot; both read disjuncts must fence.
        // 書き込み元が共有枠を持っているため、どちらの読み取り条件でもフェンスされる必要がある。
        assertNotNull(executions.claimValidatedDispatch(writer.getExecutionCallId(), "owner-w", lease, writePayload));
        assertNull(executions.claimValidatedDispatch(reader.getExecutionCallId(), "owner-r", lease, read));
        // Once the writer settles, a read claims again.
        // 書き込みが確定すれば読み取りは再び操作権を取得できる。
        try (var connection = source.getConnection();
                var statement = connection.prepareStatement("UPDATE ma_tool_execution SET execution_state = 'SETTLED'"
                        + " WHERE execution_call_id = ?")) {
            JdbcRepositorySupport.setIdentity(statement, 1, writer.getExecutionCallId());
            statement.executeUpdate();
        }
        assertNotNull(executions.claimValidatedDispatch(lateReader.getExecutionCallId(), "owner-r2", lease, read));
    }

    // 【補足】admitExecution（バインディングの世代ロック下で実行記録を受け付ける処理）で PREPARED 状態の
    // ツール実行記録を作るヘルパー。suffix で execution ID・callId を一意にし、digest は引数ダイジェスト。
    private static ToolExecutionRecord prepare(RuntimeRecoveryContract.Fixture fixture, String suffix, String digest) {
        return fixture.bindings.admitExecution(fixture.sessions, fixture.executions,
                ToolExecutionRecord.prepared(fixture.id + suffix, fixture.id + suffix + "-key",
                        fixture.binding.getBindingId(), fixture.binding.getGeneration(), fixture.id + "-harness",
                        fixture.session.getRuntimeSessionId(), "turn", suffix, digest,
                        Map.of("sessionId", fixture.session.getRuntimeSessionId(), "promptId", "turn",
                                "callId", suffix, "argsDigest", digest)));
    }
}
