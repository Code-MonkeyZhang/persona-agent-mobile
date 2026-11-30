/**
 * @file audio-player.test.ts
 * @description 播放器封装的音频会话登记直测，守住先登记会话再建播放器的顺序、整个进程只登记一次，以及登记失败后的重试。
 * 每个用例在隔离的模块注册表里重新加载封装，静态的会话缓存与 mock 调用记录不会跨用例残留。
 */
jest.mock('expo-audio', () => ({
  setAudioModeAsync: jest.fn(() => Promise.resolve()),
  createAudioPlayer: jest.fn(() => ({
    replace: jest.fn(),
    play: jest.fn(),
    pause: jest.fn(),
    addListener: jest.fn(),
  })),
}));

jest.mock('../src/lib/logger', () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

type Fresh = {
  play: (filePath: string) => Promise<void>;
  setAudioModeAsync: jest.Mock;
  createAudioPlayer: jest.Mock;
};

/** 在隔离的模块注册表里加载封装与 expo-audio 的 mock，拿到干净的静态状态与调用记录 */
function loadFresh(): Fresh {
  let fresh!: Fresh;
  jest.isolateModules(() => {
    const expoAudio =
      jest.requireMock<typeof import('expo-audio')>('expo-audio');
    const { getAudioPlayer } = jest.requireActual<
      typeof import('../src/lib/audio-player')
    >('../src/lib/audio-player');
    const player = getAudioPlayer();
    fresh = {
      play: (filePath) => player.play(filePath),
      setAudioModeAsync: expoAudio.setAudioModeAsync as jest.Mock,
      createAudioPlayer: expoAudio.createAudioPlayer as jest.Mock,
    };
  });
  return fresh;
}

describe('audio-player 音频会话登记', () => {
  test('首次播放先登记会话再创建播放器，策略与产品定稿一致', async () => {
    const { play, setAudioModeAsync, createAudioPlayer } = loadFresh();

    await play('/tmp/tts_1.mp3');

    expect(setAudioModeAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        playsInSilentMode: true,
        interruptionMode: 'duckOthers',
        shouldPlayInBackground: false,
      })
    );
    expect(setAudioModeAsync.mock.invocationCallOrder[0]).toBeLessThan(
      createAudioPlayer.mock.invocationCallOrder[0]
    );
  });

  test('连续播放只登记一次会话', async () => {
    const { play, setAudioModeAsync } = loadFresh();

    await play('/tmp/tts_1.mp3');
    await play('/tmp/tts_2.mp3');

    expect(setAudioModeAsync).toHaveBeenCalledTimes(1);
  });

  test('登记失败时本次播放不建播放器，下次播放重新登记', async () => {
    const { play, setAudioModeAsync, createAudioPlayer } = loadFresh();
    setAudioModeAsync.mockImplementationOnce(() =>
      Promise.reject(new Error('native unavailable'))
    );

    await expect(play('/tmp/tts_1.mp3')).rejects.toThrow('native unavailable');
    expect(createAudioPlayer).not.toHaveBeenCalled();

    await play('/tmp/tts_2.mp3');
    expect(setAudioModeAsync).toHaveBeenCalledTimes(2);
    expect(createAudioPlayer).toHaveBeenCalledTimes(1);
  });
});
