import { metadatosAutorizacion, origenPublico, preflight, respuestaOAuth } from "@/lib/mcp/oauth";

export const dynamic = "force-dynamic";

/**
 * Documento público del servidor de autorización: dónde se pide permiso, dónde
 * se canjea y qué métodos se aceptan. Algunos clientes lo piden con una ruta
 * detrás; es el mismo documento.
 */
export function GET(request: Request) {
  return respuestaOAuth(metadatosAutorizacion(origenPublico(request.headers, request.url)));
}

export function OPTIONS() {
  return preflight();
}
