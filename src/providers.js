/**
 * 服务商描述符（Provider Descriptor）—— 控制台"快速接入"的唯一元数据来源。
 *
 * 目标：**加一个厂商 = 加一份描述符 + 一个适配器**，前端不需要为它写任何 `stage ===` /
 * `provider ===` 分支。控制台通过 `GET /providers` 拿这份数据；同一份数据也打包进
 * client.js 作为首屏兜底（服务端还没升级时页面不会空）。
 *
 * 描述符只描述**配置形态**（要填什么、怎么显示、摘要看哪些字段、要不要测试），
 * **不描述调用逻辑**——怎么调厂商永远在 `src/voice/adapters/*` 里。
 *
 * 结构：
 *   {
 *     id, name, group: 'cloud' | 'local',
 *     stages: {
 *       llm|tts|asr: {
 *         name?: 覆盖 stage 内的显示名（讯飞 TTS/ASR 名字不同）,
 *         group?: 覆盖分组,
 *         keyless?: true（免密钥）,
 *         note?: i18n key（整段提示，如 Edge 免密钥）,
 *         fields: [{ key, type, label, placeholder?, placeholderKey?, note?, required?, showWhen?, modelKind? }],
 *         summary: [key...]（卡片摘要按顺序取第一个非空）,
 *         secretFields: [key...]（掩码/留空保留/密钥状态只看这些）,
 *         probe: { kind: 'chat' | 'tts' | 'none' },
 *         baseUrlHint?, modelHint?
 *       }
 *     }
 *   }
 *
 * 字段 type 由前端 `SchemaForm` 的渲染器注册表消费；未知 type 降级为 text（向后兼容）。
 */
export const PROVIDER_SCHEMA_VERSION = 1

export const STAGES = ['llm', 'tts', 'asr']

/**
 * 每一段的存储/编辑元数据。
 *
 * - `storageFields`：一条备用条目在 settings.json 里允许出现的字段（保存时整条提交）；
 * - `editFields`：主用编辑弹窗会写回的扁平字段（换厂商时用于清掉上一家的残留值）。
 *
 * 这些是**段级**契约（同一段所有厂商共用一套存储形状），与厂商无关。
 */
export const STAGE_META = {
  llm: {
    labelKey: 'step4',
    // `hostProvider` = DSH profile 里注册的厂商 id，只有 `provider: 'host'` 的条目才用得上；
    // 放进存储白名单是为了让**备用条目**也能表达「复用 DSH」（failover 时逐条装配）。
    storageFields: ['hostProvider', 'model', 'baseUrl', 'appId', 'apiKey'],
    editFields: ['hostProvider', 'model', 'baseUrl', 'appId', 'apiKey'],
  },
  tts: {
    labelKey: 'step5',
    // `baseUrl`：OpenAI 兼容合成这类自建服务的地址（2026-12-08）。其它厂商端点内置、不用填；
    // 留在 editFields 里，换厂商时清掉上一家的地址。
    storageFields: ['voice', 'rate', 'speed', 'model', 'resourceId', 'url', 'baseUrl', 'appId', 'apiKey', 'apiSecret'],
    editFields: ['baseUrl', 'appId', 'apiKey', 'apiSecret'],
  },
  asr: {
    labelKey: 'step3',
    // `url` 保留在**存储**白名单里（手写 settings 的端点覆盖仍然生效、不被清掉），
    // 但**不在 editFields**：控制台不再渲染地址框，保存主用时也就不该把已有 url 覆盖成空串
    // ——那等于静默删掉别人手配的自建/代理端点还不给提示。
    // `localProviderId`：provider=local 时指定宿主 speechToText 的某个识别提供方；
    // 空 = 跟随 DSH 的默认选择。必须在白名单里，否则控制台一保存就被剥掉。
    storageFields: ['url', 'language', 'accent', 'resourceId', 'appId', 'apiKey', 'apiSecret', 'localProviderId'],
    editFields: ['language', 'accent', 'resourceId', 'appId', 'apiKey', 'apiSecret', 'localProviderId'],
  },
}

const secret = (key, label = key) => ({ key, type: 'secret', label, required: true })

/** LLM 段：模型 / Base URL / Key，所有 OpenAI 兼容厂商共用。 */
function llmStage(baseUrlHint, modelHint = '') {
  return {
    baseUrlHint,
    modelHint,
    fields: [
      // 模型清单从厂商 /v1/models 拉；placeholder 用 i18n key，避免写死具体模型 id。
      { key: 'model', type: 'model', modelKind: 'llm', label: 'model', placeholderKey: 'modelFromApi' },
      { key: 'baseUrl', type: 'url', label: 'baseUrl', placeholder: baseUrlHint },
      secret('apiKey'),
    ],
    summary: ['model', 'baseUrl'],
    secretFields: ['apiKey'],
    probe: { kind: 'chat' },
  }
}

export const PROVIDERS = [
  {
    // 「复用 DSH 已配置的厂商」（2026-11-10）：不要求在插件里再填一遍 Key。
    // 运行时走 `host-llm.js`（`ctx.llm.stream`），`hostProvider` 是 DSH profile 注册的厂商 id；
    // **模型仍单独选**——语音要短回复/低首字延迟，和 DSH 默认模型未必是同一个。
    // 放在列表首位：新增备用时默认就是它，符合「DSH 里配过就别再配一遍」的默认预期。
    id: 'host',
    name: 'DSH 已配置',
    group: 'cloud',
    stages: {
      llm: {
        keyless: true,
        note: 'llmHostNote',
        fields: [
          { key: 'hostProvider', type: 'hostProvider', label: 'hostProvider', required: true, note: 'llmHostProviderNote' },
          {
            key: 'model',
            type: 'model',
            modelKind: 'llm',
            label: 'model',
            placeholderKey: 'modelFromApi',
            required: true,
            note: 'llmHostModelNote',
          },
        ],
        summary: ['model'],
        secretFields: [],
        probe: { kind: 'chat' },
      },
      // TTS 也复用 DSH（2026-12-07）：宿主 `textToSpeech` 服务（DSH ≥0.2.3，由 audio.cpp
      // 等合成插件注册）。没有要填的凭据；音色目录是动态的（/voices?provider=host 实时读
      // 宿主 roster），音色仍归智能体级，空 = 跟随 DSH 已配置的默认音色。
      tts: {
        name: 'DSH 内置合成',
        keyless: true,
        note: 'ttsHostNote',
        fields: [],
        summary: [],
        secretFields: [],
        probe: { kind: 'tts' },
      },
    },
  },
  {
    // DeepSeek：除了 LLM，2026-11-14 起也提供**语音识别与合成**（`/v1/tools/asr`、`/v1/tools/tts`），
    // 三段共用同一把 API Key。识别是整段上传（16-bit PCM WAV / Ogg Opus，≤8 MiB、≤120s），
    // 合成整段返回 WAV；端点在适配器里内置，描述符只声明要填什么。
    // 两段都**没有语种参数**（按内容自动识别），所以这里不出现 language 字段。
    id: 'deepseek',
    name: 'DeepSeek',
    group: 'cloud',
    stages: {
      llm: llmStage('https://api.deepseek.com/v1', 'deepseek-chat'),
      tts: {
        name: 'DeepSeek 语音合成',
        note: 'deepseekTtsNote',
        // 音色（stella / tide）与其它厂商一样只在「智能体 → 配置 → 角色」里选。
        fields: [{ ...secret('apiKey'), note: 'deepseekKeyNote' }],
        summary: [],
        secretFields: ['apiKey'],
        probe: { kind: 'tts' },
      },
      asr: {
        name: 'DeepSeek 语音识别',
        note: 'deepseekAsrNote',
        // 没有语种参数：语种由服务端按音频自动识别，控制台因此不提供「识别语种」。
        fields: [{ ...secret('apiKey'), note: 'deepseekKeyNote' }],
        summary: [],
        secretFields: ['apiKey'],
        probe: { kind: 'asr', labelKey: 'backupTestAsr' },
      },
    },
  },
  {
    // 小米 MiMo：OpenAI Chat Completions 兼容，但鉴权是 `api-key` 头而不是 Bearer。
    // 模型 id 不写死：控制台通过后端 POST /models 实时拉 GET /v1/models。
    id: 'mimo',
    name: '小米 MiMo',
    group: 'cloud',
    stages: { llm: llmStage('https://api.xiaomimimo.com/v1') },
  },
  {
    // LLM 只保留 DeepSeek 与小米 MiMo（2026-11-09 用户要求）：OpenAI / 火山豆包 / 讯飞星火
    // 从 LLM 下拉移除。火山仍有 TTS + ASR、讯飞仍有 TTS + ASR，见下面各自的 stage。
    // 注意：这里删的是**描述符里的 llm 段**，不是厂商本身——删厂商会连带把语音段一起弄没。
    id: 'volc',
    name: '火山引擎豆包',
    group: 'cloud',
    stages: {
      tts: {
        fields: [
          { ...secret('apiKey'), note: 'volcTtsKeyNote' },
          // 不再要 AccessKey/SecretKey（2026-11-13 用户决定）：音色列表固定用内置清单，
          // 官方 ListSpeakers 需要 AK/SK，而 AK 与语音 AppID 是两套东西，填错只会得到
          // `InvalidClientTokenId / security token` —— 少一个必填坑。
        ],
        summary: [],
        secretFields: ['apiKey'],
        probe: { kind: 'tts' },
      },
      asr: {
        // 端点内置（`src/voice/adapters/volc-asr.js` 的默认 URL），控制台不再暴露地址框：
        // 端点几乎不变，露出来只会让人以为必须填。手写 settings 里的 url 仍生效。
        fields: [
          { ...secret('apiKey'), note: 'volcAsrKeyNote' },
          {
            key: 'resourceId',
            type: 'model',
            modelKind: 'asrResource',
            label: 'resourceId',
            placeholder: 'volc.seedasr.sauc.duration',
            note: 'volcAsrResourceNote',
          },
        ],
        summary: ['resourceId'],
        secretFields: ['apiKey'],
        probe: { kind: 'asr', labelKey: 'backupTestAsr' },
      },
    },
  },
  {
    id: 'xunfei',
    name: '讯飞',
    group: 'cloud',
    stages: {
      tts: {
        name: '讯飞语音合成',
        fields: [
          { key: 'appId', type: 'text', label: 'appId', placeholder: '5f1b…', required: true, note: 'xunfeiAuthNote' },
          secret('apiKey'),
          secret('apiSecret'),
        ],
        summary: [],
        secretFields: ['apiKey', 'apiSecret'],
        probe: { kind: 'tts' },
      },
      asr: {
        name: '讯飞语音听写',
        fields: [
          { key: 'appId', type: 'text', label: 'appId', placeholder: '5f1b…', required: true, note: 'xunfeiAuthNote' },
          secret('apiKey'),
          secret('apiSecret'),
          { key: 'language', type: 'text', label: 'asrLanguage', placeholder: 'zh_cn', note: 'asrLanguageNote' },
        ],
        summary: ['language'],
        secretFields: ['apiKey', 'apiSecret'],
        probe: { kind: 'asr', labelKey: 'backupTestAsr' },
      },
    },
  },
  {
    // 百智云智能语音（`asrmodel.app.baizhi.cloud`）：同一把 API Key 既能做实时识别
    // （WSS `/realtime`，16k PCM 按真实节奏上行），也能做语音合成（`POST /audio`，24k WAV）。
    // 描述符只声明「要填什么」；协议差异在 `src/voice/adapters/baizhi-*.js`。
    id: 'baizhi',
    name: '百智云语音',
    group: 'cloud',
    stages: {
      tts: {
        name: '百智云语音合成',
        // 与其它厂商一样：全局只存凭据，音色/语速按智能体配（音色目录见 src/voice/voices.js）。
        fields: [{ ...secret('apiKey'), note: 'baizhiKeyNote' }],
        summary: [],
        secretFields: ['apiKey'],
        probe: { kind: 'tts' },
      },
      asr: {
        name: '百智云语音识别',
        // 端点内置（`baizhi-asr.js` 的默认 wss 地址），控制台不露地址框（同上）。
        fields: [
          { ...secret('apiKey'), note: 'baizhiKeyNote' },
          {
            key: 'language',
            type: 'text',
            label: 'asrLanguage',
            placeholder: 'zh-CN',
            note: 'baizhiAsrLanguageNote',
          },
        ],
        summary: ['language'],
        secretFields: ['apiKey'],
        probe: { kind: 'asr', labelKey: 'backupTestAsr' },
      },
    },
  },
  {
    // OpenAI 兼容合成（2026-12-08）：自建 GPT-SoVITS / CosyVoice / Kokoro 等常提供
    // `POST {baseUrl}/audio/speech`。音色是服务端自定义的 id（没有可枚举的目录），
    // 所以这里给一个可选的音色输入框；留空 = 不下发，用服务端默认音色。
    id: 'openai-tts',
    name: 'OpenAI 兼容合成',
    group: 'local',
    stages: {
      tts: {
        note: 'openaiTtsNote',
        fields: [
          { key: 'baseUrl', type: 'url', label: 'baseUrl', placeholder: 'http://127.0.0.1:9880/v1', required: true },
          { key: 'model', type: 'text', label: 'model', placeholder: '可选' },
          { key: 'voice', type: 'text', label: 'openaiTtsVoice', placeholder: '服务端的音色 id，留空用默认', note: 'openaiTtsVoiceNote' },
          { key: 'speed', type: 'text', label: 'openaiTtsSpeed', placeholder: '1.0 / 1.2 / slow / +20%' },
          { key: 'apiKey', type: 'secret', label: 'apiKey', note: 'openaiTtsKeyNote' },
        ],
        summary: ['baseUrl', 'voice'],
        secretFields: ['apiKey'],
        probe: { kind: 'tts' },
      },
    },
  },
  {
    id: 'edge',
    name: '微软 Edge',
    group: 'local',
    stages: {
      tts: {
        // Edge 免密钥：没有要填的凭据（MP3→PCM 由服务端 ffmpeg 处理）。
        keyless: true,
        note: 'ttsEdgeKeyless',
        fields: [],
        summary: [],
        secretFields: [],
        probe: { kind: 'tts' },
      },
    },
  },
  {
    id: 'local',
    // 名字不再写死 SenseVoice（2026-12-07）：实际提供方由宿主 speechToText 的注册 roster
    // 决定（audio.cpp 插件可注册 SenseVoice / Qwen3-ASR 等），下拉动态列出。
    name: 'DSH 内置识别',
    group: 'local',
    stages: {
      asr: {
        // DSH 内置识别：使用宿主 speechToText 服务，不需要地址与密钥。
        keyless: true,
        note: 'localAsrNote',
        fields: [
          { key: 'localProviderId', type: 'speechProvider', label: 'localProviderId', note: 'localAsrProviderNote' },
          { key: 'language', type: 'text', label: 'asrLanguage', placeholder: 'zh_cn', note: 'asrLanguageNote' },
        ],
        summary: ['language'],
        secretFields: [],
        probe: { kind: 'asr', labelKey: 'backupTestAsr' },
      },
    },
  },
  {
    // funasr 需要本机自部署 FunASR 服务，控制台**不展示**（hidden），但存储白名单保留：
    // 手写过 funasr 配置的用户保存时不会被清掉。适配器仍在服务端。
    id: 'funasr',
    name: 'FunASR（本地）',
    group: 'local',
    hidden: true,
    stages: {
      asr: {
        keyless: true,
        fields: [],
        summary: [],
        secretFields: [],
        probe: { kind: 'asr', labelKey: 'backupTestAsr' },
      },
    },
  },
]

/** 按 id 找一家厂商（未知返回 null）。 */
export function providerById(id) {
  const key = String(id ?? '')
  return PROVIDERS.find((provider) => provider.id === key) || null
}

/** 某一段可选厂商的 id（顺序即下拉顺序；`hidden` 的不给控制台选）。 */
export function providersForStage(stage) {
  return PROVIDERS.filter((provider) => provider.stages?.[stage] && provider.hidden !== true).map((provider) => provider.id)
}

/** 某一段**全部**厂商（含 hidden）：给存储白名单用，保证手写配置不被清掉。 */
export function allProvidersForStage(stage) {
  return PROVIDERS.filter((provider) => provider.stages?.[stage]).map((provider) => provider.id)
}

/** 某家厂商在某一段的描述（不支持该段返回 null）。 */
export function stageDescriptor(id, stage) {
  return providerById(id)?.stages?.[stage] || null
}

/** 某家厂商在某一段的显示名（允许 stage 级覆盖，如讯飞 TTS/ASR 名字不同）。 */
export function stageProviderLabel(stage, id) {
  const provider = providerById(id)
  return stageDescriptor(id, stage)?.name || provider?.name || String(id ?? '')
}

/** 通用厂商显示名（不区分 stage）。 */
export function providerLabel(id) {
  return providerById(id)?.name || String(id ?? '')
}

/** `GET /providers` 的响应体。 */
export function providersPayload() {
  return {
    schemaVersion: PROVIDER_SCHEMA_VERSION,
    providers: PROVIDERS,
    stages: STAGE_META,
  }
}
