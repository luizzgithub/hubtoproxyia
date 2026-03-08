/**
 * Ollama Provider Proxy (Fallback)
 * Forwards requests to Ollama-compatible endpoint
 */

import axios from 'axios';
import PQueue from 'p-queue';
import { CONFIG } from '../config.js';
import { logger } from '../logger.js';

const cfg = CONFIG.ollama;

const queue = new PQueue({
    concurrency: 1,
    interval: cfg.queueDelay,
    intervalCap: 1,
});

/**
 * Enqueue a chat completion request to Ollama.
 * @param {Object} body - OpenAI-compatible request body
 * @param {Object} [options]
 * @returns {Promise<import('axios').AxiosResponse>}
 */
export function enqueue(body, options = {}) {
    return queue.add(() => forward(body, options));
}

async function forward(body, options = {}) {
    // Ollama cloud uses /v1/chat/completions (OpenAI-compatible)
    const url = `${cfg.baseUrl}/v1/chat/completions`;
    const headers = {
        'Content-Type': 'application/json',
    };
    if (cfg.apiKey) {
        headers['Authorization'] = `Bearer ${cfg.apiKey}`;
    }

    logger.debug({ provider: 'ollama', model: body.model, stream: body.stream }, 'Forwarding to Ollama');

    return axios.post(url, body, {
        headers,
        timeout: cfg.timeout,
        responseType: body.stream ? 'stream' : 'json',
    });
}

export const name = 'ollama';
export const pending = () => queue.size + queue.pending;
