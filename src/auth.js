/**
 * ProxyHub — Authentication Middleware
 *
 * Middleware para validar API keys no padrão OpenAI.
 * Header esperado: Authorization: Bearer <api-key>
 */

import { CONFIG } from './config.js';
import { validateApiKey as validateKey } from './apikeys.js';
import { logger } from './logger.js';

/**
 * Middleware para validar API key no padrão OpenAI
 * Header esperado: Authorization: Bearer <api-key>
 */
export function validateApiKey(req, res, next) {
    // Se autenticação não estiver habilitada, permite passagem
    if (!CONFIG.auth.enabled) {
        return next();
    }

    const authHeader = req.headers.authorization;

    // Verifica se o header de autorização está presente
    if (!authHeader) {
        logger.warn({ reqId: req._requestId }, 'Missing Authorization header');
        return res.status(401).json({
            error: {
                message: 'Missing Authorization header. Please provide a valid API key.',
                type: 'invalid_request_error',
                code: 'missing_api_key'
            }
        });
    }

    // Extrair a API key do formato "Bearer <api-key>"
    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer') {
        logger.warn({ reqId: req._requestId, header: authHeader }, 'Invalid Authorization header format');
        return res.status(401).json({
            error: {
                message: 'Invalid Authorization header format. Use: Authorization: Bearer <api-key>',
                type: 'invalid_request_error',
                code: 'invalid_auth_format'
            }
        });
    }

    const providedKey = parts[1];

    // Valida a API key
    const isValid = validateKey(providedKey);

    if (!isValid) {
        logger.warn({ reqId: req._requestId }, 'Invalid API key provided');
        return res.status(401).json({
            error: {
                message: 'Invalid API key provided.',
                type: 'invalid_request_error',
                code: 'invalid_api_key'
            }
        });
    }

    logger.debug({ reqId: req._requestId }, 'API key validated successfully');
    next();
}

/**
 * Middleware para validar master key (para operações administrativas)
 * Header esperado: Authorization: Bearer <master-key>
 */
export function validateMasterKey(req, res, next) {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
        logger.warn({ reqId: req._requestId }, 'Missing Authorization header for master key validation');
        return res.status(401).json({
            error: {
                message: 'Missing Authorization header.',
                type: 'invalid_request_error',
                code: 'missing_api_key'
            }
        });
    }

    const parts = authHeader.split(' ');
    if (parts.length !== 2 || parts[0] !== 'Bearer') {
        logger.warn({ reqId: req._requestId }, 'Invalid Authorization header format for master key');
        return res.status(401).json({
            error: {
                message: 'Invalid Authorization header format. Use: Authorization: Bearer <master-key>',
                type: 'invalid_request_error',
                code: 'invalid_auth_format'
            }
        });
    }

    const providedKey = parts[1];

    if (providedKey !== CONFIG.auth.masterKey) {
        logger.warn({ reqId: req._requestId }, 'Invalid master key provided');
        return res.status(401).json({
            error: {
                message: 'Invalid master key provided.',
                type: 'invalid_request_error',
                code: 'invalid_api_key'
            }
        });
    }

    logger.debug({ reqId: req._requestId }, 'Master key validated successfully');
    next();
}
