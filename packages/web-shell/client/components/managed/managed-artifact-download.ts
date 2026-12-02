// 【補足】このファイルの役割: ツール結果の成果物（ログ等のストリーム）を、ブラウザの
// File System Access API（window.showSaveFilePicker）でローカルファイルへ保存する関数を提供する。
// java-managed-agent-provider.ts で options.saveArtifact が未指定のときの既定実装として使われる。
// API が無いブラウザ（Firefox/Safari 等）や SSR 環境では undefined を返し、保存機能を無効にする。
import type { ManagedArtifactSave } from './managed-tool-result-types';

// 【補足】showSaveFilePicker は標準の TS 型定義に含まれないことがあるため、必要な部分だけを
// 自前で型定義している。
interface FilePickerHost {
  showSaveFilePicker(options: {
    suggestedName: string;
  }): Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>;
}

export function browserArtifactSave(): ManagedArtifactSave | undefined {
  if (
    typeof window === 'undefined' ||
    !('showSaveFilePicker' in window) ||
    typeof window.showSaveFilePicker !== 'function'
  ) {
    return undefined;
  }
  // 【補足】保存手順: (1) 保存先ダイアログを開く（ファイル名の記号は `_` に置換）→
  // (2) 中断されていれば例外 → (3) 書き込みストリームを開く → (4) 読み取りストリームを開く
  // （失敗したら書き込み側を abort して空ファイル等を残さないようにする）→
  // (5) pipeTo で流し込む。signal で中断されると pipeTo も中断される。
  return async (artifact, { signal, openStream }) => {
    const file = await (window as unknown as FilePickerHost).showSaveFilePicker(
      {
        suggestedName: `${artifact.stream_role}-${artifact.id.replace(/[^\w-]/g, '_')}.log`,
      },
    );
    signal?.throwIfAborted();
    const writable = await file.createWritable();
    let stream: ReadableStream<Uint8Array>;
    try {
      stream = await openStream();
    } catch (error) {
      await writable.abort(error).catch(() => undefined);
      throw error;
    }
    await stream.pipeTo(writable, { signal });
  };
}
