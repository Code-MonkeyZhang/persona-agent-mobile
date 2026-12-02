/**
 * @file ChatScreen.tsx
 * @description 聊天页，从会话主页压栈进入的普通页面，返回即卸载。
 *   组合 useChatScroll / useCompanionMode / useKeyboardLayout，
 *   以及 GiftedChat、FloatingInputBar、CompanionContent 等子组件。
 *   本文件负责：会话切换、header 配置、slide 动画、模型数据源与点选、渲染编排。
 *   消息与生成状态订阅自 chatStore，本组件不持有消息数据，
 *   agent 拉取与启动恢复由会话主页完成。
 */
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { GiftedChat, type MessageProps } from 'react-native-gifted-chat';
import type { AnimatedList } from 'react-native-gifted-chat/lib/MessagesContainer';
import {
  Dimensions,
  Keyboard,
  LayoutChangeEvent,
  Pressable,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import BackdropBlur from '../component/BackdropBlur.tsx';
import {
  activateKeepAwake,
  deactivateKeepAwake,
} from '@sayem314/react-native-keep-awake';
import { ColorScheme, useTheme } from '../theme/index.ts';
import CustomMessageComponent from './component/CustomMessageComponent.tsx';
import { ScrollToBottomButton } from './component/ScrollToBottomButton.tsx';
import { EmptyChatComponent } from './component/EmptyChatComponent.tsx';
import { ChatHeaderTitle } from './component/ChatHeaderTitle.tsx';
import { LiveStrip } from './component/LiveStrip.tsx';
import ConnectionBanner from '../home/ConnectionBanner.tsx';
import { HeaderRightButtons } from './component/HeaderRightButtons.tsx';
import { HeaderLeftButtons } from './component/HeaderLeftButtons.tsx';
import { CompanionReplyBubble } from './component/CompanionReplyBubble.tsx';
import {
  useFocusEffect,
  useNavigation,
  useRoute,
} from '@react-navigation/native';
import type { RouteProp } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteParamList } from '../types/RouteTypes.ts';
import {
  getServerAddress,
  getServerAgentId,
  saveLastUsedProvider,
} from '../storage/StorageUtils.ts';
import { cacheDb } from '../storage/cache-db.ts';
import { useMirrorStore } from '../stores/mirrorStore';
import { isConnected, viewed as wsViewed } from '../api/ws-client.ts';
import { logger } from '../lib/logger';
import {
  fetchAgentDetail,
  listProviders,
  updateSessionModel,
  type ModelConfig,
  type ProviderStatus,
} from '../api/server-api.ts';
import { ChatStatus, ChatMessage, FileType } from '../types/Chat.ts';
import { trigger } from './util/HapticUtils.ts';
import { HapticFeedbackTypes } from 'react-native-haptic-feedback/src/types';
import FloatingInputBar from './component/FloatingInputBar.tsx';
import CompanionContent from './component/CompanionContent.tsx';
import { useAttachments } from './hooks/useAttachments.ts';
import { useVoiceStore } from '../stores/voiceStore';
import { useSessionStore, NEW_CHAT_SESSION } from '../stores/sessionStore';
import { useChatStore, EMPTY_MESSAGES, BOT_ID } from '../stores/chatStore';
import { useChatScroll } from './hooks/useChatScroll.ts';
import { useKeyboardLayout } from './hooks/useKeyboardLayout.ts';
import { useActiveModel } from './hooks/useActiveModel.ts';
import { notify } from '../lib/notify';
import { useCompanionMode } from './hooks/useCompanionMode.ts';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  Easing,
} from 'react-native-reanimated';
import { useTranslation } from 'react-i18next';

type ChatScreenNavigationProp = NativeStackNavigationProp<
  RouteParamList,
  'Chat'
>;

type ChatScreenRouteProp = RouteProp<RouteParamList, 'Chat'>;

/** 消息窗口的初始与扩展尺寸，列表更新成本随总条数线性放大，窗口化后稳定在常数级 */
const MESSAGE_WINDOW_BASE = 300;
const MESSAGE_WINDOW_STEP = 300;

/**
 * 顶栏时间线的统一顶部留位，行档 36 加下描边 1 共 37。
 * 档位无关统一预留，hair 档不因视觉小而少留，open 展开面板盖住内容属明确豁免。
 * 倒置列表里 paddingBottom 映射视觉顶，与桌面 MessageList 的 STRIP_TOP_RESERVE 同规格，两边调整需同步。
 */
const STRIP_TOP_RESERVE = 37;

/** 应用内通知胶囊距输入浮层顶边的净空 */
const NOTICE_CLEARANCE = 6;

function ChatScreen(): React.JSX.Element {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<ChatScreenNavigationProp>();
  const route = useRoute<ChatScreenRouteProp>();

  // ==================== 本地状态 ====================
  /** 当前 agent，进页时从 MMKV 读一次，本页存续期间不会变化 */
  const [currentAgentId] = useState(getServerAgentId() || '');
  const [screenDimensions, setScreenDimensions] = useState(
    Dimensions.get('window')
  );
  const [inputBarHeight, setInputBarHeight] = useState(96);
  const [companionBubbleHeight, setCompanionBubbleHeight] = useState(0);
  /** agent 默认模型与供应商清单，进页各拉一次，模型入口、弹层与看图提示共用 */
  const [agentDefault, setAgentDefault] = useState<ModelConfig | null>(null);
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  /** agent 详情是否已到手，没到手前 activeModel 为空不代表没有模型，发送预检据此放行 */
  const [agentLoaded, setAgentLoaded] = useState(false);
  /** 非视觉横幅的数据源，当前生效模型与供应商视觉清单任一取不到就不出横幅 */
  const [modelNoVision, setModelNoVision] = useState(false);
  /** 情绪气泡的每角色微调偏移，来自 agent 配置，取不到时按零偏移 */
  const [bubbleOffset, setBubbleOffset] = useState({ x: 0, y: 0 });

  // ==================== Refs ====================
  const textInputViewRef = useRef<TextInput>(null);
  const serverAddressRef = useRef(getServerAddress());
  const chatStatusRef = useRef<ChatStatus>(ChatStatus.Init);
  /** 上一帧消息数量，用于生成期间消息增长时自动滚底 */
  const prevMessageCountRef = useRef(0);

  // ==================== voiceStore ====================
  const voiceEnabled = useVoiceStore((s) => s.voiceEnabled);
  const voiceReady = useVoiceStore((s) => s.voiceReady);
  const toggleVoice = useVoiceStore((s) => s.toggleVoice);

  // ==================== sessionStore ====================
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const sessionTitles = useSessionStore((s) => s.sessionTitles);

  // ==================== chatStore ====================
  const sessionSlice = useChatStore((s) => s.sessions[s.displayedSessionId]);
  const isLoadingMessages = useChatStore((s) => s.isLoading);
  /** 实时角色名，改名或切换 agent 后由 HomeScreen 同步进 store，名字行即时跟随 */
  const agentName = useChatStore((s) => s.agentName);
  const messages = sessionSlice?.messages ?? EMPTY_MESSAGES;
  const chatStatus = sessionSlice?.status ?? ChatStatus.Init;

  // 窗口化的可见消息，完整数组留在 store 作事实源
  const [windowCount, setWindowCount] = useState(MESSAGE_WINDOW_BASE);
  const visibleMessages = useMemo(
    () => messages.slice(0, windowCount),
    [messages, windowCount]
  );

  // ==================== Hooks ====================
  const scroll = useChatScroll(chatStatusRef);
  const {
    keyboardLiftStyle,
    overlaySpacerStyle,
    fibInsetStyle,
    overlayTopOffset,
  } = useKeyboardLayout(
    textInputViewRef,
    scroll.scrollToBottom,
    insets.bottom,
    inputBarHeight,
    companionBubbleHeight
  );
  const companion = useCompanionMode(currentAgentId, serverAddressRef);
  const attachments = useAttachments();
  const clearDraft = attachments.clear;

  /** 聚焦时把浮层顶边注册给应用内通知作抬升量，失焦或卸载清零回基线，栈内压入的页面用基线位置 */
  useFocusEffect(
    useCallback(() => {
      notify.setPageLift(overlayTopOffset + NOTICE_CLEARANCE);
      return () => notify.setPageLift(0);
    }, [overlayTopOffset])
  );

  // ==================== Ref 同步 ====================
  useEffect(() => {
    chatStatusRef.current = chatStatus;
  }, [chatStatus]);

  /** AI 流式输出期间保持屏幕常亮 */
  useEffect(() => {
    if (chatStatus === ChatStatus.Running) {
      activateKeepAwake();
    } else {
      deactivateKeepAwake();
    }
    return () => {
      deactivateKeepAwake();
    };
  }, [chatStatus]);

  // ==================== 会话标题 ====================
  // 新建态取新对话文案，其余会话取热更新补丁优先、进页快照兜底
  const chatTitle = useMemo(() => {
    if (activeSessionId === NEW_CHAT_SESSION) {
      return t('home.newChat');
    }
    return sessionTitles[activeSessionId] ?? route.params?.title ?? '';
  }, [activeSessionId, sessionTitles, route.params?.title, t]);

  /** 语音开关永远可点，点击由 voiceStore 现查能力并按缺口弹一次性引导 */
  const handleToggleVoice = useCallback(() => {
    toggleVoice();
  }, [toggleVoice]);

  /** 打开小手机桌面 */
  const handleOpenAgentApp = useCallback(() => {
    logger.info('[ChatScreen] open phone launcher');
    navigation.navigate('AppLauncher');
  }, [navigation]);

  // ==================== Header 配置 ====================
  React.useLayoutEffect(() => {
    navigation.setOptions({
      // eslint-disable-next-line react/no-unstable-nested-components
      headerTitle: () => <ChatHeaderTitle title={chatTitle} />,
      // eslint-disable-next-line react/no-unstable-nested-components
      headerLeft: () => (
        <HeaderLeftButtons
          voiceEnabled={voiceEnabled}
          voiceReady={voiceReady}
          onToggleVoice={handleToggleVoice}
          onBack={() => navigation.goBack()}
          colors={colors}
        />
      ),
      // eslint-disable-next-line react/no-unstable-nested-components
      headerRight: () => (
        <HeaderRightButtons
          companionOpen={companion.companionOpen}
          onToggleCompanion={companion.handleToggleCompanion}
          onOpenAgentApp={handleOpenAgentApp}
          colors={colors}
        />
      ),
    });
  }, [
    navigation,
    chatTitle,
    companion.companionOpen,
    companion.handleToggleCompanion,
    voiceEnabled,
    voiceReady,
    colors,
    handleToggleVoice,
    handleOpenAgentApp,
  ]);

  // ==================== 会话切换 & 消息加载 ====================
  useEffect(() => {
    // 守卫：正在展示的就是目标会话则跳过。
    // 覆盖新会话拿到真实 id 后回写 activeSessionId 的情形，避免重复加载与死循环
    if (useChatStore.getState().displayedSessionId === activeSessionId) {
      return;
    }
    clearDraft();
    setWindowCount(MESSAGE_WINDOW_BASE);

    // NEW_CHAT_SESSION 表示新建聊天
    if (activeSessionId === NEW_CHAT_SESSION) {
      trigger(HapticFeedbackTypes.impactMedium);
      logger.info('[ChatScreen] startNewChat');
      useChatStore.getState().activateSession(NEW_CHAT_SESSION);
      return;
    }

    let cancelled = false;
    useChatStore
      .getState()
      .activateSession(activeSessionId)
      .finally(() => {
        if (!cancelled) {
          setTimeout(scroll.scrollToBottom, 200);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, scroll, clearDraft]);

  // ==================== 会话切换 & 消息加载 ====================
  /**
   * 前台会话的未读上报。
   * 前台且带未读即发送 viewed,单一入口覆盖进入会话与广播置位两种来源,
   * 镜像版本驱动补发,重连追平后未读仍在即再报,服务端幂等空写无副作用。
   */
  const mirrorVersion = useMirrorStore((s) => s.version);
  useEffect(() => {
    if (!activeSessionId || activeSessionId === NEW_CHAT_SESSION) {
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const meta = await cacheDb.getSessionMeta(activeSessionId);
        if (!cancelled && meta?.hasUnread) {
          wsViewed(activeSessionId);
          logger.info(`[ChatScreen] session viewed: ${activeSessionId}`);
        }
      } catch (e) {
        logger.warn(`[ChatScreen] viewed check failed: ${e}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, mirrorVersion]);

  // ==================== 屏幕 ====================
  useEffect(() => {
    const updateDimensions = () => {
      setScreenDimensions(Dimensions.get('window'));
    };
    const subscription = Dimensions.addEventListener(
      'change',
      updateDimensions
    );
    return () => {
      subscription?.remove();
    };
  }, []);

  // ==================== 生成期自动滚底 ====================
  // 生成期间消息数量增长（发送与占位气泡插入）时滚到底部，与用户主动上滑互不干扰
  useEffect(() => {
    if (
      chatStatus === ChatStatus.Running &&
      messages.length > prevMessageCountRef.current
    ) {
      setWindowCount(MESSAGE_WINDOW_BASE);
      scroll.scrollToBottom();
    }
    prevMessageCountRef.current = messages.length;
  }, [messages, chatStatus, scroll]);

  // ==================== 模型数据源 ====================
  /** 当前生效模型，发送预检、模型入口、弹层选中态与看图提示共用同一套判断 */
  const activeModel = useActiveModel(agentDefault);

  // ==================== 消息发送 ====================
  /** 发送流程：连接未建立或没有可用模型时当场提示保留正文，上传期间再点发送提示稍等，附件先压缩再统一起传，
   *  落定即清空草稿并在后台发出消息，网络成败由 chatStore 回滚生成态与提示兜底，
   *  乐观用户气泡保留在聊天记录里。消息只用 uploadAll 的返回值组装，上传落定的哈希与元数据不在旧快照里读 */
  const handleSend = useCallback(
    async (text: string): Promise<boolean> => {
      if (!isConnected()) {
        logger.warn('[inputBox] send blocked, ws not connected');
        notify.warn('chat.notConnected');
        return false;
      }
      /** 角色没有默认模型又还没选过时服务端发不出回合，这里在本地先拦下，正文留在输入框 */
      if (agentLoaded && !activeModel) {
        logger.warn('[inputBox] send blocked, no model for the turn');
        notify.warn('chat.modelMissing');
        return false;
      }
      if (attachments.isUploading) {
        logger.info('[inputBox] send blocked, attachments uploading');
        notify.info('chat.attachmentUploading');
        return false;
      }
      const settled = await attachments.uploadAll();
      if (!settled) {
        logger.warn('[inputBox] send blocked, attachment upload failed');
        notify.error('chat.sendUploadFailed');
        return false;
      }
      logger.info(
        `[inputBox] send delivered, textLength=${text.length} files=${settled.length}`
      );
      scroll.setUserScrolled(false);
      setWindowCount(MESSAGE_WINDOW_BASE);
      trigger(HapticFeedbackTypes.impactMedium);
      scroll.scrollToBottom();
      attachments.clear();
      // 清空不等网络往返，发送在后台走完，失败由 chatStore 回滚与提示兜底
      useChatStore.getState().sendMessage(text, settled);
      return true;
    },
    [scroll, attachments, agentLoaded, activeModel]
  );

  const handleStop = useCallback(() => {
    useChatStore.getState().stopGeneration();
  }, []);

  /** agent 默认模型与供应商清单并行拉取，任一失败只影响它自己的消费方。
   *  agent 详情到手的两个消费方是模型入口的回落值与气泡偏移 */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const address = getServerAddress();
      const agentId = getServerAgentId();
      if (!address || !agentId) {
        return;
      }
      const [agent, providerList] = await Promise.all([
        fetchAgentDetail(address, agentId).catch((e: unknown) => {
          logger.warn(`[ChatScreen] load agent failed: ${e}`);
          return null;
        }),
        listProviders(address).catch((e: unknown) => {
          logger.warn(`[ChatScreen] listProviders failed: ${e}`);
          return [] as ProviderStatus[];
        }),
      ]);
      if (cancelled) {
        return;
      }
      if (agent) {
        setAgentDefault(agent.defaultModel);
        setBubbleOffset({
          x: agent.bubbleOffsetX ?? 0,
          y: agent.bubbleOffsetY ?? 0,
        });
      }
      setAgentLoaded(agent !== null);
      setProviders(providerList);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /** 当前生效模型不在其供应商的视觉清单时亮非视觉横幅，清单取不到就不出横幅 */
  useEffect(() => {
    const visionModelIds = providers.find(
      (p) => p.id === activeModel?.provider
    )?.visionModelIds;
    setModelNoVision(
      !!visionModelIds && !visionModelIds.includes(activeModel?.model ?? '')
    );
  }, [activeModel, providers]);

  // ==================== 模型切换 ====================
  /** 点选模型：会话已存在就写进会话，新建态先暂存，两种情况都记下上次使用的供应商。
   *  生效模型不在这里乐观改写，镜像库收到会话更新后由 useActiveModel 重读 */
  const handlePickModel = useCallback((selection: ModelConfig) => {
    saveLastUsedProvider(selection.provider);
    const sessionId = useChatStore.getState().displayedSessionId;
    if (sessionId === NEW_CHAT_SESSION) {
      useChatStore.getState().setDraftModel(selection);
      return;
    }
    const address = getServerAddress();
    const agentId = getServerAgentId();
    if (address && agentId) {
      updateSessionModel(address, agentId, sessionId, selection);
    }
  }, []);

  // ==================== UI 渲染 ====================
  const { width: screenWidth } = screenDimensions;

  const slideTranslateX = useSharedValue(0);
  useEffect(() => {
    slideTranslateX.value = withTiming(
      companion.companionOpen ? -screenDimensions.width : 0,
      { duration: 300, easing: Easing.inOut(Easing.ease) }
    );
  }, [companion.companionOpen, screenDimensions.width, slideTranslateX]);

  const slideAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: slideTranslateX.value }],
  }));

  const styles = useMemo(() => createStyles(colors), [colors]);

  const slideStyle = useMemo(
    () =>
      StyleSheet.create({
        row: {
          width: screenWidth * 2,
          height: '100%',
          flexDirection: 'row',
        },
        pane: {
          width: screenWidth,
          height: '100%',
        },
      }),
    [screenWidth]
  );

  // 最新 AI 消息用于陪伴气泡与操作按钮判定，生成期间无占位气泡，运行态直接由 chatStatus 表达
  const lastAgentMessage = messages.find((m) => m.user._id === BOT_ID) ?? null;
  const isThinking = chatStatus === ChatStatus.Running;

  /** 传给 GiftedChat 的渲染函数引用固定，避免 ChatScreen 渲染时穿透列表内部缓存 */
  const renderChatEmpty = useCallback(
    () => <EmptyChatComponent isLoadingMessages={isLoadingMessages} />,
    [isLoadingMessages]
  );
  // 列表底部占位走动画侧逐帧联动，渲染函数引用保持稳定
  const renderChatFooter = useCallback(
    () => <Animated.View style={overlaySpacerStyle} />,
    [overlaySpacerStyle]
  );
  const renderInputToolbar = useCallback(() => null, []);
  const renderMessage = useCallback(
    (props: MessageProps<ChatMessage>) => {
      const isLastAIMessage =
        props.currentMessage?._id === lastAgentMessage?._id &&
        props.currentMessage?.user._id !== 1;
      return (
        <CustomMessageComponent
          {...props}
          chatStatus={chatStatus}
          isLastAIMessage={isLastAIMessage}
          onReasoningToggle={scroll.handleReasoningToggle}
          agentId={currentAgentId}
          agentName={agentName}
          serverAddress={serverAddressRef.current}
        />
      );
    },
    [
      lastAgentMessage,
      chatStatus,
      scroll.handleReasoningToggle,
      currentAgentId,
      agentName,
      serverAddressRef,
    ]
  );

  // 陪伴气泡卸载后归零量高，避免残留值虚增浮层占位，首轮尚无 agent 消息时运行期也显气泡承载动向行
  const companionBubbleVisible =
    companion.companionOpen && (!!lastAgentMessage || isThinking);
  useEffect(() => {
    if (!companionBubbleVisible) {
      setCompanionBubbleHeight(0);
    }
  }, [companionBubbleVisible]);

  return (
    <View style={styles.container}>
      <View style={styles.contentArea}>
        {/* 头部下方状态槽，横幅浮层盖顶不占布局，层级压过时间线，时间线让位到其下方 */}
        <View style={styles.bannerOverlay}>
          <ConnectionBanner />
        </View>
        <Animated.View style={[slideStyle.row, slideAnimatedStyle]}>
          {/* Pane 1: 聊天列表，时间线挂进 pane 内随滑动一起退场，陪伴态顶部不再悬条 */}
          <View style={slideStyle.pane}>
            <LiveStrip />
            <GiftedChat
              messagesContainerRef={
                // 库声明不接纳空值引用，创建引用时初始值必为空，此处仅收窄空值差异
                scroll.flatListRef as React.RefObject<AnimatedList<ChatMessage>>
              }
              messages={visibleMessages}
              loadEarlierMessagesProps={{
                isAvailable: messages.length > windowCount,
                isLoading: false,
                onPress: () => {
                  const next = windowCount + MESSAGE_WINDOW_STEP;
                  setWindowCount(next);
                  logger.info(
                    `[ChatScreen] window expanded, from=${windowCount} to=${next} total=${messages.length}`
                  );
                },
                label: t('chat.loadEarlier'),
              }}
              user={{ _id: 1 }}
              isAlignedTop={false}
              isInverted={true}
              minInputToolbarHeight={0}
              minComposerHeight={0}
              renderChatEmpty={renderChatEmpty}
              renderChatFooter={renderChatFooter}
              renderInputToolbar={renderInputToolbar}
              renderMessage={renderMessage}
              listProps={{
                // 会话消息上万，收紧虚拟化窗口，减少常驻挂载行数，降低每次消息更新的重渲染量
                initialNumToRender: 12,
                maxToRenderPerBatch: 12,
                windowSize: 11,
                contentContainerStyle: styles.contentContainer,
                contentInset: { top: 2 },
                keyboardShouldPersistTaps: 'never',
                onLayout: (layoutEvent: LayoutChangeEvent) => {
                  scroll.containerHeightRef.current =
                    layoutEvent.nativeEvent.layout.height;
                },
                onScroll: scroll.handleScroll,
                onContentSizeChange: (_width: number, height: number) => {
                  scroll.contentHeightRef.current = height;
                },
                onScrollBeginDrag: scroll.handleUserScroll,
                onMomentumScrollEnd: scroll.handleMomentumScrollEnd,
                ...(scroll.userScrolled &&
                chatStatus === ChatStatus.Running &&
                scroll.contentHeightRef.current >
                  scroll.containerHeightRef.current
                  ? {
                      maintainVisibleContentPosition: {
                        minIndexForVisible: 0,
                        autoscrollToTopThreshold: 0,
                      },
                    }
                  : {}),
              }}
              renderDay={
                // 隐藏不同日期消息之间的日期分隔条
                () => null
              }
              keyboardAvoidingViewProps={
                // 库内置键盘避让与页面外层的官方避让重复，关闭库内置这份
                { enabled: false }
              }
              isDayAnimationEnabled={
                // 日期浮动胶囊在每次消息更新时全量扫描所有消息，上万条会话下堵塞 JS 线程，这里关闭
                false
              }
            />
          </View>
          {/* Pane 2: 陪伴内容 */}
          <Pressable style={slideStyle.pane} onPress={() => Keyboard.dismiss()}>
            <CompanionContent
              agentId={currentAgentId}
              serverAddr={serverAddressRef.current}
              hasAssets={companion.hasAssets}
              bgError={companion.bgError}
              onBgError={() => companion.setBgError(true)}
              bubbleOffset={bubbleOffset}
              targetSessionId={activeSessionId}
            />
          </Pressable>
        </Animated.View>
      </View>
      {/* FIB 容器：绝对定位浮在内容上方，键盘弹出时整体抬升，气泡与输入栏同步让位 */}
      <Animated.View style={[styles.fibWrapper, keyboardLiftStyle]}>
        {/* 陪伴回复气泡：运行期一次一条动向居中整句替换，轮末照旧落回复正文 */}
        {companionBubbleVisible && (
          <View
            onLayout={(e) => {
              const h = e.nativeEvent.layout.height;
              if (h > 0 && h !== companionBubbleHeight) {
                setCompanionBubbleHeight(h);
              }
            }}
          >
            <CompanionReplyBubble
              messageKey={(lastAgentMessage?._id as string) ?? 'live'}
              text={lastAgentMessage?.text ?? ''}
              isThinking={isThinking}
              thinkingText={t('chat.thinking')}
              colors={colors}
            />
          </View>
        )}
        {/* 底部避让容器持静态安全区垫底，iOS 毛玻璃覆盖输入栏与安全区，安卓避让垫在容器外露出背景 */}
        <View style={fibInsetStyle}>
          <BackdropBlur />
          <View
            onLayout={(e) => {
              const h = e.nativeEvent.layout.height;
              if (h > 0 && h !== inputBarHeight) {
                setInputBarHeight(h);
              }
            }}
          >
            <FloatingInputBar
              textInputRef={textInputViewRef}
              onSend={handleSend}
              onStop={handleStop}
              selectedFiles={attachments.items}
              chatStatus={chatStatus}
              onFileSelected={attachments.addFiles}
              onRemoveFile={attachments.remove}
              onRetryFile={attachments.retry}
              showNoVisionHint={
                modelNoVision &&
                attachments.items.some((f) => f.type === FileType.image)
              }
              providers={providers}
              activeModel={activeModel}
              agentDefault={agentDefault}
              onPickModel={handlePickModel}
            />
            {/* 回底按钮锚定输入栏上方，显隐由滚动阈值与陪伴页状态共同决定 */}
            <ScrollToBottomButton
              visible={scroll.scrolledUp && !companion.companionOpen}
              onPress={scroll.scrollToBottom}
            />
          </View>
        </View>
      </Animated.View>
    </View>
  );
}

const createStyles = (colors: ColorScheme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: colors.background,
      position: 'relative',
    },
    contentArea: {
      flex: 1,
      overflow: 'hidden',
    },
    bannerOverlay: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      zIndex: 30,
    },
    fibWrapper: {
      position: 'absolute',
      bottom: 0,
      left: 0,
      right: 0,
      zIndex: 20,
    },
    contentContainer: {
      paddingTop: 15,
      paddingBottom: 15 + STRIP_TOP_RESERVE,
      flexGrow: 1,
      justifyContent: 'flex-end',
    },
  });

export default ChatScreen;
