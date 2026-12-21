"use client";

import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Un valor para llevarse a otro sitio: la dirección del servidor, un comando,
 * una llave. Se enseña entero y en monoespaciada —se copia mal lo que se
 * corta—, con el botón de copiar pegado.
 */
export function CopyField({
  value,
  label,
  className,
}: {
  value: string;
  /** Qué es, para quien usa lector de pantalla: «Copiar dirección». */
  label: string;
  className?: string;
}) {
  const [copiado, setCopiado] = useState(false);

  useEffect(() => {
    if (!copiado) return;
    const reloj = setTimeout(() => setCopiado(false), 1800);
    return () => clearTimeout(reloj);
  }, [copiado]);

  async function copiar() {
    try {
      await navigator.clipboard.writeText(value);
      setCopiado(true);
    } catch {
      // Sin permiso de portapapeles queda el texto a la vista para seleccionarlo.
    }
  }

  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-[var(--r-control)] border border-[var(--line)] bg-[var(--surface-2)] py-1.5 pr-1.5 pl-3.5",
        className,
      )}
    >
      <code className="min-w-0 flex-1 py-1.5 font-mono text-[12.5px] leading-relaxed break-all select-all">
        {value}
      </code>
      <button
        type="button"
        onClick={copiar}
        aria-label={label}
        className={cn(
          "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[var(--r-chip)] px-2.5 text-[12.5px] font-medium transition outline-none",
          "focus-visible:ring-2 focus-visible:ring-[var(--accent)]",
          copiado
            ? "text-[var(--ok)]"
            : "text-[var(--text-muted)] hover:bg-[var(--surface-3)] hover:text-[var(--text)]",
        )}
      >
        {copiado ? <Check size={14} /> : <Copy size={14} />}
        {copiado ? "Copiado" : "Copiar"}
      </button>
    </div>
  );
}
