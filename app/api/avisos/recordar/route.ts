import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { sendDueDeveloperPush, sendDueReminders } from "@/lib/store";

export const dynamic = "force-dynamic";

/** Compara sin filtrar por el tiempo de respuesta cuántos caracteres acertó. */
function igual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const issuer = "https://token.actions.githubusercontent.com";
const jwks = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks"));

async function autorizado(request: Request) {
  const bearer = request.headers.get("authorization") ?? "";
  const secreto = process.env.CRON_SECRET;
  if (secreto && igual(bearer, `Bearer ${secreto}`)) return true;
  if (!bearer.startsWith("Bearer ") || process.env.VERCEL_ENV !== "production") return false;
  try {
    const { payload } = await jwtVerify(bearer.slice(7), jwks, {
      issuer, audience: "konnect-avisos", algorithms: ["RS256"], requiredClaims: ["exp"],
    });
    return payload.workflow_ref === "IanRestrepo/Konnect/.github/workflows/recordatorios.yml@refs/heads/main"
      && payload.repository === "IanRestrepo/Konnect" && payload.ref === "refs/heads/main"
      && (payload.event_name === "schedule" || payload.event_name === "workflow_dispatch");
  } catch {
    return false;
  }
}

async function recordar(request: Request) {
  if (!(await autorizado(request))) {
    return NextResponse.json({ error: "No autorizado." }, { status: 401 });
  }
  const [enviados, notificaciones] = await Promise.all([sendDueReminders(), sendDueDeveloperPush()]);
  return NextResponse.json({ enviados, notificaciones });
}

export const GET = recordar;
export const POST = recordar;
