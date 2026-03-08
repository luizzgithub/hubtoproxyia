/**
 * OpenRouter Provider Proxy
 * Forwards requests to OpenRouter API with extra headers
 */

import axios from 'axios';
import PQueue from 'p-queue';
import { CONFIG } from '../config.js';
import { logger } from '../logger.js';

const cfg = CONFIG.openrouter;

const queue = new PQueue({
    concurrency: 1,
    interval: cfg.queueDelay,
    intervalCap: 1,
});

/**
 * Enqueue a chat completion request to OpenRouter.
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
    if (cfg.siteUrl) headers['HTTP-Referer'] = cfg.siteUrl;
    if (cfg.siteTitle) headers['X-Title'] = cfg.siteTitle;

    logger.debug({ provider: 'openrouter', model: body.model, stream: body.stream }, 'Forwarding to OpenRouter');

    return axios.post(url, body, {
        headers,
        timeout: cfg.timeout,
        responseType: body.stream ? 'stream' : 'json',
    });
}

export const name = 'openrouter';
export const pending = () => queue.size + queue.pending;
