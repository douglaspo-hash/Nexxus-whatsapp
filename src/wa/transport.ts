/** O que o app precisa de uma conexão de WhatsApp (implementado com Baileys; nos testes, um falso). */
export interface WaTransport {
  readonly connected: boolean;
  sendText(jid: string, text: string): Promise<void>;
  sendImage(jid: string, data: Buffer, mime: string, caption?: string): Promise<void>;
  sendDocument(jid: string, data: Buffer, mime: string, fileName: string, caption?: string): Promise<void>;
  /** "digitando…" */
  typing(jid: string, on: boolean): Promise<void>;
  /** Retorna o status do WhatsApp para o participante ("200" = ok, "403" = privacidade etc.) */
  groupAdd(groupJid: string, participantJid: string): Promise<string>;
  groupRemove(groupJid: string, participantJid: string): Promise<string>;
  groupInviteCode(groupJid: string): Promise<string | null>;
  /** Grupos em que o número já é membro (o bot nunca entra em grupo sozinho). */
  listGroups(): Promise<{ jid: string; subject: string; isAdmin: boolean }[]>;
}

export interface InboundMessage {
  session: string;           // 'central' ou id da loja
  jid: string;               // quem mandou (privado)
  phone: string | null;      // telefone em dígitos, quando conhecido
  pushName: string | null;
  text: string;
  hasMedia: boolean;
}
