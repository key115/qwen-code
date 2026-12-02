package com.alibaba.qwen.code.managedagent.contracts.artifact;

import java.io.InputStream;

/**
 * Private, immutable object storage for one publication service.
 * Implementations report backend failures through {@link ToolPublicationStorageException}.
 *
 * 日本語
 * 1 つの公開サービスが使う、非公開で上書きできないオブジェクトストレージ。実装はバックエンドの
 * 障害を {@link ToolPublicationStorageException} で通知する。
 */
public interface ToolPublicationObjectStore {
    /**
     * One physical create, with no automatic retries, for a key exclusively owned by its durable
     * PUT attempt. An existing key must never be overwritten. Once the complete object is readable,
     * this invocation must not create it again, including after a later deletion.
     *
     * 日本語
     * 永続化された PUT 試行が排他的に所有するキーに対し、実際の作成を自動再試行なしで 1 回だけ行う。
     * 既存キーの上書きは禁止。オブジェクト全体が一度読めるようになったら、後で削除されてもこの呼び出しで再作成してはならない。
     */
    public void putIfAbsent(String key, byte[] bytes);

    /** The caller closes the stream after verifying its complete contents. （呼び出し元は内容全体を検証した後にストリームを閉じる。） */
    public InputStream open(String key);

    /** Check authorization before each new storage request, including implementation retries. （実装内部の再試行も含め、ストレージへの新たな要求を行うたびに、その前に権限を検査する。） */
    public default InputStream open(String key, Runnable guard) {
        guard.run();
        return open(key);
    }

    /**
     * Range read with the same guard-before-each-request contract as {@link #open(String, Runnable)}.
     * The caller closes the stream after verifying its complete contents. Implementations must not
     * retry without re-running the guard.
     *
     * 日本語
     * {@link #open(String, Runnable)} と同じく、要求のたびに事前の権限検査を
     * 行う範囲読み取り。呼び出し元は内容全体を検証した後でストリームを閉じる。再試行時も実装は必ず権限を検査し直す。
     */
    public InputStream openRange(String key, long offset, long length, Runnable guard);

    /** Physically delete the exact owned key; an absent object is already deleted. （所有する正確なキーのオブジェクトを物理削除する。存在しなければ削除済みとみなす。） */
    public default void deleteIfPresent(String key) {
        throw new UnsupportedOperationException("Output deletion is not supported by this adapter");
    }

    /** Validate private, durable, immutable storage and exact-key deletion guarantees. （ストレージの非公開性、永続性、不変性、および指定したキーだけが削除されるという保証を検証する。） */
    public void validateConfiguration();
}
