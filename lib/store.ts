import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { decrypt, encrypt } from "@/lib/crypto";
import { codeHint, generateAccessCode, normalizeAccessCode } from "@/lib/portal";
import { piezaLabel } from "@/lib/socials";
import { MARGEN_AGENCIA } from "@/lib/pricing";
import { CATEGORIAS_INICIALES } from "@/lib/labels";
import { hasPermission } from "@/lib/permissions";
import { enviarPush, pushDisponible, type AvisoPush } from "@/lib/push";
import type {
  Announcement,
  BankingAccount,
  TeamNotification,
  BankingInfo,
  Campaign,
  CampaignMaterial,
  CampaignRequirement,
  CollabSession,
  Company,
  Contact,
  ContactField,
  Creator,
  CreatorApiConnection,
  CreatorAgency,
  CreatorChannel,
  CreatorPackage,
  CreatorRate,
  CreatorStatShot,
  Deliverable,
  DeliverableKind,
  DeliverableType,
  Doc,
  DocLink,
  DocSummary,
  Folder,
  PackageItem,
  PersonalData,
  PortalRole,
  PublicUser,
  Role,
  SessionItem,
  SessionEventKind,
  SessionItemKind,
  SessionRequirement,
  SessionStatus,
  SocialLink,
  SocialPlatform,
  User,
} from "@/lib/types";

/**
 * Persistencia sobre Postgres (Neon) con Prisma.
 *
 * Mantiene la misma API que la versión en archivo para no tocar las rutas:
 * devuelve y recibe los tipos de `lib/types.ts`, no las filas de Prisma.
 *
 * Los datos bancarios se guardan cifrados (AES-256-GCM). `read()` solo expone
 * los últimos dígitos; el valor completo se obtiene con `revealBanking()`,
 * que es lo que usa la ruta protegida por código.
 */

export type Settings = {
  /** Clave de YouTube guardada desde Configuración. `YOUTUBE_API_KEY` tiene prioridad. */
  youtubeApiKey?: string;
  /** Módulos apagados por el desarrollador. Pesan más que cualquier permiso. */
  disabledModules?: string[];
};

export type Database = {
  creators: Creator[];
  companies: Company[];
  campaigns: Campaign[];
  users: User[];
  roles: Role[];
  settings: Settings;
};

/** Identificador corto y legible: `cr_l8x2p9`. */
export function newId(prefix: string) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/* ---------------- Conversión de tipos ---------------- */

const num = (value: Prisma.Decimal | number | bigint | null | undefined) =>
  value === null || value === undefined ? 0 : Number(value);

const iso = (value: Date | null | undefined) => (value ? value.toISOString() : "");
const isoOrNull = (value: Date | null | undefined) => (value ? value.toISOString() : null);

/** Fecha para Prisma: descarta cadenas vacías o inválidas en vez de reventar. */
function toDate(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

const last4 = (value: string) => (value ? value.slice(-4) : "");

/* ---------------- Datos bancarios ---------------- */

/** Cifra un valor; `null` si viene vacío. Sin ENCRYPTION_KEY falla a propósito. */
function seal(value: string | undefined | null): string | null {
  const clean = (value ?? "").trim();
  if (!clean) return null;
  return encrypt(clean);
}

/** Descifra tolerando datos escritos con otra clave: preferimos un hueco a una caída. */
function unseal(value: string | null | undefined): string {
  if (!value) return "";
  try {
    return decrypt(value);
  } catch {
    console.warn("No se pudo descifrar un dato bancario (¿ENCRYPTION_KEY distinta?).");
    return "";
  }
}

type BankingColumns = {
  bankHolder: string | null;
  bankName: string | null;
  bankAccountEnc: string | null;
  bankAccountLast4: string | null;
  bankRoutingEnc: string | null;
  bankRoutingLast4: string | null;
  taxIdEnc: string | null;
  taxIdLast4: string | null;
  paypalEmailEnc: string | null;
  bankNotesEnc: string | null;
};

function bankingToColumns(banking: BankingInfo | undefined): BankingColumns {
  const b = banking ?? {
    holder: "",
    bankName: "",
    accountNumber: "",
    routing: "",
    taxId: "",
  };

  return {
    bankHolder: b.holder || null,
    bankName: b.bankName || null,
    bankAccountEnc: seal(b.accountNumber),
    bankAccountLast4: last4(b.accountNumber ?? "") || null,
    bankRoutingEnc: seal(b.routing),
    bankRoutingLast4: last4(b.routing ?? "") || null,
    taxIdEnc: seal(b.taxId),
    taxIdLast4: last4(b.taxId ?? "") || null,
    paypalEmailEnc: seal(b.paypalEmail),
    bankNotesEnc: seal(b.notes),
  };
}

/** Versión censurada: solo los últimos dígitos, que es lo que pinta la ficha. */
function maskedBanking(row: BankingColumns): BankingInfo {
  return {
    holder: row.bankHolder ?? "",
    bankName: row.bankName ?? "",
    accountNumber: row.bankAccountLast4 ?? "",
    routing: row.bankRoutingLast4 ?? "",
    taxId: row.taxIdLast4 ?? "",
    paypalEmail: row.paypalEmailEnc ? "••••" : "",
    notes: "",
  };
}

function fullBanking(row: BankingColumns): BankingInfo {
  return {
    holder: row.bankHolder ?? "",
    bankName: row.bankName ?? "",
    accountNumber: unseal(row.bankAccountEnc),
    routing: unseal(row.bankRoutingEnc),
    taxId: unseal(row.taxIdEnc),
    paypalEmail: unseal(row.paypalEmailEnc),
    notes: unseal(row.bankNotesEnc),
  };
}

type BankAccountColumns = {
  id: string;
  method: BankingAccount["method"];
  label: string;
  holder: string;
  bankName: string;
  referenceEnc: string | null;
  referenceLast4: string | null;
  routingEnc: string | null;
  routingLast4: string | null;
  notesEnc: string | null;
  forAgency: boolean;
};

/** Cuenta de cobro censurada: lo justo para reconocerla en la lista. */
function maskedAccount(row: BankAccountColumns): BankingAccount {
  return {
    id: row.id,
    method: row.method,
    label: row.label,
    holder: row.holder,
    bankName: row.bankName,
    reference: row.referenceLast4 ?? "",
    routing: row.routingLast4 ?? "",
    notes: "",
    forAgency: row.forAgency,
  };
}

function fullAccount(row: BankAccountColumns): BankingAccount {
  return {
    id: row.id,
    method: row.method,
    label: row.label,
    holder: row.holder,
    bankName: row.bankName,
    reference: unseal(row.referenceEnc),
    routing: unseal(row.routingEnc),
    notes: unseal(row.notesEnc),
    forAgency: row.forAgency,
  };
}

/** Columnas de una cuenta de cobro, con lo sensible ya cifrado. */
function accountToColumns(account: BankingAccount, creatorId: string, position: number) {
  return {
    id: account.id || newId("ba"),
    creatorId,
    method: account.method,
    label: account.label ?? "",
    holder: account.holder ?? "",
    bankName: account.bankName ?? "",
    referenceEnc: seal(account.reference),
    referenceLast4: last4(account.reference ?? "") || null,
    routingEnc: seal(account.routing),
    routingLast4: last4(account.routing ?? "") || null,
    notesEnc: seal(account.notes),
    forAgency: account.forAgency ?? false,
    position,
  };
}

/* ---------------- Mapeo de filas a tipos de la app ---------------- */

const creatorInclude = {
  channels: { orderBy: { createdAt: "asc" } },
  socials: { orderBy: { createdAt: "asc" } },
  rates: { orderBy: [{ platform: "asc" }, { type: "asc" }] },
  contacts: { orderBy: [{ primary: "desc" }, { createdAt: "asc" }] },
  contactFields: { orderBy: [{ position: "asc" }, { createdAt: "asc" }] },
  bankAccounts: { orderBy: [{ position: "asc" }, { createdAt: "asc" }] },
  agency: true,
  statShots: { orderBy: [{ takenAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }] },
  packages: { orderBy: [{ position: "asc" }, { createdAt: "asc" }] },
} satisfies Prisma.CreatorInclude;

type CreatorRow = Prisma.CreatorGetPayload<{ include: typeof creatorInclude }>;

function toChannel(row: CreatorRow["channels"][number]): CreatorChannel {
  return {
    id: row.id,
    label: row.label,
    channelId: row.channelId,
    channelUrl: row.channelUrl,
    handle: row.handle,
    avatarUrl: row.avatarUrl,
    subscribers: row.subscribers,
    totalViews: num(row.totalViews),
    videoCount: row.videoCount,
    metricsUpdatedAt: iso(row.metricsUpdatedAt),
    tags: row.tags,
  };
}

function toCreator(row: CreatorRow, apiConnections: CreatorApiConnection[] = []): Creator {
  return {
    id: row.id,
    name: row.name,
    handle: row.handle,
    mainPlatform: row.mainPlatform,
    channelId: row.channelId ?? "",
    channelUrl: row.channelUrl ?? "",
    avatarUrl: row.avatarUrl,
    country: row.country,
    category: row.category,
    categories: row.categories.length > 0 ? row.categories : row.category ? [row.category] : [],
    hasRealName: Boolean(row.realNameEnc),
    hasAddress: Boolean(row.addressEnc),
    hasIdDocument: Boolean(row.idDocumentEnc),
    exclusive: row.exclusive,
    status: row.status,
    email: row.email,
    phone: row.phone,
    totalViews: num(row.totalViews),
    subscribers: row.subscribers,
    videoCount: row.videoCount,
    metricsUpdatedAt: iso(row.metricsUpdatedAt),
    currency: row.currency as Creator["currency"],
    rateVideo: num(row.rateVideo),
    rateShort: num(row.rateShort),
    rateIntegration: num(row.rateIntegration),
    rates: row.rates.map((r) => ({
      id: r.id,
      platform: r.platform as SocialPlatform,
      type: r.type,
      amount: num(r.amount),
      clientAmount: r.clientAmount === null ? null : num(r.clientAmount),
      channelId: r.channelId,
    })),
    contacts: row.contacts.map((c) => ({
      id: c.id,
      name: c.name,
      role: c.role,
      email: c.email,
      phone: c.phone,
      primary: c.primary,
      notes: c.notes,
    })),
    contactFields: row.contactFields.map((f) => ({
      id: f.id,
      label: f.label,
      value: f.value,
    })),
    paymentMethods: row.paymentMethods,
    banking: maskedBanking(row),
    bankAccounts: row.bankAccounts.map(maskedAccount),
    notes: row.notes,
    channels: row.channels.map(toChannel),
    socials: row.socials.map((s) => ({
      id: s.id,
      platform: s.platform as SocialPlatform,
      handle: s.handle,
      url: s.url,
      avatarUrl: s.avatarUrl,
      followers: s.followers,
      totalViews: num(s.totalViews),
      contentCount: s.contentCount,
      metricsUpdatedAt: isoOrNull(s.metricsUpdatedAt),
    })),
    apiConnections,
    agency: row.agency
      ? {
          name: row.agency.name,
          exclusive: row.agency.exclusive,
          contactName: row.agency.contactName,
          email: row.agency.email,
          phone: row.agency.phone,
          website: row.agency.website,
          notes: row.agency.notes,
        }
      : null,
    statShots: row.statShots.map((s) => ({
      id: s.id,
      url: s.url,
      fileName: s.fileName,
      platform: (s.platform as SocialPlatform | null) ?? null,
      accountKey: s.accountKey,
      accountLabel: s.accountLabel,
      caption: s.caption,
      takenAt: isoOrNull(s.takenAt),
      uploadedBy: s.uploadedBy,
      createdAt: iso(s.createdAt),
    })),
    packages: row.packages.map(toPackage),
    createdAt: iso(row.createdAt),
  };
}

/**
 * Lee las líneas de un paquete desde el JSON guardado, descartando lo que no
 * tenga forma de línea: el JSON no lo valida la base, y una línea rota no debe
 * tumbar la ficha entera.
 */
function toPackage(row: CreatorRow["packages"][number]): CreatorPackage {
  const crudas = Array.isArray(row.items) ? row.items : [];
  const items: PackageItem[] = [];
  for (const c of crudas) {
    if (!c || typeof c !== "object" || Array.isArray(c)) continue;
    const o = c as Record<string, unknown>;
    if (typeof o.platform !== "string" || typeof o.type !== "string") continue;
    items.push({
      platform: o.platform as SocialPlatform,
      type: o.type as DeliverableType,
      customType: typeof o.customType === "string" && o.customType.trim() ? o.customType : null,
      qty: Math.max(1, Math.floor(Number(o.qty) || 1)),
    });
  }
  return { id: row.id, name: row.name, price: num(row.price), items, notes: row.notes };
}

/** `P2021`: la tabla aún no existe (falta `prisma db push`). No es fatal. */
function isMissingTable(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2021";
}

/**
 * Conexiones de API de todos los creadores, agrupadas por creador. Si la tabla
 * todavía no existe devuelve un mapa vacío en vez de tumbar la lectura entera.
 */
async function readApiConnections(): Promise<Map<string, CreatorApiConnection[]>> {
  const porCreador = new Map<string, CreatorApiConnection[]>();
  try {
    const rows = await prisma.creatorApiConnection.findMany({
      orderBy: { createdAt: "asc" },
    });
    for (const c of rows) {
      const lista = porCreador.get(c.creatorId) ?? [];
      lista.push({
        platform: c.platform as SocialPlatform,
        hint: c.secretLast4,
        externalId: c.externalId,
        status: c.status,
        connectedAt: iso(c.connectedAt),
      });
      porCreador.set(c.creatorId, lista);
    }
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    console.warn("CreatorApiConnection no existe todavía: ejecuta `npx prisma db push`.");
  }
  return porCreador;
}

const companyInclude = {
  contacts: { orderBy: { createdAt: "asc" } },
  contactFields: { orderBy: { position: "asc" } },
} satisfies Prisma.CompanyInclude;

type CompanyRow = Prisma.CompanyGetPayload<{ include: typeof companyInclude }>;

function toCompany(row: CompanyRow): Company {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    industry: row.industry,
    website: row.website,
    contactName: row.contactName,
    contactRole: row.contactRole,
    email: row.email,
    phone: row.phone,
    contacts: row.contacts.map((c) => ({
      id: c.id,
      name: c.name,
      role: c.role,
      email: c.email,
      phone: c.phone,
      primary: c.primary,
      notes: c.notes,
    })),
    contactFields: row.contactFields.map((f) => ({ id: f.id, label: f.label, value: f.value })),
    socials: {
      instagram: row.instagram ?? undefined,
      tiktok: row.tiktok ?? undefined,
      youtube: row.youtube ?? undefined,
      linkedin: row.linkedin ?? undefined,
    },
    status: row.status,
    notes: row.notes,
    createdAt: iso(row.createdAt),
  };
}

const campaignInclude = {
  deliverables: { orderBy: { createdAt: "asc" } },
  members: { select: { userId: true } },
  endedContracts: { orderBy: { endedAt: "desc" } },
  creatorLeads: { select: { creatorId: true, userId: true } },
  clientPayments: { orderBy: { paidAt: "desc" } },
} satisfies Prisma.CampaignInclude;

type CampaignRow = Prisma.CampaignGetPayload<{ include: typeof campaignInclude }>;

function toDeliverable(row: CampaignRow["deliverables"][number]): Deliverable {
  return {
    id: row.id,
    creatorId: row.creatorId,
    type: row.type,
    status: row.status,
    platform: row.platform as SocialPlatform,
    channelId: row.channelId,
    customType: row.customType,
    clientPrice: num(row.clientPrice),
    commissionPct: row.commissionPct === null ? null : num(row.commissionPct),
    commissionFixed: row.commissionFixed === null ? null : num(row.commissionFixed),
    paymentStatus: row.paymentStatus,
    paidAt: isoOrNull(row.paidAt),
    receiptUrl: row.receiptUrl,
    receiptName: row.receiptName,
    receiptUploadedAt: isoOrNull(row.receiptUploadedAt),
    videoUrl: row.videoUrl,
    videoId: row.videoId,
    title: row.title,
    thumbnail: row.thumbnail,
    publishedAt: isoOrNull(row.publishedAt),
    durationSeconds: row.durationSeconds,
    views: row.views === null ? null : Number(row.views),
    likes: row.likes,
    comments: row.comments,
    metricsUpdatedAt: isoOrNull(row.metricsUpdatedAt),
    agreedFee: num(row.agreedFee),
  };
}

function toCampaign(row: CampaignRow): Campaign {
  return {
    id: row.id,
    name: row.name,
    companyId: row.companyId,
    status: row.status,
    objective: row.objective,
    currency: row.currency as Campaign["currency"],
    budget: row.budget === null ? null : num(row.budget),
    agencyFee: row.agencyFee === null ? null : num(row.agencyFee),
    startDate: iso(row.startDate),
    endDate: isoOrNull(row.endDate),
    notes: row.notes,
    notesDocId: row.notesDocId,
    managerId: row.managerId,
    createdById: row.createdById,
    memberIds: row.members.map((m) => m.userId),
    endedContracts: row.endedContracts.map((e) => ({
      creatorId: e.creatorId,
      endedAt: iso(e.endedAt),
      reason: e.reason,
    })),
    creatorLeads: row.creatorLeads.map((l) => ({
      creatorId: l.creatorId,
      userId: l.userId,
    })),
    clientPayments: row.clientPayments.map((p) => ({
      id: p.id,
      amount: num(p.amount),
      paidAt: iso(p.paidAt),
      notes: p.notes,
      receiptUrl: p.receiptUrl,
      receiptName: p.receiptName,
      createdByName: p.createdByName,
      createdAt: iso(p.createdAt),
    })),
    deliverables: row.deliverables.map(toDeliverable),
    createdAt: iso(row.createdAt),
  };
}

type UserRow = Prisma.UserGetPayload<object>;
type RoleRow = Prisma.RoleGetPayload<object>;

function toUser(row: UserRow): User {
  return {
    id: row.id,
    name: row.name,
    avatarUrl: row.avatarUrl,
    email: row.email,
    passwordHash: row.passwordHash,
    roleId: row.roleId,
    active: row.active,
    lastLoginAt: isoOrNull(row.lastLoginAt),
    createdAt: iso(row.createdAt),
  };
}

function toRole(row: RoleRow): Role {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    permissions: row.permissions,
    system: row.system,
    createdAt: iso(row.createdAt),
  };
}

/* ---------------- Roles de arranque ---------------- */

const ROLES_BASE = [
  {
    id: "rol_developer",
    name: "Developer",
    color: "#6d28d9",
    permissions: ["**"],
    system: true,
  },
  {
    id: "rol_admin",
    name: "Administración",
    color: "#0046d9",
    permissions: ["*"],
    system: true,
  },
  {
    id: "rol_equipo",
    name: "Equipo",
    color: "#15794a",
    permissions: [
      "ver_panel",
      "ver_creadores",
      "ver_campanas",
      "ver_empresas",
      "editar_campanas",
    ],
    system: false,
  },
];

/**
 * Los roles del sistema deben existir siempre: sin ellos no se puede crear la
 * primera cuenta. Se siembran una sola vez y no se pisan si ya están.
 */
let rolesListos: Promise<void> | null = null;

function ensureRoles(): Promise<void> {
  rolesListos ??= (async () => {
    await prisma.role.createMany({ data: ROLES_BASE, skipDuplicates: true });
  })().catch((error) => {
    // Que un fallo puntual no deje la promesa cacheada en estado roto.
    rolesListos = null;
    throw error;
  });
  return rolesListos;
}

/* ---------------- Lectura ---------------- */

/**
 * Vuelca la base completa, en el mismo orden que la versión en archivo:
 * lo más nuevo primero en las fichas, y por antigüedad en cuentas y roles.
 */
export async function read(): Promise<Database> {
  await ensureRoles();

  const [creators, companies, campaigns, users, roles, settings, apiConnections] = await Promise.all([
    prisma.creator.findMany({ include: creatorInclude, orderBy: { createdAt: "desc" } }),
    prisma.company.findMany({ include: companyInclude, orderBy: { createdAt: "desc" } }),
    prisma.campaign.findMany({ include: campaignInclude, orderBy: { createdAt: "desc" } }),
    prisma.user.findMany({ orderBy: { createdAt: "asc" } }),
    prisma.role.findMany({ orderBy: { createdAt: "asc" } }),
    prisma.settings.findUnique({ where: { id: "default" } }),
    readApiConnections(),
  ]);

  return {
    creators: creators.map((c) => toCreator(c, apiConnections.get(c.id) ?? [])),
    companies: companies.map(toCompany),
    campaigns: campaigns.map(toCampaign),
    users: users.map(toUser),
    roles: roles.map(toRole),
    settings: { youtubeApiKey: settings?.youtubeApiKey ?? undefined },
  };
}

/* ---------------- Creadores ---------------- */

export async function createCreator(
  input: Omit<Creator, "id" | "createdAt" | "apiConnections" | "agency" | "statShots" | "packages">,
): Promise<Creator> {
  const row = await prisma.creator.create({
    data: {
      id: newId("cr"),
      name: input.name,
      handle: input.handle,
      mainPlatform: input.mainPlatform ?? "youtube",
      channelId: input.channelId || null,
      channelUrl: input.channelUrl || null,
      avatarUrl: input.avatarUrl,
      country: input.country ?? "",
      exclusive: input.exclusive ?? false,
      ...categoriasColumnas(input.categories, input.category),
      status: input.status,
      email: input.email ?? "",
      phone: input.phone ?? "",
      subscribers: input.subscribers ?? 0,
      totalViews: BigInt(Math.trunc(input.totalViews ?? 0)),
      videoCount: input.videoCount ?? 0,
      metricsUpdatedAt: toDate(input.metricsUpdatedAt),
      currency: input.currency,
      rateVideo: input.rateVideo ?? 0,
      rateShort: input.rateShort ?? 0,
      rateIntegration: input.rateIntegration ?? 0,
      paymentMethods: input.paymentMethods ?? [],
      ...bankingToColumns(input.banking),
      notes: input.notes ?? "",
      channels: {
        create: (input.channels ?? []).map((c) => ({
          id: c.id || newId("ch"),
          label: c.label,
          channelId: c.channelId,
          channelUrl: c.channelUrl,
          handle: c.handle,
          avatarUrl: c.avatarUrl,
          subscribers: c.subscribers ?? 0,
          totalViews: BigInt(Math.trunc(c.totalViews ?? 0)),
          videoCount: c.videoCount ?? 0,
          metricsUpdatedAt: toDate(c.metricsUpdatedAt),
        })),
      },
      socials: {
        create: (input.socials ?? []).map((s) => ({
          id: s.id || newId("sl"),
          platform: s.platform,
          handle: s.handle,
          url: s.url,
          avatarUrl: s.avatarUrl ?? null,
          followers: s.followers ?? 0,
          totalViews: BigInt(Math.trunc(s.totalViews ?? 0)),
          contentCount: s.contentCount ?? 0,
          metricsUpdatedAt: toDate(s.metricsUpdatedAt),
        })),
      },
      contactFields: {
        create: (input.contactFields ?? []).map((f, i) => ({
          id: f.id || newId("cf"),
          label: f.label,
          value: f.value,
          position: i,
        })),
      },
      bankAccounts: {
        create: (input.bankAccounts ?? []).map((a, i) => {
          // `creatorId` lo pone Prisma al anidar la creación; aquí estorba.
          const columnas = accountToColumns(a, "", i);
          delete (columnas as Partial<typeof columnas>).creatorId;
          return columnas;
        }),
      },
      rates: {
        create: (input.rates ?? [])
          .filter((r) => r.amount > 0)
          .map((r) => ({
            id: r.id || newId("rt"),
            platform: r.platform,
            type: r.type,
            amount: r.amount,
            clientAmount: r.clientAmount ?? null,
          })),
      },
    },
    include: creatorInclude,
  });

  return toCreator(row);
}

/**
 * Las dos columnas de categoría, siempre de acuerdo entre sí: la principal es
 * la primera de la lista. Acepta la lista, la principal suelta —como llegaba
 * antes— o las dos.
 */
function categoriasColumnas(
  categories: string[] | undefined,
  category: string | undefined,
): { category: string; categories: string[] } {
  const vistas = new Set<string>();
  const lista = [...(categories ?? []), ...(categories?.length ? [] : [category ?? ""])]
    .map((c) => c.trim())
    .filter((c) => {
      const llave = c.toLowerCase();
      if (!c || vistas.has(llave)) return false;
      vistas.add(llave);
      return true;
    });
  return { category: lista[0] ?? "", categories: lista };
}

/**
 * Guarda nombre real y dirección, cifrados. Una cadena vacía los borra;
 * `undefined` los deja como están.
 */
export async function setCreatorPersonalData(
  id: string,
  datos: Partial<PersonalData>,
): Promise<boolean> {
  const data: Prisma.CreatorUpdateInput = {};
  if (datos.realName !== undefined) data.realNameEnc = seal(datos.realName);
  if (datos.address !== undefined) data.addressEnc = seal(datos.address);
  if (datos.idDocument !== undefined) data.idDocumentEnc = seal(datos.idDocument);
  const { count } = await prisma.creator.updateMany({ where: { id }, data });
  return count > 0;
}

export async function updateCreator(id: string, patch: Partial<Creator>): Promise<Creator | null> {
  const existe = await prisma.creator.findUnique({ where: { id }, select: { id: true } });
  if (!existe) return null;

  const data: Prisma.CreatorUpdateInput = {};

  if (patch.name !== undefined) data.name = patch.name;
  if (patch.handle !== undefined) data.handle = patch.handle;
  if (patch.mainPlatform !== undefined) data.mainPlatform = patch.mainPlatform;
  if (patch.channelId !== undefined) data.channelId = patch.channelId || null;
  if (patch.channelUrl !== undefined) data.channelUrl = patch.channelUrl || null;
  if (patch.avatarUrl !== undefined) data.avatarUrl = patch.avatarUrl;
  if (patch.country !== undefined) data.country = patch.country;
  if (patch.categories !== undefined || patch.category !== undefined) {
    Object.assign(data, categoriasColumnas(patch.categories, patch.category));
  }
  if (patch.status !== undefined) data.status = patch.status;
  if (patch.exclusive !== undefined) data.exclusive = patch.exclusive;
  if (patch.email !== undefined) data.email = patch.email;
  if (patch.phone !== undefined) data.phone = patch.phone;
  if (patch.subscribers !== undefined) data.subscribers = patch.subscribers;
  if (patch.totalViews !== undefined) data.totalViews = BigInt(Math.trunc(patch.totalViews));
  if (patch.videoCount !== undefined) data.videoCount = patch.videoCount;
  if (patch.metricsUpdatedAt !== undefined) data.metricsUpdatedAt = toDate(patch.metricsUpdatedAt);
  if (patch.currency !== undefined) data.currency = patch.currency;
  if (patch.rateVideo !== undefined) data.rateVideo = patch.rateVideo;
  if (patch.rateShort !== undefined) data.rateShort = patch.rateShort;
  if (patch.rateIntegration !== undefined) data.rateIntegration = patch.rateIntegration;
  if (patch.paymentMethods !== undefined) data.paymentMethods = patch.paymentMethods;
  if (patch.notes !== undefined) data.notes = patch.notes;
  if (patch.banking !== undefined) Object.assign(data, bankingToColumns(patch.banking));

  const row = await prisma.creator.update({ where: { id }, data, include: creatorInclude });

  // Las listas anidadas se reemplazan enteras, como hacía la versión en archivo.
  if (
    patch.channels !== undefined ||
    patch.socials !== undefined ||
    patch.contactFields !== undefined ||
    patch.bankAccounts !== undefined
  ) {
    return (await replaceCreatorLists(id, patch)) ?? toCreator(row);
  }
  return toCreator(row);
}

async function replaceCreatorLists(id: string, patch: Partial<Creator>): Promise<Creator | null> {
  await prisma.$transaction(async (tx) => {
    if (patch.channels !== undefined) {
      await tx.creatorChannel.deleteMany({ where: { creatorId: id } });
      for (const c of patch.channels) {
        await tx.creatorChannel.create({
          data: {
            id: c.id || newId("ch"),
            creatorId: id,
            label: c.label,
            channelId: c.channelId,
            channelUrl: c.channelUrl,
            handle: c.handle,
            avatarUrl: c.avatarUrl,
            subscribers: c.subscribers ?? 0,
            totalViews: BigInt(Math.trunc(c.totalViews ?? 0)),
            videoCount: c.videoCount ?? 0,
            metricsUpdatedAt: toDate(c.metricsUpdatedAt),
          },
        });
      }
    }
    if (patch.socials !== undefined) {
      await tx.socialLink.deleteMany({ where: { creatorId: id } });
      for (const s of patch.socials) {
        await tx.socialLink.create({
          data: {
            id: s.id || newId("sl"),
            creatorId: id,
            platform: s.platform,
            handle: s.handle,
            url: s.url,
            avatarUrl: s.avatarUrl ?? null,
            followers: s.followers ?? 0,
            totalViews: BigInt(Math.trunc(s.totalViews ?? 0)),
            contentCount: s.contentCount ?? 0,
            metricsUpdatedAt: toDate(s.metricsUpdatedAt),
          },
        });
      }
    }
    if (patch.contactFields !== undefined) {
      await tx.creatorContactField.deleteMany({ where: { creatorId: id } });
      for (const [i, campo] of patch.contactFields.entries()) {
        await tx.creatorContactField.create({
          data: {
            id: campo.id || newId("cf"),
            creatorId: id,
            label: campo.label,
            value: campo.value,
            position: i,
          },
        });
      }
    }
    if (patch.bankAccounts !== undefined) {
      await tx.creatorBankAccount.deleteMany({ where: { creatorId: id } });
      for (const [i, cuenta] of patch.bankAccounts.entries()) {
        await tx.creatorBankAccount.create({ data: accountToColumns(cuenta, id, i) });
      }
    }
  });

  const row = await prisma.creator.findUnique({ where: { id }, include: creatorInclude });
  return row ? toCreator(row) : null;
}

/** Datos bancarios completos. Solo para la ruta que exige el código de acceso. */
export async function revealBanking(
  creatorId: string,
): Promise<{ banking: BankingInfo; accounts: BankingAccount[]; personal: PersonalData } | null> {
  const row = await prisma.creator.findUnique({
    where: { id: creatorId },
    select: {
      realNameEnc: true,
      addressEnc: true,
      idDocumentEnc: true,
      bankHolder: true,
      bankName: true,
      bankAccountEnc: true,
      bankAccountLast4: true,
      bankRoutingEnc: true,
      bankRoutingLast4: true,
      taxIdEnc: true,
      taxIdLast4: true,
      paypalEmailEnc: true,
      bankNotesEnc: true,
      bankAccounts: { orderBy: [{ position: "asc" }, { createdAt: "asc" }] },
    },
  });
  if (!row) return null;
  return {
    banking: fullBanking(row),
    accounts: row.bankAccounts.map(fullAccount),
    personal: {
      realName: unseal(row.realNameEnc),
      address: unseal(row.addressEnc),
      idDocument: unseal(row.idDocumentEnc),
    },
  };
}

/** Añade un canal adicional al creador, sin duplicar por `channelId`. */
export async function addCreatorChannel(
  creatorId: string,
  channel: Omit<CreatorChannel, "id">,
): Promise<{ creator: Creator } | { error: string }> {
  const creator = await prisma.creator.findUnique({
    where: { id: creatorId },
    include: creatorInclude,
  });
  if (!creator) return { error: "Creador no encontrado." };

  if (creator.channelId === channel.channelId) {
    return { error: "Ese ya es el canal principal del creador." };
  }
  if (creator.channels.some((c) => c.channelId === channel.channelId)) {
    return { error: "Ese canal ya está en la ficha." };
  }

  await prisma.creatorChannel.create({
    data: {
      id: newId("ch"),
      creatorId,
      label: channel.label,
      channelId: channel.channelId,
      channelUrl: channel.channelUrl,
      handle: channel.handle,
      avatarUrl: channel.avatarUrl,
      subscribers: channel.subscribers ?? 0,
      totalViews: BigInt(Math.trunc(channel.totalViews ?? 0)),
      videoCount: channel.videoCount ?? 0,
      metricsUpdatedAt: toDate(channel.metricsUpdatedAt),
      tags: channel.tags ?? [],
    },
  });

  const actualizado = await prisma.creator.findUnique({
    where: { id: creatorId },
    include: creatorInclude,
  });
  return { creator: toCreator(actualizado!) };
}

/** Cambia cómo se llama un canal adicional y sus etiquetas. */
export async function updateCreatorChannel(
  creatorId: string,
  channelId: string,
  patch: { label?: string; tags?: string[] },
): Promise<boolean> {
  const { count } = await prisma.creatorChannel.updateMany({
    where: { creatorId, id: channelId },
    data: {
      ...(patch.label !== undefined ? { label: patch.label } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
    },
  });
  return count > 0;
}

export async function removeCreatorChannel(
  creatorId: string,
  channelId: string,
): Promise<boolean> {
  // Las tarifas del canal van detrás. No hay cascada que las arrastre: en
  // `CreatorRate` el canal es texto suelto, no una relación, y quedarse con
  // tarifas de un canal que ya no existe es dejar precios fantasma que nadie
  // vuelve a ver ni a corregir.
  const [, borrado] = await prisma.$transaction([
    prisma.creatorRate.deleteMany({ where: { creatorId, channelId } }),
    prisma.creatorChannel.deleteMany({ where: { creatorId, id: channelId } }),
  ]);
  return borrado.count > 0;
}

export async function setCreatorSocials(
  creatorId: string,
  socials: SocialLink[],
): Promise<Creator | null> {
  const existe = await prisma.creator.findUnique({
    where: { id: creatorId },
    select: { id: true, mainPlatform: true },
  });
  if (!existe) return null;

  // Fuera de YouTube no hay API que traiga la audiencia: la cifra de la ficha
  // es la de su red principal. Antes se escribía solo al dar de alta, y si
  // luego se corregía en «Redes sociales» la de arriba se quedaba con la vieja.
  const principal = socials.find((s) => s.platform === existe.mainPlatform);
  if (existe.mainPlatform !== "youtube" && principal?.followers) {
    await prisma.creator.update({
      where: { id: creatorId },
      data: { subscribers: principal.followers },
    });
  }
  return replaceCreatorLists(creatorId, { socials });
}

/* ---------------- Conexiones de API del creador ---------------- */

/**
 * Guarda (o reemplaza) la clave de API de una plataforma para un creador. El
 * secreto se cifra aquí y solo se conservan los últimos 4 caracteres en claro
 * para poder reconocerlo en la ficha.
 */
export async function setCreatorApiKey(
  creatorId: string,
  platform: CreatorApiConnection["platform"],
  secret: string,
  externalId = "",
): Promise<Creator | null> {
  const existe = await prisma.creator.findUnique({ where: { id: creatorId }, select: { id: true } });
  if (!existe) return null;

  const secretEnc = encrypt(secret);
  const secretLast4 = secret.slice(-4);

  await prisma.creatorApiConnection.upsert({
    where: { creatorId_platform: { creatorId, platform } },
    create: { id: newId("api"), creatorId, platform, secretEnc, secretLast4, externalId },
    update: { secretEnc, secretLast4, externalId, status: "conectada", connectedAt: new Date() },
  });

  return hydrateCreator(creatorId);
}

export async function removeCreatorApiKey(
  creatorId: string,
  platform: CreatorApiConnection["platform"],
): Promise<Creator | null> {
  await prisma.creatorApiConnection.deleteMany({ where: { creatorId, platform } });
  return hydrateCreator(creatorId);
}

/** Recarga un creador con sus conexiones de API resueltas. */
async function hydrateCreator(creatorId: string): Promise<Creator | null> {
  const row = await prisma.creator.findUnique({ where: { id: creatorId }, include: creatorInclude });
  if (!row) return null;
  const conns = (await readApiConnections()).get(creatorId) ?? [];
  return toCreator(row, conns);
}

/** Devuelve la clave descifrada para uso interno (sync de analítica). Nunca a la vista. */
export async function getCreatorApiKey(
  creatorId: string,
  platform: CreatorApiConnection["platform"],
): Promise<string | null> {
  const row = await prisma.creatorApiConnection.findUnique({
    where: { creatorId_platform: { creatorId, platform } },
    select: { secretEnc: true },
  });
  return row ? decrypt(row.secretEnc) : null;
}

/* ---------------- Empresas ---------------- */

export async function createCompany(input: Omit<Company, "id" | "createdAt">): Promise<Company> {
  const row = await prisma.company.create({
    data: {
      id: newId("co"),
      kind: input.kind ?? "empresa",
      name: input.name,
      industry: input.industry,
      website: input.website,
      contactName: input.contactName ?? "",
      contactRole: input.contactRole ?? "",
      email: input.email ?? "",
      phone: input.phone ?? "",
      instagram: input.socials?.instagram ?? null,
      tiktok: input.socials?.tiktok ?? null,
      youtube: input.socials?.youtube ?? null,
      linkedin: input.socials?.linkedin ?? null,
      status: input.status,
      notes: input.notes ?? "",
      contacts: {
        create: (input.contacts ?? []).map((c) => ({
          id: c.id || newId("ct"),
          name: c.name,
          role: c.role ?? "",
          email: c.email ?? "",
          phone: c.phone ?? "",
          primary: c.primary ?? false,
          notes: c.notes ?? "",
        })),
      },
    },
    include: companyInclude,
  });

  return toCompany(row);
}

export async function updateCompany(id: string, patch: Partial<Company>): Promise<Company | null> {
  const actual = await prisma.company.findUnique({ where: { id }, include: companyInclude });
  if (!actual) return null;

  const data: Prisma.CompanyUpdateInput = {};
  if (patch.kind !== undefined) data.kind = patch.kind;
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.industry !== undefined) data.industry = patch.industry;
  if (patch.website !== undefined) data.website = patch.website;
  if (patch.status !== undefined) data.status = patch.status;
  if (patch.notes !== undefined) data.notes = patch.notes;
  if (patch.contactName !== undefined) data.contactName = patch.contactName;
  if (patch.contactRole !== undefined) data.contactRole = patch.contactRole;
  if (patch.email !== undefined) data.email = patch.email;
  if (patch.phone !== undefined) data.phone = patch.phone;
  if (patch.socials !== undefined) {
    data.instagram = patch.socials.instagram ?? null;
    data.tiktok = patch.socials.tiktok ?? null;
    data.youtube = patch.socials.youtube ?? null;
    data.linkedin = patch.socials.linkedin ?? null;
  }

  const contacts: Contact[] | undefined = patch.contacts;

  // El atajo del contacto principal se mantiene sincronizado con la lista.
  const lista = contacts ?? actual.contacts;
  const principal = lista.find((c) => c.primary) ?? lista[0];
  if (principal) {
    data.contactName = principal.name;
    data.contactRole = principal.role;
    data.email = principal.email;
    data.phone = principal.phone;
  }

  await prisma.$transaction(async (tx) => {
    await tx.company.update({ where: { id }, data });
    if (contacts !== undefined) {
      await tx.contact.deleteMany({ where: { companyId: id } });
      for (const c of contacts) {
        await tx.contact.create({
          data: {
            id: c.id || newId("ct"),
            companyId: id,
            name: c.name,
            role: c.role ?? "",
            email: c.email ?? "",
            phone: c.phone ?? "",
            primary: c.primary ?? false,
            notes: c.notes ?? "",
          },
        });
      }
    }
  });

  const row = await prisma.company.findUnique({ where: { id }, include: companyInclude });
  return row ? toCompany(row) : null;
}

/* ---------------- Campañas ---------------- */

function deliverableData(input: Omit<Deliverable, "id">) {
  return {
    creatorId: input.creatorId,
    type: input.type,
    status: input.status,
    platform: input.platform ?? "youtube",
    channelId: input.channelId ?? "",
    customType: input.customType ?? "",
    clientPrice: input.clientPrice ?? 0,
    commissionPct: input.commissionPct,
    commissionFixed: input.commissionFixed,
    agreedFee: input.agreedFee ?? 0,
    paymentStatus: input.paymentStatus ?? "pendiente",
    paidAt: toDate(input.paidAt),
    receiptUrl: input.receiptUrl ?? null,
    receiptName: input.receiptName ?? null,
    receiptUploadedAt: toDate(input.receiptUploadedAt),
    videoId: input.videoId,
    videoUrl: input.videoUrl,
    title: input.title,
    thumbnail: input.thumbnail,
    publishedAt: toDate(input.publishedAt),
    durationSeconds: input.durationSeconds,
    views: input.views === null || input.views === undefined ? null : BigInt(Math.trunc(input.views)),
    likes: input.likes,
    comments: input.comments,
    metricsUpdatedAt: toDate(input.metricsUpdatedAt),
  };
}

export async function createCampaign(
  input: Omit<Campaign, "id" | "createdAt" | "deliverables"> & { deliverables?: Deliverable[] },
): Promise<Campaign> {
  const startDate = toDate(input.startDate) ?? new Date();

  const row = await prisma.campaign.create({
    data: {
      id: newId("cp"),
      name: input.name,
      companyId: input.companyId,
      status: input.status,
      objective: input.objective,
      currency: input.currency,
      budget: input.budget ?? 0,
      // Fijo, no lo que llegue: el margen de la agencia ya no se elige.
      agencyFee: MARGEN_AGENCIA,
      startDate,
      endDate: toDate(input.endDate),
      notes: input.notes ?? "",
      managerId: input.managerId || null,
      createdById: input.createdById || null,
      deliverables: {
        create: (input.deliverables ?? []).map((d) => ({
          id: d.id || newId("dl"),
          ...deliverableData(d),
        })),
      },
      members: {
        create: (input.memberIds ?? []).map((userId) => ({
          id: newId("cm"),
          userId,
        })),
      },
    },
    include: campaignInclude,
  });

  return toCampaign(row);
}

/**
 * Reemplaza el responsable y los encargados de una campaña.
 *
 * Los encargados llegan enteros y se reescriben: quitar a alguien en la
 * pantalla tiene que quitarle el acceso de verdad, no dejarlo en la base.
 */
export async function setCampaignTeam(
  campaignId: string,
  team: { managerId: string | null; memberIds: string[] },
): Promise<Campaign | null> {
  const existe = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { id: true },
  });
  if (!existe) return null;

  // El responsable no necesita estar además como encargado: ya alcanza la
  // campaña por serlo, y duplicarlo lo pintaría dos veces en la ficha.
  const encargados = [...new Set(team.memberIds)].filter((id) => id !== team.managerId);

  await prisma.$transaction([
    prisma.campaign.update({
      where: { id: campaignId },
      data: { managerId: team.managerId },
    }),
    prisma.campaignMember.deleteMany({ where: { campaignId } }),
    prisma.campaignMember.createMany({
      data: encargados.map((userId) => ({ id: newId("cm"), campaignId, userId })),
    }),
  ]);

  const row = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: campaignInclude,
  });
  return row ? toCampaign(row) : null;
}

/**
 * Reemplaza quién responde por un creador dentro de una campaña.
 *
 * Llega la lista entera y se reescribe, como en `setCampaignTeam`: quitar a
 * alguien de la pantalla tiene que quitarlo de la base, no dejarlo colgado.
 */
export async function setCampaignCreatorLeads(
  campaignId: string,
  creatorId: string,
  userIds: string[],
): Promise<Campaign | null> {
  const existe = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { id: true },
  });
  if (!existe) return null;

  const limpios = [...new Set(userIds.filter(Boolean))];

  await prisma.$transaction([
    prisma.campaignCreatorLead.deleteMany({ where: { campaignId, creatorId } }),
    prisma.campaignCreatorLead.createMany({
      data: limpios.map((userId) => ({ id: newId("ccl"), campaignId, creatorId, userId })),
      skipDuplicates: true,
    }),
  ]);

  const row = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: campaignInclude,
  });
  return row ? toCampaign(row) : null;
}

export async function updateCampaign(
  id: string,
  patch: Partial<Campaign>,
): Promise<Campaign | null> {
  const existe = await prisma.campaign.findUnique({ where: { id }, select: { id: true } });
  if (!existe) return null;

  const data: Prisma.CampaignUpdateInput = {};
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.status !== undefined) data.status = patch.status;
  if (patch.objective !== undefined) data.objective = patch.objective;
  if (patch.currency !== undefined) data.currency = patch.currency;
  if (patch.budget !== undefined) data.budget = patch.budget;
  if (patch.agencyFee !== undefined) data.agencyFee = patch.agencyFee;
  // Cambiar de cliente tiene que ser posible: una campaña dada de alta bajo la
  // empresa equivocada solo se podía arreglar borrándola y rehaciéndola.
  if (patch.companyId !== undefined) data.company = { connect: { id: patch.companyId } };
  if (patch.notes !== undefined) data.notes = patch.notes;
  if (patch.startDate !== undefined) {
    const fecha = toDate(patch.startDate);
    if (fecha) data.startDate = fecha;
  }
  if (patch.endDate !== undefined) data.endDate = toDate(patch.endDate);

  await prisma.campaign.update({ where: { id }, data });

  if (patch.deliverables !== undefined) {
    await prisma.$transaction(async (tx) => {
      await tx.deliverable.deleteMany({ where: { campaignId: id } });
      for (const d of patch.deliverables!) {
        await tx.deliverable.create({
          data: { id: d.id || newId("dl"), campaignId: id, ...deliverableData(d) },
        });
      }
    });
  }

  const row = await prisma.campaign.findUnique({ where: { id }, include: campaignInclude });
  return row ? toCampaign(row) : null;
}

/**
 * Contrata a un creador dentro de una campaña ya empezada.
 *
 * Le crea la pieza pactada y se asegura de que tenga sesión de entrega: si es
 * la primera vez que entra a esta campaña se le abre una con su código, y si
 * ya tenía se le añade la petición a la que hay. Sin eso, el creador nuevo se
 * quedaría con una pieza en la campaña y sin sitio donde entregarla.
 *
 * Contratar a alguien cuyo contrato estaba cerrado lo reabre: es exactamente
 * lo que significa volver a encargarle trabajo.
 */
export async function hireCreator(
  campaignId: string,
  input: {
    creatorId: string;
    creatorName: string;
    /**
     * Todo lo que se le encarga de una vez. Dos piezas iguales —dos TikToks—
     * son dos acuerdos con su precio cada uno, no uno con cantidad.
     */
    piezas: {
      platform: SocialPlatform;
      type: Deliverable["type"];
      /** Nombre propio del encargo. Vacío = la tarea estándar de esa red. */
      customType: string;
      channelId: string;
      clientPrice: number;
      commissionFixed: number;
    }[];
  },
): Promise<{ campaign: Campaign; sessionId: string } | null> {
  const campana = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { id: true, name: true },
  });
  if (!campana) return null;

  // Juntas y no de una en una desde la pantalla: así no queda medio encargo
  // si una falla, y la sesión se abre una sola vez.
  const piezas = input.piezas.map((p) => ({
    id: newId("dl"),
    campaignId,
    creatorId: input.creatorId,
    type: p.type,
    status: "pendiente" as const,
    platform: p.platform,
    channelId: p.channelId,
    customType: p.customType,
    clientPrice: p.clientPrice,
    commissionPct: null,
    commissionFixed: p.commissionFixed,
    agreedFee: p.clientPrice - p.commissionFixed,
    paymentStatus: "pendiente" as const,
  }));
  await prisma.deliverable.createMany({ data: piezas });

  await prisma.campaignCreatorEnd.deleteMany({ where: { campaignId, creatorId: input.creatorId } });

  const sesionId = await ensureCreatorSession(campaignId, input.creatorId);
  if (!sesionId) return null;

  await seedRequirementsFromCampaign(
    sesionId,
    campaignId,
    input.creatorId,
    piezas.map((p) => p.id),
  );

  const row = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: campaignInclude,
  });
  return row ? { campaign: toCampaign(row), sessionId: sesionId } : null;
}

/**
 * Cierra el contrato con un creador dentro de una campaña.
 *
 * No borra nada, y esa es toda la razón de que exista en vez de quitarlo de la
 * campaña: lo que ya entregó y lo que ya se le pagó es dinero que se movió, y
 * borrarlo dejaría los informes contando una campaña que nunca ocurrió así.
 *
 * Lo que sí cambia son las piezas que seguían pendientes: se cancelan, porque
 * ya no van a pasar, y `campaignTotals` deja de contarlas. Las que están en
 * revisión o publicadas se quedan intactas, con su estado de pago.
 *
 * Devuelve cuántas piezas se dieron por canceladas.
 */
export async function endCreatorContract(
  campaignId: string,
  creatorId: string,
  reason = "",
): Promise<{ campaign: Campaign; canceladas: number } | null> {
  const campana = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { id: true },
  });
  if (!campana) return null;

  const { count: canceladas } = await prisma.deliverable.updateMany({
    where: { campaignId, creatorId, status: "pendiente" },
    data: { status: "cancelado" },
  });

  await prisma.campaignCreatorEnd.upsert({
    where: { campaignId_creatorId: { campaignId, creatorId } },
    create: { id: newId("cce"), campaignId, creatorId, reason },
    update: { reason, endedAt: new Date() },
  });

  const row = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: campaignInclude,
  });
  return row ? { campaign: toCampaign(row), canceladas } : null;
}

/**
 * Reabre el contrato: se borra la marca de cierre.
 *
 * Las piezas que se cancelaron al cerrarlo NO se resucitan. Cuáles eran no se
 * guarda en ningún sitio, y devolver a pendiente todo lo cancelado reviviría
 * también lo que se canceló por otros motivos. Se vuelven a contratar a mano,
 * que es explícito y no adivina.
 */
export async function reopenCreatorContract(
  campaignId: string,
  creatorId: string,
): Promise<Campaign | null> {
  await prisma.campaignCreatorEnd.deleteMany({ where: { campaignId, creatorId } });

  const row = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: campaignInclude,
  });
  return row ? toCampaign(row) : null;
}

/**
 * Quita a un creador de una campaña y borra lo suyo.
 *
 * Es lo contrario de finalizar el contrato, y las dos cosas tienen que existir:
 * finalizar es para lo que pasó de verdad y hay que poder mirar el año que
 * viene; esto es para lo que nunca debió estar ahí —el creador equivocado, la
 * campaña de prueba—, donde dejar el rastro solo ensucia los totales.
 *
 * Se lleva también su sesión de entrega, por lo mismo que `deleteCampaign`: la
 * sesión tiene `campaignId` en `SetNull`, así que sobreviviría suelta y —esto
 * es lo grave— con su código de portal todavía válido.
 *
 * Devuelve qué se llevó por delante, para poder decírselo a quien lo confirmó.
 */
export async function removeCreatorFromCampaign(
  campaignId: string,
  creatorId: string,
): Promise<{ ok: boolean; piezas: number; pagadas: number; sesiones: number }> {
  const piezas = await prisma.deliverable.findMany({
    where: { campaignId, creatorId },
    select: { id: true, paymentStatus: true },
  });
  if (piezas.length === 0) {
    // Sin piezas no participa, pero puede quedar la marca de contrato cerrado
    // o la sesión de una contratación que se deshizo: se limpian igual.
    const { count: sesiones } = await prisma.collabSession.deleteMany({
      where: { campaignId, creatorId },
    });
    await prisma.campaignCreatorEnd.deleteMany({ where: { campaignId, creatorId } });
    await prisma.campaignCreatorLead.deleteMany({ where: { campaignId, creatorId } });
    return { ok: sesiones > 0, piezas: 0, pagadas: 0, sesiones };
  }

  const pagadas = piezas.filter((p) => p.paymentStatus === "pagado").length;

  const sesiones = await prisma.$transaction(async (tx) => {
    const { count } = await tx.collabSession.deleteMany({ where: { campaignId, creatorId } });
    await tx.deliverable.deleteMany({ where: { campaignId, creatorId } });
    await tx.campaignCreatorEnd.deleteMany({ where: { campaignId, creatorId } });
    await tx.campaignCreatorLead.deleteMany({ where: { campaignId, creatorId } });
    return count;
  });

  return { ok: true, piezas: piezas.length, pagadas, sesiones };
}

/**
 * Borra una campaña con todo lo que cuelga de ella.
 *
 * Los entregables caen solos por la cascada del esquema. Las sesiones no: su
 * `campaignId` está en `SetNull`, así que sobrevivirían sueltas y —esto es lo
 * grave— con sus códigos de portal todavía válidos. Una campaña borrada no
 * puede dejar puertas abiertas, así que se borran aquí a mano.
 *
 * Devuelve cuántas sesiones se llevó por delante, para poder decírselo a quien
 * confirmó el borrado.
 */
export async function deleteCampaign(
  id: string,
): Promise<{ ok: boolean; sesiones: number }> {
  const existe = await prisma.campaign.findUnique({ where: { id }, select: { id: true } });
  if (!existe) return { ok: false, sesiones: 0 };

  return prisma.$transaction(async (tx) => {
    const { count: sesiones } = await tx.collabSession.deleteMany({ where: { campaignId: id } });
    await tx.campaign.delete({ where: { id } });
    return { ok: true, sesiones };
  });
}

export async function addDeliverable(
  campaignId: string,
  input: Omit<Deliverable, "id">,
): Promise<Deliverable | null> {
  const campana = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { id: true },
  });
  if (!campana) return null;

  const row = await prisma.deliverable.create({
    data: { id: newId("dl"), campaignId, ...deliverableData(input) },
  });

  return toDeliverable(row);
}

/**
 * Rellena con un video ya publicado la pieza pactada que estaba esperándolo.
 *
 * «Video publicado» creaba siempre una pieza nueva. Si al creador ya se le
 * había pactado ese video, quedaban dos: la publicada y la pactada, todavía
 * pendiente, con su petición abierta en la sesión del creador pidiéndole algo
 * que ya había entregado. Ahora, si hay una pieza suya del mismo tipo y red
 * sin publicar, el video va a esa —conservando lo pactado: precios, canal,
 * nombre—. Devuelve null si no hay ninguna que rellenar.
 */
export async function fulfillPendingDeliverable(
  campaignId: string,
  input: Pick<
    Deliverable,
    | "creatorId"
    | "platform"
    | "type"
    | "videoId"
    | "videoUrl"
    | "title"
    | "thumbnail"
    | "publishedAt"
    | "durationSeconds"
    | "views"
    | "likes"
    | "comments"
  >,
): Promise<Deliverable | null> {
  const pendiente = await prisma.deliverable.findFirst({
    where: {
      campaignId,
      creatorId: input.creatorId,
      platform: input.platform,
      type: input.type,
      status: { in: ["pendiente", "en_revision"] },
      videoUrl: null,
    },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  if (!pendiente) return null;

  const row = await prisma.deliverable.update({
    where: { id: pendiente.id },
    data: {
      status: "publicado",
      videoId: input.videoId,
      videoUrl: input.videoUrl,
      title: input.title,
      thumbnail: input.thumbnail,
      publishedAt: toDate(input.publishedAt),
      durationSeconds: input.durationSeconds,
      views: input.views,
      likes: input.likes,
      comments: input.comments,
      metricsUpdatedAt: input.views !== null ? new Date() : null,
    },
  });
  return toDeliverable(row);
}

/**
 * Da por cumplida la petición de una pieza que la agencia registró como
 * publicada: ya no hay nada que el creador tenga que entregar ahí, y dejarla
 * «pendiente» en su portal le pide un enlace que ya tenemos.
 */
export async function completeRequirementFor(
  deliverableId: string,
  url: string | null,
): Promise<void> {
  const ahora = new Date();
  await prisma.sessionRequirement.updateMany({
    where: { deliverableId, status: { not: "aprobado" } },
    data: { status: "aprobado", url, submittedAt: ahora, reviewedAt: ahora, reviewNotes: "" },
  });
}

/* ---------------- Ajustes ---------------- */

export async function getSettings(): Promise<Settings> {
  const row = await prisma.settings.findUnique({ where: { id: "default" } });
  return {
    youtubeApiKey: row?.youtubeApiKey ?? undefined,
    disabledModules: row?.disabledModules ?? [],
  };
}

/** Solo los módulos apagados. Se consulta en cada página protegida. */
export async function getDisabledModules(): Promise<string[]> {
  const row = await prisma.settings.findUnique({
    where: { id: "default" },
    select: { disabledModules: true },
  });
  return row?.disabledModules ?? [];
}

export async function setDisabledModules(keys: string[]): Promise<string[]> {
  const row = await prisma.settings.upsert({
    where: { id: "default" },
    update: { disabledModules: keys },
    create: { id: "default", disabledModules: keys },
  });
  return row.disabledModules;
}

export async function saveSettings(patch: Settings): Promise<Settings> {
  const row = await prisma.settings.upsert({
    where: { id: "default" },
    update: { youtubeApiKey: patch.youtubeApiKey ?? null },
    create: { id: "default", youtubeApiKey: patch.youtubeApiKey ?? null },
  });
  return {
    youtubeApiKey: row.youtubeApiKey ?? undefined,
    disabledModules: row.disabledModules,
  };
}

/** Deja la base como recién sembrada. Útil al probar. */
export async function resetDatabase(): Promise<Database> {
  await prisma.$transaction([
    prisma.metricSnapshot.deleteMany(),
    prisma.sensitiveAccessLog.deleteMany(),
    prisma.deliverable.deleteMany(),
    prisma.campaign.deleteMany(),
    prisma.contact.deleteMany(),
    prisma.company.deleteMany(),
    prisma.creatorChannel.deleteMany(),
    prisma.socialLink.deleteMany(),
    prisma.creator.deleteMany(),
    prisma.user.deleteMany(),
    prisma.role.deleteMany(),
    prisma.settings.deleteMany(),
  ]);

  rolesListos = null;
  await ensureRoles();
  return read();
}

/* ---------------- Usuarios y roles ---------------- */

export async function listUsers(): Promise<User[]> {
  const rows = await prisma.user.findMany({ orderBy: { createdAt: "asc" } });
  return rows.map(toUser);
}

export async function listRoles(): Promise<Role[]> {
  await ensureRoles();
  const rows = await prisma.role.findMany({ orderBy: { createdAt: "asc" } });
  return rows.map(toRole);
}

export async function findUserByEmail(email: string): Promise<User | null> {
  const row = await prisma.user.findUnique({ where: { email: email.trim().toLowerCase() } });
  return row ? toUser(row) : null;
}

export async function findUserById(id: string): Promise<User | null> {
  const row = await prisma.user.findUnique({ where: { id } });
  return row ? toUser(row) : null;
}

export async function createUser(
  input: Omit<User, "id" | "createdAt" | "lastLoginAt" | "avatarUrl"> & { avatarUrl?: string | null },
): Promise<User | { error: string }> {
  await ensureRoles();

  const email = input.email.trim().toLowerCase();

  if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) {
    return { error: "Ya existe una cuenta con ese correo." };
  }
  if (!(await prisma.role.findUnique({ where: { id: input.roleId }, select: { id: true } }))) {
    return { error: "El rol indicado no existe." };
  }

  try {
    const row = await prisma.user.create({
      data: {
        id: newId("us"),
        name: input.name,
        avatarUrl: input.avatarUrl ?? null,
        email,
        passwordHash: input.passwordHash,
        roleId: input.roleId,
        active: input.active ?? true,
      },
    });
    return toUser(row);
  } catch (error) {
    // Dos altas simultáneas con el mismo correo: gana la primera.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return { error: "Ya existe una cuenta con ese correo." };
    }
    throw error;
  }
}

export async function updateUser(id: string, patch: Partial<User>): Promise<User | null> {
  const existe = await prisma.user.findUnique({ where: { id }, select: { id: true } });
  if (!existe) return null;

  const data: Prisma.UserUpdateInput = {};
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.avatarUrl !== undefined) data.avatarUrl = patch.avatarUrl || null;
  if (patch.email !== undefined) data.email = patch.email.trim().toLowerCase();
  if (patch.passwordHash !== undefined) data.passwordHash = patch.passwordHash;
  if (patch.active !== undefined) data.active = patch.active;
  if (patch.lastLoginAt !== undefined) data.lastLoginAt = toDate(patch.lastLoginAt);
  if (patch.roleId !== undefined) data.role = { connect: { id: patch.roleId } };

  const row = await prisma.user.update({ where: { id }, data });
  return toUser(row);
}

export async function deleteUser(id: string): Promise<boolean> {
  const { count } = await prisma.user.deleteMany({ where: { id } });
  return count > 0;
}

export async function createRole(input: Omit<Role, "id" | "createdAt">): Promise<Role> {
  const row = await prisma.role.create({
    data: {
      id: newId("rol"),
      name: input.name,
      color: input.color,
      permissions: input.permissions,
      system: input.system ?? false,
    },
  });
  return toRole(row);
}

export async function updateRole(id: string, patch: Partial<Role>): Promise<Role | null> {
  const actual = await prisma.role.findUnique({ where: { id } });
  if (!actual) return null;

  const data: Prisma.RoleUpdateInput = {};
  if (patch.name !== undefined) data.name = patch.name;
  if (patch.color !== undefined) data.color = patch.color;

  // Un rol del sistema conserva su naturaleza y sus permisos completos.
  if (actual.system) {
    data.system = true;
  } else {
    if (patch.permissions !== undefined) data.permissions = patch.permissions;
    if (patch.system !== undefined) data.system = patch.system;
  }

  const row = await prisma.role.update({ where: { id }, data });
  return toRole(row);
}

export async function deleteRole(id: string): Promise<{ ok: boolean; error?: string }> {
  const role = await prisma.role.findUnique({ where: { id } });
  if (!role) return { ok: false, error: "El rol no existe." };
  if (role.system) return { ok: false, error: "Los roles del sistema no se pueden eliminar." };

  const enUso = await prisma.user.count({ where: { roleId: id } });
  if (enUso > 0) {
    return { ok: false, error: "Hay usuarios con ese rol. Reasígnalos antes de eliminarlo." };
  }

  await prisma.role.delete({ where: { id } });
  return { ok: true };
}

/** Versión sin credenciales: lo único que puede salir hacia el cliente. */
export function toPublicUser(user: User): PublicUser {
  return {
    id: user.id,
    name: user.name,
    avatarUrl: user.avatarUrl,
    email: user.email,
    roleId: user.roleId,
    active: user.active,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
  };
}

/* ---------------- Sesiones de entrega ---------------- */

const sessionInclude = {
  accesses: { orderBy: { createdAt: "asc" } },
  items: { orderBy: { createdAt: "desc" } },
  requirements: { orderBy: { position: "asc" } },
  events: { orderBy: { createdAt: "desc" }, take: 50 },
} satisfies Prisma.CollabSessionInclude;

type SessionRow = Prisma.CollabSessionGetPayload<{ include: typeof sessionInclude }>;

function toSession(row: SessionRow): CollabSession {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    notes: row.notes,
    campaignId: row.campaignId,
    creatorId: row.creatorId,
    showMetrics: row.showMetrics,
    accesses: row.accesses.map((a) => ({
      id: a.id,
      role: a.role,
      label: a.label,
      code: unseal(a.codeEnc),
      codeHint: a.codeHint,
      canUpload: a.canUpload,
      revoked: a.revoked,
      hasPin: Boolean(a.pinHash),
      lockedUntil: isoOrNull(a.lockedUntil),
      lastSeenAt: isoOrNull(a.lastSeenAt),
      createdAt: iso(a.createdAt),
    })),
    items: row.items.map((i) => ({
      id: i.id,
      kind: i.kind,
      title: i.title,
      url: i.url,
      notes: i.notes,
      fileName: i.fileName,
      fileSize: i.fileSize,
      contentType: i.contentType,
      authorRole: i.authorRole,
      authorLabel: i.authorLabel,
      masterId: i.masterId,
      createdAt: iso(i.createdAt),
    })),
    requirements: row.requirements.map(toRequirement),
    events: row.events.map((e) => ({
      id: e.id,
      kind: e.kind,
      message: e.message,
      actorLabel: e.actorLabel,
      unreadAgency: e.unreadAgency,
      unreadCreator: e.unreadCreator,
      createdAt: iso(e.createdAt),
    })),
    createdAt: iso(row.createdAt),
  };
}

function toRequirement(row: SessionRow["requirements"][number]): SessionRequirement {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    instructions: row.instructions,
    steps: row.steps,
    position: row.position,
    required: row.required,
    dueDate: isoOrNull(row.dueDate),
    masterId: row.masterId,
    deliverableId: row.deliverableId,
    status: row.status,
    url: row.url,
    notes: row.notes,
    submittedAt: isoOrNull(row.submittedAt),
    reviewedAt: isoOrNull(row.reviewedAt),
    reviewNotes: row.reviewNotes,
  };
}

export async function listSessions(): Promise<CollabSession[]> {
  const rows = await prisma.collabSession.findMany({
    include: sessionInclude,
    orderBy: { createdAt: "desc" },
  });
  return rows.map(toSession);
}

export async function getCollabSession(id: string): Promise<CollabSession | null> {
  const row = await prisma.collabSession.findUnique({ where: { id }, include: sessionInclude });
  return row ? toSession(row) : null;
}

export async function createCollabSession(input: {
  name: string;
  campaignId?: string | null;
  creatorId?: string | null;
  notes?: string;
  showMetrics?: boolean;
  accesses: { role: PortalRole; label: string; canUpload?: boolean }[];
}): Promise<CollabSession> {
  const row = await prisma.collabSession.create({
    data: {
      id: newId("se"),
      name: input.name,
      campaignId: input.campaignId || null,
      creatorId: input.creatorId || null,
      notes: input.notes ?? "",
      showMetrics: input.showMetrics ?? true,
      accesses: {
        create: input.accesses.map((a) => {
          const code = generateAccessCode();
          return {
            id: newId("ac"),
            role: a.role,
            label: a.label,
            codeEnc: encrypt(code),
            codeHint: codeHint(code),
            canUpload: a.canUpload ?? true,
          };
        }),
      },
    },
    include: sessionInclude,
  });

  // Quien llega a una campaña ya empezada recibe también lo que se mandó a
  // todos antes de que llegara: la petición común es de la campaña, no de las
  // sesiones que existían el día que se escribió.
  if (row.campaignId) {
    const copiadas = await syncMasterToSession(row.id, row.campaignId);
    if (copiadas > 0) {
      const fresca = await prisma.collabSession.findUnique({
        where: { id: row.id },
        include: sessionInclude,
      });
      if (fresca) return toSession(fresca);
    }
  }

  return toSession(row);
}

export async function updateCollabSession(
  id: string,
  patch: {
    name?: string;
    status?: SessionStatus;
    notes?: string;
    showMetrics?: boolean;
    /** Null desvincula: la sesión queda suelta, no se borra. */
    campaignId?: string | null;
    creatorId?: string | null;
  },
): Promise<CollabSession | null> {
  const existe = await prisma.collabSession.findUnique({ where: { id }, select: { id: true } });
  if (!existe) return null;

  const { campaignId, creatorId, ...resto } = patch;
  const data: Prisma.CollabSessionUpdateInput = { ...resto };

  if (campaignId !== undefined) {
    data.campaign = campaignId ? { connect: { id: campaignId } } : { disconnect: true };
  }
  if (creatorId !== undefined) {
    data.creator = creatorId ? { connect: { id: creatorId } } : { disconnect: true };
  }

  await prisma.collabSession.update({ where: { id }, data });
  return getCollabSession(id);
}

export async function deleteCollabSession(id: string): Promise<boolean> {
  const { count } = await prisma.collabSession.deleteMany({ where: { id } });
  return count > 0;
}

export async function addSessionAccess(
  sessionId: string,
  input: { role: PortalRole; label: string; canUpload?: boolean },
): Promise<CollabSession | null> {
  const existe = await prisma.collabSession.findUnique({
    where: { id: sessionId },
    select: { id: true },
  });
  if (!existe) return null;

  const code = generateAccessCode();
  await prisma.sessionAccess.create({
    data: {
      id: newId("ac"),
      sessionId,
      role: input.role,
      label: input.label,
      codeEnc: encrypt(code),
      codeHint: codeHint(code),
      canUpload: input.canUpload ?? true,
    },
  });

  return getCollabSession(sessionId);
}

/** Revoca o reactiva un acceso sin borrarlo, para no perder el rastro. */
export async function setAccessRevoked(
  sessionId: string,
  accessId: string,
  revoked: boolean,
): Promise<CollabSession | null> {
  const { count } = await prisma.sessionAccess.updateMany({
    where: { id: accessId, sessionId },
    data: { revoked },
  });
  if (count === 0) return null;
  return getCollabSession(sessionId);
}

/**
 * Reinicia un acceso: enlace nuevo, y el viejo —y los dispositivos que
 * entraron con él— dejan de servir. Es la salida cuando un enlace se reenvió
 * a quien no debía.
 *
 * Recibe la sesión y la exige en la escritura: sin eso, cualquiera con permiso
 * sobre una sesión podía reiniciar accesos de otra con solo su identificador.
 */
export async function resetAccess(
  sessionId: string,
  accessId: string,
): Promise<CollabSession | null> {
  const code = generateAccessCode();
  const { count } = await prisma.sessionAccess.updateMany({
    where: { id: accessId, sessionId },
    data: {
      codeEnc: encrypt(code),
      codeHint: codeHint(code),
      revoked: false,
      lastSeenAt: null,
      pinHash: null,
      pinSetAt: null,
      failedAttempts: 0,
      lockedUntil: null,
    },
  });
  if (count === 0) return null;

  return getCollabSession(sessionId);
}

export async function addSessionItem(
  sessionId: string,
  input: {
    kind: SessionItemKind;
    title: string;
    url?: string | null;
    notes?: string;
    /** Datos del archivo si se subió. Ausentes si `url` es un enlace pegado. */
    fileName?: string | null;
    fileSize?: number | null;
    contentType?: string | null;
    authorRole: PortalRole | null;
    authorLabel: string;
  },
): Promise<SessionItem | null> {
  const existe = await prisma.collabSession.findUnique({
    where: { id: sessionId },
    select: { id: true, status: true },
  });
  if (!existe || existe.status === "cerrada") return null;

  const row = await prisma.sessionItem.create({
    data: {
      id: newId("it"),
      sessionId,
      kind: input.kind,
      title: input.title,
      url: input.url || null,
      notes: input.notes ?? "",
      fileName: input.fileName ?? null,
      fileSize: input.fileSize ?? null,
      contentType: input.contentType ?? null,
      authorRole: input.authorRole,
      authorLabel: input.authorLabel,
    },
  });

  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    url: row.url,
    notes: row.notes,
    fileName: row.fileName,
    fileSize: row.fileSize,
    contentType: row.contentType,
    authorRole: row.authorRole,
    authorLabel: row.authorLabel,
    masterId: row.masterId,
    createdAt: iso(row.createdAt),
  };
}

export async function removeSessionItem(sessionId: string, itemId: string): Promise<boolean> {
  const { count } = await prisma.sessionItem.deleteMany({ where: { id: itemId, sessionId } });
  return count > 0;
}

/**
 * Comprueba un código contra los accesos vivos de la sesión. Recorre todos los
 * accesos aunque encuentre el bueno, para no delatar por tiempo cuál acertó.
 */
export async function verifyPortalCode(
  sessionId: string,
  code: string,
): Promise<{
  id: string;
  role: PortalRole;
  label: string;
  canUpload: boolean;
  hasPin: boolean;
} | null> {
  const session = await prisma.collabSession.findUnique({
    where: { id: sessionId },
    include: { accesses: { where: { revoked: false } } },
  });
  if (!session || session.status === "cerrada") return null;

  const buscado = normalizeAccessCode(code);
  if (!buscado) return null;

  let encontrado: (typeof session.accesses)[number] | null = null;
  for (const acceso of session.accesses) {
    if (normalizeAccessCode(unseal(acceso.codeEnc)) === buscado) encontrado = acceso;
  }
  if (!encontrado) return null;

  await prisma.sessionAccess.update({
    where: { id: encontrado.id },
    data: { lastSeenAt: new Date() },
  });

  return {
    id: encontrado.id,
    role: encontrado.role,
    label: encontrado.label,
    canUpload: encontrado.canUpload,
    hasPin: Boolean(encontrado.pinHash),
  };
}

/* ---------------- Contactos del creador ---------------- */

/**
 * Reemplaza la lista completa de contactos.
 *
 * Se sustituye entera en vez de ir uno a uno porque el panel edita la lista
 * como un bloque, igual que en empresas.
 */
export async function setCreatorContacts(
  creatorId: string,
  contacts: Omit<Contact, "id">[],
): Promise<Creator | null> {
  const existe = await prisma.creator.findUnique({ where: { id: creatorId }, select: { id: true } });
  if (!existe) return null;

  // Si nadie está marcado, el primero manda: la ficha no debe quedarse huérfana.
  const conPrincipal =
    contacts.length > 0 && !contacts.some((c) => c.primary)
      ? contacts.map((c, i) => ({ ...c, primary: i === 0 }))
      : contacts;

  await prisma.$transaction([
    prisma.creatorContact.deleteMany({ where: { creatorId } }),
    prisma.creatorContact.createMany({
      data: conPrincipal.map((c) => ({
        id: newId("cc"),
        creatorId,
        name: c.name,
        role: c.role ?? "",
        email: c.email ?? "",
        phone: c.phone ?? "",
        primary: c.primary ?? false,
        notes: c.notes ?? "",
      })),
    }),
  ]);

  const row = await prisma.creator.findUnique({ where: { id: creatorId }, include: creatorInclude });
  return row ? toCreator(row) : null;
}

/* ---------------- Catálogo de categorías ---------------- */

/**
 * Categorías que se ofrecen al clasificar un creador.
 *
 * La tabla vacía significa «nunca se tocó el catálogo», no «no hay ninguna»:
 * en ese caso se siembra con las de siempre para que una instalación recién
 * hecha se comporte igual que antes. Que no pueda quedarse vacía lo garantiza
 * la ruta, que rechaza guardar una lista sin nada.
 */
export async function listCreatorCategories(): Promise<string[]> {
  const rows = await prisma.creatorCategory.findMany({
    orderBy: [{ position: "asc" }, { name: "asc" }],
  });
  if (rows.length > 0) return rows.map((r) => r.name);

  await prisma.creatorCategory.createMany({
    data: CATEGORIAS_INICIALES.map((name, i) => ({ id: newId("cat"), name, position: i })),
    skipDuplicates: true,
  });
  return [...CATEGORIAS_INICIALES];
}

/**
 * Añade una categoría suelta y devuelve el catálogo ya ordenado.
 *
 * Existe aparte del reemplazo completo porque se llama desde la ficha del
 * creador: cuando alguien está dando de alta a un creador de una categoría
 * nueva, mandarlo a Configuración a crearla y volver es perder el formulario
 * a medias. Si ya existe —sin distinguir mayúsculas— no se duplica: se
 * devuelve la que hay.
 */
export async function addCreatorCategory(name: string): Promise<string[]> {
  const limpio = name.trim();
  if (!limpio) return listCreatorCategories();

  // Siembra el catálogo si estaba sin estrenar, para no dejarlo con una sola.
  const actuales = await listCreatorCategories();
  if (actuales.some((c) => c.toLowerCase() === limpio.toLowerCase())) return actuales;

  const ultima = await prisma.creatorCategory.findFirst({
    orderBy: { position: "desc" },
    select: { position: true },
  });

  await prisma.creatorCategory.create({
    data: { id: newId("cat"), name: limpio, position: (ultima?.position ?? -1) + 1 },
  });

  return listCreatorCategories();
}

/**
 * Reemplaza el catálogo entero, en el orden recibido.
 *
 * Borrar una categoría de aquí no toca las fichas que la usaban: `category` es
 * texto en el creador, no una relación. Deja de ofrecerse al elegir, y la ficha
 * vieja sigue enseñando la suya hasta que alguien la cambie a mano.
 */
export async function setCreatorCategories(names: string[]): Promise<string[]> {
  // Sin duplicados y sin distinguir mayúsculas: «Gaming» y «gaming» son una.
  const vistas = new Set<string>();
  const limpias = names
    .map((n) => n.trim())
    .filter((n) => {
      const llave = n.toLowerCase();
      if (!n || vistas.has(llave)) return false;
      vistas.add(llave);
      return true;
    });

  await prisma.$transaction([
    prisma.creatorCategory.deleteMany({}),
    prisma.creatorCategory.createMany({
      data: limpias.map((name, i) => ({ id: newId("cat"), name, position: i })),
    }),
  ]);

  return limpias;
}

/* ---------------- Tipos de pieza ---------------- */

/**
 * El catálogo abierto de tipos de pieza. Vacío de fábrica: los cinco formatos
 * del enum ya cubren lo normal, y sembrarlo con inventos que nadie pidió solo
 * llenaría el desplegable de ruido.
 */
export async function listDeliverableKinds(): Promise<DeliverableKind[]> {
  const rows = await prisma.deliverableKind.findMany({
    orderBy: [{ position: "asc" }, { name: "asc" }],
  });
  return rows.map((r) => ({ id: r.id, name: r.name, baseType: r.baseType }));
}

/**
 * Añade un tipo suelto y devuelve el catálogo entero.
 *
 * Existe aparte del reemplazo completo porque se llama desde el diálogo de
 * contratar: mandar a Configuración a quien está a medio pactar una pieza —y
 * perder el formulario— es la razón por la que nadie crearía un tipo nuevo
 * nunca. Si ya está, sin distinguir mayúsculas, se devuelve el que hay.
 */
export async function addDeliverableKind(
  name: string,
  baseType: DeliverableType,
): Promise<DeliverableKind[]> {
  const limpio = name.trim();
  if (!limpio) return listDeliverableKinds();

  const actuales = await listDeliverableKinds();
  if (actuales.some((k) => k.name.toLowerCase() === limpio.toLowerCase())) return actuales;

  const ultimo = await prisma.deliverableKind.findFirst({
    orderBy: { position: "desc" },
    select: { position: true },
  });

  await prisma.deliverableKind.create({
    data: {
      id: newId("dk"),
      name: limpio,
      baseType,
      position: (ultimo?.position ?? -1) + 1,
    },
  });

  return listDeliverableKinds();
}

/**
 * Reemplaza el catálogo entero, en el orden recibido.
 *
 * Quitar uno de aquí no toca las piezas que lo usaban: `customType` es texto
 * en el entregable, no una relación. Deja de ofrecerse al pactar, y la pieza
 * vieja sigue llamándose como se llamaba.
 */
export async function setDeliverableKinds(
  kinds: { name: string; baseType: DeliverableType }[],
): Promise<DeliverableKind[]> {
  const vistos = new Set<string>();
  const limpios = kinds
    .map((k) => ({ name: k.name.trim(), baseType: k.baseType }))
    .filter((k) => {
      const llave = k.name.toLowerCase();
      if (!k.name || vistos.has(llave)) return false;
      vistos.add(llave);
      return true;
    });

  await prisma.$transaction([
    prisma.deliverableKind.deleteMany({}),
    prisma.deliverableKind.createMany({
      data: limpios.map((k, i) => ({
        id: newId("dk"),
        name: k.name,
        baseType: k.baseType,
        position: i,
      })),
    }),
  ]);

  return listDeliverableKinds();
}

/** Reemplaza los contactos de nombre libre (Discord, Telegram…) del creador. */
export async function setCreatorContactFields(
  creatorId: string,
  fields: Omit<ContactField, "id">[],
): Promise<Creator | null> {
  const existe = await prisma.creator.findUnique({ where: { id: creatorId }, select: { id: true } });
  if (!existe) return null;
  return replaceCreatorLists(creatorId, {
    contactFields: fields.map((f) => ({ id: "", label: f.label, value: f.value })),
  });
}

/** Reemplaza los contactos de nombre libre (Discord, WeChat…) de un cliente. */
export async function setCompanyContactFields(
  companyId: string,
  fields: Omit<ContactField, "id">[],
): Promise<boolean> {
  const existe = await prisma.company.findUnique({ where: { id: companyId }, select: { id: true } });
  if (!existe) return false;

  await prisma.$transaction([
    prisma.companyContactField.deleteMany({ where: { companyId } }),
    prisma.companyContactField.createMany({
      data: fields.map((f, i) => ({
        id: newId("ccf"),
        companyId,
        label: f.label,
        value: f.value,
        position: i,
      })),
    }),
  ]);
  return true;
}

/** Reemplaza las cuentas de cobro del creador. Cifra al escribir. */
export async function setCreatorBankAccounts(
  creatorId: string,
  accounts: Omit<BankingAccount, "id">[],
): Promise<Creator | null> {
  const existe = await prisma.creator.findUnique({ where: { id: creatorId }, select: { id: true } });
  if (!existe) return null;
  return replaceCreatorLists(creatorId, {
    bankAccounts: accounts.map((a) => ({ ...a, id: "" })),
  });
}

/* ---------------- Duplicados ---------------- */

export type PosibleDuplicado = { id: string; name: string; handle: string; motivo: string };

/**
 * Creadores que ya existen y se parecen al que se va a dar de alta.
 *
 * Se miran las señales fuertes —el mismo canal de YouTube, el mismo @ en la
 * ficha o en una de sus redes, el mismo correo— y el nombre exacto como señal
 * débil. Sin esto se daba de alta dos veces al mismo creador, cada uno con su
 * mitad de campañas y de tarifas, y nadie sabía cuál era el bueno.
 */
export async function findCreatorDuplicates(input: {
  channelId?: string;
  handle?: string;
  email?: string;
  name?: string;
  socials?: { platform: SocialPlatform; handle: string }[];
}): Promise<PosibleDuplicado[]> {
  const limpiar = (h: string) => h.trim().replace(/^@/, "").toLowerCase();
  const variantes = (h: string) => {
    const base = limpiar(h);
    return base ? [base, `@${base}`] : [];
  };

  const handles = [input.handle ?? "", ...(input.socials ?? []).map((s) => s.handle)]
    .flatMap(variantes);
  const condiciones: Prisma.CreatorWhereInput[] = [];
  if (input.channelId?.trim()) condiciones.push({ channelId: input.channelId.trim() });
  for (const h of new Set(handles)) {
    condiciones.push({ handle: { equals: h, mode: "insensitive" } });
    condiciones.push({ socials: { some: { handle: { equals: h, mode: "insensitive" } } } });
  }
  if (input.email?.trim()) condiciones.push({ email: { equals: input.email.trim(), mode: "insensitive" } });
  if (input.name?.trim()) condiciones.push({ name: { equals: input.name.trim(), mode: "insensitive" } });
  if (condiciones.length === 0) return [];

  const filas = await prisma.creator.findMany({
    where: { OR: condiciones },
    select: {
      id: true,
      name: true,
      handle: true,
      channelId: true,
      email: true,
      socials: { select: { handle: true } },
    },
    take: 5,
  });

  const buscados = new Set(handles.map(limpiar));
  return filas.map((f) => {
    const motivo =
      input.channelId?.trim() && f.channelId === input.channelId.trim()
        ? "el mismo canal de YouTube"
        : buscados.has(limpiar(f.handle)) || f.socials.some((s) => buscados.has(limpiar(s.handle)))
          ? "el mismo usuario"
          : input.email?.trim() && f.email.toLowerCase() === input.email.trim().toLowerCase()
            ? "el mismo correo"
            : "el mismo nombre";
    return { id: f.id, name: f.name, handle: f.handle, motivo };
  });
}

/* ---------------- Agencia del creador ---------------- */

/**
 * Pone, cambia o quita (con `null`) la agencia que representa al creador.
 *
 * Al quitarla, sus cuentas marcadas como de la agencia se quedan pero dejan de
 * estarlo: borrar datos de pago por desmarcar una casilla sería demasiado
 * fácil de hacer sin querer.
 */
export async function setCreatorAgency(
  creatorId: string,
  agency: CreatorAgency | null,
): Promise<boolean> {
  const existe = await prisma.creator.findUnique({ where: { id: creatorId }, select: { id: true } });
  if (!existe) return false;

  if (!agency) {
    await prisma.$transaction([
      prisma.creatorAgency.deleteMany({ where: { creatorId } }),
      prisma.creatorBankAccount.updateMany({
        where: { creatorId, forAgency: true },
        data: { forAgency: false },
      }),
    ]);
    return true;
  }

  await prisma.creatorAgency.upsert({
    where: { creatorId },
    create: { creatorId, ...agency },
    update: agency,
  });
  return true;
}

/* ---------------- Capturas de estadísticas ---------------- */

export async function addCreatorStatShot(
  creatorId: string,
  input: Omit<CreatorStatShot, "id" | "createdAt">,
): Promise<CreatorStatShot | null> {
  const existe = await prisma.creator.findUnique({ where: { id: creatorId }, select: { id: true } });
  if (!existe) return null;

  const row = await prisma.creatorStatShot.create({
    data: {
      id: newId("st"),
      creatorId,
      url: input.url,
      fileName: input.fileName,
      platform: input.platform,
      accountKey: input.accountKey,
      accountLabel: input.accountLabel,
      caption: input.caption,
      takenAt: input.takenAt ? new Date(input.takenAt) : null,
      uploadedBy: input.uploadedBy,
    },
  });
  return {
    id: row.id,
    url: row.url,
    fileName: row.fileName,
    platform: (row.platform as SocialPlatform | null) ?? null,
    accountKey: row.accountKey,
    accountLabel: row.accountLabel,
    caption: row.caption,
    takenAt: isoOrNull(row.takenAt),
    uploadedBy: row.uploadedBy,
    createdAt: iso(row.createdAt),
  };
}

/** Quita una captura. Devuelve su dirección para borrar el archivo, o null. */
export async function removeCreatorStatShot(creatorId: string, shotId: string): Promise<string | null> {
  const row = await prisma.creatorStatShot.findFirst({
    where: { id: shotId, creatorId },
    select: { url: true },
  });
  if (!row) return null;
  await prisma.creatorStatShot.delete({ where: { id: shotId } });
  return row.url;
}

/* ---------------- Paquetes ---------------- */

/** Crea el paquete si no trae id, o lo reemplaza entero si lo trae. */
export async function saveCreatorPackage(
  creatorId: string,
  pkg: Omit<CreatorPackage, "id"> & { id?: string },
): Promise<CreatorPackage | null> {
  const existe = await prisma.creator.findUnique({ where: { id: creatorId }, select: { id: true } });
  if (!existe) return null;

  const datos = {
    name: pkg.name,
    price: pkg.price,
    items: pkg.items as unknown as Prisma.InputJsonValue,
    notes: pkg.notes,
  };

  if (pkg.id) {
    const { count } = await prisma.creatorPackage.updateMany({
      where: { id: pkg.id, creatorId },
      data: datos,
    });
    if (count === 0) return null;
    const row = await prisma.creatorPackage.findUnique({ where: { id: pkg.id } });
    return row ? toPackage(row) : null;
  }

  const ultimo = await prisma.creatorPackage.count({ where: { creatorId } });
  const row = await prisma.creatorPackage.create({
    data: { id: newId("pq"), creatorId, position: ultimo, ...datos },
  });
  return toPackage(row);
}

export async function removeCreatorPackage(creatorId: string, packageId: string): Promise<boolean> {
  const { count } = await prisma.creatorPackage.deleteMany({ where: { id: packageId, creatorId } });
  return count > 0;
}

/* ---------------- Estado de pago ---------------- */

/**
 * Marca una pieza como pendiente, aprobada o pagada.
 *
 * Deja constancia en la sesión del creador: es la vía por la que se entera de
 * que su dinero salió, sin que nadie tenga que escribirle.
 */
/**
 * Adjunta o quita el comprobante del pago de una pieza.
 *
 * Va aparte de `updateDeliverable` porque no toca dinero: no recalcula nada ni
 * avisa al creador de un cambio de estado que no ha habido.
 */
export async function setDeliverableReceipt(
  campaignId: string,
  deliverableId: string,
  patch: { receiptUrl: string | null; receiptName: string | null },
): Promise<Campaign | null> {
  const { count } = await prisma.deliverable.updateMany({
    where: { id: deliverableId, campaignId },
    data: {
      receiptUrl: patch.receiptUrl,
      receiptName: patch.receiptName,
      receiptUploadedAt: patch.receiptUrl ? new Date() : null,
    },
  });
  if (count === 0) return null;

  const row = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: campaignInclude,
  });
  return row ? toCampaign(row) : null;
}

/**
 * Cambia una pieza ya pactada: lo que es, dónde sale, qué enlace tiene y
 * cuánto dinero mueve.
 *
 * Antes solo dejaba tocar el estado y el precio, y esa era la queja de fondo
 * de media agencia: una pieza nacía en el diálogo de contratar y se quedaba
 * congelada ahí. Sin poder pegarle el enlace de la publicación, la fila decía
 * «Pendiente de publicar» para siempre aunque el video llevara semanas
 * arriba; sin poder corregir el pago al creador, el único arreglo era borrarla
 * y volver a contratarlo, que se lleva por delante su sesión de entrega.
 */
export async function updateDeliverable(
  campaignId: string,
  deliverableId: string,
  patch: {
    status?: Deliverable["status"];
    paymentStatus?: Deliverable["paymentStatus"];
    type?: Deliverable["type"];
    customType?: string;
    platform?: SocialPlatform;
    channelId?: string;
    clientPrice?: number;
    commissionPct?: number | null;
    commissionFixed?: number | null;
    videoUrl?: string | null;
    videoId?: string | null;
    title?: string | null;
    thumbnail?: string | null;
    publishedAt?: string | null;
    durationSeconds?: number | null;
    views?: number | null;
    likes?: number | null;
    comments?: number | null;
  },
): Promise<Campaign | null> {
  const actual = await prisma.deliverable.findFirst({
    where: { id: deliverableId, campaignId },
    include: { campaign: { select: { agencyFee: true } } },
  });
  if (!actual) return null;

  const data: Prisma.DeliverableUpdateManyMutationInput = {};
  if (patch.status !== undefined) data.status = patch.status;
  if (patch.type !== undefined) data.type = patch.type;
  if (patch.customType !== undefined) data.customType = patch.customType;
  if (patch.platform !== undefined) data.platform = patch.platform;
  if (patch.channelId !== undefined) data.channelId = patch.channelId;
  if (patch.clientPrice !== undefined) data.clientPrice = patch.clientPrice;
  if (patch.commissionPct !== undefined) data.commissionPct = patch.commissionPct;
  if (patch.commissionFixed !== undefined) data.commissionFixed = patch.commissionFixed;

  // Datos de la publicación. El enlace se puede vaciar —una pieza que se dio
  // por publicada por error vuelve a no tener video—, así que `null` es un
  // valor y no un «no lo toques»: eso último es `undefined`.
  if (patch.videoUrl !== undefined) data.videoUrl = patch.videoUrl;
  if (patch.videoId !== undefined) data.videoId = patch.videoId;
  if (patch.title !== undefined) data.title = patch.title;
  if (patch.thumbnail !== undefined) data.thumbnail = patch.thumbnail;
  if (patch.publishedAt !== undefined) data.publishedAt = toDate(patch.publishedAt);
  if (patch.durationSeconds !== undefined) data.durationSeconds = patch.durationSeconds;
  if (patch.views !== undefined) {
    data.views = patch.views === null ? null : BigInt(Math.trunc(patch.views));
    data.likes = patch.likes ?? null;
    data.comments = patch.comments ?? null;
    data.metricsUpdatedAt = patch.views === null ? null : new Date();
  }

  if (patch.paymentStatus !== undefined) {
    data.paymentStatus = patch.paymentStatus;
    data.paidAt = patch.paymentStatus === "pagado" ? new Date() : null;
  }

  // Si cambió el dinero, se recalcula lo que le queda al creador.
  if (
    patch.clientPrice !== undefined ||
    patch.commissionPct !== undefined ||
    patch.commissionFixed !== undefined
  ) {
    const cobro = patch.clientPrice ?? num(actual.clientPrice);
    const fija =
      patch.commissionFixed !== undefined
        ? patch.commissionFixed
        : actual.commissionFixed === null
          ? null
          : num(actual.commissionFixed);
    const pct =
      patch.commissionPct !== undefined
        ? patch.commissionPct
        : actual.commissionPct === null
          ? null
          : num(actual.commissionPct);

    const comision =
      fija !== null
        ? Math.min(fija, cobro)
        : cobro * ((pct ?? num(actual.campaign.agencyFee)) / 100);

    data.agreedFee = cobro - comision;
  }

  await prisma.deliverable.updateMany({ where: { id: deliverableId, campaignId }, data });

  // Si la pieza cambió de nombre, su petición en el checklist también. Solo si
  // la petición seguía llamándose como la pieza: un título que la agencia
  // escribió a mano no se pisa.
  if (patch.type !== undefined || patch.platform !== undefined || patch.customType !== undefined) {
    const antes = piezaLabel(actual.platform as SocialPlatform, actual.type, actual.customType);
    const ahora = piezaLabel(
      (patch.platform ?? actual.platform) as SocialPlatform,
      patch.type ?? actual.type,
      patch.customType ?? actual.customType,
    );
    if (antes !== ahora) {
      await prisma.sessionRequirement.updateMany({
        where: { deliverableId, title: antes },
        data: { title: ahora },
      });
    }
  }

  if (patch.paymentStatus !== undefined) {
    await avisarPago(campaignId, actual.creatorId, patch.paymentStatus);
  }

  // Darla por publicada desde la campaña cierra su petición: si no, en la
  // sesión del creador seguía «pendiente» algo que ya estaba hecho.
  if (patch.status === "publicado" && actual.status !== "publicado") {
    await completeRequirementFor(deliverableId, patch.videoUrl ?? actual.videoUrl);
  }

  const row = await prisma.campaign.findUnique({
    where: { id: campaignId },
    include: campaignInclude,
  });
  return row ? toCampaign(row) : null;
}

export async function removeDeliverable(
  campaignId: string,
  deliverableId: string,
): Promise<boolean> {
  const { count } = await prisma.deliverable.deleteMany({
    where: { id: deliverableId, campaignId },
  });
  if (count === 0) return false;

  // La petición de esa pieza se va con ella mientras siga sin entregar. Si ya
  // hubo entrega se deja, suelta: es trabajo que el creador mandó, y borrarlo
  // por quitar la pieza de la campaña sería perderlo.
  await prisma.sessionRequirement.deleteMany({ where: { deliverableId, status: "pendiente" } });
  await prisma.sessionRequirement.updateMany({
    where: { deliverableId },
    data: { deliverableId: null },
  });
  return true;
}

/* ---------------- Sesión maestra ---------------- */

type MasterRequirementRow = Prisma.CampaignRequirementGetPayload<object>;
type MasterMaterialRow = Prisma.CampaignMaterialGetPayload<object>;

function toMasterRequirement(row: MasterRequirementRow): CampaignRequirement {
  return {
    id: row.id,
    campaignId: row.campaignId,
    kind: row.kind,
    title: row.title,
    instructions: row.instructions,
    steps: row.steps,
    required: row.required,
    dueDate: isoOrNull(row.dueDate),
    position: row.position,
    createdAt: iso(row.createdAt),
  };
}

function toMasterMaterial(row: MasterMaterialRow): CampaignMaterial {
  return {
    id: row.id,
    campaignId: row.campaignId,
    kind: row.kind,
    title: row.title,
    url: row.url,
    notes: row.notes,
    fileName: row.fileName,
    fileSize: row.fileSize,
    contentType: row.contentType,
    authorLabel: row.authorLabel,
    createdAt: iso(row.createdAt),
  };
}

/** Lo que se mandó a todas las sesiones de una campaña. */
export async function getCampaignMaster(
  campaignId: string,
): Promise<{ requirements: CampaignRequirement[]; materials: CampaignMaterial[] }> {
  const [requirements, materials] = await Promise.all([
    prisma.campaignRequirement.findMany({
      where: { campaignId },
      orderBy: { position: "asc" },
    }),
    prisma.campaignMaterial.findMany({
      where: { campaignId },
      orderBy: { createdAt: "desc" },
    }),
  ]);
  return {
    requirements: requirements.map(toMasterRequirement),
    materials: materials.map(toMasterMaterial),
  };
}

/**
 * Copia a una sesión lo común de su campaña que todavía no tenga.
 *
 * Se compara por `masterId` y no por título: si la agencia borró la copia en
 * una sesión concreta —una excepción para un creador—, volver a sincronizar no
 * tiene que resucitarla… salvo que no la tuviera nunca. Por eso solo se llama
 * al abrir la sesión, no cada vez que se mira. Devuelve cuántas copió.
 */
export async function syncMasterToSession(sessionId: string, campaignId: string): Promise<number> {
  const [peticiones, materiales, yaPeticiones, yaMateriales, ultimo] = await Promise.all([
    prisma.campaignRequirement.findMany({ where: { campaignId }, orderBy: { position: "asc" } }),
    prisma.campaignMaterial.findMany({ where: { campaignId }, orderBy: { createdAt: "asc" } }),
    prisma.sessionRequirement.findMany({
      where: { sessionId, masterId: { not: null } },
      select: { masterId: true },
    }),
    prisma.sessionItem.findMany({
      where: { sessionId, masterId: { not: null } },
      select: { masterId: true },
    }),
    prisma.sessionRequirement.findFirst({
      where: { sessionId },
      orderBy: { position: "desc" },
      select: { position: true },
    }),
  ]);

  const tiene = new Set(yaPeticiones.map((r) => r.masterId));
  const tieneMaterial = new Set(yaMateriales.map((i) => i.masterId));
  const faltan = peticiones.filter((p) => !tiene.has(p.id));
  const faltanMateriales = materiales.filter((m) => !tieneMaterial.has(m.id));
  const desde = (ultimo?.position ?? -1) + 1;

  if (faltan.length > 0) {
    await prisma.sessionRequirement.createMany({
      data: faltan.map((p, i) => ({
        id: newId("rq"),
        sessionId,
        masterId: p.id,
        kind: p.kind,
        title: p.title,
        instructions: p.instructions,
        steps: p.steps,
        required: p.required,
        dueDate: p.dueDate,
        position: desde + i,
      })),
    });
  }

  if (faltanMateriales.length > 0) {
    await prisma.sessionItem.createMany({
      data: faltanMateriales.map((m) => ({
        id: newId("it"),
        sessionId,
        masterId: m.id,
        kind: m.kind,
        title: m.title,
        url: m.url,
        notes: m.notes,
        fileName: m.fileName,
        fileSize: m.fileSize,
        contentType: m.contentType,
        authorRole: null,
        authorLabel: m.authorLabel,
      })),
    });
  }

  return faltan.length + faltanMateriales.length;
}

/** Sesiones de una campaña, para repartir lo común entre ellas. */
async function sesionesDeCampana(campaignId: string): Promise<{ id: string }[]> {
  return prisma.collabSession.findMany({ where: { campaignId }, select: { id: true } });
}

/**
 * Crea una petición común y la copia a cada sesión de la campaña.
 *
 * Todo en una transacción: una petición común que llegó a medias —a tres
 * creadores de cinco— es peor que ninguna, porque nadie sabría a quién le
 * falta.
 */
export async function addCampaignRequirement(
  campaignId: string,
  input: {
    kind: SessionItemKind;
    title: string;
    instructions?: string;
    steps?: string[];
    required?: boolean;
    dueDate?: string | null;
  },
): Promise<CampaignRequirement | null> {
  const existe = await prisma.campaign.findUnique({ where: { id: campaignId }, select: { id: true } });
  if (!existe) return null;

  const sesiones = await sesionesDeCampana(campaignId);
  const ultimas = await prisma.sessionRequirement.groupBy({
    by: ["sessionId"],
    where: { sessionId: { in: sesiones.map((s) => s.id) } },
    _max: { position: true },
  });
  const posicion = new Map(ultimas.map((u) => [u.sessionId, (u._max.position ?? -1) + 1]));
  const ultimaComun = await prisma.campaignRequirement.findFirst({
    where: { campaignId },
    orderBy: { position: "desc" },
    select: { position: true },
  });

  const id = newId("cr");
  const datos = {
    kind: input.kind,
    title: input.title,
    instructions: input.instructions ?? "",
    steps: input.steps ?? [],
    required: input.required ?? true,
    dueDate: toDate(input.dueDate ?? null),
  };

  const [row] = await prisma.$transaction([
    prisma.campaignRequirement.create({
      data: { id, campaignId, ...datos, position: (ultimaComun?.position ?? -1) + 1 },
    }),
    prisma.sessionRequirement.createMany({
      data: sesiones.map((s) => ({
        id: newId("rq"),
        sessionId: s.id,
        masterId: id,
        ...datos,
        position: posicion.get(s.id) ?? 0,
      })),
    }),
  ]);

  return toMasterRequirement(row);
}

/** Cambia el enunciado de una petición común, en todas sus copias a la vez. */
export async function updateCampaignRequirement(
  campaignId: string,
  masterId: string,
  patch: Partial<{
    title: string;
    instructions: string;
    steps: string[];
    required: boolean;
    dueDate: string | null;
  }>,
): Promise<boolean> {
  const { dueDate, ...resto } = patch;
  const data = dueDate === undefined ? resto : { ...resto, dueDate: toDate(dueDate) };

  const [original] = await prisma.$transaction([
    prisma.campaignRequirement.updateMany({ where: { id: masterId, campaignId }, data }),
    // Solo el enunciado: la entrega y la revisión de cada copia no se tocan.
    prisma.sessionRequirement.updateMany({ where: { masterId }, data }),
  ]);
  return original.count > 0;
}

/** Borra una petición común. Sus copias caen en cascada. */
export async function removeCampaignRequirement(
  campaignId: string,
  masterId: string,
): Promise<boolean> {
  const { count } = await prisma.campaignRequirement.deleteMany({
    where: { id: masterId, campaignId },
  });
  return count > 0;
}

/** Comparte material con todas las sesiones de la campaña. */
export async function addCampaignMaterial(
  campaignId: string,
  input: {
    kind: SessionItemKind;
    title: string;
    url?: string | null;
    notes?: string;
    fileName?: string | null;
    fileSize?: number | null;
    contentType?: string | null;
    authorLabel: string;
  },
): Promise<CampaignMaterial | null> {
  const existe = await prisma.campaign.findUnique({ where: { id: campaignId }, select: { id: true } });
  if (!existe) return null;

  const sesiones = await sesionesDeCampana(campaignId);
  const id = newId("cm");
  const datos = {
    kind: input.kind,
    title: input.title,
    url: input.url || null,
    notes: input.notes ?? "",
    fileName: input.fileName ?? null,
    fileSize: input.fileSize ?? null,
    contentType: input.contentType ?? null,
    authorLabel: input.authorLabel,
  };

  const [row] = await prisma.$transaction([
    prisma.campaignMaterial.create({ data: { id, campaignId, ...datos } }),
    prisma.sessionItem.createMany({
      data: sesiones.map((s) => ({
        id: newId("it"),
        sessionId: s.id,
        masterId: id,
        authorRole: null,
        ...datos,
      })),
    }),
  ]);

  return toMasterMaterial(row);
}

/** Retira material común de todas las sesiones. Las copias caen en cascada. */
export async function removeCampaignMaterial(
  campaignId: string,
  masterId: string,
): Promise<boolean> {
  const { count } = await prisma.campaignMaterial.deleteMany({
    where: { id: masterId, campaignId },
  });
  return count > 0;
}

/**
 * La sesión de un creador en una campaña; la abre si no la tiene.
 *
 * En una campaña cada creador tiene exactamente una sesión, y existe desde que
 * tiene alguna pieza. Antes solo la abría «contratar»: una pieza añadida
 * pegando un video ya publicado dejaba al creador en la campaña sin sesión, y
 * había que crearla a mano desde otra pantalla.
 */
export async function ensureCreatorSession(
  campaignId: string,
  creatorId: string,
): Promise<string | null> {
  const existente = await prisma.collabSession.findFirst({
    where: { campaignId, creatorId },
    select: { id: true },
  });
  if (existente) return existente.id;

  const [campana, creador] = await Promise.all([
    prisma.campaign.findUnique({ where: { id: campaignId }, select: { name: true } }),
    prisma.creator.findUnique({ where: { id: creatorId }, select: { name: true } }),
  ]);
  if (!campana || !creador) return null;

  const nueva = await createCollabSession({
    name: `${campana.name} · ${creador.name}`,
    campaignId,
    creatorId,
    accesses: [{ role: "creador", label: creador.name, canUpload: false }],
  });
  return nueva.id;
}

/* ---------------- Pagos por creador ---------------- */

/**
 * Cambia el pago de varias piezas de un creador a la vez.
 *
 * El pago se lleva por creador y no por pieza: una transferencia paga todo lo
 * que se le debía en la campaña, con un solo comprobante. Hacerlo pieza a
 * pieza obligaba a subir el mismo archivo cinco veces. Solo toca piezas de ese
 * creador en esa campaña, aunque lleguen otros identificadores.
 *
 * Devuelve cuántas cambió. Avisa al creador una sola vez, no una por pieza.
 */
export async function setCreatorPayment(
  campaignId: string,
  creatorId: string,
  deliverableIds: string[],
  cambio: {
    receipt?: { receiptUrl: string; receiptName: string };
    paymentStatus?: Deliverable["paymentStatus"];
  },
): Promise<number> {
  const where = { campaignId, creatorId, id: { in: deliverableIds }, status: { not: "cancelado" as const } };
  let cambiadas = 0;

  if (cambio.receipt) {
    const { count } = await prisma.deliverable.updateMany({
      where,
      data: {
        receiptUrl: cambio.receipt.receiptUrl,
        receiptName: cambio.receipt.receiptName,
        receiptUploadedAt: new Date(),
      },
    });
    cambiadas = count;

    // El comprobante es la prueba de que el dinero salió: lo que ya estaba
    // aprobado pasa a pagado en el mismo gesto, y el creador recibe el aviso.
    const { count: pagadas } = await prisma.deliverable.updateMany({
      where: { ...where, paymentStatus: "aprobado" },
      data: { paymentStatus: "pagado", paidAt: new Date() },
    });
    if (pagadas > 0) await avisarPago(campaignId, creatorId, "pagado");
  }

  if (cambio.paymentStatus) {
    const { count } = await prisma.deliverable.updateMany({
      where,
      data: {
        paymentStatus: cambio.paymentStatus,
        paidAt: cambio.paymentStatus === "pagado" ? new Date() : null,
      },
    });
    cambiadas = count;
    if (count > 0) await avisarPago(campaignId, creatorId, cambio.paymentStatus);
  }

  return cambiadas;
}

/* ---------------- Cobros al cliente ---------------- */

export async function addCampaignPayment(
  campaignId: string,
  input: {
    amount: number;
    paidAt: string;
    notes?: string;
    receiptUrl?: string | null;
    receiptName?: string | null;
    createdByName: string;
  },
): Promise<boolean> {
  const existe = await prisma.campaign.findUnique({ where: { id: campaignId }, select: { id: true } });
  if (!existe) return false;

  await prisma.campaignPayment.create({
    data: {
      id: newId("cob"),
      campaignId,
      amount: input.amount,
      paidAt: toDate(input.paidAt) ?? new Date(),
      notes: input.notes ?? "",
      receiptUrl: input.receiptUrl ?? null,
      receiptName: input.receiptName ?? null,
      createdByName: input.createdByName,
    },
  });
  return true;
}

export async function removeCampaignPayment(campaignId: string, paymentId: string): Promise<boolean> {
  const { count } = await prisma.campaignPayment.deleteMany({
    where: { id: paymentId, campaignId },
  });
  return count > 0;
}

/** Deja constancia del pago en la sesión del creador, para que se entere él. */
async function avisarPago(
  campaignId: string,
  creatorId: string,
  paymentStatus: Deliverable["paymentStatus"],
): Promise<void> {
  const sesion = await prisma.collabSession.findFirst({
    where: { campaignId, creatorId },
    select: { id: true },
  });
  if (!sesion) return;

  const texto = {
    pendiente: "vuelve a estar pendiente",
    aprobado: "quedó aprobado",
    pagado: "ya salió",
  };

  await logSessionEvent(sesion.id, {
    kind: "pago",
    message: `El pago ${texto[paymentStatus]}`,
    actorLabel: "Agencia",
    unreadAgency: false,
    unreadCreator: true,
  });
}

/* ---------------- Acceso al portal ---------------- */

/**
 * Huella de la llave vigente de un acceso. Cambia al reiniciarlo, y así la
 * cookie de dispositivo —que se entrega con la huella de su momento— deja de
 * abrir la sesión con el enlace viejo sin tener que guardar nada más.
 */
function huellaLlave(codeEnc: string): string {
  return createHash("sha256").update(codeEnc).digest("hex").slice(0, 24);
}

export type PortalAccess = {
  id: string;
  sessionId: string;
  role: PortalRole;
  label: string;
  canUpload: boolean;
  /** Huella de la llave vigente; ver `huellaLlave`. */
  llave: string;
  hasPin: boolean;
  pinHash: string | null;
  lockedUntil: Date | null;
  failedAttempts: number;
};

export async function getPortalAccess(accessId: string): Promise<PortalAccess | null> {
  const row = await prisma.sessionAccess.findUnique({
    where: { id: accessId },
    include: { session: { select: { status: true } } },
  });
  if (!row || row.revoked || row.session.status === "cerrada") return null;

  return {
    id: row.id,
    sessionId: row.sessionId,
    role: row.role,
    label: row.label,
    canUpload: row.canUpload,
    llave: huellaLlave(row.codeEnc),
    hasPin: Boolean(row.pinHash),
    pinHash: row.pinHash,
    lockedUntil: row.lockedUntil,
    failedAttempts: row.failedAttempts,
  };
}

/** Anota la entrada al portal; la sesión enseña «Última entrada» con esto. */
export async function markAccessSeen(accessId: string): Promise<void> {
  await prisma.sessionAccess.update({ where: { id: accessId }, data: { lastSeenAt: new Date() } });
}

/* ---------------- Peticiones de la sesión ---------------- */

/**
 * Siembra el checklist de una sesión con las piezas pactadas en la campaña.
 *
 * Cada entregable del creador nace como una petición atada a él, así que lo
 * que se le encargó y lo que se le pide entregar son lo mismo y no dos listas
 * que alguien tiene que mantener a mano. Al aprobar la entrega, el entregable
 * se rellena solo.
 */
export async function seedRequirementsFromCampaign(
  sessionId: string,
  campaignId: string,
  creatorId: string,
  /**
   * Solo estas piezas. Al añadir una pieza se siembra la suya y nada más: si
   * se miraran todas, volvería la petición de otra pieza que el equipo borró
   * a propósito.
   */
  soloPiezas?: string[],
): Promise<number> {
  const piezas = await prisma.deliverable.findMany({
    where: { campaignId, creatorId, ...(soloPiezas ? { id: { in: soloPiezas } } : {}) },
    orderBy: { createdAt: "asc" },
    select: { id: true, type: true, platform: true, customType: true },
  });
  if (piezas.length === 0) return 0;

  // Se puede llamar más de una vez: las campañas de antes de esto no tienen
  // checklist, y traerlo dos veces duplicaría las peticiones. Solo entran las
  // piezas que todavía no tienen la suya.
  const yaAtadas = await prisma.sessionRequirement.findMany({
    where: { sessionId, deliverableId: { in: piezas.map((p) => p.id) } },
    select: { deliverableId: true },
  });
  const atadas = new Set(yaAtadas.map((r) => r.deliverableId));
  const nuevas = piezas.filter((p) => !atadas.has(p.id));
  if (nuevas.length === 0) return 0;

  const ultimo = await prisma.sessionRequirement.findFirst({
    where: { sessionId },
    orderBy: { position: "desc" },
    select: { position: true },
  });
  const desde = (ultimo?.position ?? -1) + 1;

  // Dos piezas iguales —dos videos de TikTok— no pueden llamarse igual en el
  // checklist: el creador no sabría a cuál pegarle cada enlace. La segunda
  // sale como «Video 2», contando también las que ya estaban en la sesión.
  const titulos = (
    await prisma.sessionRequirement.findMany({ where: { sessionId }, select: { title: true } })
  ).map((r) => r.title);
  const usados = new Set(titulos.map((t) => t.toLowerCase()));
  const nombrar = (base: string) => {
    let titulo = base;
    for (let n = 2; usados.has(titulo.toLowerCase()); n++) titulo = `${base} ${n}`;
    usados.add(titulo.toLowerCase());
    return titulo;
  };

  await prisma.sessionRequirement.createMany({
    data: nuevas.map((p, i) => ({
      id: newId("rq"),
      sessionId,
      deliverableId: p.id,
      kind: "entregable" as const,
      // Se nombra como se llama en su red: «Mención dentro de un video», no
      // «integracion», que no le dice nada a quien lo lee en el portal. Si la
      // pieza tiene nombre propio, ese gana.
      title: nombrar(piezaLabel(p.platform as SocialPlatform, p.type, p.customType)),
      instructions: "Pega el enlace cuando esté publicado.",
      steps: [],
      required: true,
      position: desde + i,
    })),
  });

  return nuevas.length;
}

export async function addRequirement(
  sessionId: string,
  input: {
    kind: SessionItemKind;
    title: string;
    instructions?: string;
    steps?: string[];
    required?: boolean;
    dueDate?: string | null;
    deliverableId?: string | null;
  },
): Promise<CollabSession | null> {
  const existe = await prisma.collabSession.findUnique({
    where: { id: sessionId },
    select: { id: true },
  });
  if (!existe) return null;

  const ultimo = await prisma.sessionRequirement.findFirst({
    where: { sessionId },
    orderBy: { position: "desc" },
    select: { position: true },
  });

  await prisma.sessionRequirement.create({
    data: {
      id: newId("rq"),
      sessionId,
      kind: input.kind,
      title: input.title,
      instructions: input.instructions ?? "",
      steps: input.steps ?? [],
      required: input.required ?? true,
      dueDate: toDate(input.dueDate ?? null),
      deliverableId: input.deliverableId ?? null,
      position: (ultimo?.position ?? -1) + 1,
    },
  });

  return getCollabSession(sessionId);
}

export async function updateRequirement(
  sessionId: string,
  requirementId: string,
  patch: Partial<{
    kind: SessionItemKind;
    title: string;
    instructions: string;
    steps: string[];
    required: boolean;
    position: number;
    dueDate: string | null;
  }>,
): Promise<CollabSession | null> {
  const { dueDate, ...resto } = patch;
  const { count } = await prisma.sessionRequirement.updateMany({
    where: { id: requirementId, sessionId },
    // La fecha llega como texto y se puede vaciar: `undefined` es no tocarla,
    // `null` es quitarla.
    data: dueDate === undefined ? resto : { ...resto, dueDate: toDate(dueDate) },
  });
  if (count === 0) return null;
  return getCollabSession(sessionId);
}

/**
 * Pone las peticiones de una sesión en el orden dado, que es el que ve el
 * creador en su portal.
 *
 * Los ids que no son de la sesión se ignoran, y los de la sesión que no
 * vienen se quedan al final en su orden de antes: si alguien añadió una
 * petición mientras otro arrastraba, no se pierde ni se cuela en otra sesión.
 */
export async function reorderRequirements(sessionId: string, ids: string[]): Promise<boolean> {
  const actuales = await prisma.sessionRequirement.findMany({
    where: { sessionId },
    orderBy: { position: "asc" },
    select: { id: true },
  });
  if (actuales.length === 0) return false;

  const suyos = new Set(actuales.map((r) => r.id));
  const pedidos = ids.filter((id, i) => suyos.has(id) && ids.indexOf(id) === i);
  const resto = actuales.map((r) => r.id).filter((id) => !pedidos.includes(id));

  await prisma.$transaction(
    [...pedidos, ...resto].map((id, position) =>
      prisma.sessionRequirement.update({ where: { id }, data: { position } }),
    ),
  );
  return true;
}

export async function removeRequirement(
  sessionId: string,
  requirementId: string,
): Promise<boolean> {
  const { count } = await prisma.sessionRequirement.deleteMany({
    where: { id: requirementId, sessionId },
  });
  return count > 0;
}

/** El creador entrega: pasa a «enviado» y queda pendiente de revisión. */
/** A qué pieza de la campaña apunta esta petición, si apunta a alguna. */
export async function requirementDeliverableId(
  sessionId: string,
  requirementId: string,
): Promise<string | null> {
  const req = await prisma.sessionRequirement.findFirst({
    where: { id: requirementId, sessionId },
    select: { deliverableId: true },
  });
  return req?.deliverableId ?? null;
}

/**
 * Vuelca en la pieza de la campaña lo que el creador acaba de entregar.
 *
 * La fila deja de decir «Pendiente de publicar» y pasa a ser el video: es el
 * momento en que la campaña se entera de que el trabajo llegó, sin que nadie
 * copie el enlace a mano.
 *
 * Queda en `en_revision` y no en `publicado` a propósito: entregarlo lo dice
 * el creador, darlo por bueno lo dice la agencia, y son dos cosas distintas.
 * Al aprobar la petición pasa a publicado.
 *
 * Los datos del video llegan ya resueltos desde la ruta: `lib/youtube` importa
 * de aquí, así que pedirlos en este archivo cerraría un ciclo de importación.
 */
export async function applyDeliveryToDeliverable(
  deliverableId: string,
  entrega: {
    url: string;
    videoId?: string | null;
    title?: string | null;
    thumbnail?: string | null;
    publishedAt?: string | null;
    durationSeconds?: number | null;
    views?: number | null;
    likes?: number | null;
    comments?: number | null;
  },
): Promise<void> {
  const tieneMetricas = entrega.views !== null && entrega.views !== undefined;

  await prisma.deliverable.updateMany({
    where: { id: deliverableId },
    data: {
      status: "en_revision",
      videoUrl: entrega.url,
      // Lo que no se pudo leer se deja como estaba: sin clave de YouTube, o
      // con un enlace que no es de YouTube, al menos queda el enlace.
      ...(entrega.videoId ? { videoId: entrega.videoId } : {}),
      ...(entrega.title ? { title: entrega.title } : {}),
      ...(entrega.thumbnail ? { thumbnail: entrega.thumbnail } : {}),
      ...(entrega.publishedAt ? { publishedAt: new Date(entrega.publishedAt) } : {}),
      ...(entrega.durationSeconds ? { durationSeconds: entrega.durationSeconds } : {}),
      ...(tieneMetricas
        ? {
            views: BigInt(Math.trunc(entrega.views!)),
            likes: entrega.likes ?? null,
            comments: entrega.comments ?? null,
            metricsUpdatedAt: new Date(),
          }
        : {}),
    },
  });
}

export async function submitRequirement(
  sessionId: string,
  requirementId: string,
  input: { url: string; notes?: string; actorLabel: string },
): Promise<CollabSession | null> {
  const { count } = await prisma.sessionRequirement.updateMany({
    where: { id: requirementId, sessionId },
    data: {
      url: input.url,
      notes: input.notes ?? "",
      status: "enviado",
      submittedAt: new Date(),
      reviewedAt: null,
      reviewNotes: "",
    },
  });
  if (count === 0) return null;

  const req = await prisma.sessionRequirement.findUnique({
    where: { id: requirementId },
    select: { title: true },
  });
  await logSessionEvent(sessionId, {
    kind: "entrega",
    message: `Entregó «${req?.title ?? "una petición"}»`,
    actorLabel: input.actorLabel,
    unreadAgency: true,
    unreadCreator: false,
  });

  return getCollabSession(sessionId);
}

/** La agencia revisa: aprueba o pide cambios. */
/**
 * Pone una petición a mano en «pendiente» o «en revisión».
 *
 * Aprobar y pedir cambios tienen su propio camino (`reviewRequirement`), que
 * avisa al creador. Esto es para corregir: algo que se aprobó por error, o
 * una entrega que llegó por otro lado y hay que dejar en revisión.
 *
 * Volver a pendiente devuelve también la pieza pactada a pendiente, igual
 * que pedir cambios, salvo que ya esté pagada: eso no se deshace desde aquí.
 */
export async function setRequirementStatus(
  sessionId: string,
  requirementId: string,
  status: "pendiente" | "enviado",
): Promise<CollabSession | null> {
  const { count } = await prisma.sessionRequirement.updateMany({
    where: { id: requirementId, sessionId },
    data:
      status === "pendiente"
        ? { status, reviewedAt: null, reviewNotes: "" }
        : { status, reviewedAt: null, submittedAt: new Date() },
  });
  if (count === 0) return null;

  if (status === "pendiente") {
    const req = await prisma.sessionRequirement.findUnique({
      where: { id: requirementId },
      select: { deliverableId: true },
    });
    if (req?.deliverableId) {
      await prisma.deliverable.updateMany({
        where: { id: req.deliverableId, status: "publicado", paymentStatus: { not: "pagado" } },
        data: { status: "pendiente" },
      });
    }
  }
  return getCollabSession(sessionId);
}

export async function reviewRequirement(
  sessionId: string,
  requirementId: string,
  input: { aprobado: boolean; reviewNotes?: string; actorLabel: string },
): Promise<CollabSession | null> {
  const estado = input.aprobado ? "aprobado" : "cambios";

  const { count } = await prisma.sessionRequirement.updateMany({
    where: { id: requirementId, sessionId },
    data: { status: estado, reviewedAt: new Date(), reviewNotes: input.reviewNotes ?? "" },
  });
  if (count === 0) return null;

  const req = await prisma.sessionRequirement.findUnique({
    where: { id: requirementId },
    select: { title: true, url: true, deliverableId: true },
  });

  // La pieza ya se rellenó cuando el creador entregó; aquí solo se confirma.
  // Pedir cambios la devuelve a pendiente: dar por publicado algo que se
  // rechazó es lo que hacía que la campaña mintiera en la otra dirección.
  if (req?.deliverableId) {
    await prisma.deliverable.updateMany({
      where: { id: req.deliverableId },
      data: { status: input.aprobado ? "publicado" : "pendiente" },
    });
  }
  await logSessionEvent(sessionId, {
    kind: input.aprobado ? "aprobacion" : "cambios",
    message: input.aprobado
      ? `Aprobó «${req?.title ?? "una petición"}»`
      : `Pidió cambios en «${req?.title ?? "una petición"}»`,
    actorLabel: input.actorLabel,
    unreadAgency: false,
    unreadCreator: true,
  });

  return getCollabSession(sessionId);
}

/* ---------------- Novedades de la sesión ---------------- */

export async function logSessionEvent(
  sessionId: string,
  input: {
    kind: SessionEventKind;
    message: string;
    actorLabel: string;
    unreadAgency?: boolean;
    unreadCreator?: boolean;
  },
): Promise<void> {
  await prisma.sessionEvent.create({
    data: {
      sessionId,
      kind: input.kind,
      message: input.message,
      actorLabel: input.actorLabel,
      unreadAgency: input.unreadAgency ?? true,
      unreadCreator: input.unreadCreator ?? true,
    },
  });

  // Lo que hace el creador le llega al equipo como aviso, con push.
  if (input.unreadAgency ?? true) await notifySessionTeam(sessionId, input.message);
}

export async function markEventsRead(sessionId: string, lado: "agencia" | "creador"): Promise<void> {
  await prisma.sessionEvent.updateMany({
    where: { sessionId },
    data: lado === "agencia" ? { unreadAgency: false } : { unreadCreator: false },
  });
}

/* ---------------- Tarifas por red social ---------------- */

/**
 * Reemplaza el tarifario completo del creador.
 *
 * La ficha edita todas las tarifas de una vez, así que se borra y se vuelve a
 * escribir: si se fuera haciendo `upsert` fila a fila, quitar una tarifa en la
 * pantalla no la borraría de la base y volvería a aparecer al recargar.
 *
 * Las de importe cero no se guardan: equivalen a no tener tarifa y hacen que
 * `rateFor` caiga en la de respaldo.
 */
export async function setCreatorRates(
  creatorId: string,
  rates: Omit<CreatorRate, "id">[],
): Promise<Creator | null> {
  const existe = await prisma.creator.findUnique({ where: { id: creatorId }, select: { id: true } });
  if (!existe) return null;

  await prisma.$transaction(async (tx) => {
    await tx.creatorRate.deleteMany({ where: { creatorId } });
    for (const r of rates) {
      if (r.amount <= 0) continue;
      await tx.creatorRate.create({
        data: {
          id: newId("rt"),
          creatorId,
          platform: r.platform,
          type: r.type,
          amount: r.amount,
          clientAmount: r.clientAmount && r.clientAmount > 0 ? r.clientAmount : null,
          channelId: r.channelId ?? "",
        },
      });
    }
  });

  const row = await prisma.creator.findUnique({
    where: { id: creatorId },
    include: creatorInclude,
  });
  return row ? toCreator(row) : null;
}

/* ---------------- Avisos del desarrollador ---------------- */

function toAnnouncement(row: Prisma.AnnouncementGetPayload<object>): Announcement {
  return {
    id: row.id,
    message: row.message,
    tone: row.tone,
    active: row.active,
    roleIds: row.roleIds,
    dismissible: row.dismissible,
    createdAt: iso(row.createdAt),
  };
}

export async function listAnnouncements(): Promise<Announcement[]> {
  const rows = await prisma.announcement.findMany({ orderBy: { createdAt: "desc" } });
  return rows.map(toAnnouncement);
}

/** Los que le tocan a un rol concreto. Vacío en `roleIds` = para todos. */
export async function activeAnnouncementsFor(roleId: string): Promise<Announcement[]> {
  const rows = await prisma.announcement.findMany({
    where: { active: true },
    orderBy: { createdAt: "desc" },
  });
  return rows
    .map(toAnnouncement)
    .filter((a) => !a.roleIds.length || a.roleIds.includes(roleId));
}

export async function createAnnouncement(input: {
  message: string;
  tone?: Announcement["tone"];
  roleIds?: string[];
  dismissible?: boolean;
}): Promise<Announcement> {
  const row = await prisma.announcement.create({
    data: {
      id: newId("av"),
      message: input.message,
      tone: input.tone ?? "info",
      roleIds: input.roleIds ?? [],
      dismissible: input.dismissible ?? true,
    },
  });
  return toAnnouncement(row);
}

export async function updateAnnouncement(
  id: string,
  patch: {
    message?: string;
    tone?: Announcement["tone"];
    active?: boolean;
    roleIds?: string[];
    dismissible?: boolean;
  },
): Promise<Announcement | null> {
  const existe = await prisma.announcement.findUnique({ where: { id }, select: { id: true } });
  if (!existe) return null;
  const row = await prisma.announcement.update({ where: { id }, data: patch });
  return toAnnouncement(row);
}

export async function deleteAnnouncement(id: string): Promise<boolean> {
  const { count } = await prisma.announcement.deleteMany({ where: { id } });
  return count > 0;
}

/* ---------------- Notas y documentos ---------------- */

const folderInclude = {
  _count: { select: { docs: true } },
} satisfies Prisma.FolderInclude;

function toFolder(row: Prisma.FolderGetPayload<{ include: typeof folderInclude }>): Folder {
  return {
    id: row.id,
    name: row.name,
    icon: row.icon,
    color: row.color,
    parentId: row.parentId,
    position: row.position,
    docCount: row._count.docs,
    createdAt: iso(row.createdAt),
  };
}

const docInclude = { links: true } satisfies Prisma.DocInclude;
type DocRow = Prisma.DocGetPayload<{ include: typeof docInclude }>;

function toDoc(row: DocRow): Doc {
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    plainText: row.plainText,
    excerpt: row.excerpt,
    icon: row.icon,
    folderId: row.folderId,
    createdById: row.createdById,
    updatedById: row.updatedById,
    archived: row.archived,
    pinned: row.pinned,
    links: row.links.map((l) => ({
      id: l.id,
      campaignId: l.campaignId,
      creatorId: l.creatorId,
      companyId: l.companyId,
    })),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function toSummary(row: DocRow): DocSummary {
  const { content, plainText, ...resto } = toDoc(row);
  void content;
  void plainText;
  return resto;
}

export async function listFolders(): Promise<Folder[]> {
  const rows = await prisma.folder.findMany({
    include: folderInclude,
    orderBy: [{ position: "asc" }, { createdAt: "asc" }],
  });
  return rows.map(toFolder);
}

export async function createFolder(input: {
  name: string;
  parentId?: string | null;
  icon?: string;
  color?: string;
}): Promise<Folder> {
  const ultimo = await prisma.folder.findFirst({
    where: { parentId: input.parentId ?? null },
    orderBy: { position: "desc" },
    select: { position: true },
  });

  const row = await prisma.folder.create({
    data: {
      id: newId("fo"),
      name: input.name,
      parentId: input.parentId ?? null,
      icon: input.icon ?? "folder",
      color: input.color ?? "#4f7cff",
      position: (ultimo?.position ?? -1) + 1,
    },
    include: folderInclude,
  });
  return toFolder(row);
}

export async function updateFolder(
  id: string,
  patch: Partial<Pick<Folder, "name" | "icon" | "color" | "parentId" | "position">>,
): Promise<Folder | null> {
  const existe = await prisma.folder.findUnique({ where: { id }, select: { id: true } });
  if (!existe) return null;

  // Una carpeta dentro de sí misma dejaría el árbol en un bucle infinito.
  if (patch.parentId === id) return null;

  const row = await prisma.folder.update({
    where: { id },
    data: patch,
    include: folderInclude,
  });
  return toFolder(row);
}

/** Borra la carpeta y sus hijas; las notas se quedan sueltas, no se pierden. */
export async function removeFolder(id: string): Promise<boolean> {
  const { count } = await prisma.folder.deleteMany({ where: { id } });
  return count > 0;
}

export async function listDocs(filtro?: {
  folderId?: string | null;
  archived?: boolean;
  campaignId?: string;
  creatorId?: string;
  companyId?: string;
}): Promise<DocSummary[]> {
  const enlace = filtro?.campaignId
    ? { links: { some: { campaignId: filtro.campaignId } } }
    : filtro?.creatorId
      ? { links: { some: { creatorId: filtro.creatorId } } }
      : filtro?.companyId
        ? { links: { some: { companyId: filtro.companyId } } }
        : {};

  const rows = await prisma.doc.findMany({
    where: {
      archived: filtro?.archived ?? false,
      ...(filtro?.folderId !== undefined ? { folderId: filtro.folderId } : {}),
      ...enlace,
    },
    include: docInclude,
    orderBy: [{ pinned: "desc" }, { updatedAt: "desc" }],
  });
  return rows.map(toSummary);
}

/**
 * Busca en el texto plano y en el título.
 *
 * Insensible a mayúsculas, sin depender de `tsvector`: con el volumen de notas
 * de una agencia, un `contains` es de sobra y no obliga a mantener un índice.
 */
export async function searchDocs(texto: string): Promise<DocSummary[]> {
  const q = texto.trim();
  if (!q) return [];

  const rows = await prisma.doc.findMany({
    where: {
      archived: false,
      OR: [
        { title: { contains: q, mode: "insensitive" } },
        { plainText: { contains: q, mode: "insensitive" } },
      ],
    },
    include: docInclude,
    orderBy: { updatedAt: "desc" },
    take: 30,
  });
  return rows.map(toSummary);
}

export async function getDoc(id: string): Promise<Doc | null> {
  const row = await prisma.doc.findUnique({ where: { id }, include: docInclude });
  return row ? toDoc(row) : null;
}

/**
 * La nota de apuntes de una campaña; la crea si todavía no existe.
 *
 * Nace enlazada a la campaña —así sale también en su tarjeta de notas y en la
 * búsqueda— y con lo que hubiera en el campo de texto de antes, para que no
 * se pierda nada al pasar a la nota.
 *
 * Si dos personas la abren a la vez, la asignación solo prospera si el campo
 * sigue como estaba al leerlo: la segunda pierde, borra la suya y usa la de la
 * primera. Si la nota se borró desde Notas, el identificador viejo cuenta como
 * «sin apuntes» y se sustituye.
 */
export async function ensureCampaignNotesDoc(
  campaignId: string,
  createdById: string | null,
): Promise<Doc | null> {
  const campana = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { name: true, notes: true, notesDocId: true },
  });
  if (!campana) return null;
  if (campana.notesDocId) {
    const existente = await getDoc(campana.notesDocId);
    if (existente) return existente;
  }

  const texto = campana.notes.trim();
  const content = {
    type: "doc",
    content: texto
      ? texto.split(/\n+/).map((linea) => ({
          type: "paragraph",
          content: [{ type: "text", text: linea }],
        }))
      : [{ type: "paragraph" }],
  };

  const doc = await createDoc({
    title: `Apuntes · ${campana.name}`,
    createdById,
    links: [{ campaignId, creatorId: null, companyId: null }],
  });
  await updateDoc(doc.id, { content, plainText: texto, updatedById: createdById });

  const { count } = await prisma.campaign.updateMany({
    where: { id: campaignId, notesDocId: campana.notesDocId },
    data: { notesDocId: doc.id },
  });
  if (count === 0) {
    // Otro la creó mientras tanto: gana la suya y esta sobra.
    await prisma.doc.delete({ where: { id: doc.id } });
    const ganadora = await prisma.campaign.findUnique({
      where: { id: campaignId },
      select: { notesDocId: true },
    });
    return ganadora?.notesDocId ? getDoc(ganadora.notesDocId) : null;
  }

  return getDoc(doc.id);
}

export async function createDoc(input: {
  title?: string;
  folderId?: string | null;
  createdById?: string | null;
  links?: Omit<DocLink, "id">[];
}): Promise<Doc> {
  const row = await prisma.doc.create({
    data: {
      id: newId("dc"),
      title: input.title?.trim() || "Sin título",
      folderId: input.folderId ?? null,
      createdById: input.createdById ?? null,
      updatedById: input.createdById ?? null,
      links: {
        create: (input.links ?? []).map((l) => ({
          id: newId("dl"),
          campaignId: l.campaignId,
          creatorId: l.creatorId,
          companyId: l.companyId,
        })),
      },
    },
    include: docInclude,
  });
  return toDoc(row);
}

export async function updateDoc(
  id: string,
  patch: {
    title?: string;
    content?: unknown;
    plainText?: string;
    icon?: string;
    folderId?: string | null;
    archived?: boolean;
    pinned?: boolean;
    updatedById?: string | null;
    links?: Omit<DocLink, "id">[];
  },
): Promise<Doc | null> {
  const existe = await prisma.doc.findUnique({ where: { id }, select: { id: true } });
  if (!existe) return null;

  const data: Prisma.DocUpdateInput = {};
  if (patch.title !== undefined) data.title = patch.title.trim() || "Sin título";
  if (patch.content !== undefined) data.content = patch.content as Prisma.InputJsonValue;
  if (patch.icon !== undefined) data.icon = patch.icon;
  if (patch.archived !== undefined) data.archived = patch.archived;
  if (patch.pinned !== undefined) data.pinned = patch.pinned;
  if (patch.updatedById !== undefined) data.updatedById = patch.updatedById;
  if (patch.folderId !== undefined) {
    data.folder = patch.folderId ? { connect: { id: patch.folderId } } : { disconnect: true };
  }

  if (patch.plainText !== undefined) {
    data.plainText = patch.plainText;
    // El resumen se recorta en la frontera de una palabra, no a mitad de una.
    const limpio = patch.plainText.replace(/\s+/g, " ").trim();
    data.excerpt =
      limpio.length <= 160 ? limpio : `${limpio.slice(0, limpio.lastIndexOf(" ", 160))}…`;
  }

  if (patch.links) {
    await prisma.docLink.deleteMany({ where: { docId: id } });
    if (patch.links.length > 0) {
      await prisma.docLink.createMany({
        data: patch.links.map((l) => ({
          id: newId("dl"),
          docId: id,
          campaignId: l.campaignId,
          creatorId: l.creatorId,
          companyId: l.companyId,
        })),
      });
    }
  }

  const row = await prisma.doc.update({ where: { id }, data, include: docInclude });
  return toDoc(row);
}

export async function removeDoc(id: string): Promise<boolean> {
  const { count } = await prisma.doc.deleteMany({ where: { id } });
  return count > 0;
}

/**
 * Refresca las métricas de una pieza y guarda una foto del momento.
 *
 * El histórico se escribe en la misma transacción que la actualización: si
 * una falla, la otra no debe quedarse a medias y descuadrar la evolución.
 */
export async function refreshDeliverableMetrics(
  campaignId: string,
  deliverableId: string,
  metricas: { views: number; likes: number | null; comments: number | null },
): Promise<boolean> {
  const existe = await prisma.deliverable.findFirst({
    where: { id: deliverableId, campaignId },
    select: { id: true },
  });
  if (!existe) return false;

  const vistas = BigInt(Math.max(0, Math.trunc(metricas.views)));

  await prisma.$transaction([
    prisma.deliverable.update({
      where: { id: deliverableId },
      data: {
        views: vistas,
        likes: metricas.likes,
        comments: metricas.comments,
        metricsUpdatedAt: new Date(),
      },
    }),
    prisma.metricSnapshot.create({
      data: {
        deliverableId,
        views: vistas,
        likes: metricas.likes,
        comments: metricas.comments,
      },
    }),
  ]);

  return true;
}

/**
 * Duplica una campaña con sus creadores y precios.
 *
 * Copia el acuerdo comercial —quién, en qué red, por cuánto— pero no el
 * resultado: las piezas vuelven a «pendiente» sin video ni métricas, porque
 * son publicaciones nuevas. Copiar las vistas de la campaña anterior
 * falsearía los informes desde el primer día.
 */
export async function duplicateCampaign(
  id: string,
  input: { name: string; startDate?: string; conSesiones?: boolean },
): Promise<Campaign | null> {
  const original = await prisma.campaign.findUnique({
    where: { id },
    include: { deliverables: true },
  });
  if (!original) return null;

  const nueva = await prisma.campaign.create({
    data: {
      id: newId("cp"),
      name: input.name,
      companyId: original.companyId,
      // Siempre borrador: una copia no debería salir activa por accidente.
      status: "borrador",
      objective: original.objective,
      currency: original.currency,
      budget: original.budget,
      agencyFee: original.agencyFee,
      startDate: toDate(input.startDate) ?? new Date(),
      endDate: null,
      notes: original.notes,
      deliverables: {
        create: original.deliverables.map((d) => ({
          id: newId("dl"),
          creatorId: d.creatorId,
          type: d.type,
          // La copia tiene que pactar lo mismo: sin el nombre propio y sin el
          // canal, una pieza duplicada cambia de nombre y de tarifa sola.
          customType: d.customType,
          platform: d.platform,
          channelId: d.channelId,
          status: "pendiente" as const,
          clientPrice: d.clientPrice,
          commissionPct: d.commissionPct,
          commissionFixed: d.commissionFixed,
          agreedFee: d.agreedFee,
          paymentStatus: "pendiente" as const,
        })),
      },
    },
    include: campaignInclude,
  });

  // Cada creador vuelve a necesitar su espacio, con códigos nuevos: los de la
  // campaña anterior siguen sirviendo para aquella y no deben mezclarse.
  if (input.conSesiones !== false) {
    const creadores = [...new Set(original.deliverables.map((d) => d.creatorId))];
    const fichas = await prisma.creator.findMany({
      where: { id: { in: creadores } },
      select: { id: true, name: true },
    });

    await Promise.all(
      fichas.map((c) =>
        createCollabSession({
          name: `${nueva.name} · ${c.name}`,
          campaignId: nueva.id,
          creatorId: c.id,
          accesses: [{ role: "creador", label: c.name, canUpload: true }],
        }),
      ),
    );
  }

  return toCampaign(nueva);
}

/* ---------------- Tareas sueltas en las notas ---------------- */

type NodoTiptap = {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: NodoTiptap[];
};

/** Texto de un nodo sin bajar a sus listas anidadas: esas son otras tareas. */
function textoPropio(nodo: NodoTiptap): string {
  if (nodo.text) return nodo.text;
  return (nodo.content ?? [])
    .filter((n) => n.type !== "taskList" && n.type !== "bulletList" && n.type !== "orderedList")
    .map(textoPropio)
    .join(" ");
}

/**
 * Casillas sin marcar de las notas, para el inicio.
 *
 * Las tareas del equipo viven como listas de tareas dentro de las notas; sin
 * esto había que abrir nota por nota para saber qué quedaba por hacer. Se
 * leen todas las notas sin archivar: con el volumen de una agencia, recorrer
 * el árbol en memoria es de sobra y no obliga a guardar las tareas aparte.
 */
export async function listOpenTasks(
  limite = 8,
): Promise<{ total: number; tareas: { docId: string; docTitle: string; text: string }[] }> {
  const docs = await prisma.doc.findMany({
    where: { archived: false },
    select: { id: true, title: true, content: true },
    orderBy: { updatedAt: "desc" },
  });

  const tareas: { docId: string; docTitle: string; text: string }[] = [];
  const recorrer = (nodo: NodoTiptap, doc: { id: string; title: string }) => {
    if (nodo.type === "taskItem" && nodo.attrs?.checked !== true) {
      const text = textoPropio(nodo).replace(/\s+/g, " ").trim();
      if (text) tareas.push({ docId: doc.id, docTitle: doc.title, text });
    }
    for (const hijo of nodo.content ?? []) recorrer(hijo, doc);
  };
  for (const doc of docs) {
    if (doc.content && typeof doc.content === "object") recorrer(doc.content as NodoTiptap, doc);
  }

  return { total: tareas.length, tareas: tareas.slice(0, limite) };
}

/* ---------------- Avisos del equipo y push ---------------- */

/**
 * Cuándo insiste un aviso sin abrir, en horas desde que llegó: a la hora, a
 * las 4, a las 8 y a las 12. Después se deja: lo que lleva medio día sin
 * respuesta ya no se arregla con otro aviso.
 */
const RECORDATORIOS_HORAS = [1, 4, 8, 12];

function toNotification(row: Prisma.TeamNotificationGetPayload<object>): TeamNotification {
  return {
    id: row.id,
    sessionId: row.sessionId,
    title: row.title,
    body: row.body,
    url: row.url,
    readAt: row.readAt?.toISOString() ?? null,
    reminders: row.reminders,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function savePushSubscription(
  userId: string,
  sub: { endpoint: string; p256dh: string; auth: string; userAgent: string },
): Promise<void> {
  // El mismo navegador puede pasar a otra cuenta: el endpoint manda.
  await prisma.pushSubscription.upsert({
    where: { endpoint: sub.endpoint },
    create: { id: newId("ps"), userId, ...sub },
    update: { userId, p256dh: sub.p256dh, auth: sub.auth, userAgent: sub.userAgent },
  });
}

export async function removePushSubscription(endpoint: string): Promise<void> {
  await prisma.pushSubscription.deleteMany({ where: { endpoint } });
}

/** Manda un push a todos los dispositivos de esas cuentas y limpia los muertos. */
async function empujar(userIds: string[], aviso: AvisoPush): Promise<boolean> {
  if (userIds.length === 0) return true;
  const subs = await prisma.pushSubscription.findMany({
    where: { userId: { in: userIds }, user: { active: true } },
    select: { endpoint: true, p256dh: true, auth: true },
  });
  const { muertas, reintentar } = await enviarPush(subs, aviso);
  if (muertas.length) {
    await prisma.pushSubscription.deleteMany({ where: { endpoint: { in: muertas } } });
  }
  return !reintentar;
}

/**
 * Quién se entera de lo que pasa en una sesión.
 *
 * Quien responde por ese creador en la campaña; si nadie, el encargado; si
 * tampoco, quien la creó. Solo si la campaña no tiene a nadie se avisa a todo
 * el que puede ver sesiones: avisar siempre a todos hace que nadie se sienta
 * responsable de contestar.
 */
async function equipoDeSesion(sessionId: string): Promise<string[]> {
  const sesion = await prisma.collabSession.findUnique({
    where: { id: sessionId },
    select: {
      creatorId: true,
      campaign: {
        select: {
          managerId: true,
          createdById: true,
          creatorLeads: { select: { userId: true, creatorId: true } },
        },
      },
    },
  });
  const c = sesion?.campaign;
  const leads =
    c?.creatorLeads.filter((l) => l.creatorId === sesion?.creatorId).map((l) => l.userId) ?? [];
  const elegidos = leads.length
    ? leads
    : [c?.managerId ?? c?.createdById].filter((x): x is string => Boolean(x));

  const activos = await prisma.user.findMany({
    where: { active: true },
    select: { id: true, role: { select: { permissions: true } } },
  });
  const vivos = activos.filter((u) => elegidos.includes(u.id)).map((u) => u.id);
  if (vivos.length) return vivos;
  return activos.filter((u) => hasPermission(u.role.permissions, "ver_sesiones")).map((u) => u.id);
}

/**
 * Avisa al equipo de algo que hizo el creador en su sesión: aviso en la
 * campana y push a sus dispositivos, con los recordatorios ya programados.
 *
 * Nunca lanza: si el push falla, la entrega del creador no puede fallar con él.
 */
export async function notifySessionTeam(sessionId: string, message: string): Promise<void> {
  try {
    const sesion = await prisma.collabSession.findUnique({
      where: { id: sessionId },
      select: {
        name: true,
        creator: { select: { name: true } },
        campaign: { select: { name: true } },
      },
    });
    if (!sesion) return;

    const quien = sesion.creator?.name ?? sesion.name;
    const title = `${quien} · ${message}`;
    const body = sesion.campaign?.name
      ? `En ${sesion.campaign.name}. Toca para revisarlo.`
      : "Toca para revisarlo.";
    const url = `/sesiones/${sessionId}`;
    const usuarios = await equipoDeSesion(sessionId);
    const ahora = Date.now();

    await prisma.teamNotification.createMany({
      data: usuarios.map((userId) => ({
        id: newId("nt"),
        userId,
        sessionId,
        title,
        body,
        url,
        nextReminderAt: new Date(ahora + RECORDATORIOS_HORAS[0]! * 3_600_000),
      })),
    });
    await empujar(usuarios, { title, body, url, tag: `sesion-${sessionId}` });
  } catch (e) {
    console.error("No se pudo avisar al equipo:", e);
  }
}

/** Una copia en la campana por cuenta activa al crear el envío. */
export async function createDeveloperNotification(input: {
  requestId: string; title: string; body: string; scheduledAt?: string; push: boolean;
}) {
  const prefix = `dev:${input.requestId}:`;
  const entrega = input.scheduledAt ? new Date(input.scheduledAt) : new Date();
  const equipo = await prisma.user.findMany({ where: { active: true }, select: { id: true } });
  await prisma.teamNotification.createMany({
    data: equipo.map(({ id }) => ({
      id: prefix + id, userId: id, title: input.title, body: input.body, url: "/",
      createdAt: entrega, pushDueAt: input.push ? entrega : null,
    })),
    skipDuplicates: true,
  });
  if (input.push && !input.scheduledAt) await sendDueDeveloperPush(prefix);
  return equipo.length;
}

/** Reserva cada entrega antes de contactar al servicio push. Si el proceso se
 * interrumpe, otro ciclo recupera esa entrega al vencer la reserva. */
export async function sendDueDeveloperPush(prefix?: string) {
  if (!pushDisponible()) return 0;
  const pendientes = await prisma.teamNotification.findMany({
    where: { pushDueAt: { lte: new Date() }, ...(prefix ? { id: { startsWith: prefix } } : {}) },
    orderBy: { pushDueAt: "asc" }, take: 100,
    select: { id: true, userId: true, title: true, body: true, url: true, pushDueAt: true },
  });
  let procesados = 0;
  for (let i = 0; i < pendientes.length; i += 10) {
    await Promise.all(pendientes.slice(i, i + 10).map(async (n) => {
      const reserva = new Date(Date.now() + 10 * 60_000);
      const claim = await prisma.teamNotification.updateMany({
        where: { id: n.id, pushDueAt: n.pushDueAt }, data: { pushDueAt: reserva },
      });
      if (!claim.count) return;
      const ok = await empujar([n.userId], { title: n.title, body: n.body, url: n.url, tag: n.id });
      if (ok) {
        await prisma.teamNotification.updateMany({
          where: { id: n.id, pushDueAt: reserva }, data: { pushDueAt: null },
        });
        procesados++;
      }
    }));
  }
  return procesados;
}

export async function listNotifications(
  userId: string,
  limite = 30,
): Promise<{ unread: number; items: TeamNotification[] }> {
  const visibles = { userId, createdAt: { lte: new Date() } };
  const [unread, rows] = await Promise.all([
    prisma.teamNotification.count({ where: { ...visibles, readAt: null } }),
    prisma.teamNotification.findMany({
      where: visibles,
      orderBy: { createdAt: "desc" },
      take: limite,
    }),
  ]);
  return { unread, items: rows.map(toNotification) };
}

/** Marca leídos los avisos de esa cuenta: unos concretos, o todos. */
export async function markNotificationsRead(userId: string, ids?: string[]): Promise<void> {
  await prisma.teamNotification.updateMany({
    where: { userId, createdAt: { lte: new Date() }, readAt: null, ...(ids ? { id: { in: ids } } : {}) },
    data: { readAt: new Date(), nextReminderAt: null },
  });
}

/**
 * Alguien del equipo abrió la sesión.
 *
 * Sus avisos de esa sesión quedan leídos, las novedades se dan por vistas, y
 * a los demás se les deja de insistir: ya hay quien la está atendiendo. Sus
 * avisos siguen en la campana sin leer, por si quieren mirarlos.
 */
export async function markSessionSeen(sessionId: string, userId: string): Promise<void> {
  await Promise.all([
    markEventsRead(sessionId, "agencia"),
    prisma.teamNotification.updateMany({
      where: { sessionId, userId, readAt: null },
      data: { readAt: new Date(), nextReminderAt: null },
    }),
    prisma.teamNotification.updateMany({
      where: { sessionId, nextReminderAt: { not: null } },
      data: { nextReminderAt: null },
    }),
  ]);
}

/**
 * Manda los recordatorios que ya tocan. Lo llama el cron cada pocos minutos.
 *
 * Si el cron se retrasó y ya pasaron dos plazos, sale un solo recordatorio y
 * se salta al siguiente plazo que quede por delante: no se mandan tres de
 * golpe para ponerse al día.
 */
export async function sendDueReminders(): Promise<number> {
  const ahora = new Date();
  const debidos = await prisma.teamNotification.findMany({
    where: { readAt: null, nextReminderAt: { lte: ahora } },
    orderBy: { nextReminderAt: "asc" },
    take: 200,
  });

  for (const n of debidos) {
    const horas = (ahora.getTime() - n.createdAt.getTime()) / 3_600_000;
    const siguiente = RECORDATORIOS_HORAS.find((h) => h > horas + 0.01);
    // Se guarda antes de mandar: si el envío tarda y el cron vuelve a pasar,
    // no sale dos veces el mismo recordatorio.
    await prisma.teamNotification.update({
      where: { id: n.id },
      data: {
        reminders: { increment: 1 },
        nextReminderAt: siguiente
          ? new Date(n.createdAt.getTime() + siguiente * 3_600_000)
          : null,
      },
    });
    const espera = horas < 1.5 ? "1 hora" : `${Math.round(horas)} horas`;
    await empujar([n.userId], {
      title: `Sin respuesta: ${n.title}`,
      body: `Lleva ${espera} esperando. ${n.body}`,
      url: n.url,
      tag: n.sessionId ? `sesion-${n.sessionId}` : n.id,
    });
  }
  return debidos.length;
}

/* ---------------- Seguidores leídos de las redes ---------------- */

/**
 * Apunta lo que se leyó de una red: seguidores y publicaciones de ese perfil,
 * y la cifra de arriba de la ficha si es su red principal y no es YouTube
 * (la de YouTube la trae su propia API).
 */
export async function saveSocialReading(
  creatorId: string,
  socialId: string,
  datos: { followers: number; posts: number | null },
): Promise<void> {
  const red = await prisma.socialLink.update({
    where: { id: socialId },
    data: {
      followers: datos.followers,
      ...(datos.posts !== null ? { contentCount: datos.posts } : {}),
      metricsUpdatedAt: new Date(),
    },
    select: { platform: true },
  });
  await prisma.creator.updateMany({
    where: { id: creatorId, mainPlatform: red.platform, NOT: { mainPlatform: "youtube" } },
    data: { subscribers: datos.followers },
  });
}
