// 【補足】このファイルの役割: マイク入力まわりの小さな判定ロジックを、DOM や Electron に依存しない
// 純粋関数として切り出したもの。src/preload/audio-engine.ts（HostAudioEngine）から呼ばれ、
// src/main/__tests__/audio-input-policy.test.ts で単体テストされる。
// - shouldRecheckAudioInput: デバイス変更時に自己診断（self-check）をやり直すべきか
// - audioInputConstraints: getUserMedia() に渡す音声制約（constraints）を組み立てる
// - isUnavailableDevicePreference: 保存済みのマイク指定が「もう使えない」エラーかどうか
// - hasAudioInputDevice: 入力デバイス（audioinput）が 1 つでもあるか

// 【補足】キャプチャ（録音）要求中でなければ true。録音中は HostAudioEngine.handleDeviceChange() 側で
// 入力ストリームを差し替える（refreshCaptureInput）ため、全体の再チェックは不要という判断。
export function shouldRecheckAudioInput(captureRequested: boolean): boolean {
  return !captureRequested;
}

// 【補足】getUserMedia() の audio 制約を返す。モノラル（channelCount: 1）＋ノイズ抑制を常に要求し、
// デバイス ID が指定されていれば `{ exact: id }` でそのデバイスを必須にする。
// `...(cond ? {...} : undefined)` はスプレッド構文で「条件付きでプロパティを追加する」JS の定番イディオム
// （undefined をスプレッドしても何も追加されない）。
export function audioInputConstraints(
  selectedDeviceId?: string,
): MediaTrackConstraints {
  return {
    channelCount: 1,
    noiseSuppression: true,
    ...(selectedDeviceId
      ? { deviceId: { exact: selectedDeviceId } }
      : undefined),
  };
}

// 【補足】保存済みデバイス（exact 指定）が抜かれた・存在しない場合に getUserMedia が投げる
// NotFoundError / OverconstrainedError を判定する。true なら audio-engine.ts の openInputStream() は
// 既定デバイスでの再試行にフォールバックし、それ以外のエラー（権限拒否など）はそのまま投げ直す。
export function isUnavailableDevicePreference(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === 'NotFoundError' || error.name === 'OverconstrainedError')
  );
}

// 【補足】enumerateDevices() の結果に audioinput が含まれるかを見る。HostAudioEngine.checkInput()
// （起動時・再チェック時の自己診断）で使われる。引数型 Pick<MediaDeviceInfo, 'kind'> は
// 「kind プロパティだけを持つ型」（Java にない構造的部分型）で、テストで簡単なオブジェクトを渡せる。
export function hasAudioInputDevice(
  devices: readonly Pick<MediaDeviceInfo, 'kind'>[],
): boolean {
  return devices.some((device) => device.kind === 'audioinput');
}
