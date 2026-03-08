/**
 * Token Counter — Estimativa de tokens para evitar estouro de contexto
 * 
 * Estratégias de contagem heurística:
 * 1. Rápida: chars / 4 (inglês/código) ou chars / 2.5 (multi-idioma)
 */

/**
 * Conta tokens estimados de um array de messages.
 * @param {Array<{role: string, content: any}>} messages
 * @returns {{ tokens: number, chars: number, bytes: number }}
 */
export function countTokens(messages) {
    let totalChars = 0;
    let totalBytes = 0;

    for (const msg of (messages || [])) {
        const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || '');
        totalChars += content.length;
        totalBytes += Buffer.byteLength(content, 'utf8');
        // Overhead por mensagem (role, separadores)
        totalChars += (msg.role?.length || 0) + 4;
    }

    // Heurística: código (ASCII-heavy) ≈ chars/4, multi-idioma ≈ chars/2.5
    const asciiRatio = countAsciiRatio(messages || []);
    const divisor = asciiRatio > 0.8 ? 4 : 2.5;
    const tokens = Math.ceil(totalChars / divisor);

    return { tokens, chars: totalChars, bytes: totalBytes };
}

/**
 * Calcula a proporção de caracteres ASCII nas mensagens.
 */
function countAsciiRatio(messages) {
    let ascii = 0, total = 0;
    for (const msg of messages) {
        const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || '');
        for (const ch of content) {
            total++;
            if (ch.charCodeAt(0) < 128) ascii++;
        }
    }
    return total > 0 ? ascii / total : 0.5;
}

/**
 * Determina a tier de contexto necessária baseada nos tokens previstos.
 * @param {number} tokens
 * @returns {'small' | 'medium' | 'large'}
 */
export function getContextTier(tokens) {
    if (tokens < 4000) return 'small';
    if (tokens < 32000) return 'medium';
    return 'large';
}
