export const primaryModelId = 'nemotron-asr-streaming-0.6b-gguf'
export const secondaryModelId = 'sensevoice-small-gguf'

export const availableModels = [
  {
    id: primaryModelId,
    name: 'Nemotron ASR Streaming',
    description: 'A multilingual streaming model for local dictation.',
    model_type: 'gguf',
    total_size_bytes: 520 * 1024 * 1024,
    languages: ['en', 'uk', 'ru', 'zh'],
    sources: [
      {
        source: 'HuggingFace',
        files: [
          {
            name: 'nemotron-asr-streaming-0.6b-Q4_K_M.gguf',
            url: 'https://models.example.test/nemotron.gguf',
            size_bytes: 520 * 1024 * 1024,
            sha256: null,
          },
        ],
      },
    ],
    speed: 8,
    accuracy: 8,
    memory_mb: 900,
    quant: 'Q4_K_M',
  },
  {
    id: secondaryModelId,
    name: 'SenseVoice Small',
    description: 'A compact model optimized for fast offline recognition.',
    model_type: 'gguf',
    total_size_bytes: 310 * 1024 * 1024,
    languages: ['en', 'zh'],
    sources: [
      {
        source: 'HuggingFace',
        files: [
          {
            name: 'sensevoice-small-Q8_0.gguf',
            url: 'https://models.example.test/sensevoice.gguf',
            size_bytes: 310 * 1024 * 1024,
            sha256: null,
          },
        ],
      },
    ],
    speed: 9,
    accuracy: 7,
    memory_mb: 650,
    quant: 'Q8_0',
  },
]

export const downloadedModels = [
  {
    id: primaryModelId,
    name: 'Nemotron ASR Streaming',
    model_type: 'gguf',
    total_size_bytes: 520 * 1024 * 1024,
    path: 'C:/Users/Storybook/AppData/Local/SayIt/models/nemotron',
    complete: true,
  },
]

export const gigaamVariantModels = [
  {
    id: 'gigaam-v4-e2e-rnnt-gguf',
    name: 'GigaAM v4',
    description: 'Russian and English dictation with built-in punctuation.',
    model_type: 'gigaam-gguf',
    total_size_bytes: 700 * 1024 * 1024,
    languages: ['ru', 'en'],
    sources: [
      {
        source: 'HuggingFace',
        files: [
          {
            name: 'gigaam-v4-e2e-rnnt-Q8_0.gguf',
            url: 'https://models.example.test/gigaam-v4.gguf',
            size_bytes: 700 * 1024 * 1024,
            sha256: null,
          },
        ],
      },
    ],
    speed: 9,
    accuracy: 9,
    memory_mb: 1200,
    quant: 'Q8_0',
  },
  {
    id: 'gigaam-v3-e2e-rnnt-gguf',
    name: 'GigaAM v3',
    description: 'Russian dictation with built-in punctuation.',
    model_type: 'gigaam-gguf',
    total_size_bytes: 650 * 1024 * 1024,
    languages: ['ru'],
    sources: [
      {
        source: 'HuggingFace',
        files: [
          {
            name: 'gigaam-v3-e2e-rnnt-Q8_0.gguf',
            url: 'https://models.example.test/gigaam-v3-rnnt.gguf',
            size_bytes: 650 * 1024 * 1024,
            sha256: null,
          },
        ],
      },
    ],
    speed: 8,
    accuracy: 8,
    memory_mb: 1100,
    quant: 'Q8_0',
  },
  {
    id: 'gigaam-v3-e2e-ctc-gguf',
    name: 'GigaAM v3 CTC',
    description: 'Faster Russian dictation with the CTC decoding head.',
    model_type: 'gigaam-gguf',
    total_size_bytes: 620 * 1024 * 1024,
    languages: ['ru'],
    sources: [
      {
        source: 'HuggingFace',
        files: [
          {
            name: 'gigaam-v3-e2e-ctc-Q8_0.gguf',
            url: 'https://models.example.test/gigaam-v3-ctc.gguf',
            size_bytes: 620 * 1024 * 1024,
            sha256: null,
          },
        ],
      },
    ],
    speed: 10,
    accuracy: 7,
    memory_mb: 1000,
    quant: 'Q8_0',
  },
  {
    id: 'gigaam-multilingual-v2-e2e-rnnt-gguf',
    name: 'GigaAM Multilingual v2',
    description: '21-language dictation with built-in punctuation.',
    model_type: 'gigaam-gguf',
    total_size_bytes: 827_548_800,
    languages: [
      'ru',
      'en',
      'kk',
      'ky',
      'uz',
      'be',
      'fr',
      'es',
      'ba',
      'ka',
      'hy',
      'ro',
      'tk',
      'az',
      'tg',
      'de',
      'it',
      'nl',
      'pl',
      'pt',
      'tt',
    ],
    sources: [
      {
        source: 'HuggingFace',
        files: [
          {
            name: 'gigaam-multilingual-v2-e2e-rnnt-Q8_0.gguf',
            url: 'https://models.example.test/gigaam-multilingual-v2-q8.gguf',
            size_bytes: 827_548_800,
            sha256: null,
          },
        ],
      },
    ],
    speed: 7.5,
    accuracy: 9.3,
    memory_mb: 1200,
    quant: 'Q8_0',
  },
  {
    id: 'gigaam-multilingual-v2-e2e-rnnt-q4-gguf',
    name: 'GigaAM Multilingual v2 Fast',
    description: 'Smaller 21-language download with built-in punctuation.',
    model_type: 'gigaam-gguf',
    total_size_bytes: 465_101_952,
    languages: [
      'ru',
      'en',
      'kk',
      'ky',
      'uz',
      'be',
      'fr',
      'es',
      'ba',
      'ka',
      'hy',
      'ro',
      'tk',
      'az',
      'tg',
      'de',
      'it',
      'nl',
      'pl',
      'pt',
      'tt',
    ],
    sources: [
      {
        source: 'HuggingFace',
        files: [
          {
            name: 'gigaam-multilingual-v2-e2e-rnnt-Q4_K_M.gguf',
            url: 'https://models.example.test/gigaam-multilingual-v2-q4.gguf',
            size_bytes: 465_101_952,
            sha256: null,
          },
        ],
      },
    ],
    speed: 7.8,
    accuracy: 9.2,
    memory_mb: 900,
    quant: 'Q4_K_M',
  },
]

export const gigaamDownloadedModels = [
  {
    id: 'gigaam-v3-e2e-rnnt-gguf',
    name: 'GigaAM v3',
    model_type: 'gigaam-gguf',
    total_size_bytes: 650 * 1024 * 1024,
    path: 'C:/Users/Storybook/AppData/Local/SayIt/models/gigaam-v3',
    complete: true,
  },
]

export const mixedLanguageModels = [
  availableModels[0],
  gigaamVariantModels[0],
  gigaamVariantModels[1],
  availableModels[1],
]

export const diagnosticsWithGpu = {
  devices: [
    { kind: 'cpu', name: '12th Gen Intel(R) Core(TM)', memory_mb: 0 },
    { kind: 'gpu', name: 'NVIDIA RTX 4060', memory_mb: 8192 },
  ],
  current_backend: 'cuda',
  loading_model: null,
  native_version: '1.2.0',
  process_memory_mb: 1240,
}

export const diagnosticsWithTwoGpus = {
  devices: [
    { kind: 'cpu', name: '12th Gen Intel(R) Core(TM)', memory_mb: 0 },
    { kind: 'vulkan', name: 'Intel(R) Arc(TM) Graphics', memory_mb: 0 },
    { kind: 'vulkan', name: 'NVIDIA RTX 4060', memory_mb: 8192 },
  ],
  current_backend: 'vulkan',
  loading_model: null,
  native_version: '1.2.0',
  process_memory_mb: 1240,
}

export const diagnosticsCpuOnly = {
  devices: [{ kind: 'cpu', name: '12th Gen Intel(R) Core(TM)', memory_mb: 0 }],
  current_backend: 'cpu',
  loading_model: null,
  native_version: '1.2.0',
  process_memory_mb: 640,
}
