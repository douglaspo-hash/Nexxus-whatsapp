/**
 * Textos em pt-BR. Baseados no bot do Telegram (construtor de lojas),
 * adaptados ao WhatsApp: *negrito*, _itálico_, menus numerados e links wa.me.
 */
import { brl, fmtDate } from "../lib/format.js";
import { BRAND } from "../brand.js";

const B = BRAND.name;
const HUB = BRAND.storeHubName;

export const SEP = "━━━━━━━━━━━━";

export const T = {
  // ───────────── Número central (construtor) ─────────────
  mainMenu: (o: { users: number; hasStore: boolean; isOwner: boolean; trialDays: number; monthlyCents?: number | null; intro?: string }) =>
    [
      `🤖 *${B}*`,
      `👥 ${o.users} usuários`,
      "",
      ...(o.intro ? [o.intro] : [
        "Sua loja no *WhatsApp* vendendo sozinha *24 horas por dia*:",
        "💸 Pix automático, direto no *seu* Mercado Pago",
        "⚡ Entrega na hora: contas, códigos, links, arquivos",
        "📦 Estoque, categorias e fotos",
        "🏷 Cupons de desconto e 💰 saldo pros clientes",
        "📊 Relatórios + painel web",
        "🔔 Aviso de cada venda no seu celular",
      ]),
      "",
      ...(o.monthlyCents ? [`A partir de *${brl(o.monthlyCents)}/mês*. Sem fidelidade.`] : ["Sem fidelidade."]),
      ...(o.trialDays > 0 ? [`🎁 Teste grátis por ${o.trialDays} dia(s), sem pagar nada.`] : []),
      SEP,
      o.hasStore ? "*1* 🏪 Minha loja" : "*1* 🚀 Criar minha loja",
      "*2* 🔁 Renovar / mudar plano",
      "*3* ❓ Como funciona",
      "*4* 🤝 Indique e ganhe",
      "*5* ⭐ Avaliar a plataforma",
      "*6* 💬 Suporte",
      ...(o.hasStore ? [`*7* 🖥 ${HUB} (painel web)`] : []),
      ...(o.isOwner ? ["*9* 👑 Painel admin"] : []),
      "",
      "_Digite o número da opção._",
    ].join("\n"),

  howItWorks: (trialDays = 1) =>
    [
      `🚀 *Como funciona o ${B}*`,
      "",
      trialDays > 0 ? `1️⃣ Teste grátis por ${trialDays} dia(s) ou escolha um plano (libera na hora)` : "1️⃣ Escolha um plano (libera na hora)",
      `2️⃣ Abra a 🖥 *${HUB}* e conecte o *seu número* escaneando o QR Code (use um chip só pra loja)`,
      "3️⃣ Cadastre os produtos: estoque, link, arquivo, texto ou acesso a grupo",
      "4️⃣ Ligue o Pix: automático pelo Mercado Pago ou na sua chave com aprovação",
      "5️⃣ Divulgue seu link wa.me e agende posts nos seus grupos",
      "",
      "💸 O cliente paga, o bot entrega no privado e o dinheiro cai direto na *SUA* conta",
      "📣 Propaganda agendada nos seus grupos, com limites antiban",
      `🖥 ${HUB} no navegador pra controlar tudo`,
      trialDays > 0 ? "🎁 Teste grátis antes de pagar. Sem fidelidade." : "Sem fidelidade.",
      "",
      "*O que dá pra vender:* gift cards, códigos, contas, cursos, e-books, links de acesso, serviços digitais.",
      "🚫 Proibido conteúdo ilegal, pirataria ou golpe: a loja é bloqueada.",
      SEP,
      "*1* 🚀 Criar minha loja",
      "*0* ⬅️ Voltar",
    ].join("\n"),

  askStoreName: "🏪 Qual vai ser o *nome da sua loja*? (até 40 letras)",
  badStoreName: "Nome inválido. Mande um nome com 2 a 40 caracteres.",
  storeCreatedChoose: (name: string, trialDays = 1) =>
    [`🎉 Loja *${name}* criada!`, "", "Agora escolha como começar:", ...(trialDays > 0 ? [`*1* 🎁 Teste grátis (${trialDays} dia${trialDays > 1 ? "s" : ""})`] : []), "*2* 💎 Ver planos", "*0* ⬅️ Menu"].join("\n"),
  trialUsed: "😕 O teste grátis é só uma vez por pessoa. Escolha um plano pra continuar 👇",
  trialStarted: (exp: Date) =>
    [
      `🎁 *Teste grátis ativado!* Sua loja vale até *${fmtDate(exp)}*.`,
      "",
      `Próximo passo: abra a 🖥 *${HUB}* e conecte o número da loja pelo QR Code.`,
      "Digite *1* para abrir 🏪 Minha loja.",
    ].join("\n"),

  myStore: (o: {
    name: string; waPhone: string | null; waStatus: string; active: boolean; blocked: boolean; expires: Date; days: number;
    pix: string; salesCount: number; salesCents: number; partner: boolean; listed: boolean;
  }) =>
    [
      `🏪 *${o.name}*${o.waPhone ? `: +${o.waPhone}` : ""}`,
      `Status: ${o.blocked ? "🚫 Bloqueada" : o.active ? "✅ Ativa" : "⛔ Pausada (renove para voltar na hora)"}`,
      `WhatsApp: ${waStatusLabel(o.waStatus)}`,
      `Vence em: *${fmtDate(o.expires)}* (${o.days} dias)`,
      `Pix: ${o.pix}`,
      `Vendas: ${o.salesCount} · ${brl(o.salesCents)}`,
      SEP,
      "*1* 🛒 Abrir minha loja (link)",
      `*2* 🖥 ${HUB} (painel web)`,
      "*3* 🔁 Renovar",
      `*4* 🤝 ${o.partner ? `Parceiro ${B}: ligado` : `Ser Parceiro ${B}`}`,
      `*5* 📢 ${o.listed ? `Divulgação ${B}: ligada` : `Divulgar minha loja no ${B}`}`,
      "*6* 🔄 Trocar número",
      "*0* ⬅️ Menu",
    ].join("\n"),

  openStore: (phone: string | null) =>
    phone
      ? `🛒 Link da sua loja (mande para os clientes):\nhttps://wa.me/${phone}?text=oi`
      : `📵 Sua loja ainda não tem número conectado. Abra a 🖥 *${HUB}* (opção 2) e escaneie o QR Code.`,

  panelLink: (url: string) =>
    [`🖥 *${HUB}*`, "Controle tudo da sua loja pelo navegador.", "", url, "", "🔒 Link pessoal de acesso único (vale 20 min). Não compartilhe."].join("\n"),

  partnerAsk: [
    `🤝 *Parceiro ${B}*`,
    `Com a parceria ligada, o ${B} pode usar *1 dos 3 posts diários* de um dos seus grupos pra divulgar a plataforma (sempre dentro dos limites antiban).`,
    "",
    "*1* ✅ Ligar parceria",
    "*2* ❌ Não, obrigado",
  ].join("\n"),
  partnerOn: "🤝 Parceria ligada. Obrigado! Pode desligar quando quiser em 🏪 Minha loja.",
  partnerOff: "👍 Tudo certo, nada será divulgado nos seus grupos além da sua loja. Se mudar de ideia, é só ir em 🏪 Minha loja.",
  listedOn: `📢 Pronto! Sua loja entra no rodízio de divulgação do ${B} (loja nova / oferta do dia) nos grupos da plataforma.`,
  listedOff: `📢 Sua loja saiu do rodízio de divulgação do ${B}.`,
  changeNumberAsk: [
    "🔄 *Trocar número*",
    "Isso desconecta o número atual da loja. Produtos, estoque, clientes e vendas continuam salvos.",
    `Depois é só escanear o novo QR Code na ${HUB}.`,
    "",
    "*1* ✅ Sim, desconectar",
    "*0* ⬅️ Cancelar",
  ].join("\n"),
  changeNumberDone: `🔄 Número desconectado. Abra a 🖥 ${HUB} e escaneie o QR Code com o novo número.`,

  plans: (plans: { id: number; name: string; price_cents: number; label: string | null }[], couponPct?: number) =>
    [
      "💎 *Escolha seu plano*",
      "Todos têm tudo liberado. A loja pausa sozinha se não renovar e volta na hora quando renova, com tudo salvo.",
      ...(couponPct ? [`🏷 Cupom aplicado: −${couponPct}%`] : []),
      SEP,
      ...plans.map((p, i) => {
        const price = couponPct ? Math.round(p.price_cents * (100 - couponPct) / 100) : p.price_cents;
        return `*${i + 1}* ${p.name} · ${brl(price)}${p.label ? ` (${p.label})` : ""}`;
      }),
      "",
      "🏷 Tem cupom? Mande: *cupom CODIGO*",
      "*0* ⬅️ Voltar",
    ].join("\n"),
  needStoreFirst: "🏪 Primeiro crie sua loja: digite *1* no menu.",
  planPix: (name: string, cents: number) =>
    [`💎 Plano *${name}* · ${brl(cents)}`, "", "Pague com o Pix abaixo (QR Code na imagem ou copia e cola na próxima mensagem).", "⏳ Vale por 30 minutos. A loja é liberada na hora que o pagamento cair."].join("\n"),
  pixFailed: "⚠️ Não consegui gerar o Pix agora. Tente de novo em instantes.",
  planPaid: (exp: Date) => `✅ *Pagamento confirmado!* Sua loja vale até *${fmtDate(exp)}*. Obrigado! 💎`,
  couponRedeemed: (exp: Date) => `🎁 *Cupom resgatado!* Sua loja vale até *${fmtDate(exp)}*.`,
  couponPctOk: (pct: number) => `🏷 Cupom de −${pct}% aplicado! Agora escolha o plano 👇`,
  couponInvalid: "❌ Cupom inválido, esgotado ou já usado por você.",

  referral: (link: string, joined: number, subscribed: number, bonus: number) =>
    [
      "🤝 *Indique e ganhe*",
      `Cada pessoa que assinar pelo seu link te dá *+${bonus} dias grátis* na sua loja.`,
      "Cada pessoa que entra pelo seu link também vale *1 chance no sorteio semanal*.",
      "",
      `Seu link: ${link}`,
      "",
      `Pessoas que entraram: ${joined}`,
      `Assinaram: ${subscribed}`,
      SEP,
      "*0* ⬅️ Voltar",
    ].join("\n"),
  referralReward: (bonus: number, exp: Date) => `🎁 Alguém que você indicou assinou! Você ganhou *+${bonus} dias grátis*. Sua loja vale até *${fmtDate(exp)}*.`,

  rateAsk: "⭐ *Quantas estrelas você dá pra plataforma?*\nDigite de *1* a *5*.",
  rateThanks: (stars: number) => `${"⭐".repeat(stars)} Obrigado! Quer deixar um comentário? Escreva aqui (ou *pular*).`,
  rateDone: "🙏 Valeu pela avaliação!",

  support: (text: string) => `💬 *Suporte*\n${text}\n\n*0* ⬅️ Menu`,

  unknown: "Não entendi 😅 Digite *menu* para ver as opções.",

  expiryWarning: (name: string, exp: Date) =>
    `⏳ Sua loja *${name}* vence em *${fmtDate(exp)}*. Renove agora pra não pausar: digite *renovar*.`,
  storePaused: (name: string) => `⌛ Sua loja *${name}* pausou porque o plano venceu. Tudo continua salvo: renove e ela volta na hora (digite *renovar*).`,

  saleAlert: (o: { store: string; product: string; qty: number; total: number; customer: string; method: string }) =>
    [`🔔 *Nova venda!* · ${o.store}`, `🛍 ${o.qty}x ${o.product}`, `💰 ${brl(o.total)} (${o.method})`, `👤 ${o.customer}`].join("\n"),
  manualPixAlert: (o: { store: string; code: string; product: string; total: number; customer: string }) =>
    [
      `🔑 *Pix na chave aguardando aprovação* · ${o.store}`,
      `🧾 Pedido *${o.code}* · ${o.product} · ${brl(o.total)}`,
      `👤 ${o.customer}`,
      "",
      `Confira no banco. Se caiu, mande aqui: *aprovar ${o.code}*`,
      `(ou aprove na ${HUB} → Vendas → Pix aguardando)`,
    ].join("\n"),
  noStockAlert: (store: string, product: string) => `⚠️ *${store}*: venda paga de *${product}* sem estoque suficiente. O valor que faltou virou saldo do cliente. Reponha o estoque!`,
  waDown: (store: string) => `📵 O WhatsApp da loja *${store}* desconectou. Estou tentando reconectar sozinho. Se não voltar, abra a ${HUB} e escaneie o QR Code de novo.`,
  waLoggedOut: (store: string) => `📵 O número da loja *${store}* foi desconectado pelo celular (sessão encerrada). Abra a ${HUB} e escaneie o QR Code de novo.`,
  waConnected: (store: string, phone: string) => `✅ WhatsApp conectado! A loja *${store}* agora atende pelo número +${phone}.`,
  humanRequestedAlert: (store: string, customer: string) => `🙋 *${store}*: o cliente ${customer} pediu atendente. O bot ficou em silêncio nessa conversa por 12 h (ou até você devolver ao bot na ${HUB}).`,
  approvedOk: (code: string) => `✅ Pedido ${code} aprovado. A entrega já saiu para o cliente.`,
  approvedNotFound: "❌ Não achei esse pedido aguardando aprovação na sua loja.",

  // ───────────── Loja (cliente final) ─────────────
  storeWelcome: (o: { name: string; welcome: string | null; verified?: boolean; footer?: string | null }) =>
    [
      `🛍 *${o.name}*`,
      o.welcome || "Escolha um produto abaixo. Pagamento por Pix e entrega automática na hora ⚡",
      SEP,
      "*1* 🛒 Catálogo",
      "*2* 🔎 Buscar produto",
      "*3* 📦 Meus pedidos",
      "*4* 💰 Meu saldo",
      "*5* 🙋 Falar com atendente",
      "*6* ℹ️ Como funciona",
      ...(o.footer ? ["", SEP, o.footer] : []),
    ].join("\n"),
  storeHow: [
    "ℹ️ *Como funciona*",
    "1️⃣ Escolha o produto no catálogo.",
    "2️⃣ Informe a quantidade e, se tiver, o cupom.",
    "3️⃣ Pague o Pix (QR Code ou copia e cola).",
    "4️⃣ Pagou, recebeu: a entrega chega aqui no privado na hora.",
    "",
    "*Comandos:* menu · catalogo · buscar texto · pedidos · saldo · painel · suporte · atendente · cancelar",
    "",
    "*0* 🏠 Início",
  ].join("\n"),
  storeClosed: (name: string) => `🔒 A loja *${name}* está temporariamente fechada. Volte mais tarde!`,
  categories: (cats: { name: string; n: number }[]) =>
    ["🗂 *Categorias*", SEP, ...cats.map((c, i) => `*${i + 1}* ${c.name} (${c.n})`), "", "*0* 🏠 Início"].join("\n"),
  products: (title: string, ps: { name: string; price_cents: number; stockLabel: string }[]) =>
    [`🛒 *${title}*`, SEP, ...ps.map((p, i) => `*${i + 1}* ${p.name} · ${brl(p.price_cents)} · ${p.stockLabel}`), "", "_Digite o número do produto._", "*0* ⬅️ Voltar"].join("\n"),
  noProducts: "📭 Nenhum produto disponível no momento.\n\n*0* 🏠 Início",
  product: (o: { name: string; description: string | null; price_cents: number; stockLabel: string; typeLabel: string }) =>
    [
      `🛍 *${o.name}*`,
      SEP,
      ...(o.description ? [`📝 ${o.description}`] : []),
      `💰 *${brl(o.price_cents)}*`,
      `📦 ${o.stockLabel}`,
      `⚡ Entrega: ${o.typeLabel}`,
      SEP,
      "*1* 🛒 Comprar",
      "*0* ⬅️ Voltar",
    ].join("\n"),
  askQty: (max: number) => `🔢 Quantas unidades? (1 a ${max})`,
  badQty: (max: number) => `Quantidade inválida. Digite um número de 1 a ${max}.`,
  askCoupon: "🏷 Tem cupom de desconto? Digite o código ou *0* para pular.",
  couponBad: "❌ Cupom inválido ou esgotado. Digite outro código ou *0* para pular.",
  summary: (o: { product: string; qty: number; subtotal: number; discount: number; total: number; balance: number }) =>
    [
      "🧾 *Resumo do pedido*",
      `${o.qty}x ${o.product}`,
      `Subtotal: ${brl(o.subtotal)}`,
      ...(o.discount ? [`Desconto: −${brl(o.discount)}`] : []),
      `*Total: ${brl(o.total)}*`,
      SEP,
      "*1* 💠 Pagar com Pix",
      ...(o.balance >= o.total ? [`*2* 💰 Pagar com saldo (${brl(o.balance)})`] : []),
      "*0* ❌ Cancelar",
    ].join("\n"),
  pixMp: (total: number) => [`💠 *Pix de ${brl(total)}*`, "Escaneie o QR Code acima ou use o *copia e cola* abaixo.", "⏳ Vale por 30 minutos. A entrega chega aqui sozinha assim que o pagamento cair."].join("\n"),
  pixKey: (total: number, code: string) =>
    [
      `🔑 *Pix de ${brl(total)}* (pedido ${code})`,
      "Copie o código abaixo e pague no app do seu banco.",
      "Depois de pagar, digite *1* (Já paguei). O lojista confere e a entrega sai na hora da aprovação.",
      "Pode mandar o comprovante aqui também.",
    ].join("\n"),
  claimedPaid: "🙌 Anotado! Avisei o lojista. Assim que ele aprovar, a entrega chega aqui.",
  noPayment: "⚠️ Essa loja ainda não ligou o recebimento por Pix. Digite *atendente* para falar com o lojista.",
  outOfStock: "😕 Esse produto acabou de esgotar. Escolha outro no catálogo.",
  orderCancelled: "❌ Pedido cancelado.",
  paidBalance: "💰 Pago com saldo!",
  deliveredHeader: (product: string, qty: number) => `✅ *Pagamento confirmado!*\n📦 Entrega de ${qty}x *${product}*:`,
  deliveryItem: (i: number, total: number, content: string) => (total > 1 ? `*${i}/${total}*\n${content}` : content),
  deliveryGroupAdded: (subject: string) => `👥 Você foi adicionado ao grupo *${subject}*. Bem-vindo(a)!`,
  deliveryGroupInvite: (link: string) => `👥 Não consegui te adicionar direto (privacidade do seu WhatsApp). Entre pelo link: ${link}`,
  deliveryGroupFailed: "👥 Não consegui liberar o grupo automaticamente. Já avisei o lojista, ele vai te adicionar.",
  groupExpiryWarning: (subject: string, exp: Date) => `⏳ Seu acesso ao grupo *${subject}* vence em *${fmtDate(exp)}*. Para continuar, compre de novo no catálogo.`,
  groupExpired: (subject: string) => `⌛ Seu acesso ao grupo *${subject}* terminou. Obrigado! Para voltar, é só comprar de novo.`,
  partialStock: (credit: number) => `⚠️ Parte do pedido ficou sem estoque. Os ${brl(credit)} que faltaram viraram *saldo* na loja para você usar quando quiser.`,
  cashback: (v: number) => `🎁 Você ganhou ${brl(v)} de cashback em saldo!`,
  reviewAsk: "⭐ Como foi sua compra? Dê uma nota de *1* a *5* (ou *pular*).",
  reviewThanks: "🙏 Obrigado pela avaliação!",
  myOrders: (rows: string[]) => (rows.length ? ["📦 *Meus pedidos*", SEP, ...rows, "", "*0* 🏠 Início"].join("\n") : "📦 *Meus pedidos*\nVocê ainda não tem pedidos. Que tal ver o catálogo? Digite *1*."),
  myBalance: (v: number) => `💰 Seu saldo: *${brl(v)}*\nUse na hora de pagar um pedido.\n\n*0* 🏠 Início`,
  clientPanel: (o: { balance: number; orders: number; spent: number }) =>
    ["🖥 *Meu painel de cliente*", `💰 Saldo: *${brl(o.balance)}*`, `📦 Pedidos entregues: ${o.orders}`, `🧾 Total comprado: ${brl(o.spent)}`, "", "*3* Meus pedidos · *1* Catálogo · *0* Início"].join("\n"),
  searchAsk: "🔎 Digite o que você procura:",
  searchNone: "🔎 Nada encontrado. Tente outra palavra ou digite *1* para o catálogo.",
  humanOn: "🙋 Certo! Chamei o atendente. O robô vai ficar quietinho nesta conversa até o lojista responder. Para voltar ao robô digite *menu*.",
  blocked: "🚫 Você não pode comprar nesta loja.",
  notice: (text: string) => `📢 *Novidade*\n${text}`,
};

export function waStatusLabel(s: string): string {
  switch (s) {
    case "conectado": return "🟢 conectado";
    case "aguardando_qr": return "🟡 aguardando QR Code";
    case "caiu": return "🔴 caiu (reconectando)";
    default: return "⚪ não conectado";
  }
}

export const TYPE_LABEL: Record<string, string> = {
  estoque: "📦 Estoque: 1 item diferente por venda",
  link: "🔗 Link: mesmo link pra todos",
  texto: "📝 Texto fixo: mesmo texto pra todos",
  arquivo: "📎 Arquivo: PDF, ZIP, vídeo…",
  grupo: "👥 Acesso a grupo do WhatsApp",
};

export const DELIVERY_LABEL: Record<string, string> = {
  estoque: "automática no privado",
  link: "link no privado, na hora",
  texto: "texto no privado, na hora",
  arquivo: "arquivo no privado, na hora",
  grupo: "você entra no grupo na hora",
};

/** Posts da plataforma em grupos (rodízio). Sem botões: links wa.me no texto. */
export const PLATFORM_POSTS = {
  loja_nova: (store: string, products: number, link: string, central: string) =>
    `🆕 *Loja nova no ${B}!*\n🏪 *${store}* abriu as portas com ${products} produto(s). Pix automático e entrega na hora.\n\n🛍 Abrir a loja: ${link}\n🚀 Criar a minha também: ${central}`,
  oferta_do_dia: (product: string, price: number, store: string, link: string, central: string) =>
    `🔥 *OFERTA DO DIA · ${B}*\n🛍 ${product}\n💰 Por apenas *${brl(price)}*\n🏪 Loja: ${store}\n⚡ Pague no Pix e receba na hora, 24h\n\n🛍 Comprar agora: ${link}\n🚀 Quero ter minha loja: ${central}`,
  sorteio: (days: number, central: string) =>
    `🎁 *SORTEIO SEMANAL · ${B}*\n🔁 Nova rodada começou! Cada amigo que entrar no ${B} pelo seu link = 1 chance. Quanto mais indicar, mais chances.\n🏆 Prêmio: *${days} dias grátis* na sua loja\n📅 Sorteio todo domingo às 18h\n\n🤝 Pegue seu link: ${central} (opção 4 · Indique e ganhe)`,
  compre_sem_medo: (central: string) =>
    `💠 *COMPRE SEM MEDO*\nAqui o pagamento é pelo bot: Pix gerado na hora, entrega automática e suporte se algo der errado.\n👑 ${B} BOT · sua loja automática no WhatsApp\n\n🚀 Criar minha loja grátis: ${central}`,
  planos: (central: string, trialDays: number, monthlyCents?: number | null) =>
    `💸 *Receba do jeito que preferir*\n⚡ Automático: conecte o Mercado Pago e o bot confirma e entrega sozinho\n🔑 Na sua chave Pix: CPF, e-mail ou celular; você confere e aprova\nNos dois, o dinheiro vai direto pra *SUA* conta. Sem taxa por venda da plataforma.\n💎 ${[monthlyCents ? `A partir de ${brl(monthlyCents)}/mês` : "Planos mensais, trimestrais e anuais", trialDays > 0 ? `🎁 ${trialDays} dia(s) grátis` : ""].filter(Boolean).join(" · ")}\n${SEP}\n🚀 Criar minha loja: ${central}`,
};
