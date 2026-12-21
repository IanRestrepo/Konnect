import { NextResponse } from "next/server";
import { z } from "zod";
import { crearCodigo } from "@/lib/conexiones";
import { urlDeVuelta, validarPeticion } from "@/lib/mcp/autorizacion";
import { origenPublico } from "@/lib/mcp/oauth";
import { hasPermission, isDeveloper } from "@/lib/permissions";
import { getSession } from "@/lib/session";
import { getDisabledModules } from "@/lib/store";

export const dynamic = "force-dynamic";

const texto = z.string().max(2100).nullable().default(null);

const schema = z.object({
  decision: z.enum(["permitir", "cancelar"]),
  nivel: z.enum(["lectura", "completo"]).default("lectura"),
  response_type: texto,
  client_id: texto,
  redirect_uri: texto,
  code_challenge: texto,
  code_challenge_method: texto,
  state: texto,
  scope: texto,
  resource: texto,
});

/**
 * La decisión de la pantalla de permiso. Es la única parte de la conexión que
 * pide la sesión de la persona: de aquí sale el código que Claude canjea.
 */
export async function POST(request: Request) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Tu sesión caducó. Vuelve a entrar." }, { status: 401 });
  }

  // Solo vale si el botón se pulsó en la propia pantalla de Konnect. Otra web
  // no puede mandar esta petición a nombre de quien tiene la sesión abierta.
  const origen = origenPublico(request.headers, request.url);
  if (request.headers.get("origin") !== origen) {
    return NextResponse.json({ error: "La petición no viene de Konnect." }, { status: 403 });
  }

  const body = await request.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Datos inválidos." },
      { status: 400 },
    );
  }

  const { decision, nivel, ...campos } = parsed.data;
  const validacion = await validarPeticion(campos, origen);
  if (!validacion.ok) {
    return NextResponse.json({ error: validacion.error }, { status: 400 });
  }
  const { peticion } = validacion;

  if (decision === "cancelar") {
    return NextResponse.json({
      redirigir: urlDeVuelta(peticion.redirectUri, origen, peticion.state, {
        error: "access_denied",
        descripcion: "La persona no permitió la conexión.",
      }),
    });
  }

  const apagado =
    !isDeveloper(session.permissions) && (await getDisabledModules()).includes("ver_conexiones");
  if (!hasPermission(session.permissions, "ver_conexiones") || apagado) {
    return NextResponse.json(
      { error: "Tu rol no permite conectar Claude con Konnect." },
      { status: 403 },
    );
  }

  const code = await crearCodigo({
    clientId: peticion.cliente.id,
    userId: session.userId,
    redirectUri: peticion.redirectUri,
    codeChallenge: peticion.codeChallenge,
    // Nunca más de lo que el cliente pidió, elija lo que elija la pantalla.
    level: peticion.nivelMaximo === "lectura" ? "lectura" : nivel,
    resource: peticion.resource,
  });

  return NextResponse.json(
    { redirigir: urlDeVuelta(peticion.redirectUri, origen, peticion.state, { code }) },
    { headers: { "Cache-Control": "no-store" } },
  );
}
