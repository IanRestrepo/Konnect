import { z } from "zod";
import { DELETE as eliminarSesion, PATCH as editarSesion } from "@/app/api/sesiones/[id]/route";
import { PATCH as cambiarAcceso } from "@/app/api/sesiones/[id]/accesos/route";
import { DELETE as quitarMaterial, POST as agregarMaterial } from "@/app/api/sesiones/[id]/items/route";
import {
  DELETE as eliminarPeticion,
  PATCH as cambiarPeticion,
  POST as crearPeticion,
  PUT as ordenarPeticiones,
} from "@/app/api/sesiones/[id]/peticiones/route";
import { sesionesVisibles, soloLoSuyo } from "@/lib/campaign-access";
import { getCampaigns, getCreator } from "@/lib/data";
import { enlace, puede, type ContextoMcp } from "@/lib/mcp/contexto";
import {
  ErrorHerramienta,
  PAGINA,
  contiene,
  herramienta,
  llamarRuta,
  paginar,
} from "@/lib/mcp/herramienta";
import { diaDePeticion } from "@/lib/plazo-peticion";
import { getCollabSession, listSessions } from "@/lib/store";
import type {
  Campaign,
  CollabSession,
  SessionAccess,
  SessionItem,
  SessionRequirement,
} from "@/lib/types";

/* ---------------- Sesiones de entrega ---------------- */

const ESTADO = z.enum(["abierta", "cerrada"]);
const CLASE = z.enum(["entregable", "guion", "borrador", "referencia", "nota"]);
const PASOS = z.array(z.string().trim().min(1));

/**
 * Un día, sin hora. La ruta acepta cualquier texto y, si no es una fecha, no
 * falla: guarda la petición sin plazo. Aquí se exige el formato para que un
 * «el viernes» no le borre la fecha a nadie sin avisar.
 */
const DIA = z.iso.date();

/** La pantalla guarda el día a medianoche UTC; aquí igual, para que las dos lean la misma fecha. */
function aMedianoche(dia: string | null | undefined) {
  return dia ? `${dia}T00:00:00.000Z` : dia;
}

/** Cuántas novedades se enseñan en la ficha: las últimas, no el historial. */
const NOVEDADES = 20;

/** El nombre de cada campaña por su id, para no buscarlo sesión a sesión. */
function nombresDe(campanas: Campaign[]) {
  return new Map(campanas.map((c) => [c.id, c.name]));
}

/** Lo justo para reconocer una sesión en una lista y saber cómo va. */
function resumen(ctx: ContextoMcp, sesion: CollabSession, campanas: Map<string, string>) {
  const abiertas = sesion.requirements.filter((r) => r.status !== "aprobado");
  const fechas = abiertas
    .map((r) => diaDePeticion(r.dueDate))
    .filter(Boolean)
    .sort();
  return {
    id: sesion.id,
    nombre: sesion.name,
    estado: sesion.status,
    campana_id: sesion.campaignId,
    campana: sesion.campaignId ? (campanas.get(sesion.campaignId) ?? null) : null,
    creador_id: sesion.creatorId,
    peticiones_total: sesion.requirements.length,
    peticiones_aprobadas: sesion.requirements.length - abiertas.length,
    peticiones_por_revisar: abiertas.filter((r) => r.status === "enviado").length,
    proxima_fecha: fechas[0] ?? null,
    material_total: sesion.items.length,
    creada: sesion.createdAt,
    url: enlace(ctx, `/sesiones/${sesion.id}`),
  };
}

/** Una petición del checklist, con lo que entregó el creador y lo que se le contestó. */
function peticion(r: SessionRequirement) {
  return {
    id: r.id,
    tipo: r.kind,
    titulo: r.title,
    instrucciones: r.instructions,
    pasos: r.steps,
    obligatoria: r.required,
    fecha_limite: diaDePeticion(r.dueDate) || null,
    estado: r.status,
    comun_a_la_campana: r.masterId !== null,
    pieza_id: r.deliverableId,
    entrega: r.url,
    comentario_entrega: r.notes,
    entregada: r.submittedAt,
    revisada: r.reviewedAt,
    notas_revision: r.reviewNotes,
  };
}

function material(i: SessionItem) {
  return {
    id: i.id,
    tipo: i.kind,
    titulo: i.title,
    url: i.url,
    notas: i.notes,
    archivo: i.fileName,
    autor: i.authorLabel,
    subido_por: i.authorRole ?? "agencia",
    comun_a_la_campana: i.masterId !== null,
    fecha: i.createdAt,
  };
}

/**
 * Quién tiene acceso al portal, y nada con lo que se pueda entrar: ni `code`
 * ni `codeHint`. El código es la llave de alguien de fuera; se copia y se
 * entrega desde la aplicación, no pasa por una conversación.
 */
function acceso(a: SessionAccess) {
  return {
    id: a.id,
    tipo: a.role,
    nombre: a.label,
    puede_subir: a.canUpload,
    revocado: a.revoked,
    ultima_entrada: a.lastSeenAt,
    creado: a.createdAt,
  };
}

/**
 * Las rutas de peticiones devuelven la sesión entera, con los códigos de
 * acceso dentro. De ahí solo sale la petición que se tocó.
 */
function peticionDe(sesion: CollabSession, peticionId: string) {
  const r = sesion.requirements.find((x) => x.id === peticionId);
  return r ? peticion(r) : null;
}

/* ---------------- Quién alcanza qué sesión ---------------- */

/**
 * La sesión, si esta cuenta la alcanza, y las campañas con las que se decidió.
 *
 * Una sesión hereda de su campaña: quien solo ve sus campañas, solo ve sus
 * sesiones. La lista de la pantalla ya lo aplica, pero las rutas de
 * `/api/sesiones` no —solo miran el permiso—, así que todo lo de este archivo
 * pasa antes por aquí.
 */
async function alcanzar(ctx: ContextoMcp, id: string) {
  const [sesion, campanas] = await Promise.all([getCollabSession(id), getCampaigns()]);
  const visible = sesion ? sesionesVisibles(ctx.session, [sesion], campanas)[0] : undefined;
  return visible ? { sesion: visible, campanas } : null;
}

/** Para consultar: la que no se alcanza no existe, sin dar pistas de si está. */
async function sesionParaVer(ctx: ContextoMcp, id: string) {
  const alcanzada = await alcanzar(ctx, id);
  if (!alcanzada) throw new ErrorHerramienta("No existe ninguna sesión con ese id.");
  return alcanzada;
}

/** Para cambiar algo: lo mismo, dicho como lo que es. */
async function sesionParaTocar(ctx: ContextoMcp, id: string) {
  const alcanzada = await alcanzar(ctx, id);
  if (alcanzada) return alcanzada;
  // Quien lo ve todo y no la encuentra es que no existe. A quien solo ve lo
  // suyo se le contesta igual exista o no.
  throw new ErrorHerramienta(
    soloLoSuyo(ctx.session)
      ? "Tu rol no permite tocar esta sesión."
      : "No existe ninguna sesión con ese id.",
  );
}

const ID_SESION = z.string().describe("Id de la sesión (se_…). Sale de listar_sesiones.");
const ID_PETICION = z.string().min(1).describe("Id de la petición (rq_…). Sale de ver_sesion.");

export const sesiones = [
  herramienta({
    nombre: "listar_sesiones",
    titulo: "Listar sesiones de entrega",
    descripcion:
      "Lista las sesiones de entrega: el espacio que cada creador tiene dentro de una campaña, con lo que se le " +
      "pide (peticiones), el material compartido y los accesos a su portal. De la más reciente a la más antigua. " +
      "Se puede filtrar por texto —nombre de la sesión o de la campaña—, por estado, por campaña y por " +
      "creador, y quedarse solo con las que tienen entregas esperando revisión. Devuelve un resumen de cada " +
      "una con el recuento de peticiones; para el detalle usa ver_sesion. Las sesiones no se crean a mano: se " +
      "abren solas al contratar a un creador en una campaña.",
    permisos: ["ver_sesiones"],
    entrada: z.object({
      buscar: z.string().optional().describe("Texto a buscar en el nombre de la sesión o de su campaña."),
      estado: ESTADO.optional().describe("Solo las que estén en este estado."),
      campana: z.string().optional().describe("Solo las de esta campaña (su id, ca_…)."),
      creador: z.string().optional().describe("Solo las de este creador (su id, cr_…)."),
      solo_por_revisar: z
        .boolean()
        .default(false)
        .describe("Solo las que tienen alguna entrega del creador esperando que la agencia la revise."),
      ...PAGINA,
    }),
    ejecutar: async ({ buscar, estado, campana, creador, solo_por_revisar, limite, desde }, ctx) => {
      const [todas, campanas] = await Promise.all([listSessions(), getCampaigns()]);
      const nombres = nombresDe(campanas);
      const filtradas = sesionesVisibles(ctx.session, todas, campanas).filter((s) => {
        if (estado && s.status !== estado) return false;
        if (campana && s.campaignId !== campana) return false;
        if (creador && s.creatorId !== creador) return false;
        if (solo_por_revisar && !s.requirements.some((r) => r.status === "enviado")) return false;
        if (!buscar) return true;
        return (
          contiene(s.name, buscar) ||
          contiene(s.campaignId ? nombres.get(s.campaignId) : null, buscar)
        );
      });
      return paginar(
        filtradas.map((s) => resumen(ctx, s, nombres)),
        { limite, desde },
      );
    },
  }),

  herramienta({
    nombre: "ver_sesion",
    titulo: "Ver una sesión de entrega",
    descripcion:
      "Ficha de una sesión de entrega: datos, campaña y creador, las peticiones con su estado, lo que entregó " +
      "el creador y lo que se le contestó, el material compartido con sus enlaces, las últimas novedades y " +
      "quién tiene acceso al portal. Una petición está en «pendiente», «enviado» (entregada y esperando " +
      "revisión), «cambios» (se le pidieron cambios) o «aprobado». De los accesos solo se dice de quién son " +
      "y si siguen activos: los enlaces personales y sus códigos no salen por aquí, se copian y se entregan " +
      "desde la aplicación.",
    permisos: ["ver_sesiones"],
    entrada: z.object({ id: ID_SESION }),
    ejecutar: async ({ id }, ctx) => {
      const { sesion, campanas } = await sesionParaVer(ctx, id);
      const creador = sesion.creatorId ? await getCreator(sesion.creatorId) : null;

      return {
        ...resumen(ctx, sesion, nombresDe(campanas)),
        notas: sesion.notes,
        mostrar_metricas: sesion.showMetrics,
        creador: creador ? { id: creador.id, nombre: creador.name, usuario: creador.handle } : null,
        peticiones: sesion.requirements.map(peticion),
        material: sesion.items.map(material),
        novedades: sesion.events.slice(0, NOVEDADES).map((e) => ({
          tipo: e.kind,
          mensaje: e.message,
          autor: e.actorLabel,
          fecha: e.createdAt,
          sin_leer: e.unreadAgency,
        })),
        accesos: sesion.accesses.map(acceso),
      };
    },
  }),

  herramienta({
    nombre: "editar_sesion",
    titulo: "Editar una sesión de entrega",
    descripcion:
      "Cambia el nombre, las notas o el estado de una sesión. Manda solo lo que cambia. El nombre es el título " +
      "que el creador y el cliente ven en su portal. Cerrarla les cierra el portal —no pueden entrar con su " +
      "enlace ni entregar— hasta que se reabra, así que confírmalo antes con la persona. La campaña y el " +
      "creador de una sesión no se cambian.",
    permisos: ["ver_sesiones", "editar_sesiones"],
    escribe: true,
    entrada: z.object({
      id: ID_SESION,
      nombre: z.string().min(1).optional().describe("Lo ven el creador y el cliente en su portal."),
      estado: ESTADO.optional().describe("«cerrada» cierra el portal; «abierta» lo vuelve a abrir."),
      notas: z
        .string()
        .optional()
        .describe("Notas internas del equipo; fuera no se ven. Sustituyen a las actuales, no se añaden."),
      mostrar_metricas: z
        .boolean()
        .optional()
        .describe("Enseñar o no las cifras del canal del creador en la sesión."),
    }),
    ejecutar: async ({ id, ...cambios }, ctx) => {
      const { campanas } = await sesionParaTocar(ctx, id);
      const { session } = await llamarRuta(ctx, editarSesion, {
        metodo: "PATCH",
        ruta: `/api/sesiones/${id}`,
        params: { id },
        cuerpo: {
          name: cambios.nombre,
          status: cambios.estado,
          notes: cambios.notas,
          showMetrics: cambios.mostrar_metricas,
        },
      });
      return {
        actualizada: {
          ...resumen(ctx, session, nombresDe(campanas)),
          notas: session.notes,
          mostrar_metricas: session.showMetrics,
        },
      };
    },
  }),

  herramienta({
    nombre: "eliminar_sesion",
    titulo: "Eliminar una sesión suelta",
    descripcion:
      "Borra para siempre una sesión suelta —de las de antes, sin campaña— con sus peticiones, su material y " +
      "sus accesos: los enlaces que se hubieran repartido dejan de abrir. No se puede deshacer. Las sesiones " +
      "de una campaña no se borran: si ya no hacen falta, se cierran con editar_sesion.",
    permisos: ["ver_sesiones", "editar_sesiones"],
    escribe: true,
    destructiva: true,
    entrada: z.object({ id: ID_SESION }),
    ejecutar: async ({ id }, ctx) => {
      const { sesion } = await sesionParaTocar(ctx, id);

      // La pantalla solo ofrece borrar las sueltas. La de un creador en una
      // campaña es donde están sus entregas, y la ruta la borraría igual: el
      // límite está en el botón, así que aquí se pone a mano.
      if (sesion.campaignId) {
        throw new ErrorHerramienta(
          "Esa sesión es de una campaña y no se borra: ahí están las entregas del creador. " +
            "Si ya no hace falta, ciérrala con editar_sesion.",
        );
      }

      await llamarRuta(ctx, eliminarSesion, {
        metodo: "DELETE",
        ruta: `/api/sesiones/${id}`,
        params: { id },
      });
      return { ok: true, eliminada: sesion.name };
    },
  }),

  /* ---------------- Peticiones ---------------- */

  herramienta({
    nombre: "crear_peticion_sesion",
    titulo: "Añadir una petición a una sesión",
    descripcion:
      "Añade una petición al final del checklist de una sesión: algo que el creador tiene que entregar (guion, " +
      "borrador, entregable final…). Le aparece en su portal en cuanto se crea, con el título, las " +
      "instrucciones, los pasos y la fecha tal como los mandes. Solo cambia esta sesión; lo que se pide a " +
      "todos los creadores de una campaña va en la sesión maestra de la campaña.",
    permisos: ["ver_sesiones", "editar_sesiones"],
    escribe: true,
    entrada: z.object({
      id: ID_SESION,
      tipo: CLASE.default("entregable").describe("Qué clase de entrega es."),
      titulo: z.string().trim().min(1).describe("Lo que lee el creador: «Guion del video dedicado»."),
      instrucciones: z.string().default("").describe("Qué se espera recibir y con qué criterio se aprueba."),
      pasos: PASOS.default([]).describe(
        "Pasos concretos, uno por elemento: «Añadir el enlace en la descripción».",
      ),
      obligatoria: z.boolean().default(true),
      fecha_limite: DIA.nullable().default(null).describe("Para cuándo se espera (AAAA-MM-DD). null = sin plazo."),
    }),
    ejecutar: async ({ id, ...datos }, ctx) => {
      const { sesion } = await sesionParaTocar(ctx, id);
      const antes = new Set(sesion.requirements.map((r) => r.id));

      const actualizada = await llamarRuta(ctx, crearPeticion, {
        metodo: "POST",
        ruta: `/api/sesiones/${id}/peticiones`,
        params: { id },
        cuerpo: {
          kind: datos.tipo,
          title: datos.titulo,
          instructions: datos.instrucciones,
          steps: datos.pasos,
          required: datos.obligatoria,
          dueDate: aMedianoche(datos.fecha_limite),
        },
      });

      // La ruta devuelve la sesión, no la petición: la nueva es la que no estaba.
      const nueva = actualizada.requirements.find((r) => !antes.has(r.id));
      return { creada: nueva ? peticion(nueva) : null, url: enlace(ctx, `/sesiones/${id}`) };
    },
  }),

  herramienta({
    nombre: "editar_peticion_sesion",
    titulo: "Editar una petición de una sesión",
    descripcion:
      "Cambia el tipo, el título, las instrucciones, los pasos o la fecha de una petición. Manda solo lo que " +
      "cambia. El creador ve el cambio en su portal y lo que ya hubiera entregado se conserva. No cambia el " +
      "estado: para eso están aprobar_entrega_sesion, pedir_cambios_entrega y cambiar_estado_peticion_sesion. " +
      "Si la petición es común a la campaña, aquí solo cambia la copia de esta sesión.",
    permisos: ["ver_sesiones", "editar_sesiones"],
    escribe: true,
    entrada: z.object({
      id: ID_SESION,
      peticion_id: ID_PETICION,
      tipo: CLASE.optional(),
      titulo: z.string().trim().min(1).optional(),
      instrucciones: z.string().optional(),
      pasos: PASOS.optional().describe("Sustituyen a todos los pasos actuales."),
      obligatoria: z.boolean().optional(),
      fecha_limite: DIA.nullable().optional().describe("Para cuándo se espera (AAAA-MM-DD). null para quitarla."),
    }),
    ejecutar: async ({ id, peticion_id, ...cambios }, ctx) => {
      await sesionParaTocar(ctx, id);
      const actualizada = await llamarRuta(ctx, cambiarPeticion, {
        metodo: "PATCH",
        ruta: `/api/sesiones/${id}/peticiones`,
        params: { id },
        cuerpo: {
          requirementId: peticion_id,
          accion: "editar",
          kind: cambios.tipo,
          title: cambios.titulo,
          instructions: cambios.instrucciones,
          steps: cambios.pasos,
          required: cambios.obligatoria,
          dueDate: aMedianoche(cambios.fecha_limite),
        },
      });
      return { actualizada: peticionDe(actualizada, peticion_id) };
    },
  }),

  herramienta({
    nombre: "ordenar_peticiones_sesion",
    titulo: "Ordenar las peticiones de una sesión",
    descripcion:
      "Pone las peticiones de una sesión en el orden que mandes, que es el orden en que el creador las ve en " +
      "su portal. Manda los ids en el orden deseado; las que no mandes se quedan al final, como estaban.",
    permisos: ["ver_sesiones", "editar_sesiones"],
    escribe: true,
    entrada: z.object({
      id: ID_SESION,
      orden: z
        .array(z.string())
        .min(1)
        .max(500)
        .describe("Ids de las peticiones (rq_…), de la primera a la última."),
    }),
    ejecutar: async ({ id, orden }, ctx) => {
      await sesionParaTocar(ctx, id);
      await llamarRuta(ctx, ordenarPeticiones, {
        metodo: "PUT",
        ruta: `/api/sesiones/${id}/peticiones`,
        params: { id },
        cuerpo: { orden },
      });
      return { ok: true };
    },
  }),

  herramienta({
    nombre: "eliminar_peticion_sesion",
    titulo: "Eliminar una petición de una sesión",
    descripcion:
      "Borra una petición del checklist de una sesión, con lo que el creador hubiera entregado en ella. Deja " +
      "de verla en su portal y no se puede deshacer. Si la petición es de una pieza pactada (pieza_id en " +
      "ver_sesion), borrarla quita también la pieza de la campaña, con sus vistas y lo que se le iba a pagar: " +
      "hace falta poder editar esa campaña, confirmarlo con la persona y mandar quitar_pieza en true. Una " +
      "pieza ya pagada no se quita desde aquí.",
    permisos: ["ver_sesiones", "editar_sesiones"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      id: ID_SESION,
      peticion_id: ID_PETICION,
      quitar_pieza: z
        .boolean()
        .default(false)
        .describe(
          "Obligatorio en true si la petición es de una pieza pactada: confirma que se quita también la pieza.",
        ),
    }),
    ejecutar: async ({ id, peticion_id, quitar_pieza }, ctx) => {
      const { sesion } = await sesionParaTocar(ctx, id);

      // La ruta contesta «ok» aunque la petición no exista, para aguantar el
      // doble clic. A Claude le conviene saber que no borró nada.
      const pedida = sesion.requirements.find((r) => r.id === peticion_id);
      if (!pedida) throw new ErrorHerramienta("No existe ninguna petición con ese id en esa sesión.");

      // Una petición de una pieza pactada es esa pieza. La pantalla las borra
      // juntas y pregunta antes; dejar la pieza hacía que sus vistas y su pago
      // siguieran contando para algo que el equipo ya daba por borrado.
      const conPieza = pedida.deliverableId !== null;
      if (conPieza && !quitar_pieza) {
        throw new ErrorHerramienta(
          `«${pedida.title}» es una pieza pactada de la campaña: al borrarla se quita también de la campaña, ` +
            "con sus vistas y lo que se le iba a pagar. Confírmalo con la persona y repite con quitar_pieza " +
            "en true.",
        );
      }
      // El permiso sobre la campaña lo comprueba la ruta. Que el módulo de
      // campañas esté apagado, no: eso se mira aquí.
      if (conPieza && !puede(ctx, "ver_campanas")) {
        throw new ErrorHerramienta(
          "Esa petición es de una pieza pactada y tu rol no permite quitar piezas de la campaña.",
        );
      }

      await llamarRuta(ctx, eliminarPeticion, {
        metodo: "DELETE",
        ruta: `/api/sesiones/${id}/peticiones`,
        params: { id },
        consulta: conPieza
          ? { requirementId: peticion_id, conPieza: "1" }
          : { requirementId: peticion_id },
      });
      return { ok: true, eliminada: pedida.title, pieza_quitada: conPieza };
    },
  }),

  /* ---------------- Revisar lo entregado ---------------- */

  herramienta({
    nombre: "aprobar_entrega_sesion",
    titulo: "Aprobar una entrega",
    descripcion:
      "Aprueba lo que el creador entregó en una petición. El creador la ve aprobada en su portal y, si es de " +
      "una pieza pactada, la pieza pasa a «publicado» en la campaña. Úsala cuando la petición está en " +
      "«enviado» y la persona ya dio la entrega por buena. Una aprobación por error se corrige con " +
      "cambiar_estado_peticion_sesion.",
    permisos: ["ver_sesiones", "editar_sesiones"],
    escribe: true,
    entrada: z.object({ id: ID_SESION, peticion_id: ID_PETICION }),
    ejecutar: async ({ id, peticion_id }, ctx) => {
      await sesionParaTocar(ctx, id);
      const actualizada = await llamarRuta(ctx, cambiarPeticion, {
        metodo: "PATCH",
        ruta: `/api/sesiones/${id}/peticiones`,
        params: { id },
        cuerpo: { requirementId: peticion_id, accion: "aprobar" },
      });
      return { actualizada: peticionDe(actualizada, peticion_id) };
    },
  }),

  herramienta({
    nombre: "pedir_cambios_entrega",
    titulo: "Pedir cambios en una entrega",
    descripcion:
      "Devuelve una entrega al creador pidiéndole cambios. En su portal la petición pasa a «Cambios pedidos» " +
      "con el texto que mandes, tal cual: escríbelo para él y acuérdalo antes con la persona. Si la petición " +
      "es de una pieza pactada, la pieza vuelve a «pendiente» en la campaña.",
    permisos: ["ver_sesiones", "editar_sesiones"],
    escribe: true,
    entrada: z.object({
      id: ID_SESION,
      peticion_id: ID_PETICION,
      // La ruta admite pedir cambios sin decir cuáles; la pantalla no, y con
      // razón: al creador le llegaría un «Cambios pedidos» sin nada que hacer.
      que_cambiar: z.string().trim().min(1).describe("Qué tiene que cambiar. Lo lee el creador en su portal."),
    }),
    ejecutar: async ({ id, peticion_id, que_cambiar }, ctx) => {
      await sesionParaTocar(ctx, id);
      const actualizada = await llamarRuta(ctx, cambiarPeticion, {
        metodo: "PATCH",
        ruta: `/api/sesiones/${id}/peticiones`,
        params: { id },
        cuerpo: { requirementId: peticion_id, accion: "cambios", reviewNotes: que_cambiar },
      });
      return { actualizada: peticionDe(actualizada, peticion_id) };
    },
  }),

  herramienta({
    nombre: "cambiar_estado_peticion_sesion",
    titulo: "Corregir el estado de una petición",
    descripcion:
      "Pone a mano una petición en «pendiente» (como si no se hubiera entregado) o en «enviado» (entregada y " +
      "esperando revisión). Es para corregir: algo que se aprobó por error, o una entrega que llegó por otro " +
      "lado. Para aprobar o pedir cambios usa aprobar_entrega_sesion y pedir_cambios_entrega. El creador ve " +
      "el estado nuevo en su portal. Volver a «pendiente» borra las notas de revisión y devuelve también la " +
      "pieza pactada a pendiente en la campaña, salvo que ya esté pagada.",
    permisos: ["ver_sesiones", "editar_sesiones"],
    escribe: true,
    entrada: z.object({
      id: ID_SESION,
      peticion_id: ID_PETICION,
      estado: z.enum(["pendiente", "enviado"]),
    }),
    ejecutar: async ({ id, peticion_id, estado }, ctx) => {
      await sesionParaTocar(ctx, id);
      const actualizada = await llamarRuta(ctx, cambiarPeticion, {
        metodo: "PATCH",
        ruta: `/api/sesiones/${id}/peticiones`,
        params: { id },
        cuerpo: { requirementId: peticion_id, accion: "estado", status: estado },
      });
      return { actualizada: peticionDe(actualizada, peticion_id) };
    },
  }),

  /* ---------------- Material ---------------- */

  herramienta({
    nombre: "agregar_material_sesion",
    titulo: "Compartir material en una sesión",
    descripcion:
      "Comparte un enlace o una nota en una sesión: un guion, una referencia, un borrador… El creador y el " +
      "cliente lo ven en su portal en cuanto se añade, firmado con el nombre de quien conectó. Solo enlaces " +
      "y texto: los archivos se suben desde la aplicación. No se puede en una sesión cerrada.",
    permisos: ["ver_sesiones", "editar_sesiones"],
    escribe: true,
    entrada: z.object({
      id: ID_SESION,
      tipo: CLASE.default("entregable").describe("Qué clase de material es."),
      titulo: z.string().trim().min(1),
      // La ruta admite cualquier texto, pero en el portal esto es un enlace que
      // pulsa alguien de fuera: aquí solo entran direcciones web de verdad.
      url: z
        .url({ protocol: /^https?$/ })
        .nullable()
        .default(null)
        .describe("Enlace completo (https://…). null si es solo una nota."),
      notas: z.string().default(""),
    }),
    ejecutar: async ({ id, ...datos }, ctx) => {
      await sesionParaTocar(ctx, id);
      const { item } = await llamarRuta(ctx, agregarMaterial, {
        metodo: "POST",
        ruta: `/api/sesiones/${id}/items`,
        params: { id },
        cuerpo: { kind: datos.tipo, title: datos.titulo, url: datos.url, notes: datos.notas },
      });
      return { creado: material(item), url: enlace(ctx, `/sesiones/${id}`) };
    },
  }),

  herramienta({
    nombre: "quitar_material_sesion",
    titulo: "Quitar material de una sesión",
    descripcion:
      "Quita un elemento del material de una sesión, lo haya subido la agencia, el creador o el cliente. Deja " +
      "de verse en el portal y no se puede recuperar.",
    permisos: ["ver_sesiones", "editar_sesiones"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      id: ID_SESION,
      material_id: z.string().min(1).describe("Id del elemento (it_…). Sale de ver_sesion."),
    }),
    ejecutar: async ({ id, material_id }, ctx) => {
      const { sesion } = await sesionParaTocar(ctx, id);
      await llamarRuta(ctx, quitarMaterial, {
        metodo: "DELETE",
        ruta: `/api/sesiones/${id}/items`,
        params: { id },
        consulta: { itemId: material_id },
      });
      return { ok: true, eliminado: sesion.items.find((i) => i.id === material_id)?.title ?? null };
    },
  }),

  /* ---------------- Accesos ---------------- */

  // Crear un acceso o reiniciarlo fabrica un código nuevo, y la ruta lo
  // devuelve: eso se queda en la aplicación. Aquí solo se cierra y se reabre
  // la puerta de un acceso que ya existe, y de la respuesta —que trae la
  // sesión con todos sus códigos— no sale más que el acceso tocado.

  herramienta({
    nombre: "revocar_acceso_sesion",
    titulo: "Revocar un acceso al portal",
    descripcion:
      "Deja sin efecto el acceso de una persona de fuera —creador, cliente o invitado— al portal de una " +
      "sesión: su enlace deja de abrir en el acto. El acceso no se borra y se puede devolver con " +
      "reactivar_acceso_sesion. Crear accesos, reiniciarlos y copiar sus enlaces se hace en la aplicación.",
    permisos: ["ver_sesiones", "editar_sesiones"],
    escribe: true,
    entrada: z.object({
      id: ID_SESION,
      acceso_id: z.string().min(1).describe("Id del acceso (ac_…). Sale de ver_sesion."),
    }),
    ejecutar: async ({ id, acceso_id }, ctx) => {
      await sesionParaTocar(ctx, id);
      const { session } = await llamarRuta(ctx, cambiarAcceso, {
        metodo: "PATCH",
        ruta: `/api/sesiones/${id}/accesos`,
        params: { id },
        cuerpo: { accessId: acceso_id, action: "revocar" },
      });
      const tocado = session.accesses.find((a) => a.id === acceso_id);
      return { ok: true, acceso: tocado ? acceso(tocado) : null };
    },
  }),

  herramienta({
    nombre: "reactivar_acceso_sesion",
    titulo: "Reactivar un acceso al portal",
    descripcion:
      "Vuelve a activar un acceso revocado: esa persona de fuera entra otra vez al portal con el mismo enlace " +
      "que ya tenía. No crea enlaces ni los enseña; si el enlace se perdió o llegó a quien no debía, hay que " +
      "reiniciarlo en la aplicación.",
    permisos: ["ver_sesiones", "editar_sesiones"],
    escribe: true,
    entrada: z.object({
      id: ID_SESION,
      acceso_id: z.string().min(1).describe("Id del acceso (ac_…). Sale de ver_sesion."),
    }),
    ejecutar: async ({ id, acceso_id }, ctx) => {
      await sesionParaTocar(ctx, id);
      const { session } = await llamarRuta(ctx, cambiarAcceso, {
        metodo: "PATCH",
        ruta: `/api/sesiones/${id}/accesos`,
        params: { id },
        cuerpo: { accessId: acceso_id, action: "reactivar" },
      });
      const tocado = session.accesses.find((a) => a.id === acceso_id);
      return { ok: true, acceso: tocado ? acceso(tocado) : null };
    },
  }),
];
