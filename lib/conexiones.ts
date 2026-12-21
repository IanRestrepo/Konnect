import { prisma } from "@/lib/prisma";
import { newId } from "@/lib/store";
import { DURACION, esDeTipo, huella, nuevoSecreto, retoCumplido, ultimos4 } from "@/lib/mcp/tokens";

/**
 * Conexiones con Claude: quién conectó qué, con qué alcance y hasta cuándo.
 *
 * Una conexión pertenece a una persona del equipo y nunca puede más que ella.
 * Aquí no se decide ningún permiso: solo se emiten, se comprueban y se revocan
 * los tokens. Qué puede hacer la conexión lo resuelve `lib/mcp/contexto` en
 * cada llamada, leyendo el rol de la persona en ese momento.
 */

export type NivelConexion = "lectura" | "completo";
export type TipoConexion = "oauth" | "llave";

/** Lo que se enseña en la pantalla. Nunca lleva un token. */
export type Conexion = {
  id: string;
  userId: string;
  userName: string;
  kind: TipoConexion;
  level: NivelConexion;
  name: string;
  /** Últimos cuatro de la llave. Vacío en las de OAuth. */
  last4: string;
  lastUsedAt: string | null;
  createdAt: string;
};

export type ClienteMcp = { id: string; name: string; redirectUris: string[] };

export type TokensEmitidos = {
  acceso: string;
  refresco: string;
  /** Segundos de vida del token de acceso. */
  caducaEn: number;
  nivel: NivelConexion;
};

/** Por qué no se canjeó. El punto de token responde lo mismo a todos: `invalid_grant`. */
export type CanjeFallido = { ok: false };
export type Canje = { ok: true; tokens: TokensEmitidos } | CanjeFallido;
/** El canje del código abre la conexión; se devuelve para apuntarla en la bitácora. */
export type CanjeCodigo =
  | {
      ok: true;
      tokens: TokensEmitidos;
      conexion: { id: string; name: string; level: NivelConexion; userId: string; userName: string };
    }
  | CanjeFallido;

const NO = { ok: false } as const;

/* ---------------- Clientes (registro dinámico) ---------------- */

/** Altas por hora antes de cerrar el registro. El uso real son unas pocas al día. */
const MAX_ALTAS_POR_HORA = 120;

/**
 * Da de alta a una aplicación que quiere pedir acceso.
 *
 * El registro es abierto por diseño —Claude se registra solo, sin que nadie le
 * dé antes una credencial—, así que cualquiera puede llamar aquí. Registrarse
 * no concede nada: sin que una persona con sesión pulse «Permitir», un cliente
 * no puede hacer nada. El tope y la limpieza evitan que la tabla se llene.
 */
export async function registrarCliente(input: {
  name: string;
  redirectUris: string[];
}): Promise<ClienteMcp | null> {
  const haceUnaHora = new Date(Date.now() - 60 * 60 * 1000);
  const recientes = await prisma.mcpClient.count({ where: { createdAt: { gt: haceUnaHora } } });
  if (recientes >= MAX_ALTAS_POR_HORA) return null;

  await barrer();

  const row = await prisma.mcpClient.create({
    data: {
      id: nuevoSecreto("cliente"),
      name: input.name,
      redirectUris: input.redirectUris,
    },
  });
  return { id: row.id, name: row.name, redirectUris: row.redirectUris };
}

/**
 * Retira lo que ya no puede usarse: conexiones revocadas o con todos sus
 * tokens caducados, y clientes que al cabo de un día no llegaron a conectarse.
 * Se hace en cada alta porque es lo único que hace crecer estas tablas.
 */
async function barrer(): Promise<void> {
  const ahora = new Date();
  const haceUnDia = new Date(ahora.getTime() - 24 * 60 * 60 * 1000);

  await prisma.mcpConnection.deleteMany({
    where: {
      createdAt: { lt: haceUnDia },
      OR: [
        { revokedAt: { not: null } },
        { tokens: { none: { OR: [{ expiresAt: null }, { expiresAt: { gt: ahora } }] } } },
      ],
    },
  });
  await prisma.mcpClient.deleteMany({
    where: { createdAt: { lt: haceUnDia }, connections: { none: {} } },
  });
}

export async function buscarCliente(id: string): Promise<ClienteMcp | null> {
  if (!id) return null;
  const row = await prisma.mcpClient.findUnique({ where: { id } });
  return row ? { id: row.id, name: row.name, redirectUris: row.redirectUris } : null;
}

/* ---------------- Autorización (código de un solo uso) ---------------- */

export async function crearCodigo(input: {
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  level: NivelConexion;
  resource: string;
}): Promise<string> {
  const codigo = nuevoSecreto("codigo");
  await prisma.mcpAuthCode.create({
    data: {
      codeHash: huella(codigo),
      clientId: input.clientId,
      userId: input.userId,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      level: input.level,
      resource: input.resource,
      expiresAt: new Date(Date.now() + DURACION.codigo),
    },
  });

  // De paso se barren los caducados: nadie más lo hace.
  await prisma.mcpAuthCode.deleteMany({
    where: { expiresAt: { lt: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
  });
  return codigo;
}

/** Emite el par de tokens de una conexión de OAuth. */
async function emitirPar(connectionId: string, nivel: NivelConexion): Promise<TokensEmitidos> {
  const acceso = nuevoSecreto("acceso");
  const refresco = nuevoSecreto("refresco");
  const ahora = Date.now();

  await prisma.mcpToken.createMany({
    data: [
      {
        connectionId,
        kind: "acceso",
        hash: huella(acceso),
        expiresAt: new Date(ahora + DURACION.acceso),
      },
      {
        connectionId,
        kind: "refresco",
        hash: huella(refresco),
        expiresAt: new Date(ahora + DURACION.refresco),
      },
    ],
  });

  return { acceso, refresco, caducaEn: Math.floor(DURACION.acceso / 1000), nivel };
}

/**
 * Canjea el código por los tokens y abre la conexión.
 *
 * El código vale una sola vez. Si reaparece es que alguien lo copió por el
 * camino: no se puede saber cuál de los dos canjes era el legítimo, así que se
 * revoca la conexión que salió del primero.
 */
export async function canjearCodigo(input: {
  codigo: string;
  clientId: string;
  /** OAuth 2.1 ya no lo exige en el canje; si viene, tiene que coincidir. */
  redirectUri: string | null;
  verificador: string;
}): Promise<CanjeCodigo> {
  if (!esDeTipo(input.codigo, "codigo")) return NO;

  const fila = await prisma.mcpAuthCode.findUnique({
    where: { codeHash: huella(input.codigo) },
    include: { client: true, user: true },
  });
  if (!fila) return NO;

  if (fila.usedAt) {
    if (fila.connectionId) await revocarConexion(fila.connectionId);
    return NO;
  }

  if (fila.expiresAt.getTime() <= Date.now()) return NO;
  if (fila.clientId !== input.clientId) return NO;
  if (input.redirectUri !== null && input.redirectUri !== fila.redirectUri) return NO;
  if (!retoCumplido(input.verificador, fila.codeChallenge)) return NO;
  if (!fila.user.active) return NO;

  // Dos canjes a la vez: solo uno marca el código como usado.
  const { count } = await prisma.mcpAuthCode.updateMany({
    where: { id: fila.id, usedAt: null },
    data: { usedAt: new Date() },
  });
  if (count !== 1) return NO;

  const conexion = await prisma.mcpConnection.create({
    data: {
      id: newId("cx"),
      userId: fila.userId,
      kind: "oauth",
      level: fila.level,
      name: fila.client.name || "Claude",
      clientId: fila.clientId,
    },
  });
  await prisma.mcpAuthCode.update({ where: { id: fila.id }, data: { connectionId: conexion.id } });

  return {
    ok: true,
    tokens: await emitirPar(conexion.id, fila.level),
    conexion: {
      id: conexion.id,
      name: conexion.name,
      level: conexion.level,
      userId: fila.userId,
      userName: fila.user.name,
    },
  };
}

/**
 * Renueva el token de acceso. El de refresco rota: cada uso entrega uno nuevo
 * y retira el anterior.
 */
export async function renovarTokens(input: {
  refresco: string;
  /** Si viene, tiene que ser el cliente al que se le dio el token. */
  clientId: string | null;
}): Promise<Canje> {
  if (!esDeTipo(input.refresco, "refresco")) return NO;

  const fila = await prisma.mcpToken.findUnique({
    where: { hash: huella(input.refresco) },
    include: { connection: { include: { user: true } } },
  });
  if (!fila || fila.kind !== "refresco") return NO;

  const conexion = fila.connection;
  if (conexion.revokedAt || !conexion.user.active) return NO;
  if (input.clientId !== null && input.clientId !== conexion.clientId) return NO;
  if (fila.expiresAt && fila.expiresAt.getTime() <= Date.now()) return NO;

  if (fila.replacedAt) {
    // Ya se canjeó. Dentro del margen es una renovación simultánea; fuera, es
    // un token copiado, y lo prudente es cortar la conexión entera.
    if (Date.now() - fila.replacedAt.getTime() > DURACION.margenRotacion) {
      await revocarConexion(conexion.id);
      return NO;
    }
  } else {
    await prisma.mcpToken.update({ where: { id: fila.id }, data: { replacedAt: new Date() } });
  }

  // Lo caducado hace más de un día ya no sirve ni para detectar una copia.
  await prisma.mcpToken.deleteMany({
    where: {
      connectionId: conexion.id,
      expiresAt: { lt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    },
  });

  return { ok: true, tokens: await emitirPar(conexion.id, conexion.level) };
}

/* ---------------- Llaves personales ---------------- */

/**
 * Crea una llave que no caduca, para pegarla en Claude Code o en un conector
 * que se identifique con una cabecera fija. La llave se devuelve una sola vez:
 * después solo queda su huella.
 */
export async function crearLlave(input: {
  userId: string;
  name: string;
  level: NivelConexion;
}): Promise<{ conexion: Conexion; llave: string }> {
  const llave = nuevoSecreto("llave");

  const row = await prisma.mcpConnection.create({
    data: {
      id: newId("cx"),
      userId: input.userId,
      kind: "llave",
      level: input.level,
      name: input.name,
      tokens: {
        create: { kind: "llave", hash: huella(llave), last4: ultimos4(llave), expiresAt: null },
      },
    },
    include: { user: { select: { name: true } }, tokens: { select: { kind: true, last4: true } } },
  });

  return { conexion: toConexion(row), llave };
}

/* ---------------- Uso ---------------- */

/** Cada cuánto se apunta el último uso. Apuntarlo en cada llamada sería una escritura por lectura. */
const APUNTAR_USO_CADA = 5 * 60 * 1000;

export type ConexionActiva = {
  id: string;
  kind: TipoConexion;
  level: NivelConexion;
  name: string;
  user: {
    id: string;
    name: string;
    email: string;
    roleId: string;
    roleName: string;
    permissions: string[];
  };
};

/**
 * De un token a la conexión viva y a su dueño, con el rol leído ahora mismo.
 * Devuelve null si el token no existe, caducó, es de refresco, la conexión
 * está revocada o la cuenta está desactivada.
 */
export async function resolverToken(token: string): Promise<ConexionActiva | null> {
  if (!esDeTipo(token, "acceso") && !esDeTipo(token, "llave")) return null;

  const fila = await prisma.mcpToken.findUnique({
    where: { hash: huella(token) },
    include: { connection: { include: { user: { include: { role: true } } } } },
  });
  if (!fila || fila.kind === "refresco") return null;
  if (fila.expiresAt && fila.expiresAt.getTime() <= Date.now()) return null;

  const conexion = fila.connection;
  if (conexion.revokedAt || !conexion.user.active) return null;

  const ultimo = conexion.lastUsedAt?.getTime() ?? 0;
  if (Date.now() - ultimo > APUNTAR_USO_CADA) {
    // Que no se pueda apuntar el uso no es motivo para negar la llamada.
    await prisma.mcpConnection
      .update({ where: { id: conexion.id }, data: { lastUsedAt: new Date() } })
      .catch((e) => console.warn("[conexiones] no se pudo apuntar el último uso:", e));
  }

  return {
    id: conexion.id,
    kind: conexion.kind,
    level: conexion.level,
    name: conexion.name,
    user: {
      id: conexion.user.id,
      name: conexion.user.name,
      email: conexion.user.email,
      roleId: conexion.user.roleId,
      roleName: conexion.user.role.name,
      permissions: conexion.user.role.permissions,
    },
  };
}

/* ---------------- Listado y revocación ---------------- */

type FilaConexion = {
  id: string;
  userId: string;
  kind: TipoConexion;
  level: NivelConexion;
  name: string;
  lastUsedAt: Date | null;
  createdAt: Date;
  user: { name: string };
  tokens: { kind: string; last4: string }[];
};

function toConexion(row: FilaConexion): Conexion {
  return {
    id: row.id,
    userId: row.userId,
    userName: row.user.name,
    kind: row.kind,
    level: row.level,
    name: row.name,
    last4: row.tokens.find((t) => t.kind === "llave")?.last4 ?? "",
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Las conexiones que siguen vivas: sin revocar y con algún token por caducar.
 * Sin `userId` devuelve las de todo el equipo.
 */
export async function listarConexiones(filtro: { userId?: string } = {}): Promise<Conexion[]> {
  const ahora = new Date();
  const rows = await prisma.mcpConnection.findMany({
    where: {
      ...(filtro.userId ? { userId: filtro.userId } : {}),
      revokedAt: null,
      tokens: { some: { OR: [{ expiresAt: null }, { expiresAt: { gt: ahora } }] } },
    },
    include: { user: { select: { name: true } }, tokens: { select: { kind: true, last4: true } } },
    orderBy: { createdAt: "desc" },
  });
  return rows.map(toConexion);
}

export async function buscarConexion(id: string): Promise<Conexion | null> {
  const row = await prisma.mcpConnection.findFirst({
    where: { id, revokedAt: null },
    include: { user: { select: { name: true } }, tokens: { select: { kind: true, last4: true } } },
  });
  return row ? toConexion(row) : null;
}

/** Corta la conexión: sus tokens dejan de valer en la siguiente llamada. */
export async function revocarConexion(id: string): Promise<boolean> {
  const { count } = await prisma.mcpConnection.updateMany({
    where: { id, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (count > 0) await prisma.mcpToken.deleteMany({ where: { connectionId: id } });
  return count > 0;
}

/**
 * Revocación pedida por el propio cliente (RFC 7009), con el token en la mano.
 * No dice si el token existía: quien pregunta no tiene por qué saberlo.
 */
export async function revocarPorToken(token: string): Promise<void> {
  const fila = await prisma.mcpToken.findUnique({
    where: { hash: huella(token) },
    select: { connectionId: true },
  });
  if (fila) await revocarConexion(fila.connectionId);
}
