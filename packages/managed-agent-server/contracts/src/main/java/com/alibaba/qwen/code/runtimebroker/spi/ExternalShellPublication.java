package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;

import java.util.Map;
import java.util.concurrent.CompletionStage;

/**
 * The external foreground-Shell capture lane (#15512 slice C).
 *
 * <p>The external worker keeps its own capture store and exposes it read-only
 * over {@code publication:begin} / {@code publication:read} /
 * {@code publication:stop-drained}; it holds no control-plane credential. The
 * Broker therefore acts as the control plane's producer for that worker: it
 * opens the worker channel, moves the bytes across and acknowledges every
 * sequence, including each stream's empty EOF sequence, before the guarded
 * drained stop may run.
 *
 * <p>A Runtime that cannot prove the lane answers no producer at all. The
 * dispatch-side refusal on a missing producer is wired by the follow-up
 * Broker half (#17474); until it lands, no dispatch reaches this interface.
 *
 * 日本語
 * 外部 Runtime におけるフォアグラウンド Shell 出力のキャプチャ経路（#15512 のスライス C）。
 *
 * <p>外部 Worker は自前のキャプチャストアを持ち、{@code publication:begin} / {@code publication:read} /
 * {@code publication:stop-drained} を通じて読み取り専用で公開する。Worker はコントロールプレーンの認証情報を持たない。
 * そのため Broker が、その Worker に代わってコントロールプレーンへの生産者（producer）を務める。
 * つまり Worker のチャネルを開き、バイト列を運び、各ストリームの空の EOF シーケンスも含めてすべてのシーケンスに
 * 受領確認（ack）を返してから、ガード付きの drained stop（排出完了後の停止）を実行できる。
 *
 * <p>この経路を証明できない Runtime には、生産者は一切用意されない。生産者がない場合の送出側での拒否は、
 * 後続の Broker 側の変更（#17474）で配線される。それが入るまでは、どの送出もこのインターフェースには届かない。
 *
 * 【補足】このファイルの役割: 外部 Worker で実行したシェルコマンドの出力を、管理サーバー側の保存領域へ
 * 安全に移すための 3 段階 API（begin → renew → drain）。実装は server モジュールの ExternalShellPublicationProducer。
 * Worker に認証情報を渡さないことで、侵害された Worker がコントロールプレーンに勝手に書き込めないようにしている。
 */
public interface ExternalShellPublication {
    /**
     * Opens the worker's own capture channel for one already-admitted
     * execution and returns its channel id. The grant names the original
     * publication binding; it is never installed on the worker.
     *
     * 日本語
     * 受け付け済みの 1 つの実行について Worker 側のキャプチャチャネルを開き、そのチャネル ID を返す。
     * grant（公開許可）は元の公開バインディングを示すが、Worker にインストールされることはない。
     */
    CompletionStage<String> begin(RuntimeLease lease,
            RuntimeBindingRecord binding, ToolExecutionRecord execution,
            RuntimePublicationGrant grant);

    /**
     * Extends the worker channel to the grant's current horizon. The grant is
     * bounded by the writer lease and renewed for as long as the Harness owns
     * the Session, while a foreground Shell may outlive one lease; a channel
     * frozen at its opening horizon would close mid-command and no drain could
     * ever complete.
     *
     * 日本語
     * Worker のチャネルの有効期限を grant の現在の期限（horizon）まで延長する。grant は書き込みリース（writer lease）で
     * 期限が区切られ、Harness がその Session を所有している間は更新され続ける。一方、フォアグラウンド Shell は
     * 1 つのリースより長く動くことがある。開いた時点の期限で固定されたチャネルでは、コマンド途中で閉じてしまい、
     * 排出（drain）が永遠に完了しなくなる。
     */
    CompletionStage<Void> renew(RuntimeLease lease, RuntimeBindingRecord binding,
            RuntimePublicationGrant grant, String channelId);

    /**
     * Moves the worker's captured bytes to the control plane and finishes the
     * original publication, acknowledging every delivered sequence. A stage
     * that fails leaves the channel undrained, so the worker keeps the capture
     * and the close refuses rather than releasing storage.
     *
     * 日本語
     * Worker がキャプチャしたバイト列をコントロールプレーンへ移し、配信したすべてのシーケンスに ack を返して
     * 元の公開を完了させる。途中の段階が失敗した場合はチャネルが未排出のまま残るので、Worker はキャプチャを保持し続け、
     * クローズ処理はストレージを解放せずに拒否する（データを失わない側に倒す）。
     */
    CompletionStage<Void> drain(RuntimeLease lease,
            RuntimeBindingRecord binding, ToolExecutionRecord execution,
            RuntimePublicationGrant grant, String channelId,
            Map<String, Object> result);
}
