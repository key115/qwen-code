// 【補足】このファイルの役割: オーバーレイウィンドウの preload で動くカメラエンジン HostCameraEngine。
// getUserMedia でカメラ映像を取得し、<video> 要素でプレビュー表示しつつ、<canvas> で JPEG（base64）に
// エンコードしてメインプロセスへ渡す。2 つのモードがある。
// - 'live-feed': 指定 fps で定期的にフレームを送る（IPC 'live:camera:frame'）→ リアルタイム音声モデルへの映像入力
// - 'on-demand': メインからの 'live:camera:capture-once' 要求で 1 枚撮影し、'live:camera:snapshot-result' で返す
//   （高解像度の保存用画像 assetImage と、モデル送信用の縮小フレームの 2 種類を作る）
// 生成と IPC 配線は src/preload/index.ts、メイン側の受信は src/main/index.ts（型 CameraSnapshot 等も import している）。
import {
  MAX_INPUT_IMAGE_FRAME_BYTES,
  MAX_CAPTURE_ASSET_BYTES,
  MAX_VISUAL_HEIGHT,
  MAX_VISUAL_WIDTH,
  MIN_VISUAL_HEIGHT,
  MIN_VISUAL_WIDTH,
  fitRealtimeVisualDimensions,
  type VisualMode,
} from '../shared/protocol.ts';

// 【補足】モデル送信用フレームの JPEG エンコード試行リスト（縮小率と画質）。上から順に試し、
// MAX_INPUT_IMAGE_FRAME_BYTES 以下に収まった最初の結果を採用する。`as const` で配列を読み取り専用の
// リテラル型にしている（Java の不変リストに近いが、型レベルで値まで固定される）。
// SNAPSHOT_JPEG_QUALITIES: 保存用スナップショットの画質候補（解像度は維持して画質だけ下げる）。
// HAVE_CURRENT_DATA: HTMLMediaElement.readyState の値 2（現在フレームのデータがある）。
const LIVE_JPEG_ATTEMPTS = [
  { scale: 1, quality: 0.65 },
  { scale: 1, quality: 0.45 },
  { scale: 1, quality: 0.3 },
  { scale: 0.75, quality: 0.55 },
  { scale: 0.75, quality: 0.35 },
  { scale: 0.5, quality: 0.5 },
  { scale: 0.5, quality: 0.3 },
] as const;
const SNAPSHOT_JPEG_QUALITIES = [0.9, 0.8, 0.65, 0.5, 0.35, 0.2, 0.1] as const;
const CAMERA_PREVIEW_SELECTOR = '[data-live-camera-preview]';
const CAMERA_READY_TIMEOUT_MS = 10_000;
const HAVE_CURRENT_DATA = 2;

type CameraDiagnosticDetails = Readonly<
  Record<string, string | number | boolean | undefined>
>;

// 【補足】メインから 'live:camera:set-capture' で渡されるキャプチャ設定。epoch は接続/会話の世代、
// cameraWidth/Height はカメラに要求する解像度、liveWidth/Height は送信フレームの上限サイズ。
export interface CameraCaptureSettings {
  epoch: number;
  mode: VisualMode;
  fps: number;
  cameraWidth: number;
  cameraHeight: number;
  liveWidth: number;
  liveHeight: number;
}

// 【補足】スナップショットのオプション。persistAsset=false なら保存用画像を作らず現在フレームだけ返す。
// snapshotWidth/Height を省略するとカメラのネイティブ最大解像度で撮影する。
export interface CameraSnapshotOptions {
  persistAsset?: boolean;
  snapshotWidth?: number;
  snapshotHeight?: number;
}

// 【補足】image は JPEG の base64 文字列（data URL の "data:image/jpeg;base64," 部分を除いたもの）。
export interface CameraFrame {
  epoch: number;
  image: string;
  width: number;
  height: number;
}

export interface CameraSnapshot extends CameraFrame {
  assetImage?: string;
}

// 【補足】エラーを IPC で送れる短いコード文字列に変換する。DOMException は name、
// 自前の Error（'camera_track_ended' のような英数字＋アンダースコアのみ）はメッセージ、それ以外は汎用コード。
// 任意のメッセージ文字列をそのまま外に出さないための正規化。
function cameraErrorCode(error: unknown): string {
  if (error instanceof DOMException && error.name) return error.name;
  if (error instanceof Error && /^[a-z0-9_]+$/i.test(error.message)) {
    return error.message.slice(0, 128);
  }
  return 'camera_unavailable';
}

// 【補足】Blob を FileReader で data URL に読み込み、カンマ以降の base64 部分だけを返す。
// コールバック型 API（onload/onerror）を new Promise で包んで async/await で使えるようにしている。
function blobBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () =>
      reject(reader.error ?? new Error('jpeg_read_failed'));
    reader.onload = () => {
      const value = typeof reader.result === 'string' ? reader.result : '';
      const separator = value.indexOf(',');
      if (separator < 0) {
        reject(new Error('jpeg_encode_failed'));
        return;
      }
      resolve(value.slice(separator + 1));
    };
    reader.readAsDataURL(blob);
  });
}

function cameraFrameReady(video: HTMLVideoElement): boolean {
  return (
    video.readyState >= HAVE_CURRENT_DATA &&
    video.videoWidth > 0 &&
    video.videoHeight > 0
  );
}

// 【補足】<video> が最初の映像フレームを表示できる状態になるまで待つ。複数のメディアイベントで
// 準備完了を確認し、エラー・トラック終了・タイムアウト（10 秒）のいずれかで reject する。
// settled フラグで resolve/reject を 1 回だけにし、cleanup で全リスナーとタイマーを外す。
function waitForCameraFrame(
  video: HTMLVideoElement,
  stream: MediaStream,
): Promise<void> {
  if (cameraFrameReady(video)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const tracks = stream.getVideoTracks();
    const cleanup = () => {
      clearTimeout(timer);
      for (const event of ['loadeddata', 'canplay', 'playing', 'resize']) {
        video.removeEventListener(event, check);
      }
      video.removeEventListener('error', fail);
      for (const track of tracks) {
        track.removeEventListener('ended', ended);
      }
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const check = () => {
      if (cameraFrameReady(video)) finish();
    };
    const fail = () => finish(new Error('camera_video_unavailable'));
    const ended = () => finish(new Error('camera_track_ended'));
    const timer = setTimeout(
      () => finish(new Error('camera_ready_timeout')),
      CAMERA_READY_TIMEOUT_MS,
    );
    for (const event of ['loadeddata', 'canplay', 'playing', 'resize']) {
      video.addEventListener(event, check);
    }
    video.addEventListener('error', fail, { once: true });
    for (const track of tracks) {
      track.addEventListener('ended', ended, { once: true });
    }
    check();
  });
}

// 【補足】applyConstraints() で解像度を変えた後、新しい設定のフレームが実際に <video> に描画されるまで待つ。
// requestVideoFrameCallback（フレーム描画ごとのコールバック）で、映像サイズがトラック設定と一致するまで
// 繰り返し確認する。2 秒でタイムアウト。
function waitForFreshCameraFrame(
  video: HTMLVideoElement,
  stream: MediaStream,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const track = stream.getVideoTracks()[0];
    let callbackId: number;
    const cleanup = () => {
      clearTimeout(timer);
      video.cancelVideoFrameCallback(callbackId);
      track?.removeEventListener('ended', ended);
    };
    const ended = () => {
      cleanup();
      reject(new Error('camera_track_ended'));
    };
    const check = () => {
      const settings = track?.getSettings();
      if (
        cameraFrameReady(video) &&
        (!settings?.width || settings.width === video.videoWidth) &&
        (!settings?.height || settings.height === video.videoHeight)
      ) {
        cleanup();
        resolve();
      } else {
        callbackId = video.requestVideoFrameCallback(check);
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('camera_snapshot_frame_timeout'));
    }, 2_000);
    track?.addEventListener('ended', ended, { once: true });
    callbackId = video.requestVideoFrameCallback(check);
  });
}

// 【補足】縦横比を保ったまま snapshotWidth/Height に収まる縮小サイズを計算する（拡大はしない: scale ≤ 1）。
function fitSnapshotDimensions(
  width: number,
  height: number,
  options: CameraSnapshotOptions,
): { width: number; height: number } {
  const scale = Math.min(
    1,
    (options.snapshotWidth ?? width) / width,
    (options.snapshotHeight ?? height) / height,
  );
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

// 【補足】撮影画像が要求したネイティブ解像度か（回転で縦横が入れ替わったケースも許容）を判定する。
function matchesNativeDimensions(
  image: ImageBitmap,
  width: number,
  height: number,
): boolean {
  return (
    (image.width === width && image.height === height) ||
    (image.width === height && image.height === width)
  );
}

// 【補足】カメラエンジン本体。generation は setCapture/dispose のたびに進む世代番号で、
// await 後に世代が変わっていたら（停止・設定変更された）処理を中断する。captureInFlight は
// エンコード／撮影の多重実行を防ぐフラグ（live-feed のタイマーとスナップショットが重ならないように）。
export class HostCameraEngine {
  private stream: MediaStream | undefined;
  private video: HTMLVideoElement | undefined;
  private canvas: HTMLCanvasElement | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private captureInFlight = false;
  private generation = 0;
  private settings: CameraCaptureSettings | undefined;

  constructor(
    private readonly onFrame: (frame: CameraFrame) => void,
    private readonly onReady: (epoch: number) => void,
    private readonly onError: (code: string) => void,
    private readonly onDiagnostic: (
      event: string,
      details: CameraDiagnosticDetails,
    ) => void = () => {},
  ) {}

  // 【補足】UI 側のプレビュー枠（[data-live-camera-preview]）に <video> 要素を差し込む。
  // レンダラー（src/renderer/live-view.ts）が枠を描画し直したときに api.attachCameraPreview() 経由で呼ばれる。
  attachPreview(): void {
    const slot = document.querySelector<HTMLElement>(CAMERA_PREVIEW_SELECTOR);
    if (!slot || !this.video) return;
    if (this.video.parentElement !== slot) slot.replaceChildren(this.video);
  }

  // 【補足】カメラキャプチャの開始/停止。手順:
  // 1. 無効化なら dispose して終了。設定が不正なら例外、前回と同一設定なら何もしない
  // 2. 一旦 dispose して世代を進め、getUserMedia でカメラを開く（解像度は ideal 指定＝努力目標）
  // 3. <video> を作ってプレビュー枠に差し込み、再生して最初のフレームが来るまで待つ
  // 4. onReady(epoch)（→ 'live:camera:ready'）を通知し、トラック終了で fail するよう監視
  // 5. live-feed モードなら即時 1 枚＋ setInterval で fps ごとにエンコード・送信
  // 各 await 後に世代を確認し、途中で停止・再設定されたら取得したストリームを閉じて黙って終わる。
  async setCapture(
    enabled: boolean,
    settings?: CameraCaptureSettings,
  ): Promise<void> {
    if (!enabled) {
      this.dispose();
      return;
    }
    if (!settings || !this.isValidSettings(settings)) {
      throw new Error('camera_capture_configuration_invalid');
    }
    if (this.sameSettings(settings)) return;

    this.dispose();
    const generation = this.generation;
    this.settings = { ...settings };
    const requestedWidth = settings.cameraWidth;
    const requestedHeight = settings.cameraHeight;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          width: { ideal: requestedWidth },
          height: { ideal: requestedHeight },
        },
      });
    } catch (error) {
      if (generation !== this.generation) return;
      this.settings = undefined;
      throw error;
    }
    if (generation !== this.generation) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }

    const video = document.createElement('video');
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    video.className = 'camera-preview-video';
    this.stream = stream;
    this.video = video;
    this.canvas = document.createElement('canvas');
    this.attachPreview();
    try {
      await video.play();
      await waitForCameraFrame(video, stream);
    } catch (error) {
      if (generation !== this.generation) return;
      this.dispose();
      throw error;
    }
    if (generation !== this.generation) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }

    video.setAttribute('aria-hidden', 'true');
    this.onDiagnostic('camera_capture_started', {
      epoch: settings.epoch,
      mode: settings.mode,
      fps: settings.fps,
      requestedWidth,
      requestedHeight,
      sourceWidth: video.videoWidth,
      sourceHeight: video.videoHeight,
    });
    this.onReady(settings.epoch);
    for (const track of stream.getVideoTracks()) {
      track.addEventListener(
        'ended',
        () => this.fail(generation, 'camera_track_ended'),
        { once: true },
      );
    }
    if (settings.mode === 'live-feed') {
      const emit = () => {
        void this.encodeFrame(generation, true)
          .then((frame) => {
            if (frame) this.onFrame(frame);
          })
          .catch((error: unknown) => {
            this.fail(generation, cameraErrorCode(error));
          });
      };
      emit();
      this.timer = setInterval(emit, Math.round(1000 / settings.fps));
    }
  }

  // 【補足】on-demand モードでの 1 枚撮影（モデルのツール呼び出し等でメインから要求される）。
  // persistAsset=false なら現在フレームを送信用サイズでエンコードするだけ。それ以外は:
  // 1. captureStill() で高解像度の静止画を取得
  // 2. 保存用 JPEG（最大 MAX_CAPTURE_ASSET_BYTES、画質を段階的に下げる）を作成
  // 3. モデル送信用の縮小 JPEG（最大 MAX_INPUT_IMAGE_FRAME_BYTES）を作成
  // finally で ImageBitmap を解放（close）し、同じ世代なら captureInFlight を戻す。
  // 診断の bytes は base64 長 × 3/4 で元のバイト数を概算している。
  async captureSnapshot(
    options: CameraSnapshotOptions = {},
  ): Promise<CameraSnapshot> {
    const settings = this.settings;
    if (!settings || settings.mode !== 'on-demand') {
      throw new Error('camera_not_in_on_demand_mode');
    }
    if (options.persistAsset === false) {
      const frame = await this.encodeFrame(this.generation, false);
      if (!frame) throw new Error('camera_not_ready');
      return frame;
    }
    if (!this.isValidSnapshotSize(options)) {
      throw new Error('camera_snapshot_configuration_invalid');
    }
    if (this.captureInFlight || !this.stream || !this.video) {
      throw new Error('camera_not_ready');
    }
    this.captureInFlight = true;
    const generation = this.generation;
    let photo: ImageBitmap | undefined;
    try {
      photo = await this.captureStill(generation, options);
      this.assertCurrent(generation);
      const size = fitSnapshotDimensions(photo.width, photo.height, options);
      const asset = await this.encodeJpeg(
        generation,
        photo,
        size.width,
        size.height,
        MAX_CAPTURE_ASSET_BYTES,
        SNAPSHOT_JPEG_QUALITIES.map((quality) => ({ scale: 1, quality })),
      );
      const previewSize = fitRealtimeVisualDimensions(size.width, size.height);
      const frame = await this.encodeJpeg(
        generation,
        photo,
        previewSize.width,
        previewSize.height,
        MAX_INPUT_IMAGE_FRAME_BYTES,
        LIVE_JPEG_ATTEMPTS,
      );
      this.onDiagnostic('camera_snapshot_encoded', {
        epoch: settings.epoch,
        width: size.width,
        height: size.height,
        bytes: Math.floor((asset.image.length * 3) / 4),
        previewWidth: frame.width,
        previewHeight: frame.height,
      });
      return { epoch: settings.epoch, ...frame, assetImage: asset.image };
    } finally {
      photo?.close();
      if (generation === this.generation) this.captureInFlight = false;
    }
  }

  // 【補足】カメラを完全に停止する。世代を進めて進行中の非同期処理を無効化し、タイマー停止・
  // トラック停止（カメラのランプが消える）・<video> 除去・状態リセットを行う。
  dispose(): void {
    this.generation += 1;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    if (this.video) {
      this.video.srcObject = null;
      this.video.remove();
    }
    this.stream = undefined;
    this.video = undefined;
    this.canvas = undefined;
    this.captureInFlight = false;
    this.settings = undefined;
  }

  // 【補足】<video> の現在フレームを送信用サイズ（fitRealtimeVisualDimensions で上限内に縮小）で JPEG 化する。
  // 準備未完了・エンコード中・世代不一致なら undefined を返してそのフレームはスキップ（live-feed の間引き）。
  private async encodeFrame(
    generation: number,
    liveFeed: boolean,
  ): Promise<CameraFrame | undefined> {
    const video = this.video;
    const canvas = this.canvas;
    const settings = this.settings;
    if (
      generation !== this.generation ||
      this.captureInFlight ||
      !video ||
      !canvas ||
      !settings ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
      video.videoWidth === 0 ||
      video.videoHeight === 0
    ) {
      return undefined;
    }

    this.captureInFlight = true;
    try {
      const { width: baseWidth, height: baseHeight } =
        fitRealtimeVisualDimensions(
          video.videoWidth,
          video.videoHeight,
          settings.liveWidth,
          settings.liveHeight,
        );
      const frame = await this.encodeJpeg(
        generation,
        video,
        baseWidth,
        baseHeight,
        MAX_INPUT_IMAGE_FRAME_BYTES,
        LIVE_JPEG_ATTEMPTS,
      );
      this.onDiagnostic('camera_frame_encoded', {
        epoch: settings.epoch,
        mode: liveFeed ? 'live-feed' : 'on-demand',
        width: frame.width,
        height: frame.height,
        bytes: Math.floor((frame.image.length * 3) / 4),
      });
      return { epoch: settings.epoch, ...frame };
    } finally {
      if (generation === this.generation) this.captureInFlight = false;
    }
  }

  // 【補足】canvas に描画して JPEG Blob を作り、maximumBytes 以下になるまで attempts の
  // （縮小率, 画質）を順に試す。どれも収まらなければ 'camera_frame_too_large'。
  // canvas.toBlob はコールバック型 API なので Promise で包んでいる。
  private async encodeJpeg(
    generation: number,
    source: CanvasImageSource,
    width: number,
    height: number,
    maximumBytes: number,
    attempts: ReadonlyArray<{ scale: number; quality: number }>,
  ): Promise<{ image: string; width: number; height: number }> {
    const canvas = this.canvas;
    if (!canvas) throw new Error('camera_not_ready');
    for (const attempt of attempts) {
      this.assertCurrent(generation);
      canvas.width = Math.max(1, Math.round(width * attempt.scale));
      canvas.height = Math.max(1, Math.round(height * attempt.scale));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('camera_canvas_unavailable');
      context.drawImage(source, 0, 0, canvas.width, canvas.height);
      const jpeg = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob(resolve, 'image/jpeg', attempt.quality);
      });
      this.assertCurrent(generation);
      if (!jpeg || jpeg.size === 0) throw new Error('jpeg_encode_failed');
      if (jpeg.size > maximumBytes) continue;
      const image = await blobBase64(jpeg);
      this.assertCurrent(generation);
      return { image, width: canvas.width, height: canvas.height };
    }
    throw new Error('camera_frame_too_large');
  }

  // 【補足】高解像度の静止画を取得する。ImageCapture API（Chromium で利用可）があれば takePhoto() で
  // カメラの最大写真解像度で撮影し、失敗したら診断を残して captureVideoStill()（映像フレームから切り出し）に
  // フォールバックする。サイズ指定なしでネイティブ解像度にならなかった場合も失敗扱いにしてフォールバックする。
  private async captureStill(
    generation: number,
    options: CameraSnapshotOptions,
  ): Promise<ImageBitmap> {
    const track = this.stream?.getVideoTracks()[0];
    if (!track) throw new Error('camera_not_ready');
    if (typeof ImageCapture !== 'undefined') {
      let photo: ImageBitmap | undefined;
      try {
        const capture = new ImageCapture(track);
        const capabilities = await capture.getPhotoCapabilities();
        this.assertCurrent(generation);
        const width = capabilities.imageWidth?.max;
        const height = capabilities.imageHeight?.max;
        if (
          typeof width !== 'number' ||
          !Number.isFinite(width) ||
          width <= 0 ||
          typeof height !== 'number' ||
          !Number.isFinite(height) ||
          height <= 0
        ) {
          throw new Error('camera_photo_resolution_unavailable');
        }
        const blob = await capture.takePhoto({
          imageWidth: width,
          imageHeight: height,
        });
        this.assertCurrent(generation);
        photo = await createImageBitmap(blob);
        this.assertCurrent(generation);
        if (
          options.snapshotWidth === undefined &&
          options.snapshotHeight === undefined &&
          !matchesNativeDimensions(photo, width, height)
        ) {
          throw new Error('camera_snapshot_resolution_unavailable');
        }
        return photo;
      } catch (error) {
        photo?.close();
        this.assertCurrent(generation);
        this.onDiagnostic('camera_photo_fallback', {
          code: cameraErrorCode(error),
        });
      }
    }
    return this.captureVideoStill(generation, track, options);
  }

  // 【補足】ImageCapture が使えない場合の静止画取得。手順:
  // 1. トラックの制約を一時的に高解像度（可能なら resizeMode:'none' でスケーリング無し）に変更
  // 2. 新解像度のフレームが届くのを待って <video> から ImageBitmap を作る
  // 3. finally で元のプレビュー用制約に戻し、戻せなければカメラを fail（エラー通知）させる
  // `track.getCapabilities() as ... & { resizeMode?: string[] }` は型定義に無いプロパティを
  // 交差型（&）で足して参照できるようにする型アサーション（実行時の変換はしない）。
  private async captureVideoStill(
    generation: number,
    track: MediaStreamTrack,
    options: CameraSnapshotOptions,
  ): Promise<ImageBitmap> {
    const video = this.video;
    const stream = this.stream;
    if (!video || !stream) throw new Error('camera_not_ready');
    const capabilities = track.getCapabilities() as MediaTrackCapabilities & {
      resizeMode?: string[];
    };
    const width = options.snapshotWidth ?? capabilities.width?.max;
    const height = options.snapshotHeight ?? capabilities.height?.max;
    if (!width || !height) {
      throw new Error('camera_snapshot_resolution_unavailable');
    }
    const previewConstraints = track.getConstraints();
    let photo: ImageBitmap | undefined;
    try {
      await track.applyConstraints({
        ...previewConstraints,
        width: { ideal: width },
        height: { ideal: height },
        ...(capabilities.resizeMode?.includes('none')
          ? { resizeMode: 'none' }
          : {}),
      });
      this.assertCurrent(generation);
      await waitForFreshCameraFrame(video, stream);
      this.assertCurrent(generation);
      photo = await createImageBitmap(video);
      this.assertCurrent(generation);
      if (
        options.snapshotWidth === undefined &&
        options.snapshotHeight === undefined &&
        !matchesNativeDimensions(photo, width, height)
      ) {
        throw new Error('camera_snapshot_resolution_unavailable');
      }
      return photo;
    } catch (error) {
      photo?.close();
      throw error;
    } finally {
      if (generation === this.generation) {
        try {
          await track.applyConstraints(previewConstraints);
          this.assertCurrent(generation);
          await waitForFreshCameraFrame(video, stream);
          this.assertCurrent(generation);
        } catch (error) {
          photo?.close();
          this.fail(generation, 'camera_preview_restore_failed');
          throw error;
        }
      }
    }
  }

  private assertCurrent(generation: number): void {
    if (generation !== this.generation) throw new Error('camera_not_ready');
  }

  // 【補足】スナップショットサイズの検証。両方省略か、両方とも整数で MIN〜MAX_VISUAL_* の範囲内のみ許可。
  private isValidSnapshotSize(options: CameraSnapshotOptions): boolean {
    return (
      (options.snapshotWidth === undefined &&
        options.snapshotHeight === undefined) ||
      (Number.isInteger(options.snapshotWidth) &&
        Number.isInteger(options.snapshotHeight) &&
        Number(options.snapshotWidth) >= MIN_VISUAL_WIDTH &&
        Number(options.snapshotWidth) <= MAX_VISUAL_WIDTH &&
        Number(options.snapshotHeight) >= MIN_VISUAL_HEIGHT &&
        Number(options.snapshotHeight) <= MAX_VISUAL_HEIGHT)
    );
  }

  // 【補足】IPC で届く設定値の検証（fps 0.1〜10、解像度は最大 3840x2160 など）。preload は信頼境界の
  // 内側だが、メインから届く値でも不正値でカメラを開かないよう防御的に確認している。
  private isValidSettings(settings: CameraCaptureSettings): boolean {
    return (
      Number.isSafeInteger(settings.epoch) &&
      settings.epoch >= 0 &&
      (settings.mode === 'on-demand' || settings.mode === 'live-feed') &&
      Number.isFinite(settings.fps) &&
      settings.fps >= 0.1 &&
      settings.fps <= 10 &&
      Number.isInteger(settings.cameraWidth) &&
      settings.cameraWidth >= MIN_VISUAL_WIDTH &&
      settings.cameraWidth <= 3840 &&
      Number.isInteger(settings.cameraHeight) &&
      settings.cameraHeight >= MIN_VISUAL_HEIGHT &&
      settings.cameraHeight <= 2160 &&
      Number.isInteger(settings.liveWidth) &&
      settings.liveWidth >= MIN_VISUAL_WIDTH &&
      settings.liveWidth <= 3840 &&
      Number.isInteger(settings.liveHeight) &&
      settings.liveHeight >= MIN_VISUAL_HEIGHT &&
      settings.liveHeight <= 2160
    );
  }

  private sameSettings(settings: CameraCaptureSettings): boolean {
    const current = this.settings;
    return Boolean(
      current &&
        current.epoch === settings.epoch &&
        current.mode === settings.mode &&
        current.fps === settings.fps &&
        current.cameraWidth === settings.cameraWidth &&
        current.cameraHeight === settings.cameraHeight &&
        current.liveWidth === settings.liveWidth &&
        current.liveHeight === settings.liveHeight,
    );
  }

  // 【補足】現在世代のエラーならカメラを停止し、onError（→ 'live:camera:capture-error'）でメインへ通知する。
  private fail(generation: number, code: string): void {
    if (generation !== this.generation) return;
    this.dispose();
    this.onError(code);
  }
}
