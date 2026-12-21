import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { registrar } from "@/lib/audit";
import { crearLlave, listarConexiones } from "@/lib/conexiones";
import { hasPermission } from "@/lib/permissions";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

/** Tope por persona. Una llave por equipo donde se usa Claude Code; más es descuido. */
const MAX_LLAVES = 10;

const schema = z.object({
  name: z
    .string({ error: "Ponle un nombre a la llave." })
    .trim()
    .min(1, "Ponle un nombre a la llave.")
    .max(60, "El nombre es demasiado largo."),
  level: z.enum(["lectura", "completo"], { error: "Elige el nivel de acceso." }),
});

/**
 * Crea una llave personal. La llave viaja en esta respuesta y en ninguna otra:
 * después solo queda su huella y sus cuatro últimos caracteres.
 */
export async function POST(request: Request) {
  const session = await getSession();
  if (!session || !hasPermission(session.permissions, "ver_conexiones")) {
    return NextResponse.json(
      { error: "Tu rol no permite conectar Claude con Konnect." },
      { status: 403 },
    );
  }

  const body = await request.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Datos inválidos." },
      { status: 400 },
    );
  }

  const propias = await listarConexiones({ userId: session.userId });
  if (propias.filter((c) => c.kind === "llave").length >= MAX_LLAVES) {
    return NextResponse.json(
      { error: `Ya tienes ${MAX_LLAVES} llaves. Revoca alguna antes de crear otra.` },
      { status: 400 },
    );
  }

  const { conexion, llave } = await crearLlave({
    userId: session.userId,
    name: parsed.data.name,
    level: parsed.data.level,
  });

  await registrar({
    actorId: session.userId,
    actorName: session.name,
    action: "conexion.llave",
    entity: "connection",
    entityId: conexion.id,
    entityLabel: conexion.name,
    detail: conexion.level === "completo" ? "Acceso completo" : "Solo lectura",
  });

  revalidatePath("/conexiones");
  return NextResponse.json(
    { connection: conexion, key: llave },
    { status: 201, headers: { "Cache-Control": "no-store" } },
  );
}
