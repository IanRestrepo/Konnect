import { revalidatePath } from "next/cache";
import { registrar } from "@/lib/audit";
import { canjearCodigo, renovarTokens, type TokensEmitidos } from "@/lib/conexiones";
import {
  ALCANCE,
  errorOAuth,
  origenPublico,
  preflight,
  recursoPropio,
  respuestaOAuth,
} from "@/lib/mcp/oauth";

export const dynamic = "force-dynamic";

/** Lee el formulario; se admite también JSON, que algunos clientes mandan. */
async function leerCampos(request: Request): Promise<URLSearchParams> {
  const texto = await request.text().catch(() => "");
  if (request.headers.get("content-type")?.includes("application/json")) {
    try {
      const datos: unknown = JSON.parse(texto);
      const campos = new URLSearchParams();
      if (typeof datos === "object" && datos !== null) {
        for (const [clave, valor] of Object.entries(datos)) {
          if (typeof valor === "string") campos.set(clave, valor);
        }
      }
      return campos;
    } catch {
      return new URLSearchParams();
    }
  }
  return new URLSearchParams(texto);
}

function respuestaTokens(tokens: TokensEmitidos) {
  return respuestaOAuth({
    access_token: tokens.acceso,
    token_type: "Bearer",
    expires_in: tokens.caducaEn,
    refresh_token: tokens.refresco,
    // Lo concedido, que puede ser menos de lo pedido: la persona elige el
    // alcance en la pantalla de permiso.
    scope:
      tokens.nivel === "completo" ? `${ALCANCE.leer} ${ALCANCE.escribir}` : ALCANCE.leer,
  });
}

/**
 * Punto de token: canjea el código de autorización y renueva el acceso.
 *
 * Ante cualquier fallo responde lo mismo, `invalid_grant`, sin decir cuál de
 * las comprobaciones no pasó: a quien prueba códigos no hay que darle pistas.
 */
export async function POST(request: Request) {
  const campos = await leerCampos(request);
  const tipo = campos.get("grant_type");

  // Los tokens de aquí solo valen para este servidor. Si el cliente dice para
  // cuál los quiere y no es este, se le dice que no en vez de dárselos igual.
  if (!recursoPropio(campos.get("resource"), origenPublico(request.headers, request.url))) {
    return errorOAuth("invalid_target", "Estos tokens solo se emiten para este Konnect.");
  }

  if (tipo === "authorization_code") {
    const codigo = campos.get("code");
    const clientId = campos.get("client_id");
    const verificador = campos.get("code_verifier");
    if (!codigo || !clientId || !verificador) {
      return errorOAuth("invalid_request", "Faltan code, client_id o code_verifier.");
    }

    const canje = await canjearCodigo({
      codigo,
      clientId,
      redirectUri: campos.get("redirect_uri"),
      verificador,
    });
    if (!canje.ok) return errorOAuth("invalid_grant", "El código no vale, caducó o ya se usó.");

    // La conexión nace aquí, no en la pantalla de permiso: hasta que Claude
    // canjea el código no hay nada conectado.
    await registrar({
      actorId: canje.conexion.userId,
      actorName: canje.conexion.userName,
      action: "conexion.creada",
      entity: "connection",
      entityId: canje.conexion.id,
      entityLabel: canje.conexion.name,
      detail: canje.conexion.level === "completo" ? "Acceso completo" : "Solo lectura",
    });
    revalidatePath("/conexiones");

    return respuestaTokens(canje.tokens);
  }

  if (tipo === "refresh_token") {
    const refresco = campos.get("refresh_token");
    if (!refresco) return errorOAuth("invalid_request", "Falta refresh_token.");

    const canje = await renovarTokens({ refresco, clientId: campos.get("client_id") });
    if (!canje.ok) {
      return errorOAuth("invalid_grant", "La conexión caducó o se revocó. Hay que volver a conectar.");
    }
    return respuestaTokens(canje.tokens);
  }

  return errorOAuth("unsupported_grant_type", "Solo se admite authorization_code y refresh_token.");
}

export function OPTIONS() {
  return preflight();
}
