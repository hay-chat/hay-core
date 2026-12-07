/**
 * Omie connection test.
 *
 * Omie authenticates every call with the company's App Key and App Secret in
 * the JSON body: `{ call, app_key, app_secret, param: [...] }`
 * (https://ajuda.omie.com.br/pt-BR/articles/5412721-caracteristicas-e-recomendacoes).
 * The test lists one company (geral/empresas → ListarEmpresas,
 * https://app.omie.com.br/api/v1/geral/empresas/), the lightest read every app can make.
 *
 * Status codes (https://ajuda.omie.com.br/pt-BR/articles/8112984-limites-de-consumo-da-api-do-omie):
 * 406 = API add-on not contracted, 204 = add-on not active, 425 = method blocked
 * for 30 minutes after repeated errors, 429 = too many requests. Business and
 * key errors come back as HTTP 500 with `{ faultstring, faultcode }`.
 */

export const API_BASE_URL = "https://app.omie.com.br/api/v1";

const VALIDATE_TIMEOUT_MS = 15000;

interface OmieFault {
  faultstring?: string;
  faultcode?: string;
  message?: string;
}

interface EmpresasList {
  empresas_cadastro?: Array<{ razao_social?: string; nome_fantasia?: string }>;
}

/**
 * Check the keys against ListarEmpresas. Returns the company name, or throws a
 * message the merchant can act on.
 */
export async function checkConnection(
  appKey: string,
  appSecret: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  let response: Response;
  try {
    response = await fetchImpl(`${API_BASE_URL}/geral/empresas/`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        call: "ListarEmpresas",
        app_key: appKey,
        app_secret: appSecret,
        param: [{ pagina: 1, registros_por_pagina: 1 }],
      }),
      signal: AbortSignal.timeout(VALIDATE_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not reach Omie: ${message}`);
  }

  const text = await response.text().catch(() => "");
  let body: (EmpresasList & OmieFault) | null = null;
  try {
    body = text ? (JSON.parse(text) as EmpresasList & OmieFault) : null;
  } catch {
    body = null;
  }
  const fault = (body?.faultstring || body?.message || "").replace(/^\s*ERROR:\s*/i, "");

  if (response.status === 406) {
    throw new Error(
      "This Omie app does not have the API add-on contracted. Enable it in Omie, under Meus " +
        "Aplicativos, then try again.",
    );
  }
  if (response.status === 204) {
    throw new Error(
      "The API add-on is not active for this Omie app. Activate it in Omie, under Meus " +
        "Aplicativos, then try again.",
    );
  }
  if (response.status === 425) {
    throw new Error(
      "Omie has paused requests from these keys for 30 minutes after repeated errors. Check " +
        "the App Key and App Secret, then try again later.",
    );
  }
  if (response.status === 429) {
    throw new Error("Omie is limiting requests for this account. Try again in a minute.");
  }
  // Asked twice within a minute: Omie only refuses the repeat, so the keys work.
  if (/redundante|j[áa] foi (realizad|solicitad|consultad)/i.test(fault)) return null;
  if (fault) {
    if (/chave de acesso|app_key|app_secret|aplicativo/i.test(fault)) {
      throw new Error(
        "Omie rejected the App Key / App Secret. Copy them again from Omie: Meus Aplicativos → " +
          "the app's gear icon → Resumo do App → Chave de Integração (API).",
      );
    }
    throw new Error(`Omie refused the connection: ${fault}`);
  }
  if (!response.ok) {
    throw new Error(`Omie answered with status ${response.status}. Try again later.`);
  }
  const company = body?.empresas_cadastro?.[0];
  return company?.nome_fantasia || company?.razao_social || null;
}
