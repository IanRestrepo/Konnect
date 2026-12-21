import { puede, type ContextoMcp } from "@/lib/mcp/contexto";
import type { HerramientaLista } from "@/lib/mcp/herramienta";
import { ajustes } from "@/lib/mcp/herramientas/ajustes";
import { campanas } from "@/lib/mcp/herramientas/campanas";
import { contratos } from "@/lib/mcp/herramientas/contratos";
import { creadores } from "@/lib/mcp/herramientas/creadores";
import { empresas } from "@/lib/mcp/herramientas/empresas";
import { general } from "@/lib/mcp/herramientas/general";
import { notas } from "@/lib/mcp/herramientas/notas";
import { sesiones } from "@/lib/mcp/herramientas/sesiones";

/**
 * Todo lo que Claude puede hacer en Konnect, módulo por módulo.
 *
 * Cada archivo cubre un módulo y exporta su lista. Lo que una conexión
 * concreta recibe de aquí lo decide `herramientasDe`.
 */
export const HERRAMIENTAS: HerramientaLista[] = [
  ...general,
  ...creadores,
  ...campanas,
  ...empresas,
  ...sesiones,
  ...contratos,
  ...notas,
  ...ajustes,
];

// Dos herramientas con el mismo nombre se pisarían en silencio al registrarlas.
const vistos = new Set<string>();
for (const h of HERRAMIENTAS) {
  if (vistos.has(h.nombre)) throw new Error(`Herramienta repetida: ${h.nombre}`);
  vistos.add(h.nombre);
}

/**
 * Las herramientas que una conexión puede usar ahora mismo: las que permite el
 * rol de su dueño y, si es de solo lectura, ninguna de las que cambian algo.
 */
export function herramientasDe(ctx: ContextoMcp): HerramientaLista[] {
  return HERRAMIENTAS.filter((h) => {
    if (h.escribe && ctx.conexion.nivel !== "completo") return false;
    return h.permisos.every((permiso) => puede(ctx, permiso));
  });
}
