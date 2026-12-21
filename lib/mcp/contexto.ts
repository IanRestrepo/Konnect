import type { SessionPayload } from "@/lib/auth";
import { resolverToken, type NivelConexion, type TipoConexion } from "@/lib/conexiones";
import { hasPermission, isDeveloper, type PermissionId } from "@/lib/permissions";
import { getDisabledModules } from "@/lib/store";

/**
 * Quién está detrás de una llamada de Claude y qué puede hacer.
 *
 * Se arma de cero en cada llamada. El token solo dice de quién es la conexión;
 * el rol, los permisos y los módulos apagados se leen de la base en ese
 * momento. Por eso quitarle un permiso a alguien, desactivar su cuenta o apagar
 * un módulo alcanza a sus conexiones al instante, sin revocar nada.
 */
export type ContextoMcp = {
  /** La sesión del dueño de la conexión, igual que si hubiera entrado por la pantalla. */
  session: SessionPayload;
  conexion: { id: string; tipo: TipoConexion; nivel: NivelConexion; nombre: string };
  /** Módulos que el desarrollador tiene apagados. */
  apagados: string[];
  /** Dirección pública de Konnect, para dar enlaces a las fichas. */
  origen: string;
};

/**
 * Lo mismo que exige `requirePermission` en las páginas: tener el permiso y
 * que el módulo no esté apagado. El desarrollador pasa por encima de lo segundo.
 */
export function puede(ctx: ContextoMcp, permiso: PermissionId): boolean {
  if (!hasPermission(ctx.session.permissions, permiso)) return false;
  return isDeveloper(ctx.session.permissions) || !ctx.apagados.includes(permiso);
}

/** Enlace a una página de Konnect, para que Claude pueda enseñarlo. */
export function enlace(ctx: ContextoMcp, ruta: string): string {
  return `${ctx.origen}${ruta}`;
}

export type Identificacion =
  | { ok: true; ctx: ContextoMcp }
  /** `sin_token` y `token_invalido` piden volver a conectar; `sin_permiso`, no. */
  | { ok: false; motivo: "sin_token" | "token_invalido" | "sin_permiso" };

/**
 * Identifica la llamada por su token. Solo mira la cabecera `Authorization`:
 * la cookie de sesión se ignora adrede, para que ninguna web abierta en el
 * navegador de alguien del equipo pueda llamar a su nombre.
 */
export async function identificar(request: Request, origen: string): Promise<Identificacion> {
  const cabecera = request.headers.get("authorization")?.trim() ?? "";
  const token = /^Bearer\s+(\S+)$/i.exec(cabecera)?.[1];
  if (!token) return { ok: false, motivo: "sin_token" };

  const activa = await resolverToken(token);
  if (!activa) return { ok: false, motivo: "token_invalido" };

  const ctx: ContextoMcp = {
    session: {
      userId: activa.user.id,
      name: activa.user.name,
      email: activa.user.email,
      roleId: activa.user.roleId,
      roleName: activa.user.roleName,
      permissions: activa.user.permissions,
    },
    conexion: { id: activa.id, tipo: activa.kind, nivel: activa.level, nombre: activa.name },
    apagados: await getDisabledModules(),
    origen,
  };

  // Sin el permiso de Conexiones —o con el módulo apagado— no hay conexión
  // que valga, por mucho que el token siga vivo.
  if (!puede(ctx, "ver_conexiones")) return { ok: false, motivo: "sin_permiso" };

  return { ok: true, ctx };
}
