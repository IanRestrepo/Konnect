import { requirePermission } from "@/lib/session";
import { alcanceCampanas, entidad, listarContratos } from "@/lib/contratos";
import { soloLoSuyo } from "@/lib/campaign-access";
import { prisma } from "@/lib/prisma";
import { ArchivoContratos } from "./archivo-contratos";

export const metadata = { title: "Contratos — Konnect" };

export default async function ContratosPage() {
  const actor = await requirePermission("ver_contratos");
  const [empresas, influencers, campanas, contratos] = await Promise.all([
    prisma.company.findMany({ select: entidad, orderBy: { name: "asc" } }),
    prisma.creator.findMany({ select: entidad, orderBy: { name: "asc" } }),
    prisma.campaign.findMany({ where: alcanceCampanas(actor), select: { ...entidad, companyId: true }, orderBy: { name: "asc" } }),
    listarContratos(actor),
  ]);
  return <ArchivoContratos empresas={empresas} influencers={influencers} campanas={campanas}
    contratos={contratos} requiereCampana={soloLoSuyo(actor)} />;
}
