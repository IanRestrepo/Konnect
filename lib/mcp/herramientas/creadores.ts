import { z } from "zod";
import { POST as crearCreador } from "@/app/api/creadores/route";
import { PATCH as editarCreador } from "@/app/api/creadores/[id]/route";
import { DELETE as quitarAgencia, PUT as guardarAgencia } from "@/app/api/creadores/[id]/agencia/route";
import { PUT as guardarOtrosContactos } from "@/app/api/creadores/[id]/campos-contacto/route";
import {
  DELETE as quitarCanal,
  PATCH as editarCanal,
  POST as agregarCanal,
} from "@/app/api/creadores/[id]/canales/route";
import { PUT as guardarContactos } from "@/app/api/creadores/[id]/contactos/route";
import { DELETE as quitarPaquete, POST as guardarPaquete } from "@/app/api/creadores/[id]/paquetes/route";
import { POST as leerRedes } from "@/app/api/creadores/[id]/redes/leer/route";
import { PUT as guardarRedes } from "@/app/api/creadores/[id]/redes/route";
import { PUT as guardarTarifas } from "@/app/api/creadores/[id]/tarifas/route";
import { PUT as guardarOtrosContactosEmpresa } from "@/app/api/empresas/[id]/campos-contacto/route";
import { campanasVisibles } from "@/lib/campaign-access";
import { creatorCampaigns, getCampaigns, getCompanies, getCreator, getCreators } from "@/lib/data";
import { enlace, puede, type ContextoMcp } from "@/lib/mcp/contexto";
import {
  ErrorHerramienta,
  PAGINA,
  contiene,
  herramienta,
  llamarRuta,
  paginar,
} from "@/lib/mcp/herramienta";
import { IMPORTE_MAXIMO, creatorPayout } from "@/lib/pricing";
import { findCreatorDuplicates } from "@/lib/store";
import type { Creator, CreatorChannel, CreatorPackage, CreatorRate, SocialLink } from "@/lib/types";
import { fetchChannel, hasApiKey } from "@/lib/youtube";

/* ---------------- Creadores ---------------- */

/*
 * La ficha de un creador lleva pegado lo más delicado de Konnect: sus cuentas
 * de cobro, su identificación fiscal, su nombre legal, su dirección, su
 * documento y las llaves con las que se lee su analítica. En la pantalla eso
 * vive detrás de un permiso aparte y de un código; aquí sencillamente no
 * existe. Nada de este archivo lo devuelve —ni censurado, ni los últimos
 * dígitos, ni si lo tiene guardado o no— y nada lo acepta: las rutas de alta y
 * de edición admiten esos campos, pero las herramientas no los ofrecen.
 *
 * Por eso todo lo que sale se arma campo a campo y nunca con `...creador`: un
 * campo nuevo en la ficha no llega a Claude hasta que alguien lo apunte aquí.
 */

const PLATAFORMA = z.enum([
  "youtube",
  "instagram",
  "tiktok",
  "x",
  "twitch",
  "kick",
  "discord",
  "roblox",
  "web",
]);
const TIPO_PIEZA = z.enum(["video", "short", "integracion", "directo", "post", "historia"]);
const ESTADO = z.enum(["activo", "pausado", "prospecto", "archivado"]);
const MONEDA = z.enum(["USD", "MXN", "COP", "EUR"]);

const ID_CREADOR = z.string().describe("Id del creador (cr_…). Sale de listar_creadores.");

const CATEGORIAS = z.array(z.string().max(60)).min(1).max(12);

/**
 * Entero y con el tope de la columna (`Int` de Postgres). Las rutas admiten
 * decimales y hasta 5.000 millones, pero la base no, y lo que no cabe sale
 * como un fallo sin explicación.
 */
const SEGUIDORES = z.number().int().min(0).max(2_147_483_647);

const IMPORTE = z.number().min(0).max(IMPORTE_MAXIMO);

const TARIFA = z.object({
  plataforma: PLATAFORMA,
  tipo: TIPO_PIEZA.describe(
    "Familia de la pieza. En cada red se llama distinto: «short» es un Reel en Instagram y un video en " +
      "TikTok; «integracion» es una mención dentro de un video o de un directo.",
  ),
  importe: IMPORTE.default(0).describe(
    "Lo que cobra el creador por la pieza, en su moneda. Con 0 la tarifa no se guarda.",
  ),
  precio_cliente: IMPORTE.nullable()
    .default(null)
    .describe("Precio al cliente, el del media kit. null = la tarifa con el margen de la agencia encima."),
  canal_id: z
    .string()
    .default("")
    .describe(
      "Id de uno de sus canales adicionales (ch_…) si la tarifa es solo de ese canal. Vacío = toda la red.",
    ),
});

const OTRO_CONTACTO = z.object({
  etiqueta: z.string().min(1).describe("Qué es: «Discord», «Telegram», «Correo del mánager»…"),
  valor: z.string().default(""),
});

/** Sin llave de YouTube, Konnect responde con canales inventados: el «Modo demo» de la pantalla. */
const AVISO_DEMO =
  "YouTube no está configurado en Konnect: el canal y sus cifras son de demostración, no reales. " +
  "Díselo a la persona.";

/* ---------------- Lo que se devuelve ---------------- */

/**
 * Las cifras que encabezan la ficha. Fuera de YouTube mandan las de su perfil
 * en la red principal —lo que se escribe en «Redes sociales» y lo que lee
 * actualizar_seguidores_creador—: la copia de la ficha puede haberse quedado
 * con la del alta.
 */
function cifras(creador: Creator) {
  const principal =
    creador.mainPlatform === "youtube"
      ? undefined
      : creador.socials.find((s) => s.platform === creador.mainPlatform);
  return {
    audiencia: principal?.followers || creador.subscribers,
    vistas_totales: principal?.totalViews || creador.totalViews,
    publicaciones: principal?.contentCount || creador.videoCount,
    actualizadas: principal?.metricsUpdatedAt ?? creador.metricsUpdatedAt,
  };
}

/** Lo justo para reconocer a un creador en una lista. */
function resumen(ctx: ContextoMcp, creador: Creator) {
  const { audiencia, vistas_totales } = cifras(creador);
  return {
    id: creador.id,
    nombre: creador.name,
    usuario: creador.handle,
    plataforma_principal: creador.mainPlatform,
    pais: creador.country || null,
    categorias: creador.categories,
    estado: creador.status,
    exclusivo: creador.exclusive,
    audiencia,
    vistas_totales,
    url: enlace(ctx, `/creadores/${creador.id}`),
  };
}

function mostrarCanal(canal: CreatorChannel) {
  return {
    id: canal.id,
    nombre: canal.label,
    usuario: canal.handle,
    url: canal.channelUrl,
    suscriptores: canal.subscribers,
    vistas_totales: canal.totalViews,
    videos: canal.videoCount,
    etiquetas: canal.tags,
    cifras_actualizadas: canal.metricsUpdatedAt,
  };
}

function mostrarRed(red: SocialLink) {
  return {
    id: red.id,
    plataforma: red.platform,
    usuario: red.handle,
    url: red.url,
    seguidores: red.followers,
    vistas_totales: red.totalViews,
    publicaciones: red.contentCount,
    cifras_actualizadas: red.metricsUpdatedAt,
  };
}

function mostrarTarifa(tarifa: CreatorRate) {
  return {
    plataforma: tarifa.platform,
    tipo: tarifa.type,
    importe: tarifa.amount,
    precio_cliente: tarifa.clientAmount,
    canal_id: tarifa.channelId || null,
  };
}

function mostrarPaquete(paquete: CreatorPackage) {
  return {
    id: paquete.id,
    nombre: paquete.name,
    precio: paquete.price,
    piezas: paquete.items.map((i) => ({
      plataforma: i.platform,
      tipo: i.type,
      nombre_propio: i.customType,
      cantidad: i.qty,
    })),
    notas: paquete.notes,
  };
}

/**
 * Las campañas en las que participa, con lo suyo en cada una. Solo las que
 * esta cuenta puede ver: quien tiene «solo sus campañas», solo las suyas.
 */
async function campanasDe(ctx: ContextoMcp, creadorId: string) {
  const [todas, empresas] = await Promise.all([getCampaigns(), getCompanies()]);
  return creatorCampaigns(campanasVisibles(ctx.session, todas), creadorId).map((c) => {
    const suyas = c.deliverables.filter((d) => d.creatorId === creadorId);
    const publicadas = suyas.filter((d) => d.status === "publicado");
    // Lo cancelado ni se paga ni cuenta, igual que en la ficha.
    const pactado = suyas
      .filter((d) => d.status !== "cancelado")
      .reduce((s, d) => s + creatorPayout(d, c), 0);
    return {
      id: c.id,
      nombre: c.name,
      estado: c.status,
      empresa: empresas.find((e) => e.id === c.companyId)?.name ?? null,
      moneda: c.currency,
      piezas: suyas.length,
      piezas_publicadas: publicadas.length,
      piezas_por_entregar: suyas.filter((d) => d.status === "pendiente").length,
      pactado_con_el_creador: Math.round(pactado * 100) / 100,
      vistas: publicadas.reduce((s, d) => s + (d.views ?? 0), 0),
      url: enlace(ctx, `/campanas/${c.id}`),
    };
  });
}

/* ---------------- Antes de escribir ---------------- */

/**
 * Lee un canal de YouTube, como hace el alta de la pantalla antes de guardar.
 * El mensaje de error pasa tal cual, que es el trato que le da la ruta de
 * canales: «No encontramos ese canal.», «El enlace no parece de un canal…».
 */
async function leerCanal(enlaceCanal: string) {
  try {
    return await fetchChannel(enlaceCanal);
  } catch (error) {
    throw new ErrorHerramienta(error instanceof Error ? error.message : "No pudimos leer el canal.");
  }
}

/**
 * La base no admite dos tarifas para la misma red, tipo y canal, y las rutas no
 * lo comprueban: la lista entera fallaría sin decir por qué. Se avisa antes.
 */
function sinRepetidas(tarifas: { plataforma: string; tipo: string; canal_id?: string }[]) {
  const vistas = new Set<string>();
  for (const t of tarifas) {
    const llave = `${t.plataforma}|${t.tipo}|${t.canal_id ?? ""}`;
    if (vistas.has(llave)) {
      const donde = t.canal_id ? `${t.plataforma}, para el mismo canal` : t.plataforma;
      throw new ErrorHerramienta(`Hay más de una tarifa de «${t.tipo}» en ${donde}. Deja solo una.`);
    }
    vistas.add(llave);
  }
}

export const creadores = [
  /* ---------------- Consultar ---------------- */

  herramienta({
    nombre: "listar_creadores",
    titulo: "Listar creadores",
    descripcion:
      "Lista los creadores con los que trabaja la agencia, del más reciente al más antiguo, archivados " +
      "incluidos. Se puede filtrar por texto —nombre o @—, estado, categoría, país y plataforma principal. " +
      "Devuelve un resumen de cada uno con su audiencia (suscriptores en YouTube, seguidores en el resto); " +
      "para tarifas, redes y contactos usa ver_creador.",
    permisos: ["ver_creadores"],
    entrada: z.object({
      buscar: z
        .string()
        .optional()
        .describe("Texto a buscar en el nombre o en su @: el de la ficha, sus canales o sus redes."),
      estado: ESTADO.optional().describe("Solo los que estén en este estado."),
      categoria: z.string().optional().describe("Solo los que lleven esta categoría, sea o no la principal."),
      pais: z.string().optional().describe("Solo los de este país, tal como está escrito en las fichas."),
      plataforma: PLATAFORMA.optional().describe("Solo los que tienen esta como plataforma principal."),
      ...PAGINA,
    }),
    ejecutar: async ({ buscar, estado, categoria, pais, plataforma, limite, desde }, ctx) => {
      const todos = await getCreators();
      const filtrados = todos.filter((c) => {
        if (estado && c.status !== estado) return false;
        if (plataforma && c.mainPlatform !== plataforma) return false;
        if (pais && !contiene(c.country, pais)) return false;
        if (categoria && !c.categories.some((cat) => contiene(cat, categoria))) return false;
        if (!buscar) return true;
        return (
          contiene(c.name, buscar) ||
          contiene(c.handle, buscar) ||
          c.channels.some((canal) => contiene(canal.handle, buscar)) ||
          c.socials.some((red) => contiene(red.handle, buscar))
        );
      });
      return paginar(
        filtrados.map((c) => resumen(ctx, c)),
        { limite, desde },
      );
    },
  }),

  herramienta({
    nombre: "ver_creador",
    titulo: "Ver un creador",
    descripcion:
      "Ficha completa de un creador: datos, categorías, cifras de audiencia, canales adicionales, redes, " +
      "tarifas por red y tipo de pieza, paquetes, la agencia que lo representa, contactos y notas. Si tu " +
      "rol ve campañas, también las campañas en las que participa, con sus piezas y lo pactado con él. No " +
      "incluye datos de pago, datos personales ni llaves de API: eso solo se ve en la aplicación, con el " +
      "código.",
    permisos: ["ver_creadores"],
    entrada: z.object({ id: ID_CREADOR }),
    ejecutar: async ({ id }, ctx) => {
      const creador = await getCreator(id);
      if (!creador) throw new ErrorHerramienta("No existe ningún creador con ese id.");

      // Las campañas son otro módulo: quien no lo ve tampoco las ve desde aquí,
      // y quien solo ve las suyas, solo las suyas. La pantalla de la ficha es
      // más generosa —las enseña todas a quien ve creadores—; aquí no.
      const campanas = puede(ctx, "ver_campanas") ? await campanasDe(ctx, creador.id) : null;

      const { publicaciones, actualizadas } = cifras(creador);
      // Las tarifas de antes, sin red. Ya no se editan, pero siguen siendo el
      // precio que se propone cuando no hay tarifa para esa red.
      const antiguas = creador.rateVideo > 0 || creador.rateShort > 0 || creador.rateIntegration > 0;

      // Campo a campo. Fuera se quedan, a propósito: `banking`, `bankAccounts`,
      // `paymentMethods`, `hasRealName`, `hasAddress`, `hasIdDocument` y
      // `apiConnections`.
      return {
        ...resumen(ctx, creador),
        publicaciones,
        cifras_actualizadas: actualizadas,
        correo: creador.email,
        telefono: creador.phone,
        moneda: creador.currency,
        notas: creador.notes,
        alta: creador.createdAt,
        canal_principal: creador.channelUrl
          ? { youtube_id: creador.channelId, url: creador.channelUrl }
          : null,
        canales: creador.channels.map(mostrarCanal),
        redes: creador.socials.map(mostrarRed),
        tarifas: creador.rates.map(mostrarTarifa),
        tarifas_antiguas: antiguas
          ? { video: creador.rateVideo, short: creador.rateShort, integracion: creador.rateIntegration }
          : null,
        paquetes: creador.packages.map(mostrarPaquete),
        agencia: creador.agency
          ? {
              nombre: creador.agency.name,
              exclusiva: creador.agency.exclusive,
              contacto: creador.agency.contactName,
              correo: creador.agency.email,
              telefono: creador.agency.phone,
              web: creador.agency.website,
              notas: creador.agency.notes,
            }
          : null,
        contactos: creador.contacts.map((c) => ({
          nombre: c.name,
          cargo: c.role,
          correo: c.email,
          telefono: c.phone,
          principal: c.primary,
          notas: c.notes,
        })),
        otros_contactos: creador.contactFields.map((f) => ({ etiqueta: f.label, valor: f.value })),
        capturas_de_estadisticas: creador.statShots.length,
        campanas,
      };
    },
  }),

  herramienta({
    nombre: "buscar_duplicados_creador",
    titulo: "Buscar creadores parecidos",
    descripcion:
      "Busca creadores que ya existen y se parecen a uno que se quiere dar de alta: el mismo canal de " +
      "YouTube, el mismo @ en la ficha o en una de sus redes, el mismo correo o el mismo nombre exacto. " +
      "Úsala antes de crear_creador. Devuelve como mucho cinco, cada uno con el motivo del parecido; una " +
      "lista vacía quiere decir que no hay ninguno.",
    permisos: ["ver_creadores"],
    entrada: z.object({
      nombre: z.string().optional().describe("Nombre tal cual. Solo cuenta si coincide entero."),
      usuario: z.string().optional().describe("Su @ en su plataforma principal, con o sin arroba."),
      correo: z.string().optional(),
      youtube_id: z.string().optional().describe("Id de su canal de YouTube (UC…), si se conoce."),
      otras_redes: z
        .array(z.object({ plataforma: PLATAFORMA, usuario: z.string().min(1) }))
        .default([])
        .describe("Sus otros perfiles. El @ se busca en todas las redes, no solo en la indicada."),
    }),
    ejecutar: async ({ nombre, usuario, correo, youtube_id, otras_redes }, ctx) => {
      const hayDatos = [nombre, usuario, correo, youtube_id, ...otras_redes.map((r) => r.usuario)].some((v) =>
        v?.trim(),
      );
      if (!hayDatos) throw new ErrorHerramienta("Indica al menos un dato por el que buscar.");

      const parecidos = await findCreatorDuplicates({
        channelId: youtube_id,
        handle: usuario,
        email: correo,
        name: nombre,
        socials: otras_redes.map((r) => ({ platform: r.plataforma, handle: r.usuario })),
      });
      return {
        parecidos: parecidos.map((p) => ({
          id: p.id,
          nombre: p.name,
          usuario: p.handle,
          motivo: p.motivo,
          url: enlace(ctx, `/creadores/${p.id}`),
        })),
      };
    },
  }),

  /* ---------------- La ficha ---------------- */

  herramienta({
    nombre: "crear_creador",
    titulo: "Crear un creador",
    descripcion:
      "Da de alta un creador. Si se parece a uno que ya existe no lo crea y dice a cuál: solo si de verdad " +
      "es otra persona se repite con forzar. Si su plataforma principal es YouTube hay que dar " +
      "canal_youtube, y el nombre, el @, la foto, el país y las cifras se leen de YouTube; en el resto de " +
      "redes se escriben aquí. Hace falta al menos una categoría. Los datos de pago y los personales no se " +
      "cargan desde aquí: se añaden después en la aplicación.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    consultaFuera: true,
    entrada: z.object({
      plataforma_principal: PLATAFORMA.default("youtube").describe(
        "Dónde publica sobre todo. No se puede cambiar después.",
      ),
      canal_youtube: z
        .string()
        .optional()
        .describe(
          "Enlace o @ de su canal de YouTube. Obligatorio si la plataforma principal es YouTube; en las " +
            "demás no se usa (sus otros perfiles van en otras_redes).",
        ),
      nombre: z
        .string()
        .optional()
        .describe("Cómo se le conoce. Obligatorio salvo en YouTube, donde se toma el nombre del canal."),
      usuario: z
        .string()
        .default("")
        .describe("Su @ en la plataforma principal. En YouTube se toma del canal."),
      seguidores: SEGUIDORES.default(0).describe(
        "Su audiencia en la plataforma principal. En YouTube se lee del canal.",
      ),
      otras_redes: z
        .array(
          z.object({
            plataforma: PLATAFORMA,
            usuario: z.string().min(1),
            seguidores: SEGUIDORES.default(0),
          }),
        )
        .default([])
        .describe("Sus perfiles en otras redes. El de la plataforma principal se añade solo."),
      pais: z.string().optional().describe("En YouTube, si no lo indicas, se toma el del canal."),
      categorias: CATEGORIAS.describe(
        "La primera es la principal. Usa las del catálogo de categorías, o las que ya llevan otros " +
          "creadores, antes de escribir una nueva casi igual.",
      ),
      estado: ESTADO.default("prospecto"),
      exclusivo: z.boolean().default(false).describe("Solo trabaja con esta agencia."),
      correo: z.string().default(""),
      telefono: z.string().default(""),
      moneda: MONEDA.default("USD").describe("Moneda en la que cobra: la de sus tarifas y paquetes."),
      tarifas: z
        .array(TARIFA.omit({ canal_id: true }))
        .default([])
        .describe("Lo que cobra por cada tipo de pieza en cada red."),
      otros_contactos: z
        .array(OTRO_CONTACTO)
        .default([])
        .describe("Contactos con nombre libre que no caben en correo y teléfono."),
      notas: z
        .string()
        .default("")
        .describe(
          "Contexto para el equipo. Nada de datos de pago ni documentos: eso va cifrado, en la aplicación.",
        ),
      forzar: z
        .boolean()
        .default(false)
        .describe(
          "Crear aunque se parezca a otro que ya existe. Solo después de confirmar con la persona que no es " +
            "el mismo.",
        ),
    }),
    ejecutar: async (args, ctx) => {
      sinRepetidas(args.tarifas);

      // En YouTube la ficha nace del canal, igual que en la pantalla: sin él
      // quedaría sin enlace, sin foto y con las cifras a cero, y nada de eso
      // se puede corregir después.
      const esYoutube = args.plataforma_principal === "youtube";
      if (esYoutube && !args.canal_youtube?.trim()) {
        throw new ErrorHerramienta(
          "Para un creador de YouTube hace falta canal_youtube: de ahí salen su nombre, su @ y sus cifras.",
        );
      }
      const canal = esYoutube ? await leerCanal(args.canal_youtube ?? "") : null;

      const nombre = args.nombre?.trim() || canal?.name || "";
      if (!nombre) throw new ErrorHerramienta("Falta el nombre.");
      // Sin @, el nombre hace de usuario: es lo que hace el alta de la pantalla.
      const usuario = canal?.handle || args.usuario.trim() || nombre;
      const audiencia = canal ? canal.subscribers : args.seguidores;

      // Su perfil en la red principal va siempre entre sus redes: de ahí lee
      // la ficha la audiencia de quien no es de YouTube.
      const redes = [
        {
          platform: args.plataforma_principal,
          handle: usuario,
          url: canal?.channelUrl ?? "",
          followers: audiencia,
        },
        ...args.otras_redes.map((r) => ({
          platform: r.plataforma,
          handle: r.usuario,
          url: "",
          followers: r.seguidores,
        })),
      ];

      // La ruta rechaza los parecidos y devuelve la lista, pero de un error
      // solo llega el mensaje. Se mira antes aquí, con la misma función y los
      // mismos datos, para poder decir a quién se parece. Es una lectura: quien
      // decide si se crea sigue siendo la ruta, que lo vuelve a comprobar.
      if (!args.forzar) {
        const parecidos = await findCreatorDuplicates({
          channelId: canal?.channelId,
          handle: usuario,
          email: args.correo,
          name: nombre,
          socials: redes,
        });
        if (parecidos.length > 0) {
          const lista = parecidos
            .map((p) => `${p.name}${p.handle ? ` (${p.handle})` : ""}, id ${p.id}: ${p.motivo}`)
            .join("; ");
          throw new ErrorHerramienta(
            `No se ha creado: ya hay quien se parece. ${lista}. Si es la misma persona, usa su ficha; ` +
              "si de verdad es otra, repite con forzar en true.",
          );
        }
      }

      const { creator } = await llamarRuta(ctx, crearCreador, {
        metodo: "POST",
        ruta: "/api/creadores",
        cuerpo: {
          name: nombre,
          handle: usuario,
          mainPlatform: args.plataforma_principal,
          // Los campos de canal solo existen en YouTube.
          channelId: canal?.channelId ?? "",
          channelUrl: canal?.channelUrl ?? "",
          avatarUrl: canal?.avatarUrl ?? null,
          country: args.pais ?? canal?.country ?? "",
          subscribers: audiencia,
          totalViews: canal?.totalViews ?? 0,
          videoCount: canal?.videoCount ?? 0,
          socials: redes,
          categories: args.categorias,
          status: args.estado,
          exclusive: args.exclusivo,
          email: args.correo,
          phone: args.telefono,
          currency: args.moneda,
          rates: args.tarifas.map((t) => ({
            platform: t.plataforma,
            type: t.tipo,
            amount: t.importe,
            clientAmount: t.precio_cliente,
          })),
          contactFields: args.otros_contactos.map((c) => ({ label: c.etiqueta, value: c.valor })),
          notes: args.notas,
          force: args.forzar,
        },
      });
      return {
        creado: resumen(ctx, creator),
        ...(canal?.source === "demo" ? { aviso: AVISO_DEMO } : {}),
      };
    },
  }),

  herramienta({
    nombre: "editar_creador",
    titulo: "Editar un creador",
    descripcion:
      "Cambia los datos generales de un creador. Manda solo los campos que cambian; el resto se queda como " +
      "está. La plataforma principal, el canal de YouTube y sus cifras no se cambian aquí. Canales, redes, " +
      "tarifas, paquetes, agencia y contactos tienen cada uno su herramienta. Los datos de pago y los " +
      "personales solo se editan en la aplicación.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    entrada: z.object({
      id: ID_CREADOR,
      nombre: z.string().min(1).optional(),
      usuario: z.string().optional().describe("Su @ en la plataforma principal."),
      pais: z.string().optional(),
      categorias: CATEGORIAS.optional().describe(
        "Sustituye a todas sus categorías. La primera es la principal.",
      ),
      estado: ESTADO.optional(),
      exclusivo: z.boolean().optional().describe("Solo trabaja con esta agencia."),
      correo: z.string().optional(),
      telefono: z.string().optional(),
      moneda: MONEDA.optional().describe(
        "Moneda en la que cobra. Cambiarla no convierte sus tarifas ni sus paquetes.",
      ),
      notas: z
        .string()
        .optional()
        .describe("Sustituye a las notas actuales, no se añade. Nada de datos de pago ni documentos."),
    }),
    ejecutar: async ({ id, ...cambios }, ctx) => {
      const { creator } = await llamarRuta(ctx, editarCreador, {
        metodo: "PATCH",
        ruta: `/api/creadores/${id}`,
        params: { id },
        // La ruta admite además `personal`, `banking`, `bankAccounts` y
        // `paymentMethods`. No se mandan nunca: lo que no viene, no lo toca.
        cuerpo: {
          name: cambios.nombre,
          handle: cambios.usuario,
          country: cambios.pais,
          categories: cambios.categorias,
          status: cambios.estado,
          exclusive: cambios.exclusivo,
          email: cambios.correo,
          phone: cambios.telefono,
          currency: cambios.moneda,
          notes: cambios.notas,
        },
      });
      return { actualizado: resumen(ctx, creator) };
    },
  }),

  /* ---------------- Canales y redes ---------------- */

  herramienta({
    nombre: "agregar_canal_creador",
    titulo: "Añadir un canal a un creador",
    descripcion:
      "Añade a la ficha un canal adicional de YouTube del mismo creador: secundario, de clips, de " +
      "directos… Konnect lo busca en YouTube por su enlace o su @ y guarda su @ y sus cifras. No vale su " +
      "canal principal ni uno que ya esté en la ficha. Devuelve los canales adicionales tal como quedan, " +
      "con sus ids.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    consultaFuera: true,
    entrada: z.object({
      id: ID_CREADOR,
      enlace: z.string().min(1).describe("Enlace o @ del canal de YouTube."),
      nombre: z.string().default("Secundario").describe("Cómo lo llama la agencia: «Clips», «En vivo»…"),
      etiquetas: z
        .array(z.string().max(40))
        .max(8)
        .default([])
        .describe("De qué va el canal: «Gameplays», «Minecraft»…"),
    }),
    ejecutar: async ({ id, enlace: enlaceCanal, nombre, etiquetas }, ctx) => {
      const { creator } = await llamarRuta(ctx, agregarCanal, {
        metodo: "POST",
        ruta: `/api/creadores/${id}/canales`,
        params: { id },
        cuerpo: { url: enlaceCanal, label: nombre, tags: etiquetas },
      });
      return {
        creador: creator.name,
        canales: creator.channels.map(mostrarCanal),
        // La ruta no dice si leyó YouTube de verdad o respondió en modo demo.
        ...((await hasApiKey()) ? {} : { aviso: AVISO_DEMO }),
        url: enlace(ctx, `/creadores/${id}`),
      };
    },
  }),

  herramienta({
    nombre: "editar_canal_creador",
    titulo: "Editar un canal de un creador",
    descripcion:
      "Cambia el nombre con el que la agencia llama a un canal adicional y sus etiquetas. Manda solo lo " +
      "que cambia. Las cifras del canal no se tocan aquí.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    entrada: z.object({
      id: ID_CREADOR,
      canal_id: z.string().min(1).describe("Id del canal adicional (ch_…). Sale de ver_creador."),
      nombre: z.string().min(1).max(60).optional(),
      etiquetas: z
        .array(z.string().max(40))
        .max(8)
        .optional()
        .describe("Sustituyen a todas las que tenía."),
    }),
    ejecutar: async ({ id, canal_id, nombre, etiquetas }, ctx) => {
      await llamarRuta(ctx, editarCanal, {
        metodo: "PATCH",
        ruta: `/api/creadores/${id}/canales`,
        params: { id },
        cuerpo: { canal: canal_id, label: nombre, tags: etiquetas },
      });
      return { actualizado: canal_id, url: enlace(ctx, `/creadores/${id}`) };
    },
  }),

  herramienta({
    nombre: "quitar_canal_creador",
    titulo: "Quitar un canal de un creador",
    descripcion:
      "Quita un canal adicional de la ficha del creador. Con él se borran las tarifas propias de ese " +
      "canal. No se puede deshacer: para recuperarlo hay que volver a añadirlo y a ponerle sus tarifas.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      id: ID_CREADOR,
      canal_id: z.string().min(1).describe("Id del canal adicional (ch_…). Sale de ver_creador."),
    }),
    ejecutar: async ({ id, canal_id }, ctx) => {
      await llamarRuta(ctx, quitarCanal, {
        metodo: "DELETE",
        ruta: `/api/creadores/${id}/canales`,
        params: { id },
        consulta: { canal: canal_id },
      });
      return { quitado: canal_id, url: enlace(ctx, `/creadores/${id}`) };
    },
  }),

  herramienta({
    nombre: "guardar_redes_creador",
    titulo: "Guardar las redes de un creador",
    descripcion:
      "Sustituye la lista completa de redes sociales del creador. Para añadir o cambiar una, lee antes las " +
      "actuales con ver_creador y mándalas todas, con su id las que ya existían: la que no mandes se " +
      "borra. El enlace de cada perfil se arma solo a partir del usuario. Si no indicas seguidores se " +
      "conservan los que había. Fuera de YouTube, los seguidores de su red principal son la audiencia que " +
      "encabeza la ficha.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      id: ID_CREADOR,
      redes: z.array(
        z.object({
          id: z
            .string()
            .optional()
            .describe("El id de la red si ya existía (sale de ver_creador). Sin id, es nueva."),
          plataforma: PLATAFORMA,
          usuario: z.string().min(1).describe("Su @ en esa red, o la dirección entera del perfil."),
          seguidores: SEGUIDORES.optional().describe("Sin indicarlos, se quedan los que había."),
        }),
      ),
    }),
    ejecutar: async ({ id, redes }, ctx) => {
      const { creator } = await llamarRuta(ctx, guardarRedes, {
        metodo: "PUT",
        ruta: `/api/creadores/${id}/redes`,
        params: { id },
        cuerpo: {
          socials: redes.map((r) => ({
            id: r.id,
            platform: r.plataforma,
            handle: r.usuario,
            followers: r.seguidores,
          })),
        },
      });
      return {
        creador: creator.name,
        redes: creator.socials.map(mostrarRed),
        url: enlace(ctx, `/creadores/${id}`),
      };
    },
  }),

  herramienta({
    nombre: "actualizar_seguidores_creador",
    titulo: "Leer los seguidores de un creador",
    descripcion:
      "Lee de TikTok e Instagram los seguidores y las publicaciones de los perfiles del creador y los " +
      "guarda en su ficha. Sale a un servicio de fuera que cobra por consulta y tarda entre 10 y 40 " +
      "segundos por red: úsala cuando haga falta el dato al día, no por rutina ni en cadena para muchos " +
      "creadores. Solo lee TikTok e Instagram; las demás redes se apuntan a mano con " +
      "guardar_redes_creador. Devuelve, red por red, si se pudo leer y la cifra.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    consultaFuera: true,
    entrada: z.object({ id: ID_CREADOR }),
    ejecutar: async ({ id }, ctx) => {
      // La ruta se da 60 segundos, los mismos que tiene la de MCP que la
      // ejecuta aquí dentro: no hay margen para reintentar desde la herramienta.
      const { resultados } = await llamarRuta(ctx, leerRedes, {
        metodo: "POST",
        ruta: `/api/creadores/${id}/redes/leer`,
        params: { id },
      });
      return {
        resultados: resultados.map((r) =>
          r.ok
            ? { red: r.red, leida: true, seguidores: r.followers }
            : { red: r.red, leida: false, motivo: r.error },
        ),
        url: enlace(ctx, `/creadores/${id}`),
      };
    },
  }),

  /* ---------------- Tarifas y paquetes ---------------- */

  herramienta({
    nombre: "guardar_tarifas_creador",
    titulo: "Guardar las tarifas de un creador",
    descripcion:
      "Sustituye el tarifario completo del creador: lo que cobra por cada tipo de pieza en cada red. Para " +
      "añadir o cambiar una tarifa, lee antes las actuales con ver_creador y mándalas todas: la que no " +
      "mandes se borra, y las de importe 0 tampoco se guardan. Los importes van en la moneda del creador. " +
      "De aquí salen los precios que se proponen al armar una campaña y los del media kit.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      id: ID_CREADOR,
      tarifas: z.array(TARIFA),
    }),
    ejecutar: async ({ id, tarifas }, ctx) => {
      sinRepetidas(tarifas);
      const { creator } = await llamarRuta(ctx, guardarTarifas, {
        metodo: "PUT",
        ruta: `/api/creadores/${id}/tarifas`,
        params: { id },
        cuerpo: {
          rates: tarifas.map((t) => ({
            platform: t.plataforma,
            type: t.tipo,
            amount: t.importe,
            clientAmount: t.precio_cliente,
            channelId: t.canal_id,
          })),
        },
      });
      return {
        creador: creator.name,
        moneda: creator.currency,
        tarifas: creator.rates.map(mostrarTarifa),
        url: enlace(ctx, `/creadores/${id}`),
      };
    },
  }),

  herramienta({
    nombre: "guardar_paquete_creador",
    titulo: "Guardar un paquete de un creador",
    descripcion:
      "Crea un paquete cerrado del creador —varias piezas por un solo precio— o, si das paquete_id, " +
      "sustituye ese paquete entero: manda entonces todos sus datos y todas sus piezas, no solo lo que " +
      "cambia. El precio es lo que recibe el creador por el paquete completo, en su moneda.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    entrada: z.object({
      id: ID_CREADOR,
      paquete_id: z
        .string()
        .optional()
        .describe("Id del paquete (pq_…) para sustituirlo; sale de ver_creador. Sin él, se crea uno nuevo."),
      nombre: z.string().min(1).max(120),
      precio: z.number().positive().max(IMPORTE_MAXIMO),
      piezas: z
        .array(
          z.object({
            plataforma: PLATAFORMA,
            tipo: TIPO_PIEZA,
            nombre_propio: z
              .string()
              .max(80)
              .nullable()
              .default(null)
              .describe("Si la pieza tiene nombre propio: «Unboxing», «Podcast»…"),
            cantidad: z.number().int().min(1).max(100),
          }),
        )
        .min(1)
        .max(30),
      notas: z.string().max(1000).default(""),
    }),
    ejecutar: async ({ id, paquete_id, nombre, precio, piezas, notas }, ctx) => {
      const { package: paquete } = await llamarRuta(ctx, guardarPaquete, {
        metodo: "POST",
        ruta: `/api/creadores/${id}/paquetes`,
        params: { id },
        cuerpo: {
          id: paquete_id,
          name: nombre,
          price: precio,
          items: piezas.map((p) => ({
            platform: p.plataforma,
            type: p.tipo,
            customType: p.nombre_propio,
            qty: p.cantidad,
          })),
          notes: notas,
        },
      });
      return { paquete: mostrarPaquete(paquete), url: enlace(ctx, `/creadores/${id}`) };
    },
  }),

  herramienta({
    nombre: "quitar_paquete_creador",
    titulo: "Quitar un paquete de un creador",
    descripcion:
      "Borra un paquete del creador. No se puede deshacer. Las piezas de las campañas que se armaron con " +
      "él no cambian: al contratar se copian, no quedan atadas al paquete.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      id: ID_CREADOR,
      paquete_id: z.string().min(1).describe("Id del paquete (pq_…). Sale de ver_creador."),
    }),
    ejecutar: async ({ id, paquete_id }, ctx) => {
      await llamarRuta(ctx, quitarPaquete, {
        metodo: "DELETE",
        ruta: `/api/creadores/${id}/paquetes`,
        params: { id },
        consulta: { packageId: paquete_id },
      });
      return { quitado: paquete_id, url: enlace(ctx, `/creadores/${id}`) };
    },
  }),

  /* ---------------- Agencia y contactos ---------------- */

  herramienta({
    nombre: "guardar_agencia_creador",
    titulo: "Guardar la agencia de un creador",
    descripcion:
      "Pone o cambia la agencia externa que representa al creador: con ella se negocia y a ella se le " +
      "paga. Sustituye sus datos enteros: lo que no mandes queda vacío, así que para cambiar un dato lee " +
      "antes los actuales con ver_creador y mándalos todos. No es lo mismo que «exclusivo» en la ficha, " +
      "que es exclusividad con nuestra agencia.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      id: ID_CREADOR,
      nombre: z.string().min(1).max(120).describe("Nombre de la agencia."),
      exclusiva: z
        .boolean()
        .default(true)
        .describe("El creador solo trabaja a través de ella. Si no lo indicas, queda en sí."),
      contacto: z.string().max(120).default("").describe("Persona con la que se habla en la agencia."),
      correo: z.string().max(200).default(""),
      telefono: z.string().max(60).default(""),
      web: z.string().max(300).default(""),
      notas: z.string().max(2000).default(""),
    }),
    ejecutar: async ({ id, ...agencia }, ctx) => {
      await llamarRuta(ctx, guardarAgencia, {
        metodo: "PUT",
        ruta: `/api/creadores/${id}/agencia`,
        params: { id },
        cuerpo: {
          name: agencia.nombre,
          exclusive: agencia.exclusiva,
          contactName: agencia.contacto,
          email: agencia.correo,
          phone: agencia.telefono,
          website: agencia.web,
          notes: agencia.notas,
        },
      });
      return { agencia: agencia.nombre.trim(), url: enlace(ctx, `/creadores/${id}`) };
    },
  }),

  herramienta({
    nombre: "quitar_agencia_creador",
    titulo: "Quitar la agencia de un creador",
    descripcion:
      "Quita la agencia que representa al creador: pasa a llevarse directamente. Se borran los datos de la " +
      "agencia; las cuentas de cobro que estaban a su nombre se conservan, pero dejan de estar marcadas " +
      "como suyas. No se puede deshacer.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    destructiva: true,
    entrada: z.object({ id: ID_CREADOR }),
    ejecutar: async ({ id }, ctx) => {
      await llamarRuta(ctx, quitarAgencia, {
        metodo: "DELETE",
        ruta: `/api/creadores/${id}/agencia`,
        params: { id },
      });
      return { quitada: true, url: enlace(ctx, `/creadores/${id}`) };
    },
  }),

  herramienta({
    nombre: "guardar_contactos_creador",
    titulo: "Guardar los contactos de un creador",
    descripcion:
      "Sustituye la lista completa de personas de contacto del creador: él mismo, su mánager, su " +
      "representante. Para añadir o cambiar una, lee antes las actuales con ver_creador y mándalas todas: " +
      "la que no mandes se borra. A diferencia de una empresa, puede quedarse sin ninguna —lista vacía—, " +
      "porque basta con el correo de la ficha. Marca una sola como principal; si no marcas ninguna, lo es " +
      "la primera.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      id: ID_CREADOR,
      contactos: z.array(
        z.object({
          nombre: z.string().min(1),
          cargo: z.string().default("").describe("Qué es del creador: «Mánager», «Representante»…"),
          correo: z.string().default(""),
          telefono: z.string().default(""),
          principal: z.boolean().default(false),
          notas: z.string().default(""),
        }),
      ),
    }),
    ejecutar: async ({ id, contactos }, ctx) => {
      // Esta ruta devuelve la ficha suelta, sin envolver en `{ creator }`.
      const creador = await llamarRuta(ctx, guardarContactos, {
        metodo: "PUT",
        ruta: `/api/creadores/${id}/contactos`,
        params: { id },
        cuerpo: {
          contacts: contactos.map((c) => ({
            name: c.nombre,
            role: c.cargo,
            email: c.correo,
            phone: c.telefono,
            primary: c.principal,
            notes: c.notas,
          })),
        },
      });
      return {
        creador: creador.name,
        contactos: creador.contacts.length,
        url: enlace(ctx, `/creadores/${id}`),
      };
    },
  }),

  herramienta({
    nombre: "guardar_otros_contactos_creador",
    titulo: "Guardar otros contactos de un creador",
    descripcion:
      "Sustituye la lista completa de «otros contactos» del creador: datos de contacto con nombre libre " +
      "que no caben en los campos fijos, como Discord, Telegram o el correo de su mánager. Lee antes los " +
      "actuales con ver_creador y mándalos todos: el que no mandes se borra. No es sitio para datos de " +
      "pago ni documentos.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      id: ID_CREADOR,
      otros_contactos: z.array(OTRO_CONTACTO),
    }),
    ejecutar: async ({ id, otros_contactos }, ctx) => {
      const { creator } = await llamarRuta(ctx, guardarOtrosContactos, {
        metodo: "PUT",
        ruta: `/api/creadores/${id}/campos-contacto`,
        params: { id },
        cuerpo: { fields: otros_contactos.map((c) => ({ label: c.etiqueta, value: c.valor })) },
      });
      return {
        creador: creator.name,
        otros_contactos: creator.contactFields.length,
        url: enlace(ctx, `/creadores/${id}`),
      };
    },
  }),

  // Es de Empresas, pero se quedó fuera de su archivo. Vive aquí porque es la
  // gemela de la anterior: la misma lista, con la misma regla de sustituirla.
  herramienta({
    nombre: "guardar_otros_contactos_empresa",
    titulo: "Guardar otros contactos de una empresa",
    descripcion:
      "Sustituye la lista completa de «otros contactos» de un cliente: datos de contacto con nombre libre " +
      "que no caben en los campos fijos, como Discord, WeChat o Telegram. Lee antes los actuales con " +
      "ver_empresa y mándalos todos: el que no mandes se borra. Las personas de contacto van aparte, con " +
      "guardar_contactos_empresa.",
    permisos: ["ver_empresas", "editar_empresas"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      id: z.string().describe("Id de la empresa (co_…). Sale de listar_empresas."),
      otros_contactos: z.array(OTRO_CONTACTO).max(30),
    }),
    ejecutar: async ({ id, otros_contactos }, ctx) => {
      await llamarRuta(ctx, guardarOtrosContactosEmpresa, {
        metodo: "PUT",
        ruta: `/api/empresas/${id}/campos-contacto`,
        params: { id },
        cuerpo: { fields: otros_contactos.map((c) => ({ label: c.etiqueta, value: c.valor })) },
      });
      return { otros_contactos: otros_contactos.length, url: enlace(ctx, `/empresas/${id}`) };
    },
  }),
];
