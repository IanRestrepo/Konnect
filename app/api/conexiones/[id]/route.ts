import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { registrar } from "@/lib/audit";
import { buscarConexion, revocarConexion } from "@/lib/conexiones";
import { hasPermission } from "@/lib/permissions";
import { getSession } from "@/lib/session";

export const dynamic = "force-dynamic";

/**
 * Corta una conexión. Cada quien las suyas —aunque ya no tenga el permiso de
 * Conexiones: cerrar una puerta propia no se le niega a nadie—, y quien
 * gestiona usuarios, las de cualquiera.
 */
export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Sesión no válida." }, { status: 401 });
  }

  const { id } = await params;
  const conexion = await buscarConexion(id);
  const ajena = conexion && conexion.userId !== session.userId;

  // A quien no puede verla se le responde igual que si no existiera.
  if (!conexion || (ajena && !hasPermission(session.permissions, "gestionar_usuarios"))) {
    return NextResponse.json({ error: "Esa conexión ya no existe." }, { status: 404 });
  }

  await revocarConexion(id);

  await registrar({
    actorId: session.userId,
    actorName: session.name,
    action: "conexion.revocada",
    entity: "connection",
    entityId: conexion.id,
    entityLabel: conexion.name,
    detail: ajena ? `Era de ${conexion.userName}` : undefined,
  });

  revalidatePath("/conexiones");
  return NextResponse.json({ ok: true });
}
