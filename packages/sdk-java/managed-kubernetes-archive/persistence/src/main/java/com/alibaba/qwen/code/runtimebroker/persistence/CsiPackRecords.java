package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.managedagent.persistence.JdbcJournalPacks;
import com.alibaba.qwen.code.runtimebroker.CsiNativeActivationProof;

import java.sql.ResultSet;
import java.sql.SQLException;

/**
 * Resolves a CSI journal row's {@code record_bytes}, falling back to the published journal pack
 * once compaction has evicted the SQL blob. The inline {@code record_digest} and {@code byte_length}
 * survive eviction, so the resolved bytes are always re-verified against them. Returns null when the
 * bytes are absent and no pack can supply them (no bundle, or a bundle without a configured object
 * store), or when they fail verification: callers stay fail-closed by requiring a non-null result
 * with their own admission exception.
 *
 * CSI ジャーナル行の record_bytes を取得する。コンパクションで SQL の BLOB が
 * 削除されていれば、公開済みのジャーナルパックから取得する。行内の record_digest
 * と byte_length は削除後も残るため、取得したバイト列を必ず両方と照合する。
 * バイト列がなくパックからも取得できない場合（バンドルがない場合、またはバンドルに
 * オブジェクトストアが設定されていない場合）や、検証に失敗した場合は null を返す。
 * 呼び出し元は null 以外の結果を要求し、取得できなければ固有の例外を出して受け付けない。
 */
final class CsiPackRecords {
    private CsiPackRecords() {
    }

    static byte[] resolve(ResultSet row, JdbcJournalPacks packs, String tenant, String session,
            long revision) throws SQLException {
        byte[] bytes = row.getBytes("record_bytes");
        if (bytes == null) {
            // A storeless bundle cannot supply evicted bytes; return null instead of letting
            // resolveBytes' store() throw 501, so the caller raises its own admission exception.
            // ストアのないバンドルからは削除済みのバイト列を取得できない。
            // resolveBytes が呼ぶ store() で 501 を発生させずに null を
            // 返し、呼び出し元が受け入れ判定用の例外を出せるようにする。
            if (packs == null || !packs.hasObjectStore()) {
                return null;
            }
            bytes = packs.resolveBytes(tenant, session, revision, row.getString("record_digest"),
                    row.getLong("byte_length"));
        }
        if (bytes == null || bytes.length != row.getLong("byte_length")
                || !CsiNativeActivationProof.sha256(bytes).equals(row.getString("record_digest"))) {
            return null;
        }
        return bytes;
    }
}
