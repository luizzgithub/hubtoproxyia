/**
 * ProxyHub — Logging system
 * - App logger via pino
 * - Request logger that writes JSONL to logs/ directory
 */

import fs from 'fs';
import path from 'path';
import pino from 'pino';
import { CONFIG } from './config.js';

// ─── App Logger ──────────────────────────────────────────────

export const logger = pino({
    level: CONFIG.logging.level,
    transport: {
        target: 'pino-pretty',
        options: {
            colorize: true,
            translateTime: 'SYS:HH:MM:ss.l',
            ignore: 'pid,hostname',
        },
    },
});

// ─── Request Logger (JSONL files) ────────────────────────────

// Utility to safely stringify objects with circular references
export function safeStringify(obj, indent = null) {
    const cache = new Set();
    return JSON.stringify(obj, (key, value) => {
        if (typeof value === 'object' && value !== null) {
            if (cache.has(value)) return '[Circular]';
            cache.add(value);
        }
        return value;
    }, indent);
}

class RequestLogger {
    constructor(logDir) {
        this.logDir = logDir;
        this._currentDate = null;
        this._stream = null;
        fs.mkdirSync(logDir, { recursive: true });
    }

    _ensureStream() {
        const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
        if (this._currentDate === today && this._stream) return;

        if (this._stream) {
            this._stream.end();
        }
        this._currentDate = today;
        const filePath = path.join(this.logDir, `requests-${today}.jsonl`);
        this._stream = fs.createWriteStream(filePath, { flags: 'a' });
    }

    /**
     * Log a completed request.
     * @param {Object} entry
     * @param {string} entry.model - Requested model
     * @param {string} entry.provider - Resolved provider
     * @param {number} entry.status - HTTP status code
     * @param {number} entry.latencyMs - Request duration in ms
     * @param {number} [entry.inputTokens] - Estimated input tokens
     * @param {number} [entry.inputChars] - Input characters
     * @param {string} [entry.contextTier] - Context size tier
     * @param {Object} [entry.usage] - Token usage from response
     * @param {string} [entry.error] - Error message if failed
     * @param {boolean} [entry.stream] - Whether request was streaming
     */
    log(entry) {
        this._ensureStream();
        const record = {
            timestamp: new Date().toISOString(),
            ...entry,
        };
        this._stream.write(safeStringify(record) + '\n');
    }

    close() {
        if (this._stream) {
            this._stream.end();
            this._stream = null;
        }
    }
}

export const requestLogger = new RequestLogger(CONFIG.logging.dir);
export const toolLogger = new RequestLogger(CONFIG.logging.dir); // Will dynamically write to specific JSONL path below if overridden

// Hack simple for custom prefix without duplicating class
const originalEnsureStream = toolLogger._ensureStream.bind(toolLogger);
toolLogger._ensureStream = function () {
    const today = new Date().toISOString().slice(0, 10);
    if (this._currentDate === today && this._stream) return;

    if (this._stream) this._stream.end();
    this._currentDate = today;
    const filePath = path.join(this.logDir, `tool-repairs-${today}.jsonl`);
    this._stream = fs.createWriteStream(filePath, { flags: 'a' });
};

export default logger;
