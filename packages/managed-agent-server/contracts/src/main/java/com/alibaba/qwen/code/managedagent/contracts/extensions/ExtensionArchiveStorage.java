package com.alibaba.qwen.code.managedagent.contracts.extensions;

import java.io.IOException;
import java.io.InputStream;

/** Private, durable immutable storage shared by every replica using the Managed catalog. （Managed カタログを使うすべてのレプリカが共有する、非公開で永続的かつ不変のストレージ。） */
public interface ExtensionArchiveStorage {
    record Key(String tenantId, String workspaceId, String digest) { }

    /** Atomically create a complete object; an existing identical object is success, never overwrite it. （完全なオブジェクトを不可分に作成する。同一のオブジェクトがすでにあれば成功とみなし、上書きしない。） */
    void putIfAbsent(Key key, long byteLength, InputStream content) throws IOException;
    InputStream open(Key key) throws IOException;
    /** Validate configuration only. Storage I/O must have finite timeouts and must not replay unknown writes. （設定だけを検証する。ストレージ I/O には有限のタイムアウトを設け、結果不明な書き込みを再送してはならない。） */
    void validateConfiguration();
}
