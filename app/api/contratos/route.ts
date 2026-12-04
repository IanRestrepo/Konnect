import { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { MAXIMO_CONTRATO } from "@/lib/archivos";
import { soloLoSuyo } from "@/lib/campaign-access";
import { alcanceCampanas } from "@/lib/contratos";
import { prisma } from "@/lib/prisma";
import { requirePermission } from "@/lib/session";

export async function POST(request: Request) {
  const actor = await requirePermission("ver_contratos");
  const form = await request.formData().catch(() => null);
  const tipo = form?.get("tipo");
  const parte = form?.get("contraparte");
  const campana = form?.get("campana") || null;
  const archivo = form?.get("archivo");
  if ((tipo !== "empresa" && tipo !== "influencer") || typeof parte !== "string" || !parte ||
      (campana !== null && typeof campana !== "string")) {
    return Response.json({ error: "Selecciona una contraparte válida." }, { status: 400 });
  }
  if (!(archivo instanceof File) || !archivo.size) {
    return Response.json({ error: "Selecciona un PDF." }, { status: 400 });
  }
  if (archivo.size > MAXIMO_CONTRATO) {
    return Response.json({ error: "El PDF supera el máximo de 3 MB." }, { status: 413 });
  }
  const pdf = new Uint8Array(await archivo.arrayBuffer());
  if (!archivo.name.toLowerCase().endsWith(".pdf") || new TextDecoder().decode(pdf.subarray(0, 5)) !== "%PDF-") {
    return Response.json({ error: "El archivo debe ser un PDF." }, { status: 415 });
  }
  if (campana) {
    const visible = await prisma.campaign.findFirst({
      where: { id: campana, ...alcanceCampanas(actor) }, select: { companyId: true },
    });
    if (!visible || (tipo === "empresa" && visible.companyId !== parte)) {
      return Response.json({ error: "La campaña no está disponible para esta contraparte." }, { status: 400 });
    }
  } else if (soloLoSuyo(actor)) {
    return Response.json({ error: "Selecciona una campaña asignada." }, { status: 403 });
  }
  try {
    const contrato = await prisma.contract.create({
      data: {
        fileName: archivo.name, pdf, campaignId: campana,
        companyId: tipo === "empresa" ? parte : null,
        creatorId: tipo === "influencer" ? parte : null,
      },
      select: { id: true },
    });
    revalidatePath("/contratos");
    if (campana) revalidatePath(`/campanas/${campana}`);
    return Response.json(contrato, { status: 201 });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") {
      return Response.json({ error: "La contraparte o la campaña ya no existe." }, { status: 409 });
    }
    throw error;
  }
}
