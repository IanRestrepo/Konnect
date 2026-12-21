import { z } from "zod";
import { POST as crearNota } from "@/app/api/notas/route";
import { DELETE as borrarNota, PATCH as editarNota } from "@/app/api/notas/[id]/route";
import {
  DELETE as borrarCarpeta,
  PATCH as editarCarpeta,
  POST as crearCarpeta,
} from "@/app/api/notas/carpetas/route";
import { enlace, type ContextoMcp } from "@/lib/mcp/contexto";
import {
  ErrorHerramienta,
  PAGINA,
  contiene,
  herramienta,
  llamarRuta,
  paginar,
} from "@/lib/mcp/herramienta";
import { getDoc, listDocs, listFolders, read, searchDocs } from "@/lib/store";
import type { DocLink, DocSummary, Folder } from "@/lib/types";

/* ---------------- Texto ⇄ Tiptap ---------------- */

/**
 * El cuerpo de una nota se guarda como documento de Tiptap: un árbol JSON, el
 * mismo que produce `editor.getJSON()` en `components/notes/editor`. Claude no
 * debe ni leerlo ni escribirlo en crudo —un árbol grande no se entiende y uno
 * mal formado deja la nota sin abrir—, así que aquí se traduce en los dos
 * sentidos a un Markdown corto que cubre justo lo que el editor sabe pintar:
 * párrafos, títulos de tres niveles, listas, casillas, citas, código,
 * separadores e imágenes, con negrita, cursiva, tachado, subrayado y enlaces.
 */
type Marca = { type: string; attrs?: Record<string, unknown> };
type Nodo = {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Marca[];
  content?: Nodo[];
};

/** Los bloques de primer nivel de lo guardado. Una nota recién creada no tiene nada. */
function bloquesDe(contenido: unknown): Nodo[] {
  if (typeof contenido !== "object" || contenido === null) return [];
  const raiz = contenido as Nodo;
  return raiz.type === "doc" && Array.isArray(raiz.content) ? raiz.content : [];
}

const esParrafoVacio = (nodo: Nodo) => nodo.type === "paragraph" && !nodo.content?.length;

/* ---- De Tiptap a texto ---- */

function conMarcas(texto: string, marcas: Marca[] = []): string {
  // Los espacios de los bordes se quedan fuera: «** negrita**» no es negrita.
  const medio = texto.trim();
  if (!medio) return texto;
  const antes = texto.slice(0, texto.length - texto.trimStart().length);
  const despues = texto.slice(texto.trimEnd().length);

  const tiene = (tipo: string) => marcas.some((m) => m.type === tipo);
  let salida = medio;
  if (tiene("code")) salida = `\`${salida}\``;
  if (tiene("bold")) salida = `**${salida}**`;
  if (tiene("italic")) salida = `*${salida}*`;
  if (tiene("strike")) salida = `~~${salida}~~`;
  if (tiene("underline")) salida = `<u>${salida}</u>`;
  const href = marcas.find((m) => m.type === "link")?.attrs?.href;
  if (typeof href === "string" && href) salida = `[${salida}](${href})`;
  return `${antes}${salida}${despues}`;
}

function lineaATexto(nodos: Nodo[] = []): string {
  return nodos
    .map((n) => {
      if (n.type === "text") return conMarcas(n.text ?? "", n.marks);
      if (n.type === "hardBreak") return "\n";
      return lineaATexto(n.content);
    })
    .join("");
}

const sangrar = (texto: string, ancho: number) =>
  texto
    .split("\n")
    .map((l) => (l ? " ".repeat(ancho) + l : l))
    .join("\n");

/** Un punto de lista: su marcador, su texto y, sangrado debajo, lo que cuelga de él. */
function puntoATexto(punto: Nodo, marcador: string): string {
  const [primero, ...resto] = punto.content ?? [];
  let cuerpo = primero ? bloqueATexto(primero) : "";
  let anterior = primero;
  for (const hijo of resto) {
    const texto = bloqueATexto(hijo);
    if (!texto) continue;
    // Dos párrafos seguidos necesitan la línea en blanco para no fundirse.
    cuerpo += (anterior?.type === "paragraph" && hijo.type === "paragraph" ? "\n\n" : "\n") + texto;
    anterior = hijo;
  }
  // Todo lo que no es la primera línea va sangrado bajo el marcador.
  const [primera = "", ...demas] = cuerpo.split("\n");
  const ancho = marcador.startsWith("-") ? 2 : marcador.length;
  return [marcador + primera, ...demas.map((l) => sangrar(l, ancho))].join("\n");
}

function bloqueATexto(nodo: Nodo): string {
  const hijos = nodo.content ?? [];
  switch (nodo.type) {
    case "paragraph":
      return lineaATexto(hijos);
    case "heading": {
      const nivel = typeof nodo.attrs?.level === "number" ? nodo.attrs.level : 1;
      return `${"#".repeat(Math.min(Math.max(nivel, 1), 3))} ${lineaATexto(hijos).replace(/\n/g, " ")}`;
    }
    case "bulletList":
      return hijos.map((p) => puntoATexto(p, "- ")).join("\n");
    case "orderedList": {
      const inicio = typeof nodo.attrs?.start === "number" ? nodo.attrs.start : 1;
      return hijos.map((p, i) => puntoATexto(p, `${inicio + i}. `)).join("\n");
    }
    case "taskList":
      return hijos
        .map((p) => puntoATexto(p, p.attrs?.checked === true ? "- [x] " : "- [ ] "))
        .join("\n");
    case "blockquote":
      return bloquesATexto(hijos)
        .split("\n")
        .map((l) => (l ? `> ${l}` : ">"))
        .join("\n");
    case "codeBlock": {
      const lenguaje = typeof nodo.attrs?.language === "string" ? nodo.attrs.language : "";
      return `\`\`\`${lenguaje}\n${hijos.map((h) => h.text ?? "").join("")}\n\`\`\``;
    }
    case "horizontalRule":
      return "---";
    case "image": {
      const src = typeof nodo.attrs?.src === "string" ? nodo.attrs.src : "";
      const alt = typeof nodo.attrs?.alt === "string" ? nodo.attrs.alt : "";
      return src ? `![${alt}](${src})` : "";
    }
    default:
      // Un bloque que este traductor no conoce: al menos su texto no se pierde.
      return nodo.text ?? bloquesATexto(hijos);
  }
}

function bloquesATexto(nodos: Nodo[]): string {
  return nodos
    .map(bloqueATexto)
    .filter((b) => b !== "")
    .join("\n\n");
}

/* ---- De texto a Tiptap ---- */

const CERCA = /^```\s*([\w+#.-]*)\s*$/;
const TITULO = /^(#{1,6})\s+(.+)$/;
const SEPARADOR = /^(?:-{3,}|\*{3,}|_{3,})$/;
const CITA = /^>\s?(.*)$/;
const PUNTO = /^(\s*)([-*+]|\d+[.)])(?:\s+(.*))?$/;
const CASILLA = /^\[([ xX])\](?:\s+(.*))?$/;
const IMAGEN = /^!\[([^\]]*)\]\(([^)\s]+)\)$/;

/**
 * Lo que se reconoce dentro de una línea, por orden de preferencia: negrita y
 * cursiva a la vez, código, negrita, tachado, subrayado, enlace y cursiva. Solo
 * se enlaza a `http(s)` y `mailto`: cualquier otro esquema se queda como texto.
 */
const EN_LINEA = new RegExp(
  [
    /\*\*\*(.+?)\*\*\*/,
    /`([^`]+)`/,
    /\*\*(.+?)\*\*/,
    /~~(.+?)~~/,
    /<u>([^<]+)<\/u>/,
    /\[([^\][]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/,
    /\*([^*\s](?:[^*]*[^*\s])?)\*/,
  ]
    .map((r) => r.source)
    .join("|"),
  "g",
);

function enLinea(texto: string, marcas: Marca[] = []): Nodo[] {
  const nodos: Nodo[] = [];
  // Un nodo de texto vacío no es válido en Tiptap: se salta.
  const suelto = (t: string, m: Marca[] = marcas) => {
    if (t) nodos.push({ type: "text", text: t, ...(m.length ? { marks: m } : {}) });
  };

  let resto = 0;
  for (const m of texto.matchAll(EN_LINEA)) {
    suelto(texto.slice(resto, m.index));
    resto = m.index + m[0].length;

    const [, ambas, codigo, negrita, tachado, subrayado, textoEnlace, href, cursiva] = m;
    if (ambas !== undefined) {
      nodos.push(...enLinea(ambas, [...marcas, { type: "bold" }, { type: "italic" }]));
    } else if (codigo !== undefined) {
      // El código no convive con ninguna otra marca en el esquema del editor.
      suelto(codigo, [{ type: "code" }]);
    } else if (negrita !== undefined) {
      nodos.push(...enLinea(negrita, [...marcas, { type: "bold" }]));
    } else if (tachado !== undefined) {
      nodos.push(...enLinea(tachado, [...marcas, { type: "strike" }]));
    } else if (subrayado !== undefined) {
      nodos.push(...enLinea(subrayado, [...marcas, { type: "underline" }]));
    } else if (textoEnlace !== undefined) {
      nodos.push(...enLinea(textoEnlace, [...marcas, { type: "link", attrs: { href } }]));
    } else if (cursiva !== undefined) {
      nodos.push(...enLinea(cursiva, [...marcas, { type: "italic" }]));
    }
  }
  suelto(texto.slice(resto));
  return nodos;
}

/** Un párrafo; los saltos de línea de dentro se conservan como saltos, no como párrafos. */
function parrafo(renglones: string[]): Nodo {
  const content: Nodo[] = [];
  for (const renglon of renglones) {
    const trozos = enLinea(renglon);
    if (trozos.length === 0) continue;
    if (content.length > 0) content.push({ type: "hardBreak" });
    content.push(...trozos);
  }
  return content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" };
}

const sangria = (linea: string) => linea.length - linea.trimStart().length;

/** Quita el margen común, para leer lo que cuelga de un punto como texto normal. */
function desangrar(lineas: string[]): string[] {
  const margen = Math.min(...lineas.filter((l) => l.trim()).map(sangria));
  return lineas.map((l) => l.slice(Math.min(margen, sangria(l))));
}

function empiezaBloque(linea: string): boolean {
  const t = linea.trim();
  return (
    CERCA.test(t) || TITULO.test(t) || SEPARADOR.test(t) || CITA.test(t) || IMAGEN.test(t) || PUNTO.test(linea)
  );
}

/** Hasta qué línea llega la lista que empieza en `desde`. */
function finDeLista(lineas: string[], desde: number): number {
  const base = sangria(lineas[desde] ?? "");
  const esSuya = (l: string) => sangria(l) > base || (PUNTO.test(l) && sangria(l) === base);

  let i = desde + 1;
  while (i < lineas.length) {
    if ((lineas[i] ?? "").trim()) {
      if (!esSuya(lineas[i] ?? "")) break;
      i++;
      continue;
    }
    // Una línea en blanco no corta la lista si lo que viene después sigue siendo suyo.
    let siguiente = i + 1;
    while (siguiente < lineas.length && !(lineas[siguiente] ?? "").trim()) siguiente++;
    if (siguiente >= lineas.length || !esSuya(lineas[siguiente] ?? "")) break;
    i = siguiente;
  }
  return i;
}

/**
 * Las líneas de una lista, convertidas en listas de Tiptap. Pueden salir
 * varias: en el editor una lista es de viñetas, numerada o de casillas, nunca
 * mezcla, así que al cambiar el marcador empieza otra.
 */
function listas(lineas: string[], imagenes: Map<string, Nodo>): Nodo[] {
  const base = sangria(lineas[0] ?? "");
  const puntos: { marcador: string; texto: string; debajo: string[] }[] = [];
  for (const linea of lineas) {
    const m = PUNTO.exec(linea);
    if (m && (m[1] ?? "").length === base) {
      puntos.push({ marcador: m[2] ?? "-", texto: m[3] ?? "", debajo: [] });
    } else {
      puntos[puntos.length - 1]?.debajo.push(linea);
    }
  }

  const salida: Nodo[] = [];
  for (const punto of puntos) {
    const numerada = /^\d/.test(punto.marcador);
    const casilla = numerada ? null : CASILLA.exec(punto.texto);
    const tipo = casilla ? "taskList" : numerada ? "orderedList" : "bulletList";

    // Los renglones pegados a la primera línea siguen siendo su mismo párrafo.
    const renglones = [casilla ? (casilla[2] ?? "") : punto.texto];
    let corte = 0;
    while (corte < punto.debajo.length) {
      const l = punto.debajo[corte] ?? "";
      if (!l.trim() || empiezaBloque(l)) break;
      renglones.push(l.trim());
      corte++;
    }

    const item: Nodo = {
      type: casilla ? "taskItem" : "listItem",
      ...(casilla ? { attrs: { checked: casilla[1] !== " " } } : {}),
      // El esquema pide que un punto empiece siempre por un párrafo.
      content: [parrafo(renglones), ...bloques(desangrar(punto.debajo.slice(corte)), imagenes)],
    };

    const ultima = salida[salida.length - 1];
    if (ultima?.type === tipo && ultima.content) {
      ultima.content.push(item);
    } else {
      salida.push({
        type: tipo,
        ...(numerada ? { attrs: { start: Number.parseInt(punto.marcador, 10) || 1 } } : {}),
        content: [item],
      });
    }
  }
  return salida;
}

function bloques(lineas: string[], imagenes: Map<string, Nodo>): Nodo[] {
  const salida: Nodo[] = [];
  let i = 0;

  while (i < lineas.length) {
    const cruda = lineas[i] ?? "";
    const linea = cruda.trim();
    if (!linea) {
      i++;
      continue;
    }

    const cerca = CERCA.exec(linea);
    if (cerca) {
      const margen = sangria(cruda);
      const codigo: string[] = [];
      i++;
      while (i < lineas.length && (lineas[i] ?? "").trim() !== "```") {
        const l = lineas[i] ?? "";
        codigo.push(l.slice(Math.min(margen, sangria(l))));
        i++;
      }
      i++; // La línea que cierra.
      const texto = codigo.join("\n");
      salida.push({
        type: "codeBlock",
        attrs: { language: cerca[1] || null },
        ...(texto ? { content: [{ type: "text", text: texto }] } : {}),
      });
      continue;
    }

    const titulo = TITULO.exec(linea);
    if (titulo) {
      // El editor solo tiene tres niveles: lo que baje de ahí se queda en el tercero.
      const content = enLinea(titulo[2] ?? "");
      salida.push({
        type: "heading",
        attrs: { level: Math.min((titulo[1] ?? "#").length, 3) },
        ...(content.length ? { content } : {}),
      });
      i++;
      continue;
    }

    if (SEPARADOR.test(linea)) {
      salida.push({ type: "horizontalRule" });
      i++;
      continue;
    }

    if (CITA.test(linea)) {
      const dentro: string[] = [];
      while (i < lineas.length) {
        const m = CITA.exec((lineas[i] ?? "").trim());
        if (!m) break;
        dentro.push(m[1] ?? "");
        i++;
      }
      const hijos = bloques(dentro, imagenes);
      salida.push({ type: "blockquote", content: hijos.length ? hijos : [{ type: "paragraph" }] });
      continue;
    }

    if (PUNTO.test(cruda)) {
      const fin = finDeLista(lineas, i);
      salida.push(...listas(lineas.slice(i, fin), imagenes));
      i = fin;
      continue;
    }

    const imagen = IMAGEN.exec(linea);
    if (imagen) {
      const [, alt = "", src = ""] = imagen;
      // Solo vuelven las imágenes que la nota ya tenía. Una dirección nueva se
      // queda en enlace: una imagen se carga sola al abrir la nota, y dejar
      // que Claude incruste cualquiera sería una puerta para sacar datos.
      salida.push(imagenes.get(src) ?? parrafo([`[${alt || src}](${src})`]));
      i++;
      continue;
    }

    const renglones: string[] = [];
    while (i < lineas.length) {
      const l = lineas[i] ?? "";
      if (!l.trim() || (renglones.length > 0 && empiezaBloque(l))) break;
      renglones.push(l.trim());
      i++;
    }
    salida.push(parrafo(renglones));
  }

  return salida;
}

/** El texto de Claude, convertido en los bloques que guarda el editor. */
function aBloques(texto: string, imagenes: Map<string, Nodo> = new Map()): Nodo[] {
  return bloques(texto.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n"), imagenes);
}

/** Las imágenes que ya hay en una nota, por su dirección. */
function imagenesDe(nodos: Nodo[], encontradas = new Map<string, Nodo>()): Map<string, Nodo> {
  for (const nodo of nodos) {
    if (nodo.type === "image" && typeof nodo.attrs?.src === "string") {
      encontradas.set(nodo.attrs.src, nodo);
    }
    imagenesDe(nodo.content ?? [], encontradas);
  }
  return encontradas;
}

function cuentaImagenes(nodos: Nodo[]): number {
  return nodos.reduce(
    (n, nodo) => n + (nodo.type === "image" ? 1 : 0) + cuentaImagenes(nodo.content ?? []),
    0,
  );
}

const BLOQUES_DE_TEXTO = new Set(["paragraph", "heading", "codeBlock"]);

/**
 * El texto aplanado que la ruta guarda junto al árbol para poder buscar. Sale
 * como el `getText()` del editor: cada bloque de texto, separado por una línea
 * en blanco.
 */
function textoPlano(nodos: Nodo[]): string {
  const trozos: string[] = [];
  const recorrer = (nodo: Nodo) => {
    if (!BLOQUES_DE_TEXTO.has(nodo.type ?? "")) {
      (nodo.content ?? []).forEach(recorrer);
      return;
    }
    const texto = (nodo.content ?? [])
      .map((h) => (h.type === "hardBreak" ? "\n" : (h.text ?? "")))
      .join("");
    if (texto) trozos.push(texto);
  };
  nodos.forEach(recorrer);
  return trozos.join("\n\n");
}

/* ---------------- Notas ---------------- */

/** Valor de `carpeta` para pedir las notas que no están en ninguna, igual que en la ruta. */
const SUELTAS = "sueltas";

/** Cuánto texto de una nota se devuelve de una vez. */
const MAXIMO_CONTENIDO = 20_000;

/** Cuánto texto se acepta de una vez. Una nota más larga que esto se escribe por partes. */
const MAXIMO_TEXTO = 100_000;

const FORMATO =
  "El texto va en Markdown sencillo, que Konnect convierte al formato del editor: «# », «## » y «### » " +
  "para títulos; una línea en blanco entre párrafos; «- » para viñetas, «1. » para listas numeradas y " +
  "«- [ ] » o «- [x] » para casillas, con dos espacios de sangría para anidar; «> » para citas; ``` para " +
  "bloques de código; «---» para un separador; y **negrita**, *cursiva*, ~~tachado~~, `código` y " +
  "[texto](https://…) dentro de una línea. No admite tablas, HTML ni imágenes nuevas. Las casillas sin " +
  "marcar salen como tareas abiertas en el inicio de Konnect.";

const AVISO_EDITOR =
  "Si alguien tiene la nota abierta en el editor y sigue escribiendo, su guardado automático puede pisar " +
  "este cambio.";

const COLOR = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, "El color va en hexadecimal: #4f7cff.")
  .describe("Color de la carpeta en hexadecimal, como #4f7cff.");

/** «Clientes / Nova Labs»: la carpeta con sus madres delante. */
function rutaDe(carpeta: Folder, todas: Folder[]): string {
  const nombres: string[] = [];
  const vistas = new Set<string>();
  let actual: Folder | undefined = carpeta;
  // `vistas` corta un árbol con bucle: sin eso, esto no terminaría nunca.
  while (actual && !vistas.has(actual.id)) {
    vistas.add(actual.id);
    nombres.unshift(actual.name);
    const madre: string | null = actual.parentId;
    actual = madre ? todas.find((c) => c.id === madre) : undefined;
  }
  return nombres.join(" / ");
}

/** Si `id` es `madre` o cuelga de ella, a cualquier profundidad. */
function estaDentro(todas: Folder[], id: string, madre: string): boolean {
  const vistas = new Set<string>();
  let actual = todas.find((c) => c.id === id);
  while (actual && !vistas.has(actual.id)) {
    if (actual.id === madre) return true;
    vistas.add(actual.id);
    const siguiente: string | null = actual.parentId;
    actual = siguiente ? todas.find((c) => c.id === siguiente) : undefined;
  }
  return false;
}

function exigirCarpeta(todas: Folder[], id: string): Folder {
  const carpeta = todas.find((c) => c.id === id);
  if (!carpeta) throw new ErrorHerramienta("No existe ninguna carpeta con ese id.");
  return carpeta;
}

/** Lo justo para reconocer una nota en una lista. */
function resumen(ctx: ContextoMcp, nota: DocSummary, carpetas: Folder[]) {
  const carpeta = carpetas.find((c) => c.id === nota.folderId);
  return {
    id: nota.id,
    titulo: nota.title,
    resumen: nota.excerpt,
    carpeta: carpeta ? { id: carpeta.id, nombre: rutaDe(carpeta, carpetas) } : null,
    fijada: nota.pinned,
    actualizada: nota.updatedAt,
    url: enlace(ctx, `/notas/${nota.id}`),
  };
}

function resumenCarpeta(ctx: ContextoMcp, carpeta: Folder, todas: Folder[]) {
  return {
    id: carpeta.id,
    nombre: carpeta.name,
    ruta: rutaDe(carpeta, todas),
    carpeta_madre_id: carpeta.parentId,
    color: carpeta.color,
    notas: carpeta.docCount,
    url: enlace(ctx, `/notas/proyecto/${carpeta.id}`),
  };
}

type Vinculo = Omit<DocLink, "id">;
type Vinculos = { campanas?: string[]; creadores?: string[]; empresas?: string[] };

const idsDe = (links: Vinculo[], campo: keyof Vinculo) =>
  links.map((l) => l[campo]).filter((x): x is string => Boolean(x));

/**
 * Arma los vínculos de una nota tal como los guarda la ruta: una fila por
 * cosa vinculada. Los tipos que no se mandan conservan los que ya había.
 *
 * Comprueba antes que cada id exista. La tabla de vínculos no tiene relación
 * con las fichas, así que la ruta guardaría sin protestar un id inventado y la
 * nota quedaría colgando de nada.
 */
async function armarVinculos(pedidos: Vinculos, actuales: Vinculo[] = []): Promise<Vinculo[]> {
  const nuevos = [...(pedidos.campanas ?? []), ...(pedidos.creadores ?? []), ...(pedidos.empresas ?? [])];
  if (nuevos.length > 0) {
    const datos = await read();
    const falta = (ids: string[] | undefined, fichas: { id: string }[]) =>
      (ids ?? []).find((id) => !fichas.some((f) => f.id === id));

    const campana = falta(pedidos.campanas, datos.campaigns);
    if (campana) throw new ErrorHerramienta(`No existe ninguna campaña con el id ${campana}.`);
    const creador = falta(pedidos.creadores, datos.creators);
    if (creador) throw new ErrorHerramienta(`No existe ningún creador con el id ${creador}.`);
    const empresa = falta(pedidos.empresas, datos.companies);
    if (empresa) throw new ErrorHerramienta(`No existe ninguna empresa con el id ${empresa}.`);
  }

  const unicos = (ids: string[]) => [...new Set(ids)];
  const campanas = unicos(pedidos.campanas ?? idsDe(actuales, "campaignId"));
  const creadores = unicos(pedidos.creadores ?? idsDe(actuales, "creatorId"));
  const empresas = unicos(pedidos.empresas ?? idsDe(actuales, "companyId"));

  return [
    ...campanas.map((id) => ({ campaignId: id, creatorId: null, companyId: null })),
    ...creadores.map((id) => ({ campaignId: null, creatorId: id, companyId: null })),
    ...empresas.map((id) => ({ campaignId: null, creatorId: null, companyId: id })),
  ];
}

/**
 * A qué apunta una nota, con nombre. La pantalla de la nota enseña estos
 * nombres a cualquiera que vea Notas, así que aquí salen igual. Un vínculo a
 * algo que ya se borró no se enseña, como en la pantalla.
 */
async function vinculosCon(ctx: ContextoMcp, links: DocLink[]) {
  if (links.length === 0) return { campanas: [], creadores: [], empresas: [] };

  const datos = await read();
  const nombrar = (ids: string[], fichas: { id: string; name: string }[], ruta: string) =>
    ids.flatMap((id) => {
      const ficha = fichas.find((f) => f.id === id);
      return ficha ? [{ id, nombre: ficha.name, url: enlace(ctx, `${ruta}/${id}`) }] : [];
    });

  return {
    campanas: nombrar(idsDe(links, "campaignId"), datos.campaigns, "/campanas"),
    creadores: nombrar(idsDe(links, "creatorId"), datos.creators, "/creadores"),
    empresas: nombrar(idsDe(links, "companyId"), datos.companies, "/empresas"),
  };
}

const ID_NOTA = z.string().describe("Id de la nota (dc_…). Sale de listar_notas.");
const ID_CARPETA = z.string().describe("Id de la carpeta (fo_…). Sale de listar_carpetas_notas.");

const VINCULOS = {
  campanas: z.array(z.string()).describe("Ids de las campañas a las que se vincula (cp_…)."),
  creadores: z.array(z.string()).describe("Ids de los creadores a los que se vincula (cr_…)."),
  empresas: z.array(z.string()).describe("Ids de las empresas a las que se vincula (co_…)."),
};

export const notas = [
  herramienta({
    nombre: "listar_notas",
    titulo: "Listar notas",
    descripcion:
      "Lista las notas del equipo, las fijadas primero y luego de la más reciente a la más antigua. Se puede " +
      "filtrar por carpeta y por la campaña, el creador o la empresa a la que están vinculadas. Con «buscar» " +
      "mira en el título y en el contenido, y alcanza como mucho las 30 coincidencias más recientes. " +
      "Devuelve un resumen de cada nota; para leerla entera usa ver_nota.",
    permisos: ["ver_notas"],
    entrada: z.object({
      buscar: z.string().optional().describe("Texto a buscar en el título o en el contenido."),
      carpeta: z
        .string()
        .optional()
        .describe(
          "Id de la carpeta (fo_…): solo las notas que cuelgan directamente de ella. " +
            "«sueltas» para las que no están en ninguna.",
        ),
      campana: z.string().optional().describe("Solo las vinculadas a esta campaña (cp_…)."),
      creador: z.string().optional().describe("Solo las vinculadas a este creador (cr_…)."),
      empresa: z.string().optional().describe("Solo las vinculadas a esta empresa (co_…)."),
      ...PAGINA,
    }),
    ejecutar: async ({ buscar, carpeta, campana, creador, empresa, limite, desde }, ctx) => {
      const folderId = carpeta === SUELTAS ? null : carpeta;
      const [encontradas, carpetas] = await Promise.all([
        buscar?.trim() ? searchDocs(buscar) : listDocs({ folderId }),
        listFolders(),
      ]);

      // La búsqueda de la base no sabe de carpetas ni de vínculos, y el filtro
      // de vínculos solo atiende a uno: aquí se aplican todos a la vez.
      const filtradas = encontradas.filter((n) => {
        if (folderId !== undefined && n.folderId !== folderId) return false;
        if (campana && !n.links.some((l) => l.campaignId === campana)) return false;
        if (creador && !n.links.some((l) => l.creatorId === creador)) return false;
        if (empresa && !n.links.some((l) => l.companyId === empresa)) return false;
        return true;
      });

      return paginar(
        filtradas.map((n) => resumen(ctx, n, carpetas)),
        { limite, desde },
      );
    },
  }),

  herramienta({
    nombre: "ver_nota",
    titulo: "Ver una nota",
    descripcion:
      "Una nota entera: título, carpeta, las campañas, creadores y empresas a las que está vinculada, cuándo " +
      "se editó y su contenido. El contenido llega en Markdown sencillo —el mismo que aceptan crear_nota y " +
      "reemplazar_contenido_nota—, con las casillas como «- [ ] » y «- [x] » y las imágenes como " +
      "«![texto](dirección)». Si la nota es muy larga llega por partes: mira «hay_mas» y pide el resto con " +
      "«desde_caracter».",
    permisos: ["ver_notas"],
    entrada: z.object({
      id: ID_NOTA,
      desde_caracter: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe("Para notas largas: a partir de qué carácter del contenido seguir leyendo."),
    }),
    ejecutar: async ({ id, desde_caracter }, ctx) => {
      const nota = await getDoc(id);
      if (!nota) throw new ErrorHerramienta("No existe ninguna nota con ese id.");

      const [carpetas, vinculos] = await Promise.all([listFolders(), vinculosCon(ctx, nota.links)]);
      const texto = bloquesATexto(bloquesDe(nota.content)) || nota.plainText;

      return {
        ...resumen(ctx, nota, carpetas),
        creada: nota.createdAt,
        vinculos,
        contenido: texto.slice(desde_caracter, desde_caracter + MAXIMO_CONTENIDO),
        caracteres: texto.length,
        hay_mas: desde_caracter + MAXIMO_CONTENIDO < texto.length,
      };
    },
  }),

  herramienta({
    nombre: "listar_carpetas_notas",
    titulo: "Listar carpetas de notas",
    descripcion:
      "Las carpetas en que se organizan las notas; en la pantalla se llaman proyectos y subproyectos. " +
      "Devuelve de cada una su nombre, su ruta completa («Clientes / Nova Labs»), la carpeta de la que " +
      "cuelga y cuántas notas tiene directamente dentro.",
    permisos: ["ver_notas"],
    entrada: z.object({
      buscar: z.string().optional().describe("Texto a buscar en la ruta de la carpeta."),
      ...PAGINA,
    }),
    ejecutar: async ({ buscar, limite, desde }, ctx) => {
      const carpetas = await listFolders();
      return paginar(
        carpetas
          .map((c) => resumenCarpeta(ctx, c, carpetas))
          .filter((c) => !buscar?.trim() || contiene(c.ruta, buscar)),
        { limite, desde },
      );
    },
  }),

  herramienta({
    nombre: "crear_nota",
    titulo: "Crear una nota",
    descripcion:
      "Crea una nota nueva, con su contenido si lo mandas, y la deja en una carpeta o suelta. Se puede " +
      "vincular a campañas, creadores y empresas para que aparezca también en sus fichas. " +
      FORMATO,
    permisos: ["ver_notas", "editar_notas"],
    escribe: true,
    entrada: z.object({
      titulo: z.string().default("").describe("Sin título, la nota se llama «Sin título»."),
      contenido: z
        .string()
        .max(MAXIMO_TEXTO)
        .optional()
        .describe("El cuerpo de la nota, en el formato descrito."),
      carpeta_id: z
        .string()
        .nullable()
        .default(null)
        .describe("Carpeta donde guardarla (fo_…). null la deja suelta, sin carpeta."),
      campanas: VINCULOS.campanas.default([]),
      creadores: VINCULOS.creadores.default([]),
      empresas: VINCULOS.empresas.default([]),
    }),
    ejecutar: async (args, ctx) => {
      const carpetas = await listFolders();
      if (args.carpeta_id) exigirCarpeta(carpetas, args.carpeta_id);
      const links = await armarVinculos(args);

      const creada = await llamarRuta(ctx, crearNota, {
        metodo: "POST",
        ruta: "/api/notas",
        cuerpo: { title: args.titulo, folderId: args.carpeta_id, links },
      });

      // La ruta de crear no recibe contenido: la pantalla también crea la nota
      // vacía y la rellena después con la de editar.
      const nuevos = aBloques(args.contenido ?? "");
      if (nuevos.length === 0) return { creada: resumen(ctx, creada, carpetas) };

      try {
        const nota = await llamarRuta(ctx, editarNota, {
          metodo: "PATCH",
          ruta: `/api/notas/${creada.id}`,
          params: { id: creada.id },
          cuerpo: { content: { type: "doc", content: nuevos }, plainText: textoPlano(nuevos) },
        });
        return { creada: resumen(ctx, nota, carpetas) };
      } catch (error) {
        // La nota ya existe: decirlo evita que Claude la cree otra vez al reintentar.
        if (!(error instanceof ErrorHerramienta)) console.error("[mcp] crear_nota:", error);
        throw new ErrorHerramienta(
          `La nota se creó (${creada.id}) pero su contenido no se pudo guardar. ` +
            "No la crees de nuevo: escribe el contenido con reemplazar_contenido_nota.",
        );
      }
    },
  }),

  herramienta({
    nombre: "editar_nota",
    titulo: "Editar una nota",
    descripcion:
      "Cambia el título de una nota, la mueve de carpeta, la fija, cambia sus vínculos o le añade texto al " +
      "final sin tocar lo que ya tiene. Manda solo lo que cambia. Para reescribir el contenido entero usa " +
      "reemplazar_contenido_nota. " +
      FORMATO +
      " " +
      AVISO_EDITOR,
    permisos: ["ver_notas", "editar_notas"],
    escribe: true,
    entrada: z.object({
      id: ID_NOTA,
      titulo: z.string().optional(),
      anadir_al_final: z
        .string()
        .max(MAXIMO_TEXTO)
        .optional()
        .describe("Texto que se añade al final de la nota, en el formato descrito. Lo que ya había se conserva."),
      carpeta_id: z
        .string()
        .nullable()
        .optional()
        .describe("Carpeta a la que se mueve (fo_…). null para dejarla suelta."),
      fijada: z.boolean().optional().describe("true la fija arriba en su carpeta."),
      campanas: VINCULOS.campanas
        .optional()
        .describe("Sustituye a las campañas vinculadas (ids cp_…). Lista vacía para quitarlas todas."),
      creadores: VINCULOS.creadores
        .optional()
        .describe("Sustituye a los creadores vinculados (ids cr_…). Lista vacía para quitarlos todos."),
      empresas: VINCULOS.empresas
        .optional()
        .describe("Sustituye a las empresas vinculadas (ids co_…). Lista vacía para quitarlas todas."),
    }),
    ejecutar: async ({ id, titulo, anadir_al_final, carpeta_id, fijada, ...vinculos }, ctx) => {
      const nota = await getDoc(id);
      if (!nota) throw new ErrorHerramienta("No existe ninguna nota con ese id.");

      const carpetas = await listFolders();
      if (carpeta_id) exigirCarpeta(carpetas, carpeta_id);

      const cambiaVinculos =
        vinculos.campanas !== undefined || vinculos.creadores !== undefined || vinculos.empresas !== undefined;
      const nuevos = aBloques(anadir_al_final ?? "");

      if (
        titulo === undefined &&
        carpeta_id === undefined &&
        fijada === undefined &&
        !cambiaVinculos &&
        nuevos.length === 0
      ) {
        throw new ErrorHerramienta("No has indicado ningún cambio.");
      }

      // El editor deja un párrafo vacío al final; lo añadido va pegado al texto.
      const previos = [...bloquesDe(nota.content)];
      while (previos.length > 0 && esParrafoVacio(previos[previos.length - 1] ?? {})) previos.pop();

      const actualizada = await llamarRuta(ctx, editarNota, {
        metodo: "PATCH",
        ruta: `/api/notas/${id}`,
        params: { id },
        cuerpo: {
          title: titulo,
          folderId: carpeta_id,
          pinned: fijada,
          // La ruta sustituye todos los vínculos de golpe: se le mandan también los que no cambian.
          links: cambiaVinculos ? await armarVinculos(vinculos, nota.links) : undefined,
          ...(nuevos.length > 0
            ? {
                content: { type: "doc", content: [...previos, ...nuevos] },
                plainText: [nota.plainText.trim(), textoPlano(nuevos)].filter(Boolean).join("\n\n"),
              }
            : {}),
        },
      });

      return { actualizada: resumen(ctx, actualizada, carpetas) };
    },
  }),

  herramienta({
    nombre: "reemplazar_contenido_nota",
    titulo: "Reemplazar el contenido de una nota",
    descripcion:
      "Sustituye el cuerpo entero de una nota por el texto que mandes; lo anterior se pierde y no hay " +
      "historial para recuperarlo. Para corregir una parte, lee antes la nota completa con ver_nota y " +
      "manda el texto entero ya corregido. Las imágenes que tenía se conservan si dejas su línea " +
      "«![texto](dirección)» tal cual; las que quites se van. Para añadir algo al final sin tocar el resto " +
      "usa editar_nota. " +
      FORMATO +
      " " +
      AVISO_EDITOR,
    permisos: ["ver_notas", "editar_notas"],
    escribe: true,
    destructiva: true,
    entrada: z.object({
      id: ID_NOTA,
      contenido: z
        .string()
        .max(MAXIMO_TEXTO)
        .describe("El cuerpo nuevo de la nota, completo, en el formato descrito. Vacío la deja en blanco."),
    }),
    ejecutar: async ({ id, contenido }, ctx) => {
      const nota = await getDoc(id);
      if (!nota) throw new ErrorHerramienta("No existe ninguna nota con ese id.");

      const previos = bloquesDe(nota.content);
      const nuevos = aBloques(contenido, imagenesDe(previos));

      const [actualizada, carpetas] = await Promise.all([
        llamarRuta(ctx, editarNota, {
          metodo: "PATCH",
          ruta: `/api/notas/${id}`,
          params: { id },
          cuerpo: {
            // Un documento sin ningún bloque no es válido: en blanco es un párrafo vacío.
            content: { type: "doc", content: nuevos.length ? nuevos : [{ type: "paragraph" }] },
            plainText: textoPlano(nuevos),
          },
        }),
        listFolders(),
      ]);

      return {
        actualizada: resumen(ctx, actualizada, carpetas),
        imagenes_quitadas: Math.max(0, cuentaImagenes(previos) - cuentaImagenes(nuevos)),
      };
    },
  }),

  herramienta({
    nombre: "borrar_nota",
    titulo: "Borrar una nota",
    descripcion:
      "Borra una nota para siempre, con su contenido y sus vínculos. No se puede deshacer ni hay papelera: " +
      "confirma antes con la persona qué nota es.",
    permisos: ["ver_notas", "editar_notas"],
    escribe: true,
    destructiva: true,
    entrada: z.object({ id: ID_NOTA }),
    ejecutar: async ({ id }, ctx) => {
      const nota = await getDoc(id);
      if (!nota) throw new ErrorHerramienta("No existe ninguna nota con ese id.");

      await llamarRuta(ctx, borrarNota, {
        metodo: "DELETE",
        ruta: `/api/notas/${id}`,
        params: { id },
      });
      return { borrada: { id, titulo: nota.title } };
    },
  }),

  /* ---------------- Carpetas ---------------- */

  herramienta({
    nombre: "crear_carpeta_notas",
    titulo: "Crear una carpeta de notas",
    descripcion:
      "Crea una carpeta para organizar notas (un proyecto, en la pantalla), en el primer nivel o dentro de " +
      "otra. Antes de usarla, mira con listar_carpetas_notas si ya existe.",
    permisos: ["ver_notas", "editar_notas"],
    escribe: true,
    entrada: z.object({
      nombre: z.string().trim().min(1).describe("Nombre de la carpeta."),
      carpeta_madre_id: z
        .string()
        .nullable()
        .default(null)
        .describe("Carpeta dentro de la que se crea (fo_…). null la crea en el primer nivel."),
      color: COLOR.optional(),
    }),
    ejecutar: async ({ nombre, carpeta_madre_id, color }, ctx) => {
      const carpetas = await listFolders();
      if (carpeta_madre_id) exigirCarpeta(carpetas, carpeta_madre_id);

      const creada = await llamarRuta(ctx, crearCarpeta, {
        metodo: "POST",
        ruta: "/api/notas/carpetas",
        cuerpo: { name: nombre, parentId: carpeta_madre_id, color },
      });
      return { creada: resumenCarpeta(ctx, creada, [...carpetas, creada]) };
    },
  }),

  herramienta({
    nombre: "editar_carpeta_notas",
    titulo: "Renombrar o mover una carpeta de notas",
    descripcion:
      "Cambia el nombre o el color de una carpeta de notas, o la mueve dentro de otra con todo lo que " +
      "contiene. Manda solo lo que cambia. Una carpeta no se puede meter dentro de sí misma ni de una de " +
      "sus subcarpetas.",
    permisos: ["ver_notas", "editar_notas"],
    escribe: true,
    entrada: z.object({
      id: ID_CARPETA,
      nombre: z.string().trim().min(1).optional(),
      carpeta_madre_id: z
        .string()
        .nullable()
        .optional()
        .describe("Carpeta a la que se mueve (fo_…). null para subirla al primer nivel."),
      color: COLOR.optional(),
    }),
    ejecutar: async ({ id, nombre, carpeta_madre_id, color }, ctx) => {
      const carpetas = await listFolders();
      exigirCarpeta(carpetas, id);

      if (nombre === undefined && carpeta_madre_id === undefined && color === undefined) {
        throw new ErrorHerramienta("No has indicado ningún cambio.");
      }

      if (carpeta_madre_id) {
        exigirCarpeta(carpetas, carpeta_madre_id);
        // La ruta solo impide meterla en sí misma. Meterla en una de sus hijas
        // cerraría el árbol en un bucle, y la pantalla del proyecto, que sube
        // por las madres para pintar la ruta, no terminaría de cargar.
        if (estaDentro(carpetas, carpeta_madre_id, id)) {
          throw new ErrorHerramienta(
            "Una carpeta no se puede mover dentro de sí misma ni de una de sus subcarpetas.",
          );
        }
      }

      const actualizada = await llamarRuta(ctx, editarCarpeta, {
        metodo: "PATCH",
        ruta: "/api/notas/carpetas",
        cuerpo: { id, name: nombre, parentId: carpeta_madre_id, color },
      });
      return {
        actualizada: resumenCarpeta(
          ctx,
          actualizada,
          carpetas.map((c) => (c.id === id ? actualizada : c)),
        ),
      };
    },
  }),

  herramienta({
    nombre: "borrar_carpeta_notas",
    titulo: "Borrar una carpeta de notas",
    descripcion:
      "Borra una carpeta de notas y todas sus subcarpetas. Las notas no se borran: se quedan sueltas, sin " +
      "carpeta. No se puede deshacer. Devuelve cuántas subcarpetas se borraron y cuántas notas quedaron sueltas.",
    permisos: ["ver_notas", "editar_notas"],
    escribe: true,
    destructiva: true,
    entrada: z.object({ id: ID_CARPETA }),
    ejecutar: async ({ id }, ctx) => {
      const carpetas = await listFolders();
      const carpeta = exigirCarpeta(carpetas, id);
      const afectadas = carpetas.filter((c) => estaDentro(carpetas, c.id, id));

      await llamarRuta(ctx, borrarCarpeta, {
        metodo: "DELETE",
        ruta: "/api/notas/carpetas",
        consulta: { id },
      });

      return {
        borrada: { id, nombre: carpeta.name },
        subcarpetas_borradas: afectadas.length - 1,
        notas_que_quedan_sueltas: afectadas.reduce((n, c) => n + c.docCount, 0),
      };
    },
  }),
];
