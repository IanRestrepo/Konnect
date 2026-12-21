import { NextRequest } from "next/server";
import { z } from "zod";
import { POST as crearCampana } from "@/app/api/campanas/route";
import { DELETE as borrarCampana, PATCH as editarCampana } from "@/app/api/campanas/[id]/route";
import { POST as abrirApuntes } from "@/app/api/campanas/[id]/apuntes/route";
import { DELETE as quitarCobro, POST as registrarCobro } from "@/app/api/campanas/[id]/cobros/route";
import {
  DELETE as quitarCreador,
  PATCH as cambiarContrato,
  POST as contratarCreador,
} from "@/app/api/campanas/[id]/creadores/route";
import { PUT as guardarEncargados } from "@/app/api/campanas/[id]/creadores/[creatorId]/encargados/route";
import { PATCH as cambiarPago } from "@/app/api/campanas/[id]/creadores/[creatorId]/pago/route";
import { POST as duplicarCampana } from "@/app/api/campanas/[id]/duplicar/route";
import { POST as agregarEntregable } from "@/app/api/campanas/[id]/entregables/route";
import {
  DELETE as borrarEntregable,
  PATCH as editarEntregable,
} from "@/app/api/campanas/[id]/entregables/[dlId]/route";
import { PUT as guardarEquipo } from "@/app/api/campanas/[id]/equipo/route";
import { POST as actualizarMetricas } from "@/app/api/campanas/[id]/metricas/route";
import {
  DELETE as quitarMaterial,
  POST as agregarMaterial,
} from "@/app/api/campanas/[id]/sesion/material/route";
import {
  DELETE as quitarPeticion,
  PATCH as editarPeticion,
  POST as agregarPeticion,
} from "@/app/api/campanas/[id]/sesion/peticiones/route";
import { campanasVisibles, puedeEditarCampana, puedeVerCampana } from "@/lib/campaign-access";
import { campaignMetrics, companyCampaigns, creatorCampaigns, getCampaign, getCreators } from "@/lib/data";
import { enlace, puede, type ContextoMcp } from "@/lib/mcp/contexto";
import {
  ErrorHerramienta,
  PAGINA,
  contiene,
  herramienta,
  llamarRuta,
  paginar,
} from "@/lib/mcp/herramienta";
import { IMPORTE_MAXIMO, MARGEN_AGENCIA, campaignTotals, creatorPayout } from "@/lib/pricing";
import { piezaLabel } from "@/lib/socials";
import { getCampaignMaster, getDoc, listSessions, read, type Database } from "@/lib/store";
import type { Campaign, CampaignPayment, CollabSession, Deliverable } from "@/lib/types";
import { hasApiKey } from "@/lib/youtube";

/* ---------------- Campañas ---------------- */

/**
 * La misma respuesta para la campaña que no existe y para la que no es suya:
 * decir «no es tuya» ya confirmaría que está ahí, que es lo que las páginas
 * evitan devolviendo 404.
 */
const NO_EXISTE = "No existe ninguna campaña con ese id.";

const ESTADO = z.enum(["borrador", "activa", "pausada", "finalizada", "cancelada"]);
const OBJETIVO = z.enum(["awareness", "trafico", "conversiones", "lanzamiento"]);
const MONEDA = z.enum(["USD", "MXN", "COP", "EUR"]);
const RED = z.enum(["youtube", "instagram", "tiktok", "x", "twitch", "kick", "discord", "roblox", "web"]);
const TIPO_PIEZA = z
  .enum(["video", "short", "integracion", "directo", "post", "historia"])
  .describe(
    "Formato de la pieza: «video» dedicado, «short» (short, reel o TikTok), «integracion» (mención dentro " +
      "de un video o de un directo), «directo», «post» (publicación) o «historia».",
  );
const ESTADO_PIEZA = z.enum(["pendiente", "en_revision", "publicado", "cancelado"]);
const ESTADO_PAGO = z.enum(["pendiente", "aprobado", "pagado"]);
const TIPO_MATERIAL = z.enum(["entregable", "guion", "borrador", "referencia", "nota"]);

/** Un día sin hora. Las rutas aceptan cualquier texto y callan si no es una fecha; aquí no. */
const DIA = z.iso.date();
/** El tope es el de la base (Decimal 12,2): pasarse revienta la inserción con un error ilegible. */
const IMPORTE = z.number().min(0).max(IMPORTE_MAXIMO);
const CONTEO = z.number().int().min(0);

const NOMBRE_PROPIO =
  "Nombre propio del encargo («Unboxing», «Podcast»). Vacío = el nombre normal de esa pieza en esa red.";
const CANAL =
  "Id del canal secundario del creador donde se publica; sale de su ficha. Vacío = su canal principal.";

/**
 * Un día se guarda a mediodía UTC. A medianoche, lo que pinta la fecha en el
 * navegador —la lista de cobros, por ejemplo— lo enseñaría en América como el
 * día anterior. Es lo mismo que hace la pantalla al apuntar un cobro.
 */
const aMediodia = (dia: string | null | undefined) => (dia ? `${dia}T12:00:00.000Z` : dia);

/** Los apuntes pueden ser un documento entero; en la ficha va el principio y el resto se lee en Notas. */
const TOPE_APUNTES = 4000;

/** Dos decimales: las comisiones en porcentaje dejan céntimos partidos que solo estorban. */
const dinero = (importe: number) => Math.round(importe * 100) / 100;

/* ---------------- Acceso ---------------- */

/** La campaña, si existe y esta cuenta la puede ver. */
async function campanaVisible(ctx: ContextoMcp, id: string): Promise<Campaign> {
  const campana = await getCampaign(id);
  if (!campana || !puedeVerCampana(ctx.session, campana)) throw new ErrorHerramienta(NO_EXISTE);
  return campana;
}

/**
 * Para las rutas que no miran de quién es la campaña (equipo, duplicar y
 * métricas): sin esto, un rol con «solo sus campañas» podría tocar las de los
 * demás desde aquí. Las otras rutas ya lo comprueban ellas.
 */
async function campanaEditable(ctx: ContextoMcp, id: string): Promise<Campaign> {
  const campana = await campanaVisible(ctx, id);
  if (!puedeEditarCampana(ctx.session, campana)) {
    throw new ErrorHerramienta("Tu rol no permite editar esta campaña.");
  }
  return campana;
}

/* ---------------- Lo que se devuelve ---------------- */

/** Traduce ids a nombres: sin esto las respuestas serían una lista de códigos. */
function directorio(base: Pick<Database, "companies" | "creators" | "users">) {
  const empresas = new Map(base.companies.map((e) => [e.id, e.name]));
  const creadores = new Map(base.creators.map((c) => [c.id, c.name]));
  const personas = new Map(base.users.map((u) => [u.id, u.name]));
  return {
    empresa: (id: string) => empresas.get(id) ?? null,
    creador: (id: string | null) => (id ? (creadores.get(id) ?? null) : null),
    /** De la cuenta solo sale el nombre: el correo y el rol no hacen falta para saber quién la lleva. */
    persona: (id: string | null) => {
      const nombre = id ? personas.get(id) : undefined;
      return id && nombre ? { id, nombre } : null;
    },
  };
}

type Directorio = ReturnType<typeof directorio>;

/** Lo mínimo para confirmar sobre qué campaña se actuó. */
function breve(ctx: ContextoMcp, campana: Campaign) {
  return {
    id: campana.id,
    nombre: campana.name,
    estado: campana.status,
    moneda: campana.currency,
    url: enlace(ctx, `/campanas/${campana.id}`),
  };
}

/** Lo justo para reconocer una campaña en una lista y saber cómo va. */
function resumen(ctx: ContextoMcp, campana: Campaign, dir: Directorio) {
  const m = campaignMetrics(campana);
  return {
    ...breve(ctx, campana),
    objetivo: campana.objective,
    empresa: { id: campana.companyId, nombre: dir.empresa(campana.companyId) },
    responsable: dir.persona(campana.managerId)?.nombre ?? null,
    inicio: campana.startDate,
    fin: campana.endDate,
    creadores: new Set(campana.deliverables.map((d) => d.creatorId)).size,
    piezas_publicadas: m.published,
    piezas_totales: m.total,
    facturado_al_cliente: dinero(m.clientTotal),
    comprometido_con_creadores: dinero(m.spent),
    ganancia: dinero(m.grossProfit),
    vistas: m.views,
  };
}

/**
 * Una pieza: qué es, cómo va, cuánto dinero mueve y qué alcanzó.
 *
 * `pagoCreador` llega calculado porque depende de la comisión de la campaña.
 */
function pieza(d: Deliverable, pagoCreador: number) {
  return {
    id: d.id,
    creador_id: d.creatorId,
    nombre: piezaLabel(d.platform, d.type, d.customType),
    red: d.platform,
    tipo: d.type,
    canal_id: d.channelId || null,
    estado: d.status,
    cobro_cliente: d.clientPrice,
    comision_pct: d.commissionPct,
    comision_fija: d.commissionFixed,
    pago_creador: dinero(pagoCreador),
    estado_pago: d.paymentStatus,
    pagado_el: d.paidAt,
    // El comprobante es un papel del banco, con sus cuentas: se dice si está, no se enseña.
    tiene_comprobante: Boolean(d.receiptUrl),
    enlace: d.videoUrl,
    titulo: d.title,
    publicado_el: d.publishedAt,
    duracion_segundos: d.durationSeconds,
    vistas: d.views,
    me_gusta: d.likes,
    comentarios: d.comments,
    metricas_al: d.metricsUpdatedAt,
  };
}

function cobro(c: CampaignPayment) {
  return {
    id: c.id,
    importe: c.amount,
    fecha: c.paidAt,
    notas: c.notes,
    tiene_comprobante: Boolean(c.receiptUrl),
    apuntado_por: c.createdByName,
  };
}

/** Las cuentas de la campaña, todas en su moneda. */
function totales(campana: Campaign) {
  const m = campaignMetrics(campana);
  const t = campaignTotals(campana);
  const cobrado = campana.clientPayments.reduce((s, c) => s + c.amount, 0);
  return {
    moneda: campana.currency,
    facturado_al_cliente: dinero(m.clientTotal),
    cobrado_al_cliente: dinero(cobrado),
    pendiente_de_cobro: dinero(Math.max(m.clientTotal - cobrado, 0)),
    comprometido_con_creadores: dinero(m.spent),
    pagado_a_creadores: dinero(t.paidToCreators),
    pendiente_de_pago_a_creadores: dinero(t.pendingToCreators),
    ganancia: dinero(m.grossProfit),
    margen_pct: t.marginPct === null ? null : dinero(t.marginPct),
    // Su cobro entra estimado con el margen de la agencia; conviene saberlo al leer la ganancia.
    piezas_sin_cobro_al_cliente: m.unpricedPieces,
    piezas_publicadas: m.published,
    piezas_totales: m.total,
    vistas: m.views,
    me_gusta: m.likes,
    comentarios: m.comments,
    cpm: m.cpm === null ? null : dinero(m.cpm),
    interaccion_pct: m.engagementRate === null ? null : dinero(m.engagementRate),
  };
}

/** Cómo va el pago de un creador mirando sus piezas vivas, igual que la etiqueta de la pantalla. */
function estadoDePago(vivas: Deliverable[]) {
  if (vivas.length === 0) return "sin_piezas";
  if (vivas.every((d) => d.paymentStatus === "pagado")) return "pagado";
  if (vivas.some((d) => d.paymentStatus === "pagado")) return "parcial";
  if (vivas.some((d) => d.paymentStatus === "aprobado")) return "aprobado";
  return "pendiente";
}

/** Lo que sigue abierto en una sesión, con la fecha que se viene encima. */
function pendienteDeSesion(sesion: CollabSession) {
  const abiertas = sesion.requirements.filter((r) => r.status !== "aprobado");
  return {
    abiertas,
    proxima_fecha:
      abiertas
        .map((r) => r.dueDate)
        .filter((f): f is string => Boolean(f))
        .sort()[0] ?? null,
  };
}

/* ---------------- Cobros sin archivo ---------------- */

/**
 * La ruta de cobros lee un formulario, porque la pantalla puede mandarle el
 * comprobante, y `llamarRuta` solo sabe mandar JSON. Este puente recibe el JSON
 * y se lo entrega a la ruta de verdad como formulario sin archivo, que ella
 * admite. No decide nada: el permiso, la validación y el apunte en la bitácora
 * siguen siendo los de la ruta.
 */
async function registrarCobroSinArchivo(
  request: NextRequest,
  contexto: { params: Promise<{ id: string }> },
) {
  const campos = z.record(z.string(), z.string()).parse(await request.json());
  return registrarCobro(
    new NextRequest(request.url, { method: "POST", body: new URLSearchParams(campos) }),
    contexto,
  );
}

export const campanas = [
  /* ---------------- Consultar ---------------- */

  herramienta({
    nombre: "listar_campanas",
    titulo: "Listar campañas",
    descripcion:
      "Lista las campañas de la agencia, de la más reciente a la más antigua, con su cliente, su responsable, " +
      "su estado, cuántas piezas lleva publicadas y sus cifras (facturado, comprometido con creadores, ganancia " +
      "y vistas, en la moneda de cada campaña). Se puede filtrar por texto —nombre, cliente o responsable—, " +
      "por estado, por empresa y por creador. Si tu rol solo ve sus campañas, salen solo esas. Para el detalle " +
      "usa ver_campana.",
    permisos: ["ver_campanas"],
    entrada: z.object({
      buscar: z
        .string()
        .optional()
        .describe("Texto a buscar en el nombre de la campaña, el del cliente o el del responsable."),
      estado: ESTADO.optional().describe("Solo las que estén en este estado."),
      empresa_id: z.string().optional().describe("Solo las de este cliente (co_…)."),
      creador_id: z.string().optional().describe("Solo aquellas en las que este creador tiene piezas (cr_…)."),
      ...PAGINA,
    }),
    ejecutar: async ({ buscar, estado, empresa_id, creador_id, limite, desde }, ctx) => {
      // Un solo volcado trae campañas, clientes y cuentas; pedirlos por separado lee la base tres veces.
      const base = await read();
      const dir = directorio(base);

      let lista = campanasVisibles(ctx.session, base.campaigns);
      if (empresa_id) lista = companyCampaigns(lista, empresa_id);
      if (creador_id) lista = creatorCampaigns(lista, creador_id);

      const filtradas = lista.filter((c) => {
        if (estado && c.status !== estado) return false;
        if (!buscar) return true;
        return (
          contiene(c.name, buscar) ||
          contiene(dir.empresa(c.companyId), buscar) ||
          contiene(dir.persona(c.managerId)?.nombre, buscar)
        );
      });
      return paginar(
        filtradas.map((c) => resumen(ctx, c, dir)),
        { limite, desde },
      );
    },
  }),

  herramienta({
    nombre: "ver_campana",
    titulo: "Ver una campaña",
    descripcion:
      "Ficha completa de una campaña: datos, cliente, equipo, apuntes, los creadores contratados con el " +
      "estado de su contrato, de su pago y de su sesión de entrega, todas las piezas (estado, precios, pago, " +
      "enlace y métricas), los cobros al cliente y los totales. Todos los importes van en la moneda de la " +
      "campaña. Lo que se les pide a los creadores está en ver_sesion_maestra.",
    permisos: ["ver_campanas"],
    entrada: z.object({
      id: z.string().describe("Id de la campaña (cp_…). Sale de listar_campanas."),
    }),
    ejecutar: async ({ id }, ctx) => {
      const base = await read();
      const campana = base.campaigns.find((c) => c.id === id);
      if (!campana || !puedeVerCampana(ctx.session, campana)) throw new ErrorHerramienta(NO_EXISTE);

      const dir = directorio(base);
      const [todas, nota] = await Promise.all([
        listSessions(),
        campana.notesDocId ? getDoc(campana.notesDocId) : null,
      ]);
      const sesiones = todas.filter((s) => s.campaignId === id);
      const sesionDe = new Map(sesiones.map((s) => [s.creatorId, s]));
      // Mientras no hay nota, los apuntes son el texto de la ficha: es lo que enseña la página.
      const apuntes = (nota ? nota.plainText : campana.notes).trim();
      const verNota = nota !== null && puede(ctx, "ver_notas");
      const cierres = new Map(campana.endedContracts.map((e) => [e.creatorId, e]));

      // Participa quien tiene alguna pieza o su sesión abierta, como en la
      // pantalla: quitarle la última pieza a un creador no lo saca de la campaña.
      const participantes = [
        ...new Set([
          ...campana.deliverables.map((d) => d.creatorId),
          ...sesiones.map((s) => s.creatorId).filter((c): c is string => c !== null),
        ]),
      ];

      const creadores = participantes.map((creatorId) => {
        const suyas = campana.deliverables.filter((d) => d.creatorId === creatorId);
        const vivas = suyas.filter((d) => d.status !== "cancelado");
        const cierre = cierres.get(creatorId);
        const sesion = sesionDe.get(creatorId);
        const pendiente = sesion ? pendienteDeSesion(sesion) : null;

        return {
          id: creatorId,
          nombre: dir.creador(creatorId),
          contrato: cierre ? "finalizado" : "activo",
          contrato_finalizado_el: cierre?.endedAt ?? null,
          motivo_del_cierre: cierre?.reason || null,
          // Sin encargados propios responde el responsable de la campaña.
          encargados: campana.creatorLeads
            .filter((l) => l.creatorId === creatorId)
            .map((l) => dir.persona(l.userId))
            .filter((p) => p !== null),
          piezas: suyas.length,
          piezas_pendientes: suyas.filter((d) => d.status === "pendiente").length,
          pactado: dinero(vivas.reduce((s, d) => s + creatorPayout(d, campana), 0)),
          pagado: dinero(
            vivas
              .filter((d) => d.paymentStatus === "pagado")
              .reduce((s, d) => s + creatorPayout(d, campana), 0),
          ),
          estado_pago: estadoDePago(vivas),
          // Solo cómo va: el código y el enlace de acceso del creador no salen de la aplicación.
          sesion:
            sesion && pendiente
              ? {
                  id: sesion.id,
                  estado: sesion.status,
                  peticiones: sesion.requirements.length,
                  peticiones_por_resolver: pendiente.abiertas.length,
                  proxima_fecha: pendiente.proxima_fecha,
                }
              : null,
          url: enlace(ctx, `/campanas/${id}/creador/${creatorId}`),
        };
      });

      return {
        ...resumen(ctx, campana, dir),
        empresa: {
          id: campana.companyId,
          nombre: dir.empresa(campana.companyId),
          // La ficha del cliente es otro módulo: sin él, el enlace no lleva a ningún sitio.
          url: puede(ctx, "ver_empresas") ? enlace(ctx, `/empresas/${campana.companyId}`) : null,
        },
        alta: campana.createdAt,
        apuntes: {
          texto: apuntes.slice(0, TOPE_APUNTES),
          recortado: apuntes.length > TOPE_APUNTES,
          // El texto lo enseña la página de la campaña a quien la ve; la nota
          // entera es del módulo de Notas, y sin él su enlace no lleva a nada.
          nota_id: verNota ? nota.id : null,
          url: verNota ? enlace(ctx, `/notas/${nota.id}`) : null,
        },
        equipo: {
          responsable: dir.persona(campana.managerId),
          encargados: campana.memberIds.map((u) => dir.persona(u)).filter((p) => p !== null),
          creada_por: dir.persona(campana.createdById),
        },
        creadores,
        entregables: campana.deliverables.map((d) => ({
          ...pieza(d, creatorPayout(d, campana)),
          creador: dir.creador(d.creatorId),
        })),
        cobros: campana.clientPayments.map(cobro),
        totales: totales(campana),
        sesion_maestra_url: enlace(ctx, `/campanas/${id}/sesion`),
      };
    },
  }),

  herramienta({
    nombre: "ver_sesion_maestra",
    titulo: "Ver la sesión maestra de una campaña",
    descripcion:
      "Lo que se les pide a los creadores de una campaña y cómo van las entregas: las peticiones comunes " +
      "(las que se mandaron a todos), el material compartido con todos y, por cada creador, su sesión de " +
      "entrega con lo que le queda por resolver y para cuándo. Úsala para saber qué falta por entregar o " +
      "qué viene con fecha. No devuelve los códigos ni los enlaces de acceso de los creadores: eso se " +
      "reparte desde la aplicación.",
    permisos: ["ver_campanas"],
    entrada: z.object({
      id: z.string().describe("Id de la campaña (cp_…)."),
    }),
    ejecutar: async ({ id }, ctx) => {
      const campana = await campanaVisible(ctx, id);
      const [maestra, todas, creadores] = await Promise.all([
        getCampaignMaster(id),
        listSessions(),
        getCreators(),
      ]);
      const nombreDe = new Map(creadores.map((c) => [c.id, c.name]));

      const sesiones = todas
        .filter((s) => s.campaignId === id)
        // Por orden de alta, como en la pantalla: la primera contratada arriba.
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((s) => {
          const { abiertas, proxima_fecha } = pendienteDeSesion(s);
          const acceso = s.accesses.find((a) => a.role === "creador" && !a.revoked);
          return {
            id: s.id,
            creador: s.creatorId ? { id: s.creatorId, nombre: nombreDe.get(s.creatorId) ?? null } : null,
            estado: s.status,
            // Si el creador entró alguna vez con su enlace; el enlace no se enseña.
            abierta_por_el_creador: Boolean(acceso?.lastSeenAt),
            peticiones: s.requirements.length,
            aprobadas: s.requirements.length - abiertas.length,
            proxima_fecha,
            por_resolver: abiertas.map((r) => ({
              id: r.id,
              tipo: r.kind,
              titulo: r.title,
              // «enviado» es que el creador ya entregó y falta revisarlo; «cambios», que se le pidió rehacerlo.
              estado: r.status,
              obligatoria: r.required,
              fecha_limite: r.dueDate,
              entregable_id: r.deliverableId,
              es_comun: r.masterId !== null,
            })),
          };
        });

      return {
        campana: breve(ctx, campana),
        peticiones_comunes: maestra.requirements.map((r) => ({
          id: r.id,
          tipo: r.kind,
          titulo: r.title,
          instrucciones: r.instructions,
          pasos: r.steps,
          obligatoria: r.required,
          fecha_limite: r.dueDate,
        })),
        material_comun: maestra.materials.map((m) => ({
          id: m.id,
          tipo: m.kind,
          titulo: m.title,
          enlace: m.url,
          notas: m.notes,
          archivo: m.fileName,
          compartido_por: m.authorLabel,
          fecha: m.createdAt,
        })),
        sesiones,
        url: enlace(ctx, `/campanas/${id}/sesion`),
      };
    },
  }),

  /* ---------------- La campaña ---------------- */

  herramienta({
    nombre: "crear_campana",
    titulo: "Crear una campaña",
    descripcion:
      "Da de alta una campaña para un cliente. Antes de usarla, busca con listar_campanas si ya existe. " +
      "Puede nacer ya con sus piezas: cada una es un creador, una red, un tipo y lo que paga el cliente por " +
      "ella; a cada creador se le abre entonces su sesión de entrega con lo pactado. Si no indicas " +
      "responsable quedas tú, como en la pantalla. Los importes van en la moneda de la campaña, sin convertir. " +
      "Para añadir creadores después usa contratar_creador.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    entrada: z.object({
      nombre: z
        .string()
        .min(1)
        .describe(
          "Nombre de la campaña. Se guarda tal cual; la pantalla le añade la fecha de inicio " +
            "(«Lanzamiento · 06 oct 2026») para distinguir las que se repiten con el mismo cliente.",
        ),
      empresa_id: z.string().min(1).describe("Id del cliente que la contrata (co_…). Sale de listar_empresas."),
      estado: ESTADO.default("activa"),
      objetivo: OBJETIVO.default("awareness").describe("«awareness» es reconocimiento de marca."),
      moneda: MONEDA.default("USD").describe("Moneda de todos los importes de la campaña."),
      inicio: DIA.optional().describe("Día de inicio, AAAA-MM-DD. Si falta, hoy."),
      fin: DIA.nullable().default(null).describe("Día de fin, AAAA-MM-DD. null = abierta."),
      notas: z.string().default("").describe("Apuntes iniciales de la campaña."),
      piezas: z
        .array(
          z.object({
            creador_id: z.string().min(1).describe("Id del creador (cr_…)."),
            red: RED.describe("Red donde se publica."),
            tipo: TIPO_PIEZA,
            nombre_propio: z.string().max(60).default("").describe(NOMBRE_PROPIO),
            canal_id: z.string().default("").describe(CANAL),
            cobro_cliente: IMPORTE.default(0).describe("Lo que paga el cliente por esta pieza."),
            comision_pct: z
              .number()
              .min(0)
              .max(100)
              .nullable()
              .default(null)
              .describe(
                `Comisión de la agencia en % del cobro. Sin ninguna comisión indicada se aplica el ${MARGEN_AGENCIA} %.`,
              ),
            comision_fija: IMPORTE.nullable()
              .default(null)
              .describe(
                "Comisión de la agencia en cantidad fija; si está, manda sobre el porcentaje. " +
                  "El creador recibe el cobro menos la comisión.",
              ),
          }),
        )
        .default([])
        .describe("Lo que se le encarga a cada creador. Dos piezas iguales son dos entradas."),
      responsable_id: z
        .string()
        .nullable()
        .optional()
        .describe("Quién la lleva (us_…). Si no lo indicas, tú. null = sin responsable."),
      encargados_ids: z.array(z.string()).default([]).describe("Quién más anda en ella, además del responsable."),
      crear_sesiones: z
        .boolean()
        .default(true)
        .describe("Abrirle a cada creador su sesión de entrega. Solo tiene efecto si hay piezas."),
    }),
    ejecutar: async (args, ctx) => {
      const campana = await llamarRuta(ctx, crearCampana, {
        metodo: "POST",
        ruta: "/api/campanas",
        cuerpo: {
          name: args.nombre,
          companyId: args.empresa_id,
          status: args.estado,
          objective: args.objetivo,
          currency: args.moneda,
          startDate: aMediodia(args.inicio),
          endDate: aMediodia(args.fin),
          notes: args.notas,
          lineas: args.piezas.map((p) => ({
            creatorId: p.creador_id,
            platform: p.red,
            type: p.tipo,
            customType: p.nombre_propio,
            channelId: p.canal_id,
            clientPrice: p.cobro_cliente,
            commissionPct: p.comision_pct,
            commissionFixed: p.comision_fija,
          })),
          // La pantalla propone a quien la crea, y por algo: con «solo sus
          // campañas», quien no se asigna deja de verla nada más crearla.
          managerId: args.responsable_id === undefined ? ctx.session.userId : args.responsable_id,
          memberIds: args.encargados_ids,
          crearSesion: args.crear_sesiones,
        },
      });
      return {
        creada: {
          ...breve(ctx, campana),
          piezas: campana.deliverables.map((d) => pieza(d, creatorPayout(d, campana))),
        },
      };
    },
  }),

  herramienta({
    nombre: "editar_campana",
    titulo: "Editar una campaña",
    descripcion:
      "Cambia la ficha de una campaña: nombre, cliente, estado, objetivo, moneda o fechas. Manda solo lo que " +
      "cambia. Los estados «finalizada» y «cancelada» la dan por cerrada: confírmalo antes con la persona. " +
      "Cambiar la moneda no convierte ningún importe, solo cambia en qué moneda se leen. Las piezas, el " +
      "equipo, los cobros y los apuntes tienen sus propias herramientas.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    entrada: z.object({
      id: z.string().describe("Id de la campaña (cp_…)."),
      nombre: z.string().min(1).optional(),
      estado: ESTADO.optional(),
      empresa_id: z.string().min(1).optional().describe("Pasarla a otro cliente (co_…)."),
      objetivo: OBJETIVO.optional(),
      moneda: MONEDA.optional(),
      inicio: DIA.optional().describe("AAAA-MM-DD."),
      fin: DIA.nullable().optional().describe("AAAA-MM-DD. null = abierta."),
    }),
    ejecutar: async ({ id, ...cambios }, ctx) => {
      const { campaign } = await llamarRuta(ctx, editarCampana, {
        metodo: "PATCH",
        ruta: `/api/campanas/${id}`,
        params: { id },
        cuerpo: {
          name: cambios.nombre,
          status: cambios.estado,
          companyId: cambios.empresa_id,
          objective: cambios.objetivo,
          currency: cambios.moneda,
          startDate: aMediodia(cambios.inicio),
          endDate: aMediodia(cambios.fin),
        },
      });
      return {
        actualizada: { ...breve(ctx, campaign), inicio: campaign.startDate, fin: campaign.endDate },
      };
    },
  }),

  herramienta({
    nombre: "duplicar_campana",
    titulo: "Duplicar una campaña",
    descripcion:
      "Copia una campaña para volver a correrla: mismo cliente, mismos creadores, mismas piezas y mismos " +
      "precios. La copia nace en «borrador», con todas las piezas pendientes y sin videos, métricas, pagos " +
      "ni cobros, y sin responsable ni encargados: asígnalos después con asignar_equipo_campana. Con " +
      "sesiones, a cada creador se le abre una nueva con su código nuevo.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    entrada: z.object({
      id: z.string().describe("Id de la campaña que se copia (cp_…)."),
      nombre: z.string().min(1).describe("Nombre de la copia."),
      inicio: DIA.optional().describe("Día de inicio de la copia, AAAA-MM-DD. Si falta, hoy."),
      con_sesiones: z.boolean().default(true).describe("Abrirle a cada creador su sesión de entrega."),
    }),
    ejecutar: async ({ id, nombre, inicio, con_sesiones }, ctx) => {
      await campanaEditable(ctx, id);
      const copia = await llamarRuta(ctx, duplicarCampana, {
        metodo: "POST",
        ruta: `/api/campanas/${id}/duplicar`,
        params: { id },
        cuerpo: { name: nombre, startDate: aMediodia(inicio), conSesiones: con_sesiones },
      });
      return { creada: { ...breve(ctx, copia), piezas: copia.deliverables.length } };
    },
  }),

  herramienta({
    nombre: "borrar_campana",
    titulo: "Borrar una campaña",
    descripcion:
      "Borra una campaña con todo lo que cuelga de ella: sus piezas, sus cobros y las sesiones de entrega " +
      "de sus creadores, cuyos accesos dejan de funcionar. No hay papelera. Pide el nombre exacto de la " +
      "campaña como confirmación: antes de usarla, dile a la persona qué campaña es y qué se pierde. " +
      "Si la campaña simplemente terminó o se cayó, no la borres: usa editar_campana con el estado " +
      "«finalizada» o «cancelada».",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      id: z.string().describe("Id de la campaña (cp_…)."),
      nombre_exacto: z.string().min(1).describe("El nombre de la campaña, tal cual está escrito."),
    }),
    ejecutar: async ({ id, nombre_exacto }, ctx) => {
      const { sesiones } = await llamarRuta(ctx, borrarCampana, {
        metodo: "DELETE",
        ruta: `/api/campanas/${id}`,
        params: { id },
        cuerpo: { name: nombre_exacto },
      });
      return { borrada: true, sesiones_borradas: sesiones };
    },
  }),

  herramienta({
    nombre: "asignar_equipo_campana",
    titulo: "Asignar el equipo de una campaña",
    descripcion:
      "Nombra al responsable y a los encargados de una campaña. Sustituye al equipo entero: lee antes el " +
      "actual con ver_campana y manda la lista completa de encargados, que quien falte deja de estarlo. " +
      "En los roles que solo ven sus campañas, quitar a alguien le quita el acceso a esta. Los ids salen " +
      "de listar_equipo, con «solo_activos».",
    // Lo mismo que pide la pantalla: `asignar_campanas`, sin tener que poder
    // editarla. Lo que la ruta no mira, y aquí sí, es que la campaña sea de las
    // que esta cuenta ve: sin eso, un rol recortado podría ponerse en cualquiera.
    permisos: ["ver_campanas", "asignar_campanas"],
    escribe: true,
    // Sin valores por defecto, aunque la ruta los tenga: aquí, olvidarse de un
    // campo no puede querer decir «deja la campaña sin equipo».
    entrada: z.object({
      id: z.string().describe("Id de la campaña (cp_…)."),
      responsable_id: z.string().nullable().describe("Quién la lleva (us_…). null = sin responsable."),
      encargados_ids: z
        .array(z.string())
        .describe("Todos los encargados, además del responsable. Lista vacía = ninguno."),
    }),
    ejecutar: async ({ id, responsable_id, encargados_ids }, ctx) => {
      await campanaVisible(ctx, id);
      const { campaign } = await llamarRuta(ctx, guardarEquipo, {
        metodo: "PUT",
        ruta: `/api/campanas/${id}/equipo`,
        params: { id },
        cuerpo: { managerId: responsable_id, memberIds: encargados_ids },
      });
      return {
        campana: breve(ctx, campaign),
        responsable_id: campaign.managerId,
        encargados_ids: campaign.memberIds,
      };
    },
  }),

  herramienta({
    nombre: "abrir_apuntes_campana",
    titulo: "Abrir los apuntes de una campaña",
    descripcion:
      "Devuelve la nota de apuntes de una campaña y, si todavía no tiene, la crea con las notas que hubiera " +
      "en su ficha. Úsala para conseguir el id de la nota; leerla y escribir en ella se hace con las " +
      "herramientas de notas.",
    permisos: ["ver_campanas", "editar_campanas", "editar_notas"],
    escribe: true,
    entrada: z.object({
      id: z.string().describe("Id de la campaña (cp_…)."),
    }),
    ejecutar: async ({ id }, ctx) => {
      const nota = await llamarRuta(ctx, abrirApuntes, {
        metodo: "POST",
        ruta: `/api/campanas/${id}/apuntes`,
        params: { id },
      });
      return {
        nota_id: nota.id,
        titulo: nota.title,
        extracto: nota.excerpt,
        actualizada: nota.updatedAt,
        url: enlace(ctx, `/notas/${nota.id}`),
      };
    },
  }),

  herramienta({
    nombre: "actualizar_metricas_campana",
    titulo: "Actualizar las métricas de una campaña",
    descripcion:
      "Vuelve a leer en YouTube las vistas, los «me gusta» y los comentarios de las piezas de una campaña " +
      "que tienen enlace, y guarda una foto del momento para la evolución. Va pieza a pieza y gasta cuota " +
      "de la API de YouTube: úsala cuando alguien pida las cifras al día, no antes de cada consulta. Las " +
      "piezas de otras redes, y los videos borrados o privados, salen como no leídas. Devuelve cuántas se " +
      "actualizaron; las cifras nuevas están en ver_campana.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    consultaFuera: true,
    entrada: z.object({
      id: z.string().describe("Id de la campaña (cp_…)."),
    }),
    ejecutar: async ({ id }, ctx) => {
      await campanaEditable(ctx, id);
      const hecho = await llamarRuta(ctx, actualizarMetricas, {
        metodo: "POST",
        ruta: `/api/campanas/${id}/metricas`,
        params: { id },
      });
      return {
        actualizadas: hecho.actualizados,
        no_leidas: hecho.fallidos,
        piezas_no_leidas: "nombres" in hecho ? hecho.nombres : [],
        sin_piezas_con_enlace: "sinVideo" in hecho,
      };
    },
  }),

  /* ---------------- Creadores de la campaña ---------------- */

  herramienta({
    nombre: "contratar_creador",
    titulo: "Contratar a un creador en una campaña",
    descripcion:
      "Contrata a un creador en una campaña ya creada, con todo lo que se le encarga de una vez (hasta 30 " +
      "piezas). También sirve para encargarle más piezas a uno que ya está. Cada pieza lleva lo que paga " +
      "el cliente y lo que recibe el creador; la diferencia es la comisión de la agencia. Le abre su sesión " +
      "de entrega si no la tenía y añade cada pieza a su checklist. Si su contrato estaba finalizado, lo " +
      "reabre. Devuelve todas las piezas del creador en la campaña.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      creador_id: z.string().min(1).describe("Id del creador (cr_…)."),
      piezas: z
        .array(
          z.object({
            red: RED.describe("Red donde se publica."),
            tipo: TIPO_PIEZA,
            nombre_propio: z.string().max(60).default("").describe(NOMBRE_PROPIO),
            canal_id: z.string().default("").describe(CANAL),
            cobro_cliente: IMPORTE.default(0).describe("Lo que paga el cliente por esta pieza."),
            pago_creador: IMPORTE.default(0).describe(
              "Lo que recibe el creador. No puede superar el cobro al cliente.",
            ),
          }),
        )
        .min(1)
        .max(30)
        .describe("Dos piezas iguales —dos TikToks— son dos entradas, cada una con su precio."),
    }),
    ejecutar: async ({ campana_id, creador_id, piezas }, ctx) => {
      const { campaign, sessionId } = await llamarRuta(ctx, contratarCreador, {
        metodo: "POST",
        ruta: `/api/campanas/${campana_id}/creadores`,
        params: { id: campana_id },
        cuerpo: {
          creatorId: creador_id,
          piezas: piezas.map((p) => ({
            platform: p.red,
            type: p.tipo,
            customType: p.nombre_propio,
            channelId: p.canal_id,
            clientPrice: p.cobro_cliente,
            creatorCost: p.pago_creador,
          })),
        },
      });
      return {
        campana: breve(ctx, campaign),
        sesion_id: sessionId,
        piezas_del_creador: campaign.deliverables
          .filter((d) => d.creatorId === creador_id)
          .map((d) => pieza(d, creatorPayout(d, campaign))),
        url: enlace(ctx, `/campanas/${campana_id}/creador/${creador_id}`),
      };
    },
  }),

  herramienta({
    nombre: "finalizar_contrato_creador",
    titulo: "Finalizar el contrato de un creador en una campaña",
    descripcion:
      "Cierra el contrato con un creador dentro de una campaña. No borra nada: lo entregado y lo pagado se " +
      "queda con su dinero. Las piezas suyas que seguían en «pendiente» se cancelan y dejan de contar en " +
      "los totales, y reabrir el contrato después no las recupera. Queda en la bitácora con la razón. " +
      "Es lo que hay que usar cuando el trabajo ocurrió; quitar_creador_de_campana es para los errores.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      creador_id: z.string().min(1).describe("Id del creador (cr_…). Tiene que estar en la campaña."),
      razon: z.string().max(300).default("").describe("Por qué se cierra. Sale en su ficha y en la bitácora."),
    }),
    ejecutar: async ({ campana_id, creador_id, razon }, ctx) => {
      const hecho = await llamarRuta(ctx, cambiarContrato, {
        metodo: "PATCH",
        ruta: `/api/campanas/${campana_id}/creadores`,
        params: { id: campana_id },
        cuerpo: { creatorId: creador_id, accion: "finalizar", reason: razon },
      });
      return {
        campana: breve(ctx, hecho.campaign),
        contrato: "finalizado",
        piezas_canceladas: "canceladas" in hecho ? hecho.canceladas : 0,
      };
    },
  }),

  herramienta({
    nombre: "reabrir_contrato_creador",
    titulo: "Reabrir el contrato de un creador en una campaña",
    descripcion:
      "Reabre el contrato de un creador que se había finalizado en una campaña. Solo quita la marca de " +
      "cierre: las piezas que se cancelaron al cerrarlo siguen canceladas. Para volver a encargarle trabajo " +
      "usa contratar_creador, que además reabre el contrato por sí solo.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      creador_id: z.string().min(1).describe("Id del creador (cr_…)."),
    }),
    ejecutar: async ({ campana_id, creador_id }, ctx) => {
      const { campaign } = await llamarRuta(ctx, cambiarContrato, {
        metodo: "PATCH",
        ruta: `/api/campanas/${campana_id}/creadores`,
        params: { id: campana_id },
        cuerpo: { creatorId: creador_id, accion: "reabrir" },
      });
      return { campana: breve(ctx, campaign), contrato: "activo" };
    },
  }),

  herramienta({
    nombre: "quitar_creador_de_campana",
    titulo: "Quitar a un creador de una campaña",
    descripcion:
      "Saca a un creador de una campaña y borra todo lo suyo en ella: sus piezas —también las ya pagadas, " +
      "con sus comprobantes—, su sesión de entrega con lo que hubiera entregado, y sus encargados. No se " +
      "puede deshacer. Es para el creador que se metió por error o la campaña de prueba; si el trabajo " +
      "ocurrió de verdad, usa finalizar_contrato_creador, que conserva el rastro. Devuelve qué se borró.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      creador_id: z.string().min(1).describe("Id del creador (cr_…)."),
    }),
    ejecutar: async ({ campana_id, creador_id }, ctx) => {
      const hecho = await llamarRuta(ctx, quitarCreador, {
        metodo: "DELETE",
        ruta: `/api/campanas/${campana_id}/creadores`,
        params: { id: campana_id },
        consulta: { creatorId: creador_id },
      });
      return {
        quitado: true,
        piezas_borradas: hecho.piezas,
        de_ellas_ya_pagadas: hecho.pagadas,
        sesiones_borradas: hecho.sesiones,
      };
    },
  }),

  herramienta({
    nombre: "asignar_encargados_creador",
    titulo: "Asignar quién lleva a un creador en una campaña",
    descripcion:
      "Dice qué personas del equipo responden por un creador dentro de una campaña. Sustituye a la lista " +
      "actual: manda todas las que deban quedar. Con la lista vacía vuelve a responder el responsable de " +
      "la campaña. Los ids salen de listar_equipo, con «solo_activos».",
    // `editar_campanas` no lo nombra la ruta, pero lo exige al comprobar que la campaña se puede editar.
    permisos: ["ver_campanas", "asignar_campanas", "editar_campanas"],
    escribe: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      creador_id: z.string().describe("Id del creador (cr_…)."),
      personas_ids: z.array(z.string()).max(20).describe("Todas las personas que lo llevan (us_…)."),
    }),
    ejecutar: async ({ campana_id, creador_id, personas_ids }, ctx) => {
      const { campaign } = await llamarRuta(ctx, guardarEncargados, {
        metodo: "PUT",
        ruta: `/api/campanas/${campana_id}/creadores/${creador_id}/encargados`,
        params: { id: campana_id, creatorId: creador_id },
        cuerpo: { userIds: personas_ids },
      });
      return {
        campana: breve(ctx, campaign),
        creador_id,
        encargados_ids: campaign.creatorLeads.filter((l) => l.creatorId === creador_id).map((l) => l.userId),
      };
    },
  }),

  herramienta({
    nombre: "marcar_pago_creador",
    titulo: "Cambiar el estado de pago de un creador",
    descripcion:
      "Cambia el estado de pago de una o varias piezas de un creador en una campaña: «aprobado» (su pago " +
      "está en camino), «pendiente» (vuelve a sin pagar) o «pagado». «pagado» solo se acepta si cada pieza " +
      "elegida ya tiene su comprobante, y el comprobante se sube en la aplicación; al subirlo, lo que estaba " +
      "aprobado pasa a pagado solo. Así que desde aquí lo normal es aprobar. El creador ve el cambio en su " +
      "portal y queda en la bitácora. Las piezas canceladas se ignoran.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      creador_id: z.string().describe("Id del creador (cr_…)."),
      entregables_ids: z
        .array(z.string())
        .min(1)
        .describe("Las piezas de ese creador a las que se aplica (dl_…). Salen de ver_campana."),
      estado_pago: ESTADO_PAGO,
    }),
    ejecutar: async ({ campana_id, creador_id, entregables_ids, estado_pago }, ctx) => {
      await llamarRuta(ctx, cambiarPago, {
        metodo: "PATCH",
        ruta: `/api/campanas/${campana_id}/creadores/${creador_id}/pago`,
        params: { id: campana_id, creatorId: creador_id },
        cuerpo: { deliverableIds: entregables_ids, paymentStatus: estado_pago },
      });
      return { ok: true, estado_pago, url: enlace(ctx, `/campanas/${campana_id}/creador/${creador_id}`) };
    },
  }),

  /* ---------------- Entregables ---------------- */

  herramienta({
    nombre: "agregar_entregable",
    titulo: "Registrar una pieza en una campaña",
    descripcion:
      "Registra una pieza de un creador en una campaña, pensada para lo que ya salió: estado «publicado» y " +
      "su enlace. Si el creador tenía pactada una pieza de esa red y ese tipo todavía sin publicar, el " +
      "enlace completa esa —conservando los precios que tenía; los de esta llamada no se usan— y la " +
      "respuesta lo dice en «completo_una_pactada». Si no, crea una pieza nueva y le abre al creador su " +
      "sesión si no la tenía. No lee YouTube: para traer título y métricas, llama después a " +
      "editar_entregable con el enlace y leer_video. Para encargar trabajo nuevo usa contratar_creador.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      creador_id: z.string().min(1).describe("Id del creador (cr_…)."),
      red: RED.default("youtube").describe("Red donde se publicó."),
      tipo: TIPO_PIEZA,
      nombre_propio: z.string().max(60).default("").describe(NOMBRE_PROPIO),
      canal_id: z.string().default("").describe(CANAL),
      estado: ESTADO_PIEZA.default("publicado"),
      cobro_cliente: IMPORTE.default(0).describe("Lo que paga el cliente por esta pieza."),
      pago_creador: IMPORTE.default(0).describe(
        "Lo que recibe el creador. No puede superar el cobro al cliente; la diferencia es la comisión de la agencia.",
      ),
      // Sin «pagado»: esta ruta no comprueba el comprobante como las demás, y
      // dar por pagada una pieza sin papel es justo lo que las otras impiden.
      estado_pago: z
        .enum(["pendiente", "aprobado"])
        .default("pendiente")
        .describe("«pagado» no se pone aquí: exige el comprobante, que se sube en la aplicación."),
      enlace: z.string().nullable().default(null).describe("Enlace de la publicación."),
      titulo: z.string().nullable().default(null),
      publicado_el: DIA.nullable().default(null).describe("AAAA-MM-DD."),
      duracion_segundos: CONTEO.nullable().default(null),
      vistas: CONTEO.nullable().default(null),
      me_gusta: CONTEO.nullable().default(null),
      comentarios: CONTEO.nullable().default(null),
    }),
    ejecutar: async ({ campana_id, ...p }, ctx) => {
      // La pantalla lo comprueba antes de enviar; la ruta no, y devolvería un
      // error de validación que no dice qué pasa.
      if (p.pago_creador > p.cobro_cliente) {
        throw new ErrorHerramienta("El pago al creador no puede superar lo que paga el cliente.");
      }
      const { deliverable, rellenada } = await llamarRuta(ctx, agregarEntregable, {
        metodo: "POST",
        ruta: `/api/campanas/${campana_id}/entregables`,
        params: { id: campana_id },
        cuerpo: {
          creatorId: p.creador_id,
          platform: p.red,
          type: p.tipo,
          customType: p.nombre_propio,
          channelId: p.canal_id,
          status: p.estado,
          // Los tres números que manda la pantalla, y de la misma forma: la
          // comisión como cantidad fija, que es exactamente la diferencia.
          clientPrice: p.cobro_cliente,
          commissionFixed: p.cobro_cliente - p.pago_creador,
          agreedFee: p.pago_creador,
          paymentStatus: p.estado_pago,
          videoUrl: p.enlace,
          title: p.titulo,
          publishedAt: aMediodia(p.publicado_el),
          durationSeconds: p.duracion_segundos,
          views: p.vistas,
          likes: p.me_gusta,
          comments: p.comentarios,
        },
      });
      return {
        // Lo pactado es lo que la pieza guarda: recién creada, lo que se acaba de mandar.
        entregable: pieza(deliverable, deliverable.agreedFee),
        completo_una_pactada: rellenada,
        url: enlace(ctx, `/campanas/${campana_id}/creador/${deliverable.creatorId}`),
      };
    },
  }),

  herramienta({
    nombre: "editar_entregable",
    titulo: "Editar una pieza de una campaña",
    descripcion:
      "Cambia una pieza de una campaña: su estado, su red y su tipo, su enlace de publicación, su precio o " +
      "su estado de pago. Manda solo lo que cambia. Marcarla «publicado» da por cumplida su petición en la " +
      "sesión del creador; «cancelado» la saca de los totales sin borrarla. El estado de pago «pagado» " +
      "exige que la pieza tenga comprobante, y el comprobante se sube en la aplicación. Con leer_video y " +
      "un enlace de YouTube trae de allí el título, la fecha y las métricas. Devuelve la pieza como quedó.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    // Solo sale de Konnect cuando se le pide leer el video.
    consultaFuera: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      entregable_id: z.string().describe("Id de la pieza (dl_…). Sale de ver_campana."),
      estado: ESTADO_PIEZA.optional(),
      estado_pago: ESTADO_PAGO.optional().describe(
        "«aprobado» = su pago está en camino. «pagado» solo si la pieza ya tiene comprobante. El creador lo ve en su portal.",
      ),
      red: RED.optional(),
      tipo: TIPO_PIEZA.optional(),
      nombre_propio: z
        .string()
        .max(60)
        .optional()
        .describe("Nombre propio del encargo. Cadena vacía = vuelve al nombre normal de esa pieza."),
      canal_id: z.string().optional().describe("Canal secundario del creador. Cadena vacía = el principal."),
      cobro_cliente: IMPORTE.optional().describe("Lo que paga el cliente por esta pieza."),
      comision_fija: IMPORTE.nullable()
        .optional()
        .describe(
          "Comisión de la agencia en cantidad fija: el creador recibe el cobro menos esto. Para fijar lo que " +
            "recibe el creador, manda el cobro menos ese pago. Si cambias solo el cobro, la comisión se queda " +
            "como estaba y cambia lo que recibe el creador. null para pasar a porcentaje.",
        ),
      comision_pct: z
        .number()
        .min(0)
        .max(100)
        .nullable()
        .optional()
        .describe("Comisión en % del cobro. Solo cuenta si no hay comisión fija: mándala con comision_fija null."),
      enlace: z
        .string()
        .nullable()
        .optional()
        .describe("Enlace de la publicación. null lo quita, y con él su título y sus métricas."),
      publicado_el: DIA.nullable().optional().describe("AAAA-MM-DD."),
      leer_video: z
        .boolean()
        .optional()
        .describe("Leer de YouTube el título, la fecha y las métricas del enlace que mandas en esta misma llamada."),
    }),
    ejecutar: async ({ campana_id, entregable_id, ...cambios }, ctx) => {
      // Sin clave, la ruta no falla: rellena la pieza con un video de
      // demostración, y esas vistas inventadas acabarían en los totales.
      if (cambios.leer_video && !(await hasApiKey())) {
        throw new ErrorHerramienta(
          "Falta la clave de YouTube. Se pone en Configuración → Integraciones; sin ella no se puede leer el video.",
        );
      }
      const campana = await llamarRuta(ctx, editarEntregable, {
        metodo: "PATCH",
        ruta: `/api/campanas/${campana_id}/entregables/${entregable_id}`,
        params: { id: campana_id, dlId: entregable_id },
        cuerpo: {
          status: cambios.estado,
          paymentStatus: cambios.estado_pago,
          platform: cambios.red,
          type: cambios.tipo,
          customType: cambios.nombre_propio,
          channelId: cambios.canal_id,
          clientPrice: cambios.cobro_cliente,
          commissionFixed: cambios.comision_fija,
          commissionPct: cambios.comision_pct,
          videoUrl: cambios.enlace,
          publishedAt: aMediodia(cambios.publicado_el),
          leerVideo: cambios.leer_video,
        },
      });
      const actual = campana.deliverables.find((d) => d.id === entregable_id);
      return {
        campana: breve(ctx, campana),
        entregable: actual ? pieza(actual, creatorPayout(actual, campana)) : null,
      };
    },
  }),

  herramienta({
    nombre: "borrar_entregable",
    titulo: "Borrar una pieza de una campaña",
    descripcion:
      "Borra una pieza de una campaña, con su precio, su pago y su comprobante. No se puede deshacer y no " +
      "queda en la bitácora. Su petición en la sesión del creador se borra también si él no había entregado " +
      "nada. Para una pieza que ya no va a hacerse es mejor cancelarla con editar_entregable (estado " +
      "«cancelado»): deja de contar en los totales pero conserva el rastro.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      entregable_id: z.string().describe("Id de la pieza (dl_…). Sale de ver_campana."),
    }),
    ejecutar: async ({ campana_id, entregable_id }, ctx) => {
      await llamarRuta(ctx, borrarEntregable, {
        metodo: "DELETE",
        ruta: `/api/campanas/${campana_id}/entregables/${entregable_id}`,
        params: { id: campana_id, dlId: entregable_id },
      });
      return { borrado: true, entregable_id };
    },
  }),

  /* ---------------- Cobros al cliente ---------------- */

  herramienta({
    nombre: "registrar_cobro",
    titulo: "Apuntar un cobro al cliente",
    descripcion:
      "Apunta dinero que el cliente pagó por una campaña: un anticipo, un pago parcial o el resto. Los " +
      "cobros se suman, y lo pendiente es lo facturado menos lo cobrado (está en los totales de " +
      "ver_campana). El importe va en la moneda de la campaña, sin convertir. Desde aquí el cobro queda " +
      "sin comprobante: si hay que adjuntarlo, el cobro se apunta en la aplicación. Queda en la bitácora.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      importe: z.number().positive().max(IMPORTE_MAXIMO).describe("Lo que llegó, en la moneda de la campaña."),
      fecha: DIA.describe("Día en que llegó el dinero, AAAA-MM-DD."),
      notas: z.string().max(500).default("").describe("«Anticipo 50 %», el número de factura…"),
    }),
    ejecutar: async ({ campana_id, importe, fecha, notas }, ctx) => {
      await llamarRuta(ctx, registrarCobroSinArchivo, {
        metodo: "POST",
        ruta: `/api/campanas/${campana_id}/cobros`,
        params: { id: campana_id },
        // Como texto: es un formulario, y así es como llegan los campos del de la pantalla.
        cuerpo: { amount: String(importe), paidAt: aMediodia(fecha), notes: notas },
      });
      return { apuntado: true, importe, fecha, url: enlace(ctx, `/campanas/${campana_id}`) };
    },
  }),

  herramienta({
    nombre: "quitar_cobro",
    titulo: "Quitar un cobro al cliente",
    descripcion:
      "Quita un cobro apuntado por error en una campaña, con su comprobante si lo tenía. No se puede " +
      "deshacer; queda en la bitácora. El id del cobro sale de ver_campana.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      cobro_id: z.string().min(1).describe("Id del cobro (cob_…)."),
    }),
    ejecutar: async ({ campana_id, cobro_id }, ctx) => {
      await llamarRuta(ctx, quitarCobro, {
        metodo: "DELETE",
        ruta: `/api/campanas/${campana_id}/cobros`,
        params: { id: campana_id },
        consulta: { paymentId: cobro_id },
      });
      return { quitado: true, cobro_id };
    },
  }),

  /* ---------------- Sesión maestra ---------------- */

  herramienta({
    nombre: "agregar_peticion_campana",
    titulo: "Pedir algo a todos los creadores de una campaña",
    descripcion:
      "Manda una petición a las sesiones de entrega de todos los creadores de una campaña a la vez: un " +
      "guion, un borrador, el entregable final… Cada creador la recibe en su checklist y la entrega por " +
      "separado. Los creadores la ven en su portal en cuanto se crea. Las piezas pactadas ya tienen su " +
      "propia petición: esto es para lo que se pide además, igual a todos.",
    // `editar_campanas` no lo nombra la ruta, pero lo exige al comprobar que la campaña se puede editar.
    permisos: ["ver_campanas", "editar_sesiones", "editar_campanas"],
    escribe: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      tipo: TIPO_MATERIAL.default("entregable").describe("Qué se pide."),
      titulo: z.string().trim().min(1).max(200),
      instrucciones: z.string().max(4000).default("").describe("Lo que el creador tiene que saber para hacerlo."),
      pasos: z
        .array(z.string().trim().min(1))
        .max(30)
        .default([])
        .describe("Pasos concretos, uno por elemento: «Añadir el enlace en la descripción»."),
      obligatoria: z.boolean().default(true),
      fecha_limite: DIA.nullable().default(null).describe("Para cuándo se espera, AAAA-MM-DD. null = sin fecha."),
    }),
    ejecutar: async ({ campana_id, ...p }, ctx) => {
      const { requirement } = await llamarRuta(ctx, agregarPeticion, {
        metodo: "POST",
        ruta: `/api/campanas/${campana_id}/sesion/peticiones`,
        params: { id: campana_id },
        cuerpo: {
          kind: p.tipo,
          title: p.titulo,
          instructions: p.instrucciones,
          steps: p.pasos,
          required: p.obligatoria,
          // Tal cual, a medianoche UTC, que es como las pantallas guardan los plazos.
          dueDate: p.fecha_limite,
        },
      });
      return {
        creada: {
          id: requirement.id,
          tipo: requirement.kind,
          titulo: requirement.title,
          obligatoria: requirement.required,
          fecha_limite: requirement.dueDate,
        },
        url: enlace(ctx, `/campanas/${campana_id}/sesion`),
      };
    },
  }),

  herramienta({
    nombre: "editar_peticion_campana",
    titulo: "Editar una petición común de una campaña",
    descripcion:
      "Cambia el enunciado de una petición común —título, instrucciones, pasos, si es obligatoria o su " +
      "fecha— en las sesiones de todos los creadores a la vez. Manda solo lo que cambia. Lo que cada " +
      "creador ya entregó y su revisión no se tocan. El id sale de ver_sesion_maestra.",
    permisos: ["ver_campanas", "editar_sesiones", "editar_campanas"],
    escribe: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      peticion_id: z.string().min(1).describe("Id de la petición común."),
      titulo: z.string().trim().min(1).max(200).optional(),
      instrucciones: z.string().max(4000).optional(),
      pasos: z.array(z.string().trim().min(1)).max(30).optional().describe("Sustituye a todos los pasos actuales."),
      obligatoria: z.boolean().optional(),
      fecha_limite: DIA.nullable().optional().describe("AAAA-MM-DD. null = sin fecha."),
    }),
    ejecutar: async ({ campana_id, peticion_id, ...cambios }, ctx) => {
      await llamarRuta(ctx, editarPeticion, {
        metodo: "PATCH",
        ruta: `/api/campanas/${campana_id}/sesion/peticiones`,
        params: { id: campana_id },
        cuerpo: {
          masterId: peticion_id,
          title: cambios.titulo,
          instructions: cambios.instrucciones,
          steps: cambios.pasos,
          required: cambios.obligatoria,
          dueDate: cambios.fecha_limite,
        },
      });
      return { actualizada: true, peticion_id, url: enlace(ctx, `/campanas/${campana_id}/sesion`) };
    },
  }),

  herramienta({
    nombre: "quitar_peticion_campana",
    titulo: "Quitar una petición común de una campaña",
    descripcion:
      "Retira una petición común de las sesiones de todos los creadores de la campaña, junto con lo que " +
      "cada uno hubiera entregado en ella. No se puede deshacer. El id sale de ver_sesion_maestra.",
    permisos: ["ver_campanas", "editar_sesiones", "editar_campanas"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      peticion_id: z.string().min(1).describe("Id de la petición común."),
    }),
    ejecutar: async ({ campana_id, peticion_id }, ctx) => {
      await llamarRuta(ctx, quitarPeticion, {
        metodo: "DELETE",
        ruta: `/api/campanas/${campana_id}/sesion/peticiones`,
        params: { id: campana_id },
        consulta: { masterId: peticion_id },
      });
      return { quitada: true, peticion_id };
    },
  }),

  herramienta({
    nombre: "agregar_material_campana",
    titulo: "Compartir material con todos los creadores de una campaña",
    descripcion:
      "Comparte un enlace o una nota con todos los creadores de una campaña: el brief, una referencia, el " +
      "guion… Aparece en la sesión de cada uno y lo ven en su portal. Solo admite enlaces a algo que ya " +
      "está alojado (Drive, YouTube, una web); los archivos se suben en la aplicación.",
    permisos: ["ver_campanas", "editar_sesiones", "editar_campanas"],
    escribe: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      tipo: TIPO_MATERIAL.default("referencia"),
      titulo: z.string().trim().min(1).max(200),
      enlace: z.string().nullable().default(null).describe("Dirección completa (https://…). null si es solo una nota."),
      notas: z.string().max(2000).default(""),
    }),
    ejecutar: async ({ campana_id, tipo, titulo, enlace: direccion, notas }, ctx) => {
      const { material } = await llamarRuta(ctx, agregarMaterial, {
        metodo: "POST",
        ruta: `/api/campanas/${campana_id}/sesion/material`,
        params: { id: campana_id },
        cuerpo: { kind: tipo, title: titulo, url: direccion, notes: notas },
      });
      return {
        compartido: { id: material.id, tipo: material.kind, titulo: material.title, enlace: material.url },
        url: enlace(ctx, `/campanas/${campana_id}/sesion`),
      };
    },
  }),

  herramienta({
    nombre: "quitar_material_campana",
    titulo: "Quitar material común de una campaña",
    descripcion:
      "Retira un material común de las sesiones de todos los creadores de la campaña. No se puede " +
      "deshacer. El id sale de ver_sesion_maestra.",
    permisos: ["ver_campanas", "editar_sesiones", "editar_campanas"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      campana_id: z.string().describe("Id de la campaña (cp_…)."),
      material_id: z.string().min(1).describe("Id del material común."),
    }),
    ejecutar: async ({ campana_id, material_id }, ctx) => {
      await llamarRuta(ctx, quitarMaterial, {
        metodo: "DELETE",
        ruta: `/api/campanas/${campana_id}/sesion/material`,
        params: { id: campana_id },
        consulta: { masterId: material_id },
      });
      return { quitado: true, material_id };
    },
  }),
];
