import { z } from "zod";
import {
  POST as anadirCategoria,
  PUT as guardarCategorias,
} from "@/app/api/configuracion/categorias/route";
import { POST as anadirTipo, PUT as guardarTipos } from "@/app/api/configuracion/tipos-pieza/route";
import { DELIVERABLE_TYPE } from "@/lib/labels";
import { herramienta, llamarRuta } from "@/lib/mcp/herramienta";
import { listCreatorCategories, listDeliverableKinds } from "@/lib/store";
import type { DeliverableKind, DeliverableType } from "@/lib/types";

/* ---------------- Ajustes de catálogo ---------------- */

/**
 * Solo los dos catálogos que el equipo toca a diario: las categorías con que
 * se clasifica a un creador y los tipos de pieza con nombre propio.
 *
 * El resto de Configuración se queda fuera adrede. Ahí vive la llave de
 * YouTube, que es un secreto, y nada de eso se maneja desde Claude.
 *
 * Los permisos siguen a las rutas: añadir uno suelto lo puede hacer quien da
 * de alta creadores o pacta piezas, igual que desde la ficha; reordenar o
 * vaciar el catálogo entero es cosa de quien lleva la configuración.
 */

/** Las seis familias de fábrica. Son las que entienden las tarifas y los informes. */
const FAMILIA = z.enum(["video", "short", "integracion", "directo", "post", "historia"]);

const NOMBRE = z.string().trim().min(1).max(60);

function tipos(lista: DeliverableKind[]) {
  return lista.map((k) => ({ id: k.id, nombre: k.name, familia: k.baseType }));
}

export const ajustes = [
  herramienta({
    nombre: "listar_categorias_creador",
    titulo: "Listar categorías de creador",
    descripcion:
      "El catálogo de categorías con que se clasifica a los creadores («Gaming», «Belleza»…), en el orden " +
      "en que se ofrecen al elegir. Úsala antes de dar de alta o clasificar a un creador, para poner una " +
      "categoría que ya exista en vez de inventar otra parecida.",
    permisos: ["ver_creadores"],
    entrada: z.object({}),
    ejecutar: async () => ({ categorias: await listCreatorCategories() }),
  }),

  herramienta({
    nombre: "agregar_categoria_creador",
    titulo: "Añadir una categoría de creador",
    descripcion:
      "Añade una categoría al final del catálogo de categorías de creador. Si ya existe una con ese " +
      "nombre —sin distinguir mayúsculas— no la duplica. Devuelve el catálogo como queda.",
    permisos: ["ver_creadores", "editar_creadores"],
    escribe: true,
    entrada: z.object({
      nombre: NOMBRE.describe("Nombre de la categoría, de 60 caracteres como mucho."),
    }),
    ejecutar: async ({ nombre }, ctx) => {
      const { categories } = await llamarRuta(ctx, anadirCategoria, {
        metodo: "POST",
        ruta: "/api/configuracion/categorias",
        cuerpo: { name: nombre },
      });
      return { categorias: categories };
    },
  }),

  herramienta({
    nombre: "reemplazar_categorias_creador",
    titulo: "Reemplazar el catálogo de categorías de creador",
    descripcion:
      "Sustituye el catálogo entero de categorías de creador por la lista que mandes, en ese orden. Sirve " +
      "para reordenar, renombrar o quitar: la que no mandes deja de ofrecerse. Lee antes el catálogo con " +
      "listar_categorias_creador y manda la lista completa. No toca las fichas: un creador que tuviera una " +
      "categoría quitada o renombrada la sigue enseñando tal cual hasta que alguien se la cambie.",
    permisos: ["gestionar_ajustes"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      categorias: z
        .array(NOMBRE)
        .min(1)
        .describe("Todas las categorías, en el orden en que deben ofrecerse. Al menos una."),
    }),
    ejecutar: async ({ categorias }, ctx) => {
      const { categories } = await llamarRuta(ctx, guardarCategorias, {
        metodo: "PUT",
        ruta: "/api/configuracion/categorias",
        cuerpo: { categories: categorias },
      });
      return { categorias: categories };
    },
  }),

  herramienta({
    nombre: "listar_tipos_pieza",
    titulo: "Listar tipos de pieza",
    descripcion:
      "Los tipos de pieza que se pueden pactar en una campaña. Devuelve las seis familias de fábrica, que " +
      "no se editan, y el catálogo de tipos propios de la agencia («Unboxing», «Podcast»…), cada uno con " +
      "la familia de la que cuelga: es la familia la que decide qué tarifa del creador se propone.",
    permisos: ["ver_campanas"],
    entrada: z.object({}),
    ejecutar: async () => ({
      familias: (Object.entries(DELIVERABLE_TYPE) as [DeliverableType, string][]).map(
        ([id, nombre]) => ({ id, nombre }),
      ),
      tipos_propios: tipos(await listDeliverableKinds()),
    }),
  }),

  herramienta({
    nombre: "agregar_tipo_pieza",
    titulo: "Añadir un tipo de pieza",
    descripcion:
      "Añade un tipo de pieza propio al final del catálogo, colgado de una de las familias de fábrica. Si " +
      "ya existe uno con ese nombre —sin distinguir mayúsculas— no lo duplica ni le cambia la familia. " +
      "Devuelve el catálogo como queda.",
    permisos: ["ver_campanas", "editar_campanas"],
    escribe: true,
    entrada: z.object({
      nombre: NOMBRE.describe("Cómo se llama la pieza: «Unboxing», «Mención en la newsletter»…"),
      familia: FAMILIA.default("video").describe(
        "Familia de fábrica de la que cuelga; decide la tarifa de partida. Las da listar_tipos_pieza.",
      ),
    }),
    ejecutar: async ({ nombre, familia }, ctx) => {
      const { kinds } = await llamarRuta(ctx, anadirTipo, {
        metodo: "POST",
        ruta: "/api/configuracion/tipos-pieza",
        cuerpo: { name: nombre, baseType: familia },
      });
      return { tipos_propios: tipos(kinds) };
    },
  }),

  herramienta({
    nombre: "reemplazar_tipos_pieza",
    titulo: "Reemplazar el catálogo de tipos de pieza",
    descripcion:
      "Sustituye el catálogo entero de tipos de pieza propios por la lista que mandes, en ese orden. Sirve " +
      "para reordenar, renombrar, cambiar de familia o quitar: el que no mandes deja de ofrecerse, y una " +
      "lista vacía deja solo las familias de fábrica. Lee antes el catálogo con listar_tipos_pieza y manda " +
      "la lista completa. No toca las piezas ya pactadas, que siguen llamándose como se llamaban.",
    permisos: ["gestionar_ajustes"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      tipos: z
        .array(
          z.object({
            nombre: NOMBRE,
            familia: FAMILIA.default("video"),
          }),
        )
        .describe("Todos los tipos propios, en el orden en que deben ofrecerse."),
    }),
    ejecutar: async ({ tipos: lista }, ctx) => {
      const { kinds } = await llamarRuta(ctx, guardarTipos, {
        metodo: "PUT",
        ruta: "/api/configuracion/tipos-pieza",
        cuerpo: { kinds: lista.map((t) => ({ name: t.nombre, baseType: t.familia })) },
      });
      return { tipos_propios: tipos(kinds) };
    },
  }),
];
