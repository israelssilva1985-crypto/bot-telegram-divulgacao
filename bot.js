import { Telegraf } from 'telegraf';
import cron from 'node-cron';
import { supabase } from './db.js';
import dotenv from 'dotenv';
import express from 'express';
import { createPixPayment, handleWebhook } from './mercadopago.js';

dotenv.config();

// ==========================================
// ⚙️ CONFIGURAÇÕES DE PERFORMANCE
// ==========================================
const CACHE_TTL_MS = 20 * 60 * 1000;     // Cache de grupos aprovados (20 minutos)
const ENVIO_LOTE_CONCORRENCIA = 8;       // 8 grupos em paralelo/seg por bot (~16 req/s, limite Telegram = 30 req/s)
const ENVIO_INTERVALO_LOTE_MS = 1050;    // Ritmo mínimo por lote para evitar 429
const ATUALIZADOR_LOTE_TOTAL = 1500;     // Quantos grupos renovar a cada 6h (ciclo completo sem fritar disco)
const ATUALIZADOR_CONCORRENCIA = 5;      // 5 consultas simultâneas no atualizador
const TAMANHO_LOTE_DB = 500;             // Tamanho máximo de cada escrita em lote no Supabase

const tokens = [
    process.env.BOT_TOKEN_1,
    process.env.BOT_TOKEN_2,
    process.env.BOT_TOKEN_3
].filter(Boolean);

export const bots = tokens.map(token => new Telegraf(token));

// Cache de usernames dos bots para evitar depender de botInfo antes da primeira mensagem
const botUsernamesCache = new Map();
async function getBotUsername(botInstancia, fallback = 'divulga_parceiros_OFC_bot') {
    if (botInstancia.botInfo?.username) {
        botUsernamesCache.set(botInstancia, botInstancia.botInfo.username);
        return botInstancia.botInfo.username;
    }
    if (botUsernamesCache.has(botInstancia)) {
        return botUsernamesCache.get(botInstancia);
    }
    try {
        const me = await botInstancia.telegram.getMe();
        if (me?.username) {
            botUsernamesCache.set(botInstancia, me.username);
            return me.username;
        }
    } catch (_) {}
    return fallback;
}

// ==========================================
// ⏳ UTILITÁRIOS (DELAY, CHUNKS E ERROS FATAIS)
// ==========================================
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function dividirEmBlocos(array, tamanho) {
    const blocos = [];
    for (let i = 0; i < array.length; i += tamanho) {
        blocos.push(array.slice(i, i + tamanho));
    }
    return blocos;
}

function isErroRemocaoPermanente(erroMsg = '') {
    const msg = erroMsg.toLowerCase();
    return (
        msg.includes('bot was blocked') ||
        msg.includes('kicked') ||
        msg.includes('chat not found') ||
        msg.includes('not a member') ||
        msg.includes('group chat was deactivated') ||
        msg.includes('bot is not a member') ||
        msg.includes('chat_write_forbidden') ||
        msg.includes('have no rights to send a message')
    );
}

// ==========================================
// 🧠 CACHE EM MEMÓRIA + PAGINAÇÃO POR CURSOR (KEYSET)
// ==========================================
let cacheGruposAprovados = {
    dados: null,
    expiraEm: 0
};

function invalidarCacheGrupos() {
    cacheGruposAprovados.dados = null;
    cacheGruposAprovados.expiraEm = 0;
}

async function buscarGruposAprovados(forcarAtualizacao = false) {
    const agora = Date.now();
    if (!forcarAtualizacao && cacheGruposAprovados.dados && agora < cacheGruposAprovados.expiraEm) {
        return cacheGruposAprovados.dados;
    }

    let todos = [];
    let ultimoId = null;
    const tamanhoPagina = 1000;

    while (true) {
        let query = supabase
            .from('groups')
            .select('id, telegram_chat_id, name, link, boost_tier, plan, member_count, bot_username')
            .eq('status', 'approved')
            .order('id', { ascending: true })
            .limit(tamanhoPagina);

        if (ultimoId !== null) {
            query = query.gt('id', ultimoId);
        }

        const { data, error } = await query;

        if (error) {
            console.error('❌ [ERRO] Falha ao buscar grupos aprovados:', error.message);
            break;
        }

        if (!data || data.length === 0) break;

        todos = todos.concat(data);
        ultimoId = data[data.length - 1].id;

        if (data.length < tamanhoPagina) break;
    }

    cacheGruposAprovados = {
        dados: todos,
        expiraEm: Date.now() + CACHE_TTL_MS
    };

    return todos;
}

// ==========================================
// 🎲 SORTEIO PARCIAL O(k) (SEM COPIAR ARRAY INTEIRO)
// ==========================================
function sortearItensRapido(lista, quantidade) {
    const n = lista.length;
    if (n === 0 || quantidade <= 0) return [];
    const k = Math.min(quantidade, n);

    if (k === n) return [...lista];

    const escolhidos = [];
    const trocas = new Map();

    for (let i = 0; i < k; i++) {
        const j = i + Math.floor(Math.random() * (n - i));
        const valJ = trocas.has(j) ? trocas.get(j) : lista[j];
        const valI = trocas.has(i) ? trocas.get(i) : lista[i];
        escolhidos.push(valJ);
        trocas.set(j, valI);
    }

    return escolhidos;
}

// ==========================================
// 🛡️ TRATADOR DE ERROS GLOBAL (SEGURO COM FK)
// ==========================================
bots.forEach((botInstancia, index) => {
    botInstancia.catch(async (err, ctx) => {
        const botName = ctx.botInfo ? ctx.botInfo.username : `Bot ${index + 1}`;
        const erroMsg = err.response ? err.response.description : err.message;

        if (erroMsg && isErroRemocaoPermanente(erroMsg)) {
            const chatId = err.on && err.on.payload ? err.on.payload.chat_id : null;
            if (chatId) {
                // Marca como 'removed' em vez de DELETE direto (evita erro de FK em payments/boost_history)
                const { error } = await supabase
                    .from('groups')
                    .update({ status: 'removed' })
                    .eq('telegram_chat_id', chatId.toString());

                if (error) {
                    console.error(`❌ Erro ao pausar o chat ${chatId}:`, error.message);
                } else {
                    invalidarCacheGrupos();
                    console.log(`🧹 [${botName}] Chat ${chatId} marcado como 'removed' para a faxina diária.`);
                }
            }
        } else {
            console.log(`❌ [ERRO GLOBAL] Falha no ${botName}:`, erroMsg);
        }
    });
});

// Memória para saber quem está tentando renomear um grupo
const renomeando = new Map();

// ==========================================
// 🧹 VARREDOR DE IMPULSOS EXPIRADOS (A cada hora)
// ==========================================
async function limparImpulsosExpirados() {
    console.log('🧹 [SISTEMA] Iniciando varredura de impulsos expirados...');
    const agora = new Date().toISOString();

    try {
        const { data, error } = await supabase
            .from('groups')
            .update({ boost_tier: 'none', boost_expires_at: null })
            .lt('boost_expires_at', agora)
            .neq('boost_tier', 'none')
            .select('id');

        if (error) {
            console.error('❌ [ERRO] Falha ao limpar impulsos no banco:', error.message);
            return;
        }

        if (data && data.length > 0) {
            invalidarCacheGrupos();
            console.log(`✅ [SUCESSO] Limpeza concluída! ${data.length} grupos perderam o VIP (tempo esgotado).`);
        } else {
            console.log('✅ [INFO] Tudo limpo. Nenhum impulso expirado no momento.');
        }
    } catch (err) {
        console.error('❌ [ERRO] Falha inesperada na varredura:', err);
    }
}

limparImpulsosExpirados();
cron.schedule('0 * * * *', limparImpulsosExpirados);

// ==========================================
// 🗑️ FAXINA DIÁRIA: REMOVER GRUPOS PAUSADOS (PAGINADO + EM BLOCOS)
// ==========================================
cron.schedule('0 0 * * *', async () => {
    console.log('🗑️ [SISTEMA] Iniciando faxina diária: Buscando grupos abandonados (removed/rejected)...');

    try {
        let totalDeletados = 0;

        while (true) {
            const { data: lote, error: fetchError } = await supabase
                .from('groups')
                .select('id')
                .in('status', ['removed', 'rejected'])
                .eq('boost_tier', 'none')
                .limit(TAMANHO_LOTE_DB);

            if (fetchError) {
                console.error('❌ [ERRO] Falha ao buscar grupos para faxina:', fetchError.message);
                break;
            }

            if (!lote || lote.length === 0) break;

            const ids = lote.map(g => g.id);

            await supabase.from('boost_history').delete().in('group_id', ids);
            await supabase.from('payments').delete().in('group_id', ids);

            const { error: deleteError } = await supabase.from('groups').delete().in('id', ids);

            if (deleteError) {
                console.error('❌ [ERRO] Falha no delete em lote:', deleteError.message);
                break;
            }

            totalDeletados += ids.length;
            if (lote.length < TAMANHO_LOTE_DB) break;
        }

        if (totalDeletados > 0) {
            invalidarCacheGrupos();
            console.log(`✅ [SUCESSO] Faxina concluída! ${totalDeletados} grupos deletados do banco.`);
        } else {
            console.log('✅ [INFO] Faxina concluída! Nenhum grupo apto para exclusão.');
        }
    } catch (err) {
        console.error('❌ [ERRO] Erro inesperado na faxina diária:', err);
    }
});

// ==========================================
// 👥 ATUALIZADOR DE MEMBROS E LINKS (FILA ROTATIVA + GRAVAÇÃO EM LOTE)
// ==========================================
let atualizandoMembros = false;

async function persistirLoteAtualizacao(registros) {
    if (registros.length === 0) return;

    const blocos = dividirEmBlocos(registros, TAMANHO_LOTE_DB);
    for (const bloco of blocos) {
        const { error } = await supabase.rpc('batch_update_groups', { payload: bloco });
        if (error) {
            console.error('⚠️ [AVISO] RPC batch_update_groups falhou (verifique se rodou o SQL):', error.message);
            // Fallback seguro caso o SQL ainda não tenha sido aplicado
            for (const item of bloco) {
                const updateFields = { last_checked_at: item.last_checked_at };
                if (item.member_count !== undefined) updateFields.member_count = item.member_count;
                if (item.link !== undefined) updateFields.link = item.link;
                if (item.bot_username !== undefined) updateFields.bot_username = item.bot_username;
                await supabase.from('groups').update(updateFields).eq('id', item.id);
            }
        }
    }
}

async function atualizarContagemMembros() {
    if (atualizandoMembros) {
        console.log('⚠️ [AVISO] Atualizador de membros já está em execução. Ignorando ciclo sobreposto.');
        return;
    }
    atualizandoMembros = true;
    console.log(`👥 [SISTEMA] Iniciando atualização rotativa (lote de até ${ATUALIZADOR_LOTE_TOTAL} grupos aprovados)...`);

    try {
        // Garante que os usernames dos bots estejam carregados
        const botsComNome = await Promise.all(
            bots.map(async (b, idx) => ({
                bot: b,
                username: await getBotUsername(b, `bot_${idx + 1}`)
            }))
        );

        // Busca apenas os grupos APROVADOS há mais tempo sem checagem
        const { data: grupos, error } = await supabase
            .from('groups')
            .select('id, telegram_chat_id, name, user_id, member_count, link, bot_username')
            .eq('status', 'approved')
            .order('last_checked_at', { ascending: true, nullsFirst: true })
            .limit(ATUALIZADOR_LOTE_TOTAL);

        if (error || !grupos || grupos.length === 0) {
            console.log('ℹ️ [INFO] Nenhum grupo aprovado pendente de atualização.');
            return;
        }

        const agoraIso = new Date().toISOString();
        const atualizacoesEmLote = [];
        const gruposSemAcesso = [];
        let alteradosNoBanco = 0;

        for (let i = 0; i < grupos.length; i += ATUALIZADOR_CONCORRENCIA) {
            const fatia = grupos.slice(i, i + ATUALIZADOR_CONCORRENCIA);
            const inicioFatia = Date.now();

            await Promise.all(fatia.map(async (grupo) => {
                // Tenta primeiro o bot já associado ao grupo para economizar chamadas de rede
                const ordemBots = grupo.bot_username
                    ? [
                        ...botsComNome.filter(b => b.username === grupo.bot_username),
                        ...botsComNome.filter(b => b.username !== grupo.bot_username)
                    ]
                    : botsComNome;

                let infoAtualizada = false;

                for (const { bot: botAtual, username: botUser } of ordemBots) {
                    try {
                        const [chatInfo, membros] = await Promise.all([
                            botAtual.telegram.getChat(grupo.telegram_chat_id),
                            botAtual.telegram.getChatMembersCount(grupo.telegram_chat_id)
                        ]);

                        let linkAtualizado = grupo.link || '';
                        if (chatInfo.username) {
                            linkAtualizado = `https://t.me/${chatInfo.username}`;
                        } else if (chatInfo.invite_link) {
                            linkAtualizado = chatInfo.invite_link;
                        } else if (!linkAtualizado || !linkAtualizado.startsWith('http')) {
                            linkAtualizado = await botAtual.telegram.exportChatInviteLink(grupo.telegram_chat_id);
                        }

                        // Só sobrescreve dados se houve mudança real (>5% nos membros, link novo ou bot descoberto)
                        const membrosAntigos = grupo.member_count || 0;
                        const diffMembros = Math.abs(membros - membrosAntigos);
                        const variacaoSignificativa =
                            (membrosAntigos === 0 && membros > 0) ||
                            (membrosAntigos > 0 && diffMembros / membrosAntigos >= 0.05) ||
                            diffMembros >= 25;

                        const linkMudou = linkAtualizado && linkAtualizado !== grupo.link;
                        const botMudou = botUser !== grupo.bot_username;

                        const registro = {
                            id: String(grupo.id),
                            last_checked_at: agoraIso
                        };

                        if (variacaoSignificativa) registro.member_count = membros;
                        if (linkMudou) registro.link = linkAtualizado;
                        if (botMudou) registro.bot_username = botUser;
                        if (variacaoSignificativa || linkMudou || botMudou) alteradosNoBanco++;

                        atualizacoesEmLote.push(registro);
                        infoAtualizada = true;
                        break;
                    } catch (_) {
                        continue;
                    }
                }

                if (!infoAtualizada) {
                    gruposSemAcesso.push(grupo);
                }
            }));

            const decorrido = Date.now() - inicioFatia;
            if (decorrido < 550) {
                await sleep(550 - decorrido);
            }
        }

        // Grava todas as atualizações em poucos lotes no Supabase
        await persistirLoteAtualizacao(atualizacoesEmLote);

        // Marca grupos sem acesso como 'removed' em lote e avisa os donos
        if (gruposSemAcesso.length > 0) {
            const idsSemAcesso = gruposSemAcesso.map(g => g.id);
            for (const blocoIds of dividirEmBlocos(idsSemAcesso, TAMANHO_LOTE_DB)) {
                await supabase
                    .from('groups')
                    .update({ status: 'removed', last_checked_at: agoraIso })
                    .in('id', blocoIds);
            }

            invalidarCacheGrupos();

            // Notifica os donos de forma controlada
            for (const grupo of gruposSemAcesso) {
                if (!grupo.user_id) continue;
                try {
                    const aviso = `⚠️ *Atenção!*\n\nNão consegui acessar os dados do seu grupo/canal *${grupo.name}* (provavelmente perdi as permissões de administrador ou o link expirou).\n\nPor conta disso, a divulgação do grupo foi **PAUSADA**.\n\nPara voltar à rotação de divulgação, adicione-me novamente como administrador com as permissões corretas!`;
                    await bots[0].telegram.sendMessage(grupo.user_id, aviso, { parse_mode: 'Markdown' });
                    await sleep(100);
                } catch (_) {}
            }
        }

        console.log(
            `✅ [SUCESSO] Ciclo concluído! Checados: ${grupos.length} | Alterados: ${alteradosNoBanco} | Pausados (sem acesso): ${gruposSemAcesso.length}.`
        );
    } catch (err) {
        console.error('❌ [ERRO] Erro inesperado ao atualizar membros:', err);
    } finally {
        atualizandoMembros = false;
    }
}

cron.schedule('0 */6 * * *', atualizarContagemMembros);

// ==========================================
// 🔞 BOTÃO FIXO NO TOPO ABSOLUTO (PRIVACY)
// ==========================================
const CONFIG_PRIVACY = {
    url: 'https://privacy.com.br/profile/lanairezende',
    frases: [
        '🔥 CONTEÚDO EXCLUSIVO NO PRIVACY 🔞',
        '🤫 VÍDEOS SEM CENSURA AQUI 👀🔥',
        '💋 ACESSE MEU PRIVACY AGORA 😈',
        '🚨 PRÉVIAS LIBERADAS NO PRIVACY 🔥',
        '🔞 TUDO QUE NÃO POSSO POSTAR AQUI 🤫',
        '💎 ASSINE MEU PRIVACY COM DESCONTO 💸',
        '🔥 NOVIDADES QUENTES NO PRIVACY 🌶️',
        '👀 VEM VER MEUS VÍDEOS EXCLUSIVOS 💋',
        '😈 CONTEÚDO PROIBIDO NO TELEGRAM 🔞',
        '⚡ ACESSO IMEDIATO AO MEU PRIVACY 🔥',
        '📸 FOTOS E VÍDEOS NOVOS HOJE 💦',
        '🎁 PROMOÇÃO RELÂMPAGO NO PRIVACY 🚨',
        '🌶️ O MELHOR CONTEÚDO ESTÁ AQUI 👇🔥',
        '🔒 MEU CANAL VIP NO PRIVACY 💋',
        '💥 NÃO CLIQUE SE FOR CURIOSO(A) 👀🔞'
    ]
};

// ==========================================
// 🔗 SEUS 14 LINKS PERSONALIZADOS (LOGO ABAIXO DO PRIVACY)
// ==========================================
const MEUS_LINKS_PERSONALIZADOS = [
    { titulo: 'BRECHA LIBERADA HOJE 🚨🎰', url: 'https://98a5.xyz/?pid=1425253988' },
    { titulo: 'SAQUE PIX INSTANTÂNEO ⚡💸', url: 'http://wdbz8e.com/?pid=3946842948' },
    { titulo: 'CADASTROU, GANHOU NO PIX 🎁😱', url: 'https://838x1.com/?pid=4138194760' },
    { titulo: 'NOVA PLATAFORMA SECRETA 🤫🔥', url: 'https://76p11.com/?a=9pwvvbwm' },
    { titulo: 'NOVO BUG DO TIGRE 🐯💥', url: 'https://30win104.com/?id=846395032' },
    { titulo: 'DEPÓSITO DE APENAS 5 REAIS 🪙🚀', url: 'https://G45004.com/?pid=4258938277' },
    { titulo: 'GRINGA PAGANDO MAIS QUE AS CHINESAS 📈👀', url: 'https://9bm.cloud/?pid=1411406752' },
    { titulo: 'TESTE ANTES QUE CORRIJAM ⏳🚨', url: 'https://234vip37.com/?pid=645762014' },
    { titulo: 'CHINESA SEM LIMITES DE SAQUE 🇨🇳💰', url: 'https://ydrgl3.com/?pid=3468467757' },
    { titulo: 'BÔNUS DE BOAS-VINDAS SEM DEPÓSITO 🎟️🤑', url: 'https://rt9p87.com/?pid=2540232740' },
    { titulo: 'MULTIPLICADOR MÁXIMO ATIVADO 💣🔥', url: 'https://75cc12.com/?pid=3881404916' },
    { titulo: 'PLATAFORMA DO DRAGÃO SOLTANDO 🐉💸', url: 'https://5kkk21.com/?pid=6905205884' },
    { titulo: 'RODADAS GRÁTIS LIBERADAS 🎰🎁', url: 'https://79p005.com/?pid=6630628383' },
    { titulo: 'CASA CHINESA FORRANDO 🎰', url: 'https://79v03.com/?pid=6274459118' },
    { titulo: 'BANCA BAIXA MULTIPLICANDO RÁPIDO 📊💵', url: 'https://ff345.org/?pid=1438668279' }
];

// ==========================================
// 7. MOTOR DE DIVULGAÇÃO TURBO (PARALELO CONTROLADO + ROTEADO POR BOT)
// ==========================================
const emExecucao = { 0: false, 1: false, 2: false };

const getPeso = (grupo) => {
    const boost = (grupo.boost_tier || '').toLowerCase();
    const plan = (grupo.plan || '').toLowerCase();
    const planoAtivo = (boost && boost !== 'none') ? boost : plan;

    if (['diamante', 'diamond'].includes(planoAtivo)) return 4;
    if (['ouro', 'gold', 'vip', 'premium'].includes(planoAtivo)) return 3;
    if (['prata', 'silver'].includes(planoAtivo)) return 2;
    if (['bronze'].includes(planoAtivo)) return 1;
    return 0;
};

const getEmoji = (peso) => ['‍', '‍', '‍', '‍', '‍'][peso] || '‍';

async function rodarDivulgacao(botAtual, botIndex) {
    if (emExecucao[botIndex]) {
        console.log(`⚠️ [AVISO] Bot ${botIndex + 1} já está em execução. Ignorando chamada duplicada.`);
        return;
    }
    emExecucao[botIndex] = true;
    const inicioExecucao = Date.now();

    try {
        const botUsername = await getBotUsername(botAtual);
        console.log(`🔄 [SISTEMA] Iniciando rotina de postagem para o Bot ${botIndex + 1} (@${botUsername})...`);

        // Usa cache compartilhado (apenas grupos APROVADOS e colunas mínimas)
        const gruposAprovados = await buscarGruposAprovados();

        if (!gruposAprovados || gruposAprovados.length === 0) {
            console.log(`⚠️ [INFO] Bot ${botIndex + 1}: Nenhum grupo aprovado encontrado.`);
            return;
        }

        // Prepara pool de links (todos os aprovados entram nos botões)
        const alvosComPeso = gruposAprovados.map(g => ({
            ...g,
            peso: getPeso(g),
            membros: g.member_count || 0
        }));

        const vipLinks = alvosComPeso.filter(g => g.peso > 0);
        const freeLinks = alvosComPeso.filter(g => g.peso === 0);

        // Embaralha freeLinks uma única vez com Fisher-Yates
        for (let i = freeLinks.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [freeLinks[i], freeLinks[j]] = [freeLinks[j], freeLinks[i]];
        }

        // Envia APENAS para grupos deste bot (ou grupos ainda sem bot_username na primeira migração)
        const filaDeEnvio = alvosComPeso
            .filter(g => !g.bot_username || g.bot_username === botUsername)
            .sort((a, b) => b.peso - a.peso);

        console.log(
            `📊 [BOT ${botIndex + 1} @${botUsername}] Pool total: ${gruposAprovados.length} | Fila deste bot: ${filaDeEnvio.length} | VIPs: ${vipLinks.length}`
        );

        const textoMensagem = `💯 <b>Grupos do Telegram</b>\n\n✅ Entre em nosso site e aumente seu alcance: https://grupolink.site/\n\n🔥 <b>Adicione nossos bots no seu canal ou grupo:</b>\n🤖 @divulga_parceiros_OFC_bot\n🤖 @divulga_grupos_bot\n🤖 @divulgacao_de_links_bot`;

        let enviosComSucesso = 0;
        let falhasTotal = 0;
        let fIndex = 0;
        let privacyIndex = Math.floor(Math.random() * CONFIG_PRIVACY.frases.length);
        const TOTAL_GRUPOS_POR_LISTA = 20;
        const MAX_VIPS_POR_LISTA = 10;

        // Acumuladores para gravação em lote no final (zero sobrecarga no Supabase)
        const idsParaAssociarAoBot = [];
        const idsParaRemover = [];
        let pausaRateLimitMs = 0;

        const montarTeclado = () => {
            let blocoVips = [];
            if (vipLinks.length > 0) {
                const qtdVipsNaLista = Math.min(MAX_VIPS_POR_LISTA, vipLinks.length);
                blocoVips = sortearItensRapido(vipLinks, qtdVipsNaLista)
                    .sort((a, b) => b.peso - a.peso);
            }

            const blocoFree = [];
            const vagasFree = TOTAL_GRUPOS_POR_LISTA - blocoVips.length;
            if (freeLinks.length > 0 && vagasFree > 0) {
                for (let j = 0; j < vagasFree; j++) {
                    blocoFree.push(freeLinks[fIndex % freeLinks.length]);
                    fIndex++;
                }
            }

            const blocoAtual = [...blocoVips, ...blocoFree];
            const linksSorteados = sortearItensRapido(MEUS_LINKS_PERSONALIZADOS, 4);

            const frasePrivacyAtual = CONFIG_PRIVACY.frases[privacyIndex % CONFIG_PRIVACY.frases.length];
            privacyIndex++;

            const tecladoBotoes = [
                [{ text: frasePrivacyAtual, url: CONFIG_PRIVACY.url }],
                [{ text: linksSorteados[0].titulo, url: linksSorteados[0].url }],
                [{ text: linksSorteados[1].titulo, url: linksSorteados[1].url }],
                ...blocoAtual.map(grupo => {
                    const urlSegura = (grupo.link && grupo.link.startsWith('http')) ? grupo.link : 'https://grupolink.site/';
                    return [{ text: `${getEmoji(grupo.peso)}${grupo.name}`, url: urlSegura }];
                }),
                [{ text: linksSorteados[2].titulo, url: linksSorteados[2].url }],
                [{ text: linksSorteados[3].titulo, url: linksSorteados[3].url }],
                [
                    { text: '✅ Adicionar', url: `https://t.me/${botUsername}?startgroup=true` },
                    { text: '🌐 Lista Completa', url: 'https://grupolink.site/grupos-do-bot' }
                ]
            ];

            return tecladoBotoes;
        };

        const enviarParaGrupo = async (target, tentativa = 1) => {
            const tecladoBotoes = montarTeclado();
            try {
                const mensagemEnviada = await botAtual.telegram.sendMessage(
                    target.telegram_chat_id,
                    textoMensagem,
                    {
                        parse_mode: 'HTML',
                        disable_web_page_preview: true,
                        reply_markup: { inline_keyboard: tecladoBotoes }
                    }
                );

                await botAtual.telegram.pinChatMessage(
                    target.telegram_chat_id,
                    mensagemEnviada.message_id,
                    { disable_notification: true }
                ).catch(() => {});

                enviosComSucesso++;

                // Descobriu que este bot opera neste grupo: registra para não desperdiçar envios dos outros bots
                if (!target.bot_username) {
                    idsParaAssociarAoBot.push(target.id);
                }
            } catch (err) {
                const retryAfter = err.response?.parameters?.retry_after;
                if (retryAfter && tentativa === 1) {
                    pausaRateLimitMs = Math.max(pausaRateLimitMs, (retryAfter + 1) * 1000);
                    await sleep((retryAfter + 1) * 1000);
                    return enviarParaGrupo(target, 2);
                }

                falhasTotal++;
                const erroMsg = err.response ? err.response.description : err.message;

                // Só marca como 'removed' se já sabíamos que este grupo pertence a este bot
                if (target.bot_username === botUsername && isErroRemocaoPermanente(erroMsg)) {
                    idsParaRemover.push(target.id);
                }
            }
        };

        // Disparo em lotes paralelos controlados
        for (let i = 0; i < filaDeEnvio.length; i += ENVIO_LOTE_CONCORRENCIA) {
            if (pausaRateLimitMs > 0) {
                await sleep(pausaRateLimitMs);
                pausaRateLimitMs = 0;
            }

            const inicioLote = Date.now();
            const loteAtual = filaDeEnvio.slice(i, i + ENVIO_LOTE_CONCORRENCIA);

            await Promise.all(loteAtual.map(target => enviarParaGrupo(target)));

            const decorrido = Date.now() - inicioLote;
            if (decorrido < ENVIO_INTERVALO_LOTE_MS) {
                await sleep(ENVIO_INTERVALO_LOTE_MS - decorrido);
            }
        }

        // Persistência em lote no final do ciclo
        if (idsParaAssociarAoBot.length > 0) {
            for (const blocoIds of dividirEmBlocos(idsParaAssociarAoBot, TAMANHO_LOTE_DB)) {
                await supabase
                    .from('groups')
                    .update({ bot_username: botUsername })
                    .in('id', blocoIds);
            }
            invalidarCacheGrupos();
        }

        if (idsParaRemover.length > 0) {
            for (const blocoIds of dividirEmBlocos(idsParaRemover, TAMANHO_LOTE_DB)) {
                await supabase
                    .from('groups')
                    .update({ status: 'removed' })
                    .in('id', blocoIds);
            }
            invalidarCacheGrupos();
        }

        const duracaoMin = ((Date.now() - inicioExecucao) / 60000).toFixed(1);
        console.log(
            `✅ [SUCESSO] Bot ${botIndex + 1} (@${botUsername}) concluído em ${duracaoMin} min | Enviados: ${enviosComSucesso} | Falhas: ${falhasTotal} | Associados: ${idsParaAssociarAoBot.length} | Pausados: ${idsParaRemover.length}.`
        );
    } catch (error) {
        console.log(`❌ [ERRO] Falha geral no Bot ${botIndex + 1}:`, error);
    } finally {
        emExecucao[botIndex] = false;
    }
}

// ==========================================
// AGENDAMENTO CRON (INTERCALADO)
// ==========================================
const cronsDeHorario = [
    '0 0,4,8,12,16,20 * * *', // Bot 1 (00:00, 04:00, 08:00...)
    '0 1,5,9,13,17,21 * * *', // Bot 2 (01:00, 05:00, 09:00...)
    '0 2,6,10,14,18,22 * * *'  // Bot 3 (02:00, 06:00, 10:00...)
];

if (!global.cronsRegistrados) {
    bots.forEach((botInstancia, index) => {
        if (cronsDeHorario[index]) {
            cron.schedule(cronsDeHorario[index], () => {
                rodarDivulgacao(botInstancia, index);
            }, {
                scheduled: true,
                timezone: 'America/Sao_Paulo'
            });
        }
    });
    global.cronsRegistrados = true;
    console.log('⏰ [SISTEMA] Cronjobs registrados com sucesso no fuso horário do Brasil!');
}

// ==========================================
// 8. DETECTOR DE APROVAÇÃO/REJEIÇÃO (REALTIME - INSTÂNCIA ÚNICA GLOBAL)
// ==========================================
if (!global.realtimeRegistrado) {
    global.realtimeRegistrado = true;

    supabase.channel('mudancas-de-status')
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'groups' }, async (payload) => {
            const statusAntigo = payload.old?.status;
            const { status: statusNovo, user_id: userId, name: nomeGrupo, bot_username: botDono } = payload.new || {};

            if (!statusNovo || statusAntigo === statusNovo) return;

            // Atualiza o cache apenas quando o status muda de verdade
            if (statusNovo === 'approved' || statusAntigo === 'approved') {
                invalidarCacheGrupos();
            }

            if (statusNovo !== 'approved' && statusNovo !== 'rejected') return;
            if (!userId) return;

            // Prioriza o bot que cadastrou o grupo
            const ordemBots = [...bots].sort((a, b) => {
                const aMatch = a.botInfo?.username === botDono ? -1 : 0;
                const bMatch = b.botInfo?.username === botDono ? -1 : 0;
                return aMatch - bMatch;
            });

            for (const botAtual of ordemBots) {
                try {
                    if (statusNovo === 'approved') {
                        await botAtual.telegram.sendMessage(
                            userId,
                            `🎉 *Boas notícias!*\n\nSeu grupo/canal *${nomeGrupo}* foi **APROVADO**! Ele já está na nossa rotação.`,
                            { parse_mode: 'Markdown' }
                        );
                    } else if (statusNovo === 'rejected') {
                        await botAtual.telegram.sendMessage(
                            userId,
                            `❌ *Aviso!*\n\nSeu grupo/canal *${nomeGrupo}* foi **REJEITADO** no nosso sistema.`,
                            { parse_mode: 'Markdown' }
                        );
                    }
                    break;
                } catch (_) {
                    continue;
                }
            }
        }).subscribe();
}

// ==========================================
// COMANDOS E EVENTOS DOS BOTS
// ==========================================
export function configurarBot(bot) {
    // 1. COMANDO /start
    bot.start(async (ctx) => {
        if (ctx.chat.type === 'private') {
            try {
                const userId = ctx.from.id.toString();
                const username = ctx.from.username || ctx.from.first_name || 'Sem_Nome';

                const { error } = await supabase
                    .from('users')
                    .upsert({ telegram_id: userId, username: username }, { onConflict: 'telegram_id' });

                if (error) {
                    console.error('❌ [ERRO] Erro ao salvar usuário no banco:', error.message);
                }

                const botUsername = ctx.botInfo.username;
                const mensagem = `Olá! 🤖\n\nPara participar da nossa rede de divulgação, adicione este bot ao seu Grupo ou Canal como Administrador.\n\nDepois que aprovarmos no sistema, seu grupo entrará na nossa rotação automática! \n\nNossos bots de divulgaçao. \n\n@divulga_parceiros_OFC_bot \n\n@divulga_grupos_bot \n\n@divulgacao_de_links_bot`;

                await ctx.reply(mensagem, {
                    reply_markup: {
                        inline_keyboard: [
                            [
                                { text: '🟢 Add Canal', url: `https://t.me/${botUsername}?startchannel=true` },
                                { text: '🟢 Add Grupo', url: `https://t.me/${botUsername}?startgroup=true` }
                            ],
                            [{ text: '🗂 Meus Canais e Grupos', callback_data: 'meus_grupos' }]
                        ]
                    }
                });
            } catch (err) {
                console.error(`❌ [ERRO /start] Falha ao processar start de ${ctx.from.first_name}:`, err.message);
            }
        }
    });

    // 2. BOTÃO: MEUS CANAIS E GRUPOS
    bot.action('meus_grupos', async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});

        const userId = ctx.from.id.toString();
        const { data: meusGrupos, error } = await supabase
            .from('groups')
            .select('id, name, status')
            .eq('user_id', userId);

        if (error) console.log('❌ [ERRO] Falha ao buscar grupos:', error.message);

        if (!meusGrupos || meusGrupos.length === 0) {
            return ctx.editMessageText('Você ainda não tem grupos ou canais cadastrados no sistema.', {
                reply_markup: { inline_keyboard: [[{ text: '⬅️ Voltar ao Menu', callback_data: 'menu_principal' }]] }
            }).catch(() => {});
        }

        const botoesGrupos = meusGrupos.map(g => {
            const statusIcon = g.status === 'approved' ? '✅' : g.status === 'pending' ? '⏳' : g.status === 'removed' ? '⚠️' : '❌';
            return [{ text: `${statusIcon} ${g.name}`, callback_data: `manage_${g.id}` }];
        });

        botoesGrupos.push([{ text: '⬅️ Voltar ao Menu', callback_data: 'menu_principal' }]);

        await ctx.editMessageText('👉 *Selecione o grupo cujas configurações você deseja alterar:*', {
            parse_mode: 'Markdown',
            reply_markup: { inline_keyboard: botoesGrupos }
        }).catch(() => {});
    });

    // 3. MENU DE CONFIGURAÇÕES DE UM GRUPO ESPECÍFICO
    bot.action(/^manage_(.+)$/, async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        const groupId = ctx.match[1];

        const { data: grupoInfo, error } = await supabase
            .from('groups')
            .select('id, name')
            .eq('id', groupId)
            .single();

        if (error || !grupoInfo) return ctx.reply('❌ Grupo não encontrado no banco de dados.');

        const msg = `⚙️ *Gerenciando:* ${grupoInfo.name}\n\nO que você deseja fazer com este grupo?`;

        await ctx.editMessageText(msg, {
            parse_mode: 'Markdown',
            reply_markup: {
                inline_keyboard: [
                    [{ text: '🚀 Impulsionar', callback_data: `boost_${grupoInfo.id}` }],
                    [{ text: '✏️ Editar Nome do grupo', callback_data: `editname_${grupoInfo.id}` }],
                    [{ text: '🗑️ Remover Grupo', callback_data: `remove_${grupoInfo.id}` }],
                    [{ text: '⬅️ Voltar à Lista', callback_data: 'meus_grupos' }]
                ]
            }
        }).catch(() => {});
    });

    // 4. EDIÇÃO DE NOME
    bot.action(/^editname_(.+)$/, async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        renomeando.set(ctx.from.id, ctx.match[1]);
        await ctx.reply('✏️ *Qual será o novo nome?*\n\nEscreva a sua resposta abaixo (pode usar emojis):', {
            parse_mode: 'Markdown',
            reply_markup: { force_reply: true }
        });
    });

    bot.on('text', async (ctx, next) => {
        const userId = ctx.from.id;
        const texto = ctx.message.text;

        if (texto.startsWith('/')) return next();

        if (renomeando.has(userId)) {
            const groupId = renomeando.get(userId);
            renomeando.delete(userId);

            const { error } = await supabase
                .from('groups')
                .update({ name: texto })
                .eq('id', groupId)
                .eq('user_id', userId.toString());

            if (error) return ctx.reply('❌ Ocorreu um erro ao guardar o novo nome.');

            invalidarCacheGrupos();
            await ctx.reply(
                `✅ O nome do grupo foi atualizado com sucesso para:\n*${texto}*\n\nPara ver a lista atualizada, envie /start novamente.`,
                { parse_mode: 'Markdown' }
            );
            return;
        }
        return next();
    });

    // 5. VOLTAR AO MENU PRINCIPAL
    bot.action('menu_principal', async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});

        const textoMenu = 'Olá! 🤖\n\nPara participar da nossa rede de divulgação, adicione este bot ao seu Grupo ou Canal como Administrador.\n\nDepois que aprovarmos no sistema, seu grupo entrará na nossa rotação automática!';
        const botUsername = ctx.botInfo.username;

        await ctx.editMessageText(textoMenu, {
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: '🟢 Add Canal', url: `https://t.me/${botUsername}?startchannel=true` },
                        { text: '🟢 Add Grupo', url: `https://t.me/${botUsername}?startgroup=true` }
                    ],
                    [{ text: '🗂 Meus Canais e Grupos', callback_data: 'meus_grupos' }]
                ]
            }
        }).catch(() => {});
    });

    // 6. DETECTOR INTELIGENTE DE ENTRADA/SAÍDA
    bot.on('my_chat_member', async (ctx) => {
        const chat = ctx.chat;
        const newStatus = ctx.myChatMember.new_chat_member.status;
        const userId = ctx.from.id.toString();
        const botUsername = ctx.botInfo.username;

        if (['kicked', 'left', 'member', 'restricted'].includes(newStatus)) {
            console.log(`🚨 [ALERTA] @${botUsername} perdeu permissões/saiu do grupo: ${chat.title}.`);

            const { data: grupo } = await supabase
                .from('groups')
                .select('user_id, name, bot_username')
                .eq('telegram_chat_id', chat.id.toString())
                .single();

            // Só pausa se este era o bot responsável (ou se ainda não tinha bot associado)
            if (grupo && (!grupo.bot_username || grupo.bot_username === botUsername)) {
                await supabase
                    .from('groups')
                    .update({ status: 'removed' })
                    .eq('telegram_chat_id', chat.id.toString());

                invalidarCacheGrupos();

                try {
                    const avisoPv = `⚠️ *ALERTA DE SISTEMA*\n\nPerdi as minhas permissões de **Administrador** no grupo/canal *${grupo.name}*!\n\nA divulgação foi **PAUSADA** (Status: SUSPENSO).\n\n♻️ *Como resolver?*\nPromova-me novamente como Administrador para reativar a divulgação automática!`;
                    await bot.telegram.sendMessage(grupo.user_id, avisoPv, { parse_mode: 'Markdown' });
                } catch (_) {}

                if (['member', 'restricted'].includes(newStatus)) {
                    try {
                        const userMention = `<a href="tg://user?id=${grupo.user_id}">${ctx.from.first_name || 'Admin'}</a>`;
                        await ctx.replyWithHTML(`⚠️ ${userMention}, perdi as permissões de <b>Administrador</b>! A divulgação deste grupo foi <b>PAUSADA</b>.`).catch(() => {});
                    } catch (_) {}
                }
            }
            return;
        }

        if (newStatus === 'administrator') {
            const username = ctx.from.username || ctx.from.first_name || 'Sem_Nome';
            await supabase.from('users').upsert({ telegram_id: userId, username: username }, { onConflict: 'telegram_id' });

            let link = '';
            if (chat.username) {
                link = `https://t.me/${chat.username}`;
            } else {
                try {
                    link = await ctx.exportChatInviteLink();
                } catch (_) {
                    const msgErro = `⚠️ *Atenção!*\n\nNão consegui ler o link de convite do grupo *${chat.title}*.\nPor favor, conceda a permissão de *"Convidar Usuários via Link"* nas configurações de administrador.`;
                    try { await ctx.telegram.sendMessage(userId, msgErro, { parse_mode: 'Markdown' }); } catch (_) {}
                    try { await ctx.replyWithHTML(`⚠️ Preciso da permissão de <b>Convidar Usuários via Link</b> para operar!`).catch(() => {}); } catch (_) {}
                    return;
                }
            }

            const { data: existingGroup } = await supabase
                .from('groups')
                .select('id, status')
                .eq('telegram_chat_id', chat.id.toString())
                .single();

            if (existingGroup) {
                if (existingGroup.status === 'removed') {
                    await supabase
                        .from('groups')
                        .update({ link: link, status: 'approved', user_id: userId, bot_username: botUsername })
                        .eq('telegram_chat_id', chat.id.toString());

                    invalidarCacheGrupos();

                    try {
                        await ctx.telegram.sendMessage(
                            userId,
                            `✅ *PERMISSÕES RESTAURADAS!*\n\nAs minhas permissões no grupo *${chat.title}* foram ativadas.\nStatus alterado para: 🟢 APROVADO.`,
                            { parse_mode: 'Markdown' }
                        );
                    } catch (_) {}

                    try {
                        const userMention = `<a href="tg://user?id=${userId}">${ctx.from.first_name}</a>`;
                        await ctx.replyWithHTML(`🎉 <b>Permissões Restauradas!</b>\n\n${userMention}, o grupo <b>${chat.title}</b> retornou com sucesso para a rotação de divulgação!`).catch(() => {});
                    } catch (_) {}
                } else if (existingGroup.status === 'pending') {
                    await supabase
                        .from('groups')
                        .update({ link: link, bot_username: botUsername })
                        .eq('telegram_chat_id', chat.id.toString());
                    try { await ctx.replyWithHTML(`ℹ️ Olá! Este grupo já está <b>aguardando aprovação</b> no nosso sistema. Em breve será avaliado!`).catch(() => null); } catch (_) {}
                } else if (existingGroup.status === 'approved') {
                    await supabase
                        .from('groups')
                        .update({ bot_username: botUsername })
                        .eq('telegram_chat_id', chat.id.toString());
                    invalidarCacheGrupos();
                    try { await ctx.replyWithHTML(`🎉 <b>Auto-Aprovado!</b>\n\nEste grupo já faz parte da nossa rede de parceiros!`).catch(() => null); } catch (_) {}
                }
            } else {
                const { error } = await supabase.from('groups').insert([{
                    user_id: userId,
                    telegram_chat_id: chat.id.toString(),
                    name: chat.title,
                    link: link,
                    status: 'pending',
                    bot_username: botUsername
                }]);

                if (!error) {
                    console.log(`✅ [INFO] Grupo ${chat.title} cadastrado via @${botUsername} (pendente).`);
                    const userMention = `<a href="tg://user?id=${userId}">${ctx.from.first_name}</a>`;

                    try {
                        await ctx.telegram.sendMessage(
                            userId,
                            `✅ Sucesso! Detectei que você me adicionou como Admin em:\n*${chat.title}*\n\nStatus: ⏳ Pendente de Aprovação.`,
                            { parse_mode: 'Markdown' }
                        );
                    } catch (_) {}

                    try {
                        const avisoGrupo = `✅ <b>Fui ativado com sucesso!</b>\n\n${userMention}, o seu grupo foi cadastrado e está ⏳ <b>Pendente de Aprovação</b>.\n\n👉 Clique em @${botUsername} e aperte em <b>COMEÇAR</b> para ter acesso ao painel do seu grupo!`;
                        await ctx.replyWithHTML(avisoGrupo).catch(() => {});
                    } catch (_) {}
                }
            }
        }
    });

    // DETECTOR DE ENTRADA COMO MEMBRO COMUM
    bot.on('new_chat_members', async (ctx) => {
        try {
            if (ctx.message.new_chat_members.some(m => m.id === ctx.botInfo.id)) {
                await ctx.replyWithHTML('🚀 <b>Olá!</b>\n\nPreciso que me promova a <b>Administrador</b> com permissão de <b>Fixar Mensagens e Convidar Usuários</b> para funcionar!').catch(() => {});

                const linkInicial = ctx.chat.username ? `https://t.me/${ctx.chat.username}` : 'AGUARDANDO_ADMIN';

                const { error } = await supabase.from('groups').upsert({
                    telegram_chat_id: ctx.chat.id.toString(),
                    name: ctx.chat.title,
                    link: linkInicial,
                    status: 'pending',
                    user_id: ctx.from.id.toString(),
                    bot_username: ctx.botInfo.username
                }, { onConflict: 'telegram_chat_id' });

                if (!error) {
                    try {
                        await ctx.telegram.sendMessage(
                            ctx.from.id,
                            `✅ O grupo <b>${ctx.chat.title}</b> foi registrado e enviado para aprovação no site!`,
                            { parse_mode: 'HTML' }
                        );
                    } catch (_) {
                        await ctx.replyWithHTML(`✅ <a href="tg://user?id=${ctx.from.id}">${ctx.from.first_name}</a>, o grupo <b>${ctx.chat.title}</b> foi registrado e enviado para aprovação no site!`).catch(() => null);
                    }
                }
            }
        } catch (e) {
            console.error('❌ [ERRO] Falha geral ao detectar novo membro:', e);
        }
    });

    // 9. REMOVER GRUPO
    bot.action(/^remove_(.+)$/, async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        const groupId = ctx.match[1];
        const userId = ctx.from.id.toString();

        const { data: grupoInfo, error: findError } = await supabase
            .from('groups')
            .select('id, name, telegram_chat_id')
            .eq('id', groupId)
            .eq('user_id', userId)
            .single();

        if (!grupoInfo || findError) {
            return ctx.editMessageText('❌ Grupo não encontrado ou sem permissão.').catch(() => {});
        }

        await supabase.from('boost_history').delete().eq('group_id', groupId);
        await supabase.from('payments').delete().eq('group_id', groupId);
        await supabase.from('groups').delete().eq('id', groupId).eq('user_id', userId);
        invalidarCacheGrupos();

        try { await ctx.telegram.leaveChat(grupoInfo.telegram_chat_id); } catch (_) {}

        await ctx.editMessageText(`🗑️ O grupo *${grupoInfo.name}* foi removido com sucesso!`, {
            parse_mode: 'Markdown',
            reply_markup: { inline_keyboard: [[{ text: '⬅️ Voltar aos Meus Grupos', callback_data: 'meus_grupos' }]] }
        }).catch(() => {});
    });

    // 10. CENTRAL DE IMPULSIONAMENTO (BOOST)
    bot.action(/^boost_(.+)$/, async (ctx) => {
        await ctx.answerCbQuery().catch(() => {});
        const groupId = ctx.match[1];

        const { data: grupo, error } = await supabase
            .from('groups')
            .select('name, boost_tier, boost_expires_at')
            .eq('id', groupId)
            .eq('user_id', ctx.from.id.toString())
            .single();

        if (error || !grupo) return ctx.editMessageText('❌ Erro ao buscar informações.').catch(() => {});

        const agora = new Date();
        if (grupo.boost_expires_at && new Date(grupo.boost_expires_at) > agora && grupo.boost_tier && grupo.boost_tier !== 'none') {
            const dataExpiracao = new Date(grupo.boost_expires_at);
            const dataFormatada = dataExpiracao.toLocaleDateString('pt-BR') + ' às ' + dataExpiracao.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });

            return ctx.editMessageText(
                `🚀 *Central de Impulsionamento*\n\nGrupo: *${grupo.name}*\nStatus: 🟢 Plano Ativo\n\n⚠️ *Impulso já em andamento!*\nEste grupo tem um plano válido até *${dataFormatada}*.\n\nPara evitar conflitos, aguarde a expiração do plano atual.`,
                {
                    parse_mode: 'Markdown',
                    reply_markup: { inline_keyboard: [[{ text: '⬅️ Voltar à Lista', callback_data: 'meus_grupos' }]] }
                }
            ).catch(() => {});
        }

        await ctx.editMessageText(`🚀 *Central de Impulsionamento*\n\nGrupo: *${grupo.name}*\nStatus: 🔴 Nenhum plano ativo\n\n👇 *Escolha um plano abaixo:*`, {
            parse_mode: 'Markdown',
            reply_markup: {
                inline_keyboard: [
                    [{ text: '🥉 Bronze (R$ 3,90 / 28h)', callback_data: `pay_bronze_${groupId}` }],
                    [{ text: '🥈 Prata (R$ 6,90 / 2 dias)', callback_data: `pay_silver_${groupId}` }],
                    [{ text: '🥇 Ouro (R$ 7,90 / 5 dias)', callback_data: `pay_gold_${groupId}` }],
                    [{ text: '💎 Diamante (R$ 9,90 / 7 dias)', callback_data: `pay_diamond_${groupId}` }],
                    [{ text: '⬅️ Voltar à Lista', callback_data: 'meus_grupos' }]
                ]
            }
        }).catch(() => {});
    });

    // 11. GERAR PAGAMENTO PIX
    bot.action(/^pay_(bronze|silver|gold|diamond)_(.+)$/, async (ctx) => {
        await ctx.answerCbQuery('A gerar o seu PIX... Aguarde!').catch(() => {});
        const [planType, groupId] = [ctx.match[1], ctx.match[2]];

        const { data: grupoCheck } = await supabase
            .from('groups')
            .select('boost_expires_at, boost_tier')
            .eq('id', groupId)
            .single();

        if (grupoCheck && grupoCheck.boost_expires_at && new Date(grupoCheck.boost_expires_at) > new Date() && grupoCheck.boost_tier !== 'none') {
            return ctx.editMessageText('⚠️ *Ação Cancelada*\nEste grupo já possui um plano ativo.', { parse_mode: 'Markdown' }).catch(() => {});
        }

        try {
            await ctx.editMessageText('🔄 A gerar a sua cobrança segura via Mercado Pago...').catch(() => {});
            const pixData = await createPixPayment(ctx.from.id.toString(), groupId, planType);

            await ctx.reply(
                `💠 *Pagamento PIX Gerado com Sucesso!*\n\nPlano: *${planType.toUpperCase()}*\n\nPara pagar, **clique no código abaixo para copiá-lo** e cole na aplicação do seu banco.`,
                { parse_mode: 'Markdown' }
            );
            await ctx.reply(`\`${pixData.pixCopiaECola}\``, {
                parse_mode: 'Markdown',
                reply_markup: { inline_keyboard: [[{ text: '⬅️ Voltar ao Menu', callback_data: `boost_${groupId}` }]] }
            });
        } catch (error) {
            console.error('❌ [ERRO] Falha ao comunicar com o banco de dados/Mercado Pago:', error);
            await ctx.reply('❌ Ocorreu um erro. Verifique o terminal para mais detalhes.');
        }
    });
}

// ==========================================
// 12. SERVIDOR HTTP (EXIGIDO PELO RENDER E MERCADO PAGO)
// ==========================================
const app = express();
app.use(express.json());

app.get('/', (req, res) => {
    res.send('🤖 Bot de Divulgação operando com sucesso!');
});

app.post('/webhook', handleWebhook);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🌐 Servidor HTTP ativo e rodando na porta ${PORT}`);
});
