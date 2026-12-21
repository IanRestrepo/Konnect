import { readFile } from "node:fs/promises";
import { PrismaNeon } from "@prisma/adapter-neon";
import { PrismaClient } from "@prisma/client";

if (process.env.VERCEL_ENV === "production") {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("Falta DATABASE_URL en producción.");

  const prisma = new PrismaClient({ adapter: new PrismaNeon({ connectionString }) });
  try {
    const migration = await readFile(new URL("./crear-tabla-contratos.sql", import.meta.url), "utf8");
    await prisma.$executeRawUnsafe(migration);
    const avisos = await readFile(new URL("./programar-push.sql", import.meta.url), "utf8");
    await prisma.$executeRawUnsafe(avisos);
    const conexiones = await readFile(new URL("./crear-tablas-conexiones.sql", import.meta.url), "utf8");
    await prisma.$executeRawUnsafe(conexiones);
    const entidad = { id: true, name: true };
    await prisma.contract.findMany({
      take: 1,
      orderBy: { createdAt: "desc" },
      select: {
        id: true, fileName: true, createdAt: true,
        company: { select: entidad }, creator: { select: entidad },
        campaign: { select: { ...entidad, companyId: true } },
      },
    });
    console.log("Contratos: consulta del archivo verificada en producción.");
  } finally {
    await prisma.$disconnect();
  }
}
