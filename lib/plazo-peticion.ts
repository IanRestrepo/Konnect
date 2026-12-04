import type { SessionRequirement } from "@/lib/types";

const calendario = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Bogota" });
const fechaCorta = new Intl.DateTimeFormat("es-MX", {
  timeZone: "UTC", day: "2-digit", month: "short", year: "numeric",
});

export function diaDeHoy(ahora = new Date()) {
  return calendario.format(ahora);
}

// Las peticiones se pactan por día. Algunos registros guardan la fecha a
// medianoche UTC y otros guardan el instante correspondiente a la hora local.
export function diaDePeticion(iso: string | null) {
  if (!iso) return "";
  if (/^\d{4}-\d{2}-\d{2}(?:T00:00:00(?:\.000)?Z)?$/.test(iso)) return iso.slice(0, 10);
  return calendario.format(new Date(iso));
}

export function fechaDePeticion(iso: string) {
  return fechaCorta.format(new Date(diaDePeticion(iso)));
}

export function plazoPeticion(req: Pick<SessionRequirement, "dueDate" | "status">, hoy: string) {
  if (!req.dueDate || req.status === "aprobado") return null;
  const dia = diaDePeticion(req.dueDate);
  if (dia === hoy) return "hoy";
  return dia < hoy ? "atrasado" : null;
}
