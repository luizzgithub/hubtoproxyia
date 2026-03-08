/**
 * Alibaba DashScope Provider Proxy
 * Forwards requests to DashScope OpenAI-compatible endpoint
 */

import axios from 'axios';
import PQueue from 'p-queue';
import { CONFIG } from '../config.js';
import { logger } from '../logger.js';

const cfg = CONFIG.alibaba;

const queue = new PQueue({
    concurrency: 1,
    interval: cfg.queueDelay,
    intervalCap: 1,
});

/**
 * Enqueue a chat completion request to DashScope.
 * @param {Object} body - OpenAI-compatible request body
 * @param {Object} [options]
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

    logger.debug({ provider: 'alibaba', model: body.model, stream: body.stream }, 'Forwarding to DashScope');

    return axios.post(url, body, {
        headers,
        timeout: cfg.timeout,
        responseType: body.stream ? 'stream' : 'json',
    });
}

export const name = 'alibaba';
export const pending = () => queue.size + queue.pending;
