const Database = require('better-sqlite3');
const path = require('path');

// Cria ou abre o arquivo do banco de dados
const dbPath = path.resolve(__dirname, 'chatbot_multi.db');
const db = new Database(dbPath); // { verbose: console.log } para debugar

db.pragma('journal_mode = WAL');

console.log(`📦 Banco de dados Multi-Contas conectado: ${dbPath}`);

const initDb = () => {
    // 1. Tabela de USUÁRIOS DO SISTEMA (Donos dos Bots/Unidades)
    db.exec(`
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            username TEXT UNIQUE NOT NULL,
            password TEXT NOT NULL, -- Lembre-se de usar hash (bcrypt) na aplicação real
            unit_name TEXT,         -- Ex: "Filial Centro", "Vendas"
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
    `);

    // 2. Tabela de INSTÂNCIAS WHATSAPP (As conexões)
    // Permite conectar várias contas. Cada uma tem um 'session_name' único.
    db.exec(`
        CREATE TABLE IF NOT EXISTS whatsapp_instances (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER,          -- Quem é o dono desta conexão
            name TEXT NOT NULL,       -- Nome amigável (Ex: "Zap Vendas 01")
            session_name TEXT UNIQUE, -- ID interno da pasta de sessão (Ex: "auth_vendas_01")
            status TEXT DEFAULT 'disconnected', -- disconnected, connecting, connected
            qrcode TEXT,              -- O código QR ou Pairing Code atual (para exibir no front)
            FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
        );
    `);

    // 3. Tabela de FLUXOS (Agora vinculados a um Usuário/Unidade)
    // Cada unidade pode ter seus próprios fluxos.
    db.exec(`
        CREATE TABLE IF NOT EXISTS flows (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER,             -- Fluxo pertence a qual usuário?
            name TEXT NOT NULL,
            keyword TEXT,                -- Palavra gatilho global
            nodes_json TEXT NOT NULL,
            is_active BOOLEAN DEFAULT 1,
            FOREIGN KEY(user_id) REFERENCES users(id)
        );
    `);

    // 4. Tabela de CONTATOS (Clientes)
    // Agora precisamos do 'instance_id' para saber com QUAL número da empresa ele está falando.
    db.exec(`
        CREATE TABLE IF NOT EXISTS contacts (
            phone TEXT NOT NULL,         -- Número do cliente
            instance_id INTEGER NOT NULL, -- Com qual dos nossos números ele está falando?
            current_flow_id INTEGER,
            current_node_id TEXT,
            variables_json TEXT DEFAULT '{}',
            last_interaction DATETIME DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (phone, instance_id), -- Um cliente pode falar com 2 bots diferentes nossos sem misturar os fluxos
            FOREIGN KEY(instance_id) REFERENCES whatsapp_instances(id),
            FOREIGN KEY(current_flow_id) REFERENCES flows(id)
        );
    `);

    // 5. Tabela de SESSÕES DE AUTH (Opcional - Para salvar credenciais no Banco)
    // O Baileys usa muitos arquivos pequenos. O ideal é usar sistema de arquivos, 
    // mas se quiser salvar no banco, criamos uma tabela Key-Value.
    db.exec(`
        CREATE TABLE IF NOT EXISTS auth_sessions (
            session_id TEXT NOT NULL, -- Nome da sessão (ex: auth_vendas_01)
            creds_key TEXT NOT NULL,  -- Nome do arquivo/chave (ex: creds.json)
            value TEXT NOT NULL,      -- Conteúdo JSON das credenciais
            PRIMARY KEY (session_id, creds_key)
        );
    `);

    console.log("✅ Tabelas Criadas: Users, Instances, Flows, Contacts, AuthSessions.");
};

initDb();

// --- FUNÇÕES HELPER ATUALIZADAS ---

// Criar novo usuário (Dono da Unidade)
const createUser = (name, username, password, unit) => {
    try {
        const stmt = db.prepare('INSERT INTO users (name, username, password, unit_name) VALUES (?, ?, ?, ?)');
        return stmt.run(name, username, password, unit);
    } catch (e) {
        console.error("Erro ao criar usuário:", e.message);
        return null;
    }
};

// Criar nova Instância (Conexão WhatsApp)
const createInstance = (userId, name, sessionName) => {
    try {
        const stmt = db.prepare('INSERT INTO whatsapp_instances (user_id, name, session_name) VALUES (?, ?, ?)');
        return stmt.run(userId, name, sessionName);
    } catch (e) {
        return null;
    }
};

// Buscar ou Criar Contato (Agora considerando a Instância)
const getContact = (phone, instanceId) => {
    let contact = db.prepare('SELECT * FROM contacts WHERE phone = ? AND instance_id = ?').get(phone, instanceId);
    if (!contact) {
        db.prepare('INSERT INTO contacts (phone, instance_id, variables_json) VALUES (?, ?, ?)')
          .run(phone, instanceId, '{}');
        return { phone, instance_id: instanceId, current_node_id: null, variables_json: '{}' };
    }
    return contact;
};

// Atualizar Status da Conexão (Para o Frontend saber se está online)
const updateInstanceStatus = (sessionName, status, qrcode = null) => {
    const stmt = db.prepare('UPDATE whatsapp_instances SET status = ?, qrcode = ? WHERE session_name = ?');
    stmt.run(status, qrcode, sessionName);
};

module.exports = {
    db,
    createUser,
    createInstance,
    getContact,
    updateInstanceStatus
};