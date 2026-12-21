"use client";

import { useState } from "react";
import { Cable, LoaderCircle, ShieldAlert, TriangleAlert } from "lucide-react";
import { KonnectMark } from "@/components/brand/logo";
import { LevelChoice } from "@/components/connections/level-choice";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { NivelConexion } from "@/lib/conexiones";
import type { CamposAutorizacion, Destino } from "@/lib/mcp/autorizacion";

/** Marco común: la marca arriba y una sola tarjeta en el centro. */
function Marco({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-[var(--canvas)] px-4 py-10">
      <span className="mb-6 text-[var(--brand)]">
        <KonnectMark size={26} />
      </span>
      <div className="w-full max-w-[440px] overflow-hidden rounded-[var(--r-panel)] border border-[var(--line)] bg-[var(--surface)] shadow-[var(--shadow-pop)]">
        {children}
      </div>
    </div>
  );
}

function Cabecera({
  icon: Icon,
  titulo,
  children,
}: {
  icon: typeof Cable;
  titulo: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-start gap-3.5 px-5 pt-5 pb-4">
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[var(--r-control)] bg-[var(--accent-soft)] text-[var(--accent)]">
        <Icon size={17} strokeWidth={1.75} />
      </span>
      <div className="min-w-0 flex-1">
        <h1 className="text-[16px] leading-tight font-semibold tracking-[-0.015em]">{titulo}</h1>
        <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--text-muted)]">{children}</p>
      </div>
    </div>
  );
}

/** La solicitud no se sostiene: no hay nada que decidir ni a dónde volver. */
export function ConsentError({ mensaje }: { mensaje: string }) {
  return (
    <Marco>
      <Cabecera icon={TriangleAlert} titulo="No se puede conectar">
        {mensaje}
      </Cabecera>
      <p className="border-t border-[var(--line)] px-5 py-4 text-[12.5px] text-[var(--text-subtle)]">
        Cierra esta pestaña y vuelve a empezar la conexión desde Claude.
      </p>
    </Marco>
  );
}

const DESTINO: Record<Destino["tipo"], { etiqueta: string; tono: "ok" | "info" | "warn" }> = {
  claude: { etiqueta: "Claude", tono: "ok" },
  equipo: { etiqueta: "Este ordenador", tono: "info" },
  otro: { etiqueta: "Sin reconocer", tono: "warn" },
};

/**
 * La decisión: dejar entrar a Claude o no, y hasta dónde.
 *
 * El nombre con que se presenta la aplicación lo escribe ella misma, así que
 * se enseña entre comillas y nunca como algo comprobado. Lo que sí es cierto
 * es a dónde vuelve la persona al permitir, y por eso va a la vista.
 */
export function ConsentView({
  campos,
  aplicacion,
  destino,
  soloLectura,
  permitido,
  persona,
}: {
  campos: CamposAutorizacion;
  aplicacion: string;
  destino: Destino;
  soloLectura: boolean;
  /** El rol de quien decide permite conexiones. */
  permitido: boolean;
  persona: { nombre: string; rol: string };
}) {
  const [nivel, setNivel] = useState<NivelConexion>(soloLectura ? "lectura" : "completo");
  const [enviando, setEnviando] = useState<"permitir" | "cancelar" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function decidir(decision: "permitir" | "cancelar") {
    setEnviando(decision);
    setError(null);
    try {
      const res = await fetch("/api/oauth/autorizar", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...campos, decision, nivel }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "No se pudo completar la conexión.");
      // No se apaga el «enviando»: la página se va a ir.
      window.location.assign(data.redirigir as string);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error inesperado");
      setEnviando(null);
    }
  }

  const quien = aplicacion ? `«${aplicacion}»` : "Una aplicación";
  const { etiqueta, tono } = DESTINO[destino.tipo];

  return (
    <Marco>
      <Cabecera icon={permitido ? Cable : ShieldAlert} titulo="Conectar con Konnect">
        {quien} pide entrar a Konnect a tu nombre para consultar y manejar la agencia desde una
        conversación.
      </Cabecera>

      <div className="space-y-4 border-t border-[var(--line)] px-5 py-5">
        {error && (
          <p className="flex items-start gap-2 rounded-[var(--r-control)] bg-[var(--danger-soft)] px-3 py-2 text-[12.5px] text-[var(--danger)]">
            <TriangleAlert size={14} className="mt-px shrink-0" />
            {error}
          </p>
        )}

        <div className="divide-y divide-[var(--line)] rounded-[var(--r-control)] border border-[var(--line)]">
          <div className="flex items-center gap-3 px-3.5 py-3">
            <Avatar name={persona.nombre} size={32} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13.5px] font-medium">{persona.nombre}</span>
              <span className="block truncate text-[12px] text-[var(--text-muted)]">
                Entra con tu cuenta · {persona.rol}
              </span>
            </span>
          </div>
          <div className="flex items-center gap-3 px-3.5 py-3">
            <span className="min-w-0 flex-1">
              <span className="block text-[12px] text-[var(--text-muted)]">Al terminar vuelves a</span>
              <span className="block truncate font-mono text-[12.5px]">{destino.host}</span>
            </span>
            <Badge tone={tono}>{etiqueta}</Badge>
          </div>
        </div>

        {destino.tipo === "otro" && (
          <p className="flex items-start gap-2 rounded-[var(--r-control)] bg-[var(--warn-soft)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--warn)]">
            <ShieldAlert size={14} className="mt-0.5 shrink-0" />
            Esta solicitud no vuelve a Claude: el acceso se entrega a {destino.host}. Permite solo
            si fuiste tú quien empezó a conectar esa aplicación.
          </p>
        )}
        {destino.tipo === "equipo" && (
          <p className="text-[12.5px] leading-relaxed text-[var(--text-muted)]">
            La pide un programa de este ordenador, como Claude Code. Permite solo si acabas de
            empezar tú la conexión.
          </p>
        )}

        {permitido ? (
          <>
            <LevelChoice value={nivel} onChange={setNivel} soloLectura={soloLectura} />
            <p className="text-[12px] leading-relaxed text-[var(--text-subtle)]">
              Lo que Claude haga queda en la bitácora a tu nombre, marcado «vía Claude». Puedes
              cortar la conexión cuando quieras desde Conexiones.
            </p>
          </>
        ) : (
          <p className="flex items-start gap-2 rounded-[var(--r-control)] bg-[var(--warn-soft)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--warn)]">
            <ShieldAlert size={14} className="mt-0.5 shrink-0" />
            Tu rol no permite conectar Claude. Pídele a un administrador que active «Conexiones»
            en tu rol y vuelve a intentarlo.
          </p>
        )}
      </div>

      <div className="flex items-center justify-end gap-3 border-t border-[var(--line)] bg-[var(--surface-2)] px-5 py-3.5">
        <Button variant="ghost" onClick={() => decidir("cancelar")} disabled={enviando !== null}>
          {enviando === "cancelar" && <LoaderCircle size={14} className="animate-spin" />}
          {permitido ? "Cancelar" : "Volver"}
        </Button>
        {permitido && (
          <Button variant="primary" onClick={() => decidir("permitir")} disabled={enviando !== null}>
            {enviando === "permitir" && <LoaderCircle size={14} className="animate-spin" />}
            Permitir
          </Button>
        )}
      </div>
    </Marco>
  );
}
