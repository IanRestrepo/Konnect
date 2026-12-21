import { NextResponse } from "next/server";
import { RUTA_MCP, metadatosRecurso, origenPublico, preflight, respuestaOAuth } from "@/lib/mcp/oauth";

export const dynamic = "force-dynamic";

/**
 * Documento público que dice quién autoriza el acceso a `/api/mcp`.
 *
 * Claude lo busca con la ruta del servidor detrás y, si no lo encuentra, en la
 * raíz. Se responde en las dos y en ninguna otra.
 */
export async function GET(request: Request, { params }: { params: Promise<{ ruta?: string[] }> }) {
  const { ruta = [] } = await params;
  const pedida = `/${ruta.join("/")}`;
  if (pedida !== "/" && pedida !== RUTA_MCP) {
    return NextResponse.json({ error: "No encontrado." }, { status: 404 });
  }

  return respuestaOAuth(metadatosRecurso(origenPublico(request.headers, request.url)));
}

export function OPTIONS() {
  return preflight();
}
