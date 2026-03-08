/**
 * ProxyHub — Centralized configuration
 * Loads .env from proxyhub root directory
 */

import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(PACKAGE_ROOT, '.env') });

/**
 * Parse MODEL_ROUTES env var into a Map of prefix → provider.
 * Format: "glm-:zai,qwen:alibaba,openai/:openrouter"
 */
function parseModelRoutes(val) {
    const routes = new Map();
    if (!val || typeof val !== 'string') return routes;
    for (const pair of val.split(',')) {
        const sep = pair.lastIndexOf(':');
        if (sep <= 0) continue;
        const prefix = pair.substring(0, sep).trim();
        const provider = pair.substring(sep + 1).trim();
        if (prefix && provider) routes.set(prefix, provider);
    }
    return routes;
}

export const CONFIG = {
    server: {
        port: parseInt(process.env.PROXYHUB_PORT || '4141', 10),
        host: process.env.PROXYHUB_HOST || '0.0.0.0',
    },

    auth: {
        enabled: process.env.PROXYHUB_AUTH_ENABLED === 'true',
        masterKey: process.env.PROXYHUB_MASTER_KEY || '',
        apiKeysFile: process.env.PROXYHUB_APIKEYS_FILE || './apikeys.json',
        reloadInterval: parseInt(process.env.PROXYHUB_APIKEYS_RELOAD_INTERVAL || '30000', 10),
    },

    logging: {
        level: process.env.PROXYHUB_LOG_LEVEL || 'info',
        dir: path.resolve(PACKAGE_ROOT, process.env.PROXYHUB_LOG_DIR || './logs'),
    },

    zai: {
        apiKey: process.env.ZAI_API_KEY || '',
        baseUrl: process.env.ZAI_BASE_URL || 'https://api.z.ai/api/coding/paas/v4',
        timeout: parseInt(process.env.ZAI_TIMEOUT || '600000', 10),
        queueDelay: parseInt(process.env.ZAI_QUEUE_DELAY || '1000', 10),
    },

    alibaba: {
        apiKey: process.env.ALIBABA_API_KEY || '',
        baseUrl: process.env.ALIBABA_BASE_URL || 'https://coding-intl.dashscope.aliyuncs.com/v1',
        timeout: parseInt(process.env.ALIBABA_TIMEOUT || '600000', 10),
        queueDelay: parseInt(process.env.ALIBABA_QUEUE_DELAY || '1000', 10),
    },

    openrouter: {
        apiKey: process.env.OPENROUTER_API_KEY || '',
        baseUrl: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
        timeout: parseInt(process.env.OPENROUTER_TIMEOUT || '600000', 10),
        queueDelay: parseInt(process.env.OPENROUTER_QUEUE_DELAY || '1000', 10),
        siteUrl: process.env.OPENROUTER_SITE_URL || '',
        siteTitle: process.env.OPENROUTER_SITE_TITLE || 'ProxyHub',
    },

    ollama: {
        apiKey: process.env.OLLAMA_API_KEY || '',
        baseUrl: process.env.OLLAMA_BASE_URL || 'https://ollama.com',
        timeout: parseInt(process.env.OLLAMA_TIMEOUT || '240000', 10),
        queueDelay: parseInt(process.env.OLLAMA_QUEUE_DELAY || '2000', 10),
    },

    /** Map of model prefix → provider name */
    modelRoutes: parseModelRoutes(
        process.env.MODEL_ROUTES || 'glm-:zai,qwen:alibaba,MiniMax:alibaba,openai/:openrouter,gpt-oss:ollama'
    ),

    defaultProvider: process.env.DEFAULT_PROVIDER || 'ollama',

    /** Context Compressor Settings */
    compressContextEnabled: process.env.COMPRESS_CONTEXT_ENABLED === 'true',
    compressContextMaxMessages: parseInt(process.env.COMPRESS_CONTEXT_MAX_MESSAGES || '20', 10),
    /** Tool Call Fix Settings */
    toolCallFixEnabled: process.env.TOOL_CALL_FIX_ENABLED !== 'false', // Default true
};

export default CONFIG;
