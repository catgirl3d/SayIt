declare global {
  interface Env {
    DEEPGRAM_API_KEY?: string
    GROQ_API_KEY?: string
    QUOTA_HASH_SALT?: string
    TELEGRAM_BOT_TOKEN?: string
    TELEGRAM_CHAT_ID?: string
  }
}

export {}
