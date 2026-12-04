import type { Prisma } from "@prisma/client";
import { soloLoSuyo, type Actor } from "@/lib/campaign-access";
import { prisma } from "@/lib/prisma";

export const entidad = { id: true, name: true } as const;

export function alcanceCampanas(actor: Actor): Prisma.CampaignWhereInput {
  return soloLoSuyo(actor)
    ? { OR: [{ managerId: actor.userId }, { members: { some: { userId: actor.userId } } }] }
    : {};
}

export function alcanceContratos(actor: Actor): Prisma.ContractWhereInput {
  return soloLoSuyo(actor) ? { campaign: { is: alcanceCampanas(actor) } } : {};
}

export function listarContratos(actor: Actor) {
  return prisma.contract.findMany({
    where: alcanceContratos(actor),
    select: {
      id: true, fileName: true, createdAt: true,
      company: { select: entidad }, creator: { select: entidad },
      campaign: { select: { ...entidad, companyId: true } },
    },
    orderBy: { createdAt: "desc" },
  });
}

export type ContratoArchivado = Awaited<ReturnType<typeof listarContratos>>[number];
