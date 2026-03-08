/**
 * ProxyHub — Model Router
 * Resolves model name → provider using prefix-match table from config.
 */

import * as zai from './providers/zai.js';
import * as dashscope from './providers/dashscope.js';
import * as openrouter from './providers/openrouter.js';
import * as ollama from './providers/ollama.js';
import { CONFIG } from './config.js';
import { logger } from './logger.js';

/** Provider registry keyed by name */
const providers = {
    zai,
    alibaba: dashscope,
    openrouter,
    ollama,
};

/**
 * Resolve a model name to its provider module.
 * Matches against MODEL_ROUTES prefixes; if none match, uses DEFAULT_PROVIDER.
 *
 * @param {string} model - Model name from the request
 * @param {string} [tier='small'] - Context tier (small, medium, large)
 * @returns {{ provider: Object, providerName: string, isAuto?: boolean, chain?: Array<{provider: Object, providerName: string, model: string}> }}
 */
export function resolveProvider(model, tier = 'small') {
    if (!model) {
        return { provider: providers[CONFIG.defaultProvider], providerName: CONFIG.defaultProvider };
    }

    const lowerModel = model.toLowerCase();

    // Check for AUTO model
    if (lowerModel === 'auto') {
        return { isAuto: true, chain: getAutoChain(tier) };
    }

    // Check each prefix in the routing table
    for (const [prefix, providerName] of CONFIG.modelRoutes) {
        if (lowerModel.startsWith(prefix.toLowerCase())) {
            const provider = providers[providerName];
            if (provider) {
                logger.debug({ model, prefix, provider: providerName }, 'Route matched');
                return { provider, providerName };
            }
        }
    }

    // Fallback to default provider
    const fallbackName = CONFIG.defaultProvider;
    logger.debug({ model, provider: fallbackName }, 'No route matched, using default');
    return { provider: providers[fallbackName], providerName: fallbackName };
}

/**
 * Get status of all provider queues.
 * @returns {Object} Map of provider name → pending count
 */
export function getQueueStatus() {
    const status = {};
    for (const [name, prov] of Object.entries(providers)) {
        status[name] = { pending: prov.pending() };
    }
    return status;
}

/**
 * Get the AUTO fallback chain based on context tier.
 * @param {string} [tier='small']
 * @returns {Array<{provider: Object, providerName: string, model: string}>}
 */
export function getAutoChain(tier = 'small') {
    const chains = {
        small: [
            // Prompts pequenos: modelos rápidos e baratos
            { provider: providers.alibaba, providerName: 'alibaba', model: 'qwen3-coder-next' },
            { provider: providers.ollama, providerName: 'alibaba', model: 'qwen3.5' },
        ],
        medium: [
            // Prompts médios: modelos fortes
            { provider: providers.zai, providerName: 'zai', model: 'glm-4.7' },
            { provider: providers.zai, providerName: 'zai', model: 'glm-5' },
            { provider: providers.alibaba, providerName: 'alibaba', model: 'qwen3.5-plus' },
        ],
        large: [
            // Prompts grandes: modelos com janela de contexto grande
            { provider: providers.alibaba, providerName: 'alibaba', model: 'qwen3.5-plus' }, // 128K
            { provider: providers.zai, providerName: 'zai', model: 'glm-5' },
        ],
    };

    return chains[tier] || chains.small;
}

/**
 * List all configured model routes.
 * @returns {Array<{ prefix: string, provider: string }>}
 */
export function getModelRoutes() {
    const routes = [];
    for (const [prefix, provider] of CONFIG.modelRoutes) {
        routes.push({ prefix, provider });
    }
    routes.push({ prefix: '*', provider: CONFIG.defaultProvider });
    return routes;
}
