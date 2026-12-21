import { z } from "zod";
import { listarContratos, type ContratoArchivado } from "@/lib/contratos";
import { enlace, type ContextoMcp } from "@/lib/mcp/contexto";
import { PAGINA, contiene, herramienta, paginar } from "@/lib/mcp/herramienta";

/* ---------------- Contratos ---------------- */

/** Con quién se firmó. Un contrato es de una empresa o de un influencer, nunca de los dos. */
function contraparte(contrato: ContratoArchivado) {
  if (contrato.creator) {
    return { tipo: "influencer" as const, id: contrato.creator.id, nombre: contrato.creator.name };
  }
  if (contrato.company) {
    return { tipo: "empresa" as const, id: contrato.company.id, nombre: contrato.company.name };
  }
  return null;
}

/**
 * Lo justo para reconocer un contrato. El PDF no sale de Konnect: el enlace
 * lleva al archivo de contratos, donde se abre con la sesión de la persona.
 */
function resumen(ctx: ContextoMcp, contrato: ContratoArchivado) {
  return {
    id: contrato.id,
    archivo: contrato.fileName,
    fecha: contrato.createdAt.toISOString(),
    contraparte: contraparte(contrato),
    campana: contrato.campaign
      ? { id: contrato.campaign.id, nombre: contrato.campaign.name }
      : null,
    url: enlace(ctx, "/contratos"),
  };
}

export const contratos = [
  herramienta({
    nombre: "listar_contratos",
    titulo: "Listar contratos",
    descripcion:
      "Lista los contratos archivados —los PDF firmados con empresas e influencers—, del más reciente al más " +
      "antiguo. Se puede filtrar por texto —nombre del archivo, de la contraparte o de la campaña—, por " +
      "empresa, por influencer y por campaña. De cada uno devuelve el nombre del archivo, la fecha en que se " +
      "archivó, con quién se firmó y la campaña a la que pertenece; sin campaña es un contrato general. El " +
      "contenido del PDF no se puede leer desde aquí: se abre en la página de Contratos. Archivar uno nuevo " +
      "también se hace allí.",
    permisos: ["ver_contratos"],
    entrada: z.object({
      buscar: z
        .string()
        .optional()
        .describe("Texto a buscar en el nombre del archivo, de la contraparte o de la campaña."),
      empresa: z
        .string()
        .optional()
        .describe("Id de la empresa (co_…): los firmados con ella y los de sus campañas."),
      creador: z.string().optional().describe("Id del influencer (cr_…): solo los firmados con él."),
      campana: z.string().optional().describe("Id de la campaña (ca_…): solo los de esa campaña."),
      ...PAGINA,
    }),
    ejecutar: async ({ buscar, empresa, creador, campana, limite, desde }, ctx) => {
      // La misma lectura que la página: a quien solo ve sus campañas le llegan
      // solo los contratos de esas campañas.
      const todos = await listarContratos(ctx.session);
      const filtrados = todos.filter((c) => {
        // Como las carpetas de la pantalla: en la de una empresa están sus
        // contratos y los de los influencers de sus campañas.
        if (empresa && (c.company?.id ?? c.campaign?.companyId) !== empresa) return false;
        if (creador && c.creator?.id !== creador) return false;
        if (campana && c.campaign?.id !== campana) return false;
        if (!buscar) return true;
        return (
          contiene(c.fileName, buscar) ||
          contiene(c.creator?.name ?? c.company?.name, buscar) ||
          contiene(c.campaign?.name, buscar)
        );
      });
      return paginar(
        filtrados.map((c) => resumen(ctx, c)),
        { limite, desde },
      );
    },
  }),
];
