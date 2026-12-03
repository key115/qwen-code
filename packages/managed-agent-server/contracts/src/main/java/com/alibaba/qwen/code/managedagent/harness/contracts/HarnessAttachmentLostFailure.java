package com.alibaba.qwen.code.managedagent.harness.contracts;

// 【補足】このファイルの役割: Harness への受け付け（admission）が「古い接続先参照（attachment）」のせいで
// 拒否されたことを表す例外。拒否は作業開始前に起きているので、参照を取り直して安全に再試行できる。
// - adapters の QwenHostedHarnessConnector（turnAdmission / withAttachment）が、デーモンが
//   「そのセッションはもう無い」というコード付き 404 を返したときに、古い参照を破棄してから投げる。
// - control-plane の HarnessCoordinator がこれを catch し、バインディング・スナップショット・
//   処理済み位置（watermark）の扱いからやり直す（末端の送信だけを盲目的に再実行はしない）。
// - ManagedPrWatchService でも再試行可能な失敗の 1 つとして扱われる。

/** A refused admission whose stale reference was invalidated, before any work began. （作業開始前に拒否された受け付け。古い参照はすでに無効化済み。） */
public class HarnessAttachmentLostFailure extends HarnessFailure {
    public HarnessAttachmentLostFailure(Throwable cause) {
        super("Hosted Harness admission needs a fresh attachment", cause);
    }
}
