package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaProjection;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcCsiFilesRetirementGuard;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.atLeastOnce;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: JdbcCsiFilesRetirementGuard（CSI ファイルの退役処理中に通常の書き込みと
// 競合しないよう守るガード）の SQL 発行内容を、JDBC をモックして検証する単体テスト。
// 実 DB は使わず、Mockito で Connection/PreparedStatement/ResultSet をモック化し、
// 発行された SQL 文字列を ArgumentCaptor で捕まえて中身（FOR UPDATE の有無など）を確認する。
// 【補足】「マーカー」とは、そのセッションが CSI ランタイムに紐づいていることを示す
// ma_runtime_slot / ma_runtime_binding の行のこと【推測】。
class CsiRuntimeMarkerProbeTest {
    /**
     * The marker probe runs on every ordinary writer admission. Its plain
     * reads still wait on metadata locks, so both carry the guard class's
     * statement timeout instead of the server's year-long default; neither
     * may take the fence's {@code FOR UPDATE} range locks.
     *
     * 通常の書き込みを受け付けるたびに、マーカーの有無を調べる。ロックを明示しない二つの
     * 読み取りでもメタデータロックを待つことがあるため、サーバー既定の 1 年の
     * 待機時間ではなく、ガード用クラスのステートメントタイムアウトを使う。
     * どちらも保護処理で使う FOR UPDATE の範囲ロックを取得してはならない。
     */
    @Test
    void bothMarkerReadsAreLockFreeAndCarryTheQueryTimeout() throws Exception {
        var connection = mock(Connection.class);
        var statement = mock(PreparedStatement.class);
        var rows = mock(ResultSet.class);
        when(connection.prepareStatement(anyString())).thenReturn(statement);
        when(statement.executeQuery()).thenReturn(rows);

        // 【補足】ResultSet のモックは next() が既定で false を返す＝行なし。よってマーカー無し（false）になる。
        assertThat(JdbcCsiFilesRetirementGuard.hasCsiRuntimeMarker(connection, "tenant", "session")).isFalse();

        var sql = ArgumentCaptor.forClass(String.class);
        verify(connection, times(2)).prepareStatement(sql.capture());
        verify(statement, times(2)).setQueryTimeout(10);
        assertThat(sql.getAllValues()).allSatisfy(text -> assertThat(text).doesNotContain("FOR UPDATE"));
        assertThat(sql.getAllValues()).anySatisfy(text -> assertThat(text)
                .startsWith("SELECT " + ManagedSchemaProjection.RUNTIME_SLOT.columns()
                        + " FROM ma_runtime_slot"));
        assertThat(sql.getAllValues()).anySatisfy(text -> assertThat(text)
                .startsWith("SELECT " + ManagedSchemaProjection.RUNTIME_BINDING.columns()
                        + " FROM ma_runtime_binding"));
    }

    /**
     * The fence keeps the range locks the probe must not take: dropping either
     * suffix, or running a locking call site with the probe's flag, would let a
     * concurrent {@code findOrCreate} insert a second slot/binding between this
     * read and {@code requireOriginal}'s size check.
     *
     * 日本語
     * 一方フェンス（lockManagedSession）側は、プローブが取ってはならない範囲ロックを保持し続ける。
     * どちらかの FOR UPDATE 句を外したり、ロックを取る呼び出し箇所でプローブ用のフラグを使ったりすると、
     * この読み取りと {@code requireOriginal} の件数チェックの間に、並行する {@code findOrCreate} が
     * 2 つ目の slot/binding を挿入できてしまう。
     * 【補足】FOR UPDATE は該当範囲にギャップロック等を取り、他トランザクションの挿入をブロックする（MySQL InnoDB）。
     * このテストは slot と binding を読む 2 つの SQL がどちらも FOR UPDATE を含むことを確認する。
     */
    @Test
    void fenceStillTakesTheForUpdateRangeLocks() throws Exception {
        var connection = mock(Connection.class);
        var placement = mock(ResultSet.class);
        when(connection.getAutoCommit()).thenReturn(false);
        when(placement.next()).thenReturn(true, false);
        when(placement.getString("tenant_id")).thenReturn("tenant");
        // 【補足】placement（runtime_placement テーブルの読み取り）だけ 1 行返し、他の SQL は空の結果を返す。
        // getAutoCommit()=false はトランザクション内で呼ばれている前提を満たすため。
        when(connection.prepareStatement(anyString())).thenAnswer(call -> {
            var prepared = mock(PreparedStatement.class);
            when(prepared.executeQuery()).thenReturn(call.<String>getArgument(0).contains("runtime_placement")
                    ? placement
                    : mock(ResultSet.class));
            return prepared;
        });

        assertThat(JdbcCsiFilesRetirementGuard.lockManagedSession(connection, "tenant", "session")).isNull();

        var sql = ArgumentCaptor.forClass(String.class);
        verify(connection, atLeastOnce()).prepareStatement(sql.capture());
        assertThat(sql.getAllValues().stream()
                .filter(text -> text.contains(" FROM ma_runtime_slot ")
                        || text.contains(" FROM ma_runtime_binding ")).toList())
                .hasSize(2)
                .allSatisfy(text -> assertThat(text).contains("FOR UPDATE"));
    }
}
