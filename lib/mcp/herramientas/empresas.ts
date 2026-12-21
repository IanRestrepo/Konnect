import { z } from "zod";
import { POST as crearEmpresa } from "@/app/api/empresas/route";
import { PATCH as editarEmpresa } from "@/app/api/empresas/[id]/route";
import { PUT as guardarContactos } from "@/app/api/empresas/[id]/contactos/route";
import { campanasVisibles } from "@/lib/campaign-access";
import { campaignMetrics, getCampaigns, getCompanies, getCompany } from "@/lib/data";
import { enlace, puede, type ContextoMcp } from "@/lib/mcp/contexto";
import {
  ErrorHerramienta,
  PAGINA,
  contiene,
  herramienta,
  llamarRuta,
  paginar,
} from "@/lib/mcp/herramienta";
import type { Company } from "@/lib/types";

/* ---------------- Empresas ---------------- */

const ESTADO = z.enum(["activo", "prospecto", "inactivo"]);
const TIPO = z.enum(["empresa", "persona"]);

const REDES = z
  .object({
    instagram: z.string().optional(),
    tiktok: z.string().optional(),
    youtube: z.string().optional(),
    linkedin: z.string().optional(),
  })
  .describe("Perfiles de la empresa. Solo los que tenga.");

/** Lo justo para reconocer una empresa en una lista. */
function resumen(ctx: ContextoMcp, empresa: Company) {
  return {
    id: empresa.id,
    nombre: empresa.name,
    tipo: empresa.kind,
    sector: empresa.industry,
    estado: empresa.status,
    contacto_principal: empresa.contactName || null,
    url: enlace(ctx, `/empresas/${empresa.id}`),
  };
}

export const empresas = [
  herramienta({
    nombre: "listar_empresas",
    titulo: "Listar empresas",
    descripcion:
      "Lista los clientes de la agencia (empresas y personas que contratan), del más reciente al más antiguo. " +
      "Se puede filtrar por texto —nombre, sector o contacto— y por estado. Devuelve un resumen de cada uno; " +
      "para el detalle usa ver_empresa.",
    permisos: ["ver_empresas"],
    entrada: z.object({
      buscar: z.string().optional().describe("Texto a buscar en el nombre, el sector o el contacto."),
      estado: ESTADO.optional().describe("Solo las que estén en este estado."),
      ...PAGINA,
    }),
    ejecutar: async ({ buscar, estado, limite, desde }, ctx) => {
      const todas = await getCompanies();
      const filtradas = todas.filter((e) => {
        if (estado && e.status !== estado) return false;
        if (!buscar) return true;
        return contiene(e.name, buscar) || contiene(e.industry, buscar) || contiene(e.contactName, buscar);
      });
      return paginar(
        filtradas.map((e) => resumen(ctx, e)),
        { limite, desde },
      );
    },
  }),

  herramienta({
    nombre: "ver_empresa",
    titulo: "Ver una empresa",
    descripcion:
      "Ficha completa de un cliente: datos, redes, notas, todos sus contactos y, si tu rol ve campañas, " +
      "las campañas que ha contratado con lo facturado y las vistas de cada una.",
    permisos: ["ver_empresas"],
    entrada: z.object({
      id: z.string().describe("Id de la empresa (co_…). Sale de listar_empresas."),
    }),
    ejecutar: async ({ id }, ctx) => {
      const empresa = await getCompany(id);
      if (!empresa) throw new ErrorHerramienta("No existe ninguna empresa con ese id.");

      // Las campañas son otro módulo: quien no lo ve tampoco las ve desde aquí,
      // y quien solo ve las suyas, solo las suyas.
      const campanas = puede(ctx, "ver_campanas")
        ? campanasVisibles(ctx.session, await getCampaigns())
            .filter((c) => c.companyId === id)
            .map((c) => {
              const m = campaignMetrics(c);
              return {
                id: c.id,
                nombre: c.name,
                estado: c.status,
                moneda: c.currency,
                facturado_al_cliente: m.clientTotal,
                vistas: m.views,
                piezas_publicadas: m.published,
                piezas_totales: m.total,
                url: enlace(ctx, `/campanas/${c.id}`),
              };
            })
        : null;

      return {
        ...resumen(ctx, empresa),
        web: empresa.website,
        redes: empresa.socials,
        notas: empresa.notes,
        alta: empresa.createdAt,
        contactos: empresa.contacts.map((c) => ({
          id: c.id,
          nombre: c.name,
          cargo: c.role,
          correo: c.email,
          telefono: c.phone,
          principal: c.primary,
          notas: c.notes,
        })),
        otros_contactos: empresa.contactFields.map((f) => ({ etiqueta: f.label, valor: f.value })),
        campanas,
      };
    },
  }),

  herramienta({
    nombre: "crear_empresa",
    titulo: "Crear una empresa",
    descripcion:
      "Da de alta un cliente nuevo. Antes de usarla, busca con listar_empresas si ya existe. " +
      "Solo el nombre es obligatorio. El contacto que indiques queda como contacto principal.",
    permisos: ["ver_empresas", "editar_empresas"],
    escribe: true,
    entrada: z.object({
      nombre: z.string().min(1).describe("Nombre de la empresa o de la persona."),
      tipo: TIPO.default("empresa").describe("«persona» si factura a su nombre y no como empresa."),
      sector: z.string().default("Otro").describe("Sector: «Tecnología», «Alimentación»…"),
      web: z.string().nullable().default(null),
      estado: ESTADO.default("prospecto"),
      notas: z.string().default(""),
      contacto_nombre: z.string().default("").describe("Persona con la que se habla."),
      contacto_cargo: z.string().default(""),
      contacto_correo: z.string().default(""),
      contacto_telefono: z.string().default(""),
      redes: REDES.default({}),
    }),
    ejecutar: async (args, ctx) => {
      const { company } = await llamarRuta(ctx, crearEmpresa, {
        metodo: "POST",
        ruta: "/api/empresas",
        cuerpo: {
          kind: args.tipo,
          name: args.nombre,
          industry: args.sector,
          website: args.web,
          status: args.estado,
          notes: args.notas,
          contactName: args.contacto_nombre,
          contactRole: args.contacto_cargo,
          email: args.contacto_correo,
          phone: args.contacto_telefono,
          socials: args.redes,
        },
      });
      return { creada: resumen(ctx, company) };
    },
  }),

  herramienta({
    nombre: "editar_empresa",
    titulo: "Editar una empresa",
    descripcion:
      "Cambia los datos de un cliente. Manda solo los campos que cambian; el resto se queda como está. " +
      "Los contactos no se tocan aquí: usa guardar_contactos_empresa.",
    permisos: ["ver_empresas", "editar_empresas"],
    escribe: true,
    entrada: z.object({
      id: z.string().describe("Id de la empresa (co_…)."),
      nombre: z.string().min(1).optional(),
      tipo: TIPO.optional(),
      sector: z.string().optional(),
      web: z.string().nullable().optional().describe("null para quitarla."),
      estado: ESTADO.optional(),
      notas: z.string().optional().describe("Sustituye a las notas actuales, no se añade."),
      redes: REDES.optional().describe("Sustituye a todas las redes actuales."),
    }),
    ejecutar: async ({ id, ...cambios }, ctx) => {
      const { company } = await llamarRuta(ctx, editarEmpresa, {
        metodo: "PATCH",
        ruta: `/api/empresas/${id}`,
        params: { id },
        cuerpo: {
          kind: cambios.tipo,
          name: cambios.nombre,
          industry: cambios.sector,
          website: cambios.web,
          status: cambios.estado,
          notes: cambios.notas,
          socials: cambios.redes,
        },
      });
      return { actualizada: resumen(ctx, company) };
    },
  }),

  herramienta({
    nombre: "guardar_contactos_empresa",
    titulo: "Guardar los contactos de una empresa",
    descripcion:
      "Sustituye la lista completa de contactos de un cliente. Para añadir o cambiar uno, lee antes los " +
      "actuales con ver_empresa y mándalos todos, con su id los que ya existían: el que no mandes se borra. " +
      "Tiene que quedar al menos uno, y uno solo es el principal.",
    permisos: ["ver_empresas", "editar_empresas"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      id: z.string().describe("Id de la empresa (co_…)."),
      contactos: z
        .array(
          z.object({
            id: z.string().optional().describe("El id del contacto si ya existía. Sin id, es nuevo."),
            nombre: z.string().min(1),
            cargo: z.string().default(""),
            correo: z.string().default(""),
            telefono: z.string().default(""),
            principal: z.boolean().default(false),
            notas: z.string().default(""),
          }),
        )
        .min(1),
    }),
    ejecutar: async ({ id, contactos }, ctx) => {
      const { company } = await llamarRuta(ctx, guardarContactos, {
        metodo: "PUT",
        ruta: `/api/empresas/${id}/contactos`,
        params: { id },
        cuerpo: {
          contacts: contactos.map((c) => ({
            id: c.id,
            name: c.nombre,
            role: c.cargo,
            email: c.correo,
            phone: c.telefono,
            primary: c.principal,
            notes: c.notas,
          })),
        },
      });
      return { empresa: company.name, contactos: company.contacts.length };
    },
  }),
];
