/**
 * @file tool-summary.ts
 * @description 工具调用参数摘要与动向句的纯函数，react-native 侧的镜像文件。
 *   - 权威版本在 persona-agent dev 的 packages/shared/src/tool-summary.ts，
 *     本文件整块镜像维护，两处改动需同步，这是跨仓纪律
 *   - 唯一偏差是 hostnameFromUrl 用正则实现，RN 的类型环境不带 WHATWG URL 全局，
 *     isSnapshotRef 留在本文件，shared 把它放在 browser.ts 而这里没有镜像那个文件
 *   - 零 react-native 依赖，jest 可直接 import，镜像口径由 __tests__/tool-summary.test.ts 锁定
 *   - 演出的动作与气泡名单取自 lib/performance，那是 shared 的 performance.ts 的镜像
 */
import {
  BUBBLE_CN,
  MOTION_CN,
  isBubbleName,
  isMotionName,
} from './performance.ts';

/** 掩码替换用的固定星串，定长不泄露原始凭据长度 */
const MASK = '********';

/** 值形态的凭据正则清单，整段替换为固定星串 */
const SENSITIVE_VALUE_RES: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bghp_[A-Za-z0-9]{20,}/g,
  /\bgho_[A-Za-z0-9]{20,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g,
];

/** 键值对形态的凭据正则，键保留值替换 */
const SENSITIVE_PAIR_RE =
  /(\b(?:token|password|api_key)\b["']?\s*[:=]\s*)(["']?)[^\s"',}]+\2/gi;

/**
 * 对文本里的凭据形态打码，值形态整段替换，键值对形态保留键只换值
 * @param text 待打码的原文
 */
export function maskSensitive(text: string): string {
  let out = text;
  for (const re of SENSITIVE_VALUE_RES) {
    out = out.replace(re, MASK);
  }
  return out.replace(SENSITIVE_PAIR_RE, `$1$2${MASK}$2`);
}

/**
 * 文案截断，超上限裁到 max 减一并补省略号
 * @param text 原文
 * @param max 上限字符数
 */
export function trunc(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

/**
 * 路径取 basename，结尾斜杠剥掉后取最后一段
 * @param path 原始路径
 */
export function baseName(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() || path;
}

/**
 * 取网址的主机名并去掉开头的 www，解析失败回退原文
 * RN 的类型环境不带 WHATWG URL 全局，用正则承担同一职责
 * @param url 原始网址
 */
function hostnameFromUrl(url: string): string {
  const matched = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]+@)?([^/?#:]+)/i.exec(url);
  return matched ? matched[1].replace(/^www\./, '') : url;
}

/**
 * 值是不是一个裸的快照编号，形如 e12，iframe 里的形如 f1e3
 * shared 把它放在 browser.ts，mobile 没有镜像那个文件，这里保留同一份实现
 * @param value 待判断的字符串
 */
function isSnapshotRef(value: string): boolean {
  return /^(?:f\d+)?e\d+$/.test(value);
}

/**
 * 剥掉工具全名的条目前缀，返回短名。
 * 全名格式为条目id__短名，按第一个双下划线切分，无前缀的原样返回。
 * @param toolName 工具全名或短名
 */
export function shortToolName(toolName: string): string {
  const sep = toolName.indexOf('__');
  return sep === -1 ? toolName : toolName.slice(sep + 2);
}

/**
 * 把工具入参对象压成一句参数摘要，供时间线行动向句复用
 * 摘要只取关键参数字段，缺参返回空串由调用方走文案回退，掩码先于截断执行
 * @param toolName 工具全名或短名
 * @param toolInput 解析后的入参对象
 * @param resolveRef 把快照编号换成元素名的回调，浏览器分组的点击与填写用它，缺省时摘要留编号
 */
export function summarizeToolInput(
  toolName: string,
  toolInput?: Record<string, unknown>,
  resolveRef?: (ref: string) => string | undefined
): string {
  if (!toolInput) return '';
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  let summary: string;
  switch (shortToolName(toolName)) {
    case 'read_file':
    case 'write_file':
    case 'edit_file':
      summary = str(toolInput.path);
      break;
    case 'bash':
      summary = str(toolInput.command);
      break;
    case 'bash_output':
    case 'bash_kill':
      summary = str(toolInput.bash_id);
      break;
    case 'web_fetch':
      summary = hostnameFromUrl(str(toolInput.url));
      break;
    case 'navigate':
      // 后退时没有网址，摘要为空，动向句只说正在打开
      summary = hostnameFromUrl(str(toolInput.url));
      break;
    case 'snapshot':
    case 'read':
    case 'screenshot':
      summary = '';
      break;
    case 'click':
    case 'type': {
      // 换不到元素名时摘要留编号，动向句遇到裸编号退回通用文案
      const ref = str(toolInput.ref);
      summary = resolveRef?.(ref) || ref;
      break;
    }
    case 'wait':
      summary = str(toolInput.text);
      break;
    case 'scroll':
      summary = '';
      break;
    case 'show_pose': {
      const { motion, bubble } = toolInput;
      summary = [
        str(toolInput.pose),
        isMotionName(motion) ? MOTION_CN[motion] : str(motion),
        isBubbleName(bubble) ? BUBBLE_CN[bubble] : str(bubble),
      ]
        .filter(Boolean)
        .join(' ');
      break;
    }
    case 'get_current_pose':
      summary = '';
      break;
    default:
      summary = trunc(maskSensitive(JSON.stringify(toolInput)), 40);
      break;
  }
  return maskSensitive(summary);
}

/** stepPhrase 的文案函数最小形状，i18n 的 t 满足 */
export type NarrationTranslate = (
  key: string,
  opts?: Record<string, unknown>
) => string;

/** stepPhrase 的入参最小形状，LiveStep 与 Thought 适配都结构兼容 */
export interface NarrationStep {
  tool: string;
  detail: string;
  toolTitle?: string;
}

/**
 * 单个步骤的自然语言动向句，三级取值链，模型自写短标题优先，
 * 查表翻译次之，未登记的第三方工具回退 正在执行 加短名，
 * 全名先剥条目前缀再查表，截断口径只剩 Bash 24。
 * @param t 文案函数
 * @param step 待叙述的步骤
 */
export function stepPhrase<T extends NarrationStep>(
  t: NarrationTranslate,
  step: T
): string {
  if (step.toolTitle) return step.toolTitle;
  switch (shortToolName(step.tool)) {
    case '':
      return t('live.thinking');
    case 'read_file':
      return step.detail
        ? `${t('live.read')} ${baseName(step.detail)}`
        : t('live.readFallback');
    case 'write_file':
      return step.detail
        ? `${t('live.write')} ${baseName(step.detail)}`
        : t('live.writeFallback');
    case 'edit_file':
      return step.detail
        ? `${t('live.edit')} ${baseName(step.detail)}`
        : t('live.editFallback');
    case 'bash':
      return step.detail
        ? `${t('live.bash')} ${trunc(step.detail, 24)}`
        : t('live.bashFallback');
    case 'bash_output':
      return t('live.bashOutput');
    case 'bash_kill':
      return t('live.bashKill');
    case 'web_fetch':
      return step.detail
        ? `${t('live.webfetch')} ${step.detail}`
        : t('live.webfetchFallback');
    case 'navigate':
      return step.detail
        ? `${t('live.browserOpen')} ${step.detail}`
        : t('live.browserOpen');
    case 'snapshot':
      return t('live.browserSnapshot');
    case 'read':
      return t('live.browserRead');
    case 'screenshot':
      return t('live.browserScreenshot');
    case 'click':
      return clickOrType('live.browserClick', 'live.browserClickFallback');
    case 'type':
      return clickOrType('live.browserType', 'live.browserTypeFallback');
    case 'wait':
      return t('live.browserWait');
    case 'scroll':
      return t('live.browserScroll');
    case 'show_pose':
      return t('live.showPose');
    case 'get_current_pose':
      return t('live.getPose');
    default:
      return `${t('live.executing')} ${shortToolName(step.tool)}`;
  }

  /**
   * 点击与填写的动向句。摘要已是元素名时接在动词后面，
   * 摘要为空或还是裸编号时用通用文案，历史行没有编号表就是这种情况。
   */
  function clickOrType(verb: string, fallback: string): string {
    return step.detail && !isSnapshotRef(step.detail)
      ? `${t(verb)} ${step.detail}`
      : t(fallback);
  }
}
