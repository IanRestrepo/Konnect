import { AsyncLocalStorage } from "node:async_hooks";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { definirViaClaude } from "@/lib/audit";
import { SESSION_COOKIE, readToken, type SessionPayload } from "@/lib/auth";
import {
  firstAllowedPath,
  hasPermission,
  isDeveloper,
  type PermissionId,
} from "@/lib/permissions";
import { getDisabledModules } from "@/lib/store";

/**
 * Sesión prestada para lo que dure una llamada.
 *
 * Las conexiones de Claude no traen cookie: traen un token que ya se validó y
 * que pertenece a una persona del equipo. En vez de repetir cada regla de cada
 * ruta para ese segundo camino, la herramienta ejecuta la misma ruta que usa la
 * pantalla, y `getSession` devuelve aquí la sesión del dueño del token. Así una
 * validación o un permiso que cambie en la ruta cambia para los dos a la vez.
 *
 * Solo `lib/mcp` debe usarlo, y siempre con una sesión recién leída de la base.
 */
const sesionPrestada = new AsyncLocalStorage<SessionPayload>();

export function comoSesion<T>(session: SessionPayload, tarea: () => Promise<T>): Promise<T> {
  return sesionPrestada.run(session, tarea);
}

// Lo que se registre mientras dura una sesión prestada sale marcado en la bitácora.
definirViaClaude(() => sesionPrestada.getStore() !== undefined);

/** Sesión del usuario en componentes de servidor y rutas de API. */
export async function getSession(): Promise<SessionPayload | null> {
  const prestada = sesionPrestada.getStore();
  if (prestada) return prestada;

  const store = await cookies();
  return readToken(store.get(SESSION_COOKIE)?.value);
}

/** Exige sesión; si no hay, manda al login. */
export async function requireSession(): Promise<SessionPayload> {
  const session = await getSession();
  if (!session) redirect("/entrar");
  return session;
}

/**
 * Exige un permiso concreto. Si el usuario no lo tiene, lo lleva a la primera
 * página que sí puede abrir en vez de dejarlo en un muro.
 */
export async function requirePermission(permission: PermissionId): Promise<SessionPayload> {
  const session = await requireSession();
  if (!hasPermission(session.permissions, permission)) {
    redirect(firstAllowedPath(session.permissions));
  }

  // Un módulo apagado por el desarrollador se cierra para todos, incluida la
  // administración. Él sigue entrando, porque si no no podría reactivarlo.
  if (!isDeveloper(session.permissions)) {
    const apagados = await getDisabledModules();
    if (apagados.includes(permission)) redirect("/");
  }

  return session;
}

export function can(session: SessionPayload | null, permission: PermissionId): boolean {
  return hasPermission(session?.permissions, permission);
}
