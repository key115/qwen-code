package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;

import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: 「プル型」で保持されたセッションへの HTTP 要求を、DB 上のキューで中継するストアの契約。
// 背景: 通常 Java は Harness へ直接 HTTP を送るが、プル型（work pull）では Harness 側が自分からポーリングして
// セッションの処理権を取る。この場合 Java から Harness へ直接つなげない（または保有者が誰か分からない）ので、
// 要求を SQL の行として積み、保有者（holder）の Harness プロセスが作業ポーリングのついでに受け取って応答を書き戻す。
// - 送信側: adapters の HarnessRequestChannel（SDK の HttpClient の代わりに enqueue → find で応答を待つ）
// - 受信側: control-plane の HarnessWorkPoll（deliver / undeliver / reply）
// - 掃除: control-plane の HarnessRequestSweep（sweep）
// - 実装: persistence の JdbcHarnessRequestStore
// 状態遷移: PENDING（積まれた）→ DELIVERED（ポーリングで渡した）→ ANSWERED（応答済み）、または期限切れ・
// 呼び出し側の打ち切りで EXPIRED。

/** Exchanges for the holder of a pull-held Session, received and answered through its own work poll. （プル型で保持されたセッションの保有者向けのやり取り。保有者は自身の作業ポーリングで受け取り、応答する。） */
public interface HarnessRequestStore {
    public enum State {
        PENDING, DELIVERED, ANSWERED, EXPIRED
    }

    // 【補足】中継する HTTP 要求の中身（メソッド・パス・ヘッダー・本文）と、その応答（ステータス・ヘッダー・本文）。
    public record Exchange(String method, String path, Map<String, String> headers, byte[] body) {
    }

    public record Reply(int status, Map<String, String> headers, byte[] body) {
    }

    // 【補足】キュー上の要求 1 件。placementEpoch はセッションの配置（どの保有者が持つか）の世代で、
    // 保有者が替わった後に古い宛先の要求が処理されないようにする。deadline は DB 時刻基準の期限。
    public record Request(String tenantId, String sessionId, String requestId, long placementEpoch, long deadline,
            Exchange exchange) {
    }

    /** {@code delivered} is false only when no poll ever received the item, so its holder never ran it. （{@code delivered} が false になるのは、どのポーリングもその項目を受け取らなかった場合だけで、保有者は一度も実行していない。） */
    // 【補足】delivered=false なら「Harness 側で実行されていない」と確定できるので、呼び出し側は安全に再送できる。
    // true で応答が無い場合は、実行されたかどうか不明として扱う必要がある。
    public record Outcome(State state, boolean delivered, Reply reply) {
    }

    /** Queues an exchange for the expected placement's holder until a database-time deadline. （想定している配置の保有者宛てに、DB 時刻基準の期限までやり取りをキューに積む。） */
    public Request enqueue(Placement expected, String requestId, Exchange exchange, long timeoutMillis);

    /**
     * Hands a holder boot its pending items within their deadline, oldest first, each to one poll only. Bodies
     * stay within {@code maxBodyBytes}, except that the first item is always handed over.
     *
     * 日本語
     * 保有者の起動（boot）に、期限内の未処理項目を古い順に渡す。各項目は 1 回のポーリングにだけ渡す。本文の合計は
     * {@code maxBodyBytes} 以内に収めるが、先頭の 1 件だけは（大きくても）必ず渡す。
     * 【補足】先頭を必ず渡すのは、上限を超える大きな項目が永遠に配送されず詰まるのを防ぐため。
     */
    public List<Request> deliver(String bootId, int limit, long maxBodyBytes);

    /** Returns delivered items that never left in a poll reply, so the boot's next poll receives them. （渡したがポーリング応答として送り出されなかった項目を未配送に戻し、その起動の次のポーリングで受け取れるようにする。） */
    public void undeliver(String bootId, List<Request> requests);

    /** Records the holder boot's first reply to a delivered item within its deadline. （配送済み項目への保有者の最初の応答を、期限内であれば記録する。） */
    // 【補足】戻り値は記録できたか。2 回目以降の応答や期限切れ後の応答は記録されない（最初の応答だけが有効）。
    public boolean reply(String tenant, String requestId, String bootId, Reply reply);

    // 【補足】要求の現在の状態と応答（ANSWERED のときだけ）を返す。要求が無ければ null。送信側はこれを繰り返し確認して応答を待つ。
    public Outcome find(String tenant, String requestId);

    /** Ends a caller's wait: an open item expires, so no later poll receives it and no reply lands. （呼び出し側の待機を終える。未完了の項目は失効し、以後のポーリングで受け取られることも応答が記録されることもない。） */
    public Outcome close(String tenant, String requestId);

    /** Deletes up to {@code limit} items whose retention after their deadline has passed. （期限後の保持期間を過ぎた項目を最大 {@code limit} 件削除する。） */
    public int sweep(int limit);
}
