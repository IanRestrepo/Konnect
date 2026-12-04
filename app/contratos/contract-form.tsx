"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { FileUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field, Input, Select } from "@/components/ui/field";
import { Modal } from "@/components/ui/modal";
import { MAXIMO_CONTRATO } from "@/lib/archivos";

export type Entidad = { id: string; name: string };
export type Catalogos = {
  empresas: Entidad[];
  influencers: Entidad[];
  campanas: (Entidad & { companyId: string })[];
  requiereCampana: boolean;
};
export type Tipo = "empresa" | "influencer";

export function ContractForm({ empresas, influencers, campanas, requiereCampana, inicial, parteInicial, onClose, onSaved }:
  Catalogos & { inicial: Tipo; parteInicial: string; onClose: () => void; onSaved: (tipo: Tipo, parte: string) => void }) {
  const router = useRouter();
  const [tipo, setTipo] = useState<Tipo>(inicial);
  const [parte, setParte] = useState(parteInicial);
  const [campana, setCampana] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const empresasVisibles = requiereCampana ? empresas.filter(e => campanas.some(c => c.companyId === e.id)) : empresas;
  const partes = tipo === "empresa" ? empresasVisibles : influencers;
  const opciones = tipo === "empresa" ? campanas.filter(c => c.companyId === parte) : campanas;

  async function guardar(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError("");
    const form = new FormData(event.currentTarget);
    const archivo = form.get("archivo");
    if (archivo instanceof File && archivo.size > MAXIMO_CONTRATO) {
      setError("El PDF supera el máximo de 3 MB.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/contratos", { method: "POST", body: form });
      if (res.status !== 201) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || "No se pudo guardar el PDF.");
      }
      router.refresh();
      onSaved(tipo, parte);
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo guardar el PDF.");
      setBusy(false);
    }
  }

  return <Modal open onClose={() => { if (!busy) onClose(); }} title="Nuevo contrato" icon={FileUp}>
    <form onSubmit={guardar} className="space-y-4">
      <Field label="Tipo de contraparte" htmlFor="tipo"><Select id="tipo" name="tipo" value={tipo}
        onChange={e => { setTipo(e.target.value as Tipo); setParte(""); setCampana(""); }}>
        <option value="empresa">Empresa</option><option value="influencer">Influencer</option>
      </Select></Field>
      <Field label={tipo === "empresa" ? "Empresa" : "Influencer"} htmlFor="parte">
        <Select id="parte" name="contraparte" required value={parte} onChange={e => { setParte(e.target.value); setCampana(""); }}>
          <option value="">Selecciona…</option>
          {partes.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </Select>
      </Field>
      <Field label="Campaña" htmlFor="campana"><Select id="campana" name="campana" required={requiereCampana}
        value={campana} onChange={e => setCampana(e.target.value)}>
        <option value="">{requiereCampana ? "Selecciona una campaña" : "Contrato general · sin campaña"}</option>
        {opciones.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </Select></Field>
      <Field label="Contrato en PDF" htmlFor="archivo" hint="Máximo 3 MB.">
        <Input id="archivo" name="archivo" type="file" accept=".pdf,application/pdf" required className="py-2" />
      </Field>
      {error && <p role="alert" className="text-[var(--danger)]">{error}</p>}
      <div className="flex justify-end gap-2"><Button type="button" onClick={onClose} disabled={busy}>Cancelar</Button>
        <Button variant="primary" disabled={busy}>{busy ? "Guardando…" : "Guardar contrato"}</Button></div>
    </form>
  </Modal>;
}
