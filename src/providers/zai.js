/**
 * Z.ai Provider Proxy
 * Forwards requests to Z.ai API with queue management
 */

import axios from 'axios';
import PQueue from 'p-queue';
import { CONFIG } from '../config.js';
import { logger } from '../logger.js';

const cfg = CONFIG.zai;

const queue = new PQueue({
    concurrency: 1,
    interval: cfg.queueDelay,
    intervalCap: 1,
});

/**
 * Enqueue a chat completion request to Z.ai.
 * @param {Object} body - OpenAI-compatible request body
 * @param {Object} [options] - { stream: boolean }
 * @returns {Promise<import('axios').AxiosResponse>}
 */
export function enqueue(body, options = {}) {
    return queue.add(() => forward(body, options));
}

async function forward(body, options = {}) {
    const url = `${cfg.baseUrl}/chat/completions`;
    const headers = {
        'Authorization': `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
    };

    logger.debug({ provider: 'zai', model: body.model, stream: body.stream }, 'Forwarding to Z.ai');

    return axios.post(url, body, {
        headers,
        timeout: cfg.timeout,
        responseType: body.stream ? 'stream' : 'json',
    });
}

export const name = 'zai';
export const pending = () => queue.size + queue.pending;
