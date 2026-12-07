import type { AppCtx } from "../ctx.js";
import { CENTRAL } from "../ctx.js";
import type { InboundMessage } from "../wa/transport.js";
import { handleCentral } from "./central.js";
import { handleStorefront } from "./storefront.js";
import { recordError } from "../errors.js";

/** Ponto de entrada de toda mensagem privada recebida. Erros não derrubam a conexão. */
export async function routeInbound(ctx: AppCtx, msg: InboundMessage): Promise<void> {
  if (!msg.text && !msg.hasMedia) return;
  try {
    if (msg.session === CENTRAL) await handleCentral(ctx, msg);
    else await handleStorefront(ctx, msg);
  } catch (e) {
    // erro num handler NUNCA sobe: a conexão do WhatsApp continua de pé
    await recordError(ctx, "mensagem", e, msg.session).catch(() => {});
  }
}
