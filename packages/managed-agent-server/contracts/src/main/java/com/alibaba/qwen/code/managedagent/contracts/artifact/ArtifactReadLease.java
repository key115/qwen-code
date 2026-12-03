package com.alibaba.qwen.code.managedagent.contracts.artifact;

import com.fasterxml.jackson.databind.JsonNode;

// 【補足】このファイルの役割: ツール出力の成果物（artifact）を読む間だけ有効な「読み取りリース」。
// 読み取り中にセッションが退役（retire）して成果物が削除されるのを防ぎ、期限切れ・退役済みなら
// 読み取りを中断させる。リースは DB（ma_read_lease テーブル）に期限付きで記録される。
// 実装: persistence/.../ToolPublicationRetentionStore.ReadLease。
// 取得元: repository/ManagedArtifactReader.lease()。ストリーム読み出しの途中で定期的に check() を呼ぶ。
// close() でリースを解放する（AutoCloseable なので try-with-resources で使える。close は例外を投げない）。
public interface ArtifactReadLease extends AutoCloseable {
    // 【補足】このリースが指定のテナント・セッションのものか確認する（別セッションの成果物読み取りを防ぐ）。
    public void requireScope(JsonNode key);
    public void requireScope(String tenant, String session);
    // 【補足】リースがまだ有効か確認する。check() は残り期限が少なければ延長（renew）もする。
    // checkReadView() は延長せず有効性だけを確認する。無効なら例外を投げる。
    public void check();
    public void checkReadView();

    @Override
    public void close();
}
