import { headers } from "next/headers";
import { ConnectionsView, type Capacidad } from "@/app/conexiones/connections-view";
import { listarConexiones } from "@/lib/conexiones";
import type { ContextoMcp } from "@/lib/mcp/contexto";
import { herramientasDe } from "@/lib/mcp/herramientas";
import { origenPublico, direccionLocal, urlMcp } from "@/lib/mcp/oauth";
import { PERMISSIONS } from "@/lib/permissions";
import { can, requirePermission } from "@/lib/session";
import { getDisabledModules } from "@/lib/store";

export const metadata = { title: "Conexiones — Konnect" };
export const dynamic = "force-dynamic";

export default async function ConexionesPage() {
  const session = await requirePermission("ver_conexiones");
  const origen = origenPublico(await headers());

  const veEquipo = can(session, "gestionar_usuarios");
  const [todas, apagados] = await Promise.all([
    listarConexiones(veEquipo ? {} : { userId: session.userId }),
    getDisabledModules(),
  ]);

  // Lo que Claude tendría a mano con este rol y acceso completo, por módulo.
  // Sale de la misma función que arma el servidor: no puede decir otra cosa.
  const ctx: ContextoMcp = {
    session,
    conexion: { id: "", tipo: "oauth", nivel: "completo", nombre: "" },
    apagados,
    origen,
  };
  const porModulo = new Map<number, Capacidad>();
  for (const h of herramientasDe(ctx)) {
    // El primer permiso de cada herramienta es el de su página.
    const orden = PERMISSIONS.findIndex((p) => p.id === h.permisos[0]);
    const fila = porModulo.get(orden) ?? {
      modulo: PERMISSIONS[orden]?.label ?? "General",
      consultar: 0,
      cambiar: 0,
    };
    if (h.escribe) fila.cambiar += 1;
    else fila.consultar += 1;
    porModulo.set(orden, fila);
  }
  // En el orden del menú, no en el que se registraron las herramientas.
  const capacidades = [...porModulo.entries()].sort(([a], [b]) => a - b).map(([, fila]) => fila);

  return (
    <ConnectionsView
      direccion={urlMcp(origen)}
      esLocal={direccionLocal(origen)}
      propias={todas.filter((c) => c.userId === session.userId)}
      equipo={veEquipo ? todas.filter((c) => c.userId !== session.userId) : null}
      capacidades={capacidades}
      rol={session.roleName}
    />
  );
}
