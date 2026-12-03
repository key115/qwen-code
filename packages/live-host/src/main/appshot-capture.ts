// 【補足】このファイルの役割: Live Host の画面キャプチャ（Appshot）サービス。ネイティブアドオン（native-appshot.ts）で
// 前面ウィンドウやディスプレイを撮影し、その結果を検証してから、必要に応じて一時ディレクトリへ非公開ファイルとして保存する。
// - 主な呼び出し元: src/main/index.ts の captureOnDemandVisual()（captureFrame / captureDisplayFrame / storePng / storeJpeg）と
//   ディスプレイ一覧の取得（listDisplays）。index.ts の起動処理で new AppshotCaptureService() される。
// - ネイティブから返る値は信頼せず、サイズ上限・PNG/JPEG の署名・文字数上限を検査する（壊れた値や巨大な値を LLM 側へ流さないため）。
// - 保存したファイルは CAPTURE_FILE_TTL_MS（60 秒）後に自動削除する。デーモン側がパスを読み終えるまでの一時置き場【推測】。
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liveMessage } from '@qwen-code/qwen-live/i18n';
import { MAX_CAPTURE_ASSET_BYTES } from '../shared/protocol.ts';
import {
  loadNativeAppshot,
  type NativeAppshot,
  type NativeAppshotCapture,
  type NativeDisplay,
  type NativeDisplayCapture,
} from './native-appshot.ts';

// 【補足】キャプチャ結果に含める文字列・画像の上限。画像上限は shared/protocol.ts の MAX_CAPTURE_ASSET_BYTES（8 MiB）と共有する。
// DISPLAY_UUID はディスプレイ ID（UUID 形式）の検査用正規表現（u フラグ = Unicode モード、i = 大文字小文字を無視）。
const MAX_APP_NAME_CHARS = 512;
const MAX_WINDOW_TITLE_CHARS = 2_048;
const MAX_ACCESSIBILITY_TEXT_CHARS = 32_000;
const MAX_SCREENSHOT_BYTES = MAX_CAPTURE_ASSET_BYTES;
const CAPTURE_FILE_TTL_MS = 60_000;
const DISPLAY_UUID =
  /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;

// 【補足】`value is string` は型ガード（type guard）。true を返した後、呼び出し側では value が string 型として扱われる
// （Java の instanceof 後のキャストを自動で行うイメージ）。
function isDisplayUuid(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length === 36 && DISPLAY_UUID.test(value)
  );
}

// 【補足】検証済みの前面ウィンドウキャプチャ。screenshot は PNG バイト列。
export interface AppshotFrame {
  appName: string;
  windowTitle?: string;
  accessibilityText: string;
  screenshot: Uint8Array;
}

// 【補足】空でない文字列であることを確認し、前後の空白を除いて maximum 文字に切り詰める。field はエラーメッセージ用の項目名。
function boundedText(value: unknown, maximum: number, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Native Appshot returned no ${field}.`);
  }
  return value.trim().slice(0, maximum);
}

// 【補足】ネイティブの前面ウィンドウキャプチャ結果を検証し、AppshotFrame に整形する。
// windowId が正の整数で、screenshot が 1〜MAX_SCREENSHOT_BYTES の Uint8Array であることを要求する。
// windowTitle は空なら省く（`...(cond ? { windowTitle } : {})` は条件付きでプロパティを足す書き方）。
export function validateNativeCapture(
  value: NativeAppshotCapture,
): AppshotFrame {
  if (
    !value ||
    typeof value !== 'object' ||
    !Number.isSafeInteger(value.windowId) ||
    value.windowId <= 0 ||
    !(value.screenshot instanceof Uint8Array) ||
    value.screenshot.byteLength <= 0 ||
    value.screenshot.byteLength > MAX_SCREENSHOT_BYTES
  ) {
    throw new Error('Native Appshot returned an invalid screenshot.');
  }
  const windowTitle =
    typeof value.windowTitle === 'string' && value.windowTitle.trim()
      ? value.windowTitle.trim().slice(0, MAX_WINDOW_TITLE_CHARS)
      : undefined;
  return {
    appName: boundedText(value.appName, MAX_APP_NAME_CHARS, 'application'),
    ...(windowTitle ? { windowTitle } : {}),
    accessibilityText: boundedText(
      value.accessibilityText,
      MAX_ACCESSIBILITY_TEXT_CHARS,
      'accessibility tree',
    ),
    screenshot: value.screenshot,
  };
}

// 【補足】ディスプレイ単位のキャプチャ結果を検証する。
// 1. displayId が UUID で、要求したディスプレイ（'primary' 以外を指定した場合）と一致すること
// 2. screenshot が PNG の署名（先頭 8 バイト 137 80 78 71 13 10 26 10）で始まること
// 3. PNG の先頭チャンクが IHDR（長さ 13、型 0x49484452）で、幅 1〜1920・高さ 1〜1080 であること
//    （DataView で先頭チャンクのビッグエンディアン整数を読む。オフセット 16 が幅、20 が高さ）
// 【推測】ネイティブ側で 1920x1080 以内に縮小して撮る前提で、それを超える値は異常とみなす。
export function validateNativeDisplayCapture(
  value: NativeDisplayCapture,
  requestedDisplay: string,
): NativeDisplayCapture {
  if (
    !value ||
    !isDisplayUuid(value.displayId) ||
    (requestedDisplay !== 'primary' &&
      value.displayId.toLowerCase() !== requestedDisplay.toLowerCase())
  )
    throw new Error(liveMessage('host.error.displayUnavailable'));
  const screenshot = value.screenshot;
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (
    !(screenshot instanceof Uint8Array) ||
    screenshot.byteLength < 33 ||
    screenshot.byteLength > MAX_SCREENSHOT_BYTES ||
    signature.some((byte, index) => screenshot[index] !== byte)
  )
    throw new Error(liveMessage('host.error.displayCapture'));
  const header = new DataView(
    screenshot.buffer,
    screenshot.byteOffset,
    screenshot.byteLength,
  );
  if (
    header.getUint32(8) !== 13 ||
    header.getUint32(12) !== 0x49484452 ||
    header.getUint32(16) < 1 ||
    header.getUint32(16) > 1920 ||
    header.getUint32(20) < 1 ||
    header.getUint32(20) > 1080
  )
    throw new Error(liveMessage('host.error.displayCapture'));
  return { displayId: value.displayId.toLowerCase(), screenshot };
}

// 【補足】キャプチャを直列化して実行し、画像ファイルの保存と後始末を担うサービス。
// captureTail: 実行中・待機中のキャプチャの末尾を指す Promise。cleanupTimers: 自動削除タイマーと対象パスの対応表。
// コンストラクタ引数（保存先と native の取得関数）はテストで差し替えるためのもの
// （`private readonly x = ...` はコンストラクタ引数をそのままフィールドにする TypeScript の省略記法）。
export class AppshotCaptureService {
  private captureTail?: Promise<void>;
  private readonly cleanupTimers = new Map<NodeJS.Timeout, string>();

  constructor(
    private readonly captureDirectory = join(tmpdir(), 'qwen-live-appshot'),
    private readonly native: () => NativeAppshot = loadNativeAppshot,
  ) {}

  captureFrame(): Promise<AppshotFrame> {
    return this.queueCapture(() => this.captureFrameNow());
  }

  // 【補足】ネイティブのディスプレイ一覧を検証して返す。ID の重複、不正な名前・サイズ、primary が 2 つ以上ある場合は
  // 一覧全体を不正とみなし、詳細を隠して利用者向けのローカライズ済みエラー（liveMessage）に置き換える。
  listDisplays(): NativeDisplay[] {
    try {
      const displays = this.native().listDisplays();
      if (!Array.isArray(displays)) throw new Error('Invalid display list');
      const seen = new Set<string>();
      let primary = false;
      return displays.map((display) => {
        if (
          !display ||
          !isDisplayUuid(display.id) ||
          seen.has(display.id.toLowerCase()) ||
          typeof display.name !== 'string' ||
          !display.name.trim() ||
          !Number.isSafeInteger(display.width) ||
          display.width < 1 ||
          !Number.isSafeInteger(display.height) ||
          display.height < 1 ||
          typeof display.primary !== 'boolean' ||
          (display.primary && primary)
        )
          throw new Error('Invalid display');
        seen.add(display.id.toLowerCase());
        primary ||= display.primary;
        return {
          ...display,
          id: display.id.toLowerCase(),
          name: display.name.trim().slice(0, 256),
        };
      });
    } catch {
      throw new Error(liveMessage('host.error.displayList'));
    }
  }

  // 【補足】指定ディスプレイ（既定は 'primary' = メインディスプレイ）を撮影する。
  // ネイティブが投げるエラーの code（DISPLAY_UNAVAILABLE / DISPLAY_PERMISSION）を利用者向けメッセージに変換する。
  captureDisplayFrame(displayId = 'primary'): Promise<NativeDisplayCapture> {
    return this.queueCapture(async () => {
      if (displayId !== 'primary' && !isDisplayUuid(displayId))
        throw new Error(liveMessage('host.error.displayUnavailable'));
      let capture: NativeDisplayCapture;
      try {
        capture = await this.native().captureDisplay(displayId.toLowerCase());
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'code' in error
            ? error.code
            : undefined;
        throw new Error(
          liveMessage(
            code === 'DISPLAY_UNAVAILABLE'
              ? 'host.error.displayUnavailable'
              : code === 'DISPLAY_PERMISSION'
                ? 'runtime.screenPermission'
                : 'host.error.displayCapture',
          ),
        );
      }
      return validateNativeDisplayCapture(capture, displayId);
    });
  }

  // 【補足】キャプチャを 1 つずつ順番に実行するための簡易キュー（Promise チェーン）。
  // 1. 前のキャプチャ（captureTail）があればその完了後に、なければ即座に captureNow を実行する
  // 2. tail は成功・失敗どちらでも undefined で解決する Promise にし、失敗が次のキャプチャへ伝播しないようにする
  // 3. 自分が最後のキャプチャのままなら完了後に captureTail を消す
  // ネイティブの画面撮影を同時に複数走らせないため【推測】。
  private queueCapture<T>(captureNow: () => Promise<T>): Promise<T> {
    const capture = this.captureTail
      ? this.captureTail.then(captureNow)
      : captureNow();
    const tail = capture.then(
      () => undefined,
      () => undefined,
    );
    this.captureTail = tail;
    void tail.then(() => {
      if (this.captureTail === tail) this.captureTail = undefined;
    });
    return capture;
  }

  // 【補足】カメラのスナップショット（JPEG）を保存してパスを返す。JPEG の開始（FF D8）と終了（FF D9）マーカーを確認する。
  async storeJpeg(image: Uint8Array): Promise<string> {
    if (
      image.byteLength < 4 ||
      image.byteLength > MAX_SCREENSHOT_BYTES ||
      image[0] !== 0xff ||
      image[1] !== 0xd8 ||
      image[image.byteLength - 2] !== 0xff ||
      image[image.byteLength - 1] !== 0xd9
    ) {
      throw new Error('Camera returned an invalid JPEG screenshot.');
    }
    await this.prepareCaptureDirectory();
    const path = join(this.captureDirectory, `${randomUUID()}.jpg`);
    await this.writePrivateCapture(path, image);
    this.scheduleCleanup(path);
    return path;
  }

  // 【補足】Appshot の PNG を保存してパスを返す。ファイル名は randomUUID() で推測できない名前にする。
  async storePng(image: Uint8Array): Promise<string> {
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (
      image.byteLength <= signature.length ||
      image.byteLength > MAX_SCREENSHOT_BYTES ||
      signature.some((byte, index) => image[index] !== byte)
    ) {
      throw new Error('Appshot returned an invalid PNG screenshot.');
    }
    await this.prepareCaptureDirectory();
    const path = join(this.captureDirectory, `${randomUUID()}.png`);
    await this.writePrivateCapture(path, image);
    this.scheduleCleanup(path);
    return path;
  }

  // 【補足】終了時に、まだ削除していないキャプチャファイルとタイマーをすべて片付ける。
  dispose(): void {
    for (const [timer, path] of this.cleanupTimers) {
      clearTimeout(timer);
      void unlink(path).catch(() => undefined);
    }
    this.cleanupTimers.clear();
  }

  private async captureFrameNow(): Promise<AppshotFrame> {
    return validateNativeCapture(await this.native().captureAppshot());
  }

  // 【補足】TTL 後にファイルを消すタイマーを登録する。unref() によりこのタイマーだけではプロセスの終了を妨げない。
  private scheduleCleanup(path: string): void {
    const timer = setTimeout(() => {
      this.cleanupTimers.delete(timer);
      void unlink(path).catch(() => undefined);
    }, CAPTURE_FILE_TTL_MS);
    timer.unref?.();
    this.cleanupTimers.set(timer, path);
  }

  // 【補足】保存先ディレクトリを所有者のみアクセス可（0o700）で作り、シンボリックリンクでないこと・
  // グループ/他者の権限ビット（0o077）がないことを確認する（他ユーザーに画面内容を読まれたり差し替えられたりしないため）。
  // 確認後、期限切れの古いキャプチャを削除する。
  private async prepareCaptureDirectory(): Promise<void> {
    await mkdir(this.captureDirectory, { recursive: true, mode: 0o700 });
    const directoryStat = await lstat(this.captureDirectory);
    if (
      !directoryStat.isDirectory() ||
      directoryStat.isSymbolicLink() ||
      (directoryStat.mode & 0o077) !== 0
    ) {
      throw new Error('The Appshot capture directory is not private.');
    }
    await this.removeStaleCaptures();
  }

  // 【補足】flag: 'wx'（既存ファイルがあれば失敗）と mode 0o600 で新規作成し、書き込み後に実ファイル・サイズ・権限を再確認する。
  // 途中で失敗したら書きかけのファイルを消してからエラーを投げ直す。
  private async writePrivateCapture(
    path: string,
    image: Uint8Array,
  ): Promise<void> {
    try {
      await writeFile(path, image, { flag: 'wx', mode: 0o600 });
      const stat = await lstat(path);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size <= 0 ||
        stat.size > MAX_SCREENSHOT_BYTES ||
        (stat.mode & 0o077) !== 0
      ) {
        throw new Error('Appshot wrote an invalid screenshot file.');
      }
    } catch (error) {
      await unlink(path).catch(() => undefined);
      throw error;
    }
  }

  // 【補足】前回の実行などで残った .png / .jpg のうち、更新から TTL を過ぎたものを削除する（読めないディレクトリは無視）。
  private async removeStaleCaptures(): Promise<void> {
    const entries = await readdir(this.captureDirectory, {
      withFileTypes: true,
    }).catch(() => []);
    const now = Date.now();
    await Promise.all(
      entries.map(async (entry) => {
        if (
          !entry.isFile() ||
          (!entry.name.endsWith('.png') && !entry.name.endsWith('.jpg'))
        )
          return;
        const path = join(this.captureDirectory, entry.name);
        const stat = await lstat(path).catch(() => undefined);
        if (stat && now - stat.mtimeMs > CAPTURE_FILE_TTL_MS) {
          await unlink(path).catch(() => undefined);
        }
      }),
    );
  }
}
