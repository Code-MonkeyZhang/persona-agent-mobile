/**
 * @file lib/audio-player.ts
 * @description 基于 expo-audio 的音频播放器封装
 * 全 app 唯一的音频出口，统一持有音频会话策略与播放器实例
 * 替换式播放策略：新音频到来时停掉当前播放并立即播放新的
 * 使用 lazy 初始化，首次播放时才登记音频会话并创建 Native 播放器实例
 */

import {
  createAudioPlayer,
  setAudioModeAsync,
  type AudioMode,
  type AudioPlayer,
} from 'expo-audio';
import { logger } from './logger';

/**
 * 全 app 唯一的音频会话策略，每个取值都是产品决策，调整声音行为只改这里
 * - playsInSilentMode 让朗读不受硬件静音拨片影响，声音只由 app 内语音开关控制
 * - interruptionMode 在播报时压低其他 app 的音量，播完自动恢复，iOS 与 Android 共用
 * - shouldPlayInBackground 维持退后台暂停、回前台从暂停位续播的现行行为
 */
const AUDIO_MODE: AudioMode = {
  playsInSilentMode: true,
  interruptionMode: 'duckOthers',
  shouldPlayInBackground: false,
  allowsRecording: false,
  shouldRouteThroughEarpiece: false,
};

/** 播放器生命周期回调，语音模块用它驱动动画段切换 */
export interface AudioPlayerCallbacks {
  onStart?: () => void;
  onEnd?: () => void;
}

class AudioPlayerWrapper {
  /** 音频会话登记的 Promise，整个进程只登记一次，失败时清空以便下次重试 */
  private static sessionReady: Promise<void> | null = null;

  private player: AudioPlayer | null = null;
  private callbacks: AudioPlayerCallbacks = {};

  get isPlaying(): boolean {
    return this.player?.playing ?? false;
  }

  /**
   * 注册生命周期回调，整体替换。
   */
  setPlaybackCallbacks(callbacks: AudioPlayerCallbacks): void {
    this.callbacks = callbacks;
  }

  /**
   * 向系统登记音频会话，必须在创建播放器之前完成。
   * 未登记时 iOS 按环境音类处理，硬件静音拨片会把全部声音拦下。
   */
  private static ensureAudioSession(): Promise<void> {
    if (!AudioPlayerWrapper.sessionReady) {
      logger.debug('[Audio] registering audio session');
      AudioPlayerWrapper.sessionReady = setAudioModeAsync(AUDIO_MODE).catch(
        (err) => {
          AudioPlayerWrapper.sessionReady = null;
          logger.error('[Audio] audio session register failed:', err);
          throw err;
        }
      );
    }
    return AudioPlayerWrapper.sessionReady;
  }

  /**
   * lazy 创建底层播放器，创建时挂接一次播放结束监听。
   */
  private ensurePlayer(): AudioPlayer {
    if (!this.player) {
      this.player = createAudioPlayer();
      this.player.addListener('playbackStatusUpdate', (status) => {
        if (status.didJustFinish) {
          logger.debug('[Audio] playback finished');
          this.callbacks.onEnd?.();
        }
      });
      logger.debug('[Audio] player created');
    }
    return this.player;
  }

  /**
   * 播放本地音频文件，首次播放前先登记音频会话，再停掉当前播放并立即播放新的
   * @param filePath - 本地音频文件路径，MP3 格式
   */
  async play(filePath: string): Promise<void> {
    const uri = filePath.startsWith('file://')
      ? filePath
      : `file://${filePath}`;
    logger.debug('[Audio] play:', uri);
    await AudioPlayerWrapper.ensureAudioSession();
    const player = this.ensurePlayer();
    player.replace(uri);
    player.play();
    this.callbacks.onStart?.();
  }

  /** 停止当前播放 */
  async stop(): Promise<void> {
    logger.debug('[Audio] stop');
    this.player?.pause();
  }
}

let _instance: AudioPlayerWrapper | null = null;

/** 获取 AudioPlayer 封装单例（lazy 初始化，首次调用时才创建） */
export function getAudioPlayer(): AudioPlayerWrapper {
  if (!_instance) {
    _instance = new AudioPlayerWrapper();
  }
  return _instance;
}
