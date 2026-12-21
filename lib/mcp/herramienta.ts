import { NextRequest, type NextResponse } from "next/server";
import { z } from "zod";
import type { PermissionId } from "@/lib/permissions";
import type { ContextoMcp } from "@/lib/mcp/contexto";

/**
 * Una herramienta es una cosa que Claude puede hacer en Konnect.
 *
 * Dos reglas las gobiernan a todas:
 *
 * · Las que consultan leen de `lib/data` y `lib/store` y devuelven solo los
 *   campos que hacen falta. Nada de volcar la ficha entera: lo que no se
 *   devuelve no se puede filtrar, y Claude trabaja mejor con poco y claro.
 *
 * · Las que cambian algo no tocan la base: ejecutan la misma ruta de API que
 *   usa la pantalla, con `llamarRuta`. Así heredan su validación, sus permisos,
 *   sus reglas de negocio y su apunte en la bitácora, y no existe un segundo
 *   camino que haya que acordarse de mantener al día.
 */
export type Herramienta<E extends z.ZodType> = {
  /** En español, verbo y sustantivo: `listar_empresas`, `crear_campana`. */
  nombre: string;
  /** Como se le enseña a la persona cuando Claude pide permiso para usarla. */
  titulo: string;
  /** Para Claude: qué hace, cuándo usarla y qué devuelve. */
  descripcion: string;
  /**
   * Permisos que hacen falta, todos. El primero es el del módulo. Quien no los
   * tenga ni siquiera ve la herramienta en la lista.
   */
  permisos: [PermissionId, ...PermissionId[]];
  /** Cambia algo. Las conexiones de solo lectura no la reciben. */
  escribe?: boolean;
  /** Borra o no se puede deshacer. Claude avisa antes de usarla. */
  destructiva?: boolean;
  /** Sale de Konnect a buscar datos (YouTube, redes). */
  consultaFuera?: boolean;
  entrada: E;
  ejecutar: (args: z.output<E>, ctx: ContextoMcp) => Promise<unknown>;
};

/** La misma herramienta sin el tipo de sus argumentos, para poder juntarlas en una lista. */
export type HerramientaLista = Omit<Herramienta<z.ZodType>, "ejecutar"> & {
  ejecutar: (args: unknown, ctx: ContextoMcp) => Promise<unknown>;
};

export function herramienta<E extends z.ZodType>(def: Herramienta<E>): HerramientaLista {
  return {
    ...def,
    // El servidor valida los argumentos contra `entrada` antes de llegar aquí.
    ejecutar: (args, ctx) => def.ejecutar(args as z.output<E>, ctx),
  };
}

/**
 * Error que se le cuenta tal cual a Claude: «No existe esa campaña.», «Tu rol
 * no permite…». Cualquier otro error se registra y sale como un fallo genérico,
 * para no enseñar tripas.
 */
export class ErrorHerramienta extends Error {}

/* ---------------- Listas ---------------- */

/** Campos comunes de cualquier herramienta que devuelve una lista. */
export const PAGINA = {
  limite: z
    .number()
    .int()
    .min(1)
    .max(200)
    .default(50)
    .describe("Cuántos elementos devolver como mucho (1 a 200)."),
  desde: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe("Cuántos saltar desde el principio, para pedir la página siguiente."),
};

/**
 * Corta una lista y dice cuánto queda. Las listas nunca salen enteras: una
 * agencia con cientos de fichas desbordaría la respuesta.
 */
export function paginar<T>(lista: T[], { limite, desde }: { limite: number; desde: number }) {
  const elementos = lista.slice(desde, desde + limite);
  return {
    total: lista.length,
    desde,
    hay_mas: desde + elementos.length < lista.length,
    elementos,
  };
}

/** Compara sin mayúsculas ni tildes: «camara» encuentra «Cámara». */
export function contiene(texto: string | null | undefined, buscado: string): boolean {
  const plano = (t: string) =>
    t
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
  return plano(texto ?? "").includes(plano(buscado.trim()));
}

/* ---------------- Llamar a una ruta ---------------- */

type Metodo = "POST" | "PATCH" | "PUT" | "DELETE";

/** Cualquier manejador de ruta de Next, tenga o no parámetros en la dirección. */
type Manejador = (
  request: NextRequest,
  contexto: { params: Promise<never> },
) => Promise<Response> | Response;

/** Los parámetros de dirección que espera la ruta: `{ id }`, `{ id, dlId }`… */
type ParamsDe<M> = M extends (request: never, contexto: { params: Promise<infer P> }) => unknown
  ? unknown extends P
    ? undefined
    : P
  : undefined;

/** Lo que la ruta devuelve cuando sale bien: su JSON sin la rama de error. */
type CuerpoDe<R> = R extends NextResponse<infer B> ? B : unknown;
type ExitoDe<M> = M extends (...args: never[]) => infer R
  ? Exclude<CuerpoDe<Awaited<R>>, { error: string }>
  : unknown;

type Llamada<M> = {
  metodo: Metodo;
  /** La ruta real, con sus ids: `/api/empresas/co_123`. */
  ruta: string;
  cuerpo?: unknown;
  /** Parámetros de la dirección, para las rutas que los leen (`?conPieza=1`). */
  consulta?: Record<string, string>;
} & (ParamsDe<M> extends undefined ? { params?: undefined } : { params: ParamsDe<M> });

/**
 * Ejecuta una ruta de API dentro del mismo proceso, como si la llamara la
 * pantalla, y devuelve su JSON.
 *
 * La ruta lee la sesión con `getSession`, que durante la herramienta devuelve
 * la del dueño de la conexión (ver `comoSesion` en `lib/session`). Si la ruta
 * responde con error, su mensaje —ya escrito para personas— se le pasa a Claude.
 *
 * Los tipos salen de la propia ruta: `params` tiene que traer lo que ella
 * espera, y el resultado es lo que ella devuelve.
 */
export async function llamarRuta<M extends Manejador>(
  ctx: ContextoMcp,
  manejador: M,
  opciones: Llamada<M>,
): Promise<ExitoDe<M>> {
  const url = new URL(opciones.ruta, ctx.origen);
  for (const [clave, valor] of Object.entries(opciones.consulta ?? {})) {
    url.searchParams.set(clave, valor);
  }

  const request = new NextRequest(url, {
    method: opciones.metodo,
    headers: { "content-type": "application/json" },
    body: opciones.cuerpo === undefined ? undefined : JSON.stringify(opciones.cuerpo),
  });

  let respuesta: Response;
  try {
    respuesta = await manejador(request, {
      params: Promise.resolve(opciones.params ?? {}) as Promise<never>,
    });
  } catch (error) {
    // Las rutas que usan `requirePermission` no responden 403: redirigen, y
    // Next lo hace lanzando un error con esta marca.
    const marca =
      typeof error === "object" && error !== null && "digest" in error ? String(error.digest) : "";
    if (marca.startsWith("NEXT_REDIRECT")) {
      throw new ErrorHerramienta("Tu rol no permite hacer esto.");
    }
    if (marca.startsWith("NEXT_HTTP_ERROR_FALLBACK;404") || marca === "NEXT_NOT_FOUND") {
      throw new ErrorHerramienta("No existe o ya no está disponible.");
    }
    throw error;
  }

  const datos: unknown = await respuesta.json().catch(() => null);

  if (!respuesta.ok) {
    const mensaje =
      typeof datos === "object" && datos !== null && "error" in datos && typeof datos.error === "string"
        ? datos.error
        : `La operación no se pudo completar (${respuesta.status}).`;
    throw new ErrorHerramienta(mensaje);
  }

  return datos as ExitoDe<M>;
}
