import { createMcpHandler } from "@modelcontextprotocol/server";
import { identificar, type ContextoMcp } from "@/lib/mcp/contexto";
import { ALCANCE, CORS, origenPublico, urlMetadatosRecurso } from "@/lib/mcp/oauth";
import { crearServidor } from "@/lib/mcp/servidor";

export const dynamic = "force-dynamic";
/** Leer redes o métricas sale a servicios de fuera y puede tardar. */
export const maxDuration = 60;

/**
 * Punto de entrada de Claude (protocolo MCP sobre HTTP).
 *
 * No guarda estado entre llamadas: cada una trae su token, se identifica y
 * recibe un servidor recién hecho con lo que esa conexión puede usar en ese
 * momento. El manejador atiende tanto a los clientes de la revisión actual
 * del protocolo como a los anteriores, que abren con `initialize`.
 */
const manejador = createMcpHandler(
  ({ authInfo }) => {
    const ctx = authInfo?.extra?.contexto as ContextoMcp | undefined;
    if (!ctx) throw new Error("Llamada sin identificar.");
    return crearServidor(ctx);
  },
  { onerror: (error) => console.warn("[mcp]", error.message) },
);

/** Orígenes de navegador que pueden llamar, además del propio Konnect. */
const ORIGENES = new Set(["https://claude.ai", "https://claude.com"]);

/**
 * Claude llama desde sus servidores y no manda `Origin`. Un `Origin` solo
 * aparece cuando quien llama es una página abierta en un navegador: se acepta
 * la propia aplicación, Claude y las herramientas locales de quien desarrolla.
 */
function origenPermitido(request: Request, propio: string): string | null | false {
  const origen = request.headers.get("origin");
  if (!origen) return null;
  if (origen === propio || ORIGENES.has(origen)) return origen;
  try {
    const { hostname } = new URL(origen);
    if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]") return origen;
  } catch {
    // Un origen que no se puede leer se rechaza.
  }
  return false;
}

function conCors(respuesta: Response, origen: string | null): Response {
  if (!origen) return respuesta;
  const cabeceras = new Headers(respuesta.headers);
  for (const [clave, valor] of Object.entries(CORS)) cabeceras.set(clave, valor);
  cabeceras.set("Access-Control-Allow-Origin", origen);
  cabeceras.set("Vary", "Origin");
  return new Response(respuesta.body, { status: respuesta.status, headers: cabeceras });
}

function json(cuerpo: unknown, estado: number, cabeceras: Record<string, string> = {}): Response {
  return Response.json(cuerpo, {
    status: estado,
    headers: { "Cache-Control": "no-store", ...cabeceras },
  });
}

async function atender(request: Request): Promise<Response> {
  const propio = origenPublico(request.headers, request.url);

  const origen = origenPermitido(request, propio);
  if (origen === false) return json({ error: "Origen no permitido." }, 403);

  const quien = await identificar(request, propio);

  if (!quien.ok) {
    if (quien.motivo === "sin_permiso") {
      // El token es bueno; lo que falta es el permiso. Volver a conectar no
      // lo arreglaría, así que no se pide.
      return conCors(
        json(
          {
            error: "access_denied",
            error_description:
              "El rol de esta cuenta ya no permite usar conexiones con Claude, o el módulo está apagado.",
          },
          403,
        ),
        origen,
      );
    }

    // El 401 dice dónde está el documento que explica cómo autorizarse: con
    // eso Claude abre la pantalla de conexión.
    const reto = [
      `Bearer resource_metadata="${urlMetadatosRecurso(propio)}"`,
      `scope="${ALCANCE.leer} ${ALCANCE.escribir}"`,
      ...(quien.motivo === "token_invalido"
        ? ['error="invalid_token"', 'error_description="El token no vale o caducó."']
        : []),
    ].join(", ");

    return conCors(
      json(
        {
          error: quien.motivo === "token_invalido" ? "invalid_token" : "unauthorized",
          error_description: "Hace falta conectar con una cuenta de Konnect.",
        },
        401,
        { "WWW-Authenticate": reto },
      ),
      origen,
    );
  }

  const { ctx } = quien;
  const respuesta = await manejador.fetch(request, {
    authInfo: {
      // El token real no se pasa adentro: nadie lo necesita ya.
      token: ctx.conexion.id,
      clientId: ctx.conexion.id,
      scopes: ctx.conexion.nivel === "completo" ? [ALCANCE.leer, ALCANCE.escribir] : [ALCANCE.leer],
      extra: { contexto: ctx },
    },
  });

  return conCors(respuesta, origen);
}

export { atender as GET, atender as POST, atender as DELETE };

export function OPTIONS(request: Request) {
  const propio = origenPublico(request.headers, request.url);
  const origen = origenPermitido(request, propio);
  if (!origen) return new Response(null, { status: origen === false ? 403 : 204 });
  return conCors(new Response(null, { status: 204 }), origen);
}
