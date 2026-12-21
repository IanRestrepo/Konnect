import { NextResponse } from "next/server";

/**
 * Piezas comunes de la autorización de conexiones (OAuth 2.1).
 *
 * Konnect hace aquí de las dos cosas a la vez: del servidor que guarda los
 * datos (`/api/mcp`) y del que autoriza a entrar. Claude descubre el segundo a
 * partir del primero leyendo dos documentos públicos; lo que dicen esos
 * documentos tiene que coincidir al carácter con lo que luego se comprueba.
 */

export const RUTA_MCP = "/api/mcp";

/** `leer` consulta; `escribir` además cambia. `offline_access` pide el token de refresco. */
export const ALCANCE = { leer: "leer", escribir: "escribir" } as const;

/**
 * La dirección pública de Konnect, sin barra final.
 *
 * Se saca de la propia petición, y no de una variable fija, porque Claude
 * exige que el recurso anunciado sea exactamente la dirección que la persona
 * pegó: si Konnect responde en dos dominios, cada uno tiene que anunciarse a sí
 * mismo. `KONNECT_URL` queda para cuando hay delante un proxy que no pasa el
 * dominio original.
 */
export function origenPublico(cabeceras: Headers, respaldo?: string): string {
  const fijo = process.env.KONNECT_URL?.trim().replace(/\/+$/, "");
  if (fijo) return fijo;

  const primero = (valor: string | null) => valor?.split(",")[0]?.trim() || null;
  const url = respaldo ? new URL(respaldo) : null;

  const host = primero(cabeceras.get("x-forwarded-host")) ?? cabeceras.get("host") ?? url?.host;
  if (!host) return url?.origin ?? "";

  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  const protocolo =
    primero(cabeceras.get("x-forwarded-proto")) ??
    url?.protocol.replace(":", "") ??
    (local ? "http" : "https");

  return `${protocolo}://${host}`;
}

export function urlMcp(origen: string): string {
  return `${origen}${RUTA_MCP}`;
}

/** Documento que dice quién autoriza el acceso a `/api/mcp` (RFC 9728). */
export function metadatosRecurso(origen: string) {
  return {
    resource: urlMcp(origen),
    authorization_servers: [origen],
    // Sin `offline_access`: lo anuncia el servidor de autorización, no el recurso.
    scopes_supported: [ALCANCE.leer, ALCANCE.escribir],
    bearer_methods_supported: ["header"],
    resource_name: "Konnect",
  };
}

/** Documento del servidor de autorización (RFC 8414). */
export function metadatosAutorizacion(origen: string) {
  return {
    issuer: origen,
    authorization_endpoint: `${origen}/oauth/autorizar`,
    token_endpoint: `${origen}/api/oauth/token`,
    registration_endpoint: `${origen}/api/oauth/registrar`,
    revocation_endpoint: `${origen}/api/oauth/revocar`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    // Claude es un cliente público: no guarda secreto, se defiende con PKCE.
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: [ALCANCE.leer, ALCANCE.escribir, "offline_access"],
    authorization_response_iss_parameter_supported: true,
  };
}

/** Dónde está el primer documento. Va en el 401 para que Claude sepa por dónde empezar. */
export function urlMetadatosRecurso(origen: string): string {
  return `${origen}/.well-known/oauth-protected-resource${RUTA_MCP}`;
}

/* ---------------- Direcciones de retorno ---------------- */

function esLocal(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * Si una dirección de retorno se puede registrar: https, o http solo hacia el
 * propio equipo (así vuelve Claude Code, que escucha en un puerto local).
 */
export function retornoRegistrable(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && esLocal(url.hostname);
}

/**
 * Si una dirección apunta al propio equipo. En una dirección de retorno quiere
 * decir que no hay dominio que diga de quién es la aplicación; en la de
 * Konnect, que desde internet no se llega.
 */
export function direccionLocal(uri: string): boolean {
  try {
    return esLocal(new URL(uri).hostname);
  } catch {
    return false;
  }
}

/**
 * Si la dirección pedida es una de las registradas. Coincidencia exacta, con
 * una sola salvedad: hacia el propio equipo el puerto no cuenta, porque Claude
 * Code abre uno distinto cada vez.
 */
export function retornoCoincide(registradas: string[], pedida: string): boolean {
  if (registradas.includes(pedida)) return true;

  let url: URL;
  try {
    url = new URL(pedida);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" || !esLocal(url.hostname)) return false;

  return registradas.some((r) => {
    try {
      const otra = new URL(r);
      return (
        otra.protocol === "http:" &&
        esLocal(otra.hostname) &&
        otra.hostname === url.hostname &&
        otra.pathname === url.pathname &&
        otra.search === url.search
      );
    } catch {
      return false;
    }
  });
}

/**
 * Si el recurso para el que se pide el token es este servidor (RFC 8707).
 * Claude manda la dirección tal como la pegó la persona; se acepta con o sin
 * barra final. Sin recurso, se entiende que es este: no hay otro.
 */
export function recursoPropio(recurso: string | null, origen: string): boolean {
  if (!recurso) return true;
  try {
    const url = new URL(recurso);
    return url.origin === origen && url.pathname.replace(/\/+$/, "") === RUTA_MCP;
  } catch {
    return false;
  }
}

/* ---------------- Respuestas ---------------- */

/**
 * Cabeceras para que una herramienta que corre en un navegador (el inspector
 * de MCP, por ejemplo) pueda llamar. Abrirlo a cualquier origen es seguro
 * aquí porque ninguna de estas rutas mira la cookie: sin token en la cabecera
 * no hay nada que otra web pueda aprovechar.
 */
export const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, content-type, accept, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, last-event-id",
  "Access-Control-Expose-Headers": "www-authenticate, mcp-session-id",
  "Access-Control-Max-Age": "86400",
};

export function preflight(): Response {
  return new Response(null, { status: 204, headers: CORS });
}

/** Respuesta JSON pública: con CORS y sin caché, que aquí viajan tokens. */
export function respuestaOAuth(cuerpo: unknown, estado = 200): NextResponse {
  return NextResponse.json(cuerpo, {
    status: estado,
    headers: { ...CORS, "Cache-Control": "no-store", Pragma: "no-cache" },
  });
}

/** Error con el formato que fija OAuth: un código estable y una frase para quien depura. */
export function errorOAuth(codigo: string, descripcion: string, estado = 400): NextResponse {
  return respuestaOAuth({ error: codigo, error_description: descripcion }, estado);
}
