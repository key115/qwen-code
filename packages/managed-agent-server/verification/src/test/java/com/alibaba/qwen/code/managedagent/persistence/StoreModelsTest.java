package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.model.StoreModels.CommandRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: StoreModels（DB の行を表す Java の record 群）の振る舞いの単体テスト。
// - SessionRecord.withStatus(): 状態だけを変えた新しい record を作るメソッドが、他の全項目を正しく引き継ぐか。
// - CommandRecord.admitsReplayBy(): 同じ冪等キー（idempotency key）でコマンドが再送されたとき、
//   前回の結果を返してよい相手（記録者＝recorder）かどうかの判定。
// Java の record は不変（immutable）なので、値を変えるときは新しいインスタンスを作り直す。
class StoreModelsTest {
    // withStatus re-invokes the canonical constructor positionally, so a
    // dropped component between two same-typed neighbours still compiles and
    // silently shifts every later argument. Build a record with a distinct
    // value per component and pin each one through the projection.
    // withStatus は標準コンストラクターを位置引数で呼び直す。同じ型の要素が並ぶ箇所で1つ落とすと、
    // その後の引数がすべてずれてもコンパイルが通りうるため、各要素に異なる値を設定し、投影後にそれぞれ
    // 確認する。
    // 【補足】全項目に「-carry」付きの異なる値・異なる数値（11〜17）を入れ、status 以外がずれずに
    // コピーされたことを 1 項目ずつ確認する。workspace は isSameAs で同一インスタンスであることまで確認している。
    @Test
    void withStatusCarriesEveryComponent() {
        ContextBinding workspace = new ContextBinding("tenant-carry",
                "ws-carry", 3, "storage-carry", ".", "config-carry", 4);
        SessionRecord session = new SessionRecord("tenant-carry",
                "session-carry", "agent-carry", "revision-carry",
                "title-carry", "ACTIVE", "boot-carry", "epoch-carry", 11L,
                12L, 13L, 14L, 15L, 16L, 17L, workspace, "approval-carry",
                "profile-carry", "digest-carry");

        SessionRecord projected = session.withStatus("CLOSED");

        assertThat(projected.status()).isEqualTo("CLOSED");
        assertThat(projected.tenantId()).isEqualTo("tenant-carry");
        assertThat(projected.sessionId()).isEqualTo("session-carry");
        assertThat(projected.agentId()).isEqualTo("agent-carry");
        assertThat(projected.agentRevision()).isEqualTo("revision-carry");
        assertThat(projected.title()).isEqualTo("title-carry");
        assertThat(projected.harnessBootId()).isEqualTo("boot-carry");
        assertThat(projected.harnessEventEpoch()).isEqualTo("epoch-carry");
        assertThat(projected.harnessLastEventId()).isEqualTo(11L);
        assertThat(projected.lastSequence()).isEqualTo(12L);
        assertThat(projected.replayFloorSequence()).isEqualTo(13L);
        assertThat(projected.createdAt()).isEqualTo(14L);
        assertThat(projected.updatedAt()).isEqualTo(15L);
        assertThat(projected.deletedAt()).isEqualTo(16L);
        assertThat(projected.version()).isEqualTo(17L);
        assertThat(projected.workspace()).isSameAs(workspace);
        assertThat(projected.approvalMode()).isEqualTo("approval-carry");
        assertThat(projected.toolProfile()).isEqualTo("profile-carry");
        assertThat(projected.agentDefinitionDigest())
                .isEqualTo("digest-carry");
    }

    // The recorder half of every command replay gate. A stamped receipt
    // answers only its recorder; the UNATTRIBUTED stamp answers nobody, so
    // a server-keyed command stays on the creator gate. A missing stamp
    // cannot identify a recorder.
    // すべてのコマンド再送判定に共通する記録者の条件。印のある受領記録は自身の記録者だけに応答する。
    // UNATTRIBUTED なら誰にも応答せず、サーバーがキーを付けたコマンドは作成者の判定を使う。
    // 印がなければ記録者を識別できない。
    // 【補足】actorKey（テナント＋アクター名から作る記録者キー）が付いたコマンドは同じアクターの再送だけを許可し、
    // 別アクター・不正な文字を含む名前・null は拒否する。UNATTRIBUTED（空の印）や印なし（null）は誰にも許可しない。
    // 他人が同じ冪等キーを使って別人のコマンド結果を盗み見ることを防ぐためのチェック。
    @Test
    void admitsReplayByFollowsTheRecorderStamp() {
        byte[] recorder = ManagedWorkspaceRegistry.actorKey("tenant", "actor-a");

        assertThat(command(recorder).admitsReplayBy("actor-a")).isTrue();
        assertThat(command(recorder).admitsReplayBy("actor-b")).isFalse();
        assertThat(command(recorder).admitsReplayBy("bad\nactor")).isFalse();
        assertThat(command(recorder).admitsReplayBy(null)).isFalse();

        assertThat(command(ManagedReceipts.UNATTRIBUTED).admitsReplayBy("actor-a"))
                .isFalse();
        assertThat(command(ManagedReceipts.UNATTRIBUTED).admitsReplayBy(null))
                .isFalse();

        assertThat(command(null).admitsReplayBy("actor-b")).isFalse();
        assertThat(command(null).admitsReplayBy(null)).isFalse();
    }

    // Every command receipt this build writes carries a recorder column: an
    // actor-less insert stores the zero-byte UNATTRIBUTED stamp.
    // このビルドが書く全コマンド受領記録には記録者の列がある。アクターのない挿入は0バイトの
    // UNATTRIBUTED の印を保存する。
    // 【補足】H2 に実際のスキーマを作り ManagedReceipts.insertCommand() で受領記録を保存して読み戻す。
    // アクター無しで保存すると actor_key 列は null ではなく 0 バイト配列（UNATTRIBUTED）になり、
    // アクター付きなら同じ actorKey が保存されることを確認する。
    @Test
    void anActorlessCommandReceiptIsStampedUnattributed() {
        var data = new DriverManagerDataSource("jdbc:h2:mem:receipt-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(data);
        var jdbc = new ManagedSchemaJdbcTemplate(data);
        ManagedReceipts.insertCommand(jdbc, "tenant", "CANCEL_TURN", "server-keyed",
                "digest", "session", "turn", "COMPLETED", null, 1);
        ManagedReceipts.insertCommand(jdbc, "tenant", "SUBMIT_TURN", "stamped",
                "digest", "session", "turn", "COMPLETED", null,
                ManagedWorkspaceRegistry.actorKey("tenant", "actor-a"), 1);

        byte[] unattributed = ManagedReceipts.command(jdbc, "tenant",
                "CANCEL_TURN", "server-keyed", false).actorKey();
        byte[] stamped = ManagedReceipts.command(jdbc, "tenant",
                "SUBMIT_TURN", "stamped", false).actorKey();

        assertThat(unattributed).isNotNull().isEmpty();
        assertThat(command(unattributed).admitsReplayBy("actor-b")).isFalse();
        assertThat(stamped).isEqualTo(
                ManagedWorkspaceRegistry.actorKey("tenant", "actor-a"));
    }

    // 【補足】指定の actorKey を持つ CommandRecord を作るヘルパー（他の項目は固定値）。
    private static CommandRecord command(byte[] actorKey) {
        return new CommandRecord("tenant", "RENAME_SESSION", "key",
                "digest", "session", null, "COMPLETED", "ACTIVE", actorKey,
                1L, 1L);
    }
}
