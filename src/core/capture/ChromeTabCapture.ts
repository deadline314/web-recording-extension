/**
 * Chrome 實作：tabCapture streamId → getUserMedia（offscreen context）。
 * tabCapture 直接從 render pipeline 取畫面，overhead 低於 getDisplayMedia。
 */
import { AppError } from '@/shared/errors';
import { createLogger } from '@/shared/logger';
import { micProcessingConstraints } from '@/core/audio/micProcessing';
import type { MicConfig, RecordingConfig } from '@/core/session/types';
import type { CaptureAdapter, CaptureCapabilities } from './CaptureAdapter';

const log = createLogger('capture');

export class ChromeTabCaptureAdapter implements CaptureAdapter {
  #streams: MediaStream[] = [];

  capabilities(): CaptureCapabilities {
    return {
      tabCapture: true,
      documentPip: 'documentPictureInPicture' in window,
    };
  }

  async acquireTabStream(streamId: string, config: RecordingConfig): Promise<MediaStream> {
    try {
      // chromeMediaSource 為 Chrome 專屬非標準 constraint。
      // 音訊一律要（純音訊模式就是為了它才來取分頁串流）；影像則看開關——
      // 純音訊模式下多要一條 video track，等於白白付整條擷取與編碼的成本。
      const constraints = {
        audio: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: streamId,
          },
        },
        ...(config.video.enabled
          ? {
              video: {
                mandatory: {
                  chromeMediaSource: 'tab',
                  chromeMediaSourceId: streamId,
                  maxWidth: config.width,
                  maxHeight: config.height,
                  maxFrameRate: config.frameRate,
                },
              },
            }
          : {}),
      } as unknown as MediaStreamConstraints;

      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      this.#streams.push(stream);
      log.info('tab stream acquired', stream.getTracks().map((t) => t.kind));
      return stream;
    } catch (e) {
      throw new AppError('CAPTURE_FAILED', e instanceof Error ? e.message : String(e));
    }
  }

  async acquireMicStream(config: MicConfig): Promise<MediaStream> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(config.deviceId ? { deviceId: { exact: config.deviceId } } : {}),
          ...micProcessingConstraints(config.processing),
        },
      });
      this.#streams.push(stream);
      log.info('mic stream acquired');
      return stream;
    } catch (e) {
      throw new AppError('MIC_FAILED', e instanceof Error ? e.message : String(e));
    }
  }

  releaseAll(): void {
    for (const stream of this.#streams) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          /* 冪等：忽略 */
        }
      }
    }
    this.#streams = [];
  }
}
