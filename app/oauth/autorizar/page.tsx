import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ConsentError, ConsentView } from "@/app/oauth/autorizar/consent-view";
import {
  CAMPOS_AUTORIZACION,
  validarPeticion,
  type CamposAutorizacion,
} from "@/lib/mcp/autorizacion";
import { origenPublico } from "@/lib/mcp/oauth";
import { hasPermission, isDeveloper } from "@/lib/permissions";
import { getSession } from "@/lib/session";
import { getDisabledModules } from "@/lib/store";

export const metadata = { title: "Conectar con Claude — Konnect" };
export const dynamic = "force-dynamic";

/**
 * La pantalla a la que Claude trae a la persona para que diga si lo deja
 * entrar a Konnect a su nombre.
 *
 * Nada de lo que llega en la dirección es de fiar: se valida aquí para pintar
 * la pantalla y otra vez en la ruta cuando se pulsa «Permitir».
 */
export default async function AutorizarPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await getSession();
  if (!session) redirect("/entrar");

  const params = await searchParams;
  const campos = Object.fromEntries(
    CAMPOS_AUTORIZACION.map((campo) => {
      const valor = params[campo];
      return [campo, typeof valor === "string" ? valor : null];
    }),
  ) as CamposAutorizacion;

  const origen = origenPublico(await headers());
  const validacion = await validarPeticion(campos, origen);
  if (!validacion.ok) return <ConsentError mensaje={validacion.error} />;

  const apagado =
    !isDeveloper(session.permissions) && (await getDisabledModules()).includes("ver_conexiones");
  const permitido = hasPermission(session.permissions, "ver_conexiones") && !apagado;

  const { peticion } = validacion;

  return (
    <ConsentView
      campos={campos}
      aplicacion={peticion.cliente.name}
      destino={peticion.destino}
      soloLectura={peticion.nivelMaximo === "lectura"}
      permitido={permitido}
      persona={{ nombre: session.name, rol: session.roleName }}
    />
  );
}
