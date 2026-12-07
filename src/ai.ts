/**
 * IA opcional para tirar dúvidas sobre o catálogo. DESLIGADA por padrão.
 * Para ligar: implemente um AiProvider (ex.: Cerebras, Mistral, OpenAI) e
 * selecione por AI_PROVIDER. A loja também precisa ativar em Central da Loja.
 */
export interface AiProvider {
  readonly enabled: boolean;
  answer(input: { storeName: string; catalog: string; question: string }): Promise<string | null>;
}

export const disabledAi: AiProvider = { enabled: false, async answer() { return null; } };

export function makeAi(provider: string): AiProvider {
  switch (provider) {
    case "none":
    case "":
      return disabledAi;
    default:
      // Ponto de extensão: adicione aqui o provedor escolhido.
      return disabledAi;
  }
}
