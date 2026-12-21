import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, readToken } from "@/lib/auth";
import { hasPermission, permissionForPath, firstAllowedPath } from "@/lib/permissions";

/** Rutas accesibles sin sesión. */
const PUBLIC = ["/entrar", "/api/auth/entrar"];

/**
 * El portal de sesiones es para gente de fuera: entra con un código, no con
 * una cuenta. Su propio token se valida en cada ruta, no aquí.
 */
const PORTAL = ["/portal", "/api/portal"];

/**
 * Rutas que comprueban ellas mismas quién llama.
 *
 * El permiso para subir a Blob lo piden las dos puertas: el equipo con su
 * sesión y el creador con su token del portal. Si el middleware exigiera
 * sesión de equipo, el creador no podría subir su entrega; la ruta mira las
 * dos cosas y niega lo que no toque.
 *
 * Los recordatorios los dispara un cron, que no tiene sesión: la ruta pide su
 * propio secreto.
 */
const PROPIAS = ["/api/blob/subir", "/api/avisos/recordar"];

/**
 * Lo que usa Claude para conectarse. No trae cookie: se identifica con un token
 * propio que valida cada ruta. El registro, el canje y los documentos de
 * descubrimiento tienen que responder antes de que exista ese token.
 *
 * La pantalla de consentimiento (`/oauth/autorizar`) no está aquí a propósito:
 * esa sí exige la sesión de quien autoriza.
 */
const CONEXION = ["/api/mcp", "/api/oauth/registrar", "/api/oauth/token", "/api/oauth/revocar"];

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (PUBLIC.some((route) => pathname === route || pathname.startsWith(`${route}/`))) {
    return NextResponse.next();
  }

  if (PORTAL.some((route) => pathname === route || pathname.startsWith(`${route}/`))) {
    return NextResponse.next();
  }

  if (PROPIAS.includes(pathname)) {
    return NextResponse.next();
  }

  if (CONEXION.includes(pathname) || pathname.startsWith("/.well-known/")) {
    return NextResponse.next();
  }

  const session = await readToken(request.cookies.get(SESSION_COOKIE)?.value);

  if (!session) {
    // Las llamadas de API responden 401; la navegación va al login.
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "Sesión no válida." }, { status: 401 });
    }
    const url = request.nextUrl.clone();
    // El destino lleva sus parámetros: al autorizar una conexión, la petición
    // entera viaja en ellos y se perdía al pasar por el login.
    const destino = `${pathname}${request.nextUrl.search}`;
    url.pathname = "/entrar";
    url.search = "";
    url.searchParams.set("destino", destino);
    return NextResponse.redirect(url);
  }

  const required = permissionForPath(pathname);
  if (required && !hasPermission(session.permissions, required)) {
    const url = request.nextUrl.clone();
    url.pathname = firstAllowedPath(session.permissions);
    url.search = "";
    return NextResponse.redirect(url);
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|brand/|sw.js|manifest.webmanifest).*)"],
};
