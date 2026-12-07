import { BufferJSON, initAuthCreds, proto, type AuthenticationCreds, type AuthenticationState, type SignalDataTypeMap } from "@whiskeysockets/baileys";
import type { Db } from "../db/db.js";
import type { Crypto } from "../lib/crypto.js";

/**
 * Sessão do WhatsApp guardada no PostgreSQL, criptografada (AES-256-GCM).
 * Uma sessão por número: 'central' ou o id da loja. Sobrevive a reinícios do servidor/contêiner.
 */
export async function usePgAuthState(db: Db, crypto: Crypto, session: string): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void>; clear: () => Promise<void> }> {
  const read = async (k: string): Promise<any> => {
    const r = await db.one<{ v_enc: string }>("SELECT v_enc FROM wa_auth WHERE session = $1 AND k = $2", [session, k]);
    return r ? JSON.parse(crypto.decrypt(r.v_enc), BufferJSON.reviver) : null;
  };
  const write = async (k: string, v: unknown) => {
    await db.query(
      "INSERT INTO wa_auth (session, k, v_enc) VALUES ($1,$2,$3) ON CONFLICT (session, k) DO UPDATE SET v_enc = EXCLUDED.v_enc",
      [session, k, crypto.encrypt(JSON.stringify(v, BufferJSON.replacer))]);
  };
  const del = async (k: string) => { await db.query("DELETE FROM wa_auth WHERE session = $1 AND k = $2", [session, k]); };

  const creds: AuthenticationCreds = (await read("creds")) || initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const out: { [id: string]: SignalDataTypeMap[T] } = {};
          for (const id of ids) {
            let v = await read(`${type}-${id}`);
            if (type === "app-state-sync-key" && v) v = proto.Message.AppStateSyncKeyData.fromObject(v);
            if (v) out[id] = v;
          }
          return out;
        },
        set: async (data: any) => {
          for (const type of Object.keys(data)) {
            for (const id of Object.keys(data[type] ?? {})) {
              const v = data[type][id];
              if (v) await write(`${type}-${id}`, v); else await del(`${type}-${id}`);
            }
          }
        },
      },
    },
    saveCreds: () => write("creds", creds),
    clear: async () => { await db.query("DELETE FROM wa_auth WHERE session = $1", [session]); },
  };
}
