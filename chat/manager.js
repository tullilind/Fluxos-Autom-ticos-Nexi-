const { makeWASocket, useMultiFileAuthState, DisconnectReason, delay } = require('@whiskeysockets/baileys');
const pino = require('pino'); // Logger rápido
const fs = require('fs');
const { db, updateInstanceStatus, getContact } = require('./database');

// Mapa para guardar as conexões ativas em memória RAM
// Chave: session_name, Valor: Objeto Socket do Baileys
const sessions = new Map();

// Importaremos a Engine depois. Por enquanto, criamos um placeholder.
// const { processMessage } = require('./engine'); 
const processMessage = async (msg, instanceId) => { 
    console.log(`[Engine Simulada] Processando mensagem para instância ID: ${instanceId}`);
};

// --- FUNÇÃO PRINCIPAL: INICIAR UMA SESSÃO ---
const startSession = async (instanceData) => {
    const { id, session_name } = instanceData;
    const logger = pino({ level: 'silent' }); // Mude para 'info' para ver logs detalhados

    console.log(`🔄 Iniciando sessão: ${session_name} (ID: ${id})`);

    // Cria pasta de autenticação se não existir
    const authPath = `auth_sessions/${session_name}`;
    if (!fs.existsSync(authPath)) {
        fs.mkdirSync(authPath, { recursive: true });
    }

    const { state, saveCreds } = await useMultiFileAuthState(authPath);

    const sock = makeWASocket({
        auth: state,
        logger: logger,
        printQRInTerminal: true, // Vamos capturar o QR no evento, mas pode deixar true para debug
        browser: ["Sistema Flow", "Chrome", "1.0.0"],
        // Configurações para estabilidade
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 10000,
        syncFullHistory: false,
    });

    // Salva a sessão no mapa global
    sessions.set(session_name, sock);

    // --- EVENTOS DE CONEXÃO ---
    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            console.log(`📷 QR Code gerado para ${session_name}`);
            // Salva o QR no banco para o Frontend exibir
            updateInstanceStatus(session_name, 'qrcode', qr);
        }

        if (connection === 'close') {
            const shouldReconnect = (lastDisconnect.error)?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log(`❌ Conexão fechada para ${session_name}. Reconectando: ${shouldReconnect}`);
            
            updateInstanceStatus(session_name, 'disconnected');
            
            if (shouldReconnect) {
                await delay(3000); // Espera 3 seg
                startSession(instanceData); // Tenta de novo
            } else {
                console.log(`⛔ Sessão ${session_name} desconectada permanentemente (Logout).`);
                sessions.delete(session_name);
            }
        } else if (connection === 'open') {
            console.log(`✅ Conexão aberta para ${session_name}!`);
            updateInstanceStatus(session_name, 'connected');
        }
    });

    // Salvar credenciais sempre que atualizarem
    sock.ev.on('creds.update', saveCreds);

    // --- EVENTO DE MENSAGENS (Onde a mágica acontece) ---
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;

        for (const msg of messages) {
            if (!msg.message) continue;
            // Ignorar mensagens enviadas pelo próprio bot (opcional, dependendo da lógica)
            if (msg.key.fromMe) continue; 

            //console.log('📩 Nova mensagem recebida:', msg.key.remoteJid);
            
            // Aqui chamamos a Engine de Fluxo passando a mensagem e QUEM recebeu (instanceId)
            await processMessage(msg, id);
        }
    });
};

// --- FUNÇÃO: SOLICITAR PAIRING CODE (Método Novo) ---
// O frontend chamará esta função enviando o número do bot (ex: 551199999999)
const requestPairingCode = async (sessionName, phoneNumber) => {
    const sock = sessions.get(sessionName);
    if (!sock) {
        throw new Error(`Sessão ${sessionName} não iniciada.`);
    }

    if (!sock.authState.creds.registered) {
        // Tira caracteres não numéricos
        const cleanPhone = phoneNumber.replace(/[^0-9]/g, '');
        
        try {
            const code = await sock.requestPairingCode(cleanPhone);
            console.log(`🔢 Pairing Code para ${sessionName}: ${code}`);
            // Atualiza no banco para o frontend pegar
            updateInstanceStatus(sessionName, 'pairing_code', code);
            return code;
        } catch (error) {
            console.error("Erro ao pedir Pairing Code:", error);
            throw error;
        }
    } else {
        return "Already Registered";
    }
};

// --- INICIALIZAÇÃO ---
// Carrega todas as instâncias do banco ao ligar o sistema
const initAllSessions = () => {
    const instances = db.prepare('SELECT * FROM whatsapp_instances').all();
    if (instances.length === 0) {
        console.log("ℹ️ Nenhuma instância encontrada no banco.");
    }
    
    instances.forEach((instance) => {
        startSession(instance);
    });
};

// --- EXPORTAR ---
module.exports = {
    startSession,
    requestPairingCode,
    initAllSessions,
    sessions // Exportamos o mapa caso precise acessar o socket diretamente de outro lugar
};