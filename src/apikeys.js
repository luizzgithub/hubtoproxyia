/**
 * ProxyHub — API Keys Manager
 *
 * Gerencia API keys armazenadas em arquivo JSON com recarregamento automático.
 * Suporta múltiplas keys no padrão OpenAI (prefixo sk-).
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CONFIG } from './config.js';
import { logger } from './logger.js';

const __dirname = path.dirname(fileURLToUrl(import.meta.url));

/**
 * Cache de API keys em memória
 */
let cachedApiKeys = new Set();
let lastLoadTime = 0;

/**
 * Carrega API keys do arquivo JSON
 * @returns {Set<string>} Set de API keys
 */
function loadApiKeysFromFile() {
    try {
        const filePath = path.resolve(process.cwd(), CONFIG.auth.apiKeysFile);
        const fileContent = fs.readFileSync(filePath, 'utf8');
        const data = JSON.parse(fileContent);

        if (!Array.isArray(data.apiKeys)) {
            logger.warn({ filePath }, 'Invalid apikeys.json format: apiKeys is not an array');
            return new Set();
        }

        // Validar formato das keys (opcionalmente exigir prefixo sk-)
        const validKeys = data.apiKeys.filter(key => {
            if (typeof key !== 'string' || key.trim() === '') {
                logger.warn({ key }, 'Invalid API key: empty or not a string');
                return false;
            }
            // Opcional: validar prefixo sk-
            if (!key.startsWith('sk-')) {
                logger.warn({ key }, 'API key does not start with sk- (OpenAI standard)');
            }
            return true;
        });

        const keysSet = new Set(validKeys);
        lastLoadTime = Date.now();

        logger.info({
            filePath,
            keysCount: keysSet.size,
        }, 'API keys loaded from file');

        return keysSet;
    } catch (error) {
        if (error.code === 'ENOENT') {
            logger.warn({ filePath: CONFIG.auth.apiKeysFile }, 'apikeys.json file not found, no API keys loaded');
        } else {
            logger.error({ error: error.message }, 'Failed to load apikeys.json');
        }
        return new Set();
    }
}

/**
 * Obtém as API keys (cache ou recarrega se necessário)
 * @returns {Set<string>} Set de API keys
 */
export function getApiKeys() {
    const now = Date.now();
    const timeSinceLastLoad = now - lastLoadTime;

    // Recarrega se passou o intervalo configurado ou se nunca carregou
    if (timeSinceLastLoad > CONFIG.auth.reloadInterval || lastLoadTime === 0) {
        cachedApiKeys = loadApiKeysFromFile();
    }

    return cachedApiKeys;
}

/**
 * Valida se uma API key está na lista de keys permitidas
 * @param {string} apiKey - API key para validar
 * @returns {boolean} True se a key for válida
 */
export function validateApiKey(apiKey) {
    const keys = getApiKeys();

    // Se autenticação não estiver habilitada ou não houver keys configuradas,
    // permite acesso (compatível com comportamento anterior)
    if (!CONFIG.auth.enabled || keys.size === 0) {
        return true;
    }

    return keys.has(apiKey);
}

/**
 * Força recarregamento das API keys do arquivo
 * Útil para testes ou quando você sabe que o arquivo foi modificado
 */
export function reloadApiKeys() {
    logger.info('Force reloading API keys from file');
    cachedApiKeys = loadApiKeysFromFile();
    return cachedApiKeys;
}

/**
 * Obtém estatísticas das API keys carregadas
 * @returns {Object} Estatísticas
 */
export function getApiKeyStats() {
    const keys = getApiKeys();
    return {
        keysCount: keys.size,
        lastLoadTime: new Date(lastLoadTime).toISOString(),
        authEnabled: CONFIG.auth.enabled,
        filePath: CONFIG.auth.apiKeysFile,
    };
}
