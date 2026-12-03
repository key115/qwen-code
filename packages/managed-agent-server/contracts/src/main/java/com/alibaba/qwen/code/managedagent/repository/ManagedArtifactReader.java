package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.artifact.ArtifactReadLease;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolResultStore.Artifact;

import java.io.InputStream;
import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: ツール実行の成果物（artifact。ツールが出力したファイルや大きな結果）の本体を、
// オブジェクトストレージなどの保存先から読み出すための契約。
// - 実装は persistence の ToolPublicationArtifactReader（ToolPublicationDataStore から検証付きで読む）。
// - 利用元: control-plane の ManagedArtifactService / ManagedAgentService、server の WorkspaceDiscoveryController。
// - 読み取りの安全性: 読んでいる途中にセッションが退役して成果物が消されないよう、ArtifactReadLease（読み取りリース）を
//   取って読み、読み進める途中で guard（呼び出し側の追加チェック）とリースの有効性を何度も確認する。
// - lease 引数の無いオーバーロードは内部でリースを取り、読み終わり（ストリームの close）で解放する。
//   lease 引数のある版は、呼び出し側が自分で取ったリースを使い回す（複数の読み取りを 1 つのリースで行う）。
public interface ManagedArtifactReader {
    // 【補足】成果物の保存先が設定されているか（無ければ成果物機能自体が使えない）。
    public boolean supported();

    // 【補足】成果物が今も参照可能か（削除・置き換えられていないか）。availability() は複数件をまとめて判定し、
    // 成果物 ID → 可否 のマップを返す。
    public boolean available(Artifact artifact);

    public Map<String, Boolean> availability(List<Artifact> artifacts);

    // 【補足】成果物全体をストリームとして開く。guard は読み取り中に定期的に呼ばれるチェック（例外を投げれば読み取り中断）。
    public InputStream open(Artifact artifact);

    public InputStream open(Artifact artifact, Runnable guard);

    public InputStream open(Artifact artifact, ArtifactReadLease lease, Runnable guard);

    // 【補足】成果物の一部（offset から length バイト、最大 1 MiB）を読み出す。範囲外なら拒否する。
    public byte[] readRange(Artifact artifact, long offset, int length);

    public byte[] readRange(Artifact artifact, long offset, int length, Runnable guard);

    public byte[] readRange(Artifact artifact, long offset, int length,
            ArtifactReadLease lease, Runnable guard);

    // 【補足】成果物のセッションに対する読み取りリースを取得する。使い終わったら close() で解放する。
    public ArtifactReadLease lease(Artifact artifact);
}
