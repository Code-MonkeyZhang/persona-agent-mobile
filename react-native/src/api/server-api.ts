/**
 * @file server-api.ts
 * @description Agent Server 的客户端封装，提供 HTTP 请求（获取 Agent/会话列表等）
 *              和 WebSocket 连接（流式接收 AI 回复）两种通信方式。
 */
import { v4 as uuidv4 } from 'uuid';
import { FileType } from '../types/Chat.ts';
import type { ChatMessage, ContentBlock, FileInfo } from '../types/Chat.ts';
import type { Thought } from '../types/Thought';
import type { BubbleName, MotionName } from '../lib/performance.ts';
import { logger } from '../lib/logger';
import { getDeviceId } from '../utils/DeviceUtils.ts';
import type {
  SessionChange,
  LauncherOrderDoc,
  LauncherPrefEntry,
  WallpaperDoc,
  BreakdownShares,
  UsageState,
  CompressionRecord,
} from '../storage/sync-shapes.ts';

/** 日志标签前缀 */
const TAG = '[ServerApi]';

/** AI 消息的用户 ID，用于 GiftedChat 区分用户和 AI */
const BOT_ID = 2;

/** step_complete 消息中的工具调用项 */
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** 模型自写的工具叙述，随 toolCalls 项透传，供显示层取值优先读 */
  toolTitle?: string;
  toolIntent?: string;
  /** MCP 工具所属服务的 logo 图址，随 toolCalls 项透传，历史行复用 */
  iconUrl?: string;
}

/** step_complete 消息中的工具执行结果项 */
export interface WsToolResult {
  toolCallId: string;
  toolName: string;
  result: string;
  success: boolean;
}

/** speak_error 事件的原因枚举（与服务端 chat-service 的四种失败对齐） */
export type SpeakErrorReason =
  | 'no_api_key'
  | 'no_voice_id'
  | 'no_content'
  | 'voice_not_found';

/** compression_failed 事件的原因枚举，区分无料、服务商、摘要不合格与中断 */
export type CompressionFailReason =
  | 'no_material'
  | 'provider'
  | 'bad_summary'
  | 'interrupted';

/** 模型配置（对齐 @persona/shared 的 ModelConfig） */
export interface ModelConfig {
  provider: string;
  model: string;
}

/** 服务端待注入缓冲条目，忙时插话与 App 通知共用 */
export interface PendingInput {
  id: string;
  source: 'user' | 'app';
  sourceName?: string;
  /** user 来源携带原始消息，纯文本为字符串，带附件为块数组 */
  content: string | ContentBlock[];
}

/** 运行中会话的带归属条目，Agent 级运行集合的数据源 */
export interface RunningSessionEntry {
  sessionId: string;
  agentId: string;
}

/** 运行中会话的当前动作，subscribed 携带，thinking、tool 与 replying 三态 */
export type CurrentActivity =
  | { kind: 'thinking' }
  | {
      kind: 'tool';
      stepIndex: number;
      toolName: string;
      paramSummary: string;
    }
  | { kind: 'replying' };

/** Agent Server 通过 WebSocket 下发的所有消息类型 */
export type ServerMessage =
  | { type: 'connected'; clientId: string; keepaliveIntervalMs?: number }
  | {
      type: 'subscribed';
      sessionId: string;
      isGenerating?: boolean;
      /** 生成中会话的当前动作，中途接入端据此立即显示工具执行或思考中 */
      currentActivity?: CurrentActivity;
    }
  | {
      type: 'step_complete';
      sessionId: string;
      stepIndex: number;
      content?: string;
      thinking?: string;
      /** 工具调用结果列表，用于在陪伴模式中响应 show_pose 等工具调用 */
      toolCalls?: ToolCall[];
      /** 工具执行结果列表，可用于展示工具是否成功 */
      toolResults?: WsToolResult[];
      /** 子代理工具链路的挂载点，当前无写入方，演进预留 */
      parent_tool_use_id?: string;
    }
  | {
      /** 工具调用开始事件，agent 开始执行单个工具时即时广播，UI 据此显示执行中的工具身份 */
      type: 'tool_started';
      sessionId: string;
      stepIndex: number;
      toolName: string;
      /** 入参经掩码与摘要压成的一句参数摘要 */
      paramSummary: string;
      /** 模型自写的工具叙述，显示层优先显示 */
      toolTitle?: string;
      toolIntent?: string;
      /** MCP 工具所属服务的 logo 地址，内置工具缺省，客户端缺失回退 Wrench */
      iconUrl?: string;
      /** 子代理工具链路的挂载点，当前无写入方，演进预留 */
      parent_tool_use_id?: string;
    }
  | {
      /** 正文开始信号，模型开始产出正文时广播一次，只报开始不带文字，正文仍在步末随 step_complete 整段发出 */
      type: 'content_started';
      sessionId: string;
      stepIndex: number;
    }
  | {
      /**
       * 立绘演出事件，show_pose 执行成功时随步骤落定广播，原样携带请求的三个参数
       * pose 缺省代表本次不换脸，同名短路由演出引擎按实际显示的脸判定
       */
      type: 'pose_changed';
      sessionId: string;
      pose?: string;
      motion?: MotionName;
      bubble?: BubbleName;
    }
  | { type: 'round_complete'; sessionId: string }
  | { type: 'turn_complete'; sessionId: string }
  | { type: 'error'; sessionId: string; message: string }
  | { type: 'title_updated'; sessionId: string; title: string }
  | {
      /** 服务端文本处理完成，移动端可直接用于 TTS 合成 */
      type: 'speak_ready';
      sessionId: string;
      speakText: string;
      voiceId: string;
      apiKey: string;
      model: string;
      languageBoost?: string;
      /** 发起本次对话的设备编号，接收端据此跳过非本机的播放，App 通知路径不携带 */
      initiatorDeviceId?: string;
    }
  | {
      /** 服务端文本处理失败（清洗/压缩/翻译异常） */
      type: 'speak_error';
      sessionId: string;
      reason: SpeakErrorReason;
      message: string;
      /** 发起本次对话的设备编号，与 speak_ready 同源，App 通知路径不携带 */
      initiatorDeviceId?: string;
    }
  | { type: 'keepalive' }
  | { type: 'aborted'; sessionId: string; reason: string }
  | {
      /** App 通知触发的回合开始信号，客户端据此创建 AI 占位气泡并切入生成状态 */
      type: 'app_notification';
      sessionId: string;
      source: string;
      content: string;
    }
  | {
      /** 待注入缓冲全量同步，忙时插话的灰气泡据此渲染，取空即注入完成 */
      type: 'pending_input_changed';
      sessionId: string;
      pending: PendingInput[];
    }
  | {
      /** 普通用户消息落盘广播，空闲订阅端据此追加用户气泡并切入生成态 */
      type: 'user_message';
      sessionId: string;
      /** 原始消息载荷，纯文本为字符串，带附件为块数组 */
      content: string | ContentBlock[];
    }
  | {
      /** 变更流推送，服务端向全部在线客户端广播，镜像库据此增量回放 */
      type: 'change';
      change: SessionChange;
    }
  | {
      /** 回合开始的全局广播，未订阅端据此点亮会话信号位的运行腿与头像运行圈 */
      type: 'run_started';
      sessionId: string;
      /** 归属 Agent，旧服务端可能缺失，缺失时头像圈不转 */
      agentId?: string;
    }
  | {
      /** 回合结束的全局广播，完成、出错与中止共用此出口 */
      type: 'run_ended';
      sessionId: string;
      /** 结束会话的归属 Agent，与 run_started 对称携带 */
      agentId?: string;
    }
  | {
      /** 连接建立时的运行中会话全量列表，晚接入与重连端据此补态 */
      type: 'runs_snapshot';
      /** 保留给旧口径的会话 id 列表 */
      sessionIds: string[];
      /** 带归属的同一份全量，旧服务端缺失时头像圈不转不误转 */
      runs?: RunningSessionEntry[];
    }
  | {
      /**
       * 占用快照推送。模型报数落账后、压缩落定后、配置变化的刷新与报数缺席的
       * 补位各推一次，订阅回执后补推一次当前值，source 区分快照跟着哪类事件到达
       */
      type: 'context_usage';
      sessionId: string;
      used: number;
      window: number;
      shares: BreakdownShares | null;
      source: 'model' | 'compression' | 'estimate';
    }
  | {
      /** 压缩开始事件，attempt 递增重试时重发喂重试序号 */
      type: 'compression_started';
      sessionId: string;
      recordId: string;
      attempt: number;
      before: number | null;
    }
  | {
      /** 压缩落定事件，携带压缩前后的占用分子 */
      type: 'compression_complete';
      sessionId: string;
      recordId: string;
      before: number | null;
      after: number | null;
      trigger: 'auto' | 'manual';
    }
  | {
      /** 压缩终态失败事件，原因码区分无料、服务商、摘要不合格与中断 */
      type: 'compression_failed';
      sessionId: string;
      recordId: string;
      reason: CompressionFailReason;
    };

/**
 * HTTP 请求统一底层，用 XMLHttpRequest 绕过 RN fetch polyfill 的 json() bug。
 * @param method HTTP 方法
 * @param url 完整请求地址
 * @param options.body 请求体对象，传入即按 JSON 发送
 * @param options.timeout 超时毫秒数，默认 30000
 * @returns 响应体文本
 */
function httpRequest(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  options: { body?: object; timeout?: number } = {}
): Promise<string> {
  const { body, timeout } = options;
  logger.info(
    `${TAG} ${method} ${url}${
      body ? ` body=${JSON.stringify(body).substring(0, 200)}` : ''
    }`
  );
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.timeout = timeout ?? 30000;
    xhr.open(method, url, true);
    xhr.setRequestHeader('Accept', 'application/json');
    if (body !== undefined) {
      xhr.setRequestHeader('Content-Type', 'application/json');
    }
    xhr.onload = () => {
      logger.info(
        `${TAG} ${method} ${url} → ${xhr.status} ${xhr.responseText.substring(
          0,
          200
        )}`
      );
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.responseText);
      } else {
        reject(new Error(`HTTP ${xhr.status}: ${xhr.responseText}`));
      }
    };
    xhr.onerror = () => {
      logger.error(`${TAG} ${method} ${url} → network error`);
      reject(new Error('Network error'));
    };
    xhr.ontimeout = () => {
      logger.error(`${TAG} ${method} ${url} → timeout`);
      reject(new Error('Request timeout'));
    };
    xhr.send(body !== undefined ? JSON.stringify(body) : undefined);
  });
}

/**
 * HTTP GET，默认 30 秒超时。
 * @param url 完整请求地址
 * @param timeout 超时毫秒数，首次镜像等大响应可单独调大
 */
export function httpGet(url: string, timeout?: number): Promise<string> {
  return httpRequest('GET', url, { timeout: timeout ?? 30000 });
}

/**
 * HTTP POST JSON，默认超时 120 秒。
 *
 * 后端 chat 接口会阻塞到 AI 回复完成才返回，
 * 桌面端不设超时，移动端保留一个较长的兜底值防止永久挂起。
 * 配对等快速请求可通过 timeout 参数传入更短的超时。
 * @param url 完整请求地址
 * @param body 会被序列化为 JSON 的请求体
 * @param timeout 超时毫秒数，默认 120000
 * @returns 响应体文本
 */
export function httpPost(
  url: string,
  body: Record<string, unknown>,
  timeout?: number
): Promise<string> {
  return httpRequest('POST', url, { body, timeout: timeout ?? 120000 });
}

/** HTTP PUT JSON，默认 30 秒超时。 */
function httpPut(url: string, body: object): Promise<string> {
  return httpRequest('PUT', url, { body, timeout: 30000 });
}

/** HTTP DELETE，默认 10 秒超时。 */
function httpDelete(url: string): Promise<string> {
  return httpRequest('DELETE', url, { timeout: 10000 });
}

/**
 * 在服务器上为指定 agent 创建新会话。
 * @param agentId Agent ID
 * @param serverAddress 服务器地址
 * @returns 新创建的会话 UUID
 */
export async function createSession(
  agentId: string,
  serverAddress: string
): Promise<string> {
  const url = `${serverAddress}/api/agents/${agentId}/sessions`;
  const responseText = await httpPost(url, {});
  const data = JSON.parse(responseText) as { session: { id: string } };
  logger.info(`${TAG} createSession → sessionId=${data.session.id}`);
  return data.session.id;
}

/**
 * 写入指定会话的模型，对应 PUT /api/agents/:agentId/sessions/:sessionId 的 model 字段。
 * 服务端按发送时刻的会话配置选模型，切换立即作用于下一条回复，进行中的回复不中断。
 * 成功与失败都在这里记日志并折成布尔值，调用方不必再包一层异常处理。
 * @param serverAddress 服务器地址
 * @param agentId Agent ID
 * @param sessionId 会话 ID
 * @param model 新的供应商与模型
 * @returns 写入是否成功
 */
export async function updateSessionModel(
  serverAddress: string,
  agentId: string,
  sessionId: string,
  model: ModelConfig
): Promise<boolean> {
  const url = `${serverAddress}/api/agents/${agentId}/sessions/${sessionId}`;
  const label = `session=${sessionId} model=${model.provider}/${model.model}`;
  try {
    await httpPut(url, { model });
    logger.info(`${TAG} updateSessionModel ok, ${label}`);
    return true;
  } catch (e) {
    logger.warn(
      `${TAG} updateSessionModel failed, ${label}: ${
        e instanceof Error ? e.message : e
      }`
    );
    return false;
  }
}

/**
 * 通过 HTTP POST 发送用户消息。服务器立即返回 `{ success: true }`，
 * AI 回复通过 WebSocket 的 step_complete / round_complete 事件异步到达。
 *
 * WebSocket 连接和消息接收由 ws-client 单例管理，
 * 调用方只需确保已通过 ws-client.subscribe 订阅了对应会话。
 * 请求体携带本机设备编号，服务端将其写进语音事件，用于多端过滤播放。
 *
 * @param agentId Agent ID
 * @param sessionId 服务器端会话 UUID
 * @param content 用户消息文本
 * @param serverAddress 服务器地址
 * @param voiceEnabled 是否开启语音，服务端据此决定是否发送 speak_ready
 */
/** chat 端点返回体，忙时插话携带 pendingId，空闲发送不携带 */
export interface SendChatResult {
  success: boolean;
  pendingId?: string;
  error?: string;
}

export async function sendChatMessage(
  agentId: string,
  sessionId: string,
  content: string | ContentBlock[],
  serverAddress: string,
  voiceEnabled: boolean
): Promise<SendChatResult> {
  const deviceId = getDeviceId();
  const preview =
    typeof content === 'string'
      ? `"${content.substring(0, 80)}"`
      : `blocks:${content.length}`;
  logger.info(
    `${TAG} sendChatMessage agentId=${agentId} sessionId=${sessionId} content=${preview} voiceEnabled=${voiceEnabled} deviceId=${deviceId}`
  );
  const url = `${serverAddress}/api/agents/${agentId}/sessions/${sessionId}/chat`;
  const body = await httpPost(url, { content, voiceEnabled, deviceId });
  const result = JSON.parse(body) as SendChatResult;
  logger.info(
    `${TAG} sendChatMessage ok, pendingId=${result.pendingId ?? 'none'}`
  );
  return result;
}

export interface AgentInfo {
  id: string;
  name: string;
  description?: string;
  /** 默认模型，初始角色照模板建出来又跳过引导的模型页时为 null，消费方按可空处理 */
  defaultModel: ModelConfig | null;
  systemPrompt: string;
  maxSteps: number;
  skillNames: string[];
  defaultWorkspacePath?: string;
  voiceId?: string;
  /** 头像内容哈希，路由层按文件现算，URL 构造器据此拼 h 查询串 */
  avatarHash?: string;
  /** 语音语言（映射到 MiniMax language_boost） */
  voiceLanguage?: string;
  /** 情绪气泡相对立绘挂载点左上角的偏移，单位是挂载点宽高的百分比，给构图特殊的角色兜底，缺省按零 */
  bubbleOffsetX?: number;
  bubbleOffsetY?: number;
  createdAt: number;
  updatedAt: number;
}

/** PUT /api/agents/:id 的局部更新字段，全部可选，只传需要修改的项，defaultModel 传 null 表示清空 */
export interface AgentUpdateInput {
  name?: string;
  description?: string;
  systemPrompt?: string;
  defaultModel?: ModelConfig | null;
  maxSteps?: number;
  voiceId?: string;
  voiceLanguage?: string;
  skillNames?: string[];
}

/**
 * 记忆条目类型（对齐 @persona/shared 的 MemoryType）。
 * pinned 每轮注入，triggered 触发词命中才注入。
 */
export type MemoryType = 'pinned' | 'triggered';

/**
 * 记忆条目（对齐 @persona/shared 的 MemoryEntry，memory.jsonl 单行的八字段）。
 * 两个时间字段是服务端盖的 ISO 8601 UTC 时间章，界面只读。
 */
export interface MemoryEntry {
  /** 编号，追加式分配，删除后不复用 */
  uid: number;
  /** 标题，必填的简短话题标签 */
  title: string;
  /** 正文，一条自含句 */
  content: string;
  /** 触发词，pinned 条目为空数组 */
  keys: string[];
  type: MemoryType;
  /** 启停，停用条目留在文件但不注入 */
  enabled: boolean;
  /** 记于 */
  createdAt: string;
  /** 改于 */
  updatedAt: string;
}

/** 新增记忆输入（对齐 @persona/shared 的 MemoryWriteInput 输出形态），时间章由服务端盖 */
export interface MemoryWriteInput {
  title: string;
  content: string;
  keys: string[];
  type: MemoryType;
  enabled: boolean;
}

/** 更新记忆输入（对齐 @persona/shared 的 MemoryUpdateInput），全部可写字段可选 */
export interface MemoryUpdateInput {
  title?: string;
  content?: string;
  keys?: string[];
  type?: MemoryType;
  enabled?: boolean;
}

/** Agent App 支持的 UI 变体（与 @persona/shared 的 SupportedUI 对齐） */
export type SupportedUI = 'desktop' | 'mobile';

/** MCP 服务器连接状态（对齐 @persona/shared 的 McpServerStatus），四态收敛，无未连接值 */
export type McpServerStatus =
  | 'connecting'
  | 'connected'
  | 'needs_auth'
  | 'failed';

/** MCP 工具元数据（对齐 @persona/shared 的 McpToolInfo） */
export interface McpToolInfo {
  name: string;
  description?: string;
}

/** MCP 连接类型（对齐 @persona/shared 的 McpConnectionType），oauth 表示远程服务且需要授权 */
export type McpConnectionType = 'stdio' | 'http' | 'oauth';

/** MCP 服务器信息（对应 GET /api/mcp 返回的单个 server，字段对齐 @persona/shared 全投影） */
export interface McpServerInfo {
  name: string;
  /** 显示名，服务端兜底机器键后必有值，前端直接使用 */
  displayName: string;
  /** 简介，取 mcp.json 条目里的声明 */
  description?: string;
  /** 作者，商城安装时取清单 author */
  author?: string;
  /** 安装时拼好的 logo 地址，前端远程加载 */
  logoUrl?: string;
  status: McpServerStatus;
  toolCount: number;
  /** 工具明细，握手成功后可用 */
  tools?: McpToolInfo[];
  /** 握手时服务端声明的使用文档，只有连接成功才有 */
  instructions?: string;
  /** 远程服务的地址，stdio 服务缺省 */
  url?: string;
  /** 由状态与配置推导的连接类型 */
  connectionType?: McpConnectionType;
  /** 是否为 Agent App（server 侧恒返回布尔，未声明即 false） */
  agentApp?: boolean;
  /** 声明支持的 UI 变体；未声明时字段缺席，按仅 desktop 对待 */
  supportedUI?: SupportedUI[];
  error?: string;
  oauthUrl?: string;
}

/** 工具注册表条目的来源标记（对齐 @persona/shared 的 ToolEntryKind） */
export type ToolEntryKind = 'builtin' | 'mcp' | 'app';

/** 注册表功能清单项（对齐 @persona/shared 的 ToolFunctionInfo），模型侧用全名界面显示短名 */
export interface ToolFunctionInfo {
  name: string;
  shortName: string;
  description?: string;
}

/**
 * 工具注册表条目（对应 GET /api/tools 投影，内置、MCP 与 App 三类来源统一形状）。
 * assigned 只在带 agentId 查询时存在，默认规则只在服务端算，客户端不派生。
 */
export interface ToolEntryInfo {
  id: string;
  kind: ToolEntryKind;
  name: string;
  description?: string;
  status: McpServerStatus;
  functions: ToolFunctionInfo[];
  url?: string;
  logoUrl?: string;
  instructions?: string;
  author?: string;
  error?: string;
  oauthUrl?: string;
  assigned?: boolean;
}

/** Agent App 信息，界面走 /apps/:name 反代路径，图标走 logoUrl 哈希地址，displayName 为显示名 */
export interface AppInfo {
  name: string;
  displayName: string;
  /** 安装时拼好的图标地址，fetchMcpServers 已补成绝对地址并带内容哈希 */
  logoUrl?: string;
}

/** Skill 信息（对应 GET /api/skills 返回的单个 skill，字段对齐 @persona/shared） */
export interface SkillInfo {
  name: string;
  description: string;
  /** 安装时落盘的显示名，手动创建的技能缺省 */
  displayName?: string;
  /** 安装时落盘的作者 */
  author?: string;
  /** 安装时落盘的卡片图标地址 */
  logoUrl?: string;
  /** 技能目录的绝对路径 */
  location: string;
}

/** Skill 详情（对应 GET /api/skills/:name 的返回），正文按需单查 */
export interface SkillDetail extends SkillInfo {
  content: string;
}

/** 模型供应商信息（对应 GET /api/providers 返回的单个 provider，桌面端 ModelSelector 同源消费） */
export interface ProviderStatus {
  id: string;
  name: string;
  models: string[];
  hasAuth: boolean;
  docUrl: string;
  /** 视觉模型清单，服务端按模型 input 是否含图片过滤生成，缺失时不做视觉判定 */
  visionModelIds?: string[];
  /** 模型 id 到上下文窗口精确值的映射，缺失时不显示容量徽章 */
  contextWindows?: Record<string, number>;
}

/** 音色条目（对应 GET /api/voices 的返回，预置与克隆一起返回） */
export interface VoiceOption {
  id: string;
  name: string;
  gender: 'male' | 'female' | 'neutral';
  group: 'preset' | 'cloned';
}

/**
 * 计算指定 Agent 的常驻聊天会话 ID。
 * 每个 Agent 恰好有一个常驻会话，ID 形如 `chat-{agentId}`，全局唯一。
 */
export function chatSessionIdFor(agentId: string): string {
  return `chat-${agentId}`;
}

/** 判断给定 sessionId 是否为常驻聊天会话 */
export function isChatSession(sessionId: string): boolean {
  return sessionId.startsWith('chat');
}

/**
 * 拼接 Agent 头像图片的 HTTP 地址。
 * 服务器在 `GET /api/agents/:agentId/avatar` 返回 256x256 PNG。
 * 登记表有头像哈希时拼上 h 查询串，服务端按 h 分流 immutable 响应头，
 * 图片缓存模块以 h 为缓存键，网络地址只承担一次性传输。
 * @param agentId Agent ID
 * @param serverAddress 服务器地址
 * @returns 头像图片的完整 URL
 */
export function getAgentAvatarUrl(
  agentId: string,
  serverAddress: string
): string {
  const path = `/api/agents/${agentId}/avatar`;
  return withHashParam(serverAddress, path);
}

/** 图片内容哈希登记表，键为不含主机与查询串的图片路径，网络地址变化不失效 */
const hashRegistry = new Map<string, string>();

/** 图片路径拼上登记表里的哈希，未登记时返回裸地址由服务端 no-cache 防御兜底 */
function withHashParam(serverAddress: string, path: string): string {
  const hash = hashRegistry.get(path);
  return hash ? `${serverAddress}${path}?h=${hash}` : `${serverAddress}${path}`;
}

/** 登记多个 agent 的头像哈希，网络拉取与离线回退共用 */
export function noteAgentHashes(agents: AgentInfo[]): void {
  for (const agent of agents) {
    if (agent.avatarHash) {
      hashRegistry.set(`/api/agents/${agent.id}/avatar`, agent.avatarHash);
    }
  }
}

/** 立绘与背景资源清单，服务端按文件现算内容哈希下发 */
export interface PoseAssets {
  poses: Array<{ name: string; hash: string }>;
  /** 背景图哈希，无背景时为空串 */
  backgroundHash: string;
}

/** 登记指定 agent 的立绘与背景哈希，网络拉取与 MMKV 离线回退共用 */
export function notePoseAssets(agentId: string, assets: PoseAssets): void {
  for (const pose of assets.poses) {
    hashRegistry.set(
      `/api/agents/${agentId}/assets/pose/${pose.name}`,
      pose.hash
    );
  }
  if (assets.backgroundHash) {
    hashRegistry.set(
      `/api/agents/${agentId}/assets/background`,
      assets.backgroundHash
    );
  }
}

/**
 * 获取指定 Agent 的姿态与背景资源清单。
 * 服务器在 GET /api/agents/:id/assets/pose 返回带内容哈希的对象数组。
 */
export async function fetchPoses(
  agentId: string,
  serverAddress: string
): Promise<PoseAssets> {
  const url = `${serverAddress}/api/agents/${agentId}/assets/pose`;
  const responseText = await httpGet(url);
  const data = JSON.parse(responseText) as PoseAssets;
  notePoseAssets(agentId, data);
  return data;
}

/**
 * 拼接 Agent 指定姿态的图片 URL。
 * 登记表有哈希时拼上 h 查询串，姿态名不做编码变形，登记与查表共用同一键。
 */
export function getPoseImageUrl(
  agentId: string,
  poseName: string,
  serverAddress: string
): string {
  const path = `/api/agents/${agentId}/assets/pose/${poseName}`;
  return withHashParam(serverAddress, path);
}

/**
 * 拼接 Agent 背景图片 URL。
 * 登记表有哈希时拼上 h 查询串，缓存键与网络地址解耦。
 */
export function getBackgroundImageUrl(
  agentId: string,
  serverAddress: string
): string {
  const path = `/api/agents/${agentId}/assets/background`;
  return withHashParam(serverAddress, path);
}

/**
 * 从服务器获取可用 agent 列表。
 * @param serverAddress 服务器地址
 * @returns agent 数组，每项含 id、name 等字段
 */
export async function fetchAgents(serverAddress: string): Promise<AgentInfo[]> {
  const url = `${serverAddress}/api/agents`;
  const responseText = await httpGet(url);
  const data = JSON.parse(responseText) as {
    agents: AgentInfo[];
  };
  logger.info(
    `${TAG} fetchAgents → ${data.agents.length} agents: ${data.agents
      .map((a) => `${a.id}(${a.name})`)
      .join(', ')}`
  );
  noteAgentHashes(data.agents);
  return data.agents;
}

/**
 * 获取指定 agent 的完整信息（参照桌面端的 getAgent）。
 */
export async function fetchAgentDetail(
  serverAddress: string,
  agentId: string
): Promise<AgentInfo> {
  const url = `${serverAddress}/api/agents/${agentId}`;
  const responseText = await httpGet(url);
  const data = JSON.parse(responseText) as { agent: AgentInfo };
  return data.agent;
}

/**
 * 更新指定 agent 的部分字段（对应 PUT /api/agents/:id）。
 * 只传需要修改的字段，服务端按部分更新语义合并。
 * @param serverAddress 服务器地址
 * @param agentId Agent ID
 * @param input 局部更新字段
 * @returns 更新后的 AgentInfo
 */
export async function updateAgent(
  serverAddress: string,
  agentId: string,
  input: AgentUpdateInput
): Promise<AgentInfo> {
  const url = `${serverAddress}/api/agents/${agentId}`;
  const responseText = await httpPut(url, input);
  const data = JSON.parse(responseText) as { agent: AgentInfo };
  logger.info(
    `${TAG} updateAgent → agentId=${agentId} fields=${Object.keys(input).join(
      ','
    )}`
  );
  return data.agent;
}

/**
 * 拉取指定 agent 的全部记忆条目（对应 GET /api/agents/:id/memory）。
 * @param serverAddress 服务器地址
 * @param agentId Agent ID
 * @returns 条目数组，编号升序含停用
 */
export async function listAgentMemories(
  serverAddress: string,
  agentId: string
): Promise<MemoryEntry[]> {
  const url = `${serverAddress}/api/agents/${agentId}/memory`;
  const responseText = await httpGet(url);
  const data = JSON.parse(responseText) as { entries: MemoryEntry[] };
  logger.info(
    `${TAG} listAgentMemories → agentId=${agentId} count=${data.entries.length}`
  );
  return data.entries;
}

/**
 * 新增一条记忆（对应 POST /api/agents/:id/memory）。
 * 用户通道不查重，时间章由服务端盖。
 * @param serverAddress 服务器地址
 * @param agentId Agent ID
 * @param input 新增输入
 * @returns 创建的条目
 */
export async function createAgentMemory(
  serverAddress: string,
  agentId: string,
  input: MemoryWriteInput
): Promise<MemoryEntry> {
  const url = `${serverAddress}/api/agents/${agentId}/memory`;
  const responseText = await httpPost(
    url,
    input as unknown as Record<string, unknown>
  );
  const data = JSON.parse(responseText) as { entry: MemoryEntry };
  logger.info(
    `${TAG} createAgentMemory → agentId=${agentId} uid=${data.entry.uid}`
  );
  return data.entry;
}

/**
 * 更新一条记忆（对应 PUT /api/agents/:id/memory/:uid）。
 * @param serverAddress 服务器地址
 * @param agentId Agent ID
 * @param uid 条目编号
 * @param patch 只传需要修改的字段
 * @returns 更新后的条目
 */
export async function updateAgentMemory(
  serverAddress: string,
  agentId: string,
  uid: number,
  patch: MemoryUpdateInput
): Promise<MemoryEntry> {
  const url = `${serverAddress}/api/agents/${agentId}/memory/${uid}`;
  const responseText = await httpPut(url, patch);
  const data = JSON.parse(responseText) as { entry: MemoryEntry };
  logger.info(
    `${TAG} updateAgentMemory → agentId=${agentId} uid=${uid} fields=${Object.keys(
      patch
    ).join(',')}`
  );
  return data.entry;
}

/**
 * 删除一条记忆（对应 DELETE /api/agents/:id/memory/:uid），遗忘当场生效。
 */
export async function deleteAgentMemory(
  serverAddress: string,
  agentId: string,
  uid: number
): Promise<void> {
  const url = `${serverAddress}/api/agents/${agentId}/memory/${uid}`;
  await httpDelete(url);
  logger.info(`${TAG} deleteAgentMemory → agentId=${agentId} uid=${uid}`);
}

/**
 * 把服务端下发的相对图标地址补全为绝对地址。
 * 已安装商品的图标走本机服务路由，地址以斜杠开头，远程回退网址原样保留。
 */
function withAbsoluteLogoUrl<T extends { logoUrl?: string }>(
  item: T,
  serverAddress: string
): T {
  if (item.logoUrl && item.logoUrl.startsWith('/')) {
    return { ...item, logoUrl: serverAddress + item.logoUrl };
  }
  return item;
}

/**
 * 解析时间线工具行图址为可直接显示的地址。
 * 相对路由地址补主机地址，CachedImage 按内容哈希参数走本地缓存，远程回退网址原样返回。
 * @param iconUrl 事件或落盘步骤携带的图址
 * @param serverAddress 当前连接的服务端地址
 */
export function resolveTimelineIconUrl(
  iconUrl: string | undefined,
  serverAddress: string
): string | undefined {
  if (!iconUrl) return undefined;
  return withAbsoluteLogoUrl({ logoUrl: iconUrl }, serverAddress).logoUrl;
}

/**
 * 获取服务器上所有 MCP 服务器列表（含连接状态和工具信息）。
 */
export async function fetchMcpServers(
  serverAddress: string
): Promise<McpServerInfo[]> {
  const url = `${serverAddress}/api/mcp`;
  const responseText = await httpGet(url);
  const data = JSON.parse(responseText) as { servers: McpServerInfo[] };
  return data.servers.map((server) =>
    withAbsoluteLogoUrl(server, serverAddress)
  );
}

/**
 * 拉取工具注册表清单（对应 GET /api/tools）。
 * 带 agentId 时每条附 assigned 标记，lang 传 en 时服务端取英文文案，
 * 相对 logo 地址补全为绝对地址。
 */
export async function listTools(
  serverAddress: string,
  agentId: string,
  lang: 'zh' | 'en'
): Promise<ToolEntryInfo[]> {
  const url = `${serverAddress}/api/tools?agentId=${encodeURIComponent(
    agentId
  )}&lang=${lang}`;
  const responseText = await httpGet(url);
  const data = JSON.parse(responseText) as { tools: ToolEntryInfo[] };
  logger.info(
    `${TAG} listTools → ${data.tools.length} entries, assigned=${
      data.tools.filter((e) => e.assigned === true).length
    }`
  );
  return data.tools.map((entry) => withAbsoluteLogoUrl(entry, serverAddress));
}

/**
 * 写一条工具分配记录（对应 POST /api/tools/assignment）。
 * 内置开关与外部加减号同走此端点，服务端算 effective 增删后落盘并广播失效事件。
 */
export async function assignTool(
  serverAddress: string,
  agentId: string,
  entryId: string,
  assigned: boolean
): Promise<void> {
  const url = `${serverAddress}/api/tools/assignment`;
  await httpPost(url, { agentId, entryId, assigned });
  logger.info(`${TAG} assignTool → ${entryId} ${assigned ? 'on' : 'off'}`);
}

/**
 * 获取支持手机端的 Agent App 列表。
 * 复用 GET /api/mcp，客户端过滤 agentApp 且 supportedUI 含 mobile（与桌面端同源）。
 * supportedUI 未声明时字段缺席，按仅 desktop 对待、不展示。
 */
export async function fetchAgentApps(
  serverAddress: string
): Promise<AppInfo[]> {
  const servers = await fetchMcpServers(serverAddress);
  const apps = servers
    .filter(
      (s) => s.agentApp === true && (s.supportedUI ?? []).includes('mobile')
    )
    .map((s) => ({
      name: s.name,
      displayName: s.displayName,
      logoUrl: s.logoUrl,
    }));
  logger.info(
    `${TAG} fetchAgentApps → ${apps.length} apps: ${apps
      .map((a) => a.name)
      .join(', ')}`
  );
  return apps;
}

/**
 * 提交小手机排列文档，返回带服务端时间戳的信封。
 */
export async function putLauncherOrder(
  serverAddress: string,
  appOrder: (string | null)[]
): Promise<LauncherPrefEntry<LauncherOrderDoc>> {
  const url = `${serverAddress}/api/launcher/order`;
  const responseText = await httpPut(url, { appOrder });
  return JSON.parse(responseText) as LauncherPrefEntry<LauncherOrderDoc>;
}

/**
 * 提交小手机壁纸当前选择，返回带服务端时间戳的信封。
 */
export async function putLauncherWallpaperCurrent(
  serverAddress: string,
  currentId: string | null
): Promise<LauncherPrefEntry<WallpaperDoc>> {
  const url = `${serverAddress}/api/launcher/wallpaper`;
  const responseText = await httpPut(url, { currentId });
  return JSON.parse(responseText) as LauncherPrefEntry<WallpaperDoc>;
}

/**
 * 按内容哈希拼壁纸文件地址，服务端 immutable 强缓存兜底。
 */
export function getWallpaperFileUrl(
  hash: string,
  serverAddress: string
): string {
  return `${serverAddress}/api/launcher/wallpaper/file/${hash}`;
}

/** multipart 上传的单文件字段，RN FormData 认 uri name type 三件套 */
export interface UploadFilePart {
  uri: string;
  name: string;
  type: string;
}

/** 壁纸上传管线的主图与缩略图对 */
export interface WallpaperUploadPair {
  image: UploadFilePart;
  thumb: UploadFilePart;
}

/**
 * multipart 表单直发 XHR，fetch 封装不带超时语义，FormData 上传统一走这里。
 * @param url 完整请求地址
 * @param form 已装填的 FormData
 * @param timeout 超时毫秒数，默认 60000
 * @returns 响应体文本
 */
function postFormData(
  url: string,
  form: FormData,
  timeout = 60000
): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.timeout = timeout;
    xhr.open('POST', url);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.responseText);
      } else {
        reject(new Error(`HTTP ${xhr.status}`));
      }
    };
    xhr.onerror = () => reject(new Error('Network error'));
    xhr.ontimeout = () => reject(new Error('Request timeout'));
    logger.info(`${TAG} POST form ${url}`);
    xhr.send(form);
  });
}

/**
 * 上传自定义壁纸，multipart 字段为 image、thumb、name。
 * 这是仓内第一个 FormData 上传，fetch 封装不带进度与超时语义，故单走 XHR。
 */
export async function uploadLauncherWallpaper(
  serverAddress: string,
  pair: WallpaperUploadPair
): Promise<LauncherPrefEntry<WallpaperDoc>> {
  const url = `${serverAddress}/api/launcher/wallpaper/image`;
  const form = new FormData();
  form.append('image', pair.image);
  form.append('thumb', pair.thumb);
  form.append('name', 'wallpaper');
  const responseText = await postFormData(url, form);
  return JSON.parse(responseText) as LauncherPrefEntry<WallpaperDoc>;
}

/** 附件上传的落定结果，hash 是内容寻址的唯一凭据 */
export interface AttachmentUploadResult {
  hash: string;
  format: string;
  size: number;
  name: string;
}

/**
 * 上传聊天附件，multipart 单字段 file，服务端按内容哈希落盘去重。
 * @param serverAddress 服务器地址
 * @param file 上传的单文件字段
 */
export async function uploadAttachment(
  serverAddress: string,
  file: UploadFilePart
): Promise<AttachmentUploadResult> {
  const url = `${serverAddress}/api/attachments`;
  const form = new FormData();
  form.append('file', file);
  const responseText = await postFormData(url, form);
  const result = JSON.parse(responseText) as AttachmentUploadResult;
  logger.info(
    `${TAG} uploadAttachment → hash=${result.hash} size=${result.size}`
  );
  return result;
}

/**
 * 拼接附件读取地址，h 参数就是 CachedImage 的缓存键，与头像立绘同款管线。
 */
export function getAttachmentUrl(hash: string, serverAddress: string): string {
  return `${serverAddress}/api/attachments/${hash}?h=${hash}`;
}

/** 扩展名到图片 MIME 的映射，jpg 统一归一为 jpeg */
export const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

/** 图片 MIME 到扩展名的反向映射，历史图片块的展示文件名由此合成 */
const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

/**
 * 把发送正文与已上传的附件组装为消息内容。
 * 附件为空返回纯字符串，否则返回块数组，宽高取选择器自带的返回值。
 */
export function toContentBlocks(
  text: string,
  files: FileInfo[]
): string | ContentBlock[] {
  if (files.length === 0) return text;
  const blocks: ContentBlock[] = [];
  if (text.length > 0) blocks.push({ type: 'text', text });
  for (const file of files) {
    if (file.type === FileType.image) {
      blocks.push({
        type: 'image',
        hash: file.hash!,
        mimeType: MIME_BY_EXT[file.format] ?? file.format,
        width: file.width ?? 0,
        height: file.height ?? 0,
        bytes: file.fileSize,
        name: file.fileName,
      });
    } else {
      blocks.push({
        type: 'file',
        hash: file.hash!,
        name: file.fileName,
        bytes: file.fileSize,
      });
    }
  }
  return blocks;
}

/**
 * 把消息内容解析回正文与附件视图。
 * 图片块经哈希地址走缓存管线，文件块不带地址，展示与下载都按哈希取。
 */
export function fromContentBlocks(
  content: string | ContentBlock[],
  serverAddress: string
): { text: string; files: FileInfo[] } {
  if (typeof content === 'string') return { text: content, files: [] };
  let text = '';
  const files: FileInfo[] = [];
  for (const block of content) {
    if (block.type === 'text') {
      text += block.text;
    } else if (block.type === 'image') {
      const ext = EXT_BY_MIME[block.mimeType] ?? 'png';
      files.push({
        id: `blk-${block.hash}-${files.length}`,
        fileName: block.name ?? `image.${ext}`,
        url: getAttachmentUrl(block.hash, serverAddress),
        fileSize: block.bytes,
        format: ext,
        type: FileType.image,
        width: block.width,
        height: block.height,
        status: 'uploaded',
        hash: block.hash,
      });
    } else {
      files.push({
        id: `blk-${block.hash}-${files.length}`,
        fileName: block.name,
        url: getAttachmentUrl(block.hash, serverAddress),
        fileSize: block.bytes,
        format: block.name.includes('.')
          ? (block.name.split('.').pop() ?? '').toLowerCase()
          : '',
        type: FileType.document,
        status: 'uploaded',
        hash: block.hash,
      });
    }
  }
  return { text, files };
}

/**
 * 删除一条自定义壁纸，正使用时服务端把当前选择置回默认。
 */
export async function deleteLauncherWallpaperImage(
  serverAddress: string,
  id: string
): Promise<LauncherPrefEntry<WallpaperDoc>> {
  const url = `${serverAddress}/api/launcher/wallpaper/image/${encodeURIComponent(
    id
  )}`;
  const responseText = await httpDelete(url);
  return JSON.parse(responseText) as LauncherPrefEntry<WallpaperDoc>;
}

/**
 * 获取服务器上所有技能列表（名称 + 描述）。
 */
export async function fetchSkills(serverAddress: string): Promise<SkillInfo[]> {
  const url = `${serverAddress}/api/skills`;
  const responseText = await httpGet(url);
  const data = JSON.parse(responseText) as { skills: SkillInfo[] };
  return data.skills.map((skill) => withAbsoluteLogoUrl(skill, serverAddress));
}

/**
 * 获取单个技能的详情（对应 GET /api/skills/:name），正文 content 全文按需单查。
 */
export async function getSkill(
  serverAddress: string,
  name: string
): Promise<SkillDetail> {
  const url = `${serverAddress}/api/skills/${encodeURIComponent(name)}`;
  const responseText = await httpGet(url);
  const data = JSON.parse(responseText) as { skill: SkillDetail };
  logger.info(
    `${TAG} getSkill → ${name} contentLength=${data.skill.content.length}`
  );
  return withAbsoluteLogoUrl(data.skill, serverAddress);
}

/**
 * 获取全部模型供应商与各自的候选模型（对应 GET /api/providers）。
 */
export async function listProviders(
  serverAddress: string
): Promise<ProviderStatus[]> {
  const url = `${serverAddress}/api/providers`;
  const responseText = await httpGet(url);
  const data = JSON.parse(responseText) as { providers: ProviderStatus[] };
  logger.info(
    `${TAG} listProviders → ${data.providers.length} providers: ${data.providers
      .map((p) => p.id)
      .join(', ')}`
  );
  return data.providers;
}

/**
 * 获取音色目录（对应 GET /api/voices），克隆音色在前预置在后。
 */
export async function listVoices(
  serverAddress: string
): Promise<VoiceOption[]> {
  const url = `${serverAddress}/api/voices`;
  const responseText = await httpGet(url);
  const data = JSON.parse(responseText) as { voices: VoiceOption[] };
  logger.info(`${TAG} listVoices → ${data.voices.length} voices`);
  return data.voices;
}

/**
 * 获取 TTS 配置（对应 GET /api/tts/config），详情页试听只取 apiKey。
 */
export async function fetchTtsConfig(
  serverAddress: string
): Promise<{ apiKey: string }> {
  const url = `${serverAddress}/api/tts/config`;
  const responseText = await httpGet(url);
  const data = JSON.parse(responseText) as { config: { apiKey: string } };
  logger.info(
    `${TAG} fetchTtsConfig → apiKey=${data.config.apiKey ? 'present' : 'empty'}`
  );
  return data.config;
}

interface SessionMeta {
  id: string;
  agentId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  workspacePath?: string;
  model: ModelConfig;
  /** 原始消息已压缩到的下标（仅聊天 Session）；undefined/0 表示尚未压缩 */
  summarizedUpTo?: number;
  /** 当前立绘表情名称；undefined 时前端 fallback 到 'default' */
  currentPose?: string;
  /** 最后一条真实消息的预览，服务端仅对常驻聊天会话计算 */
  lastMessage?: string;
  /** 会话占用底数，占用面板的初始化来源，与镜像库同形 */
  usageState?: UsageState;
  /** 压缩记录清单，一次压缩一条，与镜像库同形 */
  compressionLog?: CompressionRecord[];
}

interface Session extends SessionMeta {
  /** 消息列表，元素为 ServerChatMessage 扁平投影 */
  messages: ServerChatMessage[];
}

/** 历史消息中持久化的工具调用，结构对齐 @persona/shared 的 ToolCall */
interface ServerToolCall {
  id: string;
  type: string;
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
  /** 模型自写的工具叙述，随消息落盘，回看读它保真 */
  toolTitle?: string;
  toolIntent?: string;
  /** MCP 工具所属服务的 logo 图址，随消息落盘，历史行复用 */
  iconUrl?: string;
  toolResult?: {
    content: string;
    isError: boolean;
  };
}

export interface ServerChatMessage {
  /** @persona/shared Message 联合的简化投影，保留 role/content/thinking/tool_calls */
  role:
    | 'user'
    | 'assistant'
    | 'system'
    | 'app_notification'
    | 'context'
    | 'error';
  /** user 角色的原始载荷，纯文本为字符串，带附件为块数组 */
  content?: string | ContentBlock[];
  thinking?: string;
  tool_calls?: ServerToolCall[];
  /** 轮次边界标志，接口层把落盘的 turn_end 标记行映射成此形状的 system 条目 */
  turnEnd?: boolean;
}

/**
 * 获取指定 agent 的所有会话列表，按 updatedAt 降序。
 */
export async function fetchSessions(
  serverAddress: string,
  agentId: string
): Promise<SessionMeta[]> {
  const url = `${serverAddress}/api/agents/${agentId}/sessions`;
  const responseText = await httpGet(url);
  const data = JSON.parse(responseText) as { sessions: SessionMeta[] };
  logger.info(`${TAG} fetchSessions → ${data.sessions.length} sessions`);
  return data.sessions;
}

/**
 * 获取指定会话的完整消息列表。
 */
export async function fetchSessionMessages(
  serverAddress: string,
  agentId: string,
  sessionId: string
): Promise<Session> {
  const url = `${serverAddress}/api/agents/${agentId}/sessions/${sessionId}`;
  const responseText = await httpGet(url);
  const data = JSON.parse(responseText) as { session: Session };
  logger.info(
    `${TAG} fetchSessionMessages → ${data.session.messages.length} messages`
  );
  return data.session;
}

/**
 * 删除指定会话。
 */
export async function deleteSession(
  serverAddress: string,
  agentId: string,
  sessionId: string
): Promise<void> {
  const url = `${serverAddress}/api/agents/${agentId}/sessions/${sessionId}`;
  await httpDelete(url);
  logger.info(`${TAG} deleteSession → ${sessionId}`);
}

/**
 * 手动压缩指定会话（对应 POST /api/agents/:agentId/sessions/:id/compress）。
 * 受理即返回 202，压缩在服务端后台跑，进度经 WS 压缩事件族到达。
 * 回合运行中照常受理，重复请求同样返回 accepted 不报错。
 */
export async function triggerCompression(
  serverAddress: string,
  agentId: string,
  sessionId: string
): Promise<void> {
  const url = `${serverAddress}/api/agents/${agentId}/sessions/${sessionId}/compress`;
  await httpPost(url, {}, 30_000);
  logger.info(`${TAG} triggerCompression → sessionId=${sessionId} accepted`);
}

/** 全局配置的压缩节，两端共享同一份，开关与阈值一起读写 */
export interface CompressionConfig {
  autoCompress: boolean;
  threshold: number;
}

/** 服务端全局配置（对应 GET /api/config 返回的 config 节），移动端只消费压缩节 */
export interface AppConfig {
  enableLogging: boolean;
  enableToolNarration: boolean;
  compression: CompressionConfig;
}

/**
 * 读取服务端全局配置（对应 GET /api/config），设置页压缩偏好节与占用面板底行的数据源。
 */
export async function fetchAppConfig(
  serverAddress: string
): Promise<AppConfig> {
  const url = `${serverAddress}/api/config`;
  const responseText = await httpGet(url);
  const data = JSON.parse(responseText) as { config: AppConfig };
  logger.info(
    `${TAG} fetchAppConfig → autoCompress=${data.config.compression.autoCompress} threshold=${data.config.compression.threshold}`
  );
  return data.config;
}

/**
 * 写回压缩偏好（对应 PUT /api/config 的 compression 节）。
 * enableLogging 是端点必填布尔，写入时带 current 里读到的旧值，
 * 只合并 compression 字段回写，避免移动端全量配置覆盖服务端其他字段。
 * @param current 写前读到的现配置，提供 enableLogging 与 enableToolNarration
 * @param compression 新的压缩节
 */
export async function updateCompressionConfig(
  serverAddress: string,
  current: AppConfig,
  compression: CompressionConfig
): Promise<void> {
  const url = `${serverAddress}/api/config`;
  const body = {
    enableLogging: current.enableLogging,
    enableToolNarration: current.enableToolNarration,
    compression,
  };
  await httpPut(url, body);
  logger.info(
    `${TAG} updateCompressionConfig → autoCompress=${compression.autoCompress} threshold=${compression.threshold}`
  );
}

/**
 * 将服务器返回的 Message[] 转换为 GiftedChat 能用的 ChatMessage[]，双信号单规则。
 * 每条 assistant 消息是一个步骤的落盘产物，同一轮次的连续 assistant 消息合并为一个气泡：
 * - 从 thinking/tool_calls/content 重建结构化 Thought[] 时间线，经 stripLastTextThought 去重
 * - 用户消息原地显示从不结组，块数组解析为正文与附件载荷，插话因此排在整轮回复之前
 * - 收尾信号取双信号，遇到边界条目或不带 tool_calls 的助手消息即结组
 * - error 角色结组并单独成泡，app_notification 与 context 跳过不渲染
 * - 扫描结束强制结一次，兜底崩溃留下的半截内容
 * 消息没有独立时间戳，用 session 的 createdAt 做基准，每条间隔 1 秒近似处理。
 */

/**
 * 移除 steps 中最后一条 text thought。
 * 最终回复已在消息气泡展示，时间线中不再重复。
 * @param thoughts 待去重的思考步骤列表
 */
export function stripLastTextThought(thoughts: Thought[]): Thought[] {
  for (let i = thoughts.length - 1; i >= 0; i--) {
    if (thoughts[i].type === 'text') {
      return thoughts.filter((_, idx) => idx !== i);
    }
  }
  return thoughts;
}

export function convertToChatMessages(
  serverMessages: ServerChatMessage[],
  sessionCreatedAt: number,
  serverAddress: string
): ChatMessage[] {
  const result: ChatMessage[] = [];
  let pendingThoughts: Thought[] = [];
  let pendingContent = '';
  let pendingStartIndex = -1;

  /** 将缓冲的 assistant 消息合并为一条 ChatMessage 产出 */
  const flushPending = () => {
    if (pendingStartIndex === -1) {
      return;
    }
    const finalThoughts = stripLastTextThought(pendingThoughts);
    result.push({
      _id: uuidv4(),
      text: pendingContent,
      steps: finalThoughts.length > 0 ? finalThoughts : undefined,
      createdAt: new Date(sessionCreatedAt + result.length * 1000),
      user: { _id: BOT_ID },
    });
    pendingThoughts = [];
    pendingContent = '';
    pendingStartIndex = -1;
  };

  for (let i = 0; i < serverMessages.length; i++) {
    const msg = serverMessages[i];

    // 边界条目结组，普通 system 消息照旧跳过
    if (msg.role === 'system') {
      if (msg.turnEnd) {
        flushPending();
      }
      continue;
    }

    // app_notification 与 context 不渲染为气泡：app_notification 的卡片渲染留后续，
    // 实时推送已由 onAppNotification 单独处理，context 是运行时上下文注入消息仅供模型消费
    if (msg.role === 'app_notification' || msg.role === 'context') {
      continue;
    }

    if (msg.role === 'assistant') {
      if (pendingStartIndex === -1) {
        pendingStartIndex = i;
      }

      if (msg.thinking) {
        pendingThoughts.push({
          id: `thought-${i}-thinking`,
          type: 'thinking',
          content: msg.thinking,
        });
      }

      msg.tool_calls?.forEach((tc, tcIndex) => {
        pendingThoughts.push({
          id: `thought-${i}-tool-${tcIndex}`,
          type: 'tool_use',
          toolName: tc.function.name,
          toolInput: tc.function.arguments,
          toolTitle: tc.toolTitle,
          toolIntent: tc.toolIntent,
          iconUrl: resolveTimelineIconUrl(tc.iconUrl, serverAddress),
          toolResult: tc.toolResult
            ? { output: tc.toolResult.content, isError: tc.toolResult.isError }
            : undefined,
        });
      });

      if (msg.content) {
        // assistant 的 content 落盘为纯文本，块数组只属于 user 角色
        const text = typeof msg.content === 'string' ? msg.content : '';
        pendingContent = text;
        pendingThoughts.push({
          id: `thought-${i}-text`,
          type: 'text',
          content: text,
        });
      }

      // 形状信号：不带 tool_calls 的助手消息是收尾步，整轮打包
      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        flushPending();
      }
    } else if (msg.role === 'error') {
      // error 结组，错误截断的半截组不与下一轮合并
      flushPending();
      const text = typeof msg.content === 'string' ? msg.content : '';
      result.push({
        _id: uuidv4(),
        text,
        error: true,
        createdAt: new Date(sessionCreatedAt + result.length * 1000),
        user: { _id: BOT_ID },
      });
    } else {
      // 用户消息原地显示从不结组，插话因此排在整轮回复之前
      // 块数组解析出正文与附件载荷，图片地址带哈希走缓存管线
      const { text, files } =
        typeof msg.content === 'string' || msg.content === undefined
          ? { text: msg.content ?? '', files: [] as FileInfo[] }
          : fromContentBlocks(msg.content, serverAddress);
      result.push({
        _id: uuidv4(),
        text,
        createdAt: new Date(sessionCreatedAt + result.length * 1000),
        user: { _id: 1 },
        ...(files.length > 0 ? { image: JSON.stringify(files) } : {}),
      });
    }
  }
  flushPending();

  logger.info(
    `${TAG} convertToChatMessages → ${result.length} messages from ${serverMessages.length} raw`
  );
  return result.reverse();
}
