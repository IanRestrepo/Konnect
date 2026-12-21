"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Cable, KeyRound, LoaderCircle, Plus, TriangleAlert } from "lucide-react";
import { CopyField } from "@/components/connections/copy-field";
import { NewKeyDialog } from "@/components/connections/new-key-dialog";
import { Segmented } from "@/components/shell/toolbar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { ListBox, ListRow, RowIcon } from "@/components/ui/list";
import { PageTitle, SectionHead } from "@/components/ui/section";
import type { Conexion } from "@/lib/conexiones";
import { formatDate } from "@/lib/utils";

export type Capacidad = { modulo: string; consultar: number; cambiar: number };

type Destino = "claude" | "code";

/**
 * Conexiones: el sitio desde el que cada persona enlaza su Claude con Konnect.
 *
 * Arriba va lo único que hay que llevarse —la dirección— y cómo usarla. Debajo,
 * lo que ya está conectado, porque lo segundo que se viene a hacer aquí es
 * cortar una conexión, y eso tiene que estar a un clic.
 */
export function ConnectionsView({
  direccion,
  esLocal,
  propias,
  equipo,
  capacidades,
  rol,
}: {
  direccion: string;
  /** Konnect corre en este ordenador: Claude, desde internet, no llega. */
  esLocal: boolean;
  propias: Conexion[];
  /** Las de los demás, solo para quien gestiona usuarios. */
  equipo: Conexion[] | null;
  capacidades: Capacidad[];
  rol: string;
}) {
  const router = useRouter();
  const [destino, setDestino] = useState<Destino>("claude");
  const [nuevaLlave, setNuevaLlave] = useState(false);
  const [cortando, setCortando] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function cortar(c: Conexion) {
    const ajena = equipo?.some((otra) => otra.id === c.id) ?? false;
    const cual = ajena ? `«${c.name}» de ${c.userName}` : `«${c.name}»`;
    if (!window.confirm(`¿Cortar la conexión ${cual}? Claude deja de entrar con ella al momento.`)) {
      return;
    }

    setCortando(c.id);
    setError(null);
    try {
      const res = await fetch(`/api/conexiones/${c.id}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "No se pudo cortar la conexión.");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error inesperado");
    } finally {
      setCortando(null);
    }
  }

  const total = capacidades.reduce((n, c) => n + c.consultar + c.cambiar, 0);

  return (
    <div className="space-y-7">
      <PageTitle
        title="Conexiones"
        description="Conecta Claude con Konnect para consultar y manejar la agencia conversando, con tu cuenta y tus permisos."
        actions={
          <Button variant="primary" onClick={() => setNuevaLlave(true)}>
            <Plus size={15} />
            Nueva llave
          </Button>
        }
      />

      {error && (
        <p className="flex items-start gap-2 rounded-[var(--r-control)] bg-[var(--danger-soft)] px-3 py-2 text-[12.5px] text-[var(--danger)]">
          <TriangleAlert size={14} className="mt-px shrink-0" />
          {error}
        </p>
      )}

      {/* ---------------- Conectar ---------------- */}
      <section>
        <SectionHead
          title="Conectar Claude"
          hint="La dirección es la misma para todo el equipo. Cada persona entra con su propia cuenta."
          action={
            <Segmented
              options={[
                { id: "claude", label: "Claude" },
                { id: "code", label: "Claude Code" },
              ]}
              value={destino}
              onChange={setDestino}
            />
          }
        />

        <Card className="space-y-4 p-4">
          <div>
            <p className="mb-1.5 text-[12.5px] font-medium text-[var(--text-muted)]">
              Dirección del servidor
            </p>
            <CopyField value={direccion} label="Copiar dirección" />
          </div>

          {esLocal && destino === "claude" && (
            <p className="flex items-start gap-2 rounded-[var(--r-control)] bg-[var(--warn-soft)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--warn)]">
              <TriangleAlert size={14} className="mt-0.5 shrink-0" />
              Estás en un Konnect que corre en este ordenador. Claude se conecta desde internet y
              no llega a esta dirección: hazlo desde el Konnect publicado, con su dirección https.
              Claude Code, en este mismo equipo, sí puede usarla.
            </p>
          )}

          {destino === "claude" ? (
            <Pasos
              pasos={[
                <>
                  En Claude —web, escritorio o móvil— abre <b>Personalizar</b> y entra en{" "}
                  <b>Conectores</b>.
                </>,
                <>
                  Pulsa <b>Añadir</b> y luego <b>Añadir conector personalizado</b>.
                </>,
                <>
                  Llámalo «Konnect», pega la dirección de arriba y confirma con <b>Añadir</b>.
                </>,
                <>
                  Pulsa <b>Conectar</b>. Se abre Konnect para que elijas el nivel de acceso y
                  permitas la conexión.
                </>,
              ]}
              nota="En los planes Team y Enterprise el conector lo añade primero un propietario, en los ajustes de la organización. Después cada persona pulsa «Conectar» con su cuenta de Konnect."
            />
          ) : (
            <Pasos
              pasos={[
                <>
                  En tu terminal, añade el servidor:
                  <CopyField
                    className="mt-2"
                    value={`claude mcp add --transport http konnect ${direccion}`}
                    label="Copiar comando"
                  />
                </>,
                <>
                  Abre Claude Code, escribe <Tecla>/mcp</Tecla>, elige «konnect» y sigue los pasos
                  en el navegador para permitir la conexión.
                </>,
              ]}
              nota="¿Un servidor sin navegador? Crea una llave con «Nueva llave»: te da el comando ya armado con ella."
            />
          )}
        </Card>
      </section>

      {/* ---------------- Tus conexiones ---------------- */}
      <section>
        <SectionHead
          title="Tus conexiones"
          hint="Cortar una la deja sin efecto al momento. Para cambiarle el nivel, córtala y conecta de nuevo."
        />
        {propias.length === 0 ? (
          <EmptyState
            icon={Cable}
            title="Todavía no has conectado Claude"
            description="Sigue los pasos de arriba. La conexión aparecerá aquí en cuanto la permitas."
          />
        ) : (
          <Lista conexiones={propias} cortando={cortando} onCortar={cortar} />
        )}
      </section>

      {/* ---------------- Equipo ---------------- */}
      {equipo && equipo.length > 0 && (
        <section>
          <SectionHead
            title="Conexiones del equipo"
            hint="Las ves porque gestionas usuarios. Puedes cortar cualquiera."
          />
          <Lista conexiones={equipo} cortando={cortando} onCortar={cortar} conPersona />
        </section>
      )}

      {/* ---------------- Alcance ---------------- */}
      <section>
        <SectionHead
          title="Qué puede hacer Claude con tu cuenta"
          hint={`Sale de tu rol, «${rol}». Con una conexión de solo lectura, únicamente las consultas.`}
        />
        {total === 0 ? (
          <EmptyState
            icon={Cable}
            title="Tu rol no le da nada que hacer"
            description="Claude podrá conectarse, pero no verá ninguna herramienta hasta que tu rol tenga acceso a algún módulo."
          />
        ) : (
          <Card>
            <div className="divide-y divide-[var(--line)]">
              {capacidades.map((c) => (
                <div key={c.modulo} className="flex items-center gap-3 px-4 py-2.5">
                  <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium">{c.modulo}</span>
                  <span className="tabular shrink-0 text-[12.5px] text-[var(--text-muted)]">
                    {c.consultar} {c.consultar === 1 ? "consulta" : "consultas"}
                    {c.cambiar > 0 && ` · ${c.cambiar} ${c.cambiar === 1 ? "cambio" : "cambios"}`}
                  </span>
                </div>
              ))}
            </div>
            <p className="border-t border-[var(--line)] bg-[var(--surface-2)] px-4 py-3 text-[12px] leading-relaxed text-[var(--text-subtle)]">
              Fuera queda, a propósito: datos bancarios y personales de los creadores, usuarios y
              roles, llaves de API, códigos del portal y subir archivos. Eso se sigue haciendo en
              la aplicación. Todo lo que Claude cambie queda en la bitácora a tu nombre.
            </p>
          </Card>
        )}
      </section>

      <NewKeyDialog
        open={nuevaLlave}
        direccion={direccion}
        onClose={(creada) => {
          setNuevaLlave(false);
          if (creada) router.refresh();
        }}
      />
    </div>
  );
}

/* ---------------- Piezas ---------------- */

function Pasos({ pasos, nota }: { pasos: React.ReactNode[]; nota?: string }) {
  return (
    <div>
      <ol className="space-y-3">
        {pasos.map((paso, i) => (
          <li key={i} className="flex gap-3">
            <span className="tabular mt-px grid h-5 w-5 shrink-0 place-items-center rounded-full bg-[var(--surface-3)] text-[11.5px] font-medium text-[var(--text-muted)]">
              {i + 1}
            </span>
            <div className="min-w-0 flex-1 text-[13px] leading-relaxed [&_b]:font-medium">{paso}</div>
          </li>
        ))}
      </ol>
      {nota && (
        <p className="mt-4 text-[12px] leading-relaxed text-[var(--text-subtle)]">{nota}</p>
      )}
    </div>
  );
}

function Tecla({ children }: { children: React.ReactNode }) {
  return (
    <code className="rounded-[6px] bg-[var(--surface-3)] px-1.5 py-0.5 font-mono text-[12px]">
      {children}
    </code>
  );
}

function Lista({
  conexiones,
  cortando,
  onCortar,
  conPersona = false,
}: {
  conexiones: Conexion[];
  cortando: string | null;
  onCortar: (c: Conexion) => void;
  conPersona?: boolean;
}) {
  return (
    <ListBox>
      {conexiones.map((c) => (
        <ListRow
          key={c.id}
          className="hover:bg-transparent"
          leading={
            <RowIcon>
              {c.kind === "llave" ? (
                <KeyRound size={16} strokeWidth={1.75} />
              ) : (
                <Cable size={16} strokeWidth={1.75} />
              )}
            </RowIcon>
          }
          title={conPersona ? `${c.userName} · ${c.name}` : c.name}
          subtitle={[
            c.kind === "llave"
              ? `Llave que termina en ${c.last4} · creada el ${formatDate(c.createdAt)}`
              : `Conectada el ${formatDate(c.createdAt)}`,
            c.lastUsedAt ? `último uso ${haceCuanto(c.lastUsedAt)}` : "sin usar todavía",
          ].join(" · ")}
          trailing={
            <span className="flex shrink-0 items-center gap-2">
              <Badge tone={c.level === "completo" ? "accent" : "neutral"} plain className="hidden sm:inline-flex">
                {c.level === "completo" ? "Acceso completo" : "Solo lectura"}
              </Badge>
              <Button
                variant="danger"
                size="sm"
                onClick={() => onCortar(c)}
                disabled={cortando !== null}
              >
                {cortando === c.id && <LoaderCircle size={13} className="animate-spin" />}
                Cortar
              </Button>
            </span>
          }
        />
      ))}
    </ListBox>
  );
}

/** «hace 5 minutos», «ayer». El último uso se apunta cada pocos minutos, no al segundo. */
function haceCuanto(iso: string): string {
  const minutos = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  const rtf = new Intl.RelativeTimeFormat("es", { numeric: "auto" });
  if (minutos < 10) return "hace un momento";
  if (minutos < 60) return rtf.format(-minutos, "minute");
  if (minutos < 60 * 24) return rtf.format(-Math.round(minutos / 60), "hour");
  return rtf.format(-Math.round(minutos / (60 * 24)), "day");
}
