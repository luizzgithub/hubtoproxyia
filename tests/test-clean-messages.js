
import assert from 'node:assert';
import test from 'node:test';

// Mock messages to remove (copied from server.js for testing)
const MOCK_MESSAGES_TO_REMOVE = [
    "⏳ *Validando ferramentas solicitadas de forma segura...*",
    "⏳ *Validando ferramentas (",
    "⚠️ *Detectado erro na chamada de ferramenta. Tentando corrigir (Auto-Retry)...*",
    "🧠 *Analisando o contexto da ferramenta...*",
    "⚙️ *Processando dados recebidos...*",
    "📡 *Aguardando resposta do modelo...*"
];

// Limpa esses textos das mensagens (history) que vieram da IDE
function cleanMockMessagesFromHistory(messages) {
    if (!Array.isArray(messages)) return messages;
    return messages.map(msg => {
        if (msg.role === 'assistant' && typeof msg.content === 'string') {
            let cleanedContent = msg.content;

            // 1. Remove primeiro as mensagens dinâmicas (mais específicas)
            // ⏳ *Validando ferramentas (tool1, tool2)...*
            cleanedContent = cleanedContent.replace(/⏳ \*Validando ferramentas \([^)]+\)\.\.\.\*(\n\n)?/g, '');

            // 2. Remove as mensagens fixas
            MOCK_MESSAGES_TO_REMOVE.forEach(mockMsg => {
                if (!mockMsg.endsWith('(')) {
                    cleanedContent = cleanedContent.split(mockMsg + '\n\n').join('');
                    cleanedContent = cleanedContent.split(mockMsg).join('');
                }
            });

            return { ...msg, content: cleanedContent.trim() };
        }
        return msg;
    });
}

test('cleanMockMessagesFromHistory validation', () => {
    const messages = [
        { role: 'user', content: 'Hello' },
        {
            role: 'assistant',
            content: '⏳ *Validando ferramentas (read_file, grep_search)...*\n\n🧠 *Analisando o contexto da ferramenta...*\n\nActual response content'
        },
        {
            role: 'assistant',
            content: '⏳ *Validando ferramentas solicitadas de forma segura...*\n\nActual response 2'
        },
        {
            role: 'assistant',
            content: '⚠️ *Detectado erro na chamada de ferramenta. Tentando corrigir (Auto-Retry)...*\n\nFixed response'
        }
    ];

    const cleaned = cleanMockMessagesFromHistory(messages);

    assert.strictEqual(cleaned[0].content, 'Hello');
    assert.strictEqual(cleaned[1].content, 'Actual response content');
    assert.strictEqual(cleaned[2].content, 'Actual response 2');
    assert.strictEqual(cleaned[3].content, 'Fixed response');
});
