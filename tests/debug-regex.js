
const content = '⏳ *Validando ferramentas (read_file, grep_search)...*\n\n🧠 *Analisando o contexto da ferramenta...*\n\nActual response content';
const MOCK_MESSAGES_TO_REMOVE = [
    "⏳ *Validando ferramentas solicitadas de forma segura...*",
    "⏳ *Validando ferramentas (",
    "⚠️ *Detectado erro na chamada de ferramenta. Tentando corrigir (Auto-Retry)...*",
    "🧠 *Analisando o contexto da ferramenta...*",
    "⚙️ *Processando dados recebidos...*",
    "📡 *Aguardando resposta do modelo...*"
];

let cleaned = content;
MOCK_MESSAGES_TO_REMOVE.forEach(mockMsg => {
    cleaned = cleaned.split(mockMsg).join('');
});

console.log('--- After split ---');
console.log(JSON.stringify(cleaned));

// Regexp more robustly escaping
const regex1 = /⏳ \*Validando ferramentas \([^)]+\)\.\.\.\*(\n\n)?/g;
cleaned = cleaned.replace(regex1, '');

console.log('--- After regex1 ---');
console.log(JSON.stringify(cleaned));

const final = cleaned.trim();
console.log('--- Final ---');
console.log(JSON.stringify(final));
