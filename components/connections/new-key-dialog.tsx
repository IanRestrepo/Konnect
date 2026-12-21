"use client";

import { useState } from "react";
import { KeyRound, LoaderCircle, TriangleAlert } from "lucide-react";
import { CopyField } from "@/components/connections/copy-field";
import { LevelChoice } from "@/components/connections/level-choice";
import { Button } from "@/components/ui/button";
import { FieldHint, Input, Label } from "@/components/ui/field";
import { Modal } from "@/components/ui/modal";
import type { NivelConexion } from "@/lib/conexiones";

/**
 * Crea una llave personal y la enseña una sola vez.
 *
 * La llave es para donde no hay pantalla de permiso que abrir: Claude Code en
 * un servidor, o un conector que se identifica con una cabecera fija. Por eso
 * el segundo paso no es un «creada» y ya: es el comando listo para pegar, que
 * es lo que la persona venía a buscar.
 */
export function NewKeyDialog({
  open,
  onClose,
  direccion,
}: {
  open: boolean;
  /** `creada` dice si hay que refrescar la lista. */
  onClose: (creada: boolean) => void;
  direccion: string;
}) {
  const [name, setName] = useState("");
  const [level, setLevel] = useState<NivelConexion>("completo");
  const [llave, setLlave] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function cerrar() {
    const creada = llave !== null;
    setName("");
    setLevel("completo");
    setLlave(null);
    setError(null);
    onClose(creada);
  }

  async function guardar() {
    const limpio = name.trim();
    if (!limpio) {
      setError("Ponle un nombre a la llave.");
      return;
    }

    setGuardando(true);
    setError(null);
    try {
      const res = await fetch("/api/conexiones", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: limpio, level }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "No se pudo crear la llave.");
      setLlave(data.key as string);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error inesperado");
    } finally {
      setGuardando(false);
    }
  }

  if (llave) {
    return (
      <Modal
        open={open}
        onClose={cerrar}
        icon={KeyRound}
        title="Copia tu llave ahora"
        description="No se vuelve a mostrar. Si la pierdes, revócala y crea otra."
        footer={
          <Button variant="primary" onClick={cerrar}>
            Ya la copié
          </Button>
        }
      >
        <div className="space-y-4">
          <div>
            <Label>Llave</Label>
            <CopyField value={llave} label="Copiar llave" />
          </div>
          <div>
            <Label>Para Claude Code, en tu terminal</Label>
            <CopyField
              value={`claude mcp add --transport http konnect ${direccion} --header "Authorization: Bearer ${llave}"`}
              label="Copiar comando"
            />
            <FieldHint>
              En un conector de Claude que pida cabeceras, usa «Authorization» con el valor «Bearer»
              seguido de la llave.
            </FieldHint>
          </div>
          <p className="flex items-start gap-2 rounded-[var(--r-control)] bg-[var(--warn-soft)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--warn)]">
            <TriangleAlert size={14} className="mt-0.5 shrink-0" />
            Quien tenga esta llave entra a Konnect como tú. No la pegues en un chat ni la subas a
            un repositorio.
          </p>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      open={open}
      onClose={cerrar}
      icon={KeyRound}
      title="Nueva llave"
      description="Para conectar sin pasar por la pantalla de permiso: Claude Code en un servidor, o un conector con cabecera fija."
      footer={
        <>
          <Button variant="ghost" onClick={cerrar}>
            Cancelar
          </Button>
          <Button variant="primary" onClick={guardar} disabled={guardando || !name.trim()}>
            {guardando && <LoaderCircle size={14} className="animate-spin" />}
            Crear llave
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {error && (
          <p className="flex items-start gap-2 rounded-[var(--r-control)] bg-[var(--danger-soft)] px-3 py-2 text-[12.5px] text-[var(--danger)]">
            <TriangleAlert size={14} className="mt-px shrink-0" />
            {error}
          </p>
        )}

        <div>
          <Label htmlFor="nk-name">Nombre</Label>
          <Input
            id="nk-name"
            autoFocus
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && name.trim()) {
                e.preventDefault();
                void guardar();
              }
            }}
            placeholder="Claude Code en mi portátil"
          />
          <FieldHint>Dónde la vas a usar, para reconocerla el día que haya que revocarla.</FieldHint>
        </div>

        <div>
          <Label>Nivel de acceso</Label>
          <LevelChoice value={level} onChange={setLevel} />
        </div>
      </div>
    </Modal>
  );
}
