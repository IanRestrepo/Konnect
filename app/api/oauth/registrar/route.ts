import { z } from "zod";
import { registrarCliente } from "@/lib/conexiones";
import { errorOAuth, preflight, respuestaOAuth, retornoRegistrable } from "@/lib/mcp/oauth";

export const dynamic = "force-dynamic";

/** Un alta legítima ocupa unos cientos de bytes. */
const MAX_CUERPO = 8_000;

const schema = z.object({
  redirect_uris: z
    .array(z.string().max(500))
    .min(1, "Falta al menos una dirección de retorno.")
    .max(10, "Demasiadas direcciones de retorno."),
  client_name: z.string().max(300).optional(),
});

/**
 * Registro dinámico de clientes (RFC 7591).
 *
 * Claude se da de alta aquí solo, antes de pedir permiso a nadie. Es una ruta
 * abierta: registrarse no concede acceso, solo deja apuntado a dónde se podrá
 * devolver a la persona cuando ella autorice. Por eso lo único que se vigila
 * son esas direcciones.
 */
export async function POST(request: Request) {
  const texto = await request.text().catch(() => "");
  if (texto.length > MAX_CUERPO) {
    return errorOAuth("invalid_client_metadata", "La petición es demasiado grande.");
  }

  let body: unknown = null;
  try {
    body = JSON.parse(texto);
  } catch {
    // Se queda en null y falla la validación de abajo.
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return errorOAuth(
      "invalid_client_metadata",
      parsed.error.issues[0]?.message ?? "Datos inválidos.",
    );
  }

  const redirectUris = [...new Set(parsed.data.redirect_uris)];
  if (!redirectUris.every(retornoRegistrable)) {
    return errorOAuth(
      "invalid_redirect_uri",
      "Las direcciones de retorno tienen que ser https, o http hacia el propio equipo.",
    );
  }

  // El nombre lo escribe quien se registra: se limpia y se acorta, y en la
  // pantalla de permiso se enseña como texto, nunca como algo comprobado.
  const name = (parsed.data.client_name ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 80);

  const cliente = await registrarCliente({ name, redirectUris });
  if (!cliente) {
    return errorOAuth("temporarily_unavailable", "Demasiadas altas seguidas. Prueba en un rato.", 429);
  }

  return respuestaOAuth(
    {
      client_id: cliente.id,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: cliente.name,
      redirect_uris: cliente.redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    201,
  );
}

export function OPTIONS() {
  return preflight();
}
