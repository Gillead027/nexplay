// npm test uses disposable local databases and explicit dummy configuration.
// Standalone unit tests must not depend on a developer's private .env file.
Object.assign(process.env, {
  NODE_ENV: 'test', DB_PATH: ':memory:', COOKIE_SECURE: 'false',
  INVITE_TOKEN: 'fixture-invite', SESSION_SECRET: 'fixture-session-'.repeat(3),
  LIVEKIT_API_KEY: 'fixture-key', LIVEKIT_API_SECRET: 'fixture-livekit-'.repeat(3),
  LIVEKIT_PUBLIC_URL: 'ws://127.0.0.1:1', LIVEKIT_INTERNAL_URL: 'http://127.0.0.1:1',
  MUSIC_BOT_INTERNAL_URL: 'http://127.0.0.1:1',
  MINIO_ENDPOINT: '127.0.0.1', MINIO_PORT: '1', MINIO_USE_SSL: 'false',
  MINIO_ACCESS_KEY: 'fixture-only', MINIO_SECRET_KEY: 'fixture-only-not-a-real-secret',
  KYC_VENDOR: 'none', SELF_HARM_VENDOR: 'none', IDENTITY_VERIFICATION_REQUIRED: 'false',
});
