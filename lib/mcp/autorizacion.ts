import { buscarCliente, type ClienteMcp, type NivelConexion } from "@/lib/conexiones";
import { ALCANCE, recursoPropio, retornoCoincide, direccionLocal, urlMcp } from "@/lib/mcp/oauth";

/**
 * La petición con la que Claude trae a la persona a la pantalla de permiso.
 *
 * Llega entera en la dirección, así que cualquiera puede fabricar una. Se
 * comprueba dos veces con esta misma función: al pintar la pantalla y otra vez
 * al pulsar «Permitir», porque lo que vuelve del navegador tampoco es de fiar.
 */

export const CAMPOS_AUTORIZACION = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "scope",
  "resource",
] as const;

export type CamposAutorizacion = Record<(typeof CAMPOS_AUTORIZACION)[number], string | null>;

/** A dónde vuelve la persona al terminar. Es lo único que dice quién pide el acceso. */
export type Destino = {
  /** `claude`: la web de Claude. `equipo`: una aplicación en este mismo ordenador. */
  tipo: "claude" | "equipo" | "otro";
  host: string;
};

export type PeticionAutorizacion = {
  cliente: ClienteMcp;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  resource: string;
  /** Lo más que se puede conceder: lo que el cliente pidió. */
  nivelMaximo: NivelConexion;
  destino: Destino;
};

export type Validacion =
  | { ok: true; peticion: PeticionAutorizacion }
  /**
   * `devolver` dice si el fallo se le puede contar al cliente volviendo a su
   * dirección. Si lo que falla es el propio cliente o esa dirección, no: se
   * estaría mandando a la persona a un sitio que nadie ha comprobado.
   */
  | { ok: false; error: string; devolver: string | null };

/** Dominios desde los que Claude recoge la respuesta. */
const DE_CLAUDE = new Set(["claude.ai", "claude.com"]);

/** S256 en base64url siempre mide 43 caracteres. */
const RETO = /^[A-Za-z0-9_-]{43}$/;

function destinoDe(redirectUri: string): Destino {
  const url = new URL(redirectUri);
  if (direccionLocal(redirectUri)) return { tipo: "equipo", host: url.host };
  if (url.protocol === "https:" && DE_CLAUDE.has(url.hostname)) {
    return { tipo: "claude", host: url.host };
  }
  return { tipo: "otro", host: url.host };
}

export async function validarPeticion(
  campos: CamposAutorizacion,
  origen: string,
): Promise<Validacion> {
  const cliente = campos.client_id ? await buscarCliente(campos.client_id) : null;
  if (!cliente) {
    return {
      ok: false,
      error: "La aplicación que pide el acceso no está registrada. Vuelve a Claude y conecta de nuevo.",
      devolver: null,
    };
  }

  const redirectUri = campos.redirect_uri;
  if (!redirectUri || !retornoCoincide(cliente.redirectUris, redirectUri)) {
    return {
      ok: false,
      error: "La dirección a la que habría que volver no es la que esta aplicación registró.",
      devolver: null,
    };
  }

  // A partir de aquí la dirección de retorno está comprobada.
  const fallo = (error: string): Validacion => ({ ok: false, error, devolver: redirectUri });

  if (campos.response_type !== "code") {
    return fallo("La solicitud pide un tipo de respuesta que Konnect no da.");
  }
  if (campos.code_challenge_method !== "S256" || !RETO.test(campos.code_challenge ?? "")) {
    return fallo("La solicitud no trae la comprobación de seguridad que Konnect exige (PKCE).");
  }
  if (!recursoPropio(campos.resource, origen)) {
    return fallo("La solicitud pide acceso a otro servidor, no a este Konnect.");
  }
  if ((campos.state ?? "").length > 2000) {
    return fallo("La solicitud trae un dato demasiado largo.");
  }

  // Sin alcance pedido se ofrece todo; si solo pidió leer, no se le da más.
  const pedido = (campos.scope ?? "").split(/\s+/).filter(Boolean);
  const soloLeer = pedido.includes(ALCANCE.leer) && !pedido.includes(ALCANCE.escribir);

  return {
    ok: true,
    peticion: {
      cliente,
      redirectUri,
      codeChallenge: campos.code_challenge ?? "",
      state: campos.state,
      resource: campos.resource ?? urlMcp(origen),
      nivelMaximo: soloLeer ? "lectura" : "completo",
      destino: destinoDe(redirectUri),
    },
  };
}

/**
 * La dirección de vuelta al cliente, con el resultado. `iss` dice quién
 * responde, para que el cliente no acepte una respuesta de otro servidor.
 */
export function urlDeVuelta(
  redirectUri: string,
  origen: string,
  state: string | null,
  resultado: { code: string } | { error: string; descripcion: string },
): string {
  const url = new URL(redirectUri);
  if ("code" in resultado) {
    url.searchParams.set("code", resultado.code);
  } else {
    url.searchParams.set("error", resultado.error);
    url.searchParams.set("error_description", resultado.descripcion);
  }
  if (state) url.searchParams.set("state", state);
  url.searchParams.set("iss", origen);
  return url.toString();
}
