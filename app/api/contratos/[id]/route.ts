import { alcanceContratos } from "@/lib/contratos";
import { prisma } from "@/lib/prisma";
import { requirePermission } from "@/lib/session";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const actor = await requirePermission("ver_contratos");
  const { id } = await params;
  const archivo = await prisma.contract.findFirst({
    where: { id, ...alcanceContratos(actor) }, select: { pdf: true, fileName: true },
  });
  if (!archivo) return Response.json({ error: "Contrato no encontrado." }, { status: 404 });
  const nombre = encodeURIComponent(archivo.fileName).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16));
  return new Response(new Uint8Array(archivo.pdf), { headers: {
    "Content-Type": "application/pdf",
    "Content-Disposition": `inline; filename="contrato.pdf"; filename*=UTF-8''${nombre}`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  } });
}
