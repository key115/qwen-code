package com.alibaba.qwen.code.runtimebroker;

/**
 * Resolves the virtual-thread scheduler's carrier count from the JDK's
 * parallelism read: {@code jdk.virtualThreadScheduler.parallelism} parsed
 * base-10, falling back to the processor count. {@code Integer.getInteger}
 * resolves through {@code Integer.decode}, so a value like {@code 0100}
 * would read as 64 while the JVM builds 100 carriers — every pinning
 * witness must size its fleet from this one read or a misspelled property
 * falsifies it. This models the parallelism read alone: the JDK also
 * clamps it down to {@code jdk.virtualThreadScheduler.maxPoolSize} when
 * that is set, so an externally capped pool makes this read too high.
 *
 * JDK と同じ方法で並列度を読み、仮想スレッドスケジューラーのキャリア数を求める。
 * jdk.virtualThreadScheduler.parallelism を 10 進数で解析し、指定がなければプロセッサー数を
 * 使う。Integer.getInteger は Integer.decode を使うため、0100 を 64 と読んでしまうが、JVM は
 * 100 本のキャリアを作る。ピン留めの検証はすべてこの共通の読み取りでスレッド群の規模を決める。
 * プロパティ名の誤記でも検証結果が誤るためである。ここで扱うのは並列度だけであり、JDK は
 * jdk.virtualThreadScheduler.maxPoolSize が設定されていればその値まで引き下げるため、外部で上限
 * を設けた場合は実際よりも大きな値になる。
 */
final class CarrierCount {
    private CarrierCount() {
    }

    static int resolve() {
        String configured =
                System.getProperty("jdk.virtualThreadScheduler.parallelism");
        if (configured == null) {
            return Runtime.getRuntime().availableProcessors();
        }
        // The JDK's own read of parallelism is a bare Integer.parseInt,
        // once, in VirtualThread.createDefaultScheduler: no trim, no
        // catch. A malformed value kills scheduler init there before any
        // witness can run, so leniency here would only mis-size fleets in
        // a JVM that cannot start a virtual thread at all. This models
        // parallelism alone: the JDK also clamps it down to
        // jdk.virtualThreadScheduler.maxPoolSize when that is set, so an
        // externally capped pool makes this read too high.
        // JDK が並列度を読むのは VirtualThread.createDefaultScheduler の 1 回だけで、空白を除去せず、
        // 例外も捕捉せず Integer.parseInt に渡す。不正な値では検証開始前にスケジューラー初期化が失敗する
        // ので、ここだけ寛容に読んでも、仮想スレッドを開始できない JVM でスレッド群の規模を誤るだけで
        // ある。対象は並列度だけで、JDK は jdk.virtualThreadScheduler.maxPoolSize が設定されていればその
        // 値を上限とする。外部で上限を設けたプールに対しては、この読み取り値が実際を上回る。
        return Integer.parseInt(configured);
    }
}
