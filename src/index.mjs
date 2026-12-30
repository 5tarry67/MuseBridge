import { createLogger, loadConfig, loadDotEnv } from './config.mjs';
import { JsonlStore } from './storage/jsonl-store.mjs';
import { QQApiClient } from './qq/qq-api.mjs';
import { QQWebSocketGateway } from './qq/ws-gateway.mjs';
import { MuseClient } from './muse/muse-client.mjs';
import { BridgeRouter } from './bridge/router.mjs';

loadDotEnv();
const config = loadConfig(process.env);
const logger = createLogger(config.logLevel);
const store = new JsonlStore(config.storage.dataDir);
const qqApi = new QQApiClient(config.qq, { logger });
const museClient = new MuseClient(config.muse, { logger });

let gateway;
const router = new BridgeRouter({
  config,
  qqApi,
  museClient,
  store,
  logger,
  getGatewayStatus: () => (gateway ? gateway.getStatus() : { connected: false }),
});

gateway = new QQWebSocketGateway({
  qqApi,
  store,
  logger,
  onEvent: (eventType, data) => router.handleEvent(eventType, data),
});

logger.info('musebridge.starting', {
  sandbox: config.qq.sandbox,
  groupChatEnabled: config.qq.enableGroupChat,
  typingEnabled: config.qq.enableTypingIndicator,
  imageInputEnabled: config.qq.enableImageInput,
  waitSeconds: config.muse.waitSeconds,
});

function shutdown(signal) {
  logger.info('musebridge.stopping', { signal });
  gateway.stop();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

gateway.start().catch((err) => {
  logger.error('musebridge.fatal', { error: err.message });
  process.exit(1);
});
