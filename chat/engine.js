const { db, getContact, updateContactState, saveVariable, getFlowById } = require('./database');
const { sessions } = require('./manager'); 
const axios = require('axios');

// --- UTILITÁRIOS ---

const replaceVariables = (text, variables) => {
    if (!text) return "";
    return text.replace(/{{(.*?)}}/g, (_, key) => {
        return variables[key.trim()] || ""; 
    });
};

const checkTimeCondition = (start, end) => {
    const now = new Date();
    // now.setHours(now.getHours() - 3); // Descomente para servidor UTC rodando para BR
    const currentMinutes = now.getHours() * 60 + now.getMinutes();
    
    const [startH, startM] = start.split(':').map(Number);
    const [endH, endM] = end.split(':').map(Number);
    
    const startTotal = startH * 60 + startM;
    const endTotal = endH * 60 + endM;

    return currentMinutes >= startTotal && currentMinutes <= endTotal;
};

// --- CORE DO MOTOR ---

const executeNode = async (instanceId, phone, flow, nodeId) => {
    const sessionName = db.prepare('SELECT session_name FROM whatsapp_instances WHERE id = ?').get(instanceId)?.session_name;
    const sock = sessions.get(sessionName);

    if (!sock || !nodeId) return;

    const node = flow.nodes[nodeId];
    if (!node) return;

    const contact = getContact(phone, instanceId);
    const variables = JSON.parse(contact.variables_json || '{}');

    console.log(`⚡ Executando Nó [${node.type}] para ${phone}`);

    try {
        // Delay (Simulando digitação)
        if (node.delay) {
            await sock.sendPresenceUpdate('composing', phone);
            await new Promise(r => setTimeout(r, node.delay || 1000));
        }

        switch (node.type) {
            
            // 1. MENSAGEM DE TEXTO
            case 'message':
                const text = replaceVariables(node.content.text, variables);
                await sock.sendMessage(phone, { text: text });
                await executeNode(instanceId, phone, flow, node.next);
                break;

            // 2. MÍDIA (Imagem, Vídeo, Áudio)
            case 'media':
                const mediaType = node.content.type; // 'image', 'video' ou 'audio'
                const mediaUrl = node.content.url; 
                const caption = replaceVariables(node.content.caption || '', variables);
                
                await sock.sendMessage(phone, { 
                    [mediaType]: { url: mediaUrl },
                    caption: caption,
                    mimetype: mediaType === 'audio' ? 'audio/mp4' : undefined,
                    ptt: mediaType === 'audio' // Audio como nota de voz (PTT)
                });
                await executeNode(instanceId, phone, flow, node.next);
                break;

            // 3. BOTÕES (Interativo)
            case 'buttons':
                const btnText = replaceVariables(node.content.text || "Escolha:", variables);
                const buttons = node.content.buttons.map(b => ({
                    buttonId: b.id, 
                    buttonText: { displayText: b.text }, 
                    type: 1 
                }));

                const buttonMessage = {
                    text: btnText,
                    footer: node.content.footer || "",
                    buttons: buttons,
                    headerType: 1
                };

                await sock.sendMessage(phone, buttonMessage);
                updateContactState(phone, instanceId, flow.id, nodeId); // Para e espera clique
                break;

            // 4. INPUT (Pergunta Aberta)
            case 'input':
                updateContactState(phone, instanceId, flow.id, nodeId); // Para e espera texto
                break;

            // 5. HORÁRIO
            case 'condition_time':
                const isOpen = checkTimeCondition(node.config.start, node.config.end);
                const nextNodeTime = isOpen ? node.true_next : node.false_next;
                await executeNode(instanceId, phone, flow, nextNodeTime);
                break;

            // 6. WEBHOOK / API
            case 'webhook':
                try {
                    const config = node.config;
                    console.log(`📡 Chamando API: ${config.url}`);
                    const response = await axios({
                        method: config.method || 'GET',
                        url: config.url,
                        data: config.method === 'POST' ? variables : null,
                        timeout: 10000
                    });

                    if (config.save_response_to) {
                        const valueToSave = typeof response.data === 'object' ? JSON.stringify(response.data) : response.data;
                        saveVariable(phone, instanceId, config.save_response_to, valueToSave);
                    }
                } catch (err) {
                    console.error("Erro no Webhook:", err.message);
                }
                await executeNode(instanceId, phone, flow, node.next);
                break;

            // 7. TRANSFERÊNCIA DE FLUXO
            case 'transfer_flow':
                const targetFlowId = node.target_flow_id;
                const newFlowData = getFlowById(targetFlowId);
                
                if (newFlowData) {
                    console.log(`🔀 Transferindo para fluxo ID: ${targetFlowId}`);
                    const newFlowJson = JSON.parse(newFlowData.nodes_json);
                    updateContactState(phone, instanceId, targetFlowId, newFlowJson.start_node);
                    await executeNode(instanceId, phone, newFlowJson, newFlowJson.start_node);
                }
                break;
            
            // 8. FIM
            case 'end':
                console.log("Fluxo finalizado.");
                updateContactState(phone, instanceId, null, null);
                break;

            default:
                console.log(`Tipo de bloco desconhecido: ${node.type}`);
        }

    } catch (error) {
        console.error(`Erro fatal executando nó ${nodeId}:`, error);
    }
};


// --- PROCESSAMENTO DE RESPOSTAS ---

const processMessage = async (msgRaw, instanceId) => {
    const phone = msgRaw.key.remoteJid;
    
    // --- LÓGICA DE EXTRAÇÃO DE CONTEÚDO ---
    let messageContent = "";
    let isButtonReply = false;
    let selectedButtonId = "";

    const msg = msgRaw.message;

    if (msg.conversation) {
        messageContent = msg.conversation;
    } else if (msg.extendedTextMessage) {
        messageContent = msg.extendedTextMessage.text;
    } else if (msg.buttonsResponseMessage) {
        isButtonReply = true;
        selectedButtonId = msg.buttonsResponseMessage.selectedButtonId;
        messageContent = msg.buttonsResponseMessage.selectedDisplayText;
    } else if (msg.listResponseMessage) {
        isButtonReply = true;
        selectedButtonId = msg.listResponseMessage.singleSelectReply.selectedRowId;
        messageContent = msg.listResponseMessage.title;
    } else if (msg.imageMessage) {
        messageContent = msg.imageMessage.caption || "[Imagem]";
    }

    // Ignora mensagens vazias ou de sistema
    if (!messageContent && !selectedButtonId) return; 

    // 1. Busca estado atual do contato
    const contact = getContact(phone, instanceId);

    // 2. Se o usuário já está dentro de um fluxo ativo
    if (contact.current_flow_id && contact.current_node_id) {
        const flowRow = getFlowById(contact.current_flow_id);
        
        if (flowRow) {
            const flowJson = JSON.parse(flowRow.nodes_json);
            const currentNode = flowJson.nodes[contact.current_node_id];

            if (currentNode) {
                // A. Resposta de BOTÃO
                if (currentNode.type === 'buttons' && isButtonReply) {
                    // Verifica para onde o botão leva (Rotas)
                    const nextNodeId = currentNode.routes ? currentNode.routes[selectedButtonId] : currentNode.next;
                    
                    if (nextNodeId) {
                        await executeNode(instanceId, phone, flowJson, nextNodeId);
                        return;
                    }
                }

                // B. Resposta de TEXTO (Input)
                else if (currentNode.type === 'input') {
                    if (currentNode.variable) {
                        saveVariable(phone, instanceId, currentNode.variable, messageContent);
                    }
                    await executeNode(instanceId, phone, flowJson, currentNode.next);
                    return;
                }
            }
        }
    }

    // 3. Verifica se é uma Palavra-Chave (Gatilho específico)
    const keywordFlow = db.prepare('SELECT * FROM flows WHERE keyword = ? AND is_active = 1').get(messageContent.trim().toLowerCase());
    
    if (keywordFlow) {
        console.log(`🎯 Gatilho encontrado: ${keywordFlow.keyword}`);
        const flowJson = JSON.parse(keywordFlow.nodes_json);
        updateContactState(phone, instanceId, keywordFlow.id, flowJson.start_node);
        await executeNode(instanceId, phone, flowJson, flowJson.start_node);
        return;
    }

    // 4. CAPTURA QUALQUER CONVERSA (Catch-All / Default)
    // Se o usuário falou algo, não estava em fluxo e não é palavra chave, manda pro fluxo padrão "default"
    const defaultFlow = db.prepare('SELECT * FROM flows WHERE keyword = "default" AND is_active = 1').get();
    
    if (defaultFlow) {
        console.log(`🛟 Iniciando fluxo padrão (Catch-All) para: ${phone}`);
        const flowJson = JSON.parse(defaultFlow.nodes_json);
        updateContactState(phone, instanceId, defaultFlow.id, flowJson.start_node);
        await executeNode(instanceId, phone, flowJson, flowJson.start_node);
    } else {
        console.log("⚠️ Nenhuma ação definida para esta mensagem.");
    }
};

module.exports = { processMessage };