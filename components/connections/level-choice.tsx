"use client";

import type { NivelConexion } from "@/lib/conexiones";
import { cn } from "@/lib/utils";

const NIVELES: { id: NivelConexion; titulo: string; detalle: string }[] = [
  {
    id: "completo",
    titulo: "Acceso completo",
    detalle: "Consultar y también crear, cambiar o borrar: lo mismo que tu rol te deja hacer aquí.",
  },
  {
    id: "lectura",
    titulo: "Solo lectura",
    detalle: "Consultar creadores, campañas, empresas y lo demás, sin poder cambiar nada.",
  },
];

/**
 * Hasta dónde llega una conexión. Se elige al conectar y no se cambia después:
 * para subir o bajar el nivel se corta la conexión y se hace otra, que es más
 * fácil de entender que una conexión que un día puede más que el anterior.
 */
export function LevelChoice({
  value,
  onChange,
  soloLectura = false,
}: {
  value: NivelConexion;
  onChange: (nivel: NivelConexion) => void;
  /** Quien pide el acceso solo pidió leer: no se le ofrece más. */
  soloLectura?: boolean;
}) {
  const opciones = soloLectura ? NIVELES.filter((n) => n.id === "lectura") : NIVELES;

  return (
    <div role="radiogroup" aria-label="Nivel de acceso" className="space-y-2">
      {opciones.map((nivel) => {
        const activo = nivel.id === value;
        return (
          <button
            key={nivel.id}
            type="button"
            role="radio"
            aria-checked={activo}
            onClick={() => onChange(nivel.id)}
            className={cn(
              "flex w-full items-start gap-3 rounded-[var(--r-control)] border px-3.5 py-3 text-left transition outline-none",
              "focus-visible:ring-2 focus-visible:ring-[var(--accent)]",
              activo
                ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                : "border-[var(--line)] hover:border-[var(--line-strong)] hover:bg-[var(--surface-2)]",
            )}
          >
            <span
              className={cn(
                "mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border",
                activo ? "border-[var(--accent)]" : "border-[var(--line-strong)]",
              )}
            >
              {activo && <span className="h-2 w-2 rounded-full bg-[var(--accent)]" />}
            </span>
            <span className="min-w-0">
              <span className="block text-[13.5px] font-medium">{nivel.titulo}</span>
              <span className="mt-0.5 block text-[12.5px] leading-relaxed text-[var(--text-muted)]">
                {nivel.detalle}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
