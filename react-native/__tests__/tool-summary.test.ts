/**
 * @file __tests__/tool-summary.test.ts
 * @description 摘要与动向句纯函数的单测，锁共享包镜像的口径，
 *   全名进短名出是断言核心，权威版本再改而镜像没跟上时这里先红。
 *   覆盖剥前缀、摘要查表归一化、动向句三级取值链与掩码四组路径。
 */
import {
  shortToolName,
  summarizeToolInput,
  stepPhrase,
  type NarrationTranslate,
} from '../src/lib/tool-summary';

/** 测试用文案表，插值按 i18n 的 {{name}} 形态替换 */
const dict: Record<string, string> = {
  'live.thinking': '思考中',
  'live.read': '正在读取',
  'live.bash': '运行',
  'live.browserOpen': '正在打开',
  'live.browserSnapshot': '正在查看页面结构',
  'live.browserRead': '正在读取网页正文',
  'live.browserScreenshot': '正在截图',
  'live.browserClick': '正在点击',
  'live.browserClickFallback': '正在点击页面元素',
  'live.browserType': '正在填写',
  'live.browserTypeFallback': '正在填写输入框',
  'live.browserWait': '正在等待页面变化',
  'live.browserScroll': '正在滚动页面',
  'live.executing': '正在执行',
};

const t: NarrationTranslate = (key, opts) =>
  Object.entries(opts ?? {}).reduce(
    (s, [k, v]) => s.replaceAll(`{{${k}}}`, String(v)),
    dict[key] ?? key
  );

describe('shortToolName', () => {
  it('剥掉内置条目的全名前缀', () => {
    expect(shortToolName('built_in_memory__update')).toBe('update');
  });

  it('剥掉 MCP 服务的全名前缀', () => {
    expect(shortToolName('dida365__list_undone_tasks_by_time_query')).toBe(
      'list_undone_tasks_by_time_query'
    );
  });

  it('无前缀的短名原样返回', () => {
    expect(shortToolName('bash')).toBe('bash');
  });
});

describe('summarizeToolInput', () => {
  it('内置全名查表前归一化，取命令做摘要', () => {
    expect(
      summarizeToolInput('built_in_terminal__bash', { command: 'ls -la' })
    ).toBe('ls -la');
  });

  it('文件工具全名归一化后取路径做摘要', () => {
    expect(
      summarizeToolInput('built_in_files__read_file', { path: '/tmp/a.ts' })
    ).toBe('/tmp/a.ts');
  });

  it('show_pose 摘要覆盖三参数，动作与气泡转中文观感', () => {
    expect(
      summarizeToolInput('show_pose', {
        pose: '开心',
        motion: 'happy-bounce',
        bubble: 'happy',
      })
    ).toBe('开心 开心弹跳 高兴');
    expect(summarizeToolInput('show_pose', { bubble: 'sigh' })).toBe('叹气');
    expect(summarizeToolInput('show_pose', {})).toBe('');
  });

  it('未登记工具压成 JSON 串并打码凭据', () => {
    const summary = summarizeToolInput('built_in_memory__update', {
      content: 'hello',
      api_key: 'sk-abcdefghijklmnop',
    });
    expect(summary).toContain('hello');
    expect(summary).toContain('********');
    expect(summary).not.toContain('sk-abcdefghijklmnop');
  });
});

describe('stepPhrase', () => {
  it('模型自写短标题第一优先', () => {
    expect(
      stepPhrase(t, {
        tool: 'built_in_memory__update',
        detail: '',
        toolTitle: '查滴答清单今日待办',
      })
    ).toBe('查滴答清单今日待办');
  });

  it('内置全名查表前归一化，bash 走设计短句', () => {
    expect(
      stepPhrase(t, {
        tool: 'built_in_terminal__bash',
        detail: 'npm run test',
      })
    ).toBe('运行 npm run test');
  });

  it('未登记工具兜底显示短名', () => {
    expect(stepPhrase(t, { tool: 'built_in_memory__update', detail: '' })).toBe(
      '正在执行 update'
    );
  });

  it('MCP 全名兜底同样只显短名', () => {
    expect(stepPhrase(t, { tool: 'deepwiki__search', detail: '' })).toBe(
      '正在执行 search'
    );
  });

  it('浏览器四件工具的动向句与摘要镜像共享包', () => {
    expect(
      stepPhrase(t, {
        tool: 'built_in_browser__navigate',
        detail: 'example.com',
      })
    ).toBe('正在打开 example.com');
    expect(stepPhrase(t, { tool: 'navigate', detail: '' })).toBe('正在打开');
    expect(stepPhrase(t, { tool: 'snapshot', detail: '' })).toBe(
      '正在查看页面结构'
    );
    expect(stepPhrase(t, { tool: 'read', detail: '' })).toBe(
      '正在读取网页正文'
    );
    expect(stepPhrase(t, { tool: 'screenshot', detail: '' })).toBe('正在截图');
    expect(
      summarizeToolInput('navigate', { url: 'https://example.com/a' })
    ).toBe('example.com');
    expect(summarizeToolInput('snapshot', { tabId: 't1' })).toBe('');
  });

  it('浏览器四件交互工具的动向句与摘要镜像共享包，裸编号退回通用文案', () => {
    expect(
      stepPhrase(t, { tool: 'built_in_browser__click', detail: '搜索' })
    ).toBe('正在点击 搜索');
    expect(stepPhrase(t, { tool: 'click', detail: 'e12' })).toBe(
      '正在点击页面元素'
    );
    expect(stepPhrase(t, { tool: 'type', detail: 'f1e3' })).toBe(
      '正在填写输入框'
    );
    expect(stepPhrase(t, { tool: 'wait', detail: '' })).toBe(
      '正在等待页面变化'
    );
    expect(stepPhrase(t, { tool: 'scroll', detail: '' })).toBe('正在滚动页面');

    const resolveRef = (ref: string): string | undefined =>
      ref === 'e5' ? '搜索' : undefined;
    expect(summarizeToolInput('click', { ref: 'e5' }, resolveRef)).toBe('搜索');
    expect(summarizeToolInput('click', { ref: 'e9' }, resolveRef)).toBe('e9');
    expect(summarizeToolInput('wait', { text: '结果' })).toBe('结果');
    expect(summarizeToolInput('scroll', { direction: 'up' })).toBe('');
  });
});
