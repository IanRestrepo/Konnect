import { z } from "zod";
import { VIA_CLAUDE, auditLabel, listarBitacora } from "@/lib/audit";
import { campanasVisibles, sesionesVisibles, soloLoSuyo } from "@/lib/campaign-access";
import { campaignMetrics } from "@/lib/data";
import { enlace, puede } from "@/lib/mcp/contexto";
import { PAGINA, contiene, herramienta, paginar } from "@/lib/mcp/herramienta";
import {
  DEVELOPER_ROLE_ID,
  PERMISSIONS,
  grantsEverything,
  hasPermission,
  isDeveloper,
} from "@/lib/permissions";
import { creatorPayout } from "@/lib/pricing";
import { piezaLabel } from "@/lib/socials";
import { listOpenTasks, listRoles, listSessions, listUsers, read } from "@/lib/store";
import type { Currency } from "@/lib/types";

/* ---------------- General ---------------- */

/**
 * Lo que no es de ningún módulo: el resumen del inicio, quién es quién en el
 * equipo, qué puede hacer la conexión y la bitácora. Todo es de consulta.
 *
 * Usuarios, roles, avisos y el panel del desarrollador no están ni estarán
 * aquí: eso se maneja en la aplicación. Mensajes y Finanzas tampoco, porque
 * hoy son maquetas con datos fijos y Claude los contaría como si fueran verdad.
 */

/** Cuántas filas enseña el inicio en cada lista. Las mismas que la pantalla. */
const FILAS = { por_revisar: 6, pendientes: 6, pagos: 5, tareas: 6, campanas: 8 };

const redondear = (n: number) => Math.round(n * 100) / 100;

/**
 * Suma importes sin mezclar monedas. La pantalla los suma tal cual; aquí cada
 * moneda va por su lado, porque un total de dólares más pesos no es de nadie y
 * Claude lo repetiría como una cifra buena.
 */
function porMoneda(partes: { moneda: Currency; importe: number }[]) {
  const totales = new Map<Currency, number>();
  for (const p of partes) totales.set(p.moneda, (totales.get(p.moneda) ?? 0) + p.importe);
  return [...totales].map(([moneda, importe]) => ({ moneda, importe: redondear(importe) }));
}

/* ---------------- Bitácora ---------------- */

/** Sobre qué es cada movimiento: cómo se llama aquí, cómo se guarda y a dónde enlaza. */
const ENTIDADES = {
  campana: { guardada: "campaign", ruta: (id: string) => `/campanas/${id}` },
  creador: { guardada: "creator", ruta: (id: string) => `/creadores/${id}` },
  sesion: { guardada: "session", ruta: (id: string) => `/sesiones/${id}` },
  // Un entregable no tiene página propia: se ve dentro de su campaña.
  entregable: { guardada: "deliverable", ruta: null },
  conexion: { guardada: "connection", ruta: () => "/conexiones" },
} as const;

type Entidad = keyof typeof ENTIDADES;
const ENTIDAD = z.enum(["campana", "creador", "sesion", "entregable", "conexion"]);

export const general = [
  herramienta({
    nombre: "resumen_panel",
    titulo: "Ver el resumen del inicio",
    descripcion:
      "Lo mismo que enseña la página de inicio de Konnect: las cifras generales (campañas activas, vistas, " +
      "interacciones, lo comprometido con creadores) y las listas de lo que hay que hacer: entregas de " +
      "creadores esperando revisión, piezas sin publicar, pagos a creadores por hacer, tareas abiertas en " +
      "las notas y las campañas con más vistas. Cada lista trae su total y solo las primeras filas. Los " +
      "importes van por moneda, sin convertir. Si tu rol solo ve sus campañas, todo sale solo de esas. " +
      "Úsala para empezar el día o cuando pregunten cómo va todo; para el detalle, las herramientas de " +
      "cada módulo.",
    permisos: ["ver_panel"],
    entrada: z.object({}),
    ejecutar: async (_args, ctx) => {
      // Dos de las listas son de otros módulos: sin su permiso, no salen.
      const veSesiones = puede(ctx, "ver_sesiones");
      const veNotas = puede(ctx, "ver_notas");

      const [datos, todasSesiones, tareas] = await Promise.all([
        read(),
        veSesiones ? listSessions() : Promise.resolve([]),
        veNotas ? listOpenTasks(FILAS.tareas) : Promise.resolve(null),
      ]);

      // Quien solo ve sus campañas, ve aquí solo lo suyo.
      const campanas = campanasVisibles(ctx.session, datos.campaigns);
      const sesiones = sesionesVisibles(ctx.session, todasSesiones, datos.campaigns);
      const creador = (id: string | null) => datos.creators.find((c) => c.id === id)?.name ?? null;

      const activas = campanas.filter((c) => c.status === "activa");
      const filas = campanas
        .filter((c) => c.status !== "borrador")
        .map((campana) => ({ campana, m: campaignMetrics(campana) }))
        .sort((a, b) => b.m.views - a.m.views);

      const vistas = filas.reduce((s, f) => s + f.m.views, 0);
      const pactado = filas.reduce((s, f) => s + f.m.spent, 0);
      const unaMoneda = new Set(filas.map((f) => f.campana.currency)).size <= 1;

      // Lo que el creador mandó y nadie ha revisado, lo más antiguo primero: él está esperando.
      const porRevisar = sesiones
        .flatMap((s) =>
          s.requirements.filter((r) => r.status === "enviado").map((r) => ({ sesion: s, req: r })),
        )
        .sort((a, b) => (a.req.submittedAt ?? "").localeCompare(b.req.submittedAt ?? ""));

      const pendientes = campanas
        .filter((c) => c.status === "activa" || c.status === "pausada")
        .flatMap((campana) =>
          campana.deliverables
            .filter((d) => d.status === "pendiente" || d.status === "en_revision")
            .map((pieza) => ({ pieza, campana })),
        )
        // Primero lo que está en revisión: ya hay algo que mirar.
        .sort((a, b) =>
          a.pieza.status === b.pieza.status ? 0 : a.pieza.status === "en_revision" ? -1 : 1,
        );

      const porPagar = campanas.flatMap((campana) =>
        campana.deliverables
          .filter((d) => d.status === "publicado" && d.paymentStatus !== "pagado")
          .map((pieza) => ({ pieza, campana, importe: creatorPayout(pieza, campana) })),
      );

      return {
        campanas_activas: activas.length,
        campanas_totales: campanas.length,
        creadores_activos: datos.creators.filter((c) => c.status === "activo").length,
        vistas,
        interacciones: filas.reduce((s, f) => s + f.m.likes + f.m.comments, 0),
        // Con campañas en varias monedas, un coste por mil vistas combinado no significa nada.
        cpm_combinado: unaMoneda && vistas > 0 ? redondear((pactado / vistas) * 1000) : null,
        comprometido_con_creadores: porMoneda(
          activas.map((c) => ({ moneda: c.currency, importe: campaignMetrics(c).spent })),
        ),

        por_revisar: veSesiones
          ? {
              total: porRevisar.length,
              primeras: porRevisar.slice(0, FILAS.por_revisar).map(({ sesion, req }) => ({
                creador: creador(sesion.creatorId) ?? sesion.name,
                entrega: req.title,
                campana: campanas.find((c) => c.id === sesion.campaignId)?.name ?? null,
                comentario: req.notes || null,
                enviada: req.submittedAt,
                url: enlace(ctx, `/sesiones/${sesion.id}`),
              })),
            }
          : null,

        entregables_pendientes: {
          total: pendientes.length,
          primeros: pendientes.slice(0, FILAS.pendientes).map(({ pieza, campana }) => {
            const sesion = sesiones.find(
              (s) => s.campaignId === campana.id && s.creatorId === pieza.creatorId,
            );
            return {
              creador: creador(pieza.creatorId),
              pieza: piezaLabel(pieza.platform, pieza.type, pieza.customType),
              campana: campana.name,
              estado: pieza.status,
              url: enlace(ctx, sesion ? `/sesiones/${sesion.id}` : `/campanas/${campana.id}`),
            };
          }),
        },

        pagos_por_hacer: {
          total: porPagar.length,
          importe: porMoneda(porPagar.map((p) => ({ moneda: p.campana.currency, importe: p.importe }))),
          primeros: porPagar.slice(0, FILAS.pagos).map(({ pieza, campana, importe }) => ({
            creador: creador(pieza.creatorId),
            pieza: piezaLabel(pieza.platform, pieza.type, pieza.customType),
            campana: campana.name,
            importe: redondear(importe),
            moneda: campana.currency,
            // «aprobado» es que solo falta el comprobante; «pendiente», que falta aprobarlo.
            estado_pago: pieza.paymentStatus,
            url: enlace(ctx, `/campanas/${campana.id}/creador/${pieza.creatorId}`),
          })),
        },

        tareas_abiertas: tareas
          ? {
              total: tareas.total,
              primeras: tareas.tareas.map((t) => ({
                tarea: t.text,
                nota: t.docTitle,
                url: enlace(ctx, `/notas/${t.docId}`),
              })),
            }
          : null,

        campanas_con_mas_vistas: filas.slice(0, FILAS.campanas).map(({ campana, m }) => ({
          id: campana.id,
          nombre: campana.name,
          cliente: datos.companies.find((e) => e.id === campana.companyId)?.name ?? null,
          estado: campana.status,
          piezas_publicadas: m.published,
          piezas_totales: m.total,
          vistas: m.views,
          cpm: m.cpm === null ? null : redondear(m.cpm),
          moneda: campana.currency,
          facturado_al_cliente: redondear(m.clientTotal),
          ganancia_bruta: redondear(m.grossProfit),
          url: enlace(ctx, `/campanas/${campana.id}`),
        })),
      };
    },
  }),

  herramienta({
    nombre: "listar_equipo",
    titulo: "Listar el equipo",
    descripcion:
      "Las personas de la agencia con cuenta en Konnect: su nombre y si la cuenta está activa. El rol de " +
      "cada una solo aparece si quien conectó puede gestionar usuarios. Úsala para dar con el id de alguien " +
      "antes de asignarle una campaña o de filtrar la bitácora por persona. Solo a las cuentas activas se " +
      "les puede asignar algo. No devuelve correos ni nada más de la cuenta, y no sirve para gestionar " +
      "usuarios ni roles: eso se hace en la aplicación.",
    // El permiso con el que la pantalla enseña los nombres del equipo: las
    // campañas, donde se ve y se elige quién lleva cada una.
    permisos: ["ver_campanas"],
    entrada: z.object({
      buscar: z.string().optional().describe("Texto a buscar en el nombre."),
      solo_activos: z.boolean().default(false).describe("true deja fuera las cuentas desactivadas."),
      ...PAGINA,
    }),
    ejecutar: async ({ buscar, solo_activos, limite, desde }, ctx) => {
      const [usuarios, roles] = await Promise.all([listUsers(), listRoles()]);
      const soyDesarrollador = isDeveloper(ctx.session.permissions);
      // Las pantallas de campañas enseñan el nombre de cada persona y nada más;
      // qué rol tiene cada quien solo se ve en Configuración, gestionando usuarios.
      const veRoles = puede(ctx, "gestionar_usuarios");

      const equipo = usuarios
        // La cuenta reservada del desarrollador no existe para el resto del
        // equipo, igual que en la lista de usuarios de Configuración.
        .filter((u) => soyDesarrollador || u.roleId !== DEVELOPER_ROLE_ID)
        .filter((u) => !solo_activos || u.active)
        // Lista blanca a mano: de la cuenta no sale ni el correo ni la huella de la contraseña.
        .map((u) => ({
          id: u.id,
          nombre: u.name,
          ...(veRoles ? { rol: roles.find((r) => r.id === u.roleId)?.name ?? null } : {}),
          activo: u.active,
        }))
        .filter((u) => !buscar?.trim() || contiene(u.nombre, buscar));

      return paginar(equipo, { limite, desde });
    },
  }),

  herramienta({
    nombre: "quien_soy",
    titulo: "Ver quién está conectado",
    descripcion:
      "A nombre de quién actúa esta conexión y qué puede hacer: la persona, su rol, el nivel de la conexión " +
      "(«lectura» solo consulta; «completo» también crea, cambia y borra) y los permisos que tiene el rol. " +
      "Úsala cuando haga falta explicar qué se puede hacer desde aquí o por qué no aparece una herramienta: " +
      "falta el permiso, la conexión es de solo lectura o el módulo está apagado.",
    permisos: ["ver_conexiones"],
    entrada: z.object({}),
    ejecutar: async (_args, ctx) => {
      const { session, conexion } = ctx;

      // «Solo sus campañas» no es algo que el rol pueda hacer sino un recorte,
      // y el comodín lo ignora: se cuenta aparte, no entre los permisos.
      const concedidos = PERMISSIONS.filter(
        (p) => p.id !== "solo_campanas_asignadas" && hasPermission(session.permissions, p.id),
      );

      return {
        nombre: session.name,
        rol: session.roleName,
        conexion: { nombre: conexion.nombre, nivel: conexion.nivel },
        // Administración y desarrollador: el rol concede todo, lo de hoy y lo que venga.
        acceso_total: grantsEverything(session.permissions),
        solo_sus_campanas: soloLoSuyo(session),
        permisos: concedidos.filter((p) => puede(ctx, p.id)).map((p) => p.label),
        // Los tiene el rol, pero el módulo está apagado para toda la agencia.
        modulos_apagados: concedidos.filter((p) => !puede(ctx, p.id)).map((p) => p.label),
      };
    },
  }),

  herramienta({
    nombre: "ver_bitacora",
    titulo: "Ver la bitácora",
    descripcion:
      "Quién hizo qué y cuándo: los movimientos que cambian el estado de algo o mueven dinero (campañas " +
      "creadas, cerradas o borradas, pagos y cobros, entregas aprobadas, sesiones, datos bancarios " +
      "revelados, conexiones de Claude), del más reciente al más antiguo. Se puede filtrar por tipo de " +
      "cosa y por persona. «via_claude» dice si la persona lo hizo a través de Claude y no en la pantalla. " +
      "Para seguir hacia atrás, repite la llamada con «antes_de» igual al «siguiente_antes_de» recibido.",
    permisos: ["ver_bitacora"],
    entrada: z.object({
      entidad: ENTIDAD.optional().describe(
        "Solo los movimientos sobre este tipo de cosa. «entregable» son los pagos y las aprobaciones de piezas.",
      ),
      persona: z
        .string()
        .optional()
        .describe("Id de quien lo hizo (us_…). Sale de listar_equipo o del «persona_id» de esta lista."),
      antes_de: z
        .string()
        .refine((v) => !Number.isNaN(Date.parse(v)), "La fecha no es válida.")
        .optional()
        .describe("Solo lo anterior a esta fecha, en formato ISO (2026-03-01 o 2026-03-01T10:00:00Z)."),
      limite: z
        .number()
        .int()
        .min(1)
        .max(100)
        .default(50)
        .describe("Cuántos movimientos devolver como mucho (1 a 100)."),
    }),
    ejecutar: async ({ entidad, persona, antes_de, limite }, ctx) => {
      // Se pide uno de más para saber si queda otra página sin contar la tabla entera.
      const entradas = await listarBitacora({
        entity: entidad ? ENTIDADES[entidad].guardada : undefined,
        actorId: persona,
        antesDe: antes_de,
        limite: limite + 1,
      });
      const pagina = entradas.slice(0, limite);
      const hayMas = entradas.length > limite;

      return {
        hay_mas: hayMas,
        siguiente_antes_de: hayMas ? (pagina[pagina.length - 1]?.createdAt ?? null) : null,
        elementos: pagina.map((e) => {
          const tipo = (Object.keys(ENTIDADES) as Entidad[]).find(
            (k) => ENTIDADES[k].guardada === e.entity,
          );
          const ruta = tipo ? ENTIDADES[tipo].ruta : null;
          return {
            fecha: e.createdAt,
            persona: e.actorName.endsWith(VIA_CLAUDE)
              ? e.actorName.slice(0, -VIA_CLAUDE.length)
              : e.actorName,
            persona_id: e.actorId,
            via_claude: e.actorName.endsWith(VIA_CLAUDE),
            accion: auditLabel(e.action),
            entidad: tipo ?? e.entity,
            // Cómo se llamaba aquello en el momento del hecho.
            sobre: e.entityLabel || null,
            detalle: e.detail || null,
            url: ruta ? enlace(ctx, ruta(e.entityId)) : null,
          };
        }),
      };
    },
  }),
];
