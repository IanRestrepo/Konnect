import { revocarPorToken } from "@/lib/conexiones";
import { preflight, respuestaOAuth } from "@/lib/mcp/oauth";

export const dynamic = "force-dynamic";

/**
 * Revocación (RFC 7009): quien tiene un token puede pedir que deje de valer.
 * Es lo que hace Claude cuando la persona quita el conector. Responde siempre
 * igual, exista o no el token.
 */
export async function POST(request: Request) {
  const campos = new URLSearchParams(await request.text().catch(() => ""));
  const token = campos.get("token");
  if (token) await revocarPorToken(token);
  return respuestaOAuth({});
}

export function OPTIONS() {
  return preflight();
}
